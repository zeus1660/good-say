//! Scoped filesystem commands for the meeting report library.

use std::path::{Component, Path, PathBuf};
use std::time::UNIX_EPOCH;

use crate::config::{save_config_internal, AppServices};
use crate::paths;
use tauri::{Manager, State};

/// 目录/文件条目（报告库列表用，单层）
#[derive(serde::Serialize)]
pub struct ReportFileEntry {
    pub name: String,
    pub path: String,
    pub is_dir: bool,
    pub size: u64,
    pub mtime: i64,
}

fn err_msg(action: &str, e: &std::io::Error) -> String {
    let reason = match e.kind() {
        std::io::ErrorKind::NotFound => "路径不存在".to_string(),
        std::io::ErrorKind::PermissionDenied => "无访问权限".to_string(),
        std::io::ErrorKind::AlreadyExists => "目标已存在".to_string(),
        _ => e.to_string(),
    };
    format!("{}失败：{}", action, reason)
}

fn report_root(services: &AppServices) -> Result<PathBuf, String> {
    let configured = services
        .config
        .lock()
        .map_err(|e| format!("读取报告目录配置失败: {e}"))?
        .meeting
        .report_dir
        .clone();
    let root = if configured.trim().is_empty() {
        paths::user_data_dir()?.join("meeting")
    } else {
        PathBuf::from(configured)
    };
    std::fs::create_dir_all(&root).map_err(|e| err_msg("创建报告目录", &e))?;
    let canonical = root
        .canonicalize()
        .map_err(|e| err_msg("解析报告目录", &e))?;
    if root.is_absolute() && root != canonical {
        return Err("报告目录路径发生变化，请重新通过系统目录选择器授权".into());
    }
    Ok(canonical)
}

fn lexical_normalize(path: &Path) -> Result<PathBuf, String> {
    if !path.is_absolute() {
        return Err("报告路径必须是绝对路径".into());
    }
    let mut normalized = PathBuf::new();
    for component in path.components() {
        match component {
            Component::Prefix(prefix) => normalized.push(prefix.as_os_str()),
            Component::RootDir => normalized.push(component.as_os_str()),
            Component::CurDir => {}
            Component::ParentDir => {
                if !normalized.pop() {
                    return Err("报告路径越出授权目录".into());
                }
            }
            Component::Normal(name) => normalized.push(name),
        }
    }
    Ok(normalized)
}

/// Resolve existing symlinks while permitting not-yet-created target components.
fn resolve_with_missing(path: &Path) -> Result<PathBuf, String> {
    let mut probe = path.to_path_buf();
    let mut missing = Vec::new();
    loop {
        match probe.canonicalize() {
            Ok(mut resolved) => {
                for component in missing.iter().rev() {
                    resolved.push(component);
                }
                return Ok(resolved);
            }
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                let name = probe
                    .file_name()
                    .ok_or_else(|| "报告路径不存在".to_string())?;
                missing.push(name.to_os_string());
                if !probe.pop() {
                    return Err("报告路径无效".into());
                }
            }
            Err(error) => return Err(err_msg("解析报告路径", &error)),
        }
    }
}

fn scoped_path(root: &Path, candidate: &str) -> Result<PathBuf, String> {
    let input = PathBuf::from(candidate);
    let joined = if input.is_absolute() {
        input
    } else {
        root.join(input)
    };
    let normalized = lexical_normalize(&joined)?;
    if !normalized.starts_with(root) {
        return Err("报告路径超出已授权目录".into());
    }
    let resolved = resolve_with_missing(&normalized)?;
    if !resolved.starts_with(root) {
        return Err("报告路径经符号链接越出已授权目录".into());
    }
    Ok(resolved)
}

fn ensure_directory(root: &Path, path: &Path) -> Result<PathBuf, String> {
    if !path.starts_with(root) {
        return Err("报告目录超出已授权目录".into());
    }
    std::fs::create_dir_all(path).map_err(|e| err_msg("创建目录", &e))?;
    let canonical = path.canonicalize().map_err(|e| err_msg("解析目录", &e))?;
    if !canonical.starts_with(root) {
        return Err("报告目录经符号链接越出已授权目录".into());
    }
    Ok(canonical)
}

fn mtime_millis(meta: &std::fs::Metadata) -> i64 {
    meta.modified()
        .ok()
        .and_then(|time| time.duration_since(UNIX_EPOCH).ok())
        .map(|duration| duration.as_millis() as i64)
        .unwrap_or(0)
}

fn ensure_topic_folder_at(root: &Path, dir: &str, folder_name: &str) -> Result<String, String> {
    let mut components = Path::new(folder_name).components();
    if !matches!(components.next(), Some(Component::Normal(_))) || components.next().is_some() {
        return Err("主题文件夹名称无效".into());
    }
    let directory = scoped_path(root, dir)?;
    let target = scoped_path(root, directory.join(folder_name).to_string_lossy().as_ref())?;
    Ok(ensure_directory(root, &target)?
        .to_string_lossy()
        .to_string())
}

fn save_report_file_at(root: &Path, path: &str, content: &str) -> Result<(), String> {
    let target = scoped_path(root, path)?;
    let extension = target
        .extension()
        .and_then(|ext| ext.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    if !matches!(extension.as_str(), "md" | "txt") {
        return Err("报告文件只允许使用 .md 或 .txt 扩展名".into());
    }
    let parent = target
        .parent()
        .ok_or_else(|| "报告文件路径无效".to_string())?;
    ensure_directory(root, parent)?;
    let target = scoped_path(root, target.to_string_lossy().as_ref())?;
    std::fs::write(target, content).map_err(|e| err_msg("保存报告", &e))
}

fn save_subtitle_file_at(root: &Path, path: &str, content: &str) -> Result<(), String> {
    let target = scoped_path(root, path)?;
    let extension = target
        .extension()
        .and_then(|ext| ext.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    if !matches!(extension.as_str(), "srt" | "vtt") {
        return Err("字幕文件只允许使用 .srt 或 .vtt 扩展名".into());
    }
    let parent = target.parent().ok_or_else(|| "字幕文件路径无效".to_string())?;
    ensure_directory(root, parent)?;
    let target = scoped_path(root, target.to_string_lossy().as_ref())?;
    std::fs::write(target, content).map_err(|e| err_msg("保存字幕", &e))
}

fn read_report_file_at(root: &Path, path: &str) -> Result<String, String> {
    let target = scoped_path(root, path)?;
    let extension = target
        .extension()
        .and_then(|ext| ext.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    if !matches!(extension.as_str(), "md" | "txt") {
        return Err("只允许读取报告文档".into());
    }
    std::fs::read_to_string(target).map_err(|e| err_msg("读取报告", &e))
}

fn list_report_files_at(root: &Path, dir: &str) -> Result<Vec<ReportFileEntry>, String> {
    let directory = scoped_path(root, dir)?;
    let rd = std::fs::read_dir(&directory).map_err(|e| err_msg("读取目录", &e))?;
    let mut entries = Vec::new();
    for item in rd {
        let item = item.map_err(|e| err_msg("读取目录条目", &e))?;
        let metadata = item
            .path()
            .symlink_metadata()
            .map_err(|e| err_msg("读取文件信息", &e))?;
        if metadata.file_type().is_symlink() {
            continue;
        }
        entries.push(ReportFileEntry {
            name: item.file_name().to_string_lossy().to_string(),
            path: item.path().to_string_lossy().to_string(),
            is_dir: metadata.is_dir(),
            size: metadata.len(),
            mtime: mtime_millis(&metadata),
        });
    }
    Ok(entries)
}

fn rename_path_at(root: &Path, from: &str, to: &str) -> Result<String, String> {
    let from_path = scoped_path(root, from)?;
    let to_path = scoped_path(root, to)?;
    let parent = to_path.parent().ok_or_else(|| "目标路径无效".to_string())?;
    if !parent.is_dir() {
        return Err("目标目录不存在".into());
    }
    std::fs::rename(&from_path, &to_path).map_err(|e| err_msg("重命名", &e))?;
    Ok(to_path.to_string_lossy().to_string())
}

fn list_audio_files_at(root: &Path, dir: &str) -> Result<Vec<ReportFileEntry>, String> {
    fn is_audio_file(name: &str) -> bool {
        let lower = name.to_lowercase();
        ["wav", "m4a", "mp3", "ogg", "flac", "aac", "aiff"]
            .iter()
            .any(|ext| lower.ends_with(&format!(".{ext}")))
    }
    fn walk(root: &Path, dir: &Path, out: &mut Vec<ReportFileEntry>) -> Result<(), String> {
        let rd = std::fs::read_dir(dir).map_err(|e| err_msg("读取目录", &e))?;
        for item in rd {
            let item = item.map_err(|e| err_msg("读取目录条目", &e))?;
            let path = item.path();
            let metadata = path
                .symlink_metadata()
                .map_err(|e| err_msg("读取文件信息", &e))?;
            if metadata.file_type().is_symlink() {
                continue;
            }
            if metadata.is_dir() {
                walk(root, &path, out)?;
            } else if is_audio_file(&item.file_name().to_string_lossy()) {
                if !path.starts_with(root) {
                    return Err("音频路径超出已授权目录".into());
                }
                out.push(ReportFileEntry {
                    name: item.file_name().to_string_lossy().to_string(),
                    path: path.to_string_lossy().to_string(),
                    is_dir: false,
                    size: metadata.len(),
                    mtime: mtime_millis(&metadata),
                });
            }
        }
        Ok(())
    }
    let directory = scoped_path(root, dir)?;
    let mut out = Vec::new();
    walk(root, &directory, &mut out)?;
    out.sort_by(|a, b| b.mtime.cmp(&a.mtime));
    Ok(out)
}

#[tauri::command]
pub async fn choose_report_directory(
    app: tauri::AppHandle,
    services: State<'_, AppServices>,
) -> Result<Option<String>, String> {
    use tauri_plugin_dialog::DialogExt;
    let (sender, receiver) = tokio::sync::oneshot::channel();
    app.dialog()
        .file()
        .set_title("选择报告存储位置")
        .pick_folder(move |path| {
            let _ = sender.send(path);
        });
    let Some(selection) = receiver
        .await
        .map_err(|e| format!("读取目录选择结果失败: {e}"))?
    else {
        return Ok(None);
    };
    let selected = selection
        .into_path()
        .map_err(|e| format!("解析所选目录失败: {e}"))?;
    let selected = selected
        .canonicalize()
        .map_err(|e| err_msg("解析报告目录", &e))?;
    if !selected.is_dir() {
        return Err("所选报告路径不是目录".into());
    }
    let new_root = selected.to_string_lossy().to_string();
    let mut config = services
        .config
        .lock()
        .map_err(|e| format!("读取配置失败: {e}"))?
        .clone();
    let previous_root = crate::credential_store::get("report-directory")?;
    crate::credential_store::set("report-directory", &new_root)?;
    config.meeting.report_dir = new_root.clone();
    if let Err(error) = save_config_internal(&config, &services) {
        match previous_root {
            Some(previous) => crate::credential_store::set("report-directory", &previous)?,
            None => crate::credential_store::delete("report-directory")?,
        }
        return Err(error);
    }
    Ok(Some(new_root))
}

#[tauri::command]
pub fn ensure_report_dir(
    dir: Option<String>,
    services: State<'_, AppServices>,
) -> Result<String, String> {
    let _ = dir;
    Ok(report_root(&services)?.to_string_lossy().to_string())
}

#[tauri::command]
pub fn ensure_topic_folder(
    dir: String,
    folder_name: String,
    services: State<'_, AppServices>,
) -> Result<String, String> {
    let root = report_root(&services)?;
    ensure_topic_folder_at(&root, &dir, &folder_name)
}

#[tauri::command]
pub fn save_report_file(
    path: String,
    content: String,
    services: State<'_, AppServices>,
) -> Result<(), String> {
    save_report_file_at(&report_root(&services)?, &path, &content)
}

#[tauri::command]
pub fn save_subtitle_file(
    path: String,
    content: String,
    services: State<'_, AppServices>,
) -> Result<(), String> {
    save_subtitle_file_at(&report_root(&services)?, &path, &content)
}

#[tauri::command]
pub fn read_report_file(path: String, services: State<'_, AppServices>) -> Result<String, String> {
    read_report_file_at(&report_root(&services)?, &path)
}

#[tauri::command]
pub fn list_report_files(
    dir: String,
    services: State<'_, AppServices>,
) -> Result<Vec<ReportFileEntry>, String> {
    list_report_files_at(&report_root(&services)?, &dir)
}

#[tauri::command]
pub fn rename_path(
    from: String,
    to: String,
    services: State<'_, AppServices>,
) -> Result<String, String> {
    rename_path_at(&report_root(&services)?, &from, &to)
}

#[tauri::command]
pub fn open_path(
    path: String,
    reveal: bool,
    services: State<'_, AppServices>,
) -> Result<(), String> {
    let root = report_root(&services)?;
    let path = scoped_path(&root, &path)?;
    let output = {
        #[cfg(target_os = "macos")]
        {
            let mut command = std::process::Command::new("open");
            if reveal {
                command.arg("-R");
            }
            command.arg(&path).output()
        }
        #[cfg(target_os = "windows")]
        {
            let mut command = std::process::Command::new("explorer");
            if reveal {
                command.arg("/select,");
            }
            command.arg(&path).output()
        }
        #[cfg(not(any(target_os = "macos", target_os = "windows")))]
        {
            std::process::Command::new("xdg-open").arg(&path).output()
        }
    }
    .map_err(|e| err_msg("打开路径", &e))?;
    if !output.status.success() {
        return Err("打开路径失败：系统命令返回非零状态".to_string());
    }
    Ok(())
}

#[tauri::command]
pub fn list_audio_files(
    dir: String,
    services: State<'_, AppServices>,
) -> Result<Vec<ReportFileEntry>, String> {
    list_audio_files_at(&report_root(&services)?, &dir)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn test_dir() -> PathBuf {
        let nanos = std::time::SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.subsec_nanos())
            .unwrap_or(0);
        std::env::temp_dir().join(format!("report_fs_test_{}_{}", std::process::id(), nanos))
    }

    #[test]
    fn save_read_list_rename_roundtrip() {
        let root = test_dir();
        std::fs::create_dir_all(&root).unwrap();
        let root = root.canonicalize().unwrap();
        let folder =
            ensure_topic_folder_at(&root, root.to_string_lossy().as_ref(), "主题A").unwrap();
        let file_path = format!("{folder}/报告_会议_20261016_100000.md");
        let content = "# 主题A\n\n测试内容\n";
        save_report_file_at(&root, &file_path, content).unwrap();
        assert_eq!(read_report_file_at(&root, &file_path).unwrap(), content);
        let entries = list_report_files_at(&root, root.to_string_lossy().as_ref()).unwrap();
        assert!(entries
            .iter()
            .any(|entry| entry.name == "主题A" && entry.is_dir));
        let nested = list_report_files_at(&root, &folder).unwrap();
        assert!(nested
            .iter()
            .any(|entry| entry.name == "报告_会议_20261016_100000.md" && entry.size > 0));
        let target = format!("{}/主题B", root.display());
        rename_path_at(&root, &folder, &target).unwrap();
        assert!(!Path::new(&folder).exists());
        std::fs::remove_dir_all(&root).unwrap();
    }
}

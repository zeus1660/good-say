// src-tauri/src/report_fs.rs
//! 报告库文件读写 command（方案 A）
//!
//! 背景：Tauri 2 capabilities fs scope 白名单仅含 $APPDATA/**，
//! 实际报告目录 user_data_dir/GoodSay/User Data/meeting 不在白名单内，
//! 前端 @tauri-apps/plugin-fs 写入/读取被 ScopeError 拒绝（弹「自动保存失败」）。
//! 本模块用 std::fs 直写磁盘，绕过 plugin-fs scope 限制，任意合法路径可写。
//!
//! 注册方式：main.rs 中 `mod report_fs;` + invoke_handler 加入对应 command。

use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

use crate::paths;

/// 目录/文件条目（报告库列表用，单层）
#[derive(serde::Serialize)]
pub struct ReportFileEntry {
    /// 条目名（文件名或目录名）
    pub name: String,
    /// 条目绝对路径
    pub path: String,
    /// 是否为目录
    pub is_dir: bool,
    /// 字节大小
    pub size: u64,
    /// 修改时间（Unix 毫秒）
    pub mtime: i64,
}

/// 将 io::Error 转为中文可读信息
fn err_msg(action: &str, e: &std::io::Error) -> String {
    let reason = match e.kind() {
        std::io::ErrorKind::NotFound => "路径不存在".to_string(),
        std::io::ErrorKind::PermissionDenied => "无访问权限".to_string(),
        std::io::ErrorKind::AlreadyExists => "目标已存在".to_string(),
        _ => e.to_string(),
    };
    format!("{}失败：{}", action, reason)
}

/// 确保目录存在（递归创建），返回规范化后的绝对路径
fn ensure_dir_created(path: &Path) -> Result<PathBuf, String> {
    std::fs::create_dir_all(path).map_err(|e| err_msg("创建目录", &e))?;
    Ok(path.to_path_buf())
}

/// 取文件修改时间（Unix 毫秒），失败返回 0
fn mtime_millis(meta: &std::fs::Metadata) -> i64 {
    meta.modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

/// 确保报告根目录存在。
/// dir 为空时返回默认路径：user_data_dir/meeting。
#[tauri::command]
pub fn ensure_report_dir(dir: Option<String>) -> Result<String, String> {
    let target = match dir {
        Some(d) if !d.trim().is_empty() => PathBuf::from(d),
        _ => paths::user_data_dir()?.join("meeting"),
    };
    let target = ensure_dir_created(&target)?;
    Ok(target.to_string_lossy().to_string())
}

/// 确保主题文件夹存在（dir/<folder_name>/），返回文件夹路径
#[tauri::command]
pub fn ensure_topic_folder(dir: String, folder_name: String) -> Result<String, String> {
    let folder = Path::new(&dir).join(&folder_name);
    let folder = ensure_dir_created(&folder)?;
    Ok(folder.to_string_lossy().to_string())
}

/// 保存报告文件：自动创建父目录 + 写入内容（覆盖）。
#[tauri::command]
pub fn save_report_file(path: String, content: String) -> Result<(), String> {
    let file_path = Path::new(&path);
    if let Some(parent) = file_path.parent() {
        if !parent.as_os_str().is_empty() {
            std::fs::create_dir_all(parent).map_err(|e| err_msg("创建目录", &e))?;
        }
    }
    std::fs::write(file_path, content).map_err(|e| err_msg("保存报告", &e))?;
    Ok(())
}

/// 读取报告文件内容（UTF-8）
#[tauri::command]
pub fn read_report_file(path: String) -> Result<String, String> {
    std::fs::read_to_string(&path).map_err(|e| err_msg("读取报告", &e))
}

/// 列出目录下的条目（单层，目录与文件都返回）。
/// 供报告库根目录（主题文件夹列表）与文件夹内（报告文件列表）使用。
#[tauri::command]
pub fn list_report_files(dir: String) -> Result<Vec<ReportFileEntry>, String> {
    let rd = std::fs::read_dir(&dir).map_err(|e| err_msg("读取目录", &e))?;
    let mut entries: Vec<ReportFileEntry> = Vec::new();
    for item in rd {
        let item = item.map_err(|e| err_msg("读取目录条目", &e))?;
        let meta = item.metadata().map_err(|e| err_msg("读取文件信息", &e))?;
        let file_type = meta.file_type();
        entries.push(ReportFileEntry {
            name: item.file_name().to_string_lossy().to_string(),
            path: item.path().to_string_lossy().to_string(),
            is_dir: file_type.is_dir(),
            size: meta.len(),
            mtime: mtime_millis(&meta),
        });
    }
    Ok(entries)
}

/// 用系统默认方式打开路径。
/// - macOS：`open` 命令；reveal=true 时 `open -R` 在访达中定位文件。
/// - 目录：在访达中打开；文件：用系统默认应用打开。
#[tauri::command]
pub fn open_path(path: String, reveal: bool) -> Result<(), String> {
    let mut status = {
        #[cfg(target_os = "macos")]
        {
            let mut cmd = std::process::Command::new("open");
            if reveal {
                cmd.arg("-R");
            }
            cmd.arg(&path);
            cmd
        }
        #[cfg(target_os = "windows")]
        {
            let mut cmd = std::process::Command::new("explorer");
            if reveal {
                cmd.arg("/select,");
            }
            cmd.arg(&path);
            cmd
        }
        #[cfg(not(any(target_os = "macos", target_os = "windows")))]
        {
            std::process::Command::new("xdg-open").arg(&path)
        }
    };
    let output = status.output().map_err(|e| err_msg("打开路径", &e))?;
    if !output.status.success() {
        return Err("打开路径失败：系统命令返回非零状态".to_string());
    }
    Ok(())
}

/// 递归列出目录下所有音频文件（wav/m4a/mp3/ogg/flac/aac/aiff），按修改时间倒序。
/// 供报告库「音频」视图使用，覆盖 meeting 根目录及各主题/音频子目录。
#[tauri::command]
pub fn list_audio_files(dir: String) -> Result<Vec<ReportFileEntry>, String> {
    fn is_audio_file(name: &str) -> bool {
        let lower = name.to_lowercase();
        ["wav", "m4a", "mp3", "ogg", "flac", "aac", "aiff"]
            .iter()
            .any(|ext| lower.ends_with(&format!(".{}", ext)))
    }
    fn walk(dir: &Path, out: &mut Vec<ReportFileEntry>) -> Result<(), String> {
        let rd = std::fs::read_dir(dir).map_err(|e| err_msg("读取目录", &e))?;
        for item in rd {
            let item = item.map_err(|e| err_msg("读取目录条目", &e))?;
            let meta = item.metadata().map_err(|e| err_msg("读取文件信息", &e))?;
            if meta.file_type().is_dir() {
                walk(&item.path(), out)?;
            } else if is_audio_file(&item.file_name().to_string_lossy()) {
                out.push(ReportFileEntry {
                    name: item.file_name().to_string_lossy().to_string(),
                    path: item.path().to_string_lossy().to_string(),
                    is_dir: false,
                    size: meta.len(),
                    mtime: mtime_millis(&meta),
                });
            }
        }
        Ok(())
    }
    let mut out = Vec::new();
    walk(Path::new(&dir), &mut out)?;
    out.sort_by(|a, b| b.mtime.cmp(&a.mtime));
    Ok(out)
}

/// 重命名/移动文件或目录（std::fs::rename）。
/// 返回目标绝对路径。
#[tauri::command]
pub fn rename_path(from: String, to: String) -> Result<String, String> {
    let from_p = Path::new(&from);
    let to_p = Path::new(&to);
    if let Some(parent) = to_p.parent() {
        if !parent.as_os_str().is_empty() {
            std::fs::create_dir_all(parent).map_err(|e| err_msg("创建目录", &e))?;
        }
    }
    std::fs::rename(from_p, to_p).map_err(|e| err_msg("重命名", &e))?;
    Ok(to_p.to_string_lossy().to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 独立测试目录：$TMPDIR/report_fs_test_<pid>_<nanos>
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
        // ensure_report_dir：指定目录创建成功并返回规范化路径
        let dir = ensure_report_dir(Some(root.to_string_lossy().to_string())).unwrap();
        assert!(Path::new(&dir).is_dir());

        // ensure_topic_folder
        let folder = ensure_topic_folder(dir.clone(), "主题A".to_string()).unwrap();
        assert!(Path::new(&folder).is_dir());

        // save_report_file + read_report_file
        let file_path = format!("{}/报告_会议_20261016_100000.md", folder);
        let content = "# 主题A\n\n测试内容\n";
        save_report_file(file_path.clone(), content.to_string()).unwrap();
        let read_back = read_report_file(file_path.clone()).unwrap();
        assert_eq!(read_back, content);

        // list_report_files：应包含目录与文件条目，文件带 size/mtime
        let entries = list_report_files(dir.clone()).unwrap();
        let folder_entry = entries.iter().find(|e| e.name == "主题A" && e.is_dir).expect("应列出主题A目录");
        assert!(folder_entry.path.ends_with("主题A"));
        let file_entry = entries
            .iter()
            .flat_map(|e| list_report_files(e.path.clone()).unwrap())
            .find(|e| e.name == "报告_会议_20261016_100000.md" && !e.is_dir)
            .expect("应列出报告文件");
        assert!(file_entry.size > 0);
        assert!(file_entry.mtime > 0);

        // rename_path：重命名文件夹
        let new_folder = rename_path(folder.clone(), format!("{}/主题B", dir)).unwrap();
        assert!(Path::new(&new_folder).is_dir());
        assert!(!Path::new(&folder).exists());
        let names: Vec<String> = list_report_files(dir).unwrap().into_iter().map(|e| e.name).collect();
        assert!(names.contains(&"主题B".to_string()));
        assert!(!names.contains(&"主题A".to_string()));

        // 清理测试目录
        std::fs::remove_dir_all(&root).unwrap();
    }
}

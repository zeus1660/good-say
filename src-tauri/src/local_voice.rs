//! Local MLX voice worker with a fixed allowlist of model revisions.
use serde::Deserialize;
use serde_json::{json, Value};
use std::io::{BufRead, BufReader, Write};
use std::path::PathBuf;
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::mpsc;
use std::sync::Mutex;
use std::thread;
use std::time::Duration;
use std::sync::atomic::{AtomicBool, Ordering};
use sha2::{Digest, Sha256};
use futures_util::StreamExt;
use tauri::{AppHandle, Emitter, Manager};

#[derive(Default)]
pub struct LocalVoiceRuntime(Mutex<Option<VoiceChild>>);

struct VoiceChild {
    process: Child,
    stdin: ChildStdin,
    reader: Option<thread::JoinHandle<()>>,
}

impl Drop for VoiceChild {
    fn drop(&mut self) {
        let _ = self.process.kill();
        let _ = self.process.wait();
        if let Some(reader) = self.reader.take() {
            let _ = reader.join();
        }
    }
}

const DEFAULT_MODEL: &str = "qwen3-tts-1.7b-base-bf16";
struct ModelSpec { id: &'static str, name: &'static str, repo: &'static str, revision: &'static str, bytes: u64, weight_hash: &'static str }
const BF16: ModelSpec = ModelSpec { id: DEFAULT_MODEL, name: "Qwen3-TTS 1.7B BF16", repo: "mlx-community/Qwen3-TTS-12Hz-1.7B-Base-bf16", revision: "a6eb4f68e4b056f1215157bb696209bc82a6db48", bytes: 4_544_212_739, weight_hash: "81fb76175ff74e69be25fef2cc3e54f016df3034f1514c8e1c89da06a3510cff" };
const LIGHT: ModelSpec = ModelSpec { id: "qwen3-tts-0.6b-base-4bit", name: "Qwen3-TTS 0.6B 4bit", repo: "mlx-community/Qwen3-TTS-12Hz-0.6B-Base-4bit", revision: "0d6bb6fe33f92d47a507e23b9148940e8366ab5b", bytes: 1_711_328_624, weight_hash: "07dcb37b323614af64624af687876edd5c9a8b442da2a7b549d62f9ba2770ec1" };
fn model_spec(id: Option<&str>) -> Result<&'static ModelSpec, String> {
    match id.unwrap_or(DEFAULT_MODEL) { DEFAULT_MODEL => Ok(&BF16), "qwen3-tts-0.6b-base-4bit" => Ok(&LIGHT), _ => Err("不支持的声音模型".into()) }
}
static MODEL_DOWNLOAD_ACTIVE: AtomicBool = AtomicBool::new(false);

const MODEL_FILES: &[(&str, Option<&str>)] = &[
    ("config.json", None), ("generation_config.json", None),
    ("merges.txt", None), ("model.safetensors.index.json", None),
    ("preprocessor_config.json", None), ("tokenizer_config.json", None),
    ("vocab.json", None), ("speech_tokenizer/config.json", None),
    ("speech_tokenizer/configuration.json", None),
    ("speech_tokenizer/preprocessor_config.json", None),
    ("model.safetensors", None),
    ("speech_tokenizer/model.safetensors", Some("836b7b357f5ea43e889936a3709af68dfe3751881acefe4ecf0dbd30ba571258")),
];

struct DownloadGuard;
impl Drop for DownloadGuard {
    fn drop(&mut self) { MODEL_DOWNLOAD_ACTIVE.store(false, Ordering::SeqCst); }
}

fn preview_stage_dir() -> Option<PathBuf> {
    std::env::var_os("GOODSAY_VOICE_STAGE_DIR").map(PathBuf::from).or_else(|| {
        dirs::home_dir().map(|home| home.join("xianmu/zsk/no1/goodsay/mac/实时同声传译/.p0-mac"))
    })
}
fn model_install_dir(spec: &ModelSpec) -> Result<PathBuf, String> {
    Ok(crate::paths::user_data_dir()?.join("voice-models").join(spec.id))
}
fn runtime_install_dir() -> Result<PathBuf, String> {
    Ok(crate::paths::user_data_dir()?.join("voice-runtime"))
}
fn runtime_paths() -> Result<(PathBuf, PathBuf), String> {
    let stage = preview_stage_dir();
    let installed = runtime_install_dir()?;
    let python = std::env::var_os("GOODSAY_DEV_VOICE_PYTHON").map(PathBuf::from)
        .or_else(|| installed.join(".goodsay-voice-runtime-ready").is_file()
            .then(|| installed.join(".venv/bin/python")))
        .or_else(|| stage.as_ref().map(|dir| dir.join(".venv/bin/python")))
        .ok_or("未找到 Mac 声音运行环境")?;
    let script = std::env::var_os("GOODSAY_DEV_VOICE_SCRIPT").map(PathBuf::from)
        .or_else(|| crate::paths::resolve_resource_path("resources/voice/mac-local-voice-worker.py").ok())
        .ok_or("未找到声音运行脚本")?;
    if !python.is_file() || !script.is_file() { return Err("Mac 声音运行环境尚未安装".into()); }
    Ok((python, script))
}
fn selected_model_dir(spec: &ModelSpec) -> Result<PathBuf, String> {
    if spec.id == DEFAULT_MODEL { if let Some(path) = std::env::var_os("GOODSAY_DEV_VOICE_MODEL").map(PathBuf::from) {
        return Ok(path);
    }}
    let installed = model_install_dir(spec)?;
    if verified_model(&installed, spec).is_ok() { return Ok(installed); }
    Ok(preview_stage_dir().map(|dir| dir.join("models").join(spec.id)).unwrap_or(installed))
}
fn verified_model(model: &PathBuf, spec: &ModelSpec) -> Result<(), String> {
    if !model.join("goodsay-model-source.json").is_file() { return Err("声音模型尚未下载".into()); }
    let source: Value = serde_json::from_slice(&std::fs::read(model.join("goodsay-model-source.json"))
        .map_err(|e| e.to_string())?).map_err(|e| e.to_string())?;
    if source.get("repo_id").and_then(Value::as_str) != Some(spec.repo) ||
        source.get("revision").and_then(Value::as_str) != Some(spec.revision) {
        return Err("本机声音模型版本与所选模型不符".into());
    }
    for file in ["model.safetensors", "speech_tokenizer/model.safetensors", "config.json"] {
        if !model.join(file).is_file() { return Err(format!("声音模型缺少 {file}")); }
    }
    Ok(())
}
fn development_paths(spec: &ModelSpec) -> Result<(PathBuf, PathBuf, PathBuf), String> {
    let (python, script) = runtime_paths()?;
    let model = selected_model_dir(spec)?;
    verified_model(&model, spec)?;
    Ok((python, script, model))
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalVoiceModelStatus {
    supported: bool,
    runtime_ready: bool,
    model_ready: bool,
    ready: bool,
    model_name: &'static str,
    model_size_gb: f32,
    message: String,
}

#[tauri::command]
pub fn local_voice_model_status(model_id: Option<String>) -> LocalVoiceModelStatus {
    let spec = model_spec(model_id.as_deref()).unwrap_or(&BF16);
    let runtime = runtime_paths();
    let model = selected_model_dir(spec).and_then(|path| verified_model(&path, spec));
    let platform_ready = cfg!(all(target_os = "macos", target_arch = "aarch64"));
    let message = if !platform_ready { "当前本机克隆模型仅支持 Apple Silicon Mac".into() }
        else if let Err(error) = &runtime { error.clone() }
        else if let Err(error) = &model { error.clone() }
        else { "声音模型已就绪".into() };
    LocalVoiceModelStatus {
        supported: platform_ready,
        runtime_ready: platform_ready && runtime.is_ok(), model_ready: model.is_ok(),
        ready: platform_ready && runtime.is_ok() && model.is_ok(),
        model_name: spec.name, model_size_gb: (spec.bytes as f32 / 1_000_000_000.0 * 10.0).ceil() / 10.0, message,
    }
}

#[tauri::command]
pub fn local_voice_available() -> bool {
    local_voice_model_status(None).ready
}

#[tauri::command]
pub async fn install_local_voice_runtime() -> Result<LocalVoiceModelStatus, String> {
    if !cfg!(all(target_os = "macos", target_arch = "aarch64")) {
        return Err("此声音运行环境仅支持 Apple Silicon Mac".into());
    }
    tauri::async_runtime::spawn_blocking(|| {
        let base = runtime_install_dir()?;
        std::fs::create_dir_all(&base).map_err(|e| e.to_string())?;
        if fs2::available_space(&base).map_err(|e| e.to_string())? < 1_073_741_824 {
            return Err("磁盘空间不足：安装运行环境需保留至少 1 GB".into());
        }
        let uv = std::env::var_os("GOODSAY_UV_PATH").map(PathBuf::from)
            .or_else(|| ["/opt/homebrew/bin/uv", "/usr/local/bin/uv"].iter()
                .map(PathBuf::from).find(|path| path.is_file()))
            .ok_or("未找到 uv 安装工具，请先从官方渠道安装 uv 后重试")?;
        let lock = crate::paths::resolve_resource_path("resources/voice/mac-tts-requirements.lock.txt")?;
        if !lock.is_file() { return Err("安装包缺少声音运行环境依赖清单".into()); }
        let venv = base.join(".venv");
        let created = Command::new(&uv).args(["venv", "--python", "3.13"])
            .arg(&venv).output().map_err(|e| e.to_string())?;
        if !created.status.success() { return Err(format!("创建声音运行环境失败：{}", String::from_utf8_lossy(&created.stderr))); }
        let python = venv.join("bin/python");
        let installed = Command::new(&uv).args(["pip", "install", "--python"])
            .arg(&python).arg("-r").arg(lock).output().map_err(|e| e.to_string())?;
        if !installed.status.success() { return Err(format!("安装声音依赖失败：{}", String::from_utf8_lossy(&installed.stderr))); }
        let checked = Command::new(&python).args(["-c", "import mlx, mlx_audio, huggingface_hub, numpy"])
            .output().map_err(|e| e.to_string())?;
        if !checked.status.success() { return Err(format!("声音运行环境校验失败：{}", String::from_utf8_lossy(&checked.stderr))); }
        std::fs::write(base.join(".goodsay-voice-runtime-ready"), b"mlx-audio 0.6.0; Python 3.13\n")
            .map_err(|e| e.to_string())?;
        Ok::<_, String>(local_voice_model_status(None))
    }).await.map_err(|e| e.to_string())?
}

fn check_hash(path: PathBuf, expected: &str) -> Result<(), String> {
    use std::io::Read;
    let mut file = std::fs::File::open(path).map_err(|e| e.to_string())?;
    let mut hasher = Sha256::new();
    let mut buffer = [0u8; 1024 * 1024];
    loop {
        let count = file.read(&mut buffer).map_err(|e| e.to_string())?;
        if count == 0 { break; }
        hasher.update(&buffer[..count]);
    }
    if format!("{:x}", hasher.finalize()) != expected { return Err("声音模型文件校验失败，请重新下载".into()); }
    Ok(())
}

#[tauri::command]
pub async fn download_local_voice_model(app: AppHandle, model_id: Option<String>) -> Result<LocalVoiceModelStatus, String> {
    let spec = model_spec(model_id.as_deref())?;
    if !cfg!(all(target_os = "macos", target_arch = "aarch64")) {
        return Err("此声音模型仅支持 Apple Silicon Mac".into());
    }
    if MODEL_DOWNLOAD_ACTIVE.swap(true, Ordering::SeqCst) { return Err("声音模型正在下载".into()); }
    let _guard = DownloadGuard;
    let installed = model_install_dir(spec)?;
    if verified_model(&installed, spec).is_ok() { return Ok(local_voice_model_status(Some(spec.id.into()))); }
    let staging = installed.with_extension("partial");
    std::fs::create_dir_all(&staging).map_err(|e| e.to_string())?;
    let free = fs2::available_space(&staging).map_err(|e| e.to_string())?;
    if free < spec.bytes + 1_073_741_824 {
        return Err(format!("磁盘空间不足：下载需要约 {:.1} GB，另保留至少 1 GB 空间", spec.bytes as f64 / 1_000_000_000.0));
    }
    let client = reqwest::Client::builder().connect_timeout(Duration::from_secs(20))
        .build().map_err(|e| e.to_string())?;
    let mut downloaded = 0u64;
    for &(name, file_hash) in MODEL_FILES {
        let expected_hash = if name == "model.safetensors" { Some(spec.weight_hash) } else { file_hash };
        let target = staging.join(name);
        if let Some(parent) = target.parent() { std::fs::create_dir_all(parent).map_err(|e| e.to_string())?; }
        if let Some(expected) = expected_hash {
            if target.is_file() && check_hash(target.clone(), expected).is_ok() {
                downloaded += std::fs::metadata(&target).map_err(|e| e.to_string())?.len();
                continue;
            }
        }
        let partial = target.with_extension(format!("{}partial", target.extension().and_then(|s| s.to_str()).map(|s| format!("{s}.")).unwrap_or_default()));
        let existing = std::fs::metadata(&partial).map(|m| m.len()).unwrap_or(0);
        let url = format!("https://huggingface.co/{}/resolve/{}/{name}", spec.repo, spec.revision);
        let mut request = client.get(url);
        if existing > 0 { request = request.header(reqwest::header::RANGE, format!("bytes={existing}-")); }
        let response = request.send().await.map_err(|e| format!("下载 {name} 失败：{e}"))?;
        let append = existing > 0 && response.status() == reqwest::StatusCode::PARTIAL_CONTENT;
        if !response.status().is_success() { return Err(format!("下载 {name} 失败：HTTP {}", response.status())); }
        let mut file = std::fs::OpenOptions::new().create(true).write(true).append(append)
            .truncate(!append).open(&partial).map_err(|e| e.to_string())?;
        let mut current = if append { existing } else { 0 };
        let mut stream = response.bytes_stream();
        let mut last_emit = std::time::Instant::now();
        while let Some(chunk) = stream.next().await {
            let chunk = chunk.map_err(|e| format!("下载 {name} 中断：{e}"))?;
            file.write_all(&chunk).map_err(|e| e.to_string())?;
            current += chunk.len() as u64;
            if last_emit.elapsed() >= Duration::from_millis(400) {
                let _ = app.emit("local-voice-model-progress", json!({"modelId":spec.id,"downloaded": downloaded + current, "total": spec.bytes, "file": name}));
                last_emit = std::time::Instant::now();
            }
        }
        file.sync_all().map_err(|e| e.to_string())?;
        drop(file);
        if let Some(expected) = expected_hash { check_hash(partial.clone(), expected)?; }
        std::fs::rename(&partial, &target).map_err(|e| e.to_string())?;
        downloaded += current;
    }
    let manifest = json!({"repo_id": spec.repo, "revision": spec.revision,
        "total_bytes": spec.bytes, "license": "apache-2.0"});
    std::fs::write(staging.join("goodsay-model-source.json"),
        serde_json::to_vec_pretty(&manifest).map_err(|e| e.to_string())?).map_err(|e| e.to_string())?;
    verified_model(&staging, spec)?;
    if installed.exists() {
        let backup = installed.with_extension("previous");
        if backup.exists() { return Err("旧版声音模型备份已存在，请先处理该备份".into()); }
        std::fs::rename(&installed, backup).map_err(|e| e.to_string())?;
    }
    if let Err(error) = std::fs::rename(&staging, &installed) {
        let backup = installed.with_extension("previous");
        if backup.exists() { let _ = std::fs::rename(&backup, &installed); }
        return Err(format!("安装声音模型失败：{error}"));
    }
    let _ = app.emit("local-voice-model-progress", json!({"modelId":spec.id,"downloaded": spec.bytes, "total": spec.bytes, "file": "完成"}));
    Ok(local_voice_model_status(Some(spec.id.into())))
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VoiceResourceSample {
    pressure: u8,
    #[serde(rename = "swapUsedMiB")]
    swap_used_mi_b: f64,
}

#[tauri::command]
pub fn local_voice_resource_sample() -> Result<VoiceResourceSample, String> {
    #[cfg(not(target_os = "macos"))]
    return Err("macOS 内存监测不可用".into());
    #[cfg(target_os = "macos")]
    {
        let pressure_output = Command::new("/usr/sbin/sysctl")
            .args(["-n", "kern.memorystatus_vm_pressure_level"])
            .output().map_err(|e| e.to_string())?;
        let swap_output = Command::new("/usr/sbin/sysctl")
            .arg("vm.swapusage").output().map_err(|e| e.to_string())?;
        if !pressure_output.status.success() || !swap_output.status.success() {
            return Err("系统内存状态读取失败".into());
        }
        let pressure = String::from_utf8_lossy(&pressure_output.stdout).trim()
            .parse::<u8>().map_err(|_| "系统内存压力读数无效")?;
        let swap_text = String::from_utf8_lossy(&swap_output.stdout);
        let used = swap_text.split("used = ").nth(1)
            .and_then(|value| value.split('M').next())
            .ok_or("系统 swap 读数无效")?
            .trim().parse::<f64>().map_err(|_| "系统 swap 读数无效")?;
        if !used.is_finite() || used < 0.0 { return Err("系统 swap 读数无效".into()); }
        Ok(VoiceResourceSample { pressure, swap_used_mi_b: used })
    }
}

fn spawn_voice(app: &AppHandle, profile_id: &str, model_id: Option<&str>) -> Result<(), String> {
    let profile = uuid::Uuid::parse_str(profile_id).map_err(|_| "无效的声音档案编号")?;
    let (python, script, model) = development_paths(model_spec(model_id)?)?;
    let reference = crate::paths::user_data_dir()
        .map_err(|e| e.to_string())?
        .join("voice-references")
        .join(profile.to_string());
    if !reference.join("reference.json").is_file() || !reference.join("zh.wav").is_file() {
        return Err("声音档案缺少中文录音或朗读文本".into());
    }
    let state = app.state::<LocalVoiceRuntime>();
    let mut guard = state.0.lock().map_err(|_| "声音进程状态不可用")?;
    if guard.is_some() { return Err("声音模型已经加载".into()); }

    let mut process = Command::new(python)
        .arg(script)
        .arg("--model-dir").arg(model)
        .arg("--reference-dir").arg(reference)
        .env("HF_HUB_OFFLINE", "1")
        .env("TRANSFORMERS_OFFLINE", "1")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::inherit())
        .spawn()
        .map_err(|e| format!("启动本机声音模型失败：{e}"))?;
    let stdin = process.stdin.take().ok_or("声音进程没有输入通道")?;
    let stdout = process.stdout.take().ok_or("声音进程没有输出通道")?;
    let (ready_tx, ready_rx) = mpsc::sync_channel::<Result<(), String>>(1);
    let app_for_reader = app.clone();
    let reader = thread::spawn(move || {
        let mut lines = BufReader::new(stdout).lines();
        let first = lines.next().transpose()
            .map_err(|e| e.to_string())
            .and_then(|line| line.ok_or_else(|| "声音进程提前退出".to_string()))
            .and_then(|line| serde_json::from_str::<Value>(&line).map_err(|e| e.to_string()));
        let ready = match first {
            Ok(value) if value.get("kind").and_then(Value::as_str) == Some("ready") => Ok(()),
            Ok(value) => Err(value.get("message").and_then(Value::as_str)
                .unwrap_or("声音模型没有返回就绪状态").to_string()),
            Err(error) => Err(error),
        };
        if ready_tx.send(ready).is_err() { return; }
        for line in lines {
            match line {
                Ok(line) => match serde_json::from_str::<Value>(&line) {
                    Ok(event) => { let _ = app_for_reader.emit("local-voice-event", event); }
                    Err(error) => {
                        let _ = app_for_reader.emit("local-voice-event", json!({"kind":"error","message":error.to_string()}));
                        break;
                    }
                },
                Err(error) => {
                    let _ = app_for_reader.emit("local-voice-event", json!({"kind":"error","message":error.to_string()}));
                    break;
                }
            }
        }
    });
    let child = VoiceChild { process, stdin, reader: Some(reader) };
    match ready_rx.recv_timeout(Duration::from_secs(90)) {
        Ok(Ok(())) => { *guard = Some(child); Ok(()) }
        Ok(Err(error)) => { drop(child); Err(format!("声音模型加载失败：{error}")) }
        Err(_) => { drop(child); Err("声音模型加载超时".into()) }
    }
}

#[tauri::command]
pub async fn local_voice_prepare(app: AppHandle, profile_id: String, model_id: Option<String>) -> Result<(), String> {
    #[cfg(not(target_os = "macos"))]
    return Err("当前本机声音原型仅支持 macOS".into());
    #[cfg(target_os = "macos")]
    tauri::async_runtime::spawn_blocking(move || spawn_voice(&app, &profile_id, model_id.as_deref()))
        .await.map_err(|e| e.to_string())?
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GenerateVoice {
    session_id: String,
    utterance_id: String,
    generation: u64,
    text: String,
    language: String,
}

#[tauri::command]
pub fn local_voice_generate(app: AppHandle, request: GenerateVoice) -> Result<(), String> {
    if request.session_id.is_empty() || request.session_id.len() > 100 ||
        request.utterance_id.is_empty() || request.utterance_id.len() > 100 ||
        request.text.trim().is_empty() || request.text.chars().count() > 600 ||
        (request.language != "zh" && request.language != "en") {
        return Err("译声请求无效".into());
    }
    let state = app.state::<LocalVoiceRuntime>();
    let mut guard = state.0.lock().map_err(|_| "声音进程状态不可用")?;
    let worker = guard.as_mut().ok_or("本机声音模型尚未加载")?;
    if worker.process.try_wait().map_err(|e| e.to_string())?.is_some() {
        return Err("本机声音进程已退出".into());
    }
    let line = json!({"kind":"generate","sessionId":request.session_id,
        "utteranceId":request.utterance_id,"generation":request.generation,
        "text":request.text,"language":request.language});
    writeln!(worker.stdin, "{line}").map_err(|e| format!("发送译声请求失败：{e}"))
}

#[tauri::command]
pub async fn local_voice_release(app: AppHandle) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<LocalVoiceRuntime>();
        let child = state.0.lock().map_err(|_| "声音进程状态不可用")?.take();
        drop(child);
        Ok::<(), String>(())
    }).await.map_err(|e| e.to_string())?
}

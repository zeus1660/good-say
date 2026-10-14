// src-tauri/src/activation.rs
//! 激活流程：设备 ID 持久化、本地激活态管理、在线激活/续验请求。
//!
//! 本地状态文件: <User Data>/activation.json（与 config.json 同目录，即应用配置目录）

use serde::{Deserialize, Serialize};
use std::fs;
use std::path::PathBuf;

use crate::paths::user_data_dir;

/// 激活服务器 API 基地址。
/// 默认本地开发地址；**生产环境请替换为 HTTPS 域名**，例如 `https://api.example.com`
const API_BASE_URL: &str = "https://www.good-say.com";

/// 激活接口路径
const ACTIVATE_PATH: &str = "/api/activate/";

/// 本地持久化的激活态（激活成功后写入）
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ActivationState {
    /// 归一化后的激活码（大写、去连字符与空格）
    pub code: String,
    /// 申请人邮箱（小写）
    pub email: String,
    /// 设备 ID（UUID v4）
    pub device_id: String,
    /// 激活时间（ISO 8601，本地生成）
    pub activated_at: String,
}

/// 激活服务器统一响应体
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ActivateResult {
    pub ok: bool,
    pub message: String,
}

/// 试用模式状态：enabled=已进入试用；used=已使用的语音输入次数（上限 TRIAL_MAX_USES）
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TrialState {
    pub enabled: bool,
    pub used: u32,
}

/// 试用模式最大语音输入次数（与前端 TRIAL_MAX_USES 对齐）
pub const TRIAL_MAX_USES: u32 = 8;

/// activation.json 的磁盘结构：device_id、activation 与 trial 同文件管理
#[derive(Debug, Clone, Serialize, Deserialize)]
struct ActivationFile {
    device_id: String,
    activation: Option<ActivationState>,
    trial: Option<TrialState>,
}

impl Default for ActivationFile {
    fn default() -> Self {
        Self {
            device_id: String::new(),
            activation: None,
            trial: None,
        }
    }
}

/// 激活状态文件路径（User Data/activation.json）
fn activation_file_path() -> Result<PathBuf, String> {
    Ok(user_data_dir()?.join("activation.json"))
}

fn load_file() -> Result<ActivationFile, String> {
    let path = activation_file_path()?;
    if !path.exists() {
        return Ok(ActivationFile::default());
    }
    let content = fs::read_to_string(&path).map_err(|e| format!("读取激活状态文件失败: {}", e))?;
    match serde_json::from_str(&content) {
        Ok(file) => Ok(file),
        Err(e) => {
            log::warn!("[Activation] 激活状态文件解析失败，按未激活处理: {}", e);
            Ok(ActivationFile::default())
        }
    }
}

fn save_file(file: &ActivationFile) -> Result<(), String> {
    let path = activation_file_path()?;
    let content = serde_json::to_string_pretty(file).map_err(|e| format!("序列化激活状态失败: {}", e))?;
    fs::write(&path, content).map_err(|e| format!("写入激活状态文件失败: {}", e))
}

/// 获取（或首次生成并持久化）设备 ID
#[tauri::command]
pub fn ensure_device_id() -> Result<String, String> {
    let mut file = load_file()?;
    if file.device_id.is_empty() {
        file.device_id = uuid::Uuid::new_v4().to_string();
        save_file(&file)?;
        log::info!("[Activation] 已生成新设备 ID: {}", file.device_id);
    }
    Ok(file.device_id)
}

/// 读取本地激活态；未激活时返回 None
#[tauri::command]
pub fn get_activation_state() -> Result<Option<ActivationState>, String> {
    let file = load_file()?;
    Ok(file.activation)
}

/// 激活成功后持久化本地激活态
#[tauri::command]
pub fn save_activation_state(state: ActivationState) -> Result<(), String> {
    let mut file = load_file()?;
    // 保证文件中的 device_id 与激活态一致
    if !state.device_id.is_empty() {
        file.device_id = state.device_id.clone();
    }
    file.activation = Some(state);
    save_file(&file)
}

/// 清除本地激活态（解绑/重新激活用；当前版本未在 UI 暴露）
#[tauri::command]
pub fn clear_activation_state() -> Result<(), String> {
    let mut file = load_file()?;
    file.activation = None;
    save_file(&file)
}

/// 读取试用模式状态；未启用时返回 { enabled: false, used: 0 }
#[tauri::command]
pub fn get_trial_state() -> Result<TrialState, String> {
    let file = load_file()?;
    Ok(file.trial.unwrap_or(TrialState { enabled: false, used: 0 }))
}

/// 进入试用模式：enabled=true、used=0 并持久化
#[tauri::command]
pub fn enter_trial() -> Result<TrialState, String> {
    let mut file = load_file()?;
    let trial = TrialState { enabled: true, used: 0 };
    file.trial = Some(trial.clone());
    save_file(&file)?;
    log::info!("[Activation] 已进入试用模式（上限 {} 次语音输入）", TRIAL_MAX_USES);
    Ok(trial)
}

/// 消耗一次试用配额（Rust 层唯一计数点；前端一般不直接调用）
#[tauri::command]
pub fn consume_trial_quota() -> Result<TrialState, String> {
    let mut file = load_file()?;
    let mut trial = file.trial.unwrap_or(TrialState { enabled: false, used: 0 });
    if trial.enabled {
        trial.used = trial.used.saturating_add(1);
        file.trial = Some(trial.clone());
        save_file(&file)?;
        log::info!("[Activation] 试用配额消耗: used={}/{}", trial.used, TRIAL_MAX_USES);
    }
    Ok(trial)
}

/// 清除试用标记（激活成功后调用）
#[tauri::command]
pub fn clear_trial() -> Result<(), String> {
    let mut file = load_file()?;
    file.trial = None;
    save_file(&file)
}

/// 注销激活：清除激活字段与试用字段（注销后需重新激活）
#[tauri::command]
pub fn deactivate() -> Result<(), String> {
    let mut file = load_file()?;
    file.activation = None;
    file.trial = None;
    save_file(&file)?;
    log::info!("[Activation] 已注销激活，需重新激活后使用");
    Ok(())
}

/// 强制计数兜底：start_vad_recording 入口调用。
/// - 已激活：放行且不计数；
/// - 试用中且配额未耗尽：used+1 并持久化；
/// - 试用中且配额耗尽：拒绝录音；
/// - 未激活且未进入试用：拒绝（防绕过）。
pub fn check_and_consume_trial() -> Result<(), String> {
    let mut file = load_file()?;
    if file.activation.is_some() {
        return Ok(());
    }
    let Some(mut trial) = file.trial else {
        return Err("应用未激活，请先激活或进入试用模式".to_string());
    };
    if !trial.enabled {
        return Err("应用未激活，请先激活或进入试用模式".to_string());
    }
    if trial.used >= TRIAL_MAX_USES {
        return Err(format!("试用次数已用完，请激活后继续使用"));
    }
    trial.used = trial.used.saturating_add(1);
    file.trial = Some(trial.clone());
    save_file(&file)?;
    log::info!("[Activation] 试用计数: used={}/{}", trial.used, TRIAL_MAX_USES);
    Ok(())
}

/// 在线激活/续验：POST {code, email, device_id} 到激活服务器
#[tauri::command]
pub async fn activate_online(
    code: String,
    email: String,
    device_id: String,
) -> Result<ActivateResult, String> {
    let url = format!("{}{}", API_BASE_URL, ACTIVATE_PATH);
    let client = reqwest::Client::new();
    let resp = client
        .post(&url)
        .json(&serde_json::json!({
            "code": code,
            "email": email,
            "device_id": device_id,
        }))
        .send()
        .await
        .map_err(|e| format!("无法连接激活服务器，请检查网络后重试。({})", e))?;

    // 服务端 400/403/404 也会返回 JSON 错误体，统一解析
    resp.json::<ActivateResult>()
        .await
        .map_err(|e| format!("服务器响应解析失败，请稍后重试。({})", e))
}

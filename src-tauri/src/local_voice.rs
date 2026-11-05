use serde::{Deserialize, Serialize};
use tauri::AppHandle;

const UNAVAILABLE: &str = "Windows 本人声音运行时尚未接入";

#[derive(Default)]
pub struct LocalVoiceRuntime;

#[derive(Serialize)]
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
    let (model_name, model_size_gb) = match model_id.as_deref() {
        Some("qwen3-tts-0.6b-base-4bit") => ("Qwen3-TTS 0.6B 4bit", 1.8),
        _ => ("Qwen3-TTS 1.7B BF16", 4.6),
    };
    LocalVoiceModelStatus {
        supported: false,
        runtime_ready: false,
        model_ready: false,
        ready: false,
        model_name,
        model_size_gb,
        message: UNAVAILABLE.into(),
    }
}

#[tauri::command]
pub fn local_voice_available() -> bool {
    false
}

#[tauri::command]
pub async fn install_local_voice_runtime() -> Result<LocalVoiceModelStatus, String> {
    Err(UNAVAILABLE.into())
}

#[tauri::command]
pub async fn download_local_voice_model(
    _app: AppHandle,
    _model_id: Option<String>,
) -> Result<LocalVoiceModelStatus, String> {
    Err(UNAVAILABLE.into())
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VoiceResourceSample {
    pressure: u8,
    #[serde(rename = "swapUsedMiB")]
    swap_used_mi_b: f64,
}

#[tauri::command]
pub fn local_voice_resource_sample() -> Result<VoiceResourceSample, String> {
    Err("Windows 声音运行时资源监测尚未接入".into())
}

#[tauri::command]
pub async fn local_voice_prepare(
    _app: AppHandle,
    _profile_id: String,
    _model_id: Option<String>,
) -> Result<(), String> {
    Err(UNAVAILABLE.into())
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
pub fn local_voice_generate(_app: AppHandle, request: GenerateVoice) -> Result<(), String> {
    if request.session_id.is_empty() || request.session_id.len() > 100 ||
        request.utterance_id.is_empty() || request.utterance_id.len() > 100 ||
        request.text.trim().is_empty() || request.text.chars().count() > 600 ||
        (request.language != "zh" && request.language != "en") {
        return Err("译声请求无效".into());
    }
    let _ = request.generation;
    Err(UNAVAILABLE.into())
}

#[tauri::command]
pub async fn local_voice_release(_app: AppHandle) -> Result<(), String> {
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cloned_voice_does_not_claim_windows_readiness() {
        for model in [None, Some("qwen3-tts-0.6b-base-4bit".into())] {
            let status = local_voice_model_status(model);
            assert!(!status.supported && !status.runtime_ready && !status.model_ready && !status.ready);
            assert_eq!(status.message, UNAVAILABLE);
        }
        assert!(!local_voice_available());
    }
}

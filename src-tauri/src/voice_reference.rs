//! Local reference recordings. No upload or synthesis is performed here.
use serde::{Deserialize, Serialize};
use std::{fs, io::Cursor};

#[derive(Serialize, Deserialize)]
pub struct VoiceReference {
    pub id: String,
    pub name: String,
    pub chinese_text: String,
    pub english_text: Option<String>,
}
fn root() -> Result<std::path::PathBuf, String> {
    Ok(crate::paths::user_data_dir()?.join("voice-references"))
}
fn profile_dir(id: &str) -> Result<std::path::PathBuf, String> {
    let id = uuid::Uuid::parse_str(id).map_err(|_| "无效的声音档案编号")?;
    let path = root()?.join(id.to_string());
    if !fs::symlink_metadata(&path).map_err(|_| "声音档案不存在")?.file_type().is_dir() {
        return Err("声音档案目录无效".into());
    }
    Ok(path)
}
fn validate(bytes: &[u8]) -> Result<(), String> {
    if bytes.len() > 12_000_000 { return Err("录音文件过大".into()); }
    let reader = hound::WavReader::new(Cursor::new(bytes)).map_err(|_| "录音不是有效 WAV 文件")?;
    let s = reader.spec();
    if s.channels != 1 || s.bits_per_sample != 16 || s.sample_format != hound::SampleFormat::Int || !(8000..=96000).contains(&s.sample_rate) {
        return Err("录音格式须为单声道 16 位 PCM WAV".into());
    }
    let duration = reader.duration() as f64 / s.sample_rate as f64;
    if !(10.0..=65.0).contains(&duration) { return Err("每段录音须为 10～60 秒".into()); }
    Ok(())
}
#[tauri::command]
pub fn save_voice_reference(name: String, chinese: Vec<u8>, english: Option<Vec<u8>>, chinese_text: String, english_text: Option<String>) -> Result<VoiceReference, String> {
    let name = name.trim().to_string();
    if name.is_empty() || name.chars().count() > 40 || chinese_text.trim().is_empty() || chinese_text.len() > 8000 {
        return Err("请填写声音名称及朗读文本".into());
    }
    validate(&chinese)?;
    if let Some(ref data) = english {
        validate(data)?;
        if english_text.as_ref().map_or(true, |t| t.trim().is_empty() || t.len() > 8000) { return Err("缺少英文朗读文本".into()); }
    }
    let id = uuid::Uuid::new_v4().to_string();
    let base = root()?;
    fs::create_dir_all(&base).map_err(|e| e.to_string())?;
    let staging = base.join(format!(".{}", id));
    fs::create_dir(&staging).map_err(|e| e.to_string())?;
    let profile = VoiceReference { id: id.clone(), name, chinese_text, english_text: if english.is_some() { english_text } else { None } };
    let result = (|| -> Result<(), String> {
        fs::write(staging.join("zh.wav"), chinese).map_err(|e| e.to_string())?;
        if let Some(data) = english { fs::write(staging.join("en.wav"), data).map_err(|e| e.to_string())?; }
        fs::write(staging.join("reference.json"), serde_json::to_vec_pretty(&profile).map_err(|e| e.to_string())?).map_err(|e| e.to_string())?;
        fs::rename(&staging, base.join(&id)).map_err(|e| e.to_string())?;
        Ok(())
    })();
    if result.is_err() { let _ = fs::remove_dir_all(staging); }
    result?;
    Ok(profile)
}
#[tauri::command]
pub fn list_voice_references() -> Result<Vec<VoiceReference>, String> {
    let base = root()?;
    if !base.exists() { return Ok(vec![]); }
    let mut result = vec![];
    for entry in fs::read_dir(base).map_err(|e| e.to_string())? {
        let entry = entry.map_err(|e| e.to_string())?;
        if uuid::Uuid::parse_str(&entry.file_name().to_string_lossy()).is_err() { continue; }
        let text = fs::read(entry.path().join("reference.json")).map_err(|e| e.to_string())?;
        result.push(serde_json::from_slice(&text).map_err(|e| e.to_string())?);
    }
    Ok(result)
}

#[tauri::command]
pub fn rename_voice_reference(id: String, name: String) -> Result<VoiceReference, String> {
    let name = name.trim();
    if name.is_empty() || name.chars().count() > 40 { return Err("声音名称须为 1～40 个字符".into()); }
    let dir = profile_dir(&id)?;
    let path = dir.join("reference.json");
    let mut profile: VoiceReference = serde_json::from_slice(&fs::read(&path).map_err(|e| e.to_string())?)
        .map_err(|e| e.to_string())?;
    if profile.id != id { return Err("声音档案编号不匹配".into()); }
    profile.name = name.to_string();
    let temporary = dir.join("reference.json.tmp");
    fs::write(&temporary, serde_json::to_vec_pretty(&profile).map_err(|e| e.to_string())?)
        .map_err(|e| e.to_string())?;
    if let Err(error) = fs::rename(&temporary, &path) {
        let _ = fs::remove_file(&temporary);
        return Err(format!("重命名失败：{error}"));
    }
    Ok(profile)
}

#[tauri::command]
pub fn delete_voice_reference(id: String) -> Result<(), String> {
    let dir = profile_dir(&id)?;
    let profile: VoiceReference = serde_json::from_slice(&fs::read(dir.join("reference.json"))
        .map_err(|e| e.to_string())?).map_err(|e| e.to_string())?;
    if profile.id != id { return Err("声音档案编号不匹配".into()); }
    trash::delete(dir).map_err(|e| format!("移入废纸篓失败：{e}"))
}

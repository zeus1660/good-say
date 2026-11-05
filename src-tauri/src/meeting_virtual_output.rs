//! Virtual output protocol for translated mono PCM; Windows device routing is pending W5.
//! The conferencing app must separately select that device as its microphone input.
use std::collections::VecDeque;
use std::sync::{atomic::{AtomicBool, Ordering}, Arc, Mutex, OnceLock};
use std::sync::mpsc::Sender;

struct OutputSession {
    id: String,
    shutdown: Sender<()>,
    samples: Arc<Mutex<VecDeque<f32>>>,
    failed: Arc<AtomicBool>,
    output_rate: u32,
    input_rate: u32,
    next_position: f64,
    last_sample: Option<f32>,
}

static OUTPUT: OnceLock<Mutex<Option<OutputSession>>> = OnceLock::new();

fn output() -> &'static Mutex<Option<OutputSession>> {
    OUTPUT.get_or_init(|| Mutex::new(None))
}

#[tauri::command]
pub fn list_meeting_virtual_outputs() -> Result<Vec<String>, String> {
    Ok(Vec::new())
}

#[tauri::command]
pub fn start_meeting_virtual_output(session_id: String, device_name: String) -> Result<(), String> {
    let _ = (session_id, device_name);
    Err("Windows 虚拟输入尚未接入".into())
}

#[tauri::command]
pub fn push_meeting_virtual_audio(session_id: String, pcm: Vec<u8>, sample_rate: u32) -> Result<(), String> {
    if pcm.is_empty() || pcm.len() % 2 != 0 || pcm.len() > 2_000_000 || !(8_000..=96_000).contains(&sample_rate) {
        return Err("译声音频格式无效".into());
    }
    let mut guard = output().lock().map_err(|e| e.to_string())?;
    let session = guard.as_mut().ok_or_else(|| "虚拟输出未启动".to_string())?;
    if session.id != session_id || session.failed.load(Ordering::SeqCst) {
        return Err("虚拟输出会话已失效或设备已断开".into());
    }
    if session.input_rate != sample_rate {
        session.input_rate = sample_rate;
        session.next_position = 0.0;
        session.last_sample = None;
    }
    let mut source = Vec::with_capacity(pcm.len() / 2 + 1);
    if let Some(last) = session.last_sample { source.push(last); }
    source.extend(pcm.chunks_exact(2).map(|pair| i16::from_le_bytes([pair[0], pair[1]]) as f32 / 32768.0));
    if source.len() < 2 { session.last_sample = source.last().copied(); return Ok(()); }
    let last_index = (source.len() - 1) as f64;
    let step = sample_rate as f64 / session.output_rate as f64;
    let mut converted = Vec::new();
    while session.next_position <= last_index {
        let left = session.next_position.floor() as usize;
        let right = (left + 1).min(source.len() - 1);
        let fraction = (session.next_position - left as f64) as f32;
        converted.push(source[left] + (source[right] - source[left]) * fraction);
        session.next_position += step;
    }
    session.next_position -= last_index;
    session.last_sample = source.last().copied();
    let mut queued = session.samples.lock().map_err(|e| e.to_string())?;
    if queued.len() + converted.len() > session.output_rate as usize * 4 {
        return Err("虚拟输出积压超过 4 秒，已停止本轮译声".into());
    }
    queued.extend(converted);
    Ok(())
}

#[tauri::command]
pub fn meeting_virtual_output_pending_ms(session_id: String) -> Result<u64, String> {
    let guard = output().lock().map_err(|e| e.to_string())?;
    let session = guard.as_ref().ok_or_else(|| "虚拟输出未启动".to_string())?;
    if session.id != session_id || session.failed.load(Ordering::SeqCst) {
        return Err("虚拟输出会话已失效或设备已断开".into());
    }
    let queued = session.samples.lock().map_err(|e| e.to_string())?;
    Ok((queued.len() as u64 * 1000) / session.output_rate as u64)
}

#[tauri::command]
pub fn flush_meeting_virtual_output(session_id: String) -> Result<(), String> {
    let guard = output().lock().map_err(|e| e.to_string())?;
    if let Some(session) = guard.as_ref() {
        if session.id == session_id {
            session.samples.lock().map_err(|e| e.to_string())?.clear();
        }
    }
    Ok(())
}

#[tauri::command]
pub fn stop_meeting_virtual_output(session_id: String) -> Result<(), String> {
    let mut guard = output().lock().map_err(|e| e.to_string())?;
    if guard.as_ref().is_some_and(|session| session.id == session_id) {
        if let Some(session) = guard.take() { let _ = session.shutdown.send(()); }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn windows_virtual_output_is_not_reported_as_available() {
        assert!(list_meeting_virtual_outputs().unwrap().is_empty());
        assert!(start_meeting_virtual_output("session".into(), "BlackHole".into()).is_err());
    }
}

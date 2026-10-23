//! Mac pilot: send synthesized mono PCM only to an explicitly selected virtual output.
//! The conferencing app must separately select that device as its microphone input.
use cpal::traits::{DeviceTrait, HostTrait, StreamTrait};
use cpal::{SampleFormat, StreamConfig};
use std::collections::VecDeque;
use std::sync::{atomic::{AtomicBool, Ordering}, Arc, Mutex, OnceLock};
use std::sync::mpsc::{self, Sender};
use std::time::Duration;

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

fn virtual_device(name: &str) -> bool {
    let normalized = name.to_ascii_lowercase();
    normalized.contains("blackhole") || normalized.contains("loopback")
}

#[tauri::command]
pub fn list_meeting_virtual_outputs() -> Result<Vec<String>, String> {
    #[cfg(not(target_os = "macos"))]
    { return Ok(Vec::new()); }
    #[cfg(target_os = "macos")]
    {
        let devices = cpal::default_host().output_devices().map_err(|e| e.to_string())?;
        Ok(devices.filter_map(|device| device.name().ok())
            .filter(|name| virtual_device(name)).collect())
    }
}

#[tauri::command]
pub fn start_meeting_virtual_output(session_id: String, device_name: String) -> Result<(), String> {
    #[cfg(not(target_os = "macos"))]
    { let _ = (session_id, device_name); return Err("当前仅提供 Mac 虚拟输出原型".into()); }
    #[cfg(target_os = "macos")]
    {
        if session_id.is_empty() || !virtual_device(&device_name) {
            return Err("请明确选择受支持的虚拟音频设备".into());
        }
        let samples = Arc::new(Mutex::new(VecDeque::<f32>::new()));
        let callback_samples = Arc::clone(&samples);
        let failed = Arc::new(AtomicBool::new(false));
        let callback_failed = Arc::clone(&failed);
        let (started_tx, started_rx) = mpsc::sync_channel::<Result<u32, String>>(1);
        let (shutdown_tx, shutdown_rx) = mpsc::channel::<()>();
        std::thread::spawn(move || {
            let started = (|| -> Result<(cpal::Stream, u32), String> {
                let device = cpal::default_host().output_devices().map_err(|e| e.to_string())?
                    .find(|device| device.name().ok().as_deref() == Some(device_name.as_str()))
                    .ok_or_else(|| "虚拟音频设备已断开".to_string())?;
                let supported = device.supported_output_configs().map_err(|e| e.to_string())?
                    .filter(|config| config.sample_format() == SampleFormat::F32)
                    .max_by_key(|config| config.max_sample_rate().0)
                    .ok_or_else(|| "此虚拟设备不支持浮点 PCM 输出".to_string())?;
                let rate = 48_000_u32.clamp(supported.min_sample_rate().0, supported.max_sample_rate().0);
                let config = StreamConfig { channels: supported.channels(),
                    sample_rate: cpal::SampleRate(rate), buffer_size: cpal::BufferSize::Default };
                let channels = config.channels as usize;
                let stream = device.build_output_stream(&config, move |data: &mut [f32], _| {
                    if let Ok(mut queued) = callback_samples.lock() {
                        for frame in data.chunks_mut(channels) {
                            let sample = queued.pop_front().unwrap_or(0.0);
                            frame.fill(sample);
                        }
                    } else { data.fill(0.0); }
                }, move |_| { callback_failed.store(true, Ordering::SeqCst); }, None)
                    .map_err(|e| e.to_string())?;
                stream.play().map_err(|e| e.to_string())?;
                Ok((stream, rate))
            })();
            match started {
                Ok((_stream, rate)) => {
                    let _ = started_tx.send(Ok(rate));
                    let _ = shutdown_rx.recv();
                }
                Err(error) => { let _ = started_tx.send(Err(error)); }
            }
        });
        let rate = started_rx.recv_timeout(Duration::from_secs(5))
            .map_err(|_| "虚拟音频设备启动超时，请检查设备连接".to_string())??;
        let mut guard = output().lock().map_err(|e| e.to_string())?;
        *guard = Some(OutputSession { id: session_id, shutdown: shutdown_tx, samples, failed,
            output_rate: rate, input_rate: 0, next_position: 0.0, last_sample: None });
        Ok(())
    }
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

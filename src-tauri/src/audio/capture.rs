use anyhow::Result;
use cpal::traits::{DeviceTrait, HostTrait, StreamTrait};
use cpal::{Device, Sample, SizedSample};
use std::sync::{
    atomic::{AtomicBool, Ordering},
    mpsc, Arc, Mutex,
};
use std::time::Duration;
use tauri::{AppHandle, Emitter, Manager};

use super::input_source::{InputSource, MixWeights};
use super::aec::NlmsAec;
use super::stream_router::{StreamCmd, StreamRouter};
use super::streaming::{run_stream_worker, StreamingTextEvent, TrackSource};
use super::{
    SensitivityLevel, SileroVad, SmoothedVad, VadFrame, VoiceActivityDetector, WHISPER_SAMPLE_RATE,
};
#[cfg(target_os = "macos")]
use super::system_capture::{needs_system_capture, SystemCapture};
use crate::backends::probe_gguf_capabilities;
use std::path::PathBuf;

// ============================================================================
// 常量定义
// ============================================================================

/// Maximum time to wait for audio chunks before considering the stream dead
const MAX_RECV_TIMEOUT_MS: u64 = 5000;

/// Soft threshold: after this duration, VAD becomes extremely sensitive
/// (minimal hangover tolerance for finding any pause to segment)
/// Set to 10s to give a 5-second window (10-15s) to find a pause before hard threshold
const SOFT_THRESHOLD_SECS: f64 = 10.0;

/// Hard threshold: force segment if exceeded, regardless of VAD state
/// This is the last resort - should rarely trigger if soft threshold works correctly
const HARD_THRESHOLD_SECS: f64 = 15.0;

// ============================================================================
// Partial/Final 实时转录常量
// ============================================================================

/// Partial 识别触发间隔（样本数）
/// 4000 样本 @ 16kHz = 0.25 秒
const PARTIAL_INTERVAL_SAMPLES: usize = 4000;

/// 最大并行识别任务数
/// 单 Worker 模式：避免多线程竞争 Session 锁
const MAX_PARALLEL_RECOGNITIONS: usize = 1;

/// 待处理任务队列最大容量
const MAX_PENDING_QUEUE_SIZE: usize = 8;

// ============================================================================
// Partial/Final 事件结构定义
// ============================================================================

/// Partial 识别结果事件
#[derive(Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct StreamingPartialEvent {
    /// 语音片段索引
    segment_index: u32,
    /// 版本号（递增，用于防止旧结果覆盖新结果）
    version: u32,
    /// 识别文本
    text: String,
    /// 开始时间（毫秒）
    start_ms: u64,
    /// 结束时间（毫秒）
    end_ms: u64,
    /// 来源轨标识：mic / system / mixed（方案 C；单轨分段模式按当前输入源标记）
    source: String,
}

/// Final 识别结果事件
#[derive(Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct StreamingFinalEvent {
    session_id: Option<String>,
    confirmed: bool,
    /// 语音片段索引
    segment_index: u32,
    /// 版本号（递增，用于防止旧结果覆盖新结果）
    version: u32,
    /// 识别文本
    text: String,
    /// 开始时间（毫秒）
    start_ms: u64,
    /// 结束时间（毫秒）
    end_ms: u64,
    /// 来源轨标识：mic / system / mixed（方案 C；单轨分段模式按当前输入源标记）
    source: String,
}

/// 识别任务类型
#[derive(Clone, Copy, PartialEq, Debug)]
enum RecognitionKind {
    Partial,
    Final,
}

/// 识别任务
struct RecognitionTask {
    session_id: Option<String>,
    /// 音频样本
    samples: Vec<f32>,
    /// 任务类型
    kind: RecognitionKind,
    /// 片段索引
    segment_index: u32,
    /// 版本号（递增，用于防止旧结果覆盖新结果）
    version: u32,
    /// 开始时间（毫秒）
    start_ms: u64,
    /// 结束时间（毫秒）
    end_ms: u64,
    /// 来源轨标识：mic / system / mixed（方案 C 透传）
    source: String,
}

/// 识别结果
struct RecognitionResult {
    session_id: Option<String>,
    /// 任务类型
    kind: RecognitionKind,
    /// 片段索引
    segment_index: u32,
    /// 版本号
    version: u32,
    /// 识别文本
    text: String,
    /// 开始时间（毫秒）
    start_ms: u64,
    /// 结束时间（毫秒）
    end_ms: u64,
    /// 来源轨标识：mic / system / mixed（方案 C 透传）
    source: String,
}

/// 输入源 → 事件 source 标识（单轨分段模式按当前输入源标记；双轨由 streaming.rs 按轨标记）
fn source_tag_of(input_source: InputSource) -> &'static str {
    match input_source {
        InputSource::Mic => "mic",
        InputSource::System => "system",
        InputSource::Mixed => "mixed",
    }
}

/// 待处理的识别任务队列
/// - 同 segment_index 的任务只保留最新的（替换旧任务）
/// - 队列满时替换尾部任务
struct PendingTaskQueue {
    /// 任务列表
    tasks: Vec<RecognitionTask>,
    /// 最大容量
    max_size: usize,
}

impl PendingTaskQueue {
    fn new(max_size: usize) -> Self {
        Self {
            tasks: Vec::with_capacity(max_size),
            max_size,
        }
    }

    /// 推入新任务
    /// - 如果队列中有同 index 的任务，替换它
    /// - 否则追加到队列
    /// - 队列满时替换尾部
    fn push(&mut self, task: RecognitionTask) {
        let segment_index = task.segment_index;

        // 查找同 segment_index 的任务
        for i in 0..self.tasks.len() {
            if self.tasks[i].segment_index == segment_index {
                // 找到了同 index 的任务，替换
                self.tasks[i] = task;
                log::debug!(
                    "[Queue] Replaced task with same index: {}, queue size: {}",
                    segment_index,
                    self.tasks.len()
                );
                return;
            }
        }

        // 没找到同 index 的任务
        if self.tasks.len() >= self.max_size {
            // 队列满，替换尾部
            self.tasks.pop();
            log::debug!("[Queue] Queue full, replaced tail task");
        }

        self.tasks.push(task);
        log::debug!("[Queue] Added new task, queue size: {}", self.tasks.len());
    }

    /// 取出下一个任务（从头部）
    fn pop(&mut self) -> Option<RecognitionTask> {
        if self.tasks.is_empty() {
            None
        } else {
            Some(self.tasks.remove(0))
        }
    }

    /// 队列是否为空
    fn is_empty(&self) -> bool {
        self.tasks.is_empty()
    }

    /// 清空队列
    fn clear(&mut self) {
        self.tasks.clear();
    }
}

/// 样本数转毫秒
#[inline]
fn samples_to_ms(samples: usize) -> u64 {
    (samples as f64 / 16000.0 * 1000.0) as u64
}

/// Internal command for the audio worker thread
enum Cmd {
    Start(String), // scene_id
    Stop(mpsc::Sender<Vec<f32>>),
    Cancel,
    Shutdown,
    SetStreamingMode(bool),
    SetInputSource(InputSource),
    SetMixWeights(f32, f32), // (system, mic)
    SetDualTrack(bool),      // 方案 C：双引擎双轨独立转写开关
}

/// Audio chunk from the capture callback
enum AudioChunk {
    Samples(Vec<f32>),
    SystemSamples(Vec<f32>),
    EndOfStream,
}

/// Audio capture with VAD integration
pub struct AudioCapture {
    device: Option<Device>,
    cmd_tx: Option<mpsc::Sender<Cmd>>,
    worker_handle: Option<std::thread::JoinHandle<()>>,
    vad: Option<Arc<Mutex<Box<dyn VoiceActivityDetector>>>>,
    app_handle: AppHandle,
    /// 当前输入源模式（会议同传用）
    input_source: InputSource,
    /// 混音权重（系统声 / 麦克风）
    mix_weights: Mutex<MixWeights>,
    /// 系统声音采集器（仅 macOS；保持 Option 以在非 mac 平台为空）
    #[cfg(target_os = "macos")]
    system_capture: Option<Mutex<Option<SystemCapture>>>,
}

impl AudioCapture {
    /// Create a new audio capture instance
    ///
    /// # Arguments
    /// * `app_handle` - Tauri app handle for emitting events
    /// * `vad_model_path` - Path to the Silero VAD model file
    pub fn new(app_handle: AppHandle, vad_model_path: &str) -> Result<Self> {
        let start_time = std::time::Instant::now();
        log::info!("[TIMING] [Capture] AudioCapture::new() 入口 - at: {}ms (from start: 0ms)", std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_millis());

        // Initialize Silero VAD with hysteresis mechanism
        // threshold=0.5: enter speech state when prob > 0.5
        // neg_threshold=0.35: exit speech state when prob < 0.35
        // Hysteresis band (0.35-0.5): state unchanged, prevents flickering
        let vad_start = std::time::Instant::now();
        let silero = SileroVad::new(vad_model_path, 0.5, 0.35)
            .map_err(|e| anyhow::anyhow!("Failed to create SileroVad: {}", e))?;
        log::info!("[TIMING] [Capture] SileroVad::new() 完成 - elapsed: {}ms (vad初始化耗时: {}ms)", start_time.elapsed().as_millis(), vad_start.elapsed().as_millis());

        // Wrap with SmoothedVad for temporal smoothing
        // Prefill: 8 frames (256ms) - capture speech onset, prevent word swallowing
        // Hangover: 10 frames (320ms) - tolerate natural pauses, but segment earlier to avoid hard threshold
        // Onset: 2 frames (64ms) - require consecutive voice frames
        let smoothed_vad = SmoothedVad::new(Box::new(silero), 8, 10, 2);

        log::info!("[TIMING] [Capture] AudioCapture::new() 完成 - elapsed: {}ms", start_time.elapsed().as_millis());

        Ok(AudioCapture {
            device: None,
            cmd_tx: None,
            worker_handle: None,
            vad: Some(Arc::new(Mutex::new(Box::new(smoothed_vad)))),
            app_handle,
            input_source: InputSource::Mic,
            mix_weights: Mutex::new(MixWeights::default()),
            #[cfg(target_os = "macos")]
            system_capture: None,
        })
    }

    /// Open the microphone and start the worker thread
    pub fn open(&mut self) -> Result<()> {
        let start_time = std::time::Instant::now();
        log::info!("[TIMING] [Capture] AudioCapture::open() 入口 - at: {}ms (from start: 0ms)", std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_millis());

        if self.worker_handle.is_some() {
            log::info!("[TIMING] [Capture] open() 已打开，跳过 - elapsed: 0ms");
            return Ok(()); // Already open
        }

        let (sample_tx, sample_rx) = mpsc::channel::<AudioChunk>();
        let (cmd_tx, cmd_rx) = mpsc::channel::<Cmd>();
        let (init_tx, init_rx) = mpsc::sync_channel::<Result<(), String>>(1);

        // 系统声音通道：无论当前输入源为何都预先创建，保证后续可动态切换
        #[cfg(target_os = "macos")]
        let (sys_tx, sys_rx) = mpsc::channel::<Vec<f32>>();
        #[cfg(not(target_os = "macos"))]
        let (_sys_tx, sys_rx) = mpsc::channel::<Vec<f32>>();
        #[cfg(target_os = "macos")]
        {
            let sys_capture = SystemCapture::new(sys_tx);
            self.system_capture = Some(Mutex::new(Some(sys_capture)));
        }

        // 仅系统声音模式不要求麦克风设备存在
        let device = if self.input_source == InputSource::System {
            None
        } else {
            let host = cpal::default_host();
            let dev = host
                .default_input_device()
                .ok_or_else(|| anyhow::anyhow!("No input device found"))?;
            log::info!(
                "[TIMING] [Capture] 获取默认音频设备 - elapsed: {}ms",
                start_time.elapsed().as_millis()
            );
            Some(dev)
        };

        let thread_device = device.clone();
        let vad = self.vad.clone();
        let app_handle = self.app_handle.clone();
        let input_source = self.input_source;
        let mix_weights = *self.mix_weights.lock().unwrap();

        let worker = std::thread::spawn(move || {
            let stop_flag = Arc::new(AtomicBool::new(false));
            let stop_flag_for_stream = stop_flag.clone();

            let init_result = (|| -> Result<(Option<cpal::Stream>, u32), String> {
                if input_source == InputSource::System {
                    // 仅系统声音模式：不打开麦克风，消费者直接用 16kHz 系统音频
                    return Ok((None, WHISPER_SAMPLE_RATE as u32));
                }
                let mic_device = thread_device
                    .as_ref()
                    .ok_or_else(|| "No input device found".to_string())?;
                let config = AudioCapture::get_preferred_config(mic_device)
                    .map_err(|e| format!("Failed to fetch preferred config: {e}"))?;

                let sample_rate = config.sample_rate().0;
                let channels = config.channels() as usize;

                log::info!(
                    "Using device: {:?}\nSample rate: {} (device native, no WASAPI clock change)\nChannels: {}\nFormat: {:?}",
                    mic_device.name(),
                    sample_rate,
                    channels,
                    config.sample_format()
                );

                let stream = match config.sample_format() {
                    cpal::SampleFormat::I16 => AudioCapture::build_stream::<i16>(
                        mic_device,
                        &config,
                        sample_tx.clone(),
                        channels,
                        stop_flag_for_stream.clone(),
                    )
                    .map_err(|e| format!("Failed to build input stream: {e}"))?,
                    cpal::SampleFormat::I32 => AudioCapture::build_stream::<i32>(
                        mic_device,
                        &config,
                        sample_tx.clone(),
                        channels,
                        stop_flag_for_stream.clone(),
                    )
                    .map_err(|e| format!("Failed to build input stream: {e}"))?,
                    cpal::SampleFormat::F32 => AudioCapture::build_stream::<f32>(
                        mic_device,
                        &config,
                        sample_tx.clone(),
                        channels,
                        stop_flag_for_stream.clone(),
                    )
                    .map_err(|e| format!("Failed to build input stream: {e}"))?,
                    sample_format => {
                        return Err(format!("Unsupported sample format: {sample_format:?}"));
                    }
                };

                stream
                    .play()
                    .map_err(|e| format!("Failed to start microphone stream: {e}"))?;

                Ok((Some(stream), sample_rate))
            })();

            match init_result {
                Ok((stream, sample_rate)) => {
                    let _ = init_tx.send(Ok(()));
                    run_consumer(
                        sample_rate,
                        vad,
                        sample_rx,
                        sys_rx,
                        cmd_rx,
                        app_handle,
                        stop_flag,
                        input_source,
                        mix_weights,
                    );
                    if let Some(s) = stream {
                        drop(s);
                    }
                }
                Err(error_message) => {
                    log::error!("{error_message}");
                    let _ = init_tx.send(Err(error_message));
                }
            }
        });

        match init_rx.recv() {
            Ok(Ok(())) => {
                self.device = device;
                self.cmd_tx = Some(cmd_tx);
                self.worker_handle = Some(worker);
                log::info!("[TIMING] [Capture] AudioCapture::open() 完成 - elapsed: {}ms", start_time.elapsed().as_millis());
                Ok(())
            }
            Ok(Err(error_message)) => {
                let _ = worker.join();
                Err(anyhow::anyhow!("{}", error_message))
            }
            Err(recv_error) => {
                let _ = worker.join();
                Err(anyhow::anyhow!(
                    "Failed to initialize microphone worker: {recv_error}"
                ))
            }
        }
    }

    /// Start recording with scene_id
    pub fn start(&self, scene_id: &str) -> Result<()> {
        let start_time = std::time::Instant::now();
        log::info!("[TIMING] [Capture] AudioCapture::start() 入口 - at: {}ms (from start: 0ms)", std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_millis());

        // 根据当前输入源启停系统声音采集（mic 模式停、system/mixed 模式起）
        self.apply_system_capture_for_source()
            .map_err(|e| anyhow::anyhow!(e))?;

        if let Some(tx) = &self.cmd_tx {
            tx.send(Cmd::Start(scene_id.to_string()))?;
        }
        log::info!("[TIMING] [Capture] AudioCapture::start() 完成 - elapsed: {}ms", start_time.elapsed().as_millis());
        Ok(())
    }

    /// Stop recording and return the captured audio samples
    pub fn stop(&self) -> Result<Vec<f32>> {
        let (resp_tx, resp_rx) = mpsc::channel();
        if let Some(tx) = &self.cmd_tx {
            tx.send(Cmd::Stop(resp_tx))?;
        }
        Ok(resp_rx.recv()?)
    }

    /// Cancel recording and discard all audio samples
    pub fn cancel(&self) -> Result<()> {
        if let Some(tx) = &self.cmd_tx {
            tx.send(Cmd::Cancel)?;
        }
        Ok(())
    }

    /// Close the microphone stream
    pub fn close(&mut self) -> Result<()> {
        if let Some(tx) = self.cmd_tx.take() {
            let _ = tx.send(Cmd::Shutdown);
        }
        if let Some(h) = self.worker_handle.take() {
            let _ = h.join();
        }
        self.device = None;
        // 停止系统声音采集
        #[cfg(target_os = "macos")]
        if let Some(sys_mutex) = self.system_capture.take() {
            if let Ok(mut guard) = sys_mutex.lock() {
                if let Some(sys) = guard.as_mut() {
                    sys.stop();
                }
            }
        }
        Ok(())
    }

    /// 设置输入源模式（mic / system / mixed）
    ///
    /// 会同步更新 worker 内的输入源，并在录音中动态启停系统声音采集。
    pub fn set_input_source(&mut self, source: InputSource) -> Result<()> {
        self.input_source = source;
        self.apply_system_capture_for_source()
            .map_err(|e| anyhow::anyhow!(e))?;
        if let Some(tx) = &self.cmd_tx {
            let _ = tx.send(Cmd::SetInputSource(source));
        }
        Ok(())
    }

    /// 设置混音权重（系统声 / 麦克风），范围 0-1
    pub fn set_mix_weights(&self, system: f32, mic: f32) -> Result<()> {
        let weights = MixWeights {
            system: system.clamp(0.0, 1.0),
            mic: mic.clamp(0.0, 1.0),
        };
        if let Ok(mut w) = self.mix_weights.lock() {
            *w = weights;
        }
        if let Some(tx) = &self.cmd_tx {
            let _ = tx.send(Cmd::SetMixWeights(weights.system, weights.mic));
        }
        Ok(())
    }

    /// 查询当前输入源
    pub fn input_source(&self) -> InputSource {
        self.input_source
    }

    /// 设置双引擎双轨独立转写开关（方案 C）
    ///
    /// 开启后 mixed 模式将同时启动 mic / system 两条独立转写轨
    /// （各自独立 worker + 独立模型实例），由前端按 B 策略合并展示。
    pub fn set_dual_track(&self, enabled: bool) -> Result<()> {
        if let Some(tx) = &self.cmd_tx {
            tx.send(Cmd::SetDualTrack(enabled))?;
        }
        // When the worker is closed, AppState retains the requested value and
        // start_vad_recording reapplies it after open().
        Ok(())
    }

    /// 根据当前输入源启停系统声音采集（幂等）
    fn apply_system_capture_for_source(&self) -> Result<(), String> {
        #[cfg(target_os = "macos")]
        {
            if let Some(sys_mutex) = &self.system_capture {
                let mut guard = sys_mutex
                    .lock()
                    .map_err(|e| format!("Failed to lock system capture: {e}"))?;
                let need = needs_system_capture(self.input_source);
                match guard.as_mut() {
                    Some(sys) if need => {
                        if !sys.is_running() {
                            sys.start()?;
                        }
                    }
                    Some(sys) if !need => {
                        if sys.is_running() {
                            sys.stop();
                        }
                    }
                    _ => {}
                }
            }
        }
        Ok(())
    }

    /// Check if microphone is open and ready
    pub fn is_open(&self) -> bool {
        self.worker_handle.is_some()
    }

    /// Set streaming transcription mode
    pub fn set_streaming_mode(&self, enabled: bool) -> Result<()> {
        if let Some(tx) = &self.cmd_tx {
            tx.send(Cmd::SetStreamingMode(enabled))?;
        }
        Ok(())
    }

    fn build_stream<T>(
        device: &cpal::Device,
        config: &cpal::SupportedStreamConfig,
        sample_tx: mpsc::Sender<AudioChunk>,
        channels: usize,
        stop_flag: Arc<AtomicBool>,
    ) -> Result<cpal::Stream, cpal::BuildStreamError>
    where
        T: Sample + SizedSample + Send + 'static,
        f32: cpal::FromSample<T>,
    {
        let mut output_buffer = Vec::new();
        let mut eos_sent = false;

        let stream_cb = move |data: &[T], _: &cpal::InputCallbackInfo| {
            if stop_flag.load(Ordering::Relaxed) {
                if !eos_sent {
                    let _ = sample_tx.send(AudioChunk::EndOfStream);
                    eos_sent = true;
                }
                return;
            }
            eos_sent = false;

            output_buffer.clear();

            // Convert to mono f32
            if channels == 1 {
                output_buffer.extend(data.iter().map(|&sample| sample.to_sample::<f32>()));
            } else {
                let frame_count = data.len() / channels;
                output_buffer.reserve(frame_count);

                for frame in data.chunks_exact(channels) {
                    let mono_sample = frame
                        .iter()
                        .map(|&sample| sample.to_sample::<f32>())
                        .sum::<f32>()
                        / channels as f32;
                    output_buffer.push(mono_sample);
                }
            }

            if sample_tx
                .send(AudioChunk::Samples(output_buffer.clone()))
                .is_err()
            {
                log::error!("Failed to send samples");
            }
        };

        device
            .build_input_stream(
                &config.clone().into(),
                stream_cb,
                |err| log::error!("Stream error: {}", err),
                None,
            )
            .map_err(Into::into)
    }

    fn get_preferred_config(device: &cpal::Device) -> Result<cpal::SupportedStreamConfig> {
        // Use device default — do NOT force 16kHz, which changes WASAPI shared-mode
        // clock and causes audio drift in other apps (video playback desync).
        // Resampling to 16kHz is handled by FrameResampler in the consumer loop.
        Ok(device.default_input_config()?)
    }
}

impl Drop for AudioCapture {
    fn drop(&mut self) {
        let _ = self.close();
    }
}

/// Consumer loop that processes audio frames with VAD
fn run_consumer(
    in_sample_rate: u32,
    vad: Option<Arc<Mutex<Box<dyn VoiceActivityDetector>>>>,
    sample_rx: mpsc::Receiver<AudioChunk>,
    system_rx: mpsc::Receiver<Vec<f32>>,
    cmd_rx: mpsc::Receiver<Cmd>,
    app_handle: AppHandle,
    stop_flag: Arc<AtomicBool>,
    input_source: InputSource,
    mix_weights: MixWeights,
) {
    // ===== 多音频源（输入源路由）状态 =====
    let mut input_source = input_source;
    let mut mix_weights = mix_weights;
    /// 系统声音 16kHz 待混音缓冲（mixed 模式暂存；system 模式直通 resampler）
    let mut system_pending: Vec<f32> = Vec::new();

    /// AEC：mixed 模式下消除扬声器回授（参考 = 系统声音轨，尾部 150ms）
    let mut aec = NlmsAec::new(WHISPER_SAMPLE_RATE as u32, 150);

    let mut frame_resampler = FrameResampler::new(
        in_sample_rate as usize,
        WHISPER_SAMPLE_RATE,
        Duration::from_millis(32), // v6.x models use 512 samples = 32ms at 16kHz
    );

    let mut processed_samples = Vec::<f32>::new();
    let mut recording = false;
    let mut last_vad_status = false;

    // Streaming transcription state (StreamRouter + worker thread)
    let mut stream_router: Option<Arc<StreamRouter>> = None;
    let mut stream_active: Arc<AtomicBool>;
    let mut stream_worker_handle: Option<std::thread::JoinHandle<()>> = None;
    // 方案 C 双引擎双轨状态（mic / system 各自独立 router + worker + active）
    let mut mic_stream_router: Option<Arc<StreamRouter>> = None;
    let mut mic_stream_active: Option<Arc<AtomicBool>> = None;
    let mut mic_stream_worker: Option<std::thread::JoinHandle<()>> = None;
    let mut sys_stream_router: Option<Arc<StreamRouter>> = None;
    let mut sys_stream_active: Option<Arc<AtomicBool>> = None;
    let mut sys_stream_worker: Option<std::thread::JoinHandle<()>> = None;
    // 双轨开关（由 set_dual_track 命令下发；当前录音是否实际运行双轨）
    let mut dual_track = false;
    let mut dual_track_active = false;
    let mut streaming_mode = false;
    let mut use_streaming_channel = false; // 是否使用流式通道（基于模型能力）
    let mut segment_buffer = Vec::<f32>::new(); // Current segment being collected
    let mut in_speech_segment = false; // Track if we're currently in a speech segment
    let mut soft_threshold_active = false; // Track if we've exceeded soft threshold (30s)
                                           // After soft threshold, we actively look for any pause (breath, swallowing) to segment

    // 全量录音 buffer（共享 Arc，供 Worker 提取分段）
    let full_recording: Arc<Mutex<Vec<f32>>> = Arc::new(Mutex::new(Vec::new()));
    let mut current_scene_id: String = String::new(); // 当前场景 ID
    let mut current_meeting_session_id: Option<String> = None;
    let mut recording_start_time: Option<std::time::Instant> = None; // 录音开始时间（用于计算总时长）

    // ===== Partial/Final 实时转录状态变量 =====
    /// 当前语音片段索引
    let mut partial_segment_index: u32 = 0;

    /// 版本号计数器（递增，用于防止旧结果覆盖新结果）
    let mut recognition_version: u32 = 0;

    /// 下一次 Partial 触发的样本位置
    let mut next_partial_sample: usize = 0;

    /// 语音开始的样本位置
    let mut speech_start_sample: usize = 0;

    /// 总共处理的样本数
    let mut total_samples_processed: usize = 0;

    /// 是否正在语音中
    let mut speech_started: bool = false;

    /// 识别结果接收通道
    let (recognition_tx, recognition_rx): (mpsc::Sender<RecognitionResult>, mpsc::Receiver<RecognitionResult>) = mpsc::channel();

    /// 当前活跃的识别线程数量
    let mut active_recognition_threads: usize = 0;

    /// 待处理的识别任务队列
    let mut pending_queue = PendingTaskQueue::new(MAX_PENDING_QUEUE_SIZE);

    /// Helper function to reset VAD sensitivity to Normal mode
    /// Returns true if sensitivity was reset, false if already normal
    fn reset_vad_sensitivity(
        soft_threshold_active: &mut bool,
        vad: &Option<Arc<Mutex<Box<dyn VoiceActivityDetector>>>>,
        context: &str,
    ) -> bool {
        if *soft_threshold_active {
            *soft_threshold_active = false;
            if let Some(vad_arc) = vad {
                let mut det = vad_arc.lock().unwrap();
                det.adjust_sensitivity(SensitivityLevel::Normal);
            }
            log::info!(
                "[Streaming] {}: VAD sensitivity restored to Normal",
                context
            );
            true
        } else {
            false
        }
    }

    /// 生成并行识别任务（用于 Partial/Final 实时转录）
    fn spawn_recognition_task(
        tx: &mpsc::Sender<RecognitionResult>,
        task: RecognitionTask,
        app_handle: &AppHandle,
        scene_id: &str,
    ) {
        let tx = tx.clone();
        let app_handle = app_handle.clone();
        let scene_id = scene_id.to_string();
        let segment_index = task.segment_index;
        let session_id = task.session_id.clone();
        let version = task.version;
        let kind = task.kind;
        let start_ms = task.start_ms;
        let end_ms = task.end_ms;
        let source = task.source.clone();
        let samples = task.samples;
        let audio_ms = (samples.len() / 16) as u64;

        std::thread::spawn(move || {
            let task_start = std::time::Instant::now();
            log::debug!(
                "[RecognitionTask] 🟠 任务启动: segment={}, kind={:?}, 音频 {}ms",
                segment_index, kind, audio_ms
            );

            // 获取 AppServices
            let services = app_handle.try_state::<crate::config::AppServices>();

            let text = if let Some(services) = services {
                match crate::commands::transcribe::transcribe_samples_internal(
                    &services,
                    &samples,
                    &scene_id,
                    Some(&app_handle),
                ) {
                    Ok(result) => {
                        // 记录性能数据
                        if let Some(perf_state) = app_handle.try_state::<crate::commands::performance::PerformanceState>() {
                            perf_state.0.record(
                                &result.model_id,
                                &result.device,
                                result.audio_duration_ms as f64 / 1000.0,
                                result.transcribe_time_ms as f64 / 1000.0,
                            );
                        }
                        result.text
                    }
                    Err(e) => {
                        log::error!("[Partial/Final] Recognition error: {}", e);
                        // 发送错误事件到前端
                        super::streaming::emit_streaming_error(&app_handle, &e);
                        String::new()
                    }
                }
            } else {
                log::error!("[Partial/Final] AppServices not available");
                String::new()
            };

            let total_ms = task_start.elapsed().as_millis();
            log::debug!(
                "[RecognitionTask] 🟢 任务完成: segment={}, 总耗时 {}ms (音频 {}ms, 比值 {:.2}x)",
                segment_index, total_ms, audio_ms,
                total_ms as f64 / audio_ms.max(1) as f64
            );

            let result = RecognitionResult {
                session_id,
                kind,
                segment_index,
                version,
                text,
                start_ms,
                end_ms,
                source,
            };

            if tx.send(result).is_err() {
                log::error!("[Partial/Final] Failed to send recognition result");
            }
        });
    }

    fn handle_frame(
        samples: &[f32],
        recording: bool,
        vad: &Option<Arc<Mutex<Box<dyn VoiceActivityDetector>>>>,
        out_buf: &mut Vec<f32>,
    ) -> Option<(bool, usize)> {
        // 返回 (is_voice, 新增数据长度)
        if !recording {
            return None;
        }

        let prev_len = out_buf.len();

        if let Some(vad_arc) = vad {
            let mut det = vad_arc.lock().unwrap();
            let result = det.push_frame(samples);
            match result {
                Ok(VadFrame::Speech(buf)) => {
                    out_buf.extend_from_slice(buf);
                    Some((true, out_buf.len() - prev_len))
                }
                Ok(VadFrame::Noise) => Some((false, 0)),
                Err(e) => {
                    log::error!("[VAD] push_frame error: {:?}", e);
                    // Fallback: treat as speech to avoid losing audio
                    out_buf.extend_from_slice(samples);
                    Some((true, out_buf.len() - prev_len))
                }
            }
        } else {
            out_buf.extend_from_slice(samples);
            Some((true, out_buf.len() - prev_len))
        }
    }

    /// Get duration in seconds from sample count
    fn get_duration_secs(samples: &[f32]) -> f64 {
        samples.len() as f64 / WHISPER_SAMPLE_RATE as f64
    }

    loop {
        // 先收集系统声音队列（mixed 模式进待混音缓冲；system 模式直通 resampler）
        let mut pending_raw: Vec<Vec<f32>> = Vec::new();
        while let Ok(sys) = system_rx.try_recv() {
            if input_source == InputSource::System {
                pending_raw.push(sys);
            } else {
                system_pending.extend_from_slice(&sys);
            }
        }

        // 麦克风通道：仅 mic/mixed 模式有数据；system 模式短超时空转等待系统音频
        let chunk = match sample_rx.recv_timeout(Duration::from_millis(if input_source
            == InputSource::Mic
        {
            MAX_RECV_TIMEOUT_MS
        } else {
            200
        })) {
            Ok(c) => Some(c),
            Err(mpsc::RecvTimeoutError::Timeout) => {
                if input_source == InputSource::Mic {
                    log::error!(
                        "Audio stream timeout after {}ms - stream may be dead",
                        MAX_RECV_TIMEOUT_MS
                    );
                    break;
                }
                // 系统/混合模式：麦克风通道可无数据，继续等待
                None
            }
            Err(mpsc::RecvTimeoutError::Disconnected) => {
                log::info!("Audio stream disconnected");
                break;
            }
        };

        if let Some(c) = chunk {
            match c {
                AudioChunk::Samples(s) => pending_raw.push(s),
                AudioChunk::SystemSamples(s) => {
                    // 系统采集回调推来的 16k 数据（仅 system/mixed 模式存在）
                    if input_source == InputSource::System {
                        pending_raw.push(s);
                    } else {
                        system_pending.extend_from_slice(&s);
                    }
                }
                AudioChunk::EndOfStream => {}
            }
        }

        if pending_raw.is_empty() {
            continue;
        }

        // Process audio frames through VAD
        for raw in pending_raw {
            frame_resampler.push(&raw, &mut |frame: &[f32]| {
                // 方案 C 双轨：mic / system 独立缓冲（mixed+双轨时填充，否则为空）
                let mut mic_buf: Vec<f32> = Vec::new();
                let mut sys_buf: Vec<f32> = Vec::new();
                // 混合模式：麦克风帧先过 AEC（参考=系统轨）消除扬声器回授，再与系统声音加权混音
                let mixed_buf: Vec<f32>;
                let frame: &[f32] = if input_source == InputSource::Mixed && recording {
                    let sys = take_from_pending(&mut system_pending, frame.len());
                    let (w_sys, w_mic) = mix_weights.normalized();
                    let mut aec_out: Vec<f32> = Vec::with_capacity(frame.len());
                    aec.process(frame, &sys, &mut aec_out);
                    // 双轨独立转写：mic 轨 = AEC 去回授后的麦克风信号，
                    // system 轨 = 系统声音原始信号（两轨均不再混音，各自独立转写）
                    mic_buf = aec_out.clone();
                    sys_buf = sys.clone();
                    mixed_buf = aec_out
                        .iter()
                        .zip(sys.iter())
                        .map(|(m, s)| (m * w_mic + s * w_sys).clamp(-1.0, 1.0))
                        .collect();
                    &mixed_buf
                } else {
                    frame
                };
                log::debug!("[VAD] Frame generated: {} samples", frame.len());
            if let Some((is_voice, added_len)) = handle_frame(frame, recording, &vad, &mut processed_samples) {
                // 【分流逻辑】根据 use_streaming_channel 决定处理方式
                // use_streaming_channel = true: 流式模式，跳过分段逻辑，直接送入流式模型
                // streaming_mode = true: 分段模式，使用 VAD 分段后批量转录
                if use_streaming_channel && recording {
                    // 流式模式：发送所有音频帧到模型，不做 VAD 过滤
                    // VAD 只用于驱动 UI 动效（见后面的 vad-status 发送逻辑）
                    // 模型需要静音帧来判断语音边界和进行正确的流式识别
                    // 直接使用回调中的 frame 参数，而不是从 processed_samples 提取
                    log::debug!("[Streaming] Feeding frame: {} samples", frame.len());
                    // 流式识别直接把帧交给 router；这里没有读取全量缓存的路径。
                    // 不保留整场会议的 PCM，避免长时间同传时内存持续增长。
                    // 输入到 StreamRouter（所有帧都发送，包括静音帧）
                    if let Some(ref router) = stream_router {
                        router.feed(frame);
                    }
                    // 方案 C 双轨：独立 mic / system 轨各自 feed 独立 router
                    if dual_track_active {
                        if let Some(ref r) = mic_stream_router {
                            if !mic_buf.is_empty() {
                                r.feed(&mic_buf);
                            }
                        }
                        if let Some(ref r) = sys_stream_router {
                            if !sys_buf.is_empty() {
                                r.feed(&sys_buf);
                            }
                        }
                    }
                } else if streaming_mode && recording {
                    // 分段模式：现有逻辑（完全保持不变）
                    if is_voice && added_len > 0 {
                        // 从 processed_samples 中提取新增的数据（包含 prefill 缓冲）
                        // 这确保了 onset 触发时的 prefill 缓冲被包含在 segment 中
                        let start_idx = processed_samples.len() - added_len;
                        let new_samples = &processed_samples[start_idx..];
                        segment_buffer.extend_from_slice(new_samples);

                        // 累积音频到全量录音 buffer（供 Worker 提取分段）
                        full_recording.lock().unwrap().extend_from_slice(new_samples);

                        in_speech_segment = true;

                        // ===== Partial/Final: 检测语音开始 =====
                        if !speech_started {
                            speech_started = true;
                            speech_start_sample = total_samples_processed;
                            next_partial_sample = total_samples_processed + PARTIAL_INTERVAL_SAMPLES;
                            log::debug!("[Partial/Final] Speech started at sample {}, next_partial={}", speech_start_sample, next_partial_sample);
                        }

                        // ===== Partial/Final: 更新样本计数 =====
                        total_samples_processed += added_len;

                        // ===== Partial/Final: Partial 识别触发 =====
                        if speech_started && total_samples_processed >= next_partial_sample {
                            log::debug!("[Partial/Final] Partial trigger condition met: total_samples={}, next_partial={}",
                                total_samples_processed, next_partial_sample);

                            // 递增版本号
                            recognition_version += 1;
                            let task = RecognitionTask {
                                session_id: current_meeting_session_id.clone(),
                                samples: segment_buffer.clone(),
                                kind: RecognitionKind::Partial,
                                segment_index: partial_segment_index,
                                version: recognition_version,
                                start_ms: samples_to_ms(speech_start_sample),
                                end_ms: samples_to_ms(total_samples_processed),
                                source: source_tag_of(input_source).to_string(),
                            };

                            // 放入队列（同 index 替换，队列满时替换尾部）
                            pending_queue.push(task);
                            log::debug!("[Partial/Final] Queued partial recognition, index={}, version={}, buffer_len={}",
                                partial_segment_index, recognition_version, segment_buffer.len());

                            next_partial_sample += PARTIAL_INTERVAL_SAMPLES;
                        }

                        let segment_duration = get_duration_secs(&segment_buffer);
                        log::debug!("[Streaming] Voice detected, added {} samples, segment_buffer now {} samples ({:.2}s)",
                            added_len, segment_buffer.len(), segment_duration);

                        // 【软阈值】超过30秒后，调整VAD更敏感（更容易触发分段）
                        if segment_duration >= SOFT_THRESHOLD_SECS && !soft_threshold_active {
                            soft_threshold_active = true;
                            log::info!("[Streaming] Soft threshold activated ({:.2}s >= {:.2}s), adjusting VAD sensitivity",
                                segment_duration, SOFT_THRESHOLD_SECS);

                            // 动态调整VAD敏感度
                            if let Some(vad_arc) = &vad {
                                let mut det = vad_arc.lock().unwrap();
                                det.adjust_sensitivity(SensitivityLevel::High);
                            }
                        }

                        // 【硬阈值】超过阈值后，强制分段（不停止录音）
                        // 这防止用户一直说话不停顿导致音频过长影响ASR识别
                        if segment_duration >= HARD_THRESHOLD_SECS {
                            log::info!("[Streaming] Hard threshold triggered ({:.2}s >= {:.2}s), forcing segment emit",
                                segment_duration, HARD_THRESHOLD_SECS);

                            // ===== Partial/Final: 触发 Final 识别 =====
                            // 硬阈值分段时，发送 Final 识别结果
                            if speech_started && !segment_buffer.is_empty() {
                                recognition_version += 1;
                                let task = RecognitionTask {
                                    session_id: current_meeting_session_id.clone(),
                                    samples: segment_buffer.clone(),
                                    kind: RecognitionKind::Final,
                                    segment_index: partial_segment_index,
                                    version: recognition_version,
                                    start_ms: samples_to_ms(speech_start_sample),
                                    end_ms: samples_to_ms(total_samples_processed),
                                    source: source_tag_of(input_source).to_string(),
                                };

                                // 放入队列
                                pending_queue.push(task);
                                log::debug!("[Partial/Final] Hard threshold: queued final recognition, index={}, version={}, buffer_len={}",
                                    partial_segment_index, recognition_version, segment_buffer.len());
                            }

                            // 清理 buffer（已通过 Final 识别处理）
                            full_recording.lock().unwrap().clear();
                            segment_buffer.clear();
                            processed_samples.clear();

                            // 重置软阈值状态和VAD敏感度
                            reset_vad_sensitivity(&mut soft_threshold_active, &vad, "Hard threshold");

                            // 重置 Partial/Final 状态，准备下一个片段
                            if speech_started {
                                partial_segment_index += 1;
                                speech_started = false;
                                log::info!("[Partial/Final] Hard threshold: reset state, next segment will use index={}", partial_segment_index);
                            }

                            // 注意：不设置 in_speech_segment = false，因为用户还在说话
                            // VAD 状态保持 true，继续累积新的语音帧
                        }
                    } else if in_speech_segment {
                        // Transition from speech to silence - segment boundary detected
                        in_speech_segment = false;
                        log::info!("[Streaming] Speech ended (is_voice=false, in_speech_segment -> false), segment_buffer has {} samples ({:.2}s)",
                            segment_buffer.len(), get_duration_secs(&segment_buffer));

                        // ===== Partial/Final: Final 识别触发 =====
                        if speech_started && !segment_buffer.is_empty() {
                            // 递增版本号
                            recognition_version += 1;
                            let task = RecognitionTask {
                                session_id: current_meeting_session_id.clone(),
                                samples: segment_buffer.clone(),
                                kind: RecognitionKind::Final,
                                segment_index: partial_segment_index,
                                version: recognition_version,
                                start_ms: samples_to_ms(speech_start_sample),
                                end_ms: samples_to_ms(total_samples_processed),
                                source: source_tag_of(input_source).to_string(),
                            };

                            // 放入队列
                            pending_queue.push(task);
                            log::info!("[Partial/Final] Queued final recognition, index={}, version={}, buffer_len={}",
                                partial_segment_index, recognition_version, segment_buffer.len());

                            // 索引递增，准备下一个片段
                            partial_segment_index += 1;
                            speech_started = false;
                        }

                        // 清理 buffer（已通过 Final 识别处理）
                        if !segment_buffer.is_empty() {
                            full_recording.lock().unwrap().clear();
                            segment_buffer.clear();
                            processed_samples.clear();

                            // 重置软阈值状态和VAD敏感度
                            reset_vad_sensitivity(&mut soft_threshold_active, &vad, "Segment sent");
                        }
                    }
                }  // end of else if streaming_mode && recording

                // 【分离】VAD 状态发送 - 始终运行（用于波形动画和状态指示器）
                // 这部分不受 streaming_mode 影响，只要 recording 就发送
                if recording {
                    // 处理 voice=false（用户停顿）
                    // 检测从 speech 到 silence 的转变
                    if !is_voice && last_vad_status {
                        last_vad_status = false;
                        log::info!("[TIMING] [Capture] 发送 vad-status=false 事件 - at: {}ms", std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_millis());
                        log::info!("[VAD] Speech ended, sending vad-status=false to float-panel");
                        let _ = app_handle.emit_to("float-panel", "vad-status", VadStatus { is_voice: false });
                    }

                    // 处理 voice=true（用户说话）
                    if is_voice && !last_vad_status {
                        last_vad_status = true;
                        log::info!("[TIMING] [Capture] 发送 vad-status=true 事件 - at: {}ms", std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_millis());
                        log::info!("[VAD] Voice detected, sending vad-status=true to float-panel");
                        let _ = app_handle.emit_to("float-panel", "vad-status", VadStatus { is_voice: true });
                    }
                }
            }
        });
        }

        // ===== Partial/Final: 处理识别结果 =====
        while let Ok(recognition) = recognition_rx.try_recv() {
            if recognition.session_id.is_some()
                && recognition.session_id != current_meeting_session_id
            {
                // 新录音已重置任务计数；迟到结果不能污染预览，也不能扣除新任务名额。
                continue;
            }
            match recognition.kind {
                RecognitionKind::Partial => {
                    // 发送 Partial 事件
                    let event = StreamingPartialEvent {
                        segment_index: recognition.segment_index,
                        version: recognition.version,
                        text: recognition.text.clone(),
                        start_ms: recognition.start_ms,
                        end_ms: recognition.end_ms,
                        source: recognition.source.clone(),
                    };
                    let _ = app_handle.emit_to("float-panel", "streaming-partial-update", &event);
                    log::debug!("[Partial/Final] Partial result: index={}, version={}, text={}",
                        recognition.segment_index, recognition.version, recognition.text);
                }
                RecognitionKind::Final => {
                    // 发送 Final 事件
                    let event = StreamingFinalEvent {
                        session_id: recognition.session_id.clone(),
                        confirmed: true,
                        segment_index: recognition.segment_index,
                        version: recognition.version,
                        text: recognition.text.clone(),
                        start_ms: recognition.start_ms,
                        end_ms: recognition.end_ms,
                        source: recognition.source.clone(),
                    };
                    let _ = app_handle.emit_to("float-panel", "streaming-final-update", &event);
                    // 【会议模式】广播到全局，供 meeting.rs 累积分段
                    let _ = app_handle.emit("meeting-segment", &event);
                    log::debug!("[Partial/Final] Final result: index={}, version={}, text={}",
                        recognition.segment_index, recognition.version, recognition.text);

                    // 【新增】追加到后端 preview_text
                    if !recognition.text.is_empty() {
                        if let Some(state) = app_handle.try_state::<crate::AppState>() {
                            if let Ok(mut preview) = state.preview_text.lock() {
                                if !preview.is_empty() {
                                    preview.push(' ');
                                }
                                preview.push_str(&recognition.text);
                                log::info!("[Partial/Final] Appended to preview_text, total {} chars", preview.chars().count());
                            }
                        }
                    }

                    // 【新增】发送 transcription-result 事件（状态指示器需要）
                    let _ = app_handle.emit("transcription-result", TranscriptionText {
                        text: recognition.text.clone(),
                        duration: (recognition.end_ms - recognition.start_ms) as f64 / 1000.0,
                    });
                }
            }
            active_recognition_threads = active_recognition_threads.saturating_sub(1);
            log::debug!("[Queue] 任务结束, active_threads={}", active_recognition_threads);
        }

        // ===== Partial/Final: 从队列取任务执行 =====
        // 如果有空闲 Worker 且队列不为空，启动新任务
        while active_recognition_threads < MAX_PARALLEL_RECOGNITIONS && !pending_queue.is_empty() {
            if let Some(task) = pending_queue.pop() {
                spawn_recognition_task(&recognition_tx, task, &app_handle, &current_scene_id);
                active_recognition_threads += 1;
                log::debug!("[Queue] Started task from queue, active_threads={}, queue_size={}",
                    active_recognition_threads, pending_queue.tasks.len());
            }
        }

        // Check for commands
        while let Ok(cmd) = cmd_rx.try_recv() {
            match cmd {
                Cmd::Start(scene_id) => {
                    stop_flag.store(false, Ordering::Relaxed);
                    processed_samples.clear();
                    recording = true;
                    last_vad_status = false;
                    in_speech_segment = false;
                    segment_buffer.clear();
                    current_scene_id = scene_id.clone(); // 保存 scene_id
                    current_meeting_session_id = if scene_id == "meeting" {
                        crate::meeting::current_session_id()
                    } else {
                        None
                    };
                    recording_start_time = Some(std::time::Instant::now()); // 记录音开始时间
                    full_recording.lock().unwrap().clear(); // 清空全量录音

                    // 【修复】清空预览文本缓存，防止历史文本残留
                    if let Some(state) = app_handle.try_state::<crate::AppState>() {
                        if let Ok(mut preview) = state.preview_text.lock() {
                            preview.clear();
                            log::info!("[Capture] 预览文本缓存已清空");
                        }
                    }

                    if let Some(v) = &vad {
                        v.lock().unwrap().reset();
                    }

                    // ===== Partial/Final: 重置状态变量 =====
                    partial_segment_index = 0;
                    recognition_version = 0;
                    next_partial_sample = 0;
                    speech_start_sample = 0;
                    total_samples_processed = 0;
                    speech_started = false;
                    active_recognition_threads = 0;
                    pending_queue.clear();

                    // === 模型能力检测 ===
                    // 检测当前场景绑定的模型是否支持流式转录
                    use_streaming_channel = false; // 默认使用分段模式

                    if dual_track && input_source != InputSource::Mixed {
                        let _ = app_handle.emit("dual-track-status", "unsupported-input");
                    }

                    // 从 AppState 读取 streaming_mode 设置（由 start_vad_recording 设置）
                    if let Some(state) = app_handle.try_state::<crate::AppState>() {
                        if let Ok(mode) = state.streaming_mode.lock() {
                            streaming_mode = *mode;
                            log::info!("[Capture] streaming_mode from AppState: {}", streaming_mode);
                        }
                    }

                    if let Some(services) = app_handle.try_state::<crate::config::AppServices>() {
                        if let Some(model_manager_guard) = services.model_manager.lock().ok() {
                            if let Some(model_manager) = model_manager_guard.as_ref() {
                                // 获取场景对应的模型路径（仅 GGUF 模型）
                                if let Some(model_path) =
                                    model_manager.get_model_path_for_scene(&scene_id)
                                {
                                    // 检测模型能力
                                    let caps = probe_gguf_capabilities(&model_path);
                                    use_streaming_channel =
                                        caps.supports_streaming.unwrap_or(false);

                                    log::info!(
                                        "[Capture] Model capabilities detected: arch={}, streaming={}, path={:?}",
                                        caps.display_name(),
                                        use_streaming_channel,
                                        model_path
                                    );

                                    if use_streaming_channel {
                                        log::info!("[Capture] Model supports streaming, will use streaming channel");

                                        // 方案 C 双引擎双轨：mixed 输入源 + 双轨开关 → 启动
                                        // mic / system 两个独立 worker（各自独立模型实例真并行）
                                        if dual_track && input_source == InputSource::Mixed {
                                            dual_track_active = true;
                                            stream_router = None;
                                            stream_active = Arc::new(AtomicBool::new(false)); // 双轨不使用单轨 active（占位）

                                            // 获取 model_manager 的 Arc<Mutex> 引用
                                            let model_manager_arc = {
                                                if let Some(services) =
                                                    app_handle.try_state::<crate::config::AppServices>()
                                                {
                                                    services.model_manager.clone()
                                                } else {
                                                    log::error!("[Capture] AppServices not available for dual-track streaming");
                                                    let _ = app_handle.emit("dual-track-status", "startup-failed");
                                                    dual_track_active = false;
                                                    use_streaming_channel = false;
                                                    continue;
                                                }
                                            };

                                            // === mic 轨 worker ===
                                            let mic_router = Arc::new(StreamRouter::new());
                                            let mic_rx = mic_router.open();
                                            mic_stream_active = Some(Arc::new(AtomicBool::new(false)));
                                            let mic_worker = std::thread::spawn({
                                                let model_manager = model_manager_arc.clone();
                                                let app_handle = app_handle.clone();
                                                let scene_id = scene_id.clone();
                                                let session_id = current_meeting_session_id.clone();
                                                let stream_active =
                                                    mic_stream_active.as_ref().unwrap().clone();
                                                move || {
                                                    run_stream_worker(
                                                        model_manager,
                                                        mic_rx,
                                                        app_handle,
                                                        scene_id,
                                                        stream_active,
                                                        TrackSource::Mic,
                                                        "mic",
                                                        session_id,
                                                    );
                                                }
                                            });
                                            mic_stream_router = Some(mic_router);
                                            mic_stream_worker = Some(mic_worker);

                                            // === system 轨 worker ===
                                            let sys_router = Arc::new(StreamRouter::new());
                                            let sys_rx = sys_router.open();
                                            sys_stream_active = Some(Arc::new(AtomicBool::new(false)));
                                            let sys_worker = std::thread::spawn({
                                                let model_manager = model_manager_arc.clone();
                                                let app_handle = app_handle.clone();
                                                let scene_id = scene_id.clone();
                                                let session_id = current_meeting_session_id.clone();
                                                let stream_active =
                                                    sys_stream_active.as_ref().unwrap().clone();
                                                move || {
                                                    run_stream_worker(
                                                        model_manager,
                                                        sys_rx,
                                                        app_handle,
                                                        scene_id,
                                                        stream_active,
                                                        TrackSource::System,
                                                        "system",
                                                        session_id,
                                                    );
                                                }
                                            });
                                            sys_stream_router = Some(sys_router);
                                            sys_stream_worker = Some(sys_worker);

                                            log::info!("[Capture] Dual-track streaming started (mic + system) for scene: {}",
                                                scene_id);
                                            let _ = app_handle.emit("dual-track-status", "active");
                                        } else {
                                            // 创建 StreamRouter
                                            let router = Arc::new(StreamRouter::new());
                                            let rx = router.open();

                                            // 获取 model_manager 的 Arc<Mutex> 引用
                                            let model_manager_arc = {
                                                if let Some(services) =
                                                    app_handle.try_state::<crate::config::AppServices>()
                                                {
                                                    services.model_manager.clone()
                                                } else {
                                                    log::error!("[Capture] AppServices not available for streaming");
                                                    use_streaming_channel = false;
                                                    continue;
                                                }
                                            };

                                            // 启动 worker 线程（单轨：source 按当前输入源标记）
                                            stream_active = Arc::new(AtomicBool::new(false));
                                            let source_tag = match input_source {
                                                InputSource::Mic => "mic",
                                                InputSource::System => "system",
                                                InputSource::Mixed => "mixed",
                                            };
                                            let worker = std::thread::spawn({
                                                let model_manager = model_manager_arc;
                                                let app_handle = app_handle.clone();
                                                let scene_id = scene_id.clone();
                                                let session_id = current_meeting_session_id.clone();
                                                let stream_active = stream_active.clone();
                                                move || {
                                                    run_stream_worker(
                                                        model_manager,
                                                        rx,
                                                        app_handle,
                                                        scene_id,
                                                        stream_active,
                                                        TrackSource::Single,
                                                        source_tag,
                                                        session_id,
                                                    );
                                                }
                                            });

                                            stream_router = Some(router.clone());
                                            stream_worker_handle = Some(worker);
                                            log::info!("[Capture] StreamRouter created and worker thread started for scene: {}",
                                                scene_id);
                                        }
                                    } else {
                                        log::info!("[Capture] Model does not support streaming, using segmented channel");
                                        if dual_track {
                                            let _ = app_handle.emit("dual-track-status", "unsupported-asr");
                                        }
                                        stream_router = None;
                                    }
                                } else {
                                    log::info!("[Capture] No GGUF model path found for scene {}, using segmented channel", scene_id);
                                    if dual_track {
                                        let _ = app_handle.emit("dual-track-status", "unsupported-asr");
                                    }
                                }
                            }
                        }
                    } else {
                        log::warn!(
                            "[Capture] AppServices not available, cannot detect model capabilities"
                        );
                        if dual_track {
                            let _ = app_handle.emit("dual-track-status", "unsupported-asr");
                        }
                    }

                    log::info!("[Capture] Recording started (streaming_mode: {}, use_streaming_channel: {}, scene: {})",
                        streaming_mode, use_streaming_channel, current_scene_id);
                }
                Cmd::Stop(reply_tx) => {
                    recording = false;
                    stop_flag.store(true, Ordering::Relaxed);
                    log::info!(
                        "[Capture] Stop command received, streaming_mode: {}, use_streaming_channel: {}",
                        streaming_mode, use_streaming_channel
                    );
                    log::info!(
                        "[Capture] processed_samples: {} samples ({:.2}s), memory: ~{:.2} MB",
                        processed_samples.len(),
                        get_duration_secs(&processed_samples),
                        processed_samples.len() * 4 / 1024 / 1024 // f32 = 4 bytes
                    );

                    // 流式转录模式停止处理
                    if use_streaming_channel {
                        log::info!("[Capture] Stopping streaming transcription session");

                        // 方案 C 双轨：mic / system 各自 Finalize 并等待最终结果
                        if dual_track_active {
                            let mut mic_final: Option<String> = None;
                            let mut sys_final: Option<String> = None;

                            if let Some(ref router) = mic_stream_router {
                                if let Some(tx) = router.take() {
                                    let (finalize_reply, finalize_rx) = mpsc::channel();
                                    let _ = tx.send(StreamCmd::Finalize(finalize_reply));
                                    match finalize_rx.recv_timeout(Duration::from_secs(30)) {
                                        Ok(Some(text)) => {
                                            log::info!("[Capture] Mic track finalized with text: {} chars", text.chars().count());
                                            mic_final = Some(text);
                                        }
                                        Ok(None) => {
                                            log::warn!("[Capture] Mic stream returned None");
                                        }
                                        Err(e) => {
                                            log::error!("[Capture] Mic stream finalize timeout: {}", e);
                                        }
                                    }
                                }
                            }

                            if let Some(ref router) = sys_stream_router {
                                if let Some(tx) = router.take() {
                                    let (finalize_reply, finalize_rx) = mpsc::channel();
                                    let _ = tx.send(StreamCmd::Finalize(finalize_reply));
                                    match finalize_rx.recv_timeout(Duration::from_secs(30)) {
                                        Ok(Some(text)) => {
                                            log::info!("[Capture] System track finalized with text: {} chars", text.chars().count());
                                            sys_final = Some(text);
                                        }
                                        Ok(None) => {
                                            log::warn!("[Capture] System stream returned None");
                                        }
                                        Err(e) => {
                                            log::error!("[Capture] System stream finalize timeout: {}", e);
                                        }
                                    }
                                }
                            }

                            // 更新 preview_text：B 策略主导择优（mic 优先，mic 空才用 system）
                            let mic_text = mic_final.as_ref().filter(|t| !t.is_empty());
                            let preview = mic_text
                                .or(sys_final.as_ref().filter(|t| !t.is_empty()))
                                .cloned()
                                .unwrap_or_default();
                            if let Some(state) = app_handle.try_state::<crate::AppState>() {
                                if let Ok(mut p) = state.preview_text.lock() {
                                    *p = preview.clone();
                                    log::info!("[Capture] Updated preview_text to {} chars (dual-track B strategy)", preview.chars().count());
                                }
                            }
                        }

                        // 发送 Finalize 命令并等待最终结果
                        if let Some(ref router) = stream_router {
                            if let Some(tx) = router.take() {
                                let (finalize_reply, finalize_rx) = mpsc::channel();
                                let _ = tx.send(StreamCmd::Finalize(finalize_reply));

                                // 等待最终结果
                                match finalize_rx.recv_timeout(Duration::from_secs(30)) {
                                    Ok(Some(text)) => {
                                        // 注意：run_stream_worker 已经发送了 streaming-text-update 事件
                                        // 这里只需要更新后端的 preview_text 状态
                                        log::info!(
                                            "[Capture] Stream finalized with text: {} chars",
                                            text.chars().count()
                                        );

                                        // 更新后端的 preview_text 状态（用于 get_preview_text 命令）
                                        if let Some(state) =
                                            app_handle.try_state::<crate::AppState>()
                                        {
                                            if let Ok(mut preview) = state.preview_text.lock() {
                                                *preview = text.clone();
                                                log::info!(
                                                    "[Capture] Updated preview_text to {} chars",
                                                    text.chars().count()
                                                );
                                            }
                                        }
                                    }
                                    Ok(None) => {
                                        // 不支持流式，fallback 到批量转录
                                        log::warn!("[Capture] Stream returned None, falling back to batch transcription");
                                        // TODO: 实现批量转录 fallback
                                    }
                                    Err(e) => {
                                        log::error!("[Capture] Stream finalize timeout: {}", e);
                                    }
                                }
                            }
                        }

                        // 等待 worker 线程结束
                        if let Some(handle) = stream_worker_handle.take() {
                            let _ = handle.join();
                            log::info!("[Capture] Stream worker thread joined");
                        }

                        // 方案 C 双轨：join mic / system 两个 worker 并清理状态
                        if dual_track_active {
                            if let Some(handle) = mic_stream_worker.take() {
                                let _ = handle.join();
                                log::info!("[Capture] Mic track worker thread joined");
                            }
                            if let Some(handle) = sys_stream_worker.take() {
                                let _ = handle.join();
                                log::info!("[Capture] System track worker thread joined");
                            }
                            mic_stream_router = None;
                            sys_stream_router = None;
                            mic_stream_active = None;
                            sys_stream_active = None;
                            dual_track_active = false;
                            log::info!("[Capture] Dual-track state cleaned");
                        }

                        // 清理状态
                        stream_router = None;

                        // 计算录音总时长
                        let recording_duration = recording_start_time
                            .map(|t| t.elapsed().as_secs_f64())
                            .unwrap_or(0.0);

                        // 发送停止事件（流式模式没有待处理时长）
                        let _ = app_handle.emit(
                            "streaming-recording-stopped",
                            StreamingRecordingStopped {
                                pending_duration_secs: 0.0,
                                recording_duration_secs: recording_duration,
                            },
                        );

                        log::info!("[Capture] Streaming transcription stopped");

                        // 重置 VAD 敏感度
                        reset_vad_sensitivity(&mut soft_threshold_active, &vad, "Stop (streaming)");
                    } else if streaming_mode {
                        log::info!("[Streaming] segment_buffer: {} samples ({:.2}s)",
                            segment_buffer.len(), get_duration_secs(&segment_buffer));

                        // 如果有剩余的 segment_buffer，触发 Final 识别
                        if !segment_buffer.is_empty() && speech_started {
                            log::info!(
                                "[Streaming] Triggering final recognition on stop: {:.2}s",
                                get_duration_secs(&segment_buffer)
                            );

                            recognition_version += 1;
                            let task = RecognitionTask {
                                session_id: current_meeting_session_id.clone(),
                                samples: segment_buffer.clone(),
                                kind: RecognitionKind::Final,
                                segment_index: partial_segment_index,
                                version: recognition_version,
                                start_ms: samples_to_ms(speech_start_sample),
                                end_ms: samples_to_ms(total_samples_processed),
                                source: source_tag_of(input_source).to_string(),
                            };

                            pending_queue.push(task);
                            log::info!("[Partial/Final] Stop: queued final recognition, index={}, version={}, buffer_len={}",
                                partial_segment_index, recognition_version, segment_buffer.len());
                        }

                        // 等待所有识别任务完成（包括队列中的和正在执行的）
                        // 必须同时检查：1) 队列非空 2) 有活跃线程
                        // 否则队列中的任务可能永远不会被启动
                        let max_wait = std::time::Duration::from_secs(10); // 增加到 10 秒
                        let start = std::time::Instant::now();
                        let mut last_log_time = start;

                        loop {
                            // 先尝试从队列取任务执行（如果还有空闲 Worker）
                            while active_recognition_threads < MAX_PARALLEL_RECOGNITIONS && !pending_queue.is_empty() {
                                if let Some(task) = pending_queue.pop() {
                                    spawn_recognition_task(&recognition_tx, task, &app_handle, &current_scene_id);
                                    active_recognition_threads += 1;
                                    log::info!("[Stop] Started queued task, active_threads={}", active_recognition_threads);
                                }
                            }

                            // 处理已完成的识别结果
                            while let Ok(recognition) = recognition_rx.try_recv() {
                                match recognition.kind {
                                    RecognitionKind::Partial => {
                                        let event = StreamingPartialEvent {
                                            segment_index: recognition.segment_index,
                                            version: recognition.version,
                                            text: recognition.text.clone(),
                                            start_ms: recognition.start_ms,
                                            end_ms: recognition.end_ms,
                                            source: recognition.source.clone(),
                                        };
                                        let _ = app_handle.emit_to("float-panel", "streaming-partial-update", &event);
                                    }
                                    RecognitionKind::Final => {
                                        let event = StreamingFinalEvent {
                                            session_id: recognition.session_id.clone(),
                                            confirmed: true,
                                            segment_index: recognition.segment_index,
                                            version: recognition.version,
                                            text: recognition.text.clone(),
                                            start_ms: recognition.start_ms,
                                            end_ms: recognition.end_ms,
                                            source: recognition.source.clone(),
                                        };
                                        let _ = app_handle.emit_to("float-panel", "streaming-final-update", &event);
                                        // 【会议模式】广播到全局，供 meeting.rs 累积分段
                                        let _ = app_handle.emit("meeting-segment", &event);

                                        if !recognition.text.is_empty() {
                                            if let Some(state) = app_handle.try_state::<crate::AppState>() {
                                                if let Ok(mut preview) = state.preview_text.lock() {
                                                    if !preview.is_empty() {
                                                        preview.push(' ');
                                                    }
                                                    preview.push_str(&recognition.text);
                                                    log::info!("[Stop] Appended to preview_text: {}", recognition.text);
                                                }
                                            }
                                            let _ = app_handle.emit("transcription-result", TranscriptionText {
                                                text: recognition.text.clone(),
                                                duration: (recognition.end_ms - recognition.start_ms) as f64 / 1000.0,
                                            });
                                        }
                                    }
                                }
                                active_recognition_threads = active_recognition_threads.saturating_sub(1);
                            }

                            // 检查是否所有任务都完成：队列为空 且 没有活跃线程
                            let queue_empty = pending_queue.is_empty();
                            let all_done = queue_empty && active_recognition_threads == 0;

                            if all_done {
                                log::info!("[Stop] All recognition tasks completed (queue empty, no active threads)");
                                break;
                            }

                            // 超时检查
                            if start.elapsed() >= max_wait {
                                log::warn!(
                                    "[Stop] Timeout waiting for recognition tasks: queue_size={}, active_threads={}",
                                    pending_queue.tasks.len(), active_recognition_threads
                                );
                                break;
                            }

                            // 每 500ms 打印一次进度日志
                            if last_log_time.elapsed() >= std::time::Duration::from_millis(500) {
                                log::info!(
                                    "[Stop] Waiting for tasks: queue_size={}, active_threads={}, elapsed={:.1}s",
                                    pending_queue.tasks.len(), active_recognition_threads, start.elapsed().as_secs_f64()
                                );
                                last_log_time = std::time::Instant::now();
                            }

                            std::thread::sleep(std::time::Duration::from_millis(50));
                        }

                        // 清理 buffer
                        full_recording.lock().unwrap().clear();
                        segment_buffer.clear();
                        processed_samples.clear();

                        // Notify frontend that recording stopped
                        let recording_duration = recording_start_time
                            .map(|t| t.elapsed().as_secs_f64())
                            .unwrap_or(0.0);
                        let _ = app_handle.emit(
                            "streaming-recording-stopped",
                            StreamingRecordingStopped {
                                pending_duration_secs: 0.0,
                                recording_duration_secs: recording_duration,
                            },
                        );

                        // 重置 VAD 敏感度
                        reset_vad_sensitivity(&mut soft_threshold_active, &vad, "Stop");
                    }

                    // Drain remaining audio - minimal timeout for fast response
                    loop {
                        match sample_rx.recv_timeout(Duration::from_millis(50)) {
                            Ok(AudioChunk::Samples(remaining)) => {
                                frame_resampler.push(&remaining, &mut |frame: &[f32]| {
                                    let _ = handle_frame(frame, true, &vad, &mut processed_samples);
                                });
                            }
                            Ok(AudioChunk::SystemSamples(_)) => {
                                // 系统音频由主循环处理，停止时忽略残留
                            }
                            Ok(AudioChunk::EndOfStream) => break,
                            Err(_) => {
                                log::debug!("Timeout waiting for EndOfStream, proceeding with captured audio");
                                break;
                            }
                        }
                    }

                    frame_resampler.finish(&mut |frame: &[f32]| {
                        let _ = handle_frame(frame, true, &vad, &mut processed_samples);
                    });

                    let _ = reply_tx.send(std::mem::take(&mut processed_samples));
                    stop_flag.store(false, Ordering::Relaxed);

                    // 录制结束后重建 Session，确保下次转录是全新状态
                    if let Some(services) = app_handle.try_state::<crate::config::AppServices>() {
                        if let Some(model_manager_guard) = services.model_manager.lock().ok() {
                            if let Some(model_manager) = model_manager_guard.as_ref() {
                                if let Ok(model_id) = model_manager.get_global_asr_model() {
                                    model_manager.recreate_session(&model_id);
                                }
                            }
                        }
                    }

                    log::info!("Recording stopped");
                }
                Cmd::Cancel => {
                    recording = false;
                    stop_flag.store(true, Ordering::Relaxed);
                    log::info!("[Capture] Cancel command received, discarding all audio data");

                    // 清空预览文本
                    if let Some(state) = app_handle.try_state::<crate::AppState>() {
                        if let Ok(mut preview) = state.preview_text.lock() {
                            preview.clear();
                        }
                    }

                    // 清空所有 buffer
                    processed_samples.clear();
                    segment_buffer.clear();
                    in_speech_segment = false;

                    // ===== Partial/Final: 重置状态变量 =====
                    partial_segment_index = 0;
                    recognition_version = 0;
                    next_partial_sample = 0;
                    speech_start_sample = 0;
                    total_samples_processed = 0;
                    speech_started = false;
                    active_recognition_threads = 0;
                    pending_queue.clear();

                    // Reset VAD status
                    last_vad_status = false;
                    let _ = app_handle.emit_to(
                        "float-panel",
                        "vad-status",
                        VadStatus { is_voice: false },
                    );

                    // Notify frontend
                    let recording_duration = recording_start_time
                        .map(|t| t.elapsed().as_secs_f64())
                        .unwrap_or(0.0);
                    let _ = app_handle.emit(
                        "streaming-recording-stopped",
                        StreamingRecordingStopped {
                            pending_duration_secs: 0.0,
                            recording_duration_secs: recording_duration,
                        },
                    );

                    // Reset VAD sensitivity
                    reset_vad_sensitivity(&mut soft_threshold_active, &vad, "Cancel");

                    // 清理流式转录路由器
                    if use_streaming_channel {
                        // 方案 C 双轨：取消 mic / system 两个 worker
                        if dual_track_active {
                            if let Some(ref router) = mic_stream_router {
                                if let Some(tx) = router.take() {
                                    let _ = tx.send(StreamCmd::Cancel);
                                    log::info!("[Capture] Cancel: sent Cancel to mic track router");
                                }
                            }
                            if let Some(handle) = mic_stream_worker.take() {
                                let _ = handle.join();
                                log::info!("[Capture] Cancel: mic track worker joined");
                            }
                            if let Some(ref router) = sys_stream_router {
                                if let Some(tx) = router.take() {
                                    let _ = tx.send(StreamCmd::Cancel);
                                    log::info!("[Capture] Cancel: sent Cancel to system track router");
                                }
                            }
                            if let Some(handle) = sys_stream_worker.take() {
                                let _ = handle.join();
                                log::info!("[Capture] Cancel: system track worker joined");
                            }
                            mic_stream_router = None;
                            sys_stream_router = None;
                            mic_stream_active = None;
                            sys_stream_active = None;
                            dual_track_active = false;
                            log::info!("[Capture] Cancel: dual-track state cleared");
                        }

                        // 发送 Cancel 命令到 worker（如果有）
                        if let Some(ref router) = stream_router {
                            if let Some(tx) = router.take() {
                                let _ = tx.send(StreamCmd::Cancel);
                                log::info!(
                                    "[Capture] Cancel: sent Cancel command to stream router"
                                );
                            }
                        }

                        // 等待 worker 线程结束
                        if let Some(handle) = stream_worker_handle.take() {
                            let _ = handle.join();
                            log::info!("[Capture] Cancel: stream worker thread joined");
                        }

                        stream_router = None;
                        log::info!("[Capture] Cancel: stream router cleared");
                    }

                    stop_flag.store(false, Ordering::Relaxed);
                    log::info!("Recording cancelled, all data discarded");
                }
                Cmd::SetStreamingMode(enabled) => {
                    streaming_mode = enabled;
                    log::info!("Streaming mode set to: {}", enabled);
                }
                Cmd::SetInputSource(source) => {
                    input_source = source;
                    // 切换输入源时清空待混音缓冲，避免旧源残留音频粘连
                    system_pending.clear();
                    log::info!("[Capture] Input source set to: {}", source.as_str());
                }
                Cmd::SetDualTrack(enabled) => {
                    dual_track = enabled;
                    // 双轨开关在下次 Start 时生效（仅 mixed 输入源 + 流式模型可用）
                    log::info!("[Capture] Dual-track mode set to: {}", enabled);
                }
                Cmd::SetMixWeights(sys_w, mic_w) => {
                    mix_weights = MixWeights {
                        system: sys_w.clamp(0.0, 1.0),
                        mic: mic_w.clamp(0.0, 1.0),
                    };
                    log::info!(
                        "[Capture] Mix weights set to: system={}, mic={}",
                        mix_weights.system,
                        mix_weights.mic
                    );
                }
                Cmd::Shutdown => {
                    stop_flag.store(true, Ordering::Relaxed);
                    return;
                }
            }
        }
    }
}

/// VAD status event payload
#[derive(Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct VadStatus {
    is_voice: bool,
}

/// Transcription text result event payload
#[derive(Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct TranscriptionText {
    text: String,
    duration: f64,
}

/// Streaming recording stopped event payload
#[derive(Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct StreamingRecordingStopped {
    /// Duration of audio still pending transcription (in seconds)
    pending_duration_secs: f64,
    /// Total recording duration from start to stop (in seconds)
    recording_duration_secs: f64,
}

/// 从系统音频待混音缓冲中取出 n 个样本（不足补零，取后移除）
fn take_from_pending(pending: &mut Vec<f32>, n: usize) -> Vec<f32> {
    let take = n.min(pending.len());
    let mut out = vec![0.0; n];
    for i in 0..take {
        out[i] = pending[i];
    }
    pending.drain(0..take);
    out
}

/// Frame resampler for converting input sample rate to 16kHz
/// Uses rubato's Fft resampler for high-quality sinc interpolation
use rubato::{Fft, FixedSync, Resampler};
use audioadapter_buffers::direct::InterleavedSlice;

struct FrameResampler {
    resampler: Option<Fft<f32>>,
    input_rate: usize,
    output_rate: usize,
    frame_duration: Duration,
    input_buffer: Vec<f32>,
    frame_samples: usize,
}

impl FrameResampler {
    fn new(input_rate: usize, output_rate: usize, frame_duration: Duration) -> Self {
        let frame_samples = (input_rate as f64 * frame_duration.as_secs_f64()) as usize;

        // Create resampler only if rates differ
        let resampler = if input_rate != output_rate {
            Some(
                Fft::new(
                    input_rate,
                    output_rate,
                    frame_samples,
                    1, // mono
                    FixedSync::Input,
                )
                .expect("Failed to create FFT resampler"),
            )
        } else {
            None
        };

        Self {
            resampler,
            input_rate,
            output_rate,
            frame_duration,
            input_buffer: Vec::new(),
            frame_samples,
        }
    }

    fn push<F: FnMut(&[f32])>(&mut self, samples: &[f32], callback: &mut F) {
        // No resampling needed
        if self.resampler.is_none() {
            callback(samples);
            return;
        }

        // Buffer input samples
        self.input_buffer.extend(samples);

        // Process chunks when enough data is available
        if let Some(ref mut resampler) = self.resampler {
            while self.input_buffer.len() >= resampler.input_frames_next() {
                let needed = resampler.input_frames_next();
                let input_chunk: Vec<f32> = self.input_buffer.drain(..needed).collect();

                // Create adapter for interleaved mono data
                let input_adapter = InterleavedSlice::new(&input_chunk, 1, needed)
                    .expect("Failed to create input adapter");

                // Get expected output size
                let output_frames = resampler.output_frames_next();
                let mut output_buffer = vec
![0.0f32; output_frames];
                let mut output_adapter = InterleavedSlice::new_mut(&mut output_buffer, 1, output_frames)
                    .expect("Failed to create output adapter");

                // Process resampling
                resampler
                    .process_into_buffer(&input_adapter, &mut output_adapter, None)
                    .expect("Resampling failed");

                callback(&output_buffer);
            }
        }
    }

    fn finish<F: FnMut(&[f32])>(&mut self, callback: &mut F) {
        if self.input_buffer.is_empty() {
            return;
        }

        // Pad with zeros to match required input size
        if let Some(ref mut resampler) = self.resampler {
            let needed = resampler.input_frames_next();
            while self.input_buffer.len() < needed {
                self.input_buffer.push(0.0);
            }

            let input_chunk: Vec<f32> = self.input_buffer.drain(..).collect();

            // Create adapter for interleaved mono data
            let input_adapter = InterleavedSlice::new(&input_chunk, 1, needed)
                .expect("Failed to create input adapter");

            // Get expected output size
            let output_frames = resampler.output_frames_next();
            let mut output_buffer = vec
![0.0f32; output_frames];
            let mut output_adapter = InterleavedSlice::new_mut(&mut output_buffer, 1, output_frames)
                .expect("Failed to create output adapter");

            // Process resampling
            resampler
                .process_into_buffer(&input_adapter, &mut output_adapter, None)
                .expect("Resampling failed");

            callback(&output_buffer);
        }
    }
}

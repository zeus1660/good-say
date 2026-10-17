//! 系统声音采集模块（macOS ScreenCaptureKit）
//!
//! 采集系统音频输出（网课、会议、视频播放等），转成 16kHz 单声道 f32 后
//! 推入与麦克风共用的音频队列，供现有 VAD → Whisper → 同传翻译管线使用。
//!
//! 说明：
//! - 首次调用会触发系统「屏幕录制」权限请求（TCC）
//! - 权限未授予时 `SCShareableContent::get()` 会失败，返回明确错误与引导文案
//! - 该模块仅适用于 macOS 12.3+；Windows 后续由 WASAPI loopback 实现同一接口

use std::sync::mpsc;

use super::input_source::InputSource;

/// 系统音频采集采样率（ScreenCaptureKit 输出）
pub const SYSTEM_SAMPLE_RATE: usize = 48000;
/// 管线统一采样率（Whisper）
pub const TARGET_SAMPLE_RATE: usize = 16000;

/// 系统声音采集器
///
/// 内部持有 SCStream，回调中把 CMSampleBuffer 音频转成 16kHz 单声道 f32 缓冲，
/// 通过 mpsc Sender 推送出去。
pub struct SystemCapture {
    stream: Option<screencapturekit::stream::sc_stream::SCStream>,
    tx: mpsc::Sender<Vec<f32>>,
}

impl SystemCapture {
    /// 创建采集器（此时不会请求权限，需调用 [Self::start]）
    pub fn new(tx: mpsc::Sender<Vec<f32>>) -> Self {
        Self { stream: None, tx }
    }

    /// 启动系统声音采集。
    ///
    /// 幂等：已运行时直接返回 Ok。
    /// 权限未授予时返回错误，文案包含「系统设置-隐私与安全性-屏幕录制」引导。
    pub fn start(&mut self) -> Result<(), String> {
        if self.stream.is_some() {
            return Ok(());
        }

        let content = screencapturekit::shareable_content::SCShareableContent::get().map_err(
            |e| {
                format!(
                    "无法获取系统音频内容，请先在「系统设置 → 隐私与安全性 → 屏幕录制」中授予本应用屏幕录制权限后重试（错误：{e}）"
                )
            },
        )?;

        let display = content
            .displays()
            .into_iter()
            .next()
            .ok_or_else(|| "未找到可用显示器，无法采集系统声音".to_string())?;

        // 采集整个主显示器（全局系统声音），预留按应用过滤接口（后续可加 excluding_applications）
        let filter = screencapturekit::stream::content_filter::SCContentFilter::create()
            .with_display(&display)
            .with_excluding_windows(&[])
            .build();

        let mut config = screencapturekit::stream::configuration::SCStreamConfiguration::new();
        config
            .set_captures_audio(true)
            .set_sample_rate(SYSTEM_SAMPLE_RATE as i32)
            .set_channel_count(2)
            // 排除当前进程音频，避免把本应用自己的扬声器输出（同传播放等）采进来形成自回声
            .set_excludes_current_process_audio(true);

        let tx = self.tx.clone();
        let mut stream = screencapturekit::stream::sc_stream::SCStream::new(&filter, &config);
        stream.add_output_handler(
            move |sample: screencapturekit::cm::CMSampleBuffer,
                  of_type: screencapturekit::stream::output_type::SCStreamOutputType| {
                if of_type == screencapturekit::stream::output_type::SCStreamOutputType::Audio {
                    match convert_to_mono_16k(&sample) {
                        Some(pcm) => {
                            if tx.send(pcm).is_err() {
                                log::warn!("[SystemCapture] 音频队列已关闭，停止推送");
                            }
                        }
                        None => log::debug!("[SystemCapture] 跳过非 PCM 或空音频缓冲"),
                    }
                }
            },
            screencapturekit::stream::output_type::SCStreamOutputType::Audio,
        );

        stream
            .start_capture()
            .map_err(|e| format!("启动系统声音采集失败（请检查屏幕录制权限）：{e}"))?;

        self.stream = Some(stream);
        log::info!("[SystemCapture] 系统声音采集已启动（48kHz 双声道 → 16kHz 单声道）");
        Ok(())
    }

    /// 停止系统声音采集
    pub fn stop(&mut self) {
        if let Some(s) = self.stream.take() {
            let _ = s.stop_capture();
            log::info!("[SystemCapture] 系统声音采集已停止");
        }
    }

    /// 是否正在采集
    pub fn is_running(&self) -> bool {
        self.stream.is_some()
    }
}

/// 把 CMSampleBuffer 音频转成 16kHz 单声道 f32
///
/// 兼容交错（single buffer multi-channel）与非交错（per-channel buffers）两种布局，
/// 位深兼容 f32 (4B) 与 i16 (2B)，声道取平均得到单声道，最后线性重采样到 16kHz。
fn convert_to_mono_16k(sample: &screencapturekit::cm::CMSampleBuffer) -> Option<Vec<f32>> {
    let n_frames = sample.num_samples();
    if n_frames == 0 {
        return None;
    }
    let format = sample.format_description()?;
    if !format.is_pcm() {
        return None;
    }
    let abl = sample.audio_buffer_list()?;
    let num_buffers = abl.num_buffers();
    if num_buffers == 0 {
        return None;
    }

    // 单 buffer 时按交错多声道处理（配置为双声道），多 buffer 时每 buffer 单声道
    let ch_in_buf = if num_buffers == 1 { 2 } else { 1 };

    let mut mono_48k = Vec::with_capacity(n_frames);
    let mut any_data = false;

    for bi in 0..num_buffers {
        let buf = abl.buffer(bi)?;
        let d = buf.data();
        if d.is_empty() {
            continue;
        }
        any_data = true;
        // 推断每采样字节数：bytes / frames / channels
        let bps = (d.len() / n_frames / ch_in_buf).clamp(1, 8);

        for f in 0..n_frames {
            let mut sum = 0.0f32;
            for c in 0..ch_in_buf {
                let off = (f * ch_in_buf + c) * bps;
                let v = if bps >= 4 {
                    read_f32_le(d, off).unwrap_or(0.0)
                } else if bps == 2 {
                    read_i16_le(d, off).unwrap_or(0) as f32 / 32768.0
                } else {
                    0.0
                };
                sum += v;
            }
            let mono = sum / ch_in_buf as f32;
            if mono_48k.len() <= f {
                mono_48k.push(mono.clamp(-1.0, 1.0));
            } else {
                mono_48k[f] += mono;
            }
        }
    }

    if !any_data || mono_48k.is_empty() {
        return None;
    }

    // 多 buffer（non-interleaved）时对声道再做平均
    if num_buffers > 1 {
        for v in mono_48k.iter_mut() {
            *v = (*v / num_buffers as f32).clamp(-1.0, 1.0);
        }
    }

    // 48kHz → 16kHz 线性重采样
    Some(resample_linear(&mono_48k, SYSTEM_SAMPLE_RATE, TARGET_SAMPLE_RATE))
}

#[inline]
fn read_f32_le(data: &[u8], off: usize) -> Option<f32> {
    let bytes = data.get(off..off + 4)?;
    Some(f32::from_le_bytes([bytes[0], bytes[1], bytes[2], bytes[3]]))
}

#[inline]
fn read_i16_le(data: &[u8], off: usize) -> Option<i16> {
    let bytes = data.get(off..off + 2)?;
    Some(i16::from_le_bytes([bytes[0], bytes[1]]))
}

/// 线性插值重采样（简单平均/线性，满足语音转写精度即可）
fn resample_linear(input: &[f32], in_rate: usize, out_rate: usize) -> Vec<f32> {
    if in_rate == out_rate || input.is_empty() {
        return input.to_vec();
    }
    let ratio = out_rate as f64 / in_rate as f64;
    let out_len = ((input.len() as f64) * ratio).floor() as usize;
    let mut out = Vec::with_capacity(out_len);
    for i in 0..out_len {
        let pos = i as f64 / ratio;
        let idx = pos.floor() as usize;
        let frac = (pos - idx as f64) as f32;
        let a = input.get(idx).copied().unwrap_or(0.0);
        let b = input.get(idx + 1).copied().unwrap_or(a);
        out.push((a + (b - a) * frac).clamp(-1.0, 1.0));
    }
    out
}

/// 查询屏幕录制（系统声音采集）权限是否已授予
#[cfg(target_os = "macos")]
pub fn has_screen_capture_permission() -> bool {
    // CoreGraphics 提供 CGPreflightScreenCaptureAccess：true = 已授权
    #[link(name = "CoreGraphics", kind = "framework")]
    extern "C" {
        fn CGPreflightScreenCaptureAccess() -> bool;
    }
    // 若尚未申请过权限（first-run），CGPreflightScreenCaptureAccess 返回 false，
    // 此时需要真正触发一次请求（SCShareableContent::get 会弹授权窗）。
    unsafe { CGPreflightScreenCaptureAccess() }
}

/// 非 macOS 平台占位：默认返回 true（不参与采集）
#[cfg(not(target_os = "macos"))]
pub fn has_screen_capture_permission() -> bool {
    true
}

/// 当前输入源是否需要系统声音采集
pub fn needs_system_capture(source: InputSource) -> bool {
    !matches!(source, InputSource::Mic)
}

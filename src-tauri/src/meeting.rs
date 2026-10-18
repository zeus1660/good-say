// GoodSay 会议模式（P0 骨架）
//
// 会议模式基于现有录音 + 流式 ASR 链路：
// - 会议期间持续录音，streaming 分段 Final 文本通过 "meeting-segment" 事件进入本模块累积
// - 前端在会议面板双栏展示原文/译文，停止后调用 stop_meeting_recording 获取分段文本+时间戳
// - 会议模式不计入试用次数（由 main.rs 的 start_vad_recording 跳过 check_and_consume_trial）
// - 音频落盘默认关闭（AppConfig.meeting.save_audio）
use log::{debug, error, info, warn};
use serde::{Deserialize, Serialize};
use std::path::PathBuf;
use std::sync::{Mutex, OnceLock};
use std::time::{SystemTime, UNIX_EPOCH};
use tauri::{AppHandle, Emitter, Listener};

/// 会议分段（前端双栏展示的单位）
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MeetingSegment {
    /// 分段索引（递增）
    pub segment_index: u32,
    /// 来源轨：mic（麦克风轨）/ system（系统声音轨）/ single（单轨混合）
    pub source: String,
    /// 识别文本
    pub text: String,
    /// 开始时间（毫秒，相对录音开始）
    pub start_ms: u64,
    /// 结束时间（毫秒，相对录音开始）
    pub end_ms: u64,
}

/// 会议转录结果（stop_meeting_recording 返回）
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MeetingTranscript {
    /// 全部分段
    pub segments: Vec<MeetingSegment>,
    /// 会议开始时间戳（Unix 毫秒）
    pub started_at_ms: u64,
    /// 会议结束时间戳（Unix 毫秒）
    pub ended_at_ms: u64,
    /// 会议时长（毫秒）
    pub duration_ms: u64,
    /// 目标翻译语言
    pub target_language: String,
    /// 是否保存了音频
    pub save_audio: bool,
    /// 音频文件路径（save_audio 为 true 时存在）
    pub audio_path: Option<String>,
}

/// "meeting-segment" 事件负载（与 capture.rs 的 StreamingFinalEvent 字段对齐）
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct MeetingSegmentPayload {
    segment_index: u32,
    #[allow(dead_code)]
    version: u32,
    text: String,
    start_ms: u64,
    end_ms: u64,
    /// 来源轨：mic / system / mixed（旧事件缺省时按 mixed 单轨处理）
    #[serde(default = "default_segment_source")]
    source: String,
}

fn default_segment_source() -> String {
    "mixed".to_string()
}

/// 会议启动事件负载（emit "meeting-started"）
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MeetingStartedPayload {
    pub target_language: String,
    pub save_audio: bool,
    pub started_at_ms: u64,
}

/// 会话状态（进程内单例）
struct MeetingSession {
    active: bool,
    started_at_epoch: u64,
    segments: Vec<MeetingSegment>,
    target_language: String,
    save_audio: bool,
    audio_path: Option<String>,
    listener_id: Option<u32>,
}

static MEETING_SESSION: OnceLock<Mutex<MeetingSession>> = OnceLock::new();

fn session() -> &'static Mutex<MeetingSession> {
    MEETING_SESSION.get_or_init(|| {
        Mutex::new(MeetingSession {
            active: false,
            started_at_epoch: 0,
            segments: Vec::new(),
            target_language: "zh".to_string(),
            save_audio: false,
            audio_path: None,
            listener_id: None,
        })
    })
}

/// 当前是否处于会议模式（供 main.rs 决定是否跳过试用计数）
pub fn is_active() -> bool {
    session().lock().unwrap().active
}

fn now_epoch_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

/// 读取当前配置中的会议段默认值
fn config_defaults() -> (String, bool) {
    let (target, save) = match crate::config::load_config() {
        Ok(res) => {
            let m = res.config.meeting;
            (m.target_language.clone(), m.save_audio)
        }
        Err(e) => {
            warn!("[Meeting] 读取配置失败，使用默认值: {}", e);
            ("zh".to_string(), false)
        }
    };
    (target, save)
}

/// 启动会议模式录音
#[tauri::command]
pub fn start_meeting_recording(
    app: AppHandle,
    target_language: Option<String>,
    save_audio: Option<bool>,
) -> Result<(), String> {
    let mut s = session().lock().unwrap();
    if s.active {
        return Err("会议已在录制中".to_string());
    }

    let (default_lang, default_save) = config_defaults();
    let target = target_language.unwrap_or(default_lang);
    let save = save_audio.unwrap_or(default_save);

    // 注册流式 ASR 分段事件监听
    let listener_id = app.listen("meeting-segment", move |event| {
        // Tauri 2.10: Event.payload() 返回原始 JSON 字符串
        let payload: MeetingSegmentPayload = match serde_json::from_str(event.payload()) {
            Ok(p) => p,
            Err(e) => {
                error!("[Meeting] 解析 meeting-segment 失败: {}", e);
                return;
            }
        };
        let mut s = session().lock().unwrap();
        if !s.active {
            return;
        }
        // 方案 C 双引擎双轨：mic / system 两轨各自独立转写、按 B 策略主导择优合并
        // （同一时间窗内 mic 轨文本优先，仅 system 轨有文本时保留 system 轨）。
        // 双轨两实例的 segment_index 各自从 0 计数，不能互相对齐，因此按时间窗重叠判定。
        if payload.source == "mic" || payload.source == "system" {
            let window_ms: u64 = 800;
            let overlap = |a: (u64, u64), b: (u64, u64)| -> bool {
                let a_start = a.0.saturating_sub(window_ms);
                let a_end = a.1.saturating_add(window_ms);
                b.0 < a_end && b.1 > a_start
            };
            // 1) mic 轨：删除同窗 system 段后插入（mic 优先）
            // 2) system 轨：若同窗已有 mic 段则丢弃；否则插入
            let mut replaced = false;
            if payload.source == "mic" {
                s.segments.retain(|x| {
                    if x.source == "system"
                        && overlap((x.start_ms, x.end_ms), (payload.start_ms, payload.end_ms))
                    {
                        replaced = true;
                        debug!(
                            "[Meeting] 双轨合并：mic 段 (#{} {}-{}) 替换同窗 system 段 ({}-{})",
                            payload.segment_index, payload.start_ms, payload.end_ms,
                            x.start_ms, x.end_ms
                        );
                        return false;
                    }
                    true
                });
            } else {
                let has_mic = s.segments.iter().any(|x| {
                    x.source == "mic"
                        && overlap((x.start_ms, x.end_ms), (payload.start_ms, payload.end_ms))
                });
                if has_mic {
                    replaced = true;
                    debug!(
                        "[Meeting] 双轨合并：丢弃 system 段 (#{} {}-{})，同窗已有 mic 文本",
                        payload.segment_index, payload.start_ms, payload.end_ms
                    );
                }
            }
            if !replaced {
                s.segments.push(MeetingSegment {
                    segment_index: payload.segment_index,
                    source: payload.source.clone(),
                    text: payload.text.clone(),
                    start_ms: payload.start_ms,
                    end_ms: payload.end_ms,
                });
                info!(
                    "[Meeting] 累积分段 #{} source={} len={}",
                    payload.segment_index,
                    payload.source,
                    payload.text.len()
                );
            }
            // 保持时间序（前端按时间渲染）
            s.segments.sort_by_key(|x| x.start_ms);
            return;
        }
        // 单轨（single/mixed）：原有按 segment_index 覆盖逻辑
        // 去重/覆盖保护：segment_index 是段的唯一标识。
        // - 流式会议事件（streaming.rs 广播）：同一 index 会在文本增量 / 节流 /
        //   finalize 时多次广播（version 递增，end_ms 随会话递增）。必须按 index
        //   覆盖最新文本与时间戳，**不能要求 end_ms 相同**——否则同 index 不同
        //   end_ms 的覆盖广播会被当成新段 push，导致 stop 后 transcript 出现大量
        //   重复段（结束会议后原文/译文重复、时间戳虚增）。
        // - 非流式分段事件：segment_index 严格递增，同 index 只出现一次，覆盖逻辑无副作用。
        if let Some(existing) = s
            .segments
            .iter_mut()
            .rev()
            .find(|x| x.segment_index == payload.segment_index)
        {
            existing.text = payload.text.clone();
            existing.start_ms = payload.start_ms;
            existing.end_ms = payload.end_ms;
            debug!(
                "[Meeting] 覆盖分段 index={} version={} len={}",
                payload.segment_index,
                payload.version,
                payload.text.len()
            );
            return;
        }
        s.segments.push(MeetingSegment {
            segment_index: payload.segment_index,
            source: payload.source.clone(),
            text: payload.text.clone(),
            start_ms: payload.start_ms,
            end_ms: payload.end_ms,
        });
        info!(
            "[Meeting] 累积分段 #{} len={}",
            payload.segment_index,
            payload.text.len()
        );
    });

    let started = now_epoch_ms();
    s.active = true;
    s.started_at_epoch = started;
    s.segments.clear();
    s.target_language = target.clone();
    s.save_audio = save;
    s.audio_path = None;
    s.listener_id = Some(listener_id);

    info!(
        "[Meeting] 会议模式启动 target_language={} save_audio={}",
        target, save
    );

    let _ = app.emit(
        "meeting-started",
        MeetingStartedPayload {
            target_language: target,
            save_audio: save,
            started_at_ms: started,
        },
    );

    Ok(())
}

/// 停止会议模式录音，返回全部分段文本 + 时间戳
#[tauri::command]
pub fn stop_meeting_recording(app: AppHandle) -> Result<MeetingTranscript, String> {
    let mut s = session().lock().unwrap();
    if !s.active {
        return Err("会议未在录制中".to_string());
    }

    if let Some(id) = s.listener_id.take() {
        app.unlisten(id);
    }

    let ended = now_epoch_ms();
    let transcript = MeetingTranscript {
        segments: std::mem::take(&mut s.segments),
        started_at_ms: s.started_at_epoch,
        ended_at_ms: ended,
        duration_ms: ended.saturating_sub(s.started_at_epoch),
        target_language: s.target_language.clone(),
        save_audio: s.save_audio,
        audio_path: s.audio_path.clone(),
    };

    s.active = false;
    s.listener_id = None;

    info!(
        "[Meeting] 会议停止 segments={} duration_ms={} save_audio={}",
        transcript.segments.len(),
        transcript.duration_ms,
        transcript.save_audio
    );

    let _ = app.emit("meeting-stopped", &transcript);

    Ok(transcript)
}

/// 会议模式音频落盘（由 main.rs stop_vad_recording 调用）
/// 仅当会议激活且 save_audio=true 时写入 WAV，并记录路径到会话
pub fn persist_meeting_audio(samples: &[f32], sample_rate: u32) -> Option<String> {
    let mut s = session().lock().unwrap();
    if !s.active || !s.save_audio {
        return None;
    }
    if samples.is_empty() {
        warn!("[Meeting] 无音频数据，跳过落盘");
        return None;
    }

    let dir = match meeting_dir() {
        Ok(d) => d,
        Err(e) => {
            error!("[Meeting] 获取音频目录失败: {}", e);
            return None;
        }
    };
    if let Err(e) = std::fs::create_dir_all(&dir) {
        error!("[Meeting] 创建音频目录失败: {}", e);
        return None;
    }

    let filename = format!("meeting_{}.wav", s.started_at_epoch);
    let path = dir.join(&filename);
    if let Err(e) = write_wav_file(&path, samples, sample_rate) {
        error!("[Meeting] 写入音频失败 {}: {}", path.display(), e);
        return None;
    }

    let path_str = path.to_string_lossy().to_string();
    s.audio_path = Some(path_str.clone());
    info!("[Meeting] 会议音频已保存: {}", path_str);
    Some(path_str)
}

/// 会议音频目录：user_data_dir/meeting/音频/<日期>（按天归档）
fn meeting_dir() -> Result<PathBuf, String> {
    let base = crate::paths::user_data_dir()?;
    let day = format_day(unix_secs_now());
    Ok(base.join("meeting").join("音频").join(day))
}

/// 当前 Unix 秒（无外部时间库依赖）
fn unix_secs_now() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0)
}

/// Unix 秒 → 公历日期字符串 YYYY-MM-DD（Howard Hinnant 算法，无外部依赖）
fn format_day(secs: i64) -> String {
    let days = secs.div_euclid(86_400);
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = if m <= 2 { y + 1 } else { y };
    format!("{:04}-{:02}-{:02}", year, m, d)
}

/// 写 WAV（与 main.rs write_wav_file 相同实现，供 lib 侧复用）
fn write_wav_file(path: &PathBuf, samples: &[f32], sample_rate: u32) -> Result<(), String> {
    let spec = hound::WavSpec {
        channels: 1,
        sample_rate,
        bits_per_sample: 16,
        sample_format: hound::SampleFormat::Int,
    };
    let mut writer = hound::WavWriter::create(path, spec)
        .map_err(|e| format!("Failed to create WAV writer: {}", e))?;
    for sample in samples {
        let int_sample = (*sample * 32767.0).clamp(-32768.0, 32767.0) as i16;
        writer
            .write_sample(int_sample)
            .map_err(|e| format!("Failed to write sample: {}", e))?;
    }
    writer
        .finalize()
        .map_err(|e| format!("Failed to finalize WAV: {}", e))?;
    Ok(())
}

//! Streaming transcription module
//!
//! Manages the lifecycle of streaming transcription sessions for real-time
//! speech-to-text with stream-capable models (Qwen3-ASR, Parakeet, Voxtral).
//!
//! # Event Types
//!
//! - `streaming-text-update`: Emitted for each text update from the model
//! - `streaming-error`: Emitted when an error occurs during streaming
//!
//! # Architecture
//!
//! The worker thread (`run_stream_worker`) handles:
//! 1. Model loading via `ModelManager::get_or_load_model()`
//! 2. Checking streaming support via `BackendEnum::with_stream()`
//! 3. Processing audio frames from `StreamCmd::Feed`
//! 4. Emitting text updates to frontend via `emit_streaming_text()`
//! 5. Finalizing via `StreamCmd::Finalize`
//! 6. Canceling via `StreamCmd::Cancel`

use log::{debug, error, info, warn};
use std::sync::mpsc;
use std::sync::{
    atomic::{AtomicBool, Ordering},
    Arc, Mutex,
};
use std::time::Instant;
use tauri::{AppHandle, Emitter};
use transcribe_cpp::{CommitPolicy, StreamOptions, StreamText};

use crate::audio::StreamCmd;
use crate::model_manager::{LoadedModel, ModelManager};

/// 转写轨标识（方案 C：双引擎双轨独立转写）
///
/// 双轨模式下 mic / system 各自独立 worker + 独立模型实例并行转写，
/// 事件携带 source 区分来源；单轨模式（mixed 混音等）标记为 Single，
/// 事件 source 由调用方按实际输入源标记（mic / system / mixed）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TrackSource {
    /// 麦克风轨（独立 worker）
    Mic,
    /// 系统声音轨（独立 worker）
    System,
    /// 单轨模式（mixed 混音原逻辑，复用单 worker）
    Single,
}

impl TrackSource {
    /// 事件中携带的 source 标识
    pub fn tag(&self) -> &'static str {
        match self {
            TrackSource::Mic => "mic",
            TrackSource::System => "system",
            TrackSource::Single => "single",
        }
    }
}

/// 会议 meeting-segment 广播最小间隔（毫秒）
///
/// tentative 变化也触发广播后，若不节流，每个音频帧都会触发前端重译/重渲染。
/// 距上次广播不足该间隔时仅当 display 增量超过阈值才立即广播。
const MEETING_SEGMENT_MIN_INTERVAL_MS: u64 = 800;

/// 会议 meeting-segment 强制广播增量阈值（字符数）
///
/// display（committed + tentative）文本增量超过该阈值时，即使未到最小间隔
/// 也立即广播，避免长句在节流窗口内积压导致实时性变差。
const MEETING_SEGMENT_FORCE_MIN_DELTA: usize = 40;

/// Reset the ASR stream before its cumulative context can grow for an hour.
/// Each restart keeps the meeting session and segment indices intact.
const MEETING_STREAM_ROTATE_SECS: u64 = 600;

struct MeetingStreamCursor {
    session_start: Instant,
    next_index: u32,
    version: u32,
    last_end_ms: u64,
}

impl MeetingStreamCursor {
    fn new() -> Self {
        Self { session_start: Instant::now(), next_index: 0, version: 0, last_end_ms: 0 }
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum StreamLoopExit {
    Finished,
    Rotate,
    FeedFailed,
}

/// Event payload for streaming text updates
///
/// Sent to the frontend for real-time display of transcription progress.
/// Contains the combined text (committed + tentative), the delta text
/// that was added in this update, and whether this is the final result.
#[derive(Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StreamingTextEvent {
    /// Combined text for display (committed + tentative)
    pub display_text: String,
    /// Text added in this update (incremental)
    pub delta: String,
    /// Whether this is the final result
    pub is_final: bool,
    /// 来源轨标识：mic / system / mixed（方案 C 双轨透传，前端按轨择优展示）
    pub source: String,
}

/// Event payload for streaming errors
///
/// When streaming fails, this event preserves the committed text
/// that was confirmed before the error occurred.
#[derive(Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StreamingErrorEvent {
    /// Error message describing what went wrong
    pub error: String,
    /// Committed text preserved from before the error
    pub saved_text: String,
}

/// "meeting-segment" 事件负载（与 capture.rs StreamingFinalEvent 字段对齐）
///
/// 流式通道（StreamingWorker）原本只向 float-panel 窗口发
/// `streaming-text-update`，从不广播 `meeting-segment`，导致会议场景
/// （走流式通道的模型）前端 MeetingPanel 收不到任何分段、原文 0 段。
/// 此结构用于把流式文本转换为与 capture.rs 非流式 Final 分支一致的
/// `meeting-segment` 广播事件（serde camelCase）。
#[derive(Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MeetingSegmentEvent {
    pub session_id: Option<String>,
    /// true 表示句子已落定；未闭合尾句仍可原位修订。
    pub confirmed: bool,
    /// 语音片段索引（流式通道按句子递增分配，同 index 覆盖式更新当前未闭合段）
    pub segment_index: u32,
    /// 版本号（递增，防止旧结果覆盖新结果，也驱动前端重译）
    pub version: u32,
    /// 识别文本
    pub text: String,
    /// 开始时间（毫秒；流式模型无 VAD 时间戳，置 0）
    pub start_ms: u64,
    /// 结束时间（毫秒；流式模型无 VAD 时间戳，置 0）
    pub end_ms: u64,
    /// 来源轨标识：mic / system / mixed（方案 C；旧事件缺省视为 mixed 单轨）
    #[serde(default = "default_source")]
    pub source: String,
}

fn default_source() -> String {
    "mixed".to_string()
}

/// 按句子边界切分文本：返回 (完整句子列表, 未闭合尾部)。
///
/// 边界标点：中文句号/感叹号/问号/省略号、英文句点/感叹号/问号、换行。
/// 完整句子（以边界标点结尾）将作为独立历史段广播；未闭合尾部（尚无边界标点）
/// 作为当前段以同 index 覆盖式更新，随 tentative 文本增长实时刷新。
fn split_sentences(text: &str) -> (Vec<(String, usize)>, Option<String>) {
    const MAX_SEGMENT_CHARS: usize = 105;
    const PREFERRED_SPACE_CHARS: usize = 65;
    const PREFERRED_CLAUSE_CHARS: usize = 45;
    const MIN_SENTENCE_CHARS: usize = 12;
    let chars: Vec<char> = text.chars().collect();
    let mut sentences: Vec<(String, usize)> = Vec::new();
    let mut start = 0usize;
    while start < chars.len() {
        let mut cut = None;
        let mut clause_cut = None;
        let mut word_cut = None;
        for i in start..chars.len() {
            let ch = chars[i];
            let length = i + 1 - start;
            // An ASR transcript often has no punctuation. Prefer a clause or
            // word boundary before the hard limit instead of splitting words.
            if length >= PREFERRED_CLAUSE_CHARS && matches!(ch, '，' | ',' | '；' | ';' | '：' | ':') {
                clause_cut = Some(i + 1);
            }
            if length >= PREFERRED_SPACE_CHARS && ch.is_whitespace() {
                word_cut = Some(i + 1);
            }
            let decimal_point = ch == '.' && i > 0 && i + 1 < chars.len()
                && chars[i - 1].is_ascii_digit() && chars[i + 1].is_ascii_digit();
            if is_sentence_boundary(ch) && !decimal_point && length >= MIN_SENTENCE_CHARS {
                cut = Some(i + 1);
                break;
            }
            if length >= MAX_SEGMENT_CHARS {
                cut = Some(clause_cut.or(word_cut).unwrap_or(i + 1));
                break;
            }
        }
        let Some(end) = cut else { break };
        let s: String = chars[start..end].iter().collect::<String>().trim().to_string();
        if !s.is_empty() { sentences.push((s, end)); }
        start = end;
    }
    let tail: String = chars[start..].iter().collect::<String>().trim().to_string();
    if tail.is_empty() {
        (sentences, None)
    } else {
        (sentences, Some(tail))
    }
}

fn emit_remaining_meeting_segments(
    app_handle: &AppHandle,
    full_text: &str,
    sent_chars: usize,
    cursor: &mut MeetingStreamCursor,
    source_tag: &'static str,
    session_id: &Option<String>,
) {
    let remaining: String = full_text.chars().skip(sent_chars).collect();
    let (sentences, tail) = split_sentences(&remaining);
    for text in sentences.into_iter().map(|(text, _)| text).chain(tail) {
        cursor.version += 1;
        let end_ms = cursor.session_start.elapsed().as_millis() as u64;
        let event = MeetingSegmentEvent {
            session_id: session_id.clone(),
            confirmed: true,
            segment_index: cursor.next_index,
            version: cursor.version,
            text,
            start_ms: cursor.last_end_ms,
            end_ms,
            source: source_tag.to_string(),
        };
        let _ = app_handle.emit("meeting-segment", &event);
        cursor.last_end_ms = end_ms;
        cursor.next_index += 1;
    }
}

fn is_sentence_boundary(ch: char) -> bool {
    matches!(ch, '。' | '！' | '？' | '!' | '?' | '…' | '.' | '\n')
}

#[cfg(test)]
mod meeting_segment_tests {
    use super::split_sentences;

    #[test]
    fn long_unpunctuated_speech_is_bounded_and_cursor_keeps_the_tail() {
        let text = "spoken words without punctuation ".repeat(30);
        let (chunks, tail) = split_sentences(&text);
        assert!(chunks.len() >= 4);
        assert!(chunks.iter().all(|(chunk, _)| chunk.chars().count() <= 180));
        let consumed = chunks.last().unwrap().1;
        let expected_tail: String = text.chars().skip(consumed).collect();
        assert_eq!(tail.unwrap_or_default(), expected_tail.trim());
    }

    #[test]
    fn chinese_boundaries_advance_by_character_offset() {
        let text = "你好这是一个超过十二个字的完整句子。接着说一段未结束的内容";
        let (chunks, tail) = split_sentences(text);
        assert_eq!(chunks, vec![("你好这是一个超过十二个字的完整句子。".to_string(), 18)]);
        assert_eq!(tail.as_deref(), Some("接着说一段未结束的内容"));
    }

    #[test]
    fn ten_minutes_of_incremental_english_does_not_repeat_or_grow_a_segment() {
        let mut full = String::new();
        let mut cursor = 0usize;
        let mut emitted = Vec::new();
        let mut tail = None;
        for _ in 0..600 {
            full.push_str("a steady English discussion continues ");
            let remaining: String = full.chars().skip(cursor).collect();
            let (chunks, next_tail) = split_sentences(&remaining);
            let base = cursor;
            for (chunk, offset) in chunks {
                emitted.push(chunk);
                cursor = base + offset;
            }
            tail = next_tail;
            assert!(tail.as_ref().is_none_or(|text| text.chars().count() < 180));
        }
        assert!(emitted.len() > 100);
        assert!(emitted.iter().all(|text| text.chars().count() <= 180));
        let actual = format!("{} {}", emitted.join(" "), tail.unwrap_or_default());
        assert_eq!(actual.split_whitespace().collect::<Vec<_>>(), full.split_whitespace().collect::<Vec<_>>());
    }
}

// ============================================================================
// Streaming Worker Functions
// ============================================================================

/// Worker 线程主函数
///
/// 从 channel 接收音频帧，通过流式转录处理，发送文本更新事件。
///
/// # Arguments
///
/// * `model_manager` - 模型管理器（Arc<Mutex>）
/// * `rx` - StreamCmd 接收端
/// * `app_handle` - Tauri AppHandle 用于发送事件
/// * `scene_id` - 场景 ID（用于获取对应的模型）
/// * `stream_active` - 流状态标志（原子布尔）
///
/// # Flow
///
/// 1. 获取模型：通过 `ModelManager::get_or_load_model()` 加载模型
/// 2. 检查流式支持：调用 `backend.with_stream()` 进入流式上下文
/// 3. 处理音频帧：循环接收 `StreamCmd::Feed`，调用 `stream.feed()`
/// 4. 发送事件：当文本变化时调用 `emit_streaming_text()`
/// 5. 结束流：接收 `StreamCmd::Finalize`，返回最终文本
/// 6. 取消流：接收 `StreamCmd::Cancel`，重置流
/// 7. 不支持流式：调用 `drain_until_finalize()` 排空 channel
pub fn run_stream_worker(
    model_manager: Arc<Mutex<Option<ModelManager>>>,
    rx: mpsc::Receiver<StreamCmd>,
    app_handle: AppHandle,
    scene_id: String,
    stream_active: Arc<AtomicBool>,
    track: TrackSource,
    source_tag: &'static str,
    session_id: Option<String>,
) {
    // 【诊断日志】记录锁获取时间
    let lock_start = std::time::Instant::now();
    debug!("[StreamingWorker] ⏳ 正在获取 ModelManager 锁...");

    // 1. 获取模型（Arc 方案：获取后立即释放锁）
    let loaded_model: Arc<LoadedModel> = {
        let mut manager_guard = model_manager.lock().unwrap();

        // 【诊断日志】锁获取成功
        debug!("[StreamingWorker] ✅ ModelManager 锁已获取，耗时: {}ms", lock_start.elapsed().as_millis());
        let manager = match manager_guard.as_mut() {
            Some(m) => m,
            None => {
                error!("[StreamingWorker] ModelManager not available");
                emit_streaming_error(&app_handle, "ModelManager not available");
                stream_active.store(false, Ordering::Relaxed);
                return;
            }
        };

        // 获取模型（返回 Arc<LoadedModel>）：
        // 方案 C 双轨：mic / system 各自加载独立模型实例（C1 双实例真并行）；
        // 单轨：复用原有 get_or_load_model 共享模型。
        let model = match track {
            TrackSource::Mic | TrackSource::System => {
                manager.get_or_load_dual_model(track.tag())
            }
            TrackSource::Single => manager.get_or_load_model(&scene_id),
        };
        let model = match model {
            Ok(m) => m,
            Err(e) => {
                error!("[StreamingWorker] Failed to load model: {}", e);
                emit_streaming_error(&app_handle, &e);
                stream_active.store(false, Ordering::Relaxed);
                return;
            }
        };

        // 锁在这里释放！Arc<LoadedModel> 不依赖锁的生命周期
        debug!("[StreamingWorker] 🔓 模型已获取，锁即将释放，持有时间: {}ms", lock_start.elapsed().as_millis());
        model
    };

    // 【诊断日志】锁已释放，但 Arc 仍然有效
    debug!("[StreamingWorker] ✅ 锁已释放，开始流式转录（Arc 引用计数: {}）", Arc::strong_count(&loaded_model));

    // 2. 检查流式支持并执行流式操作（不需要持有锁）
    // 【会议模式修复】会议场景使用强化 commit 策略（CommitPolicy::StablePrefix +
    // stable_prefix_agreement_n = 1），让 committed 文本更快增长；配合
    // run_stream_loop 中 tentative 变化也触发广播的节流逻辑，实现实时分段/同传。
    // 其他场景保持默认 StreamOptions 不变，互不影响。
    let mut meeting_cursor = MeetingStreamCursor::new();
    let result = if scene_id == "meeting" {
        let requested_language = crate::config::load_config().ok().and_then(|saved| {
            let meeting = saved.config.meeting;
            match track {
                TrackSource::Single => meeting.source_language,
                TrackSource::Mic => meeting.mic_source_language,
                TrackSource::System => meeting.system_source_language,
            }
        });
        let language = requested_language.as_deref().and_then(|requested| {
            if requested == "auto" { return None; }
            loaded_model.capabilities.as_ref()
                .and_then(|caps| caps.languages.as_ref())
                .and_then(|supported| supported.iter().find(|candidate| {
                    candidate.eq_ignore_ascii_case(requested)
                        || candidate.to_ascii_lowercase().starts_with(&format!("{}-", requested.to_ascii_lowercase()))
                }))
                .cloned()
        });
        if requested_language.as_deref().filter(|value| *value != "auto").is_some() && language.is_none() {
            log::warn!("[StreamingWorker] Requested source language is unsupported by this model; using auto detection");
        }
        let mut consecutive_failures = 0u8;
        loop {
            let options = StreamOptions {
                commit_policy: CommitPolicy::StablePrefix,
                stable_prefix_agreement_n: 1,
                ..StreamOptions::default()
            };
            let exit = loaded_model.backend.with_stream_options(options, language.clone(), |stream| {
                stream_active.store(true, Ordering::Relaxed);
                run_stream_loop(stream, &app_handle, &scene_id, &rx, &stream_active, source_tag, &session_id, &mut meeting_cursor)
            });
            match exit {
                Some(StreamLoopExit::Rotate) => {
                    consecutive_failures = 0;
                    info!("[StreamingWorker] Rotated meeting ASR stream after {}s", meeting_cursor.session_start.elapsed().as_secs());
                }
                Some(StreamLoopExit::FeedFailed) if consecutive_failures < 2 => {
                    consecutive_failures += 1;
                    warn!("[StreamingWorker] Restarting ASR after feed failure ({}/3)", consecutive_failures);
                }
                Some(StreamLoopExit::FeedFailed) => {
                    emit_streaming_error(&app_handle, "语音识别连续失败，请结束并重新开始同传");
                    drain_meeting_stream_until_finalize(&rx);
                    break Some(StreamLoopExit::Finished);
                }
                other => break other,
            }
        }
    } else {
        loaded_model.backend.with_stream(|stream| {
            stream_active.store(true, Ordering::Relaxed);
            run_stream_loop(stream, &app_handle, &scene_id, &rx, &stream_active, source_tag, &session_id, &mut meeting_cursor)
        })
    };

    // 【诊断日志】流式操作完成
    let total_duration = lock_start.elapsed();
    debug!("[StreamingWorker] 🏁 流式转录完成，总耗时: {}ms ({}秒)", total_duration.as_millis(), total_duration.as_secs());

    // 4. 处理不支持流式的情况
    if result.is_none() {
        info!("[StreamingWorker] Model does not support streaming, draining channel");
        drain_until_finalize(rx);
    }

    // loaded_model (Arc) 在这里被 drop，引用计数减少
}

/// 流式处理主循环（在 Stream 会话锁内执行）
///
/// 从 channel 接收音频帧并喂给 Stream，处理文本变化事件。
/// 被 [`run_stream_worker`] 中 `with_stream` / `with_stream_options` 的闭包调用，
/// 两种 StreamOptions 路径共用同一套循环逻辑。
fn run_stream_loop(
    stream: &mut transcribe_cpp::Stream,
    app_handle: &AppHandle,
    scene_id: &str,
    rx: &mpsc::Receiver<StreamCmd>,
    stream_active: &AtomicBool,
    source_tag: &'static str,
    session_id: &Option<String>,
    cursor: &mut MeetingStreamCursor,
) -> StreamLoopExit {
    info!("[StreamingWorker] Stream started for scene: {}", scene_id);
    let stream_opened_at = Instant::now();

    // 追踪上一次的文本，用于检测变化
    let mut last_committed_len = 0usize;
    let mut last_tentative_len = 0usize;

    // 会议场景：流式文本转 meeting-segment 的版本计数器（全局递增，驱动前端覆盖/重译）

    // 【会议模式修复】meeting-segment 节流状态：上次广播时间与上次广播的 display 长度。
    // 初始值保证首帧立即广播（enough_time 为真）。
    let mut last_broadcast_time = Instant::now();
    let mut last_broadcast_display_len = 0usize;

    // 【会议模式修复】时间戳：流式通道无 VAD 音频时间来源，
    // 以会话开始为时间基准，广播时刻的 elapsed 毫秒作为近似音频时间。
    // 上一段的 end_ms（当前段 start_ms 取它，保证时间戳单调递增；首次为 0）

    // 【会议分段】按句子边界切分广播：完整句子作为历史段（segment_index 递增追加），
    // 未闭合尾部作为当前段（同 index 覆盖式更新，version 递增）。
    // meeting_segment_next_index：下一个可用段 index（已发完整句子数 + 1 之后的占位）。
    // 已落定的显示文本字符数。Nemotron 的 tentative 可能连续数分钟不提交，
    // 因此不能只按 committed 切段；超长显示文本也必须逐段落定。
    let mut meeting_sent_chars = 0usize;

    // 3. 处理音频帧循环
    while let Ok(cmd) = rx.recv() {
        match cmd {
            StreamCmd::Feed(pcm) => {
                match stream.feed(&pcm) {
                    Ok(update) => {
                        let text = stream.text();
                        let committed_len = text.committed.len();
                        let tentative_len = text.tentative.len();

                        // 检测文本是否真正变化：优先使用 StreamUpdate 元数据
                        // （committed_changed / tentative_changed），文本长度对比兜底
                        let text_changed = update.committed_changed || update.tentative_changed
                            || committed_len != last_committed_len
                            || tentative_len != last_tentative_len;

                        // 只在文本变化时打印日志和发送事件
                        if text_changed {
                        // 发送事件到前端
                            emit_streaming_text(app_handle, &text, false, source_tag);

                            // 【会议模式修复】流式通道向主窗口广播 meeting-segment，
                            // 与 capture.rs 非流式 Final 分支的事件协议保持一致。
                            // 触发条件：committed 或 tentative 任一变化（不再只等 committed）；
                            // 广播文本：text.display()（committed + tentative 完整展示）；
                            // 分段：按句子边界切分 display，完整句子作为新历史段
                            //   （segment_index 递增，前端追加），未闭合尾部作为当前段
                            //   （同 index 覆盖式更新，version 递增）；
                            // 节流：未闭合尾部受 800ms / 40字符 节流约束，避免每个音频帧
                            //   都触发前端重译/重渲染；完整句子落定不受节流限制立即广播。
                            if scene_id == "meeting" {
                                let now = Instant::now();
                                let full = text.display().to_string();
                                let display_len = full.chars().count();
                                let delta = display_len as isize - last_broadcast_display_len as isize;
                                let enough_time = now.duration_since(last_broadcast_time).as_millis() as u64
                                    >= MEETING_SEGMENT_MIN_INTERVAL_MS;
                                let big_delta = delta >= MEETING_SEGMENT_FORCE_MIN_DELTA as isize;

                                // 以显示文本的累计字符游标切段，而非仅依赖 committed。
                                // 已发出的前缀不重复发送；修订只影响当前未闭合尾部。
                                let remaining: String = full.chars().skip(meeting_sent_chars).collect();
                                let (sentences, tail) = split_sentences(&remaining);
                                let mut new_sentence_count = 0usize;

                                // 1. 广播新增完整句子或长度截断块（历史段：前端 append）
                                let base_chars = meeting_sent_chars;
                                for (s, consumed_chars) in &sentences {
                                    cursor.version += 1;
                                    let end_ms = cursor.session_start.elapsed().as_millis() as u64;
                                    let ev = MeetingSegmentEvent {
                                        session_id: session_id.clone(),
                                        confirmed: true,
                                        segment_index: cursor.next_index,
                                        version: cursor.version,
                                        text: s.clone(),
                                        start_ms: cursor.last_end_ms,
                                        end_ms,
                                        source: source_tag.to_string(),
                                    };
                                    let _ = app_handle.emit("meeting-segment", &ev);
                                    cursor.last_end_ms = end_ms;
                                    debug!(
                                        "[StreamingWorker] Emitted meeting-segment v{} (sentence idx {}, {} chars)",
                                        cursor.version,
                                        cursor.next_index,
                                        ev.text.chars().count()
                                    );
                                    cursor.next_index += 1;
                                    new_sentence_count += 1;
                                    meeting_sent_chars = base_chars + *consumed_chars;
                                }

                                // 2. 未闭合尾部：覆盖式广播当前段（受节流约束）
                                if let Some(tail_text) = tail {
                                    if new_sentence_count > 0 || enough_time || big_delta {
                                        cursor.version += 1;
                                        let end_ms = cursor.session_start.elapsed().as_millis() as u64;
                                        let ev = MeetingSegmentEvent {
                                            session_id: session_id.clone(),
                                            confirmed: false,
                                            segment_index: cursor.next_index,
                                            version: cursor.version,
                                            text: tail_text,
                                            start_ms: cursor.last_end_ms,
                                            end_ms,
                                            source: source_tag.to_string(),
                                        };
                                        let _ = app_handle.emit("meeting-segment", &ev);
                                        debug!(
                                            "[StreamingWorker] Emitted meeting-segment v{} (open idx {}, {} chars)",
                                            cursor.version,
                                            cursor.next_index,
                                            ev.text.chars().count()
                                        );
                                    }
                                }

                                if new_sentence_count > 0 || enough_time || big_delta {
                                    last_broadcast_time = now;
                                }
                                last_broadcast_display_len = display_len;
                            }

                            // 更新追踪值
                            last_committed_len = committed_len;
                            last_tentative_len = tentative_len;
                        }
                    }
                    Err(e) => {
                        error!("[StreamingWorker] Stream feed failed: {}", e);
                        if scene_id == "meeting" {
                            let text = stream.text().display();
                            emit_remaining_meeting_segments(
                                app_handle, &text, meeting_sent_chars,
                                cursor, source_tag, session_id,
                            );
                            stream_active.store(false, Ordering::Relaxed);
                            return StreamLoopExit::FeedFailed;
                        }
                    }
                }
                if scene_id == "meeting" && stream_opened_at.elapsed().as_secs() >= MEETING_STREAM_ROTATE_SECS {
                    if let Err(error) = stream.finalize() {
                        warn!("[StreamingWorker] Stream rotation finalize failed: {}", error);
                    }
                    let text = stream.text().display();
                    emit_remaining_meeting_segments(
                        app_handle, &text, meeting_sent_chars,
                        cursor, source_tag, session_id,
                    );
                    stream_active.store(false, Ordering::Relaxed);
                    return StreamLoopExit::Rotate;
                }
            }
            StreamCmd::Finalize(reply) => {
                match stream.finalize() {
                    Ok(_) => {
                        let text = stream.text();
                        info!("[StreamingWorker] Finalized, {} characters", text.display().chars().count());
                        // 【会议模式修复】停止时补发最终完整文本（tentative 部分此时已定稿），
                        // 同样按句子边界切分：未发句子作为新历史段，未闭合尾部作为最后一段落定。
                        if scene_id == "meeting" {
                            emit_remaining_meeting_segments(
                                app_handle, &text.display(), meeting_sent_chars,
                                cursor, source_tag, session_id,
                            );
                        }
                        // 发送最终文本事件到前端
                        //emit_streaming_text(app_handle, &text, true);
                        let _ = reply.send(Some(text.display()));
                    }
                    Err(_) => {
                        let _ = reply.send(None);
                    }
                }
                break;
            }
            StreamCmd::Cancel => {
                stream.reset();
                break;
            }
        }
    }

    stream_active.store(false, Ordering::Relaxed);
    info!("[StreamingWorker] Stream ended for scene: {}", scene_id);
    StreamLoopExit::Finished
}

fn drain_meeting_stream_until_finalize(rx: &mpsc::Receiver<StreamCmd>) {
    while let Ok(cmd) = rx.recv() {
        match cmd {
            StreamCmd::Feed(_) => {},
            StreamCmd::Finalize(reply) => { let _ = reply.send(None); break; },
            StreamCmd::Cancel => break,
        }
    }
}

/// 排空 channel 直到 Finalize（不支持流式时使用）
///
/// 当模型不支持流式转录时，丢弃所有音频帧，
/// 在收到 Finalize 命令时返回 None（触发 fallback）。
///
/// # Arguments
///
/// * `rx` - StreamCmd 接收端
pub fn drain_until_finalize(rx: mpsc::Receiver<StreamCmd>) {
    while let Ok(cmd) = rx.recv() {
        match cmd {
            StreamCmd::Feed(_) => {} // 丢弃音频帧
            StreamCmd::Finalize(reply) => {
                let _ = reply.send(None); // 返回 None，触发 fallback
                break;
            }
            StreamCmd::Cancel => break,
        }
    }
}

/// 发送流式文本事件
///
/// 通过 Tauri 的 `emit()` 发送 `streaming-text-update` 事件到前端。
/// 使用 `emit()` 发送到所有窗口，确保事件能被接收。
///
/// # Arguments
///
/// * `app_handle` - Tauri AppHandle
/// * `text` - StreamText（包含 committed 和 tentative）
/// * `is_final` - 是否是最终结果
pub fn emit_streaming_text(app_handle: &AppHandle, text: &StreamText, is_final: bool, source_tag: &'static str) {
    let display_text = format!("{}{}", text.committed, text.tentative);
    debug!(
        "[StreamingWorker] emit_streaming_text: display_text.len()={}, committed.len()={}, tentative.len()={}, is_final={}, source={}",
        display_text.len(), text.committed.len(), text.tentative.len(), is_final, source_tag
    );

    let event = StreamingTextEvent {
        display_text: display_text.clone(),
        delta: text.tentative.clone(),
        is_final,
        source: source_tag.to_string(),
    };

    // 使用 emit_to() 发送到 float-panel 窗口（与分段转录保持一致）
    // 这确保事件能被前端正确接收
    match app_handle.emit_to("float-panel", "streaming-text-update", event) {
        Ok(_) => {
            //info!("[StreamingWorker] Successfully emitted streaming-text-update to float-panel, display_text.len()={}", display_text.len());
        }
        Err(e) => {
            error!("[StreamingWorker] Failed to emit streaming-text-update: {}", e);
        }
    }
}

/// 发送流式错误事件
///
/// 当流式转录过程中发生错误时调用，通过 Tauri 发送 `streaming-error` 事件到前端。
///
/// # Arguments
///
/// * `app_handle` - Tauri AppHandle
/// * `error` - 错误消息
pub fn emit_streaming_error(app_handle: &AppHandle, error: &str) {
    error!("[StreamingWorker] 发送错误事件: {}", error);

    let event = StreamingErrorEvent {
        error: error.to_string(),
        saved_text: String::new(),
    };

    // 全局广播错误事件（主窗口和浮窗都能收到）
    match app_handle.emit("streaming-error", event) {
        Ok(_) => {
            info!("[StreamingWorker] Successfully broadcast streaming-error event");
        }
        Err(e) => {
            error!("[StreamingWorker] Failed to broadcast streaming-error: {}", e);
        }
    }
}

/// Streaming transcription manager
///
/// Manages the lifecycle of a streaming transcription session,
/// including audio frame processing, text updates, and error handling.
///
/// # Architecture
///
/// This struct is designed to be used by `AudioCapture` for routing
/// audio frames to the streaming backend. It holds:
/// - `app_handle`: For emitting events to the frontend
/// - `scene_id`: Identifier for the current recording scene
/// - `language`: Optional language code for transcription
/// - `committed_text`: Text confirmed by the model (for error recovery)
///
/// # Error Handling
///
/// When an error occurs during streaming, `handle_error()` emits a
/// `streaming-error` event with the saved committed text, allowing
/// the UI to display partial results even on failure.
pub struct StreamingTranscription {
    /// Tauri app handle for emitting events
    app_handle: AppHandle,
    /// Scene identifier for event routing
    scene_id: String,
    /// Optional language code for transcription
    language: Option<String>,
    /// Text confirmed by the model (stable, for error recovery)
    committed_text: String,
}

impl StreamingTranscription {
    /// Create a new streaming transcription instance
    ///
    /// # Arguments
    ///
    /// * `app_handle` - Tauri app handle for emitting events
    /// * `scene_id` - Scene identifier for event routing
    /// * `language` - Optional language code (e.g., "zh", "en")
    ///
    /// # Example
    ///
    /// ```ignore
    /// let streaming = StreamingTranscription::new(
    ///     app_handle,
    ///     "scene-123".to_string(),
    ///     Some("zh".to_string()),
    /// );
    /// ```
    pub fn new(app_handle: AppHandle, scene_id: String, language: Option<String>) -> Self {
        info!(
            "[StreamingTranscription] Created new instance for scene: {}, language: {:?}",
            scene_id, language
        );
        Self {
            app_handle,
            scene_id,
            language,
            committed_text: String::new(),
        }
    }

    /// Process an audio frame for streaming transcription
    ///
    /// Takes PCM audio samples and processes them through the streaming model.
    /// Returns `true` if processing should continue, `false` if an error occurred.
    ///
    /// # Architecture Note
    ///
    /// This method does NOT create a Stream here because `Stream<'a>` borrows
    /// `Session`'s lifetime. The actual Stream creation happens in AudioCapture's
    /// consumer loop where Session is available.
    ///
    /// Current implementation: Placeholder for testing routing logic.
    /// Full implementation requires:
    /// 1. AudioCapture creates Stream in consumer loop when Start command
    /// 2. AudioCapture calls stream.feed(pcm) and stream.text()
    /// 3. AudioCapture emits events via this struct's emit_text_update()
    ///
    /// # Arguments
    ///
    /// * `pcm` - Audio samples as f32 values (16kHz sample rate expected)
    ///
    /// # Returns
    ///
    /// `true` if processing succeeded and should continue,
    /// `false` if an error occurred and streaming should stop.
    pub fn process_frame(&mut self, _pcm: &[f32]) -> bool {
        // Placeholder: In full implementation, AudioCapture will:
        // 1. Create Stream in consumer loop (not here)
        // 2. Call stream.feed(pcm)
        // 3. Call stream.text() → emit_text_update()
        // 4. Handle errors via handle_error()

        // For now, just return true for testing routing logic
        // TODO: Remove this placeholder when integrating with actual Stream
        true
    }

    /// Finalize the streaming transcription
    ///
    /// Called when recording stops to flush any remaining audio
    /// and get the final transcription result.
    ///
    /// # Architecture Note
    ///
    /// This method signals end-of-stream in the architecture:
    /// - AudioCapture calls stream.finalize() in consumer loop
    /// - AudioCapture gets final text via stream.text()
    /// - This method emits the final event via emit_text_update()
    ///
    /// # TODO
    ///
    /// Current implementation is placeholder. Full implementation requires:
    /// 1. AudioCapture calls stream.finalize() in consumer loop
    /// 2. AudioCapture gets final StreamText
    /// 3. This method receives final text and emits final event
    pub fn finalize(&mut self) {
        // Placeholder: In full implementation, AudioCapture will:
        // 1. Call stream.finalize() in consumer loop
        // 2. Get final text via stream.text()
        // 3. Emit final streaming-text-update event

        // Emit final placeholder event for testing
        let final_text = StreamText {
            full: self.committed_text.clone(),
            committed: self.committed_text.clone(),
            tentative: String::new(),
        };
        self.emit_text_update(&final_text, true);

        info!(
            "[StreamingTranscription] Finalized for scene: {}",
            self.scene_id
        );
    }

    /// Handle a streaming error
    ///
    /// Emits a `streaming-error` event to the frontend with the error message
    /// and any committed text that was preserved before the error occurred.
    ///
    /// # Arguments
    ///
    /// * `error` - Error message describing what went wrong
    pub fn handle_error(&self, error: &str) {
        error!(
            "[StreamingTranscription] Error for scene {}: {}",
            self.scene_id, error
        );

        let event = StreamingErrorEvent {
            error: error.to_string(),
            saved_text: self.committed_text.clone(),
        };

        if let Err(e) = self.app_handle.emit("streaming-error", event) {
            warn!(
                "[StreamingTranscription] Failed to emit streaming-error event: {}",
                e
            );
        }
    }

    /// Emit a text update event to the frontend
    ///
    /// Sends a `streaming-text-update` event with the current transcription state.
    ///
    /// # Arguments
    ///
    /// * `text` - StreamText from the model containing committed and tentative text
    /// * `is_final` - Whether this is the final result (end of stream)
    pub fn emit_text_update(&mut self, text: &StreamText, is_final: bool) {
        // Update committed text for error recovery
        self.committed_text = text.committed.clone();

        // Calculate display text (committed + tentative)
        let display_text = format!("{}{}", text.committed, text.tentative);

        // Calculate delta (text added since last update)
        // For simplicity, we use tentative as delta in streaming
        // TODO: Track previous text for accurate delta calculation
        let delta = text.tentative.clone();

        let event = StreamingTextEvent {
            display_text,
            delta,
            is_final,
            // 单轨转录实例不区分轨，沿用既有 mixed 标记
            source: "mixed".to_string(),
        };

        if let Err(e) = self.app_handle.emit("streaming-text-update", event) {
            info!(
                "[StreamingTranscription] Failed to emit streaming-text-update event: {}",
                e
            );
        }
    }
}

impl Drop for StreamingTranscription {
    fn drop(&mut self) {
        info!(
            "[StreamingTranscription] Dropping instance for scene: {}",
            self.scene_id
        );
        // Resources will be cleaned up automatically
        // The committed_text is not persisted - it's only for error recovery during the session
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::mpsc;
    use std::thread;
    use std::time::Duration;

    #[test]
    fn test_streaming_text_event_serialization() {
        let event = StreamingTextEvent {
            display_text: "Hello world".to_string(),
            delta: " world".to_string(),
            is_final: false,
            source: "single".to_string(),
        };

        let json = serde_json::to_string(&event).unwrap();
        assert!(json.contains("Hello world"));
        assert!(json.contains("isFinal"));
        assert!(json.contains("single"));
    }

    #[test]
    fn test_streaming_error_event_serialization() {
        let event = StreamingErrorEvent {
            error: "Model failed".to_string(),
            saved_text: "Hello".to_string(),
        };

        let json = serde_json::to_string(&event).unwrap();
        assert!(json.contains("Model failed"));
        assert!(json.contains("Hello"));
    }

    #[test]
    fn test_drain_until_finalize_returns_none() {
        // 测试 Fallback 机制：不支持流式时返回 None
        let (tx, rx) = mpsc::channel();

        // 发送多个音频帧（应该被丢弃）
        for _ in 0..5 {
            tx.send(StreamCmd::Feed(vec![0.1, 0.2, 0.3])).unwrap();
        }

        // 发送 Finalize 命令
        let (reply, finalize_rx) = mpsc::channel();
        tx.send(StreamCmd::Finalize(reply)).unwrap();

        // 调用 drain_until_finalize
        drain_until_finalize(rx);

        // 应该收到 None（触发 fallback）
        let result = finalize_rx.recv_timeout(Duration::from_secs(1)).unwrap();
        assert!(result.is_none());
    }

    #[test]
    fn test_drain_until_finalize_handles_cancel() {
        // 测试：收到 Cancel 时应该立即退出
        let (tx, rx) = mpsc::channel();

        // 发送音频帧
        tx.send(StreamCmd::Feed(vec![0.1])).unwrap();

        // 发送 Cancel（而不是 Finalize）
        tx.send(StreamCmd::Cancel).unwrap();

        // drain_until_finalize 应该立即退出
        thread::spawn(move || {
            drain_until_finalize(rx);
        });

        // 等待线程结束（不应该超时）
        thread::sleep(Duration::from_millis(100));
    }

    #[test]
    fn test_drain_discards_all_frames_before_finalize() {
        // 测试：所有 Feed 命令应该被丢弃
        let (tx, rx) = mpsc::channel();

        // 发送大量音频帧
        let frame_count = 100;
        for i in 0..frame_count {
            tx.send(StreamCmd::Feed(vec![i as f32])).unwrap();
        }

        // 发送 Finalize
        let (reply, finalize_rx) = mpsc::channel();
        tx.send(StreamCmd::Finalize(reply)).unwrap();

        // drain_until_finalize 应该丢弃所有帧
        drain_until_finalize(rx);

        // 验证返回 None
        let result = finalize_rx.recv_timeout(Duration::from_secs(1)).unwrap();
        assert!(
            result.is_none(),
            "Fallback should return None to trigger batch transcription"
        );
    }
}

/**
 * 会议模式服务（P1 同声传译）
 *
 * 职责：
 * - 编排「后端会议会话（meeting.rs） + VAD 录音 + 流式 ASR 分段」的完整生命周期
 * - 维护前端会议会话状态（segments 原文、translations 译文、目标语言）
 * - 会议默认选用流式 ASR 模型（catalog capabilities.streaming=true，如
 *   nemotron-3.5-asr-streaming-0.6b / parakeet-unified-en-0.6b），未下载或
 *   切换失败时回退当前模型（asrFallback 标记）
 * - 分段到达立即触发翻译（去掉 P0 的 debounce），复用 translate 提示词预设 +
 *   LLM 流式输出（processTextStream，逐 token 增量写入译文）
 * - 会议报告：复用 meetingSecretary 提示词预设生成 Markdown 总结
 *
 * 事件协议（与 src-tauri/src/meeting.rs / audio/capture.rs 对齐）：
 * - start_meeting_recording / stop_meeting_recording 命令
 * - meeting-segment 事件（后端在 capture.rs Final 分支广播）
 * - llm-stream-delta 事件（后端命令 llm_process_text_stream 转发流式译文）
 */
import { invoke } from '@tauri-apps/api/core';
import { listen, type UnlistenFn } from '@tauri-apps/api/event';
import { getLlmPromptPresets, processText, processTextStream } from './llm';
import { startVadRecording, stopVadRecording, setStreamingMode } from './audio';
import { switchAsrModel } from './whisper';
import { getAsrModelList, loadConfig, saveConfig } from './config';
import { getFullModelId } from '../types';
import {
  QUICK_MODE_VALUE,
  getSceneMetaZh,
  getScenePromptTemplate,
  type MeetingSceneMode,
} from './meetingScenes';
import { createLogger } from './log';

const log = createLogger('Meeting');

/** 后端 StreamFinalEvent 对应结构（capture.rs StreamingFinalEvent，Rust 侧 serde 为 camelCase） */
export interface MeetingSegment {
  sessionId?: string;
  segmentIndex: number;
  version: number;
  /** false 为可修订的未闭合尾句；true 为已落定句子。 */
  confirmed: boolean;
  text: string;
  startMs: number;
  endMs: number;
  /** 来源轨：mixed（单轨默认）/ mic（麦克风轨）/ system（系统声音轨） */
  source: string;
}

/** 会议转写结果（Rust stop_meeting_recording 返回，serde 为 camelCase） */
export interface MeetingTranscript {
  sessionId: string;
  segments: MeetingSegment[];
  startedAtMs: number;
  endedAtMs: number;
  durationMs: number;
  audioPath: string | null;
}

/** 前端会议会话状态（可订阅） */
export interface MeetingSessionState {
  active: boolean;
  sessionId: string | null;
  /** 原文分段（按 segment_index 顺序） */
  segments: MeetingSegment[];
  /** 分段译文：segKey(source, segmentIndex) -> 译文（双轨下 mic/system 独立） */
  translations: Record<string, string>;
  /** Source text used for the currently displayed translation of each segment. */
  translationInputs: Record<string, string>;
  /** 已完成最终译文的分段；流式半成品不能用于文件导出。 */
  completedTranslations: Record<string, number>;
  /** 正在流式翻译中的分段 key（segKey(source, index)，用于 UI 流式动效） */
  translating: string[];
  /** 翻译失败（流式+非流式均失败）的分段 key，UI 提供点击重试 */
  failed: string[];
  /** 会议实际使用的 ASR 模型全 ID（流式模型） */
  activeAsrModelId: string | null;
  /** 流式 ASR 模型不可用/切换失败，已回退当前模型 */
  asrFallback: boolean;
  /** 目标语言（如 zh / en / ja） */
  targetLanguage: string;
  /** 双轨目标语言；未单独指定时沿用会议目标语言。 */
  trackTargets: Record<'mic' | 'system', string>;
  /** Per-track source-language hints for translation only; auto trusts the recognized text. */
  trackSources: Record<'mic' | 'system', string>;
  /** 会议开始时间（epoch ms，前端本地时钟） */
  startedAt: number | null;
  /** 停止后生成的报告文本 */
  report: string | null;
}

/** 语言代码 -> 显示名（用于翻译指令） */
const LANGUAGE_NAMES: Record<string, string> = {
  zh: '简体中文',
  'zh-CN': '简体中文',
  en: '英文',
  ja: '日文',
  ko: '韩文',
  fr: '法文',
  de: '德文',
  es: '西班牙文',
};

/** 翻译提示词兜底模板（与 P0 保持一致） */
const DEFAULT_TRANSLATE_PROMPT =
  '你是专业翻译，将用户提供的文本翻译成目标语言。只输出翻译结果，不附加任何说明。';

/** 分段唯一 key：双轨下 segmentIndex 可能跨轨重复（如 mic:3 与 system:3），以 source+index 定位 */
export function segKey(source: string, index: number): string {
  return `${source || 'mixed'}:${index}`;
}

function fmtClock(ms: number): string {
  const totalSec = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(totalSec / 3600);
  const m = Math.floor(totalSec / 60) % 60;
  const s = totalSec % 60;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

class MeetingService {
  private state: MeetingSessionState = {
    active: false,
    sessionId: null,
    segments: [],
    translations: {},
    translationInputs: {},
    completedTranslations: {},
    translating: [],
    failed: [],
    activeAsrModelId: null,
    asrFallback: false,
    targetLanguage: 'zh',
    trackTargets: { mic: 'zh', system: 'zh' },
    trackSources: { mic: 'auto', system: 'auto' },
    startedAt: null,
    report: null,
  };

  private listeners = new Set<(s: MeetingSessionState) => void>();
  private unlistenSegment: UnlistenFn | null = null;
  private unlistenStarted: UnlistenFn | null = null;
  /** 每个 source+segmentIndex 当前的翻译代次，避免双轨相同序号互相取消 */
  private translateGens = new Map<string, number>();
  /** 每个分段当前正在翻译的版本 key（避免同一版本重复触发） */
  private activeTranslateKeys = new Map<string, string>();
  private pendingTranslateKeys = new Set<string>();
  private activeTranslationCount = 0;
  private preferRecentPending = false;
  /** 未落定段只定期预览，避免长讲话时每次 ASR 修订都调用一次模型。 */
  private lastProvisionalTranslateAt = new Map<string, number>();
  /** 跨开始/停止保持递增，阻止旧会话的异步译文写进新会话。 */
  private sessionGeneration = 0;
  private starting = false;
  private stopping = false;
  private repairingTranslations = false;

  /** 获取当前会话状态快照 */
  getState(): MeetingSessionState {
    return {
      ...this.state,
      segments: [...this.state.segments],
      translations: { ...this.state.translations },
      translationInputs: { ...this.state.translationInputs },
      completedTranslations: { ...this.state.completedTranslations },
      trackTargets: { ...this.state.trackTargets },
      trackSources: { ...this.state.trackSources },
      translating: [...this.state.translating],
      failed: [...this.state.failed],
    };
  }

  /** 订阅会话状态变化，返回取消订阅函数 */
  subscribe(cb: (s: MeetingSessionState) => void): () => void {
    this.listeners.add(cb);
    cb(this.getState());
    return () => {
      this.listeners.delete(cb);
    };
  }

  private emit() {
    const snap = this.getState();
    this.listeners.forEach((cb) => cb(snap));
  }

  /** 双轨各自保留内容；只有同一 source + segmentIndex 的增量事件才覆盖旧内容。 */
  private upsertSegment(seg: MeetingSegment) {
    const arr = this.state.segments;
    const src = seg.source || 'mixed';

    // 1) 同 source 同 index：流式多次广播，覆盖旧文本
    // segmentIndex 在不同轨各自计数，不能跨轨按时间重叠去重；双方同时说话时
    // 两段都是有效内容，重复回声应由 AEC / ASR 处理，而不是在转写层丢弃。
    const sameIdx = arr.findIndex(
      (s) => (s.source || 'mixed') === src && s.segmentIndex === seg.segmentIndex,
    );
    if (sameIdx >= 0) {
      if (seg.version < arr[sameIdx].version) return false;
      arr[sameIdx] = { ...seg };
    } else {
      arr.push({ ...seg });
    }
    this.state.segments.sort(
      (a, b) => a.startMs - b.startMs || a.segmentIndex - b.segmentIndex,
    );
    return true;
  }

  /**
   * 开始会议：先注册后端会话与前端事件监听，再启动 VAD 录音。
   * 试用计数豁免由后端 activation 逻辑处理（会议模式不计入试用）。
   */
  async start(
    targetLanguage: string,
    saveAudio: boolean,
    trackTargets?: Partial<Record<'mic' | 'system', string>>,
    trackSources?: Partial<Record<'mic' | 'system', string>>,
  ): Promise<boolean> {
    if (this.state.active || this.starting || this.stopping) {
      log.warn('start() 已被调用，会议仍在录制或正在结束');
      return false;
    }

    this.starting = true;
    try {
      this.sessionGeneration += 1;
      this.translateGens.clear();
      this.activeTranslateKeys.clear();
      this.pendingTranslateKeys.clear();
      this.activeTranslationCount = 0;
      this.lastProvisionalTranslateAt.clear();
      // 1. 后端启动会议会话（注册 meeting-segment 累积监听）
      const sessionId = await invoke<string>('start_meeting_recording', { targetLanguage, saveAudio });
      this.state.sessionId = sessionId;

      // 2. 前端监听分段事件，实时更新原文
      if (this.unlistenSegment) {
        this.unlistenSegment();
        this.unlistenSegment = null;
      }
      this.unlistenSegment = await listen<MeetingSegment>('meeting-segment', (e) => {
        const seg = e.payload;
        if (!seg || typeof seg.text !== 'string') return;
        if (!this.state.sessionId || seg.sessionId !== this.state.sessionId) return;
        const idx = seg.segmentIndex;
        const src = seg.source || 'mixed';
        // 双轨按 source + segmentIndex 独立更新；单轨事件使用 mixed source。
        const accepted = this.upsertSegment({
          segmentIndex: idx,
          version: seg.version,
          confirmed: seg.confirmed,
          text: seg.text,
          startMs: seg.startMs,
          endMs: seg.endMs,
          source: src,
        });
        if (!accepted) return;
        const key = segKey(src, idx);
        this.emit();
        void this.streamTranslate(key, idx, seg.text, seg.version);
      });

      this.unlistenStarted = await listen<{ targetLanguage: string }>('meeting-started', () => {
        // 后端已确认启动（可选回执）
      });

      // 3. 会议默认选用流式 ASR 模型（catalog capabilities.streaming=true）
      //    未下载或切换失败时回退当前模型（内部记录 asrFallback 标记）
      await this.trySelectStreamingAsrModel();

      // 4. 开启流式转写并启动录音
      this.state.active = true;
      this.state.targetLanguage = targetLanguage;
      this.state.trackTargets = {
        mic: trackTargets?.mic || targetLanguage,
        system: trackTargets?.system || targetLanguage,
      };
      this.state.trackSources = {
        mic: trackSources?.mic || 'auto',
        system: trackSources?.system || 'auto',
      };
      this.state.startedAt = Date.now();
      this.state.segments = [];
      this.state.translations = {};
      this.state.translationInputs = {};
      this.state.completedTranslations = {};
      this.state.translating = [];
      this.state.failed = [];
      this.state.report = null;
      this.emit();

      await setStreamingMode(true);
      // 补传会议场景 ID，Rust start_vad_recording(scene_id 必填) 不再报 missing required key sceneId
      const ok = await startVadRecording('meeting');
      if (!ok) {
        log.error('startVadRecording 失败，会议已进入无录音状态');
        // 复位后端会议会话（若已启动），避免「会议已在录制中」死锁
        await invoke('stop_meeting_recording').catch(() => undefined);
        this.unlistenSegment?.();
        this.unlistenSegment = null;
        this.unlistenStarted?.();
        this.unlistenStarted = null;
        this.state.active = false;
        this.state.sessionId = null;
        this.emit();
        return false;
      }
      return true;
    } catch (err) {
      log.error(`会议启动失败: ${err}`);
      // 复位后端会议会话（若已启动），避免 session 死锁
      await invoke('stop_meeting_recording').catch(() => undefined);
      this.unlistenSegment?.();
      this.unlistenSegment = null;
      this.unlistenStarted?.();
      this.unlistenStarted = null;
      this.state.active = false;
      this.state.sessionId = null;
      this.emit();
      return false;
    } finally {
      this.starting = false;
    }
  }

  /**
   * 停止会议：先停录音（flush 最后分段，后端监听仍存活以捕获收尾段），
   * 再调用后端 stop_meeting_recording 取权威分段清单与时间戳。
   */
  async stop(): Promise<MeetingTranscript | null> {
    if (!this.state.active || this.starting || this.stopping) {
      log.warn('stop() 调用时会议未激活');
      return null;
    }
    this.stopping = true;
    this.state.active = false;
    this.emit();

    try {
      // 1. 停录音，flush 流式 ASR 最后一段（此时 Rust 端 meeting 监听仍生效）
      await stopVadRecording();

      // 2. 停止后端会话并取权威分段
      const transcript = await invoke<MeetingTranscript>('stop_meeting_recording');
      if (transcript && Array.isArray(transcript.segments)) {
        // 以后端累积结果为准；双轨只按 source+segmentIndex 去重，保留真实重叠发言。
        const byKey = new Map<string, MeetingSegment>();
        for (const seg of transcript.segments) {
          const src = seg.source || 'mixed';
          byKey.set(segKey(src, seg.segmentIndex), {
            segmentIndex: seg.segmentIndex,
            version: seg.version,
            confirmed: seg.confirmed,
            text: seg.text,
            startMs: seg.startMs,
            endMs: seg.endMs,
            source: src,
          });
        }
        const mergedList = [...byKey.values()].sort(
          (a, b) => a.startMs - b.startMs || a.segmentIndex - b.segmentIndex,
        );
        this.state.segments = mergedList;
      }

      this.emit();
      return transcript;
    } catch (err) {
      log.error(`会议停止失败: ${err}`);
      await invoke('stop_meeting_recording').catch(() => undefined);
      return null;
    } finally {
      // 结束录音后仍允许本次已收到的片段完成译文，便于直接导出。
      // 事件监听在此解除；下一次 start() 会推进 sessionGeneration，
      // 使旧会议尚未结束的翻译任务无法写入新会议。
      this.unlistenSegment?.();
      this.unlistenSegment = null;
      this.unlistenStarted?.();
      this.unlistenStarted = null;
      this.state.sessionId = null;
      this.stopping = false;
      this.emit();
    }
  }

  /** 取消会议（不取报告，仅清理后端会话） */
  async cancel(): Promise<void> {
    try {
      await this.stop();
    } catch {
      // 忽略
    }
  }

  /** 生成同传总结报告（按场景模式区分模板与元信息字段；meeting 场景复用 meetingSecretary 预设，quick 用通用模板） */
  async generateReport(
    topic?: string,
    participants?: string,
    scene?: MeetingSceneMode,
  ): Promise<string | null> {
    try {
      const segments = this.state.segments;
      if (segments.length === 0) {
        log.warn('generateReport: 无分段内容');
        return null;
      }

      const mode: MeetingSceneMode = scene ?? QUICK_MODE_VALUE;
      const presets = await getLlmPromptPresets();
      // quick 用通用模板；meeting 优先复用 meetingSecretary 预设；课程/讲座/其他用场景化引导模板
      const scenePrompt = getScenePromptTemplate(mode);
      const template =
        mode === QUICK_MODE_VALUE
          ? scenePrompt
          : mode === 'meeting'
            ? presets?.meetingSecretary || scenePrompt
            : scenePrompt || presets?.meetingSecretary || '';
      const body = segments
        .map((s) => `[${fmtClock(s.startMs)} - ${fmtClock(s.endMs)}] ${s.text.trim()}`)
        .join('\n');

      // 【报告元信息】把已填写的场景字段（主题/参会人、课程名/讲师等）带入生成模板
      // （作为转录正文前缀），让 LLM 在总结时感知元信息并落进报告结构。
      const meta = getSceneMetaZh(mode);
      const metaLines: string[] = [];
      if (topic && topic.trim()) metaLines.push(`${meta.field1}：${topic.trim()}`);
      if (participants && participants.trim()) metaLines.push(`${meta.field2}：${participants.trim()}`);
      const metaBlock = metaLines.length > 0 ? `${metaLines.join('\n')}\n\n` : '';

      // prompt 通道：场景模板走 system 提示词，转录正文走 text，LLM 真正参与总结
      const systemPrompt = template
        ? template
        : `请将以下${mode === QUICK_MODE_VALUE ? '同传' : mode === 'meeting' ? '会议' : mode === 'course' ? '课堂' : mode === 'lecture' ? '讲座' : '录音'}转录内容整理为标准记录文档（Markdown）`;
      const inputText = metaBlock + body;

      const resp = await processText(inputText, { prompt: systemPrompt });
      if (!resp.success) {
        log.error(`报告生成失败: ${resp.error}`);
        return null;
      }
      this.state.report = resp.text;
      this.emit();
      return resp.text;
    } catch (err) {
      log.error(`报告生成异常: ${err}`);
      return null;
    }
  }

  /**
   * 分段到达立即翻译（P1 同传：去掉 P0 的 debounce）。
   * 复用 translate 提示词预设 + LLM 流式输出：
   * - processTextStream 逐 delta 增量写入 translations[key]，UI 实时流式渲染
   * - 同一分段新版本到达时，旧翻译任务自动失效（代次检查）
   * - 流式失败时回退非流式 processText 再试一次
   *
   * @param key 分段唯一 key（segKey(source, index)，双轨下 mic/system 独立）
   * @param index 分段序号（仅日志与展示用）
   */
  private async streamTranslate(key: string, index: number, text: string, version: number) {
    if (!text || !text.trim()) return;
    if (this.state.completedTranslations[key] === version) return;
    const segmentAtStart = this.state.segments.find((item) =>
      segKey(item.source || 'mixed', item.segmentIndex) === key);
    const confirmedAtStart = segmentAtStart?.confirmed ?? false;

    const activeKey = `${key}:${version}`;
    // A provisional ASR segment can change every 800 ms. Keep only one LLM request
    // per segment; when it finishes, translate the newest version once.
    const active = this.activeTranslateKeys.get(key);
    if (active) {
      if (active !== activeKey) this.pendingTranslateKeys.add(key);
      return;
    }
    if (this.state.translationInputs[key] === text.trim() && this.state.translations[key] &&
        !this.state.failed.includes(key)) {
      const segment = this.state.segments.find((item) =>
        segKey(item.source || 'mixed', item.segmentIndex) === key);
      if (segment?.confirmed) {
        this.state.completedTranslations[key] = version;
        this.emit();
      }
      return;
    }
    if (!confirmedAtStart && (text.trim().length < 18 ||
        Date.now() - (this.lastProvisionalTranslateAt.get(key) ?? 0) < 3000)) {
      return;
    }
    if (this.activeTranslationCount >= 2) {
      this.pendingTranslateKeys.add(key);
      return;
    }
    this.pendingTranslateKeys.delete(key);
    this.activeTranslationCount++;
    if (!confirmedAtStart) this.lastProvisionalTranslateAt.set(key, Date.now());

    const gen = (this.translateGens.get(key) ?? 0) + 1;
    const sessionGeneration = this.sessionGeneration;
    const isSameGeneration = () =>
      sessionGeneration === this.sessionGeneration && gen === this.translateGens.get(key);
    const isCurrent = () => isSameGeneration() && this.state.segments.some((segment) =>
      segKey(segment.source || 'mixed', segment.segmentIndex) === key && segment.version === version);
    this.translateGens.set(key, gen);
    this.activeTranslateKeys.set(key, activeKey);

    // 新翻译开始：保留旧译文作占位（避免"显示全部→闪掉→再显示全部"闪烁），
    // 仅清失败标记；新译文完成后原子替换。
    this.state.failed = this.state.failed.filter((i) => i !== key);
    delete this.state.completedTranslations[key];
    const previousTranslation = this.state.translations[key];

    // 标记正在翻译（UI 流式动效）
    if (!this.state.translating.includes(key)) {
      this.state.translating = [...this.state.translating, key];
    }
    this.emit();

    try {
      const source = key.split(':', 1)[0];
      const targetLanguage = source === 'mic' || source === 'system'
        ? this.state.trackTargets[source]
        : this.state.targetLanguage;
      const targetName = LANGUAGE_NAMES[targetLanguage] || targetLanguage;
      const sourceHint = source === 'mic' || source === 'system' ? this.state.trackSources[source] : 'auto';
      const sourceInstruction = sourceHint && sourceHint !== 'auto'
        ? `\n预期原语种：${LANGUAGE_NAMES[sourceHint] || sourceHint}。若识别文本与预期不符，以实际文本为准。`
        : '';
      // prompt 通道：翻译模板（system 提示词）与正文分离，避免被拼进原文
      // The general translation preset can explicitly say "translate to English".
      // Meeting translation must use its own selected target without a conflicting preset.
      const systemPrompt = `${DEFAULT_TRANSLATE_PROMPT}\n本次翻译必须使用${targetName}，不得改用其他语言。${sourceInstruction}\n只输出${targetName}译文。`;
      const inputText = text.trim();
      const confirmed = this.state.segments.find((segment) =>
        segKey(segment.source || 'mixed', segment.segmentIndex) === key)?.confirmed ?? false;

      // 流式翻译：本地累积新译文。已有旧译文（重译场景）时保留占位不更新 UI，
      // 完成后原子替换；无旧译文（首次翻译）时流式渲染，保持同传实时性。
      let accumulated = '';
      let lastUiUpdateAt = 0;
      const resp = await processTextStream(inputText, {
        requestId: `meeting_${sessionGeneration}_${key}_${version}_${gen}`,
        prompt: systemPrompt,
        timeoutSeconds: confirmed ? 20 : 10,
        onDelta: (delta) => {
          if (!isSameGeneration()) return; // 已被新会话取代
          accumulated += delta;
          if (!previousTranslation) {
            this.state.translations[key] = accumulated;
            this.state.translationInputs[key] = inputText;
            const now = Date.now();
            if (now - lastUiUpdateAt >= 120) {
              this.emit();
              lastUiUpdateAt = now;
            }
          }
        },
      });

      if (!isSameGeneration()) return;
      if (resp.success && resp.text) {
        this.state.translations[key] = resp.text.trim();
        this.state.translationInputs[key] = inputText;
        if (isCurrent() && confirmed) this.state.completedTranslations[key] = version;
        this.state.failed = this.state.failed.filter((i) => i !== key);
      } else {
        // Only settled text deserves a second request. A provisional revision
        // will be superseded soon; retrying it blocks the live queue.
        if (!confirmed) throw new Error(resp.error || '临时译文生成超时');
        // 非流式回退：流式通道失败时用非流式 processText 重试一次
        log.warn(`分段 #${index} 流式翻译失败(${resp.error})，回退非流式重试`);
        const fallbackResp = await processText(inputText, { prompt: systemPrompt, timeoutSeconds: 12 });
        if (!isSameGeneration()) return;
        if (fallbackResp.success && fallbackResp.text) {
          this.state.translations[key] = fallbackResp.text.trim();
          this.state.translationInputs[key] = inputText;
          if (isCurrent() && confirmed) this.state.completedTranslations[key] = version;
          this.state.failed = this.state.failed.filter((i) => i !== key);
        } else {
          log.warn(`分段 #${index} 非流式回退也失败: ${fallbackResp.error}`);
          if (!previousTranslation) {
            delete this.state.translations[key];
            delete this.state.translationInputs[key];
          }
          // 两路均失败：标记失败供 UI 提供点击重试，并释放活动锁允许重入
          if (!this.state.failed.includes(key)) {
            this.state.failed = [...this.state.failed, key];
          }
          this.activeTranslateKeys.delete(key);
        }
      }
    } catch (err) {
      if (!isSameGeneration()) return;
      log.warn(`分段 #${index} 翻译异常: ${err}`);
      if (!previousTranslation) {
        delete this.state.translations[key];
        delete this.state.translationInputs[key];
      }
      if (!this.state.failed.includes(key)) this.state.failed = [...this.state.failed, key];
      // 异常同样释放活动锁，允许用户点击重试
      this.activeTranslateKeys.delete(key);
    } finally {
      if (isSameGeneration()) {
        if (this.activeTranslateKeys.get(key) === activeKey) this.activeTranslateKeys.delete(key);
        this.activeTranslationCount = Math.max(0, this.activeTranslationCount - 1);
        this.state.translating = this.state.translating.filter((i) => i !== key);
        this.emit();
        const latest = this.state.segments.find((segment) =>
          segKey(segment.source || 'mixed', segment.segmentIndex) === key);
        if (latest && latest.version !== version && latest.text.trim() &&
            (latest.confirmed || Date.now() - (this.lastProvisionalTranslateAt.get(key) ?? 0) >= 3000)) {
          // Coalesce all intermediate ASR revisions into one next request.
          this.pendingTranslateKeys.add(key);
        }
        this.drainPendingTranslations();
      }
    }
  }

  private drainPendingTranslations() {
    while (this.activeTranslationCount < 2 && this.pendingTranslateKeys.size > 0) {
      const keys = [...this.pendingTranslateKeys];
      // An active segment can requeue itself when ASR revises its text. Picking
      // it again here would immediately re-add the same key and spin forever
      // on the renderer thread, freezing the whole meeting window.
      const available = keys.filter((candidate) => !this.activeTranslateKeys.has(candidate));
      if (available.length === 0) return;
      // Settled subtitles must not wait behind repeatedly changing live tails.
      const confirmed = available.filter((candidate) => this.state.segments.some((segment) =>
        segKey(segment.source || 'mixed', segment.segmentIndex) === candidate && segment.confirmed));
      // Reserve capacity for live speech even when older settled segments are
      // catching up. Alternate newest/oldest so neither side starves.
      const pool = confirmed.length > 0 ? confirmed : available;
      const key = this.preferRecentPending ? pool[pool.length - 1] : pool[0];
      this.preferRecentPending = !this.preferRecentPending;
      this.pendingTranslateKeys.delete(key);
      const segment = this.state.segments.find((item) =>
        segKey(item.source || 'mixed', item.segmentIndex) === key);
      if (segment?.text.trim()) {
        void this.streamTranslate(key, segment.segmentIndex, segment.text, segment.version);
      }
    }
  }

  /**
   * 重试指定分段的翻译（UI「翻译失败 · 点击重试」触发）。
   * 使用该段最新文本重新走流式翻译链路（失败仍会再次标记）。
   *
   * @param key 分段唯一 key（segKey(source, index)）
   */
  async retryTranslate(key: string): Promise<void> {
    const seg = this.state.segments.find(
      (s) => segKey(s.source || 'mixed', s.segmentIndex) === key,
    );
    if (!seg) return;
    // 释放活动锁并复位状态，允许重新进入翻译链路
    if (this.activeTranslateKeys.has(key)) return;
    this.state.failed = this.state.failed.filter((i) => i !== key);
    delete this.state.completedTranslations[key];
    this.state.translating = this.state.translating.filter((i) => i !== key);
    this.emit();
    await this.streamTranslate(key, seg.segmentIndex, seg.text, seg.version);
  }

  /** Repair up to one page of settled, missing translations with bounded local work. */
  async repairMissingTranslations(): Promise<{ attempted: number; remaining: number }> {
    if (this.state.active || this.stopping || this.repairingTranslations) {
      return { attempted: 0, remaining: this.countMissingTranslations() };
    }
    this.repairingTranslations = true;
    const generation = this.sessionGeneration;
    const pending = this.state.segments.filter((segment) => {
      const key = segKey(segment.source || 'mixed', segment.segmentIndex);
      return segment.confirmed && segment.text.trim() &&
        this.state.completedTranslations[key] !== segment.version &&
        !this.state.translating.includes(key);
    }).slice(0, 20);
    let cursor = 0;
    let attempted = 0;
    try {
      const worker = async () => {
        while (generation === this.sessionGeneration && !this.state.active) {
          const segment = pending[cursor++];
          if (!segment) return;
          const key = segKey(segment.source || 'mixed', segment.segmentIndex);
          if (this.state.completedTranslations[key] === segment.version || this.state.translating.includes(key)) continue;
          attempted++;
          await this.retryTranslate(key);
        }
      };
      await Promise.all([worker(), worker()]);
      return { attempted, remaining: this.countMissingTranslations() };
    } finally {
      this.repairingTranslations = false;
    }
  }

  private countMissingTranslations(): number {
    return this.state.segments.filter((segment) => segment.text.trim() &&
      (!segment.confirmed || this.state.completedTranslations[segKey(segment.source || 'mixed', segment.segmentIndex)] !== segment.version)).length;
  }

  /**
   * 会议默认选用流式 ASR 模型（catalog capabilities.streaming=true）。
   * 目标模型来自 config.meeting.asrModelId：
   * - 未下载 / 不在 catalog / 非流式模型：直接回退（asrFallback=true）
   * - 已在用该模型：无需切换
   * - 切换成功：记录 activeAsrModelId 并同步 config.globalModelConfig
   * - 切换失败：回退当前模型（asrFallback=true）
   */
  async trySelectStreamingAsrModel(): Promise<void> {
    this.state.activeAsrModelId = null;
    this.state.asrFallback = false;
    try {
      const config = await loadConfig();
      const targetBaseId = config.meeting?.asrModelId?.trim();
      if (!targetBaseId) {
        this.state.asrFallback = true;
        return;
      }

      const list = await getAsrModelList();
      const preset = list.find(
        (m) => m.preset.id.toLowerCase() === targetBaseId.toLowerCase()
      );
      // 目标不存在或非流式模型 -> 回退
      if (!preset || !preset.preset.supportsStreaming) {
        log.warn(`会议流式 ASR 模型 ${targetBaseId} 不可用（非流式/不在 catalog），回退当前模型`);
        this.state.asrFallback = true;
        return;
      }
      // 目标未下载 -> 回退（不自动下载，避免会议启动被拖慢）
      if (!preset.downloaded || !preset.path) {
        log.warn(`会议流式 ASR 模型 ${targetBaseId} 未下载，回退当前模型`);
        this.state.asrFallback = true;
        return;
      }

      // 目标全 ID：优先已激活量化 -> 已下载量化 -> catalog 推荐量化
      const quant =
        preset.activeQuant ||
        preset.downloadedQuants?.[0] ||
        preset.quantVariants.find((v) => v.isRecommended)?.quant ||
        preset.quantVariants[0]?.quant;
      const newFullId = quant ? `${preset.preset.id}-${quant}` : preset.preset.id;

      const oldRef = config.globalModelConfig?.asrModel;
      const oldFullId = oldRef ? getFullModelId(oldRef) : null;
      if (oldFullId === newFullId) {
        // 当前已在流式模型上
        this.state.activeAsrModelId = newFullId;
        return;
      }

      log.info(`会议切换 ASR 模型：${oldFullId ?? 'null'} -> ${newFullId}`);
      const result = await switchAsrModel(oldFullId, newFullId);
      if (result.success) {
        await saveConfig({
          ...config,
          globalModelConfig: {
            ...config.globalModelConfig,
            asrModel: { modelId: preset.preset.id, quantization: quant },
          },
        });
        this.state.activeAsrModelId = newFullId;
        log.info(`会议流式 ASR 模型已生效：${newFullId}`);
      } else {
        log.warn(`会议流式 ASR 模型切换失败(${result.error})，回退当前模型`);
        this.state.asrFallback = true;
      }
    } catch (err) {
      log.warn(`会议流式 ASR 模型选择异常，回退当前模型: ${err}`);
      this.state.asrFallback = true;
    }
  }
}

/** 全局单例 */
export const meetingService = new MeetingService();

/** 便捷订阅函数（组件可直接使用） */
export function subscribeMeeting(cb: (s: MeetingSessionState) => void): () => void {
  return meetingService.subscribe(cb);
}

/** 方案 C 双引擎双轨：开启/关闭双轨独立转写（后端 set_dual_track，默认单轨） */
export async function setDualTrack(enabled: boolean): Promise<void> {
  await invoke('set_dual_track', { enabled });
}

/** 查询当前双轨模式 */
export async function getDualTrack(): Promise<boolean> {
  return await invoke<boolean>('get_dual_track');
}

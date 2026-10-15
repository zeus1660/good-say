/**
 * 会议模式面板（P1 同声传译）
 *
 * 双栏界面：原文（分段时间线）/ 译文（流式渲染），录音指示，结束总结按钮。
 * - 译文栏按 token 流式渲染：分段到达立即翻译，翻译中显示闪烁光标
 * - 顶部展示当前 ASR 模型（流式模型 / 回退标记）
 * - 视图容器 + pill tab（会议 / 报告）：会议 tab 为实时双栏与操作区，
 *   报告 tab 为总结报告展示与导出
 * 录音由 meetingService 内部编排 VAD 录音。
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { marked } from 'marked';
import DOMPurify from 'dompurify';
import { meetingService, subscribeMeeting, type MeetingSessionState } from '../services/meeting';
import { loadConfig, saveConfig, getAsrModelList, type AsrModelWithStatus } from '../services/config';
import { subscribeToDownloadComplete } from '../services/downloader';
import { useToast } from './ui/Toast';
import MeetingMetaModal from './ui/MeetingMetaModal';
import { createLogger } from '../services/log';

const log = createLogger('MeetingPanel');

interface MeetingPanelProps {
  /** 返回主页（由 App.tsx 控制视图切换） */
  onClose: () => void;
  /** 全局 LLM 是否未配置（用于顶部被动提示条兜底） */
  llmMissing?: boolean;
}

type MeetingTab = 'meeting' | 'report';

const LANGUAGE_OPTIONS: { code: string; label: string }[] = [
  { code: 'zh', label: '中文' },
  { code: 'en', label: 'English' },
  { code: 'ja', label: '日本語' },
  { code: 'ko', label: '한국어' },
];

function fmtClock(ms: number): string {
  // 防御：非有限数字（如 NaN / undefined 误传）时显示占位，避免 NaN:NaN
  if (!Number.isFinite(ms) || ms < 0) return '--:--';
  const totalSec = Math.max(0, Math.floor(ms / 1000));
  const m = Math.floor(totalSec / 60);
  const s = totalSec % 60;
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

/** 应用内快捷键提示文案（macOS 显示 ⌘，其他平台显示 Ctrl） */
const IS_MAC = typeof navigator !== 'undefined' && /Mac|iPhone|iPad|iPod/.test(navigator.userAgent);
const MEETING_SHORTCUT_LABEL = IS_MAC ? '⌘⇧M' : 'Ctrl+Shift+M';

export default function MeetingPanel({ onClose, llmMissing }: MeetingPanelProps) {
  const { t } = useTranslation();
  const { showToast } = useToast();
  const [state, setState] = useState<MeetingSessionState>(meetingService.getState());
  const [activeTab, setActiveTab] = useState<MeetingTab>('meeting');
  const [targetLanguage, setTargetLanguage] = useState('zh');
  const [saveAudio, setSaveAudio] = useState(false);
  const [reportDir, setReportDir] = useState<string | undefined>(undefined);
  const [autoSavePath, setAutoSavePath] = useState<string | undefined>(undefined);
  const [configLoaded, setConfigLoaded] = useState(false);
  const [elapsed, setElapsed] = useState(0);
  const [reportBusy, setReportBusy] = useState(false);
  const [asrModels, setAsrModels] = useState<AsrModelWithStatus[]>([]);
  const [meetingAsrModelId, setMeetingAsrModelId] = useState('');
  // 报告元信息（会议主题/参会人员）：会前/会中可提前编辑并持久化，生成报告时带入模板
  const [meetingTopic, setMeetingTopic] = useState('');
  const [meetingParticipants, setMeetingParticipants] = useState('');
  // 元信息弹窗状态：required=true 表示生成报告前补填（关键字段必填），false 表示提前编辑
  const [metaModalOpen, setMetaModalOpen] = useState(false);
  const [metaModalRequired, setMetaModalRequired] = useState(false);
  // 报告页双模式：'view' 用 marked 渲染 Markdown 预览，'edit' 用 textarea 编辑
  const [viewMode, setViewMode] = useState<'view' | 'edit'>('view');
  const [draft, setDraft] = useState('');
  const timerRef = useRef<number | null>(null);
  // 双栏滚动跟随：默认跟随最新内容；用户上滑后暂停跟随，显示「回到最新」按钮
  const originScrollRef = useRef<HTMLDivElement | null>(null);
  const transScrollRef = useRef<HTMLDivElement | null>(null);
  const [follow, setFollow] = useState({ origin: true, trans: true });
  const [showJump, setShowJump] = useState({ origin: false, trans: false });

  // 订阅会话状态
  useEffect(() => {
    const unsub = subscribeMeeting((s) => setState(s));
    return unsub;
  }, []);

  // 读取既有 meeting 配置（目标语言、音频落盘开关、会议 ASR 模型），无配置则用默认值
  useEffect(() => {
    (async () => {
      try {
        const cfg = await loadConfig();
        const m = cfg.meeting;
        if (m?.targetLanguage) setTargetLanguage(m.targetLanguage);
        if (typeof m?.saveAudio === 'boolean') setSaveAudio(m.saveAudio);
        if (m?.reportDir) setReportDir(m.reportDir);
        if (m?.asrModelId) setMeetingAsrModelId(m.asrModelId);
        if (m?.meetingTopic) setMeetingTopic(m.meetingTopic);
        if (m?.meetingParticipants) setMeetingParticipants(m.meetingParticipants);
      } catch (err) {
        log.warn(`读取 meeting 配置失败: ${err}`);
      } finally {
        setConfigLoaded(true);
      }
    })();
    // 拉取 ASR 候选模型列表（含流式标记与下载状态）
    getAsrModelList()
      .then((list) => setAsrModels(list))
      .catch((err) => log.warn(`拉取 ASR 模型列表失败: ${err}`));
  }, []);

  // 下载完成后重新拉取 ASR 模型列表，刷新"已下载"状态（与 HomePanelV2 同模式）
  useEffect(() => {
    let mounted = true;
    const unlisten = subscribeToDownloadComplete(() => {
      if (!mounted) return;
      getAsrModelList()
        .then((list) => {
          if (!mounted) return;
          setAsrModels(list);
        })
        .catch((err) => log.warn(`下载完成后拉取 ASR 模型列表失败: ${err}`));
    });
    return () => {
      mounted = false;
      unlisten.then((fn) => fn());
    };
  }, []);

  // 录音时长计时
  useEffect(() => {
    if (state.active && state.startedAt) {
      const tick = () => setElapsed(Date.now() - (state.startedAt ?? Date.now()));
      tick();
      timerRef.current = window.setInterval(tick, 500);
    } else {
      if (timerRef.current) window.clearInterval(timerRef.current);
      timerRef.current = null;
    }
    return () => {
      if (timerRef.current) window.clearInterval(timerRef.current);
      timerRef.current = null;
    };
  }, [state.active, state.startedAt]);

  // 新内容到达时若该栏处于跟随状态，自动滚动到底部
  useEffect(() => {
    if (follow.origin && originScrollRef.current) {
      originScrollRef.current.scrollTop = originScrollRef.current.scrollHeight;
    }
    if (follow.trans && transScrollRef.current) {
      transScrollRef.current.scrollTop = transScrollRef.current.scrollHeight;
    }
  }, [state.segments.length, state.translations, state.translating, follow]);

  /** 滚动回调：贴近底部视为跟随，否则暂停跟随并显示「回到最新」 */
  function handleScroll(which: 'origin' | 'trans') {
    return (e: React.UIEvent<HTMLDivElement>) => {
      const el = e.currentTarget;
      const nearBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 48;
      setFollow((f) => ({ ...f, [which]: nearBottom }));
      setShowJump((j) => ({ ...j, [which]: !nearBottom && el.scrollHeight > el.clientHeight + 4 }));
    };
  }

  /** 回到最新：恢复跟随并滚动到底部 */
  function jumpToBottom(which: 'origin' | 'trans') {
    const el = which === 'origin' ? originScrollRef.current : transScrollRef.current;
    if (el) el.scrollTop = el.scrollHeight;
    setFollow((f) => ({ ...f, [which]: true }));
    setShowJump((j) => ({ ...j, [which]: false }));
  }

  /** 持久化 meeting 配置段（含报告存储位置、会议元信息） */
  async function persistConfig(next: {
    targetLanguage: string;
    saveAudio: boolean;
    reportDir?: string;
    meetingTopic?: string;
    meetingParticipants?: string;
  }) {
    try {
      const cfg = await loadConfig();
      cfg.meeting = {
        targetLanguage: next.targetLanguage,
        saveAudio: next.saveAudio,
        reportFormat: cfg.meeting?.reportFormat ?? 'markdown',
        reportDir: next.reportDir ?? cfg.meeting?.reportDir,
        asrModelId: cfg.meeting?.asrModelId,
        meetingTopic: next.meetingTopic ?? cfg.meeting?.meetingTopic ?? '',
        meetingParticipants: next.meetingParticipants ?? cfg.meeting?.meetingParticipants ?? '',
      };
      await saveConfig(cfg);
    } catch (err) {
      log.warn(`保存 meeting 配置失败: ${err}`);
    }
  }

  /** 会议 ASR 模型选择：持久化 meeting.asrModelId，会议激活中时按现有逻辑重新尝试流式链路 */
  async function handleAsrModelChange(modelId: string) {
    setMeetingAsrModelId(modelId);
    try {
      const cfg = await loadConfig();
      cfg.meeting = {
        targetLanguage,
        saveAudio,
        reportFormat: cfg.meeting?.reportFormat ?? 'markdown',
        reportDir: cfg.meeting?.reportDir,
        asrModelId: modelId,
      };
      await saveConfig(cfg);
      if (state.active) {
        await meetingService.trySelectStreamingAsrModel();
        showToast({ type: 'success', title: '会议 ASR 模型已更新' });
      } else {
        showToast({ type: 'success', title: '会议 ASR 模型已保存', description: '下次开会生效' });
      }
    } catch (err) {
      log.warn(`保存会议 ASR 模型失败: ${err}`);
      showToast({ type: 'error', title: '保存失败', description: String(err) });
    }
  }

  async function handleStart() {
    const ok = await meetingService.start(targetLanguage, saveAudio);
    if (ok) {
      showToast({ type: 'success', title: '会议已开始', description: '实时转写中' });
      await persistConfig({ targetLanguage, saveAudio });
    } else {
      showToast({ type: 'error', title: '会议启动失败', description: '请检查 ASR/录音状态' });
    }
  }

  async function handleStop() {
    const transcript = await meetingService.stop();
    if (transcript) {
      showToast({ type: 'success', title: '会议已结束', description: `共 ${transcript.segments.length} 段转写` });
    }
  }

  /**
   * 实际执行报告生成（元信息已就绪后调用）。
   * 把已填写的会议主题/参会人员带入 meetingService.generateReport，落进报告模板。
   */
  async function doGenerateReport(topic?: string, participants?: string) {
    setReportBusy(true);
    try {
      const report = await meetingService.generateReport(
        topic ?? meetingTopic,
        participants ?? meetingParticipants,
      );
      if (report) {
        setActiveTab('report');
        showToast({ type: 'success', title: '会议总结报告已生成' });
        await autoSaveReport(report);
      } else {
        showToast({ type: 'error', title: '报告生成失败', description: '可能无内容或 LLM 不可用' });
      }
    } catch (err) {
      log.warn(`报告生成异常: ${err}`);
      showToast({ type: 'error', title: '报告生成失败', description: String(err) });
    } finally {
      setReportBusy(false);
    }
  }

  /** 生成报告入口：关键元信息为空时先弹自定义弹窗补填（B），再生成 */
  function handleReport() {
    if (!meetingTopic.trim() || !meetingParticipants.trim()) {
      setMetaModalRequired(true);
      setMetaModalOpen(true);
      return;
    }
    void doGenerateReport();
  }

  /**
   * 元信息弹窗确认回调：持久化主题/参会人员；若为生成前补填场景则继续生成报告。
   * 提前编辑场景（required=false）仅保存，不触发生成。
   */
  async function handleMetaConfirm(topic: string, participants: string) {
    setMeetingTopic(topic);
    setMeetingParticipants(participants);
    await persistConfig({ targetLanguage, saveAudio, meetingTopic: topic, meetingParticipants: participants });
    setMetaModalOpen(false);
    if (metaModalRequired) {
      await doGenerateReport(topic, participants);
    } else {
      showToast({ type: 'success', title: '会议信息已保存', description: '生成报告时将自动带入模板' });
    }
  }

  /**
   * 报告生成后自动保存到配置的存储位置（默认 user_data_dir/meeting）。
   * 保存失败不阻断报告展示，提示用户走手动导出兜底。
   */
  async function autoSaveReport(report: string) {
    const dir = reportDir;
    if (!dir) {
      showToast({ type: 'error', title: '自动保存失败', description: '未配置存储位置，请点击"更改位置"配置后重试' });
      return;
    }
    try {
      const { writeTextFile, mkdir } = await import('@tauri-apps/plugin-fs');
      const filename = `meeting_report_${new Date().toISOString().slice(0, 10)}_${Date.now()}.md`;
      const filePath = `${dir.replace(/\/+$/, '')}/${filename}`;
      try {
        await mkdir(dir, { recursive: true });
      } catch {
        // 目录创建失败忽略，由 writeTextFile 暴露真实写盘错误
      }
      await writeTextFile(filePath, report);
      setAutoSavePath(filePath);
      showToast({ type: 'success', title: '报告已自动保存', description: filePath });
    } catch (err) {
      log.error(`报告自动保存失败: ${err}`);
      showToast({ type: 'error', title: '自动保存失败', description: '请检查存储位置后重试，或点击"更改位置"' });
    }
  }

  /**
   * 更改报告存储位置：打开目录选择对话框，选后持久化到配置。
   * 用户取消选择时保留原路径。
   */
  async function handleChangeReportDir() {
    try {
      const { open } = await import('@tauri-apps/plugin-dialog');
      const selected = await open({
        directory: true,
        title: '选择报告存储位置',
        defaultPath: reportDir,
      });
      if (!selected) {
        showToast({ type: 'info', title: '已取消更改', description: '保留当前存储位置' });
        return;
      }
      const dir = Array.isArray(selected) ? selected[0] : selected;
      const normalized = dir.replace(/\/+$/, '');
      setReportDir(normalized);
      await persistConfig({ targetLanguage, saveAudio, reportDir: normalized });
      showToast({ type: 'success', title: '存储位置已更新', description: normalized });
    } catch (err) {
      log.error(`更改报告存储位置失败: ${err}`);
      showToast({ type: 'error', title: '更改失败', description: String(err) });
    }
  }

  /**
   * 保存编辑中的报告：覆盖写回当前 autoSavePath（无路径时提示先生成报告）。
   * 保存成功后同步 state.report 并切回显示模式。
   */
  async function handleSaveReport() {
    if (!autoSavePath) {
      showToast({ type: 'error', title: '无法保存', description: '尚无报告文件，请先生成报告（点击"生成会议总结报告"）' });
      return;
    }
    try {
      const { writeTextFile } = await import('@tauri-apps/plugin-fs');
      await writeTextFile(autoSavePath, draft);
      setState((prev) => ({ ...prev, report: draft }));
      setViewMode('view');
      showToast({ type: 'success', title: '报告已保存', description: autoSavePath });
    } catch (err) {
      log.error(`报告保存失败: ${err}`);
      showToast({ type: 'error', title: '保存失败', description: '请检查存储位置后重试，或点击"更改位置"' });
    }
  }

  // 应用内快捷键：Cmd/Ctrl + Shift + M 切换开始/停止会议（视图打开时生效）。
  // 视图未打开时的同组合快捷键由 App.tsx 处理（打开视图/停止会议），
  // 两者按显隐条件互斥，不会双触发。未注册全局快捷键，与现有场景快捷键
  // （keyhook 全局监听，仅匹配用户已注册组合）默认不冲突。
  const latestStartRef = useRef(handleStart);
  const latestStopRef = useRef(handleStop);
  latestStartRef.current = handleStart;
  latestStopRef.current = handleStop;
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (!(e.metaKey || e.ctrlKey) || !e.shiftKey) return;
      if (e.key.toLowerCase() !== 'm') return;
      e.preventDefault();
      if (meetingService.getState().active) {
        void latestStopRef.current();
      } else {
        void latestStartRef.current();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);

  // 报告编辑模式：⌘S / Ctrl+S 保存（仅在报告 tab 的编辑模式下拦截，不干扰输入框其它快捷键）
  const latestSaveReportRef = useRef(handleSaveReport);
  latestSaveReportRef.current = handleSaveReport;
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (!(e.metaKey || e.ctrlKey) || e.shiftKey) return;
      if (e.key.toLowerCase() !== 's') return;
      if (activeTab !== 'report' || viewMode !== 'edit') return;
      e.preventDefault();
      void latestSaveReportRef.current();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [activeTab, viewMode]);

  // 报告 Markdown → HTML（dompurify 净化防 XSS）
  const reportHtml = useMemo(() => {
    if (!state.report) return '';
    return DOMPurify.sanitize(marked.parse(state.report) as string);
  }, [state.report]);

  const segments = state.segments;
  const recordingLabel = state.active ? fmtClock(elapsed) : '00:00';

  return (
    <div className="h-full flex flex-col min-h-0 overflow-hidden">
      {/* 顶部工具栏 */}
      <header className="flex flex-wrap items-center gap-x-3 gap-y-2 px-5 py-3 border-b border-gray-200">
        <div className="flex items-center gap-2">
          <span className={`w-2.5 h-2.5 rounded-full ${state.active ? 'bg-red-500 animate-pulse' : 'bg-gray-300'}`} />
          <h2 className="text-base font-semibold text-brand-deep">{t('nav.meeting')}</h2>
          <span className="text-xs text-brand/60 font-mono tabular-nums">{recordingLabel}</span>
          {state.active && state.activeAsrModelId && (
            <span className="hidden lg:inline-flex px-2 py-0.5 text-[10px] font-medium text-brand/80 bg-brand-mint/15 border border-brand-mint/40 rounded-full">
              ASR: {state.activeAsrModelId}
            </span>
          )}
          {state.active && state.asrFallback && (
            <span
              className="hidden lg:inline-flex px-2 py-0.5 text-[10px] font-medium text-amber-700 bg-amber-100 border border-amber-300 rounded-full"
              title="已回退非流式模型，实时分段可能不可用；可下载流式 ASR 模型恢复实时分段"
            >
              已回退非流式模型
            </span>
          )}
        </div>

        <div className="flex items-center gap-2 ml-4">
          <label className="text-xs text-brand/70">目标语言</label>
          <select
            value={targetLanguage}
            disabled={state.active}
            onChange={(e) => {
              const v = e.target.value;
              setTargetLanguage(v);
              persistConfig({ targetLanguage: v, saveAudio });
            }}
            className="px-2 py-1 text-xs bg-white border border-gray-300 rounded-lg disabled:opacity-50"
          >
            {LANGUAGE_OPTIONS.map((o) => (
              <option key={o.code} value={o.code}>{o.label}</option>
            ))}
          </select>

          <label className="flex items-center gap-1.5 text-xs text-brand/70 ml-2 cursor-pointer">
            <input
              type="checkbox"
              checked={saveAudio}
              disabled={state.active}
              onChange={(e) => {
                const v = e.target.checked;
                setSaveAudio(v);
                persistConfig({ targetLanguage, saveAudio: v });
              }}
              className="accent-brand-mint"
            />
            保存会议音频（默认关闭）
          </label>

          <label className="text-xs text-brand/70 ml-3">ASR 模型</label>
          <select
            value={meetingAsrModelId}
            onChange={(e) => handleAsrModelChange(e.target.value)}
            className="px-2 py-1 text-xs bg-white border border-gray-300 rounded-lg max-w-[240px]"
          >
            {asrModels
              .filter((m) => m.downloaded || m.preset.id === meetingAsrModelId)
              .map((m) => (
                <option key={m.preset.id} value={m.preset.id}>
                  {m.preset.name}
                  {m.preset.supportsStreaming ? '（流式）' : '（非流式）'}
                  {m.downloaded ? ' · 已下载' : ' · 未下载（当前选中）'}
                </option>
              ))}
          </select>
        </div>

        <div className="flex-1" />

        <button
          onClick={onClose}
          className="px-3 py-1.5 text-xs text-brand/70 border border-gray-300 rounded-lg hover:bg-gray-100"
        >
          {state.active ? '返回主页（会议进行中，悬浮窗保持显示）' : '返回主页'}
        </button>
      </header>

      {/* 全局 LLM 未配置时的被动提示条（兜底，引导弹窗之外仍可见） */}
      {llmMissing && (
        <div className="px-5 py-2 bg-amber-100/80 border-b border-amber-300 text-xs text-amber-900">
          <span className="font-semibold">提示：</span>
          {t('meeting.llmMissingHint')}
        </div>
      )}

      {/* pill tab：会议 / 报告 */}
      <div className="flex justify-center pt-4">
        <div className="inline-flex bg-white/70 p-1 rounded-xl">
          <button
            type="button"
            onClick={() => setActiveTab('meeting')}
            className={`px-5 py-1.5 text-sm font-medium rounded-lg transition-all duration-200 ${
              activeTab === 'meeting' ? 'bg-brand-mint-soft text-brand-deep shadow-sm' : 'text-brand/60 hover:text-brand'
            }`}
          >
            {t('meeting.tabs.meeting')}
          </button>
          <button
            type="button"
            onClick={() => setActiveTab('report')}
            className={`px-5 py-1.5 text-sm font-medium rounded-lg transition-all duration-200 ${
              activeTab === 'report' ? 'bg-brand-mint-soft text-brand-deep shadow-sm' : 'text-brand/60 hover:text-brand'
            }`}
          >
            {t('meeting.tabs.report')}
          </button>
        </div>
      </div>

      {activeTab === 'meeting' ? (
        <>
          {/* 流式 ASR 建议小字提示 */}
          <p className="px-5 pt-3 pb-1 text-[11px] text-brand/50 leading-relaxed">
            推荐使用流式 ASR 模型（如 nemotron-3.5-asr-streaming-0.6b），可实现实时分段同传；非流式模型（如 Qwen3-ASR）只能整段转写、无实时分段
          </p>
          {/* 流式 ASR 回退提示条 */}
          {state.active && state.asrFallback && (
            <div className="px-5 pt-4">
              <div className="px-3 py-2 text-xs font-medium text-amber-800 bg-amber-100 border border-amber-300 rounded-lg">
                已回退非流式模型，实时分段可能不可用；可下载流式 ASR 模型恢复实时分段
              </div>
            </div>
          )}
          {/* 双栏内容区 */}
          <main className="flex-1 min-h-0 flex gap-5 px-5 py-5">
        {/* 原文栏 */}
        <section className="flex-1 flex flex-col min-w-0 border border-gray-200 rounded-xl bg-gray-50/70 shadow-sm">
          <div className="px-4 py-2.5 text-xs font-semibold text-brand-deep bg-brand-mint/10 border-b border-gray-200 rounded-t-xl flex items-center gap-1.5">
            <span className="w-1.5 h-1.5 rounded-full bg-brand-mint" />
            实时转写原文（{segments.length} 段）
          </div>
          <div className="relative flex-1 min-h-0">
            <div
              ref={originScrollRef}
              onScroll={handleScroll('origin')}
              className="absolute inset-0 overflow-y-auto p-3 divide-y divide-gray-100/80"
            >
              {segments.length === 0 && (
                <p className="text-xs text-brand/50 text-center mt-10">
                  {state.active ? '正在聆听，说话后将出现分段转写…' : '会议尚未开始'}
                </p>
              )}
              {segments.map((seg) => (
                <div key={seg.segmentIndex} className="flex items-start gap-2 py-2">
                  <span className="w-[120px] shrink-0 text-[10px] font-mono tabular-nums text-brand-mint leading-[1.4] pt-[2px]">
                    #{seg.segmentIndex + 1} · {fmtClock(seg.startMs)} - {fmtClock(seg.endMs)}
                  </span>
                  <span className="flex-1 text-sm text-gray-800 whitespace-pre-wrap leading-relaxed">{seg.text}</span>
                </div>
              ))}
            </div>
            {showJump.origin && (
              <button
                onClick={() => jumpToBottom('origin')}
                className="absolute bottom-3 right-3 z-10 px-3 py-1 text-xs font-medium text-brand bg-white/95 border border-brand-mint rounded-full shadow-md hover:bg-brand-mint/10"
              >
                回到最新
              </button>
            )}
          </div>
        </section>

        {/* 译文栏 */}
        <section className="flex-1 flex flex-col min-w-0 border border-gray-200 rounded-xl bg-white shadow-sm">
          <div className="px-4 py-2.5 text-xs font-semibold text-brand-deep border-b border-gray-200 rounded-t-xl flex items-center gap-1.5">
            <span className="w-1.5 h-1.5 rounded-full bg-brand-mint/50" />
            逐段译文（目标语言：{LANGUAGE_OPTIONS.find((o) => o.code === state.targetLanguage)?.label ?? state.targetLanguage}）
          </div>
          <div className="relative flex-1 min-h-0">
            <div
              ref={transScrollRef}
              onScroll={handleScroll('trans')}
              className="absolute inset-0 overflow-y-auto p-3 divide-y divide-gray-100/80"
            >
              {segments.length === 0 && (
                <p className="text-xs text-brand/50 text-center mt-10">译文将在此展示…</p>
              )}
              {segments.map((seg) => {
                const trans = state.translations[seg.segmentIndex];
                const isTranslating = state.translating.includes(seg.segmentIndex);
                const hasText = !!trans && trans.length > 0;
                const isFailed = state.failed.includes(seg.segmentIndex);
                return (
                  <div key={seg.segmentIndex} className="flex items-start gap-2 py-2">
                    <span className="w-[120px] shrink-0 text-[10px] font-mono tabular-nums text-gray-400 leading-[1.4] pt-[2px]">
                      #{seg.segmentIndex + 1} · {fmtClock(seg.startMs)}
                    </span>
                    <span
                      className={`flex-1 text-sm whitespace-pre-wrap leading-relaxed ${
                        isFailed ? 'text-red-500 cursor-pointer hover:underline' : 'text-gray-700'
                      }${hasText && isTranslating ? ' opacity-60' : ''}`}
                      onClick={isFailed ? () => void meetingService.retryTranslate(seg.segmentIndex) : undefined}
                      title={isFailed ? '点击重试该段翻译' : undefined}
                    >
                      {hasText
                        ? trans
                        : isTranslating
                          ? '翻译中…'
                          : isFailed
                            ? '翻译失败 · 点击重试'
                            : state.active
                              ? '等待译文…'
                              : '（未翻译）'}
                      {isTranslating && (
                        <span className="inline-block w-[2px] h-[0.9em] align-middle ml-0.5 bg-brand-mint animate-pulse" />
                      )}
                    </span>
                  </div>
                );
              })}
            </div>
            {showJump.trans && (
              <button
                onClick={() => jumpToBottom('trans')}
                className="absolute bottom-3 right-3 z-10 px-3 py-1 text-xs font-medium text-brand bg-white/95 border border-brand-mint rounded-full shadow-md hover:bg-brand-mint/10"
              >
                回到最新
              </button>
            )}
          </div>
        </section>
      </main>

          {/* 底部操作区：整条容器四角圆角 */}
          <footer className="px-5 py-4 border border-gray-200 bg-white flex flex-wrap items-center gap-4 rounded-2xl mx-3 mb-3">
            {!state.active ? (
              <button
                onClick={handleStart}
                disabled={!configLoaded}
                className="h-[36px] px-6 text-sm font-medium text-white bg-brand-mint rounded-xl hover:opacity-90 disabled:opacity-50"
              >
                开始会议
              </button>
            ) : (
              <button
                onClick={handleStop}
                className="h-[36px] px-6 text-sm font-medium text-white bg-red-500 rounded-xl hover:opacity-90"
              >
                结束会议
              </button>
            )}

            <button
              onClick={handleReport}
              disabled={state.active || segments.length === 0 || reportBusy}
              className="h-[36px] px-5 text-sm font-medium text-brand border border-brand-mint rounded-xl hover:bg-brand-mint/10 disabled:opacity-40"
            >
              {reportBusy ? '生成中…' : '生成会议总结报告'}
            </button>

            <button
              onClick={() => {
                setMetaModalRequired(false);
                setMetaModalOpen(true);
              }}
              className="h-[36px] px-4 text-sm font-medium text-brand border border-gray-200 rounded-xl hover:bg-gray-100"
              title="提前编辑会议主题/参会人员，生成报告时自动带入模板"
            >
              会议信息
            </button>

            <div className="flex-1" />

            <span className="hidden xl:inline-flex items-center gap-1 px-2.5 py-1 text-[10px] font-medium text-brand/60 bg-brand-mint/10 border border-brand-mint/20 rounded-md select-none">
              快捷键 {MEETING_SHORTCUT_LABEL} 开始/停止会议
            </span>
          </footer>
        </>
      ) : (
        /* 报告 tab */
        <main className="flex-1 min-h-0 px-5 py-4 overflow-y-auto flex flex-col">
          {/* 自动保存位置条：展示当前存储位置，可随时更改 */}
          <div className="mb-3 flex shrink-0 items-center justify-between gap-3 rounded-xl border border-gray-200 bg-gray-50/80 px-3 py-2">
            <div className="min-w-0 flex-1">
              <p className="text-[10px] font-medium text-brand/60">自动保存位置</p>
              <p className="truncate text-xs text-gray-700" title={reportDir ?? ''}>
                {reportDir ?? '未配置（默认 user_data_dir/meeting）'}
              </p>
              {autoSavePath && (
                <p className="truncate text-[10px] text-brand/50" title={autoSavePath}>
                  最近保存：{autoSavePath}
                </p>
              )}
            </div>
            <button
              onClick={handleChangeReportDir}
              className="shrink-0 rounded-lg border border-brand-mint px-3 py-1.5 text-xs font-medium text-brand hover:bg-brand-mint/10"
            >
              更改位置
            </button>
          </div>
          {state.report ? (
            <div className="flex-1 flex flex-col">
              <div className="flex items-center justify-between mb-3">
                <span className="text-xs font-medium text-brand/80">会议总结报告</span>
                {viewMode === 'view' ? (
                  <button
                    onClick={() => {
                      setDraft(state.report ?? '');
                      setViewMode('edit');
                    }}
                    className="px-4 py-2 text-xs font-medium text-brand border border-brand-mint rounded-xl hover:bg-brand-mint/10"
                  >
                    编辑
                  </button>
                ) : (
                  <div className="flex items-center gap-2">
                    <span className="text-[10px] text-brand/50">⌘S 保存</span>
                    <button
                      onClick={() => setViewMode('view')}
                      className="px-3 py-2 text-xs font-medium text-brand border border-gray-200 rounded-xl hover:bg-gray-100"
                    >
                      取消
                    </button>
                    <button
                      onClick={handleSaveReport}
                      className="px-4 py-2 text-xs font-medium text-white bg-brand-mint rounded-xl hover:opacity-90"
                    >
                      保存
                    </button>
                  </div>
                )}
              </div>
              {viewMode === 'view' ? (
                <div className="flex-1 min-h-0 border border-gray-200 rounded-xl bg-white overflow-y-auto p-4">
                  <div
                    className="report-md text-sm text-gray-800 leading-relaxed"
                    dangerouslySetInnerHTML={{ __html: reportHtml }}
                  />
                </div>
              ) : (
                <textarea
                  value={draft}
                  onChange={(e) => setDraft(e.target.value)}
                  spellCheck={false}
                  className="flex-1 min-h-0 w-full resize-none border border-gray-200 rounded-xl bg-gray-50/80 p-4 text-xs text-gray-800 whitespace-pre-wrap font-mono leading-relaxed outline-none focus:border-brand-mint"
                />
              )}
            </div>
          ) : (
            <div className="flex-1 flex flex-col items-center justify-center text-center">
              <p className="text-sm text-brand/60">{t('meeting.tabs.reportEmpty')}</p>
              <p className="text-xs text-brand/40 mt-2">{t('meeting.tabs.reportEmptyDesc')}</p>
            </div>
          )}
        </main>
      )}

      {/* 会议元信息弹窗：required=true 生成前补填，false 提前编辑 */}
      <MeetingMetaModal
        isOpen={metaModalOpen}
        required={metaModalRequired}
        title={metaModalRequired ? '生成报告前请补填会议信息' : '编辑会议信息'}
        description={
          metaModalRequired
            ? '会议主题与参会人员是报告的关键元信息，补填后将自动带入报告模板生成。'
            : '填写后将持久化保存，生成报告时自动带入模板。'
        }
        initialTopic={meetingTopic}
        initialParticipants={meetingParticipants}
        confirmText={metaModalRequired ? '保存并生成报告' : '保存'}
        onConfirm={handleMetaConfirm}
        onCancel={() => setMetaModalOpen(false)}
      />
    </div>
  );
}

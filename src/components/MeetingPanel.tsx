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
import type { Dispatch, SetStateAction } from 'react';
import { useTranslation } from 'react-i18next';
import { marked } from 'marked';
import DOMPurify from 'dompurify';
import { listen } from '@tauri-apps/api/event';
import { meetingService, subscribeMeeting, setDualTrack, getDualTrack, segKey, type MeetingSessionState } from '../services/meeting';
import { invoke } from '../utils/tauri';
import { loadConfig, saveConfig, getAsrModelList, type AsrModelWithStatus } from '../services/config';
import { subscribeToDownloadComplete } from '../services/downloader';
import { ConfirmModal, MeetingMetaModal, useToast } from '@goodsay/ui';
import InputSourceSelector from './settings/InputSourceSelector';
import {
  MEETING_SCENES,
  QUICK_MODE_VALUE,
  getSceneMetaZh,
  getSceneTitleKey,
  type MeetingSceneMode,
} from '../services/meetingScenes';
import type { MeetingSceneType } from '../types';
import {
  UNCATEGORIZED,
  PAGE_SIZE,
  ensureReportDir,
  ensureTopicFolder,
  listReportFolders,
  listReportsInFolder,
  migrateLegacyReports,
  createReportFolder,
  renameReportFolder,
  renameFile,
  readReportFile,
  removeToTrash,
  buildReportFilename,
  listAudioFiles,
  openPath,
  type ReportFolderItem,
  type ReportFileItem,
  type AudioFileItem,
} from '../services/reportLibrary';
import { createLogger } from '../services/log';
import MeetingVoicePrototypeControl from './MeetingVoicePrototypeControl';
import { formatBilingualSubtitles, formatBilingualText, repairableSegmentCount, untranslatedSegmentCount, type SubtitleFormat } from '../services/meetingSubtitles';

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
  // 防御：非有限数字（如 NaN / undefined 误传）时显示占位。
  if (!Number.isFinite(ms) || ms < 0) return '--:--:--';
  const totalSec = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(totalSec / 3600);
  const m = Math.floor(totalSec / 60) % 60;
  const s = totalSec % 60;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

/** 自绘圆形勾选框（多选状态） */
function CheckCircle({ checked, onToggle, className = '' }: { checked: boolean; onToggle: () => void; className?: string }) {
  return (
    <button
      type="button"
      role="checkbox"
      aria-checked={checked}
      onClick={(e) => {
        e.stopPropagation();
        onToggle();
      }}
      className={`shrink-0 w-4 h-4 rounded-full border flex items-center justify-center transition-colors duration-150 ${
        checked ? 'bg-brand-mint border-brand-mint' : 'bg-white/80 border-brand/30 hover:border-brand/60'
      } ${className}`}
    >
      {checked && (
        <svg className="w-2.5 h-2.5 text-white" fill="none" stroke="currentColor" viewBox="0 0 24 24">
          <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={3} d="M5 13l4 4L19 7" />
        </svg>
      )}
    </button>
  );
}

/** 自绘分页条（列表页 / 文件夹详情 / 音频视图共用） */
function PaginationBar({
  page,
  totalPages,
  onPrev,
  onNext,
  prevLabel,
  nextLabel,
}: {
  page: number;
  totalPages: number;
  onPrev: () => void;
  onNext: () => void;
  prevLabel: string;
  nextLabel: string;
}) {
  if (totalPages <= 1) return null;
  return (
    <div className="mt-3 flex shrink-0 items-center justify-center gap-2 border-t border-brand-line/40 pt-3">
      <button
        onClick={onPrev}
        disabled={page <= 1}
        className="px-3 py-1 text-xs font-medium text-brand border border-brand-line/60 bg-white/60 rounded-lg hover:bg-brand-mint/10 disabled:opacity-40 transition-colors duration-150"
      >
        {prevLabel}
      </button>
      <span className="text-xs text-brand/60 tabular-nums">{page} / {totalPages}</span>
      <button
        onClick={onNext}
        disabled={page >= totalPages}
        className="px-3 py-1 text-xs font-medium text-brand border border-brand-line/60 bg-white/60 rounded-lg hover:bg-brand-mint/10 disabled:opacity-40 transition-colors duration-150"
      >
        {nextLabel}
      </button>
    </div>
  );
}

/** 批量删除确认对象（三处多选批量删除共用 ConfirmModal） */
interface BatchDeletePayload {
  paths: string[];
  titleKey: string;
  messageKey: string;
  /** 供插值使用 */
  params: Record<string, string | number>;
}

/** 归类下拉「＋ 新建归类」的特殊值 */
const NEW_CATEGORY_VALUE = '__new__';

export default function MeetingPanel({ onClose, llmMissing }: MeetingPanelProps) {
  const { t } = useTranslation();
  const { showToast } = useToast();
  const [state, setState] = useState<MeetingSessionState>(meetingService.getState());
  const [activeTab, setActiveTab] = useState<MeetingTab>('meeting');
  const [targetLanguage, setTargetLanguage] = useState('zh');
  const [sourceLanguage, setSourceLanguage] = useState('auto');
  const [micTargetLanguage, setMicTargetLanguage] = useState('zh');
  const [systemTargetLanguage, setSystemTargetLanguage] = useState('zh');
  const [micSourceLanguage, setMicSourceLanguage] = useState('auto');
  const [systemSourceLanguage, setSystemSourceLanguage] = useState('auto');
  const [saveAudio, setSaveAudio] = useState(false);
  const [reportDir, setReportDir] = useState<string | undefined>(undefined);
  const [autoSavePath, setAutoSavePath] = useState<string | undefined>(undefined);
  const [configLoaded, setConfigLoaded] = useState(false);
  const [startBusy, setStartBusy] = useState(false);
  const [stopBusy, setStopBusy] = useState(false);
  const [inputSourceSaving, setInputSourceSaving] = useState(false);
  const [inputSourceReady, setInputSourceReady] = useState(false);
  const [asrModelBusy, setAsrModelBusy] = useState(false);
  const [dualTrackBusy, setDualTrackBusy] = useState(false);
  const [elapsed, setElapsed] = useState(0);
  const [reportBusy, setReportBusy] = useState(false);
  const [subtitleExportBusy, setSubtitleExportBusy] = useState(false);
  const [subtitleRepairBusy, setSubtitleRepairBusy] = useState(false);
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
  // 方案 C 双引擎双轨：是否开启双轨独立转写（默认单轨，由用户手动切换）
  const [dualTrackOn, setDualTrackOn] = useState(false);
  // 方案 C UI 过滤开关：仅显示麦克风轨（隐藏 system 轨段）
  const [micOnly, setMicOnly] = useState(false);
  // 报告库（十三测改动4）：两级结构 主题文件夹 -> 多份报告；'audio' 为音频文件视图
  const [reportView, setReportView] = useState<'list' | 'folder' | 'detail' | 'audio'>('list');
  const [reportFolders, setReportFolders] = useState<ReportFolderItem[]>([]);
  const [reportFoldersLoaded, setReportFoldersLoaded] = useState(false);
  const [currentFolderName, setCurrentFolderName] = useState('');
  const [currentFolderPath, setCurrentFolderPath] = useState('');
  const [folderFiles, setFolderFiles] = useState<ReportFileItem[]>([]);
  const [reportPage, setReportPage] = useState(1);
  const [migrateCount, setMigrateCount] = useState(0);
  const [currentReportPath, setCurrentReportPath] = useState('');
  // 新建/重命名/删除 弹窗状态（全部自绘，禁原生 confirm/alert）
  const [newReportOpen, setNewReportOpen] = useState(false);
  const [newReportTopic, setNewReportTopic] = useState('');
  const [newReportScene, setNewReportScene] = useState<MeetingSceneType>('meeting');
  const [newReportCategory, setNewReportCategory] = useState<string>(NEW_CATEGORY_VALUE);
  const [renameTarget, setRenameTarget] = useState<ReportFolderItem | null>(null);
  const [renameValue, setRenameValue] = useState('');
  const [deleteTarget, setDeleteTarget] = useState<ReportFolderItem | null>(null);
  // 音频文件视图状态（报告库「音频」入口）
  const [audioFiles, setAudioFiles] = useState<AudioFileItem[]>([]);
  const [audioLoaded, setAudioLoaded] = useState(false);
  const [audioDeleteTarget, setAudioDeleteTarget] = useState<AudioFileItem | null>(null);
  // 三处统一多选 + 分页（十五测改动）：选中态以绝对路径 Set 存储，天然跨分页保持
  const [selectedFolderPaths, setSelectedFolderPaths] = useState<Set<string>>(new Set());
  const [selectedReportPaths, setSelectedReportPaths] = useState<Set<string>>(new Set());
  const [selectedAudioPaths, setSelectedAudioPaths] = useState<Set<string>>(new Set());
  const [folderPage, setFolderPage] = useState(1);
  const [audioPage, setAudioPage] = useState(1);
  // 批量删除确认对象（三处共用 ConfirmModal）
  const [batchDelete, setBatchDelete] = useState<BatchDeletePayload | null>(null);
  // 音频重命名（单卡操作）
  const [audioRenameTarget, setAudioRenameTarget] = useState<AudioFileItem | null>(null);
  const [audioRenameValue, setAudioRenameValue] = useState('');
  // 音频保存命名弹窗：停止同传且存在录音时先命名（留空自动命名），确认后继续报告保存询问
  const [audioNameOpen, setAudioNameOpen] = useState(false);
  const [audioNameValue, setAudioNameValue] = useState('');
  const [pendingAudioPath, setPendingAudioPath] = useState('');
  const [pendingAudioDefault, setPendingAudioDefault] = useState('');
  // 场景预设（十三测改动2）：会议/课程/讲座/其他，默认会议
  const [meetingScene, setMeetingScene] = useState<MeetingSceneType>('meeting');
  // 快速同传（十四测改动2）：默认一键开始，不绑定场景配置；true 时面板标题「同传翻译」
  const [quickMode, setQuickMode] = useState(true);
  // 结束询问弹窗（十四测改动3）：停止后自绘询问是否保存（禁原生 confirm/alert）
  const [endAskOpen, setEndAskOpen] = useState(false);
  const [endAskDuration, setEndAskDuration] = useState('');
  // 保存弹窗：选场景（默认沿用本次场景；快速同传默认「其他」）+ 填主题（必填）
  const [saveDialogOpen, setSaveDialogOpen] = useState(false);
  const [saveScene, setSaveScene] = useState<MeetingSceneType>('other');
  const [saveTopic, setSaveTopic] = useState('');
  // 保存弹窗归类：选中已有归类名（folder.name）或 NEW_CATEGORY_VALUE（新建）
  const [saveCategory, setSaveCategory] = useState<string>(NEW_CATEGORY_VALUE);
  const timerRef = useRef<number | null>(null);
  const configWriteTail = useRef<Promise<void>>(Promise.resolve());
  const startInFlight = useRef(false);
  const stopInFlight = useRef(false);
  const asrModelInFlight = useRef(false);
  const dualTrackInFlight = useRef(false);
  // 双栏滚动跟随：默认跟随最新内容；用户上滑后暂停跟随，显示「回到最新」按钮
  const originScrollRef = useRef<HTMLDivElement | null>(null);
  const transScrollRef = useRef<HTMLDivElement | null>(null);
  const moreActionsRef = useRef<HTMLDetailsElement | null>(null);
  const [follow, setFollow] = useState({ origin: true, trans: true });
  const [showJump, setShowJump] = useState({ origin: false, trans: false });
  const [historyWindow, setHistoryWindow] = useState(100);

  // 订阅会话状态
  useEffect(() => {
    const unsub = subscribeMeeting((s) => setState(s));
    return unsub;
  }, []);

  useEffect(() => {
    let cancelled = false;
    void getDualTrack()
      .then((enabled) => {
        if (!cancelled) setDualTrackOn(enabled);
      })
      .catch((err) => log.warn(`读取双轨设置失败: ${err}`));
    return () => {
      cancelled = true;
    };
  }, []);

  // 双轨只在采集线程确认实际启动后才算开启；不支持时明确告知原因。
  useEffect(() => {
    let cancelled = false;
    let unlisten: (() => void) | undefined;
    void listen<string>('dual-track-status', ({ payload }) => {
      if (payload === 'active') {
        showToast({ type: 'success', title: '双轨独立转写已启动' });
      } else if (payload === 'unsupported-input') {
        showToast({ type: 'error', title: '双轨未启动', description: '请将输入源设为“麦克风+系统声音”。' });
      } else if (payload === 'unsupported-asr') {
        showToast({ type: 'error', title: '双轨未启动', description: '当前 ASR 模型不支持流式转写，请选择已下载的流式模型。' });
      } else if (payload === 'startup-failed') {
        showToast({ type: 'error', title: '双轨启动失败', description: '音频服务未就绪，请重新开始同传。' });
      }
    }).then((stop) => {
      if (cancelled) stop();
      else unlisten = stop;
    });
    return () => {
      cancelled = true;
      unlisten?.();
    };
  }, [showToast]);

  // 读取既有 meeting 配置（目标语言、音频落盘开关、会议 ASR 模型），无配置则用默认值
  useEffect(() => {
    (async () => {
      try {
        const cfg = await loadConfig();
        const m = cfg.meeting;
        if (m?.targetLanguage) setTargetLanguage(m.targetLanguage);
        setSourceLanguage(m?.sourceLanguage || 'auto');
        setMicTargetLanguage(m?.micTargetLanguage || m?.targetLanguage || 'zh');
        setSystemTargetLanguage(m?.systemTargetLanguage || m?.targetLanguage || 'zh');
        setMicSourceLanguage(m?.micSourceLanguage || 'auto');
        setSystemSourceLanguage(m?.systemSourceLanguage || 'auto');
        if (typeof m?.saveAudio === 'boolean') setSaveAudio(m.saveAudio);
        if (m?.reportDir) setReportDir(m.reportDir);
        if (m?.asrModelId) setMeetingAsrModelId(m.asrModelId);
        if (m?.meetingTopic) setMeetingTopic(m.meetingTopic);
        if (m?.meetingParticipants) setMeetingParticipants(m.meetingParticipants);
        if (m?.scene && (m.scene === 'meeting' || m.scene === 'course' || m.scene === 'lecture' || m.scene === 'other')) {
          setMeetingScene(m.scene);
        }
        void refreshReportLibrary();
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

  useEffect(() => setHistoryWindow(100), [state.startedAt]);

  useEffect(() => {
    const closeOnOutside = (event: PointerEvent) => {
      if (moreActionsRef.current && !moreActionsRef.current.contains(event.target as Node)) {
        moreActionsRef.current.open = false;
      }
    };
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && moreActionsRef.current?.open) {
        moreActionsRef.current.open = false;
      }
    };
    document.addEventListener('pointerdown', closeOnOutside);
    document.addEventListener('keydown', closeOnEscape);
    return () => {
      document.removeEventListener('pointerdown', closeOnOutside);
      document.removeEventListener('keydown', closeOnEscape);
    };
  }, []);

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
      setFollow((f) => f[which] === nearBottom ? f : { ...f, [which]: nearBottom });
      const show = !nearBottom && el.scrollHeight > el.clientHeight + 4;
      setShowJump((j) => j[which] === show ? j : { ...j, [which]: show });
    };
  }

  /** 回到最新：恢复跟随并滚动到底部 */
  function jumpToBottom(which: 'origin' | 'trans') {
    const el = which === 'origin' ? originScrollRef.current : transScrollRef.current;
    if (el) el.scrollTop = el.scrollHeight;
    setFollow((f) => ({ ...f, [which]: true }));
    setShowJump((j) => ({ ...j, [which]: false }));
  }

  function queueConfigWrite(work: () => Promise<void>): Promise<void> {
    const task = configWriteTail.current.then(work, work);
    configWriteTail.current = task.catch(() => undefined);
    return task;
  }

  /** 持久化 meeting 配置段（含报告存储位置、会议元信息、场景预设） */
  function persistConfig(next: {
    targetLanguage: string;
    sourceLanguage?: string;
    micTargetLanguage?: string;
    systemTargetLanguage?: string;
    micSourceLanguage?: string;
    systemSourceLanguage?: string;
    saveAudio: boolean;
    reportDir?: string;
    meetingTopic?: string;
    meetingParticipants?: string;
    scene?: MeetingSceneType;
  }): Promise<boolean> {
    return queueConfigWrite(async () => {
      const cfg = await loadConfig();
      cfg.meeting = {
          targetLanguage: next.targetLanguage,
          sourceLanguage: next.sourceLanguage ?? cfg.meeting?.sourceLanguage,
          micTargetLanguage: next.micTargetLanguage ?? cfg.meeting?.micTargetLanguage,
          systemTargetLanguage: next.systemTargetLanguage ?? cfg.meeting?.systemTargetLanguage,
          micSourceLanguage: next.micSourceLanguage ?? cfg.meeting?.micSourceLanguage,
          systemSourceLanguage: next.systemSourceLanguage ?? cfg.meeting?.systemSourceLanguage,
          saveAudio: next.saveAudio,
          reportFormat: cfg.meeting?.reportFormat ?? 'markdown',
          reportDir: next.reportDir ?? cfg.meeting?.reportDir,
          asrModelId: cfg.meeting?.asrModelId,
          meetingTopic: next.meetingTopic ?? cfg.meeting?.meetingTopic ?? '',
          meetingParticipants: next.meetingParticipants ?? cfg.meeting?.meetingParticipants ?? '',
          scene: next.scene ?? cfg.meeting?.scene ?? 'meeting',
      };
      await saveConfig(cfg);
    }).then(() => true).catch((err) => {
      log.warn(`保存 meeting 配置失败: ${err}`);
      return false;
    });
  }

  /** 会议 ASR 模型选择：持久化 meeting.asrModelId，会议激活中时按现有逻辑重新尝试流式链路 */
  async function handleAsrModelChange(modelId: string) {
    if (asrModelInFlight.current) return;
    asrModelInFlight.current = true;
    setAsrModelBusy(true);
    const previousModelId = meetingAsrModelId;
    setMeetingAsrModelId(modelId);
    try {
      await queueConfigWrite(async () => {
        const cfg = await loadConfig();
        cfg.meeting = {
          ...cfg.meeting,
          targetLanguage: cfg.meeting?.targetLanguage ?? targetLanguage,
          saveAudio: cfg.meeting?.saveAudio ?? saveAudio,
          reportFormat: cfg.meeting?.reportFormat ?? 'markdown',
          asrModelId: modelId,
        };
        await saveConfig(cfg);
      });
      if (state.active) {
        await meetingService.trySelectStreamingAsrModel();
        showToast({ type: 'success', title: '同传 ASR 模型已更新' });
      } else {
        showToast({ type: 'success', title: '同传 ASR 模型已保存', description: '下次开跑生效' });
      }
    } catch (err) {
      log.warn(`保存会议 ASR 模型失败: ${err}`);
      setMeetingAsrModelId(previousModelId);
      showToast({ type: 'error', title: '保存失败', description: String(err) });
    } finally {
      asrModelInFlight.current = false;
      setAsrModelBusy(false);
    }
  }

  /** 方案 C 双引擎双轨：切换双轨独立转写（调后端 set_dual_track；失败回滚 UI 状态） */
  async function handleToggleDualTrack() {
    if (dualTrackInFlight.current) return;
    dualTrackInFlight.current = true;
    setDualTrackBusy(true);
    const next = !dualTrackOn;
    setDualTrackOn(next);
    try {
      await setDualTrack(next);
      showToast({ type: 'success', title: next ? '已开启双轨（下次同传生效）' : '已关闭双轨（下次同传生效）' });
    } catch (err) {
      log.warn(`双轨切换失败: ${err}`);
      setDualTrackOn(!next);
      showToast({ type: 'error', title: '双轨切换失败', description: String(err) });
    } finally {
      dualTrackInFlight.current = false;
      setDualTrackBusy(false);
    }
  }

  async function handleStart() {
    if (!configLoaded || !inputSourceReady || inputSourceSaving || asrModelInFlight.current || dualTrackInFlight.current || startInFlight.current || stopInFlight.current || meetingService.getState().active) return;
    startInFlight.current = true;
    setStartBusy(true);
    try {
      // Native ASR reads the saved meeting config when its stream starts.
      const saved = await persistConfig({ targetLanguage, sourceLanguage, saveAudio });
      if (!saved) {
        showToast({ type: 'error', title: '同传配置未保存', description: '请检查设置存储后重试。' });
        return;
      }
      const trackTargets = dualTrackOn ? {
        mic: micTargetLanguage,
        system: systemTargetLanguage,
      } : undefined;
      const trackSources = dualTrackOn ? {
        mic: micSourceLanguage,
        system: systemSourceLanguage,
      } : undefined;
      const ok = await meetingService.start(targetLanguage, saveAudio, trackTargets, trackSources);
      if (ok) {
        showToast({ type: 'success', title: '同传已开始', description: '实时转写中' });
      } else {
        showToast({ type: 'error', title: '同传启动失败', description: '请检查 ASR/录音状态' });
      }
    } catch (err) {
      log.error(`同传启动异常: ${err}`);
      showToast({ type: 'error', title: '同传启动失败', description: String(err) });
    } finally {
      startInFlight.current = false;
      setStartBusy(false);
    }
  }

  async function handleStop() {
    if (startInFlight.current || stopInFlight.current) return;
    stopInFlight.current = true;
    setStopBusy(true);
    try {
      const transcript = await meetingService.stop();
      if (!transcript) {
        showToast({ type: 'error', title: '同传结束失败', description: '请重试' });
        return;
      }
      // 结束后先询问是否保存；已落盘音频则先命名。
      const dur = Number.isFinite(transcript.durationMs)
        ? transcript.durationMs
        : state.startedAt
          ? Date.now() - state.startedAt
          : 0;
      setEndAskDuration(fmtClock(dur));
      if (transcript.audioPath) {
        setPendingAudioPath(transcript.audioPath);
        setPendingAudioDefault(buildAudioDefaultName());
        setAudioNameValue('');
        setAudioNameOpen(true);
      } else {
        setEndAskOpen(true);
      }
    } catch (err) {
      showToast({ type: 'error', title: '同传结束失败', description: String(err) });
    } finally {
      stopInFlight.current = false;
      setStopBusy(false);
    }
  }

  /** 音频保存命名弹窗确认：用户已填则重命名，留空自动使用默认名；确认后继续报告保存询问 */
  async function handleAudioNameConfirm() {
    const name = audioNameValue.trim() || pendingAudioDefault;
    setAudioNameOpen(false);
    if (name) {
      try {
        await renameFile(pendingAudioPath, name);
      } catch (err) {
        log.warn(`音频重命名失败: ${err}`);
        showToast({ type: 'error', title: '音频命名失败', description: String(err) });
      }
    }
    setEndAskOpen(true);
  }

  /** 音频默认名：会议_<主题>_<MMDD_HHmm>；无主题时会议_<MMDD_HHmm> */
  function buildAudioDefaultName(): string {
    const d = new Date();
    const pad = (n: number) => String(n).padStart(2, '0');
    const stamp = `${pad(d.getMonth() + 1)}${pad(d.getDate())}_${pad(d.getHours())}${pad(d.getMinutes())}`;
    const topic = meetingTopic.trim();
    return topic ? `会议_${topic}_${stamp}` : `会议_${stamp}`;
  }

  /** 结束询问弹窗：保存 → 打开保存弹窗（默认场景沿用本次；快速同传默认「其他」） */
  function handleEndAskSave() {
    setEndAskOpen(false);
    setSaveScene(quickMode ? 'other' : meetingScene);
    // 归类预选：已有归类与当前会话主题同名则直接选中，否则默认「＋ 新建归类」并预填主题
    const matched = reportFolders.find((f) => f.name === (meetingTopic || '').trim());
    setSaveCategory(matched ? matched.name : NEW_CATEGORY_VALUE);
    setSaveTopic(meetingTopic || '');
    setSaveDialogOpen(true);
  }

  /** 结束询问弹窗：不保存 → 本次转写/译文丢弃不落盘 */
  function handleEndAskDiscard() {
    setEndAskOpen(false);
    showToast({ type: 'info', title: '已放弃保存', description: '本次同传记录未落盘' });
  }

  /** 保存弹窗确认：选场景+归类；新建归类需填名称，选已有归类直接归档到该文件夹 */
  async function handleSaveDialogConfirm() {
    const folderName = saveCategory === NEW_CATEGORY_VALUE ? saveTopic.trim() : saveCategory;
    if (!folderName) {
      showToast({ type: 'error', title: '请填写归类名称', description: '新建归类需填写名称，用于报告库归档文件夹命名' });
      return;
    }
    setSaveDialogOpen(false);
    // 报告模板主题：沿用会话主题（meetingTopic），为空时回退归类名
    const reportTopic = meetingTopic.trim() || folderName;
    await doGenerateReport(reportTopic, '', saveScene, folderName);
  }

  /**
   * 实际执行报告生成（元信息已就绪后调用）。
   * 把已填写的主题/参与人带入 meetingService.generateReport，落进报告模板。
   * scene 缺省时按当前场景模式：快速同传用通用模板，具体场景用场景化模板。
   * folderName 为归档文件夹名（缺省等于 topic，保持历史行为）。
   */
  async function doGenerateReport(topic?: string, participants?: string, scene?: MeetingSceneMode, folderName?: string) {
    setReportBusy(true);
    try {
      const sceneMode: MeetingSceneMode = scene ?? (quickMode ? QUICK_MODE_VALUE : meetingScene);
      const saveSceneType: MeetingSceneType = sceneMode === QUICK_MODE_VALUE ? 'other' : sceneMode;
      const report = await meetingService.generateReport(
        topic ?? meetingTopic,
        participants ?? meetingParticipants,
        sceneMode,
      );
      if (report) {
        setActiveTab('report');
        showToast({ type: 'success', title: '同传总结报告已生成' });
        await autoSaveReport(report, topic ?? meetingTopic, saveSceneType, folderName ?? (topic ?? meetingTopic));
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

  async function handleSubtitleExport(format: SubtitleFormat | 'txt') {
    if (state.active || state.segments.length === 0 || subtitleExportBusy) return;
    const missing = untranslatedSegmentCount(state);
    if (missing > 0) {
      showToast({ type: 'error', title: '双语字幕尚未完整', description: `还有 ${missing} 段未定稿或没有最终译文，请确认后再导出。` });
      return;
    }
    setSubtitleExportBusy(true);
    try {
      const dir = reportDir ?? (await ensureReportDir());
      if (!reportDir) setReportDir(dir);
      const folder = await ensureTopicFolder(dir, meetingTopic.trim() || UNCATEGORIZED);
      const filename = `双语字幕_${new Date().toISOString().replace(/[-:]/g, '').replace(/\..*$/, '')}.${format}`;
      const path = `${folder}/${filename}`;
      await invoke(format === 'txt' ? 'save_report_file' : 'save_subtitle_file', {
        path, content: format === 'txt' ? formatBilingualText(state) : formatBilingualSubtitles(state, format),
      });
      showToast({ type: 'success', title: `${format.toUpperCase()} 双语记录已保存`, description: path });
    } catch (err) {
      log.error(`导出双语字幕失败: ${err}`);
      showToast({ type: 'error', title: '导出字幕失败', description: String(err) });
    } finally {
      setSubtitleExportBusy(false);
    }
  }

  async function handleSubtitleRepair() {
    if (state.active || subtitleRepairBusy) return;
    setSubtitleRepairBusy(true);
    try {
      const result = await meetingService.repairMissingTranslations();
      showToast({
        type: result.remaining ? 'warning' : 'success',
        title: result.remaining ? '还有片段待检查' : '双语译文已补齐',
        description: result.remaining
          ? `本次处理 ${result.attempted} 段，还有 ${result.remaining} 段正在翻译、未定稿或需要重试。`
          : `本次处理 ${result.attempted} 段，现在可以导出。`,
      });
    } catch (err) {
      showToast({ type: 'error', title: '批量补齐失败', description: String(err) });
    } finally {
      setSubtitleRepairBusy(false);
    }
  }

  async function handleSubtitleWindow() {
    try {
      await invoke('show_meeting_subtitle_window');
    } catch (err) {
      showToast({ type: 'error', title: '无法打开字幕窗', description: String(err) });
    }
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
      showToast({ type: 'success', title: '会话信息已保存', description: '生成报告时将自动带入模板' });
    }
  }

  /**
   * 报告生成后自动保存到报告库两级结构：user_data_dir/meeting/<归类>/报告_<场景>_时间.md。
   * 同归类多次同传自动归入同一文件夹；保存失败不阻断报告展示，提示用户走手动导出兜底。
   * scene 用于文件命名标识（十三测报告库完全兼容），缺省用当前场景，快速同传默认「其他」。
   * folderName 为归档文件夹名（缺省等于 topic，保持历史行为）。
   */
  async function autoSaveReport(report: string, topic?: string, scene?: MeetingSceneType, folderName?: string) {
    const dir = reportDir;
    if (!dir) {
      showToast({ type: 'error', title: '自动保存失败', description: '未配置存储位置，请点击"更改位置"配置后重试' });
      return;
    }
    try {
      const folderNameResolved = (folderName ?? topic ?? '').trim() || UNCATEGORIZED;
      const folder = await ensureTopicFolder(dir, folderNameResolved);
      const filename = buildReportFilename(scene ?? meetingScene, new Date());
      const filePath = `${folder}/${filename}`;
      await invoke('save_report_file', { path: filePath, content: report });
      setAutoSavePath(filePath);
      setCurrentReportPath(filePath);
      showToast({ type: 'success', title: '报告已自动保存', description: filePath });
      await refreshReportLibrary();
    } catch (err) {
      log.error(`报告自动保存失败: ${err}`);
      showToast({ type: 'error', title: '自动保存失败', description: '请检查存储位置后重试，或点击"更改位置"' });
    }
  }

  /** 报告库：确保根目录存在、迁移旧报告（meeting 根目录平铺文件归入「未分类」）、刷新主题文件夹列表 */
  async function refreshReportLibrary() {
    try {
      const dir = reportDir ?? (await ensureReportDir());
      if (!reportDir) setReportDir(dir);
      const migrated = await migrateLegacyReports(dir);
      const folders = await listReportFolders(dir);
      setReportFolders(folders);
      setReportFoldersLoaded(true);
      if (migrated > 0) {
        setMigrateCount((c) => c + migrated);
        showToast({ type: 'info', title: '旧报告已迁移', description: `已将 ${migrated} 份旧报告归入「${UNCATEGORIZED}」文件夹` });
      }
    } catch (err) {
      log.warn(`刷新报告库失败: ${err}`);
    }
  }

  /** 刷新主题文件夹内的报告文件列表 */
  async function refreshFolderFiles(folderPath: string) {
    try {
      const files = await listReportsInFolder(folderPath);
      setFolderFiles(files);
      setFolderPage(1);
    } catch (err) {
      log.warn(`刷新报告文件夹失败: ${err}`);
    }
  }

  /** 进入主题文件夹：展示该主题下多份报告 */
  function handleOpenFolder(item: ReportFolderItem) {
    setCurrentFolderName(item.name);
    setCurrentFolderPath(item.path);
    setReportView('folder');
    void refreshFolderFiles(item.path);
  }

  /** 打开文件夹内报告：读文件进入 view/edit 双模式 */
  async function handleOpenReportFile(file: ReportFileItem) {
    try {
      const content = await readReportFile(file.path);
      setState((prev) => ({ ...prev, report: content }));
      setAutoSavePath(file.path);
      setCurrentReportPath(file.path);
      setViewMode('view');
      setReportView('detail');
      showToast({ type: 'success', title: '已打开报告', description: file.name });
    } catch (err) {
      log.warn(`读取报告失败: ${err}`);
      showToast({ type: 'error', title: '读取报告失败', description: String(err) });
    }
  }

  /** 新建报告：自绘弹窗确认后创建归档文件夹（已有归类或新建归类）+ 空白报告 */
  async function handleNewReportConfirm() {
    const folderName = newReportCategory === NEW_CATEGORY_VALUE ? newReportTopic.trim() : newReportCategory;
    if (!folderName) {
      showToast({ type: 'error', title: '请填写归类名称', description: '新建归类需填写名称' });
      return;
    }
    try {
      const dir = reportDir ?? (await ensureReportDir());
      if (!reportDir) setReportDir(dir);
      const seedTopic = newReportTopic.trim() || folderName;
      const filePath = await createReportFolder(dir, seedTopic, newReportScene, folderName, seedTopic);
      setNewReportOpen(false);
      setNewReportTopic('');
      setNewReportScene('meeting');
      setNewReportCategory(NEW_CATEGORY_VALUE);
      showToast({ type: 'success', title: '空白报告已创建', description: filePath });
      await refreshReportLibrary();
    } catch (err) {
      log.warn(`创建报告失败: ${err}`);
      showToast({ type: 'error', title: '创建失败', description: String(err) });
    }
  }

  /** 重命名主题文件夹：自绘弹窗确认后重命名，并刷新列表 */
  async function handleRenameConfirm() {
    if (!renameTarget) return;
    const newName = renameValue.trim();
    if (!newName) {
      showToast({ type: 'error', title: '请输入新主题名称' });
      return;
    }
    try {
      await renameReportFolder(renameTarget.path, newName);
      setRenameTarget(null);
      setRenameValue('');
      showToast({ type: 'success', title: '主题文件夹已重命名', description: newName });
      await refreshReportLibrary();
    } catch (err) {
      log.warn(`重命名失败: ${err}`);
      showToast({ type: 'error', title: '重命名失败', description: String(err) });
    }
  }

  /** 删除主题文件夹：经 Rust trash command 移入系统回收站 */
  async function handleDeleteConfirm() {
    if (!deleteTarget) return;
    try {
      const removed = await removeToTrash([deleteTarget.path]);
      setDeleteTarget(null);
      showToast({ type: 'success', title: '已移至回收站', description: `删除 ${removed} 项` });
      await refreshReportLibrary();
    } catch (err) {
      log.warn(`删除失败: ${err}`);
      showToast({ type: 'error', title: '删除失败', description: String(err) });
    }
  }

  // ---------- 三处统一多选 + 批量删除（十五测改动） ----------
  /** 列表页勾选/取消勾选主题文件夹（绝对路径为 key） */
  function toggleFolderSelected(path: string) {
    setSelectedFolderPaths((prev) => {
      const next = new Set(prev);
      if (next.has(path)) next.delete(path);
      else next.add(path);
      return next;
    });
  }

  /** 文件夹详情页勾选/取消勾选报告文件 */
  function toggleReportSelected(path: string) {
    setSelectedReportPaths((prev) => {
      const next = new Set(prev);
      if (next.has(path)) next.delete(path);
      else next.add(path);
      return next;
    });
  }

  /** 音频视图勾选/取消勾选音频文件 */
  function toggleAudioSelected(path: string) {
    setSelectedAudioPaths((prev) => {
      const next = new Set(prev);
      if (next.has(path)) next.delete(path);
      else next.add(path);
      return next;
    });
  }

  /** 全选/取消全选：作用于当前页 */
  function toggleSelectAll<T extends { path: string }>(items: T[], selected: Set<string>, setSelected: (s: Set<string>) => void) {
    if (items.length === 0) return;
    const allOnPage = items.every((i) => selected.has(i.path));
    const next = new Set(selected);
    for (const item of items) {
      if (allOnPage) next.delete(item.path);
      else next.add(item.path);
    }
    setSelected(next);
  }

  /** 删除成功后从选中集合剔除对应路径，并刷新列表 */
  function pruneSelected(paths: string[], setSelected: Dispatch<SetStateAction<Set<string>>>) {
    setSelected((prev) => {
      const next = new Set(prev);
      for (const p of paths) next.delete(p);
      return next;
    });
  }

  /** 批量删除确认弹窗（主题文件夹 / 报告文件 / 音频文件共用） */
  function openBatchDelete(payload: BatchDeletePayload) {
    setBatchDelete(payload);
  }

  /** 批量删除执行：一次 remove_to_trash(paths) 移入系统回收站，再刷新对应列表 */
  async function handleBatchDeleteConfirm() {
    if (!batchDelete) return;
    const paths = batchDelete.paths;
    try {
      const removed = await removeToTrash(paths);
      setBatchDelete(null);
      showToast({ type: 'success', title: '已移至回收站', description: `删除 ${removed} 项` });
      // 按批次类型刷新列表（以弹窗文案键判定类型，不依赖选中态）
      if (batchDelete.titleKey.includes('Folder')) {
        pruneSelected(paths, setSelectedFolderPaths);
        await refreshReportLibrary();
      } else if (batchDelete.titleKey.includes('Report')) {
        pruneSelected(paths, setSelectedReportPaths);
        if (currentFolderPath) await refreshFolderFiles(currentFolderPath);
      } else {
        pruneSelected(paths, setSelectedAudioPaths);
        await refreshAudioFiles();
      }
    } catch (err) {
      log.warn(`批量删除失败: ${err}`);
      showToast({ type: 'error', title: '删除失败', description: String(err) });
    }
  }

  /** 音频单卡重命名：自绘弹窗确认后调用 rename_path，保留扩展名 */
  async function handleAudioRenameConfirm() {
    if (!audioRenameTarget) return;
    const newName = audioRenameValue.trim();
    if (!newName) {
      showToast({ type: 'error', title: '请输入新名称' });
      return;
    }
    try {
      await renameFile(audioRenameTarget.path, newName);
      setAudioRenameTarget(null);
      setAudioRenameValue('');
      showToast({ type: 'success', title: '音频已重命名', description: newName });
      await refreshAudioFiles();
    } catch (err) {
      log.warn(`音频重命名失败: ${err}`);
      showToast({ type: 'error', title: '重命名失败', description: String(err) });
    }
  }

  /** 场景模式切换：快速同传（quick）不持久化场景；选中具体场景时持久化，标题/模板/归档跟随变化 */
  function handleSceneModeChange(mode: MeetingSceneMode) {
    if (mode === QUICK_MODE_VALUE) {
      setQuickMode(true);
      return;
    }
    setQuickMode(false);
    setMeetingScene(mode);
    void persistConfig({ targetLanguage, saveAudio, scene: mode });
  }

  /**
   * 更改报告存储位置：打开目录选择对话框，选后持久化到配置。
   * 用户取消选择时保留原路径。
   */
  async function handleChangeReportDir() {
    try {
      const selected = await invoke<string | null>('choose_report_directory');
      if (!selected) {
        showToast({ type: 'info', title: '已取消更改', description: '保留当前存储位置' });
        return;
      }
      const normalized = selected.replace(/\/+$/, '');
      setReportDir(normalized);
      await persistConfig({ targetLanguage, saveAudio, reportDir: normalized });
      showToast({ type: 'success', title: '存储位置已更新', description: normalized });
    } catch (err) {
      log.error(`更改报告存储位置失败: ${err}`);
      showToast({ type: 'error', title: '更改失败', description: String(err) });
    }
  }

  /** 在访达中打开报告存储根目录（打开位置入口） */
  async function handleOpenReportDir() {
    const dir = reportDir ?? (await ensureReportDir());
    if (!reportDir) setReportDir(dir);
    try {
      await openPath(dir);
    } catch (err) {
      log.warn(`打开存储位置失败: ${err}`);
      showToast({ type: 'error', title: '打开失败', description: String(err) });
    }
  }

  /** 在访达中定位当前报告文件（详情页「在访达中显示」） */
  async function handleRevealInFinder() {
    const target = autoSavePath || currentReportPath;
    if (!target) {
      showToast({ type: 'info', title: '暂无报告文件', description: '先打开或生成一份报告' });
      return;
    }
    try {
      await openPath(target, true);
    } catch (err) {
      log.warn(`访达定位失败: ${err}`);
      showToast({ type: 'error', title: '打开失败', description: String(err) });
    }
  }

  /** 刷新音频文件列表（报告库「音频」视图） */
  async function refreshAudioFiles() {
    try {
      const dir = reportDir ?? (await ensureReportDir());
      if (!reportDir) setReportDir(dir);
      const files = await listAudioFiles(dir);
      setAudioFiles(files);
      setAudioPage(1);
      setAudioLoaded(true);
    } catch (err) {
      log.warn(`读取音频列表失败: ${err}`);
      showToast({ type: 'error', title: '读取音频失败', description: String(err) });
    }
  }

  /** 打开音频文件：系统默认播放器播放（目录/文件均可） */
  async function handleOpenAudio(file: AudioFileItem) {
    try {
      await openPath(file.path, false);
    } catch (err) {
      log.warn(`打开音频失败: ${err}`);
      showToast({ type: 'error', title: '打开失败', description: String(err) });
    }
  }

  /** 在访达中定位音频文件 */
  async function handleRevealAudio(file: AudioFileItem) {
    try {
      await openPath(file.path, true);
    } catch (err) {
      log.warn(`访达定位音频失败: ${err}`);
      showToast({ type: 'error', title: '打开失败', description: String(err) });
    }
  }

  /** 删除音频文件：确认后移入系统回收站并刷新列表 */
  async function handleAudioDeleteConfirm() {
    if (!audioDeleteTarget) return;
    try {
      const removed = await removeToTrash([audioDeleteTarget.path]);
      setAudioDeleteTarget(null);
      showToast({ type: 'success', title: '已移至回收站', description: `删除 ${removed} 项` });
      await refreshAudioFiles();
    } catch (err) {
      log.warn(`删除音频失败: ${err}`);
      showToast({ type: 'error', title: '删除失败', description: String(err) });
    }
  }

  /** 文件大小展示串 */
  function fmtSize(bytes: number): string {
    if (!bytes || bytes <= 0) return '0 B';
    const units = ['B', 'KB', 'MB', 'GB'];
    let v = bytes;
    let i = 0;
    while (v >= 1024 && i < units.length - 1) {
      v /= 1024;
      i += 1;
    }
    return `${v >= 100 ? Math.round(v) : v.toFixed(1)} ${units[i]}`;
  }

  /**
   * 保存编辑中的报告：覆盖写回当前报告文件（currentReportPath）。
   * 无当前文件时提示先打开/生成报告。保存成功后同步 state.report 并切回显示模式。
   */
  async function handleSaveReport() {
    if (!currentReportPath) {
      showToast({ type: 'error', title: '无法保存', description: '尚无报告文件，请先生成报告或从报告库打开一份报告' });
      return;
    }
    try {
      await invoke('save_report_file', { path: currentReportPath, content: draft });
      setState((prev) => ({ ...prev, report: draft }));
      setViewMode('view');
      showToast({ type: 'success', title: '报告已保存', description: currentReportPath });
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

  // 报告库分页：列表页每页 PAGE_SIZE=8，文件夹详情与音频视图每页 10（十三测改动4 + 十五测改动）
  const FOLDER_PAGE_SIZE = 10;
  const AUDIO_PAGE_SIZE = 10;
  const totalPages = Math.max(1, Math.ceil(reportFolders.length / PAGE_SIZE));
  const pagedFolders = reportFolders.slice((reportPage - 1) * PAGE_SIZE, reportPage * PAGE_SIZE);
  const folderTotalPages = Math.max(1, Math.ceil(folderFiles.length / FOLDER_PAGE_SIZE));
  const pagedFolderFiles = folderFiles.slice((folderPage - 1) * FOLDER_PAGE_SIZE, folderPage * FOLDER_PAGE_SIZE);
  const audioTotalPages = Math.max(1, Math.ceil(audioFiles.length / AUDIO_PAGE_SIZE));
  const pagedAudioFiles = audioFiles.slice((audioPage - 1) * AUDIO_PAGE_SIZE, audioPage * AUDIO_PAGE_SIZE);

  // 报告库刷新/切换视图时重置到第一页
  useEffect(() => {
    setReportPage(1);
  }, [reportView, reportFolders]);

  // 报告 Markdown → HTML（dompurify 净化防 XSS）
  const reportHtml = useMemo(() => {
    if (!state.report) return '';
    return DOMPurify.sanitize(marked.parse(state.report) as string);
  }, [state.report]);

  // 方案 C：仅显示麦克风轨过滤开关（隐藏 system 轨段；单轨 mixed 段不受影响）
  const segments = micOnly
    ? state.segments.filter((s) => (s.source || 'mixed') !== 'system')
    : state.segments;
  // Keep a long live meeting responsive; the service retains the complete
  // history for exports and reports, while older rows can be revealed on demand.
  const displaySegments = state.active ? segments.slice(-historyWindow) : segments;
  const recordingLabel = state.active ? fmtClock(elapsed) : '00:00:00';

  return (
    <div className="h-full flex flex-col min-h-0 overflow-hidden">
      {/* 顶部工具栏（瘦身：仅状态点 + 标题 + 计时 + 返回主页） */}
      <header className="flex items-center justify-between gap-3 px-5 py-3 border-b border-gray-200/70 bg-white/60 backdrop-blur-xl">
        <div className="flex items-center gap-2 min-w-0">
          <span className={`w-2.5 h-2.5 rounded-full shrink-0 ${state.active ? 'bg-red-500 animate-pulse' : 'bg-gray-300'}`} />
          <h2 className="text-base font-semibold text-brand-deep truncate">{t(getSceneTitleKey(quickMode ? QUICK_MODE_VALUE : meetingScene))}</h2>
          <span className="text-xs text-brand/60 font-mono tabular-nums shrink-0">{recordingLabel}</span>
        </div>
        <button
          onClick={onClose}
          title={state.active ? '同传继续，悬浮窗保持显示' : undefined}
          className="px-3 py-1.5 text-sm text-brand/70 bg-white/60 border border-gray-200 rounded-lg hover:bg-white/90 hover:text-brand/90 transition-colors shrink-0"
        >
          返回主页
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
      <div className="flex justify-center pt-3">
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

      {/* 切到报告页时保持译声组件挂载，避免正在播报的会话被意外停止。 */}
      <div className={activeTab === 'meeting' ? '' : 'hidden'}>
        <MeetingVoicePrototypeControl state={state} />
      </div>

      {activeTab === 'meeting' ? (
        <>
          {/* 常用设置在外，识别与音轨选项按需展开，让字幕成为页面主角。 */}
          <div className="px-5 pt-3">
            <fieldset disabled={startBusy || stopBusy} className="flex flex-wrap items-center gap-x-4 gap-y-2 rounded-xl border border-brand-line/60 bg-white/70 px-4 py-3">
            <div className="flex items-center gap-2">
              <label className="text-xs text-brand/70">{t('meeting.scenes.label')}</label>
              <div className="relative">
                <select
                  value={quickMode ? QUICK_MODE_VALUE : meetingScene}
                  disabled={state.active}
                  onChange={(e) => handleSceneModeChange(e.target.value as MeetingSceneMode)}
                  className="appearance-none px-6 py-1 text-xs text-brand bg-white/70 border border-gray-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-brand-mint focus:border-transparent disabled:opacity-50 disabled:cursor-not-allowed transition-all duration-200"
                >
                  <option value={QUICK_MODE_VALUE}>{t('meeting.scenes.quick')}</option>
                  {MEETING_SCENES.map((s) => (
                    <option key={s.value} value={s.value}>{t(`meeting.scenes.${s.value}`)}</option>
                  ))}
                </select>
                <svg className="pointer-events-none absolute right-2 top-1/2 -translate-y-1/2 w-3 h-3 text-brand/40" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M19 9l-7 7-7-7" />
                </svg>
              </div>
            </div>

            {!dualTrackOn && <div className="flex items-center gap-2">
              <label htmlFor="meeting-source-language" className="text-xs text-brand/70">原语</label>
              <select id="meeting-source-language" value={sourceLanguage} disabled={state.active}
                onChange={(e) => {
                  const value = e.target.value;
                  setSourceLanguage(value);
                  void persistConfig({ targetLanguage, sourceLanguage: value, saveAudio });
                }}
                className="px-2 py-1 text-xs text-brand bg-white/70 border border-gray-200 rounded-lg disabled:opacity-50">
                <option value="auto">自动识别</option>
                {LANGUAGE_OPTIONS.map((option) => <option key={option.code} value={option.code}>{option.label}</option>)}
              </select>
            </div>}

            <div className="flex items-center gap-2">
              <label className="text-xs text-brand/70">目标语言</label>
              <div className="relative">
                <select
                  value={targetLanguage}
                  disabled={state.active}
                  onChange={(e) => {
                    const v = e.target.value;
                    setTargetLanguage(v);
                    persistConfig({ targetLanguage: v, saveAudio });
                  }}
                  className="appearance-none px-6 py-1 text-xs text-brand bg-white/70 border border-gray-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-brand-mint focus:border-transparent disabled:opacity-50 disabled:cursor-not-allowed transition-all duration-200"
                >
                  {LANGUAGE_OPTIONS.map((o) => (
                    <option key={o.code} value={o.code}>{o.label}</option>
                  ))}
                </select>
                <svg className="pointer-events-none absolute right-2 top-1/2 -translate-y-1/2 w-3 h-3 text-brand/40" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M19 9l-7 7-7-7" />
                </svg>
              </div>
            </div>

            <InputSourceSelector compact onSavingChange={setInputSourceSaving} onReadyChange={setInputSourceReady} />

            </fieldset>

            <details className="group mt-2 rounded-xl border border-brand-line/50 bg-white/55">
              <summary className="flex cursor-pointer list-none items-center justify-between gap-3 px-4 py-2.5 text-sm font-medium text-brand-deep marker:hidden">
                <span>识别与音轨设置</span>
                <span className="flex items-center gap-2 text-xs font-normal text-brand/60">
                  <span className="hidden max-w-[45vw] truncate sm:inline">{dualTrackOn ? '双轨' : '单轨'} · {asrModels.find((model) => model.preset.id === meetingAsrModelId)?.preset.name ?? '识别模型'}{saveAudio ? ' · 保存音频' : ''}</span>
                  <svg className="h-4 w-4 transition-transform group-open:rotate-180" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="m6 9 6 6 6-6" /></svg>
                </span>
              </summary>
              <fieldset disabled={startBusy || stopBusy} className="flex flex-wrap items-center gap-x-5 gap-y-3 border-t border-brand-line/40 px-4 py-3">
            <div className="flex items-center gap-2">
              <span className="text-xs text-brand/70">保存同传音频</span>
              <button
                type="button"
                role="switch"
                aria-checked={saveAudio}
                disabled={state.active}
                onClick={() => {
                  const v = !saveAudio;
                  setSaveAudio(v);
                  persistConfig({ targetLanguage, saveAudio: v });
                }}
                className={`relative inline-flex h-[18px] w-8 shrink-0 items-center rounded-full transition-colors disabled:opacity-50 disabled:cursor-not-allowed ${saveAudio ? 'bg-brand-mint' : 'bg-gray-200'}`}
              >
                <span className={`inline-block h-3.5 w-3.5 transform rounded-full bg-white shadow transition-transform ${saveAudio ? 'translate-x-[16px]' : 'translate-x-[1px]'}`} />
              </button>
            </div>
            <div className="flex items-center gap-2">
              <label className="text-xs text-brand/70">ASR 模型</label>
              <div className="relative">
                <select
                  value={meetingAsrModelId}
                  disabled={asrModelBusy}
                  onChange={(e) => handleAsrModelChange(e.target.value)}
                  className="appearance-none px-6 py-1 text-xs text-brand bg-white/70 border border-gray-200 rounded-lg max-w-[240px] focus:outline-none focus:ring-2 focus:ring-brand-mint focus:border-transparent transition-all duration-200"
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
                <svg className="pointer-events-none absolute right-2 top-1/2 -translate-y-1/2 w-3 h-3 text-brand/40" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M19 9l-7 7-7-7" />
                </svg>
              </div>
            </div>

            {/* 方案 C 双引擎双轨：双轨开关 + 仅麦克风过滤开关（仅在 mixed 输入源 + 流式 ASR 时生效） */}
            <div className="flex items-center gap-2">
              <span className="text-xs text-brand/70">双轨独立转写</span>
              <button
                type="button"
                role="switch"
                aria-checked={dualTrackOn}
                aria-label="双轨独立转写（下次同传生效）"
                disabled={state.active || dualTrackBusy}
                onClick={() => void handleToggleDualTrack()}
                className={`relative inline-flex h-[18px] w-8 shrink-0 items-center rounded-full transition-colors disabled:cursor-not-allowed disabled:opacity-50 ${dualTrackOn ? 'bg-brand-mint' : 'bg-gray-200'}`}
              >
                <span
                  className={`inline-block h-3.5 w-3.5 transform rounded-full bg-white shadow transition-transform ${dualTrackOn ? 'translate-x-[16px]' : 'translate-x-[1px]'}`}
                />
              </button>
            </div>

            {dualTrackOn && (
              <div className="flex items-center gap-2">
                <span className="text-xs text-brand/70">仅显示麦克风轨</span>
                <button
                  type="button"
                  role="switch"
                  aria-checked={micOnly}
                  onClick={() => setMicOnly(!micOnly)}
                  className={`relative inline-flex h-[18px] w-8 shrink-0 items-center rounded-full transition-colors ${micOnly ? 'bg-brand-mint' : 'bg-gray-200'}`}
                >
                  <span
                    className={`inline-block h-3.5 w-3.5 transform rounded-full bg-white shadow transition-transform ${micOnly ? 'translate-x-[16px]' : 'translate-x-[1px]'}`}
                  />
                </button>
              </div>
            )}
            {dualTrackOn && (
              <div className="flex flex-wrap items-center gap-2 text-xs text-brand/70">
                <label htmlFor="meeting-mic-source-language">麦克风原语</label>
                <select
                  id="meeting-mic-source-language"
                  value={micSourceLanguage}
                  disabled={state.active}
                  onChange={(e) => {
                    const value = e.target.value;
                    setMicSourceLanguage(value);
                    void persistConfig({ targetLanguage, saveAudio, micSourceLanguage: value });
                  }}
                  className="px-2 py-1 text-brand bg-white/70 border border-gray-200 rounded-lg disabled:opacity-50"
                >
                  <option value="auto">自动</option>
                  {LANGUAGE_OPTIONS.map((option) => <option key={option.code} value={option.code}>{option.label}</option>)}
                </select>
                <label htmlFor="meeting-mic-language">麦克风译为</label>
                <select
                  id="meeting-mic-language"
                  value={micTargetLanguage}
                  disabled={state.active}
                  onChange={(e) => {
                    const value = e.target.value;
                    setMicTargetLanguage(value);
                    void persistConfig({ targetLanguage, saveAudio, micTargetLanguage: value });
                  }}
                  className="px-2 py-1 text-brand bg-white/70 border border-gray-200 rounded-lg disabled:opacity-50"
                >
                  {LANGUAGE_OPTIONS.map((option) => <option key={option.code} value={option.code}>{option.label}</option>)}
                </select>
                <label htmlFor="meeting-system-source-language">系统声原语</label>
                <select
                  id="meeting-system-source-language"
                  value={systemSourceLanguage}
                  disabled={state.active}
                  onChange={(e) => {
                    const value = e.target.value;
                    setSystemSourceLanguage(value);
                    void persistConfig({ targetLanguage, saveAudio, systemSourceLanguage: value });
                  }}
                  className="px-2 py-1 text-brand bg-white/70 border border-gray-200 rounded-lg disabled:opacity-50"
                >
                  <option value="auto">自动</option>
                  {LANGUAGE_OPTIONS.map((option) => <option key={option.code} value={option.code}>{option.label}</option>)}
                </select>
                <label htmlFor="meeting-system-language">系统声译为</label>
                <select
                  id="meeting-system-language"
                  value={systemTargetLanguage}
                  disabled={state.active}
                  onChange={(e) => {
                    const value = e.target.value;
                    setSystemTargetLanguage(value);
                    void persistConfig({ targetLanguage, saveAudio, systemTargetLanguage: value });
                  }}
                  className="px-2 py-1 text-brand bg-white/70 border border-gray-200 rounded-lg disabled:opacity-50"
                >
                  {LANGUAGE_OPTIONS.map((option) => <option key={option.code} value={option.code}>{option.label}</option>)}
                </select>
                <span className="text-[10px] text-brand/50">支持的识别模型会使用原语提示；不支持时自动识别。</span>
              </div>
            )}
              </fieldset>
            </details>
          </div>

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
          <div className="px-4 py-2 text-xs font-medium text-brand-deep bg-brand-mint/10 border-b border-gray-200 rounded-t-xl flex items-center gap-1.5">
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
                  {state.active ? '正在聆听，说话后将出现分段转写…' : '尚未开始'}
                </p>
              )}
              {state.active && segments.length > displaySegments.length && (
                <button onClick={() => setHistoryWindow((count) => count + 100)}
                  className="w-full py-2 text-xs text-brand hover:underline">
                  显示更早原文（还有 {segments.length - displaySegments.length} 段）
                </button>
              )}
              {displaySegments.map((seg) => {
                const src = seg.source || 'mixed';
                const key = segKey(src, seg.segmentIndex);
                return (
                  <div key={key} className="flex items-start gap-2 py-2">
                    <span className="w-[120px] shrink-0 text-[10px] font-mono tabular-nums text-brand-mint leading-[1.4] pt-[2px]">
                      #{seg.segmentIndex + 1} · {fmtClock(seg.startMs)} - {fmtClock(seg.endMs)}
                    </span>
                    <span className={`flex-1 text-sm whitespace-pre-wrap leading-relaxed ${seg.confirmed ? 'text-gray-800' : 'text-gray-500'}`}>{seg.text}</span>
                    {!seg.confirmed && (
                      <span className="shrink-0 px-1.5 py-0.5 text-[9px] font-medium text-gray-500 bg-gray-100 rounded-md leading-none mt-1">识别中</span>
                    )}
                    {src === 'system' && (
                      <span className="shrink-0 px-1.5 py-0.5 text-[9px] font-medium text-emerald-700 bg-emerald-100 rounded-md leading-none mt-1">
                        系统声
                      </span>
                    )}
                    {src === 'mic' && (
                      <span className="shrink-0 px-1.5 py-0.5 text-[9px] font-medium text-sky-700 bg-sky-100 rounded-md leading-none mt-1">
                        麦克风
                      </span>
                    )}
                  </div>
                );
              })}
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
          <div className="px-4 py-2 text-xs font-medium text-brand-deep border-b border-gray-200 rounded-t-xl flex items-center gap-1.5">
            <span className="w-1.5 h-1.5 rounded-full bg-brand-mint/50" />
            逐段译文（{dualTrackOn ? '按音轨语言设置' : `目标语言：${LANGUAGE_OPTIONS.find((o) => o.code === state.targetLanguage)?.label ?? state.targetLanguage}`}）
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
              {state.active && segments.length > displaySegments.length && (
                <button onClick={() => setHistoryWindow((count) => count + 100)}
                  className="w-full py-2 text-xs text-brand hover:underline">
                  显示更早译文（还有 {segments.length - displaySegments.length} 段）
                </button>
              )}
              {displaySegments.map((seg) => {
                const src = seg.source || 'mixed';
                const key = segKey(src, seg.segmentIndex);
                const trans = state.translations[key];
                const isTranslating = state.translating.includes(key);
                const hasText = !!trans && trans.length > 0;
                const isFailed = state.failed.includes(key);
                const needsTranslation = state.completedTranslations[key] !== seg.version;
                const segmentTarget = src === 'mic' || src === 'system'
                  ? state.trackTargets[src]
                  : state.targetLanguage;
                return (
                  <div key={key} className="flex items-start gap-2 py-2">
                    <span className="w-[120px] shrink-0 text-[10px] font-mono tabular-nums text-gray-400 leading-[1.4] pt-[2px]">
                      #{seg.segmentIndex + 1} · {fmtClock(seg.startMs)}
                    </span>
                    {dualTrackOn && (
                      <span className="shrink-0 text-[10px] text-brand/50 pt-[2px]">
                        {LANGUAGE_OPTIONS.find((option) => option.code === segmentTarget)?.label ?? segmentTarget}
                      </span>
                    )}
                    <span
                      className={`flex-1 text-sm whitespace-pre-wrap leading-relaxed ${
                        isFailed ? 'text-red-500 cursor-pointer hover:underline' : 'text-gray-700'
                      }${hasText && isTranslating ? ' opacity-60' : ''}`}
                      onClick={isFailed ? () => void meetingService.retryTranslate(key) : undefined}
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
                    {!state.active && seg.confirmed && needsTranslation && !isTranslating && (
                      <button
                        onClick={() => void meetingService.retryTranslate(key)}
                        className="shrink-0 text-xs font-medium text-brand underline underline-offset-2 hover:text-brand-deep"
                      >
                        {isFailed ? '重试' : '补齐译文'}
                      </button>
                    )}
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

          {/* 底部只放当前阶段的主动作；导出和资料收在更多操作中。 */}
          <footer className="relative mx-5 mb-4 flex flex-wrap items-center justify-between gap-3 rounded-xl border border-brand-line/60 bg-white/95 px-4 py-3 shadow-sm">
            <span className="min-w-0 text-xs text-brand/60">
              {state.active ? `正在同传 · ${segments.length} 段` : segments.length > 0 ? `已记录 ${segments.length} 段` : '准备好后开始同传'}
            </span>
            <div className="flex flex-wrap items-center justify-end gap-2">
            {!state.active ? (
              <button
                onClick={handleStart}
                disabled={!configLoaded || !inputSourceReady || startBusy || stopBusy || inputSourceSaving || asrModelBusy || dualTrackBusy}
                className="h-9 px-5 text-sm font-medium text-white bg-brand-mint rounded-lg hover:opacity-90 disabled:opacity-50"
              >
                {stopBusy ? '结束中…' : startBusy ? '启动中…' : inputSourceSaving ? '切换输入源…' : !inputSourceReady ? '读取输入源…' : '开始同传'}
              </button>
            ) : (
              <button
                onClick={handleStop}
                disabled={startBusy || stopBusy}
                className="h-9 px-5 text-sm font-medium text-white bg-red-500 rounded-lg hover:opacity-90 disabled:opacity-50"
              >
                {startBusy ? '启动中…' : stopBusy ? '结束中…' : '结束同传'}
              </button>
            )}

            <button
              onClick={() => void handleSubtitleWindow()}
              className="h-9 px-4 text-sm font-medium text-brand border border-brand-line/70 rounded-lg hover:bg-brand-mint/10"
            >
              双语字幕窗
            </button>
            {!state.active && segments.length > 0 && (
              <button onClick={handleReport} disabled={reportBusy}
                className="h-9 px-4 text-sm font-medium text-brand-deep border border-brand-mint rounded-lg hover:bg-brand-mint/10 disabled:opacity-40">
                {reportBusy ? '生成中…' : '生成总结报告'}
              </button>
            )}
            <details ref={moreActionsRef} className="group relative" onClick={(event) => {
              if ((event.target as HTMLElement).closest('button')) event.currentTarget.removeAttribute('open');
            }}>
              <summary className="flex h-9 cursor-pointer list-none items-center gap-1 rounded-lg border border-brand-line/70 px-3 text-sm font-medium text-brand hover:bg-brand-mint/10 marker:hidden">
                更多操作
                <svg className="h-3.5 w-3.5 transition-transform group-open:rotate-180" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="m6 9 6 6 6-6" /></svg>
              </summary>
              <div className="absolute bottom-full right-0 z-20 mb-2 w-48 rounded-xl border border-brand-line/70 bg-white p-1.5 shadow-xl">
                {!state.active && repairableSegmentCount(state) > 0 && (
                  <button onClick={() => void handleSubtitleRepair()} disabled={subtitleRepairBusy}
                    className="w-full rounded-lg px-3 py-2 text-left text-sm text-brand hover:bg-brand-mint/10 disabled:opacity-40">
                    {subtitleRepairBusy ? '补齐中…' : `补齐译文（${repairableSegmentCount(state)}）`}
                  </button>
                )}
                <button onClick={() => { setMetaModalRequired(false); setMetaModalOpen(true); }}
                  className="w-full rounded-lg px-3 py-2 text-left text-sm text-brand hover:bg-brand-mint/10">
                  会话信息
                </button>
                <div className="my-1 border-t border-brand-line/50" />
                <button onClick={() => void handleSubtitleExport('srt')} disabled={state.active || segments.length === 0 || subtitleExportBusy}
                  className="w-full rounded-lg px-3 py-2 text-left text-sm text-brand hover:bg-brand-mint/10 disabled:opacity-40">导出 SRT 字幕</button>
                <button onClick={() => void handleSubtitleExport('vtt')} disabled={state.active || segments.length === 0 || subtitleExportBusy}
                  className="w-full rounded-lg px-3 py-2 text-left text-sm text-brand hover:bg-brand-mint/10 disabled:opacity-40">导出 VTT 字幕</button>
                <button onClick={() => void handleSubtitleExport('txt')} disabled={state.active || segments.length === 0 || subtitleExportBusy}
                  className="w-full rounded-lg px-3 py-2 text-left text-sm text-brand hover:bg-brand-mint/10 disabled:opacity-40">导出双语文本</button>
              </div>
            </details>
            </div>
          </footer>
        </>
      ) : (
        /* 报告库（两级结构：主题文件夹 -> 多份报告） */
        <main className="flex-1 min-h-0 px-5 py-4 overflow-y-auto flex flex-col bg-brand-milk/50">
          {/* 自动保存位置条：白底毛玻璃 + 品牌浅绿边框 */}
          <div className="mb-3 flex shrink-0 items-center justify-between gap-3 rounded-xl border border-brand-line/60 bg-white/60 backdrop-blur-xl px-3 py-2 shadow-card">
            <div className="min-w-0 flex-1">
              <div className="flex items-center gap-1.5">
                <svg className="w-3.5 h-3.5 text-brand/50" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.5} d="M3 7a2 2 0 012-2h4l2 2h8a2 2 0 012 2v8a2 2 0 01-2 2H5a2 2 0 01-2-2V7z" />
                </svg>
                <p className="text-[10px] font-medium text-brand/60">自动保存位置</p>
              </div>
              <p className="mt-0.5 truncate text-xs text-gray-700" title={reportDir ?? ''}>
                {reportDir ?? '未配置（默认 user_data_dir/meeting）'}
              </p>
              {autoSavePath && (
                <p className="truncate text-[10px] text-brand/50" title={autoSavePath}>
                  最近保存：{autoSavePath}
                </p>
              )}
            </div>
            <div className="flex shrink-0 items-center gap-2">
              <button
                onClick={() => void handleOpenReportDir()}
                className="rounded-lg border border-brand-line/60 bg-white/70 px-3 py-1.5 text-xs font-medium text-brand hover:bg-brand-mint/10"
              >
                {t('meeting.reportLibrary.openLocation')}
              </button>
              <button
                onClick={handleChangeReportDir}
                className="rounded-lg border border-brand-line/60 bg-brand-mint-soft px-3 py-1.5 text-xs font-medium text-brand-deep hover:bg-brand-mint/20"
              >
                更改位置
              </button>
            </div>
          </div>

          {reportView === 'list' && (
            <div className="flex-1 min-h-0 flex flex-col">
              {/* 顶部操作行：标题（含全选） + 音频文件 + 新建报告 */}
              <div className="mb-3 flex shrink-0 items-center justify-between gap-3">
                <span className="flex items-center gap-1.5 text-sm font-semibold text-brand-deep">
                  <CheckCircle
                    checked={pagedFolders.length > 0 && pagedFolders.every((f) => selectedFolderPaths.has(f.path))}
                    onToggle={() => toggleSelectAll(pagedFolders, selectedFolderPaths, setSelectedFolderPaths)}
                    className="mr-0.5"
                  />
                  <svg className="w-4 h-4 text-brand/50" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.5} d="M5 4h14a1 1 0 011 1v14a1 1 0 01-1 1H5a1 1 0 01-1-1V5a1 1 0 011-1z" />
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.5} d="M9 8h6M9 12h6M9 16h4" />
                  </svg>
                  {t('meeting.reportLibrary.title')}
                </span>
                <div className="flex items-center gap-2">
                  <button
                    onClick={() => {
                      setReportView('audio');
                      void refreshAudioFiles();
                    }}
                    className="px-3 py-1.5 text-xs font-medium text-brand border border-brand-line/60 bg-white/60 backdrop-blur-xl rounded-lg hover:bg-brand-mint/10 transition-colors"
                  >
                    {t('meeting.reportLibrary.audioTitle')}
                  </button>
                  <button
                    onClick={() => {
                      setNewReportTopic('');
                      setNewReportScene('meeting');
                      setNewReportCategory(NEW_CATEGORY_VALUE);
                      setNewReportOpen(true);
                    }}
                    className="px-3 py-1.5 text-xs font-medium text-brand-deep border border-brand-line/60 bg-brand-mint-soft rounded-lg hover:bg-brand-mint/20 transition-colors"
                  >
                    {t('meeting.reportLibrary.newReport')}
                  </button>
                </div>
              </div>
              {migrateCount > 0 && (
                <p className="mb-2 text-[10px] text-brand/60">
                  {t('meeting.reportLibrary.migrated', { count: migrateCount })}
                </p>
              )}
              {/* 批量操作条：已选主题文件夹（可跨页保持） */}
              {selectedFolderPaths.size > 0 && (
                <div className="mb-2 flex shrink-0 items-center gap-2 rounded-lg border border-brand-mint/40 bg-brand-mint-soft/30 px-3 py-2">
                  <span className="text-xs font-medium text-brand/80">
                    {t('meeting.reportLibrary.selectedCount', { count: selectedFolderPaths.size })}
                  </span>
                  <div className="flex-1" />
                  <button
                    onClick={() => setSelectedFolderPaths(new Set())}
                    className="px-2 py-1 text-[10px] font-medium text-brand border border-brand-line/60 bg-white/70 rounded-md hover:bg-brand-mint/10"
                  >
                    {t('meeting.reportLibrary.clearSelection')}
                  </button>
                  <button
                    onClick={() => {
                      const selectedFolders = reportFolders.filter((f) => selectedFolderPaths.has(f.path));
                      const reportsCount = selectedFolders.reduce((sum, f) => sum + f.reportCount, 0);
                      openBatchDelete({
                        paths: [...selectedFolderPaths],
                        titleKey: 'meeting.reportLibrary.batchDeleteFolderTitle',
                        messageKey: 'meeting.reportLibrary.batchDeleteFolderDesc',
                        params: { count: selectedFolderPaths.size, reports: reportsCount },
                      });
                    }}
                    className="px-2 py-1 text-[10px] font-medium text-red-400 border border-brand-line/60 bg-white/70 rounded-md hover:bg-red-50"
                  >
                    {t('meeting.reportLibrary.batchDelete')}
                  </button>
                </div>
              )}
              {/* 主题文件夹卡片网格 */}
              <div className="flex-1 min-h-0 overflow-y-auto">
                {reportFoldersLoaded && reportFolders.length === 0 ? (
                  <div className="h-full flex flex-col items-center justify-center text-center">
                    <svg className="w-12 h-12 text-brand-mint/30 mb-3" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1} d="M3 7a2 2 0 012-2h4l2 2h8a2 2 0 012 2v8a2 2 0 01-2 2H5a2 2 0 01-2-2V7z" />
                    </svg>
                    <p className="text-sm text-brand/60">{t('meeting.reportLibrary.empty')}</p>
                    <p className="text-xs text-brand/40 mt-2">{t('meeting.reportLibrary.emptyDesc')}</p>
                  </div>
                ) : (
                  <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                    {pagedFolders.map((item) => (
                      <div
                        key={item.path}
                        className={`flex flex-col border rounded-xl backdrop-blur-xl shadow-card hover:shadow-card-hover transition-all ${
                          selectedFolderPaths.has(item.path)
                            ? 'border-brand-mint/70 bg-brand-mint-soft/30'
                            : 'border-brand-line/60 bg-white/60 hover:border-brand-mint/40'
                        }`}
                      >
                        <button
                          onClick={() => handleOpenFolder(item)}
                          className="flex-1 text-left px-4 py-3"
                        >
                          <div className="flex items-center gap-2">
                            <CheckCircle
                              checked={selectedFolderPaths.has(item.path)}
                              onToggle={() => toggleFolderSelected(item.path)}
                            />
                            <span className="shrink-0 w-8 h-8 rounded-lg bg-brand-mint-soft/70 flex items-center justify-center">
                              <svg className="w-4 h-4 text-brand/60" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.5} d="M3 7a2 2 0 012-2h4l2 2h8a2 2 0 012 2v8a2 2 0 01-2 2H5a2 2 0 01-2-2V7z" />
                              </svg>
                            </span>
                            <div className="min-w-0">
                              <p className="text-sm font-medium text-brand-deep truncate">{item.name}</p>
                              <p className="mt-0.5 text-[10px] text-brand/50">
                                {t('meeting.reportLibrary.lastUpdated')} {item.lastModified}
                                {' · '}
                                {item.reportCount} {t('meeting.reportLibrary.reports')}
                              </p>
                            </div>
                          </div>
                        </button>
                        <div className="flex items-center justify-between border-t border-brand-line/40 bg-brand-milk/60 px-4 py-2 rounded-b-xl">
                          <span className="text-[10px] text-brand/40 truncate">
                            {item.reportCount > 0 ? t('meeting.reportLibrary.openFolder') : t('meeting.reportLibrary.noReports')}
                          </span>
                          <div className="flex items-center gap-1 shrink-0">
                            <button
                              onClick={() => {
                                setRenameTarget(item);
                                setRenameValue(item.name);
                              }}
                              className="px-2 py-1 text-[10px] font-medium text-brand border border-brand-line/60 bg-white/70 rounded-md hover:bg-brand-mint/10"
                            >
                              {t('meeting.reportLibrary.renameTitle')}
                            </button>
                            <button
                              onClick={() => setDeleteTarget(item)}
                              className="px-2 py-1 text-[10px] font-medium text-red-400 border border-brand-line/60 bg-white/70 rounded-md hover:bg-red-50"
                            >
                              {t('meeting.reportLibrary.deleteTitle')}
                            </button>
                          </div>
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </div>
              {/* 分页：每页 8 条 */}
              <PaginationBar
                page={reportPage}
                totalPages={totalPages}
                onPrev={() => setReportPage((p) => Math.max(1, p - 1))}
                onNext={() => setReportPage((p) => Math.min(totalPages, p + 1))}
                prevLabel={t('meeting.reportLibrary.pagePrev')}
                nextLabel={t('meeting.reportLibrary.pageNext')}
              />
            </div>
          )}

          {reportView === 'folder' && (
            <div className="flex-1 min-h-0 flex flex-col">
              <div className="mb-3 flex shrink-0 items-center gap-2 min-w-0">
                <CheckCircle
                  checked={pagedFolderFiles.length > 0 && pagedFolderFiles.every((f) => selectedReportPaths.has(f.path))}
                  onToggle={() => toggleSelectAll(pagedFolderFiles, selectedReportPaths, setSelectedReportPaths)}
                />
                <button
                  onClick={() => {
                    setReportView('list');
                    setCurrentFolderName('');
                    setFolderFiles([]);
                  }}
                  className="px-3 py-1.5 text-xs font-medium text-brand border border-brand-line/60 bg-white/60 backdrop-blur-xl rounded-lg hover:bg-brand-mint/10"
                >
                  {t('meeting.reportLibrary.backToFolder')}
                </button>
                <svg className="w-4 h-4 text-brand/50 shrink-0" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.5} d="M3 7a2 2 0 012-2h4l2 2h8a2 2 0 012 2v8a2 2 0 01-2 2H5a2 2 0 01-2-2V7z" />
                </svg>
                <span className="text-sm font-semibold text-brand-deep truncate">{currentFolderName}</span>
                <span className="text-[10px] text-brand/50 shrink-0">{folderFiles.length} {t('meeting.reportLibrary.reports')}</span>
                {selectedReportPaths.size > 0 && (
                  <div className="ml-auto flex shrink-0 items-center gap-2 rounded-lg border border-brand-mint/40 bg-brand-mint-soft/30 px-2 py-1">
                    <span className="text-[10px] font-medium text-brand/80">
                      {t('meeting.reportLibrary.selectedCount', { count: selectedReportPaths.size })}
                    </span>
                    <button
                      onClick={() => setSelectedReportPaths(new Set())}
                      className="px-2 py-0.5 text-[10px] font-medium text-brand border border-brand-line/60 bg-white/70 rounded-md hover:bg-brand-mint/10"
                    >
                      {t('meeting.reportLibrary.clearSelection')}
                    </button>
                    <button
                      onClick={() =>
                        openBatchDelete({
                          paths: [...selectedReportPaths],
                          titleKey: 'meeting.reportLibrary.batchDeleteReportTitle',
                          messageKey: 'meeting.reportLibrary.batchDeleteReportDesc',
                          params: { count: selectedReportPaths.size },
                        })
                      }
                      className="px-2 py-0.5 text-[10px] font-medium text-red-400 border border-brand-line/60 bg-white/70 rounded-md hover:bg-red-50"
                    >
                      {t('meeting.reportLibrary.batchDelete')}
                    </button>
                  </div>
                )}
              </div>
              {folderFiles.length === 0 ? (
                <div className="flex-1 flex flex-col items-center justify-center text-center">
                  <svg className="w-12 h-12 text-brand-mint/30 mb-3" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1} d="M9 12h6m-6 4h4m-9 4V4a1 1 0 011-1h5.6a1 1 0 01.7.3L12.5 5H19a1 1 0 011 1v13a1 1 0 01-1 1H6a1 1 0 01-1-1z" />
                  </svg>
                  <p className="text-sm text-brand/60">{t('meeting.reportLibrary.noReports')}</p>
                </div>
              ) : (
                <>
                  <div className="flex-1 min-h-0 overflow-y-auto">
                    <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                      {pagedFolderFiles.map((f) => (
                        <div
                          key={f.path}
                          className={`flex items-center gap-2 border rounded-xl backdrop-blur-xl px-4 py-3 text-left shadow-card hover:shadow-card-hover transition-all ${
                            selectedReportPaths.has(f.path)
                              ? 'border-brand-mint/70 bg-brand-mint-soft/30'
                              : 'border-brand-line/60 bg-white/60 hover:border-brand-mint/40'
                          }`}
                        >
                          <CheckCircle
                            checked={selectedReportPaths.has(f.path)}
                            onToggle={() => toggleReportSelected(f.path)}
                          />
                          <button
                            onClick={() => void handleOpenReportFile(f)}
                            className="flex-1 flex flex-col items-start gap-1 min-w-0"
                          >
                            <span className="flex items-center gap-1.5 text-sm font-medium text-brand-deep truncate">
                              <svg className="w-3.5 h-3.5 text-brand/50 shrink-0" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.5} d="M9 12h6m-6 4h4m-9 4V4a1 1 0 011-1h5.6a1 1 0 01.7.3L12.5 5H19a1 1 0 011 1v13a1 1 0 01-1 1H6a1 1 0 01-1-1z" />
                              </svg>
                              <span className="truncate">{f.name}</span>
                            </span>
                            <span className="text-[10px] text-brand/50">{t('meeting.reportLibrary.lastUpdated')} {f.lastModified}</span>
                          </button>
                        </div>
                      ))}
                    </div>
                  </div>
                  <PaginationBar
                    page={folderPage}
                    totalPages={folderTotalPages}
                    onPrev={() => setFolderPage((p) => Math.max(1, p - 1))}
                    onNext={() => setFolderPage((p) => Math.min(folderTotalPages, p + 1))}
                    prevLabel={t('meeting.reportLibrary.pagePrev')}
                    nextLabel={t('meeting.reportLibrary.pageNext')}
                  />
                </>
              )}
            </div>
          )}

          {reportView === 'audio' && (
            <div className="flex-1 min-h-0 flex flex-col">
              <div className="mb-3 flex shrink-0 items-center gap-2 min-w-0">
                <CheckCircle
                  checked={pagedAudioFiles.length > 0 && pagedAudioFiles.every((f) => selectedAudioPaths.has(f.path))}
                  onToggle={() => toggleSelectAll(pagedAudioFiles, selectedAudioPaths, setSelectedAudioPaths)}
                />
                <button
                  onClick={() => setReportView('list')}
                  className="px-2 py-1 text-[10px] font-medium text-brand border border-gray-200 rounded-md hover:bg-gray-100"
                >
                  {t('meeting.reportLibrary.back')}
                </button>
                <span className="flex items-center gap-1.5 text-sm font-semibold text-brand-deep">
                  <svg className="w-4 h-4 text-brand/50" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.5} d="M9 18V5l12-2v13" />
                    <circle cx={6} cy={18} r={3} />
                    <circle cx={18} cy={16} r={3} />
                  </svg>
                  {t('meeting.reportLibrary.audioTitle')}
                </span>
                <span className="text-[10px] text-brand/50 shrink-0">
                  {audioLoaded ? `${audioFiles.length} 个` : ''}
                </span>
                <div className="flex-1" />
                {selectedAudioPaths.size > 0 && (
                  <div className="flex shrink-0 items-center gap-2 rounded-lg border border-brand-mint/40 bg-brand-mint-soft/30 px-2 py-1">
                    <span className="text-[10px] font-medium text-brand/80">
                      {t('meeting.reportLibrary.selectedCount', { count: selectedAudioPaths.size })}
                    </span>
                    <button
                      onClick={() => setSelectedAudioPaths(new Set())}
                      className="px-2 py-0.5 text-[10px] font-medium text-brand border border-brand-line/60 bg-white/70 rounded-md hover:bg-brand-mint/10"
                    >
                      {t('meeting.reportLibrary.clearSelection')}
                    </button>
                    <button
                      onClick={() =>
                        openBatchDelete({
                          paths: [...selectedAudioPaths],
                          titleKey: 'meeting.reportLibrary.batchDeleteAudioTitle',
                          messageKey: 'meeting.reportLibrary.batchDeleteAudioDesc',
                          params: { count: selectedAudioPaths.size },
                        })
                      }
                      className="px-2 py-0.5 text-[10px] font-medium text-red-400 border border-brand-line/60 bg-white/70 rounded-md hover:bg-red-50"
                    >
                      {t('meeting.reportLibrary.batchDelete')}
                    </button>
                  </div>
                )}
                <button
                  onClick={() => void refreshAudioFiles()}
                  className="px-3 py-1.5 text-xs font-medium text-brand border border-brand-line/60 bg-white/60 backdrop-blur-xl rounded-lg hover:bg-brand-mint/10"
                >
                  刷新
                </button>
              </div>
              {audioLoaded && audioFiles.length === 0 ? (
                <div className="flex-1 flex flex-col items-center justify-center text-center">
                  <svg className="w-12 h-12 text-brand-mint/30 mb-3" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1} d="M9 18V5l12-2v13" />
                    <circle cx={6} cy={18} r={3} />
                    <circle cx={18} cy={16} r={3} />
                  </svg>
                  <p className="text-sm text-brand/60">{t('meeting.reportLibrary.audioEmpty')}</p>
                  <p className="text-xs text-brand/40 mt-2">{t('meeting.reportLibrary.audioEmptyDesc')}</p>
                </div>
              ) : (
                <>
                  <div className="flex-1 min-h-0 overflow-y-auto">
                    <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                      {pagedAudioFiles.map((f) => (
                        <div
                          key={f.path}
                          className={`flex flex-col border rounded-xl backdrop-blur-xl shadow-card hover:shadow-card-hover transition-all ${
                            selectedAudioPaths.has(f.path)
                              ? 'border-brand-mint/70 bg-brand-mint-soft/30'
                              : 'border-brand-line/60 bg-white/60 hover:border-brand-mint/40'
                          }`}
                        >
                          <div className="flex-1 px-4 py-3">
                            <p className="flex items-center gap-1.5 text-sm font-medium text-brand-deep truncate" title={f.path}>
                              <CheckCircle
                                checked={selectedAudioPaths.has(f.path)}
                                onToggle={() => toggleAudioSelected(f.path)}
                              />
                              <svg className="w-3.5 h-3.5 text-brand/50 shrink-0" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.5} d="M9 18V5l12-2v13" />
                                <circle cx={6} cy={18} r={3} />
                                <circle cx={18} cy={16} r={3} />
                              </svg>
                              <span className="truncate">{f.name}</span>
                            </p>
                            <p className="mt-1 text-[10px] text-brand/50">
                              {fmtSize(f.size)} · {f.lastModified}
                            </p>
                          </div>
                          <div className="flex items-center gap-1 border-t border-brand-line/40 bg-brand-milk/60 px-4 py-2 rounded-b-xl">
                            <button
                              onClick={() => void handleOpenAudio(f)}
                              className="px-2 py-1 text-[10px] font-medium text-brand border border-brand-line/60 bg-white/70 rounded-md hover:bg-brand-mint/10"
                            >
                              {t('meeting.reportLibrary.audioPlay')}
                            </button>
                            <button
                              onClick={() => void handleRevealAudio(f)}
                              className="px-2 py-1 text-[10px] font-medium text-brand border border-brand-line/60 bg-white/70 rounded-md hover:bg-brand-mint/10"
                            >
                              {t('meeting.reportLibrary.audioReveal')}
                            </button>
                            <button
                              onClick={() => {
                                setAudioRenameTarget(f);
                                setAudioRenameValue(f.name.replace(/\.[^.]+$/, ''));
                              }}
                              className="px-2 py-1 text-[10px] font-medium text-brand border border-brand-line/60 bg-white/70 rounded-md hover:bg-brand-mint/10"
                            >
                              {t('meeting.reportLibrary.audioRename')}
                            </button>
                            <div className="flex-1" />
                            <button
                              onClick={() => setAudioDeleteTarget(f)}
                              className="px-2 py-1 text-[10px] font-medium text-red-400 border border-brand-line/60 bg-white/70 rounded-md hover:bg-red-50"
                            >
                              {t('meeting.reportLibrary.audioDelete')}
                            </button>
                          </div>
                        </div>
                      ))}
                    </div>
                  </div>
                  <PaginationBar
                    page={audioPage}
                    totalPages={audioTotalPages}
                    onPrev={() => setAudioPage((p) => Math.max(1, p - 1))}
                    onNext={() => setAudioPage((p) => Math.min(audioTotalPages, p + 1))}
                    prevLabel={t('meeting.reportLibrary.pagePrev')}
                    nextLabel={t('meeting.reportLibrary.pageNext')}
                  />
                </>
              )}
            </div>
          )}

          {reportView === 'detail' && state.report && (
            <div className="flex-1 min-h-0 flex flex-col">
              <div className="flex items-center justify-between mb-3">
                <div className="flex items-center gap-2 min-w-0">
                  <button
                    onClick={() => setReportView('folder')}
                    className="px-3 py-1.5 text-xs font-medium text-brand border border-brand-line/60 bg-white/60 backdrop-blur-xl rounded-lg hover:bg-brand-mint/10"
                  >
                    {t('meeting.reportLibrary.back')}
                  </button>
                  <span className="text-xs font-medium text-brand/80 truncate" title={autoSavePath ?? ''}>
                    {autoSavePath ?? t('meeting.reportLibrary.viewEdit')}
                  </span>
                  <button
                    onClick={() => void handleRevealInFinder()}
                    className="px-3 py-1.5 text-xs font-medium text-brand border border-brand-line/60 bg-white/60 backdrop-blur-xl rounded-lg hover:bg-brand-mint/10"
                    title={t('meeting.reportLibrary.openLocation')}
                  >
                    {t('meeting.reportLibrary.revealInFinder')}
                  </button>
                </div>
                {viewMode === 'view' ? (
                  <button
                    onClick={() => {
                      setDraft(state.report ?? '');
                      setViewMode('edit');
                    }}
                    className="px-4 py-2 text-xs font-medium text-brand-deep border border-brand-line/60 bg-brand-mint-soft rounded-xl hover:bg-brand-mint/20"
                  >
                    {t('meeting.reportLibrary.viewEdit')}
                  </button>
                ) : (
                  <div className="flex items-center gap-2">
                    <span className="text-[10px] text-brand/50">⌘S 保存</span>
                    <button
                      onClick={() => setViewMode('view')}
                      className="px-3 py-2 text-xs font-medium text-brand border border-brand-line/60 bg-white/60 backdrop-blur-xl rounded-xl hover:bg-brand-mint/10"
                    >
                      {t('meeting.reportLibrary.cancel')}
                    </button>
                    <button
                      onClick={handleSaveReport}
                      className="px-4 py-2 text-xs font-medium text-brand-deep border border-brand-line/60 bg-brand-mint-soft rounded-xl hover:bg-brand-mint/20"
                    >
                      {t('meeting.reportLibrary.confirm')}
                    </button>
                  </div>
                )}
              </div>
              {viewMode === 'view' ? (
                <div className="flex-1 min-h-0 border border-brand-line/60 rounded-xl bg-white/60 backdrop-blur-xl shadow-card overflow-y-auto p-4">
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
                  className="flex-1 min-h-0 w-full resize-none border border-brand-line/60 rounded-xl bg-white/70 backdrop-blur-xl p-4 text-xs text-gray-800 whitespace-pre-wrap font-mono leading-relaxed outline-none focus:border-brand-mint"
                />
              )}
            </div>
          )}
        </main>
      )}

      {/* 会话元信息弹窗：required=true 生成前补填，false 提前编辑；字段标签随场景模式变化 */}
      <MeetingMetaModal
        isOpen={metaModalOpen}
        required={metaModalRequired}
        title={metaModalRequired ? '生成报告前请补填会话信息' : '编辑会话信息'}
        description={
          metaModalRequired
            ? '主题与参与人是报告的关键元信息，补填后将自动带入报告模板生成。'
            : '填写后将持久化保存，生成报告时自动带入模板。'
        }
        field1Label={getSceneMetaZh(quickMode ? QUICK_MODE_VALUE : meetingScene).field1}
        field2Label={getSceneMetaZh(quickMode ? QUICK_MODE_VALUE : meetingScene).field2}
        initialTopic={meetingTopic}
        initialParticipants={meetingParticipants}
        confirmText={metaModalRequired ? '保存并生成报告' : '保存'}
        onConfirm={handleMetaConfirm}
        onCancel={() => setMetaModalOpen(false)}
      />

      {/* 新建报告弹窗（自绘，禁原生 confirm/alert）：选场景 + 填主题，创建空白报告进文件夹 */}
      {newReportOpen && (
        <div
          className="fixed inset-0 bg-gray-900/50 backdrop-blur-sm flex items-center justify-center z-50 animate-fade-in"
          onClick={() => setNewReportOpen(false)}
        >
          <div
            role="dialog"
            aria-modal="true"
            className="bg-brand-mint-soft/80 backdrop-blur-xl rounded-2xl shadow-xl w-full max-w-md mx-4 animate-scale-in border border-brand-line/60"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="px-6 py-4 border-b border-gray-100">
              <div className="flex items-center gap-3">
                <div className="w-10 h-10 rounded-full bg-white/70 flex items-center justify-center">
                  <svg className="w-5 h-5 text-brand/70" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.5} d="M12 4v16m8-8H4" />
                  </svg>
                </div>
                <h3 className="text-base font-semibold text-gray-800">{t('meeting.reportLibrary.newTitle')}</h3>
              </div>
            </div>
            <div className="px-6 py-5 space-y-4">
              <div>
                <label className="block text-xs font-medium text-brand/80 mb-1.5">{t('meeting.scenes.label')}</label>
                <div className="relative">
                  <select
                    value={newReportScene}
                    onChange={(e) => setNewReportScene(e.target.value as MeetingSceneType)}
                    className="w-full appearance-none px-3 py-2.5 text-sm text-gray-800 bg-white/80 border border-brand-line/60 rounded-lg outline-none focus:border-brand-mint"
                  >
                    {MEETING_SCENES.map((s) => (
                      <option key={s.value} value={s.value}>{t(`meeting.scenes.${s.value}`)}</option>
                    ))}
                  </select>
                  <svg className="pointer-events-none absolute right-3 top-1/2 -translate-y-1/2 w-3 h-3 text-brand/40" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M19 9l-7 7-7-7" />
                  </svg>
                </div>
              </div>
              <div>
                <label className="block text-xs font-medium text-brand/80 mb-1.5">{t('meeting.reportLibrary.categoryLabel')}</label>
                <div className="relative">
                  <select
                    value={newReportCategory}
                    onChange={(e) => setNewReportCategory(e.target.value)}
                    className="w-full appearance-none px-3 py-2.5 text-sm text-gray-800 bg-white/80 border border-brand-line/60 rounded-lg outline-none focus:border-brand-mint"
                  >
                    {reportFolders.map((f) => (
                      <option key={f.name} value={f.name}>{f.name}</option>
                    ))}
                    <option value={NEW_CATEGORY_VALUE}>{t('meeting.reportLibrary.newCategory')}</option>
                  </select>
                  <svg className="pointer-events-none absolute right-3 top-1/2 -translate-y-1/2 w-3 h-3 text-brand/40" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M19 9l-7 7-7-7" />
                  </svg>
                </div>
              </div>
              {newReportCategory === NEW_CATEGORY_VALUE && (
                <div>
                  <label className="block text-xs font-medium text-brand/80 mb-1.5">{t('meeting.reportLibrary.newCategoryName')}</label>
                  <input
                    type="text"
                    value={newReportTopic}
                    onChange={(e) => setNewReportTopic(e.target.value)}
                    placeholder={t('meeting.reportLibrary.newCategoryPlaceholder')}
                    spellCheck={false}
                    autoFocus
                    className="w-full px-3 py-2.5 text-sm text-gray-800 bg-white/80 border border-brand-line/60 rounded-lg outline-none focus:border-brand-mint placeholder:text-gray-300"
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') void handleNewReportConfirm();
                    }}
                  />
                </div>
              )}
            </div>
            <div className="px-6 py-4 border-t border-gray-100 flex justify-end gap-3">
              <button
                onClick={() => setNewReportOpen(false)}
                className="px-5 py-2.5 text-sm font-medium text-brand bg-white/70 hover:bg-gray-200 rounded-lg transition-all duration-200 active:scale-95"
              >
                {t('meeting.reportLibrary.cancel')}
              </button>
              <button
                onClick={() => void handleNewReportConfirm()}
                disabled={newReportCategory === NEW_CATEGORY_VALUE && !newReportTopic.trim()}
                className="px-5 py-2.5 text-sm font-medium text-brand-deep bg-brand-mint-soft hover:bg-brand-mint/70 rounded-lg transition-all duration-200 active:scale-95 disabled:opacity-50"
              >
                {t('meeting.reportLibrary.confirm')}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* 重命名主题文件夹弹窗（自绘，禁原生 confirm/alert） */}
      {renameTarget && (
        <div
          className="fixed inset-0 bg-gray-900/50 backdrop-blur-sm flex items-center justify-center z-50 animate-fade-in"
          onClick={() => setRenameTarget(null)}
        >
          <div
            role="dialog"
            aria-modal="true"
            className="bg-brand-mint-soft/80 backdrop-blur-xl rounded-2xl shadow-xl w-full max-w-md mx-4 animate-scale-in border border-brand-line/60"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="px-6 py-4 border-b border-gray-100">
              <div className="flex items-center gap-3">
                <div className="w-10 h-10 rounded-full bg-white/70 flex items-center justify-center">
                  <svg className="w-5 h-5 text-brand/70" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.5} d="M15.232 5.232l3.536 3.536m-2.036-5.036a2.5 2.5 0 113.536 3.536L6.5 21.036H3v-3.572L16.732 3.732z" />
                  </svg>
                </div>
                <h3 className="text-base font-semibold text-gray-800">{t('meeting.reportLibrary.renameTitle')}</h3>
              </div>
            </div>
            <div className="px-6 py-5">
              <input
                type="text"
                value={renameValue}
                onChange={(e) => setRenameValue(e.target.value)}
                placeholder={t('meeting.reportLibrary.renamePlaceholder')}
                spellCheck={false}
                autoFocus
                className="w-full px-3 py-2.5 text-sm text-gray-800 bg-white/80 border border-brand-line/60 rounded-lg outline-none focus:border-brand-mint placeholder:text-gray-300"
                onKeyDown={(e) => {
                  if (e.key === 'Enter') void handleRenameConfirm();
                }}
              />
            </div>
            <div className="px-6 py-4 border-t border-gray-100 flex justify-end gap-3">
              <button
                onClick={() => setRenameTarget(null)}
                className="px-5 py-2.5 text-sm font-medium text-brand bg-white/70 hover:bg-gray-200 rounded-lg transition-all duration-200 active:scale-95"
              >
                {t('meeting.reportLibrary.cancel')}
              </button>
              <button
                onClick={() => void handleRenameConfirm()}
                disabled={!renameValue.trim()}
                className="px-5 py-2.5 text-sm font-medium text-brand-deep bg-brand-mint-soft hover:bg-brand-mint/70 rounded-lg transition-all duration-200 active:scale-95 disabled:opacity-50"
              >
                {t('meeting.reportLibrary.confirm')}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* 结束询问弹窗（十四测改动3，自绘 ConfirmModal，禁原生 confirm/alert）：是否保存本次同传报告 */}
      <ConfirmModal
        isOpen={endAskOpen}
        title={t('meeting.endDialog.title')}
        message={t('meeting.endDialog.message', { duration: endAskDuration })}
        confirmText={t('meeting.endDialog.save')}
        cancelText={t('meeting.endDialog.discard')}
        onConfirm={handleEndAskSave}
        onCancel={handleEndAskDiscard}
      />

      {/* 保存同传报告弹窗（自绘，禁原生 confirm/alert）：选场景 + 填主题（必填）+ 展示存储位置 */}
      {saveDialogOpen && (
        <div
          className="fixed inset-0 bg-gray-900/50 backdrop-blur-sm flex items-center justify-center z-50 animate-fade-in"
          onClick={() => setSaveDialogOpen(false)}
        >
          <div
            role="dialog"
            aria-modal="true"
            className="bg-brand-mint-soft/80 backdrop-blur-xl rounded-2xl shadow-xl w-full max-w-md mx-4 animate-scale-in border border-brand-line/60"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="px-6 py-4 border-b border-gray-100">
              <div className="flex items-center gap-3">
                <div className="w-10 h-10 rounded-full bg-white/70 flex items-center justify-center">
                  <svg className="w-5 h-5 text-brand/70" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.5} d="M12 4v16m8-8H4" />
                  </svg>
                </div>
                <h3 className="text-base font-semibold text-gray-800">{t('meeting.saveDialog.title')}</h3>
              </div>
            </div>
            <div className="px-6 py-5 space-y-4">
              <div>
                <label className="block text-xs font-medium text-brand/80 mb-1.5">{t('meeting.scenes.label')}</label>
                <div className="relative">
                  <select
                    value={saveScene}
                    onChange={(e) => setSaveScene(e.target.value as MeetingSceneType)}
                    className="w-full appearance-none px-3 py-2.5 text-sm text-gray-800 bg-white/80 border border-brand-line/60 rounded-lg outline-none focus:border-brand-mint"
                  >
                    {MEETING_SCENES.map((s) => (
                      <option key={s.value} value={s.value}>{t(`meeting.scenes.${s.value}`)}</option>
                    ))}
                  </select>
                  <svg className="pointer-events-none absolute right-3 top-1/2 -translate-y-1/2 w-3 h-3 text-brand/40" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M19 9l-7 7-7-7" />
                  </svg>
                </div>
              </div>
              <div>
                <label className="block text-xs font-medium text-brand/80 mb-1.5">{t('meeting.saveDialog.categoryLabel')}</label>
                <div className="relative">
                  <select
                    value={saveCategory}
                    onChange={(e) => setSaveCategory(e.target.value)}
                    className="w-full appearance-none px-3 py-2.5 text-sm text-gray-800 bg-white/80 border border-brand-line/60 rounded-lg outline-none focus:border-brand-mint"
                  >
                    {reportFolders.map((f) => (
                      <option key={f.name} value={f.name}>{f.name}</option>
                    ))}
                    <option value={NEW_CATEGORY_VALUE}>{t('meeting.saveDialog.newCategory')}</option>
                  </select>
                  <svg className="pointer-events-none absolute right-3 top-1/2 -translate-y-1/2 w-3 h-3 text-brand/40" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M19 9l-7 7-7-7" />
                  </svg>
                </div>
              </div>
              {saveCategory === NEW_CATEGORY_VALUE && (
                <div>
                  <label className="block text-xs font-medium text-brand/80 mb-1.5">{t('meeting.saveDialog.topicLabel')}</label>
                  <input
                    type="text"
                    value={saveTopic}
                    onChange={(e) => setSaveTopic(e.target.value)}
                    placeholder={t('meeting.saveDialog.topicPlaceholder')}
                    spellCheck={false}
                    autoFocus
                    className="w-full px-3 py-2.5 text-sm text-gray-800 bg-white/80 border border-brand-line/60 rounded-lg outline-none focus:border-brand-mint placeholder:text-gray-300"
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') void handleSaveDialogConfirm();
                    }}
                  />
                </div>
              )}
              <div className="rounded-xl border border-brand-line/40 bg-white/60 px-3 py-2.5">
                <p className="text-[10px] font-medium text-brand/60 mb-1">{t('meeting.saveDialog.dirLabel')}</p>
                <p className="truncate text-xs text-gray-700">{reportDir ?? 'user_data_dir/meeting'}</p>
              </div>
            </div>
            <div className="px-6 py-4 border-t border-gray-100 flex justify-end gap-3">
              <button
                onClick={() => setSaveDialogOpen(false)}
                className="px-5 py-2.5 text-sm font-medium text-brand bg-white/70 hover:bg-gray-200 rounded-lg transition-all duration-200 active:scale-95"
              >
                {t('meeting.reportLibrary.cancel')}
              </button>
              <button
                onClick={() => void handleSaveDialogConfirm()}
                disabled={saveCategory === NEW_CATEGORY_VALUE && !saveTopic.trim()}
                className="px-5 py-2.5 text-sm font-medium text-brand-deep bg-brand-mint-soft hover:bg-brand-mint/70 rounded-lg transition-all duration-200 active:scale-95 disabled:opacity-50"
              >
                {t('meeting.reportLibrary.confirm')}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* 删除音频文件确认（自绘 ConfirmModal，移入系统回收站） */}
      <ConfirmModal
        isOpen={!!audioDeleteTarget}
        title={t('meeting.reportLibrary.audioDeleteTitle')}
        message={t('meeting.reportLibrary.audioDeleteDesc', { name: audioDeleteTarget?.name ?? '' })}
        confirmText={t('meeting.reportLibrary.confirm')}
        cancelText={t('meeting.reportLibrary.cancel')}
        onConfirm={() => void handleAudioDeleteConfirm()}
        onCancel={() => setAudioDeleteTarget(null)}
      />

      {/* 删除主题文件夹确认（自绘 ConfirmModal，移入系统回收站，非物理删除） */}
      <ConfirmModal
        isOpen={!!deleteTarget}
        title={t('meeting.reportLibrary.deleteTitle')}
        message={t('meeting.reportLibrary.deleteDesc', { name: deleteTarget?.name ?? '' })}
        confirmText={t('meeting.reportLibrary.confirm')}
        cancelText={t('meeting.reportLibrary.cancel')}
        onConfirm={() => void handleDeleteConfirm()}
        onCancel={() => setDeleteTarget(null)}
      />

      {/* 批量删除确认（移入系统回收站） */}
      <ConfirmModal
        isOpen={!!batchDelete}
        title={batchDelete ? t(batchDelete.titleKey) : ''}
        message={batchDelete ? t(batchDelete.messageKey, batchDelete.params ?? {}) : ''}
        confirmText={t('meeting.reportLibrary.confirm')}
        cancelText={t('meeting.reportLibrary.cancel')}
        onConfirm={() => void handleBatchDeleteConfirm()}
        onCancel={() => setBatchDelete(null)}
      />

      {/* 音频保存命名弹窗（本次录音落盘后，留空自动命名） */}
      {audioNameOpen && (
        <div
          className="fixed inset-0 z-[70] flex items-center justify-center bg-black/30 backdrop-blur-sm p-4"
          onClick={() => setAudioNameOpen(false)}
        >
          <div
            role="dialog"
            aria-modal="true"
            className="bg-brand-mint-soft/80 backdrop-blur-xl rounded-2xl shadow-xl w-full max-w-md mx-4 animate-scale-in border border-brand-line/60"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="px-6 py-4 border-b border-gray-100">
              <div className="flex items-center gap-3">
                <div className="w-10 h-10 rounded-full bg-white/70 flex items-center justify-center">
                  <svg className="w-5 h-5 text-brand/70" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.5} d="M9 18V5l12-2v13" />
                    <circle cx={6} cy={18} r={3} />
                    <circle cx={18} cy={16} r={3} />
                  </svg>
                </div>
                <h3 className="text-base font-semibold text-gray-800">{t('meeting.reportLibrary.audioNameTitle')}</h3>
              </div>
            </div>
            <div className="px-6 py-5 space-y-4">
              <div>
                <label className="block text-xs font-medium text-brand/80 mb-1.5">{t('meeting.reportLibrary.audioNameLabel')}</label>
                <input
                  type="text"
                  value={audioNameValue}
                  onChange={(e) => setAudioNameValue(e.target.value)}
                  placeholder={pendingAudioDefault}
                  spellCheck={false}
                  autoFocus
                  className="w-full px-3 py-2.5 text-sm text-gray-800 bg-white/80 border border-brand-line/60 rounded-lg outline-none focus:border-brand-mint placeholder:text-gray-300"
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') void handleAudioNameConfirm();
                  }}
                />
                <p className="mt-1.5 text-[10px] text-brand/50">{t('meeting.reportLibrary.audioNameHint')}</p>
              </div>
            </div>
            <div className="px-6 py-4 border-t border-gray-100 flex justify-end gap-3">
              <button
                onClick={() => {
                  setAudioNameOpen(false);
                  setEndAskOpen(true);
                }}
                className="px-5 py-2.5 text-sm font-medium text-brand bg-white/70 hover:bg-gray-200 rounded-lg transition-all duration-200 active:scale-95"
              >
                {t('meeting.reportLibrary.skip')}
              </button>
              <button
                onClick={() => void handleAudioNameConfirm()}
                className="px-5 py-2.5 text-sm font-medium text-brand-deep bg-brand-mint-soft hover:bg-brand-mint/70 rounded-lg transition-all duration-200 active:scale-95"
              >
                {t('meeting.reportLibrary.confirm')}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* 音频重命名弹窗（单卡操作） */}
      {audioRenameTarget && (
        <div
          className="fixed inset-0 z-[70] flex items-center justify-center bg-black/30 backdrop-blur-sm p-4"
          onClick={() => setAudioRenameTarget(null)}
        >
          <div
            role="dialog"
            aria-modal="true"
            className="bg-brand-mint-soft/80 backdrop-blur-xl rounded-2xl shadow-xl w-full max-w-md mx-4 animate-scale-in border border-brand-line/60"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="px-6 py-4 border-b border-gray-100">
              <div className="flex items-center gap-3">
                <div className="w-10 h-10 rounded-full bg-white/70 flex items-center justify-center">
                  <svg className="w-5 h-5 text-brand/70" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.5} d="M13 3H4a1 1 0 00-1 1v14a1 1 0 001 1h9a1 1 0 001-1V4a1 1 0 00-1-1zm2 4h5m-5 4h5m-5 4h5" />
                  </svg>
                </div>
                <h3 className="text-base font-semibold text-gray-800">{t('meeting.reportLibrary.audioRenameTitle')}</h3>
              </div>
            </div>
            <div className="px-6 py-5 space-y-4">
              <div>
                <label className="block text-xs font-medium text-brand/80 mb-1.5">{t('meeting.reportLibrary.audioRenameLabel')}</label>
                <input
                  type="text"
                  value={audioRenameValue}
                  onChange={(e) => setAudioRenameValue(e.target.value)}
                  placeholder={audioRenameTarget?.name ?? ''}
                  spellCheck={false}
                  autoFocus
                  className="w-full px-3 py-2.5 text-sm text-gray-800 bg-white/80 border border-brand-line/60 rounded-lg outline-none focus:border-brand-mint placeholder:text-gray-300"
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') void handleAudioRenameConfirm();
                  }}
                />
                <p className="mt-1.5 text-[10px] text-brand/50">{t('meeting.reportLibrary.audioRenameHint')}</p>
              </div>
            </div>
            <div className="px-6 py-4 border-t border-gray-100 flex justify-end gap-3">
              <button
                onClick={() => setAudioRenameTarget(null)}
                className="px-5 py-2.5 text-sm font-medium text-brand bg-white/70 hover:bg-gray-200 rounded-lg transition-all duration-200 active:scale-95"
              >
                {t('meeting.reportLibrary.cancel')}
              </button>
              <button
                onClick={() => void handleAudioRenameConfirm()}
                disabled={!audioRenameValue.trim()}
                className="px-5 py-2.5 text-sm font-medium text-brand-deep bg-brand-mint-soft hover:bg-brand-mint/70 rounded-lg transition-all duration-200 active:scale-95 disabled:opacity-50"
              >
                {t('meeting.reportLibrary.confirm')}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

/**
 * 会议状态悬浮窗（P2 体验增强）
 *
 * 会议进行中（meetingService.state.active 为 true）且会议面板关闭时，
 * 在主窗口右下角渲染一个全局小悬浮窗，展示：
 * - 当前状态：录音中（红点）/ 翻译中（蓝点）
 * - 当前分段（最近一段原文，最多两行）
 * - 会议时长
 * - 操作：还原（打开会议面板）/ 结束会议 / 最小化（收起为药丸）
 *
 * 关键点：使用 createPortal 挂载到 document.body。
 * macOS 上 MeetingPanel 等祖先容器使用 backdrop-blur（backdrop-filter）
 * 会创建 containing block，导致 fixed 定位元素相对祖先而非视口定位；
 * 挂到 body 后悬浮窗 fixed 定位始终相对视口，规避该坑。
 */
import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { meetingService, subscribeMeeting, segKey, type MeetingSessionState } from '../services/meeting';

interface MeetingFloatingIndicatorProps {
  /** 还原：打开会议面板（HomePanelV2 setShowMeeting(true)） */
  onRestore: () => void;
  /** 结束会议（停止录音并取最终转录） */
  onStop: () => void;
}

function fmtCompactClock(ms: number): string {
  const totalSec = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(totalSec / 3600);
  const m = Math.floor((totalSec % 3600) / 60);
  const s = totalSec % 60;
  if (h > 0) return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

export default function MeetingFloatingIndicator({ onRestore, onStop }: MeetingFloatingIndicatorProps) {
  const [state, setState] = useState<MeetingSessionState>(meetingService.getState());
  const [elapsed, setElapsed] = useState(0);
  // 默认收起为底部 Dock 药丸形态，点击才展开详情（修复初始展开成大窗口的问题）
  const [minimized, setMinimized] = useState(true);
  const timerRef = useRef<number | null>(null);

  // 订阅会议会话状态
  useEffect(() => {
    const unsub = subscribeMeeting((s) => setState(s));
    return unsub;
  }, []);

  // 会议时长计时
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

  const lastSegment = state.segments.length > 0 ? state.segments[state.segments.length - 1] : null;
  const isTranslating = state.translating.length > 0;
  const lastKey =
    lastSegment ? segKey(lastSegment.source || 'mixed', lastSegment.segmentIndex) : null;
  const lastTranslation =
    lastKey && state.translations[lastKey] ? state.translations[lastKey] : null;
  const previewText = lastTranslation?.trim()
    ? lastTranslation.trim()
    : lastSegment?.text.trim() ?? '正在聆听…';

  const indicator = (
    // 内联 style 兜底 fixed 定位：防止 WebView 首帧 Tailwind 类未就绪时
    // 固定定位失效、悬浮窗按块级占满宽度渲染成巨大窗口
    <div className="fixed bottom-4 right-4 z-40 select-none" style={{ position: 'fixed', right: 16, bottom: 16, zIndex: 40 }}>
      {minimized ? (
        // 药丸模式：状态点 + 时长 + 展开按钮
        <div className="flex items-center gap-2 pl-3 pr-2 py-2 rounded-full border border-gray-200 shadow-xl bg-white/95">
          <span
            className={`w-2 h-2 rounded-full ${isTranslating ? 'bg-blue-500 animate-pulse' : 'bg-red-500 animate-pulse'}`}
            title={isTranslating ? '翻译中' : '录音中'}
          />
          <span className="text-xs font-medium text-brand-deep font-mono tabular-nums">
            {fmtCompactClock(elapsed)}
          </span>
          <button
            onClick={() => setMinimized(false)}
            title="展开悬浮窗"
            className="w-6 h-6 flex items-center justify-center text-brand/70 hover:text-brand rounded-full hover:bg-gray-100"
          >
            <svg viewBox="0 0 16 16" className="w-3.5 h-3.5" fill="currentColor">
              <path d="M6 3.5 9.5 7 6 10.5" stroke="currentColor" strokeWidth="1.5" fill="none" strokeLinecap="round" strokeLinejoin="round" />
            </svg>
          </button>
        </div>
      ) : (
        // 展开模式：状态 / 时长 / 当前分段 / 操作按钮
        // 尺寸上限：max-w-[400px] / max-h-[480px]，不遮挡主界面；内容超限时内部滚动
        <div className="w-72 max-w-[400px] max-h-[480px] rounded-2xl border border-gray-200 shadow-xl bg-white/95 overflow-hidden flex flex-col">
          <div className="flex items-center gap-2 px-3 py-2 border-b border-gray-200 bg-white/80">
            <span
              className={`w-2.5 h-2.5 rounded-full ${isTranslating ? 'bg-blue-500 animate-pulse' : 'bg-red-500 animate-pulse'}`}
              title={isTranslating ? '翻译中' : '录音中'}
            />
            <span className="text-xs font-semibold text-brand-deep">
              {isTranslating ? '同传翻译中' : '同传录音中'}
            </span>
            <span className="text-xs text-brand/60 font-mono tabular-nums">{fmtCompactClock(elapsed)}</span>
            <div className="flex-1" />
            <button
              onClick={() => setMinimized(true)}
              title="最小化"
              className="w-6 h-6 flex items-center justify-center text-brand/70 hover:text-brand rounded-full hover:bg-gray-100"
            >
              <svg viewBox="0 0 16 16" className="w-3.5 h-3.5" fill="currentColor">
                <path d="M3.5 6 8 9.5 12.5 6" stroke="currentColor" strokeWidth="1.5" fill="none" strokeLinecap="round" strokeLinejoin="round" />
              </svg>
            </button>
            <button
              onClick={onStop}
              title="结束同传"
              className="w-6 h-6 flex items-center justify-center text-red-500 hover:text-red-600 rounded-full hover:bg-red-50"
            >
              <svg viewBox="0 0 16 16" className="w-3.5 h-3.5" fill="currentColor">
                <rect x="3.5" y="3.5" width="9" height="9" rx="1.5" />
              </svg>
            </button>
            <button
              onClick={onRestore}
              title="还原同传面板"
              className="px-2.5 py-1 text-xs font-medium text-white bg-brand-mint rounded-lg hover:opacity-90"
            >
              还原
            </button>
          </div>
          <div className="px-3 py-2 min-h-0 overflow-y-auto">
            <div className="text-[10px] text-brand/50 mb-0.5">
              {lastTranslation ? '译文' : '当前转写'}（第 {state.segments.length} 段）
            </div>
            <p className="text-xs text-gray-700 leading-snug line-clamp-2 break-words">
              {previewText}
            </p>
          </div>
        </div>
      )}
    </div>
  );

  return createPortal(indicator, document.body);
}

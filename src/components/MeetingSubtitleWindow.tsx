import { useEffect, useRef, useState, type CSSProperties } from 'react';
import { emit, listen } from '@tauri-apps/api/event';
import { getCurrentWindow } from '@tauri-apps/api/window';
import type { SubtitleWindowSnapshot } from '../services/meetingSubtitleWindow';

const sourceLabels: Record<string, string> = { mic: '麦克风', system: '系统声音', mixed: '发言' };
const transparencyStorageKey = 'goodsay.meeting-subtitles.background-transparency';

function savedTransparency(): number {
  try {
    const value = Number(window.localStorage.getItem(transparencyStorageKey));
    return Number.isFinite(value) ? Math.max(0, Math.min(70, value)) : 0;
  } catch {
    return 0;
  }
}

export default function MeetingSubtitleWindow() {
  const [state, setState] = useState<SubtitleWindowSnapshot>({ active: false, segments: [], waitingForPair: false });
  const [fontSize, setFontSize] = useState(25);
  const [pinned, setPinned] = useState(true);
  const [translationFirst, setTranslationFirst] = useState(true);
  const [transparency, setTransparency] = useState(savedTransparency);
  const scroller = useRef<HTMLDivElement>(null);

  useEffect(() => {
    let cancelled = false;
    let unlisten: (() => void) | null = null;
    void listen<SubtitleWindowSnapshot>('meeting-subtitles-update', ({ payload }) => {
      if (!cancelled && payload && Array.isArray(payload.segments)) setState(payload);
    }).then((stop) => {
      if (cancelled) stop();
      else {
        unlisten = stop;
        void emit('meeting-subtitles-ready', null);
      }
    });
    return () => { cancelled = true; unlisten?.(); };
  }, []);

  useEffect(() => {
    scroller.current?.scrollTo({ top: scroller.current.scrollHeight, behavior: 'smooth' });
  }, [state]);

  useEffect(() => {
    try { window.localStorage.setItem(transparencyStorageKey, String(transparency)); } catch { /* Storage may be unavailable. */ }
  }, [transparency]);

  function togglePinned() {
    const next = !pinned;
    void getCurrentWindow().setAlwaysOnTop(next).then(() => setPinned(next));
  }

  const backgroundStyle = { '--subtitle-background-opacity': String((100 - transparency) / 100) } as CSSProperties;

  return <div className="subtitle-window" style={backgroundStyle}>
    <header className="subtitle-toolbar">
      <div className="subtitle-heading"><span className={state.active ? 'live-dot' : 'idle-dot'} />双语字幕 <small>{state.active ? '同传中' : '会话已结束'}</small></div>
      <div className="subtitle-actions">
        <button type="button" onClick={() => setTranslationFirst(!translationFirst)} title="切换双语字幕顺序">{translationFirst ? '译文在左' : '原文在左'}</button>
        <button type="button" onClick={() => setFontSize(Math.max(16, fontSize - 2))} title="缩小字号">A−</button>
        <button type="button" onClick={() => setFontSize(Math.min(42, fontSize + 2))} title="放大字号">A＋</button>
        <label className="subtitle-transparency">背景透明度
          <input type="range" min="0" max="70" step="5" value={transparency} onChange={(event) => setTransparency(Number(event.target.value))} aria-label="字幕背景透明度" />
          <output>{transparency}%</output>
        </label>
        <button type="button" aria-pressed={pinned} onClick={togglePinned}>{pinned ? '已置顶' : '置顶'}</button>
      </div>
    </header>
    <main className="subtitle-scroller" ref={scroller}>
      {state.segments.length === 0 ? <div className="subtitle-empty">等待第一条双语字幕…</div> : state.segments.map((segment) => {
        const pair = translationFirst
          ? [{ label: '译文', text: segment.translated, translated: true }, { label: '原文', text: segment.original, translated: false }]
          : [{ label: '原文', text: segment.original, translated: false }, { label: '译文', text: segment.translated, translated: true }];
        return <article className="subtitle-cue" key={segment.key}>
          <div className="subtitle-source">{sourceLabels[segment.source] || '发言'} · {segment.confirmed ? '已确认' : '同步中'}{segment.translating ? ' · 翻译中' : ''}</div>
          <div className="subtitle-pair">{pair.map((part) => <section className={`subtitle-language ${part.translated ? 'subtitle-translated' : 'subtitle-original'}`} key={part.label}>
            <div className="subtitle-language-label">{part.label}</div>
            <p className="subtitle-text" style={{ fontSize }}>{part.text}</p>
          </section>)}</div>
        </article>;
      })}
      {state.waitingForPair && <div className="subtitle-waiting" role="status">正在配对下一条原文与译文…</div>}
    </main>
  </div>;
}

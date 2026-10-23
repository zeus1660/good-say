import type { MeetingSegment, MeetingSessionState } from './meeting';
import { segKey } from './meeting';

export type SubtitleFormat = 'srt' | 'vtt';

/** Readable transcript for review and sharing; retains track and source timing. */
export function formatBilingualText(state: Pick<MeetingSessionState, 'segments' | 'translations'>): string {
  const segments = [...state.segments]
    .filter((segment) => captionText(segment.text))
    .sort((a, b) => a.startMs - b.startMs || a.segmentIndex - b.segmentIndex);
  const lines = segments.map((segment) => {
    const key = segKey(segment.source || 'mixed', segment.segmentIndex);
    const source = segment.source === 'mic' ? '麦克风' : segment.source === 'system' ? '系统声音' : '发言';
    return `[${timestamp(segment.startMs, 'vtt')}–${timestamp(segment.endMs, 'vtt')}] ${source}\n原文：${captionText(segment.text)}\n译文：${captionText(state.translations[key] || '')}`;
  });
  return `双语会议记录\n\n${lines.join('\n\n')}\n`;
}

function timestamp(ms: number, format: SubtitleFormat): string {
  const value = Math.max(0, Math.floor(Number.isFinite(ms) ? ms : 0));
  const hours = Math.floor(value / 3_600_000);
  const minutes = Math.floor((value % 3_600_000) / 60_000);
  const seconds = Math.floor((value % 60_000) / 1_000);
  const millis = value % 1_000;
  const separator = format === 'srt' ? ',' : '.';
  return `${String(hours).padStart(2, '0')}:${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}${separator}${String(millis).padStart(3, '0')}`;
}

function captionText(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

/** 同一片段的原文与译文共用源发言的时间轴；双轨的交叠时间保留。 */
export function formatBilingualSubtitles(
  state: Pick<MeetingSessionState, 'segments' | 'translations'>,
  format: SubtitleFormat,
): string {
  const segments = [...state.segments]
    .filter((segment) => captionText(segment.text))
    .sort((a, b) => a.startMs - b.startMs || a.segmentIndex - b.segmentIndex);
  const cues = segments.map((segment: MeetingSegment, index) => {
    const key = segKey(segment.source || 'mixed', segment.segmentIndex);
    const source = captionText(segment.text);
    const translated = captionText(state.translations[key] || '');
    const end = Math.max(segment.startMs + 100, segment.endMs);
    const lines = [source, translated].filter(Boolean).join('\n');
    const number = format === 'srt' ? `${index + 1}\n` : '';
    return `${number}${timestamp(segment.startMs, format)} --> ${timestamp(end, format)}\n${lines}`;
  });
  return `${format === 'vtt' ? 'WEBVTT\n\n' : ''}${cues.join('\n\n')}\n`;
}

export function untranslatedSegmentCount(
  state: Pick<MeetingSessionState, 'segments' | 'completedTranslations'>,
): number {
  return state.segments.filter((segment) =>
    captionText(segment.text) && (
      !segment.confirmed ||
      state.completedTranslations[segKey(segment.source || 'mixed', segment.segmentIndex)] !== segment.version
    ),
  ).length;
}

/** Only confirmed segments without an in-flight translation can be repaired now. */
export function repairableSegmentCount(
  state: Pick<MeetingSessionState, 'segments' | 'completedTranslations' | 'translating'>,
): number {
  const translating = new Set(state.translating);
  return state.segments.filter((segment) => {
    const key = segKey(segment.source || 'mixed', segment.segmentIndex);
    return segment.confirmed && captionText(segment.text) &&
      state.completedTranslations[key] !== segment.version && !translating.has(key);
  }).length;
}

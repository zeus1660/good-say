import { emitTo, listen, type UnlistenFn } from '@tauri-apps/api/event';
import { meetingService, subscribeMeeting, segKey, type MeetingSessionState } from './meeting';

export type SubtitleWindowSegment = {
  key: string;
  source: string;
  original: string;
  translated: string;
  confirmed: boolean;
  translating: boolean;
};

export type SubtitleWindowSnapshot = {
  active: boolean;
  segments: SubtitleWindowSegment[];
  waitingForPair: boolean;
};

function snapshot(state: MeetingSessionState): SubtitleWindowSnapshot {
  const translating = new Set(state.translating);
  const latest = state.segments[state.segments.length - 1];
  const latestKey = latest && segKey(latest.source || 'mixed', latest.segmentIndex);
  const paired: SubtitleWindowSegment[] = [];
  for (let index = state.segments.length - 1; index >= 0 && paired.length < 2; index--) {
    const segment = state.segments[index];
    const key = segKey(segment.source || 'mixed', segment.segmentIndex);
    if (!state.translationInputs[key] || !state.translations[key]) continue;
    paired.push({
      key,
      source: segment.source || 'mixed',
      original: state.translationInputs[key],
      translated: state.translations[key],
      confirmed: segment.confirmed && state.completedTranslations[key] === segment.version,
      translating: translating.has(key),
    });
  }
  return {
    active: state.active,
    waitingForPair: Boolean(state.active && latest && latestKey &&
      (state.translationInputs[latestKey] !== latest.text || !state.translations[latestKey])),
    segments: paired.reverse(),
  };
}

/** Main-window bridge: the subtitle window receives only display text, not audio or model state. */
export function attachMeetingSubtitleWindow(): () => void {
  let disposed = false;
  let ready = false;
  let current = snapshot(meetingService.getState());
  let unlisten: UnlistenFn | null = null;
  const send = () => {
    if (!ready || disposed) return;
    void emitTo('meeting-subtitles', 'meeting-subtitles-update', current)
      .catch(() => { ready = false; });
  };
  const unsubscribe = subscribeMeeting((state) => {
    current = snapshot(state);
    send();
  });
  void listen('meeting-subtitles-ready', () => {
    ready = true;
    send();
  }).then((stop) => {
    if (disposed) stop();
    else unlisten = stop;
  });
  return () => {
    disposed = true;
    unsubscribe();
    unlisten?.();
  };
}

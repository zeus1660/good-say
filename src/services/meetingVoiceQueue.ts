import type { MeetingSessionState } from './meeting.ts';

export type MeetingVoiceItem = { key: string; text: string; language: 'zh' | 'en'; estimatedSeconds: number };

function estimateSeconds(text: string, language: 'zh' | 'en'): number {
  // Conservative speech duration, including a short pause between utterances.
  return 0.4 + text.length / (language === 'zh' ? 4 : 12);
}

/** Admit only settled translations. Backlog is surfaced to the caller, never silently discarded. */
export class MeetingVoiceQueue {
  private readonly seen = new Set<string>();
  private readonly pending: MeetingVoiceItem[] = [];
  private pendingSeconds = 0;
  readonly maxPendingSeconds = 12;
  overloaded = false;

  markExisting(state: MeetingSessionState): void {
    for (const segment of state.segments) {
      const key = `${segment.source || 'mixed'}:${segment.segmentIndex}`;
      // A translation still in flight at the click must not be played later.
      this.seen.add(key);
    }
  }

  ingest(state: MeetingSessionState): void {
    if (!state.active) return;
    const translating = new Set(state.translating);
    const failed = new Set(state.failed);
    for (const segment of state.segments) {
      const key = `${segment.source || 'mixed'}:${segment.segmentIndex}`;
      const source = segment.source || 'mixed';
      const language = source === 'mic' || source === 'system'
        ? state.trackTargets[source]
        : state.targetLanguage;
      const text = state.translations[key]?.trim();
      if (language !== 'zh' && language !== 'en') continue;
      if (this.seen.has(key) || translating.has(key) || failed.has(key) || !text ||
          !segment.confirmed || state.completedTranslations[key] !== segment.version) continue;
      this.seen.add(key);
      const estimatedSeconds = estimateSeconds(text, language);
      this.pending.push({ key, text, language, estimatedSeconds });
      this.pendingSeconds += estimatedSeconds;
      if (this.pendingSeconds > this.maxPendingSeconds) this.overloaded = true;
    }
  }

  take(): MeetingVoiceItem | undefined {
    const item = this.pending.shift();
    if (item) this.pendingSeconds = Math.max(0, this.pendingSeconds - item.estimatedSeconds);
    return item;
  }
  clear(): void { this.pending.length = 0; this.pendingSeconds = 0; }
  get length(): number { return this.pending.length; }
  get backlogSeconds(): number { return this.pendingSeconds; }
}

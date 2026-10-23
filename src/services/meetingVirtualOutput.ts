import { invoke } from '@tauri-apps/api/core';
import type { SynthesisEvent } from './voiceSynthesis';
import type { VoiceAudioSink } from './voiceSessionOwner';

/** Explicit virtual-device sink. It never selects the system default output. */
export class MeetingVirtualOutputSink implements VoiceAudioSink {
  private readonly sessionId = crypto.randomUUID();
  private epoch = 0;
  private closed = false;
  private started = false;

  constructor(private readonly deviceName: string) {}

  async activate(): Promise<void> {
    if (this.closed) throw new Error('虚拟输出已关闭');
    await invoke('start_meeting_virtual_output', { sessionId: this.sessionId, deviceName: this.deviceName });
    this.started = true;
  }

  private pendingMs(): Promise<number> {
    return invoke<number>('meeting_virtual_output_pending_ms', { sessionId: this.sessionId });
  }

  async checkHealth(): Promise<void> {
    await this.pendingMs();
  }

  async enqueue(event: Extract<SynthesisEvent, { kind: 'audio' }>): Promise<void> {
    if (this.closed || !this.started) throw new Error('虚拟输出未启动');
    if (event.encoding !== 'pcm-s16le' || event.channels !== 1 || !event.pcm.byteLength) {
      throw new Error('译声音频格式无效');
    }
    const epoch = this.epoch;
    while ((await this.pendingMs()) > 2500) {
      await new Promise<void>((resolve) => setTimeout(resolve, 30));
      if (this.closed || epoch !== this.epoch) return;
    }
    if (this.closed || epoch !== this.epoch) return;
    await invoke('push_meeting_virtual_audio', {
      sessionId: this.sessionId,
      pcm: Array.from(event.pcm),
      sampleRate: event.sampleRate,
    });
  }

  async flush(): Promise<void> {
    this.epoch++;
    if (this.started) await invoke('flush_meeting_virtual_output', { sessionId: this.sessionId });
  }

  async drain(): Promise<void> {
    const epoch = this.epoch;
    while (!this.closed && epoch === this.epoch && (await this.pendingMs()) > 0) {
      await new Promise<void>((resolve) => setTimeout(resolve, 30));
    }
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    await this.flush().catch(() => undefined);
    if (this.started) await invoke('stop_meeting_virtual_output', { sessionId: this.sessionId });
    this.started = false;
  }
}

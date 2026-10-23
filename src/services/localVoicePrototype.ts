import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import type {
  RegisterVoiceRequest, RegisteredVoice, SynthesisEvent, SynthesisRequest,
  VoiceModel, VoiceSynthesisProvider,
} from './voiceSynthesis.ts';
import type { VoiceAudioSink, VoiceModelLifecycle } from './voiceSessionOwner.ts';

type WireEvent = {
  kind?: string;
  sessionId?: string;
  utteranceId?: string;
  generation?: number;
  sequence?: number;
  encoding?: string;
  sampleRate?: number;
  channels?: number;
  pcmBase64?: string;
  message?: string;
};

function decodePcm(encoded: string): Uint8Array {
  const bytes = atob(encoded);
  const result = new Uint8Array(bytes.length);
  for (let i = 0; i < bytes.length; i++) result[i] = bytes.charCodeAt(i);
  return result;
}

/** Explicit, local-only developer adapter. Its process is managed by Tauri. */
export class LocalBf16Prototype implements VoiceSynthesisProvider, VoiceModelLifecycle {
  readonly id = 'local' as const;
  constructor(private readonly referenceId: string, private readonly modelId = 'qwen3-tts-1.7b-base-bf16') {}

  async listModels(): Promise<VoiceModel[]> {
    const available = (await invoke<{ ready: boolean }>('local_voice_model_status', { modelId: this.modelId })).ready;
    return [{ id: this.modelId, provider: 'local', name: this.modelId === 'qwen3-tts-1.7b-base-bf16' ? 'Qwen3-TTS 1.7B BF16' : 'Qwen3-TTS 0.6B 4bit',
      available, languages: ['zh', 'en'], streaming: true,
      verifiedClonePairs: [{ reference: 'zh', output: 'zh' }, { reference: 'zh', output: 'en' }] }];
  }
  async registerVoice(request: RegisterVoiceRequest): Promise<RegisteredVoice> {
    if (request.referenceId !== this.referenceId || request.referenceLanguage !== 'zh' || request.allowReferenceUpload) {
      throw new Error('本机评测只使用已保存的中文录音，不上传参考音频');
    }
    return this.getVoice(this.referenceId);
  }
  async getVoice(id: string): Promise<RegisteredVoice> {
    if (id !== this.referenceId) throw new Error('声音档案不匹配');
    return { id, provider: 'local', modelId: this.modelId, referenceId: id, status: 'ready' };
  }
  async prepare(): Promise<void> {
    await invoke('local_voice_prepare', { profileId: this.referenceId, modelId: this.modelId });
  }
  async release(): Promise<void> {
    await invoke('local_voice_release');
  }
  async cancel(): Promise<void> {
    await this.release(); // Killing the worker interrupts MLX generation immediately.
  }

  async *synthesize(request: SynthesisRequest, signal: AbortSignal): AsyncIterable<SynthesisEvent> {
    if (request.provider !== 'local' || request.voiceId !== this.referenceId ||
        request.modelId !== this.modelId) throw new Error('本机模型或声音档案不匹配');
    if (signal.aborted) return;
    const pending: WireEvent[] = [];
    let wake: (() => void) | null = null;
    const notify = () => { const next = wake; wake = null; next?.(); };
    const abort = () => notify();
    signal.addEventListener('abort', abort);
    const unlisten = await listen<WireEvent>('local-voice-event', ({ payload }) => {
      // Cap events waiting on the player. The sink itself also limits queued
      // audio duration; overflow fails the stream and tears down the worker.
      if (pending.length >= 8) pending.splice(0, pending.length, { kind: 'error', message: '译声音频积压，已停止本轮生成' });
      else pending.push(payload);
      notify();
    });
    try {
      await invoke('local_voice_generate', { request });
      while (!signal.aborted) {
        if (pending.length === 0) await new Promise<void>((resolve) => { wake = resolve; });
        if (signal.aborted) return;
        const event = pending.shift();
        if (!event) continue;
        if (event.kind === 'error') throw new Error(event.message || '本机译声生成失败');
        if (event.sessionId !== request.sessionId || event.utteranceId !== request.utteranceId ||
            event.generation !== request.generation) continue;
        if (event.kind === 'completed') {
          yield { kind: 'completed', sessionId: request.sessionId, utteranceId: request.utteranceId,
            generation: request.generation };
          return;
        }
        if (event.kind !== 'audio' || !event.pcmBase64) throw new Error('本机声音协议无效');
        yield { kind: 'audio', sessionId: request.sessionId, utteranceId: request.utteranceId,
          generation: request.generation, sequence: event.sequence ?? -1, encoding: 'pcm-s16le',
          sampleRate: event.sampleRate ?? 0, channels: 1, pcm: decodePcm(event.pcmBase64) };
      }
    } finally {
      unlisten();
      signal.removeEventListener('abort', abort);
    }
  }
}

/** Web Audio prototype with at most 2.5 seconds scheduled ahead. */
export class BrowserPcmSink implements VoiceAudioSink {
  private readonly context = new AudioContext();
  private readonly gain = this.context.createGain();
  private readonly limiter = this.context.createDynamicsCompressor();
  private readonly nodes = new Set<AudioBufferSourceNode>();
  private nextTime = 0;
  private epoch = 0;
  private closed = false;

  constructor(volume = 0.6, private readonly mode: 'segmented' | 'continuous' = 'segmented') {
    this.gain.gain.value = 0;
    if (mode === 'continuous') {
      // Match the clean terminal comparison: raw PCM in order, without per-chunk
      // fades, overlaps, or compressor modulation.
      this.gain.connect(this.context.destination);
    } else {
      this.limiter.threshold.value = -9;
      this.limiter.knee.value = 12;
      this.limiter.ratio.value = 8;
      this.limiter.attack.value = 0.003;
      this.limiter.release.value = 0.16;
      this.gain.connect(this.limiter);
      this.limiter.connect(this.context.destination);
    }
    this.setVolume(volume);
  }

  setVolume(volume: number): void {
    if (!Number.isFinite(volume)) return;
    // The BF16 reference output peaks near 0.2; 100% needs headroom-aware boost.
    this.gain.gain.setTargetAtTime(Math.max(0, Math.min(1, volume)) * (this.mode === 'continuous' ? 3 : 3.5), this.context.currentTime, 0.015);
  }

  /** Call directly from a user gesture so WebKit permits later playback. */
  async activate(): Promise<void> {
    await this.context.resume();
  }

  async enqueue(event: Extract<SynthesisEvent, { kind: 'audio' }>): Promise<void> {
    if (this.closed) throw new Error('播放器已关闭');
    const epoch = this.epoch;
    await this.context.resume();
    while (this.nextTime - this.context.currentTime > 2.5) {
      await new Promise<void>((resolve) => setTimeout(resolve, 30));
      if (epoch !== this.epoch || this.closed) return;
    }
    if (epoch !== this.epoch || this.closed) return;
    if (event.pcm.byteLength === 0 || event.pcm.byteLength % 2 !== 0 || event.sampleRate < 8000 || event.sampleRate > 96000) {
      throw new Error('声音数据格式无效');
    }
    const count = event.pcm.byteLength / 2;
    const buffer = this.context.createBuffer(1, count, event.sampleRate);
    const samples = buffer.getChannelData(0);
    const view = new DataView(event.pcm.buffer, event.pcm.byteOffset, event.pcm.byteLength);
    for (let i = 0; i < count; i++) samples[i] = view.getInt16(i * 2, true) / 32768;
    const source = this.context.createBufferSource();
    source.buffer = buffer;
    if (this.mode === 'continuous') {
      source.connect(this.gain);
      source.onended = () => { this.nodes.delete(source); source.disconnect(); };
      const start = Math.max(this.context.currentTime + 0.03, this.nextTime);
      this.nextTime = start + buffer.duration;
      this.nodes.add(source);
      source.start(start);
      return;
    }
    const edge = Math.min(0.003, buffer.duration / 4);
    const chunkGain = this.context.createGain();
    source.connect(chunkGain);
    chunkGain.connect(this.gain);
    source.onended = () => { this.nodes.delete(source); source.disconnect(); chunkGain.disconnect(); };
    const overlap = this.nextTime > this.context.currentTime + 0.03 ? edge : 0;
    const start = Math.max(this.context.currentTime + 0.03, this.nextTime - overlap);
    chunkGain.gain.setValueAtTime(0, start);
    chunkGain.gain.linearRampToValueAtTime(1, start + edge);
    chunkGain.gain.setValueAtTime(1, start + buffer.duration - edge);
    chunkGain.gain.linearRampToValueAtTime(0, start + buffer.duration);
    this.nextTime = start + buffer.duration;
    this.nodes.add(source);
    source.start(start);
  }

  async flush(): Promise<void> {
    this.epoch++;
    this.nextTime = this.context.currentTime;
    for (const node of this.nodes) {
      try { node.stop(); } catch { /* Already ended. */ }
      node.disconnect();
    }
    this.nodes.clear();
  }

  async drain(): Promise<void> {
    const epoch = this.epoch;
    while (!this.closed && epoch === this.epoch && this.nextTime > this.context.currentTime) {
      await new Promise<void>((resolve) => setTimeout(resolve, 30));
    }
  }

  async close(): Promise<void> {
    if (this.closed) return;
    await this.flush();
    this.closed = true;
    await this.context.close();
  }
}

/** Start after a short lead-in, then keep scheduling audio as it arrives. */
export class BufferedPreviewSink implements VoiceAudioSink {
  private pending: Extract<SynthesisEvent, { kind: 'audio' }>[] = [];
  private bufferedSeconds = 0;
  private started = false;
  private flushed = false;

  constructor(private readonly player: BrowserPcmSink, private readonly onPlaybackStarted?: () => void) {}

  async enqueue(event: Extract<SynthesisEvent, { kind: 'audio' }>): Promise<void> {
    if (this.flushed) return;
    if (this.started) { await this.player.enqueue(event); return; }
    this.pending.push(event);
    this.bufferedSeconds += event.pcm.byteLength / 2 / event.sampleRate;
    if (this.bufferedSeconds >= 1.4) await this.startBuffered();
  }

  private async startBuffered(): Promise<void> {
    if (this.flushed || this.started) return;
    this.started = true;
    const ready = this.pending;
    this.pending = [];
    for (const event of ready) {
      if (this.flushed) return;
      await this.player.enqueue(event);
    }
    if (!this.flushed) this.onPlaybackStarted?.();
  }

  async finish(): Promise<void> {
    if (this.flushed) return;
    if (!this.started && this.pending.length === 0) throw new Error('没有生成可播放的声音');
    await this.startBuffered();
    await this.player.drain();
    if (!this.flushed) {
      this.pending = [];
      this.bufferedSeconds = 0;
      this.started = false;
    }
  }

  async flush(): Promise<void> {
    this.flushed = true;
    this.pending = [];
    await this.player.flush();
  }
}

export async function readLocalVoiceResource() {
  try {
    const sample = await invoke<{ pressure: number; swapUsedMiB: number }>('local_voice_resource_sample');
    return { monotonicSeconds: performance.now() / 1000, ...sample };
  } catch {
    return { monotonicSeconds: performance.now() / 1000, pressure: null, swapUsedMiB: null };
  }
}

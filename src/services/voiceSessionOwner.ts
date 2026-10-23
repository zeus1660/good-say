import type { SynthesisEvent, SynthesisRequest, VoiceSynthesisProvider } from './voiceSynthesis.ts';
import { VoiceResourcePolicy, type ResourceDecision, type ResourceSample } from './voiceResourcePolicy.ts';

/** enqueue must await capacity; the owner never buffers an unbounded PCM backlog. */
export interface VoiceAudioSink {
  enqueue(event: Extract<SynthesisEvent, { kind: 'audio' }>): Promise<void>;
  /** Stop output and discard every pending frame before this promise resolves. */
  flush(): Promise<void>;
}

export interface VoiceModelLifecycle {
  prepare(): Promise<void>;
  release(): Promise<void>;
}

export type VoiceOwnerState = 'idle' | 'preparing' | 'ready' | 'paused' | 'failed' | 'stopped';
export type VoiceSpeechResult = 'completed' | 'canceled' | 'busy' | 'unavailable' | 'failed';

/**
 * One owner for local synthesis admission, cancellation, playback, and model
 * lifecycle. It does not mutate meeting transcripts: source and translated text
 * stay visible when voice playback pauses. No provider/player is enabled here.
 */
export class VoiceSessionOwner {
  readonly policy: VoiceResourcePolicy;
  state: VoiceOwnerState = 'idle';
  lastError: string | null = null;
  private readonly provider: VoiceSynthesisProvider;
  private readonly sink: VoiceAudioSink;
  private readonly model: VoiceModelLifecycle;
  private modelPrepared = false;
  private active: { generation: number; abort: AbortController } | null = null;
  private lifecycleTail: Promise<void> = Promise.resolve();
  private playbackTail: Promise<void> = Promise.resolve();

  constructor(
    sessionId: string,
    provider: VoiceSynthesisProvider,
    sink: VoiceAudioSink,
    model: VoiceModelLifecycle,
    policy?: VoiceResourcePolicy,
  ) {
    this.policy = policy ?? new VoiceResourcePolicy(sessionId);
    if (this.policy.sessionId !== sessionId) throw new Error('Voice session IDs differ');
    this.provider = provider;
    this.sink = sink;
    this.model = model;
  }

  private modelTask(task: () => Promise<void>): Promise<void> {
    const pending = this.lifecycleTail.then(task);
    this.lifecycleTail = pending.catch(() => undefined);
    return pending;
  }

  private playbackTask(task: () => Promise<void>): Promise<void> {
    const pending = this.playbackTail.then(task);
    this.playbackTail = pending.catch(() => undefined);
    return pending;
  }

  async start(): Promise<void> {
    if (this.state !== 'idle') throw new Error('Voice session already started');
    this.state = 'preparing';
    await this.modelTask(async () => {
      try {
        await this.model.prepare();
        this.modelPrepared = true;
        if (this.state === 'preparing' && this.policy.state === 'running') this.state = 'ready';
      } catch (error) {
        if (this.policy.state === 'running') this.fail(error);
        throw error;
      }
    });
  }

  /** Text is supplied by the meeting service only after its translation is final. */
  async speak(request: Omit<SynthesisRequest, 'sessionId' | 'generation'>): Promise<VoiceSpeechResult> {
    if (this.state !== 'ready' || this.policy.state !== 'running') return 'unavailable';
    if (this.active) return 'busy';
    const generation = this.policy.generation;
    const abort = new AbortController();
    const active = { generation, abort };
    this.active = active;
    const fullRequest: SynthesisRequest = { ...request, sessionId: this.policy.sessionId, generation };
    let nextSequence = 0;
    let completed = false;
    try {
      for await (const event of this.provider.synthesize(fullRequest, abort.signal)) {
        if (abort.signal.aborted || !this.policy.acceptsAudio(fullRequest.sessionId, generation) ||
            this.state !== 'ready') return 'canceled';
        if (event.sessionId !== fullRequest.sessionId || event.generation !== generation ||
            event.utteranceId !== fullRequest.utteranceId) throw new Error('Mismatched synthesis event');
        if (event.kind === 'completed') {
          completed = true;
          break;
        }
        if (event.sequence !== nextSequence++ || event.encoding !== 'pcm-s16le' ||
            !Number.isInteger(event.sampleRate) || event.sampleRate <= 0 ||
            event.channels !== 1 || event.pcm.byteLength === 0 || event.pcm.byteLength % 2 !== 0) {
          throw new Error('Invalid synthesis audio block');
        }
        await this.playbackTask(async () => {
          if (this.state === 'ready' && !abort.signal.aborted &&
              this.policy.acceptsAudio(fullRequest.sessionId, generation)) await this.sink.enqueue(event);
        });
      }
      if (abort.signal.aborted || !this.policy.acceptsAudio(fullRequest.sessionId, generation)) return 'canceled';
      if (!completed) throw new Error('Synthesis stream ended without completion');
      return 'completed';
    } catch (error) {
      if (abort.signal.aborted || !this.policy.acceptsAudio(fullRequest.sessionId, generation)) return 'canceled';
      this.fail(error);
      await this.playbackTask(() => this.sink.flush());
      return 'failed';
    } finally {
      if (this.active === active) this.active = null;
    }
  }

  private fail(error: unknown): void {
    this.lastError = error instanceof Error ? error.message : String(error);
    this.state = 'failed';
  }

  private async cancelAndRelease(
    oldGeneration: number,
    active: { generation: number; abort: AbortController } | null,
  ): Promise<void> {
    active?.abort.abort();
    // Flush is ordered after every already accepted enqueue. A late event
    // checks the current generation inside playbackTask before reaching sink.
    const flush = this.playbackTask(() => this.sink.flush());
    const cancel = active ? this.provider.cancel(this.policy.sessionId, oldGeneration) : Promise.resolve();
    const results = await Promise.allSettled([flush, cancel]);
    if (this.modelPrepared) {
      await this.model.release();
      this.modelPrepared = false;
    }
    const failure = results.find((result): result is PromiseRejectedResult => result.status === 'rejected');
    if (failure) throw failure.reason;
  }

  async observeResource(sample: ResourceSample): Promise<ResourceDecision> {
    const oldGeneration = this.policy.generation;
    const decision = this.policy.observe(sample);
    if (decision.action === 'pause') {
      this.state = 'paused';
      const active = this.active;
      active?.abort.abort();
      try {
        await this.modelTask(() => this.cancelAndRelease(oldGeneration, active));
      } catch (error) {
        this.fail(error);
        throw error;
      }
    } else if (decision.action === 'resume' && this.state === 'paused') {
      this.state = 'preparing';
      try {
        await this.modelTask(async () => {
          if (this.state !== 'preparing' || this.policy.state !== 'running') return;
          await this.model.prepare();
          this.modelPrepared = true;
          if (this.state === 'preparing' && this.policy.state === 'running') this.state = 'ready';
        });
      } catch (error) {
        this.fail(error);
        throw error;
      }
    }
    return decision;
  }

  async stop(): Promise<void> {
    if (this.state === 'stopped') return;
    const oldGeneration = this.policy.generation;
    this.policy.stop();
    this.state = 'stopped';
    const active = this.active;
    active?.abort.abort();
    await this.modelTask(() => this.cancelAndRelease(oldGeneration, active));
  }
}

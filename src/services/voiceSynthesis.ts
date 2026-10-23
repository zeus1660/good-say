/**
 * Shared boundary for future local and paid cloud voice adapters.
 * Reference capture is implemented separately. No synthesis provider is wired
 * into the product yet; registering this contract does not enable an engine.
 * Adapters call the native backend. API secrets never belong in this module.
 */
export type VoiceProviderId = 'local' | 'volcengine';
export type VoiceLanguage = 'zh' | 'en';
export type VoiceStatus = 'preparing' | 'ready' | 'failed';

export interface VoiceModel {
  id: string;
  provider: VoiceProviderId;
  name: string;
  available: boolean;
  languages: VoiceLanguage[];
  streaming: boolean;
  /** Only pairs actually validated for this adapter/model should be listed. */
  verifiedClonePairs: { reference: VoiceLanguage; output: VoiceLanguage }[];
}

export interface RegisteredVoice {
  /** Provider-specific ID; a local reference folder ID is not a cloud voice ID. */
  id: string;
  provider: VoiceProviderId;
  modelId: string;
  referenceId: string;
  status: VoiceStatus;
  error?: string;
}

export interface RegisterVoiceRequest {
  modelId: string;
  referenceId: string;
  /** Native backend resolves the saved sample; the UI supplies no arbitrary path. */
  referenceLanguage: VoiceLanguage;
  /** Explicit approval for this registration. Native backend must also enforce it. */
  allowReferenceUpload: boolean;
}

export interface SynthesisRequest {
  provider: VoiceProviderId;
  modelId: string;
  voiceId: string;
  text: string;
  language: VoiceLanguage;
  sessionId: string;
  utteranceId: string;
  /** Player rejects any block belonging to a canceled/older generation. */
  generation: number;
}

export type SynthesisEvent = {
  kind: 'audio';
  sessionId: string;
  utteranceId: string;
  generation: number;
  sequence: number;
  encoding: 'pcm-s16le';
  sampleRate: number;
  channels: 1;
  pcm: Uint8Array;
} | {
  kind: 'completed';
  sessionId: string;
  utteranceId: string;
  generation: number;
};

export interface VoiceSynthesisProvider {
  readonly id: VoiceProviderId;
  listModels(signal?: AbortSignal): Promise<VoiceModel[]>;
  registerVoice(request: RegisterVoiceRequest, signal?: AbortSignal): Promise<RegisteredVoice>;
  getVoice(id: string, signal?: AbortSignal): Promise<RegisteredVoice>;
  /** Must abort network/inference work when signaled; failures must reject. */
  synthesize(request: SynthesisRequest, signal: AbortSignal): AsyncIterable<SynthesisEvent>;
  /** Acknowledges cancellation; playback must additionally flush its own queue. */
  cancel(sessionId: string, generation: number): Promise<void>;
}

/** Explicit provider selection; never silently uploads or falls back to cloud. */
export class VoiceSynthesisRegistry {
  private readonly providers = new Map<VoiceProviderId, VoiceSynthesisProvider>();

  register(provider: VoiceSynthesisProvider): void {
    if (this.providers.has(provider.id)) throw new Error(`声音服务已注册：${provider.id}`);
    this.providers.set(provider.id, provider);
  }

  get(provider: VoiceProviderId = 'local'): VoiceSynthesisProvider {
    const adapter = this.providers.get(provider);
    if (!adapter) throw new Error(`声音服务尚未接入或配置：${provider}`);
    return adapter;
  }
}

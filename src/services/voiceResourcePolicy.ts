/** Portable, single-owner admission policy for a local voice session. */
export type MemoryPressure = 1 | 2 | 4;
export interface ResourceSample {
  monotonicSeconds: number;
  pressure: number | null;
  swapUsedMiB: number | null;
}
export type ResourceAction = 'continue' | 'pause' | 'hold' | 'resume' | 'ignore' | 'stop';
export interface ResourceDecision {
  action: ResourceAction;
  reason: string;
  generation: number;
}

export class VoiceResourcePolicy {
  readonly sessionId: string;
  state: 'running' | 'paused' | 'stopped' = 'running';
  generation = 0;
  private readonly swapLimit: number;
  private readonly stableSeconds: number;
  private readonly cooldownSeconds: number;
  private remainingResumes: number;
  private lastTime: number | null = null;
  private lastSwap: number | null = null;
  private baseline: number | null = null;
  private stableSince: number | null = null;
  private warningSince: number | null = null;
  private pausedAt: number | null = null;

  constructor(sessionId: string, options: {
    swapGrowthMiB?: number;
    stableSeconds?: number;
    cooldownSeconds?: number;
    maxAutoResumes?: number;
  } = {}) {
    const { swapGrowthMiB = 1536, stableSeconds = 15, cooldownSeconds = 10, maxAutoResumes = 1 } = options;
    if (!sessionId.trim() || !Number.isFinite(swapGrowthMiB) || swapGrowthMiB <= 0 ||
        !Number.isFinite(stableSeconds) || stableSeconds < 5 ||
        !Number.isFinite(cooldownSeconds) || cooldownSeconds < 0 ||
        !Number.isInteger(maxAutoResumes) || maxAutoResumes < 0) {
      throw new Error('Invalid voice resource policy');
    }
    this.sessionId = sessionId;
    this.swapLimit = swapGrowthMiB;
    this.stableSeconds = stableSeconds;
    this.cooldownSeconds = cooldownSeconds;
    this.remainingResumes = maxAutoResumes;
  }

  private pause(now: number, reason: string): ResourceDecision {
    this.stableSince = null;
    if (this.state === 'running') {
      this.state = 'paused';
      this.generation++;
      this.pausedAt = now;
      return { action: 'pause', reason, generation: this.generation };
    }
    return { action: 'hold', reason, generation: this.generation };
  }

  observe({ monotonicSeconds: now, pressure, swapUsedMiB: swap }: ResourceSample): ResourceDecision {
    if (this.state === 'stopped') return { action: 'hold', reason: 'session stopped', generation: this.generation };
    if (!Number.isFinite(now) || (this.lastTime !== null && now <= this.lastTime)) {
      return { action: 'ignore', reason: 'stale or invalid timestamp', generation: this.generation };
    }
    const gap = this.lastTime === null ? null : now - this.lastTime;
    this.lastTime = now;
    if ((pressure !== 1 && pressure !== 2 && pressure !== 4) ||
        swap === null || !Number.isFinite(swap) || swap < 0) {
      this.lastSwap = null;
      return this.pause(now, 'memory monitor unavailable');
    }
    if (this.baseline === null) this.baseline = swap;
    const rate = this.lastSwap === null || gap === null ? 0 : (swap - this.lastSwap) / gap;
    this.lastSwap = swap;
    if (gap !== null && gap > 5) {
      this.stableSince = null;
      this.warningSince = null;
    }
    if (pressure === 2) {
      if (this.warningSince === null) this.warningSince = now;
    } else this.warningSince = null;

    if (this.state === 'running') {
      if (pressure === 4) return this.pause(now, 'critical memory pressure');
      if (swap - this.baseline > this.swapLimit) return this.pause(now, 'swap growth limit');
      if (this.warningSince !== null && now - this.warningSince >= 4) {
        return this.pause(now, 'sustained memory warning');
      }
      return { action: 'continue', reason: 'within resource budget', generation: this.generation };
    }

    if (pressure !== 1 || rate > 8) {
      this.stableSince = null;
      return { action: 'hold', reason: 'resources not stable', generation: this.generation };
    }
    if (this.stableSince === null) this.stableSince = now;
    if (this.remainingResumes > 0 && this.pausedAt !== null &&
        now - this.stableSince >= this.stableSeconds && now - this.pausedAt >= this.cooldownSeconds) {
      this.remainingResumes--;
      this.state = 'running';
      this.generation++;
      this.baseline = swap;
      this.stableSince = null;
      this.warningSince = null;
      return { action: 'resume', reason: 'stable resources after cooldown', generation: this.generation };
    }
    return { action: 'hold', reason: 'waiting for stable samples or explicit new session', generation: this.generation };
  }

  acceptsAudio(sessionId: string, generation: number): boolean {
    return this.state === 'running' && this.sessionId === sessionId && this.generation === generation;
  }

  stop(): ResourceDecision {
    if (this.state !== 'stopped') {
      this.generation++;
      this.state = 'stopped';
    }
    return { action: 'stop', reason: 'session stopped', generation: this.generation };
  }
}

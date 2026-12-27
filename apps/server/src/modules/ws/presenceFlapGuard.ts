export const DEFAULT_FLAP_WINDOW_MS = 5 * 60_000;
export const DEFAULT_FLAP_MAX_FULL_AUDIO_TRANSITIONS = 2;
export const DEFAULT_FLAP_MAX_SFX_ONLY_TRANSITIONS = 4;
export const DEFAULT_FLAP_QUIET_PERIOD_MS = 20 * 60_000;

export interface PresenceAudioDecision {
  muteSound: boolean;
  muteTts: boolean;
}

export interface PresenceFlapGuardOptions {
  /** Rolling window for counting online/offline transitions (default 5m). */
  windowMs?: number;
  /** Transitions in window allowed with full audio (SFX + TTS). Default 2 (1st enter/leave cycle). */
  maxFullAudioTransitions?: number;
  /** Transitions in window allowed with SFX only (no TTS). Exceeding triggers full mute. Default 4 (2nd enter/leave cycle). */
  maxSfxOnlyTransitions?: number;
  /** Sliding quiet period during which all presence sound remains muted (default 20m). */
  quietPeriodMs?: number;
  now?: () => number;
}

interface UserFlapState {
  timestamps: number[];
  mutedUntilMs: number | null;
  lastSeenMs: number;
}

/**
 * Tracks per-user online/offline presence transitions with 3-tier anti-spam:
 * - Transitions 1..2 in rolling window (1st enter/leave cycle): full audio (SFX + TTS).
 * - Transitions 3..4 in rolling window (2nd enter/leave cycle): SFX only (`muteTts: true`).
 * - Transition 5+ in rolling window (3rd+ cycle) or inside quiet period: full silence
 *   (`muteSound: true, muteTts: true`) with a sliding quiet period (default 20m).
 *
 * Visual presence toasts and member status updates continue uninterrupted.
 */
export class PresenceFlapGuard {
  private readonly windowMs: number;
  private readonly maxFullAudioTransitions: number;
  private readonly maxSfxOnlyTransitions: number;
  private readonly quietPeriodMs: number;
  private readonly now: () => number;
  private readonly states = new Map<string, UserFlapState>();

  constructor(options?: PresenceFlapGuardOptions) {
    this.windowMs = options?.windowMs ?? DEFAULT_FLAP_WINDOW_MS;
    this.maxFullAudioTransitions =
      options?.maxFullAudioTransitions ??
      DEFAULT_FLAP_MAX_FULL_AUDIO_TRANSITIONS;
    this.maxSfxOnlyTransitions =
      options?.maxSfxOnlyTransitions ?? DEFAULT_FLAP_MAX_SFX_ONLY_TRANSITIONS;
    this.quietPeriodMs = options?.quietPeriodMs ?? DEFAULT_FLAP_QUIET_PERIOD_MS;
    this.now = options?.now ?? (() => Date.now());
  }

  /**
   * Records a user's online/offline transition and returns the audio suppression
   * decision (`muteSound` suppresses all audio; `muteTts` suppresses only TTS).
   */
  evaluate(userId: string): PresenceAudioDecision {
    const nowMs = this.now();
    this.pruneStale(nowMs);

    let state = this.states.get(userId);
    if (!state) {
      state = { timestamps: [], mutedUntilMs: null, lastSeenMs: nowMs };
      this.states.set(userId, state);
    }
    state.lastSeenMs = nowMs;

    if (state.mutedUntilMs !== null) {
      if (nowMs < state.mutedUntilMs) {
        // Still flapping during mute: extend sliding quiet period.
        state.mutedUntilMs = nowMs + this.quietPeriodMs;
        return { muteSound: true, muteTts: true };
      }
      // Quiet period elapsed without transitions: unmute and reset history.
      state.mutedUntilMs = null;
      state.timestamps = [];
    }

    const cutoffMs = nowMs - this.windowMs;
    state.timestamps = state.timestamps.filter((ts) => ts > cutoffMs);
    state.timestamps.push(nowMs);

    const count = state.timestamps.length;
    if (count > this.maxSfxOnlyTransitions) {
      state.mutedUntilMs = nowMs + this.quietPeriodMs;
      return { muteSound: true, muteTts: true };
    }
    if (count > this.maxFullAudioTransitions) {
      return { muteSound: false, muteTts: true };
    }

    return { muteSound: false, muteTts: false };
  }

  /**
   * Backwards-compatible helper returning `true` when all presence audio
   * (SFX + TTS) should be muted for this transition.
   */
  shouldMuteSound(userId: string): boolean {
    return this.evaluate(userId).muteSound;
  }

  clear(): void {
    this.states.clear();
  }

  private pruneStale(nowMs: number): void {
    if (this.states.size < 64) {
      return;
    }
    const maxIdleMs = Math.max(this.windowMs, this.quietPeriodMs);
    for (const [userId, state] of this.states.entries()) {
      const muteExpired =
        state.mutedUntilMs === null || nowMs >= state.mutedUntilMs;
      if (muteExpired && nowMs - state.lastSeenMs > maxIdleMs) {
        this.states.delete(userId);
      }
    }
  }
}

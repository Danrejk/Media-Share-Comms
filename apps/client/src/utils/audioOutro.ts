/**
 * Pure audio outro helper for longer voice/audio messages (`>= 5s`).
 * Applies a natural fade-out, lowpass roll-off, and brief organic radio signal
 * dropout dips in the final 2 seconds directly on the real audio stream
 * (zero external libraries, zero synthesized/AI tones).
 */

export const AUDIO_OUTRO_MIN_DURATION_SEC = 5.0;
export const AUDIO_OUTRO_FADE_SEC = 2.0;

export interface SignalDropoutWindow {
  /** Offset in seconds from the start of the fade window (0..2.0). */
  offsetSec: number;
  /** Duration of the brief dropout dip in seconds. */
  lengthSec: number;
  /** Minimum gain multiplier at the trough of the dip (0.12..0.35). */
  floor: number;
}

export function shouldApplyAudioOutro(durationSec: number): boolean {
  return Number.isFinite(durationSec) && durationSec >= AUDIO_OUTRO_MIN_DURATION_SEC;
}

export function hashAudioOutroSeed(id: string): number {
  let hash = 2166136261;
  for (let i = 0; i < id.length; i += 1) {
    hash ^= id.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return hash >>> 0;
}

function nextSeededUnit(state: { value: number }): number {
  // Deterministic Mulberry32 step
  let t = (state.value += 0x6d2b79f5);
  t = Math.imul(t ^ (t >>> 15), t | 1);
  t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
}

export function buildSignalDropouts(seed: number): SignalDropoutWindow[] {
  const rng = { value: seed >>> 0 };
  const count = 3 + (nextSeededUnit(rng) > 0.45 ? 1 : 0);
  const windows: SignalDropoutWindow[] = [];
  const slotSpan = (AUDIO_OUTRO_FADE_SEC - 0.35) / count;

  for (let i = 0; i < count; i += 1) {
    const slotStart = 0.2 + i * slotSpan;
    const jitter = nextSeededUnit(rng) * Math.max(0.05, slotSpan - 0.14);
    const offsetSec = Math.min(AUDIO_OUTRO_FADE_SEC - 0.16, slotStart + jitter);
    const lengthSec = 0.045 + nextSeededUnit(rng) * 0.065;
    const floor = 0.12 + nextSeededUnit(rng) * 0.23;
    windows.push({ offsetSec, lengthSec, floor });
  }
  return windows;
}

export function computeAudioOutroGainMultiplier(
  remainingSec: number,
  seed: number,
): number {
  if (!Number.isFinite(remainingSec) || remainingSec >= AUDIO_OUTRO_FADE_SEC) {
    return 1;
  }
  if (remainingSec <= 0) {
    return 0;
  }

  const t = Math.max(0, Math.min(1, remainingSec / AUDIO_OUTRO_FADE_SEC));
  const baseFade = Math.pow(t, 1.45);
  const elapsedInFade = AUDIO_OUTRO_FADE_SEC - remainingSec;

  const dropouts = buildSignalDropouts(seed);
  let dropoutFactor = 1;
  for (const dip of dropouts) {
    if (elapsedInFade >= dip.offsetSec && elapsedInFade <= dip.offsetSec + dip.lengthSec) {
      const local = (elapsedInFade - dip.offsetSec) / dip.lengthSec;
      // Smooth notch down to dip.floor and back up
      const notch = Math.sin(local * Math.PI);
      const factor = 1 - notch * (1 - dip.floor);
      if (factor < dropoutFactor) {
        dropoutFactor = factor;
      }
    }
  }

  return Math.max(0, Math.min(1, baseFade * dropoutFactor));
}

export function scheduleWebAudioOutroDegradation(params: {
  ctx: AudioContext;
  gainNode: GainNode;
  filterNode: BiquadFilterNode;
  startAtCtxSec: number;
  durationSec: number;
  seed: number;
}): void {
  const { gainNode, filterNode, startAtCtxSec, durationSec, seed } = params;
  if (!shouldApplyAudioOutro(durationSec)) {
    return;
  }

  const endCtxSec = startAtCtxSec + durationSec;
  const fadeStartSec = Math.max(startAtCtxSec, endCtxSec - AUDIO_OUTRO_FADE_SEC);
  const actualFadeSec = Math.max(0.05, endCtxSec - fadeStartSec);

  const g = gainNode.gain;
  g.cancelScheduledValues(startAtCtxSec);
  g.setValueAtTime(1, startAtCtxSec);
  g.setValueAtTime(1, fadeStartSec);

  // Sample the fade + micro-dropouts curve at smooth 30ms steps
  const stepSec = 0.03;
  const steps = Math.max(2, Math.ceil(actualFadeSec / stepSec));
  for (let i = 1; i <= steps; i += 1) {
    const tSec = Math.min(endCtxSec, fadeStartSec + i * stepSec);
    const remaining = Math.max(0, endCtxSec - tSec);
    const mult = computeAudioOutroGainMultiplier(remaining, seed);
    g.linearRampToValueAtTime(mult, tSec);
  }
  g.linearRampToValueAtTime(0, endCtxSec);

  // Gentle lowpass roll-off (18 kHz -> 850 Hz) as the signal degrades
  const f = filterNode.frequency;
  f.cancelScheduledValues(startAtCtxSec);
  f.setValueAtTime(18_000, startAtCtxSec);
  f.setValueAtTime(18_000, fadeStartSec);
  f.exponentialRampToValueAtTime(850, endCtxSec);
}

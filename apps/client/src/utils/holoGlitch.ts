import { useEffect, useState } from "react";

export type HoloGlitchKind = "shift" | "shear" | "slice";

export interface HoloGlitchFrame {
  kind: HoloGlitchKind;
  /** Horizontal offset in px for the whole frame (shift/shear) or torn slice (slice). */
  shiftPx: number;
  /** Optional horizontal shear in degrees (used by "shear"). */
  skewDeg: number;
  /** Frame opacity during glitch micro-step (0..1). */
  opacity: number;
  /** Percentage cropped from top (0..100) for "slice". */
  sliceTopPct: number;
  /** Percentage cropped from bottom (0..100) for "slice". */
  sliceBottomPct: number;
  /** Duration of this single micro-step in ms. */
  durationMs: number;
  /** Unique id so consumers can snapshot a fresh video frame per slice step. */
  stepId: number;
}

export interface HoloGlitchOptions {
  maxShiftPx?: number;
  minDelayMs?: number;
  maxDelayMs?: number;
  /** Probability [0..1] that a burst chains a quick second stutter shortly after. */
  doubleBurstChance?: number;
}

const DEFAULT_MAX_SHIFT_PX = 8;
const DEFAULT_MIN_DELAY_MS = 1400;
const DEFAULT_MAX_DELAY_MS = 5200;
const DEFAULT_DOUBLE_BURST_CHANCE = 0.28;

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

/**
 * Computes CSS `clip-path: inset(...)` for a horizontal hologram tear band.
 */
export function buildSliceClipPath(frame: Pick<HoloGlitchFrame, "sliceTopPct" | "sliceBottomPct">): string {
  const top = clamp(frame.sliceTopPct, 0, 95);
  const bottom = clamp(frame.sliceBottomPct, 0, 95 - top);
  return `inset(${top.toFixed(1)}% 0 ${bottom.toFixed(1)}% 0)`;
}

/**
 * Picks a non-repetitive delay until the next glitch burst.
 * Occasionally returns a short stutter delay for a natural double-glitch feel.
 */
export function pickNextGlitchDelayMs(
  options?: Pick<HoloGlitchOptions, "minDelayMs" | "maxDelayMs" | "doubleBurstChance">,
  rng: () => number = Math.random,
): number {
  const minDelay = Math.max(300, options?.minDelayMs ?? DEFAULT_MIN_DELAY_MS);
  const maxDelay = Math.max(minDelay + 200, options?.maxDelayMs ?? DEFAULT_MAX_DELAY_MS);
  const doubleChance = clamp(
    options?.doubleBurstChance ?? DEFAULT_DOUBLE_BURST_CHANCE,
    0,
    0.8,
  );
  if (rng() < doubleChance) {
    return Math.round(130 + rng() * 190);
  }
  // Slightly skewed distribution so pauses feel organic instead of uniform.
  const u = rng();
  const skewed = u * u * 0.45 + u * 0.55;
  return Math.round(minDelay + skewed * (maxDelay - minDelay));
}

let globalStepCounter = 1;

/**
 * Generates a short 2–4 frame glitch burst with randomized mode:
 * - "slice" (~55%): top half, bottom half, or middle horizontal band slips sideways
 * - "shear" (~25%): brief horizontal skew + chromatic offset
 * - "shift" (~20%): whole-frame snap left/right with slight flicker
 */
export function createHoloGlitchBurst(
  options?: Pick<HoloGlitchOptions, "maxShiftPx">,
  rng: () => number = Math.random,
): HoloGlitchFrame[] {
  const maxShift = Math.max(2, options?.maxShiftPx ?? DEFAULT_MAX_SHIFT_PX);
  const roll = rng();
  const kind: HoloGlitchKind =
    roll < 0.55 ? "slice" : roll < 0.8 ? "shear" : "shift";
  const stepCount = 2 + Math.floor(rng() * 3); // 2..4 quick frames
  const frames: HoloGlitchFrame[] = [];

  // Choose base geometry for a coherent slice burst (top half / bottom half / mid strip)
  const sliceVariant = rng();
  let baseTopPct = 0;
  let baseBottomPct = 0;
  if (sliceVariant < 0.34) {
    // Top half slips off
    baseTopPct = 0;
    baseBottomPct = 42 + rng() * 16; // leaves top 42%..58%
  } else if (sliceVariant < 0.68) {
    // Bottom half slips off
    baseTopPct = 42 + rng() * 16; // leaves bottom 42%..58%
    baseBottomPct = 0;
  } else {
    // Horizontal tear band somewhere in the middle
    const bandHeight = 16 + rng() * 24;
    baseTopPct = 10 + rng() * (80 - bandHeight);
    baseBottomPct = Math.max(0, 100 - baseTopPct - bandHeight);
  }

  for (let i = 0; i < stepCount; i += 1) {
    const dir = i % 2 === 0 ? (rng() < 0.5 ? -1 : 1) : rng() < 0.72 ? -1 : 1;
    const magnitude = maxShift * (0.45 + rng() * 0.65);
    const shiftPx = Math.round(dir * magnitude * 10) / 10;
    const jitter = (rng() - 0.5) * 6;
    const sliceTopPct = clamp(baseTopPct + jitter, 0, 82);
    const sliceBottomPct = clamp(baseBottomPct - jitter, 0, Math.max(0, 92 - sliceTopPct));

    frames.push({
      kind,
      shiftPx,
      skewDeg:
        kind === "shear"
          ? Math.round((dir * (1.4 + rng() * 2.8)) * 10) / 10
          : 0,
      opacity:
        kind === "slice"
          ? 0.96
          : Math.round((0.83 + rng() * 0.14) * 100) / 100,
      sliceTopPct: kind === "slice" ? sliceTopPct : 0,
      sliceBottomPct: kind === "slice" ? sliceBottomPct : 0,
      durationMs: Math.round(48 + rng() * 58),
      stepId: globalStepCounter++,
    });
  }

  return frames;
}

function systemPrefersReducedMotion(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
    return false;
  }
  return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

function isDocumentHidden(): boolean {
  return typeof document !== "undefined" && Boolean(document.hidden);
}

/**
 * Emits occasional, randomized hologram glitch bursts (mostly split-slice tears)
 * and sleeps with zero overhead between bursts or while the document is hidden.
 */
export function useHoloGlitch(
  enabled: boolean,
  options?: HoloGlitchOptions,
): HoloGlitchFrame | null {
  const [frame, setFrame] = useState<HoloGlitchFrame | null>(null);
  const maxShiftPx = options?.maxShiftPx ?? DEFAULT_MAX_SHIFT_PX;
  const minDelayMs = options?.minDelayMs ?? DEFAULT_MIN_DELAY_MS;
  const maxDelayMs = options?.maxDelayMs ?? DEFAULT_MAX_DELAY_MS;
  const doubleBurstChance =
    options?.doubleBurstChance ?? DEFAULT_DOUBLE_BURST_CHANCE;

  useEffect(() => {
    const clearFrame = () => setFrame((prev) => (prev === null ? prev : null));
    if (!enabled || systemPrefersReducedMotion()) {
      clearFrame();
      return;
    }

    let cancelled = false;
    let timerId: number | null = null;

    const clearTimer = () => {
      if (timerId !== null) {
        window.clearTimeout(timerId);
        timerId = null;
      }
    };

    const scheduleNextBurst = () => {
      if (cancelled || isDocumentHidden()) {
        return;
      }
      clearTimer();
      const waitMs = pickNextGlitchDelayMs({
        minDelayMs,
        maxDelayMs,
        doubleBurstChance,
      });
      timerId = window.setTimeout(() => {
        timerId = null;
        if (cancelled || isDocumentHidden()) {
          clearFrame();
          return;
        }
        const burst = createHoloGlitchBurst({ maxShiftPx });
        let idx = 0;
        const playStep = () => {
          if (cancelled || isDocumentHidden()) {
            clearFrame();
            return;
          }
          const current = burst[idx];
          if (!current) {
            clearFrame();
            scheduleNextBurst();
            return;
          }
          setFrame(current);
          idx += 1;
          timerId = window.setTimeout(playStep, current.durationMs);
        };
        playStep();
      }, waitMs);
    };

    const handleVisibilityChange = () => {
      if (cancelled) {
        return;
      }
      if (isDocumentHidden()) {
        clearTimer();
        clearFrame();
      } else if (timerId === null) {
        scheduleNextBurst();
      }
    };

    const canListenVisibility =
      typeof document !== "undefined" &&
      typeof document.addEventListener === "function";
    if (canListenVisibility) {
      document.addEventListener("visibilitychange", handleVisibilityChange);
    }

    scheduleNextBurst();

    return () => {
      cancelled = true;
      clearTimer();
      if (canListenVisibility) {
        document.removeEventListener("visibilitychange", handleVisibilityChange);
      }
      clearFrame();
    };
  }, [enabled, maxShiftPx, minDelayMs, maxDelayMs, doubleBurstChance]);

  return frame;
}

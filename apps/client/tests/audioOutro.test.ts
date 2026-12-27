import { describe, expect, it } from "vitest";
import {
  AUDIO_OUTRO_FADE_SEC,
  AUDIO_OUTRO_MIN_DURATION_SEC,
  buildSignalDropouts,
  computeAudioOutroGainMultiplier,
  hashAudioOutroSeed,
  shouldApplyAudioOutro,
} from "../src/utils/audioOutro";

describe("audioOutro helpers", () => {
  it("applies outro degradation only to longer audio (>= 5s)", () => {
    expect(shouldApplyAudioOutro(0)).toBe(false);
    expect(shouldApplyAudioOutro(2.5)).toBe(false);
    expect(shouldApplyAudioOutro(AUDIO_OUTRO_MIN_DURATION_SEC - 0.1)).toBe(false);
    expect(shouldApplyAudioOutro(AUDIO_OUTRO_MIN_DURATION_SEC)).toBe(true);
    expect(shouldApplyAudioOutro(18.2)).toBe(true);
    expect(shouldApplyAudioOutro(Number.NaN)).toBe(false);
  });

  it("stays at 1.0 before the final 2s and reaches 0.0 at end", () => {
    const seed = hashAudioOutroSeed("msg-test-1");
    expect(computeAudioOutroGainMultiplier(3.5, seed)).toBe(1);
    expect(computeAudioOutroGainMultiplier(AUDIO_OUTRO_FADE_SEC, seed)).toBe(1);
    expect(computeAudioOutroGainMultiplier(0, seed)).toBe(0);
    expect(computeAudioOutroGainMultiplier(-0.5, seed)).toBe(0);
  });

  it("produces deterministic organic dropout dips inside the fade window", () => {
    const seed = hashAudioOutroSeed("msg-test-2");
    const dropouts = buildSignalDropouts(seed);
    expect(dropouts.length).toBeGreaterThanOrEqual(3);
    expect(dropouts.length).toBeLessThanOrEqual(4);

    // Midpoint of first dropout should dip noticeably below the base fade curve
    const first = dropouts[0]!;
    const elapsed = first.offsetSec + first.lengthSec / 2;
    const remaining = AUDIO_OUTRO_FADE_SEC - elapsed;
    const baseFade = Math.pow(remaining / AUDIO_OUTRO_FADE_SEC, 1.45);
    const mult = computeAudioOutroGainMultiplier(remaining, seed);
    expect(mult).toBeLessThan(baseFade * 0.5);
    expect(mult).toBeGreaterThanOrEqual(0);
  });
});

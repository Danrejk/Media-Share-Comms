import { describe, expect, it } from "vitest";
import {
  DRIFT_CATCHUP_RATE,
  DRIFT_HARD_SEEK_THRESHOLD_MS,
  DRIFT_SLOWDOWN_RATE,
  DRIFT_SOFT_THRESHOLD_MS,
  computeClockOffsetMs,
  computeDriftCorrection,
  computeTargetPositionMs,
  updateRollingClockOffset,
} from "../src/utils/playbackSync";

describe("clock sync & drift correction math", () => {
  it("computes NTP-style clock offset accounting for half RTT", () => {
    // Client sent at 1000, received at 1100 (RTT = 100ms, midpoint = 1050).
    // Server time was 1550 -> server is +500ms ahead of client.
    const result = computeClockOffsetMs(1000, 1550, 1100);
    expect(result.rttMs).toBe(100);
    expect(result.offsetMs).toBe(500);
  });

  it("handles negative offsets when client clock is ahead of server", () => {
    const result = computeClockOffsetMs(5000, 4720, 5040);
    expect(result.rttMs).toBe(40);
    expect(result.offsetMs).toBe(-300);
  });

  it("clamps negative RTT to zero if client clock jumps backwards", () => {
    const result = computeClockOffsetMs(2000, 2250, 1950);
    expect(result.rttMs).toBe(0);
    expect(result.offsetMs).toBe(250);
  });

  it("maintains a bounded rolling median offset resilient to outlier spikes", () => {
    let samples: number[] = [];
    let offsetMs = 0;

    for (const sample of [100, 104, 98, 950, 102]) {
      const next = updateRollingClockOffset(samples, sample, 5);
      samples = next.samples;
      offsetMs = next.offsetMs;
    }

    expect(samples).toEqual([100, 104, 98, 950, 102]);
    // Sorted: [98, 100, 102, 104, 950] -> median is 102 (ignoring 950 spike)
    expect(offsetMs).toBe(102);

    // Adding another sample drops the oldest (100)
    const afterDrop = updateRollingClockOffset(samples, 106, 5);
    expect(afterDrop.samples).toEqual([104, 98, 950, 102, 106]);
    expect(afterDrop.offsetMs).toBe(104);
  });

  it("computes target playback position before and after startAtMs", () => {
    // Server is +200ms ahead of client; startAtMs is 10_000.
    // At client time 9_300 -> server time ~9_500 -> 500ms before start (-500).
    expect(computeTargetPositionMs(10_000, 200, 9_300)).toBe(-500);

    // At client time 11_300 -> server time ~11_500 -> 1500ms into clip (+1500).
    expect(computeTargetPositionMs(10_000, 200, 11_300)).toBe(1500);
  });

  it("keeps 1.0x speed when drift is within soft threshold (<= 250ms)", () => {
    const exact = computeDriftCorrection(4000, 4000);
    expect(exact).toEqual({ action: "none", driftMs: 0, playbackRate: 1 });

    const edge = computeDriftCorrection(4000, 4000 + DRIFT_SOFT_THRESHOLD_MS);
    expect(edge.action).toBe("none");
    expect(edge.playbackRate).toBe(1);
  });

  it("applies gentle playbackRate adjustment for moderate drift (251ms..800ms)", () => {
    // Behind target by 400ms -> speed up gently
    const behind = computeDriftCorrection(5000, 5400);
    expect(behind).toEqual({
      action: "rate",
      driftMs: 400,
      playbackRate: DRIFT_CATCHUP_RATE,
    });

    // Ahead of target by 400ms -> slow down gently
    const ahead = computeDriftCorrection(5400, 5000);
    expect(ahead).toEqual({
      action: "rate",
      driftMs: -400,
      playbackRate: DRIFT_SLOWDOWN_RATE,
    });
  });

  it("issues hard seek when drift exceeds hard threshold (> 800ms)", () => {
    const farBehind = computeDriftCorrection(
      2000,
      2000 + DRIFT_HARD_SEEK_THRESHOLD_MS + 400,
    );
    expect(farBehind).toEqual({
      action: "seek",
      driftMs: 1200,
      targetSec: 3.2,
      playbackRate: 1,
    });

    const farAhead = computeDriftCorrection(5000, 3500);
    expect(farAhead).toEqual({
      action: "seek",
      driftMs: -1500,
      targetSec: 3.5,
      playbackRate: 1,
    });
  });
});

describe("autoplay NotAllowedError detection", () => {
  it("recognizes DOMException NotAllowedError and rejects other errors", async () => {
    const { isAutoplayNotAllowedError } = await import(
      "../src/components/MediaOverlayWindow"
    );
    expect(
      isAutoplayNotAllowedError(new DOMException("blocked", "NotAllowedError")),
    ).toBe(true);
    expect(isAutoplayNotAllowedError({ name: "NotAllowedError" })).toBe(true);
    expect(
      isAutoplayNotAllowedError(new DOMException("aborted", "AbortError")),
    ).toBe(false);
    expect(isAutoplayNotAllowedError(new Error("network"))).toBe(false);
    expect(isAutoplayNotAllowedError(null)).toBe(false);
  });
});

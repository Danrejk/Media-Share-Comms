import { describe, expect, it } from "vitest";
import {
  computeLiveFrameDimensions,
  downsampleMonoPcm,
} from "../src/utils/liveFrameStream";

describe("computeLiveFrameDimensions", () => {
  it("preserves portrait aspect ratio scaled to maxLongSide with even dimensions", () => {
    expect(computeLiveFrameDimensions(480, 854, 288)).toEqual({
      width: 162,
      height: 288,
    });
  });

  it("preserves landscape aspect ratio scaled to maxLongSide with even dimensions", () => {
    expect(computeLiveFrameDimensions(854, 480, 288)).toEqual({
      width: 288,
      height: 162,
    });
  });

  it("preserves square aspect ratio", () => {
    expect(computeLiveFrameDimensions(480, 480, 288)).toEqual({
      width: 288,
      height: 288,
    });
  });

  it("does not upscale dimensions smaller than maxLongSide", () => {
    expect(computeLiveFrameDimensions(180, 240, 288)).toEqual({
      width: 180,
      height: 240,
    });
  });

  it("falls back to 320x180 for invalid or zero dimensions", () => {
    expect(computeLiveFrameDimensions(0, 0, 288)).toEqual({
      width: 320,
      height: 180,
    });
    expect(computeLiveFrameDimensions(Number.NaN, 480, 288)).toEqual({
      width: 320,
      height: 180,
    });
    expect(computeLiveFrameDimensions(-100, 200, 288)).toEqual({
      width: 320,
      height: 180,
    });
  });
});

describe("downsampleMonoPcm", () => {
  it("downsamples 48kHz audio to 16kHz with 3x fewer samples and linear interpolation", () => {
    const input = new Float32Array([0, 0.25, 0.5, 0.75, 1, 0.5, 0, -0.5, -1]);
    const result = downsampleMonoPcm(input, 48000, 16000);
    expect(result.sampleRate).toBe(16000);
    expect(result.samples).toHaveLength(3);
    expect(result.samples[0]).toBeCloseTo(0, 5);
    expect(result.samples[1]).toBeCloseTo(0.75, 5);
    expect(result.samples[2]).toBeCloseTo(0, 5);
  });

  it("interpolates fractional source positions cleanly", () => {
    const input = new Float32Array([0, 1, 0, -1]);
    const result = downsampleMonoPcm(input, 32000, 16000);
    expect(result.sampleRate).toBe(16000);
    expect(result.samples).toHaveLength(2);
    expect(result.samples[0]).toBeCloseTo(0, 5);
    expect(result.samples[1]).toBeCloseTo(0, 5);

    const frac = downsampleMonoPcm(new Float32Array([0, 1, 2]), 48000, 32000);
    expect(frac.sampleRate).toBe(32000);
    expect(frac.samples).toHaveLength(2);
    expect(frac.samples[0]).toBeCloseTo(0, 5);
    expect(frac.samples[1]).toBeCloseTo(1.5, 5);
  });

  it("passes through unchanged when inputSampleRate is already <= targetSampleRate", () => {
    const input16k = new Float32Array([0.1, -0.2, 0.3]);
    const res16k = downsampleMonoPcm(input16k, 16000, 16000);
    expect(res16k.samples).toBe(input16k);
    expect(res16k.sampleRate).toBe(16000);

    const input8k = new Float32Array([0.2, 0.4]);
    const res8k = downsampleMonoPcm(input8k, 8000, 16000);
    expect(res8k.samples).toBe(input8k);
    expect(res8k.sampleRate).toBe(8000);
  });

  it("handles empty buffers safely", () => {
    const empty = new Float32Array([]);
    const res = downsampleMonoPcm(empty, 48000, 16000);
    expect(res.samples).toBe(empty);
    expect(res.sampleRate).toBe(48000);
  });
});

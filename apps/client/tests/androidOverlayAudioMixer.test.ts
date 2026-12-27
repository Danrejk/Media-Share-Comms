import { describe, expect, it, vi } from "vitest";
import type { PlaybackPayload } from "@media-share/shared";
import {
  createAndroidOverlayAudioMixer,
  type MixerAudioElement,
} from "../src/services/androidOverlayAudioMixer";

function makePayload(overrides: Partial<PlaybackPayload> & { queueEntryId: string; clipId: string }): PlaybackPayload {
  return {
    roomId: "room-1",
    mediaType: "video",
    mediaSource: "upload",
    mediaUrl: `https://example.com/${overrides.clipId}.mp4`,
    title: overrides.clipId,
    durationMs: 15_000,
    startAtMs: 1_000,
    serverTimeMs: 1_000,
    sender: { id: "u1", username: "fra" },
    ...overrides,
  };
}

function createFakeAudio(): MixerAudioElement & {
  playCount: number;
  pauseCount: number;
  removedSrc: boolean;
} {
  const el = {
    src: "",
    preload: "",
    volume: 1,
    muted: false,
    currentTime: 0,
    playbackRate: 1,
    readyState: 4,
    paused: true,
    ended: false,
    onended: null as (() => void) | null,
    playCount: 0,
    pauseCount: 0,
    removedSrc: false,
    async play() {
      el.paused = false;
      el.playCount += 1;
    },
    pause() {
      el.paused = true;
      el.pauseCount += 1;
    },
    removeAttribute(name: string) {
      if (name === "src") {
        el.src = "";
        el.removedSrc = true;
      }
    },
    load() {
      // no-op
    },
  };
  return el;
}

describe("androidOverlayAudioMixer", () => {
  it("plays up to 3 concurrent videos unmuted simultaneously", () => {
    const created: ReturnType<typeof createFakeAudio>[] = [];
    const mixer = createAndroidOverlayAudioMixer({
      isEnabled: () => true,
      now: () => 1_000,
      resolveUrl: (u) => u,
      loadInitialAudio: () => ({ volume: 0.8, muted: false, videoVolume: 0.5, mutedClipIds: [] }),
      createAudioElement: () => {
        const audio = createFakeAudio();
        created.push(audio);
        return audio;
      },
    });

    mixer.start(makePayload({ queueEntryId: "e1", clipId: "c1" }), 0);
    mixer.start(makePayload({ queueEntryId: "e2", clipId: "c2" }), 0);
    mixer.start(makePayload({ queueEntryId: "e3", clipId: "c3" }), 0);

    expect(mixer.getActiveCount()).toBe(3);
    expect(created).toHaveLength(3);
    for (const audio of created) {
      expect(audio.muted).toBe(false);
      expect(audio.volume).toBeCloseTo(0.4);
      expect(audio.paused).toBe(false);
      expect(audio.playCount).toBe(1);
    }
    mixer.stop();
  });

  it("ignores images and live streams", () => {
    const createAudioElement = vi.fn(() => createFakeAudio());
    const mixer = createAndroidOverlayAudioMixer({
      isEnabled: () => true,
      now: () => 1_000,
      resolveUrl: (u) => u,
      loadInitialAudio: () => ({ volume: 1, muted: false, videoVolume: 1, mutedClipIds: [] }),
      createAudioElement,
    });

    mixer.start(makePayload({ queueEntryId: "img", clipId: "img", mediaType: "image" }), 0);
    mixer.start(makePayload({ queueEntryId: "live", clipId: "live", mediaUrl: "live://video/webm" }), 0);
    expect(mixer.getActiveCount()).toBe(0);
    expect(createAudioElement).not.toHaveBeenCalled();
  });

  it("applies live volume, global mute, and per-clip mute across all tracks", () => {
    const created: ReturnType<typeof createFakeAudio>[] = [];
    const mixer = createAndroidOverlayAudioMixer({
      isEnabled: () => true,
      now: () => 1_000,
      resolveUrl: (u) => u,
      loadInitialAudio: () => ({ volume: 1, muted: false, videoVolume: 1, mutedClipIds: [] }),
      createAudioElement: () => {
        const audio = createFakeAudio();
        created.push(audio);
        return audio;
      },
    });

    mixer.start(makePayload({ queueEntryId: "e1", clipId: "c1" }), 0);
    mixer.start(makePayload({ queueEntryId: "e2", clipId: "c2" }), 0);

    mixer.setAudio({ volume: 0.5, muted: false, videoVolume: 0.6, mutedClipIds: ["c1"] });
    expect(created[0].muted).toBe(true);
    expect(created[1].muted).toBe(false);
    expect(created[0].volume).toBeCloseTo(0.3);
    expect(created[1].volume).toBeCloseTo(0.3);

    mixer.setAudio({ volume: 0.5, muted: true, videoVolume: 0.6, mutedClipIds: [] });
    expect(created[0].muted).toBe(true);
    expect(created[1].muted).toBe(true);
    mixer.stop();
  });

  it("stops single track without affecting others and evicts oldest on 4th video", () => {
    const created: ReturnType<typeof createFakeAudio>[] = [];
    const mixer = createAndroidOverlayAudioMixer({
      isEnabled: () => true,
      now: () => 1_000,
      resolveUrl: (u) => u,
      loadInitialAudio: () => ({ volume: 1, muted: false, videoVolume: 1, mutedClipIds: [] }),
      createAudioElement: () => {
        const audio = createFakeAudio();
        created.push(audio);
        return audio;
      },
    });

    mixer.start(makePayload({ queueEntryId: "e1", clipId: "c1" }), 0);
    mixer.start(makePayload({ queueEntryId: "e2", clipId: "c2" }), 0);
    mixer.start(makePayload({ queueEntryId: "e3", clipId: "c3" }), 0);
    mixer.start(makePayload({ queueEntryId: "e4", clipId: "c4" }), 0);

    expect(mixer.getActiveCount()).toBe(3);
    expect(created[0].removedSrc).toBe(true);
    expect(created[1].paused).toBe(false);
    expect(created[2].paused).toBe(false);
    expect(created[3].paused).toBe(false);

    mixer.stop("e2");
    expect(mixer.getActiveCount()).toBe(2);
    expect(created[1].removedSrc).toBe(true);
    expect(created[2].paused).toBe(false);
    expect(created[3].paused).toBe(false);

    mixer.stop();
    expect(mixer.getActiveCount()).toBe(0);
    expect(created[2].removedSrc).toBe(true);
    expect(created[3].removedSrc).toBe(true);
  });

  it("suspends AudioContext when no clips are active and resumes on play", () => {
    const fakeCtx = {
      state: "suspended" as "suspended" | "running" | "closed",
      suspend: vi.fn(async () => {
        fakeCtx.state = "suspended";
      }),
      resume: vi.fn(async () => {
        fakeCtx.state = "running";
      }),
    };
    const mixer = createAndroidOverlayAudioMixer({
      isEnabled: () => true,
      now: () => 1_000,
      resolveUrl: (u) => u,
      loadInitialAudio: () => ({ volume: 1, muted: false, videoVolume: 1, mutedClipIds: [] }),
      createAudioElement: () => createFakeAudio(),
      getAudioContext: () => fakeCtx,
    });

    mixer.start(makePayload({ queueEntryId: "e1", clipId: "c1" }), 0);
    expect(fakeCtx.resume).toHaveBeenCalledTimes(1);
    expect(fakeCtx.state).toBe("running");

    mixer.stop("e1");
    expect(mixer.getActiveCount()).toBe(0);
    expect(fakeCtx.suspend).toHaveBeenCalledTimes(1);
    expect(fakeCtx.state).toBe("suspended");
  });

  it("ignores persisted mutedClipIds in localStorage by default (Issue #5)", () => {
    const data = new Map<string, string>([
      ["msc:mutedClipIds", JSON.stringify(["c-stale"])],
    ]);
    vi.stubGlobal("window", {
      location: { search: "" },
      localStorage: {
        get length() { return data.size; },
        clear: () => data.clear(),
        getItem: (k: string) => data.get(k) ?? null,
        key: (i: number) => [...data.keys()][i] ?? null,
        removeItem: (k: string) => data.delete(k),
        setItem: (k: string, v: string) => data.set(k, v),
      },
    });
    vi.stubGlobal("localStorage", (window as unknown as { localStorage: Storage }).localStorage);

    const created: ReturnType<typeof createFakeAudio>[] = [];
    const mixer = createAndroidOverlayAudioMixer({
      isEnabled: () => true,
      now: () => 1_000,
      resolveUrl: (u) => u,
      createAudioElement: () => {
        const audio = createFakeAudio();
        created.push(audio);
        return audio;
      },
    });

    mixer.start(makePayload({ queueEntryId: "e-stale", clipId: "c-stale" }), 0);
    expect(created).toHaveLength(1);
    expect(created[0].muted).toBe(false);
    mixer.stop();
    vi.unstubAllGlobals();
  });

  it("enforces personalMaxVideoDurationSec on start, drift loop (no +250ms slack), and setAudio", () => {
    vi.useFakeTimers();
    let clockMs = 12_000;
    const created: ReturnType<typeof createFakeAudio>[] = [];
    const mixer = createAndroidOverlayAudioMixer({
      isEnabled: () => true,
      now: () => clockMs,
      resolveUrl: (u) => u,
      loadInitialAudio: () => ({
        volume: 1,
        muted: false,
        videoVolume: 1,
        mutedClipIds: [],
        personalMaxVideoDurationSec: 10,
      }),
      createAudioElement: () => {
        const audio = createFakeAudio();
        created.push(audio);
        return audio;
      },
    });

    // Already elapsed past 10s personal cap (even though clip is 300s long).
    mixer.start(
      makePayload({ queueEntryId: "e-late", clipId: "c-late", startAtMs: 1_000, durationMs: 300_000 }),
      0,
    );
    expect(mixer.getActiveCount()).toBe(0);
    expect(created).toHaveLength(0);

    // Local preview ignores personalMaxVideoDurationSec.
    mixer.start(
      makePayload({ queueEntryId: "preview:c-prev", clipId: "c-prev", startAtMs: 1_000, durationMs: 300_000 }),
      0,
    );
    expect(mixer.getActiveCount()).toBe(1);
    expect(created).toHaveLength(1);
    mixer.stop("preview:c-prev");

    // Non-preview clip tears down exactly at personal cap (10s) with no +250ms slack.
    clockMs = 1_000;
    mixer.start(
      makePayload({ queueEntryId: "e-cap", clipId: "c-cap", startAtMs: 1_000, durationMs: 300_000 }),
      0,
    );
    expect(mixer.getActiveCount()).toBe(1);
    clockMs = 10_999;
    vi.advanceTimersByTime(250);
    expect(mixer.getActiveCount()).toBe(1);
    clockMs = 11_000;
    vi.advanceTimersByTime(250);
    expect(mixer.getActiveCount()).toBe(0);
    expect(created[1].removedSrc).toBe(true);

    // Lowering personalMaxVideoDurationSec mid-playback tears down elapsed track immediately.
    clockMs = 15_000;
    mixer.setAudio({ volume: 1, muted: false, videoVolume: 1, personalMaxVideoDurationSec: 30 });
    mixer.start(
      makePayload({ queueEntryId: "e-live-cap", clipId: "c-live-cap", startAtMs: 1_000, durationMs: 300_000 }),
      0,
    );
    expect(mixer.getActiveCount()).toBe(1);
    mixer.setAudio({ volume: 1, muted: false, videoVolume: 1, personalMaxVideoDurationSec: 10 });
    expect(mixer.getActiveCount()).toBe(0);
    expect(created[2].removedSrc).toBe(true);

    vi.useRealTimers();
  });

  it("uses preload=\"none\" while muted and upgrades to \"auto\" and plays when unmuted", () => {
    vi.useFakeTimers();
    let clockMs = 1_000;
    const created: ReturnType<typeof createFakeAudio>[] = [];
    const mixer = createAndroidOverlayAudioMixer({
      isEnabled: () => true,
      now: () => clockMs,
      resolveUrl: (u) => u,
      loadInitialAudio: () => ({
        volume: 0.8,
        muted: true,
        videoVolume: 1,
        mutedClipIds: ["c-clip-muted"],
      }),
      createAudioElement: () => {
        const audio = createFakeAudio();
        created.push(audio);
        return audio;
      },
    });

    mixer.start(makePayload({ queueEntryId: "e-muted", clipId: "c-1", startAtMs: 1_000 }), 0);
    expect(created).toHaveLength(1);
    expect(created[0].preload).toBe("none");
    expect(created[0].playCount).toBe(0);

    // Drift loop must not trigger play() while muted with preload="none".
    clockMs = 3_000;
    vi.advanceTimersByTime(500);
    expect(created[0].playCount).toBe(0);

    // Unmuting upgrades preload to "auto", seeks to elapsed time, and starts playback.
    mixer.setAudio({ volume: 0.8, muted: false, videoVolume: 1, mutedClipIds: ["c-clip-muted"] });
    expect(created[0].preload).toBe("auto");
    expect(created[0].currentTime).toBeCloseTo(2);
    expect(created[0].playCount).toBe(1);
    expect(created[0].muted).toBe(false);

    // Per-clip mute also starts with preload="none".
    mixer.start(makePayload({ queueEntryId: "e-cm", clipId: "c-clip-muted", startAtMs: 3_000 }), 0);
    expect(created[1].preload).toBe("none");
    expect(created[1].playCount).toBe(0);

    // Effectively zero volume also starts with preload="none".
    mixer.setAudio({ volume: 0.01, muted: false, videoVolume: 0.05, mutedClipIds: [] });
    mixer.start(makePayload({ queueEntryId: "e-zero", clipId: "c-zero", startAtMs: 3_000 }), 0);
    expect(created[2].preload).toBe("none");
    expect(created[2].playCount).toBe(0);

    mixer.stop();
    vi.useRealTimers();
  });

  it("loads personalMaxVideoDurationSec from localStorage by default", () => {
    const data = new Map<string, string>([
      ["msc:personalMaxVideoDurationSec", "12"],
    ]);
    vi.stubGlobal("window", {
      location: { search: "" },
      localStorage: {
        get length() { return data.size; },
        clear: () => data.clear(),
        getItem: (k: string) => data.get(k) ?? null,
        key: (i: number) => [...data.keys()][i] ?? null,
        removeItem: (k: string) => data.delete(k),
        setItem: (k: string, v: string) => data.set(k, v),
      },
    });
    vi.stubGlobal("localStorage", (window as unknown as { localStorage: Storage }).localStorage);

    const created: ReturnType<typeof createFakeAudio>[] = [];
    const mixer = createAndroidOverlayAudioMixer({
      isEnabled: () => true,
      now: () => 20_000,
      resolveUrl: (u) => u,
      createAudioElement: () => {
        const audio = createFakeAudio();
        created.push(audio);
        return audio;
      },
    });

    mixer.start(makePayload({ queueEntryId: "e-stored-cap", clipId: "c-sc", startAtMs: 1_000, durationMs: 60_000 }), 0);
    expect(created).toHaveLength(0);
    expect(mixer.getActiveCount()).toBe(0);
    vi.unstubAllGlobals();
  });

  it("pauses active started tracks when muted via setAudio and resumes at expected position on unmute", () => {
    vi.useFakeTimers();
    let clockMs = 1_000;
    const created: ReturnType<typeof createFakeAudio>[] = [];
    const mixer = createAndroidOverlayAudioMixer({
      isEnabled: () => true,
      now: () => clockMs,
      resolveUrl: (u) => u,
      loadInitialAudio: () => ({ volume: 1, muted: false, videoVolume: 1, mutedClipIds: [] }),
      createAudioElement: () => {
        const audio = createFakeAudio();
        created.push(audio);
        return audio;
      },
    });

    mixer.start(makePayload({ queueEntryId: "e-pause", clipId: "c-pause", startAtMs: 1_000 }), 0);
    expect(created[0].paused).toBe(false);
    expect(created[0].playCount).toBe(1);

    // Muting pauses the active track and stops driftInterval from re-invoking play().
    mixer.setAudio({ volume: 1, muted: true, videoVolume: 1, mutedClipIds: [] });
    expect(created[0].paused).toBe(true);
    expect(created[0].pauseCount).toBe(1);
    clockMs = 5_000;
    vi.advanceTimersByTime(500);
    expect(created[0].playCount).toBe(1);

    // Unmuting seeks to elapsed time (4s) and resumes playback.
    mixer.setAudio({ volume: 1, muted: false, videoVolume: 1, mutedClipIds: [] });
    expect(created[0].paused).toBe(false);
    expect(created[0].currentTime).toBeCloseTo(4);
    expect(created[0].playCount).toBe(2);

    // Dropping effective volume to <= 0.001 also pauses the active track.
    mixer.setAudio({ volume: 0.01, muted: false, videoVolume: 0.05, mutedClipIds: [] });
    expect(created[0].paused).toBe(true);
    expect(created[0].pauseCount).toBe(2);

    // Raising volume back resumes at the new elapsed position.
    clockMs = 7_000;
    mixer.setAudio({ volume: 1, muted: false, videoVolume: 1, mutedClipIds: [] });
    expect(created[0].paused).toBe(false);
    expect(created[0].currentTime).toBeCloseTo(6);
    expect(created[0].playCount).toBe(3);

    mixer.stop();
    vi.useRealTimers();
  });
});

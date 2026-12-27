import { afterEach, describe, expect, it, vi } from "vitest";
import { resolveDisplayMediaSource } from "../src/components/MediaOverlayWindow";
import { playBackgroundVoiceNote } from "../src/services/androidBackgroundAudio";
import {
  extractSpeechEnvelopeFromAudioBuffer,
  extractSpeechEnvelopeFromUrl,
} from "../src/utils/audioWaveform";
import { LiveFramePlayer, wrapFramePacket } from "../src/utils/liveFrameStream";
import { LiveMsePlayer, blobToBase64 } from "../src/utils/liveStreamPlayer";

function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i] ?? 0);
  }
  return btoa(binary);
}

describe("resolveDisplayMediaSource", () => {
  const baseUrl = "https://media.example.com/api/media/clip-1?token=abc";

  it("returns unloaded none source for live streams regardless of duration", () => {
    expect(
      resolveDisplayMediaSource({
        resolvedUrl: baseUrl,
        mediaType: "video",
        isLive: true,
        targetOffsetMs: 0,
        effectiveDurationMs: 0,
        fullDurationMs: 0,
      }),
    ).toEqual({ src: undefined, preload: "none", shouldSkipLoad: false });
  });

  it("skips loading when duration is <= 0 or clip has already elapsed", () => {
    expect(
      resolveDisplayMediaSource({
        resolvedUrl: baseUrl,
        mediaType: "video",
        targetOffsetMs: 0,
        effectiveDurationMs: 0,
        fullDurationMs: 10_000,
      }),
    ).toEqual({ src: undefined, preload: "none", shouldSkipLoad: true });

    expect(
      resolveDisplayMediaSource({
        resolvedUrl: baseUrl,
        mediaType: "video",
        targetOffsetMs: 12_000,
        effectiveDurationMs: 12_000,
        fullDurationMs: 60_000,
      }),
    ).toEqual({ src: undefined, preload: "none", shouldSkipLoad: true });
  });

  it("returns original URL with preload=auto for non-video images", () => {
    expect(
      resolveDisplayMediaSource({
        resolvedUrl: baseUrl,
        mediaType: "image",
        targetOffsetMs: 5_000,
        effectiveDurationMs: 15_000,
        fullDurationMs: 15_000,
      }),
    ).toEqual({ src: baseUrl, preload: "auto", shouldSkipLoad: false });
  });

  it("uses preload=auto for short full-play videos starting near 0 and strips pre-existing hash", () => {
    expect(
      resolveDisplayMediaSource({
        resolvedUrl: `${baseUrl}#old=1`,
        mediaType: "video",
        targetOffsetMs: 500,
        effectiveDurationMs: 45_000,
        fullDurationMs: 45_000,
      }),
    ).toEqual({ src: baseUrl, preload: "auto", shouldSkipLoad: false });
  });

  it("uses preload=metadata for long uncapped videos (>45s)", () => {
    expect(
      resolveDisplayMediaSource({
        resolvedUrl: baseUrl,
        mediaType: "video",
        targetOffsetMs: 0,
        effectiveDurationMs: 45_001,
        fullDurationMs: 45_001,
      }),
    ).toEqual({ src: baseUrl, preload: "metadata", shouldSkipLoad: false });
  });

  it("appends #t=start for late-join videos and strips existing fragments", () => {
    expect(
      resolveDisplayMediaSource({
        resolvedUrl: `${baseUrl}#t=1,2`,
        mediaType: "video",
        targetOffsetMs: 15_500,
        effectiveDurationMs: 40_000,
        fullDurationMs: 40_000,
      }),
    ).toEqual({
      src: `${baseUrl}#t=15.5`,
      preload: "metadata",
      shouldSkipLoad: false,
    });

    expect(
      resolveDisplayMediaSource({
        resolvedUrl: baseUrl,
        mediaType: "video",
        targetOffsetMs: 501,
        effectiveDurationMs: 10_000,
        fullDurationMs: 10_000,
      }),
    ).toEqual({
      src: `${baseUrl}#t=0.5`,
      preload: "metadata",
      shouldSkipLoad: false,
    });
  });

  it("appends #t=0,end for personal-capped videos and #t=start,end when combined", () => {
    expect(
      resolveDisplayMediaSource({
        resolvedUrl: baseUrl,
        mediaType: "video",
        targetOffsetMs: 0,
        effectiveDurationMs: 12_000,
        fullDurationMs: 60_000,
      }),
    ).toEqual({
      src: `${baseUrl}#t=0,12`,
      preload: "metadata",
      shouldSkipLoad: false,
    });

    expect(
      resolveDisplayMediaSource({
        resolvedUrl: `${baseUrl}#stale`,
        mediaType: "video",
        targetOffsetMs: 4_250,
        effectiveDurationMs: 12_000,
        fullDurationMs: 60_000,
      }),
    ).toEqual({
      src: `${baseUrl}#t=4.25,12`,
      preload: "metadata",
      shouldSkipLoad: false,
    });
  });
});

describe("LiveFramePlayer createImageBitmap lifecycle", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("decodes frames via createImageBitmap, uses alpha:false context, zeros canvas on destroy, and always closes bitmaps", async () => {
    const drawImage = vi.fn();
    const getContext = vi.fn(() => ({ drawImage }));
    const canvas = {
      width: 320,
      height: 180,
      getContext,
    } as unknown as HTMLCanvasElement;

    const bitmaps: Array<{ width: number; height: number; close: ReturnType<typeof vi.fn> }> = [];
    const resolvers: Array<(bm: ImageBitmap) => void> = [];
    const createImageBitmapMock = vi.fn(() => {
      const bm = { width: 426, height: 240, close: vi.fn() };
      bitmaps.push(bm);
      return new Promise<ImageBitmap>((resolve) => {
        resolvers.push(resolve);
      });
    });
    const createObjectURL = vi.fn(() => "blob:unused");
    const ImageCtor = vi.fn();

    vi.stubGlobal("createImageBitmap", createImageBitmapMock);
    vi.stubGlobal("URL", { createObjectURL, revokeObjectURL: vi.fn() });
    vi.stubGlobal("Image", ImageCtor);

    const onDimensions = vi.fn();
    const player = new LiveFramePlayer({ onDimensions });
    player.attach(canvas, { volume: 1, muted: true });
    expect(getContext).toHaveBeenCalledWith("2d", { alpha: false });

    const frame1 = bytesToBase64(wrapFramePacket(new Uint8Array([0xff, 0xd8, 0x01])));
    const frame2 = bytesToBase64(wrapFramePacket(new Uint8Array([0xff, 0xd8, 0x02])));
    const frame3 = bytesToBase64(wrapFramePacket(new Uint8Array([0xff, 0xd8, 0x03])));

    player.appendBase64Chunk(1, frame1);
    player.appendBase64Chunk(2, frame2);
    player.appendBase64Chunk(3, frame3);

    expect(createImageBitmapMock).toHaveBeenCalledTimes(1);
    expect(createObjectURL).not.toHaveBeenCalled();
    expect(ImageCtor).not.toHaveBeenCalled();

    // Resolve first frame -> draws, reports dimensions, closes bitmap, immediately decodes latest pending (frame3).
    resolvers[0](bitmaps[0] as unknown as ImageBitmap);
    await Promise.resolve();
    await Promise.resolve();

    expect(drawImage).toHaveBeenCalledTimes(1);
    expect(canvas.width).toBe(426);
    expect(canvas.height).toBe(240);
    expect(drawImage).toHaveBeenCalledWith(bitmaps[0], 0, 0, 426, 240);
    expect(bitmaps[0].close).toHaveBeenCalledTimes(1);
    expect(onDimensions).toHaveBeenCalledTimes(1);
    expect(onDimensions).toHaveBeenCalledWith(426, 240);
    expect(createImageBitmapMock).toHaveBeenCalledTimes(2);

    // Destroy while frame3 is still decoding; zeros canvas backing store and still closes bitmap.
    player.destroy();
    expect(canvas.width).toBe(0);
    expect(canvas.height).toBe(0);
    resolvers[1](bitmaps[1] as unknown as ImageBitmap);
    await Promise.resolve();
    await Promise.resolve();

    expect(drawImage).toHaveBeenCalledTimes(1);
    expect(bitmaps[1].close).toHaveBeenCalledTimes(1);
    expect(onDimensions).toHaveBeenCalledTimes(1);
  });

  it("disconnects and clears buffer on LiveFramePlayer AudioBufferSourceNodes on ended and destroy", () => {
    const sources: Array<{
      buffer: AudioBuffer | null;
      onended: (() => void) | null;
      connect: ReturnType<typeof vi.fn>;
      disconnect: ReturnType<typeof vi.fn>;
      start: ReturnType<typeof vi.fn>;
      stop: ReturnType<typeof vi.fn>;
    }> = [];
    const FakeAudioCtx = vi.fn(function FakeAudioCtxCtor() {
      return {
        state: "running",
        currentTime: 0,
        destination: {},
        resume: vi.fn(async () => undefined),
        close: vi.fn(async () => undefined),
        createGain: () => ({
          gain: { value: 1 },
          connect: vi.fn(),
          disconnect: vi.fn(),
        }),
        createBuffer: (_ch: number, len: number, sr: number) => {
          const data = new Float32Array(len);
          return { duration: len / sr, getChannelData: () => data };
        },
        createBufferSource: () => {
          const src = {
            buffer: null as AudioBuffer | null,
            onended: null as (() => void) | null,
            connect: vi.fn(),
            disconnect: vi.fn(),
            start: vi.fn(),
            stop: vi.fn(),
          };
          sources.push(src);
          return src;
        },
      };
    });
    vi.stubGlobal("window", { AudioContext: FakeAudioCtx });

    const canvas = {
      width: 320,
      height: 180,
      getContext: () => ({ drawImage: vi.fn() }),
    } as unknown as HTMLCanvasElement;
    const player = new LiveFramePlayer();
    player.attach(canvas, { volume: 1, muted: false });

    const audioPacket = new Uint8Array(5 + 8 * 2);
    audioPacket[0] = 0x02;
    new DataView(audioPacket.buffer).setUint32(1, 16_000, true);
    const b64 = bytesToBase64(audioPacket);

    player.appendBase64Chunk(1, b64);
    player.appendBase64Chunk(2, b64);
    expect(sources).toHaveLength(2);

    sources[0].onended?.();
    expect(sources[0].disconnect).toHaveBeenCalledTimes(1);
    expect(sources[0].buffer).toBeNull();
    expect(sources[0].onended).toBeNull();

    player.destroy();
    expect(sources[1].stop).toHaveBeenCalledTimes(1);
    expect(sources[1].disconnect).toHaveBeenCalledTimes(1);
    expect(sources[1].buffer).toBeNull();
    expect(sources[1].onended).toBeNull();
  });

  it("reuses a single fallback Image element when createImageBitmap is unavailable", () => {
    const drawImage = vi.fn();
    const canvas = {
      width: 320,
      height: 180,
      getContext: () => ({ drawImage }),
    } as unknown as HTMLCanvasElement;

    const instances: Array<{
      src: string;
      naturalWidth: number;
      naturalHeight: number;
      onload: (() => void) | null;
      onerror: (() => void) | null;
    }> = [];
    const FakeImage = vi.fn(function FakeImageCtor(this: Record<string, unknown>) {
      const img = {
        src: "",
        naturalWidth: 320,
        naturalHeight: 180,
        onload: null as (() => void) | null,
        onerror: null as (() => void) | null,
      };
      instances.push(img);
      return img;
    });
    const revokeObjectURL = vi.fn();
    let urlCounter = 0;
    const createObjectURL = vi.fn(() => `blob:frame-${++urlCounter}`);

    vi.stubGlobal("createImageBitmap", undefined);
    vi.stubGlobal("Image", FakeImage);
    vi.stubGlobal("URL", { createObjectURL, revokeObjectURL });

    const player = new LiveFramePlayer();
    player.attach(canvas, { volume: 1, muted: true });

    const frame = bytesToBase64(wrapFramePacket(new Uint8Array([0xff, 0xd8, 0xaa])));
    player.appendBase64Chunk(1, frame);
    expect(instances).toHaveLength(1);
    instances[0].onload?.();

    player.appendBase64Chunk(2, frame);
    expect(instances).toHaveLength(1);
    instances[0].onload?.();

    expect(drawImage).toHaveBeenCalledTimes(2);
    expect(revokeObjectURL).toHaveBeenCalledTimes(2);
    player.destroy();
    expect(instances[0].src).toBe("");
    expect(instances[0].onload).toBeNull();
  });
});

describe("LiveMsePlayer pending chunk cap and buffer trimming", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  function setupFakeMse() {
    let sourceOpenHandler: (() => void) | null = null;
    let sourceOpenOptions: unknown = undefined;
    let updateEndHandler: (() => void) | null = null;
    const appended: Uint8Array[] = [];
    const removed: Array<[number, number]> = [];
    const removeSourceBuffer = vi.fn();
    const removeMsEventListener = vi.fn();
    let bufferedStart = 0;
    let bufferedEnd = 0;

    const fakeSourceBuffer = {
      updating: false,
      buffered: {
        get length() {
          return bufferedEnd > bufferedStart ? 1 : 0;
        },
        start: () => bufferedStart,
        end: () => bufferedEnd,
      },
      addEventListener: vi.fn((name: string, fn: () => void) => {
        if (name === "updateend") updateEndHandler = fn;
      }),
      removeEventListener: vi.fn(),
      appendBuffer: vi.fn((chunk: BufferSource) => {
        appended.push(new Uint8Array(chunk as Uint8Array));
      }),
      remove: vi.fn((start: number, end: number) => {
        removed.push([start, end]);
      }),
    };

    class FakeMediaSource {
      static isTypeSupported = vi.fn(() => true);
      readyState: ReadyState = "open";
      addEventListener(name: string, fn: () => void, options?: unknown) {
        if (name === "sourceopen") {
          sourceOpenHandler = fn;
          sourceOpenOptions = options;
        }
      }
      removeEventListener = removeMsEventListener;
      addSourceBuffer() {
        return fakeSourceBuffer;
      }
      removeSourceBuffer = removeSourceBuffer;
      endOfStream() {
        this.readyState = "ended";
      }
    }

    vi.stubGlobal("MediaSource", FakeMediaSource);
    vi.stubGlobal("URL", {
      createObjectURL: vi.fn(() => "blob:mse-test"),
      revokeObjectURL: vi.fn(),
    });
    vi.stubGlobal("window", {
      setInterval: vi.fn(() => 1),
      clearInterval: vi.fn(),
    });

    const el = {
      src: "",
      volume: 1,
      muted: false,
      currentTime: 0,
      paused: true,
      play: vi.fn(async () => undefined),
      pause: vi.fn(),
      removeAttribute: vi.fn(),
      load: vi.fn(),
    } as unknown as HTMLMediaElement;

    return {
      el,
      fakeSourceBuffer,
      appended,
      removed,
      removeSourceBuffer,
      removeMsEventListener,
      getSourceOpenOptions: () => sourceOpenOptions,
      setBuffered(start: number, end: number) {
        bufferedStart = start;
        bufferedEnd = end;
      },
      triggerSourceOpen: () => sourceOpenHandler?.(),
      triggerUpdateEnd: () => updateEndHandler?.(),
    };
  }

  it("caps pendingChunks at 64 preserving chunk 0 while !playAttempted and dropping oldest after playAttempted", () => {
    const mse = setupFakeMse();
    const player = new LiveMsePlayer("video/webm;codecs=vp8,opus");
    player.attach(mse.el, { volume: 1, muted: false });
    expect(mse.getSourceOpenOptions()).toEqual({ once: true });

    // Before sourceopen (!playAttempted), push 70 distinct chunks (0..69).
    for (let i = 0; i < 70; i += 1) {
      player.appendBase64Chunk(i, bytesToBase64(new Uint8Array([i])));
    }

    mse.triggerSourceOpen();
    for (let i = 0; i < 64; i += 1) {
      mse.triggerUpdateEnd();
    }

    expect(mse.appended).toHaveLength(64);
    expect(mse.appended[0]?.[0]).toBe(0);
    expect(mse.appended[1]?.[0]).toBe(7);
    expect(mse.appended[63]?.[0]).toBe(69);

    // After playback has been attempted, overflow drops oldest chunk (index 0).
    mse.setBuffered(0, 1);
    mse.triggerUpdateEnd(); // marks playAttempted = true
    mse.fakeSourceBuffer.updating = true;
    for (let i = 100; i < 170; i += 1) {
      player.appendBase64Chunk(i, bytesToBase64(new Uint8Array([i])));
    }
    mse.appended.length = 0;
    mse.fakeSourceBuffer.updating = false;
    for (let i = 0; i < 64; i += 1) {
      mse.triggerUpdateEnd();
    }

    expect(mse.appended).toHaveLength(64);
    expect(mse.appended[0]?.[0]).toBe(106);
    expect(mse.appended[63]?.[0]).toBe(169);

    player.destroy();
    expect(mse.removeSourceBuffer).toHaveBeenCalledWith(mse.fakeSourceBuffer);
  });

  it("removes sourceopen listener if destroyed before sourceopen fires", () => {
    const mse = setupFakeMse();
    const player = new LiveMsePlayer("video/webm;codecs=vp8,opus");
    player.attach(mse.el, { volume: 1, muted: false });
    player.destroy();
    expect(mse.removeMsEventListener).toHaveBeenCalledWith(
      "sourceopen",
      expect.any(Function),
    );
  });

  it("trims buffer when > 8s normally (to currentTime - 2) and aggressively (to currentTime - 0.5) on QuotaExceededError", async () => {
    const mse = setupFakeMse();
    const player = new LiveMsePlayer("video/webm;codecs=vp8,opus");
    player.attach(mse.el, { volume: 1, muted: false });
    mse.triggerSourceOpen();

    // Normal trim triggers when end - start > 8 (no longer waits for 20s).
    mse.el.currentTime = 7;
    mse.setBuffered(0, 9);
    mse.triggerUpdateEnd();
    expect(mse.removed).toEqual([[0, 5]]);

    // Aggressive trim on QuotaExceededError trims to currentTime - 0.5.
    mse.removed.length = 0;
    mse.fakeSourceBuffer.appendBuffer.mockImplementationOnce(() => {
      throw new DOMException("quota", "QuotaExceededError");
    });
    mse.el.currentTime = 4;
    mse.setBuffered(0, 5);
    player.appendBase64Chunk(1, await blobToBase64(new Blob([new Uint8Array([1, 2, 3])])));
    expect(mse.removed).toEqual([[0, 3.5]]);

    player.destroy();
  });
});

describe("extractSpeechEnvelopeFromAudioBuffer & cache reuse", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("returns null for empty AudioBuffer and shares LRU cache with extractSpeechEnvelopeFromUrl", async () => {
    const emptyBuf = {
      numberOfChannels: 0,
      length: 0,
      sampleRate: 16_000,
      duration: 0,
      getChannelData: () => new Float32Array(0),
    } as unknown as AudioBuffer;
    expect(extractSpeechEnvelopeFromAudioBuffer(emptyBuf, 30, "empty-key")).toBeNull();

    const samples = new Float32Array(1600);
    for (let i = 0; i < samples.length; i += 1) {
      samples[i] = i < 800 ? Math.sin(i * 0.2) * 0.5 : 0;
    }
    const getChannelData = vi.fn(() => samples);
    const validBuf = {
      numberOfChannels: 1,
      length: samples.length,
      sampleRate: 16_000,
      duration: samples.length / 16_000,
      getChannelData,
    } as unknown as AudioBuffer;

    const cacheKey = "https://media.example.com/api/media/vox-cache-hit?token=1";
    const first = extractSpeechEnvelopeFromAudioBuffer(validBuf, 30, cacheKey);
    expect(first).not.toBeNull();
    expect(first!.frameMs).toBe(30);
    expect(first!.durationSec).toBeCloseTo(0.1, 5);
    expect(first!.frames.length).toBeGreaterThan(0);
    expect(first!.frames[0]).toBeGreaterThan(0);
    expect(getChannelData).toHaveBeenCalledTimes(1);

    // Calling again with the same cacheKey returns cached envelope without re-reading channels.
    const second = extractSpeechEnvelopeFromAudioBuffer(validBuf, 30, cacheKey);
    expect(second).toBe(first);
    expect(getChannelData).toHaveBeenCalledTimes(1);

    // extractSpeechEnvelopeFromUrl hits the same cache without fetching.
    const fetchMock = vi.fn();
    vi.stubGlobal("window", {});
    vi.stubGlobal("fetch", fetchMock);
    const fromUrl = await extractSpeechEnvelopeFromUrl(cacheKey, 30);
    expect(fromUrl).toBe(first);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("playBackgroundVoiceNote cleanup and 120s safety timeout", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  function setupDomAudio() {
    const created: Array<{
      src: string;
      volume: number;
      autoplay: boolean;
      style: { display: string };
      onended: (() => void) | null;
      onerror: (() => void) | null;
      play: ReturnType<typeof vi.fn>;
      pause: ReturnType<typeof vi.fn>;
      removeAttribute: ReturnType<typeof vi.fn>;
      load: ReturnType<typeof vi.fn>;
      remove: ReturnType<typeof vi.fn>;
    }> = [];

    vi.stubGlobal("document", {
      createElement: () => {
        const el = {
          src: "",
          volume: 1,
          autoplay: false,
          style: { display: "" },
          onended: null as (() => void) | null,
          onerror: null as (() => void) | null,
          play: vi.fn(async () => undefined),
          pause: vi.fn(),
          removeAttribute: vi.fn((name: string) => {
            if (name === "src") el.src = "";
          }),
          load: vi.fn(),
          remove: vi.fn(),
        };
        created.push(el);
        return el;
      },
      body: {
        appendChild: vi.fn(),
      },
    });
    return created;
  }

  it("calls load() on ended cleanup and clears the safety timeout idempotently", () => {
    vi.useFakeTimers();
    const created = setupDomAudio();

    playBackgroundVoiceNote({
      serverBaseUrl: "https://media.example.com",
      mediaUrl: "/api/media/v1",
      token: "tok",
      volume: 0.7,
      muted: false,
    });

    expect(created).toHaveLength(1);
    const el = created[0];
    el.onended?.();
    expect(el.pause).toHaveBeenCalledTimes(1);
    expect(el.removeAttribute).toHaveBeenCalledWith("src");
    expect(el.load).toHaveBeenCalledTimes(1);
    expect(el.remove).toHaveBeenCalledTimes(1);

    // Advancing past 120s must not clean up a second time.
    vi.advanceTimersByTime(125_000);
    expect(el.load).toHaveBeenCalledTimes(1);
  });

  it("cleans up stalled background audio elements after 120s safety timeout", () => {
    vi.useFakeTimers();
    const created = setupDomAudio();

    playBackgroundVoiceNote({
      serverBaseUrl: "https://media.example.com",
      mediaUrl: "/api/media/v-stalled",
      token: "tok",
      volume: 0.8,
      muted: false,
    });

    const el = created[0];
    vi.advanceTimersByTime(119_999);
    expect(el.load).not.toHaveBeenCalled();

    vi.advanceTimersByTime(1);
    expect(el.pause).toHaveBeenCalledTimes(1);
    expect(el.removeAttribute).toHaveBeenCalledWith("src");
    expect(el.load).toHaveBeenCalledTimes(1);
    expect(el.remove).toHaveBeenCalledTimes(1);
  });
});

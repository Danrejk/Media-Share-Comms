import { afterEach, describe, expect, it, vi } from "vitest";
import { resolveDisplayMediaSource } from "../src/components/MediaOverlayWindow";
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

  it("decodes frames via createImageBitmap, reports dimensions once, and always closes bitmaps", async () => {
    const drawImage = vi.fn();
    const canvas = {
      width: 320,
      height: 180,
      getContext: () => ({ drawImage }),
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
    expect(drawImage).toHaveBeenCalledWith(bitmaps[0], 0, 0, 320, 180);
    expect(bitmaps[0].close).toHaveBeenCalledTimes(1);
    expect(onDimensions).toHaveBeenCalledTimes(1);
    expect(onDimensions).toHaveBeenCalledWith(426, 240);
    expect(createImageBitmapMock).toHaveBeenCalledTimes(2);

    // Destroy while frame3 is still decoding; resolving it must still close the bitmap without drawing.
    player.destroy();
    resolvers[1](bitmaps[1] as unknown as ImageBitmap);
    await Promise.resolve();
    await Promise.resolve();

    expect(drawImage).toHaveBeenCalledTimes(1);
    expect(bitmaps[1].close).toHaveBeenCalledTimes(1);
    expect(onDimensions).toHaveBeenCalledTimes(1);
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
    let updateEndHandler: (() => void) | null = null;
    const appended: Uint8Array[] = [];
    const removed: Array<[number, number]> = [];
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
      addEventListener(name: string, fn: () => void) {
        if (name === "sourceopen") sourceOpenHandler = fn;
      }
      addSourceBuffer() {
        return fakeSourceBuffer;
      }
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

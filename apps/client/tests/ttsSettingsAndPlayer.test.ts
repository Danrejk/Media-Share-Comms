import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SoundEffectsEngine } from "../src/services/soundEffects";
import { loadTtsEnabled, saveTtsEnabled } from "../src/services/storage";
import { TtsAnnouncementPlayer } from "../src/services/ttsPlayer";

const radioDisposeSpy = vi.fn();
vi.mock("../src/utils/radioAudioFilter", () => ({
  createRadioFilterChain: () => ({
    input: {},
    output: {},
    setVolume: vi.fn(),
    setTone: vi.fn(),
    setNoiseActive: vi.fn(),
    dispose: radioDisposeSpy,
  }),
}));

function createMemoryStorage(): Storage {
  const store = new Map<string, string>();
  return {
    get length() {
      return store.size;
    },
    clear() {
      store.clear();
    },
    getItem(key: string) {
      return store.has(key) ? (store.get(key) ?? null) : null;
    },
    key(index: number) {
      return [...store.keys()][index] ?? null;
    },
    removeItem(key: string) {
      store.delete(key);
    },
    setItem(key: string, value: string) {
      store.set(key, value);
    },
  };
}

describe("TTS settings storage", () => {
  beforeEach(() => {
    const mockStorage = createMemoryStorage();
    vi.stubGlobal("window", { localStorage: mockStorage });
  });

  it("defaults TTS to enabled and persists toggling off and on", () => {
    expect(loadTtsEnabled()).toBe(true);
    saveTtsEnabled(false);
    expect(loadTtsEnabled()).toBe(false);
    saveTtsEnabled(true);
    expect(loadTtsEnabled()).toBe(true);
  });
});

describe("TtsAnnouncementPlayer", () => {
  it("fetches in parallel with SFX and plays immediately once SFX finishes, sequentially in FIFO order", async () => {
    const events: string[] = [];
    const fetcher = vi.fn(async (_url, _token, kind, username) => {
      events.push(`fetch:${kind}:${username}`);
      return new TextEncoder().encode(`${kind}:${username}`).buffer;
    });

    const playback = vi.fn(async (data: ArrayBuffer, volume: number) => {
      const label = new TextDecoder().decode(data);
      events.push(`play-start:${label}:${volume}`);
      await new Promise((resolve) => setTimeout(resolve, 10));
      events.push(`play-end:${label}`);
    });

    const player = new TtsAnnouncementPlayer({ fetcher, playback });
    player.setCredentials("http://localhost:3000", "token-123");
    player.setVolume(0.6);

    let resolveSfx!: () => void;
    const sfxPromise = new Promise<void>((resolve) => {
      resolveSfx = resolve;
    });

    player.enqueue("online", "Chaineek", sfxPromise);
    player.enqueue("ptt", "Chaineek");

    // Fetch starts immediately while SFX is still playing
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(events).toContain("fetch:online:Chaineek");
    expect(events.some((e) => e.startsWith("play-start:"))).toBe(false);

    // Finish SFX -> playback begins immediately and runs sequentially
    resolveSfx();
    await new Promise((resolve) => setTimeout(resolve, 50));

    expect(events).toEqual([
      "fetch:online:Chaineek",
      "fetch:ptt:Chaineek",
      "play-start:online:Chaineek:0.6",
      "play-end:online:Chaineek",
      "play-start:ptt:Chaineek:0.6",
      "play-end:ptt:Chaineek",
    ]);

    // Repeating same announcement uses client-side cache without re-fetching
    player.enqueue("online", "Chaineek");
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(playback).toHaveBeenCalledTimes(3);
  });

  it("cancels playback and clears queue when disabled or muted", async () => {
    const fetcher = vi.fn(async () => new Uint8Array([1, 2, 3]).buffer);
    let cancelled = false;
    const playback = vi.fn(
      (_data: ArrayBuffer, _volume: number, registerCancel: (c: () => void) => void) =>
        new Promise<void>((resolve) => {
          registerCancel(() => {
            cancelled = true;
            resolve();
          });
        }),
    );

    const player = new TtsAnnouncementPlayer({ fetcher, playback });
    player.setCredentials("http://localhost:3000", "token-123");
    player.setVolume(0.8);

    player.enqueue("online", "Chaineek");
    player.enqueue("offline", "Chaineek");
    await new Promise((resolve) => setTimeout(resolve, 10));

    player.setEnabled(false);
    expect(cancelled).toBe(true);

    // New announcements while disabled are ignored
    player.enqueue("ptt", "Chaineek");
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(playback).toHaveBeenCalledTimes(1);
  });

  it("preloads system_offline and plays it via playShutdownAndWait even after token is cleared", async () => {
    const played: string[] = [];
    const fetcher = vi.fn(async (_url, _token, kind) => {
      return new TextEncoder().encode(kind).buffer;
    });
    const playback = vi.fn(async (data: ArrayBuffer) => {
      played.push(new TextDecoder().decode(data));
      await new Promise((resolve) => setTimeout(resolve, 5));
    });

    const player = new TtsAnnouncementPlayer({ fetcher, playback });
    player.setCredentials("http://localhost:3000", "token-123");
    player.preload("system_offline");
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(fetcher).toHaveBeenCalledTimes(1);

    // Simulate logout clearing token while shutdown plays from cache
    const shutdownPromise = player.playShutdownAndWait();
    player.setCredentials("http://localhost:3000", null);
    await shutdownPromise;

    expect(played).toEqual(["system_offline"]);
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it("evicts least-recently-used TTS buffers once cache byte budget is exceeded", async () => {
    const fetcher = vi.fn(async (_url, _token, _kind, username) => {
      // 2.5 MB per entry -> cache budget (4 MB) fits at most 1 entry at a time.
      const bytes = new Uint8Array(Math.floor(2.5 * 1024 * 1024));
      bytes[0] = (username ?? "").length;
      return bytes.buffer;
    });
    const playback = vi.fn(async () => {});

    const player = new TtsAnnouncementPlayer({ fetcher, playback });
    player.setCredentials("http://localhost:3000", "token-123");
    player.setVolume(0.8);

    player.enqueue("online", "Alice");
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(fetcher).toHaveBeenCalledTimes(1);

    // Fits within budget -> cache hit
    player.enqueue("online", "Alice");
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(fetcher).toHaveBeenCalledTimes(1);

    // Pushing a second 2.5 MB buffer evicts Alice
    player.enqueue("online", "Bob");
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(fetcher).toHaveBeenCalledTimes(2);

    // Re-playing Alice must refetch because she was evicted
    player.enqueue("online", "Alice");
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(fetcher).toHaveBeenCalledTimes(3);
  });
});

describe("Audio node/element cleanup & ephemeral SFX eviction", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    radioDisposeSpy.mockClear();
  });

  it("evicts ephemeral call buffers on setSfxVolume(0) and muted playBuffer short-circuit", async () => {
    let fetchCount = 0;
    const sources: Array<{
      buffer: unknown;
      onended: (() => void) | null;
      connect: ReturnType<typeof vi.fn>;
      disconnect: ReturnType<typeof vi.fn>;
      start: ReturnType<typeof vi.fn>;
    }> = [];
    const gains: Array<{
      gain: { value: number };
      connect: ReturnType<typeof vi.fn>;
      disconnect: ReturnType<typeof vi.fn>;
    }> = [];

    class FakeAudioContext {
      state = "running";
      destination = {};
      resume = vi.fn(async () => undefined);
      decodeAudioData = vi.fn(async (buf: ArrayBuffer) => ({
        duration: 1.0,
        byteLength: buf.byteLength,
      }));
      createBufferSource() {
        const src = {
          buffer: null as unknown,
          onended: null as (() => void) | null,
          connect: vi.fn(),
          disconnect: vi.fn(),
          start: vi.fn(),
        };
        sources.push(src);
        return src;
      }
      createGain() {
        const gain = {
          gain: { value: 1 },
          connect: vi.fn(),
          disconnect: vi.fn(),
        };
        gains.push(gain);
        return gain;
      }
    }

    vi.stubGlobal("window", {
      AudioContext: FakeAudioContext,
      localStorage: createMemoryStorage(),
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        if (url.includes("fnaf-1") || url.includes("call")) {
          fetchCount += 1;
        }
        return {
          ok: true,
          arrayBuffer: async () => new ArrayBuffer(16),
        };
      }),
    );

    const engine = new SoundEffectsEngine();
    engine.setSfxVolume(0.8);
    const playPromise = engine.playCall(1);

    await vi.waitFor(() => {
      expect(sources.length).toBe(1);
    });
    const cache = (
      engine as unknown as { bufferCache: Map<string, AudioBuffer> }
    ).bufferCache;
    expect(cache.has("call1")).toBe(true);

    // Muting while cached evicts ephemeral call1 buffer immediately
    engine.setSfxVolume(0);
    expect(cache.has("call1")).toBe(false);

    // Completing playback disconnects source/gain and clears buffer/onended
    sources[0]!.onended?.();
    await playPromise;
    expect(sources[0]!.onended).toBeNull();
    expect(sources[0]!.disconnect).toHaveBeenCalledTimes(1);
    expect(sources[0]!.buffer).toBeNull();
    expect(gains[0]!.disconnect).toHaveBeenCalledTimes(1);

    // Direct muted playBuffer short-circuit with evictId also clears bufferCache
    const dummyCtx = new FakeAudioContext() as unknown as AudioContext;
    cache.set("call2", { duration: 1.0 } as AudioBuffer);
    await (
      engine as unknown as {
        playBuffer: (
          ctx: AudioContext,
          buffer: AudioBuffer,
          gainScale: number,
          volumeOverride?: number,
          evictId?: string,
        ) => Promise<void>;
      }
    ).playBuffer(dummyCtx, { duration: 1.0 } as AudioBuffer, 1, undefined, "call2");
    expect(cache.has("call2")).toBe(false);

    // Replaying call1 after unmuting refetches because it was evicted
    engine.setSfxVolume(0.8);
    const replayPromise = engine.playCall(1);
    await vi.waitFor(() => {
      expect(sources.length).toBe(2);
    });
    expect(fetchCount).toBe(2);
    sources[1]!.onended?.();
    await replayPromise;
  });

  it("cleans up SoundEffectsEngine HTMLAudio element in done()", async () => {
    const instances: Array<{
      onended: (() => void) | null;
      onerror: (() => void) | null;
      pause: ReturnType<typeof vi.fn>;
      removeAttribute: ReturnType<typeof vi.fn>;
      load: ReturnType<typeof vi.fn>;
    }> = [];

    class FakeAudio {
      src: string;
      volume = 1;
      onended: (() => void) | null = null;
      onerror: (() => void) | null = null;
      pause = vi.fn();
      removeAttribute = vi.fn();
      load = vi.fn();
      constructor(src: string) {
        this.src = src;
        instances.push(this);
      }
      play() {
        return Promise.resolve();
      }
    }

    vi.stubGlobal("window", { localStorage: createMemoryStorage() });
    vi.stubGlobal("Audio", FakeAudio);

    const engine = new SoundEffectsEngine();
    engine.setSfxVolume(0.7);
    const promise = engine.playUserOnline();
    expect(instances).toHaveLength(1);

    instances[0]!.onended?.();
    await promise;
    expect(instances[0]!.onended).toBeNull();
    expect(instances[0]!.onerror).toBeNull();
    expect(instances[0]!.pause).toHaveBeenCalledTimes(1);
    expect(instances[0]!.removeAttribute).toHaveBeenCalledWith("src");
    expect(instances[0]!.load).toHaveBeenCalledTimes(1);
  });

  it("cleans up TtsAnnouncementPlayer Web Audio source node on onended and stopAll()", async () => {
    const sources: Array<{
      buffer: unknown;
      onended: (() => void) | null;
      connect: ReturnType<typeof vi.fn>;
      disconnect: ReturnType<typeof vi.fn>;
      start: ReturnType<typeof vi.fn>;
      stop: ReturnType<typeof vi.fn>;
    }> = [];

    class FakeAudioContext {
      state = "running";
      destination = {};
      resume = vi.fn(async () => undefined);
      decodeAudioData = vi.fn(async () => ({ duration: 1.0 }));
      createBufferSource() {
        const src = {
          buffer: null as unknown,
          onended: null as (() => void) | null,
          connect: vi.fn(),
          disconnect: vi.fn(),
          start: vi.fn(),
          stop: vi.fn(),
        };
        sources.push(src);
        return src;
      }
    }

    vi.stubGlobal("window", {
      AudioContext: FakeAudioContext,
      localStorage: createMemoryStorage(),
    });

    const fetcher = vi.fn(async () => new Uint8Array([1, 2, 3, 4]).buffer);
    const player = new TtsAnnouncementPlayer({ fetcher });
    player.setCredentials("http://localhost:3000", "token-123");
    player.setVolume(0.8);

    // 1. Normal completion via onended
    player.enqueue("online", "Alice");
    await vi.waitFor(() => {
      expect(sources.length).toBe(1);
    });
    sources[0]!.onended?.();
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(sources[0]!.onended).toBeNull();
    expect(sources[0]!.disconnect).toHaveBeenCalledTimes(1);
    expect(sources[0]!.buffer).toBeNull();
    expect(radioDisposeSpy).toHaveBeenCalledTimes(1);

    // 2. Cancellation via stopAll()
    player.enqueue("online", "Bob");
    await vi.waitFor(() => {
      expect(sources.length).toBe(2);
    });
    player.stopAll();
    expect(sources[1]!.stop).toHaveBeenCalledTimes(1);
    expect(sources[1]!.onended).toBeNull();
    expect(sources[1]!.disconnect).toHaveBeenCalledTimes(1);
    expect(sources[1]!.buffer).toBeNull();
    expect(radioDisposeSpy).toHaveBeenCalledTimes(2);
  });

  it("cleans up TtsAnnouncementPlayer HTMLAudio element on onended and stopAll()", async () => {
    const instances: Array<{
      onended: (() => void) | null;
      onerror: (() => void) | null;
      pause: ReturnType<typeof vi.fn>;
      removeAttribute: ReturnType<typeof vi.fn>;
      load: ReturnType<typeof vi.fn>;
      currentTime: number;
    }> = [];

    class FakeAudio {
      src: string;
      volume = 1;
      currentTime = 0;
      onended: (() => void) | null = null;
      onerror: (() => void) | null = null;
      pause = vi.fn();
      removeAttribute = vi.fn();
      load = vi.fn();
      constructor(src: string) {
        this.src = src;
        instances.push(this);
      }
      play() {
        return Promise.resolve();
      }
    }

    vi.stubGlobal("window", { localStorage: createMemoryStorage() });
    vi.stubGlobal("Audio", FakeAudio);
    vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:tts-test");
    vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});

    const fetcher = vi.fn(async () => new Uint8Array([1, 2, 3, 4]).buffer);
    const player = new TtsAnnouncementPlayer({ fetcher });
    player.setCredentials("http://localhost:3000", "token-123");
    player.setVolume(0.8);

    // 1. Normal completion via onended
    player.enqueue("online", "Alice");
    await vi.waitFor(() => {
      expect(instances.length).toBe(1);
    });
    instances[0]!.onended?.();
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(instances[0]!.onended).toBeNull();
    expect(instances[0]!.onerror).toBeNull();
    expect(instances[0]!.pause).toHaveBeenCalledTimes(1);
    expect(instances[0]!.removeAttribute).toHaveBeenCalledWith("src");
    expect(instances[0]!.load).toHaveBeenCalledTimes(1);

    // 2. Cancellation via stopAll()
    player.enqueue("online", "Bob");
    await vi.waitFor(() => {
      expect(instances.length).toBe(2);
    });
    player.stopAll();
    expect(instances[1]!.onended).toBeNull();
    expect(instances[1]!.onerror).toBeNull();
    expect(instances[1]!.pause).toHaveBeenCalled();
    expect(instances[1]!.removeAttribute).toHaveBeenCalledWith("src");
    expect(instances[1]!.load).toHaveBeenCalledTimes(1);
  });
});

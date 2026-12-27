import type { TtsAnnouncementKind } from "@media-share/shared";
import { createRadioFilterChain } from "../utils/radioAudioFilter";
import { apiClient } from "./apiClient";
import { loadAudioTone, loadDefaultAudioOutputId } from "./storage";

const MAX_CACHE_ENTRIES = 32;
const MAX_CACHE_BYTES = 4 * 1024 * 1024;
const MAX_QUEUE_LENGTH = 4;

export type TtsAudioFetcher = (
  serverUrl: string,
  token: string,
  kind: TtsAnnouncementKind,
  username?: string,
) => Promise<ArrayBuffer>;

export type TtsAudioPlaybackFn = (
  audioData: ArrayBuffer,
  volume: number,
  onCancelRegister: (cancel: () => void) => void,
) => Promise<void>;

interface QueuedAnnouncement {
  kind: TtsAnnouncementKind;
  username?: string;
  waitForSfx: Promise<void>;
  audioPromise: Promise<ArrayBuffer | null>;
}

function clamp01(value: number): number {
  if (!Number.isFinite(value)) {
    return 0;
  }
  return Math.max(0, Math.min(1, value));
}

export class TtsAnnouncementPlayer {
  private enabled = true;
  private volume = 0.75;
  private serverUrl = "";
  private token: string | null = null;
  private ctx: AudioContext | null = null;
  private readonly rawCache = new Map<string, ArrayBuffer>();
  private cachedBytes = 0;
  private readonly inFlightFetches = new Map<
    string,
    Promise<ArrayBuffer | null>
  >();
  private readonly queue: QueuedAnnouncement[] = [];
  private processing = false;
  private generation = 0;
  private shuttingDownPlayback = false;
  private cancelCurrentPlayback: (() => void) | null = null;

  private readonly fetcher: TtsAudioFetcher;
  private readonly customPlayback: TtsAudioPlaybackFn | null;

  constructor(options?: {
    fetcher?: TtsAudioFetcher;
    playback?: TtsAudioPlaybackFn;
  }) {
    this.fetcher =
      options?.fetcher ??
      ((serverUrl, token, kind, username) =>
        apiClient.fetchTtsAnnouncement(serverUrl, token, kind, username));
    this.customPlayback = options?.playback ?? null;
  }

  setEnabled(enabled: boolean): void {
    this.enabled = enabled;
    if (!enabled) {
      this.stopAll();
    }
  }

  isEnabled(): boolean {
    return this.enabled;
  }

  setVolume(volume: number): void {
    this.volume = Number.isFinite(volume) ? clamp01(volume) : 0.75;
    if (this.volume <= 0.001) {
      this.stopAll();
    }
  }

  getVolume(): number {
    return this.volume;
  }

  setCredentials(serverUrl: string, token: string | null): void {
    const serverChanged = this.serverUrl !== serverUrl;
    this.serverUrl = serverUrl;
    this.token = token;
    if (serverChanged) {
      this.rawCache.clear();
      this.cachedBytes = 0;
      this.inFlightFetches.clear();
    }
    if (!token && !this.shuttingDownPlayback) {
      this.stopAll();
    }
  }

  /**
   * Silently preloads a TTS announcement into the client cache without playing it
   * (used to keep "Shutting down" ready in RAM with 0ms latency on logout/exit).
   */
  preload(kind: TtsAnnouncementKind, username?: string): void {
    if (!this.serverUrl || !this.token) {
      return;
    }
    void this.loadAudio(kind, username);
  }

  /**
   * Plays the "Shutting down" system announcement immediately (interrupting any
   * queued items) and resolves once it finishes or after `maxWaitMs`.
   */
  async playShutdownAndWait(maxWaitMs = 2500): Promise<void> {
    if (!this.enabled || this.volume <= 0.001) {
      return;
    }
    const key = this.cacheKey("system_offline");
    const cached = this.rawCache.get(key) ?? null;
    if (!cached && (!this.serverUrl || !this.token)) {
      return;
    }

    this.shuttingDownPlayback = true;
    this.stopAll();
    const currentGen = this.generation;

    let timer: ReturnType<typeof setTimeout> | null = null;
    const timeoutPromise = new Promise<void>((resolve) => {
      timer = globalThis.setTimeout(resolve, maxWaitMs);
    });

    const playTask = (async () => {
      const audioData = cached ?? (await this.loadAudio("system_offline"));
      if (
        !audioData ||
        !this.enabled ||
        this.volume <= 0.001 ||
        currentGen !== this.generation
      ) {
        return;
      }
      await this.playAudioData(audioData, currentGen);
    })();

    try {
      await Promise.race([playTask, timeoutPromise]);
    } finally {
      if (timer !== null) {
        globalThis.clearTimeout(timer);
      }
      this.shuttingDownPlayback = false;
    }
  }

  stopAll(): void {
    this.generation += 1;
    this.queue.length = 0;
    if (this.cancelCurrentPlayback) {
      try {
        this.cancelCurrentPlayback();
      } catch {
        // Ignore playback stop errors.
      }
      this.cancelCurrentPlayback = null;
    }
  }

  /**
   * Enqueues a JennyNeural TTS announcement. Starts fetching audio immediately
   * in parallel with `waitForSfx`, then begins playback the instant `waitForSfx`
   * resolves so TTS plays seamlessly right after the SFX cue.
   */
  enqueue(
    kind: TtsAnnouncementKind,
    username?: string,
    waitForSfx: Promise<void> = Promise.resolve(),
  ): void {
    const isSystemKind =
      kind === "system_online" || kind === "system_offline";
    if (
      !this.enabled ||
      this.volume <= 0.001 ||
      !this.serverUrl ||
      !this.token ||
      (!isSystemKind && (!username || !username.trim()))
    ) {
      return;
    }

    const audioPromise = this.loadAudio(kind, username);

    if (this.queue.length >= MAX_QUEUE_LENGTH) {
      const nonPttIndex = this.queue.findIndex((item) => item.kind !== "ptt");
      if (nonPttIndex >= 0) {
        this.queue.splice(nonPttIndex, 1);
      } else {
        this.queue.shift();
      }
    }

    this.queue.push({
      kind,
      username,
      waitForSfx: waitForSfx.catch(() => {}),
      audioPromise,
    });

    if (!this.processing) {
      void this.processQueue();
    }
  }

  private cacheKey(kind: TtsAnnouncementKind, username?: string): string {
    const scope =
      kind === "system_online" || kind === "system_offline"
        ? "__system__"
        : (username ?? "").toLowerCase();
    return `${kind}:${scope}`;
  }

  private evictOldestCacheEntry(): void {
    const oldestKey = this.rawCache.keys().next().value;
    if (oldestKey === undefined) {
      return;
    }
    const oldestData = this.rawCache.get(oldestKey);
    this.rawCache.delete(oldestKey);
    if (oldestData) {
      this.cachedBytes = Math.max(0, this.cachedBytes - oldestData.byteLength);
    }
  }

  private rememberCache(key: string, data: ArrayBuffer): void {
    if (data.byteLength > MAX_CACHE_BYTES) {
      return;
    }
    const existing = this.rawCache.get(key);
    if (existing) {
      this.rawCache.delete(key);
      this.cachedBytes = Math.max(0, this.cachedBytes - existing.byteLength);
    }
    while (
      this.rawCache.size > 0 &&
      (this.rawCache.size >= MAX_CACHE_ENTRIES ||
        this.cachedBytes + data.byteLength > MAX_CACHE_BYTES)
    ) {
      this.evictOldestCacheEntry();
    }
    this.rawCache.set(key, data);
    this.cachedBytes += data.byteLength;
  }

  private loadAudio(
    kind: TtsAnnouncementKind,
    username?: string,
  ): Promise<ArrayBuffer | null> {
    const key = this.cacheKey(kind, username);
    const cached = this.rawCache.get(key);
    if (cached) {
      // Refresh LRU position on hit.
      this.rawCache.delete(key);
      this.rawCache.set(key, cached);
      return Promise.resolve(cached);
    }

    const existing = this.inFlightFetches.get(key);
    if (existing) {
      return existing;
    }

    const serverUrl = this.serverUrl;
    const token = this.token;
    if (!serverUrl || !token) {
      return Promise.resolve(null);
    }

    const fetchPromise = this.fetcher(serverUrl, token, kind, username)
      .then((buffer) => {
        if (buffer.byteLength > 0) {
          this.rememberCache(key, buffer);
          return buffer;
        }
        return null;
      })
      .catch((err: unknown) => {
        console.warn("[ttsPlayer] Failed to fetch TTS announcement:", {
          kind,
          username,
          error: err,
        });
        return null;
      })
      .finally(() => {
        this.inFlightFetches.delete(key);
      });

    this.inFlightFetches.set(key, fetchPromise);
    return fetchPromise;
  }

  private async processQueue(): Promise<void> {
    if (this.processing) {
      return;
    }
    this.processing = true;
    try {
      while (this.queue.length > 0) {
        const currentGen = this.generation;
        const item = this.queue.shift();
        if (!item) {
          continue;
        }
        if (!this.enabled || this.volume <= 0.001) {
          this.queue.length = 0;
          break;
        }

        const [audioData] = await Promise.all([
          item.audioPromise,
          item.waitForSfx,
        ]);

        if (
          !audioData ||
          !this.enabled ||
          this.volume <= 0.001 ||
          currentGen !== this.generation
        ) {
          continue;
        }

        await this.playAudioData(audioData, currentGen);
      }
    } finally {
      this.processing = false;
      this.cancelCurrentPlayback = null;
      if (this.queue.length > 0 && this.enabled && this.volume > 0.001) {
        void this.processQueue();
      }
    }
  }

  private async playAudioData(
    audioData: ArrayBuffer,
    generation: number,
  ): Promise<void> {
    if (this.customPlayback) {
      try {
        await this.customPlayback(audioData, this.volume, (cancel) => {
          this.cancelCurrentPlayback = cancel;
        });
      } catch (err: unknown) {
        console.warn("[ttsPlayer] Custom playback failed:", err);
      } finally {
        this.cancelCurrentPlayback = null;
      }
      return;
    }

    const ctx = this.getAudioContext();
    if (ctx) {
      const played = await this.playWithWebAudio(ctx, audioData, generation);
      if (played) {
        return;
      }
    }

    if (generation !== this.generation || !this.enabled) {
      return;
    }
    await this.playWithHtmlAudio(audioData);
  }

  private getAudioContext(): AudioContext | null {
    if (typeof window === "undefined") {
      return null;
    }
    const AudioCtx = window.AudioContext;
    if (!AudioCtx) {
      return null;
    }
    try {
      if (!this.ctx) {
        this.ctx = new AudioCtx();
      }
      if (this.ctx.state === "suspended") {
        void this.ctx.resume().catch((err: unknown) => {
          console.warn("[ttsPlayer] AudioContext resume failed:", err);
        });
      }
      const sinkId = loadDefaultAudioOutputId();
      const ctxWithSink = this.ctx as AudioContext & { setSinkId?: (id: string) => Promise<void> };
      if (sinkId && typeof ctxWithSink.setSinkId === "function") {
        void ctxWithSink.setSinkId(sinkId).catch((err: unknown) => {
          console.warn("[ttsPlayer] AudioContext setSinkId failed:", err);
        });
      }
      return this.ctx;
    } catch (err: unknown) {
      console.warn("[ttsPlayer] Failed to create AudioContext:", err);
      return null;
    }
  }

  private async playWithWebAudio(
    ctx: AudioContext,
    audioData: ArrayBuffer,
    generation: number,
  ): Promise<boolean> {
    try {
      // Slice creates a detached-safe copy because decodeAudioData detaches its input.
      const decoded = await ctx.decodeAudioData(audioData.slice(0));
      if (
        generation !== this.generation ||
        !this.enabled ||
        this.volume <= 0.001
      ) {
        return true;
      }
      await new Promise<void>((resolve) => {
        let settled = false;
        let source: AudioBufferSourceNode | null = null;
        let radioChain: ReturnType<typeof createRadioFilterChain> | null = null;
        let timer: ReturnType<typeof setTimeout> | null = null;
        const done = () => {
          if (!settled) {
            settled = true;
            if (timer !== null) {
              globalThis.clearTimeout(timer);
              timer = null;
            }
            if (source) {
              try {
                source.onended = null;
                source.disconnect();
              } catch {
                // Ignore disconnect errors.
              }
              try {
                source.buffer = null;
              } catch {
                // Ignore buffer clear errors.
              }
              source = null;
            }
            if (radioChain) {
              radioChain.dispose();
              radioChain = null;
            }
            this.cancelCurrentPlayback = null;
            resolve();
          }
        };
        try {
          source = ctx.createBufferSource();
          radioChain = createRadioFilterChain(
            ctx,
            { volume: clamp01(this.volume), muted: false, tone: loadAudioTone() },
            { enableCarrierNoise: true, destination: ctx.destination },
          );
          radioChain.setNoiseActive(true);
          source.buffer = decoded;
          source.connect(radioChain.input);

          const fallbackMs = Math.max(
            500,
            Math.min(15_000, Math.ceil((decoded.duration || 3) * 1000) + 300),
          );
          timer = globalThis.setTimeout(done, fallbackMs);

          this.cancelCurrentPlayback = () => {
            if (timer !== null) {
              globalThis.clearTimeout(timer);
              timer = null;
            }
            if (source) {
              try {
                source.onended = null;
                source.stop();
              } catch {
                // Ignore already-stopped source.
              }
            }
            done();
          };

          source.onended = () => {
            done();
          };
          source.start(0);
        } catch (err: unknown) {
          console.warn("[ttsPlayer] Web Audio source playback failed:", err);
          done();
        }
      });
      return true;
    } catch (err: unknown) {
      console.warn("[ttsPlayer] Web Audio decode/playback failed, falling back:", err);
      return false;
    }
  }

  private async playWithHtmlAudio(audioData: ArrayBuffer): Promise<void> {
    if (
      typeof Audio === "undefined" ||
      typeof URL === "undefined" ||
      typeof Blob === "undefined"
    ) {
      return;
    }

    const blobUrl = URL.createObjectURL(
      new Blob([audioData], { type: "audio/mpeg" }),
    );
    await new Promise<void>((resolve) => {
      let settled = false;
      let audio: HTMLAudioElement | null = null;
      let timer: ReturnType<typeof setTimeout> | null = null;
      const done = () => {
        if (!settled) {
          settled = true;
          if (timer !== null) {
            globalThis.clearTimeout(timer);
            timer = null;
          }
          if (audio) {
            try {
              audio.onended = null;
              audio.onerror = null;
              audio.pause();
              audio.removeAttribute("src");
              audio.load();
            } catch {
              // Ignore cleanup errors.
            }
            audio = null;
          }
          this.cancelCurrentPlayback = null;
          URL.revokeObjectURL(blobUrl);
          resolve();
        }
      };
      try {
        audio = new Audio(blobUrl);
        const sinkId = loadDefaultAudioOutputId();
        const audioWithSink = audio as HTMLAudioElement & { setSinkId?: (id: string) => Promise<void> };
        if (sinkId && typeof audioWithSink.setSinkId === "function") {
          void audioWithSink.setSinkId(sinkId).catch((err: unknown) => {
            console.warn("[ttsPlayer] HTMLAudio setSinkId failed:", err);
          });
        }
        audio.volume = clamp01(this.volume);
        timer = globalThis.setTimeout(done, 15_000);
        const finish = () => {
          done();
        };
        this.cancelCurrentPlayback = () => {
          if (timer !== null) {
            globalThis.clearTimeout(timer);
            timer = null;
          }
          if (audio) {
            try {
              audio.pause();
              audio.currentTime = 0;
            } catch {
              // Ignore pause errors.
            }
          }
          done();
        };
        audio.onended = finish;
        audio.onerror = () => {
          console.warn("[ttsPlayer] HTMLAudio element error during playback");
          finish();
        };
        void audio.play().catch((err: unknown) => {
          console.warn("[ttsPlayer] HTMLAudio play() failed:", err);
          finish();
        });
      } catch (err: unknown) {
        console.warn("[ttsPlayer] HTMLAudio setup failed:", err);
        done();
      }
    });
  }
}

export const ttsPlayer = new TtsAnnouncementPlayer();

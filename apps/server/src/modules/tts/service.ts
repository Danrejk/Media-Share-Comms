import { createHash } from "node:crypto";
import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import type { TtsAnnouncementKind } from "@media-share/shared";
import { MsEdgeTTS, OUTPUT_FORMAT } from "msedge-tts";

export const TTS_VOICE = "en-US-JennyNeural";
export const TTS_SYNTHESIS_TIMEOUT_MS = 8_000;
export const TTS_MAX_RETRIES = 1;
export const TTS_RETRY_DELAY_MS = 250;
const MAX_MEMORY_CACHE_ENTRIES = 128;
export const MAX_MEMORY_CACHE_BYTES = 4 * 1024 * 1024;

export interface TtsLoggerLike {
  warn(obj: unknown, msg?: string): void;
}

export type TtsSynthesizer = (text: string, voice: string) => Promise<Buffer>;

export interface EdgeTtsSynthesisOptions {
  maxRetries?: number;
  retryDelayMs?: number;
  logger?: TtsLoggerLike;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
}

async function synthesizeOnceWithEdgeTts(
  text: string,
  voice: string,
  timeoutMs: number,
): Promise<Buffer> {
  const tts = new MsEdgeTTS();
  let timer: NodeJS.Timeout | null = null;

  const synthesisPromise = (async (): Promise<Buffer> => {
    await tts.setMetadata(voice, OUTPUT_FORMAT.AUDIO_24KHZ_96KBITRATE_MONO_MP3);
    const { audioStream } = tts.toStream(text);
    const chunks: Buffer[] = [];
    for await (const chunk of audioStream) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    const audio = Buffer.concat(chunks);
    if (audio.length === 0) {
      throw new Error("Edge TTS returned empty audio buffer");
    }
    return audio;
  })();

  const timeoutPromise = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      reject(new Error(`Edge TTS synthesis timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    timer.unref();
  });

  try {
    return await Promise.race([synthesisPromise, timeoutPromise]);
  } finally {
    if (timer !== null) {
      clearTimeout(timer);
    }
    try {
      tts.close();
    } catch {
      // Ignore socket close errors after timeout/failure.
    }
  }
}

export function formatSpokenUsername(username: string): string {
  const normalized = username
    .replace(/[_-]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return normalized.length > 0 ? normalized : username;
}

export function buildAnnouncementText(
  kind: TtsAnnouncementKind,
  username?: string,
): string {
  switch (kind) {
    case "system_online":
      return "System online";
    case "system_offline":
      return "Shutting down";
    case "online":
      return `${formatSpokenUsername(username ?? "")} online`;
    case "offline":
      return `${formatSpokenUsername(username ?? "")} offline`;
    case "ptt":
      return `${formatSpokenUsername(username ?? "")} has requested your attention. Agent - remain concentrated`;
  }
}

export async function synthesizeWithEdgeTts(
  text: string,
  voice: string = TTS_VOICE,
  timeoutMs: number = TTS_SYNTHESIS_TIMEOUT_MS,
  options?: EdgeTtsSynthesisOptions,
): Promise<Buffer> {
  const maxRetries = Math.max(0, options?.maxRetries ?? TTS_MAX_RETRIES);
  const retryDelayMs = Math.max(0, options?.retryDelayMs ?? TTS_RETRY_DELAY_MS);
  let lastError: unknown;

  for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
    try {
      return await synthesizeOnceWithEdgeTts(text, voice, timeoutMs);
    } catch (err) {
      lastError = err;
      if (attempt < maxRetries) {
        options?.logger?.warn(
          { err, voice, attempt: attempt + 1, maxAttempts: maxRetries + 1 },
          "Edge TTS synthesis attempt failed; retrying once",
        );
        if (retryDelayMs > 0) {
          await delay(retryDelayMs);
        }
      } else {
        options?.logger?.warn(
          { err, voice, attempt: attempt + 1, maxAttempts: maxRetries + 1 },
          "Edge TTS synthesis failed after retry",
        );
      }
    }
  }

  throw lastError;
}

export interface TtsServiceOptions {
  cacheDir: string;
  voice?: string;
  synthesizer?: TtsSynthesizer;
  maxMemoryEntries?: number;
  maxMemoryBytes?: number;
  logger?: TtsLoggerLike;
}

export interface TtsService {
  getAnnouncementAudio(
    kind: TtsAnnouncementKind,
    username?: string,
  ): Promise<Buffer>;
}

export function createTtsService(options: TtsServiceOptions): TtsService {
  const voice = options.voice ?? TTS_VOICE;
  const synthesizer =
    options.synthesizer ??
    ((text: string, v: string) =>
      synthesizeWithEdgeTts(text, v, TTS_SYNTHESIS_TIMEOUT_MS, {
        logger: options.logger,
      }));
  const maxMemoryEntries = options.maxMemoryEntries ?? MAX_MEMORY_CACHE_ENTRIES;
  const maxMemoryBytes = options.maxMemoryBytes ?? MAX_MEMORY_CACHE_BYTES;
  const memoryCache = new Map<string, Buffer>();
  let memoryCacheBytes = 0;
  const inFlight = new Map<string, Promise<Buffer>>();
  let cacheDirReady = false;

  function cacheKey(kind: TtsAnnouncementKind, username?: string): string {
    const scope =
      kind === "system_online" || kind === "system_offline"
        ? "__system__"
        : (username ?? "").toLowerCase();
    return createHash("sha256")
      .update(`${voice}:${kind}:${scope}`)
      .digest("hex");
  }

  function deleteFromMemory(key: string): void {
    const existing = memoryCache.get(key);
    if (existing !== undefined) {
      memoryCacheBytes -= existing.byteLength;
      memoryCache.delete(key);
    }
  }

  function rememberInMemory(key: string, audio: Buffer): void {
    deleteFromMemory(key);

    if (
      maxMemoryEntries <= 0 ||
      maxMemoryBytes <= 0 ||
      audio.byteLength > maxMemoryBytes
    ) {
      return;
    }

    while (
      memoryCache.size > 0 &&
      (memoryCache.size >= maxMemoryEntries ||
        memoryCacheBytes + audio.byteLength > maxMemoryBytes)
    ) {
      const oldestKey = memoryCache.keys().next().value;
      if (oldestKey === undefined) {
        break;
      }
      deleteFromMemory(oldestKey);
    }

    memoryCache.set(key, audio);
    memoryCacheBytes += audio.byteLength;
  }

  async function ensureCacheDir(): Promise<void> {
    if (cacheDirReady) {
      return;
    }
    await mkdir(options.cacheDir, { recursive: true });
    cacheDirReady = true;
  }

  async function readDiskCache(key: string): Promise<Buffer | null> {
    const filePath = path.join(options.cacheDir, `${key}.mp3`);
    try {
      const data = await readFile(filePath);
      return data.length > 0 ? data : null;
    } catch {
      return null;
    }
  }

  async function writeDiskCache(key: string, audio: Buffer): Promise<void> {
    await ensureCacheDir();
    const targetPath = path.join(options.cacheDir, `${key}.mp3`);
    const tmpPath = `${targetPath}.${process.pid}.${Date.now()}.tmp`;
    try {
      await writeFile(tmpPath, audio);
      await rename(tmpPath, targetPath);
    } catch {
      await unlink(tmpPath).catch(() => {});
    }
  }

  return {
    async getAnnouncementAudio(
      kind: TtsAnnouncementKind,
      username?: string,
    ): Promise<Buffer> {
      const key = cacheKey(kind, username);
      const memHit = memoryCache.get(key);
      if (memHit) {
        rememberInMemory(key, memHit);
        return memHit;
      }

      const pending = inFlight.get(key);
      if (pending) {
        return pending;
      }

      const task = (async (): Promise<Buffer> => {
        const diskHit = await readDiskCache(key);
        if (diskHit) {
          rememberInMemory(key, diskHit);
          return diskHit;
        }

        const text = buildAnnouncementText(kind, username);
        const audio = await synthesizer(text, voice);
        rememberInMemory(key, audio);
        await writeDiskCache(key, audio);
        return audio;
      })();

      inFlight.set(key, task);
      try {
        return await task;
      } finally {
        inFlight.delete(key);
      }
    },
  };
}

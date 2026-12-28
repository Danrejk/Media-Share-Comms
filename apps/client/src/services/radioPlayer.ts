import type { RadioStation } from "@media-share/shared";

export type RadioStreamStatus =
  | "idle"
  | "connecting"
  | "playing"
  | "buffering"
  | "reconnecting"
  | "error";

export interface RadioChannelTarget {
  roomId: string;
  roomName: string;
  station: RadioStation;
}

export interface RadioAuthContext {
  serverBaseUrl: string;
  token: string;
}

export interface RadioPlayerSnapshot {
  statuses: Record<string, RadioStreamStatus>;
  errors: Record<string, string | null>;
  previewUrl: string | null;
  previewStatus: RadioStreamStatus;
  ducked: boolean;
}

type SnapshotListener = (snapshot: RadioPlayerSnapshot) => void;
type TransportMode = "direct" | "proxy";

const DUCK_MULTIPLIER = 0.22;
const RECONNECT_DELAYS_MS = [1000, 2500, 5000, 10000] as const;
const RAMP_DURATION_MS = 220;
const RAMP_STEP_MS = 20;

const DIRECT_STALL_WATCHDOG_MS = 2500;
const DIRECT_BUFFER_GRACE_MS = 4500;
const NATIVE_PROXY_STALL_WATCHDOG_MS = 45_000;

const MSE_CONNECT_TIMEOUT_DIRECT_MS = 3_500;
const MSE_CONNECT_TIMEOUT_PROXY_MS = 8_000;
const MSE_MAX_PENDING_BYTES = 256 * 1024;
const MSE_TRIM_START_TIME_SEC = 45;
const MSE_KEEP_BACK_SEC = 15;
const MSE_QUOTA_KEEP_BACK_SEC = 5;

const TRANSPORT_CACHE_TTL_MS = 30 * 60 * 1000;
const MAX_TRANSPORT_CACHE_ENTRIES = 200;

interface TransportCacheEntry {
  mode: TransportMode;
  expiresAt: number;
}

const transportCache = new Map<string, TransportCacheEntry>();

function isNonStandardPort(port: string): boolean {
  return port !== "" && port !== "80" && port !== "443";
}

function setTransportEntry(key: string, mode: TransportMode): void {
  if (transportCache.has(key)) {
    transportCache.delete(key);
  } else if (transportCache.size >= MAX_TRANSPORT_CACHE_ENTRIES) {
    const oldest = transportCache.keys().next().value;
    if (oldest !== undefined) {
      transportCache.delete(oldest);
    }
  }
  transportCache.set(key, {
    mode,
    expiresAt: Date.now() + TRANSPORT_CACHE_TTL_MS,
  });
}

function getTransportEntry(key: string): TransportMode | null {
  const entry = transportCache.get(key);
  if (!entry) return null;
  if (entry.expiresAt <= Date.now()) {
    transportCache.delete(key);
    return null;
  }
  return entry.mode;
}

function recordTransportPreference(streamUrl: string, mode: TransportMode): void {
  const trimmed = streamUrl.trim();
  if (!trimmed) return;
  const urlKey = trimmed.toLowerCase();
  setTransportEntry(urlKey, mode);

  if (mode === "proxy") {
    try {
      const parsed = new URL(trimmed);
      if (isNonStandardPort(parsed.port)) {
        setTransportEntry(parsed.origin.toLowerCase(), "proxy");
      }
    } catch {
      // Ignore malformed URLs
    }
  }
}

export function getCachedRadioTransport(streamUrl: string): TransportMode | null {
  const trimmed = streamUrl.trim();
  if (!trimmed) return null;
  const directHit = getTransportEntry(trimmed.toLowerCase());
  if (directHit) return directHit;

  try {
    const parsed = new URL(trimmed);
    if (isNonStandardPort(parsed.port)) {
      const originHit = getTransportEntry(parsed.origin.toLowerCase());
      if (originHit === "proxy") return "proxy";
    }
  } catch {
    // Ignore malformed URLs
  }
  return null;
}

export function clearRadioTransportCache(): void {
  transportCache.clear();
}

export function resolveMseMimeType(
  rawContentType: string | null | undefined,
): string | null {
  if (
    typeof MediaSource === "undefined" ||
    typeof MediaSource.isTypeSupported !== "function" ||
    typeof URL === "undefined" ||
    typeof URL.createObjectURL !== "function"
  ) {
    return null;
  }
  const baseMime = (rawContentType?.split(";", 1)[0] ?? "")
    .trim()
    .toLowerCase();
  let normalized: string | null = null;
  if (baseMime === "audio/mpeg" || baseMime === "audio/mp3") {
    normalized = "audio/mpeg";
  } else if (baseMime === "audio/aac" || baseMime === "audio/aacp") {
    normalized = "audio/aac";
  }
  if (!normalized) {
    return null;
  }
  return MediaSource.isTypeSupported(normalized) ? normalized : null;
}

function canUseMse(): boolean {
  return (
    typeof MediaSource !== "undefined" &&
    typeof MediaSource.isTypeSupported === "function" &&
    typeof URL !== "undefined" &&
    typeof URL.createObjectURL === "function" &&
    typeof URL.revokeObjectURL === "function" &&
    typeof fetch === "function"
  );
}

interface MsePlaybackCallbacks {
  audio: HTMLAudioElement;
  url: string;
  usingProxy: boolean;
  isActive: () => boolean;
  onFallbackToNative: () => void;
  onFailure: (message: string) => void;
  onNotAllowed: () => void;
}

function startMsePlayback({
  audio,
  url,
  usingProxy,
  isActive,
  onFallbackToNative,
  onFailure,
  onNotAllowed,
}: MsePlaybackCallbacks): () => void {
  let cleaned = false;
  let objectUrl: string | null = null;
  let mediaSource: MediaSource | null = null;
  let sourceBuffer: SourceBuffer | null = null;
  let reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
  let connectTimer: ReturnType<typeof setTimeout> | null = null;
  let pendingBytes = 0;
  let playAttempted = false;
  let autoplayBlocked = false;
  const queue: Uint8Array<ArrayBuffer>[] = [];
  const abortController = new AbortController();

  const clearConnectTimer = () => {
    if (connectTimer !== null) {
      clearTimeout(connectTimer);
      connectTimer = null;
    }
  };

  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    clearConnectTimer();
    try {
      abortController.abort();
    } catch {
      // Ignore abort errors
    }
    if (reader) {
      const r = reader;
      reader = null;
      void r.cancel().catch(() => {});
    }
    if (objectUrl) {
      const toRevoke = objectUrl;
      objectUrl = null;
      try {
        URL.revokeObjectURL(toRevoke);
      } catch {
        // Ignore revoke errors
      }
    }
    queue.length = 0;
    pendingBytes = 0;
    sourceBuffer = null;
    mediaSource = null;
  };

  const enqueueChunk = (rawChunk: Uint8Array) => {
    if (rawChunk.byteLength === 0) return;
    // Copy into a dedicated ArrayBuffer-backed Uint8Array for strict BufferSource typing
    const chunk = new Uint8Array(rawChunk.byteLength);
    chunk.set(rawChunk);
    queue.push(chunk);
    pendingBytes += chunk.byteLength;
    while (pendingBytes > MSE_MAX_PENDING_BYTES && queue.length > 1) {
      const dropped = queue.shift()!;
      pendingBytes -= dropped.byteLength;
    }
  };

  const tryPlay = () => {
    if (cleaned || autoplayBlocked || !isActive()) return;
    playAttempted = true;
    void Promise.resolve(audio.play()).catch((err: unknown) => {
      if (cleaned || !isActive()) return;
      const name = err instanceof Error ? err.name : "";
      if (name === "NotAllowedError") {
        autoplayBlocked = true;
        cleanup();
        onNotAllowed();
        return;
      }
      if (name === "AbortError") {
        return;
      }
    });
  };

  const trimBufferIfNeeded = (keepBackSec: number): boolean => {
    if (
      !sourceBuffer ||
      sourceBuffer.updating ||
      !mediaSource ||
      mediaSource.readyState !== "open"
    ) {
      return false;
    }
    try {
      if (sourceBuffer.buffered.length === 0) return false;
      const currentTime = Number.isFinite(audio.currentTime)
        ? audio.currentTime
        : 0;
      const trimEnd = currentTime - keepBackSec;
      const start = sourceBuffer.buffered.start(0);
      if (trimEnd > start + 0.5) {
        sourceBuffer.remove(0, trimEnd);
        return true;
      }
    } catch {
      // Ignore range errors during rapid buffer transitions
    }
    return false;
  };

  const pump = () => {
    if (
      cleaned ||
      !isActive() ||
      !sourceBuffer ||
      sourceBuffer.updating ||
      !mediaSource ||
      mediaSource.readyState !== "open"
    ) {
      return;
    }

    const currentTime = Number.isFinite(audio.currentTime)
      ? audio.currentTime
      : 0;
    if (currentTime > MSE_TRIM_START_TIME_SEC) {
      if (trimBufferIfNeeded(MSE_KEEP_BACK_SEC)) {
        return;
      }
    }

    const next = queue.shift();
    if (!next) return;
    pendingBytes -= next.byteLength;

    try {
      sourceBuffer.appendBuffer(next);
    } catch (err: unknown) {
      const name = err instanceof Error ? err.name : "";
      if (name === "QuotaExceededError") {
        queue.unshift(next);
        pendingBytes += next.byteLength;
        trimBufferIfNeeded(MSE_QUOTA_KEEP_BACK_SEC);
        return;
      }
      cleanup();
      onFailure("Błąd dekodowania strumienia");
    }
  };

  connectTimer = setTimeout(
    () => {
      connectTimer = null;
      if (cleaned || !isActive()) return;
      cleanup();
      onFailure("Przekroczono czas oczekiwania");
    },
    usingProxy ? MSE_CONNECT_TIMEOUT_PROXY_MS : MSE_CONNECT_TIMEOUT_DIRECT_MS,
  );

  void (async () => {
    let response: Response;
    try {
      response = await fetch(url, {
        method: "GET",
        mode: "cors",
        cache: "no-store",
        signal: abortController.signal,
      });
    } catch (err: unknown) {
      if (cleaned || !isActive()) return;
      if (err instanceof Error && err.name === "AbortError") return;
      clearConnectTimer();
      cleanup();
      onFailure("Nie udało się połączyć ze strumieniem");
      return;
    }

    if (cleaned || !isActive()) {
      void response.body?.cancel().catch(() => {});
      return;
    }

    if (!response.ok || !response.body) {
      clearConnectTimer();
      void response.body?.cancel().catch(() => {});
      cleanup();
      onFailure("Błąd połączenia ze strumieniem");
      return;
    }

    const mseMime = resolveMseMimeType(response.headers.get("content-type"));
    if (!mseMime) {
      clearConnectTimer();
      void response.body.cancel().catch(() => {});
      cleanup();
      onFallbackToNative();
      return;
    }

    try {
      mediaSource = new MediaSource();
    } catch {
      clearConnectTimer();
      void response.body.cancel().catch(() => {});
      cleanup();
      onFallbackToNative();
      return;
    }

    const ms = mediaSource;
    ms.addEventListener("sourceopen", () => {
      if (
        cleaned ||
        !isActive() ||
        mediaSource !== ms ||
        ms.readyState !== "open" ||
        sourceBuffer !== null
      ) {
        return;
      }
      try {
        const sb = ms.addSourceBuffer(mseMime);
        try {
          sb.mode = "sequence";
        } catch {
          // Some environments ignore or reject setting mode
        }
        sourceBuffer = sb;
        sb.addEventListener("updateend", () => {
          if (cleaned || !isActive()) return;
          if (!playAttempted || audio.paused) {
            tryPlay();
          }
          pump();
        });
        sb.addEventListener("error", () => {
          if (cleaned || !isActive()) return;
          cleanup();
          onFailure("Błąd dekodowania strumienia");
        });
        pump();
      } catch {
        clearConnectTimer();
        cleanup();
        onFallbackToNative();
      }
    });

    objectUrl = URL.createObjectURL(ms);
    try {
      audio.pause();
    } catch {
      // Ignore pause errors on uninitialized elements
    }
    audio.src = objectUrl;
    try {
      audio.load();
    } catch {
      // Ignore load errors on minimal mock audio elements
    }
    tryPlay();

    reader = response.body.getReader();
    let gotFirstChunk = false;

    try {
      while (!cleaned && isActive()) {
        const { value, done } = await reader.read();
        if (cleaned || !isActive()) {
          return;
        }
        if (done) {
          cleanup();
          onFailure("Strumień został zakończony");
          return;
        }
        if (value && value.byteLength > 0) {
          if (!gotFirstChunk) {
            gotFirstChunk = true;
            clearConnectTimer();
          }
          enqueueChunk(value);
          pump();
        }
      }
    } catch (err: unknown) {
      if (cleaned || !isActive()) return;
      if (err instanceof Error && err.name === "AbortError") return;
      clearConnectTimer();
      cleanup();
      onFailure("Błąd połączenia ze strumieniem");
    }
  })();

  return cleanup;
}

interface StreamController {
  roomId: string;
  roomName: string;
  station: RadioStation;
  audio: HTMLAudioElement;
  status: RadioStreamStatus;
  error: string | null;
  usingProxy: boolean;
  reconnectAttempt: number;
  reconnectTimer: ReturnType<typeof setTimeout> | null;
  watchdogTimer: ReturnType<typeof setTimeout> | null;
  cleanupMse: (() => void) | null;
  disposed: boolean;
  currentGain: number;
  rampTimer: ReturnType<typeof setInterval> | null;
}

function clamp01(value: number): number {
  if (!Number.isFinite(value)) {
    return 0;
  }
  return Math.max(0, Math.min(1, value));
}

export function shouldPreferProxy(streamUrl: string): boolean {
  const trimmed = streamUrl.trim();
  if (!trimmed) {
    return false;
  }
  if (/\.(pls|m3u|nsv)(\?|$)/i.test(trimmed)) {
    return true;
  }
  if (
    typeof window !== "undefined" &&
    window.location.protocol === "https:" &&
    /^http:\/\//i.test(trimmed)
  ) {
    return true;
  }

  try {
    const parsed = new URL(trimmed);
    const pathname = parsed.pathname || "/";
    if (pathname.includes("/;")) {
      return true;
    }
    if (
      parsed.protocol === "http:" &&
      isNonStandardPort(parsed.port) &&
      (pathname === "/" || pathname === "")
    ) {
      return true;
    }
    if (/(^|[/?&=._-])aacp([/?&=._-]|$)/i.test(`${pathname}${parsed.search}`)) {
      return true;
    }
  } catch {
    // Ignore malformed URLs
  }

  return false;
}

function shouldStartWithProxy(
  streamUrl: string,
  auth: RadioAuthContext | null,
): boolean {
  if (!auth) return false;
  if (shouldPreferProxy(streamUrl)) return true;
  return getCachedRadioTransport(streamUrl) === "proxy";
}

function buildProxyUrl(
  auth: RadioAuthContext,
  roomId: string,
  cacheBust = false,
): string {
  const base = auth.serverBaseUrl.replace(/\/+$/, "");
  const suffix = cacheBust ? `&_r=${Date.now()}` : "";
  return `${base}/api/radio/rooms/${encodeURIComponent(roomId)}/stream?token=${encodeURIComponent(auth.token)}${suffix}`;
}

function buildPreviewProxyUrl(
  auth: RadioAuthContext,
  streamUrl: string,
  cacheBust = false,
): string {
  const base = auth.serverBaseUrl.replace(/\/+$/, "");
  const suffix = cacheBust ? `&_r=${Date.now()}` : "";
  return `${base}/api/radio/preview?url=${encodeURIComponent(streamUrl.trim())}&token=${encodeURIComponent(auth.token)}${suffix}`;
}

function assignAudioSourceAndPlay(
  audio: HTMLAudioElement,
  url: string,
): Promise<void> {
  try {
    audio.pause();
  } catch {
    // Ignore pause errors on uninitialized elements in mocks/tests
  }
  audio.src = url;
  try {
    audio.load();
  } catch {
    // Ignore load errors on minimal mock audio elements
  }
  return audio.play();
}

/**
 * Pure gain calculator exported for unit tests.
 */
export function computeEffectiveRadioGain(params: {
  volume: number;
  globalMuted: boolean;
  channelMuted: boolean;
  previewActive: boolean;
  ducked: boolean;
  duckingEnabled: boolean;
}): number {
  if (params.globalMuted || params.channelMuted || params.previewActive) {
    return 0;
  }
  const base = clamp01(params.volume);
  const duckFactor =
    params.ducked && params.duckingEnabled ? DUCK_MULTIPLIER : 1.0;
  return base * duckFactor;
}

class RadioPlayerService {
  private readonly controllers = new Map<string, StreamController>();
  private readonly mutedChannelIds = new Set<string>();
  private readonly listeners = new Set<SnapshotListener>();

  private auth: RadioAuthContext | null = null;
  private volume = 0.35;
  private muted = false;
  private duckingEnabled = true;
  private ducked = false;

  private previewAudio: HTMLAudioElement | null = null;
  private previewUrl: string | null = null;
  private previewStatus: RadioStreamStatus = "idle";
  private previewWatchdog: ReturnType<typeof setTimeout> | null = null;
  private previewCleanupMse: (() => void) | null = null;

  subscribe(listener: SnapshotListener): () => void {
    this.listeners.add(listener);
    listener(this.getSnapshot());
    return () => {
      this.listeners.delete(listener);
    };
  }

  getSnapshot(): RadioPlayerSnapshot {
    const statuses: Record<string, RadioStreamStatus> = {};
    const errors: Record<string, string | null> = {};
    for (const [roomId, ctrl] of this.controllers.entries()) {
      statuses[roomId] = ctrl.status;
      errors[roomId] = ctrl.error;
    }
    return {
      statuses,
      errors,
      previewUrl: this.previewUrl,
      previewStatus: this.previewStatus,
      ducked: this.ducked,
    };
  }

  private emit(): void {
    const snap = this.getSnapshot();
    for (const listener of this.listeners) {
      listener(snap);
    }
  }

  private clearPreviewWatchdog(): void {
    if (this.previewWatchdog !== null) {
      clearTimeout(this.previewWatchdog);
      this.previewWatchdog = null;
    }
  }

  private clearPreviewMse(): void {
    if (this.previewCleanupMse) {
      const cleanup = this.previewCleanupMse;
      this.previewCleanupMse = null;
      cleanup();
    }
  }

  private targetGainFor(roomId: string): number {
    return computeEffectiveRadioGain({
      volume: this.volume,
      globalMuted: this.muted,
      channelMuted: this.mutedChannelIds.has(roomId),
      previewActive: this.previewAudio !== null,
      ducked: this.ducked,
      duckingEnabled: this.duckingEnabled,
    });
  }

  private applyGain(ctrl: StreamController, immediate = false): void {
    if (ctrl.disposed) return;
    const target = this.targetGainFor(ctrl.roomId);

    if (ctrl.rampTimer !== null) {
      clearInterval(ctrl.rampTimer);
      ctrl.rampTimer = null;
    }

    if (immediate || Math.abs(ctrl.currentGain - target) < 0.005) {
      ctrl.currentGain = target;
      ctrl.audio.volume = target;
      ctrl.audio.muted = target <= 0.0001;
      return;
    }

    ctrl.audio.muted = false;
    const start = ctrl.currentGain;
    const steps = Math.max(1, Math.round(RAMP_DURATION_MS / RAMP_STEP_MS));
    let step = 0;

    ctrl.rampTimer = setInterval(() => {
      if (ctrl.disposed) {
        if (ctrl.rampTimer !== null) {
          clearInterval(ctrl.rampTimer);
          ctrl.rampTimer = null;
        }
        return;
      }
      step += 1;
      const t = Math.min(1, step / steps);
      const next = start + (target - start) * t;
      ctrl.currentGain = next;
      ctrl.audio.volume = clamp01(next);
      if (t >= 1) {
        if (ctrl.rampTimer !== null) {
          clearInterval(ctrl.rampTimer);
          ctrl.rampTimer = null;
        }
        if (target <= 0.0001) {
          ctrl.audio.muted = true;
        }
      }
    }, RAMP_STEP_MS);
  }

  private applyAllGains(immediate = false): void {
    for (const ctrl of this.controllers.values()) {
      this.applyGain(ctrl, immediate);
    }
    if (this.previewAudio) {
      this.previewAudio.volume = this.muted ? 0 : clamp01(this.volume);
      this.previewAudio.muted = this.muted;
    }
  }

  setVolume(volume: number): void {
    this.volume = clamp01(volume);
    this.applyAllGains(true);
  }

  setMuted(muted: boolean): void {
    this.muted = muted;
    this.applyAllGains(true);
    if (!muted) {
      for (const ctrl of this.controllers.values()) {
        if (!ctrl.disposed && ctrl.audio.paused && ctrl.status !== "error") {
          void Promise.resolve(ctrl.audio.play()).catch(() => {});
        }
      }
    }
  }

  setChannelMuted(roomId: string, muted: boolean): void {
    if (muted) {
      this.mutedChannelIds.add(roomId);
    } else {
      this.mutedChannelIds.delete(roomId);
    }
    const ctrl = this.controllers.get(roomId);
    if (ctrl) {
      this.applyGain(ctrl, true);
    }
  }

  setMutedChannelIds(roomIds: readonly string[]): void {
    this.mutedChannelIds.clear();
    for (const id of roomIds) {
      this.mutedChannelIds.add(id);
    }
    this.applyAllGains(true);
  }

  setDuckingEnabled(enabled: boolean): void {
    if (this.duckingEnabled === enabled) return;
    this.duckingEnabled = enabled;
    this.applyAllGains(false);
  }

  setDucked(ducked: boolean): void {
    if (this.ducked === ducked) return;
    this.ducked = ducked;
    this.applyAllGains(false);
    this.emit();
  }

  syncChannels(
    channels: readonly RadioChannelTarget[],
    auth: RadioAuthContext | null,
  ): void {
    this.auth = auth;
    const desiredIds = new Set(channels.map((c) => c.roomId));

    // Dispose removed channels
    for (const [roomId] of this.controllers.entries()) {
      if (!desiredIds.has(roomId)) {
        this.disposeController(roomId);
      }
    }

    if (typeof document === "undefined") {
      return;
    }

    // Start new channels or restart if station URL changed
    for (const target of channels) {
      const existing = this.controllers.get(target.roomId);
      if (existing) {
        if (existing.station.streamUrl === target.station.streamUrl) {
          existing.roomName = target.roomName;
          existing.station = target.station;
          continue;
        }
        this.disposeController(target.roomId);
      }
      this.createController(target);
    }

    this.emit();
  }

  retryChannel(roomId: string): void {
    const existing = this.controllers.get(roomId);
    if (!existing) return;
    existing.reconnectAttempt = 0;
    existing.usingProxy = shouldStartWithProxy(
      existing.station.streamUrl,
      this.auth,
    );
    this.startStream(existing);
  }

  retryAll(): void {
    for (const roomId of this.controllers.keys()) {
      this.retryChannel(roomId);
    }
  }

  startPreview(streamUrl: string): void {
    this.stopPreview();
    const trimmed = streamUrl.trim();
    if (typeof document === "undefined" || !trimmed) {
      return;
    }

    let usingProxy = shouldStartWithProxy(trimmed, this.auth);
    let bufferGraceUsed = false;
    let usingMse = false;

    const resolveUrl = (cacheBust = false) =>
      usingProxy && this.auth
        ? buildPreviewProxyUrl(this.auth, trimmed, cacheBust)
        : trimmed;

    const audio = document.createElement("audio");
    audio.preload = "auto";
    audio.volume = this.muted ? 0 : clamp01(this.volume);
    audio.muted = this.muted;

    this.previewAudio = audio;
    this.previewUrl = trimmed;
    this.previewStatus = "connecting";
    this.applyAllGains(true);
    this.emit();

    const schedulePreviewWatchdog = () => {
      this.clearPreviewWatchdog();
      if (!usingProxy && this.auth) {
        this.previewWatchdog = setTimeout(() => {
          this.previewWatchdog = null;
          if (this.previewAudio !== audio || this.previewStatus === "playing") {
            return;
          }
          if (!bufferGraceUsed && audio.readyState >= 1) {
            bufferGraceUsed = true;
            this.previewWatchdog = setTimeout(() => {
              this.previewWatchdog = null;
              if (
                this.previewAudio === audio &&
                this.previewStatus !== "playing"
              ) {
                tryProxyFallback();
              }
            }, DIRECT_BUFFER_GRACE_MS);
            return;
          }
          tryProxyFallback();
        }, DIRECT_STALL_WATCHDOG_MS);
      } else if (usingProxy) {
        this.previewWatchdog = setTimeout(() => {
          this.previewWatchdog = null;
          if (
            this.previewAudio === audio &&
            this.previewStatus !== "playing" &&
            audio.readyState === 0
          ) {
            this.previewStatus = "error";
            this.emit();
          }
        }, NATIVE_PROXY_STALL_WATCHDOG_MS);
      }
    };

    const startNativePreview = () => {
      usingMse = false;
      this.clearPreviewMse();
      if (this.previewAudio !== audio) return;
      schedulePreviewWatchdog();
      void assignAudioSourceAndPlay(audio, resolveUrl(false)).catch(
        (err: unknown) => {
          if (this.previewAudio !== audio) return;
          if (err instanceof Error && err.name === "AbortError") return;
          tryProxyFallback();
        },
      );
    };

    const launchPreviewAttempt = () => {
      this.clearPreviewWatchdog();
      this.clearPreviewMse();
      if (this.previewAudio !== audio) return;
      if (canUseMse()) {
        usingMse = true;
        this.previewCleanupMse = startMsePlayback({
          audio,
          url: resolveUrl(false),
          usingProxy,
          isActive: () => this.previewAudio === audio,
          onFallbackToNative: () => {
            if (this.previewAudio !== audio) return;
            startNativePreview();
          },
          onFailure: () => {
            if (this.previewAudio !== audio) return;
            tryProxyFallback();
          },
          onNotAllowed: () => {
            if (this.previewAudio !== audio) return;
            this.previewStatus = "error";
            this.emit();
          },
        });
        return;
      }
      startNativePreview();
    };

    const tryProxyFallback = () => {
      this.clearPreviewWatchdog();
      this.clearPreviewMse();
      if (this.previewAudio !== audio) return;
      if (!usingProxy && this.auth) {
        usingProxy = true;
        recordTransportPreference(trimmed, "proxy");
        this.previewStatus = "connecting";
        this.emit();
        launchPreviewAttempt();
        return;
      }
      this.previewStatus = "error";
      this.emit();
    };

    audio.addEventListener("playing", () => {
      this.clearPreviewWatchdog();
      if (this.previewAudio !== audio) return;
      if (!usingProxy) {
        recordTransportPreference(trimmed, "direct");
      }
      this.previewStatus = "playing";
      this.emit();
    });
    audio.addEventListener("waiting", () => {
      if (this.previewAudio !== audio) return;
      this.previewStatus = "buffering";
      this.emit();
    });
    audio.addEventListener("error", () => {
      if (this.previewAudio !== audio) return;
      if (usingMse) {
        return;
      }
      tryProxyFallback();
    });

    launchPreviewAttempt();
  }

  stopPreview(): void {
    this.clearPreviewWatchdog();
    this.clearPreviewMse();
    const audio = this.previewAudio;
    this.previewAudio = null;
    this.previewUrl = null;
    this.previewStatus = "idle";
    if (audio) {
      try {
        audio.pause();
      } catch {
        // Ignore pause errors on uninitialized elements
      }
      audio.removeAttribute("src");
      try {
        audio.load();
      } catch {
        // Ignore load errors on minimal mocks
      }
    }
    this.applyAllGains(false);
    this.emit();
  }

  disposeAll(): void {
    this.stopPreview();
    for (const roomId of [...this.controllers.keys()]) {
      this.disposeController(roomId);
    }
    this.emit();
  }

  private createController(target: RadioChannelTarget): void {
    const audio = document.createElement("audio");
    audio.preload = "auto";
    audio.autoplay = true;

    const ctrl: StreamController = {
      roomId: target.roomId,
      roomName: target.roomName,
      station: target.station,
      audio,
      status: "connecting",
      error: null,
      usingProxy: shouldStartWithProxy(target.station.streamUrl, this.auth),
      reconnectAttempt: 0,
      reconnectTimer: null,
      watchdogTimer: null,
      cleanupMse: null,
      disposed: false,
      currentGain: this.targetGainFor(target.roomId),
      rampTimer: null,
    };

    audio.addEventListener("playing", () => {
      if (ctrl.disposed) return;
      if (ctrl.watchdogTimer !== null) {
        clearTimeout(ctrl.watchdogTimer);
        ctrl.watchdogTimer = null;
      }
      if (!ctrl.usingProxy) {
        recordTransportPreference(ctrl.station.streamUrl, "direct");
      }
      ctrl.status = "playing";
      ctrl.error = null;
      ctrl.reconnectAttempt = 0;
      this.emit();
    });
    audio.addEventListener("waiting", () => {
      if (ctrl.disposed) return;
      ctrl.status = "buffering";
      this.emit();
    });
    audio.addEventListener("stalled", () => {
      if (ctrl.disposed) return;
      if (ctrl.status === "playing") {
        ctrl.status = "buffering";
        this.emit();
      }
    });
    audio.addEventListener("error", () => {
      if (ctrl.disposed) return;
      if (ctrl.cleanupMse) {
        return;
      }
      this.handleStreamFailure(ctrl, "Błąd połączenia ze strumieniem");
    });

    this.controllers.set(target.roomId, ctrl);
    this.applyGain(ctrl, true);
    this.startStream(ctrl);
  }

  private resolvePlaybackUrl(ctrl: StreamController): string {
    if (ctrl.usingProxy && this.auth) {
      return buildProxyUrl(this.auth, ctrl.roomId, ctrl.reconnectAttempt > 0);
    }
    return ctrl.station.streamUrl;
  }

  private clearControllerMse(ctrl: StreamController): void {
    if (ctrl.cleanupMse) {
      const cleanup = ctrl.cleanupMse;
      ctrl.cleanupMse = null;
      cleanup();
    }
  }

  private startNativeStream(ctrl: StreamController, url: string): void {
    if (ctrl.disposed) return;
    this.clearControllerMse(ctrl);

    if (!ctrl.usingProxy && this.auth) {
      ctrl.watchdogTimer = setTimeout(() => {
        ctrl.watchdogTimer = null;
        if (ctrl.disposed || ctrl.status === "playing") return;
        if (ctrl.audio.readyState >= 1) {
          ctrl.watchdogTimer = setTimeout(() => {
            ctrl.watchdogTimer = null;
            if (ctrl.disposed || ctrl.status === "playing") return;
            recordTransportPreference(ctrl.station.streamUrl, "proxy");
            ctrl.usingProxy = true;
            ctrl.reconnectAttempt = 0;
            this.startStream(ctrl);
          }, DIRECT_BUFFER_GRACE_MS);
          return;
        }
        recordTransportPreference(ctrl.station.streamUrl, "proxy");
        ctrl.usingProxy = true;
        ctrl.reconnectAttempt = 0;
        this.startStream(ctrl);
      }, DIRECT_STALL_WATCHDOG_MS);
    } else if (ctrl.usingProxy) {
      ctrl.watchdogTimer = setTimeout(() => {
        ctrl.watchdogTimer = null;
        if (ctrl.disposed || ctrl.status === "playing") return;
        if (ctrl.audio.readyState === 0) {
          this.handleStreamFailure(ctrl, "Przekroczono czas oczekiwania");
        }
      }, NATIVE_PROXY_STALL_WATCHDOG_MS);
    }

    void assignAudioSourceAndPlay(ctrl.audio, url).catch((err: unknown) => {
      if (ctrl.disposed) return;
      const name = err instanceof Error ? err.name : "";
      if (name === "NotAllowedError") {
        if (ctrl.watchdogTimer !== null) {
          clearTimeout(ctrl.watchdogTimer);
          ctrl.watchdogTimer = null;
        }
        ctrl.status = "error";
        ctrl.error = "Kliknij, aby wznowić radio";
        this.emit();
        return;
      }
      if (name === "AbortError") {
        return;
      }
      this.handleStreamFailure(ctrl, "Nie udało się uruchomić stacji");
    });
  }

  private startStream(ctrl: StreamController): void {
    if (ctrl.disposed) return;
    if (ctrl.reconnectTimer !== null) {
      clearTimeout(ctrl.reconnectTimer);
      ctrl.reconnectTimer = null;
    }
    if (ctrl.watchdogTimer !== null) {
      clearTimeout(ctrl.watchdogTimer);
      ctrl.watchdogTimer = null;
    }
    this.clearControllerMse(ctrl);

    const url = this.resolvePlaybackUrl(ctrl);
    ctrl.status = ctrl.reconnectAttempt > 0 ? "reconnecting" : "connecting";
    ctrl.error = null;
    this.applyGain(ctrl, true);
    this.emit();

    if (canUseMse()) {
      ctrl.cleanupMse = startMsePlayback({
        audio: ctrl.audio,
        url,
        usingProxy: ctrl.usingProxy,
        isActive: () => !ctrl.disposed,
        onFallbackToNative: () => {
          if (ctrl.disposed) return;
          this.startNativeStream(ctrl, url);
        },
        onFailure: (message) => {
          if (ctrl.disposed) return;
          this.clearControllerMse(ctrl);
          this.handleStreamFailure(ctrl, message);
        },
        onNotAllowed: () => {
          if (ctrl.disposed) return;
          this.clearControllerMse(ctrl);
          ctrl.status = "error";
          ctrl.error = "Kliknij, aby wznowić radio";
          this.emit();
        },
      });
      return;
    }

    this.startNativeStream(ctrl, url);
  }

  private handleStreamFailure(ctrl: StreamController, message: string): void {
    if (ctrl.disposed) return;
    if (ctrl.watchdogTimer !== null) {
      clearTimeout(ctrl.watchdogTimer);
      ctrl.watchdogTimer = null;
    }
    this.clearControllerMse(ctrl);

    // First failure on direct stream -> cache proxy and switch immediately
    if (!ctrl.usingProxy && this.auth) {
      recordTransportPreference(ctrl.station.streamUrl, "proxy");
      ctrl.usingProxy = true;
      ctrl.reconnectAttempt = 0;
      this.startStream(ctrl);
      return;
    }

    ctrl.status = "reconnecting";
    ctrl.error = message;
    this.emit();

    const delay =
      RECONNECT_DELAYS_MS[
        Math.min(ctrl.reconnectAttempt, RECONNECT_DELAYS_MS.length - 1)
      ] ?? 10000;
    ctrl.reconnectAttempt += 1;

    if (ctrl.reconnectTimer !== null) {
      clearTimeout(ctrl.reconnectTimer);
    }
    ctrl.reconnectTimer = setTimeout(() => {
      ctrl.reconnectTimer = null;
      if (!ctrl.disposed) {
        this.startStream(ctrl);
      }
    }, delay);
  }

  private disposeController(roomId: string): void {
    const ctrl = this.controllers.get(roomId);
    if (!ctrl) return;
    ctrl.disposed = true;
    if (ctrl.reconnectTimer !== null) {
      clearTimeout(ctrl.reconnectTimer);
      ctrl.reconnectTimer = null;
    }
    if (ctrl.watchdogTimer !== null) {
      clearTimeout(ctrl.watchdogTimer);
      ctrl.watchdogTimer = null;
    }
    if (ctrl.rampTimer !== null) {
      clearInterval(ctrl.rampTimer);
      ctrl.rampTimer = null;
    }
    this.clearControllerMse(ctrl);
    try {
      ctrl.audio.pause();
    } catch {
      // Ignore pause errors on uninitialized elements
    }
    ctrl.audio.removeAttribute("src");
    try {
      ctrl.audio.load();
    } catch {
      // Ignore load errors on minimal mocks
    }
    this.controllers.delete(roomId);
  }
}

export const radioPlayer = new RadioPlayerService();

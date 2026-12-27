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

const DUCK_MULTIPLIER = 0.22;
const RECONNECT_DELAYS_MS = [2000, 4000, 8000, 15000] as const;
const RAMP_DURATION_MS = 220;
const RAMP_STEP_MS = 20;
const CONNECT_WATCHDOG_MS = 2000;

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

function shouldPreferProxy(streamUrl: string): boolean {
  const trimmed = streamUrl.trim();
  if (/\.(pls|m3u)(\?|$)/i.test(trimmed)) {
    return true;
  }
  if (
    typeof window !== "undefined" &&
    window.location.protocol === "https:" &&
    /^http:\/\//i.test(trimmed)
  ) {
    return true;
  }
  return false;
}

function buildProxyUrl(
  auth: RadioAuthContext,
  roomId: string,
): string {
  const base = auth.serverBaseUrl.replace(/\/+$/, "");
  return `${base}/api/radio/rooms/${encodeURIComponent(roomId)}/stream?token=${encodeURIComponent(auth.token)}`;
}

function buildPreviewProxyUrl(
  auth: RadioAuthContext,
  streamUrl: string,
): string {
  const base = auth.serverBaseUrl.replace(/\/+$/, "");
  return `${base}/api/radio/preview?url=${encodeURIComponent(streamUrl.trim())}&token=${encodeURIComponent(auth.token)}`;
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
    existing.usingProxy = shouldPreferProxy(existing.station.streamUrl) && this.auth !== null;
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

    let usingProxy = shouldPreferProxy(trimmed) && this.auth !== null;
    let previewWatchdog: ReturnType<typeof setTimeout> | null = null;
    const clearWatchdog = () => {
      if (previewWatchdog !== null) {
        clearTimeout(previewWatchdog);
        previewWatchdog = null;
      }
    };
    const resolveUrl = () =>
      usingProxy && this.auth ? buildPreviewProxyUrl(this.auth, trimmed) : trimmed;

    const audio = document.createElement("audio");
    audio.preload = "auto";
    audio.volume = this.muted ? 0 : clamp01(this.volume);
    audio.muted = this.muted;
    audio.src = resolveUrl();

    this.previewAudio = audio;
    this.previewUrl = trimmed;
    this.previewStatus = "connecting";
    this.applyAllGains(true);
    this.emit();

    const tryProxyFallback = () => {
      clearWatchdog();
      if (this.previewAudio !== audio) return;
      if (!usingProxy && this.auth) {
        usingProxy = true;
        this.previewStatus = "connecting";
        audio.src = resolveUrl();
        this.emit();
        void audio.play().catch(() => {
          if (this.previewAudio !== audio) return;
          this.previewStatus = "error";
          this.emit();
        });
        return;
      }
      this.previewStatus = "error";
      this.emit();
    };

    if (!usingProxy && this.auth) {
      previewWatchdog = setTimeout(() => {
        previewWatchdog = null;
        if (this.previewAudio === audio && this.previewStatus !== "playing") {
          tryProxyFallback();
        }
      }, CONNECT_WATCHDOG_MS);
    }

    audio.addEventListener("playing", () => {
      clearWatchdog();
      if (this.previewAudio !== audio) return;
      this.previewStatus = "playing";
      this.emit();
    });
    audio.addEventListener("waiting", () => {
      if (this.previewAudio !== audio) return;
      this.previewStatus = "buffering";
      this.emit();
    });
    audio.addEventListener("error", tryProxyFallback);

    void audio.play().catch((err: unknown) => {
      if (this.previewAudio !== audio) return;
      if (err instanceof Error && err.name === "AbortError") return;
      tryProxyFallback();
    });
  }

  stopPreview(): void {
    const audio = this.previewAudio;
    this.previewAudio = null;
    this.previewUrl = null;
    this.previewStatus = "idle";
    if (audio) {
      audio.pause();
      audio.removeAttribute("src");
      audio.load();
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
      usingProxy: shouldPreferProxy(target.station.streamUrl) && this.auth !== null,
      reconnectAttempt: 0,
      reconnectTimer: null,
      watchdogTimer: null,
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
      this.handleStreamFailure(ctrl, "Błąd połączenia ze strumieniem");
    });

    this.controllers.set(target.roomId, ctrl);
    this.applyGain(ctrl, true);
    this.startStream(ctrl);
  }

  private resolvePlaybackUrl(ctrl: StreamController): string {
    if (ctrl.usingProxy && this.auth) {
      return buildProxyUrl(this.auth, ctrl.roomId);
    }
    return ctrl.station.streamUrl;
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

    const url = this.resolvePlaybackUrl(ctrl);
    ctrl.status = ctrl.reconnectAttempt > 0 ? "reconnecting" : "connecting";
    ctrl.error = null;
    ctrl.audio.src = url;
    this.applyGain(ctrl, true);
    this.emit();

    if (!ctrl.usingProxy && this.auth) {
      ctrl.watchdogTimer = setTimeout(() => {
        ctrl.watchdogTimer = null;
        if (ctrl.disposed || ctrl.status === "playing") return;
        ctrl.usingProxy = true;
        ctrl.reconnectAttempt = 0;
        this.startStream(ctrl);
      }, CONNECT_WATCHDOG_MS);
    }

    void ctrl.audio.play().catch((err: unknown) => {
      if (ctrl.disposed) return;
      const name = err instanceof Error ? err.name : "";
      if (name === "NotAllowedError") {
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

  private handleStreamFailure(ctrl: StreamController, message: string): void {
    if (ctrl.disposed) return;

    // First failure on direct stream -> try server SSRF-safe proxy immediately
    if (!ctrl.usingProxy && this.auth) {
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
      ] ?? 15000;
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
    ctrl.audio.pause();
    ctrl.audio.removeAttribute("src");
    ctrl.audio.load();
    this.controllers.delete(roomId);
  }
}

export const radioPlayer = new RadioPlayerService();

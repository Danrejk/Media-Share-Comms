export interface LiveMsePlayerOptions {
  onError?: (message: string) => void;
  onAutoplayBlocked?: () => void;
}

const CATCH_UP_INTERVAL_MS = 500;
const MAX_LIVE_LATENCY_SEC = 1.0;
const TARGET_LIVE_LAG_SEC = 0.15;
const MAX_BUFFERED_SEC = 8;
const MAX_PENDING_CHUNKS = 64;

const VIDEO_MIME_FALLBACKS = [
  "video/webm;codecs=vp8,opus",
  "video/webm;codecs=vp8",
  "video/webm",
];

const AUDIO_MIME_FALLBACKS = [
  "audio/webm;codecs=opus",
  "audio/webm",
];

export async function blobToBase64(blob: Blob): Promise<string> {
  const buffer = await blob.arrayBuffer();
  const bytes = new Uint8Array(buffer);
  const chunkSize = 0x2000;
  let binary = "";
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const slice = bytes.subarray(i, Math.min(bytes.length, i + chunkSize));
    binary += String.fromCharCode(...slice);
  }
  return btoa(binary);
}

export function base64ToUint8Array(base64: string): Uint8Array {
  const binary = atob(base64);
  const len = binary.length;
  const bytes = new Uint8Array(len);
  for (let i = 0; i < len; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

function resolveSupportedMseMime(requested: string): string | null {
  if (typeof MediaSource === "undefined" || typeof MediaSource.isTypeSupported !== "function") {
    return null;
  }
  const trimmed = requested.trim();
  if (trimmed && MediaSource.isTypeSupported(trimmed)) {
    return trimmed;
  }
  const isVideo = trimmed.toLowerCase().startsWith("video/");
  const fallbacks = isVideo ? VIDEO_MIME_FALLBACKS : AUDIO_MIME_FALLBACKS;
  for (const candidate of fallbacks) {
    if (MediaSource.isTypeSupported(candidate)) {
      return candidate;
    }
  }
  return null;
}

export class LiveMsePlayer {
  private readonly requestedMimeType: string;
  private readonly options: LiveMsePlayerOptions;

  private element: HTMLMediaElement | null = null;
  private mediaSource: MediaSource | null = null;
  private sourceBuffer: SourceBuffer | null = null;
  private sourceOpenListener: (() => void) | null = null;
  private objectUrl: string | null = null;
  private pendingChunks: Uint8Array[] = [];
  private catchUpTimer: number | null = null;
  private playAttempted = false;
  private finished = false;
  private destroyed = false;
  private audioState: { volume: number; muted: boolean } = {
    volume: 0.85,
    muted: false,
  };

  constructor(mimeType: string, options: LiveMsePlayerOptions = {}) {
    this.requestedMimeType = mimeType;
    this.options = options;
  }

  attach(
    el: HTMLMediaElement,
    initialAudio: { volume: number; muted: boolean },
  ): boolean {
    if (this.destroyed) {
      return false;
    }
    const supportedMime = resolveSupportedMseMime(this.requestedMimeType);
    if (!supportedMime) {
      this.options.onError?.("Przeglądarka nie obsługuje formatu transmisji na żywo.");
      return false;
    }

    this.element = el;
    this.audioState = {
      volume: Math.max(0, Math.min(1, initialAudio.volume)),
      muted: initialAudio.muted,
    };
    this.applyAudio();

    const ms = new MediaSource();
    this.mediaSource = ms;
    const url = URL.createObjectURL(ms);
    this.objectUrl = url;
    el.src = url;

    const onSourceOpen = () => {
      this.sourceOpenListener = null;
      if (this.destroyed || this.mediaSource !== ms) {
        return;
      }
      try {
        const sb = ms.addSourceBuffer(supportedMime);
        this.sourceBuffer = sb;
        sb.addEventListener("updateend", this.handleUpdateEnd);
        this.flushQueue();
      } catch (err) {
        console.warn("[live-mse] Failed to initialize SourceBuffer:", err);
        this.options.onError?.("Nie udało się zainicjować bufora transmisji na żywo.");
      }
    };
    this.sourceOpenListener = onSourceOpen;
    ms.addEventListener("sourceopen", onSourceOpen, { once: true });

    this.catchUpTimer = window.setInterval(() => {
      this.maintainLowLatency();
    }, CATCH_UP_INTERVAL_MS);

    return true;
  }

  appendBase64Chunk(_seq: number, data: string): void {
    if (this.destroyed || this.finished) {
      return;
    }
    let bytes: Uint8Array;
    try {
      bytes = base64ToUint8Array(data);
    } catch {
      return;
    }
    if (bytes.byteLength === 0) {
      return;
    }
    this.pendingChunks.push(bytes);
    if (this.pendingChunks.length > MAX_PENDING_CHUNKS) {
      if (!this.playAttempted) {
        this.pendingChunks.splice(1, this.pendingChunks.length - MAX_PENDING_CHUNKS);
      } else {
        this.pendingChunks.splice(0, this.pendingChunks.length - MAX_PENDING_CHUNKS);
      }
    }
    this.flushQueue();
  }

  setAudio(volume: number, muted: boolean): void {
    this.audioState = {
      volume: Math.max(0, Math.min(1, volume)),
      muted,
    };
    this.applyAudio();
  }

  finish(): void {
    if (this.destroyed || this.finished) {
      return;
    }
    this.finished = true;
    this.tryEndStream();
  }

  destroy(): void {
    if (this.destroyed) {
      return;
    }
    this.destroyed = true;
    this.finished = true;
    this.pendingChunks = [];

    if (this.catchUpTimer !== null) {
      window.clearInterval(this.catchUpTimer);
      this.catchUpTimer = null;
    }

    if (this.sourceBuffer) {
      this.sourceBuffer.removeEventListener("updateend", this.handleUpdateEnd);
      if (this.mediaSource && this.mediaSource.readyState === "open") {
        try {
          this.mediaSource.removeSourceBuffer(this.sourceBuffer);
        } catch {
          // Ignore removeSourceBuffer errors during teardown.
        }
      }
      this.sourceBuffer = null;
    }

    if (this.mediaSource) {
      if (this.sourceOpenListener) {
        try {
          this.mediaSource.removeEventListener("sourceopen", this.sourceOpenListener);
        } catch {
          // Ignore removeEventListener errors during teardown.
        }
        this.sourceOpenListener = null;
      }
      this.mediaSource = null;
    }

    if (this.element) {
      try {
        this.element.pause();
        this.element.removeAttribute("src");
        this.element.load();
      } catch {
        // Ignore teardown errors.
      }
      this.element = null;
    }

    if (this.objectUrl) {
      URL.revokeObjectURL(this.objectUrl);
      this.objectUrl = null;
    }
  }

  private applyAudio(): void {
    if (!this.element) {
      return;
    }
    this.element.volume = this.audioState.volume;
    this.element.muted = this.audioState.muted;
  }

  private readonly handleUpdateEnd = (): void => {
    if (this.destroyed) {
      return;
    }
    if (!this.playAttempted && this.element && this.sourceBuffer && this.sourceBuffer.buffered.length > 0) {
      this.playAttempted = true;
      this.applyAudio();
      void this.element.play().catch((err: unknown) => {
        if (this.destroyed) {
          return;
        }
        const name =
          err instanceof DOMException
            ? err.name
            : typeof err === "object" && err !== null && "name" in err
              ? String((err as { name?: unknown }).name)
              : "";
        if (name === "NotAllowedError") {
          this.options.onAutoplayBlocked?.();
        }
      });
    }

    this.trimOldBuffer();
    this.flushQueue();
    this.tryEndStream();
  };

  private flushQueue(): void {
    const sb = this.sourceBuffer;
    const ms = this.mediaSource;
    if (
      this.destroyed ||
      !sb ||
      !ms ||
      ms.readyState !== "open" ||
      sb.updating ||
      this.pendingChunks.length === 0
    ) {
      return;
    }
    const next = this.pendingChunks.shift();
    if (!next) {
      return;
    }
    try {
      sb.appendBuffer(next as BufferSource);
    } catch (err) {
      const name = err instanceof DOMException ? err.name : "";
      if (name === "QuotaExceededError") {
        this.pendingChunks.unshift(next);
        this.trimOldBuffer(true);
      }
    }
  }

  private trimOldBuffer(aggressive = false): void {
    const sb = this.sourceBuffer;
    const el = this.element;
    if (!sb || !el || sb.updating || sb.buffered.length === 0) {
      return;
    }
    try {
      const start = sb.buffered.start(0);
      const end = sb.buffered.end(sb.buffered.length - 1);
      if (aggressive || end - start > MAX_BUFFERED_SEC) {
        const removeEnd = Math.max(start, el.currentTime - (aggressive ? 0.5 : 2));
        if (removeEnd > start + 0.5) {
          sb.remove(start, removeEnd);
        }
      }
    } catch {
      // Ignore buffer trim errors.
    }
  }

  private maintainLowLatency(): void {
    const sb = this.sourceBuffer;
    const el = this.element;
    if (!sb || !el || this.destroyed || this.finished || sb.buffered.length === 0) {
      return;
    }
    try {
      if (el.paused) {
        this.applyAudio();
        void el.play().catch(() => {});
      }
      const end = sb.buffered.end(sb.buffered.length - 1);
      const lag = end - el.currentTime;
      if (lag > MAX_LIVE_LATENCY_SEC) {
        el.currentTime = Math.max(0, end - TARGET_LIVE_LAG_SEC);
      }
    } catch {
      // Ignore transient seek errors.
    }
  }

  private tryEndStream(): void {
    const ms = this.mediaSource;
    const sb = this.sourceBuffer;
    if (
      !this.finished ||
      this.destroyed ||
      !ms ||
      ms.readyState !== "open" ||
      this.pendingChunks.length > 0 ||
      (sb && sb.updating)
    ) {
      return;
    }
    try {
      ms.endOfStream();
    } catch {
      // Ignore endOfStream errors when already closed.
    }
  }
}

export function handleOverlayCloseOrVoteSkip(params: {
  queueEntryId: string;
  isOwnLiveVideo: boolean;
  isActiveLiveVideo: boolean;
  stopOwnLiveVideo: (streamId: string) => boolean;
  fallbackLiveStop: (streamId: string) => void;
  voteSkip: (queueEntryId: string) => void;
}): "stopped_own_live" | "ignored_remote_live" | "vote_skip" {
  if (params.isOwnLiveVideo) {
    const stopped = params.stopOwnLiveVideo(params.queueEntryId);
    if (!stopped) {
      params.fallbackLiveStop(params.queueEntryId);
    }
    return "stopped_own_live";
  }
  if (params.isActiveLiveVideo) {
    return "ignored_remote_live";
  }
  params.voteSkip(params.queueEntryId);
  return "vote_skip";
}

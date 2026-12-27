import {
  ALLOWED_IMAGE_MIME_TYPES,
  ALLOWED_UPLOAD_MIME_TYPES,
  ALLOWED_VIDEO_MIME_TYPES,
  DEFAULT_IMAGE_DISPLAY_SEC,
  MAX_FILE_SIZE_BYTES,
  MAX_FILE_SIZE_MB,
  MAX_IMAGE_DISPLAY_SEC,
  MAX_VIDEO_DURATION_SEC,
  MIN_IMAGE_DISPLAY_SEC,
  MIN_VIDEO_DURATION_SEC,
} from "@media-share/shared";
import type {
  ActivePresenceStatus,
  MediaKind,
  QueueEntry,
} from "@media-share/shared";

declare const __APP_VERSION__: string | undefined;
declare const __APP_HAS_LOCAL_CHANGES__: boolean | undefined;

export const CLIENT_VERSION =
  typeof __APP_VERSION__ === "string" && __APP_VERSION__.trim()
    ? __APP_VERSION__
    : "0.1.0";

export const SHOULD_SUPPRESS_AUTO_UPDATE_POPUP: boolean =
  Boolean(typeof import.meta !== "undefined" && import.meta.env?.DEV) ||
  (typeof __APP_HAS_LOCAL_CHANGES__ === "boolean" && __APP_HAS_LOCAL_CHANGES__);

export const CLIENT_VERSION_DISPLAY =
  typeof import.meta !== "undefined" && import.meta.env?.DEV
    ? "dev"
    : `v${CLIENT_VERSION}`;

export interface ClampedTrimRange {
  startSec: number;
  endSec: number;
  durationSec: number;
  maxAllowedDurationSec: number;
}

export type LocalFileValidationResult =
  | {
      ok: true;
      mediaKind: MediaKind;
      resolvedMimeType: (typeof ALLOWED_UPLOAD_MIME_TYPES)[number];
    }
  | {
      ok: false;
      error: string;
    };

const FLOAT_EPSILON = 1e-6;

export function roundSeconds(value: number): number {
  return Math.round(value * 100) / 100;
}

/**
 * Parses decimal seconds from text/number inputs, accepting both `.` and `,`
 * as decimal separators. Returns `null` for empty, negative, or malformed input.
 */
export function parseDecimalSeconds(raw: string): number | null {
  const normalized = raw.trim().replace(",", ".");
  if (!/^\d+(?:\.\d+)?$/.test(normalized)) {
    return null;
  }
  const parsed = Number(normalized);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : null;
}

export function formatSecondsInputValue(seconds: number): string {
  const safe = Number.isFinite(seconds) ? Math.max(0, seconds) : 0;
  return Number(roundSeconds(safe).toFixed(2)).toString();
}

/**
 * Clamps a video trim selection (`startSec`, `endSec`) so its duration stays
 * within `[MIN_VIDEO_DURATION_SEC, min(MAX_VIDEO_DURATION_SEC, roomMaxClipSec)]`
 * and within `[0, sourceDurationSec]` when the source duration is known.
 */
export function clampTrimRange(
  rawStartSec: number,
  rawEndSec: number,
  roomMaxClipSec: number,
  sourceDurationSec?: number | null,
): ClampedTrimRange {
  const safeRoomLimit = Number.isFinite(roomMaxClipSec)
    ? roomMaxClipSec
    : MAX_VIDEO_DURATION_SEC;

  const maxAllowedDurationSec = Math.max(
    MIN_VIDEO_DURATION_SEC,
    Math.min(MAX_VIDEO_DURATION_SEC, Math.floor(safeRoomLimit)),
  );

  const hasKnownSource =
    typeof sourceDurationSec === "number" &&
    Number.isFinite(sourceDurationSec) &&
    sourceDurationSec > 0;

  const effectiveSourceEnd = hasKnownSource ? roundSeconds(sourceDurationSec) : null;

  let startSec = Number.isFinite(rawStartSec) ? Math.max(0, roundSeconds(rawStartSec)) : 0;
  let endSec = Number.isFinite(rawEndSec)
    ? Math.max(0, roundSeconds(rawEndSec))
    : roundSeconds(startSec + maxAllowedDurationSec);

  if (effectiveSourceEnd !== null) {
    if (effectiveSourceEnd <= MIN_VIDEO_DURATION_SEC) {
      return {
        startSec: 0,
        endSec: effectiveSourceEnd,
        durationSec: effectiveSourceEnd,
        maxAllowedDurationSec,
      };
    }

    const maxStart = Math.max(0, roundSeconds(effectiveSourceEnd - MIN_VIDEO_DURATION_SEC));
    startSec = Math.min(startSec, maxStart);
    endSec = Math.min(endSec, effectiveSourceEnd);
  }

  if (endSec - startSec + FLOAT_EPSILON < MIN_VIDEO_DURATION_SEC) {
    endSec = roundSeconds(startSec + MIN_VIDEO_DURATION_SEC);
    if (effectiveSourceEnd !== null && endSec > effectiveSourceEnd) {
      endSec = effectiveSourceEnd;
      startSec = Math.max(0, roundSeconds(endSec - MIN_VIDEO_DURATION_SEC));
    }
  }

  if (endSec - startSec - FLOAT_EPSILON > maxAllowedDurationSec) {
    endSec = roundSeconds(startSec + maxAllowedDurationSec);
  }

  const durationSec = roundSeconds(Math.max(0, endSec - startSec));
  return {
    startSec,
    endSec,
    durationSec,
    maxAllowedDurationSec,
  };
}

/**
 * Clamps an image/GIF display duration to `[MIN_IMAGE_DISPLAY_SEC, MAX_IMAGE_DISPLAY_SEC]` (3-15s).
 */
export function clampImageDisplaySec(rawDisplaySec: number): number {
  if (!Number.isFinite(rawDisplaySec)) {
    return DEFAULT_IMAGE_DISPLAY_SEC;
  }
  const rounded = roundSeconds(rawDisplaySec);
  return Math.max(
    MIN_IMAGE_DISPLAY_SEC,
    Math.min(MAX_IMAGE_DISPLAY_SEC, rounded),
  );
}

/**
 * Returns true when local overlay playback must be suppressed (AFK / DND mode).
 */
export function shouldSuppressOverlay(presence: ActivePresenceStatus): boolean {
  return presence === "afk";
}

/**
 * Determines whether an incoming playback event for `eventRoomId` should trigger
 * the overlay window based on user presence and currently joined room(s).
 */
export function shouldPlayOverlayForEvent(
  presence: ActivePresenceStatus,
  joinedRooms: string | readonly string[] | ReadonlySet<string> | null,
  eventRoomId: string,
): boolean {
  if (shouldSuppressOverlay(presence)) {
    return false;
  }
  if (joinedRooms === null) {
    return false;
  }
  if (typeof joinedRooms === "string") {
    return joinedRooms === eventRoomId;
  }
  if (Array.isArray(joinedRooms)) {
    return joinedRooms.includes(eventRoomId);
  }
  return (joinedRooms as ReadonlySet<string>).has(eventRoomId);
}

/**
 * Resolves a media URL from the server into an absolute URL with `?token=`
 * appended so `<video>` and `<img>` elements in the overlay authenticate cleanly.
 */
export function resolveAuthenticatedMediaUrl(
  serverBaseUrl: string,
  mediaUrl: string,
  token: string,
): string {
  const trimmedBase = serverBaseUrl.trim().replace(/\/+$/, "");
  const trimmedMedia = mediaUrl.trim();
  const isAbsolute = /^https?:\/\//i.test(trimmedMedia);

  const rawCombined = isAbsolute
    ? trimmedMedia
    : `${trimmedBase}${trimmedMedia.startsWith("/") ? "" : "/"}${trimmedMedia}`;

  try {
    const parsed = new URL(rawCombined);
    if (token.trim().length > 0) {
      parsed.searchParams.set("token", token.trim());
    }
    return parsed.toString();
  } catch {
    const separator = rawCombined.includes("?") ? "&" : "?";
    return token.trim().length > 0
      ? `${rawCombined}${separator}token=${encodeURIComponent(token.trim())}`
      : rawCombined;
  }
}

const EXTENSION_MIME_FALLBACK: Readonly<
  Record<string, (typeof ALLOWED_UPLOAD_MIME_TYPES)[number]>
> = {
  ".mp4": "video/mp4",
  ".webm": "video/webm",
  ".mov": "video/quicktime",
  ".mkv": "video/x-matroska",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".png": "image/png",
  ".webp": "image/webp",
  ".gif": "image/gif",
};

function isAllowedUploadMime(
  mime: string,
): mime is (typeof ALLOWED_UPLOAD_MIME_TYPES)[number] {
  return (ALLOWED_UPLOAD_MIME_TYPES as readonly string[]).includes(mime);
}

function isVideoMime(mime: string): boolean {
  return (ALLOWED_VIDEO_MIME_TYPES as readonly string[]).includes(mime);
}

function isImageMime(mime: string): boolean {
  return (ALLOWED_IMAGE_MIME_TYPES as readonly string[]).includes(mime);
}

/**
 * Validates a local file before upload against `MAX_FILE_SIZE_BYTES` (50 MB)
 * and `ALLOWED_UPLOAD_MIME_TYPES`.
 */
export function validateLocalMediaFile(file: {
  name: string;
  type: string;
  size: number;
}): LocalFileValidationResult {
  if (file.size <= 0) {
    return { ok: false, error: "Wybrany plik jest pusty." };
  }

  if (file.size > MAX_FILE_SIZE_BYTES) {
    return {
      ok: false,
      error: `Plik przekracza limit ${MAX_FILE_SIZE_MB} MB (${formatBytes(file.size)}).`,
    };
  }

  let resolvedMime = file.type.trim().toLowerCase();
  if (!isAllowedUploadMime(resolvedMime)) {
    const dotIdx = file.name.lastIndexOf(".");
    const ext = dotIdx >= 0 ? file.name.slice(dotIdx).toLowerCase() : "";
    const fallback = EXTENSION_MIME_FALLBACK[ext];
    if (fallback) {
      resolvedMime = fallback;
    }
  }

  if (!isAllowedUploadMime(resolvedMime)) {
    return {
      ok: false,
      error:
        "Nieobsługiwany format pliku. Dozwolone: MP4, WebM, MOV, MKV, JPG, PNG, WebP, GIF.",
    };
  }

  if (isVideoMime(resolvedMime)) {
    return { ok: true, mediaKind: "video", resolvedMimeType: resolvedMime };
  }

  if (resolvedMime === "image/gif") {
    return { ok: true, mediaKind: "gif", resolvedMimeType: resolvedMime };
  }

  if (isImageMime(resolvedMime)) {
    return { ok: true, mediaKind: "image", resolvedMimeType: resolvedMime };
  }

  return {
    ok: false,
    error: "Nieobsługiwany format pliku.",
  };
}

export function formatDurationSec(seconds: number): string {
  const safe = Math.max(0, Number.isFinite(seconds) ? seconds : 0);
  const totalHundredths = Math.round(safe * 100);
  const mins = Math.floor(totalHundredths / 6000);
  const secs = Math.floor((totalHundredths % 6000) / 100);
  const remHundredths = totalHundredths % 100;
  if (mins > 0) {
    return `${mins}:${secs.toString().padStart(2, "0")}`;
  }
  if (remHundredths === 0) {
    return `${secs}s`;
  }
  if (remHundredths % 10 === 0) {
    return `${secs}.${remHundredths / 10}s`;
  }
  return `${secs}.${remHundredths.toString().padStart(2, "0")}s`;
}

export function formatCountdownMs(remainingMs: number): string {
  const totalSeconds = Math.max(0, Math.ceil(remainingMs / 1000));
  const mins = Math.floor(totalSeconds / 60);
  const secs = totalSeconds % 60;
  return `${mins}:${secs.toString().padStart(2, "0")}`;
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) {
    return "0 B";
  }
  if (bytes < 1024) {
    return `${bytes} B`;
  }
  if (bytes < 1024 * 1024) {
    return `${(bytes / 1024).toFixed(1)} KB`;
  }
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function isMediaExpired(
  expiresAtIso: string,
  nowMs: number = Date.now(),
): boolean {
  const expMs = Date.parse(expiresAtIso);
  if (!Number.isFinite(expMs)) {
    return false;
  }
  return expMs <= nowMs;
}
/**
 * Returns the most recent non-expired clip that has already been played in the
 * room history (history is ordered newest-first by the server).
 */
export function selectLastPlayedEntry(
  history: readonly QueueEntry[],
  nowMs: number = Date.now(),
): QueueEntry | null {
  for (const entry of history) {
    if (entry.status !== "played") {
      continue;
    }
    if (isMediaExpired(entry.media.expiresAt, nowMs)) {
      continue;
    }
    return entry;
  }
  return null;
}

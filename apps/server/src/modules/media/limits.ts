import {
  DEFAULT_IMAGE_DISPLAY_SEC,
  MAX_FILE_SIZE_MB,
  MAX_VIDEO_DURATION_SEC,
  MAX_VOICE_DURATION_SEC,
  MIN_VIDEO_DURATION_SEC,
  MIN_VOICE_DURATION_SEC,
  imageDisplaySecSchema,
} from "@media-share/shared";

export class MediaHttpError extends Error {
  readonly statusCode: number;
  readonly code: string;
  readonly details?: unknown;

  constructor(
    statusCode: number,
    code: string,
    message: string,
    details?: unknown,
  ) {
    super(message);
    this.name = "MediaHttpError";
    this.statusCode = statusCode;
    this.code = code;
    this.details = details;
  }
}

export class MediaValidationError extends MediaHttpError {
  constructor(message: string, details?: unknown) {
    super(400, "VALIDATION_ERROR", message, details);
    this.name = "MediaValidationError";
  }
}

export interface ClampVideoTrimInput {
  startSec?: number;
  endSec?: number;
  sourceDurationSec?: number | null;
  roomMaxClipSec: number;
}

export interface ClampedVideoTrim {
  startSec: number;
  endSec: number;
  durationSec: number;
  effectiveMaxSec: number;
}

const FLOAT_EPSILON = 1e-6;

/**
 * Clamps a video clip trim range to `min(MAX_VIDEO_DURATION_SEC, roomMaxClipSec)`
 * and optionally to the probed `sourceDurationSec`.
 */
export function clampVideoTrimRange(
  input: ClampVideoTrimInput,
): ClampedVideoTrim {
  const effectiveMaxSec = Math.max(
    MIN_VIDEO_DURATION_SEC,
    Math.min(MAX_VIDEO_DURATION_SEC, input.roomMaxClipSec),
  );

  const hasStart = input.startSec !== undefined;
  const hasEnd = input.endSec !== undefined;

  if (hasStart !== hasEnd) {
    throw new MediaValidationError(
      "Both startSec and endSec must be provided when trimming video",
    );
  }

  const validSourceDuration =
    input.sourceDurationSec !== undefined &&
    input.sourceDurationSec !== null &&
    Number.isFinite(input.sourceDurationSec) &&
    input.sourceDurationSec > 0
      ? input.sourceDurationSec
      : null;

  if (!hasStart || !hasEnd) {
    const durationSec =
      validSourceDuration !== null
        ? Math.min(validSourceDuration, effectiveMaxSec)
        : effectiveMaxSec;
    return {
      startSec: 0,
      endSec: durationSec,
      durationSec,
      effectiveMaxSec,
    };
  }

  const startSec = input.startSec as number;
  const requestedEndSec = input.endSec as number;

  if (!Number.isFinite(startSec) || !Number.isFinite(requestedEndSec)) {
    throw new MediaValidationError("Trim timestamps must be finite numbers");
  }

  if (startSec < 0) {
    throw new MediaValidationError("startSec cannot be negative");
  }

  if (requestedEndSec <= startSec) {
    throw new MediaValidationError("endSec must be greater than startSec");
  }

  if (requestedEndSec - startSec + FLOAT_EPSILON < MIN_VIDEO_DURATION_SEC) {
    throw new MediaValidationError(
      `Clip duration must be at least ${MIN_VIDEO_DURATION_SEC}s`,
    );
  }

  if (validSourceDuration !== null && startSec >= validSourceDuration) {
    throw new MediaValidationError("startSec exceeds the media duration");
  }

  let clampedEnd = Math.min(requestedEndSec, startSec + effectiveMaxSec);
  if (validSourceDuration !== null) {
    clampedEnd = Math.min(clampedEnd, validSourceDuration);
  }

  const durationSec = Number(Math.max(0, clampedEnd - startSec).toFixed(3));
  if (durationSec + FLOAT_EPSILON < MIN_VIDEO_DURATION_SEC) {
    if (
      validSourceDuration !== null &&
      validSourceDuration < MIN_VIDEO_DURATION_SEC &&
      startSec === 0
    ) {
      return {
        startSec: 0,
        endSec: validSourceDuration,
        durationSec: validSourceDuration,
        effectiveMaxSec,
      };
    }
    throw new MediaValidationError(
      `Clip duration must be at least ${MIN_VIDEO_DURATION_SEC}s`,
    );
  }

  return {
    startSec,
    endSec: clampedEnd,
    durationSec,
    effectiveMaxSec,
  };
}

export interface ClampVoiceTrimInput {
  startSec?: number;
  endSec?: number;
  sourceDurationSec?: number | null;
  roomMaxVoiceSec: number;
}

export function clampVoiceTrimRange(
  input: ClampVoiceTrimInput,
): ClampedVideoTrim {
  const effectiveMaxSec = Math.max(
    MIN_VOICE_DURATION_SEC,
    Math.min(MAX_VOICE_DURATION_SEC, input.roomMaxVoiceSec),
  );
  return clampVideoTrimRange({
    startSec: input.startSec,
    endSec: input.endSec,
    sourceDurationSec: input.sourceDurationSec,
    roomMaxClipSec: effectiveMaxSec,
  });
}

export function clampVoiceDurationMs(
  durationSec: number,
  roomMaxVoiceSec: number,
): number {
  const maxSec = Math.max(
    MIN_VOICE_DURATION_SEC,
    Math.min(MAX_VOICE_DURATION_SEC, roomMaxVoiceSec),
  );
  const safeSec = Number.isFinite(durationSec) && durationSec > 0 ? durationSec : 1;
  return Math.max(200, Math.min(Math.round(safeSec * 1000), maxSec * 1000));
}

/**
 * Validates and resolves image/GIF display duration within 3..15s (default 5s).
 */
export function resolveImageDisplaySec(displaySec?: number): number {
  if (displaySec === undefined) {
    return DEFAULT_IMAGE_DISPLAY_SEC;
  }

  const parsed = imageDisplaySecSchema.safeParse(displaySec);
  if (!parsed.success) {
    const message =
      parsed.error.issues[0]?.message ??
      "Image/GIF display time must be between 3 and 15 seconds";
    throw new MediaValidationError(message);
  }

  return parsed.data;
}

/**
 * Computes an integer duration in milliseconds strictly bounded within
 * `[MIN_VIDEO_DURATION_SEC * 1000, min(MAX_VIDEO_DURATION_SEC, roomMaxClipSec) * 1000]`.
 */
export function clampVideoDurationMs(
  durationSec: number,
  roomMaxClipSec: number,
): number {
  const minMs = MIN_VIDEO_DURATION_SEC * 1000;
  const maxMs = Math.min(MAX_VIDEO_DURATION_SEC, roomMaxClipSec) * 1000;
  const rawMs = Math.round(durationSec * 1000);
  if (!Number.isFinite(rawMs)) {
    return minMs;
  }
  return Math.max(minMs, Math.min(maxMs, rawMs));
}

/**
 * Computes default preview trim range respecting `?t=` start timestamps and MAX_VIDEO_DURATION_SEC (300s) max clip length.
 */
export function computePreviewDefaultRange(
  durationSec: number | null,
  urlStartSec: number,
): { defaultStartSec: number; defaultEndSec: number } {
  const safeStart =
    Number.isFinite(urlStartSec) && urlStartSec >= 0 ? urlStartSec : 0;

  if (durationSec !== null && Number.isFinite(durationSec) && durationSec > 0) {
    if (safeStart >= durationSec) {
      return {
        defaultStartSec: 0,
        defaultEndSec: Math.min(durationSec, MAX_VIDEO_DURATION_SEC),
      };
    }
    if (
      durationSec - safeStart < MIN_VIDEO_DURATION_SEC &&
      durationSec >= MIN_VIDEO_DURATION_SEC
    ) {
      return {
        defaultStartSec: Math.max(0, durationSec - MIN_VIDEO_DURATION_SEC),
        defaultEndSec: durationSec,
      };
    }
    return {
      defaultStartSec: safeStart,
      defaultEndSec: Math.min(durationSec, safeStart + MAX_VIDEO_DURATION_SEC),
    };
  }

  return {
    defaultStartSec: safeStart,
    defaultEndSec: safeStart + MAX_VIDEO_DURATION_SEC,
  };
}

/**
 * Strips control characters, collapses whitespace, and caps titles at 255 characters.
 */
export function sanitizeTitle(
  rawTitle: string | null | undefined,
  fallback: string,
): string {
  const clean = (value: string): string =>
    value
      // eslint-disable-next-line no-control-regex
      .replace(/[\u0000-\u001f\u007f]/g, " ")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 255);

  if (typeof rawTitle === "string") {
    const cleaned = clean(rawTitle);
    if (cleaned.length > 0) {
      return cleaned;
    }
  }

  const cleanedFallback = clean(fallback);
  return cleanedFallback.length > 0 ? cleanedFallback : "Untitled media";
}

export interface ParsedByteRange {
  start: number;
  end: number;
}

/**
 * Parses a single-part HTTP `Range: bytes=...` header according to RFC 9110.
 * Returns `null` if the header is syntactically invalid or unsatisfiable.
 */
export function parseHttpByteRange(
  rangeHeader: string,
  fileSize: number,
): ParsedByteRange | null {
  if (fileSize <= 0) {
    return null;
  }

  const trimmed = rangeHeader.trim();
  if (!trimmed.toLowerCase().startsWith("bytes=")) {
    return null;
  }

  const spec = trimmed.slice("bytes=".length).trim();
  // Reject multi-range requests (contain commas)
  if (!spec || spec.includes(",")) {
    return null;
  }

  const match = /^(\d*)-(\d*)$/.exec(spec);
  if (!match) {
    return null;
  }

  const startStr = match[1] ?? "";
  const endStr = match[2] ?? "";

  if (startStr === "" && endStr === "") {
    return null;
  }

  // Suffix byte range: bytes=-<suffixLength>
  if (startStr === "") {
    const suffixLength = Number.parseInt(endStr, 10);
    if (!Number.isSafeInteger(suffixLength) || suffixLength <= 0) {
      return null;
    }
    const start = Math.max(0, fileSize - suffixLength);
    return { start, end: fileSize - 1 };
  }

  const start = Number.parseInt(startStr, 10);
  if (!Number.isSafeInteger(start) || start < 0 || start >= fileSize) {
    return null;
  }

  if (endStr === "") {
    return { start, end: fileSize - 1 };
  }

  const requestedEnd = Number.parseInt(endStr, 10);
  if (!Number.isSafeInteger(requestedEnd) || requestedEnd < start) {
    return null;
  }

  return {
    start,
    end: Math.min(requestedEnd, fileSize - 1),
  };
}

/**
 * Sanitizes external process stderr before server-side logging by stripping
 * control characters, filesystem paths, and auth/signature tokens.
 */
export function sanitizeStderrForLog(
  stderr: string,
  maxLength = 1000,
): string {
  if (!stderr) {
    return "";
  }

  let cleaned = stderr
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    // Redact Bearer / Basic auth headers and tokens
    .replace(
      /(authorization\s*:\s*(?:bearer|basic)\s+|bearer\s+)[^\s"']+/gi,
      "$1[REDACTED]",
    )
    // Redact sensitive query/header params (tokens, signatures, cookies, keys)
    .replace(
      /([?&;,\s])(token|access_token|auth|authorization|sig|lsig|signature|key|api_key|secret|password|cookie|session|loid)=([^&\s"']+)/gi,
      "$1$2=[REDACTED]",
    )
    // Redact file: URI paths
    .replace(/file:\/\/\/[^\s"']+/gi, "file:[path]")
    .replace(/file:\/[^\s"']+/gi, "file:[path]")
    // Redact Windows paths
    .replace(/[A-Za-z]:\\[^\s"']+/g, "[path]")
    // Redact Unix filesystem paths (preceded by boundary, never matching URLs like https://...)
    .replace(
      /(^|[\s"'=(,[])\/(?:app|tmp|home|opt|var|usr|etc|mnt|srv|root|proc|dev|run|private|Users|Volumes|internal)(?:\/[^\s"':;,)\]]*)*/g,
      "$1[path]",
    )
    .replace(/\s+/g, " ")
    .trim();

  if (maxLength > 3 && cleaned.length > maxLength) {
    cleaned = `${cleaned.slice(0, maxLength - 3)}...`;
  }

  return cleaned;
}

/**
 * Produces a safe, non-leaky error message suitable for WebSocket `media:status`
 * or REST error responses (never exposes local paths, shell output, or stack traces).
 */
export function sanitizePublicErrorMessage(err: unknown): string {
  if (err instanceof MediaHttpError) {
    return err.message.slice(0, 500);
  }

  if (err instanceof Error && err.name === "SsrfError") {
    return err.message.slice(0, 500);
  }

  if (err instanceof Error && err.name === "ProcessExecutionError") {
    const procErr = err as Error & {
      binary?: string;
      killed?: boolean;
      stderr?: string;
    };
    if (procErr.killed) {
      return "Media processing timed out";
    }
    const stderrLower = (procErr.stderr ?? "").toLowerCase();
    if (
      stderrLower.includes("larger than max-filesize") ||
      stderrLower.includes("file is larger")
    ) {
      return `Remote media exceeds the ${MAX_FILE_SIZE_MB} MB file size limit`;
    }
    if (procErr.binary === "yt-dlp") {
      if (
        stderrLower.includes("confirm you're not a bot") ||
        stderrLower.includes("confirm you\u2019re not a bot") ||
        stderrLower.includes("not a bot")
      ) {
        return "The provider requested bot verification (sign-in required) for this link";
      }
      if (
        stderrLower.includes("private video") ||
        stderrLower.includes("video is private") ||
        stderrLower.includes("private subreddit")
      ) {
        return "This video is private and cannot be fetched";
      }
      if (
        stderrLower.includes("confirm your age") ||
        stderrLower.includes("age-restricted") ||
        stderrLower.includes("inappropriate for some users")
      ) {
        return "This video is age-restricted and cannot be fetched";
      }
      if (
        stderrLower.includes("not available in your country") ||
        stderrLower.includes("blocked it in your country") ||
        stderrLower.includes("not made this video available in your country") ||
        stderrLower.includes("geo-restricted")
      ) {
        return "This video is region-blocked and unavailable from this server";
      }
      if (
        stderrLower.includes("live event") ||
        stderrLower.includes("is live") ||
        stderrLower.includes("premieres in")
      ) {
        return "Live streams and upcoming premieres cannot be clipped";
      }
      if (
        stderrLower.includes("video unavailable") ||
        stderrLower.includes("has been removed") ||
        stderrLower.includes("no longer available") ||
        stderrLower.includes("http error 404")
      ) {
        return "This video is unavailable or has been removed";
      }
      if (
        stderrLower.includes("[reddit]") &&
        (stderrLower.includes("account authentication is required") ||
          stderrLower.includes("unable to access the reddit api") ||
          stderrLower.includes("403") ||
          stderrLower.includes("blocked"))
      ) {
        return "Reddit blocked the request or requires login from this server";
      }
      if (
        stderrLower.includes("there is no video in this post") ||
        (stderrLower.includes("[instagram]") &&
          stderrLower.includes("no video in this post"))
      ) {
        return "This Instagram post does not contain a video";
      }
      if (
        stderrLower.includes("account authentication is required") ||
        stderrLower.includes("login required") ||
        stderrLower.includes("cookies-from-browser") ||
        stderrLower.includes("sign in to view") ||
        stderrLower.includes("requires authentication") ||
        stderrLower.includes("empty media response") ||
        stderrLower.includes("instagram api is not granting access")
      ) {
        return "This media requires account authentication and cannot be fetched";
      }
      if (
        stderrLower.includes("http error 429") ||
        stderrLower.includes("too many requests") ||
        stderrLower.includes("rate limit") ||
        stderrLower.includes("rate-limit")
      ) {
        return "The media provider is rate-limiting requests; please try again shortly";
      }
      if (
        stderrLower.includes("http error 403") ||
        stderrLower.includes("403 forbidden") ||
        stderrLower.includes("403: blocked") ||
        stderrLower.includes("returned 403")
      ) {
        return "Access to this media stream was denied by the provider (HTTP 403)";
      }
      if (
        stderrLower.includes("requested format is not available") ||
        stderrLower.includes("no video formats found") ||
        stderrLower.includes("no media found")
      ) {
        return "No compatible video format was found for this link";
      }
      if (stderrLower.includes("unsupported url")) {
        return "This link format is not supported by the media fetcher";
      }
      if (
        stderrLower.includes("syntaxerror") ||
        stderrLower.includes("invalid filter specification")
      ) {
        return "Internal media fetcher error while selecting video format";
      }
      return "Failed to fetch media from the provided link";
    }
    return "Failed to process media file";
  }

  return "Media processing failed";
}

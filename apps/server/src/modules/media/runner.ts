import { execFile as cpExecFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmod, copyFile, readdir, unlink } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { MAX_FILE_SIZE_MB } from "@media-share/shared";
import { z } from "zod";
import { sanitizeTitle } from "./limits.js";
import type { SafeMediaUrl } from "./ssrf.js";

export const PREVIEW_TIMEOUT_MS = 25_000;
export const PROBE_TIMEOUT_MS = 15_000;
export const DOWNLOAD_TIMEOUT_MS = 120_000;
export const TRANSCODE_TIMEOUT_MS = 120_000;
export const SANITIZE_IMAGE_TIMEOUT_MS = 45_000;

export const DEFAULT_MAX_BUFFER_BYTES = 5 * 1024 * 1024;

export const MAX_VIDEO_WIDTH = 854;
export const MAX_VIDEO_HEIGHT = 480;
export const MAX_VIDEO_FPS = 30;
export const MAX_IMAGE_DIMENSION = 720;
export const MAX_GIF_DIMENSION = 720;
export const MAX_AVATAR_DIMENSION = 256;
export const FFMPEG_THREADS = Math.max(
  1,
  Math.min(
    4,
    typeof os.availableParallelism === "function"
      ? os.availableParallelism()
      : os.cpus().length || 2,
  ),
);

const BASE_YTDLP_EXTRACTORS =
  "youtube,youtube:clip,youtubeytbe,tiktok,vm.tiktok,reddit,facebook,facebook:reel,facebookredirecturl,facebookpluginsvideo,instagram,instagram:story";

/**
 * Strictly restricts yt-dlp to the supported provider extractors and disables
 * the generic HTML scraper whenever the redirect resolver has produced a
 * canonical provider URL.
 */
export const ALLOWED_YTDLP_EXTRACTORS = `${BASE_YTDLP_EXTRACTORS},-generic`;

/**
 * Allows the generic extractor alongside supported provider extractors for
 * shortlinks, share links, and direct v.redd.it HLS/DASH playlist fallbacks.
 */
export const ALLOWED_YTDLP_EXTRACTORS_WITH_GENERIC = `${BASE_YTDLP_EXTRACTORS},generic`;

/**
 * Strictly requires HTTPS stream URLs (`url^='https://'`) and prefers <=480p <=30fps
 * streams directly at download time (matching MAX_VIDEO_HEIGHT=480) to minimize
 * download size and decode/encode work. Includes portrait 9:16 tiers
 * (`<=480x854`, `<=576x1024`, `<=720x1280`) so TikTok/Reels/Shorts/vertical Reddit
 * clips do not fall through to unbounded streams. Prefers VP9+Opus when available
 * so ffmpeg can stream-copy video without re-encoding, with clean fallbacks to
 * <=720p and video-only silent clips.
 */
export const HTTPS_YTDLP_FORMAT_SELECTOR = [
  "bv*[url^='https://'][height<=480][fps<=30][vcodec^='vp9']+ba[url^='https://'][acodec^='opus']",
  "bv*[url^='https://'][height<=480][fps<=30][vcodec^='vp9']+ba[url^='https://']",
  "bv*[url^='https://'][height<=480][fps<=30]+ba[url^='https://']",
  "bv*[url^='https://'][height<=480]+ba[url^='https://']",
  "b[url^='https://'][height<=480]",
  "bv*[url^='https://'][width<=480][height<=854][fps<=30][vcodec^='vp9']+ba[url^='https://'][acodec^='opus']",
  "bv*[url^='https://'][width<=480][height<=854][fps<=30]+ba[url^='https://']",
  "bv*[url^='https://'][width<=480][height<=854]+ba[url^='https://']",
  "b[url^='https://'][width<=480][height<=854]",
  "bv*[url^='https://'][width<=576][height<=1024][fps<=30]+ba[url^='https://']",
  "bv*[url^='https://'][width<=576][height<=1024]+ba[url^='https://']",
  "b[url^='https://'][width<=576][height<=1024]",
  "bv*[url^='https://'][height<=720][fps<=30]+ba[url^='https://']",
  "bv*[url^='https://'][height<=720]+ba[url^='https://']",
  "b[url^='https://'][height<=720]",
  "bv*[url^='https://'][width<=720][height<=1280][fps<=30]+ba[url^='https://']",
  "bv*[url^='https://'][width<=720][height<=1280]+ba[url^='https://']",
  "b[url^='https://'][width<=720][height<=1280]",
  "bv*[url^='https://']+ba[url^='https://']",
  "b[url^='https://']",
  "bv*[url^='https://'][height<=480][fps<=30]",
  "bv*[url^='https://'][height<=480]",
  "bv*[url^='https://'][width<=480][height<=854][fps<=30]",
  "bv*[url^='https://'][width<=480][height<=854]",
  "bv*[url^='https://'][width<=576][height<=1024][fps<=30]",
  "bv*[url^='https://'][width<=576][height<=1024]",
  "bv*[url^='https://'][height<=720][fps<=30]",
  "bv*[url^='https://'][height<=720]",
  "bv*[url^='https://'][width<=720][height<=1280][fps<=30]",
  "bv*[url^='https://'][width<=720][height<=1280]",
  "bv*[url^='https://']",
].join("/");

export const YTDLP_CONCURRENT_FRAGMENTS = 4;

const SHORTLINK_HOSTS = new Set([
  "redd.it",
  "v.redd.it",
  "fb.watch",
  "fb.com",
  "vm.tiktok.com",
  "vt.tiktok.com",
  "instagr.am",
]);

export function isShortlinkFallbackUrl(safeUrl: SafeMediaUrl): boolean {
  if (SHORTLINK_HOSTS.has(safeUrl.hostname)) {
    return true;
  }
  let pathname = "";
  try {
    pathname = new URL(safeUrl.href).pathname;
  } catch {
    pathname = safeUrl.href;
  }
  if (safeUrl.provider === "reddit") {
    return (
      /^\/(?:r|user)\/[^/]+\/s\/[^/?#]+/i.test(pathname) ||
      /^\/video\/[a-z0-9_-]+/i.test(pathname)
    );
  }
  if (safeUrl.provider === "facebook") {
    return /\/share\/[rvp]\//i.test(pathname);
  }
  return safeUrl.provider === "instagram" && /^\/share\//i.test(pathname);
}

export function isDirectVReddItPlaylistUrl(rawHref: string): boolean {
  try {
    const parsed = new URL(rawHref);
    const host = parsed.hostname.toLowerCase().replace(/\.+$/, "");
    return (
      host === "v.redd.it" &&
      /^\/[a-zA-Z0-9_-]{6,32}\/(?:HLSPlaylist\.m3u8|DASHPlaylist\.mpd)$/i.test(
        parsed.pathname,
      )
    );
  } catch {
    return false;
  }
}

export function extractVReddItVideoId(rawHref: string): string | null {
  try {
    const parsed = new URL(rawHref);
    const host = parsed.hostname.toLowerCase().replace(/\.+$/, "");
    if (host === "v.redd.it") {
      const match =
        /^\/([a-zA-Z0-9_-]{6,32})(?:\/(?:HLSPlaylist\.m3u8|DASHPlaylist\.mpd))?\/?$/i.exec(
          parsed.pathname,
        );
      return match?.[1] ?? null;
    }
    if (host === "reddit.com" || host.endsWith(".reddit.com")) {
      const match = /^\/video\/([a-zA-Z0-9_-]{6,32})\/?$/i.exec(
        parsed.pathname,
      );
      return match?.[1] ?? null;
    }
    return null;
  } catch {
    return null;
  }
}

export function buildVReddItFallbackUrls(videoId: string): readonly string[] {
  return [
    `https://v.redd.it/${videoId}/HLSPlaylist.m3u8`,
    `https://v.redd.it/${videoId}/DASHPlaylist.mpd`,
  ];
}

export interface ExecFileCallOptions {
  timeoutMs: number;
  maxBufferBytes?: number;
  cwd?: string;
}

export interface ExecFileOutput {
  stdout: string;
  stderr: string;
}

export interface MediaProcessRunner {
  execFile: (
    binary: string,
    args: readonly string[],
    options: ExecFileCallOptions,
  ) => Promise<ExecFileOutput>;
}

export class ProcessExecutionError extends Error {
  readonly binary: string;
  readonly exitCode: number | null;
  readonly killed: boolean;
  readonly stderr: string;

  constructor(
    binary: string,
    message: string,
    exitCode: number | null,
    killed: boolean,
    stderr: string,
  ) {
    super(message);
    this.name = "ProcessExecutionError";
    this.binary = binary;
    this.exitCode = exitCode;
    this.killed = killed;
    this.stderr = stderr;
  }
}

/**
 * Production external process runner built strictly on `child_process.execFile`
 * with `shell: false`, explicit timeouts, and `maxBuffer` limits.
 */
export const defaultProcessRunner: MediaProcessRunner = {
  execFile(binary, args, options) {
    return new Promise<ExecFileOutput>((resolve, reject) => {
      cpExecFile(
        binary,
        [...args],
        {
          shell: false,
          timeout: options.timeoutMs,
          maxBuffer: options.maxBufferBytes ?? DEFAULT_MAX_BUFFER_BYTES,
          cwd: options.cwd,
          windowsHide: true,
          encoding: "utf8",
        },
        (error, stdout, stderr) => {
          if (error) {
            const exitCode = typeof error.code === "number" ? error.code : null;
            reject(
              new ProcessExecutionError(
                binary,
                error.message,
                exitCode,
                Boolean(error.killed),
                stderr,
              ),
            );
            return;
          }
          resolve({ stdout, stderr });
        },
      );
    });
  },
};

export function formatSecondsArg(seconds: number): string {
  const clamped = Math.max(0, Number.isFinite(seconds) ? seconds : 0);
  return Number(clamped.toFixed(3)).toString();
}

export const YTDLP_IMPERSONATE_TARGET = "chrome";

export function shouldImpersonateYtDlp(safeUrl: SafeMediaUrl): boolean {
  return (
    safeUrl.provider === "reddit" && !isDirectVReddItPlaylistUrl(safeUrl.href)
  );
}

const IMPERSONATION_FALLBACK_RE =
  /impersonate target .* is not available|no impersonate target|no such option:\s*--impersonate|impersonation is not available|missing dependencies required to support this target|curl:\s*\(6\)/i;

async function execYtDlpWithOptionalImpersonate(
  runner: MediaProcessRunner,
  safeUrl: SafeMediaUrl,
  buildArgs: (useImpersonate: boolean) => string[],
  options: ExecFileCallOptions,
): Promise<ExecFileOutput> {
  const shouldTryImpersonate = shouldImpersonateYtDlp(safeUrl);

  try {
    return await runner.execFile(
      "yt-dlp",
      buildArgs(shouldTryImpersonate),
      options,
    );
  } catch (err) {
    if (
      shouldTryImpersonate &&
      err instanceof ProcessExecutionError &&
      !err.killed &&
      IMPERSONATION_FALLBACK_RE.test(err.stderr)
    ) {
      return await runner.execFile("yt-dlp", buildArgs(false), options);
    }
    throw err;
  }
}

const ytdlpMetadataSchema = z
  .object({
    title: z.unknown().optional(),
    duration: z.unknown().optional(),
    thumbnail: z.unknown().optional(),
  })
  .passthrough();

const httpsThumbnailUrlSchema = z
  .string()
  .trim()
  .url()
  .refine((value) => {
    try {
      return new URL(value).protocol === "https:";
    } catch {
      return false;
    }
  });

export interface LinkMetadataResult {
  title: string;
  durationSec: number | null;
  thumbnailUrl: string | null;
}

export interface YtDlpExecutionOptions {
  cookiesFile?: string;
  onCookiesReadError?: (errorCode: string) => void;
  knownDurationSec?: number | null;
}

export interface YtDlpArgBuildOptions {
  useImpersonate?: boolean;
  cookiesPath?: string | null;
  knownDurationSec?: number | null;
}

export function buildYtDlpMetadataArgs(
  safeUrl: SafeMediaUrl,
  options: YtDlpArgBuildOptions = {},
): string[] {
  const extractors = isShortlinkFallbackUrl(safeUrl)
    ? ALLOWED_YTDLP_EXTRACTORS_WITH_GENERIC
    : ALLOWED_YTDLP_EXTRACTORS;
  const useImpersonate =
    options.useImpersonate ?? shouldImpersonateYtDlp(safeUrl);

  const args: string[] = [
    "--ignore-config",
    "--dump-single-json",
    "--no-playlist",
    "--no-warnings",
    "--skip-download",
    "--no-check-formats",
    "--js-runtimes",
    "node",
    "--socket-timeout",
    "15",
    "--retries",
    "2",
    "--use-extractors",
    extractors,
  ];
  if (safeUrl.provider === "youtube") {
    args.push("--extractor-args", "youtube:skip=translated_subs");
  }
  if (useImpersonate) {
    args.push("--impersonate", YTDLP_IMPERSONATE_TARGET);
  }
  if (options.cookiesPath) {
    args.push("--cookies", options.cookiesPath);
  }
  args.push("--", safeUrl.href);
  return args;
}

export function buildYtDlpDownloadArgs(
  safeUrl: SafeMediaUrl,
  startSec: number,
  endSec: number,
  outputTemplate: string,
  options: YtDlpArgBuildOptions = {},
): string[] {
  const sectionSpec = `*${formatSecondsArg(startSec)}-${formatSecondsArg(endSec)}`;
  const coversFullClip =
    typeof options.knownDurationSec === "number" &&
    Number.isFinite(options.knownDurationSec) &&
    options.knownDurationSec > 0 &&
    startSec <= 0.05 &&
    endSec >= options.knownDurationSec - 0.25;
  const extractors = isShortlinkFallbackUrl(safeUrl)
    ? ALLOWED_YTDLP_EXTRACTORS_WITH_GENERIC
    : ALLOWED_YTDLP_EXTRACTORS;
  const useImpersonate =
    options.useImpersonate ?? shouldImpersonateYtDlp(safeUrl);

  const args: string[] = [
    "--ignore-config",
    "--no-playlist",
    "--no-warnings",
    "--js-runtimes",
    "node",
    "--socket-timeout",
    "15",
    "--retries",
    "2",
    "--concurrent-fragments",
    String(YTDLP_CONCURRENT_FRAGMENTS),
  ];
  if (!coversFullClip) {
    args.push("--download-sections", sectionSpec);
  }
  args.push(
    "--max-filesize",
    `${MAX_FILE_SIZE_MB}M`,
    "-f",
    HTTPS_YTDLP_FORMAT_SELECTOR,
    "--use-extractors",
    extractors,
  );
  if (safeUrl.provider === "youtube") {
    args.push("--extractor-args", "youtube:skip=translated_subs");
  }
  if (useImpersonate) {
    args.push("--impersonate", YTDLP_IMPERSONATE_TARGET);
  }
  if (options.cookiesPath) {
    args.push("--cookies", options.cookiesPath);
  }
  args.push("-o", outputTemplate, "--", safeUrl.href);
  return args;
}

/**
 * Copies a configured (potentially read-only mounted) cookies.txt file to a
 * private `0600` per-invocation file in `os.tmpdir()` so yt-dlp can read/refresh
 * cookies inside a `read_only: true` Docker container without mutating the
 * source mount. Silently degrades to `null` if the configured file cannot be read.
 */
async function withTemporaryCookiesCopy<T>(
  cookiesFile: string | undefined,
  onCookiesReadError: ((errorCode: string) => void) | undefined,
  fn: (tempCookiesPath: string | null) => Promise<T>,
): Promise<T> {
  const trimmed = cookiesFile?.trim();
  if (!trimmed) {
    return fn(null);
  }

  const tempPath = path.join(os.tmpdir(), `ytdlp-cookies-${randomUUID()}.txt`);
  try {
    await copyFile(trimmed, tempPath);
    await chmod(tempPath, 0o600);
  } catch (err) {
    const code =
      err &&
      typeof err === "object" &&
      "code" in err &&
      typeof err.code === "string"
        ? err.code
        : "UNKNOWN";
    onCookiesReadError?.(code);
    await unlink(tempPath).catch(() => undefined);
    return fn(null);
  }

  try {
    return await fn(tempPath);
  } finally {
    await unlink(tempPath).catch(() => undefined);
  }
}

export async function fetchLinkMetadata(
  runner: MediaProcessRunner,
  safeUrl: SafeMediaUrl,
  options: YtDlpExecutionOptions = {},
): Promise<LinkMetadataResult> {
  const { stdout } = await withTemporaryCookiesCopy(
    options.cookiesFile,
    options.onCookiesReadError,
    (tempCookiesPath) =>
      execYtDlpWithOptionalImpersonate(
        runner,
        safeUrl,
        (useImpersonate) =>
          buildYtDlpMetadataArgs(safeUrl, {
            useImpersonate,
            cookiesPath: tempCookiesPath,
          }),
        {
          timeoutMs: PREVIEW_TIMEOUT_MS,
          maxBufferBytes: DEFAULT_MAX_BUFFER_BYTES,
        },
      ),
  );

  let rawJson: unknown;
  try {
    rawJson = JSON.parse(stdout);
  } catch {
    throw new ProcessExecutionError(
      "yt-dlp",
      "Invalid JSON returned by yt-dlp",
      null,
      false,
      "",
    );
  }

  const parsed = ytdlpMetadataSchema.safeParse(rawJson);
  if (!parsed.success) {
    throw new ProcessExecutionError(
      "yt-dlp",
      "Unexpected metadata structure returned by yt-dlp",
      null,
      false,
      "",
    );
  }

  const rawTitle =
    typeof parsed.data.title === "string" ? parsed.data.title : undefined;
  const title = sanitizeTitle(rawTitle, safeUrl.hostname);

  const rawDuration = parsed.data.duration;
  const durationSec =
    typeof rawDuration === "number" &&
    Number.isFinite(rawDuration) &&
    rawDuration > 0
      ? rawDuration
      : null;

  const rawThumbnail = parsed.data.thumbnail;
  const thumbnailParse =
    typeof rawThumbnail === "string"
      ? httpsThumbnailUrlSchema.safeParse(rawThumbnail)
      : null;
  const thumbnailUrl = thumbnailParse?.success ? thumbnailParse.data : null;

  return {
    title,
    durationSec,
    thumbnailUrl,
  };
}

export async function downloadLinkSection(
  runner: MediaProcessRunner,
  safeUrl: SafeMediaUrl,
  startSec: number,
  endSec: number,
  outputDir: string,
  options: YtDlpExecutionOptions = {},
): Promise<string> {
  const outputTemplate = path.join(outputDir, "source.%(ext)s");

  await withTemporaryCookiesCopy(
    options.cookiesFile,
    options.onCookiesReadError,
    (tempCookiesPath) =>
      execYtDlpWithOptionalImpersonate(
        runner,
        safeUrl,
        (useImpersonate) =>
          buildYtDlpDownloadArgs(safeUrl, startSec, endSec, outputTemplate, {
            useImpersonate,
            cookiesPath: tempCookiesPath,
            knownDurationSec: options.knownDurationSec,
          }),
        {
          timeoutMs: DOWNLOAD_TIMEOUT_MS,
          maxBufferBytes: DEFAULT_MAX_BUFFER_BYTES,
        },
      ),
  );

  const entries = await readdir(outputDir);
  const candidate = entries
    .filter(
      (name) =>
        !name.endsWith(".part") &&
        !name.endsWith(".ytdl") &&
        !name.endsWith(".tmp") &&
        !name.endsWith(".json"),
    )
    .sort()[0];

  if (!candidate) {
    throw new ProcessExecutionError(
      "yt-dlp",
      "yt-dlp finished without producing a media file",
      null,
      false,
      "",
    );
  }

  return path.join(outputDir, candidate);
}

const ffprobeJsonSchema = z
  .object({
    format: z
      .object({
        duration: z.union([z.string(), z.number()]).optional(),
      })
      .passthrough()
      .optional(),
    streams: z
      .array(
        z
          .object({
            codec_type: z.string().optional(),
            codec_name: z.string().optional(),
            width: z.union([z.number(), z.string()]).optional(),
            height: z.union([z.number(), z.string()]).optional(),
            pix_fmt: z.string().optional(),
            avg_frame_rate: z.string().optional(),
            r_frame_rate: z.string().optional(),
          })
          .passthrough(),
      )
      .optional(),
  })
  .passthrough();

export interface ProbedVideoStreamInfo {
  codecName: string | null;
  width: number | null;
  height: number | null;
  pixFmt: string | null;
  fps: number | null;
}

export interface ProbedMediaInfo {
  durationSec: number | null;
  hasAudio: boolean | null;
  video: ProbedVideoStreamInfo | null;
}

function parseOptionalPositiveInt(value: unknown): number | null {
  const num =
    typeof value === "number"
      ? value
      : typeof value === "string"
        ? Number.parseInt(value, 10)
        : Number.NaN;
  return Number.isFinite(num) && num > 0 ? num : null;
}

function parseFrameRate(raw: string | undefined): number | null {
  if (!raw) {
    return null;
  }
  const trimmed = raw.trim();
  if (!trimmed || trimmed === "0/0") {
    return null;
  }
  const slashIdx = trimmed.indexOf("/");
  if (slashIdx === -1) {
    const num = Number.parseFloat(trimmed);
    return Number.isFinite(num) && num > 0 ? num : null;
  }
  const numerator = Number.parseFloat(trimmed.slice(0, slashIdx));
  const denominator = Number.parseFloat(trimmed.slice(slashIdx + 1));
  if (
    !Number.isFinite(numerator) ||
    !Number.isFinite(denominator) ||
    numerator <= 0 ||
    denominator <= 0
  ) {
    return null;
  }
  return numerator / denominator;
}

export function canStreamCopyVp9Video(
  video: ProbedVideoStreamInfo | null | undefined,
  startSec?: number,
): boolean {
  if (!video) {
    return false;
  }
  if (startSec !== undefined && startSec > 0) {
    return false;
  }
  if (video.codecName?.toLowerCase() !== "vp9") {
    return false;
  }
  if (video.pixFmt?.toLowerCase() !== "yuv420p") {
    return false;
  }
  if (
    video.width === null ||
    video.height === null ||
    video.width <= 0 ||
    video.height <= 0
  ) {
    return false;
  }
  const fitsLandscape =
    video.width <= MAX_VIDEO_WIDTH && video.height <= MAX_VIDEO_HEIGHT;
  const fitsPortrait =
    video.width <= MAX_VIDEO_HEIGHT && video.height <= MAX_VIDEO_WIDTH;
  if (!fitsLandscape && !fitsPortrait) {
    return false;
  }
  if (video.fps === null || video.fps <= 0 || video.fps > MAX_VIDEO_FPS + 0.5) {
    return false;
  }
  return true;
}

export async function probeMediaInfo(
  runner: MediaProcessRunner,
  filePath: string,
): Promise<ProbedMediaInfo> {
  const args = [
    "-v",
    "error",
    "-probesize",
    "1048576",
    "-analyzeduration",
    "1500000",
    "-show_entries",
    "format=duration:stream=codec_type,codec_name,width,height,pix_fmt,avg_frame_rate,r_frame_rate",
    "-of",
    "json",
    filePath,
  ] as const;

  try {
    const { stdout } = await runner.execFile("ffprobe", args, {
      timeoutMs: PROBE_TIMEOUT_MS,
      maxBufferBytes: 1024 * 1024,
    });

    const trimmed = stdout.trim();
    if (!trimmed) {
      return { durationSec: null, hasAudio: null, video: null };
    }

    // Backwards-compatible parse if a mocked ffprobe returns plain numeric duration
    if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
      const numeric = Number.parseFloat(trimmed);
      return {
        durationSec: Number.isFinite(numeric) && numeric > 0 ? numeric : null,
        hasAudio: null,
        video: null,
      };
    }

    const rawJson: unknown = JSON.parse(trimmed);
    const parsed = ffprobeJsonSchema.safeParse(rawJson);
    if (!parsed.success) {
      return { durationSec: null, hasAudio: null, video: null };
    }

    const rawDuration = parsed.data.format?.duration;
    const durationNum =
      typeof rawDuration === "number"
        ? rawDuration
        : typeof rawDuration === "string"
          ? Number.parseFloat(rawDuration)
          : Number.NaN;
    const durationSec =
      Number.isFinite(durationNum) && durationNum > 0 ? durationNum : null;

    const streams = parsed.data.streams;
    const hasAudio =
      streams !== undefined
        ? streams.some((stream) => stream.codec_type === "audio")
        : null;

    const videoStream = streams?.find(
      (stream) => stream.codec_type === "video",
    );
    const video: ProbedVideoStreamInfo | null = videoStream
      ? {
          codecName:
            typeof videoStream.codec_name === "string"
              ? videoStream.codec_name
              : null,
          width: parseOptionalPositiveInt(videoStream.width),
          height: parseOptionalPositiveInt(videoStream.height),
          pixFmt:
            typeof videoStream.pix_fmt === "string"
              ? videoStream.pix_fmt
              : null,
          fps:
            parseFrameRate(videoStream.avg_frame_rate) ??
            parseFrameRate(videoStream.r_frame_rate),
        }
      : null;

    return { durationSec, hasAudio, video };
  } catch {
    return { durationSec: null, hasAudio: null, video: null };
  }
}

export async function probeMediaDurationSec(
  runner: MediaProcessRunner,
  filePath: string,
): Promise<number | null> {
  const info = await probeMediaInfo(runner, filePath);
  return info.durationSec;
}

export interface TranscodeVideoOptions {
  startSec?: number;
  durationSec: number;
  /**
   * When explicitly `false`, passes `-an` so `loudnorm` is skipped on
   * silent/video-only streams (e.g. 4K no-audio clips).
   */
  hasAudio?: boolean | null;
  /**
   * Optional probed video stream metadata. When the input is already
   * compliant VP9 (`<=854x480` landscape or `<=480x854` portrait, `<=30fps`,
   * `yuv420p`) and no startSec trim is required, ffmpeg stream-copies video
   * (`-c:v copy`) instead of re-encoding, cutting processing time from seconds
   * to milliseconds.
   */
  video?: ProbedVideoStreamInfo | null;
}

function buildTranscodeArgs(
  inputPath: string,
  outputPath: string,
  options: TranscodeVideoOptions,
  useLoudnorm: boolean,
): string[] {
  const args: string[] = [
    "-nostdin",
    "-y",
    "-loglevel",
    "error",
    "-fflags",
    "+genpts",
  ];

  if (options.startSec !== undefined && options.startSec > 0) {
    args.push("-ss", formatSecondsArg(options.startSec));
  }

  const streamCopyVideo = canStreamCopyVp9Video(
    options.video,
    options.startSec,
  );

  args.push(
    "-threads",
    String(FFMPEG_THREADS),
    "-i",
    inputPath,
    "-t",
    formatSecondsArg(options.durationSec),
    "-map",
    "0:v:0",
  );

  if (options.hasAudio === false) {
    args.push("-an");
  } else {
    args.push("-map", "0:a:0?");
  }

  args.push("-map_metadata", "-1");

  if (streamCopyVideo) {
    args.push("-c:v", "copy");
  } else {
    const videoFilter = `setpts=PTS-STARTPTS,fps=fps=min(${MAX_VIDEO_FPS}\\,if(gt(source_fps\\,0)\\,source_fps\\,${MAX_VIDEO_FPS})),scale='min(${MAX_VIDEO_WIDTH},iw)':'min(${MAX_VIDEO_HEIGHT},ih)':force_original_aspect_ratio=decrease:force_divisible_by=2`;
    args.push(
      "-vf",
      videoFilter,
      "-pix_fmt",
      "yuv420p",
      "-c:v",
      "libvpx-vp9",
      "-b:v",
      "1M",
      "-maxrate",
      "1500k",
      "-bufsize",
      "3000k",
      "-crf",
      "33",
      "-deadline",
      "realtime",
      "-cpu-used",
      "8",
      "-row-mt",
      "1",
      "-tile-columns",
      FFMPEG_THREADS <= 2 ? "1" : "2",
      "-threads",
      String(FFMPEG_THREADS),
      "-g",
      "60",
      "-lag-in-frames",
      "0",
      "-frame-parallel",
      "1",
      "-auto-alt-ref",
      "0",
    );
  }

  if (options.hasAudio !== false) {
    args.push(
      "-af",
      useLoudnorm
        ? "asetpts=PTS-STARTPTS,loudnorm=I=-16:TP=-1.5:LRA=11"
        : "asetpts=PTS-STARTPTS,aresample=48000",
      "-c:a",
      "libopus",
      "-ar",
      "48000",
      "-b:a",
      "96k",
    );
  }

  args.push(
    "-reserve_index_space",
    "16384",
    "-cluster_time_limit",
    "1500",
    "-f",
    "webm",
    outputPath,
  );
  return args;
}

export async function transcodeVideoToWebm(
  runner: MediaProcessRunner,
  inputPath: string,
  outputPath: string,
  options: TranscodeVideoOptions,
): Promise<void> {
  const useLoudnorm = options.hasAudio !== false;
  const args = buildTranscodeArgs(inputPath, outputPath, options, useLoudnorm);

  try {
    await runner.execFile("ffmpeg", args, {
      timeoutMs: TRANSCODE_TIMEOUT_MS,
      maxBufferBytes: DEFAULT_MAX_BUFFER_BYTES,
    });
  } catch (err) {
    // If single-pass loudnorm fails on an unusual/ultra-short audio track, retry once
    // with safe resampling so the clip still encodes reliably.
    if (
      useLoudnorm &&
      err instanceof ProcessExecutionError &&
      !err.killed
    ) {
      const fallbackArgs = buildTranscodeArgs(
        inputPath,
        outputPath,
        options,
        false,
      );
      await runner.execFile("ffmpeg", fallbackArgs, {
        timeoutMs: TRANSCODE_TIMEOUT_MS,
        maxBufferBytes: DEFAULT_MAX_BUFFER_BYTES,
      });
      return;
    }
    throw err;
  }
}

export interface TranscodeAudioOptions {
  startSec?: number;
  durationSec: number;
}

function buildTranscodeAudioArgs(
  inputPath: string,
  outputPath: string,
  options: TranscodeAudioOptions,
  useLoudnorm: boolean,
): string[] {
  const args: string[] = ["-nostdin", "-y", "-loglevel", "error"];

  if (options.startSec !== undefined && options.startSec > 0) {
    args.push("-ss", formatSecondsArg(options.startSec));
  }

  args.push(
    "-threads",
    "1",
    "-i",
    inputPath,
    "-t",
    formatSecondsArg(options.durationSec),
    "-vn",
    "-map",
    "0:a:0",
    "-map_metadata",
    "-1",
    "-af",
    useLoudnorm ? "loudnorm=I=-16:TP=-1.5:LRA=11" : "aresample=48000",
    "-c:a",
    "libopus",
    "-ar",
    "48000",
    "-b:a",
    "64k",
    "-reserve_index_space",
    "4096",
    "-cluster_time_limit",
    "1500",
    "-f",
    "webm",
    outputPath,
  );
  return args;
}

export async function transcodeAudioToWebm(
  runner: MediaProcessRunner,
  inputPath: string,
  outputPath: string,
  options: TranscodeAudioOptions,
): Promise<void> {
  const args = buildTranscodeAudioArgs(inputPath, outputPath, options, true);
  try {
    await runner.execFile("ffmpeg", args, {
      timeoutMs: TRANSCODE_TIMEOUT_MS,
      maxBufferBytes: DEFAULT_MAX_BUFFER_BYTES,
    });
  } catch (err) {
    if (err instanceof ProcessExecutionError && !err.killed) {
      const fallbackArgs = buildTranscodeAudioArgs(
        inputPath,
        outputPath,
        options,
        false,
      );
      await runner.execFile("ffmpeg", fallbackArgs, {
        timeoutMs: TRANSCODE_TIMEOUT_MS,
        maxBufferBytes: DEFAULT_MAX_BUFFER_BYTES,
      });
      return;
    }
    throw err;
  }
}

export interface SanitizeImageOptions {
  maxDimension?: number;
  quality?: number;
}

export async function sanitizeImageOrGif(
  runner: MediaProcessRunner,
  inputPath: string,
  outputPath: string,
  kind: "image" | "gif",
  options: SanitizeImageOptions = {},
): Promise<void> {
  const maxDim =
    options.maxDimension ??
    (kind === "gif" ? MAX_GIF_DIMENSION : MAX_IMAGE_DIMENSION);
  const quality = options.quality ?? 85;
  const scaleFilter = `scale='min(${maxDim},iw)':'min(${maxDim},ih)':force_original_aspect_ratio=decrease`;
  const imageThreads = String(Math.min(2, FFMPEG_THREADS));

  const args: string[] =
    kind === "gif"
      ? [
          "-nostdin",
          "-y",
          "-loglevel",
          "error",
          "-threads",
          imageThreads,
          "-i",
          inputPath,
          "-map",
          "0:v:0",
          "-map_metadata",
          "-1",
          "-vf",
          `${scaleFilter},split[s0][s1];[s0]palettegen=max_colors=128:stats_mode=diff[p];[s1][p]paletteuse=dither=bayer:bayer_scale=3:diff_mode=rectangle`,
          "-loop",
          "0",
          "-f",
          "gif",
          outputPath,
        ]
      : [
          "-nostdin",
          "-y",
          "-loglevel",
          "error",
          "-threads",
          imageThreads,
          "-i",
          inputPath,
          "-map",
          "0:v:0",
          "-map_metadata",
          "-1",
          "-frames:v",
          "1",
          "-vf",
          scaleFilter,
          "-c:v",
          "libwebp",
          "-quality",
          String(quality),
          outputPath,
        ];

  await runner.execFile("ffmpeg", args, {
    timeoutMs: SANITIZE_IMAGE_TIMEOUT_MS,
    maxBufferBytes: DEFAULT_MAX_BUFFER_BYTES,
  });
}

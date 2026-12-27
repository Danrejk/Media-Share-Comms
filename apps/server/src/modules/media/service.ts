import { randomUUID } from "node:crypto";
import { copyFile, mkdir, rm, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  CHAT_MESSAGE_MAX_LENGTH,
  MAX_FILE_SIZE_BYTES,
  MAX_FILE_SIZE_MB,
  MAX_VOICE_FILE_SIZE_BYTES,
  MAX_VOICE_FILE_SIZE_MB,
  RADIO_MAP_ROOM_SLUG,
  ROOM_MEDIA_RETENTION_LIMIT,
  chatAudioAttachmentSchema,
  enqueueJobResponseSchema,
  enqueueMediaResponseSchema,
  linkPreviewResponseSchema,
  queueEntrySchema,
  uploadMediaFieldsSchema,
  uploadMediaResponseSchema,
  wsServerMediaStatusSchema,
  type ChatAudioAttachment,
  type EnqueueJobResponse,
  type EnqueueMediaResponse,
  type LinkPreviewResponse,
  type MediaSender,
  type QueueEntry,
  type RoomHistoryResponse,
  type UploadMediaResponse,
  type WsServerMediaStatus,
} from "@media-share/shared";
import type { FastifyBaseLogger } from "fastify";
import type { ServerEventBus } from "../../types.js";
import {
  MediaHttpError,
  MediaValidationError,
  clampVideoDurationMs,
  clampVideoTrimRange,
  clampVoiceDurationMs,
  clampVoiceTrimRange,
  computePreviewDefaultRange,
  resolveImageDisplaySec,
  sanitizePublicErrorMessage,
  sanitizeStderrForLog,
  sanitizeTitle,
} from "./limits.js";
import {
  StoragePathError,
  detectAudioFileMagicBytes,
  detectMediaFileMagicBytes,
  ensureStorageDirectories,
  generateSafeMediaFilename,
  resolveSafeStoragePath,
  safeUnlink,
} from "./magicBytes.js";
import {
  toMediaItemSummary,
  toQueueEntryDto,
  type MediaRepository,
  type RoomAccessRecord,
} from "./repository.js";
import { safeUnlinkStoredFile } from "./retention.js";
import {
  ProcessExecutionError,
  buildVReddItFallbackUrls,
  downloadLinkSection,
  extractVReddItVideoId,
  fetchLinkMetadata,
  probeMediaDurationSec,
  probeMediaInfo,
  sanitizeImageOrGif,
  transcodeAudioToWebm,
  transcodeVideoToWebm,
  type LinkMetadataResult,
  type MediaProcessRunner,
} from "./runner.js";
import {
  assertSafeMediaUrl,
  defaultRedirectFetch,
  parseTimestampSecFromUrl,
  resolveSafeMediaRedirects,
  type DnsLookupFn,
  type RedirectFetchFn,
  type SafeMediaUrl,
} from "./ssrf.js";

const PREVIEW_CACHE_MAX_ENTRIES = 64;
const PREVIEW_CACHE_TTL_MS = 5 * 60 * 1000;
const PROCESSED_LINK_CACHE_MAX_ENTRIES = 48;
const PROCESSED_LINK_CACHE_TTL_MS = 30 * 60 * 1000;

/**
 * Computes a timestamp-stripped canonical cache key for preview metadata and
 * in-flight coalescing so links differing only by `?t=`, `?start=`,
 * `?time_continue=`, or `#t=...` share one yt-dlp fetch while preserving each
 * caller's own requested start offset.
 */
export function buildPreviewCacheKey(safeHref: string): string {
  try {
    const parsed = new URL(safeHref);
    parsed.searchParams.delete("t");
    parsed.searchParams.delete("start");
    parsed.searchParams.delete("time_continue");
    if (parsed.hash) {
      const hashRaw = parsed.hash.replace(/^#/, "");
      if (/(?:^|&)t=/i.test(hashRaw)) {
        const hashParams = new URLSearchParams(hashRaw);
        hashParams.delete("t");
        const nextHash = hashParams.toString();
        parsed.hash = nextHash ? `#${nextHash}` : "";
      }
    }
    return parsed.href;
  } catch {
    return safeHref;
  }
}

interface PreviewCacheEntry {
  safeHref: string;
  provider: SafeMediaUrl["provider"];
  metadata: LinkMetadataResult;
  redirectedStartSec: number;
  cachedAtMs: number;
}

interface ProcessedLinkCacheEntry {
  filePath: string;
  sizeBytes: number;
  durationMs: number;
  cachedAtMs: number;
}

export interface MediaPipelineServiceDeps {
  repository: MediaRepository;
  runner: MediaProcessRunner;
  dnsLookup: DnsLookupFn;
  fetchFn?: RedirectFetchFn;
  events: ServerEventBus;
  storageDir: string;
  retentionHours: number;
  cookiesFile?: string;
  logger?: FastifyBaseLogger;
  now?: () => Date;
  maxConcurrentJobs?: number;
}

export interface ProcessUploadInput {
  user: MediaSender;
  roomId: string;
  tempFilePath: string;
  originalFileName: string;
  sizeBytes: number;
  title?: string;
  source?: "upload" | "recording";
  startSec?: number;
  endSec?: number;
  displaySec?: number;
}

export interface ProcessVoiceUploadInput {
  user: MediaSender;
  roomId: string;
  tempFilePath: string;
  originalFileName: string;
  sizeBytes: number;
  source?: "voice" | "file";
  text?: string;
  title?: string;
  startSec?: number;
  endSec?: number;
  waveform?: number[];
}

export interface ProcessedVoiceUploadResult {
  roomId: string;
  audio: ChatAudioAttachment;
  text: string;
}

export interface EnqueueLinkInput {
  user: MediaSender;
  roomId: string;
  url: string;
  startSec: number;
  endSec: number;
  title?: string;
}

export interface StreamableMediaAsset {
  filePath: string;
  mimeType: string;
  sizeBytes: number;
}

export class MediaPipelineService {
  private readonly repository: MediaRepository;
  private readonly runner: MediaProcessRunner;
  private readonly dnsLookup: DnsLookupFn;
  private readonly fetchFn: RedirectFetchFn;
  private readonly events: ServerEventBus;
  private readonly storageDir: string;
  private readonly retentionHours: number;
  private readonly cookiesFile?: string;
  private readonly logger?: FastifyBaseLogger;
  private readonly now: () => Date;
  private readonly maxConcurrentJobs: number;
  private activeHeavyJobs = 0;
  private readonly heavyJobWaiters: Array<() => void> = [];
  private readonly backgroundJobs = new Set<Promise<void>>();
  private readonly inFlightPreviews = new Map<
    string,
    Promise<PreviewCacheEntry>
  >();
  private readonly previewCache = new Map<string, PreviewCacheEntry>();
  private readonly inFlightLinkJobs = new Map<
    string,
    Promise<ProcessedLinkCacheEntry>
  >();
  private readonly processedLinkCache = new Map<
    string,
    ProcessedLinkCacheEntry
  >();

  constructor(deps: MediaPipelineServiceDeps) {
    this.repository = deps.repository;
    this.runner = deps.runner;
    this.dnsLookup = deps.dnsLookup;
    this.fetchFn = deps.fetchFn ?? defaultRedirectFetch;
    this.events = deps.events;
    this.storageDir = deps.storageDir;
    this.retentionHours = deps.retentionHours;
    this.cookiesFile = deps.cookiesFile;
    this.logger = deps.logger;
    this.now = deps.now ?? (() => new Date());
    const defaultMaxConcurrentJobs = Math.max(
      1,
      Math.min(
        2,
        typeof os.availableParallelism === "function"
          ? os.availableParallelism()
          : 2,
      ),
    );
    const configuredConcurrency = deps.maxConcurrentJobs;
    this.maxConcurrentJobs =
      typeof configuredConcurrency === "number" &&
      Number.isFinite(configuredConcurrency) &&
      configuredConcurrency >= 1
        ? Math.floor(configuredConcurrency)
        : defaultMaxConcurrentJobs;
  }

  private async withHeavyJobSlot<T>(fn: () => Promise<T>): Promise<T> {
    if (this.activeHeavyJobs >= this.maxConcurrentJobs) {
      await new Promise<void>((resolve) => {
        this.heavyJobWaiters.push(resolve);
      });
    } else {
      this.activeHeavyJobs += 1;
    }
    try {
      return await fn();
    } finally {
      // Transfer the slot directly to the next queued waiter to preserve FIFO
      // ordering and avoid letting a newly arriving caller exceed the cap.
      const next = this.heavyJobWaiters.shift();
      if (next) {
        next();
      } else {
        this.activeHeavyJobs -= 1;
      }
    }
  }

  private getPreviewCacheEntry(key: string): PreviewCacheEntry | null {
    const entry = this.previewCache.get(key);
    if (!entry) {
      return null;
    }
    if (this.now().getTime() - entry.cachedAtMs >= PREVIEW_CACHE_TTL_MS) {
      this.previewCache.delete(key);
      return null;
    }
    this.previewCache.delete(key);
    this.previewCache.set(key, entry);
    return entry;
  }

  private setPreviewCacheEntry(key: string, entry: PreviewCacheEntry): void {
    this.previewCache.delete(key);
    this.previewCache.set(key, entry);
    while (this.previewCache.size > PREVIEW_CACHE_MAX_ENTRIES) {
      const oldestKey = this.previewCache.keys().next().value;
      if (oldestKey === undefined) break;
      this.previewCache.delete(oldestKey);
    }
  }

  private getProcessedLinkCacheEntry(
    key: string,
  ): ProcessedLinkCacheEntry | null {
    const entry = this.processedLinkCache.get(key);
    if (!entry) {
      return null;
    }
    if (
      this.now().getTime() - entry.cachedAtMs >=
      PROCESSED_LINK_CACHE_TTL_MS
    ) {
      this.processedLinkCache.delete(key);
      return null;
    }
    this.processedLinkCache.delete(key);
    this.processedLinkCache.set(key, entry);
    return entry;
  }

  private setProcessedLinkCacheEntry(
    key: string,
    entry: ProcessedLinkCacheEntry,
  ): void {
    this.processedLinkCache.delete(key);
    this.processedLinkCache.set(key, entry);
    while (this.processedLinkCache.size > PROCESSED_LINK_CACHE_MAX_ENTRIES) {
      const oldestKey = this.processedLinkCache.keys().next().value;
      if (oldestKey === undefined) break;
      this.processedLinkCache.delete(oldestKey);
    }
  }

  private getYtDlpOptions() {
    return {
      cookiesFile: this.cookiesFile,
      onCookiesReadError: (errorCode: string) => {
        this.logger?.warn(
          { errorCode },
          "Configured YTDLP_COOKIES_FILE could not be read; running yt-dlp without cookies (verify mount path and read permissions for container user)",
        );
      },
    };
  }

  /**
   * Awaits all currently running background link processing jobs (useful for
   * graceful shutdown or deterministic unit tests).
   */
  async waitForBackgroundJobs(): Promise<void> {
    while (this.backgroundJobs.size > 0) {
      await Promise.allSettled([...this.backgroundJobs]);
    }
  }

  private emitMediaStatus(
    payload: Omit<WsServerMediaStatus, "type" | "serverTimeMs">,
  ): void {
    const validated = wsServerMediaStatusSchema.parse({
      type: "media:status",
      serverTimeMs: this.now().getTime(),
      ...payload,
    });
    this.events.emit("media:status", validated);
  }

  private async assertRoomAccess(
    roomId: string,
    userId: string,
  ): Promise<RoomAccessRecord> {
    const [room, isBanned, isMember] = await Promise.all([
      this.repository.getRoomById(roomId),
      this.repository.isUserBannedFromRoom(roomId, userId),
      this.repository.isUserMemberOfRoom(roomId, userId),
    ]);
    if (!room) {
      throw new MediaHttpError(404, "ROOM_NOT_FOUND", "Room not found");
    }

    if (isBanned) {
      throw new MediaHttpError(
        403,
        "ROOM_BANNED",
        "You are banned from this room",
      );
    }

    if (!isMember) {
      throw new MediaHttpError(
        403,
        "NOT_ROOM_MEMBER",
        "You must be a member of this room to access its media",
      );
    }

    return room;
  }

  private assertMediaAllowedInRoom(room: RoomAccessRecord): void {
    if (room.slug === RADIO_MAP_ROOM_SLUG) {
      throw new MediaHttpError(
        403,
        "MEDIA_DISABLED_IN_ROOM",
        "Na kanale RADIO MAPA nie można wysyłać mediów — użyj czatu lub zmień stację.",
      );
    }
  }

  private async pruneRoomMediaLimit(roomId: string, now: Date): Promise<void> {
    if (!this.repository.pruneExcessMediaForRoom) {
      return;
    }
    try {
      const pruned = await this.repository.pruneExcessMediaForRoom(
        roomId,
        ROOM_MEDIA_RETENTION_LIMIT,
        now,
      );
      for (const item of pruned) {
        await safeUnlinkStoredFile(this.storageDir, item.filePath).catch(
          () => false,
        );
        this.events.emit("media:deleted", { mediaItemId: item.id });
      }
    } catch (err) {
      this.logger?.warn(
        { err, roomId },
        "Failed to prune excess room media after persistence",
      );
    }
  }

  private buildPreviewResponse(
    rawUrl: string,
    entry: PreviewCacheEntry,
  ): LinkPreviewResponse {
    const urlStartSec =
      parseTimestampSecFromUrl(rawUrl) || entry.redirectedStartSec;
    const { defaultStartSec, defaultEndSec } = computePreviewDefaultRange(
      entry.metadata.durationSec,
      urlStartSec,
    );
    return linkPreviewResponseSchema.parse({
      url: entry.safeHref,
      provider: entry.provider,
      title: entry.metadata.title,
      durationSec: entry.metadata.durationSec,
      thumbnailUrl: entry.metadata.thumbnailUrl,
      previewStreamUrl: null,
      defaultStartSec,
      defaultEndSec,
    });
  }

  async previewLink(rawUrl: string): Promise<LinkPreviewResponse> {
    // Always re-verify the initial URL via live DNS before consulting any cache
    // or in-flight request so DNS rebinding or private-IP changes are blocked on every call.
    const initialSafe = await assertSafeMediaUrl(rawUrl, this.dnsLookup);
    const previewCacheKey = buildPreviewCacheKey(initialSafe.href);

    const cached = this.getPreviewCacheEntry(previewCacheKey);
    if (cached) {
      if (cached.safeHref !== initialSafe.href) {
        await assertSafeMediaUrl(cached.safeHref, this.dnsLookup);
      }
      return this.buildPreviewResponse(rawUrl, cached);
    }

    const existingInFlight = this.inFlightPreviews.get(previewCacheKey);
    if (existingInFlight) {
      const entry = await existingInFlight;
      if (entry.safeHref !== initialSafe.href) {
        await assertSafeMediaUrl(entry.safeHref, this.dnsLookup);
      }
      return this.buildPreviewResponse(rawUrl, entry);
    }

    const rawStartSec = parseTimestampSecFromUrl(rawUrl);
    const previewPromise = (async (): Promise<PreviewCacheEntry> => {
      const safeUrl = await resolveSafeMediaRedirects(rawUrl, {
        dnsLookup: this.dnsLookup,
        fetchFn: this.fetchFn,
        initialSafe,
      });

      let activeSafeUrl = safeUrl;
      let metadata: LinkMetadataResult;
      try {
        metadata = await fetchLinkMetadata(
          this.runner,
          safeUrl,
          this.getYtDlpOptions(),
        );
      } catch (err) {
        const vReddId =
          safeUrl.provider === "reddit"
            ? (extractVReddItVideoId(safeUrl.href) ??
              extractVReddItVideoId(rawUrl))
            : null;

        if (!vReddId) {
          throw err;
        }

        if (err instanceof ProcessExecutionError) {
          this.logger?.warn(
            {
              binary: err.binary,
              exitCode: err.exitCode,
              killed: err.killed,
              stderrSummary: sanitizeStderrForLog(err.stderr),
              provider: safeUrl.provider,
            },
            "Reddit preview failed; attempting v.redd.it playlist fallback",
          );
        }

        let fallbackResult: {
          safeUrl: SafeMediaUrl;
          metadata: LinkMetadataResult;
        } | null = null;

        for (const fallbackHref of buildVReddItFallbackUrls(vReddId)) {
          if (fallbackHref === safeUrl.href) {
            continue;
          }
          try {
            const fallbackSafe = await assertSafeMediaUrl(
              fallbackHref,
              this.dnsLookup,
            );
            const fallbackMeta = await fetchLinkMetadata(
              this.runner,
              fallbackSafe,
              this.getYtDlpOptions(),
            );
            const normalizedTitle = /^(?:HLSPlaylist|DASHPlaylist)$/i.test(
              fallbackMeta.title.trim(),
            )
              ? `Reddit video (${vReddId})`
              : fallbackMeta.title;
            fallbackResult = {
              safeUrl: fallbackSafe,
              metadata: {
                ...fallbackMeta,
                title: normalizedTitle,
              },
            };
            break;
          } catch {
            // Try next fallback playlist URL
          }
        }

        if (!fallbackResult) {
          throw err;
        }

        activeSafeUrl = fallbackResult.safeUrl;
        metadata = fallbackResult.metadata;
      }

      const cacheEntry: PreviewCacheEntry = {
        safeHref: activeSafeUrl.href,
        provider: activeSafeUrl.provider,
        metadata,
        redirectedStartSec:
          rawStartSec === 0 ? parseTimestampSecFromUrl(activeSafeUrl.href) : 0,
        cachedAtMs: this.now().getTime(),
      };
      this.setPreviewCacheEntry(previewCacheKey, cacheEntry);
      const activeCacheKey = buildPreviewCacheKey(activeSafeUrl.href);
      if (activeCacheKey !== previewCacheKey) {
        this.setPreviewCacheEntry(activeCacheKey, cacheEntry);
      }

      return cacheEntry;
    })().finally(() => {
      if (this.inFlightPreviews.get(previewCacheKey) === previewPromise) {
        this.inFlightPreviews.delete(previewCacheKey);
      }
    });

    this.inFlightPreviews.set(previewCacheKey, previewPromise);
    const entry = await previewPromise;
    return this.buildPreviewResponse(rawUrl, entry);
  }

  async processUploadedFile(
    input: ProcessUploadInput,
  ): Promise<UploadMediaResponse> {
    let outputFullPath: string | null = null;
    let statusContext: {
      jobId: string;
      roomId: string;
      submittedByUserId: string;
      title: string;
    } | null = null;

    try {
      if (input.sizeBytes <= 0) {
        throw new MediaValidationError("Uploaded file cannot be empty");
      }
      if (input.sizeBytes > MAX_FILE_SIZE_BYTES) {
        throw new MediaHttpError(
          413,
          "FILE_TOO_LARGE",
          `Uploaded file exceeds the maximum limit of ${MAX_FILE_SIZE_MB} MB`,
        );
      }

      // Strictly detect format from file magic bytes, ignoring client MIME/extension
      const detected = await detectMediaFileMagicBytes(input.tempFilePath);
      if (!detected) {
        throw new MediaHttpError(
          415,
          "UNSUPPORTED_MEDIA_TYPE",
          "Unsupported file format. Only MP4, MOV, WebM, MKV, JPEG, PNG, WebP, and GIF files are allowed",
        );
      }

      const room = await this.assertRoomAccess(input.roomId, input.user.id);
      this.assertMediaAllowedInRoom(room);

      const safeFileName = sanitizeTitle(
        input.originalFileName,
        `upload.${detected.extension}`,
      );
      const fallbackTitle =
        path.parse(safeFileName).name.trim() || "Uploaded media";
      const title = sanitizeTitle(input.title, fallbackTitle);

      let videoTrim: ReturnType<typeof clampVideoTrimRange> | null = null;
      let probedDurationSec: number | null = null;
      let probedHasAudio: boolean | null = null;
      let probedVideo: Awaited<ReturnType<typeof probeMediaInfo>>["video"] =
        null;
      let imageDisplaySec: number | null = null;

      if (detected.kind === "video") {
        const probedInfo = await this.withHeavyJobSlot(() =>
          probeMediaInfo(this.runner, input.tempFilePath),
        );
        probedDurationSec = probedInfo.durationSec;
        probedHasAudio = probedInfo.hasAudio;
        probedVideo = probedInfo.video;
        videoTrim = clampVideoTrimRange({
          startSec: input.startSec,
          endSec: input.endSec,
          sourceDurationSec: probedInfo.durationSec,
          roomMaxClipSec: room.maxClipSec,
        });

        const fieldsCheck = uploadMediaFieldsSchema.safeParse({
          roomId: input.roomId,
          fileName: safeFileName,
          mimeType: detected.mimeType,
          sizeBytes: input.sizeBytes,
          title,
          source: input.source === "recording" ? "recording" : "upload",
          ...(input.startSec !== undefined && input.endSec !== undefined
            ? { startSec: videoTrim.startSec, endSec: videoTrim.endSec }
            : {}),
        });
        if (!fieldsCheck.success) {
          throw new MediaValidationError(
            fieldsCheck.error.issues[0]?.message ?? "Invalid upload parameters",
            fieldsCheck.error.flatten(),
          );
        }
      } else {
        if (input.startSec !== undefined || input.endSec !== undefined) {
          throw new MediaValidationError(
            "Images and GIFs use displaySec instead of startSec/endSec",
          );
        }
        imageDisplaySec = resolveImageDisplaySec(input.displaySec);

        const fieldsCheck = uploadMediaFieldsSchema.safeParse({
          roomId: input.roomId,
          fileName: safeFileName,
          mimeType: detected.mimeType,
          sizeBytes: input.sizeBytes,
          title,
          source: "upload",
          displaySec: imageDisplaySec,
        });
        if (!fieldsCheck.success) {
          throw new MediaValidationError(
            fieldsCheck.error.issues[0]?.message ?? "Invalid upload parameters",
            fieldsCheck.error.flatten(),
          );
        }
      }

      await ensureStorageDirectories(this.storageDir);

      const jobId = randomUUID();
      statusContext = {
        jobId,
        roomId: input.roomId,
        submittedByUserId: input.user.id,
        title,
      };

      const outputExtension =
        detected.kind === "video"
          ? "webm"
          : detected.kind === "gif"
            ? "gif"
            : "webp";
      const outputMimeType =
        detected.kind === "video"
          ? "video/webm"
          : detected.kind === "gif"
            ? "image/gif"
            : "image/webp";

      const outputFilename = generateSafeMediaFilename(outputExtension);
      outputFullPath = resolveSafeStoragePath(this.storageDir, outputFilename);

      if (detected.kind === "video" && videoTrim !== null) {
        this.emitMediaStatus({
          jobId,
          roomId: input.roomId,
          submittedByUserId: input.user.id,
          status: "processing",
          stage: "transcoding",
          title,
        });

        await this.withHeavyJobSlot(() =>
          transcodeVideoToWebm(
            this.runner,
            input.tempFilePath,
            outputFullPath!,
            {
              startSec: videoTrim.startSec,
              durationSec: videoTrim.durationSec,
              hasAudio: probedHasAudio,
              video: probedVideo,
            },
          ),
        );
      } else {
        this.emitMediaStatus({
          jobId,
          roomId: input.roomId,
          submittedByUserId: input.user.id,
          status: "processing",
          stage: "sanitizing",
          title,
        });

        await this.withHeavyJobSlot(() =>
          sanitizeImageOrGif(
            this.runner,
            input.tempFilePath,
            outputFullPath!,
            detected.kind === "gif" ? "gif" : "image",
          ),
        );
      }

      const outStat = await stat(outputFullPath);
      if (outStat.size <= 0) {
        throw new MediaHttpError(
          502,
          "MEDIA_PROCESSING_FAILED",
          "Processed media file is empty",
        );
      }
      if (outStat.size > MAX_FILE_SIZE_BYTES) {
        throw new MediaHttpError(
          413,
          "FILE_TOO_LARGE",
          `Processed media exceeds the maximum limit of ${MAX_FILE_SIZE_MB} MB`,
        );
      }

      let durationMs: number;
      if (detected.kind === "video" && videoTrim !== null) {
        const finalDurationSec =
          probedDurationSec !== null
            ? videoTrim.durationSec
            : await probeMediaDurationSec(this.runner, outputFullPath);
        durationMs = clampVideoDurationMs(
          finalDurationSec ?? videoTrim.durationSec,
          room.maxClipSec,
        );
      } else {
        durationMs = Math.round((imageDisplaySec ?? 5) * 1000);
      }

      const now = this.now();
      const expiresAt = new Date(
        now.getTime() + this.retentionHours * 60 * 60 * 1000,
      );

      const resolvedSource =
        detected.kind === "video" && input.source === "recording"
          ? "recording"
          : "upload";

      const { mediaItem, queueEntry } =
        await this.repository.createMediaAndEnqueue({
          roomId: input.roomId,
          userId: input.user.id,
          kind: detected.kind,
          source: resolvedSource,
          sourceUrl: null,
          title,
          filePath: outputFilename,
          mimeType: outputMimeType,
          sizeBytes: outStat.size,
          durationMs,
          expiresAt,
        });

      this.emitMediaStatus({
        jobId,
        roomId: input.roomId,
        submittedByUserId: input.user.id,
        status: "ready",
        stage: "enqueued",
        title,
        mediaItemId: mediaItem.id,
        queueEntryId: queueEntry.id,
      });

      this.events.emit("media:enqueued", {
        roomId: input.roomId,
        queueEntryId: queueEntry.id,
      });

      await this.pruneRoomMediaLimit(input.roomId, now);

      return uploadMediaResponseSchema.parse({
        mediaItem: toMediaItemSummary(mediaItem, input.user),
        queueEntry: toQueueEntryDto(queueEntry, mediaItem, input.user),
      });
    } catch (err) {
      if (outputFullPath) {
        await safeUnlink(outputFullPath).catch(() => undefined);
      }
      if (statusContext) {
        this.emitMediaStatus({
          jobId: statusContext.jobId,
          roomId: statusContext.roomId,
          submittedByUserId: statusContext.submittedByUserId,
          status: "failed",
          title: statusContext.title,
          errorMessage: sanitizePublicErrorMessage(err),
        });
      }
      throw err;
    } finally {
      await safeUnlink(input.tempFilePath).catch(() => undefined);
    }
  }

  async processUploadedVoiceMessage(
    input: ProcessVoiceUploadInput,
  ): Promise<ProcessedVoiceUploadResult> {
    let outputFullPath: string | null = null;

    try {
      if (input.sizeBytes <= 0) {
        throw new MediaValidationError("Uploaded audio file cannot be empty");
      }
      if (input.sizeBytes > MAX_VOICE_FILE_SIZE_BYTES) {
        throw new MediaHttpError(
          413,
          "FILE_TOO_LARGE",
          `Uploaded audio exceeds the maximum limit of ${MAX_VOICE_FILE_SIZE_MB} MB`,
        );
      }

      const detected = await detectAudioFileMagicBytes(input.tempFilePath);
      if (!detected) {
        throw new MediaHttpError(
          415,
          "UNSUPPORTED_MEDIA_TYPE",
          "Unsupported audio format. Only MP3, WAV, OGG, WebM, M4A, and FLAC files are allowed",
        );
      }

      const room = await this.assertRoomAccess(input.roomId, input.user.id);

      const probedInfo = await this.withHeavyJobSlot(() =>
        probeMediaInfo(this.runner, input.tempFilePath),
      );
      if (probedInfo.hasAudio === false) {
        throw new MediaValidationError(
          "Uploaded file does not contain an audio stream",
        );
      }

      const voiceTrim = clampVoiceTrimRange({
        startSec: input.startSec,
        endSec: input.endSec,
        sourceDurationSec: probedInfo.durationSec,
        roomMaxVoiceSec: room.maxVoiceSec,
      });

      const safeFileName = sanitizeTitle(
        input.originalFileName,
        `voice.${detected.extension}`,
      );
      const fallbackTitle =
        path.parse(safeFileName).name.trim() || "Głosówka";
      const title = sanitizeTitle(input.title, fallbackTitle).slice(0, 120);
      const cleanText = (input.text ?? "").trim().slice(0, CHAT_MESSAGE_MAX_LENGTH);

      await ensureStorageDirectories(this.storageDir);

      const outputFilename = generateSafeMediaFilename("webm");
      outputFullPath = resolveSafeStoragePath(this.storageDir, outputFilename);

      await this.withHeavyJobSlot(() =>
        transcodeAudioToWebm(
          this.runner,
          input.tempFilePath,
          outputFullPath!,
          {
            startSec: voiceTrim.startSec,
            durationSec: voiceTrim.durationSec,
          },
        ),
      );

      const outStat = await stat(outputFullPath);
      if (outStat.size <= 0) {
        throw new MediaHttpError(
          502,
          "MEDIA_PROCESSING_FAILED",
          "Processed audio file is empty",
        );
      }
      if (outStat.size > MAX_VOICE_FILE_SIZE_BYTES) {
        throw new MediaHttpError(
          413,
          "FILE_TOO_LARGE",
          `Processed audio exceeds the maximum limit of ${MAX_VOICE_FILE_SIZE_MB} MB`,
        );
      }

      const finalDurationSec =
        probedInfo.durationSec !== null
          ? voiceTrim.durationSec
          : await probeMediaDurationSec(this.runner, outputFullPath);
      const durationMs = clampVoiceDurationMs(
        finalDurationSec ?? voiceTrim.durationSec,
        room.maxVoiceSec,
      );

      const now = this.now();
      const expiresAt = new Date(
        now.getTime() + this.retentionHours * 60 * 60 * 1000,
      );

      const { mediaItem } = await this.repository.createMediaOnly({
        roomId: input.roomId,
        userId: input.user.id,
        kind: "audio",
        source: "upload",
        sourceUrl: null,
        title,
        filePath: outputFilename,
        mimeType: "audio/webm",
        sizeBytes: outStat.size,
        durationMs,
        expiresAt,
      });

      const sanitizedWaveform = Array.isArray(input.waveform)
        ? input.waveform
            .filter((n) => typeof n === "number" && Number.isFinite(n))
            .slice(0, 48)
            .map((n) => Math.max(0, Math.min(1, Number(n.toFixed(3)))))
        : undefined;

      const audio = chatAudioAttachmentSchema.parse({
        mediaId: mediaItem.id,
        mediaUrl: `/api/media/${mediaItem.id}`,
        mimeType: mediaItem.mimeType,
        durationMs,
        source: input.source === "file" ? "file" : "voice",
        title,
        ...(sanitizedWaveform && sanitizedWaveform.length > 0
          ? { waveform: sanitizedWaveform }
          : {}),
      });

      await this.pruneRoomMediaLimit(input.roomId, now);

      return {
        roomId: input.roomId,
        audio,
        text: cleanText,
      };
    } catch (err) {
      if (outputFullPath) {
        await safeUnlink(outputFullPath).catch(() => undefined);
      }
      throw err;
    } finally {
      await safeUnlink(input.tempFilePath).catch(() => undefined);
    }
  }

  async enqueueExistingUpload(input: {
    roomId: string;
    mediaItemId: string;
    user: MediaSender;
  }): Promise<EnqueueMediaResponse> {
    const room = await this.assertRoomAccess(input.roomId, input.user.id);
    this.assertMediaAllowedInRoom(room);

    const record = await this.repository.getMediaItemWithSender(
      input.mediaItemId,
    );
    if (
      !record ||
      record.media.roomId !== input.roomId ||
      record.media.deletedAt !== null
    ) {
      throw new MediaHttpError(
        404,
        "MEDIA_NOT_FOUND",
        "Media item not found or expired",
      );
    }

    const { queueEntry } = await this.repository.enqueueExistingMedia({
      roomId: input.roomId,
      mediaItemId: record.media.id,
      submittedByUserId: input.user.id,
    });

    const jobId = randomUUID();
    this.emitMediaStatus({
      jobId,
      roomId: input.roomId,
      submittedByUserId: input.user.id,
      status: "ready",
      stage: "enqueued",
      title: record.media.title,
      mediaItemId: record.media.id,
      queueEntryId: queueEntry.id,
    });

    this.events.emit("media:enqueued", {
      roomId: input.roomId,
      queueEntryId: queueEntry.id,
    });

    return enqueueMediaResponseSchema.parse({
      mediaItem: toMediaItemSummary(record.media, record.sender),
      queueEntry: toQueueEntryDto(queueEntry, record.media, record.sender),
    });
  }

  async enqueueLink(input: EnqueueLinkInput): Promise<EnqueueJobResponse> {
    // Always re-verify the input URL via live DNS before consulting previewCache.
    const initialSafe = await assertSafeMediaUrl(input.url, this.dnsLookup);
    // Verify room membership/ban before any outbound redirect probes or secondary DNS checks.
    const room = await this.assertRoomAccess(input.roomId, input.user.id);
    this.assertMediaAllowedInRoom(room);
    const previewCacheKey = buildPreviewCacheKey(initialSafe.href);
    const cachedPreview = this.getPreviewCacheEntry(previewCacheKey);

    let safeUrl: SafeMediaUrl;
    let knownDurationSec: number | null = null;
    if (cachedPreview) {
      safeUrl =
        cachedPreview.safeHref === initialSafe.href
          ? initialSafe
          : await assertSafeMediaUrl(cachedPreview.safeHref, this.dnsLookup);
      knownDurationSec = cachedPreview.metadata.durationSec;
    } else {
      safeUrl = await resolveSafeMediaRedirects(input.url, {
        dnsLookup: this.dnsLookup,
        fetchFn: this.fetchFn,
        initialSafe,
      });
      if (safeUrl.href !== initialSafe.href) {
        const safeCacheKey = buildPreviewCacheKey(safeUrl.href);
        const redirectedCache = this.getPreviewCacheEntry(safeCacheKey);
        if (
          redirectedCache &&
          buildPreviewCacheKey(redirectedCache.safeHref) === safeCacheKey
        ) {
          knownDurationSec = redirectedCache.metadata.durationSec;
        }
      }
    }

    const clamped = clampVideoTrimRange({
      startSec: input.startSec,
      endSec: input.endSec,
      roomMaxClipSec: room.maxClipSec,
    });

    const jobId = randomUUID();
    const title = sanitizeTitle(input.title, safeUrl.hostname);

    this.emitMediaStatus({
      jobId,
      roomId: input.roomId,
      submittedByUserId: input.user.id,
      status: "processing",
      stage: "downloading",
      title,
    });

    const jobPromise = this.runLinkProcessingJob({
      jobId,
      roomId: input.roomId,
      roomMaxClipSec: room.maxClipSec,
      originalUrl: input.url,
      safeUrl,
      startSec: clamped.startSec,
      endSec: clamped.endSec,
      durationSec: clamped.durationSec,
      knownDurationSec,
      title,
      user: input.user,
    }).finally(() => {
      this.backgroundJobs.delete(jobPromise);
    });

    this.backgroundJobs.add(jobPromise);

    return enqueueJobResponseSchema.parse({
      job: {
        jobId,
        roomId: input.roomId,
        status: "processing",
        stage: "downloading",
        title,
      },
    });
  }

  private async tryReuseProcessedLinkFile(
    entry: ProcessedLinkCacheEntry,
  ): Promise<{ filename: string; fullPath: string; sizeBytes: number } | null> {
    let candidateOutputPath: string | null = null;
    try {
      const cachedFullPath = resolveSafeStoragePath(
        this.storageDir,
        entry.filePath,
      );
      const cachedStat = await stat(cachedFullPath);
      if (
        !cachedStat.isFile() ||
        cachedStat.size <= 0 ||
        cachedStat.size > MAX_FILE_SIZE_BYTES
      ) {
        return null;
      }
      await ensureStorageDirectories(this.storageDir);
      const outputFilename = generateSafeMediaFilename("webm");
      candidateOutputPath = resolveSafeStoragePath(
        this.storageDir,
        outputFilename,
      );
      await copyFile(cachedFullPath, candidateOutputPath);
      const copiedStat = await stat(candidateOutputPath);
      if (copiedStat.size > 0 && copiedStat.size <= MAX_FILE_SIZE_BYTES) {
        return {
          filename: outputFilename,
          fullPath: candidateOutputPath,
          sizeBytes: copiedStat.size,
        };
      }
      await safeUnlink(candidateOutputPath).catch(() => undefined);
      return null;
    } catch {
      if (candidateOutputPath) {
        await safeUnlink(candidateOutputPath).catch(() => undefined);
      }
      return null;
    }
  }

  private async publishReusedLinkClip(
    params: {
      jobId: string;
      roomId: string;
      roomMaxClipSec: number;
      safeUrl: SafeMediaUrl;
      title: string;
      user: MediaSender;
    },
    reusedOutput: { filename: string; sizeBytes: number },
    cachedDurationMs: number,
  ): Promise<void> {
    this.emitMediaStatus({
      jobId: params.jobId,
      roomId: params.roomId,
      submittedByUserId: params.user.id,
      status: "processing",
      stage: "transcoding",
      title: params.title,
    });

    const durationMs = clampVideoDurationMs(
      cachedDurationMs / 1000,
      params.roomMaxClipSec,
    );
    const now = this.now();
    const expiresAt = new Date(
      now.getTime() + this.retentionHours * 60 * 60 * 1000,
    );

    const { mediaItem, queueEntry } =
      await this.repository.createMediaAndEnqueue({
        roomId: params.roomId,
        userId: params.user.id,
        kind: "video",
        source: "link",
        sourceUrl: params.safeUrl.href,
        title: params.title,
        filePath: reusedOutput.filename,
        mimeType: "video/webm",
        sizeBytes: reusedOutput.sizeBytes,
        durationMs,
        expiresAt,
      });

    this.emitMediaStatus({
      jobId: params.jobId,
      roomId: params.roomId,
      submittedByUserId: params.user.id,
      status: "ready",
      stage: "enqueued",
      title: params.title,
      mediaItemId: mediaItem.id,
      queueEntryId: queueEntry.id,
    });

    this.events.emit("media:enqueued", {
      roomId: params.roomId,
      queueEntryId: queueEntry.id,
    });

    await this.pruneRoomMediaLimit(params.roomId, now);
  }

  private async runLinkProcessingJob(params: {
    jobId: string;
    roomId: string;
    roomMaxClipSec: number;
    originalUrl: string;
    safeUrl: SafeMediaUrl;
    startSec: number;
    endSec: number;
    durationSec: number;
    knownDurationSec: number | null;
    title: string;
    user: MediaSender;
  }): Promise<void> {
    let outputFullPath: string | null = null;
    const linkCacheKey = `${params.safeUrl.href}|${params.startSec}|${params.endSec}`;

    try {
      const cachedClip = this.getProcessedLinkCacheEntry(linkCacheKey);
      if (cachedClip) {
        const reusedOutput = await this.tryReuseProcessedLinkFile(cachedClip);
        if (reusedOutput) {
          outputFullPath = reusedOutput.fullPath;
          await this.publishReusedLinkClip(
            params,
            reusedOutput,
            cachedClip.durationMs,
          );
          return;
        }
        this.processedLinkCache.delete(linkCacheKey);
      }

      const existingInFlight = this.inFlightLinkJobs.get(linkCacheKey);
      if (existingInFlight) {
        try {
          const inFlightEntry = await existingInFlight;
          const reusedOutput =
            await this.tryReuseProcessedLinkFile(inFlightEntry);
          if (reusedOutput) {
            outputFullPath = reusedOutput.fullPath;
            await this.publishReusedLinkClip(
              params,
              reusedOutput,
              inFlightEntry.durationMs,
            );
            return;
          }
        } catch {
          // Leader failed or its output vanished; fall through to own download+transcode.
          if (outputFullPath) {
            await safeUnlink(outputFullPath).catch(() => undefined);
            outputFullPath = null;
          }
        }
      }

      let leaderJobTmpDir: string | null = null;
      let leaderOutputFullPath: string | null = null;
      let leaderResultMeta: {
        mediaItemId: string;
        queueEntryId: string;
        now: Date;
      } | null = null;

      const leaderPromise = (async (): Promise<ProcessedLinkCacheEntry> => {
        try {
          const processed = await this.withHeavyJobSlot(async () => {
            const { tmpRoot } = await ensureStorageDirectories(this.storageDir);
            leaderJobTmpDir = path.join(tmpRoot, `job-${params.jobId}`);
            await mkdir(leaderJobTmpDir, { recursive: true });

            let sourceUrlForDb = params.safeUrl.href;
            let downloadedPath: string;
            try {
              downloadedPath = await downloadLinkSection(
                this.runner,
                params.safeUrl,
                params.startSec,
                params.endSec,
                leaderJobTmpDir,
                {
                  ...this.getYtDlpOptions(),
                  knownDurationSec: params.knownDurationSec,
                },
              );
            } catch (downloadErr) {
              const vReddId =
                params.safeUrl.provider === "reddit"
                  ? (extractVReddItVideoId(params.safeUrl.href) ??
                    extractVReddItVideoId(params.originalUrl))
                  : null;

              if (!vReddId) {
                throw downloadErr;
              }

              if (downloadErr instanceof ProcessExecutionError) {
                this.logger?.warn(
                  {
                    binary: downloadErr.binary,
                    exitCode: downloadErr.exitCode,
                    killed: downloadErr.killed,
                    stderrSummary: sanitizeStderrForLog(downloadErr.stderr),
                    jobId: params.jobId,
                    roomId: params.roomId,
                    provider: params.safeUrl.provider,
                  },
                  "Reddit link download failed; attempting v.redd.it playlist fallback",
                );
              }

              let fallbackDownloadedPath: string | null = null;
              for (const fallbackHref of buildVReddItFallbackUrls(vReddId)) {
                if (fallbackHref === params.safeUrl.href) {
                  continue;
                }
                try {
                  await rm(leaderJobTmpDir, { recursive: true, force: true });
                  await mkdir(leaderJobTmpDir, { recursive: true });
                  const fallbackSafe = await assertSafeMediaUrl(
                    fallbackHref,
                    this.dnsLookup,
                  );
                  fallbackDownloadedPath = await downloadLinkSection(
                    this.runner,
                    fallbackSafe,
                    params.startSec,
                    params.endSec,
                    leaderJobTmpDir,
                    this.getYtDlpOptions(),
                  );
                  sourceUrlForDb = fallbackSafe.href;
                  break;
                } catch {
                  // Try next fallback playlist URL
                }
              }

              if (!fallbackDownloadedPath) {
                throw downloadErr;
              }

              downloadedPath = fallbackDownloadedPath;
            }

            const dlStat = await stat(downloadedPath);
            if (dlStat.size <= 0) {
              throw new MediaHttpError(
                502,
                "MEDIA_PROCESSING_FAILED",
                "Downloaded media file is empty",
              );
            }
            if (dlStat.size > MAX_FILE_SIZE_BYTES) {
              throw new MediaHttpError(
                413,
                "FILE_TOO_LARGE",
                `Remote media exceeds the ${MAX_FILE_SIZE_MB} MB file size limit`,
              );
            }

            const downloadedInfo = await probeMediaInfo(
              this.runner,
              downloadedPath,
            );

            this.emitMediaStatus({
              jobId: params.jobId,
              roomId: params.roomId,
              submittedByUserId: params.user.id,
              status: "processing",
              stage: "transcoding",
              title: params.title,
            });

            const outputFilename = generateSafeMediaFilename("webm");
            leaderOutputFullPath = resolveSafeStoragePath(
              this.storageDir,
              outputFilename,
            );

            await transcodeVideoToWebm(
              this.runner,
              downloadedPath,
              leaderOutputFullPath,
              {
                durationSec: params.durationSec,
                hasAudio: downloadedInfo.hasAudio,
                video: downloadedInfo.video,
              },
            );

            const outStat = await stat(leaderOutputFullPath);
            if (outStat.size <= 0) {
              throw new MediaHttpError(
                502,
                "MEDIA_PROCESSING_FAILED",
                "Transcoded media file is empty",
              );
            }
            if (outStat.size > MAX_FILE_SIZE_BYTES) {
              throw new MediaHttpError(
                413,
                "FILE_TOO_LARGE",
                `Transcoded media exceeds the ${MAX_FILE_SIZE_MB} MB file size limit`,
              );
            }

            const probedDurationSec =
              downloadedInfo.durationSec !== null
                ? Math.min(downloadedInfo.durationSec, params.durationSec)
                : await probeMediaDurationSec(
                    this.runner,
                    leaderOutputFullPath,
                  );
            const durationMs = clampVideoDurationMs(
              probedDurationSec ?? params.durationSec,
              params.roomMaxClipSec,
            );

            return {
              sourceUrlForDb,
              outputFilename,
              sizeBytes: outStat.size,
              durationMs,
            };
          });

          const now = this.now();
          const expiresAt = new Date(
            now.getTime() + this.retentionHours * 60 * 60 * 1000,
          );

          const { mediaItem, queueEntry } =
            await this.repository.createMediaAndEnqueue({
              roomId: params.roomId,
              userId: params.user.id,
              kind: "video",
              source: "link",
              sourceUrl: processed.sourceUrlForDb,
              title: params.title,
              filePath: processed.outputFilename,
              mimeType: "video/webm",
              sizeBytes: processed.sizeBytes,
              durationMs: processed.durationMs,
              expiresAt,
            });

          const cacheEntry: ProcessedLinkCacheEntry = {
            filePath: processed.outputFilename,
            sizeBytes: processed.sizeBytes,
            durationMs: processed.durationMs,
            cachedAtMs: now.getTime(),
          };
          this.setProcessedLinkCacheEntry(linkCacheKey, cacheEntry);
          leaderResultMeta = {
            mediaItemId: mediaItem.id,
            queueEntryId: queueEntry.id,
            now,
          };
          return cacheEntry;
        } catch (leaderErr) {
          if (leaderOutputFullPath) {
            await safeUnlink(leaderOutputFullPath).catch(() => undefined);
            leaderOutputFullPath = null;
          }
          throw leaderErr;
        } finally {
          if (leaderJobTmpDir) {
            await rm(leaderJobTmpDir, { recursive: true, force: true }).catch(
              () => undefined,
            );
          }
        }
      })().finally(() => {
        if (this.inFlightLinkJobs.get(linkCacheKey) === leaderPromise) {
          this.inFlightLinkJobs.delete(linkCacheKey);
        }
      });

      if (!this.inFlightLinkJobs.has(linkCacheKey)) {
        this.inFlightLinkJobs.set(linkCacheKey, leaderPromise);
      }

      await leaderPromise;
      if (leaderResultMeta) {
        const meta: {
          mediaItemId: string;
          queueEntryId: string;
          now: Date;
        } = leaderResultMeta;
        this.emitMediaStatus({
          jobId: params.jobId,
          roomId: params.roomId,
          submittedByUserId: params.user.id,
          status: "ready",
          stage: "enqueued",
          title: params.title,
          mediaItemId: meta.mediaItemId,
          queueEntryId: meta.queueEntryId,
        });

        this.events.emit("media:enqueued", {
          roomId: params.roomId,
          queueEntryId: meta.queueEntryId,
        });

        await this.pruneRoomMediaLimit(params.roomId, meta.now);
      }
    } catch (err) {
      if (err instanceof ProcessExecutionError) {
        this.logger?.warn(
          {
            binary: err.binary,
            exitCode: err.exitCode,
            killed: err.killed,
            stderrSummary: sanitizeStderrForLog(err.stderr),
            jobId: params.jobId,
            roomId: params.roomId,
            provider: params.safeUrl.provider,
          },
          "External media process failed during link job",
        );
      } else {
        this.logger?.warn(
          { err, jobId: params.jobId, roomId: params.roomId },
          "Link media processing job failed",
        );
      }
      if (outputFullPath) {
        await safeUnlink(outputFullPath).catch(() => undefined);
      }
      this.emitMediaStatus({
        jobId: params.jobId,
        roomId: params.roomId,
        submittedByUserId: params.user.id,
        status: "failed",
        title: params.title,
        errorMessage: sanitizePublicErrorMessage(err),
      });
    }
  }

  async getRoomHistory(input: {
    roomId: string;
    userId: string;
    limit: number;
    cursor?: string;
  }): Promise<RoomHistoryResponse> {
    await this.assertRoomAccess(input.roomId, input.userId);

    const cursorDate = input.cursor ? new Date(input.cursor) : undefined;
    const { rows, hasMore } = await this.repository.getRoomHistory({
      roomId: input.roomId,
      limit: input.limit,
      cursor: cursorDate,
      now: this.now(),
    });

    const items: QueueEntry[] = [];
    for (const row of rows) {
      const dto = toQueueEntryDto(row.queueEntry, row.media, row.sender);
      const parsed = queueEntrySchema.safeParse(dto);
      if (!parsed.success) {
        this.logger?.warn(
          {
            roomId: input.roomId,
            queueEntryId: row.queueEntry.id,
            mediaItemId: row.media.id,
            issues: parsed.error.issues,
          },
          "Skipping malformed room history entry",
        );
        continue;
      }
      items.push(parsed.data);
    }
    const lastRow = rows[rows.length - 1];
    const nextCursor =
      hasMore && lastRow ? lastRow.queueEntry.createdAt.toISOString() : null;

    return {
      roomId: input.roomId,
      items,
      nextCursor,
    };
  }

  async resolveMediaForStreaming(input: {
    mediaId: string;
    userId: string;
  }): Promise<StreamableMediaAsset> {
    const record = await this.repository.getMediaItemWithSender(input.mediaId);
    if (!record || record.media.deletedAt !== null) {
      throw new MediaHttpError(
        404,
        "MEDIA_NOT_FOUND",
        "Media item not found or expired",
      );
    }

    await this.assertRoomAccess(record.media.roomId, input.userId);

    let resolvedPath: string;
    try {
      resolvedPath = resolveSafeStoragePath(
        this.storageDir,
        record.media.filePath,
      );
    } catch (err) {
      if (err instanceof StoragePathError) {
        throw new MediaHttpError(
          404,
          "MEDIA_NOT_FOUND",
          "Media asset is unavailable",
        );
      }
      throw err;
    }

    let fileStat;
    try {
      fileStat = await stat(resolvedPath);
    } catch {
      throw new MediaHttpError(
        404,
        "MEDIA_NOT_FOUND",
        "Media file is unavailable",
      );
    }

    if (!fileStat.isFile()) {
      throw new MediaHttpError(
        404,
        "MEDIA_NOT_FOUND",
        "Media file is unavailable",
      );
    }

    return {
      filePath: resolvedPath,
      mimeType: record.media.mimeType,
      sizeBytes: fileStat.size,
    };
  }
}

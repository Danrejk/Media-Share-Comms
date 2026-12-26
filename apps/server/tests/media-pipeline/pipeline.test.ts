import { randomUUID } from "node:crypto";
import { chmod, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import multipart from "@fastify/multipart";
import {
  MAX_FILE_SIZE_BYTES,
  MEDIA_MAX_STORAGE_BYTES,
  MEDIA_RETENTION_HOURS,
  enqueueJobResponseSchema,
  enqueueMediaResponseSchema,
  linkPreviewResponseSchema,
  roomHistoryResponseSchema,
  uploadMediaResponseSchema,
  type WsServerMediaStatus,
} from "@media-share/shared";
import Fastify, { type FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { AppEnv } from "../../src/config/env.js";
import type { AppDatabase } from "../../src/db/index.js";
import type { MediaItemRow, QueueEntryRow } from "../../src/db/schema.js";
import {
  ALLOWED_YTDLP_EXTRACTORS,
  ALLOWED_YTDLP_EXTRACTORS_WITH_GENERIC,
  HTTPS_YTDLP_FORMAT_SELECTOR,
  ProcessExecutionError,
  YTDLP_IMPERSONATE_TARGET,
  buildYtDlpDownloadArgs,
  buildYtDlpMetadataArgs,
  defaultProcessRunner,
  downloadLinkSection,
  fetchLinkMetadata,
  registerMediaModuleWithDeps,
  shouldImpersonateYtDlp,
  type CreateMediaAndEnqueueInput,
  type DnsLookupFn,
  type ExecFileCallOptions,
  type ExecFileOutput,
  type MediaPipelineService,
  type MediaProcessRunner,
  type MediaRepository,
  type RoomAccessRecord,
} from "../../src/modules/media/index.js";
import {
  ServerEventBus,
  type AuthenticatedContext,
  type ServerModuleContext,
} from "../../src/types.js";

const ROOM_ID = "11111111-1111-4111-8111-111111111111";
const USER_ID = "22222222-2222-4222-8222-222222222222";
const OTHER_USER_ID = "33333333-3333-4333-8333-333333333333";

const VALID_MP4_BYTES = Buffer.from([
  0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d, 0x00,
  0x00, 0x02, 0x00, 0x69, 0x73, 0x6f, 0x6d, 0x6d, 0x70, 0x34, 0x31,
]);
const VALID_PNG_BYTES = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49,
  0x48, 0x44, 0x52,
]);
const VALID_GIF_BYTES = Buffer.from("GIF89a\x01\x00\x01\x00\x80\x00\x00", "latin1");
const ELF_BINARY_BYTES = Buffer.from([
  0x7f, 0x45, 0x4c, 0x46, 0x02, 0x01, 0x01, 0x00, 0x00, 0x00, 0x00, 0x00,
]);

interface RunnerCall {
  binary: string;
  args: readonly string[];
  options: ExecFileCallOptions;
}

class InMemoryMediaRepository implements MediaRepository {
  readonly rooms = new Map<string, RoomAccessRecord>();
  readonly members = new Set<string>();
  readonly bans = new Set<string>();
  readonly users = new Map<string, string>();
  readonly mediaItems = new Map<string, MediaItemRow>();
  readonly queueEntries: QueueEntryRow[] = [];
  private nowFn: () => Date;

  constructor(nowFn: () => Date) {
    this.nowFn = nowFn;
  }

  addRoom(id: string, maxClipSec: number): void {
    this.rooms.set(id, { id, maxClipSec });
  }

  addMember(roomId: string, userId: string, username: string): void {
    this.members.add(`${roomId}:${userId}`);
    this.users.set(userId, username);
  }

  banUser(roomId: string, userId: string): void {
    this.bans.add(`${roomId}:${userId}`);
  }

  async getRoomById(roomId: string): Promise<RoomAccessRecord | null> {
    return this.rooms.get(roomId) ?? null;
  }

  async isUserBannedFromRoom(roomId: string, userId: string): Promise<boolean> {
    return this.bans.has(`${roomId}:${userId}`);
  }

  async isUserMemberOfRoom(roomId: string, userId: string): Promise<boolean> {
    return this.members.has(`${roomId}:${userId}`);
  }

  async createMediaAndEnqueue(
    input: CreateMediaAndEnqueueInput,
  ): Promise<{ mediaItem: MediaItemRow; queueEntry: QueueEntryRow }> {
    const createdAt = this.nowFn();
    const mediaItem: MediaItemRow = {
      id: randomUUID(),
      roomId: input.roomId,
      uploadedByUserId: input.userId,
      kind: input.kind,
      source: input.source,
      sourceUrl: input.sourceUrl,
      title: input.title,
      filePath: input.filePath,
      mimeType: input.mimeType,
      sizeBytes: input.sizeBytes,
      durationMs: input.durationMs,
      createdAt,
      expiresAt: input.expiresAt,
      deletedAt: null,
    };
    this.mediaItems.set(mediaItem.id, mediaItem);

    const maxPos = this.queueEntries
      .filter((e) => e.roomId === input.roomId)
      .reduce((acc, e) => Math.max(acc, e.position), 0);

    const queueEntry: QueueEntryRow = {
      id: randomUUID(),
      roomId: input.roomId,
      mediaItemId: mediaItem.id,
      submittedByUserId: input.userId,
      position: maxPos + 1,
      status: "queued",
      createdAt,
      startedAt: null,
      endedAt: null,
    };
    this.queueEntries.push(queueEntry);

    return { mediaItem, queueEntry };
  }

  async enqueueExistingMedia(input: {
    roomId: string;
    mediaItemId: string;
    submittedByUserId: string;
  }): Promise<{ queueEntry: QueueEntryRow }> {
    const maxPos = this.queueEntries
      .filter((e) => e.roomId === input.roomId)
      .reduce((acc, e) => Math.max(acc, e.position), 0);

    const queueEntry: QueueEntryRow = {
      id: randomUUID(),
      roomId: input.roomId,
      mediaItemId: input.mediaItemId,
      submittedByUserId: input.submittedByUserId,
      position: maxPos + 1,
      status: "queued",
      createdAt: this.nowFn(),
      startedAt: null,
      endedAt: null,
    };
    this.queueEntries.push(queueEntry);
    return { queueEntry };
  }

  async getMediaItemWithSender(mediaId: string) {
    const media = this.mediaItems.get(mediaId);
    if (!media) {
      return null;
    }
    const uid = media.uploadedByUserId;
    const username = uid ? this.users.get(uid) : undefined;
    return {
      media,
      sender:
        uid && username
          ? { id: uid, username }
          : {
              id: "00000000-0000-0000-0000-000000000000",
              username: "deleted_user",
            },
    };
  }

  async getRoomHistory(input: {
    roomId: string;
    limit: number;
    cursor?: Date;
    now: Date;
  }) {
    const filtered = this.queueEntries
      .filter((entry) => {
        if (entry.roomId !== input.roomId) return false;
        const media = this.mediaItems.get(entry.mediaItemId);
        if (!media) return false;
        if (media.deletedAt !== null) return false;
        if (media.expiresAt.getTime() <= input.now.getTime()) return false;
        if (
          input.cursor &&
          entry.createdAt.getTime() >= input.cursor.getTime()
        ) {
          return false;
        }
        return true;
      })
      .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());

    const hasMore = filtered.length > input.limit;
    const page = filtered.slice(0, input.limit);

    return {
      hasMore,
      rows: page.map((queueEntry) => {
        const media = this.mediaItems.get(queueEntry.mediaItemId)!;
        const uid = queueEntry.submittedByUserId ?? media.uploadedByUserId;
        const username = uid ? this.users.get(uid) : undefined;
        return {
          queueEntry,
          media,
          sender:
            uid && username
              ? { id: uid, username }
              : {
                  id: "00000000-0000-0000-0000-000000000000",
                  username: "deleted_user",
                },
        };
      }),
    };
  }
}

function buildMultipartPayload(params: {
  fields: Record<string, string>;
  file?: { fieldName: string; fileName: string; contentType: string; data: Buffer };
}): { body: Buffer; contentType: string } {
  const boundary = `----MediaShareBoundary${randomUUID().replace(/-/g, "")}`;
  const chunks: Buffer[] = [];

  for (const [name, value] of Object.entries(params.fields)) {
    chunks.push(
      Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`,
        "utf8",
      ),
    );
  }

  if (params.file) {
    chunks.push(
      Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="${params.file.fieldName}"; filename="${params.file.fileName}"\r\nContent-Type: ${params.file.contentType}\r\n\r\n`,
        "utf8",
      ),
    );
    chunks.push(params.file.data);
    chunks.push(Buffer.from("\r\n", "utf8"));
  }

  chunks.push(Buffer.from(`--${boundary}--\r\n`, "utf8"));

  return {
    body: Buffer.concat(chunks),
    contentType: `multipart/form-data; boundary=${boundary}`,
  };
}

describe("Media Pipeline Routes & Events (pipeline.test.ts)", () => {
  let storageDir: string;
  let app: FastifyInstance;
  let repository: InMemoryMediaRepository;
  let events: ServerEventBus;
  let service: MediaPipelineService;
  let runnerCalls: RunnerCall[];
  let activeAuth: AuthenticatedContext | null;
  let currentNow: Date;
  let failBinary: string | null;
  let probeDurationSec: number;
  let dnsLookupImpl: DnsLookupFn;
  let customExecFile:
    | ((
        binary: string,
        args: readonly string[],
        options: ExecFileCallOptions,
      ) => Promise<ExecFileOutput | null>)
    | null;

  beforeEach(async () => {
    storageDir = await mkdtemp(path.join(os.tmpdir(), "media-pipeline-test-"));
    currentNow = new Date("2026-12-16T22:00:00.000Z");
    failBinary = null;
    probeDurationSec = 120;
    runnerCalls = [];
    customExecFile = null;
    dnsLookupImpl = async () => [{ address: "142.250.190.46", family: 4 }];

    repository = new InMemoryMediaRepository(() => {
      const t = new Date(currentNow.getTime());
      currentNow = new Date(currentNow.getTime() + 1000);
      return t;
    });
    repository.addRoom(ROOM_ID, 30);
    repository.addMember(ROOM_ID, USER_ID, "alice");

    activeAuth = {
      sessionId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      user: {
        id: USER_ID,
        username: "alice",
        role: "user",
        createdAt: "2026-12-01T00:00:00.000Z",
      },
    };

    events = new ServerEventBus();

    const fakeRunner: MediaProcessRunner = {
      async execFile(binary, args, options) {
        runnerCalls.push({ binary, args, options });

        if (customExecFile) {
          const override = await customExecFile(binary, args, options);
          if (override !== null) {
            return override;
          }
        }

        if (failBinary === binary) {
          throw new ProcessExecutionError(
            binary,
            `${binary} exited with code 1 at /internal/secret/path`,
            1,
            false,
            "ERROR: /internal/secret/path failed",
          );
        }

        if (binary === "yt-dlp" && args.includes("--dump-single-json")) {
          return {
            stdout: JSON.stringify({
              title: "Funny Retro Clip",
              duration: 185,
              thumbnail: "https://i.ytimg.com/vi/dQw4w9WgXcQ/hqdefault.jpg",
            }),
            stderr: "",
          };
        }

        if (binary === "yt-dlp" && args.includes("--download-sections")) {
          const outIdx = args.indexOf("-o");
          const template = outIdx >= 0 ? args[outIdx + 1] : undefined;
          if (!template) {
            throw new Error("Missing -o template");
          }
          const outFile = template.replace("%(ext)s", "mp4");
          await writeFile(outFile, VALID_MP4_BYTES);
          return { stdout: "", stderr: "" };
        }

        if (binary === "ffprobe") {
          return { stdout: `${probeDurationSec}\n`, stderr: "" };
        }

        if (binary === "ffmpeg") {
          const outputPath = args[args.length - 1];
          if (!outputPath) {
            throw new Error("Missing ffmpeg output path");
          }
          const payload = outputPath.endsWith(".gif")
            ? VALID_GIF_BYTES
            : outputPath.endsWith(".webp")
              ? Buffer.from("RIFF\x10\x00\x00\x00WEBPVP8 sanitized", "latin1")
              : Buffer.from("0123456789abcdefghijklmnopqrstuvwxyz", "utf8");
          await writeFile(outputPath, payload);
          return { stdout: "", stderr: "" };
        }

        throw new Error(`Unexpected binary ${binary}`);
      },
    };

    app = Fastify({ logger: false });
    await app.register(multipart, {
      limits: {
        fileSize: MAX_FILE_SIZE_BYTES,
        files: 1,
      },
    });

    const env: AppEnv = {
      NODE_ENV: "test",
      HOST: "127.0.0.1",
      PORT: 3000,
      LOG_LEVEL: "silent",
      DATABASE_URL: "postgresql://localhost:5432/test",
      SERVER_JOIN_PASSWORD: "test-password",
      ADMIN_USERNAME: undefined,
      ADMIN_PASSWORD: undefined,
      SESSION_TTL_DAYS: 30,
      MEDIA_STORAGE_DIR: storageDir,
      MEDIA_MAX_STORAGE_BYTES,
      MEDIA_RETENTION_HOURS,
      CORS_ORIGIN: ["http://localhost:1420"],
      CLIENT_LATEST_VERSION: "0.1.0",
    };

    const ctx: ServerModuleContext = {
      db: {} as AppDatabase,
      env,
      events,
      auth: {
        authenticateRequest: async () => activeAuth,
      },
    };

    const registered = await registerMediaModuleWithDeps(app, ctx, {
      repository,
      runner: fakeRunner,
      dnsLookup: (host) => dnsLookupImpl(host),
      fetchFn: async () => ({ status: 200, location: null }),
      scheduleRetention: false,
      now: () => currentNow,
    });
    service = registered.service;
  });

  afterEach(async () => {
    await service.waitForBackgroundJobs();
    await app.close();
    await rm(storageDir, { recursive: true, force: true });
  });

  it("enforces authentication (401) across every media endpoint", async () => {
    activeAuth = null;

    const previewRes = await app.inject({
      method: "POST",
      url: "/api/media/preview-link",
      payload: { url: "https://www.youtube.com/watch?v=dQw4w9WgXcQ" },
    });
    expect(previewRes.statusCode).toBe(401);

    const uploadRes = await app.inject({
      method: "POST",
      url: "/api/media/upload",
    });
    expect(uploadRes.statusCode).toBe(401);

    const enqueueRes = await app.inject({
      method: "POST",
      url: "/api/media/enqueue",
      payload: {
        roomId: ROOM_ID,
        source: "link",
        url: "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
        startSec: 0,
        endSec: 15,
      },
    });
    expect(enqueueRes.statusCode).toBe(401);

    const historyRes = await app.inject({
      method: "GET",
      url: `/api/rooms/${ROOM_ID}/history`,
    });
    expect(historyRes.statusCode).toBe(401);

    const streamRes = await app.inject({
      method: "GET",
      url: `/api/media/${randomUUID()}`,
    });
    expect(streamRes.statusCode).toBe(401);
  });

  it("returns SSRF-checked link preview with ?t= timestamp and null previewStreamUrl", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/api/media/preview-link",
      payload: {
        url: "https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=1m30s",
      },
    });

    expect(res.statusCode).toBe(200);
    const body = linkPreviewResponseSchema.parse(res.json());
    expect(body.provider).toBe("youtube");
    expect(body.title).toBe("Funny Retro Clip");
    expect(body.durationSec).toBe(185);
    expect(body.defaultStartSec).toBe(90);
    expect(body.defaultEndSec).toBe(185);
    expect(body.previewStreamUrl).toBeNull();

    expect(runnerCalls).toHaveLength(1);
    expect(runnerCalls[0]?.binary).toBe("yt-dlp");
    expect(runnerCalls[0]?.args).toEqual([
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
      "youtube,youtube:clip,youtubeytbe,tiktok,vm.tiktok,reddit,facebook,facebook:reel,facebookredirecturl,facebookpluginsvideo,instagram,instagram:story,-generic",
      "--extractor-args",
      "youtube:skip=translated_subs",
      "--",
      "https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=1m30s",
    ]);
  });

  it("blocks http:// and private DNS links before invoking yt-dlp", async () => {
    const httpRes = await app.inject({
      method: "POST",
      url: "/api/media/preview-link",
      payload: { url: "http://www.youtube.com/watch?v=dQw4w9WgXcQ" },
    });
    expect(httpRes.statusCode).toBe(400);
    expect(runnerCalls).toHaveLength(0);

    dnsLookupImpl = async () => [{ address: "169.254.169.254", family: 4 }];
    const privateDnsRes = await app.inject({
      method: "POST",
      url: "/api/media/preview-link",
      payload: { url: "https://www.youtube.com/watch?v=dQw4w9WgXcQ" },
    });
    expect(privateDnsRes.statusCode).toBe(400);
    expect(runnerCalls).toHaveLength(0);
  });

  it("rejects spoofed .mp4 uploads with ELF bytes (415) and cleans temp files", async () => {
    const mp = buildMultipartPayload({
      fields: { roomId: ROOM_ID, title: "Spoofed video" },
      file: {
        fieldName: "file",
        fileName: "innocent.mp4",
        contentType: "video/mp4",
        data: ELF_BINARY_BYTES,
      },
    });

    const res = await app.inject({
      method: "POST",
      url: "/api/media/upload",
      headers: { "content-type": mp.contentType },
      payload: mp.body,
    });

    expect(res.statusCode).toBe(415);
    expect(runnerCalls).toHaveLength(0);
    const tmpLeftovers = await readdir(path.join(storageDir, ".tmp"));
    expect(tmpLeftovers).toEqual([]);
  });

  it("enforces MAX_FILE_SIZE_BYTES (50 MB) limit on uploads", async () => {
    const tempFile = path.join(storageDir, ".tmp", "oversized.tmp");
    await writeFile(tempFile, VALID_MP4_BYTES);

    await expect(
      service.processUploadedFile({
        user: { id: USER_ID, username: "alice" },
        roomId: ROOM_ID,
        tempFilePath: tempFile,
        originalFileName: "huge.mp4",
        sizeBytes: MAX_FILE_SIZE_BYTES + 1,
      }),
    ).rejects.toMatchObject({
      statusCode: 413,
      code: "FILE_TOO_LARGE",
    });
  });

  it("persists source='recording' only for video uploads and forces 'upload' for images", async () => {
    const videoMp = buildMultipartPayload({
      fields: {
        roomId: ROOM_ID,
        source: "recording",
        startSec: "0",
        endSec: "5",
      },
      file: {
        fieldName: "file",
        fileName: "cam.mp4",
        contentType: "video/mp4",
        data: VALID_MP4_BYTES,
      },
    });
    const videoRes = await app.inject({
      method: "POST",
      url: "/api/media/upload",
      headers: { "content-type": videoMp.contentType },
      payload: videoMp.body,
    });
    expect(videoRes.statusCode).toBe(201);
    const videoBody = uploadMediaResponseSchema.parse(videoRes.json());
    expect(videoBody.mediaItem.kind).toBe("video");
    expect(videoBody.mediaItem.source).toBe("recording");

    const imageMp = buildMultipartPayload({
      fields: {
        roomId: ROOM_ID,
        source: "recording",
        displaySec: "5",
      },
      file: {
        fieldName: "file",
        fileName: "fake-cam.png",
        contentType: "image/png",
        data: VALID_PNG_BYTES,
      },
    });
    const imageRes = await app.inject({
      method: "POST",
      url: "/api/media/upload",
      headers: { "content-type": imageMp.contentType },
      payload: imageMp.body,
    });
    expect(imageRes.statusCode).toBe(201);
    const imageBody = uploadMediaResponseSchema.parse(imageRes.json());
    expect(imageBody.mediaItem.kind).toBe("image");
    expect(imageBody.mediaItem.source).toBe("upload");
  });

  it("uploads and transcodes MP4 video clamping to room maxClipSec with loudnorm and -map_metadata -1", async () => {
    const statusEvents: WsServerMediaStatus[] = [];
    const enqueuedEvents: { roomId: string; queueEntryId: string }[] = [];
    events.on("media:status", (evt) => statusEvents.push(evt));
    events.on("media:enqueued", (evt) => enqueuedEvents.push(evt));

    const mp = buildMultipartPayload({
      fields: {
        roomId: ROOM_ID,
        title: "Epic Game Clip",
        startSec: "5",
        endSec: "55", // requested 50s, room maxClipSec = 30s
      },
      file: {
        fieldName: "file",
        fileName: "clip.mp4",
        contentType: "application/octet-stream", // intentionally spoofed; magic bytes decide
        data: VALID_MP4_BYTES,
      },
    });

    const res = await app.inject({
      method: "POST",
      url: "/api/media/upload",
      headers: { "content-type": mp.contentType },
      payload: mp.body,
    });

    expect(res.statusCode).toBe(201);
    const body = uploadMediaResponseSchema.parse(res.json());
    expect(body.mediaItem.kind).toBe("video");
    expect(body.mediaItem.mimeType).toBe("video/webm");
    expect(body.mediaItem.durationMs).toBe(30_000);
    expect(body.queueEntry.status).toBe("queued");

    const ffmpegCall = runnerCalls.find((c) => c.binary === "ffmpeg");
    expect(ffmpegCall).toBeDefined();
    expect(ffmpegCall?.args).toContain("-ss");
    expect(ffmpegCall?.args).toContain("5");
    expect(ffmpegCall?.args).toContain("-t");
    expect(ffmpegCall?.args).toContain("30");
    expect(ffmpegCall?.args).toContain("-af");
    expect(ffmpegCall?.args).toContain("asetpts=PTS-STARTPTS,loudnorm=I=-16:TP=-1.5:LRA=11");
    expect(ffmpegCall?.args).toContain("-map_metadata");
    expect(ffmpegCall?.args).toContain("-1");
    expect(ffmpegCall?.args).toContain("webm");

    expect(statusEvents.map((e) => `${e.status}:${e.stage}`)).toEqual([
      "processing:transcoding",
      "ready:enqueued",
    ]);
    expect(enqueuedEvents).toEqual([
      { roomId: ROOM_ID, queueEntryId: body.queueEntry.id },
    ]);
  });

  it("uploads PNG and GIF validating 3..15s displaySec and stripping EXIF metadata via ffmpeg", async () => {
    const statusEvents: WsServerMediaStatus[] = [];
    events.on("media:status", (evt) => statusEvents.push(evt));

    // Reject displaySec < 3
    const badPng = buildMultipartPayload({
      fields: { roomId: ROOM_ID, displaySec: "2" },
      file: {
        fieldName: "file",
        fileName: "meme.png",
        contentType: "image/png",
        data: VALID_PNG_BYTES,
      },
    });
    const badRes = await app.inject({
      method: "POST",
      url: "/api/media/upload",
      headers: { "content-type": badPng.contentType },
      payload: badPng.body,
    });
    expect(badRes.statusCode).toBe(400);

    // Valid PNG with displaySec = 8
    const goodPng = buildMultipartPayload({
      fields: { roomId: ROOM_ID, displaySec: "8", title: "Clean Meme" },
      file: {
        fieldName: "file",
        fileName: "meme.png",
        contentType: "image/png",
        data: VALID_PNG_BYTES,
      },
    });
    const pngRes = await app.inject({
      method: "POST",
      url: "/api/media/upload",
      headers: { "content-type": goodPng.contentType },
      payload: goodPng.body,
    });
    expect(pngRes.statusCode).toBe(201);
    const pngBody = uploadMediaResponseSchema.parse(pngRes.json());
    expect(pngBody.mediaItem.kind).toBe("image");
    expect(pngBody.mediaItem.mimeType).toBe("image/webp");
    expect(pngBody.mediaItem.durationMs).toBe(8000);

    // Valid GIF with default displaySec (5s)
    const goodGif = buildMultipartPayload({
      fields: { roomId: ROOM_ID, title: "Animated Cat" },
      file: {
        fieldName: "file",
        fileName: "cat.gif",
        contentType: "image/gif",
        data: VALID_GIF_BYTES,
      },
    });
    const gifRes = await app.inject({
      method: "POST",
      url: "/api/media/upload",
      headers: { "content-type": goodGif.contentType },
      payload: goodGif.body,
    });
    expect(gifRes.statusCode).toBe(201);
    const gifBody = uploadMediaResponseSchema.parse(gifRes.json());
    expect(gifBody.mediaItem.kind).toBe("gif");
    expect(gifBody.mediaItem.mimeType).toBe("image/gif");
    expect(gifBody.mediaItem.durationMs).toBe(5000);

    const ffmpegCalls = runnerCalls.filter((c) => c.binary === "ffmpeg");
    expect(ffmpegCalls).toHaveLength(2);
    for (const call of ffmpegCalls) {
      expect(call.args).toContain("-map_metadata");
      expect(call.args).toContain("-1");
    }
    expect(ffmpegCalls[1]?.args).toContain("gif");
    expect(statusEvents.map((e) => `${e.status}:${e.stage}`)).toEqual([
      "processing:sanitizing",
      "ready:enqueued",
      "processing:sanitizing",
      "ready:enqueued",
    ]);
  });

  it("allows more than three active clips per user (legacy queue cap removed)", async () => {
    for (let i = 0; i < 5; i += 1) {
      const mp = buildMultipartPayload({
        fields: { roomId: ROOM_ID, title: `Meme ${i + 1}` },
        file: {
          fieldName: "file",
          fileName: `meme-${i}.png`,
          contentType: "image/png",
          data: VALID_PNG_BYTES,
        },
      });
      const res = await app.inject({
        method: "POST",
        url: "/api/media/upload",
        headers: { "content-type": mp.contentType },
        payload: mp.body,
      });
      expect(res.statusCode).toBe(201);
    }
  });

  it("enqueues external links asynchronously (202), emits downloading -> transcoding -> enqueued, and passes exact execFile args", async () => {
    const statusEvents: WsServerMediaStatus[] = [];
    const enqueuedEvents: { roomId: string; queueEntryId: string }[] = [];
    events.on("media:status", (evt) => statusEvents.push(evt));
    events.on("media:enqueued", (evt) => enqueuedEvents.push(evt));

    const res = await app.inject({
      method: "POST",
      url: "/api/media/enqueue",
      payload: {
        roomId: ROOM_ID,
        source: "link",
        url: "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
        startSec: 10,
        endSec: 55, // requested 45s, clamped to room maxClipSec = 30s
        title: "Rickroll Clip",
      },
    });

    expect(res.statusCode).toBe(202);
    const jobBody = enqueueJobResponseSchema.parse(res.json());
    expect(jobBody.job.status).toBe("processing");
    expect(jobBody.job.stage).toBe("downloading");

    await service.waitForBackgroundJobs();

    const ytdlpCall = runnerCalls.find((c) => c.binary === "yt-dlp");
    expect(ytdlpCall).toBeDefined();
    expect(ytdlpCall?.args).toContain("--download-sections");
    expect(ytdlpCall?.args).toContain("*10-40");
    expect(ytdlpCall?.args).toContain("--no-playlist");
    expect(ytdlpCall?.args).toContain("--max-filesize");
    expect(ytdlpCall?.args).toContain("50M");

    const ffmpegCall = runnerCalls.find((c) => c.binary === "ffmpeg");
    expect(ffmpegCall).toBeDefined();
    expect(ffmpegCall?.args).toContain("-af");
    expect(ffmpegCall?.args).toContain("asetpts=PTS-STARTPTS,loudnorm=I=-16:TP=-1.5:LRA=11");
    expect(ffmpegCall?.args).toContain("-map_metadata");
    expect(ffmpegCall?.args).toContain("-1");
    expect(ffmpegCall?.args).toContain("-t");
    expect(ffmpegCall?.args).toContain("30");

    expect(statusEvents.map((e) => `${e.status}:${e.stage}`)).toEqual([
      "processing:downloading",
      "processing:transcoding",
      "ready:enqueued",
    ]);
    expect(statusEvents[2]?.mediaItemId).toBeDefined();
    expect(statusEvents[2]?.queueEntryId).toBeDefined();
    expect(enqueuedEvents).toHaveLength(1);

    // Temp job folder must be cleaned up
    const tmpLeftovers = await readdir(path.join(storageDir, ".tmp"));
    expect(tmpLeftovers).toEqual([]);
  });

  it("emits failed media:status with sanitized message and cleans up temp files when yt-dlp fails", async () => {
    failBinary = "yt-dlp";
    const statusEvents: WsServerMediaStatus[] = [];
    events.on("media:status", (evt) => statusEvents.push(evt));

    const res = await app.inject({
      method: "POST",
      url: "/api/media/enqueue",
      payload: {
        roomId: ROOM_ID,
        source: "link",
        url: "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
        startSec: 0,
        endSec: 15,
      },
    });

    expect(res.statusCode).toBe(202);
    await service.waitForBackgroundJobs();

    expect(statusEvents.map((e) => e.status)).toEqual(["processing", "failed"]);
    expect(statusEvents[1]?.errorMessage).toBe(
      "Failed to fetch media from the provided link",
    );
    expect(statusEvents[1]?.errorMessage).not.toContain("/internal/secret");

    const tmpLeftovers = await readdir(path.join(storageDir, ".tmp"));
    expect(tmpLeftovers).toEqual([]);
  });

  it("supports replay enqueue, cursor-paginated room history, Range 206 streaming, and 403 room/ban checks", async () => {
    // Upload 2 items
    const mp1 = buildMultipartPayload({
      fields: { roomId: ROOM_ID, title: "First Clip" },
      file: {
        fieldName: "file",
        fileName: "first.mp4",
        contentType: "video/mp4",
        data: VALID_MP4_BYTES,
      },
    });
    const up1 = await app.inject({
      method: "POST",
      url: "/api/media/upload",
      headers: { "content-type": mp1.contentType },
      payload: mp1.body,
    });
    const uploaded1 = uploadMediaResponseSchema.parse(up1.json());

    // Replay existing item via POST /api/media/enqueue
    const replayRes = await app.inject({
      method: "POST",
      url: "/api/media/enqueue",
      payload: {
        roomId: ROOM_ID,
        source: "upload",
        mediaItemId: uploaded1.mediaItem.id,
        startSec: 0,
        endSec: 20,
      },
    });
    expect(replayRes.statusCode).toBe(201);
    const replayed = enqueueMediaResponseSchema.parse(replayRes.json());
    expect(replayed.mediaItem.id).toBe(uploaded1.mediaItem.id);
    expect(replayed.queueEntry.position).toBe(2);

    // Room history pagination (limit=1)
    const hist1Res = await app.inject({
      method: "GET",
      url: `/api/rooms/${ROOM_ID}/history?limit=1`,
    });
    expect(hist1Res.statusCode).toBe(200);
    const hist1 = roomHistoryResponseSchema.parse(hist1Res.json());
    expect(hist1.items).toHaveLength(1);
    expect(hist1.items[0]?.id).toBe(replayed.queueEntry.id);
    expect(hist1.nextCursor).not.toBeNull();

    const hist2Res = await app.inject({
      method: "GET",
      url: `/api/rooms/${ROOM_ID}/history?limit=1&cursor=${encodeURIComponent(hist1.nextCursor!)}`,
    });
    expect(hist2Res.statusCode).toBe(200);
    const hist2 = roomHistoryResponseSchema.parse(hist2Res.json());
    expect(hist2.items).toHaveLength(1);
    expect(hist2.items[0]?.id).toBe(uploaded1.queueEntry.id);
    expect(hist2.nextCursor).toBeNull();

    // Full media stream (200)
    const fullRes = await app.inject({
      method: "GET",
      url: uploaded1.mediaItem.mediaUrl,
    });
    expect(fullRes.statusCode).toBe(200);
    expect(fullRes.headers["accept-ranges"]).toBe("bytes");
    expect(fullRes.headers["x-content-type-options"]).toBe("nosniff");
    expect(fullRes.headers["content-type"]).toBe("video/webm");
    expect(fullRes.body).toBe("0123456789abcdefghijklmnopqrstuvwxyz");

    // Partial HTTP Range stream (206)
    const rangeRes = await app.inject({
      method: "GET",
      url: uploaded1.mediaItem.mediaUrl,
      headers: { range: "bytes=0-9" },
    });
    expect(rangeRes.statusCode).toBe(206);
    expect(rangeRes.headers["content-range"]).toBe("bytes 0-9/36");
    expect(rangeRes.headers["content-length"]).toBe("10");
    expect(rangeRes.body).toBe("0123456789");

    // Invalid Range (416)
    const badRangeRes = await app.inject({
      method: "GET",
      url: uploaded1.mediaItem.mediaUrl,
      headers: { range: "bytes=999-1200" },
    });
    expect(badRangeRes.statusCode).toBe(416);
    expect(badRangeRes.headers["content-range"]).toBe("bytes */36");

    // Non-member receives 403
    activeAuth = {
      sessionId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
      user: {
        id: OTHER_USER_ID,
        username: "bob",
        role: "user",
        createdAt: "2026-12-01T00:00:00.000Z",
      },
    };
    const nonMemberRes = await app.inject({
      method: "GET",
      url: uploaded1.mediaItem.mediaUrl,
    });
    expect(nonMemberRes.statusCode).toBe(403);

    // Banned member receives 403
    repository.addMember(ROOM_ID, OTHER_USER_ID, "bob");
    repository.banUser(ROOM_ID, OTHER_USER_ID);
    const bannedRes = await app.inject({
      method: "GET",
      url: uploaded1.mediaItem.mediaUrl,
    });
    expect(bannedRes.statusCode).toBe(403);
  });

  it("verifies defaultProcessRunner executes without shell interpolation (shell: false)", async () => {
    const marker = "$(echo shell_injected)";
    const { stdout } = await defaultProcessRunner.execFile(
      process.execPath,
      ["-e", "process.stdout.write(process.argv[1])", marker],
      { timeoutMs: 5_000, maxBufferBytes: 1024 * 1024 },
    );
    // If shell were enabled, $(echo ...) would have been evaluated instead of preserved literally
    expect(stdout).toBe(marker);
  });

  it("uses fast VP9 realtime/row-mt/30fps flags, skips loudnorm with -an on no-audio video, and falls back if loudnorm fails", async () => {
    const { transcodeVideoToWebm } = await import(
      "../../src/modules/media/runner.js"
    );

    const noAudioCalls: Array<readonly string[]> = [];
    await transcodeVideoToWebm(
      {
        async execFile(_binary, args) {
          noAudioCalls.push(args);
          return { stdout: "", stderr: "" };
        },
      },
      "/tmp/in.mp4",
      "/tmp/out.webm",
      { durationSec: 5, hasAudio: false },
    );
    expect(noAudioCalls).toHaveLength(1);
    expect(noAudioCalls[0]).toContain("libvpx-vp9");
    expect(noAudioCalls[0]).toContain("realtime");
    expect(noAudioCalls[0]).toContain("-row-mt");
    expect(noAudioCalls[0]).toContain("-an");
    expect(noAudioCalls[0]).not.toContain("-af");
    expect(noAudioCalls[0]?.join(" ")).toContain("fps=fps=min(30\\,if(gt(source_fps\\,0)\\,source_fps\\,30))");

    // Loudnorm failure retries automatically with aresample=48000
    const retryCalls: Array<readonly string[]> = [];
    await transcodeVideoToWebm(
      {
        async execFile(binary, args) {
          retryCalls.push(args);
          if (retryCalls.length === 1) {
            throw new ProcessExecutionError(binary, "loudnorm error", 1, false, "loudnorm failed");
          }
          return { stdout: "", stderr: "" };
        },
      },
      "/tmp/in_audio.mp4",
      "/tmp/out_audio.webm",
      { durationSec: 2, hasAudio: true },
    );
    expect(retryCalls).toHaveLength(2);
    expect(retryCalls[0]?.join(" ")).toContain("loudnorm=I=-16:TP=-1.5:LRA=11");
    expect(retryCalls[1]?.join(" ")).toContain("aresample=48000");
    expect(retryCalls[1]?.join(" ")).not.toContain("loudnorm");
  });

  it("quotes HTTPS url filter in yt-dlp format selector and supports fractional startSec/endSec/displaySec", async () => {
    expect(HTTPS_YTDLP_FORMAT_SELECTOR).toContain("url^='https://'");
    expect(HTTPS_YTDLP_FORMAT_SELECTOR).not.toContain("url^=https://]");

    // Link enqueue with fractional seconds
    const enqueueRes = await app.inject({
      method: "POST",
      url: "/api/media/enqueue",
      payload: {
        roomId: ROOM_ID,
        source: "link",
        url: "https://youtu.be/dQw4w9WgXcQ",
        startSec: 1.5,
        endSec: 6.5,
      },
    });
    expect(enqueueRes.statusCode).toBe(202);
    await service.waitForBackgroundJobs();

    const ytdlpCall = runnerCalls.find((c) => c.binary === "yt-dlp");
    expect(ytdlpCall?.args).toContain("--js-runtimes");
    expect(ytdlpCall?.args).toContain("node");
    expect(ytdlpCall?.args).toContain("*1.5-6.5");
    expect(ytdlpCall?.args).toContain(HTTPS_YTDLP_FORMAT_SELECTOR);

    const linkFfmpeg = runnerCalls.find((c) => c.binary === "ffmpeg");
    expect(linkFfmpeg?.args).toContain("-t");
    expect(linkFfmpeg?.args).toContain("5");

    // Multipart upload with comma decimals (startSec="1,5", endSec="6,5") and fractional displaySec
    runnerCalls = [];
    const mpVideo = buildMultipartPayload({
      fields: {
        roomId: ROOM_ID,
        title: "Comma Fractional Clip",
        startSec: "1,5",
        endSec: "6,5",
      },
      file: {
        fieldName: "file",
        fileName: "clip.mp4",
        contentType: "video/mp4",
        data: VALID_MP4_BYTES,
      },
    });
    const upVideo = await app.inject({
      method: "POST",
      url: "/api/media/upload",
      headers: { "content-type": mpVideo.contentType },
      payload: mpVideo.body,
    });
    expect(upVideo.statusCode).toBe(201);
    const upFfmpeg = runnerCalls.find((c) => c.binary === "ffmpeg");
    expect(upFfmpeg?.args).toContain("-ss");
    expect(upFfmpeg?.args).toContain("1.5");
    expect(upFfmpeg?.args).toContain("-t");
    expect(upFfmpeg?.args).toContain("5");

    const mpImage = buildMultipartPayload({
      fields: {
        roomId: ROOM_ID,
        title: "Fractional Image",
        displaySec: "4,5",
      },
      file: {
        fieldName: "file",
        fileName: "meme.png",
        contentType: "image/png",
        data: VALID_PNG_BYTES,
      },
    });
    const upImage = await app.inject({
      method: "POST",
      url: "/api/media/upload",
      headers: { "content-type": mpImage.contentType },
      payload: mpImage.body,
    });
    expect(upImage.statusCode).toBe(201);
    expect(uploadMediaResponseSchema.parse(upImage.json()).mediaItem.durationMs).toBe(4500);
  });

  it("uses --impersonate chrome for Reddit and falls back cleanly without --impersonate or onto v.redd.it HLS", async () => {
    // 1. Reddit share link uses extractors with generic and retries without --impersonate when unavailable
    let impersonateRetried = false;
    customExecFile = async (binary, args) => {
      if (binary === "yt-dlp" && args.includes("--impersonate")) {
        impersonateRetried = true;
        throw new ProcessExecutionError(
          "yt-dlp",
          "impersonate unavailable",
          1,
          false,
          'YoutubeDLError: Impersonate target "chrome" is not available',
        );
      }
      return null;
    };

    const sharePreview = await app.inject({
      method: "POST",
      url: "/api/media/preview-link",
      payload: { url: "https://www.reddit.com/r/videos/s/ShareId123" },
    });
    expect(sharePreview.statusCode).toBe(200);
    expect(impersonateRetried).toBe(true);
    expect(runnerCalls).toHaveLength(2);
    expect(runnerCalls[0]?.args).toContain("--impersonate");
    expect(runnerCalls[0]?.args).toContain(ALLOWED_YTDLP_EXTRACTORS_WITH_GENERIC);
    expect(runnerCalls[1]?.args).not.toContain("--impersonate");

    // 2. v.redd.it falls back to SSRF-validated HLSPlaylist.m3u8 on preview and download when www.reddit.com returns 403
    runnerCalls = [];
    customExecFile = async (binary, args) => {
      if (binary === "yt-dlp") {
        const target = args[args.length - 1] ?? "";
        if (!target.includes("HLSPlaylist.m3u8")) {
          throw new ProcessExecutionError(
            "yt-dlp",
            "reddit blocked",
            1,
            false,
            "ERROR: [Reddit] zv89llsvexdz: Account authentication is required.",
          );
        }
        if (args.includes("--dump-single-json")) {
          return {
            stdout: JSON.stringify({
              title: "HLSPlaylist",
              duration: 11,
              thumbnail: null,
            }),
            stderr: "",
          };
        }
      }
      return null;
    };

    const vreddPreview = await app.inject({
      method: "POST",
      url: "/api/media/preview-link",
      payload: { url: "https://v.redd.it/zv89llsvexdz" },
    });
    expect(vreddPreview.statusCode).toBe(200);
    const previewBody = linkPreviewResponseSchema.parse(vreddPreview.json());
    expect(previewBody.url).toBe("https://v.redd.it/zv89llsvexdz/HLSPlaylist.m3u8");
    expect(previewBody.title).toBe("Reddit video (zv89llsvexdz)");
    expect(previewBody.durationSec).toBe(11);

    const statusEvents: WsServerMediaStatus[] = [];
    events.on("media:status", (evt) => statusEvents.push(evt));
    const vreddEnqueue = await app.inject({
      method: "POST",
      url: "/api/media/enqueue",
      payload: {
        roomId: ROOM_ID,
        source: "link",
        url: "https://v.redd.it/zv89llsvexdz",
        startSec: 1.5,
        endSec: 6.5,
      },
    });
    expect(vreddEnqueue.statusCode).toBe(202);
    await service.waitForBackgroundJobs();
    expect(statusEvents.map((e) => e.status)).toEqual([
      "processing",
      "processing",
      "ready",
    ]);
  });

  it("copies cookiesFile to a temporary path for yt-dlp --cookies, cleans it up, and reports missing files", async () => {
    const { access } = await import("node:fs/promises");

    const sourceCookies = path.join(storageDir, "cookies.txt");
    await writeFile(
      sourceCookies,
      "# Netscape HTTP Cookie File\n.reddit.com\tTRUE\t/\tTRUE\t0\tloid\tabc123\n",
      "utf8",
    );

    let seenTempCookiesPath: string | null = null;
    let seenTempCookiesContent = "";
    const mockRunner: MediaProcessRunner = {
      async execFile(_binary, args) {
        const idx = args.indexOf("--cookies");
        if (idx >= 0) {
          seenTempCookiesPath = args[idx + 1] ?? null;
          if (seenTempCookiesPath) {
            seenTempCookiesContent = await readFile(seenTempCookiesPath, "utf8");
          }
        }
        return {
          stdout: JSON.stringify({ title: "Auth Clip", duration: 12 }),
          stderr: "",
        };
      },
    };

    const safeUrl = {
      href: "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
      hostname: "www.youtube.com",
      provider: "youtube" as const,
      resolvedAddresses: ["142.250.190.46"],
    };

    await fetchLinkMetadata(mockRunner, safeUrl, { cookiesFile: sourceCookies });

    expect(seenTempCookiesPath).not.toBeNull();
    expect(seenTempCookiesPath).not.toBe(sourceCookies);
    expect(seenTempCookiesContent).toContain("loid\tabc123");
    // Temp copy must be cleaned up after yt-dlp completes
    await expect(access(seenTempCookiesPath!)).rejects.toThrow();

    // Missing cookies file degrades gracefully without passing --cookies and notifies callback
    seenTempCookiesPath = null;
    const readErrorCodes: string[] = [];
    await fetchLinkMetadata(mockRunner, safeUrl, {
      cookiesFile: path.join(storageDir, "does-not-exist.txt"),
      onCookiesReadError: (code) => readErrorCodes.push(code),
    });
    expect(seenTempCookiesPath).toBeNull();
    expect(readErrorCodes).toEqual(["ENOENT"]);
  });

  it("builds yt-dlp metadata and download args with --impersonate chrome only for Reddit non-playlist URLs", () => {
    const canonicalReddit = {
      href: "https://www.reddit.com/r/lovethissmug/comments/1ykopvl/i_love_old_ytpesque_clips_where_a_scene_is/",
      hostname: "www.reddit.com",
      provider: "reddit" as const,
      resolvedAddresses: ["151.101.1.140"],
    };
    const shareReddit = {
      href: "https://www.reddit.com/r/lovethissmug/s/hy6u5AbjzL",
      hostname: "www.reddit.com",
      provider: "reddit" as const,
      resolvedAddresses: ["151.101.1.140"],
    };
    const oldReddit = {
      href: "https://old.reddit.com/r/videos/comments/6rrwyj/that_small_heart_attack/",
      hostname: "old.reddit.com",
      provider: "reddit" as const,
      resolvedAddresses: ["151.101.1.140"],
    };
    const shortReddIt = {
      href: "https://redd.it/6rrwyj",
      hostname: "redd.it",
      provider: "reddit" as const,
      resolvedAddresses: ["151.101.1.140"],
    };
    const directVReddIt = {
      href: "https://v.redd.it/zv89llsvexdz",
      hostname: "v.redd.it",
      provider: "reddit" as const,
      resolvedAddresses: ["151.101.1.140"],
    };
    const directHlsPlaylist = {
      href: "https://v.redd.it/zv89llsvexdz/HLSPlaylist.m3u8",
      hostname: "v.redd.it",
      provider: "reddit" as const,
      resolvedAddresses: ["151.101.1.140"],
    };
    const directDashPlaylist = {
      href: "https://v.redd.it/zv89llsvexdz/DASHPlaylist.mpd",
      hostname: "v.redd.it",
      provider: "reddit" as const,
      resolvedAddresses: ["151.101.1.140"],
    };
    const youtubeUrl = {
      href: "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
      hostname: "www.youtube.com",
      provider: "youtube" as const,
      resolvedAddresses: ["142.250.190.46"],
    };

    expect(shouldImpersonateYtDlp(canonicalReddit)).toBe(true);
    expect(shouldImpersonateYtDlp(shareReddit)).toBe(true);
    expect(shouldImpersonateYtDlp(oldReddit)).toBe(true);
    expect(shouldImpersonateYtDlp(shortReddIt)).toBe(true);
    expect(shouldImpersonateYtDlp(directVReddIt)).toBe(true);
    expect(shouldImpersonateYtDlp(directHlsPlaylist)).toBe(false);
    expect(shouldImpersonateYtDlp(directDashPlaylist)).toBe(false);
    expect(shouldImpersonateYtDlp(youtubeUrl)).toBe(false);

    const metaArgs = buildYtDlpMetadataArgs(canonicalReddit, {
      cookiesPath: "/tmp/c.txt",
    });
    expect(metaArgs).toEqual([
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
      ALLOWED_YTDLP_EXTRACTORS,
      "--impersonate",
      YTDLP_IMPERSONATE_TARGET,
      "--cookies",
      "/tmp/c.txt",
      "--",
      canonicalReddit.href,
    ]);

    const dlArgs = buildYtDlpDownloadArgs(
      canonicalReddit,
      1.5,
      6.5,
      "/tmp/out/source.%(ext)s",
      { cookiesPath: "/tmp/c.txt" },
    );
    expect(dlArgs).toEqual([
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
      "4",
      "--download-sections",
      "*1.5-6.5",
      "--max-filesize",
      "50M",
      "-f",
      HTTPS_YTDLP_FORMAT_SELECTOR,
      "--use-extractors",
      ALLOWED_YTDLP_EXTRACTORS,
      "--impersonate",
      YTDLP_IMPERSONATE_TARGET,
      "--cookies",
      "/tmp/c.txt",
      "-o",
      "/tmp/out/source.%(ext)s",
      "--",
      canonicalReddit.href,
    ]);

    expect(buildYtDlpMetadataArgs(shareReddit)).toContain(
      ALLOWED_YTDLP_EXTRACTORS_WITH_GENERIC,
    );
    expect(buildYtDlpMetadataArgs(shortReddIt)).toContain(
      ALLOWED_YTDLP_EXTRACTORS_WITH_GENERIC,
    );
    expect(buildYtDlpMetadataArgs(directVReddIt)).toContain(
      ALLOWED_YTDLP_EXTRACTORS_WITH_GENERIC,
    );

    const canonicalInstagram: SafeMediaUrl = {
      href: "https://www.instagram.com/reel/C1abcDEF234/",
      hostname: "www.instagram.com",
      provider: "instagram",
      resolvedAddresses: ["157.240.1.174"],
    };
    const shareInstagram: SafeMediaUrl = {
      href: "https://www.instagram.com/share/reel/BA123xyz/",
      hostname: "www.instagram.com",
      provider: "instagram",
      resolvedAddresses: ["157.240.1.174"],
    };
    const shortInstagram: SafeMediaUrl = {
      href: "https://instagr.am/p/C1abcDEF234/",
      hostname: "instagr.am",
      provider: "instagram",
      resolvedAddresses: ["157.240.1.174"],
    };
    expect(buildYtDlpMetadataArgs(canonicalInstagram)).toContain(
      ALLOWED_YTDLP_EXTRACTORS,
    );
    expect(buildYtDlpMetadataArgs(shareInstagram)).toContain(
      ALLOWED_YTDLP_EXTRACTORS_WITH_GENERIC,
    );
    expect(buildYtDlpMetadataArgs(shortInstagram)).toContain(
      ALLOWED_YTDLP_EXTRACTORS_WITH_GENERIC,
    );

    const hlsArgs = buildYtDlpMetadataArgs(directHlsPlaylist, {
      cookiesPath: "/tmp/c.txt",
    });
    expect(hlsArgs).not.toContain("--impersonate");
    expect(hlsArgs).toContain("--cookies");
    expect(hlsArgs).toContain(ALLOWED_YTDLP_EXTRACTORS_WITH_GENERIC);

    const dashArgs = buildYtDlpDownloadArgs(
      directDashPlaylist,
      0,
      5,
      "/tmp/out/source.%(ext)s",
      { cookiesPath: "/tmp/c.txt" },
    );
    expect(dashArgs).not.toContain("--impersonate");
    expect(dashArgs).toContain("--cookies");

    const ytArgs = buildYtDlpDownloadArgs(
      youtubeUrl,
      0,
      10,
      "/tmp/out/source.%(ext)s",
      { cookiesPath: "/tmp/c.txt" },
    );
    expect(ytArgs).not.toContain("--impersonate");
    expect(ytArgs).toContain("--cookies");
    expect(ytArgs).toContain("/tmp/c.txt");
  });

  it("passes BOTH --impersonate chrome and writable 0600 --cookies for Reddit preview/download and preserves --cookies on fallback", async () => {
    const { access } = await import("node:fs/promises");
    const sourceCookies = path.join(storageDir, "readonly-cookies.txt");
    await writeFile(
      sourceCookies,
      "# Netscape HTTP Cookie File\n.reddit.com\tTRUE\t/\tTRUE\t0\treddit_session\tsecret\n",
      "utf8",
    );
    await chmod(sourceCookies, 0o444);

    const canonicalReddit = {
      href: "https://www.reddit.com/r/lovethissmug/comments/1ykopvl/i_love_old_ytpesque_clips_where_a_scene_is/",
      hostname: "www.reddit.com",
      provider: "reddit" as const,
      resolvedAddresses: ["151.101.1.140"],
    };

    try {
      // 1. Preview & download succeed with BOTH --impersonate chrome and writable 0600 --cookies
      const recordedCalls: Array<{
        args: readonly string[];
        cookieMode: number | null;
        cookiePath: string | null;
      }> = [];
      const downloadDir = await mkdtemp(path.join(storageDir, "reddit-dl-"));
      const mockRunner: MediaProcessRunner = {
        async execFile(_binary, args) {
          const cookieIdx = args.indexOf("--cookies");
          const cookiePath = cookieIdx >= 0 ? (args[cookieIdx + 1] ?? null) : null;
          const cookieMode = cookiePath
            ? (await stat(cookiePath)).mode & 0o777
            : null;
          recordedCalls.push({ args, cookieMode, cookiePath });

          if (args.includes("--dump-single-json")) {
            return {
              stdout: JSON.stringify({
                title: "Old YTP clip",
                duration: 14,
                thumbnail: null,
              }),
              stderr: "",
            };
          }
          const outIdx = args.indexOf("-o");
          const outTemplate = args[outIdx + 1]!;
          await writeFile(
            outTemplate.replace("%(ext)s", "mp4"),
            VALID_MP4_BYTES,
          );
          return { stdout: "", stderr: "" };
        },
      };

      const preview = await fetchLinkMetadata(mockRunner, canonicalReddit, {
        cookiesFile: sourceCookies,
      });
      expect(preview.title).toBe("Old YTP clip");

      const downloaded = await downloadLinkSection(
        mockRunner,
        canonicalReddit,
        1.5,
        6.5,
        downloadDir,
        { cookiesFile: sourceCookies },
      );
      expect(downloaded).toBe(path.join(downloadDir, "source.mp4"));

      expect(recordedCalls).toHaveLength(2);
      for (const call of recordedCalls) {
        const impIdx = call.args.indexOf("--impersonate");
        expect(impIdx).toBeGreaterThan(-1);
        expect(call.args[impIdx + 1]).toBe("chrome");
        expect(call.cookiePath).not.toBeNull();
        expect(call.cookiePath).not.toBe(sourceCookies);
        if (process.platform !== "win32") {
          expect(call.cookieMode).toBe(0o600);
        }
        await expect(access(call.cookiePath!)).rejects.toThrow();
      }

      // 2. When impersonation fails, both preview and download retry without --impersonate while preserving --cookies
      const fallbackPreviewCalls: Array<readonly string[]> = [];
      const fallbackPreviewRunner: MediaProcessRunner = {
        async execFile(binary, args) {
          fallbackPreviewCalls.push(args);
          if (args.includes("--impersonate")) {
            throw new ProcessExecutionError(
              binary,
              "impersonate missing",
              1,
              false,
              'YoutubeDLError: Impersonate target "chrome" is not available',
            );
          }
          return {
            stdout: JSON.stringify({ title: "Fallback Preview", duration: 10 }),
            stderr: "",
          };
        },
      };

      const fbPreview = await fetchLinkMetadata(
        fallbackPreviewRunner,
        canonicalReddit,
        { cookiesFile: sourceCookies },
      );
      expect(fbPreview.title).toBe("Fallback Preview");
      expect(fallbackPreviewCalls).toHaveLength(2);
      expect(fallbackPreviewCalls[0]).toContain("--impersonate");
      expect(fallbackPreviewCalls[0]).toContain("--cookies");
      expect(fallbackPreviewCalls[1]).not.toContain("--impersonate");
      expect(fallbackPreviewCalls[1]).toContain("--cookies");

      const fallbackDownloadDir = await mkdtemp(path.join(storageDir, "reddit-fb-"));
      const fallbackDownloadCalls: Array<readonly string[]> = [];
      const fallbackDownloadRunner: MediaProcessRunner = {
        async execFile(binary, args) {
          fallbackDownloadCalls.push(args);
          if (args.includes("--impersonate")) {
            throw new ProcessExecutionError(
              binary,
              "no option",
              2,
              false,
              "yt-dlp: error: no such option: --impersonate",
            );
          }
          const outIdx = args.indexOf("-o");
          await writeFile(
            args[outIdx + 1]!.replace("%(ext)s", "mp4"),
            VALID_MP4_BYTES,
          );
          return { stdout: "", stderr: "" };
        },
      };

      await downloadLinkSection(
        fallbackDownloadRunner,
        canonicalReddit,
        0,
        5,
        fallbackDownloadDir,
        { cookiesFile: sourceCookies },
      );
      expect(fallbackDownloadCalls).toHaveLength(2);
      expect(fallbackDownloadCalls[0]).toContain("--impersonate");
      expect(fallbackDownloadCalls[0]).toContain("--cookies");
      expect(fallbackDownloadCalls[1]).not.toContain("--impersonate");
      expect(fallbackDownloadCalls[1]).toContain("--cookies");

      // 3. MediaPipelineService passes YTDLP_COOKIES_FILE and warns with errorCode when missing
      const { MediaPipelineService: PipelineSvc } = await import(
        "../../src/modules/media/index.js"
      );
      const warnLogs: Array<{ obj: unknown; msg: string }> = [];
      const svcCalls: Array<readonly string[]> = [];
      const svcWithMissingCookies = new PipelineSvc({
        repository,
        runner: {
          async execFile(_binary, args) {
            svcCalls.push(args);
            return {
              stdout: JSON.stringify({ title: "Reddit Post", duration: 9 }),
              stderr: "",
            };
          },
        },
        dnsLookup: (host) => dnsLookupImpl(host),
        fetchFn: async () => ({ status: 200, location: null }),
        events,
        storageDir,
        retentionHours: MEDIA_RETENTION_HOURS,
        cookiesFile: path.join(storageDir, "missing-cookies.txt"),
        logger: {
          warn(obj: unknown, msg: string) {
            warnLogs.push({ obj, msg });
          },
        } as NonNullable<ConstructorParameters<typeof PipelineSvc>[0]["logger"]>,
        now: () => currentNow,
      });

      const svcPreview = await svcWithMissingCookies.previewLink(canonicalReddit.href);
      expect(svcPreview.title).toBe("Reddit Post");
      expect(svcCalls[0]).toContain("--impersonate");
      expect(svcCalls[0]).not.toContain("--cookies");
      expect(warnLogs).toHaveLength(1);
      expect(warnLogs[0]?.obj).toEqual({ errorCode: "ENOENT" });
    } finally {
      await chmod(sourceCookies, 0o644).catch(() => undefined);
    }
  });

  it("prefers <=480p VP9+Opus in yt-dlp selector, avoids --force-keyframes-at-cuts, and stream-copies compliant 480p VP9 video", async () => {
    const { canStreamCopyVp9Video, probeMediaInfo, transcodeVideoToWebm } =
      await import("../../src/modules/media/runner.js");

    // 1. Format selector prefers <=480p VP9+Opus first and never uses unquoted https://
    expect(HTTPS_YTDLP_FORMAT_SELECTOR.startsWith(
      "bv*[url^='https://'][height<=480][fps<=30][vcodec^='vp9']+ba[url^='https://'][acodec^='opus']/",
    )).toBe(true);
    expect(HTTPS_YTDLP_FORMAT_SELECTOR.indexOf("height<=480")).toBeLessThan(
      HTTPS_YTDLP_FORMAT_SELECTOR.indexOf("height<=720"),
    );

    // 2. YouTube download args omit --force-keyframes-at-cuts and include --concurrent-fragments 4 + youtube:skip=translated_subs
    const ytArgs = buildYtDlpDownloadArgs(
      {
        href: "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
        hostname: "www.youtube.com",
        provider: "youtube",
      },
      0,
      15,
      "/tmp/out/source.%(ext)s",
    );
    expect(ytArgs).not.toContain("--force-keyframes-at-cuts");
    expect(ytArgs).toContain("--concurrent-fragments");
    expect(ytArgs).toContain("4");
    expect(ytArgs).toContain("--extractor-args");
    expect(ytArgs).toContain("youtube:skip=translated_subs");

    // 3. probeMediaInfo extracts video codec/dimensions/pix_fmt/fps
    const probed = await probeMediaInfo(
      {
        async execFile() {
          return {
            stdout: JSON.stringify({
              format: { duration: "15.0" },
              streams: [
                {
                  codec_type: "video",
                  codec_name: "vp9",
                  width: 854,
                  height: 480,
                  pix_fmt: "yuv420p",
                  avg_frame_rate: "30000/1001",
                },
                { codec_type: "audio", codec_name: "opus" },
              ],
            }),
            stderr: "",
          };
        },
      },
      "/tmp/yt480.webm",
    );
    expect(probed.hasAudio).toBe(true);
    expect(probed.video?.codecName).toBe("vp9");
    expect(probed.video?.width).toBe(854);
    expect(probed.video?.height).toBe(480);
    expect(canStreamCopyVp9Video(probed.video)).toBe(true);
    expect(canStreamCopyVp9Video(probed.video, 2)).toBe(false);
    expect(
      canStreamCopyVp9Video({ ...probed.video!, height: 720 }),
    ).toBe(false);
    expect(
      canStreamCopyVp9Video({ ...probed.video!, codecName: "h264" }),
    ).toBe(false);
    expect(
      canStreamCopyVp9Video({ ...probed.video!, pixFmt: "yuv420p10le" }),
    ).toBe(false);
    expect(
      canStreamCopyVp9Video({ ...probed.video!, fps: 60 }),
    ).toBe(false);

    // 4. transcodeVideoToWebm uses -c:v copy when video is compliant 480p VP9
    const copyCalls: Array<readonly string[]> = [];
    await transcodeVideoToWebm(
      {
        async execFile(_binary, args) {
          copyCalls.push(args);
          return { stdout: "", stderr: "" };
        },
      },
      "/tmp/yt480.webm",
      "/tmp/out.webm",
      { durationSec: 15, hasAudio: true, video: probed.video },
    );
    expect(copyCalls).toHaveLength(1);
    const cvIdx = copyCalls[0]!.indexOf("-c:v");
    expect(cvIdx).toBeGreaterThan(-1);
    expect(copyCalls[0]![cvIdx + 1]).toBe("copy");
    expect(copyCalls[0]).not.toContain("libvpx-vp9");
    expect(copyCalls[0]).toContain("-map_metadata");
    expect(copyCalls[0]).toContain("-1");
    expect(copyCalls[0]).toContain("libopus");
  });
});

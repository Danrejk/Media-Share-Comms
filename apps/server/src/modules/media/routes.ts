import { randomUUID } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import path from "node:path";
import {
  MAX_FILE_SIZE_BYTES,
  MAX_FILE_SIZE_MB,
  MAX_VOICE_FILE_SIZE_BYTES,
  enqueueMediaRequestSchema,
  getMediaParamsSchema,
  linkPreviewRequestSchema,
  roomHistoryQuerySchema,
  roomIdParamsSchema,
  uploadVoiceMessageResponseSchema,
  uuidSchema,
  type ChatMessage,
} from "@media-share/shared";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { AuthenticatedContext, ServerModuleContext } from "../../types.js";
import { getWsHub } from "../ws/coordinator.js";
import {
  MediaHttpError,
  MediaValidationError,
  parseHttpByteRange,
  sanitizePublicErrorMessage,
  sanitizeStderrForLog,
} from "./limits.js";
import {
  ensureStorageDirectories,
  generateSafeMediaFilename,
  safeUnlink,
} from "./magicBytes.js";
import { ProcessExecutionError } from "./runner.js";
import type { MediaPipelineService } from "./service.js";
import { SsrfError } from "./ssrf.js";

class FileSizeExceededError extends Error {
  constructor() {
    super(`Uploaded file exceeds the maximum limit of ${MAX_FILE_SIZE_MB} MB`);
    this.name = "FileSizeExceededError";
  }
}

function sendApiError(
  reply: FastifyReply,
  statusCode: number,
  code: string,
  message: string,
  details?: unknown,
): FastifyReply {
  return reply.code(statusCode).send({
    error: {
      code,
      message,
      ...(details !== undefined ? { details } : {}),
    },
  });
}

function getFastifyErrorCode(err: unknown): string | null {
  if (
    typeof err === "object" &&
    err !== null &&
    "code" in err &&
    typeof (err as { code?: unknown }).code === "string"
  ) {
    return (err as { code: string }).code;
  }
  return null;
}

function handleRouteError(
  request: FastifyRequest,
  reply: FastifyReply,
  err: unknown,
): FastifyReply {
  if (err instanceof MediaHttpError) {
    return sendApiError(
      reply,
      err.statusCode,
      err.code,
      err.message,
      err.details,
    );
  }

  if (err instanceof SsrfError) {
    return sendApiError(reply, 400, err.code, err.message);
  }

  if (err instanceof FileSizeExceededError) {
    return sendApiError(reply, 413, "FILE_TOO_LARGE", err.message);
  }

  if (err instanceof ProcessExecutionError) {
    request.log.warn(
      {
        binary: err.binary,
        exitCode: err.exitCode,
        killed: err.killed,
        stderrSummary: sanitizeStderrForLog(err.stderr),
      },
      "External media process failed",
    );
    return sendApiError(
      reply,
      502,
      "MEDIA_PROCESSING_FAILED",
      sanitizePublicErrorMessage(err),
    );
  }

  const fastifyCode = getFastifyErrorCode(err);
  if (fastifyCode === "FST_REQ_FILE_TOO_LARGE") {
    return sendApiError(
      reply,
      413,
      "FILE_TOO_LARGE",
      `Uploaded file exceeds the maximum limit of ${MAX_FILE_SIZE_MB} MB`,
    );
  }
  if (
    fastifyCode === "FST_FILES_LIMIT" ||
    fastifyCode === "FST_PARTS_LIMIT" ||
    fastifyCode === "FST_FIELDS_LIMIT" ||
    fastifyCode === "FST_INVALID_MULTIPART_CONTENT_TYPE"
  ) {
    return sendApiError(
      reply,
      400,
      "VALIDATION_ERROR",
      "Invalid multipart upload payload",
    );
  }

  request.log.error({ err }, "Unhandled media route error");
  return sendApiError(
    reply,
    500,
    "INTERNAL_SERVER_ERROR",
    "Internal media processing error",
  );
}

async function requireAuth(
  request: FastifyRequest,
  reply: FastifyReply,
  ctx: ServerModuleContext,
): Promise<AuthenticatedContext | null> {
  const authCtx = await ctx.auth.authenticateRequest(request);
  if (!authCtx) {
    sendApiError(reply, 401, "UNAUTHORIZED", "Authentication required");
    return null;
  }
  return authCtx;
}

function parseOptionalNumericField(
  rawValue: string | undefined,
  fieldName: string,
): number | undefined {
  if (rawValue === undefined) {
    return undefined;
  }
  const trimmed = rawValue.trim();
  if (trimmed === "") {
    return undefined;
  }
  const normalized = trimmed.replace(",", ".");
  if (!/^-?\d+(?:\.\d+)?$/.test(normalized)) {
    throw new MediaValidationError(`${fieldName} must be a valid finite number`);
  }
  const parsed = Number(normalized);
  if (!Number.isFinite(parsed)) {
    throw new MediaValidationError(`${fieldName} must be a valid finite number`);
  }
  return parsed;
}

async function streamUploadPartToTempFile(
  fileStream: NodeJS.ReadableStream & { truncated?: boolean },
  tempFilePath: string,
  maxBytes: number,
): Promise<number> {
  let totalBytes = 0;

  const sizeGuard = new Transform({
    highWaterMark: 64 * 1024,
    transform(chunk: Buffer, _encoding, callback) {
      totalBytes += chunk.length;
      if (totalBytes > maxBytes) {
        callback(new FileSizeExceededError());
        return;
      }
      callback(null, chunk);
    },
  });

  const writeStream = createWriteStream(tempFilePath, {
    flags: "wx",
    highWaterMark: 64 * 1024,
  });

  try {
    await pipeline(fileStream, sizeGuard, writeStream);
  } catch (err) {
    await safeUnlink(tempFilePath).catch(() => undefined);
    throw err;
  }

  if (fileStream.truncated || totalBytes > maxBytes) {
    await safeUnlink(tempFilePath).catch(() => undefined);
    throw new FileSizeExceededError();
  }

  return totalBytes;
}

export function registerMediaRoutes(
  app: FastifyInstance,
  ctx: ServerModuleContext,
  service: MediaPipelineService,
): void {
  // POST /api/media/preview-link
  app.post("/api/media/preview-link", async (request, reply) => {
    const authCtx = await requireAuth(request, reply, ctx);
    if (!authCtx) {
      return reply;
    }

    const parsedBody = linkPreviewRequestSchema.safeParse(request.body);
    if (!parsedBody.success) {
      return sendApiError(
        reply,
        400,
        "VALIDATION_ERROR",
        parsedBody.error.issues[0]?.message ?? "Invalid preview link request",
        parsedBody.error.flatten(),
      );
    }

    try {
      const preview = await service.previewLink(parsedBody.data.url);
      return reply.code(200).send(preview);
    } catch (err) {
      return handleRouteError(request, reply, err);
    }
  });

  // POST /api/media/upload
  app.post("/api/media/upload", async (request, reply) => {
    const authCtx = await requireAuth(request, reply, ctx);
    if (!authCtx) {
      return reply;
    }

    if (!request.isMultipart()) {
      return sendApiError(
        reply,
        400,
        "VALIDATION_ERROR",
        "Request must be multipart/form-data",
      );
    }

    let tempFilePath: string | null = null;
    let originalFileName = "upload";
    let uploadedBytes = 0;
    const fields: Record<string, string> = {};

    try {
      const { tmpRoot } = await ensureStorageDirectories(
        ctx.env.MEDIA_STORAGE_DIR,
      );

      for await (const part of request.parts()) {
        if (part.type === "file") {
          if (tempFilePath !== null) {
            // Drain duplicate file stream to avoid hanging multipart parser
            part.file.resume();
            throw new MediaValidationError(
              "Only one file can be uploaded per request",
            );
          }

          originalFileName = part.filename || "upload";
          const candidatePath = path.join(
            tmpRoot,
            generateSafeMediaFilename("tmp"),
          );
          tempFilePath = candidatePath;
          uploadedBytes = await streamUploadPartToTempFile(
            part.file,
            candidatePath,
            MAX_FILE_SIZE_BYTES,
          );
        } else {
          fields[part.fieldname] =
            typeof part.value === "string"
              ? part.value
              : String(part.value ?? "");
        }
      }

      if (tempFilePath === null) {
        throw new MediaValidationError("A media file must be uploaded");
      }

      const roomIdCheck = uuidSchema.safeParse(fields.roomId);
      if (!roomIdCheck.success) {
        throw new MediaValidationError("A valid roomId UUID is required");
      }

      const startSec = parseOptionalNumericField(fields.startSec, "startSec");
      const endSec = parseOptionalNumericField(fields.endSec, "endSec");
      const displaySec = parseOptionalNumericField(
        fields.displaySec,
        "displaySec",
      );
      const rawTitle = fields.title?.trim();
      const title = rawTitle && rawTitle.length > 0 ? rawTitle : undefined;
      const source =
        fields.source === "recording"
          ? "recording"
          : fields.source === "upload"
            ? "upload"
            : undefined;

      const filePathToProcess = tempFilePath;
      // Ownership of tempFilePath cleanup transfers to processUploadedFile
      tempFilePath = null;

      const result = await service.processUploadedFile({
        user: {
          id: authCtx.user.id,
          username: authCtx.user.username,
        },
        roomId: roomIdCheck.data,
        tempFilePath: filePathToProcess,
        originalFileName,
        sizeBytes: uploadedBytes,
        title,
        source,
        startSec,
        endSec,
        displaySec,
      });

      return reply.code(201).send(result);
    } catch (err) {
      if (tempFilePath !== null) {
        await safeUnlink(tempFilePath).catch(() => undefined);
      }
      return handleRouteError(request, reply, err);
    }
  });

  // POST /api/chat/voice
  app.post("/api/chat/voice", async (request, reply) => {
    const authCtx = await requireAuth(request, reply, ctx);
    if (!authCtx) {
      return reply;
    }

    if (!request.isMultipart()) {
      return sendApiError(
        reply,
        400,
        "VALIDATION_ERROR",
        "Request must be multipart/form-data",
      );
    }

    let tempFilePath: string | null = null;
    let originalFileName = "voice";
    let uploadedBytes = 0;
    const fields: Record<string, string> = {};

    try {
      const { tmpRoot } = await ensureStorageDirectories(
        ctx.env.MEDIA_STORAGE_DIR,
      );

      for await (const part of request.parts()) {
        if (part.type === "file") {
          if (tempFilePath !== null) {
            part.file.resume();
            throw new MediaValidationError(
              "Only one audio file can be uploaded per request",
            );
          }

          originalFileName = part.filename || "voice";
          const candidatePath = path.join(
            tmpRoot,
            generateSafeMediaFilename("tmp"),
          );
          tempFilePath = candidatePath;
          uploadedBytes = await streamUploadPartToTempFile(
            part.file,
            candidatePath,
            MAX_VOICE_FILE_SIZE_BYTES,
          );
        } else {
          fields[part.fieldname] =
            typeof part.value === "string"
              ? part.value
              : String(part.value ?? "");
        }
      }

      if (tempFilePath === null) {
        throw new MediaValidationError("An audio file must be uploaded");
      }

      const roomIdCheck = uuidSchema.safeParse(fields.roomId);
      if (!roomIdCheck.success) {
        throw new MediaValidationError("A valid roomId UUID is required");
      }

      const startSec = parseOptionalNumericField(fields.startSec, "startSec");
      const endSec = parseOptionalNumericField(fields.endSec, "endSec");
      const rawTitle = fields.title?.trim();
      const title = rawTitle && rawTitle.length > 0 ? rawTitle : undefined;
      const rawText = fields.text?.trim();
      const text = rawText && rawText.length > 0 ? rawText : undefined;
      const source: "voice" | "file" =
        fields.source === "file" ? "file" : "voice";

      let waveform: number[] | undefined;
      if (fields.waveform && fields.waveform.trim().length > 0) {
        try {
          const parsedWaveform = JSON.parse(fields.waveform) as unknown;
          if (Array.isArray(parsedWaveform)) {
            waveform = parsedWaveform.filter(
              (v): v is number => typeof v === "number" && Number.isFinite(v),
            );
          }
        } catch {
          // Ignore malformed optional waveform
        }
      }

      const filePathToProcess = tempFilePath;
      tempFilePath = null;

      const processed = await service.processUploadedVoiceMessage({
        user: {
          id: authCtx.user.id,
          username: authCtx.user.username,
        },
        roomId: roomIdCheck.data,
        tempFilePath: filePathToProcess,
        originalFileName,
        sizeBytes: uploadedBytes,
        source,
        text,
        title,
        startSec,
        endSec,
        waveform,
      });

      const wsHub = getWsHub(ctx);
      let chatMessage: ChatMessage;
      if (wsHub) {
        const published = wsHub.publishChatAudioMessage({
          roomId: processed.roomId,
          sender: {
            id: authCtx.user.id,
            username: authCtx.user.username,
            avatarClosedUrl: authCtx.user.avatarClosedUrl ?? null,
            avatarOpenUrl: authCtx.user.avatarOpenUrl ?? null,
          },
          audio: processed.audio,
          text: processed.text,
        });
        if (!published.ok) {
          return sendApiError(reply, 429, published.code, published.message);
        }
        chatMessage = published.message;
      } else {
        chatMessage = {
          id: randomUUID(),
          roomId: processed.roomId,
          sender: {
            id: authCtx.user.id,
            username: authCtx.user.username,
          },
          text: processed.text,
          audio: processed.audio,
          createdAt: new Date().toISOString(),
        };
      }

      return reply
        .code(201)
        .send(uploadVoiceMessageResponseSchema.parse({ message: chatMessage }));
    } catch (err) {
      if (tempFilePath !== null) {
        await safeUnlink(tempFilePath).catch(() => undefined);
      }
      return handleRouteError(request, reply, err);
    }
  });

  // POST /api/media/enqueue
  app.post("/api/media/enqueue", async (request, reply) => {
    const authCtx = await requireAuth(request, reply, ctx);
    if (!authCtx) {
      return reply;
    }

    const parsedBody = enqueueMediaRequestSchema.safeParse(request.body);
    if (!parsedBody.success) {
      return sendApiError(
        reply,
        400,
        "VALIDATION_ERROR",
        parsedBody.error.issues[0]?.message ?? "Invalid enqueue request",
        parsedBody.error.flatten(),
      );
    }

    const body = parsedBody.data;
    const user = {
      id: authCtx.user.id,
      username: authCtx.user.username,
    };

    try {
      if (body.source === "link") {
        const jobResponse = await service.enqueueLink({
          user,
          roomId: body.roomId,
          url: body.url,
          startSec: body.startSec,
          endSec: body.endSec,
          title: body.title,
        });
        return reply.code(202).send(jobResponse);
      }

      const replayResponse = await service.enqueueExistingUpload({
        roomId: body.roomId,
        mediaItemId: body.mediaItemId,
        user,
      });
      return reply.code(201).send(replayResponse);
    } catch (err) {
      return handleRouteError(request, reply, err);
    }
  });

  // GET /api/rooms/:roomId/history
  app.get("/api/rooms/:roomId/history", async (request, reply) => {
    const authCtx = await requireAuth(request, reply, ctx);
    if (!authCtx) {
      return reply;
    }

    const parsedParams = roomIdParamsSchema.safeParse(request.params);
    if (!parsedParams.success) {
      return sendApiError(
        reply,
        400,
        "VALIDATION_ERROR",
        "Invalid roomId parameter",
        parsedParams.error.flatten(),
      );
    }

    const parsedQuery = roomHistoryQuerySchema.safeParse(request.query);
    if (!parsedQuery.success) {
      return sendApiError(
        reply,
        400,
        "VALIDATION_ERROR",
        parsedQuery.error.issues[0]?.message ?? "Invalid history query",
        parsedQuery.error.flatten(),
      );
    }

    try {
      const history = await service.getRoomHistory({
        roomId: parsedParams.data.roomId,
        userId: authCtx.user.id,
        limit: parsedQuery.data.limit,
        cursor: parsedQuery.data.cursor,
      });
      return reply.code(200).send(history);
    } catch (err) {
      return handleRouteError(request, reply, err);
    }
  });

  // GET/HEAD /api/media/:mediaId
  app.route({
    method: ["GET", "HEAD"],
    url: "/api/media/:mediaId",
    handler: async (request, reply) => {
      const authCtx = await requireAuth(request, reply, ctx);
      if (!authCtx) {
        return reply;
      }

      const parsedParams = getMediaParamsSchema.safeParse(request.params);
      if (!parsedParams.success) {
        return sendApiError(
          reply,
          400,
          "VALIDATION_ERROR",
          "Invalid mediaId parameter",
          parsedParams.error.flatten(),
        );
      }

      try {
        const asset = await service.resolveMediaForStreaming({
          mediaId: parsedParams.data.mediaId,
          userId: authCtx.user.id,
        });

        const etag = `"${path.basename(asset.filePath)}-${asset.sizeBytes}"`;
        const isHead = request.method === "HEAD";
        const rangeHeader = request.headers.range;
        const hasRangeHeader =
          typeof rangeHeader === "string" && rangeHeader.trim() !== "";

        if (hasRangeHeader) {
          const parsedRange = parseHttpByteRange(rangeHeader, asset.sizeBytes);
          if (!parsedRange) {
            reply.header("Accept-Ranges", "bytes");
            reply.header("Content-Range", `bytes */${asset.sizeBytes}`);
            reply.header("X-Content-Type-Options", "nosniff");
            return sendApiError(
              reply,
              416,
              "RANGE_NOT_SATISFIABLE",
              "Requested byte range is not satisfiable",
            );
          }

          const chunkLength = parsedRange.end - parsedRange.start + 1;
          reply.header("Accept-Ranges", "bytes");
          reply.header("ETag", etag);
          reply.header("Cache-Control", "private, max-age=86400, immutable");
          reply.header("X-Content-Type-Options", "nosniff");
          reply.header("Content-Disposition", "inline");
          reply.header("Content-Type", asset.mimeType);
          reply.header(
            "Content-Range",
            `bytes ${parsedRange.start}-${parsedRange.end}/${asset.sizeBytes}`,
          );
          reply.header("Content-Length", String(chunkLength));
          if (isHead) {
            return reply.code(206).send();
          }

          const stream = createReadStream(asset.filePath, {
            start: parsedRange.start,
            end: parsedRange.end,
            highWaterMark: 64 * 1024,
            autoClose: true,
          });
          request.raw.once("close", () => {
            if (!stream.destroyed) {
              stream.destroy();
            }
          });
          return reply.code(206).send(stream);
        }

        reply.header("Accept-Ranges", "bytes");
        reply.header("ETag", etag);
        reply.header("Cache-Control", "private, max-age=86400, immutable");
        reply.header("X-Content-Type-Options", "nosniff");
        reply.header("Content-Disposition", "inline");

        if (request.headers["if-none-match"] === etag) {
          return reply.code(304).send();
        }

        reply.header("Content-Type", asset.mimeType);
        reply.header("Content-Length", String(asset.sizeBytes));
        if (isHead) {
          return reply.code(200).send();
        }

        const stream = createReadStream(asset.filePath, {
          highWaterMark: 64 * 1024,
          autoClose: true,
        });
        request.raw.once("close", () => {
          if (!stream.destroyed) {
            stream.destroy();
          }
        });
        return reply.code(200).send(stream);
      } catch (err) {
        return handleRouteError(request, reply, err);
      }
    },
  });
}

import { randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { stat, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  MAX_AVATAR_FILE_SIZE_BYTES,
  MAX_AVATAR_FILE_SIZE_MB,
  authResponseSchema,
  avatarPhaseSchema,
  changeServerPasswordRequestSchema,
  changeServerPasswordResponseSchema,
  loginRequestSchema,
  logoutResponseSchema,
  meResponseSchema,
  registerRequestSchema,
  updateProfileRequestSchema,
  updateProfileResponseSchema,
  uuidSchema,
} from "@media-share/shared";
import type { FastifyInstance, FastifyReply } from "fastify";
import type { ServerAuthBridge, ServerModuleContext } from "../../types.js";
import { StoragePathError, safeUnlink } from "../media/magicBytes.js";
import {
  MAX_AVATAR_DIMENSION,
  defaultProcessRunner,
  sanitizeImageOrGif,
  type MediaProcessRunner,
} from "../media/runner.js";
import { getWsHub } from "../ws/coordinator.js";
import {
  detectAvatarFormatFromMagicBytes,
  ensureAvatarsDirectory,
  generateAvatarRelativePath,
  mimeTypeFromAvatarPath,
  resolveAvatarAbsolutePath,
} from "./avatars.js";
import { createDrizzleAuthRepository } from "./repository.js";
import {
  AuthServiceError,
  createAuthService,
  type AuthService,
} from "./service.js";

function sendApiError(
  reply: FastifyReply,
  statusCode: number,
  code: string,
  message: string,
  details?: unknown,
): FastifyReply {
  return reply.code(statusCode).send({
    error:
      details !== undefined ? { code, message, details } : { code, message },
  });
}

function handleAuthError(reply: FastifyReply, err: unknown): FastifyReply {
  if (err instanceof AuthServiceError) {
    return sendApiError(reply, err.statusCode, err.code, err.message);
  }
  throw err;
}

export function registerAuthRoutes(
  app: FastifyInstance,
  authService: AuthService,
  authBridge: ServerAuthBridge,
  ctx?: ServerModuleContext,
  mediaRunner: MediaProcessRunner = defaultProcessRunner,
): void {
  authBridge.authenticateRequest = (request) =>
    authService.authenticateRequest(request);

  app.post("/api/auth/register", async (request, reply) => {
    const parsed = registerRequestSchema.safeParse(request.body);
    if (!parsed.success) {
      return sendApiError(
        reply,
        400,
        "VALIDATION_ERROR",
        parsed.error.issues[0]?.message ?? "Invalid registration payload",
        parsed.error.flatten(),
      );
    }

    try {
      const response = await authService.register(parsed.data);
      return reply.code(201).send(authResponseSchema.parse(response));
    } catch (err: unknown) {
      return handleAuthError(reply, err);
    }
  });

  app.post("/api/auth/login", async (request, reply) => {
    const parsed = loginRequestSchema.safeParse(request.body);
    if (!parsed.success) {
      return sendApiError(
        reply,
        400,
        "VALIDATION_ERROR",
        parsed.error.issues[0]?.message ?? "Invalid login payload",
        parsed.error.flatten(),
      );
    }

    try {
      const response = await authService.login(parsed.data);
      return reply.code(200).send(authResponseSchema.parse(response));
    } catch (err: unknown) {
      return handleAuthError(reply, err);
    }
  });

  app.post("/api/auth/logout", async (request, reply) => {
    const auth = await authBridge.authenticateRequest(request);
    if (!auth) {
      return sendApiError(reply, 401, "UNAUTHORIZED", "Authentication required");
    }

    const response = await authService.logout(auth.sessionId);
    return reply.code(200).send(logoutResponseSchema.parse(response));
  });

  app.get("/api/auth/me", async (request, reply) => {
    const auth = await authBridge.authenticateRequest(request);
    if (!auth) {
      return sendApiError(reply, 401, "UNAUTHORIZED", "Authentication required");
    }

    const response = authService.getMe(auth.user);
    return reply.code(200).send(meResponseSchema.parse(response));
  });

  app.put("/api/admin/server-password", async (request, reply) => {
    const auth = await authBridge.authenticateRequest(request);
    if (!auth) {
      return sendApiError(reply, 401, "UNAUTHORIZED", "Authentication required");
    }

    if (auth.user.role !== "admin") {
      return sendApiError(
        reply,
        403,
        "FORBIDDEN",
        "Only server administrators can change the server password",
      );
    }

    const parsed = changeServerPasswordRequestSchema.safeParse(request.body);
    if (!parsed.success) {
      return sendApiError(
        reply,
        400,
        "VALIDATION_ERROR",
        parsed.error.issues[0]?.message ?? "Invalid server password payload",
        parsed.error.flatten(),
      );
    }

    try {
      const response = await authService.changeServerPassword(
        auth.user,
        parsed.data.newServerPassword,
      );
      return reply
        .code(200)
        .send(changeServerPasswordResponseSchema.parse(response));
    } catch (err: unknown) {
      return handleAuthError(reply, err);
    }
  });

  app.patch("/api/account/profile", async (request, reply) => {
    const auth = await authBridge.authenticateRequest(request);
    if (!auth) {
      return sendApiError(reply, 401, "UNAUTHORIZED", "Authentication required");
    }

    const parsed = updateProfileRequestSchema.safeParse(request.body);
    if (!parsed.success) {
      return sendApiError(
        reply,
        400,
        "VALIDATION_ERROR",
        parsed.error.issues[0]?.message ?? "Invalid profile payload",
        parsed.error.flatten(),
      );
    }

    try {
      const response = await authService.updateProfile(
        auth.user.id,
        parsed.data.username,
      );
      if (ctx) {
        getWsHub(ctx)?.broadcastUserUpdated(response.user);
      }
      return reply.code(200).send(updateProfileResponseSchema.parse(response));
    } catch (err: unknown) {
      return handleAuthError(reply, err);
    }
  });

  app.put("/api/account/avatar/:phase", async (request, reply) => {
    const auth = await authBridge.authenticateRequest(request);
    if (!auth) {
      return sendApiError(reply, 401, "UNAUTHORIZED", "Authentication required");
    }

    const params = request.params as { phase?: string };
    const phaseParsed = avatarPhaseSchema.safeParse(params.phase);
    if (!phaseParsed.success) {
      return sendApiError(
        reply,
        400,
        "VALIDATION_ERROR",
        "Avatar phase must be 'closed' or 'open'",
      );
    }

    if (!ctx) {
      return sendApiError(
        reply,
        503,
        "STORAGE_UNAVAILABLE",
        "Avatar storage is not configured",
      );
    }

    let filePart;
    try {
      filePart = await request.file({
        limits: {
          fileSize: MAX_AVATAR_FILE_SIZE_BYTES,
          files: 1,
        },
      });
    } catch (err: unknown) {
      const code =
        typeof err === "object" && err !== null && "code" in err
          ? String((err as { code?: unknown }).code)
          : "";
      if (code === "FST_REQ_FILE_TOO_LARGE") {
        return sendApiError(
          reply,
          413,
          "FILE_TOO_LARGE",
          `Maksymalny rozmiar awatara to ${MAX_AVATAR_FILE_SIZE_MB} MB`,
        );
      }
      return sendApiError(
        reply,
        400,
        "VALIDATION_ERROR",
        "Invalid multipart avatar upload",
      );
    }

    if (!filePart) {
      return sendApiError(
        reply,
        400,
        "VALIDATION_ERROR",
        "Missing avatar image file",
      );
    }

    let buffer: Buffer;
    try {
      buffer = await filePart.toBuffer();
    } catch (err: unknown) {
      const code =
        typeof err === "object" && err !== null && "code" in err
          ? String((err as { code?: unknown }).code)
          : "";
      if (code === "FST_REQ_FILE_TOO_LARGE") {
        return sendApiError(
          reply,
          413,
          "FILE_TOO_LARGE",
          `Maksymalny rozmiar awatara to ${MAX_AVATAR_FILE_SIZE_MB} MB`,
        );
      }
      throw err;
    }

    if (buffer.length === 0) {
      return sendApiError(
        reply,
        400,
        "VALIDATION_ERROR",
        "Avatar file cannot be empty",
      );
    }
    if (buffer.length > MAX_AVATAR_FILE_SIZE_BYTES) {
      return sendApiError(
        reply,
        413,
        "FILE_TOO_LARGE",
        `Maksymalny rozmiar awatara to ${MAX_AVATAR_FILE_SIZE_MB} MB`,
      );
    }

    const detected = detectAvatarFormatFromMagicBytes(buffer.subarray(0, 32));
    if (!detected) {
      return sendApiError(
        reply,
        400,
        "UNSUPPORTED_MEDIA_TYPE",
        "Dozwolone formaty awatara to PNG, JPEG oraz WebP",
      );
    }

    const phase = phaseParsed.data;
    const avatarsDir = await ensureAvatarsDirectory(ctx.env.MEDIA_STORAGE_DIR);
    const tempInputPath = path.join(
      avatarsDir,
      `.tmp-${randomUUID()}.${detected.extension}`,
    );
    const relativePath = generateAvatarRelativePath(
      auth.user.id,
      phase,
      "webp",
    );
    const absolutePath = resolveAvatarAbsolutePath(
      ctx.env.MEDIA_STORAGE_DIR,
      relativePath,
    );

    await writeFile(tempInputPath, buffer);
    try {
      await sanitizeImageOrGif(mediaRunner, tempInputPath, absolutePath, "image", {
        maxDimension: MAX_AVATAR_DIMENSION,
        quality: 85,
      });
    } catch {
      await safeUnlink(absolutePath);
      return sendApiError(
        reply,
        400,
        "UNSUPPORTED_MEDIA_TYPE",
        "Nie udało się zweryfikować lub przetworzyć pliku obrazu awatara",
      );
    } finally {
      await safeUnlink(tempInputPath);
    }

    try {
      const { user, previousPath } = await authService.updateAvatar(
        auth.user.id,
        phase,
        relativePath,
      );

      if (previousPath && previousPath !== relativePath) {
        try {
          const prevAbs = resolveAvatarAbsolutePath(
            ctx.env.MEDIA_STORAGE_DIR,
            previousPath,
          );
          await safeUnlink(prevAbs);
        } catch {
          // Best-effort cleanup of replaced avatar file
        }
      }

      getWsHub(ctx)?.broadcastUserUpdated(user);
      return reply.code(200).send(updateProfileResponseSchema.parse({ user }));
    } catch (err: unknown) {
      await safeUnlink(absolutePath);
      return handleAuthError(reply, err);
    }
  });

  app.delete("/api/account/avatar/:phase", async (request, reply) => {
    const auth = await authBridge.authenticateRequest(request);
    if (!auth) {
      return sendApiError(reply, 401, "UNAUTHORIZED", "Authentication required");
    }

    const params = request.params as { phase?: string };
    const phaseParsed = avatarPhaseSchema.safeParse(params.phase);
    if (!phaseParsed.success) {
      return sendApiError(
        reply,
        400,
        "VALIDATION_ERROR",
        "Avatar phase must be 'closed' or 'open'",
      );
    }

    try {
      const { user, previousPath } = await authService.updateAvatar(
        auth.user.id,
        phaseParsed.data,
        null,
      );

      if (previousPath && ctx) {
        try {
          const prevAbs = resolveAvatarAbsolutePath(
            ctx.env.MEDIA_STORAGE_DIR,
            previousPath,
          );
          await safeUnlink(prevAbs);
        } catch {
          // Best-effort cleanup
        }
      }

      if (ctx) {
        getWsHub(ctx)?.broadcastUserUpdated(user);
      }
      return reply.code(200).send(updateProfileResponseSchema.parse({ user }));
    } catch (err: unknown) {
      return handleAuthError(reply, err);
    }
  });

  app.route({
    method: ["GET", "HEAD"],
    url: "/api/avatars/:userId/:phase",
    handler: async (request, reply) => {
      const auth = await authBridge.authenticateRequest(request);
      if (!auth) {
        return sendApiError(reply, 401, "UNAUTHORIZED", "Authentication required");
      }

      if (!ctx) {
        return sendApiError(
          reply,
          503,
          "STORAGE_UNAVAILABLE",
          "Avatar storage is not configured",
        );
      }

      const params = request.params as { userId?: string; phase?: string };
      const userIdParsed = uuidSchema.safeParse(params.userId);
      const phaseParsed = avatarPhaseSchema.safeParse(params.phase);
      if (!userIdParsed.success || !phaseParsed.success) {
        return sendApiError(reply, 400, "VALIDATION_ERROR", "Invalid avatar path");
      }

      const filePath = await authService.getAvatarFilePath(
        userIdParsed.data,
        phaseParsed.data,
      );
      if (!filePath) {
        return sendApiError(reply, 404, "AVATAR_NOT_FOUND", "Avatar not set");
      }

      let absolutePath: string;
      let fileStat: Awaited<ReturnType<typeof stat>>;
      try {
        absolutePath = resolveAvatarAbsolutePath(
          ctx.env.MEDIA_STORAGE_DIR,
          filePath,
        );
        fileStat = await stat(absolutePath);
      } catch (err: unknown) {
        if (err instanceof StoragePathError) {
          return sendApiError(reply, 404, "AVATAR_NOT_FOUND", "Avatar not found");
        }
        return sendApiError(reply, 404, "AVATAR_NOT_FOUND", "Avatar file missing");
      }

      const query = request.query as { v?: string };
      const cacheControl = query.v
        ? "private, max-age=31536000, immutable"
        : "private, max-age=60";
      const etag = `"${path.basename(filePath)}-${fileStat.size}"`;

      reply
        .header("ETag", etag)
        .header("Cache-Control", cacheControl)
        .header("X-Content-Type-Options", "nosniff");

      if (request.headers["if-none-match"] === etag) {
        return reply.code(304).send();
      }

      reply
        .header("Content-Type", mimeTypeFromAvatarPath(filePath))
        .header("Content-Length", String(fileStat.size));

      if (request.method === "HEAD") {
        return reply.code(200).send();
      }

      const stream = createReadStream(absolutePath, {
        highWaterMark: 32 * 1024,
        autoClose: true,
      });
      request.raw.once("close", () => {
        if (!stream.destroyed) {
          stream.destroy();
        }
      });

      return reply.code(200).send(stream);
    },
  });
}

/**
 * Auth Module (`server-core`).
 *
 * Registers:
 * - `ctx.auth.authenticateRequest` bridge (Bearer header + GET ?token= query fallback)
 * - POST /api/auth/register
 * - POST /api/auth/login
 * - POST /api/auth/logout
 * - GET  /api/auth/me
 * - PUT  /api/admin/server-password
 */
export async function registerAuthModule(
  app: FastifyInstance,
  ctx: ServerModuleContext,
): Promise<void> {
  const repo = createDrizzleAuthRepository(ctx.db);
  const authService = createAuthService(repo, {
    sessionTtlDays: ctx.env.SESSION_TTL_DAYS,
    latestClientVersion: ctx.env.CLIENT_LATEST_VERSION,
  });
  registerAuthRoutes(app, authService, ctx.auth, ctx);
}

export {
  computeSessionExpiry,
  extractAuthToken,
  generateSessionToken,
  hashPassword,
  hashSessionToken,
  verifyPassword,
} from "./crypto.js";
export {
  createDrizzleAuthRepository,
  type AuthRepository,
  type AuthUserRecord,
  type RegisterTransactionParams,
  type RegisterTransactionResult,
  type SessionWithUserRecord,
} from "./repository.js";
export {
  AuthServiceError,
  SERVER_VERSION,
  createAuthService,
  type AuthService,
  type AuthServiceConfig,
} from "./service.js";

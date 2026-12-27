import { createHash } from "node:crypto";
import path from "node:path";
import { ttsAnnouncementQuerySchema } from "@media-share/shared";
import type { FastifyInstance, FastifyReply } from "fastify";
import type { ServerAuthBridge, ServerModuleContext } from "../../types.js";
import { createTtsService, type TtsService } from "./service.js";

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

export function registerTtsRoutes(
  app: FastifyInstance,
  ttsService: TtsService,
  authBridge: ServerAuthBridge,
): void {
  app.route({
    method: ["GET", "HEAD"],
    url: "/api/tts/announcement",
    handler: async (request, reply) => {
      const auth = await authBridge.authenticateRequest(request);
      if (!auth) {
        return sendApiError(reply, 401, "UNAUTHORIZED", "Authentication required");
      }

      const parsed = ttsAnnouncementQuerySchema.safeParse(request.query);
      if (!parsed.success) {
        return sendApiError(
          reply,
          400,
          "VALIDATION_ERROR",
          "Invalid TTS announcement parameters",
          parsed.error.flatten(),
        );
      }

      try {
        const audio = await ttsService.getAnnouncementAudio(
          parsed.data.kind,
          parsed.data.username,
        );
        const scope =
          parsed.data.kind === "system_online" ||
          parsed.data.kind === "system_offline"
            ? "__system__"
            : (parsed.data.username ?? "").toLowerCase();
        const etagHash = createHash("sha256")
          .update(`${parsed.data.kind}:${scope}:${audio.byteLength}:`)
          .update(audio)
          .digest("hex")
          .slice(0, 16);
        const etag = `"tts-${etagHash}-${audio.byteLength}"`;

        reply.header("ETag", etag);
        reply.header("Cache-Control", "private, max-age=86400, immutable");

        if (request.headers["if-none-match"] === etag) {
          return reply.code(304).send();
        }

        reply.header("Content-Type", "audio/mpeg");
        reply.header("Content-Length", String(audio.byteLength));

        if (request.method === "HEAD") {
          return reply.code(200).send();
        }

        return reply.code(200).send(audio);
      } catch (err) {
        request.log.warn(
          { err, kind: parsed.data.kind, username: parsed.data.username },
          "TTS announcement synthesis failed",
        );
        return sendApiError(
          reply,
          503,
          "TTS_UNAVAILABLE",
          "TTS synthesis is temporarily unavailable",
        );
      }
    },
  });
}

export async function registerTtsModule(
  app: FastifyInstance,
  ctx: ServerModuleContext,
): Promise<void> {
  const cacheDir = path.join(ctx.env.MEDIA_STORAGE_DIR, "tts-cache");
  const ttsService = createTtsService({ cacheDir, logger: app.log });
  registerTtsRoutes(app, ttsService, ctx.auth);
}

export * from "./service.js";

import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import cors from "@fastify/cors";
import multipart from "@fastify/multipart";
import websocket from "@fastify/websocket";
import { MAX_FILE_SIZE_BYTES } from "@media-share/shared";
import Fastify, { type FastifyInstance } from "fastify";
import type { AppEnv } from "./config/env.js";
import type { DatabaseContext } from "./db/index.js";
import { registerAdminModule } from "./modules/admin/index.js";
import { registerAuthModule } from "./modules/auth/index.js";
import { registerMediaModule } from "./modules/media/index.js";
import { registerRoomsModule } from "./modules/rooms/index.js";
import { registerRadioModule } from "./modules/radio/index.js";
import { registerTtsModule } from "./modules/tts/index.js";
import { registerWsModule } from "./modules/ws/index.js";
import { createSanitizedLoggerOptions } from "./security/logRedaction.js";
import {
  DEFAULT_RATE_LIMIT_RULES,
  registerRouteRateLimiting,
  type RateLimitRule,
} from "./security/rateLimit.js";
import { ServerEventBus, type ServerModuleContext } from "./types.js";

export interface BuildAppOptions {
  env: AppEnv;
  dbContext: DatabaseContext;
  rateLimitRules?: readonly RateLimitRule[];
}

function resolveServerVersion(): string {
  const fromEnv = process.env.APP_VERSION?.trim();
  if (fromEnv) {
    return fromEnv;
  }
  const __dirname = path.dirname(fileURLToPath(import.meta.url));
  const pkgPath = path.resolve(__dirname, "../package.json");
  const pkg = JSON.parse(readFileSync(pkgPath, "utf8")) as { version?: string };
  return pkg.version?.trim() || "0.0.0";
}

export async function buildApp({
  env,
  dbContext,
  rateLimitRules = DEFAULT_RATE_LIMIT_RULES,
}: BuildAppOptions): Promise<FastifyInstance> {
  const serverVersion = resolveServerVersion();
  const app = Fastify({
    logger: createSanitizedLoggerOptions(env.LOG_LEVEL),
    trustProxy: true,
  });

  registerRouteRateLimiting(app, rateLimitRules);

  await app.register(cors, {
    origin: env.CORS_ORIGIN,
    credentials: true,
    methods: ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
  });

  await app.register(multipart, {
    limits: {
      fileSize: MAX_FILE_SIZE_BYTES,
      files: 1,
    },
  });

  await app.register(websocket, {
    options: {
      maxPayload: 2 * 1024 * 1024,
    },
  });

  app.get("/health", async (_request, reply) => {
    try {
      await dbContext.checkConnection();
      return reply.code(200).send({
        status: "ok",
        database: "connected",
        serverTimeMs: Date.now(),
        version: serverVersion,
      });
    } catch (err) {
      app.log.error({ err }, "Database healthcheck failed");
      return reply.code(503).send({
        status: "degraded",
        database: "disconnected",
        serverTimeMs: Date.now(),
      });
    }
  });

  const moduleCtx: ServerModuleContext = {
    db: dbContext.db,
    env,
    events: new ServerEventBus(),
    auth: {
      authenticateRequest: async () => null,
    },
  };

  await registerAuthModule(app, moduleCtx);
  await registerRoomsModule(app, moduleCtx);
  await registerRadioModule(app, moduleCtx);
  await registerWsModule(app, moduleCtx);
  await registerMediaModule(app, moduleCtx);
  await registerTtsModule(app, moduleCtx);
  await registerAdminModule(app, moduleCtx);

  app.addHook("onClose", async () => {
    await dbContext.close();
  });

  return app;
}

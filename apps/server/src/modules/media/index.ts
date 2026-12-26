import type { FastifyInstance } from "fastify";
import type { ServerModuleContext } from "../../types.js";
import { ensureStorageDirectories } from "./magicBytes.js";
import {
  createDrizzleMediaRepository,
  type MediaRepository,
} from "./repository.js";
import {
  DEFAULT_RETENTION_INTERVAL_MS,
  scheduleRetentionWorker,
  type RetentionStore,
} from "./retention.js";
import { defaultProcessRunner, type MediaProcessRunner } from "./runner.js";
import { registerMediaRoutes } from "./routes.js";
import { MediaPipelineService } from "./service.js";
import {
  defaultDnsLookup,
  type DnsLookupFn,
  type RedirectFetchFn,
} from "./ssrf.js";

export interface RegisterMediaModuleDeps {
  repository?: MediaRepository;
  retentionStore?: RetentionStore;
  runner?: MediaProcessRunner;
  dnsLookup?: DnsLookupFn;
  fetchFn?: RedirectFetchFn;
  retentionIntervalMs?: number;
  scheduleRetention?: boolean;
  now?: () => Date;
}

export interface RegisteredMediaModule {
  service: MediaPipelineService;
}

/**
 * Registers all Media Pipeline routes and periodic retention worker with
 * injectable dependencies for clean testing without host ffmpeg/yt-dlp.
 */
export async function registerMediaModuleWithDeps(
  app: FastifyInstance,
  ctx: ServerModuleContext,
  deps: RegisterMediaModuleDeps = {},
): Promise<RegisteredMediaModule> {
  await ensureStorageDirectories(ctx.env.MEDIA_STORAGE_DIR);

  const repository = deps.repository ?? createDrizzleMediaRepository(ctx.db);
  const runner = deps.runner ?? defaultProcessRunner;
  const dnsLookup = deps.dnsLookup ?? defaultDnsLookup;

  const service = new MediaPipelineService({
    repository,
    runner,
    dnsLookup,
    fetchFn: deps.fetchFn,
    events: ctx.events,
    storageDir: ctx.env.MEDIA_STORAGE_DIR,
    retentionHours: ctx.env.MEDIA_RETENTION_HOURS,
    cookiesFile: ctx.env.YTDLP_COOKIES_FILE,
    logger: app.log,
    now: deps.now,
  });

  registerMediaRoutes(app, ctx, service);

  if (deps.scheduleRetention !== false) {
    scheduleRetentionWorker({
      app,
      db: deps.retentionStore ?? ctx.db,
      storageDir: ctx.env.MEDIA_STORAGE_DIR,
      maxStorageBytes: ctx.env.MEDIA_MAX_STORAGE_BYTES,
      events: ctx.events,
      intervalMs: deps.retentionIntervalMs ?? DEFAULT_RETENTION_INTERVAL_MS,
      logger: app.log,
      now: deps.now,
    });
  }

  return { service };
}

/**
 * Media Pipeline & Retention Module (`media-pipeline`).
 *
 * Routes:
 * - POST /api/media/preview-link    (SSRF-safe yt-dlp metadata/preview lookup)
 * - POST /api/media/upload          (multipart <= 50 MB, magic-bytes check, ffmpeg transcode/sanitize)
 * - POST /api/media/enqueue         (link section download <= 300s or replay existing upload)
 * - GET  /api/rooms/:roomId/history (recent room clips & queue history with cursor pagination)
 * - GET  /api/media/:mediaId        (Range-capable authenticated media streaming)
 *
 * Background task:
 * - Periodic retention cleaner enforcing 24h TTL and 2 GB max disk quota.
 */
export async function registerMediaModule(
  app: FastifyInstance,
  ctx: ServerModuleContext,
): Promise<void> {
  await registerMediaModuleWithDeps(app, ctx);
}

export * from "./limits.js";
export * from "./magicBytes.js";
export * from "./repository.js";
export * from "./retention.js";
export * from "./runner.js";
export * from "./service.js";
export * from "./ssrf.js";

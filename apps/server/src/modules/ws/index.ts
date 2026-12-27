import type { FastifyInstance } from "fastify";
import type { ServerModuleContext } from "../../types.js";
import { setWsHub } from "./coordinator.js";
import { WsHub } from "./hub.js";
import { createDrizzleWsRepository } from "./repository.js";

/**
 * WebSocket Presence, Sync & Queue Broadcast Module (`server-core`).
 *
 * Registers:
 * - GET /ws (WebSocket upgrade, authenticated via `auth` message)
 * - Event listeners on `ctx.events` for `media:status`, `media:enqueued`, `media:deleted`
 * - Coordinator registry hook for `src/modules/rooms` moderation & presence queries
 * - Graceful `onClose` timer & socket cleanup
 */
export async function registerWsModule(
  app: FastifyInstance,
  ctx: ServerModuleContext,
): Promise<void> {
  const repo = createDrizzleWsRepository(ctx.db);
  const hub = new WsHub({
    repo,
    events: ctx.events,
    latestClientVersion: ctx.env.CLIENT_LATEST_VERSION,
    logger: app.log,
    offlineGraceMs: 6_000,
    mediaStorageDir: ctx.env.MEDIA_STORAGE_DIR,
    mediaRetentionHours: ctx.env.MEDIA_RETENTION_HOURS,
  });

  setWsHub(ctx, hub);

  app.get("/ws", { websocket: true }, (socket) => {
    hub.handleConnection(socket);
  });

  app.addHook("onClose", async () => {
    hub.shutdown();
  });
}

export {
  getWsHub,
  setWsHub,
  type BroadcastClientUpdateInput,
  type BroadcastClientUpdateResult,
  type CancelClipActor,
  type CancelQueuedClipResult,
  type ModerationActor,
  type NudgeRoomResult,
  type SkipClipResult,
  type VoteSkipClipResult,
  type WsHubCoordinator,
} from "./coordinator.js";
export {
  WsHub,
  computeVoteSkipThreshold,
  type WsHubOptions,
  type WsLoggerLike,
  type WsSocketLike,
} from "./hub.js";
export {
  createDrizzleWsRepository,
  type WsQueueEntryRecord,
  type WsRepository,
} from "./repository.js";
export {
  compareSemver,
  isSemverOlder,
  parseSemver,
  type ParsedSemver,
} from "./semver.js";

import { readdir, rm, stat } from "node:fs/promises";
import path from "node:path";
import {
  MAX_FILE_SIZE_BYTES,
  MAX_VIDEO_DURATION_SEC,
  MIN_VIDEO_DURATION_SEC,
  ROOM_CHAT_RETENTION_LIMIT,
  ROOM_MEDIA_RETENTION_LIMIT,
} from "@media-share/shared";
import { and, asc, desc, gt, inArray, isNull, lt, lte, or, sql } from "drizzle-orm";
import type { FastifyBaseLogger, FastifyInstance } from "fastify";
import type { AppDatabase } from "../../db/index.js";
import { chatMessages, mediaItems, queueEntries } from "../../db/schema.js";
import type { ServerEventBus } from "../../types.js";
import {
  StoragePathError,
  resolveSafeStoragePath,
  safeUnlink,
} from "./magicBytes.js";

export const DEFAULT_RETENTION_INTERVAL_MS = 10 * 60 * 1000; // 10 minutes
export const STALE_TEMP_MAX_AGE_MS = 60 * 60 * 1000; // 1 hour
export const DEFAULT_TTS_CACHE_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000; // 30 days
export const DEFAULT_TTS_CACHE_MAX_FILES = 500;

const MIN_MEDIA_DURATION_MS = MIN_VIDEO_DURATION_SEC * 1000;
const MAX_MEDIA_DURATION_MS = MAX_VIDEO_DURATION_SEC * 1000;

export interface RetentionMediaRow {
  id: string;
  roomId?: string;
  filePath: string;
  sizeBytes: number;
  createdAt: Date;
  expiresAt: Date;
  deletedAt: Date | null;
}

export interface MediaRepairResult {
  clampedDurationCount: number;
  softDeletedInvalidSizeCount: number;
}

export interface ActiveRowsAndOverLimitResult {
  overLimit: RetentionMediaRow[];
  activeOldestFirst: RetentionMediaRow[];
}

export interface RetentionStore {
  findExpiredActive: (now: Date) => Promise<RetentionMediaRow[]>;
  findRemainingActiveOldestFirst: () => Promise<RetentionMediaRow[]>;
  markDeleted: (ids: readonly string[], deletedAt: Date) => Promise<void>;
  findOverLimitActiveByRoom?: (
    limitPerRoom: number,
  ) => Promise<RetentionMediaRow[]>;
  findActiveRowsAndOverLimit?: (
    limitPerRoom: number,
  ) => Promise<ActiveRowsAndOverLimitResult>;
  pruneChatMessagesPerRoom?: (limitPerRoom: number) => Promise<number>;
  repairMalformedMediaRows?: (now: Date) => Promise<MediaRepairResult>;
}

export interface RetentionCleanupResult {
  expiredIds: string[];
  evictedIds: string[];
  prunedChatCount: number;
  repairedDurationCount: number;
  softDeletedInvalidCount: number;
  unlinkedFiles: number;
  freedBytes: number;
  remainingBytes: number;
}

function isRetentionStore(
  db: AppDatabase | RetentionStore,
): db is RetentionStore {
  return (
    typeof (db as RetentionStore).findExpiredActive === "function" &&
    typeof (db as RetentionStore).findRemainingActiveOldestFirst ===
      "function" &&
    typeof (db as RetentionStore).markDeleted === "function"
  );
}

/**
 * Selects active media items exceeding `limitPerRoom` newest items per room,
 * never returning items currently referenced by `queue_entries` with status
 * `playing` or `queued`.
 */
export function selectOverLimitMediaRows(
  rows: readonly RetentionMediaRow[],
  limitPerRoom: number,
  protectedMediaIds: ReadonlySet<string>,
): RetentionMediaRow[] {
  const byRoom = new Map<string, RetentionMediaRow[]>();
  for (const row of rows) {
    if (row.deletedAt !== null) {
      continue;
    }
    const key = row.roomId ?? "__global__";
    const bucket = byRoom.get(key);
    if (bucket) {
      bucket.push(row);
    } else {
      byRoom.set(key, [row]);
    }
  }

  const overLimit: RetentionMediaRow[] = [];
  for (const roomRows of byRoom.values()) {
    roomRows.sort((a, b) => {
      const timeDiff = b.createdAt.getTime() - a.createdAt.getTime();
      if (timeDiff !== 0) {
        return timeDiff;
      }
      return b.id.localeCompare(a.id);
    });

    for (let i = limitPerRoom; i < roomRows.length; i += 1) {
      const candidate = roomRows[i]!;
      if (!protectedMediaIds.has(candidate.id)) {
        overLimit.push(candidate);
      }
    }
  }

  overLimit.sort((a, b) => {
    const timeDiff = a.createdAt.getTime() - b.createdAt.getTime();
    if (timeDiff !== 0) {
      return timeDiff;
    }
    return a.id.localeCompare(b.id);
  });

  return overLimit;
}

function extractAffectedRowCount(result: unknown): number {
  if (
    typeof result === "object" &&
    result !== null &&
    "rowCount" in result &&
    typeof (result as { rowCount?: unknown }).rowCount === "number"
  ) {
    return (result as { rowCount: number }).rowCount;
  }
  return 0;
}

export function createDrizzleRetentionStore(db: AppDatabase): RetentionStore {
  return {
    async findExpiredActive(_now: Date): Promise<RetentionMediaRow[]> {
      // 24h TTL expiry is replaced by per-room count-based retention.
      return [];
    },

    async findActiveRowsAndOverLimit(
      limitPerRoom: number,
    ): Promise<ActiveRowsAndOverLimitResult> {
      const [activeRows, protectedQueueRows] = await Promise.all([
        db
          .select({
            id: mediaItems.id,
            roomId: mediaItems.roomId,
            filePath: mediaItems.filePath,
            sizeBytes: mediaItems.sizeBytes,
            createdAt: mediaItems.createdAt,
            expiresAt: mediaItems.expiresAt,
            deletedAt: mediaItems.deletedAt,
          })
          .from(mediaItems)
          .where(isNull(mediaItems.deletedAt))
          .orderBy(desc(mediaItems.createdAt), desc(mediaItems.id)),
        db
          .select({ mediaItemId: queueEntries.mediaItemId })
          .from(queueEntries)
          .where(inArray(queueEntries.status, ["playing", "queued"])),
      ]);

      const protectedIds = new Set(
        protectedQueueRows.map((row) => row.mediaItemId),
      );
      return {
        overLimit: selectOverLimitMediaRows(
          activeRows,
          limitPerRoom,
          protectedIds,
        ),
        activeOldestFirst: [...activeRows].reverse(),
      };
    },

    async findOverLimitActiveByRoom(
      limitPerRoom: number,
    ): Promise<RetentionMediaRow[]> {
      const result = await this.findActiveRowsAndOverLimit!(limitPerRoom);
      return result.overLimit;
    },

    async findRemainingActiveOldestFirst(): Promise<RetentionMediaRow[]> {
      return db
        .select({
          id: mediaItems.id,
          roomId: mediaItems.roomId,
          filePath: mediaItems.filePath,
          sizeBytes: mediaItems.sizeBytes,
          createdAt: mediaItems.createdAt,
          expiresAt: mediaItems.expiresAt,
          deletedAt: mediaItems.deletedAt,
        })
        .from(mediaItems)
        .where(isNull(mediaItems.deletedAt))
        .orderBy(asc(mediaItems.createdAt), asc(mediaItems.id));
    },

    async markDeleted(ids: readonly string[], deletedAt: Date): Promise<void> {
      if (ids.length === 0) {
        return;
      }
      await db
        .update(mediaItems)
        .set({ deletedAt })
        .where(inArray(mediaItems.id, [...ids]));
    },

    async pruneChatMessagesPerRoom(limitPerRoom: number): Promise<number> {
      const result = await db.execute(sql`
        DELETE FROM ${chatMessages}
        WHERE ${chatMessages.id} IN (
          SELECT id FROM (
            SELECT
              ${chatMessages.id} AS id,
              ROW_NUMBER() OVER (
                PARTITION BY ${chatMessages.roomId}
                ORDER BY ${chatMessages.createdAt} DESC, ${chatMessages.id} DESC
              ) AS rn
            FROM ${chatMessages}
          ) ranked
          WHERE ranked.rn > ${limitPerRoom}
        )
      `);
      return extractAffectedRowCount(result);
    },

    async repairMalformedMediaRows(now: Date): Promise<MediaRepairResult> {
      const clampedHigh = await db
        .update(mediaItems)
        .set({ durationMs: MAX_MEDIA_DURATION_MS })
        .where(
          and(
            isNull(mediaItems.deletedAt),
            gt(mediaItems.durationMs, MAX_MEDIA_DURATION_MS),
          ),
        );

      const clampedLow = await db
        .update(mediaItems)
        .set({ durationMs: MIN_MEDIA_DURATION_MS })
        .where(
          and(
            isNull(mediaItems.deletedAt),
            lt(mediaItems.durationMs, MIN_MEDIA_DURATION_MS),
          ),
        );

      const invalidSize = await db
        .update(mediaItems)
        .set({ deletedAt: now })
        .where(
          and(
            isNull(mediaItems.deletedAt),
            or(
              lte(mediaItems.sizeBytes, 0),
              gt(mediaItems.sizeBytes, MAX_FILE_SIZE_BYTES),
            ),
          ),
        );

      return {
        clampedDurationCount:
          extractAffectedRowCount(clampedHigh) +
          extractAffectedRowCount(clampedLow),
        softDeletedInvalidSizeCount: extractAffectedRowCount(invalidSize),
      };
    },
  };
}

export async function safeUnlinkStoredFile(
  storageDir: string,
  filePath: string,
): Promise<boolean> {
  try {
    const resolved = resolveSafeStoragePath(storageDir, filePath);
    return await safeUnlink(resolved);
  } catch (err: unknown) {
    if (err instanceof StoragePathError) {
      return false;
    }
    throw err;
  }
}

/**
 * Pure testable retention worker enforcing:
 * 0. Self-heal malformed `media_items` rows (clamp out-of-range `duration_ms`,
 *    soft-delete invalid `size_bytes`).
 * 1. Per-room media count retention (`ROOM_MEDIA_RETENTION_LIMIT`, keeping newest
 *    50 active items per room and never deleting `playing`/`queued` items).
 * 2. Global disk storage quota (`maxStorageBytes`, default 2 GB) via oldest-first FIFO eviction.
 * 3. Per-room `chat_messages` count retention (`ROOM_CHAT_RETENTION_LIMIT`, 150 newest rows per room).
 *
 * Unlinks files safely (ignoring ENOENT), marks `deletedAt = now`, and emits
 * `media:deleted` events when `events` is supplied.
 */
export async function runRetentionCleanup(
  db: AppDatabase | RetentionStore,
  storageDir: string,
  maxStorageBytes: number,
  now: Date = new Date(),
  events?: ServerEventBus,
): Promise<RetentionCleanupResult> {
  const store = isRetentionStore(db) ? db : createDrizzleRetentionStore(db);

  let unlinkedFiles = 0;
  let freedBytes = 0;
  let repairedDurationCount = 0;
  let softDeletedInvalidCount = 0;
  let prunedChatCount = 0;

  // Step 0: Self-heal any pre-existing malformed rows in media_items
  if (store.repairMalformedMediaRows) {
    const repair = await store.repairMalformedMediaRows(now);
    repairedDurationCount = repair.clampedDurationCount;
    softDeletedInvalidCount = repair.softDeletedInvalidSizeCount;
  }

  // Step 1: Prune older active media items beyond per-room limit (never deleting playing/queued)
  let preloadedActiveOldestFirst: RetentionMediaRow[] | null = null;
  let overLimitRows: RetentionMediaRow[];
  if (store.findActiveRowsAndOverLimit) {
    const scan = await store.findActiveRowsAndOverLimit(
      ROOM_MEDIA_RETENTION_LIMIT,
    );
    overLimitRows = scan.overLimit;
    preloadedActiveOldestFirst = scan.activeOldestFirst;
  } else {
    overLimitRows = store.findOverLimitActiveByRoom
      ? await store.findOverLimitActiveByRoom(ROOM_MEDIA_RETENTION_LIMIT)
      : await store.findExpiredActive(now);
  }
  const expiredIds: string[] = [];

  for (const row of overLimitRows) {
    const removed = await safeUnlinkStoredFile(storageDir, row.filePath);
    if (removed) {
      unlinkedFiles += 1;
    }
    freedBytes += row.sizeBytes;
    expiredIds.push(row.id);
  }

  if (expiredIds.length > 0) {
    await store.markDeleted(expiredIds, now);
    for (const mediaItemId of expiredIds) {
      events?.emit("media:deleted", { mediaItemId });
    }
  }

  // Step 2: Enforce maxStorageBytes quota by evicting oldest active items first
  const expiredIdSet = new Set(expiredIds);
  const candidateRows =
    preloadedActiveOldestFirst ?? (await store.findRemainingActiveOldestFirst());
  const remainingRows = candidateRows.filter(
    (row) => row.deletedAt === null && !expiredIdSet.has(row.id),
  );
  let totalBytes = remainingRows.reduce((sum, row) => sum + row.sizeBytes, 0);

  const evictedIds: string[] = [];
  for (const row of remainingRows) {
    if (totalBytes <= maxStorageBytes) {
      break;
    }
    const removed = await safeUnlinkStoredFile(storageDir, row.filePath);
    if (removed) {
      unlinkedFiles += 1;
    }
    totalBytes -= row.sizeBytes;
    freedBytes += row.sizeBytes;
    evictedIds.push(row.id);
  }

  if (evictedIds.length > 0) {
    await store.markDeleted(evictedIds, now);
    for (const mediaItemId of evictedIds) {
      events?.emit("media:deleted", { mediaItemId });
    }
  }

  // Step 3: Enforce per-room chat_messages retention (newest 150 per room)
  if (store.pruneChatMessagesPerRoom) {
    prunedChatCount = await store.pruneChatMessagesPerRoom(
      ROOM_CHAT_RETENTION_LIMIT,
    );
  }

  return {
    expiredIds,
    evictedIds,
    prunedChatCount,
    repairedDurationCount,
    softDeletedInvalidCount,
    unlinkedFiles,
    freedBytes,
    remainingBytes: Math.max(0, totalBytes),
  };
}

/**
 * Removes orphaned files/directories in `<storageDir>/.tmp` older than `maxAgeMs`.
 */
export async function cleanupStaleTempEntries(
  storageDir: string,
  maxAgeMs: number = STALE_TEMP_MAX_AGE_MS,
  now: Date = new Date(),
): Promise<number> {
  const tmpDir = path.join(path.resolve(storageDir), ".tmp");
  let entries: string[];
  try {
    entries = await readdir(tmpDir);
  } catch (err: unknown) {
    if (
      typeof err === "object" &&
      err !== null &&
      "code" in err &&
      (err as { code?: unknown }).code === "ENOENT"
    ) {
      return 0;
    }
    throw err;
  }

  let removedCount = 0;
  const cutoffMs = now.getTime() - maxAgeMs;

  for (const entry of entries) {
    const entryPath = path.join(tmpDir, entry);
    try {
      const info = await stat(entryPath);
      if (info.mtimeMs <= cutoffMs) {
        await rm(entryPath, { recursive: true, force: true });
        removedCount += 1;
      }
    } catch {
      // Ignore vanished entries during cleanup
    }
  }

  return removedCount;
}

/**
 * Best-effort eviction for `<storageDir>/tts-cache`, removing files older than
 * `maxAgeMs` and trimming excess entries past `maxFiles` oldest `mtimeMs` first.
 */
export async function cleanupStaleTtsCache(
  storageDir: string,
  maxAgeMs: number = DEFAULT_TTS_CACHE_MAX_AGE_MS,
  maxFiles: number = DEFAULT_TTS_CACHE_MAX_FILES,
  now: Date = new Date(),
): Promise<number> {
  const cacheDir = path.join(path.resolve(storageDir), "tts-cache");
  let entries: string[];
  try {
    entries = await readdir(cacheDir);
  } catch (err: unknown) {
    if (
      typeof err === "object" &&
      err !== null &&
      "code" in err &&
      (err as { code?: unknown }).code === "ENOENT"
    ) {
      return 0;
    }
    throw err;
  }

  const cutoffMs = now.getTime() - maxAgeMs;
  const surviving: Array<{ filePath: string; mtimeMs: number }> = [];
  let removedCount = 0;

  for (const entry of entries) {
    const filePath = path.join(cacheDir, entry);
    try {
      const info = await stat(filePath);
      if (!info.isFile()) {
        continue;
      }
      if (info.mtimeMs <= cutoffMs) {
        const unlinked = await safeUnlink(filePath);
        if (unlinked) {
          removedCount += 1;
        }
      } else {
        surviving.push({ filePath, mtimeMs: info.mtimeMs });
      }
    } catch {
      // Ignore vanished entries during cleanup
    }
  }

  if (surviving.length > maxFiles) {
    surviving.sort((a, b) => a.mtimeMs - b.mtimeMs);
    const excessCount = surviving.length - Math.max(0, maxFiles);
    for (let i = 0; i < excessCount; i += 1) {
      const victim = surviving[i];
      if (!victim) {
        continue;
      }
      try {
        const unlinked = await safeUnlink(victim.filePath);
        if (unlinked) {
          removedCount += 1;
        }
      } catch {
        // Ignore vanished entries during cleanup
      }
    }
  }

  return removedCount;
}

export interface ScheduleRetentionOptions {
  app: FastifyInstance;
  db: AppDatabase | RetentionStore;
  storageDir: string;
  maxStorageBytes: number;
  events: ServerEventBus;
  intervalMs?: number;
  logger?: FastifyBaseLogger;
  now?: () => Date;
}

/**
 * Schedules periodic retention cleanup (`.unref()` so it never blocks graceful exit),
 * runs a startup self-heal pass for malformed `media_items` rows,
 * and registers an `onClose` hook to cancel the timer.
 */
export function scheduleRetentionWorker(
  options: ScheduleRetentionOptions,
): void {
  const intervalMs = options.intervalMs ?? DEFAULT_RETENTION_INTERVAL_MS;
  const nowFn = options.now ?? (() => new Date());
  let running = false;

  const store = isRetentionStore(options.db)
    ? options.db
    : createDrizzleRetentionStore(options.db);

  if (store.repairMalformedMediaRows) {
    void store
      .repairMalformedMediaRows(nowFn())
      .then((repair) => {
        if (
          repair.clampedDurationCount > 0 ||
          repair.softDeletedInvalidSizeCount > 0
        ) {
          options.logger?.warn(
            repair,
            "Startup media_items self-heal repaired malformed rows",
          );
        }
      })
      .catch((err: unknown) => {
        options.logger?.error(
          { err },
          "Startup media_items self-heal failed",
        );
      });
  }

  const tick = async (): Promise<void> => {
    if (running) {
      return;
    }
    running = true;
    try {
      const currentNow = nowFn();
      const result = await runRetentionCleanup(
        options.db,
        options.storageDir,
        options.maxStorageBytes,
        currentNow,
        options.events,
      );
      await cleanupStaleTempEntries(
        options.storageDir,
        STALE_TEMP_MAX_AGE_MS,
        currentNow,
      );
      await cleanupStaleTtsCache(
        options.storageDir,
        DEFAULT_TTS_CACHE_MAX_AGE_MS,
        DEFAULT_TTS_CACHE_MAX_FILES,
        currentNow,
      ).catch(() => 0);
      if (
        result.expiredIds.length > 0 ||
        result.evictedIds.length > 0 ||
        result.prunedChatCount > 0 ||
        result.repairedDurationCount > 0 ||
        result.softDeletedInvalidCount > 0
      ) {
        options.logger?.info(
          {
            prunedOverLimitCount: result.expiredIds.length,
            evictedCount: result.evictedIds.length,
            prunedChatCount: result.prunedChatCount,
            repairedDurationCount: result.repairedDurationCount,
            softDeletedInvalidCount: result.softDeletedInvalidCount,
            freedBytes: result.freedBytes,
            remainingBytes: result.remainingBytes,
          },
          "Media and chat retention cleanup completed",
        );
      }
    } catch (err) {
      options.logger?.error({ err }, "Media retention cleanup failed");
    } finally {
      running = false;
    }
  };

  const timer = setInterval(() => {
    void tick();
  }, intervalMs);
  timer.unref();

  options.app.addHook("onClose", async () => {
    clearInterval(timer);
  });
}

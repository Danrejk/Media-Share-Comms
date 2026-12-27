import { access, mkdir, mkdtemp, rm, utimes, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  MEDIA_MAX_STORAGE_BYTES,
  MEDIA_RETENTION_HOURS,
  ROOM_CHAT_RETENTION_LIMIT,
  ROOM_MEDIA_RETENTION_LIMIT,
} from "@media-share/shared";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ServerEventBus } from "../../src/types.js";
import {
  cleanupStaleTtsCache,
  runRetentionCleanup,
  selectOverLimitMediaRows,
  type RetentionMediaRow,
  type RetentionStore,
} from "../../src/modules/media/retention.js";

function createInMemoryRetentionStore(
  initialRows: RetentionMediaRow[],
): {
  store: RetentionStore;
  rows: RetentionMediaRow[];
} {
  const rows = initialRows.map((row) => ({ ...row }));

  const store: RetentionStore = {
    async findExpiredActive(now: Date): Promise<RetentionMediaRow[]> {
      return rows
        .filter((r) => r.deletedAt === null && r.expiresAt.getTime() <= now.getTime())
        .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());
    },

    async findRemainingActiveOldestFirst(): Promise<RetentionMediaRow[]> {
      return rows
        .filter((r) => r.deletedAt === null)
        .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());
    },

    async markDeleted(ids: readonly string[], deletedAt: Date): Promise<void> {
      const idSet = new Set(ids);
      for (const row of rows) {
        if (idSet.has(row.id)) {
          row.deletedAt = deletedAt;
        }
      }
    },
  };

  return { store, rows };
}

async function fileExists(targetPath: string): Promise<boolean> {
  try {
    await access(targetPath);
    return true;
  } catch {
    return false;
  }
}

describe("Retention Worker (retention.ts)", () => {
  let storageDir: string;

  beforeEach(async () => {
    storageDir = await mkdtemp(path.join(os.tmpdir(), "media-retention-test-"));
  });

  afterEach(async () => {
    await rm(storageDir, { recursive: true, force: true });
  });

  it("expires items past the 24h TTL, unlinks files from disk, updates deletedAt, and emits media:deleted", async () => {
    const now = new Date("2026-12-16T22:00:00.000Z");
    const ttlMs = MEDIA_RETENTION_HOURS * 60 * 60 * 1000;

    await writeFile(path.join(storageDir, "expired-1.webm"), "old-video-1");
    await writeFile(path.join(storageDir, "expired-2.webp"), "old-image-2");
    await writeFile(path.join(storageDir, "fresh-1.webm"), "fresh-video");

    const { store, rows } = createInMemoryRetentionStore([
      {
        id: "11111111-1111-4111-8111-111111111111",
        filePath: "expired-1.webm",
        sizeBytes: 5_000_000,
        createdAt: new Date(now.getTime() - ttlMs - 3_600_000),
        expiresAt: new Date(now.getTime() - 3_600_000),
        deletedAt: null,
      },
      {
        id: "22222222-2222-4222-8222-222222222222",
        filePath: "expired-2.webp",
        sizeBytes: 2_000_000,
        createdAt: new Date(now.getTime() - ttlMs),
        expiresAt: now, // boundary: expiresAt <= now
        deletedAt: null,
      },
      {
        id: "33333333-3333-4333-8333-333333333333",
        filePath: "fresh-1.webm",
        sizeBytes: 4_000_000,
        createdAt: new Date(now.getTime() - 1_000_000),
        expiresAt: new Date(now.getTime() + ttlMs - 1_000_000),
        deletedAt: null,
      },
    ]);

    const events = new ServerEventBus();
    const deletedEvents: string[] = [];
    events.on("media:deleted", ({ mediaItemId }) => {
      deletedEvents.push(mediaItemId);
    });

    const result = await runRetentionCleanup(
      store,
      storageDir,
      MEDIA_MAX_STORAGE_BYTES,
      now,
      events,
    );

    expect(result.expiredIds).toEqual([
      "11111111-1111-4111-8111-111111111111",
      "22222222-2222-4222-8222-222222222222",
    ]);
    expect(result.evictedIds).toEqual([]);
    expect(result.unlinkedFiles).toBe(2);
    expect(result.freedBytes).toBe(7_000_000);
    expect(result.remainingBytes).toBe(4_000_000);

    expect(await fileExists(path.join(storageDir, "expired-1.webm"))).toBe(false);
    expect(await fileExists(path.join(storageDir, "expired-2.webp"))).toBe(false);
    expect(await fileExists(path.join(storageDir, "fresh-1.webm"))).toBe(true);

    expect(rows[0]?.deletedAt).toEqual(now);
    expect(rows[1]?.deletedAt).toEqual(now);
    expect(rows[2]?.deletedAt).toBeNull();
    expect(deletedEvents).toEqual([
      "11111111-1111-4111-8111-111111111111",
      "22222222-2222-4222-8222-222222222222",
    ]);
  });

  it("evicts oldest active rows first (FIFO/LRU order) when total active bytes exceed 2 GB quota", async () => {
    const now = new Date("2026-12-16T22:00:00.000Z");
    const futureExpiry = new Date(now.getTime() + 12 * 60 * 60 * 1000);
    const oneGb = 1024 * 1024 * 1024;

    await writeFile(path.join(storageDir, "oldest.webm"), "oldest");
    await writeFile(path.join(storageDir, "middle.webm"), "middle");
    await writeFile(path.join(storageDir, "newest.webm"), "newest");

    // Deliberately insert unsorted to confirm ORDER BY createdAt ASC
    const { store, rows } = createInMemoryRetentionStore([
      {
        id: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
        filePath: "newest.webm",
        sizeBytes: Math.floor(0.9 * oneGb),
        createdAt: new Date(now.getTime() - 10_000),
        expiresAt: futureExpiry,
        deletedAt: null,
      },
      {
        id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
        filePath: "oldest.webm",
        sizeBytes: Math.floor(0.8 * oneGb),
        createdAt: new Date(now.getTime() - 300_000),
        expiresAt: futureExpiry,
        deletedAt: null,
      },
      {
        id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
        filePath: "middle.webm",
        sizeBytes: Math.floor(0.8 * oneGb),
        createdAt: new Date(now.getTime() - 100_000),
        expiresAt: futureExpiry,
        deletedAt: null,
      },
    ]);

    const events = new ServerEventBus();
    const deletedEvents: string[] = [];
    events.on("media:deleted", ({ mediaItemId }) => {
      deletedEvents.push(mediaItemId);
    });

    // Total = 2.5 GB > 2 GB => evicting oldest (0.8 GB) brings total to 1.7 GB <= 2 GB
    const result = await runRetentionCleanup(
      store,
      storageDir,
      MEDIA_MAX_STORAGE_BYTES,
      now,
      events,
    );

    expect(result.expiredIds).toEqual([]);
    expect(result.evictedIds).toEqual([
      "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
    ]);
    expect(result.remainingBytes).toBeLessThanOrEqual(MEDIA_MAX_STORAGE_BYTES);
    expect(await fileExists(path.join(storageDir, "oldest.webm"))).toBe(false);
    expect(await fileExists(path.join(storageDir, "middle.webm"))).toBe(true);
    expect(await fileExists(path.join(storageDir, "newest.webm"))).toBe(true);

    const oldestRow = rows.find((r) => r.filePath === "oldest.webm");
    const middleRow = rows.find((r) => r.filePath === "middle.webm");
    expect(oldestRow?.deletedAt).toEqual(now);
    expect(middleRow?.deletedAt).toBeNull();
    expect(deletedEvents).toEqual(["aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"]);
  });

  it("ignores ENOENT when files are already gone on disk and blocks path traversal unlinks", async () => {
    const now = new Date("2026-12-16T22:00:00.000Z");
    const outsideDir = await mkdtemp(path.join(os.tmpdir(), "media-outside-"));
    const outsideFile = path.join(outsideDir, "keep-me.txt");
    await writeFile(outsideFile, "precious");

    try {
      const { store, rows } = createInMemoryRetentionStore([
        {
          id: "44444444-4444-4444-8444-444444444444",
          filePath: "already-missing.webm",
          sizeBytes: 1024,
          createdAt: new Date(now.getTime() - 100_000),
          expiresAt: new Date(now.getTime() - 1_000),
          deletedAt: null,
        },
        {
          id: "55555555-5555-4555-8555-555555555555",
          filePath: path.relative(storageDir, outsideFile),
          sizeBytes: 1024,
          createdAt: new Date(now.getTime() - 100_000),
          expiresAt: new Date(now.getTime() - 1_000),
          deletedAt: null,
        },
      ]);

      const result = await runRetentionCleanup(
        store,
        storageDir,
        MEDIA_MAX_STORAGE_BYTES,
        now,
      );

      expect(result.expiredIds).toEqual([
        "44444444-4444-4444-8444-444444444444",
        "55555555-5555-4555-8555-555555555555",
      ]);
      expect(result.unlinkedFiles).toBe(0);
      expect(rows[0]?.deletedAt).toEqual(now);
      expect(rows[1]?.deletedAt).toEqual(now);
      // Outside file must NOT be touched
      expect(await fileExists(outsideFile)).toBe(true);
    } finally {
      await rm(outsideDir, { recursive: true, force: true });
    }
  });

  it("enforces per-room 50 media retention while keeping playing/queued items and prunes chat messages to 150", async () => {
    const now = new Date("2026-12-26T22:00:00.000Z");
    const roomA = "aaaaaaaa-aaaa-4aaa-8aaa-000000000001";
    const roomB = "bbbbbbbb-bbbb-4bbb-8bbb-000000000002";

    const rows: RetentionMediaRow[] = [];
    // Room A: 55 items, where the oldest (index 0) is actively playing/queued
    for (let i = 0; i < ROOM_MEDIA_RETENTION_LIMIT + 5; i += 1) {
      const filePath = `room-a-${i}.webm`;
      await writeFile(path.join(storageDir, filePath), `video-${i}`);
      rows.push({
        id: `00000000-0000-4000-8000-${String(i + 1).padStart(12, "0")}`,
        roomId: roomA,
        filePath,
        sizeBytes: 1024,
        createdAt: new Date(now.getTime() - (60 - i) * 60_000),
        expiresAt: new Date(now.getTime() - 48 * 3_600_000), // even past 24h TTL
        deletedAt: null,
      });
    }
    // Room B: 10 items (must never be pruned)
    for (let i = 0; i < 10; i += 1) {
      const filePath = `room-b-${i}.webm`;
      await writeFile(path.join(storageDir, filePath), `video-b-${i}`);
      rows.push({
        id: `10000000-0000-4000-8000-${String(i + 1).padStart(12, "0")}`,
        roomId: roomB,
        filePath,
        sizeBytes: 1024,
        createdAt: new Date(now.getTime() - (60 - i) * 60_000),
        expiresAt: new Date(now.getTime() - 48 * 3_600_000),
        deletedAt: null,
      });
    }

    const protectedQueuedId = rows[0]!.id;
    const protectedPlayingId = rows[1]!.id;
    const protectedIds = new Set([protectedQueuedId, protectedPlayingId]);

    const overLimit = selectOverLimitMediaRows(
      rows,
      ROOM_MEDIA_RETENTION_LIMIT,
      protectedIds,
    );
    // 55 - 50 = 5 excess items in room A, minus 2 protected => 3 pruned; 0 in room B
    expect(overLimit).toHaveLength(3);
    expect(overLimit.map((r) => r.id)).toEqual([
      rows[2]!.id,
      rows[3]!.id,
      rows[4]!.id,
    ]);

    let chatMessagesCount = ROOM_CHAT_RETENTION_LIMIT + 12;
    const store: RetentionStore = {
      async findExpiredActive() {
        return [];
      },
      async findOverLimitActiveByRoom(limitPerRoom) {
        return selectOverLimitMediaRows(rows, limitPerRoom, protectedIds);
      },
      async findRemainingActiveOldestFirst() {
        return rows
          .filter((r) => r.deletedAt === null)
          .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());
      },
      async markDeleted(ids, deletedAt) {
        const set = new Set(ids);
        for (const r of rows) {
          if (set.has(r.id)) {
            r.deletedAt = deletedAt;
          }
        }
      },
      async pruneChatMessagesPerRoom(limitPerRoom) {
        expect(limitPerRoom).toBe(ROOM_CHAT_RETENTION_LIMIT);
        const pruned = Math.max(0, chatMessagesCount - limitPerRoom);
        chatMessagesCount -= pruned;
        return pruned;
      },
      async repairMalformedMediaRows() {
        return { clampedDurationCount: 2, softDeletedInvalidSizeCount: 1 };
      },
    };

    const events = new ServerEventBus();
    const deletedEvents: string[] = [];
    events.on("media:deleted", ({ mediaItemId }) => {
      deletedEvents.push(mediaItemId);
    });

    const result = await runRetentionCleanup(
      store,
      storageDir,
      MEDIA_MAX_STORAGE_BYTES,
      now,
      events,
    );

    expect(result.expiredIds).toEqual([rows[2]!.id, rows[3]!.id, rows[4]!.id]);
    expect(result.prunedChatCount).toBe(12);
    expect(result.repairedDurationCount).toBe(2);
    expect(result.softDeletedInvalidCount).toBe(1);
    expect(result.unlinkedFiles).toBe(3);
    expect(deletedEvents).toEqual([rows[2]!.id, rows[3]!.id, rows[4]!.id]);

    // Protected playing/queued entries remain intact on disk and in DB
    expect(await fileExists(path.join(storageDir, rows[0]!.filePath))).toBe(true);
    expect(await fileExists(path.join(storageDir, rows[1]!.filePath))).toBe(true);
    expect(rows[0]!.deletedAt).toBeNull();
    expect(rows[1]!.deletedAt).toBeNull();
    // Excess non-protected entries are gone
    expect(await fileExists(path.join(storageDir, rows[2]!.filePath))).toBe(false);
    expect(await fileExists(path.join(storageDir, rows[3]!.filePath))).toBe(false);
    expect(await fileExists(path.join(storageDir, rows[4]!.filePath))).toBe(false);
    // Room B untouched
    expect(await fileExists(path.join(storageDir, "room-b-0.webm"))).toBe(true);
  });
});

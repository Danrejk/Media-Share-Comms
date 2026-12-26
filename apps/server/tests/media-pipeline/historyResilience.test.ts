import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { FastifyBaseLogger } from "fastify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { MediaItemRow, QueueEntryRow } from "../../src/db/schema.js";
import {
  MediaPipelineService,
  type MediaRepository,
} from "../../src/modules/media/index.js";
import { defaultProcessRunner } from "../../src/modules/media/runner.js";
import { ServerEventBus } from "../../src/types.js";

const ROOM_ID = "11111111-1111-4111-8111-111111111111";
const USER_ID = "22222222-2222-4222-8222-222222222222";

describe("MediaPipelineService.getRoomHistory resilience", () => {
  let storageDir: string;

  beforeEach(async () => {
    storageDir = await mkdtemp(path.join(os.tmpdir(), "msc-history-resilience-"));
  });

  afterEach(async () => {
    await rm(storageDir, { recursive: true, force: true });
  });

  it("skips malformed history rows with a warning instead of throwing 500", async () => {
    const now = new Date("2026-12-26T22:00:00.000Z");

    const validMedia: MediaItemRow = {
      id: randomUUID(),
      roomId: ROOM_ID,
      uploadedByUserId: USER_ID,
      kind: "video",
      source: "upload",
      sourceUrl: null,
      title: "Valid clip",
      filePath: "valid.webm",
      mimeType: "video/webm",
      sizeBytes: 2048,
      durationMs: 5000,
      createdAt: new Date(now.getTime() - 48 * 3_600_000), // older than 24h, still visible!
      expiresAt: new Date(now.getTime() - 24 * 3_600_000),
      deletedAt: null,
    };

    const malformedDurationMedia: MediaItemRow = {
      ...validMedia,
      id: randomUUID(),
      title: "Too long live clip",
      durationMs: 360_000, // exceeds 300_000 schema max
      filePath: "malformed-duration.webm",
    };

    const malformedSizeMedia: MediaItemRow = {
      ...validMedia,
      id: randomUUID(),
      title: "Zero byte clip",
      sizeBytes: 0, // invalid size
      filePath: "malformed-size.webm",
    };

    const makeQueueEntry = (mediaItemId: string, pos: number): QueueEntryRow => ({
      id: randomUUID(),
      roomId: ROOM_ID,
      mediaItemId,
      submittedByUserId: USER_ID,
      position: pos,
      status: "played",
      createdAt: now,
      startedAt: now,
      endedAt: now,
    });

    const malformedDurEntry = makeQueueEntry(malformedDurationMedia.id, 1);
    const malformedSizeEntry = makeQueueEntry(malformedSizeMedia.id, 2);
    const validEntry = makeQueueEntry(validMedia.id, 3);

    const repo: MediaRepository = {
      async getRoomById(id) {
        return id === ROOM_ID
          ? { id: ROOM_ID, maxClipSec: 60, maxVoiceSec: 60 }
          : null;
      },
      async isUserBannedFromRoom() {
        return false;
      },
      async isUserMemberOfRoom() {
        return true;
      },
      async createMediaAndEnqueue() {
        throw new Error("not used");
      },
      async createMediaOnly() {
        throw new Error("not used");
      },
      async enqueueExistingMedia() {
        throw new Error("not used");
      },
      async getMediaItemWithSender() {
        return null;
      },
      async getRoomHistory() {
        return {
          hasMore: false,
          rows: [
            {
              queueEntry: malformedDurEntry,
              media: malformedDurationMedia,
              sender: { id: USER_ID, username: "alice" },
            },
            {
              queueEntry: malformedSizeEntry,
              media: malformedSizeMedia,
              sender: { id: USER_ID, username: "alice" },
            },
            {
              queueEntry: validEntry,
              media: validMedia,
              sender: { id: USER_ID, username: "alice" },
            },
          ],
        };
      },
    };

    const warn = vi.fn();
    const service = new MediaPipelineService({
      repository: repo,
      runner: defaultProcessRunner,
      dnsLookup: async () => [],
      events: new ServerEventBus(),
      storageDir,
      retentionHours: 24,
      logger: { warn } as unknown as FastifyBaseLogger,
      now: () => now,
    });

    const result = await service.getRoomHistory({
      roomId: ROOM_ID,
      userId: USER_ID,
      limit: 25,
    });

    expect(result.roomId).toBe(ROOM_ID);
    expect(result.items).toHaveLength(1);
    expect(result.items[0]?.id).toBe(validEntry.id);
    expect(warn).toHaveBeenCalledTimes(2);
    expect(warn.mock.calls[0]?.[0]).toMatchObject({
      roomId: ROOM_ID,
      queueEntryId: malformedDurEntry.id,
      mediaItemId: malformedDurationMedia.id,
    });
    expect(warn.mock.calls[1]?.[0]).toMatchObject({
      roomId: ROOM_ID,
      queueEntryId: malformedSizeEntry.id,
      mediaItemId: malformedSizeMedia.id,
    });
  });
});

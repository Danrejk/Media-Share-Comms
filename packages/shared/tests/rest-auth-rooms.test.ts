import { describe, expect, it } from "vitest";
import {
  NUDGE_COOLDOWN_SEC,
  adminBroadcastUpdateRequestSchema,
  adminBroadcastUpdateResponseSchema,
  adminCleanupResponseSchema,
  adminStatsResponseSchema,
  banUserRequestSchema,
  cancelQueueEntryResponseSchema,
  changeServerPasswordRequestSchema,
  createRoomRequestSchema,
  joinRoomRequestSchema,
  kickUserRequestSchema,
  listRoomBansResponseSchema,
  loginRequestSchema,
  meResponseSchema,
  registerRequestSchema,
  roomBanUserParamsSchema,
  roomNudgeResponseSchema,
  roomQueueEntryParamsSchema,
  updateRoomSettingsRequestSchema,
  voteSkipRequestSchema,
  voteSkipResponseSchema,
} from "../src/index.js";

const SAMPLE_UUID = "550e8400-e29b-41d4-a716-446655440000";
const SAMPLE_UUID_2 = "660e8400-e29b-41d4-a716-446655440000";
const SAMPLE_ISO = "2026-12-16T21:00:00.000Z";

describe("Auth REST schemas", () => {
  it("accepts valid register, login, me, and changeServerPassword payloads", () => {
    expect(
      registerRequestSchema.safeParse({
        username: "Danrejk_01",
        password: "super-secret-password",
        serverPassword: "party-password",
      }).success,
    ).toBe(true);

    expect(
      loginRequestSchema.safeParse({
        username: "Danrejk_01",
        password: "super-secret-password",
      }).success,
    ).toBe(true);

    expect(
      meResponseSchema.safeParse({
        user: {
          id: SAMPLE_UUID,
          username: "Danrejk_01",
          role: "admin",
          createdAt: SAMPLE_ISO,
        },
        serverVersion: "0.1.0",
        latestClientVersion: "0.1.0",
      }).success,
    ).toBe(true);

    expect(
      changeServerPasswordRequestSchema.safeParse({
        newServerPassword: "new-party-password",
      }).success,
    ).toBe(true);
  });

  it("rejects invalid auth payloads", () => {
    // Username with spaces / too short
    expect(
      registerRequestSchema.safeParse({
        username: "a b",
        password: "super-secret-password",
        serverPassword: "party",
      }).success,
    ).toBe(false);

    // Password too short (< 8)
    expect(
      registerRequestSchema.safeParse({
        username: "valid_user",
        password: "123",
        serverPassword: "party",
      }).success,
    ).toBe(false);

    // Missing serverPassword
    expect(
      registerRequestSchema.safeParse({
        username: "valid_user",
        password: "super-secret-password",
      }).success,
    ).toBe(false);

    // Server password too short
    expect(
      changeServerPasswordRequestSchema.safeParse({
        newServerPassword: "12",
      }).success,
    ).toBe(false);
  });
});

describe("Rooms & Moderation REST schemas", () => {
  it("accepts valid room creation, join, settings, kick, and ban payloads", () => {
    const created = createRoomRequestSchema.parse({
      name: "Piątkowy chill",
      password: "tajne",
    });
    expect(created.maxClipSec).toBe(300);
    expect(created.fifoQueue).toBe(false);

    const createdFifo = createRoomRequestSchema.parse({
      name: "Kolejka FIFO",
      maxClipSec: 30,
      fifoQueue: true,
    });
    expect(createdFifo.fifoQueue).toBe(true);

    const createdLong = createRoomRequestSchema.parse({
      name: "Długie filmy",
      maxClipSec: 300,
    });
    expect(createdLong.maxClipSec).toBe(300);

    expect(
      updateRoomSettingsRequestSchema.safeParse({ fifoQueue: true }).success,
    ).toBe(true);
    expect(
      updateRoomSettingsRequestSchema.safeParse({ fifoQueue: false }).success,
    ).toBe(true);

    expect(joinRoomRequestSchema.safeParse({}).success).toBe(true);
    expect(joinRoomRequestSchema.safeParse({ password: "tajne" }).success).toBe(true);

    expect(
      updateRoomSettingsRequestSchema.safeParse({
        maxClipSec: 45,
        password: null,
      }).success,
    ).toBe(true);

    expect(
      kickUserRequestSchema.safeParse({
        userId: SAMPLE_UUID,
        reason: "Spam",
      }).success,
    ).toBe(true);

    expect(
      banUserRequestSchema.safeParse({
        userId: SAMPLE_UUID,
      }).success,
    ).toBe(true);
  });

  it("rejects invalid room limits and empty settings updates", () => {
    // Clip limit > 300s
    expect(
      createRoomRequestSchema.safeParse({
        name: "Za długie",
        maxClipSec: 301,
      }).success,
    ).toBe(false);

    // Clip limit < 5s
    expect(
      createRoomRequestSchema.safeParse({
        name: "Za krótkie",
        maxClipSec: 2,
      }).success,
    ).toBe(false);

    // Empty settings update
    expect(updateRoomSettingsRequestSchema.safeParse({}).success).toBe(false);

    // Non-UUID target for ban
    expect(
      banUserRequestSchema.safeParse({
        userId: "not-a-uuid",
      }).success,
    ).toBe(false);
  });

  it("validates QoL room bans, queue cancellation, vote-skip, and nudge schemas", () => {
    expect(
      roomBanUserParamsSchema.safeParse({
        roomId: SAMPLE_UUID,
        userId: SAMPLE_UUID_2,
      }).success,
    ).toBe(true);

    expect(
      roomQueueEntryParamsSchema.safeParse({
        roomId: SAMPLE_UUID,
        entryId: SAMPLE_UUID_2,
      }).success,
    ).toBe(true);

    expect(
      listRoomBansResponseSchema.safeParse({
        roomId: SAMPLE_UUID,
        bans: [
          {
            roomId: SAMPLE_UUID,
            userId: SAMPLE_UUID_2,
            username: "troll_user",
            bannedByUserId: SAMPLE_UUID,
            bannedByUsername: "admin_user",
            reason: "Spam",
            createdAt: SAMPLE_ISO,
          },
        ],
      }).success,
    ).toBe(true);

    expect(
      cancelQueueEntryResponseSchema.safeParse({
        ok: true,
        roomId: SAMPLE_UUID,
        queueEntryId: SAMPLE_UUID_2,
      }).success,
    ).toBe(true);

    expect(voteSkipRequestSchema.safeParse({}).success).toBe(true);
    expect(
      voteSkipRequestSchema.safeParse({ queueEntryId: SAMPLE_UUID_2 }).success,
    ).toBe(true);

    expect(
      voteSkipResponseSchema.safeParse({
        ok: true,
        roomId: SAMPLE_UUID,
        queueEntryId: SAMPLE_UUID_2,
        votes: 1,
        required: 2,
        skipped: false,
        alreadyVoted: false,
      }).success,
    ).toBe(true);

    expect(
      voteSkipResponseSchema.safeParse({
        ok: true,
        roomId: SAMPLE_UUID,
        queueEntryId: SAMPLE_UUID_2,
        votes: 1,
        required: 0, // invalid (< 1)
        skipped: false,
        alreadyVoted: false,
      }).success,
    ).toBe(false);

    expect(
      roomNudgeResponseSchema.safeParse({
        ok: true,
        roomId: SAMPLE_UUID,
        cooldownSec: NUDGE_COOLDOWN_SEC,
        nextAllowedAtMs: 1797454830000,
      }).success,
    ).toBe(true);
  });
});

describe("Admin Diagnostics REST schemas", () => {
  it("accepts valid stats & cleanup payloads and rejects invalid numbers", () => {
    expect(
      adminStatsResponseSchema.safeParse({
        storage: {
          usedBytes: 123456,
          dbTrackedBytes: 120000,
          limitBytes: 2147483648,
          activeMediaCount: 4,
        },
        usersCount: 8,
        roomsCount: 3,
        activeRoomsCount: 2,
        onlineUsersCount: 5,
        ytdlpVersion: "2026.12.12",
        serverVersion: "0.1.0",
        serverTimeMs: 1797454800000,
      }).success,
    ).toBe(true);

    expect(
      adminStatsResponseSchema.safeParse({
        storage: {
          usedBytes: -1,
          dbTrackedBytes: 0,
          limitBytes: 2147483648,
          activeMediaCount: 0,
        },
        usersCount: 1,
        roomsCount: 1,
        activeRoomsCount: 0,
        onlineUsersCount: 0,
        ytdlpVersion: null,
        serverVersion: "0.1.0",
        serverTimeMs: 1797454800000,
      }).success,
    ).toBe(false);

    expect(
      adminCleanupResponseSchema.safeParse({
        ok: true,
        deletedFilesCount: 3,
        expiredCount: 2,
        evictedCount: 1,
        unlinkedFiles: 3,
        freedBytes: 409600,
        remainingBytes: 102400,
        staleTempRemoved: 1,
        cleanedAt: SAMPLE_ISO,
      }).success,
    ).toBe(true);
  });

  it("validates adminBroadcastUpdateRequestSchema and adminBroadcastUpdateResponseSchema", () => {
    const minimalReq = adminBroadcastUpdateRequestSchema.safeParse({
      version: "0.2.0",
    });
    expect(minimalReq.success).toBe(true);
    if (minimalReq.success) {
      expect(minimalReq.data.mandatory).toBe(false);
    }

    const fullReq = adminBroadcastUpdateRequestSchema.safeParse({
      version: " 0.2.1-rc.1 ",
      notes: "  Floating overlay resize + room chat  ",
      mandatory: true,
    });
    expect(fullReq.success).toBe(true);
    if (fullReq.success) {
      expect(fullReq.data.version).toBe("0.2.1-rc.1");
      expect(fullReq.data.notes).toBe("Floating overlay resize + room chat");
      expect(fullReq.data.mandatory).toBe(true);
    }

    for (const badVersion of ["0.2", "v0.2.0", "1.2.3.4", "latest", "", "   "]) {
      expect(
        adminBroadcastUpdateRequestSchema.safeParse({ version: badVersion })
          .success,
      ).toBe(false);
    }

    expect(
      adminBroadcastUpdateRequestSchema.safeParse({
        version: "0.2.0",
        notes: "a".repeat(4001),
      }).success,
    ).toBe(false);

    expect(
      adminBroadcastUpdateResponseSchema.safeParse({
        version: "0.2.0",
        notifiedClients: 5,
        publishedAt: SAMPLE_ISO,
      }).success,
    ).toBe(true);

    expect(
      adminBroadcastUpdateResponseSchema.safeParse({
        version: "0.2.0",
        notifiedClients: 0,
        publishedAt: SAMPLE_ISO,
      }).success,
    ).toBe(true);

    expect(
      adminBroadcastUpdateResponseSchema.safeParse({
        version: "0.2.0",
        notifiedClients: -1,
        publishedAt: SAMPLE_ISO,
      }).success,
    ).toBe(false);

    expect(
      adminBroadcastUpdateResponseSchema.safeParse({
        version: "",
        notifiedClients: 1,
        publishedAt: SAMPLE_ISO,
      }).success,
    ).toBe(false);

    expect(
      adminBroadcastUpdateResponseSchema.safeParse({
        version: "0.2.0",
        notifiedClients: 1,
        publishedAt: "not-a-date",
      }).success,
    ).toBe(false);
  });
});

import type {
  QueueEntryStatus,
  RadioStation,
  RadioStationHistoryEntry,
  RoomKind,
  UserRole,
} from "@media-share/shared";
import { and, asc, desc, eq, inArray } from "drizzle-orm";
import type { AppDatabase } from "../../db/index.js";
import {
  queueEntries,
  radioStationHistory,
  roomBans,
  roomMembers,
  rooms,
  users,
} from "../../db/schema.js";

export interface RoomRecord {
  id: string;
  slug: string;
  name: string;
  isDefault: boolean;
  passwordHash: string | null;
  ownerId: string | null;
  maxClipSec: number;
  maxVoiceSec: number;
  fifoQueue: boolean;
  kind: RoomKind;
  radioStation: RadioStation | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface RoomMemberWithUserRecord {
  userId: string;
  username: string;
  role: UserRole;
  avatarClosedPath?: string | null;
  avatarOpenPath?: string | null;
  avatarUpdatedAt?: Date | null;
  joinedAt: Date;
}

export interface TargetUserRecord {
  id: string;
  username: string;
  role: UserRole;
}

export interface RoomBanWithUserRecord {
  roomId: string;
  userId: string;
  username: string;
  bannedByUserId: string | null;
  bannedByUsername: string | null;
  reason: string | null;
  createdAt: Date;
}

export interface QueueEntryOwnershipRecord {
  id: string;
  roomId: string;
  submittedByUserId: string | null;
  status: QueueEntryStatus;
}

export interface CreateRoomRecordParams {
  slug: string;
  name: string;
  passwordHash: string | null;
  ownerId: string;
  maxClipSec: number;
  maxVoiceSec: number;
  fifoQueue: boolean;
  kind?: RoomKind;
  radioStation?: RadioStation | null;
}

export interface UpdateRoomSettingsRecordParams {
  name?: string;
  maxClipSec?: number;
  maxVoiceSec?: number;
  fifoQueue?: boolean;
  passwordHash?: string | null;
  radioStation?: RadioStation | null;
  updatedAt: Date;
}

export interface RoomsRepository {
  listRooms(): Promise<RoomRecord[]>;
  findRoomById(roomId: string): Promise<RoomRecord | null>;
  findRoomBySlug(slug: string): Promise<RoomRecord | null>;
  createRoom(params: CreateRoomRecordParams): Promise<RoomRecord>;
  updateRoomSettings(
    roomId: string,
    params: UpdateRoomSettingsRecordParams,
  ): Promise<RoomRecord | null>;
  deleteRoom(roomId: string): Promise<boolean>;
  isUserBanned(roomId: string, userId: string): Promise<boolean>;
  isRoomMember(roomId: string, userId: string): Promise<boolean>;
  addRoomMember(roomId: string, userId: string): Promise<void>;
  removeRoomMember(roomId: string, userId: string): Promise<void>;
  listRoomMembers(roomId: string): Promise<RoomMemberWithUserRecord[]>;
  findUserById(userId: string): Promise<TargetUserRecord | null>;
  banUserFromRoom(params: {
    roomId: string;
    userId: string;
    bannedByUserId: string;
    reason: string | null;
    now: Date;
  }): Promise<void>;
  listRoomBans(roomId: string): Promise<RoomBanWithUserRecord[]>;
  unbanUserFromRoom(roomId: string, userId: string): Promise<boolean>;
  findQueueEntryById(
    roomId: string,
    queueEntryId: string,
  ): Promise<QueueEntryOwnershipRecord | null>;
  cancelQueuedEntry(
    roomId: string,
    queueEntryId: string,
    endedAt: Date,
  ): Promise<boolean>;
  skipQueueEntryFallback(
    roomId: string,
    queueEntryId: string | undefined,
    endedAt: Date,
  ): Promise<{ skipped: boolean; found: boolean }>;
  clearRoomQueueFallback(roomId: string, endedAt: Date): Promise<void>;
  recordRadioStationHistory?(
    roomId: string,
    station: RadioStation,
    playedByUsername: string | null,
    playedAt: Date,
    retentionLimit: number,
  ): Promise<void>;
  listRadioStationHistory?(
    roomId: string,
    limit: number,
  ): Promise<RadioStationHistoryEntry[]>;
}

export function createDrizzleRoomsRepository(db: AppDatabase): RoomsRepository {
  return {
    async listRooms(): Promise<RoomRecord[]> {
      return db
        .select({
          id: rooms.id,
          slug: rooms.slug,
          name: rooms.name,
          isDefault: rooms.isDefault,
          passwordHash: rooms.passwordHash,
          ownerId: rooms.ownerId,
          maxClipSec: rooms.maxClipSec,
          maxVoiceSec: rooms.maxVoiceSec,
          fifoQueue: rooms.fifoQueue,
          kind: rooms.kind,
          radioStation: rooms.radioStation,
          createdAt: rooms.createdAt,
          updatedAt: rooms.updatedAt,
        })
        .from(rooms)
        .orderBy(desc(rooms.isDefault), asc(rooms.kind), asc(rooms.createdAt));
    },

    async findRoomById(roomId: string): Promise<RoomRecord | null> {
      const rows = await db
        .select({
          id: rooms.id,
          slug: rooms.slug,
          name: rooms.name,
          isDefault: rooms.isDefault,
          passwordHash: rooms.passwordHash,
          ownerId: rooms.ownerId,
          maxClipSec: rooms.maxClipSec,
          maxVoiceSec: rooms.maxVoiceSec,
          fifoQueue: rooms.fifoQueue,
          kind: rooms.kind,
          radioStation: rooms.radioStation,
          createdAt: rooms.createdAt,
          updatedAt: rooms.updatedAt,
        })
        .from(rooms)
        .where(eq(rooms.id, roomId))
        .limit(1);
      return rows[0] ?? null;
    },

    async findRoomBySlug(slug: string): Promise<RoomRecord | null> {
      const rows = await db
        .select({
          id: rooms.id,
          slug: rooms.slug,
          name: rooms.name,
          isDefault: rooms.isDefault,
          passwordHash: rooms.passwordHash,
          ownerId: rooms.ownerId,
          maxClipSec: rooms.maxClipSec,
          maxVoiceSec: rooms.maxVoiceSec,
          fifoQueue: rooms.fifoQueue,
          kind: rooms.kind,
          radioStation: rooms.radioStation,
          createdAt: rooms.createdAt,
          updatedAt: rooms.updatedAt,
        })
        .from(rooms)
        .where(eq(rooms.slug, slug))
        .limit(1);
      return rows[0] ?? null;
    },

    async createRoom(params: CreateRoomRecordParams): Promise<RoomRecord> {
      return db.transaction(async (tx) => {
        const inserted = await tx
          .insert(rooms)
          .values({
            slug: params.slug,
            name: params.name,
            isDefault: false,
            passwordHash: params.passwordHash,
            ownerId: params.ownerId,
            maxClipSec: params.maxClipSec,
            maxVoiceSec: params.maxVoiceSec,
            fifoQueue: params.fifoQueue,
            kind: params.kind ?? "standard",
            radioStation: params.radioStation ?? null,
          })
          .returning({
            id: rooms.id,
            slug: rooms.slug,
            name: rooms.name,
            isDefault: rooms.isDefault,
            passwordHash: rooms.passwordHash,
            ownerId: rooms.ownerId,
            maxClipSec: rooms.maxClipSec,
            maxVoiceSec: rooms.maxVoiceSec,
            fifoQueue: rooms.fifoQueue,
            kind: rooms.kind,
            radioStation: rooms.radioStation,
            createdAt: rooms.createdAt,
            updatedAt: rooms.updatedAt,
          });

        const room = inserted[0];
        if (!room) {
          throw new Error("Failed to create room");
        }

        await tx
          .insert(roomMembers)
          .values({
            roomId: room.id,
            userId: params.ownerId,
          })
          .onConflictDoNothing({
            target: [roomMembers.roomId, roomMembers.userId],
          });

        return room;
      });
    },

    async updateRoomSettings(
      roomId: string,
      params: UpdateRoomSettingsRecordParams,
    ): Promise<RoomRecord | null> {
      const updatePayload: {
        name?: string;
        maxClipSec?: number;
        maxVoiceSec?: number;
        fifoQueue?: boolean;
        passwordHash?: string | null;
        radioStation?: RadioStation | null;
        updatedAt: Date;
      } = {
        updatedAt: params.updatedAt,
      };

      if (params.name !== undefined) {
        updatePayload.name = params.name;
      }
      if (params.maxClipSec !== undefined) {
        updatePayload.maxClipSec = params.maxClipSec;
      }
      if (params.maxVoiceSec !== undefined) {
        updatePayload.maxVoiceSec = params.maxVoiceSec;
      }
      if (params.fifoQueue !== undefined) {
        updatePayload.fifoQueue = params.fifoQueue;
      }
      if (params.passwordHash !== undefined) {
        updatePayload.passwordHash = params.passwordHash;
      }
      if (params.radioStation !== undefined) {
        updatePayload.radioStation = params.radioStation;
      }

      const updated = await db
        .update(rooms)
        .set(updatePayload)
        .where(eq(rooms.id, roomId))
        .returning({
          id: rooms.id,
          slug: rooms.slug,
          name: rooms.name,
          isDefault: rooms.isDefault,
          passwordHash: rooms.passwordHash,
          ownerId: rooms.ownerId,
          maxClipSec: rooms.maxClipSec,
          maxVoiceSec: rooms.maxVoiceSec,
          fifoQueue: rooms.fifoQueue,
          kind: rooms.kind,
          radioStation: rooms.radioStation,
          createdAt: rooms.createdAt,
          updatedAt: rooms.updatedAt,
        });

      return updated[0] ?? null;
    },

    async deleteRoom(roomId: string): Promise<boolean> {
      const deleted = await db
        .delete(rooms)
        .where(eq(rooms.id, roomId))
        .returning({ id: rooms.id });
      return deleted.length > 0;
    },

    async isUserBanned(roomId: string, userId: string): Promise<boolean> {
      const rows = await db
        .select({ userId: roomBans.userId })
        .from(roomBans)
        .where(and(eq(roomBans.roomId, roomId), eq(roomBans.userId, userId)))
        .limit(1);
      return rows.length > 0;
    },

    async isRoomMember(roomId: string, userId: string): Promise<boolean> {
      const rows = await db
        .select({ userId: roomMembers.userId })
        .from(roomMembers)
        .where(
          and(eq(roomMembers.roomId, roomId), eq(roomMembers.userId, userId)),
        )
        .limit(1);
      return rows.length > 0;
    },

    async addRoomMember(roomId: string, userId: string): Promise<void> {
      await db
        .insert(roomMembers)
        .values({ roomId, userId })
        .onConflictDoNothing({
          target: [roomMembers.roomId, roomMembers.userId],
        });
    },

    async removeRoomMember(roomId: string, userId: string): Promise<void> {
      await db
        .delete(roomMembers)
        .where(
          and(eq(roomMembers.roomId, roomId), eq(roomMembers.userId, userId)),
        );
    },

    async listRoomMembers(roomId: string): Promise<RoomMemberWithUserRecord[]> {
      return db
        .select({
          userId: users.id,
          username: users.username,
          role: users.role,
          avatarClosedPath: users.avatarClosedPath,
          avatarOpenPath: users.avatarOpenPath,
          avatarUpdatedAt: users.avatarUpdatedAt,
          joinedAt: roomMembers.joinedAt,
        })
        .from(roomMembers)
        .innerJoin(users, eq(roomMembers.userId, users.id))
        .where(eq(roomMembers.roomId, roomId))
        .orderBy(asc(roomMembers.joinedAt));
    },

    async findUserById(userId: string): Promise<TargetUserRecord | null> {
      const rows = await db
        .select({
          id: users.id,
          username: users.username,
          role: users.role,
        })
        .from(users)
        .where(eq(users.id, userId))
        .limit(1);
      return rows[0] ?? null;
    },

    async banUserFromRoom(params: {
      roomId: string;
      userId: string;
      bannedByUserId: string;
      reason: string | null;
      now: Date;
    }): Promise<void> {
      await db.transaction(async (tx) => {
        await tx
          .insert(roomBans)
          .values({
            roomId: params.roomId,
            userId: params.userId,
            bannedByUserId: params.bannedByUserId,
            reason: params.reason,
            createdAt: params.now,
          })
          .onConflictDoUpdate({
            target: [roomBans.roomId, roomBans.userId],
            set: {
              bannedByUserId: params.bannedByUserId,
              reason: params.reason,
              createdAt: params.now,
            },
          });

        await tx
          .delete(roomMembers)
          .where(
            and(
              eq(roomMembers.roomId, params.roomId),
              eq(roomMembers.userId, params.userId),
            ),
          );
      });
    },

    async listRoomBans(roomId: string): Promise<RoomBanWithUserRecord[]> {
      const rows = await db
        .select({
          roomId: roomBans.roomId,
          userId: roomBans.userId,
          username: users.username,
          bannedByUserId: roomBans.bannedByUserId,
          reason: roomBans.reason,
          createdAt: roomBans.createdAt,
        })
        .from(roomBans)
        .innerJoin(users, eq(roomBans.userId, users.id))
        .where(eq(roomBans.roomId, roomId))
        .orderBy(desc(roomBans.createdAt));

      const bannedByIds = [
        ...new Set(
          rows
            .map((r) => r.bannedByUserId)
            .filter((id): id is string => id !== null),
        ),
      ];

      const bannedByMap = new Map<string, string>();
      if (bannedByIds.length > 0) {
        const bannerRows = await db
          .select({ id: users.id, username: users.username })
          .from(users)
          .where(inArray(users.id, bannedByIds));
        for (const banner of bannerRows) {
          bannedByMap.set(banner.id, banner.username);
        }
      }

      return rows.map((row) => ({
        roomId: row.roomId,
        userId: row.userId,
        username: row.username,
        bannedByUserId: row.bannedByUserId,
        bannedByUsername: row.bannedByUserId
          ? (bannedByMap.get(row.bannedByUserId) ?? null)
          : null,
        reason: row.reason,
        createdAt: row.createdAt,
      }));
    },

    async unbanUserFromRoom(roomId: string, userId: string): Promise<boolean> {
      const deleted = await db
        .delete(roomBans)
        .where(and(eq(roomBans.roomId, roomId), eq(roomBans.userId, userId)))
        .returning({ userId: roomBans.userId });
      return deleted.length > 0;
    },

    async findQueueEntryById(
      roomId: string,
      queueEntryId: string,
    ): Promise<QueueEntryOwnershipRecord | null> {
      const rows = await db
        .select({
          id: queueEntries.id,
          roomId: queueEntries.roomId,
          submittedByUserId: queueEntries.submittedByUserId,
          status: queueEntries.status,
        })
        .from(queueEntries)
        .where(
          and(
            eq(queueEntries.id, queueEntryId),
            eq(queueEntries.roomId, roomId),
          ),
        )
        .limit(1);
      return rows[0] ?? null;
    },

    async cancelQueuedEntry(
      roomId: string,
      queueEntryId: string,
      endedAt: Date,
    ): Promise<boolean> {
      const updated = await db
        .update(queueEntries)
        .set({ status: "skipped", endedAt })
        .where(
          and(
            eq(queueEntries.id, queueEntryId),
            eq(queueEntries.roomId, roomId),
            eq(queueEntries.status, "queued"),
          ),
        )
        .returning({ id: queueEntries.id });
      return updated.length > 0;
    },

    async skipQueueEntryFallback(
      roomId: string,
      queueEntryId: string | undefined,
      endedAt: Date,
    ): Promise<{ skipped: boolean; found: boolean }> {
      if (queueEntryId) {
        const updated = await db
          .update(queueEntries)
          .set({ status: "skipped", endedAt })
          .where(
            and(
              eq(queueEntries.id, queueEntryId),
              eq(queueEntries.roomId, roomId),
              inArray(queueEntries.status, ["playing", "queued"]),
            ),
          )
          .returning({ id: queueEntries.id });

        return updated.length > 0
          ? { skipped: true, found: true }
          : { skipped: false, found: false };
      }

      const active = await db
        .select({ id: queueEntries.id })
        .from(queueEntries)
        .where(
          and(
            eq(queueEntries.roomId, roomId),
            eq(queueEntries.status, "playing"),
          ),
        )
        .limit(1);

      const entry = active[0];
      if (!entry) {
        return { skipped: false, found: true };
      }

      await db
        .update(queueEntries)
        .set({ status: "skipped", endedAt })
        .where(eq(queueEntries.id, entry.id));

      return { skipped: true, found: true };
    },

    async clearRoomQueueFallback(roomId: string, endedAt: Date): Promise<void> {
      await db
        .update(queueEntries)
        .set({ status: "skipped", endedAt })
        .where(
          and(
            eq(queueEntries.roomId, roomId),
            inArray(queueEntries.status, ["playing", "queued"]),
          ),
        );
    },

    async recordRadioStationHistory(
      roomId: string,
      station: RadioStation,
      playedByUsername: string | null,
      playedAt: Date,
      retentionLimit: number,
    ): Promise<void> {
      const latest = await db
        .select({
          id: radioStationHistory.id,
          station: radioStationHistory.station,
        })
        .from(radioStationHistory)
        .where(eq(radioStationHistory.roomId, roomId))
        .orderBy(desc(radioStationHistory.playedAt))
        .limit(1);

      const prev = latest[0];
      if (
        prev &&
        prev.station.streamUrl.toLowerCase() === station.streamUrl.toLowerCase()
      ) {
        await db
          .update(radioStationHistory)
          .set({ station, playedByUsername, playedAt })
          .where(eq(radioStationHistory.id, prev.id));
        return;
      }

      await db.insert(radioStationHistory).values({
        roomId,
        station,
        playedByUsername,
        playedAt,
      });

      const excess = await db
        .select({ id: radioStationHistory.id })
        .from(radioStationHistory)
        .where(eq(radioStationHistory.roomId, roomId))
        .orderBy(desc(radioStationHistory.playedAt))
        .offset(Math.max(1, retentionLimit));

      if (excess.length > 0) {
        await db.delete(radioStationHistory).where(
          inArray(
            radioStationHistory.id,
            excess.map((row) => row.id),
          ),
        );
      }
    },

    async listRadioStationHistory(
      roomId: string,
      limit: number,
    ): Promise<RadioStationHistoryEntry[]> {
      const rows = await db
        .select({
          id: radioStationHistory.id,
          roomId: radioStationHistory.roomId,
          station: radioStationHistory.station,
          playedByUsername: radioStationHistory.playedByUsername,
          playedAt: radioStationHistory.playedAt,
        })
        .from(radioStationHistory)
        .where(eq(radioStationHistory.roomId, roomId))
        .orderBy(desc(radioStationHistory.playedAt))
        .limit(Math.max(1, Math.min(100, limit)));

      return rows.map((row) => ({
        id: row.id,
        roomId: row.roomId,
        station: row.station,
        playedByUsername: row.playedByUsername ?? null,
        playedAt: row.playedAt.toISOString(),
      }));
    },
  };
}

import {
  type MediaItemSummary,
  type MediaKind,
  type MediaSender,
  type MediaSource,
  type QueueEntry,
} from "@media-share/shared";
import {
  and,
  desc,
  eq,
  inArray,
  isNull,
  lt,
  max,
  sql,
} from "drizzle-orm";
import type { AppDatabase } from "../../db/index.js";
import { buildUserAvatarUrls } from "../auth/avatars.js";
import {
  mediaItems,
  queueEntries,
  roomBans,
  roomMembers,
  rooms,
  users,
  type MediaItemRow,
  type QueueEntryRow,
} from "../../db/schema.js";
import { MediaHttpError } from "./limits.js";

export const DELETED_USER_FALLBACK: MediaSender = {
  id: "00000000-0000-0000-0000-000000000000",
  username: "deleted_user",
};

export interface RoomAccessRecord {
  id: string;
  maxClipSec: number;
  maxVoiceSec: number;
}

export interface CreateMediaAndEnqueueInput {
  roomId: string;
  userId: string;
  kind: MediaKind;
  source: MediaSource;
  sourceUrl: string | null;
  title: string;
  filePath: string;
  mimeType: string;
  sizeBytes: number;
  durationMs: number;
  expiresAt: Date;
}

export interface MediaItemWithSender {
  media: MediaItemRow;
  sender: MediaSender;
}

export interface RoomHistoryRecord {
  queueEntry: QueueEntryRow;
  media: MediaItemRow;
  sender: MediaSender;
}

export interface MediaRepository {
  getRoomById: (roomId: string) => Promise<RoomAccessRecord | null>;
  isUserBannedFromRoom: (roomId: string, userId: string) => Promise<boolean>;
  isUserMemberOfRoom: (roomId: string, userId: string) => Promise<boolean>;
  createMediaAndEnqueue: (
    input: CreateMediaAndEnqueueInput,
  ) => Promise<{ mediaItem: MediaItemRow; queueEntry: QueueEntryRow }>;
  createMediaOnly: (
    input: CreateMediaAndEnqueueInput,
  ) => Promise<{ mediaItem: MediaItemRow }>;
  enqueueExistingMedia: (input: {
    roomId: string;
    mediaItemId: string;
    submittedByUserId: string;
  }) => Promise<{ queueEntry: QueueEntryRow }>;
  getMediaItemWithSender: (
    mediaId: string,
  ) => Promise<MediaItemWithSender | null>;
  getRoomHistory: (input: {
    roomId: string;
    limit: number;
    cursor?: Date;
    now: Date;
  }) => Promise<{ rows: RoomHistoryRecord[]; hasMore: boolean }>;
  pruneExcessMediaForRoom?: (
    roomId: string,
    limit: number,
    deletedAt: Date,
  ) => Promise<Array<{ id: string; filePath: string }>>;
}

export function toMediaItemSummary(
  row: MediaItemRow,
  sender: MediaSender,
): MediaItemSummary {
  return {
    id: row.id,
    roomId: row.roomId,
    kind: row.kind,
    source: row.source,
    title: row.title,
    mimeType: row.mimeType,
    sizeBytes: row.sizeBytes,
    durationMs: row.durationMs,
    mediaUrl: `/api/media/${row.id}`,
    sender,
    createdAt: row.createdAt.toISOString(),
    expiresAt: row.expiresAt.toISOString(),
  };
}

export function toQueueEntryDto(
  queueRow: QueueEntryRow,
  mediaRow: MediaItemRow,
  sender: MediaSender,
): QueueEntry {
  return {
    id: queueRow.id,
    roomId: queueRow.roomId,
    mediaItemId: queueRow.mediaItemId,
    position: queueRow.position,
    status: queueRow.status,
    media: toMediaItemSummary(mediaRow, sender),
    createdAt: queueRow.createdAt.toISOString(),
    startedAt: queueRow.startedAt ? queueRow.startedAt.toISOString() : null,
    endedAt: queueRow.endedAt ? queueRow.endedAt.toISOString() : null,
  };
}

function buildSender(
  userId: string | null,
  username: string | null,
  avatarClosedPath?: string | null,
  avatarOpenPath?: string | null,
  avatarUpdatedAt?: Date | null,
): MediaSender {
  if (userId && username) {
    const { avatarClosedUrl, avatarOpenUrl } = buildUserAvatarUrls({
      id: userId,
      avatarClosedPath,
      avatarOpenPath,
      avatarUpdatedAt,
    });
    return { id: userId, username, avatarClosedUrl, avatarOpenUrl };
  }
  return DELETED_USER_FALLBACK;
}

export function createDrizzleMediaRepository(db: AppDatabase): MediaRepository {
  return {
    async getRoomById(roomId: string): Promise<RoomAccessRecord | null> {
      const [row] = await db
        .select({
          id: rooms.id,
          maxClipSec: rooms.maxClipSec,
          maxVoiceSec: rooms.maxVoiceSec,
        })
        .from(rooms)
        .where(eq(rooms.id, roomId))
        .limit(1);
      return row ?? null;
    },

    async isUserBannedFromRoom(
      roomId: string,
      userId: string,
    ): Promise<boolean> {
      const [row] = await db
        .select({ userId: roomBans.userId })
        .from(roomBans)
        .where(and(eq(roomBans.roomId, roomId), eq(roomBans.userId, userId)))
        .limit(1);
      return row !== undefined;
    },

    async isUserMemberOfRoom(roomId: string, userId: string): Promise<boolean> {
      const [row] = await db
        .select({ userId: roomMembers.userId })
        .from(roomMembers)
        .where(
          and(eq(roomMembers.roomId, roomId), eq(roomMembers.userId, userId)),
        )
        .limit(1);
      return row !== undefined;
    },

    async createMediaOnly(
      input: CreateMediaAndEnqueueInput,
    ): Promise<{ mediaItem: MediaItemRow }> {
      const [mediaItem] = await db
        .insert(mediaItems)
        .values({
          roomId: input.roomId,
          uploadedByUserId: input.userId,
          kind: input.kind,
          source: input.source,
          sourceUrl: input.sourceUrl,
          title: input.title,
          filePath: input.filePath,
          mimeType: input.mimeType,
          sizeBytes: input.sizeBytes,
          durationMs: input.durationMs,
          expiresAt: input.expiresAt,
        })
        .returning();

      if (!mediaItem) {
        throw new Error("Failed to insert media item");
      }

      return { mediaItem };
    },

    async createMediaAndEnqueue(
      input: CreateMediaAndEnqueueInput,
    ): Promise<{ mediaItem: MediaItemRow; queueEntry: QueueEntryRow }> {
      return db.transaction(async (tx) => {
        // Lock the room row to serialize queue position assignment and spam checks
        const [roomRow] = await tx
          .select({ id: rooms.id })
          .from(rooms)
          .where(eq(rooms.id, input.roomId))
          .for("update");

        if (!roomRow) {
          throw new MediaHttpError(404, "ROOM_NOT_FOUND", "Room not found");
        }

        const [mediaItem] = await tx
          .insert(mediaItems)
          .values({
            roomId: input.roomId,
            uploadedByUserId: input.userId,
            kind: input.kind,
            source: input.source,
            sourceUrl: input.sourceUrl,
            title: input.title,
            filePath: input.filePath,
            mimeType: input.mimeType,
            sizeBytes: input.sizeBytes,
            durationMs: input.durationMs,
            expiresAt: input.expiresAt,
          })
          .returning();

        if (!mediaItem) {
          throw new Error("Failed to insert media item");
        }

        const [posRow] = await tx
          .select({ maxPos: max(queueEntries.position) })
          .from(queueEntries)
          .where(eq(queueEntries.roomId, input.roomId));

        const nextPosition = (posRow?.maxPos ?? 0) + 1;

        const [queueEntry] = await tx
          .insert(queueEntries)
          .values({
            roomId: input.roomId,
            mediaItemId: mediaItem.id,
            submittedByUserId: input.userId,
            position: nextPosition,
            status: "queued",
          })
          .returning();

        if (!queueEntry) {
          throw new Error("Failed to insert queue entry");
        }

        return { mediaItem, queueEntry };
      });
    },

    async enqueueExistingMedia(input: {
      roomId: string;
      mediaItemId: string;
      submittedByUserId: string;
    }): Promise<{ queueEntry: QueueEntryRow }> {
      return db.transaction(async (tx) => {
        const [roomRow] = await tx
          .select({ id: rooms.id })
          .from(rooms)
          .where(eq(rooms.id, input.roomId))
          .for("update");

        if (!roomRow) {
          throw new MediaHttpError(404, "ROOM_NOT_FOUND", "Room not found");
        }

        const [posRow] = await tx
          .select({ maxPos: max(queueEntries.position) })
          .from(queueEntries)
          .where(eq(queueEntries.roomId, input.roomId));

        const nextPosition = (posRow?.maxPos ?? 0) + 1;

        const [queueEntry] = await tx
          .insert(queueEntries)
          .values({
            roomId: input.roomId,
            mediaItemId: input.mediaItemId,
            submittedByUserId: input.submittedByUserId,
            position: nextPosition,
            status: "queued",
          })
          .returning();

        if (!queueEntry) {
          throw new Error("Failed to insert queue entry");
        }

        return { queueEntry };
      });
    },

    async getMediaItemWithSender(
      mediaId: string,
    ): Promise<MediaItemWithSender | null> {
      const [row] = await db
        .select({
          media: mediaItems,
          senderId: users.id,
          senderUsername: users.username,
          senderAvatarClosedPath: users.avatarClosedPath,
          senderAvatarOpenPath: users.avatarOpenPath,
          senderAvatarUpdatedAt: users.avatarUpdatedAt,
        })
        .from(mediaItems)
        .leftJoin(users, eq(mediaItems.uploadedByUserId, users.id))
        .where(eq(mediaItems.id, mediaId))
        .limit(1);

      if (!row) {
        return null;
      }

      return {
        media: row.media,
        sender: buildSender(
          row.senderId,
          row.senderUsername,
          row.senderAvatarClosedPath,
          row.senderAvatarOpenPath,
          row.senderAvatarUpdatedAt,
        ),
      };
    },

    async getRoomHistory(input: {
      roomId: string;
      limit: number;
      cursor?: Date;
      now: Date;
    }): Promise<{ rows: RoomHistoryRecord[]; hasMore: boolean }> {
      const conditions = [
        eq(queueEntries.roomId, input.roomId),
        isNull(mediaItems.deletedAt),
      ];

      if (input.cursor) {
        conditions.push(lt(queueEntries.createdAt, input.cursor));
      }

      const rawRows = await db
        .select({
          queueEntry: queueEntries,
          media: mediaItems,
          senderId: users.id,
          senderUsername: users.username,
          senderAvatarClosedPath: users.avatarClosedPath,
          senderAvatarOpenPath: users.avatarOpenPath,
          senderAvatarUpdatedAt: users.avatarUpdatedAt,
        })
        .from(queueEntries)
        .innerJoin(mediaItems, eq(queueEntries.mediaItemId, mediaItems.id))
        .leftJoin(
          users,
          sql`COALESCE(${queueEntries.submittedByUserId}, ${mediaItems.uploadedByUserId}) = ${users.id}`,
        )
        .where(and(...conditions))
        .orderBy(desc(queueEntries.createdAt), desc(queueEntries.id))
        .limit(input.limit + 1);

      const hasMore = rawRows.length > input.limit;
      const sliced = hasMore ? rawRows.slice(0, input.limit) : rawRows;

      return {
        hasMore,
        rows: sliced.map((r) => ({
          queueEntry: r.queueEntry,
          media: r.media,
          sender: buildSender(
            r.senderId,
            r.senderUsername,
            r.senderAvatarClosedPath,
            r.senderAvatarOpenPath,
            r.senderAvatarUpdatedAt,
          ),
        })),
      };
    },

    async pruneExcessMediaForRoom(
      roomId: string,
      limit: number,
      deletedAt: Date,
    ): Promise<Array<{ id: string; filePath: string }>> {
      const [activeRows, protectedQueueRows] = await Promise.all([
        db
          .select({
            id: mediaItems.id,
            filePath: mediaItems.filePath,
            createdAt: mediaItems.createdAt,
          })
          .from(mediaItems)
          .where(
            and(eq(mediaItems.roomId, roomId), isNull(mediaItems.deletedAt)),
          )
          .orderBy(desc(mediaItems.createdAt), desc(mediaItems.id)),
        db
          .select({ mediaItemId: queueEntries.mediaItemId })
          .from(queueEntries)
          .where(
            and(
              eq(queueEntries.roomId, roomId),
              inArray(queueEntries.status, ["playing", "queued"]),
            ),
          ),
      ]);

      if (activeRows.length <= limit) {
        return [];
      }

      const protectedIds = new Set(
        protectedQueueRows.map((row) => row.mediaItemId),
      );
      const toDelete = activeRows
        .slice(limit)
        .filter((row) => !protectedIds.has(row.id));

      if (toDelete.length === 0) {
        return [];
      }

      await db
        .update(mediaItems)
        .set({ deletedAt })
        .where(
          inArray(
            mediaItems.id,
            toDelete.map((row) => row.id),
          ),
        );

      return toDelete.map((row) => ({ id: row.id, filePath: row.filePath }));
    },
  };
}

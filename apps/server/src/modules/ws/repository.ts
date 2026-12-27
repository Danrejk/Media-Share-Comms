import {
  DEFAULT_ROOM_SLUG,
  ROOM_CHAT_RETENTION_LIMIT,
} from "@media-share/shared";
import type {
  ChatAudioAttachment,
  ChatMessage,
  MediaKind,
  MediaSender,
  MediaSource,
  QueueEntryStatus,
} from "@media-share/shared";
import { and, asc, desc, eq, gt, inArray, isNull, sql } from "drizzle-orm";
import type { AppDatabase } from "../../db/index.js";
import {
  chatMessages,
  mediaItems,
  queueEntries,
  roomBans,
  roomMembers,
  rooms,
  sessions,
  users,
} from "../../db/schema.js";
import { buildUserAvatarUrls } from "../auth/avatars.js";
import type { SessionWithUserRecord } from "../auth/repository.js";
import type {
  QueueEntryOwnershipRecord,
  RoomMemberWithUserRecord,
  RoomRecord,
  TargetUserRecord,
} from "../rooms/repository.js";

const DELETED_SENDER_FALLBACK: MediaSender = {
  id: "00000000-0000-4000-8000-000000000000",
  username: "deleted_user",
};

export interface WsQueueEntryRecord {
  id: string;
  roomId: string;
  mediaItemId: string;
  position: number;
  status: QueueEntryStatus;
  createdAt: Date;
  startedAt: Date | null;
  endedAt: Date | null;
  media: {
    id: string;
    roomId: string;
    kind: MediaKind;
    source: MediaSource;
    title: string;
    mimeType: string;
    sizeBytes: number;
    durationMs: number;
    createdAt: Date;
    expiresAt: Date;
  };
  sender: MediaSender;
}

export interface WsRepository {
  findSessionWithUser(
    tokenHash: string,
    now: Date,
  ): Promise<SessionWithUserRecord | null>;
  findDefaultRoom(): Promise<RoomRecord | null>;
  findRoomById(roomId: string): Promise<RoomRecord | null>;
  isUserBanned(roomId: string, userId: string): Promise<boolean>;
  isRoomMember(roomId: string, userId: string): Promise<boolean>;
  addRoomMember(roomId: string, userId: string): Promise<void>;
  removeRoomMember(roomId: string, userId: string): Promise<void>;
  banUserFromRoom(params: {
    roomId: string;
    userId: string;
    bannedByUserId: string;
    reason: string | null;
    now: Date;
  }): Promise<void>;
  listRoomMembers(roomId: string): Promise<RoomMemberWithUserRecord[]>;
  findUserById(userId: string): Promise<TargetUserRecord | null>;
  listQueuedEntries(roomId: string): Promise<WsQueueEntryRecord[]>;
  findQueueEntryById(
    roomId: string,
    queueEntryId: string,
  ): Promise<QueueEntryOwnershipRecord | null>;
  cancelQueuedEntry(
    roomId: string,
    queueEntryId: string,
    endedAt: Date,
  ): Promise<boolean>;
  markQueueEntryPlaying(
    queueEntryId: string,
    startedAt: Date,
  ): Promise<boolean>;
  markQueueEntryPlayed(queueEntryId: string, endedAt: Date): Promise<void>;
  markQueueEntrySkipped(
    queueEntryId: string,
    roomId: string,
    endedAt: Date,
  ): Promise<boolean>;
  markRoomQueueCleared(roomId: string, endedAt: Date): Promise<void>;
  saveLiveRecording?(params: {
    id: string;
    roomId: string;
    userId: string;
    kind: "audio" | "video";
    title: string;
    filePath: string;
    mimeType: string;
    sizeBytes: number;
    durationMs: number;
    startedAt: Date;
    endedAt: Date;
    expiresAt: Date;
  }): Promise<{ mediaItemId: string; queueEntryId?: string }>;
  saveChatMessage?(params: {
    id: string;
    roomId: string;
    senderUserId: string;
    text: string;
    audio?: ChatAudioAttachment | null;
    createdAt: Date;
  }): Promise<void>;
  listRecentChatMessages?(
    roomId: string,
    limit: number,
  ): Promise<ChatMessage[]>;
  pruneExcessMediaForRoom?(
    roomId: string,
    limit: number,
    deletedAt: Date,
  ): Promise<Array<{ id: string; filePath: string }>>;
}

export function createDrizzleWsRepository(db: AppDatabase): WsRepository {
  return {
    async findSessionWithUser(
      tokenHash: string,
      now: Date,
    ): Promise<SessionWithUserRecord | null> {
      const rows = await db
        .select({
          sessionId: sessions.id,
          expiresAt: sessions.expiresAt,
          userId: users.id,
          username: users.username,
          role: users.role,
          avatarClosedPath: users.avatarClosedPath,
          avatarOpenPath: users.avatarOpenPath,
          avatarUpdatedAt: users.avatarUpdatedAt,
          createdAt: users.createdAt,
        })
        .from(sessions)
        .innerJoin(users, eq(sessions.userId, users.id))
        .where(and(eq(sessions.tokenHash, tokenHash), gt(sessions.expiresAt, now)))
        .limit(1);

      const row = rows[0];
      if (!row) {
        return null;
      }

      return {
        sessionId: row.sessionId,
        expiresAt: row.expiresAt,
        user: {
          id: row.userId,
          username: row.username,
          role: row.role,
          avatarClosedPath: row.avatarClosedPath,
          avatarOpenPath: row.avatarOpenPath,
          avatarUpdatedAt: row.avatarUpdatedAt,
          createdAt: row.createdAt,
        },
      };
    },

    async findDefaultRoom(): Promise<RoomRecord | null> {
      const defaultRows = await db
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
        .where(eq(rooms.isDefault, true))
        .limit(1);

      if (defaultRows[0]) {
        return defaultRows[0];
      }

      const fallbackRows = await db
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
        .where(eq(rooms.slug, DEFAULT_ROOM_SLUG))
        .limit(1);

      return fallbackRows[0] ?? null;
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

    async listQueuedEntries(roomId: string): Promise<WsQueueEntryRecord[]> {
      const rows = await db
        .select({
          id: queueEntries.id,
          roomId: queueEntries.roomId,
          mediaItemId: queueEntries.mediaItemId,
          position: queueEntries.position,
          status: queueEntries.status,
          createdAt: queueEntries.createdAt,
          startedAt: queueEntries.startedAt,
          endedAt: queueEntries.endedAt,
          mediaId: mediaItems.id,
          mediaRoomId: mediaItems.roomId,
          mediaKind: mediaItems.kind,
          mediaSource: mediaItems.source,
          mediaTitle: mediaItems.title,
          mediaMimeType: mediaItems.mimeType,
          mediaSizeBytes: mediaItems.sizeBytes,
          mediaDurationMs: mediaItems.durationMs,
          mediaCreatedAt: mediaItems.createdAt,
          mediaExpiresAt: mediaItems.expiresAt,
          senderId: users.id,
          senderUsername: users.username,
          senderAvatarClosedPath: users.avatarClosedPath,
          senderAvatarOpenPath: users.avatarOpenPath,
          senderAvatarUpdatedAt: users.avatarUpdatedAt,
        })
        .from(queueEntries)
        .innerJoin(mediaItems, eq(queueEntries.mediaItemId, mediaItems.id))
        .leftJoin(users, eq(queueEntries.submittedByUserId, users.id))
        .where(
          and(
            eq(queueEntries.roomId, roomId),
            eq(queueEntries.status, "queued"),
            isNull(mediaItems.deletedAt),
          ),
        )
        .orderBy(asc(queueEntries.position), asc(queueEntries.createdAt));

      return rows.map((row) => ({
        id: row.id,
        roomId: row.roomId,
        mediaItemId: row.mediaItemId,
        position: row.position,
        status: row.status,
        createdAt: row.createdAt,
        startedAt: row.startedAt,
        endedAt: row.endedAt,
        media: {
          id: row.mediaId,
          roomId: row.mediaRoomId,
          kind: row.mediaKind,
          source: row.mediaSource,
          title: row.mediaTitle,
          mimeType: row.mediaMimeType,
          sizeBytes: row.mediaSizeBytes,
          durationMs: row.mediaDurationMs,
          createdAt: row.mediaCreatedAt,
          expiresAt: row.mediaExpiresAt,
        },
        sender:
          row.senderId && row.senderUsername
            ? {
                id: row.senderId,
                username: row.senderUsername,
                ...buildUserAvatarUrls({
                  id: row.senderId,
                  avatarClosedPath: row.senderAvatarClosedPath,
                  avatarOpenPath: row.senderAvatarOpenPath,
                  avatarUpdatedAt: row.senderAvatarUpdatedAt,
                }),
              }
            : DELETED_SENDER_FALLBACK,
      }));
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

    async markQueueEntryPlaying(
      queueEntryId: string,
      startedAt: Date,
    ): Promise<boolean> {
      const updated = await db
        .update(queueEntries)
        .set({ status: "playing", startedAt })
        .where(
          and(
            eq(queueEntries.id, queueEntryId),
            eq(queueEntries.status, "queued"),
          ),
        )
        .returning({ id: queueEntries.id });
      return updated.length > 0;
    },

    async markQueueEntryPlayed(
      queueEntryId: string,
      endedAt: Date,
    ): Promise<void> {
      await db
        .update(queueEntries)
        .set({ status: "played", endedAt })
        .where(eq(queueEntries.id, queueEntryId));
    },

    async markQueueEntrySkipped(
      queueEntryId: string,
      roomId: string,
      endedAt: Date,
    ): Promise<boolean> {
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
      return updated.length > 0;
    },

    async markRoomQueueCleared(roomId: string, endedAt: Date): Promise<void> {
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

    async saveLiveRecording(params) {
      await db.insert(mediaItems).values({
        id: params.id,
        roomId: params.roomId,
        uploadedByUserId: params.userId,
        kind: params.kind,
        source: "upload",
        sourceUrl: null,
        title: params.title,
        filePath: params.filePath,
        mimeType: params.mimeType,
        sizeBytes: params.sizeBytes,
        durationMs: params.durationMs,
        createdAt: params.endedAt,
        expiresAt: params.expiresAt,
      });

      if (params.kind === "video") {
        const inserted = await db
          .insert(queueEntries)
          .values({
            roomId: params.roomId,
            mediaItemId: params.id,
            submittedByUserId: params.userId,
            position: 0,
            status: "played",
            createdAt: params.endedAt,
            startedAt: params.startedAt,
            endedAt: params.endedAt,
          })
          .returning({ id: queueEntries.id });
        const queueEntryId = inserted[0]?.id;
        return queueEntryId
          ? { mediaItemId: params.id, queueEntryId }
          : { mediaItemId: params.id };
      }

      return { mediaItemId: params.id };
    },

    async saveChatMessage(params): Promise<void> {
      await db
        .insert(chatMessages)
        .values({
          id: params.id,
          roomId: params.roomId,
          senderUserId: params.senderUserId,
          text: params.text,
          audio: params.audio ?? null,
          createdAt: params.createdAt,
        })
        .onConflictDoNothing({ target: chatMessages.id });

      await db.execute(sql`
        DELETE FROM ${chatMessages}
        WHERE ${chatMessages.roomId} = ${params.roomId}
          AND ${chatMessages.id} NOT IN (
            SELECT ${chatMessages.id}
            FROM ${chatMessages}
            WHERE ${chatMessages.roomId} = ${params.roomId}
            ORDER BY ${chatMessages.createdAt} DESC, ${chatMessages.id} DESC
            LIMIT ${ROOM_CHAT_RETENTION_LIMIT}
          )
      `);
    },

    async listRecentChatMessages(
      roomId: string,
      limit: number,
    ): Promise<ChatMessage[]> {
      const effectiveLimit = Math.max(
        1,
        Math.min(ROOM_CHAT_RETENTION_LIMIT, Math.trunc(limit)),
      );
      const rows = await db
        .select({
          id: chatMessages.id,
          roomId: chatMessages.roomId,
          text: chatMessages.text,
          audio: chatMessages.audio,
          createdAt: chatMessages.createdAt,
          senderId: users.id,
          senderUsername: users.username,
          senderAvatarClosedPath: users.avatarClosedPath,
          senderAvatarOpenPath: users.avatarOpenPath,
          senderAvatarUpdatedAt: users.avatarUpdatedAt,
        })
        .from(chatMessages)
        .leftJoin(users, eq(chatMessages.senderUserId, users.id))
        .where(eq(chatMessages.roomId, roomId))
        .orderBy(desc(chatMessages.createdAt), desc(chatMessages.id))
        .limit(effectiveLimit);

      rows.reverse();

      return rows.map((row) => ({
        id: row.id,
        roomId: row.roomId,
        sender:
          row.senderId && row.senderUsername
            ? {
                id: row.senderId,
                username: row.senderUsername,
                ...buildUserAvatarUrls({
                  id: row.senderId,
                  avatarClosedPath: row.senderAvatarClosedPath,
                  avatarOpenPath: row.senderAvatarOpenPath,
                  avatarUpdatedAt: row.senderAvatarUpdatedAt,
                }),
              }
            : DELETED_SENDER_FALLBACK,
        text: row.text,
        ...(row.audio ? { audio: row.audio } : {}),
        createdAt: row.createdAt.toISOString(),
      }));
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

      return toDelete;
    },
  };
}

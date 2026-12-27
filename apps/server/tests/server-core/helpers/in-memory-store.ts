import { randomUUID } from "node:crypto";
import {
  DEFAULT_ROOM_NAME,
  DEFAULT_ROOM_SLUG,
  MAX_VIDEO_DURATION_SEC,
  MAX_VOICE_DURATION_SEC,
  serverWsMessageSchema,
} from "@media-share/shared";
import type {
  AvatarPhase,
  MediaKind,
  MediaSource,
  QueueEntryStatus,
  ServerWsMessage,
  UserRole,
} from "@media-share/shared";
import { hashPassword } from "../../../src/modules/auth/crypto.js";
import type {
  AuthRepository,
  AuthUserRecord,
  RegisterTransactionParams,
  RegisterTransactionResult,
  SessionWithUserRecord,
} from "../../../src/modules/auth/repository.js";
import type {
  CreateRoomRecordParams,
  QueueEntryOwnershipRecord,
  RoomBanWithUserRecord,
  RoomMemberWithUserRecord,
  RoomRecord,
  RoomsRepository,
  UpdateRoomSettingsRecordParams,
} from "../../../src/modules/rooms/repository.js";
import type { WsSocketLike } from "../../../src/modules/ws/hub.js";
import type {
  WsQueueEntryRecord,
  WsRepository,
} from "../../../src/modules/ws/repository.js";

export type StoredUser = AuthUserRecord;

export interface StoredSession {
  id: string;
  userId: string;
  tokenHash: string;
  expiresAt: Date;
  createdAt: Date;
}

export interface StoredRoomMember {
  roomId: string;
  userId: string;
  joinedAt: Date;
}

export interface StoredRoomBan {
  roomId: string;
  userId: string;
  bannedByUserId: string | null;
  reason: string | null;
  createdAt: Date;
}

export interface StoredMediaItem {
  id: string;
  roomId: string;
  uploadedByUserId: string | null;
  kind: MediaKind;
  source: MediaSource;
  title: string;
  mimeType: string;
  sizeBytes: number;
  durationMs: number;
  createdAt: Date;
  expiresAt: Date;
  deletedAt: Date | null;
}

export interface StoredQueueEntry {
  id: string;
  roomId: string;
  mediaItemId: string;
  submittedByUserId: string | null;
  position: number;
  status: QueueEntryStatus;
  createdAt: Date;
  startedAt: Date | null;
  endedAt: Date | null;
}

const DELETED_SENDER_FALLBACK = {
  id: "00000000-0000-4000-8000-000000000000",
  username: "deleted_user",
};

/**
 * Relational in-memory store implementing AuthRepository, RoomsRepository,
 * and WsRepository for fast, deterministic Vitest tests without Postgres.
 */
export class InMemoryStore
  implements AuthRepository, RoomsRepository, WsRepository
{
  readonly users = new Map<string, StoredUser>();
  readonly sessions = new Map<string, StoredSession>();
  readonly rooms = new Map<string, RoomRecord>();
  readonly roomMembers = new Map<string, StoredRoomMember>();
  readonly roomBans = new Map<string, StoredRoomBan>();
  readonly mediaItems = new Map<string, StoredMediaItem>();
  readonly queueEntries = new Map<string, StoredQueueEntry>();

  serverJoinPasswordHash: string | null = null;
  serverPasswordUpdatedBy: string | null = null;
  serverPasswordUpdatedAt: Date = new Date();

  private readonly now: () => number;
  private queuePositionSeq = 1;

  constructor(now: () => number = () => Date.now()) {
    this.now = now;
  }

  async seedDefaults(options?: {
    serverPassword?: string;
    adminUser?: { username: string; password: string };
  }): Promise<{ defaultRoom: RoomRecord; adminUser: StoredUser | null }> {
    const serverPassword = options?.serverPassword ?? "join-secret-123";
    this.serverJoinPasswordHash = await hashPassword(serverPassword);

    let adminUser: StoredUser | null = null;
    if (options?.adminUser) {
      const id = randomUUID();
      adminUser = {
        id,
        username: options.adminUser.username,
        passwordHash: await hashPassword(options.adminUser.password),
        role: "admin",
        createdAt: new Date(this.now()),
      };
      this.users.set(id, adminUser);
    }

    const nowDate = new Date(this.now());
    const defaultRoom: RoomRecord = {
      id: randomUUID(),
      slug: DEFAULT_ROOM_SLUG,
      name: DEFAULT_ROOM_NAME,
      isDefault: true,
      passwordHash: null,
      ownerId: adminUser?.id ?? null,
      maxClipSec: MAX_VIDEO_DURATION_SEC,
      maxVoiceSec: MAX_VOICE_DURATION_SEC,
      fifoQueue: false,
      kind: "standard",
      radioStation: null,
      createdAt: nowDate,
      updatedAt: nowDate,
    };
    this.rooms.set(defaultRoom.id, defaultRoom);

    return { defaultRoom, adminUser };
  }

  enqueueTestMedia(params: {
    roomId: string;
    submittedByUserId: string;
    title: string;
    kind?: MediaKind;
    source?: MediaSource;
    durationMs?: number;
    position?: number;
  }): { mediaItem: StoredMediaItem; queueEntry: StoredQueueEntry } {
    const nowDate = new Date(this.now());
    const mediaItem: StoredMediaItem = {
      id: randomUUID(),
      roomId: params.roomId,
      uploadedByUserId: params.submittedByUserId,
      kind: params.kind ?? "video",
      source: params.source ?? "upload",
      title: params.title,
      mimeType: params.kind === "image" ? "image/webp" : "video/webm",
      sizeBytes: 1024 * 256,
      durationMs: params.durationMs ?? 5000,
      createdAt: nowDate,
      expiresAt: new Date(nowDate.getTime() + 24 * 60 * 60 * 1000),
      deletedAt: null,
    };
    this.mediaItems.set(mediaItem.id, mediaItem);

    const queueEntry: StoredQueueEntry = {
      id: randomUUID(),
      roomId: params.roomId,
      mediaItemId: mediaItem.id,
      submittedByUserId: params.submittedByUserId,
      position: params.position ?? this.queuePositionSeq++,
      status: "queued",
      createdAt: nowDate,
      startedAt: null,
      endedAt: null,
    };
    this.queueEntries.set(queueEntry.id, queueEntry);

    return { mediaItem, queueEntry };
  }

  private memberKey(roomId: string, userId: string): string {
    return `${roomId}:${userId}`;
  }

  // ---- AuthRepository ----

  async getServerJoinPasswordHash(): Promise<string | null> {
    return this.serverJoinPasswordHash;
  }

  async updateServerJoinPasswordHash(
    joinPasswordHash: string,
    updatedByUserId: string,
    updatedAt: Date,
  ): Promise<Date> {
    this.serverJoinPasswordHash = joinPasswordHash;
    this.serverPasswordUpdatedBy = updatedByUserId;
    this.serverPasswordUpdatedAt = updatedAt;
    return updatedAt;
  }

  async findUserByUsername(username: string): Promise<AuthUserRecord | null> {
    for (const user of this.users.values()) {
      if (user.username === username) {
        return user;
      }
    }
    return null;
  }

  async findUserById(
    userId: string,
  ): Promise<Omit<AuthUserRecord, "passwordHash"> | null> {
    const user = this.users.get(userId);
    if (!user) {
      return null;
    }
    return {
      id: user.id,
      username: user.username,
      role: user.role,
      avatarClosedPath: user.avatarClosedPath ?? null,
      avatarOpenPath: user.avatarOpenPath ?? null,
      avatarUpdatedAt: user.avatarUpdatedAt ?? null,
      createdAt: user.createdAt,
    };
  }

  async updateUsername(
    userId: string,
    username: string,
    _updatedAt: Date,
  ): Promise<Omit<AuthUserRecord, "passwordHash"> | { conflict: true } | null> {
    const user = this.users.get(userId);
    if (!user) {
      return null;
    }
    for (const existing of this.users.values()) {
      if (existing.id !== userId && existing.username === username) {
        return { conflict: true };
      }
    }
    user.username = username;
    return {
      id: user.id,
      username: user.username,
      role: user.role,
      avatarClosedPath: user.avatarClosedPath ?? null,
      avatarOpenPath: user.avatarOpenPath ?? null,
      avatarUpdatedAt: user.avatarUpdatedAt ?? null,
      createdAt: user.createdAt,
    };
  }

  async updateUserAvatarPath(
    userId: string,
    phase: AvatarPhase,
    filePath: string | null,
    updatedAt: Date,
  ): Promise<{
    user: Omit<AuthUserRecord, "passwordHash">;
    previousPath: string | null;
  } | null> {
    const user = this.users.get(userId);
    if (!user) {
      return null;
    }
    const previousPath =
      phase === "closed"
        ? (user.avatarClosedPath ?? null)
        : (user.avatarOpenPath ?? null);
    if (phase === "closed") {
      user.avatarClosedPath = filePath;
    } else {
      user.avatarOpenPath = filePath;
    }
    user.avatarUpdatedAt = updatedAt;
    return {
      user: {
        id: user.id,
        username: user.username,
        role: user.role,
        avatarClosedPath: user.avatarClosedPath ?? null,
        avatarOpenPath: user.avatarOpenPath ?? null,
        avatarUpdatedAt: user.avatarUpdatedAt ?? null,
        createdAt: user.createdAt,
      },
      previousPath,
    };
  }

  async findSessionWithUser(
    tokenHash: string,
    now: Date,
  ): Promise<SessionWithUserRecord | null> {
    for (const session of this.sessions.values()) {
      if (session.tokenHash === tokenHash && session.expiresAt > now) {
        const user = this.users.get(session.userId);
        if (!user) {
          return null;
        }
        return {
          sessionId: session.id,
          expiresAt: session.expiresAt,
          user: {
            id: user.id,
            username: user.username,
            role: user.role,
            avatarClosedPath: user.avatarClosedPath ?? null,
            avatarOpenPath: user.avatarOpenPath ?? null,
            avatarUpdatedAt: user.avatarUpdatedAt ?? null,
            createdAt: user.createdAt,
          },
        };
      }
    }
    return null;
  }

  async createSession(
    userId: string,
    tokenHash: string,
    expiresAt: Date,
  ): Promise<{ id: string }> {
    const id = randomUUID();
    this.sessions.set(id, {
      id,
      userId,
      tokenHash,
      expiresAt,
      createdAt: new Date(this.now()),
    });
    return { id };
  }

  async deleteSession(sessionId: string): Promise<void> {
    this.sessions.delete(sessionId);
  }

  async registerUserWithFirstAdminRule(
    params: RegisterTransactionParams,
  ): Promise<RegisterTransactionResult | { conflict: true }> {
    for (const existing of this.users.values()) {
      if (existing.username === params.username) {
        return { conflict: true };
      }
    }

    const hasAdmin = [...this.users.values()].some((u) => u.role === "admin");
    const role: UserRole = hasAdmin ? "user" : "admin";
    const nowDate = new Date(this.now());

    const user: StoredUser = {
      id: randomUUID(),
      username: params.username,
      passwordHash: params.passwordHash,
      role,
      createdAt: nowDate,
    };
    this.users.set(user.id, user);

    const sessionId = randomUUID();
    this.sessions.set(sessionId, {
      id: sessionId,
      userId: user.id,
      tokenHash: params.tokenHash,
      expiresAt: params.expiresAt,
      createdAt: nowDate,
    });

    const defaultRoom = await this.findDefaultRoom();
    if (defaultRoom) {
      await this.addRoomMember(defaultRoom.id, user.id);
    }

    return {
      user: {
        id: user.id,
        username: user.username,
        role: user.role,
        createdAt: user.createdAt,
      },
      sessionId,
    };
  }

  // ---- RoomsRepository & WsRepository ----

  async listRooms(): Promise<RoomRecord[]> {
    return [...this.rooms.values()].sort((a, b) => {
      if (a.isDefault !== b.isDefault) {
        return a.isDefault ? -1 : 1;
      }
      return a.createdAt.getTime() - b.createdAt.getTime();
    });
  }

  async findDefaultRoom(): Promise<RoomRecord | null> {
    for (const room of this.rooms.values()) {
      if (room.isDefault) {
        return room;
      }
    }
    for (const room of this.rooms.values()) {
      if (room.slug === DEFAULT_ROOM_SLUG) {
        return room;
      }
    }
    return null;
  }

  async findRoomById(roomId: string): Promise<RoomRecord | null> {
    return this.rooms.get(roomId) ?? null;
  }

  async findRoomBySlug(slug: string): Promise<RoomRecord | null> {
    for (const room of this.rooms.values()) {
      if (room.slug === slug) {
        return room;
      }
    }
    return null;
  }

  async createRoom(params: CreateRoomRecordParams): Promise<RoomRecord> {
    const nowDate = new Date(this.now());
    const room: RoomRecord = {
      id: randomUUID(),
      slug: params.slug,
      name: params.name,
      isDefault: false,
      passwordHash: params.passwordHash,
      ownerId: params.ownerId,
      maxClipSec: params.maxClipSec,
      maxVoiceSec: params.maxVoiceSec,
      fifoQueue: params.fifoQueue ?? false,
      kind: params.kind ?? "standard",
      radioStation: params.radioStation ?? null,
      createdAt: nowDate,
      updatedAt: nowDate,
    };
    this.rooms.set(room.id, room);
    await this.addRoomMember(room.id, params.ownerId);
    return room;
  }

  async updateRoomSettings(
    roomId: string,
    params: UpdateRoomSettingsRecordParams,
  ): Promise<RoomRecord | null> {
    const existing = this.rooms.get(roomId);
    if (!existing) {
      return null;
    }
    const updated: RoomRecord = {
      ...existing,
      name: params.name !== undefined ? params.name : existing.name,
      maxClipSec:
        params.maxClipSec !== undefined
          ? params.maxClipSec
          : existing.maxClipSec,
      maxVoiceSec:
        params.maxVoiceSec !== undefined
          ? params.maxVoiceSec
          : existing.maxVoiceSec,
      fifoQueue:
        params.fifoQueue !== undefined
          ? params.fifoQueue
          : existing.fifoQueue,
      passwordHash:
        params.passwordHash !== undefined
          ? params.passwordHash
          : existing.passwordHash,
      radioStation:
        params.radioStation !== undefined
          ? params.radioStation
          : existing.radioStation,
      updatedAt: params.updatedAt,
    };
    this.rooms.set(roomId, updated);
    return updated;
  }

  async deleteRoom(roomId: string): Promise<boolean> {
    if (!this.rooms.has(roomId)) {
      return false;
    }
    this.rooms.delete(roomId);
    this.roomMembers.delete(roomId);
    this.roomBans.delete(roomId);
    for (const [entryId, entry] of this.queueEntries.entries()) {
      if (entry.roomId === roomId) {
        this.queueEntries.delete(entryId);
      }
    }
    return true;
  }

  async isUserBanned(roomId: string, userId: string): Promise<boolean> {
    return this.roomBans.has(this.memberKey(roomId, userId));
  }

  async isRoomMember(roomId: string, userId: string): Promise<boolean> {
    return this.roomMembers.has(this.memberKey(roomId, userId));
  }

  async addRoomMember(roomId: string, userId: string): Promise<void> {
    const key = this.memberKey(roomId, userId);
    if (!this.roomMembers.has(key)) {
      this.roomMembers.set(key, {
        roomId,
        userId,
        joinedAt: new Date(this.now()),
      });
    }
  }

  async removeRoomMember(roomId: string, userId: string): Promise<void> {
    this.roomMembers.delete(this.memberKey(roomId, userId));
  }

  async listRoomMembers(roomId: string): Promise<RoomMemberWithUserRecord[]> {
    const result: RoomMemberWithUserRecord[] = [];
    for (const member of this.roomMembers.values()) {
      if (member.roomId !== roomId) {
        continue;
      }
      const user = this.users.get(member.userId);
      if (!user) {
        continue;
      }
      result.push({
        userId: user.id,
        username: user.username,
        role: user.role,
        joinedAt: member.joinedAt,
      });
    }
    return result.sort((a, b) => a.joinedAt.getTime() - b.joinedAt.getTime());
  }

  async banUserFromRoom(params: {
    roomId: string;
    userId: string;
    bannedByUserId: string;
    reason: string | null;
    now: Date;
  }): Promise<void> {
    const key = this.memberKey(params.roomId, params.userId);
    this.roomBans.set(key, {
      roomId: params.roomId,
      userId: params.userId,
      bannedByUserId: params.bannedByUserId,
      reason: params.reason,
      createdAt: params.now,
    });
    this.roomMembers.delete(key);
  }

  async listRoomBans(roomId: string): Promise<RoomBanWithUserRecord[]> {
    const result: RoomBanWithUserRecord[] = [];
    for (const ban of this.roomBans.values()) {
      if (ban.roomId !== roomId) {
        continue;
      }
      const user = this.users.get(ban.userId);
      if (!user) {
        continue;
      }
      const bannedBy = ban.bannedByUserId
        ? this.users.get(ban.bannedByUserId)
        : undefined;
      result.push({
        roomId: ban.roomId,
        userId: ban.userId,
        username: user.username,
        bannedByUserId: ban.bannedByUserId,
        bannedByUsername: bannedBy?.username ?? null,
        reason: ban.reason,
        createdAt: ban.createdAt,
      });
    }
    return result.sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
  }

  async unbanUserFromRoom(roomId: string, userId: string): Promise<boolean> {
    return this.roomBans.delete(this.memberKey(roomId, userId));
  }

  async findQueueEntryById(
    roomId: string,
    queueEntryId: string,
  ): Promise<QueueEntryOwnershipRecord | null> {
    const entry = this.queueEntries.get(queueEntryId);
    if (!entry || entry.roomId !== roomId) {
      return null;
    }
    return {
      id: entry.id,
      roomId: entry.roomId,
      submittedByUserId: entry.submittedByUserId,
      status: entry.status,
    };
  }

  async cancelQueuedEntry(
    roomId: string,
    queueEntryId: string,
    endedAt: Date,
  ): Promise<boolean> {
    const entry = this.queueEntries.get(queueEntryId);
    if (!entry || entry.roomId !== roomId || entry.status !== "queued") {
      return false;
    }
    entry.status = "skipped";
    entry.endedAt = endedAt;
    return true;
  }

  async listQueuedEntries(roomId: string): Promise<WsQueueEntryRecord[]> {
    const records: WsQueueEntryRecord[] = [];
    for (const entry of this.queueEntries.values()) {
      if (entry.roomId !== roomId || entry.status !== "queued") {
        continue;
      }
      const media = this.mediaItems.get(entry.mediaItemId);
      if (!media || media.deletedAt !== null) {
        continue;
      }
      const user = entry.submittedByUserId
        ? this.users.get(entry.submittedByUserId)
        : undefined;
      records.push({
        id: entry.id,
        roomId: entry.roomId,
        mediaItemId: entry.mediaItemId,
        position: entry.position,
        status: entry.status,
        createdAt: entry.createdAt,
        startedAt: entry.startedAt,
        endedAt: entry.endedAt,
        media: {
          id: media.id,
          roomId: media.roomId,
          kind: media.kind,
          source: media.source,
          title: media.title,
          mimeType: media.mimeType,
          sizeBytes: media.sizeBytes,
          durationMs: media.durationMs,
          createdAt: media.createdAt,
          expiresAt: media.expiresAt,
        },
        sender: user
          ? { id: user.id, username: user.username }
          : DELETED_SENDER_FALLBACK,
      });
    }

    return records.sort((a, b) => {
      if (a.position !== b.position) {
        return a.position - b.position;
      }
      return a.createdAt.getTime() - b.createdAt.getTime();
    });
  }

  async markQueueEntryPlaying(
    queueEntryId: string,
    startedAt: Date,
  ): Promise<boolean> {
    const entry = this.queueEntries.get(queueEntryId);
    if (!entry || entry.status !== "queued") {
      return false;
    }
    entry.status = "playing";
    entry.startedAt = startedAt;
    return true;
  }

  async markQueueEntryPlayed(
    queueEntryId: string,
    endedAt: Date,
  ): Promise<void> {
    const entry = this.queueEntries.get(queueEntryId);
    if (entry) {
      entry.status = "played";
      entry.endedAt = endedAt;
    }
  }

  async markQueueEntrySkipped(
    queueEntryId: string,
    roomId: string,
    endedAt: Date,
  ): Promise<boolean> {
    const entry = this.queueEntries.get(queueEntryId);
    if (
      !entry ||
      entry.roomId !== roomId ||
      (entry.status !== "playing" && entry.status !== "queued")
    ) {
      return false;
    }
    entry.status = "skipped";
    entry.endedAt = endedAt;
    return true;
  }

  async markRoomQueueCleared(roomId: string, endedAt: Date): Promise<void> {
    for (const entry of this.queueEntries.values()) {
      if (
        entry.roomId === roomId &&
        (entry.status === "playing" || entry.status === "queued")
      ) {
        entry.status = "skipped";
        entry.endedAt = endedAt;
      }
    }
  }

  async skipQueueEntryFallback(
    roomId: string,
    queueEntryId: string | undefined,
    endedAt: Date,
  ): Promise<{ skipped: boolean; found: boolean }> {
    if (queueEntryId) {
      const updated = await this.markQueueEntrySkipped(
        queueEntryId,
        roomId,
        endedAt,
      );
      return updated
        ? { skipped: true, found: true }
        : { skipped: false, found: false };
    }
    for (const entry of this.queueEntries.values()) {
      if (entry.roomId === roomId && entry.status === "playing") {
        entry.status = "skipped";
        entry.endedAt = endedAt;
        return { skipped: true, found: true };
      }
    }
    return { skipped: false, found: true };
  }

  async clearRoomQueueFallback(roomId: string, endedAt: Date): Promise<void> {
    await this.markRoomQueueCleared(roomId, endedAt);
  }
}

export class FakeWsSocket implements WsSocketLike {
  readyState = 1;
  readonly sentRaw: string[] = [];
  closed = false;
  closeCode: number | undefined;
  closeReason: string | undefined;

  private readonly messageListeners: Array<(data: unknown) => void> = [];
  private readonly closeListeners: Array<() => void> = [];
  private readonly errorListeners: Array<(err: Error) => void> = [];

  send(data: string): void {
    if (this.readyState !== 1) {
      throw new Error("Socket is not open");
    }
    this.sentRaw.push(data);
  }

  close(code?: number, reason?: string): void {
    if (this.closed) {
      return;
    }
    this.closed = true;
    this.readyState = 3;
    this.closeCode = code;
    this.closeReason = reason;
    for (const listener of [...this.closeListeners]) {
      listener();
    }
  }

  on(event: "message", listener: (data: unknown) => void): void;
  on(event: "close", listener: () => void): void;
  on(event: "error", listener: (err: Error) => void): void;
  on(
    event: "message" | "close" | "error",
    listener:
      | ((data: unknown) => void)
      | (() => void)
      | ((err: Error) => void),
  ): void {
    if (event === "message") {
      this.messageListeners.push(listener as (data: unknown) => void);
    } else if (event === "close") {
      this.closeListeners.push(listener as () => void);
    } else {
      this.errorListeners.push(listener as (err: Error) => void);
    }
  }

  receive(payload: unknown): void {
    this.receiveRaw(JSON.stringify(payload));
  }

  receiveRaw(raw: string | Buffer): void {
    for (const listener of [...this.messageListeners]) {
      listener(raw);
    }
  }

  disconnect(): void {
    this.close(1000, "Client disconnected");
  }

  messages(): ServerWsMessage[] {
    return this.sentRaw.map((raw) => serverWsMessageSchema.parse(JSON.parse(raw)));
  }

  clearMessages(): void {
    this.sentRaw.length = 0;
  }
}

export async function flushMicrotasks(ticks = 32): Promise<void> {
  for (let i = 0; i < ticks; i += 1) {
    await Promise.resolve();
  }
}

export async function waitForCondition(
  predicate: () => boolean,
  timeoutMs = 3000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) {
      throw new Error(`Timed out after ${timeoutMs}ms waiting for condition`);
    }
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 10);
    });
  }
}

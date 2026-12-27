import { randomUUID } from "node:crypto";
import { mkdir, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { archiveLiveFramesToWebm } from "./liveFrameArchiver.js";
import {
  CHAT_RATE_LIMIT_MAX_MESSAGES,
  CHAT_RATE_LIMIT_WINDOW_MS,
  CHAT_ROOM_HISTORY_LIMIT,
  MAX_FILE_SIZE_BYTES,
  MAX_VIDEO_DURATION_SEC,
  MAX_VOICE_DURATION_SEC,
  MIN_VIDEO_DURATION_SEC,
  NUDGE_COOLDOWN_MS,
  NUDGE_COOLDOWN_SEC,
  PREBUFFER_LEAD_MS,
  ROOM_ACK_COOLDOWN_MS,
  ROOM_CALL_COOLDOWN_MS,
  ROOM_INVITE_COOLDOWN_MS,
  ROOM_INVITE_TTL_MS,
  ROOM_MEDIA_RETENTION_LIMIT,
  ROOM_SUBSCRIBE_MAX_PER_WINDOW,
  ROOM_SUBSCRIBE_RATE_WINDOW_MS,
  clientWsMessageSchema,
} from "@media-share/shared";
import type {
  ActivePresenceStatus,
  ChatAudioAttachment,
  ChatMessage,
  ClientDeviceKind,
  ClientWsMessage,
  LiveStreamKind,
  LiveStreamStopReason,
  MediaSender,
  PlaybackPayload,
  PresenceStatus,
  QueueEntry,
  RoomSignalKind,
  ServerWsMessage,
  UserPublic,
  VoteSkipState,
  WsServerMediaStatus,
} from "@media-share/shared";
import type { ServerEventBus } from "../../types.js";
import { buildUserAvatarUrls } from "../auth/avatars.js";
import { hashSessionToken, verifyPassword } from "../auth/crypto.js";
import {
  canModerateRoom,
  canTargetForModeration,
} from "../rooms/permissions.js";
import { toRoomMembers, toRoomSummary } from "../rooms/service.js";
import { RadioMetadataMonitor } from "../radio/icyMetadata.js";
import type {
  BroadcastClientUpdateInput,
  BroadcastClientUpdateResult,
  CancelClipActor,
  CancelQueuedClipResult,
  ModerationActor,
  NudgeRoomResult,
  SkipClipResult,
  VoteSkipClipResult,
  WsHubCoordinator,
} from "./coordinator.js";
import type { WsQueueEntryRecord, WsRepository } from "./repository.js";
import { safeUnlinkStoredFile } from "../media/retention.js";
import { PresenceFlapGuard } from "./presenceFlapGuard.js";
import { isSemverOlder } from "./semver.js";

const WS_READY_STATE_OPEN = 1;
const DEFAULT_AUTH_TIMEOUT_MS = 15_000;
const MIN_DURATION_MS = MIN_VIDEO_DURATION_SEC * 1000;
const MAX_DURATION_MS = MAX_VIDEO_DURATION_SEC * 1000;

export function computeVoteSkipThreshold(activeNonAfkCount: number): number {
  return Math.max(1, Math.ceil(Math.max(1, activeNonAfkCount) / 2));
}

export interface WsSocketLike {
  readonly readyState: number;
  readonly bufferedAmount?: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  on(event: "message", listener: (data: unknown) => void): void;
  on(event: "close", listener: () => void): void;
  on(event: "error", listener: (err: Error) => void): void;
}

export interface WsLoggerLike {
  error(obj: unknown, msg?: string): void;
  warn(obj: unknown, msg?: string): void;
  info?(obj: unknown, msg?: string): void;
  debug(obj: unknown, msg?: string): void;
}

export interface WsHubOptions {
  repo: WsRepository;
  events: ServerEventBus;
  latestClientVersion: string;
  logger?: WsLoggerLike;
  now?: () => number;
  authTimeoutMs?: number;
  offlineGraceMs?: number;
  mediaStorageDir?: string;
  mediaRetentionHours?: number;
}

interface ClientConnection {
  id: number;
  socket: WsSocketLike;
  user: UserPublic | null;
  sessionId: string | null;
  clientVersion: string | null;
  deviceKind: ClientDeviceKind;
  roomIds: Set<string>;
  authTimer: ReturnType<typeof setTimeout> | null;
  closed: boolean;
  messageChain: Promise<void>;
}

interface ActiveRoomPlayback {
  queueEntryId: string;
  payload: PlaybackPayload;
  voteSkipVoters: Set<string>;
  startTimer: ReturnType<typeof setTimeout> | null;
  endTimer: ReturnType<typeof setTimeout> | null;
}

interface ActiveLiveStream {
  streamId: string;
  roomId: string;
  userId: string;
  conn: ClientConnection;
  kind: LiveStreamKind;
  mimeType: string;
  title?: string;
  sender: MediaSender;
  startedAtMs: number;
  maxDurationMs: number;
  chunksRelayed: number;
  recordedChunks: Buffer[];
  recordedChunkTimestampsMs: number[];
  recordedBytes: number;
  micLevels: number[];
  initChunk: { seq: number; data: string; micLevel?: number } | null;
  timeoutHandle: ReturnType<typeof setTimeout> | null;
}

const MAX_LIVE_RECORDING_BYTES = 25 * 1024 * 1024;
const MAX_LIVE_CHUNK_BUFFERED_BYTES = 2 * 1024 * 1024;
const MAX_LIVE_MIC_LEVELS = 4096;

function downsampleLiveWaveform(samples: readonly number[], bins = 32): number[] {
  if (samples.length === 0) {
    return Array.from({ length: 16 }, () => 0.25);
  }
  if (samples.length <= bins) {
    return samples.map((v) => Number(Math.max(0.08, Math.min(1, v)).toFixed(3)));
  }
  const out: number[] = [];
  const step = samples.length / bins;
  for (let i = 0; i < bins; i += 1) {
    const start = Math.floor(i * step);
    const end = Math.max(start + 1, Math.floor((i + 1) * step));
    let peak = 0;
    for (let j = start; j < end && j < samples.length; j += 1) {
      const val = samples[j] ?? 0;
      if (val > peak) {
        peak = val;
      }
    }
    out.push(Number(Math.max(0.08, Math.min(1, peak)).toFixed(3)));
  }
  return out;
}

function clampDurationMs(rawDurationMs: number): number {
  if (!Number.isFinite(rawDurationMs)) {
    return MIN_DURATION_MS;
  }
  const rounded = Math.round(rawDurationMs);
  return Math.min(MAX_DURATION_MS, Math.max(MIN_DURATION_MS, rounded));
}

function decodeWsMessageData(data: unknown): string | null {
  if (typeof data === "string") {
    return data;
  }
  if (Buffer.isBuffer(data)) {
    return data.toString("utf8");
  }
  if (Array.isArray(data)) {
    const buffers = data.filter((chunk): chunk is Buffer =>
      Buffer.isBuffer(chunk),
    );
    return Buffer.concat(buffers).toString("utf8");
  }
  if (data instanceof ArrayBuffer) {
    return Buffer.from(data).toString("utf8");
  }
  if (ArrayBuffer.isView(data)) {
    return Buffer.from(data.buffer, data.byteOffset, data.byteLength).toString(
      "utf8",
    );
  }
  return null;
}

function toQueueEntry(record: WsQueueEntryRecord): QueueEntry {
  return {
    id: record.id,
    roomId: record.roomId,
    mediaItemId: record.mediaItemId,
    position: record.position,
    status: record.status,
    media: {
      id: record.media.id,
      roomId: record.media.roomId,
      kind: record.media.kind,
      source: record.media.source,
      title: record.media.title,
      mimeType: record.media.mimeType,
      sizeBytes: record.media.sizeBytes,
      durationMs: clampDurationMs(record.media.durationMs),
      mediaUrl: `/api/media/${record.media.id}`,
      sender: record.sender,
      createdAt: record.media.createdAt.toISOString(),
      expiresAt: record.media.expiresAt.toISOString(),
    },
    createdAt: record.createdAt.toISOString(),
    startedAt: record.startedAt ? record.startedAt.toISOString() : null,
    endedAt: record.endedAt ? record.endedAt.toISOString() : null,
  };
}

export class WsHub implements WsHubCoordinator {
  private readonly repo: WsRepository;
  private readonly events: ServerEventBus;
  private latestClientVersion: string;
  private latestClientUpdateNotes: string | undefined;
  private latestClientUpdateMandatory = false;
  private readonly logger: WsLoggerLike | undefined;
  private readonly now: () => number;
  private readonly authTimeoutMs: number;
  private readonly offlineGraceMs: number;
  private readonly mediaStorageDir: string | undefined;
  private readonly mediaRetentionHours: number;
  private publishedAtIso: string;

  private nextConnId = 1;
  private shuttingDown = false;
  private readonly allConnections = new Set<ClientConnection>();
  private readonly userConnections = new Map<string, Set<ClientConnection>>();
  private readonly userPresence = new Map<string, ActivePresenceStatus>();
  private readonly pendingOfflineTimers = new Map<
    string,
    ReturnType<typeof setTimeout>
  >();
  private readonly userLastNudgeAtMs = new Map<string, number>();
  private readonly userLastSignalAtMs = new Map<string, number>();
  private readonly userLastInviteAtMs = new Map<string, number>();
  private readonly userSubscribeSendTimes = new Map<string, number[]>();
  private readonly presenceFlapGuard: PresenceFlapGuard;
  private readonly channelPresenceFlapGuard: PresenceFlapGuard;
  private readonly roomConnections = new Map<string, Set<ClientConnection>>();
  private readonly roomPlayback = new Map<
    string,
    Map<string, ActiveRoomPlayback>
  >();
  private readonly roomLocks = new Map<string, Promise<void>>();
  private readonly roomChatHistory = new Map<string, ChatMessage[]>();
  private readonly loadedChatRooms = new Set<string>();
  private readonly inFlightChatSaves = new Map<string, number>();
  private readonly userChatTimestamps = new Map<string, number[]>();
  private readonly activeLiveStreams = new Map<string, ActiveLiveStream>();
  private readonly radioMonitor: RadioMetadataMonitor;

  private readonly onMediaStatusListener: (event: WsServerMediaStatus) => void;
  private readonly onMediaEnqueuedListener: (payload: {
    roomId: string;
    queueEntryId: string;
  }) => void;
  private readonly onMediaDeletedListener: (payload: {
    mediaItemId: string;
  }) => void;

  constructor(options: WsHubOptions) {
    this.repo = options.repo;
    this.events = options.events;
    this.latestClientVersion = options.latestClientVersion;
    this.logger = options.logger;
    this.now = options.now ?? (() => Date.now());
    this.presenceFlapGuard = new PresenceFlapGuard({ now: this.now });
    this.channelPresenceFlapGuard = new PresenceFlapGuard({ now: this.now });
    this.authTimeoutMs = options.authTimeoutMs ?? DEFAULT_AUTH_TIMEOUT_MS;
    this.offlineGraceMs = Math.max(0, options.offlineGraceMs ?? 0);
    this.mediaStorageDir = options.mediaStorageDir;
    this.mediaRetentionHours = options.mediaRetentionHours ?? 24;
    this.publishedAtIso = new Date(this.now()).toISOString();
    this.radioMonitor = new RadioMetadataMonitor({
      onTrackChanged: (roomId, stationName, trackTitle) => {
        if (this.shuttingDown) {
          return;
        }
        const msg: ServerWsMessage = {
          type: "radio:now_playing",
          roomId,
          stationName,
          trackTitle,
          serverTimeMs: this.now(),
        };
        this.broadcastToRoom(roomId, msg);
      },
    });

    this.onMediaStatusListener = (event) => {
      this.handleMediaStatus(event);
    };
    this.onMediaEnqueuedListener = ({ roomId }) => {
      void this.handleMediaEnqueued(roomId).catch((err: unknown) => {
        this.logger?.error({ err, roomId }, "Failed to process media:enqueued");
      });
    };
    this.onMediaDeletedListener = ({ mediaItemId }) => {
      void this.handleMediaDeleted(mediaItemId).catch((err: unknown) => {
        this.logger?.error(
          { err, mediaItemId },
          "Failed to process media:deleted",
        );
      });
    };

    this.events.on("media:status", this.onMediaStatusListener);
    this.events.on("media:enqueued", this.onMediaEnqueuedListener);
    this.events.on("media:deleted", this.onMediaDeletedListener);
  }

  handleConnection(socket: WsSocketLike): void {
    if (this.shuttingDown) {
      socket.close(1001, "Server shutting down");
      return;
    }

    const conn: ClientConnection = {
      id: this.nextConnId++,
      socket,
      user: null,
      sessionId: null,
      clientVersion: null,
      deviceKind: "desktop",
      roomIds: new Set<string>(),
      authTimer: null,
      closed: false,
      messageChain: Promise.resolve(),
    };

    this.allConnections.add(conn);

    conn.authTimer = setTimeout(() => {
      if (!conn.user && !conn.closed) {
        this.send(conn, {
          type: "error",
          code: "AUTH_TIMEOUT",
          message: "Authentication timeout",
        });
        this.closeConnection(conn, 4001, "Authentication timeout");
      }
    }, this.authTimeoutMs);

    socket.on("message", (rawData: unknown) => {
      if (conn.closed) {
        return;
      }

      const text = decodeWsMessageData(rawData);
      if (text === null) {
        this.send(conn, {
          type: "error",
          code: "INVALID_MESSAGE",
          message: "Unsupported WebSocket frame format",
        });
        return;
      }

      let decoded: unknown;
      try {
        decoded = JSON.parse(text);
      } catch {
        this.send(conn, {
          type: "error",
          code: "INVALID_JSON",
          message: "WebSocket message must be valid JSON",
        });
        return;
      }

      const parsed = clientWsMessageSchema.safeParse(decoded);
      if (!parsed.success) {
        this.send(conn, {
          type: "error",
          code: "INVALID_MESSAGE",
          message:
            parsed.error.issues[0]?.message ?? "Invalid WebSocket message",
        });
        return;
      }

      const message = parsed.data;
      // Respond to sync:ping immediately without queueing behind DB operations
      if (message.type === "sync:ping") {
        this.send(conn, {
          type: "sync:pong",
          clientTimeMs: message.clientTimeMs,
          serverTimeMs: this.now(),
        });
        return;
      }

      conn.messageChain = conn.messageChain
        .then(() => this.handleClientMessage(conn, message))
        .catch((err: unknown) => {
          this.logger?.error(
            { err, connId: conn.id, msgType: message.type },
            "Error handling WebSocket message",
          );
          if (!conn.closed) {
            this.send(conn, {
              type: "error",
              code: "INTERNAL_ERROR",
              message: "Internal server error while processing message",
            });
          }
        });
    });

    socket.on("close", () => {
      this.cleanupConnection(conn);
    });

    socket.on("error", (err: Error) => {
      this.logger?.warn({ err, connId: conn.id }, "WebSocket socket error");
      this.cleanupConnection(conn);
    });
  }

  getRoomOnlineCount(roomId: string): number {
    const conns = this.roomConnections.get(roomId);
    if (!conns || conns.size === 0) {
      return 0;
    }
    const uniqueUsers = new Set<string>();
    for (const conn of conns) {
      if (conn.user) {
        uniqueUsers.add(conn.user.id);
      }
    }
    return uniqueUsers.size;
  }

  getRoomActiveNonAfkCount(roomId: string): number {
    const conns = this.roomConnections.get(roomId);
    if (!conns || conns.size === 0) {
      return 0;
    }
    const uniqueActiveUsers = new Set<string>();
    for (const conn of conns) {
      if (conn.user && this.getUserPresence(conn.user.id) === "online") {
        uniqueActiveUsers.add(conn.user.id);
      }
    }
    return uniqueActiveUsers.size;
  }

  getActiveRoomsCount(): number {
    let activeRooms = 0;
    for (const roomId of this.roomConnections.keys()) {
      if (this.getRoomOnlineCount(roomId) > 0) {
        activeRooms += 1;
      }
    }
    return activeRooms;
  }

  getOnlineUsersCount(): number {
    return this.userConnections.size;
  }

  private getLatestRoomPlayback(roomId: string): ActiveRoomPlayback | null {
    const roomMap = this.roomPlayback.get(roomId);
    if (!roomMap || roomMap.size === 0) {
      return null;
    }
    let latest: ActiveRoomPlayback | null = null;
    for (const active of roomMap.values()) {
      latest = active;
    }
    return latest;
  }

  private removeRoomPlayback(roomId: string, queueEntryId: string): void {
    const roomMap = this.roomPlayback.get(roomId);
    if (!roomMap) {
      return;
    }
    roomMap.delete(queueEntryId);
    if (roomMap.size === 0) {
      this.roomPlayback.delete(roomId);
    }
  }

  getRoomVoteSkipState(roomId: string): VoteSkipState | null {
    const active = this.getLatestRoomPlayback(roomId);
    if (!active || active.voteSkipVoters.size === 0) {
      return null;
    }
    return {
      roomId,
      queueEntryId: active.queueEntryId,
      votes: active.voteSkipVoters.size,
      required: computeVoteSkipThreshold(this.getRoomActiveNonAfkCount(roomId)),
      voterUserIds: [...active.voteSkipVoters],
    };
  }

  getUserPresence(userId: string): PresenceStatus {
    const conns = this.userConnections.get(userId);
    if (!conns || conns.size === 0) {
      return "offline";
    }
    return this.userPresence.get(userId) ?? "online";
  }

  getUserDevices(userId: string): ClientDeviceKind[] {
    const conns = this.userConnections.get(userId);
    if (!conns || conns.size === 0) {
      return [];
    }
    const order: ClientDeviceKind[] = ["desktop", "mobile", "web"];
    const found = new Set<ClientDeviceKind>();
    for (const conn of conns) {
      found.add(conn.deviceKind);
    }
    return order.filter((kind) => found.has(kind));
  }

  getRoomActivePlaybacks(roomId: string): PlaybackPayload[] {
    const roomMap = this.roomPlayback.get(roomId);
    if (!roomMap || roomMap.size === 0) {
      return [];
    }
    const nowMs = this.now();
    return [...roomMap.values()].map((active) => ({
      ...active.payload,
      serverTimeMs: nowMs,
    }));
  }

  getRoomNowPlaying(roomId: string): PlaybackPayload | null {
    const active = this.getLatestRoomPlayback(roomId);
    if (!active) {
      return null;
    }
    return {
      ...active.payload,
      serverTimeMs: this.now(),
    };
  }

  getRoomChatHistory(roomId: string): ChatMessage[] {
    const history = this.roomChatHistory.get(roomId);
    return history ? [...history] : [];
  }

  private maybePruneIdleRoomChat(roomId: string): void {
    if (
      !this.roomConnections.has(roomId) &&
      Boolean(this.repo.saveChatMessage && this.repo.listRecentChatMessages) &&
      (this.inFlightChatSaves.get(roomId) ?? 0) === 0
    ) {
      this.roomChatHistory.delete(roomId);
      this.loadedChatRooms.delete(roomId);
      this.radioMonitor.stopMonitoring(roomId);
    }
  }

  private appendRoomChatMessage(
    roomId: string,
    chatMessage: ChatMessage,
  ): void {
    const history = this.roomChatHistory.get(roomId) ?? [];
    history.push(chatMessage);
    if (history.length > CHAT_ROOM_HISTORY_LIMIT) {
      history.splice(0, history.length - CHAT_ROOM_HISTORY_LIMIT);
    }
    this.roomChatHistory.set(roomId, history);

    if (this.repo.saveChatMessage) {
      this.inFlightChatSaves.set(
        roomId,
        (this.inFlightChatSaves.get(roomId) ?? 0) + 1,
      );
      void this.repo
        .saveChatMessage({
          id: chatMessage.id,
          roomId: chatMessage.roomId,
          senderUserId: chatMessage.sender.id,
          text: chatMessage.text,
          audio: chatMessage.audio ?? null,
          createdAt: new Date(chatMessage.createdAt),
        })
        .catch((err: unknown) => {
          this.logger?.warn(
            { err, roomId, messageId: chatMessage.id },
            "Failed to persist chat message",
          );
        })
        .finally(() => {
          const remaining = (this.inFlightChatSaves.get(roomId) ?? 1) - 1;
          if (remaining <= 0) {
            this.inFlightChatSaves.delete(roomId);
          } else {
            this.inFlightChatSaves.set(roomId, remaining);
          }
          this.maybePruneIdleRoomChat(roomId);
        });
    }
  }

  private async loadRoomChatHistory(roomId: string): Promise<ChatMessage[]> {
    if (!this.loadedChatRooms.has(roomId) && this.repo.listRecentChatMessages) {
      try {
        const persisted = await this.repo.listRecentChatMessages(
          roomId,
          CHAT_ROOM_HISTORY_LIMIT,
        );
        if (!this.loadedChatRooms.has(roomId)) {
          const current = this.roomChatHistory.get(roomId) ?? [];
          if (current.length === 0) {
            this.roomChatHistory.set(roomId, persisted);
          } else {
            const seenIds = new Set(persisted.map((m) => m.id));
            const merged = [
              ...persisted,
              ...current.filter((m) => !seenIds.has(m.id)),
            ];
            if (merged.length > CHAT_ROOM_HISTORY_LIMIT) {
              merged.splice(0, merged.length - CHAT_ROOM_HISTORY_LIMIT);
            }
            this.roomChatHistory.set(roomId, merged);
          }
          this.loadedChatRooms.add(roomId);
        }
      } catch (err: unknown) {
        this.logger?.warn(
          { err, roomId },
          "Failed to load room chat history from database",
        );
      }
    }
    return this.getRoomChatHistory(roomId);
  }

  async skipClip(
    roomId: string,
    actor: ModerationActor,
    queueEntryId?: string,
  ): Promise<SkipClipResult> {
    return this.withRoomLock(roomId, async () => {
      const nowMs = this.now();
      const roomMap = this.roomPlayback.get(roomId);
      const active = queueEntryId
        ? roomMap?.get(queueEntryId) ?? null
        : this.getLatestRoomPlayback(roomId);

      if (active) {
        this.clearRoomPlaybackTimers(active);
        this.removeRoomPlayback(roomId, active.queueEntryId);
        await this.repo.markQueueEntrySkipped(
          active.queueEntryId,
          roomId,
          new Date(nowMs),
        );

        this.broadcastToRoom(roomId, {
          type: "playback:skip",
          roomId,
          queueEntryId: active.queueEntryId,
          skippedBy: actor,
          serverTimeMs: nowMs,
        });

        await this.advanceRoomPlaybackLocked(roomId);
        return { skipped: true, found: true };
      }

      if (queueEntryId) {
        const updated = await this.repo.markQueueEntrySkipped(
          queueEntryId,
          roomId,
          new Date(nowMs),
        );
        if (!updated) {
          return { skipped: false, found: false };
        }

        this.broadcastToRoom(roomId, {
          type: "playback:skip",
          roomId,
          queueEntryId,
          skippedBy: actor,
          serverTimeMs: nowMs,
        });

        const queue = await this.loadQueueEntries(roomId);
        this.broadcastToRoom(roomId, {
          type: "queue:state",
          roomId,
          queue,
          serverTimeMs: this.now(),
        });

        return { skipped: true, found: true };
      }

      return { skipped: false, found: true };
    });
  }

  async clearRoomQueue(roomId: string, actor: ModerationActor): Promise<void> {
    await this.withRoomLock(roomId, async () => {
      const nowMs = this.now();
      const roomMap = this.roomPlayback.get(roomId);
      if (roomMap) {
        for (const active of roomMap.values()) {
          this.clearRoomPlaybackTimers(active);
        }
        this.roomPlayback.delete(roomId);
      }

      await this.repo.markRoomQueueCleared(roomId, new Date(nowMs));

      this.broadcastToRoom(roomId, {
        type: "playback:clear",
        roomId,
        clearedBy: actor,
        serverTimeMs: nowMs,
      });

      this.broadcastToRoom(roomId, {
        type: "queue:state",
        roomId,
        queue: [],
        serverTimeMs: nowMs,
      });
    });
  }

  async cancelQueuedClip(
    roomId: string,
    actor: CancelClipActor,
    queueEntryId: string,
  ): Promise<CancelQueuedClipResult> {
    return this.withRoomLock(roomId, async () => {
      const room = await this.repo.findRoomById(roomId);
      if (!room) {
        return {
          ok: false,
          statusCode: 404,
          code: "ROOM_NOT_FOUND",
          message: "Room not found",
        };
      }

      const banned = await this.repo.isUserBanned(room.id, actor.id);
      if (banned) {
        return {
          ok: false,
          statusCode: 403,
          code: "ROOM_BANNED",
          message: "You are banned from this room",
        };
      }

      const entry = await this.repo.findQueueEntryById(roomId, queueEntryId);
      if (!entry) {
        return {
          ok: false,
          statusCode: 404,
          code: "QUEUE_ENTRY_NOT_FOUND",
          message: "Specified queue entry was not found in this room",
        };
      }

      const canModerate = canModerateRoom(actor, room);
      const isOwner = entry.submittedByUserId === actor.id;
      if (!isOwner && !canModerate) {
        return {
          ok: false,
          statusCode: 403,
          code: "FORBIDDEN",
          message: "You can only cancel your own queued clips",
        };
      }

      if (entry.status === "playing") {
        return {
          ok: false,
          statusCode: 409,
          code: "ENTRY_ALREADY_PLAYING",
          message: "Cannot cancel a clip that is already playing; use skip or vote-skip instead",
        };
      }

      if (entry.status !== "queued") {
        return {
          ok: false,
          statusCode: 404,
          code: "QUEUE_ENTRY_NOT_FOUND",
          message: "Queue entry is no longer waiting in the queue",
        };
      }

      const cancelled = await this.repo.cancelQueuedEntry(
        roomId,
        queueEntryId,
        new Date(this.now()),
      );
      if (!cancelled) {
        return {
          ok: false,
          statusCode: 409,
          code: "QUEUE_STATE_CONFLICT",
          message: "Queue entry state changed before cancellation",
        };
      }

      const queue = await this.loadQueueEntries(roomId);
      this.broadcastToRoom(roomId, {
        type: "queue:state",
        roomId,
        queue,
        serverTimeMs: this.now(),
      });

      return { ok: true };
    });
  }

  async voteSkipActiveClip(
    roomId: string,
    actor: ModerationActor,
    queueEntryId?: string,
  ): Promise<VoteSkipClipResult> {
    return this.withRoomLock(roomId, async () => {
      if (this.getUserPresence(actor.id) === "afk") {
        return {
          ok: false,
          statusCode: 403,
          code: "AFK_CANNOT_VOTE",
          message: "Users in AFK mode cannot vote to skip",
        };
      }

      const roomMap = this.roomPlayback.get(roomId);
      if (!roomMap || roomMap.size === 0) {
        return {
          ok: false,
          statusCode: 404,
          code: "NO_ACTIVE_PLAYBACK",
          message: "No clip is currently playing in this room",
        };
      }

      const active = queueEntryId
        ? roomMap.get(queueEntryId)
        : this.getLatestRoomPlayback(roomId);

      if (!active) {
        return {
          ok: false,
          statusCode: 409,
          code: "CLIP_CHANGED",
          message: "Current clip has already changed",
        };
      }

      const alreadyVoted = active.voteSkipVoters.has(actor.id);
      if (!alreadyVoted) {
        active.voteSkipVoters.add(actor.id);
      }

      const required = computeVoteSkipThreshold(
        this.getRoomActiveNonAfkCount(roomId),
      );
      const votes = active.voteSkipVoters.size;
      const nowMs = this.now();

      this.broadcastToRoom(roomId, {
        type: "playback:vote_skip_state",
        roomId,
        queueEntryId: active.queueEntryId,
        votes,
        required,
        voterUserIds: [...active.voteSkipVoters],
        serverTimeMs: nowMs,
      });

      if (votes >= required) {
        this.clearRoomPlaybackTimers(active);
        this.removeRoomPlayback(roomId, active.queueEntryId);
        await this.repo.markQueueEntrySkipped(
          active.queueEntryId,
          roomId,
          new Date(nowMs),
        );

        this.broadcastToRoom(roomId, {
          type: "playback:skip",
          roomId,
          queueEntryId: active.queueEntryId,
          skippedBy: actor,
          serverTimeMs: nowMs,
        });

        await this.advanceRoomPlaybackLocked(roomId);
        return {
          ok: true,
          queueEntryId: active.queueEntryId,
          votes,
          required,
          skipped: true,
          alreadyVoted,
        };
      }

      return {
        ok: true,
        queueEntryId: active.queueEntryId,
        votes,
        required,
        skipped: false,
        alreadyVoted,
      };
    });
  }

  nudgeRoom(roomId: string, actor: ModerationActor): NudgeRoomResult {
    const nowMs = this.now();
    const lastAt = this.userLastNudgeAtMs.get(actor.id);
    if (lastAt !== undefined && nowMs - lastAt < NUDGE_COOLDOWN_MS) {
      const remainingMs = NUDGE_COOLDOWN_MS - (nowMs - lastAt);
      return {
        ok: false,
        retryAfterSec: Math.max(1, Math.ceil(remainingMs / 1000)),
        nextAllowedAtMs: lastAt + NUDGE_COOLDOWN_MS,
      };
    }

    this.userLastNudgeAtMs.set(actor.id, nowMs);

    const conns = this.roomConnections.get(roomId);
    if (conns && conns.size > 0) {
      const encoded = JSON.stringify({
        type: "room:nudge",
        roomId,
        from: actor,
        serverTimeMs: nowMs,
      } satisfies ServerWsMessage);

      for (const conn of conns) {
        if (!conn.user || conn.user.id === actor.id) {
          continue;
        }
        if (this.getUserPresence(conn.user.id) === "afk") {
          continue;
        }
        this.sendRaw(conn, encoded);
      }
    }

    return {
      ok: true,
      cooldownSec: NUDGE_COOLDOWN_SEC,
      nextAllowedAtMs: nowMs + NUDGE_COOLDOWN_MS,
    };
  }

  async ejectUserFromRoom(
    roomId: string,
    userId: string,
    action: "kicked" | "banned",
    reason?: string,
  ): Promise<void> {
    const conns = this.userConnections.get(userId);
    if (!conns || conns.size === 0) {
      return;
    }

    const targets = [...conns].filter((conn) => conn.roomIds.has(roomId));
    if (targets.length === 0) {
      return;
    }

    this.stopLiveStreamsForUser(userId, "moderated", roomId);

    const nowMs = this.now();
    for (const conn of targets) {
      this.detachFromRoom(conn, roomId);
      this.send(conn, {
        type: "room:ejected",
        roomId,
        action,
        ...(reason ? { reason } : {}),
        serverTimeMs: nowMs,
      });
    }

    if (!this.shuttingDown) {
      void this.reconcileVoteSkipForRoom(roomId, userId).catch(() => {
        // Ignore secondary cleanup errors
      });
      void this.broadcastRoomState(roomId).catch(() => {
        // Ignore secondary room state refresh errors
      });
    }
  }

  async advanceRoomPlayback(roomId: string): Promise<void> {
    await this.withRoomLock(roomId, async () => {
      await this.advanceRoomPlaybackLocked(roomId);
    });
  }

  async handleRoomDeleted(roomId: string): Promise<void> {
    await this.withRoomLock(roomId, async () => {
      const roomMap = this.roomPlayback.get(roomId);
      if (roomMap) {
        for (const active of roomMap.values()) {
          this.clearRoomPlaybackTimers(active);
        }
        this.roomPlayback.delete(roomId);
      }

      this.roomChatHistory.delete(roomId);
      this.loadedChatRooms.delete(roomId);
      this.radioMonitor.stopMonitoring(roomId);

      const streamsToStop: string[] = [];
      for (const [id, stream] of this.activeLiveStreams.entries()) {
        if (stream.roomId === roomId) {
          streamsToStop.push(id);
        }
      }
      for (const id of streamsToStop) {
        this.stopLiveStream(id, "ended");
      }

      const roomConns = this.roomConnections.get(roomId);
      if (roomConns) {
        for (const conn of [...roomConns]) {
          this.detachFromRoom(conn, roomId);
        }
      }

      const encoded = JSON.stringify({
        type: "room:deleted",
        roomId,
        serverTimeMs: this.now(),
      } satisfies ServerWsMessage);
      for (const conns of this.userConnections.values()) {
        for (const conn of conns) {
          this.sendRaw(conn, encoded);
        }
      }
    });
  }

  onRoomRadioStationUpdated(
    roomId: string,
    stationName: string,
    streamUrl: string,
  ): void {
    const conns = this.roomConnections.get(roomId);
    if (!conns || conns.size === 0) {
      this.radioMonitor.stopMonitoring(roomId);
      return;
    }
    this.radioMonitor.ensureMonitoring(roomId, stationName, streamUrl);
  }

  async broadcastRoomState(roomId: string): Promise<void> {
    const conns = this.roomConnections.get(roomId);
    if (!conns || conns.size === 0) {
      return;
    }

    const stateMsg = await this.buildRoomStateMessage(roomId);
    if (!stateMsg) {
      return;
    }

    this.broadcastToRoom(roomId, stateMsg);
  }

  broadcastClientUpdate(
    input: BroadcastClientUpdateInput,
  ): BroadcastClientUpdateResult {
    const publishedAt = new Date(this.now()).toISOString();
    const normalizedNotes =
      input.notes !== undefined && input.notes.trim().length > 0
        ? input.notes.trim()
        : undefined;

    this.latestClientVersion = input.version;
    this.latestClientUpdateNotes = normalizedNotes;
    this.latestClientUpdateMandatory = input.mandatory;
    this.publishedAtIso = publishedAt;

    const payload: ServerWsMessage = {
      type: "client:update_available",
      version: input.version,
      notes:
        normalizedNotes ?? `Client version ${input.version} is available.`,
      mandatory: input.mandatory,
      publishedAt,
    };
    const encoded = JSON.stringify(payload);

    let notifiedClients = 0;
    for (const conn of [...this.allConnections]) {
      if (
        conn.closed ||
        !conn.user ||
        conn.socket.readyState !== WS_READY_STATE_OPEN
      ) {
        continue;
      }
      if (conn.deviceKind === "mobile") {
        continue;
      }
      if (
        conn.clientVersion !== null &&
        !isSemverOlder(conn.clientVersion, input.version)
      ) {
        continue;
      }
      this.sendRaw(conn, encoded);
      if (!conn.closed) {
        notifiedClients += 1;
      }
    }

    return {
      version: input.version,
      notifiedClients,
      publishedAt,
    };
  }

  publishChatAudioMessage(input: {
    roomId: string;
    sender: ModerationActor;
    audio: ChatAudioAttachment;
    text?: string;
  }): { ok: true; message: ChatMessage } | { ok: false; code: string; message: string } {
    const nowMs = this.now();
    const prevTimestamps = this.userChatTimestamps.get(input.sender.id) ?? [];
    const recentTimestamps = prevTimestamps.filter(
      (ts) => nowMs - ts < CHAT_RATE_LIMIT_WINDOW_MS,
    );
    if (recentTimestamps.length >= CHAT_RATE_LIMIT_MAX_MESSAGES) {
      this.userChatTimestamps.set(input.sender.id, recentTimestamps);
      return {
        ok: false,
        code: "CHAT_RATE_LIMITED",
        message:
          "Wysyłasz za szybko — odczekaj chwilę przed kolejną wiadomością.",
      };
    }

    recentTimestamps.push(nowMs);
    this.userChatTimestamps.set(input.sender.id, recentTimestamps);

    const chatMessage: ChatMessage = {
      id: randomUUID(),
      roomId: input.roomId,
      sender: {
        id: input.sender.id,
        username: input.sender.username,
        ...(input.sender.avatarClosedUrl
          ? { avatarClosedUrl: input.sender.avatarClosedUrl }
          : {}),
        ...(input.sender.avatarOpenUrl
          ? { avatarOpenUrl: input.sender.avatarOpenUrl }
          : {}),
      },
      text: (input.text ?? "").trim(),
      audio: input.audio,
      createdAt: new Date(nowMs).toISOString(),
    };

    this.appendRoomChatMessage(input.roomId, chatMessage);

    this.broadcastToRoom(input.roomId, {
      type: "chat:message",
      message: chatMessage,
      serverTimeMs: nowMs,
    });

    return { ok: true, message: chatMessage };
  }

  broadcastUserUpdated(user: UserPublic): void {
    const avatarClosedUrl = user.avatarClosedUrl ?? null;
    const avatarOpenUrl = user.avatarOpenUrl ?? null;

    // Update cached user object on all active WS connections for this user
    const userConns = this.userConnections.get(user.id);
    if (userConns) {
      for (const conn of userConns) {
        if (conn.user) {
          conn.user = {
            ...conn.user,
            username: user.username,
            avatarClosedUrl,
            avatarOpenUrl,
          };
        }
      }
    }

    // Update sender metadata in in-memory room chat history buffers
    for (const history of this.roomChatHistory.values()) {
      for (const msg of history) {
        if (msg.sender.id === user.id) {
          msg.sender = {
            ...msg.sender,
            username: user.username,
            avatarClosedUrl,
            avatarOpenUrl,
          };
        }
      }
    }

    // Broadcast user:updated to all authenticated clients
    const payload: ServerWsMessage = {
      type: "user:updated",
      userId: user.id,
      username: user.username,
      avatarClosedUrl,
      avatarOpenUrl,
      serverTimeMs: this.now(),
    };
    for (const conns of this.userConnections.values()) {
      for (const conn of conns) {
        if (!conn.closed) {
          this.send(conn, payload);
        }
      }
    }
  }

  shutdown(): void {
    if (this.shuttingDown) {
      return;
    }
    this.shuttingDown = true;

    this.events.off("media:status", this.onMediaStatusListener);
    this.events.off("media:enqueued", this.onMediaEnqueuedListener);
    this.events.off("media:deleted", this.onMediaDeletedListener);

    for (const timer of this.pendingOfflineTimers.values()) {
      clearTimeout(timer);
    }
    this.pendingOfflineTimers.clear();

    for (const roomMap of this.roomPlayback.values()) {
      for (const active of roomMap.values()) {
        this.clearRoomPlaybackTimers(active);
      }
    }
    this.roomPlayback.clear();

    for (const stream of this.activeLiveStreams.values()) {
      if (stream.timeoutHandle) {
        clearTimeout(stream.timeoutHandle);
        stream.timeoutHandle = null;
      }
    }
    this.activeLiveStreams.clear();
    this.radioMonitor.dispose();

    for (const conn of [...this.allConnections]) {
      if (conn.authTimer) {
        clearTimeout(conn.authTimer);
        conn.authTimer = null;
      }
      conn.closed = true;
      try {
        conn.socket.close(1001, "Server shutting down");
      } catch {
        // Ignore close errors during shutdown
      }
    }

    this.allConnections.clear();
    this.userConnections.clear();
    this.userPresence.clear();
    this.userLastNudgeAtMs.clear();
    this.userLastSignalAtMs.clear();
    this.userSubscribeSendTimes.clear();
    this.roomConnections.clear();
    this.roomLocks.clear();
    this.roomChatHistory.clear();
    this.loadedChatRooms.clear();
    this.inFlightChatSaves.clear();
    this.userChatTimestamps.clear();
  }

  private async handleClientMessage(
    conn: ClientConnection,
    message: ClientWsMessage,
  ): Promise<void> {
    if (conn.closed) {
      return;
    }

    if (message.type === "auth") {
      await this.handleAuth(
        conn,
        message.token,
        message.clientVersion,
        message.deviceKind,
      );
      return;
    }

    if (!conn.user) {
      this.send(conn, {
        type: "error",
        code: "UNAUTHORIZED",
        message: "Authenticate first before sending room or moderation events",
      });
      return;
    }

    switch (message.type) {
      case "room:join":
        await this.handleRoomJoin(conn, message.roomId, message.password);
        break;
      case "room:leave":
        this.handleRoomLeave(conn, message.roomId);
        break;
      case "presence:set":
        this.handleSetPresence(conn, message.status);
        break;
      case "mod:skip":
        await this.handleModSkip(conn, message.roomId, message.queueEntryId);
        break;
      case "mod:clear_queue":
        await this.handleModClearQueue(conn, message.roomId);
        break;
      case "mod:kick":
        await this.handleModKick(
          conn,
          message.roomId,
          message.targetUserId,
          message.reason,
        );
        break;
      case "mod:ban":
        await this.handleModBan(
          conn,
          message.roomId,
          message.targetUserId,
          message.reason,
        );
        break;
      case "queue:cancel":
        await this.handleQueueCancel(conn, message.roomId, message.queueEntryId);
        break;
      case "playback:vote_skip":
        await this.handleVoteSkip(conn, message.roomId, message.queueEntryId);
        break;
      case "room:nudge":
        await this.handleRoomNudge(conn, message.roomId);
        break;
      case "room:signal":
        await this.handleRoomSignal(conn, message.roomId, message.kind);
        break;
      case "room:invite":
        await this.handleRoomInvite(conn, message.fromRoomId, message.targetRoomId);
        break;
      case "chat:send":
        await this.handleChatSend(conn, message.roomId, message.text);
        break;
      case "live:start":
        await this.handleLiveStart(conn, message);
        break;
      case "live:chunk":
        this.handleLiveChunk(conn, message);
        break;
      case "live:stop":
        this.handleLiveStop(conn, message.roomId, message.streamId);
        break;
      case "sync:ping":
        this.send(conn, {
          type: "sync:pong",
          clientTimeMs: message.clientTimeMs,
          serverTimeMs: this.now(),
        });
        break;
    }
  }

  private async handleAuth(
    conn: ClientConnection,
    token: string,
    clientVersion?: string,
    deviceKind?: ClientDeviceKind,
  ): Promise<void> {
    const tokenHash = hashSessionToken(token);
    const session = await this.repo.findSessionWithUser(
      tokenHash,
      new Date(this.now()),
    );

    if (conn.closed) {
      return;
    }

    if (!session) {
      this.send(conn, {
        type: "error",
        code: "INVALID_TOKEN",
        message: "Invalid or expired session token",
      });
      this.closeConnection(conn, 4001, "Invalid token");
      return;
    }

    const defaultRoom = await this.repo.findDefaultRoom();
    if (conn.closed) {
      return;
    }
    if (!defaultRoom) {
      this.send(conn, {
        type: "error",
        code: "SERVER_NOT_INITIALIZED",
        message: "Default room is not initialized",
      });
      this.closeConnection(conn, 1011, "Default room missing");
      return;
    }

    if (conn.authTimer) {
      clearTimeout(conn.authTimer);
      conn.authTimer = null;
    }

    // If re-authenticating an already authenticated socket, detach previous registration first
    if (conn.user) {
      this.detachFromAllRooms(conn);
      const prevSet = this.userConnections.get(conn.user.id);
      prevSet?.delete(conn);
      if (prevSet && prevSet.size === 0) {
        this.userConnections.delete(conn.user.id);
        this.userPresence.delete(conn.user.id);
      }
    }

    const { avatarClosedUrl, avatarOpenUrl } = buildUserAvatarUrls({
      id: session.user.id,
      avatarClosedPath: session.user.avatarClosedPath,
      avatarOpenPath: session.user.avatarOpenPath,
      avatarUpdatedAt: session.user.avatarUpdatedAt,
    });
    const user: UserPublic = {
      id: session.user.id,
      username: session.user.username,
      role: session.user.role,
      createdAt: session.user.createdAt.toISOString(),
      avatarClosedUrl,
      avatarOpenUrl,
    };

    const existingConns = this.userConnections.get(user.id);
    const wasOffline = !existingConns || existingConns.size === 0;
    const pendingOfflineTimer = this.pendingOfflineTimers.get(user.id);
    const reconnectedWithinGrace = pendingOfflineTimer !== undefined;
    if (pendingOfflineTimer !== undefined) {
      clearTimeout(pendingOfflineTimer);
      this.pendingOfflineTimers.delete(user.id);
    }

    conn.user = user;
    conn.sessionId = session.sessionId;
    conn.clientVersion = clientVersion ?? null;
    conn.deviceKind = deviceKind ?? "desktop";

    if (existingConns) {
      existingConns.add(conn);
    } else {
      this.userConnections.set(user.id, new Set([conn]));
    }

    if (wasOffline && !reconnectedWithinGrace) {
      this.userPresence.set(user.id, "online");
    } else if (wasOffline && !this.userPresence.has(user.id)) {
      this.userPresence.set(user.id, "online");
    }

    this.send(conn, {
      type: "auth:ok",
      user,
      defaultRoomId: defaultRoom.id,
      serverTimeMs: this.now(),
    });

    if (
      conn.deviceKind !== "mobile" &&
      clientVersion !== undefined &&
      isSemverOlder(clientVersion, this.latestClientVersion)
    ) {
      this.send(conn, {
        type: "client:update_available",
        version: this.latestClientVersion,
        notes:
          this.latestClientUpdateNotes ??
          `Client version ${this.latestClientVersion} is available.`,
        mandatory: this.latestClientUpdateMandatory,
        publishedAt: this.publishedAtIso,
      });
    }

    const bannedFromDefault = await this.repo.isUserBanned(
      defaultRoom.id,
      user.id,
    );
    if (conn.closed) {
      return;
    }

    if (!bannedFromDefault) {
      await this.repo.addRoomMember(defaultRoom.id, user.id);
      if (conn.closed) {
        return;
      }
      this.attachToRoom(conn, defaultRoom.id);

      const roomState = await this.buildRoomStateMessage(defaultRoom.id);
      if (roomState && !conn.closed) {
        this.send(conn, roomState);
        this.broadcastToRoom(defaultRoom.id, roomState, conn);
        this.replayActiveLiveStreams(conn, defaultRoom.id);
      }
    }

    const notifyOnlineToast = wasOffline && !reconnectedWithinGrace;
    const audioDecision = notifyOnlineToast
      ? this.presenceFlapGuard.evaluate(user.id)
      : { muteSound: false, muteTts: false };

    const joinedRoomIds = this.getUserJoinedRoomIds(user.id);
    this.broadcastPresenceUpdate(
      {
        userId: user.id,
        username: user.username,
        status: this.getUserPresence(user.id),
        roomId: joinedRoomIds[0] ?? null,
        roomIds: joinedRoomIds,
        notifyToast: notifyOnlineToast,
        muteSound: audioDecision.muteSound,
        muteTts: audioDecision.muteTts,
      },
      notifyOnlineToast ? user.id : undefined,
    );
  }

  private async handleRoomJoin(
    conn: ClientConnection,
    roomId: string,
    password?: string,
  ): Promise<void> {
    const user = conn.user;
    if (!user) {
      return;
    }

    const room = await this.repo.findRoomById(roomId);
    if (conn.closed) {
      return;
    }
    if (!room) {
      this.send(conn, {
        type: "error",
        code: "ROOM_NOT_FOUND",
        message: "Room not found",
      });
      return;
    }

    const banned = await this.repo.isUserBanned(room.id, user.id);
    if (conn.closed) {
      return;
    }
    if (banned) {
      this.send(conn, {
        type: "error",
        code: "ROOM_BANNED",
        message: "You are banned from this room",
      });
      return;
    }

    const isAdminOrOwner = canModerateRoom(user, room);
    if (room.passwordHash !== null && !isAdminOrOwner) {
      if (password !== undefined) {
        const valid = await verifyPassword(room.passwordHash, password);
        if (conn.closed) {
          return;
        }
        if (!valid) {
          this.send(conn, {
            type: "error",
            code: "INVALID_ROOM_PASSWORD",
            message: "Invalid room password",
          });
          return;
        }
      } else {
        const alreadyMember = await this.repo.isRoomMember(room.id, user.id);
        if (conn.closed) {
          return;
        }
        if (!alreadyMember) {
          this.send(conn, {
            type: "error",
            code: "INVALID_ROOM_PASSWORD",
            message: "A valid room password is required to join this room",
          });
          return;
        }
      }
    }

    await this.repo.addRoomMember(room.id, user.id);
    if (conn.closed) {
      return;
    }

    const alreadyInRoom = [...(this.userConnections.get(user.id) ?? [])].some(
      (other) => other.roomIds.has(room.id),
    );
    this.attachToRoom(conn, room.id);

    const roomState = await this.buildRoomStateMessage(room.id);
    if (roomState && !conn.closed) {
      this.send(conn, roomState);
      this.broadcastToRoom(room.id, roomState, conn);
      this.replayActiveLiveStreams(conn, room.id);
    }

    if (!alreadyInRoom) {
      const audioDecision = this.channelPresenceFlapGuard.evaluate(
        `${room.id}:${user.id}`,
      );
      this.broadcastRoomPresence({
        roomId: room.id,
        roomName: room.name,
        userId: user.id,
        username: user.username,
        action: "joined",
        muteSound: audioDecision.muteSound,
      });
    }

    this.broadcastPresenceUpdate(
      {
        userId: user.id,
        username: user.username,
        status: this.getUserPresence(user.id),
        roomId: room.id,
        roomIds: this.getUserJoinedRoomIds(user.id),
        notifyToast: false,
      },
      user.id,
    );
  }

  private handleRoomLeave(conn: ClientConnection, roomId: string): void {
    const user = conn.user;
    if (!user || !conn.roomIds.has(roomId)) {
      return;
    }

    this.stopLiveStreamsForConnection(conn, "ended", roomId);
    this.detachFromRoom(conn, roomId);

    this.send(conn, {
      type: "room:left",
      roomId,
      serverTimeMs: this.now(),
    });

    if (!this.shuttingDown) {
      const stillInRoom = [...(this.userConnections.get(user.id) ?? [])].some(
        (other) => other.roomIds.has(roomId),
      );
      if (!stillInRoom) {
        const audioDecision = this.channelPresenceFlapGuard.evaluate(
          `${roomId}:${user.id}`,
        );
        this.broadcastRoomPresence({
          roomId,
          userId: user.id,
          username: user.username,
          action: "left",
          muteSound: audioDecision.muteSound,
        });
        void this.reconcileVoteSkipForRoom(roomId, user.id).catch(() => {
          // Ignore secondary cleanup errors
        });
        void this.broadcastRoomState(roomId).catch(() => {
          // Ignore secondary room state refresh errors
        });
      }
    }

    const remainingRoomIds = this.getUserJoinedRoomIds(user.id);
    this.broadcastPresenceUpdate(
      {
        userId: user.id,
        username: user.username,
        status: this.getUserPresence(user.id),
        roomId: remainingRoomIds[0] ?? null,
        roomIds: remainingRoomIds,
        notifyToast: false,
      },
      user.id,
    );
  }

  private handleSetPresence(
    conn: ClientConnection,
    status: ActivePresenceStatus,
  ): void {
    const user = conn.user;
    if (!user) {
      return;
    }

    this.userPresence.set(user.id, status);

    if (!this.shuttingDown) {
      for (const roomId of conn.roomIds) {
        void this.reconcileVoteSkipForRoom(
          roomId,
          status === "afk" ? user.id : undefined,
        ).catch(() => {
          // Ignore secondary cleanup errors
        });
      }
    }

    const joinedRoomIds = this.getUserJoinedRoomIds(user.id);
    this.broadcastPresenceUpdate({
      userId: user.id,
      username: user.username,
      status,
      roomId: joinedRoomIds[0] ?? null,
      roomIds: joinedRoomIds,
      notifyToast: false,
    });
  }

  private async handleModSkip(
    conn: ClientConnection,
    roomId: string,
    queueEntryId?: string,
  ): Promise<void> {
    const actor = conn.user;
    if (!actor) {
      return;
    }

    const room = await this.repo.findRoomById(roomId);
    if (!room) {
      this.send(conn, {
        type: "error",
        code: "ROOM_NOT_FOUND",
        message: "Room not found",
      });
      return;
    }

    if (!canModerateRoom(actor, room)) {
      this.send(conn, {
        type: "error",
        code: "FORBIDDEN",
        message: "Only the room owner or a server administrator can skip clips",
      });
      return;
    }

    const result = await this.skipClip(
      room.id,
      { id: actor.id, username: actor.username },
      queueEntryId,
    );
    if (!result.found) {
      this.send(conn, {
        type: "error",
        code: "QUEUE_ENTRY_NOT_FOUND",
        message: "Specified queue entry was not found in this room",
      });
    }
  }

  private async handleModClearQueue(
    conn: ClientConnection,
    roomId: string,
  ): Promise<void> {
    const actor = conn.user;
    if (!actor) {
      return;
    }

    const room = await this.repo.findRoomById(roomId);
    if (!room) {
      this.send(conn, {
        type: "error",
        code: "ROOM_NOT_FOUND",
        message: "Room not found",
      });
      return;
    }

    if (!canModerateRoom(actor, room)) {
      this.send(conn, {
        type: "error",
        code: "FORBIDDEN",
        message:
          "Only the room owner or a server administrator can clear the queue",
      });
      return;
    }

    await this.clearRoomQueue(room.id, {
      id: actor.id,
      username: actor.username,
    });
  }

  private async handleModKick(
    conn: ClientConnection,
    roomId: string,
    targetUserId: string,
    reason?: string,
  ): Promise<void> {
    const actor = conn.user;
    if (!actor) {
      return;
    }

    const room = await this.repo.findRoomById(roomId);
    if (!room) {
      this.send(conn, {
        type: "error",
        code: "ROOM_NOT_FOUND",
        message: "Room not found",
      });
      return;
    }

    if (!canModerateRoom(actor, room)) {
      this.send(conn, {
        type: "error",
        code: "FORBIDDEN",
        message: "Only the room owner or a server administrator can kick users",
      });
      return;
    }

    const target = await this.repo.findUserById(targetUserId);
    if (!target) {
      this.send(conn, {
        type: "error",
        code: "USER_NOT_FOUND",
        message: "Target user not found",
      });
      return;
    }

    const check = canTargetForModeration(actor, target, room);
    if (!check.allowed) {
      this.send(conn, {
        type: "error",
        code: check.code,
        message: check.message,
      });
      return;
    }

    await this.repo.removeRoomMember(room.id, target.id);
    await this.ejectUserFromRoom(room.id, target.id, "kicked", reason);
  }

  private async handleModBan(
    conn: ClientConnection,
    roomId: string,
    targetUserId: string,
    reason?: string,
  ): Promise<void> {
    const actor = conn.user;
    if (!actor) {
      return;
    }

    const room = await this.repo.findRoomById(roomId);
    if (!room) {
      this.send(conn, {
        type: "error",
        code: "ROOM_NOT_FOUND",
        message: "Room not found",
      });
      return;
    }

    if (!canModerateRoom(actor, room)) {
      this.send(conn, {
        type: "error",
        code: "FORBIDDEN",
        message: "Only the room owner or a server administrator can ban users",
      });
      return;
    }

    const target = await this.repo.findUserById(targetUserId);
    if (!target) {
      this.send(conn, {
        type: "error",
        code: "USER_NOT_FOUND",
        message: "Target user not found",
      });
      return;
    }

    const check = canTargetForModeration(actor, target, room);
    if (!check.allowed) {
      this.send(conn, {
        type: "error",
        code: check.code,
        message: check.message,
      });
      return;
    }

    await this.repo.banUserFromRoom({
      roomId: room.id,
      userId: target.id,
      bannedByUserId: actor.id,
      reason: reason ?? null,
      now: new Date(this.now()),
    });
    await this.ejectUserFromRoom(room.id, target.id, "banned", reason);
  }

  private async handleQueueCancel(
    conn: ClientConnection,
    roomId: string,
    queueEntryId: string,
  ): Promise<void> {
    const actor = conn.user;
    if (!actor) {
      return;
    }
    const result = await this.cancelQueuedClip(roomId, actor, queueEntryId);
    if (!result.ok) {
      this.send(conn, {
        type: "error",
        code: result.code,
        message: result.message,
      });
    }
  }

  private async handleVoteSkip(
    conn: ClientConnection,
    roomId: string,
    queueEntryId?: string,
  ): Promise<void> {
    const actor = conn.user;
    if (!actor) {
      return;
    }
    if (!conn.roomIds.has(roomId)) {
      this.send(conn, {
        type: "error",
        code: "NOT_IN_ROOM",
        message: "Join the room before voting to skip",
      });
      return;
    }

    const result = await this.voteSkipActiveClip(
      roomId,
      { id: actor.id, username: actor.username },
      queueEntryId,
    );
    if (!result.ok) {
      this.send(conn, {
        type: "error",
        code: result.code,
        message: result.message,
      });
    }
  }

  private async handleRoomNudge(
    conn: ClientConnection,
    roomId: string,
  ): Promise<void> {
    const actor = conn.user;
    if (!actor) {
      return;
    }
    if (!conn.roomIds.has(roomId)) {
      this.send(conn, {
        type: "error",
        code: "NOT_IN_ROOM",
        message: "Join the room before sending a nudge",
      });
      return;
    }

    const banned = await this.repo.isUserBanned(roomId, actor.id);
    if (banned) {
      this.send(conn, {
        type: "error",
        code: "ROOM_BANNED",
        message: "You are banned from this room",
      });
      return;
    }

    const result = this.nudgeRoom(roomId, {
      id: actor.id,
      username: actor.username,
    });
    if (!result.ok) {
      this.send(conn, {
        type: "error",
        code: "NUDGE_COOLDOWN",
        message: `Odczekaj ${result.retryAfterSec}s przed kolejnym szturchnięciem.`,
      });
    }
  }

  private async handleRoomSignal(
    conn: ClientConnection,
    roomId: string,
    kind: RoomSignalKind,
  ): Promise<void> {
    const actor = conn.user;
    if (!actor) {
      return;
    }
    if (!conn.roomIds.has(roomId)) {
      this.send(conn, {
        type: "error",
        code: "NOT_IN_ROOM",
        message: "Join the room before sending a signal",
      });
      return;
    }

    const banned = await this.repo.isUserBanned(roomId, actor.id);
    if (banned) {
      this.send(conn, {
        type: "error",
        code: "ROOM_BANNED",
        message: "You are banned from this room",
      });
      return;
    }

    const nowMs = this.now();
    if (kind === "subscribe") {
      const recent = (this.userSubscribeSendTimes.get(actor.id) ?? []).filter(
        (ts) => nowMs - ts >= 0 && nowMs - ts < ROOM_SUBSCRIBE_RATE_WINDOW_MS,
      );
      if (recent.length >= ROOM_SUBSCRIBE_MAX_PER_WINDOW) {
        const oldest = recent[0] ?? nowMs;
        const retryAfterSec = Math.max(
          1,
          Math.ceil((oldest + ROOM_SUBSCRIBE_RATE_WINDOW_MS - nowMs) / 1000),
        );
        this.userSubscribeSendTimes.set(actor.id, recent);
        this.send(conn, {
          type: "error",
          code: "SIGNAL_COOLDOWN",
          message: `Odczekaj ${retryAfterSec}s przed kolejnym SUBSCRIBE (maks. ${ROOM_SUBSCRIBE_MAX_PER_WINDOW} na minutę).`,
        });
        return;
      }
      recent.push(nowMs);
      this.userSubscribeSendTimes.set(actor.id, recent);
    } else {
      const isAck = kind === "ack";
      const cooldownMs = isAck ? ROOM_ACK_COOLDOWN_MS : ROOM_CALL_COOLDOWN_MS;
      const cooldownKey = `${actor.id}:${isAck ? "ack" : "call"}`;
      const lastAt = this.userLastSignalAtMs.get(cooldownKey);
      if (lastAt !== undefined && nowMs - lastAt < cooldownMs) {
        const retryAfterSec = Math.max(1, Math.ceil((cooldownMs - (nowMs - lastAt)) / 1000));
        this.send(conn, {
          type: "error",
          code: "SIGNAL_COOLDOWN",
          message: `Odczekaj ${retryAfterSec}s przed kolejnym sygnałem.`,
        });
        return;
      }
      this.userLastSignalAtMs.set(cooldownKey, nowMs);
    }

    const conns = this.roomConnections.get(roomId);
    if (conns && conns.size > 0) {
      const encoded = JSON.stringify({
        type: "room:signal",
        roomId,
        kind,
        from: {
          id: actor.id,
          username: actor.username,
          ...(actor.avatarClosedUrl ? { avatarClosedUrl: actor.avatarClosedUrl } : {}),
          ...(actor.avatarOpenUrl ? { avatarOpenUrl: actor.avatarOpenUrl } : {}),
        },
        serverTimeMs: nowMs,
      } satisfies ServerWsMessage);
      for (const peer of conns) {
        if (!peer.user || peer.user.id === actor.id) {
          continue;
        }
        if (this.getUserPresence(peer.user.id) === "afk") {
          continue;
        }
        this.sendRaw(peer, encoded);
      }
    }
  }

  private async handleRoomInvite(
    conn: ClientConnection,
    fromRoomId: string,
    targetRoomId: string,
  ): Promise<void> {
    const actor = conn.user;
    if (!actor) {
      return;
    }
    if (!conn.roomIds.has(fromRoomId)) {
      this.send(conn, {
        type: "error",
        code: "NOT_IN_ROOM",
        message: "Dołącz do kanału przed wysłaniem zaproszenia.",
      });
      return;
    }
    if (fromRoomId === targetRoomId) {
      this.send(conn, {
        type: "error",
        code: "INVITE_SAME_ROOM",
        message: "Nie można wysłać zaproszenia na kanał, na którym już jesteś.",
      });
      return;
    }

    const [fromRoom, targetRoom] = await Promise.all([
      this.repo.findRoomById(fromRoomId),
      this.repo.findRoomById(targetRoomId),
    ]);
    if (!fromRoom) {
      this.send(conn, {
        type: "error",
        code: "ROOM_NOT_FOUND",
        message: "Obecny kanał nie istnieje.",
      });
      return;
    }
    if (!targetRoom) {
      this.send(conn, {
        type: "error",
        code: "ROOM_NOT_FOUND",
        message: "Docelowy kanał nie istnieje.",
      });
      return;
    }

    const [bannedInFrom, bannedInTarget] = await Promise.all([
      this.repo.isUserBanned(fromRoomId, actor.id),
      this.repo.isUserBanned(targetRoomId, actor.id),
    ]);
    if (bannedInFrom || bannedInTarget) {
      this.send(conn, {
        type: "error",
        code: "ROOM_BANNED",
        message: "Nie możesz zapraszać z powodu bana na kanale.",
      });
      return;
    }

    const nowMs = this.now();
    const lastInviteAt = this.userLastInviteAtMs.get(actor.id);
    if (
      lastInviteAt !== undefined &&
      nowMs - lastInviteAt < ROOM_INVITE_COOLDOWN_MS
    ) {
      const retryAfterSec = Math.max(
        1,
        Math.ceil((ROOM_INVITE_COOLDOWN_MS - (nowMs - lastInviteAt)) / 1000),
      );
      this.send(conn, {
        type: "error",
        code: "INVITE_COOLDOWN",
        message: `Odczekaj ${retryAfterSec}s przed wysłaniem kolejnego zaproszenia.`,
      });
      return;
    }
    this.userLastInviteAtMs.set(actor.id, nowMs);

    const targetSummary = toRoomSummary(
      targetRoom,
      this.getRoomOnlineCount(targetRoom.id),
    );
    const isTargetRadio =
      targetRoom.kind === "radio" && targetRoom.radioStation !== null;
    const radioNowPlaying = isTargetRadio
      ? this.radioMonitor.getNowPlaying(targetRoom.id)
      : null;

    const conns = this.roomConnections.get(fromRoomId);
    if (!conns || conns.size === 0) {
      return;
    }

    const encoded = JSON.stringify({
      type: "room:invite",
      inviteId: randomUUID(),
      fromRoomId: fromRoom.id,
      fromRoomName: fromRoom.name,
      from: {
        id: actor.id,
        username: actor.username,
        ...(actor.avatarClosedUrl
          ? { avatarClosedUrl: actor.avatarClosedUrl }
          : {}),
        ...(actor.avatarOpenUrl ? { avatarOpenUrl: actor.avatarOpenUrl } : {}),
      },
      targetRoom: targetSummary,
      ...(isTargetRadio ? { radioNowPlaying } : {}),
      ttlMs: ROOM_INVITE_TTL_MS,
      serverTimeMs: nowMs,
    } satisfies ServerWsMessage);

    for (const peer of conns) {
      if (!peer.user || peer.user.id === actor.id) {
        continue;
      }
      if (this.getUserPresence(peer.user.id) === "afk") {
        continue;
      }
      this.sendRaw(peer, encoded);
    }
  }

  private async handleChatSend(
    conn: ClientConnection,
    roomId: string,
    text: string,
  ): Promise<void> {
    const actor = conn.user;
    if (!actor) {
      return;
    }
    if (!conn.roomIds.has(roomId)) {
      this.send(conn, {
        type: "error",
        code: "NOT_IN_ROOM",
        message: "Join the room before sending chat messages",
      });
      return;
    }

    const banned = await this.repo.isUserBanned(roomId, actor.id);
    if (conn.closed) {
      return;
    }
    if (!conn.roomIds.has(roomId)) {
      this.send(conn, {
        type: "error",
        code: "NOT_IN_ROOM",
        message: "Join the room before sending chat messages",
      });
      return;
    }
    if (banned) {
      this.send(conn, {
        type: "error",
        code: "ROOM_BANNED",
        message: "You are banned from this room",
      });
      return;
    }

    const nowMs = this.now();
    const prevTimestamps = this.userChatTimestamps.get(actor.id) ?? [];
    const recentTimestamps = prevTimestamps.filter(
      (ts) => nowMs - ts < CHAT_RATE_LIMIT_WINDOW_MS,
    );
    if (recentTimestamps.length >= CHAT_RATE_LIMIT_MAX_MESSAGES) {
      this.userChatTimestamps.set(actor.id, recentTimestamps);
      this.send(conn, {
        type: "error",
        code: "CHAT_RATE_LIMITED",
        message:
          "Piszesz za szybko — odczekaj chwilę przed kolejną wiadomością.",
      });
      return;
    }

    recentTimestamps.push(nowMs);
    this.userChatTimestamps.set(actor.id, recentTimestamps);

    const chatMessage: ChatMessage = {
      id: randomUUID(),
      roomId,
      sender: {
        id: actor.id,
        username: actor.username,
        ...(actor.avatarClosedUrl
          ? { avatarClosedUrl: actor.avatarClosedUrl }
          : {}),
        ...(actor.avatarOpenUrl ? { avatarOpenUrl: actor.avatarOpenUrl } : {}),
      },
      text: text.trim(),
      createdAt: new Date(nowMs).toISOString(),
    };

    this.appendRoomChatMessage(roomId, chatMessage);

    this.broadcastToRoom(roomId, {
      type: "chat:message",
      message: chatMessage,
      serverTimeMs: nowMs,
    });
  }

  private async reconcileVoteSkipForRoom(
    roomId: string,
    inactiveUserId?: string,
  ): Promise<void> {
    await this.withRoomLock(roomId, async () => {
      if (this.shuttingDown) {
        return;
      }
      const roomMap = this.roomPlayback.get(roomId);
      if (!roomMap || roomMap.size === 0) {
        return;
      }

      const required = computeVoteSkipThreshold(
        this.getRoomActiveNonAfkCount(roomId),
      );
      const nowMs = this.now();

      for (const active of [...roomMap.values()]) {
        if (active.voteSkipVoters.size === 0) {
          continue;
        }
        if (inactiveUserId) {
          active.voteSkipVoters.delete(inactiveUserId);
        }

        const votes = active.voteSkipVoters.size;

        if (votes >= required && votes > 0) {
          const lastVoterId = [...active.voteSkipVoters].pop();
          const lastVoter = lastVoterId
            ? await this.repo.findUserById(lastVoterId)
            : null;
          const actor: ModerationActor = {
            id: lastVoter?.id ?? active.payload.sender.id,
            username: lastVoter?.username ?? active.payload.sender.username,
          };

          this.clearRoomPlaybackTimers(active);
          this.removeRoomPlayback(roomId, active.queueEntryId);
          await this.repo.markQueueEntrySkipped(
            active.queueEntryId,
            roomId,
            new Date(nowMs),
          );

          this.broadcastToRoom(roomId, {
            type: "playback:skip",
            roomId,
            queueEntryId: active.queueEntryId,
            skippedBy: actor,
            serverTimeMs: nowMs,
          });
          continue;
        }

        this.broadcastToRoom(roomId, {
          type: "playback:vote_skip_state",
          roomId,
          queueEntryId: active.queueEntryId,
          votes,
          required,
          voterUserIds: [...active.voteSkipVoters],
          serverTimeMs: nowMs,
        });
      }
    });
  }

  private handleMediaStatus(event: WsServerMediaStatus): void {
    const recipients = new Set<ClientConnection>();

    const roomConns = this.roomConnections.get(event.roomId);
    if (roomConns) {
      for (const conn of roomConns) {
        recipients.add(conn);
      }
    }

    const submitterConns = this.userConnections.get(event.submittedByUserId);
    if (submitterConns) {
      for (const conn of submitterConns) {
        recipients.add(conn);
      }
    }

    const encoded = JSON.stringify(event);
    for (const conn of recipients) {
      this.sendRaw(conn, encoded);
    }
  }

  private async handleMediaEnqueued(roomId: string): Promise<void> {
    await this.withRoomLock(roomId, async () => {
      if (this.shuttingDown) {
        return;
      }
      await this.advanceRoomPlaybackLocked(roomId);
    });
  }

  private async handleMediaDeleted(mediaItemId: string): Promise<void> {
    const affected: Array<{ roomId: string; queueEntryId: string }> = [];
    for (const [roomId, roomMap] of this.roomPlayback.entries()) {
      for (const active of roomMap.values()) {
        if (active.payload.clipId === mediaItemId) {
          affected.push({ roomId, queueEntryId: active.queueEntryId });
        }
      }
    }

    for (const { roomId, queueEntryId } of affected) {
      await this.withRoomLock(roomId, async () => {
        const roomMap = this.roomPlayback.get(roomId);
        const active = roomMap?.get(queueEntryId);
        if (!active || active.payload.clipId !== mediaItemId) {
          return;
        }
        this.clearRoomPlaybackTimers(active);
        this.removeRoomPlayback(roomId, queueEntryId);
        await this.repo.markQueueEntrySkipped(
          active.queueEntryId,
          roomId,
          new Date(this.now()),
        );
        await this.advanceRoomPlaybackLocked(roomId);
      });
    }
  }

  private async advanceRoomPlaybackLocked(roomId: string): Promise<void> {
    if (this.shuttingDown) {
      return;
    }

    const room = await this.repo.findRoomById(roomId);
    const fifoMode = room?.fifoQueue ?? false;

    const queuedRecords = await this.repo.listQueuedEntries(roomId);
    let roomMap = this.roomPlayback.get(roomId);

    // Per-room FIFO mode: allow only one active clip at a time in this room.
    // Other rooms remain completely independent.
    if (fifoMode && roomMap && roomMap.size > 0) {
      this.broadcastToRoom(roomId, {
        type: "queue:state",
        roomId,
        queue: queuedRecords.map(toQueueEntry),
        serverTimeMs: this.now(),
      });
      return;
    }

    if (queuedRecords.length === 0) {
      this.broadcastToRoom(roomId, {
        type: "queue:state",
        roomId,
        queue: [],
        serverTimeMs: this.now(),
      });
      return;
    }

    if (!roomMap) {
      roomMap = new Map<string, ActiveRoomPlayback>();
      this.roomPlayback.set(roomId, roomMap);
    }

    const candidates = fifoMode ? queuedRecords.slice(0, 1) : queuedRecords;
    const preparedPayloads: PlaybackPayload[] = [];
    const remainingRecords: WsQueueEntryRecord[] = fifoMode
      ? queuedRecords.slice(1)
      : [];

    for (const record of candidates) {
      const startedAtMs = this.now();
      const marked = await this.repo.markQueueEntryPlaying(
        record.id,
        new Date(startedAtMs),
      );
      if (!marked) {
        remainingRecords.unshift(record);
        continue;
      }

      const startAtMs = startedAtMs + PREBUFFER_LEAD_MS;
      const durationMs = clampDurationMs(record.media.durationMs);

      const payload: PlaybackPayload = {
        roomId,
        queueEntryId: record.id,
        clipId: record.media.id,
        mediaUrl: `/api/media/${record.media.id}`,
        mediaType: record.media.kind,
        mediaSource: record.media.source,
        title: record.media.title,
        durationMs,
        sender: record.sender,
        serverTimeMs: startedAtMs,
        startAtMs,
      };

      const activeState: ActiveRoomPlayback = {
        queueEntryId: record.id,
        payload,
        voteSkipVoters: new Set<string>(),
        startTimer: null,
        endTimer: null,
      };

      activeState.startTimer = setTimeout(() => {
        const currentMap = this.roomPlayback.get(roomId);
        const current = currentMap?.get(record.id);
        if (this.shuttingDown || !current) {
          return;
        }
        current.startTimer = null;
        const startPayload: PlaybackPayload = {
          ...current.payload,
          serverTimeMs: this.now(),
        };
        current.payload = startPayload;
        this.broadcastToRoom(roomId, {
          type: "playback:start",
          ...startPayload,
        });
      }, PREBUFFER_LEAD_MS);

      activeState.endTimer = setTimeout(() => {
        void this.finishClipAndAdvance(roomId, record.id).catch(
          (err: unknown) => {
            this.logger?.error(
              { err, roomId, queueEntryId: record.id },
              "Failed to finish clip",
            );
          },
        );
      }, PREBUFFER_LEAD_MS + durationMs);

      roomMap.set(record.id, activeState);
      preparedPayloads.push(payload);
    }

    if (roomMap.size === 0) {
      this.roomPlayback.delete(roomId);
    }

    this.broadcastToRoom(roomId, {
      type: "queue:state",
      roomId,
      queue: remainingRecords.map(toQueueEntry),
      serverTimeMs: this.now(),
    });

    for (const payload of preparedPayloads) {
      this.broadcastToRoom(roomId, {
        type: "playback:prepare",
        ...payload,
      });
    }
  }

  private async finishClipAndAdvance(
    roomId: string,
    queueEntryId: string,
  ): Promise<void> {
    await this.withRoomLock(roomId, async () => {
      if (this.shuttingDown) {
        return;
      }

      const roomMap = this.roomPlayback.get(roomId);
      const active = roomMap?.get(queueEntryId);
      if (!active) {
        return;
      }

      this.clearRoomPlaybackTimers(active);
      this.removeRoomPlayback(roomId, queueEntryId);

      await this.repo.markQueueEntryPlayed(
        queueEntryId,
        new Date(this.now()),
      );

      await this.advanceRoomPlaybackLocked(roomId);
    });
  }

  private async buildRoomStateMessage(
    roomId: string,
  ): Promise<Extract<ServerWsMessage, { type: "room:state" }> | null> {
    const room = await this.repo.findRoomById(roomId);
    if (!room) {
      return null;
    }

    const [memberRows, queue, chatMessages] = await Promise.all([
      this.repo.listRoomMembers(room.id),
      this.loadQueueEntries(room.id),
      this.loadRoomChatHistory(room.id),
    ]);

    const isRadioRoom = room.kind === "radio" && room.radioStation !== null;
    if (isRadioRoom && room.radioStation) {
      const hasListeners = (this.roomConnections.get(room.id)?.size ?? 0) > 0;
      if (hasListeners) {
        this.radioMonitor.ensureMonitoring(
          room.id,
          room.radioStation.name,
          room.radioStation.streamUrl,
        );
      } else {
        this.radioMonitor.stopMonitoring(room.id);
      }
    }

    return {
      type: "room:state",
      room: toRoomSummary(room, this.getRoomOnlineCount(room.id)),
      members: toRoomMembers(
        memberRows,
        room.ownerId,
        (userId) =>
          this.isUserInRoom(room.id, userId)
            ? this.getUserPresence(userId)
            : "offline",
        (userId) =>
          this.isUserInRoom(room.id, userId) ? this.getUserDevices(userId) : [],
      ),
      queue,
      nowPlaying: this.getRoomNowPlaying(room.id),
      activePlaybacks: this.getRoomActivePlaybacks(room.id),
      voteSkip: this.getRoomVoteSkipState(room.id),
      chatMessages,
      ...(isRadioRoom
        ? { radioNowPlaying: this.radioMonitor.getNowPlaying(room.id) }
        : {}),
      serverTimeMs: this.now(),
    };
  }

  isUserInRoom(roomId: string, userId: string): boolean {
    const conns = this.roomConnections.get(roomId);
    if (!conns || conns.size === 0) {
      return false;
    }
    for (const conn of conns) {
      if (conn.user?.id === userId) {
        return true;
      }
    }
    return false;
  }

  private async loadQueueEntries(roomId: string): Promise<QueueEntry[]> {
    const records = await this.repo.listQueuedEntries(roomId);
    return records.map(toQueueEntry);
  }

  private getUserJoinedRoomIds(userId: string): string[] {
    const conns = this.userConnections.get(userId);
    if (!conns || conns.size === 0) {
      return [];
    }
    const ids = new Set<string>();
    for (const conn of conns) {
      for (const roomId of conn.roomIds) {
        ids.add(roomId);
      }
    }
    return [...ids];
  }

  private attachToRoom(conn: ClientConnection, roomId: string): void {
    if (conn.roomIds.has(roomId)) {
      return;
    }
    let roomSet = this.roomConnections.get(roomId);
    if (!roomSet) {
      roomSet = new Set();
      this.roomConnections.set(roomId, roomSet);
    }
    roomSet.add(conn);
    conn.roomIds.add(roomId);
  }

  private pruneTimestampArrayMap(
    map: Map<string, number[]>,
    key: string,
    windowMs: number,
    nowMs: number,
    requireNonNegative: boolean,
  ): void {
    const timestamps = map.get(key);
    if (!timestamps) {
      return;
    }
    const active = timestamps.filter((ts) => {
      const elapsed = nowMs - ts;
      return (!requireNonNegative || elapsed >= 0) && elapsed < windowMs;
    });
    if (active.length === 0) {
      map.delete(key);
    } else if (active.length < timestamps.length) {
      map.set(key, active);
    }
  }

  private pruneRateLimitStateForUser(userId: string): void {
    const nowMs = this.now();
    this.pruneTimestampArrayMap(
      this.userChatTimestamps,
      userId,
      CHAT_RATE_LIMIT_WINDOW_MS,
      nowMs,
      false,
    );
    this.pruneTimestampArrayMap(
      this.userSubscribeSendTimes,
      userId,
      ROOM_SUBSCRIBE_RATE_WINDOW_MS,
      nowMs,
      true,
    );

    const lastNudge = this.userLastNudgeAtMs.get(userId);
    if (lastNudge !== undefined && nowMs - lastNudge >= NUDGE_COOLDOWN_MS) {
      this.userLastNudgeAtMs.delete(userId);
    }

    const ackKey = `${userId}:ack`;
    const lastAck = this.userLastSignalAtMs.get(ackKey);
    if (lastAck !== undefined && nowMs - lastAck >= ROOM_ACK_COOLDOWN_MS) {
      this.userLastSignalAtMs.delete(ackKey);
    }

    const callKey = `${userId}:call`;
    const lastCall = this.userLastSignalAtMs.get(callKey);
    if (lastCall !== undefined && nowMs - lastCall >= ROOM_CALL_COOLDOWN_MS) {
      this.userLastSignalAtMs.delete(callKey);
    }

    const sweepThreshold = 128;
    if (this.userChatTimestamps.size > sweepThreshold) {
      for (const key of this.userChatTimestamps.keys()) {
        this.pruneTimestampArrayMap(
          this.userChatTimestamps,
          key,
          CHAT_RATE_LIMIT_WINDOW_MS,
          nowMs,
          false,
        );
      }
    }
    if (this.userSubscribeSendTimes.size > sweepThreshold) {
      for (const key of this.userSubscribeSendTimes.keys()) {
        this.pruneTimestampArrayMap(
          this.userSubscribeSendTimes,
          key,
          ROOM_SUBSCRIBE_RATE_WINDOW_MS,
          nowMs,
          true,
        );
      }
    }
    if (this.userLastNudgeAtMs.size > sweepThreshold) {
      for (const [key, ts] of this.userLastNudgeAtMs.entries()) {
        if (nowMs - ts >= NUDGE_COOLDOWN_MS) {
          this.userLastNudgeAtMs.delete(key);
        }
      }
    }
    if (this.userLastSignalAtMs.size > sweepThreshold) {
      for (const [key, ts] of this.userLastSignalAtMs.entries()) {
        const cooldownMs = key.endsWith(":ack")
          ? ROOM_ACK_COOLDOWN_MS
          : ROOM_CALL_COOLDOWN_MS;
        if (nowMs - ts >= cooldownMs) {
          this.userLastSignalAtMs.delete(key);
        }
      }
    }
  }

  private detachFromRoom(conn: ClientConnection, roomId: string): void {
    if (!conn.roomIds.has(roomId)) {
      return;
    }
    const roomSet = this.roomConnections.get(roomId);
    if (roomSet) {
      roomSet.delete(conn);
      if (roomSet.size === 0) {
        this.roomConnections.delete(roomId);
        this.radioMonitor.stopMonitoring(roomId);
        this.maybePruneIdleRoomChat(roomId);
      }
    }
    conn.roomIds.delete(roomId);
  }

  private detachFromAllRooms(conn: ClientConnection): string[] {
    const previousRoomIds = [...conn.roomIds];
    for (const roomId of previousRoomIds) {
      this.detachFromRoom(conn, roomId);
    }
    return previousRoomIds;
  }

  private closeConnection(
    conn: ClientConnection,
    code: number,
    reason: string,
  ): void {
    try {
      conn.socket.close(code, reason);
    } catch {
      // Ignore close errors
    }
    this.cleanupConnection(conn);
  }

  private cleanupConnection(conn: ClientConnection): void {
    if (conn.closed) {
      return;
    }
    conn.closed = true;

    if (conn.authTimer) {
      clearTimeout(conn.authTimer);
      conn.authTimer = null;
    }

    this.allConnections.delete(conn);
    this.stopLiveStreamsForConnection(conn, "disconnected");
    const previousRoomIds = this.detachFromAllRooms(conn);

    const user = conn.user;
    if (!user) {
      return;
    }

    const userSet = this.userConnections.get(user.id);
    if (userSet) {
      const prevDevicesKey = this.getUserDevices(user.id).join(",");
      userSet.delete(conn);
      if (userSet.size === 0) {
        this.userConnections.delete(user.id);
        if (this.shuttingDown) {
          this.userPresence.delete(user.id);
          this.pruneRateLimitStateForUser(user.id);
        } else if (this.offlineGraceMs > 0) {
          const existingTimer = this.pendingOfflineTimers.get(user.id);
          if (existingTimer !== undefined) {
            clearTimeout(existingTimer);
          }
          const timer = setTimeout(() => {
            this.pendingOfflineTimers.delete(user.id);
            if (
              this.shuttingDown ||
              (this.userConnections.get(user.id)?.size ?? 0) > 0
            ) {
              return;
            }
            this.finalizeUserOffline(user, previousRoomIds);
          }, this.offlineGraceMs);
          this.pendingOfflineTimers.set(user.id, timer);
        } else {
          this.finalizeUserOffline(user, previousRoomIds);
        }
      } else if (previousRoomIds.length > 0 && !this.shuttingDown) {
        let leftAnyRoomCompletely = false;
        for (const previousRoomId of previousRoomIds) {
          const stillInPrevRoom = [...userSet].some((other) =>
            other.roomIds.has(previousRoomId),
          );
          if (!stillInPrevRoom) {
            leftAnyRoomCompletely = true;
            const audioDecision = this.channelPresenceFlapGuard.evaluate(
              `${previousRoomId}:${user.id}`,
            );
            this.broadcastRoomPresence({
              roomId: previousRoomId,
              userId: user.id,
              username: user.username,
              action: "left",
              muteSound: audioDecision.muteSound,
            });
            void this.reconcileVoteSkipForRoom(previousRoomId, user.id).catch(
              () => {
                // Ignore secondary cleanup errors
              },
            );
            void this.broadcastRoomState(previousRoomId).catch(() => {
              // Ignore secondary room state refresh errors
            });
          }
        }
        if (leftAnyRoomCompletely) {
          const remainingRoomIds = this.getUserJoinedRoomIds(user.id);
          this.broadcastPresenceUpdate(
            {
              userId: user.id,
              username: user.username,
              status: this.getUserPresence(user.id),
              roomId: remainingRoomIds[0] ?? null,
              roomIds: remainingRoomIds,
              notifyToast: false,
            },
            user.id,
          );
        } else if (this.getUserDevices(user.id).join(",") !== prevDevicesKey) {
          // A secondary device type disconnected (e.g. phone closed while PC stays connected):
          // refresh device badges for everyone including the user's remaining sessions.
          const remainingRoomIds = this.getUserJoinedRoomIds(user.id);
          this.broadcastPresenceUpdate({
            userId: user.id,
            username: user.username,
            status: this.getUserPresence(user.id),
            roomId: remainingRoomIds[0] ?? null,
            roomIds: remainingRoomIds,
            notifyToast: false,
          });
        }
      }
    }
  }

  private clearRoomPlaybackTimers(active: ActiveRoomPlayback): void {
    if (active.startTimer) {
      clearTimeout(active.startTimer);
      active.startTimer = null;
    }
    if (active.endTimer) {
      clearTimeout(active.endTimer);
      active.endTimer = null;
    }
  }

  private finalizeUserOffline(user: UserPublic, previousRoomIds: string[]): void {
    this.userPresence.delete(user.id);
    this.pruneRateLimitStateForUser(user.id);
    for (const previousRoomId of previousRoomIds) {
      void this.reconcileVoteSkipForRoom(previousRoomId, user.id).catch(() => {
        // Ignore secondary cleanup errors
      });
      void this.broadcastRoomState(previousRoomId).catch(() => {
        // Ignore secondary room state refresh errors
      });
    }
    const audioDecision = this.presenceFlapGuard.evaluate(user.id);
    this.broadcastPresenceUpdate(
      {
        userId: user.id,
        username: user.username,
        status: "offline",
        roomId: null,
        roomIds: [],
        notifyToast: true,
        muteSound: audioDecision.muteSound,
        muteTts: audioDecision.muteTts,
      },
      user.id,
    );
  }

  private broadcastRoomPresence(payload: {
    roomId: string;
    roomName?: string;
    userId: string;
    username: string;
    action: "joined" | "left";
    muteSound?: boolean;
  }): void {
    const conns = this.roomConnections.get(payload.roomId);
    if (!conns || conns.size === 0) {
      return;
    }
    const message: ServerWsMessage = {
      type: "room:presence",
      roomId: payload.roomId,
      ...(payload.roomName ? { roomName: payload.roomName } : {}),
      userId: payload.userId,
      username: payload.username,
      action: payload.action,
      ...(payload.muteSound ? { muteSound: true } : {}),
      serverTimeMs: this.now(),
    };
    const encoded = JSON.stringify(message);
    for (const conn of conns) {
      if (conn.user?.id === payload.userId) {
        continue;
      }
      this.sendRaw(conn, encoded);
    }
  }

  private broadcastPresenceUpdate(
    payload: {
      userId: string;
      username: string;
      status: PresenceStatus;
      roomId: string | null;
      roomIds?: string[];
      notifyToast: boolean;
      muteSound?: boolean;
      muteTts?: boolean;
    },
    excludeUserId?: string,
  ): void {
    const devices =
      payload.status === "offline" ? [] : this.getUserDevices(payload.userId);
    const message: ServerWsMessage = {
      type: "presence:update",
      userId: payload.userId,
      username: payload.username,
      status: payload.status,
      ...(devices.length > 0 ? { devices } : {}),
      roomId: payload.roomId,
      ...(payload.roomIds !== undefined ? { roomIds: payload.roomIds } : {}),
      notifyToast: payload.notifyToast,
      ...(payload.muteSound ? { muteSound: true } : {}),
      ...(payload.muteTts ? { muteTts: true } : {}),
      serverTimeMs: this.now(),
    };
    const encoded = JSON.stringify(message);

    for (const [userId, conns] of this.userConnections.entries()) {
      if (excludeUserId !== undefined && userId === excludeUserId) {
        continue;
      }
      for (const conn of conns) {
        this.sendRaw(conn, encoded);
      }
    }
  }

  private replayActiveLiveStreams(
    conn: ClientConnection,
    roomId: string,
  ): void {
    const user = conn.user;
    if (!user || conn.closed) {
      return;
    }
    const serverTimeMs = this.now();
    for (const stream of this.activeLiveStreams.values()) {
      if (
        stream.roomId === roomId &&
        stream.userId !== user.id &&
        stream.initChunk !== null
      ) {
        this.send(conn, {
          type: "live:start",
          roomId: stream.roomId,
          streamId: stream.streamId,
          kind: stream.kind,
          mimeType: stream.mimeType,
          ...(stream.title !== undefined ? { title: stream.title } : {}),
          sender: stream.sender,
          startedAtMs: stream.startedAtMs,
          maxDurationMs: stream.maxDurationMs,
          serverTimeMs,
        });
        this.send(conn, {
          type: "live:chunk",
          roomId: stream.roomId,
          streamId: stream.streamId,
          seq: stream.initChunk.seq,
          data: stream.initChunk.data,
          ...(stream.initChunk.micLevel !== undefined
            ? { micLevel: stream.initChunk.micLevel }
            : {}),
          serverTimeMs,
        });
      }
    }
  }

  private async handleLiveStart(
    conn: ClientConnection,
    message: Extract<ClientWsMessage, { type: "live:start" }>,
  ): Promise<void> {
    const user = conn.user;
    if (!user || !conn.roomIds.has(message.roomId)) {
      this.send(conn, {
        type: "error",
        code: "NOT_IN_ROOM",
        message: "Join the room before starting a live broadcast",
      });
      return;
    }

    const expectedPrefix = message.kind === "video" ? "video/" : "audio/";
    if (!message.mimeType.toLowerCase().startsWith(expectedPrefix)) {
      this.send(conn, {
        type: "error",
        code: "INVALID_MIME_TYPE",
        message: `Live stream mimeType must start with ${expectedPrefix}`,
      });
      return;
    }

    // Ensure at most one active live stream per user at a time.
    this.stopLiveStreamsForUser(user.id, "ended");

    const room = await this.repo.findRoomById(message.roomId);
    if (conn.closed || !conn.roomIds.has(message.roomId)) {
      return;
    }

    // Re-check after await so concurrent live:start calls from the same user
    // or with a colliding streamId never leave orphaned timers or corrupt state.
    this.stopLiveStreamsForUser(user.id, "ended");
    if (this.activeLiveStreams.has(message.streamId)) {
      this.stopLiveStream(message.streamId, "ended");
    }

    const maxSec =
      message.kind === "video"
        ? (room?.maxClipSec ?? MAX_VIDEO_DURATION_SEC)
        : (room?.maxVoiceSec ?? MAX_VOICE_DURATION_SEC);
    const maxDurationMs = Math.max(1_000, Math.round(maxSec * 1000));
    const nowMs = this.now();
    const sender: MediaSender = {
      id: user.id,
      username: user.username,
      ...(user.avatarClosedUrl ? { avatarClosedUrl: user.avatarClosedUrl } : {}),
      ...(user.avatarOpenUrl ? { avatarOpenUrl: user.avatarOpenUrl } : {}),
    };

    const timeoutHandle = setTimeout(() => {
      this.stopLiveStream(message.streamId, "timeout");
    }, maxDurationMs + 5_000);
    timeoutHandle.unref?.();

    const active: ActiveLiveStream = {
      streamId: message.streamId,
      roomId: message.roomId,
      userId: user.id,
      conn,
      kind: message.kind,
      mimeType: message.mimeType,
      ...(message.title ? { title: message.title } : {}),
      sender,
      startedAtMs: nowMs,
      maxDurationMs,
      chunksRelayed: 0,
      recordedChunks: [],
      recordedChunkTimestampsMs: [],
      recordedBytes: 0,
      micLevels: [],
      initChunk: null,
      timeoutHandle,
    };
    this.activeLiveStreams.set(message.streamId, active);

    const roomConns = this.roomConnections.get(message.roomId);
    const excludeSender = active.kind === "audio" ? conn : undefined;
    const recipientCount = roomConns
      ? Math.max(0, roomConns.size - (excludeSender && roomConns.has(conn) ? 1 : 0))
      : 0;
    this.logger?.info?.(
      {
        roomId: active.roomId,
        streamId: active.streamId,
        kind: active.kind,
        mimeType: active.mimeType,
        userId: user.id,
        username: user.username,
        recipients: recipientCount,
      },
      "Live broadcast started",
    );

    this.broadcastToRoom(
      message.roomId,
      {
        type: "live:start",
        roomId: active.roomId,
        streamId: active.streamId,
        kind: active.kind,
        mimeType: active.mimeType,
        ...(active.title !== undefined ? { title: active.title } : {}),
        sender: active.sender,
        startedAtMs: active.startedAtMs,
        maxDurationMs: active.maxDurationMs,
        serverTimeMs: nowMs,
      },
      excludeSender,
    );
  }

  private handleLiveChunk(
    conn: ClientConnection,
    message: Extract<ClientWsMessage, { type: "live:chunk" }>,
  ): void {
    const active = this.activeLiveStreams.get(message.streamId);
    if (
      !active ||
      active.conn !== conn ||
      active.roomId !== message.roomId
    ) {
      return;
    }

    active.chunksRelayed += 1;

    if (
      message.micLevel !== undefined &&
      active.micLevels.length < MAX_LIVE_MIC_LEVELS
    ) {
      active.micLevels.push(message.micLevel);
    }

    if (this.mediaStorageDir && active.recordedBytes < MAX_LIVE_RECORDING_BYTES) {
      try {
        const buf = Buffer.from(message.data, "base64");
        if (
          buf.byteLength > 0 &&
          active.recordedBytes + buf.byteLength <= MAX_LIVE_RECORDING_BYTES
        ) {
          active.recordedChunks.push(buf);
          active.recordedChunkTimestampsMs.push(this.now());
          active.recordedBytes += buf.byteLength;
        }
      } catch {
        // Ignore malformed base64 for recording buffer
      }
    }

    if (message.seq === 0 && active.initChunk === null) {
      active.initChunk = {
        seq: 0,
        data: message.data,
        ...(message.micLevel !== undefined
          ? { micLevel: message.micLevel }
          : {}),
      };
    }

    const excludeSender = active.kind === "audio" ? conn : undefined;
    const broadcastOptions =
      message.seq > 0
        ? { maxBufferedBytes: MAX_LIVE_CHUNK_BUFFERED_BYTES }
        : undefined;
    this.broadcastToRoom(
      active.roomId,
      {
        type: "live:chunk",
        roomId: active.roomId,
        streamId: active.streamId,
        seq: message.seq,
        data: message.data,
        ...(message.micLevel !== undefined
          ? { micLevel: message.micLevel }
          : {}),
        serverTimeMs: this.now(),
      },
      excludeSender,
      broadcastOptions,
    );
  }

  private handleLiveStop(
    conn: ClientConnection,
    roomId: string,
    streamId: string,
  ): void {
    const active = this.activeLiveStreams.get(streamId);
    if (!active || active.conn !== conn || active.roomId !== roomId) {
      return;
    }
    this.stopLiveStream(streamId, "ended");
  }

  private stopLiveStream(
    streamId: string,
    reason: LiveStreamStopReason,
  ): void {
    const active = this.activeLiveStreams.get(streamId);
    if (!active) {
      return;
    }
    this.activeLiveStreams.delete(streamId);
    if (active.timeoutHandle) {
      clearTimeout(active.timeoutHandle);
      active.timeoutHandle = null;
    }
    if (!this.shuttingDown) {
      const nowMs = this.now();
      const durationMs = Math.max(0, nowMs - active.startedAtMs);
      this.logger?.info?.(
        {
          roomId: active.roomId,
          streamId: active.streamId,
          kind: active.kind,
          userId: active.userId,
          username: active.sender.username,
          reason,
          durationMs,
          chunksRelayed: active.chunksRelayed,
        },
        "Live broadcast stopped",
      );

      const excludeSender = active.kind === "audio" ? active.conn : undefined;
      this.broadcastToRoom(
        active.roomId,
        {
          type: "live:stop",
          roomId: active.roomId,
          streamId: active.streamId,
          reason,
          serverTimeMs: nowMs,
        },
        excludeSender,
      );

      void this.persistLiveStreamRecording(active, nowMs, durationMs);
    }
  }

  private async persistLiveStreamRecording(
    active: ActiveLiveStream,
    endedAtMs: number,
    durationMs: number,
  ): Promise<void> {
    const clampedDurationMs = clampDurationMs(durationMs);
    const canPersist =
      Boolean(this.mediaStorageDir) &&
      typeof this.repo.saveLiveRecording === "function" &&
      active.recordedChunks.length > 0;

    if (canPersist && this.mediaStorageDir && this.repo.saveLiveRecording) {
      let outputPath: string | null = null;
      try {
        const mediaId = randomUUID();
        const fileName = `live-${mediaId}.webm`;
        outputPath = join(this.mediaStorageDir, fileName);
        await mkdir(this.mediaStorageDir, { recursive: true });

        let sizeBytes: number;
        if (active.mimeType === "video/x-msc-frames") {
          const packets = active.recordedChunks.map((buf, idx) => ({
            buf,
            receivedAtMs: active.recordedChunkTimestampsMs[idx] ?? active.startedAtMs,
          }));
          active.recordedChunks.length = 0;
          active.recordedChunkTimestampsMs.length = 0;
          active.initChunk = null;
          const archived = await archiveLiveFramesToWebm({
            packets,
            outputPath,
            totalDurationMs: clampedDurationMs,
          });
          if (!archived) {
            await unlink(outputPath).catch(() => undefined);
            return;
          }
          sizeBytes = archived.sizeBytes;
        } else {
          const fullBuffer = Buffer.concat(active.recordedChunks);
          active.recordedChunks.length = 0;
          active.recordedChunkTimestampsMs.length = 0;
          active.initChunk = null;
          sizeBytes = fullBuffer.byteLength;
          if (sizeBytes < 1 || sizeBytes > MAX_FILE_SIZE_BYTES) {
            this.logger?.warn(
              {
                streamId: active.streamId,
                roomId: active.roomId,
                kind: active.kind,
                sizeBytes,
                maxBytes: MAX_FILE_SIZE_BYTES,
              },
              "Skipping live stream recording with invalid sizeBytes",
            );
            return;
          }
          await writeFile(outputPath, fullBuffer);
        }

        if (
          !Number.isFinite(sizeBytes) ||
          sizeBytes < 1 ||
          sizeBytes > MAX_FILE_SIZE_BYTES
        ) {
          await unlink(outputPath).catch(() => undefined);
          this.logger?.warn(
            {
              streamId: active.streamId,
              roomId: active.roomId,
              kind: active.kind,
              sizeBytes,
              maxBytes: MAX_FILE_SIZE_BYTES,
            },
            "Removed live stream archive with invalid sizeBytes",
          );
          return;
        }

        const baseMime = active.kind === "video" ? "video/webm" : "audio/webm";
        const endedAt = new Date(endedAtMs);
        const startedAt = new Date(active.startedAtMs);
        const expiresAt = new Date(
          endedAtMs + this.mediaRetentionHours * 60 * 60 * 1000,
        );
        const rawTitle =
          active.kind === "video"
            ? (active.title?.trim() || "Transmisja na żywo")
            : "Głosówka na żywo";
        const title = rawTitle.slice(0, 255).trim() || "Transmisja na żywo";

        await this.repo.saveLiveRecording({
          id: mediaId,
          roomId: active.roomId,
          userId: active.userId,
          kind: active.kind,
          title,
          filePath: fileName,
          mimeType: baseMime,
          sizeBytes,
          durationMs: clampedDurationMs,
          startedAt,
          endedAt,
          expiresAt,
        });

        if (this.repo.pruneExcessMediaForRoom) {
          try {
            const pruned = await this.repo.pruneExcessMediaForRoom(
              active.roomId,
              ROOM_MEDIA_RETENTION_LIMIT,
              endedAt,
            );
            for (const item of pruned) {
              await safeUnlinkStoredFile(
                this.mediaStorageDir,
                item.filePath,
              ).catch(() => false);
              this.events.emit("media:deleted", { mediaItemId: item.id });
            }
          } catch (pruneErr) {
            this.logger?.warn(
              { err: pruneErr, roomId: active.roomId },
              "Failed to prune excess room media after live recording",
            );
          }
        }

        if (active.kind === "audio" && !this.shuttingDown) {
          const audioAttachment: ChatAudioAttachment = {
            mediaId,
            mediaUrl: `/api/media/${mediaId}`,
            mimeType: baseMime,
            durationMs: clampedDurationMs,
            source: "voice",
            title: "Głosówka na żywo",
            waveform: downsampleLiveWaveform(active.micLevels, 32),
          };
          const chatMessage: ChatMessage = {
            id: randomUUID(),
            roomId: active.roomId,
            sender: active.sender,
            text: "",
            audio: audioAttachment,
            createdAt: endedAt.toISOString(),
          };
          this.appendRoomChatMessage(active.roomId, chatMessage);
          this.broadcastToRoom(active.roomId, {
            type: "chat:message",
            message: chatMessage,
            serverTimeMs: this.now(),
          });
        }
        return;
      } catch (err) {
        if (outputPath) {
          await unlink(outputPath).catch(() => undefined);
        }
        this.logger?.warn(
          { err, streamId: active.streamId, kind: active.kind },
          "Failed to persist live stream recording",
        );
      }
    }

    // Fallback when media storage is not configured (e.g., unit tests) — audio only, never video in chat.
    if (active.kind === "audio" && !this.shuttingDown) {
      const totalSec = Math.max(1, Math.round(clampedDurationMs / 1000));
      const mm = String(Math.floor(totalSec / 60)).padStart(2, "0");
      const ss = String(totalSec % 60).padStart(2, "0");
      const chatMessage: ChatMessage = {
        id: randomUUID(),
        roomId: active.roomId,
        sender: active.sender,
        text: `● Głosówka na żywo (${mm}:${ss})`,
        createdAt: new Date(endedAtMs).toISOString(),
      };
      this.appendRoomChatMessage(active.roomId, chatMessage);
      this.broadcastToRoom(active.roomId, {
        type: "chat:message",
        message: chatMessage,
        serverTimeMs: endedAtMs,
      });
    }
  }

  private stopLiveStreamsForConnection(
    conn: ClientConnection,
    reason: LiveStreamStopReason,
    roomId?: string,
  ): void {
    const toStop: string[] = [];
    for (const [id, stream] of this.activeLiveStreams.entries()) {
      if (
        stream.conn === conn &&
        (roomId === undefined || stream.roomId === roomId)
      ) {
        toStop.push(id);
      }
    }
    for (const id of toStop) {
      this.stopLiveStream(id, reason);
    }
  }

  private stopLiveStreamsForUser(
    userId: string,
    reason: LiveStreamStopReason,
    roomId?: string,
  ): void {
    const toStop: string[] = [];
    for (const [id, stream] of this.activeLiveStreams.entries()) {
      if (
        stream.userId === userId &&
        (roomId === undefined || stream.roomId === roomId)
      ) {
        toStop.push(id);
      }
    }
    for (const id of toStop) {
      this.stopLiveStream(id, reason);
    }
  }

  private broadcastToRoom(
    roomId: string,
    message: ServerWsMessage,
    excludeConn?: ClientConnection,
    options?: { maxBufferedBytes?: number },
  ): void {
    const conns = this.roomConnections.get(roomId);
    if (!conns || conns.size === 0) {
      return;
    }
    const maxBufferedBytes = options?.maxBufferedBytes;
    const encoded = JSON.stringify(message);
    for (const conn of conns) {
      if (excludeConn !== undefined && conn === excludeConn) {
        continue;
      }
      if (
        maxBufferedBytes !== undefined &&
        (conn.socket.bufferedAmount ?? 0) > maxBufferedBytes
      ) {
        continue;
      }
      this.sendRaw(conn, encoded);
    }
  }

  private send(conn: ClientConnection, message: ServerWsMessage): void {
    this.sendRaw(conn, JSON.stringify(message));
  }

  private sendRaw(conn: ClientConnection, encoded: string): void {
    if (conn.closed || conn.socket.readyState !== WS_READY_STATE_OPEN) {
      return;
    }
    try {
      conn.socket.send(encoded);
    } catch {
      this.cleanupConnection(conn);
    }
  }

  private async withRoomLock<T>(
    roomId: string,
    task: () => Promise<T>,
  ): Promise<T> {
    const previous = this.roomLocks.get(roomId) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const nextChain = previous.then(() => gate);
    this.roomLocks.set(roomId, nextChain);

    await previous;
    try {
      return await task();
    } finally {
      release();
      if (this.roomLocks.get(roomId) === nextChain) {
        this.roomLocks.delete(roomId);
      }
    }
  }
}

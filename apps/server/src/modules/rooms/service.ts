import {
  RADIO_MAP_ROOM_SLUG,
  RADIO_STATION_HISTORY_LIMIT,
  type BanUserRequest,
  type CancelQueueEntryResponse,
  type ClientDeviceKind,
  type CreateRoomRequest,
  type CreateRoomResponse,
  type DeleteRoomResponse,
  type JoinRoomRequest,
  type JoinRoomResponse,
  type KickUserRequest,
  type ListRoomBansResponse,
  type ListRoomsResponse,
  type ModerationActionResponse,
  type PresenceStatus,
  type RoomBanEntry,
  type RoomMember,
  type RoomNudgeResponse,
  type RoomSummary,
  type SkipClipRequest,
  type UpdateRoomSettingsRequest,
  type UpdateRoomSettingsResponse,
  type UserPublic,
  type VoteSkipRequest,
  type VoteSkipResponse,
} from "@media-share/shared";
import {
  hashPassword,
  isUniqueViolationError,
  verifyPassword,
} from "../auth/crypto.js";
import type { WsHubCoordinator } from "../ws/coordinator.js";
import { validateRadioStreamUrl } from "../radio/icyMetadata.js";
import {
  canModerateRoom,
  canTargetForModeration,
  clampRoomMaxClipSec,
  clampRoomMaxVoiceSec,
  generateCandidateSlug,
  slugifyRoomName,
} from "./permissions.js";
import type {
  RoomMemberWithUserRecord,
  RoomRecord,
  RoomsRepository,
} from "./repository.js";

const MAX_SLUG_ATTEMPTS = 8;

const PRESENCE_SORT_ORDER: Record<PresenceStatus, number> = {
  online: 0,
  afk: 1,
  offline: 2,
};

export class RoomsServiceError extends Error {
  readonly statusCode: number;
  readonly code: string;
  readonly retryAfterSec?: number;

  constructor(
    statusCode: number,
    code: string,
    message: string,
    retryAfterSec?: number,
  ) {
    super(message);
    this.name = "RoomsServiceError";
    this.statusCode = statusCode;
    this.code = code;
    this.retryAfterSec = retryAfterSec;
  }
}

export interface RoomsServiceDeps {
  repo: RoomsRepository;
  getCoordinator: () => WsHubCoordinator | null;
  now?: () => number;
  validateRadioUrl?: (url: string) => Promise<unknown>;
}

export interface RoomsService {
  listRooms(): Promise<ListRoomsResponse>;
  createRoom(
    actor: UserPublic,
    input: CreateRoomRequest,
  ): Promise<CreateRoomResponse>;
  joinRoom(
    actor: UserPublic,
    roomId: string,
    input: JoinRoomRequest,
  ): Promise<JoinRoomResponse>;
  updateRoomSettings(
    actor: UserPublic,
    roomId: string,
    input: UpdateRoomSettingsRequest,
  ): Promise<UpdateRoomSettingsResponse>;
  deleteRoom(actor: UserPublic, roomId: string): Promise<DeleteRoomResponse>;
  skipClip(
    actor: UserPublic,
    roomId: string,
    input: SkipClipRequest,
  ): Promise<ModerationActionResponse>;
  clearQueue(
    actor: UserPublic,
    roomId: string,
  ): Promise<ModerationActionResponse>;
  kickUser(
    actor: UserPublic,
    roomId: string,
    input: KickUserRequest,
  ): Promise<ModerationActionResponse>;
  banUser(
    actor: UserPublic,
    roomId: string,
    input: BanUserRequest,
  ): Promise<ModerationActionResponse>;
  listRoomBans(
    actor: UserPublic,
    roomId: string,
  ): Promise<ListRoomBansResponse>;
  unbanUser(
    actor: UserPublic,
    roomId: string,
    targetUserId: string,
  ): Promise<ModerationActionResponse>;
  cancelQueueEntry(
    actor: UserPublic,
    roomId: string,
    entryId: string,
  ): Promise<CancelQueueEntryResponse>;
  voteSkip(
    actor: UserPublic,
    roomId: string,
    input: VoteSkipRequest,
  ): Promise<VoteSkipResponse>;
  nudgeRoom(
    actor: UserPublic,
    roomId: string,
  ): Promise<RoomNudgeResponse>;
}

export function toRoomSummary(
  room: RoomRecord,
  memberCount: number,
): RoomSummary {
  return {
    id: room.id,
    slug: room.slug,
    name: room.name,
    isDefault: room.isDefault,
    hasPassword: room.passwordHash !== null,
    ownerId: room.ownerId,
    maxClipSec: clampRoomMaxClipSec(room.maxClipSec),
    maxVoiceSec: clampRoomMaxVoiceSec(room.maxVoiceSec),
    fifoQueue: room.fifoQueue,
    kind: room.kind ?? "standard",
    radioStation: room.radioStation ?? null,
    memberCount,
    createdAt: room.createdAt.toISOString(),
  };
}

import { buildUserAvatarUrls } from "../auth/avatars.js";

export function toRoomMembers(
  rows: RoomMemberWithUserRecord[],
  ownerId: string | null,
  getPresence: (userId: string) => PresenceStatus,
  getDevices?: (userId: string) => ClientDeviceKind[],
): RoomMember[] {
  return rows
    .map((member): RoomMember => {
      const { avatarClosedUrl, avatarOpenUrl } = buildUserAvatarUrls({
        id: member.userId,
        avatarClosedPath: member.avatarClosedPath,
        avatarOpenPath: member.avatarOpenPath,
        avatarUpdatedAt: member.avatarUpdatedAt,
      });
      const status = getPresence(member.userId);
      const devices =
        status !== "offline" && getDevices ? getDevices(member.userId) : [];
      return {
        userId: member.userId,
        username: member.username,
        role: member.role,
        status,
        ...(devices.length > 0 ? { devices } : {}),
        isRoomOwner: ownerId !== null && ownerId === member.userId,
        joinedAt: member.joinedAt.toISOString(),
        avatarClosedUrl,
        avatarOpenUrl,
      };
    })
    .sort((a, b) => {
      const statusDiff =
        PRESENCE_SORT_ORDER[a.status] - PRESENCE_SORT_ORDER[b.status];
      if (statusDiff !== 0) {
        return statusDiff;
      }
      return a.username.localeCompare(b.username);
    });
}

export function createRoomsService(deps: RoomsServiceDeps): RoomsService {
  const { repo, getCoordinator } = deps;
  const getNowMs = deps.now ?? (() => Date.now());
  const checkRadioUrl = deps.validateRadioUrl ?? validateRadioStreamUrl;

  function getOnlineCount(roomId: string): number {
    return getCoordinator()?.getRoomOnlineCount(roomId) ?? 0;
  }

  function getPresence(userId: string): PresenceStatus {
    return getCoordinator()?.getUserPresence(userId) ?? "offline";
  }

  async function requireRoom(roomId: string): Promise<RoomRecord> {
    const room = await repo.findRoomById(roomId);
    if (!room) {
      throw new RoomsServiceError(404, "ROOM_NOT_FOUND", "Room not found");
    }
    return room;
  }

  async function resolveUniqueSlug(name: string): Promise<string> {
    const baseSlug = slugifyRoomName(name);
    for (let attempt = 0; attempt < MAX_SLUG_ATTEMPTS; attempt += 1) {
      const candidate = generateCandidateSlug(baseSlug, attempt);
      if (candidate === RADIO_MAP_ROOM_SLUG) {
        continue;
      }
      const existing = await repo.findRoomBySlug(candidate);
      if (!existing) {
        return candidate;
      }
    }
    return generateCandidateSlug(baseSlug, MAX_SLUG_ATTEMPTS);
  }

  return {
    async listRooms(): Promise<ListRoomsResponse> {
      const rows = await repo.listRooms();
      const sorted = [...rows].sort((a, b) => {
        if (a.isDefault !== b.isDefault) {
          return a.isDefault ? -1 : 1;
        }
        const aIsRadio = a.kind === "radio" ? 1 : 0;
        const bIsRadio = b.kind === "radio" ? 1 : 0;
        if (aIsRadio !== bIsRadio) {
          return aIsRadio - bIsRadio;
        }
        if (aIsRadio && bIsRadio) {
          const aIsMap = a.slug === RADIO_MAP_ROOM_SLUG ? 1 : 0;
          const bIsMap = b.slug === RADIO_MAP_ROOM_SLUG ? 1 : 0;
          if (aIsMap !== bIsMap) {
            return bIsMap - aIsMap;
          }
        }
        return a.createdAt.getTime() - b.createdAt.getTime();
      });

      return {
        rooms: sorted.map((room) =>
          toRoomSummary(room, getOnlineCount(room.id)),
        ),
      };
    },

    async createRoom(
      actor: UserPublic,
      input: CreateRoomRequest,
    ): Promise<CreateRoomResponse> {
      const kind = input.kind ?? "standard";
      const radioStation = kind === "radio" ? input.radioStation ?? null : null;

      if (kind === "radio") {
        if (!radioStation) {
          throw new RoomsServiceError(
            400,
            "VALIDATION_ERROR",
            "Radio channel requires a selected radio station",
          );
        }
        try {
          await checkRadioUrl(radioStation.streamUrl);
        } catch (err) {
          throw new RoomsServiceError(
            400,
            "INVALID_RADIO_URL",
            err instanceof Error ? err.message : "Invalid radio stream URL",
          );
        }
      }

      const passwordHash =
        input.password !== undefined
          ? await hashPassword(input.password)
          : null;
      const maxClipSec = clampRoomMaxClipSec(input.maxClipSec);
      const maxVoiceSec = clampRoomMaxVoiceSec(input.maxVoiceSec);
      const baseSlug = slugifyRoomName(input.name);

      let slug = await resolveUniqueSlug(input.name);
      for (let attempt = 0; attempt < MAX_SLUG_ATTEMPTS; attempt += 1) {
        try {
          const created = await repo.createRoom({
            slug,
            name: input.name,
            passwordHash,
            ownerId: actor.id,
            maxClipSec,
            maxVoiceSec,
            fifoQueue: input.fifoQueue ?? false,
            kind,
            radioStation,
          });
          return {
            room: toRoomSummary(created, getOnlineCount(created.id)),
          };
        } catch (err: unknown) {
          if (isUniqueViolationError(err) && attempt < MAX_SLUG_ATTEMPTS - 1) {
            slug = generateCandidateSlug(baseSlug, attempt + 1);
            continue;
          }
          throw err;
        }
      }

      throw new RoomsServiceError(
        500,
        "SLUG_GENERATION_FAILED",
        "Could not generate a unique room slug",
      );
    },

    async joinRoom(
      actor: UserPublic,
      roomId: string,
      input: JoinRoomRequest,
    ): Promise<JoinRoomResponse> {
      const room = await requireRoom(roomId);

      const banned = await repo.isUserBanned(room.id, actor.id);
      if (banned) {
        throw new RoomsServiceError(
          403,
          "ROOM_BANNED",
          "You are banned from this room",
        );
      }

      const isAdminOrOwner = canModerateRoom(actor, room);
      if (room.passwordHash !== null && !isAdminOrOwner) {
        if (!input.password) {
          throw new RoomsServiceError(
            403,
            "INVALID_ROOM_PASSWORD",
            "A valid room password is required to join this room",
          );
        }

        const valid = await verifyPassword(room.passwordHash, input.password);
        if (!valid) {
          throw new RoomsServiceError(
            403,
            "INVALID_ROOM_PASSWORD",
            "Invalid room password",
          );
        }
      }

      await repo.addRoomMember(room.id, actor.id);
      const memberRows = await repo.listRoomMembers(room.id);
      const coordinator = getCoordinator();

      return {
        room: toRoomSummary(room, getOnlineCount(room.id)),
        members: toRoomMembers(
          memberRows,
          room.ownerId,
          (userId) =>
            coordinator?.isUserInRoom
              ? coordinator.isUserInRoom(room.id, userId)
                ? getPresence(userId)
                : "offline"
              : getPresence(userId),
          coordinator?.isUserInRoom
            ? (userId) =>
                coordinator.isUserInRoom!(room.id, userId)
                  ? (coordinator.getUserDevices(userId) ?? [])
                  : []
            : undefined,
        ),
      };
    },

    async updateRoomSettings(
      actor: UserPublic,
      roomId: string,
      input: UpdateRoomSettingsRequest,
    ): Promise<UpdateRoomSettingsResponse> {
      const room = await requireRoom(roomId);

      const isRadioMap = room.slug === RADIO_MAP_ROOM_SLUG;
      const isRadioMapTuneOnly =
        isRadioMap &&
        input.radioStation !== undefined &&
        input.name === undefined &&
        input.maxClipSec === undefined &&
        input.maxVoiceSec === undefined &&
        input.fifoQueue === undefined &&
        input.password === undefined;

      if (isRadioMapTuneOnly) {
        const banned = await repo.isUserBanned(room.id, actor.id);
        if (banned) {
          throw new RoomsServiceError(
            403,
            "USER_BANNED",
            "You are banned from this room",
          );
        }
      } else if (!canModerateRoom(actor, room)) {
        throw new RoomsServiceError(
          403,
          "FORBIDDEN",
          "Only the room owner or a server administrator can update room settings",
        );
      }

      if (isRadioMap && (input.name !== undefined || input.password !== undefined)) {
        throw new RoomsServiceError(
          400,
          "INVALID_ROOM_SETTING",
          "Nie można zmienić nazwy ani hasła stałego kanału Radio Mapa.",
        );
      }

      let passwordHash: string | null | undefined;
      if (typeof input.password === "string") {
        passwordHash = await hashPassword(input.password);
      } else if (input.password === null) {
        passwordHash = null;
      }

      if (input.radioStation !== undefined) {
        if (room.kind !== "radio") {
          throw new RoomsServiceError(
            400,
            "INVALID_ROOM_SETTING",
            "Cannot attach a radio station to a standard channel",
          );
        }
        try {
          await checkRadioUrl(input.radioStation.streamUrl);
        } catch (err) {
          throw new RoomsServiceError(
            400,
            "INVALID_RADIO_URL",
            err instanceof Error ? err.message : "Invalid radio stream URL",
          );
        }
      }

      const updated = await repo.updateRoomSettings(room.id, {
        name: input.name,
        maxClipSec:
          input.maxClipSec !== undefined
            ? clampRoomMaxClipSec(input.maxClipSec)
            : undefined,
        maxVoiceSec:
          input.maxVoiceSec !== undefined
            ? clampRoomMaxVoiceSec(input.maxVoiceSec)
            : undefined,
        fifoQueue: input.fifoQueue,
        passwordHash,
        radioStation: input.radioStation,
        updatedAt: new Date(getNowMs()),
      });

      if (!updated) {
        throw new RoomsServiceError(404, "ROOM_NOT_FOUND", "Room not found");
      }

      if (
        input.radioStation !== undefined &&
        updated.kind === "radio" &&
        updated.radioStation
      ) {
        try {
          await repo.recordRadioStationHistory?.(
            updated.id,
            updated.radioStation,
            actor.username,
            new Date(getNowMs()),
            RADIO_STATION_HISTORY_LIMIT,
          );
        } catch {
          // History persistence is non-fatal for live station tuning.
        }
      }

      const coordinator = getCoordinator();
      if (coordinator) {
        if (
          input.radioStation !== undefined &&
          updated.kind === "radio" &&
          updated.radioStation
        ) {
          coordinator.onRoomRadioStationUpdated?.(
            updated.id,
            updated.radioStation.name,
            updated.radioStation.streamUrl,
          );
        }
        if (room.fifoQueue && !updated.fifoQueue) {
          await coordinator.advanceRoomPlayback(updated.id);
        }
        await coordinator.broadcastRoomState(updated.id);
      }

      return {
        room: toRoomSummary(updated, getOnlineCount(updated.id)),
      };
    },

    async deleteRoom(
      actor: UserPublic,
      roomId: string,
    ): Promise<DeleteRoomResponse> {
      const room = await requireRoom(roomId);

      if (room.isDefault) {
        throw new RoomsServiceError(
          400,
          "CANNOT_DELETE_DEFAULT_ROOM",
          "Nie można usunąć domyślnego kanału.",
        );
      }

      if (room.slug === RADIO_MAP_ROOM_SLUG) {
        throw new RoomsServiceError(
          400,
          "CANNOT_DELETE_DEFAULT_ROOM",
          "Nie można usunąć stałego kanału Radio Mapa.",
        );
      }

      if (!canModerateRoom(actor, room)) {
        throw new RoomsServiceError(
          403,
          "FORBIDDEN",
          "Tylko założyciel kanału lub administrator serwera może go usunąć.",
        );
      }

      const coordinator = getCoordinator();
      if (coordinator) {
        await coordinator.handleRoomDeleted(room.id);
      }

      const deleted = await repo.deleteRoom(room.id);
      if (!deleted) {
        throw new RoomsServiceError(404, "ROOM_NOT_FOUND", "Room not found");
      }

      return {
        ok: true,
        roomId: room.id,
      };
    },

    async skipClip(
      actor: UserPublic,
      roomId: string,
      input: SkipClipRequest,
    ): Promise<ModerationActionResponse> {
      const room = await requireRoom(roomId);

      if (!canModerateRoom(actor, room)) {
        throw new RoomsServiceError(
          403,
          "FORBIDDEN",
          "Only the room owner or a server administrator can skip clips",
        );
      }

      const coordinator = getCoordinator();
      const result = coordinator
        ? await coordinator.skipClip(
            room.id,
            { id: actor.id, username: actor.username },
            input.queueEntryId,
          )
        : await repo.skipQueueEntryFallback(
            room.id,
            input.queueEntryId,
            new Date(getNowMs()),
          );

      if (!result.found) {
        throw new RoomsServiceError(
          404,
          "QUEUE_ENTRY_NOT_FOUND",
          "Specified queue entry was not found in this room",
        );
      }

      return { ok: true, roomId: room.id };
    },

    async clearQueue(
      actor: UserPublic,
      roomId: string,
    ): Promise<ModerationActionResponse> {
      const room = await requireRoom(roomId);

      if (!canModerateRoom(actor, room)) {
        throw new RoomsServiceError(
          403,
          "FORBIDDEN",
          "Only the room owner or a server administrator can clear the queue",
        );
      }

      const coordinator = getCoordinator();
      if (coordinator) {
        await coordinator.clearRoomQueue(room.id, {
          id: actor.id,
          username: actor.username,
        });
      } else {
        await repo.clearRoomQueueFallback(room.id, new Date(getNowMs()));
      }

      return { ok: true, roomId: room.id };
    },

    async kickUser(
      actor: UserPublic,
      roomId: string,
      input: KickUserRequest,
    ): Promise<ModerationActionResponse> {
      const room = await requireRoom(roomId);

      if (!canModerateRoom(actor, room)) {
        throw new RoomsServiceError(
          403,
          "FORBIDDEN",
          "Only the room owner or a server administrator can kick users",
        );
      }

      const target = await repo.findUserById(input.userId);
      if (!target) {
        throw new RoomsServiceError(404, "USER_NOT_FOUND", "Target user not found");
      }

      const check = canTargetForModeration(actor, target, room);
      if (!check.allowed) {
        throw new RoomsServiceError(check.statusCode, check.code, check.message);
      }

      await repo.removeRoomMember(room.id, target.id);

      const coordinator = getCoordinator();
      if (coordinator) {
        await coordinator.ejectUserFromRoom(
          room.id,
          target.id,
          "kicked",
          input.reason,
        );
      }

      return { ok: true, roomId: room.id };
    },

    async banUser(
      actor: UserPublic,
      roomId: string,
      input: BanUserRequest,
    ): Promise<ModerationActionResponse> {
      const room = await requireRoom(roomId);

      if (!canModerateRoom(actor, room)) {
        throw new RoomsServiceError(
          403,
          "FORBIDDEN",
          "Only the room owner or a server administrator can ban users",
        );
      }

      const target = await repo.findUserById(input.userId);
      if (!target) {
        throw new RoomsServiceError(404, "USER_NOT_FOUND", "Target user not found");
      }

      const check = canTargetForModeration(actor, target, room);
      if (!check.allowed) {
        throw new RoomsServiceError(check.statusCode, check.code, check.message);
      }

      await repo.banUserFromRoom({
        roomId: room.id,
        userId: target.id,
        bannedByUserId: actor.id,
        reason: input.reason ?? null,
        now: new Date(getNowMs()),
      });

      const coordinator = getCoordinator();
      if (coordinator) {
        await coordinator.ejectUserFromRoom(
          room.id,
          target.id,
          "banned",
          input.reason,
        );
      }

      return { ok: true, roomId: room.id };
    },

    async listRoomBans(
      actor: UserPublic,
      roomId: string,
    ): Promise<ListRoomBansResponse> {
      const room = await requireRoom(roomId);

      if (!canModerateRoom(actor, room)) {
        throw new RoomsServiceError(
          403,
          "FORBIDDEN",
          "Only the room owner or a server administrator can inspect room bans",
        );
      }

      const rows = await repo.listRoomBans(room.id);
      return {
        roomId: room.id,
        bans: rows.map(
          (row): RoomBanEntry => ({
            roomId: row.roomId,
            userId: row.userId,
            username: row.username,
            bannedByUserId: row.bannedByUserId,
            bannedByUsername: row.bannedByUsername,
            reason: row.reason,
            createdAt: row.createdAt.toISOString(),
          }),
        ),
      };
    },

    async unbanUser(
      actor: UserPublic,
      roomId: string,
      targetUserId: string,
    ): Promise<ModerationActionResponse> {
      const room = await requireRoom(roomId);

      if (!canModerateRoom(actor, room)) {
        throw new RoomsServiceError(
          403,
          "FORBIDDEN",
          "Only the room owner or a server administrator can unban users",
        );
      }

      const removed = await repo.unbanUserFromRoom(room.id, targetUserId);
      if (!removed) {
        throw new RoomsServiceError(
          404,
          "BAN_NOT_FOUND",
          "Specified user is not banned from this room",
        );
      }

      return { ok: true, roomId: room.id };
    },

    async cancelQueueEntry(
      actor: UserPublic,
      roomId: string,
      entryId: string,
    ): Promise<CancelQueueEntryResponse> {
      const coordinator = getCoordinator();
      if (coordinator) {
        const result = await coordinator.cancelQueuedClip(
          roomId,
          { id: actor.id, username: actor.username, role: actor.role },
          entryId,
        );
        if (!result.ok) {
          throw new RoomsServiceError(
            result.statusCode,
            result.code,
            result.message,
          );
        }
        return { ok: true, roomId, queueEntryId: entryId };
      }

      const room = await requireRoom(roomId);
      if (await repo.isUserBanned(room.id, actor.id)) {
        throw new RoomsServiceError(
          403,
          "ROOM_BANNED",
          "You are banned from this room",
        );
      }

      const entry = await repo.findQueueEntryById(room.id, entryId);
      if (!entry) {
        throw new RoomsServiceError(
          404,
          "QUEUE_ENTRY_NOT_FOUND",
          "Specified queue entry was not found in this room",
        );
      }

      if (entry.submittedByUserId !== actor.id && !canModerateRoom(actor, room)) {
        throw new RoomsServiceError(
          403,
          "FORBIDDEN",
          "You can only cancel your own queued clips",
        );
      }

      if (entry.status === "playing") {
        throw new RoomsServiceError(
          409,
          "ENTRY_ALREADY_PLAYING",
          "Cannot cancel a clip that is already playing; use skip or vote-skip instead",
        );
      }

      if (entry.status !== "queued") {
        throw new RoomsServiceError(
          404,
          "QUEUE_ENTRY_NOT_FOUND",
          "Queue entry is no longer waiting in the queue",
        );
      }

      const cancelled = await repo.cancelQueuedEntry(
        room.id,
        entryId,
        new Date(getNowMs()),
      );
      if (!cancelled) {
        throw new RoomsServiceError(
          409,
          "QUEUE_STATE_CONFLICT",
          "Queue entry state changed before cancellation",
        );
      }

      return { ok: true, roomId: room.id, queueEntryId: entryId };
    },

    async voteSkip(
      actor: UserPublic,
      roomId: string,
      input: VoteSkipRequest,
    ): Promise<VoteSkipResponse> {
      const room = await requireRoom(roomId);

      if (await repo.isUserBanned(room.id, actor.id)) {
        throw new RoomsServiceError(
          403,
          "ROOM_BANNED",
          "You are banned from this room",
        );
      }

      if (
        !canModerateRoom(actor, room) &&
        !(await repo.isRoomMember(room.id, actor.id))
      ) {
        throw new RoomsServiceError(
          403,
          "NOT_ROOM_MEMBER",
          "Join the room first to vote-skip clips",
        );
      }

      const coordinator = getCoordinator();
      if (!coordinator) {
        throw new RoomsServiceError(
          503,
          "REALTIME_UNAVAILABLE",
          "Realtime playback coordinator is unavailable",
        );
      }

      const res = await coordinator.voteSkipActiveClip(
        room.id,
        { id: actor.id, username: actor.username },
        input.queueEntryId,
      );
      if (!res.ok) {
        throw new RoomsServiceError(res.statusCode, res.code, res.message);
      }

      return {
        ok: true,
        roomId: room.id,
        queueEntryId: res.queueEntryId,
        votes: res.votes,
        required: res.required,
        skipped: res.skipped,
        alreadyVoted: res.alreadyVoted,
      };
    },

    async nudgeRoom(
      actor: UserPublic,
      roomId: string,
    ): Promise<RoomNudgeResponse> {
      const room = await requireRoom(roomId);

      if (await repo.isUserBanned(room.id, actor.id)) {
        throw new RoomsServiceError(
          403,
          "ROOM_BANNED",
          "You are banned from this room",
        );
      }

      if (
        !canModerateRoom(actor, room) &&
        !(await repo.isRoomMember(room.id, actor.id))
      ) {
        throw new RoomsServiceError(
          403,
          "NOT_ROOM_MEMBER",
          "Join the room first to nudge participants",
        );
      }

      const coordinator = getCoordinator();
      if (!coordinator) {
        throw new RoomsServiceError(
          503,
          "REALTIME_UNAVAILABLE",
          "Realtime coordinator is unavailable",
        );
      }

      const res = coordinator.nudgeRoom(room.id, {
        id: actor.id,
        username: actor.username,
      });
      if (!res.ok) {
        throw new RoomsServiceError(
          429,
          "NUDGE_COOLDOWN",
          `Odczekaj ${res.retryAfterSec}s przed kolejnym szturchnięciem.`,
          res.retryAfterSec,
        );
      }

      return {
        ok: true,
        roomId: room.id,
        cooldownSec: res.cooldownSec,
        nextAllowedAtMs: res.nextAllowedAtMs,
      };
    },
  };
}

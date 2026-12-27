import type {
  ChatAudioAttachment,
  ChatMessage,
  ClientDeviceKind,
  PresenceStatus,
  UserPublic,
  UserRole,
} from "@media-share/shared";
import type { ServerModuleContext } from "../../types.js";

export interface ModerationActor {
  id: string;
  username: string;
  avatarClosedUrl?: string | null;
  avatarOpenUrl?: string | null;
}

export interface CancelClipActor extends ModerationActor {
  role: UserRole;
}

export interface SkipClipResult {
  skipped: boolean;
  found: boolean;
}

export type CancelQueuedClipResult =
  | { ok: true }
  | { ok: false; statusCode: number; code: string; message: string };

export type VoteSkipClipResult =
  | {
      ok: true;
      queueEntryId: string;
      votes: number;
      required: number;
      skipped: boolean;
      alreadyVoted: boolean;
    }
  | { ok: false; statusCode: number; code: string; message: string };

export type NudgeRoomResult =
  | { ok: true; cooldownSec: number; nextAllowedAtMs: number }
  | { ok: false; retryAfterSec: number; nextAllowedAtMs: number };

export interface BroadcastClientUpdateInput {
  version: string;
  notes?: string;
  mandatory: boolean;
}

export interface BroadcastClientUpdateResult {
  version: string;
  notifiedClients: number;
  publishedAt: string;
}

/**
 * Live coordination interface exported by `src/modules/ws` and consumed by
 * `src/modules/rooms` and `src/modules/admin` so REST routes can query live
 * presence/online/active-room counts and trigger real-time skip, clear-queue,
 * queue cancellation, vote-skip, nudge, kick, and ban broadcasts/ejections.
 */
export interface WsHubCoordinator {
  getRoomOnlineCount(roomId: string): number;
  getRoomActiveNonAfkCount(roomId: string): number;
  isUserInRoom?(roomId: string, userId: string): boolean;
  getActiveRoomsCount(): number;
  getOnlineUsersCount(): number;
  getUserPresence(userId: string): PresenceStatus;
  getUserDevices(userId: string): ClientDeviceKind[];
  skipClip(
    roomId: string,
    actor: ModerationActor,
    queueEntryId?: string,
  ): Promise<SkipClipResult>;
  clearRoomQueue(roomId: string, actor: ModerationActor): Promise<void>;
  cancelQueuedClip(
    roomId: string,
    actor: CancelClipActor,
    queueEntryId: string,
  ): Promise<CancelQueuedClipResult>;
  voteSkipActiveClip(
    roomId: string,
    actor: ModerationActor,
    queueEntryId?: string,
  ): Promise<VoteSkipClipResult>;
  nudgeRoom(roomId: string, actor: ModerationActor): NudgeRoomResult;
  ejectUserFromRoom(
    roomId: string,
    userId: string,
    action: "kicked" | "banned",
    reason?: string,
  ): Promise<void>;
  broadcastRoomState(roomId: string): Promise<void>;
  onRoomRadioStationUpdated?(
    roomId: string,
    stationName: string,
    streamUrl: string,
  ): void;
  advanceRoomPlayback(roomId: string): Promise<void>;
  handleRoomDeleted(roomId: string): Promise<void>;
  broadcastClientUpdate(
    input: BroadcastClientUpdateInput,
  ): BroadcastClientUpdateResult;
  publishChatAudioMessage(input: {
    roomId: string;
    sender: ModerationActor;
    audio: ChatAudioAttachment;
    text?: string;
  }): { ok: true; message: ChatMessage } | { ok: false; code: string; message: string };
  broadcastUserUpdated(user: UserPublic): void;
}

const wsHubRegistry = new WeakMap<ServerModuleContext, WsHubCoordinator>();

export function setWsHub(
  ctx: ServerModuleContext,
  hub: WsHubCoordinator,
): void {
  wsHubRegistry.set(ctx, hub);
}

export function getWsHub(ctx: ServerModuleContext): WsHubCoordinator | null {
  return wsHubRegistry.get(ctx) ?? null;
}

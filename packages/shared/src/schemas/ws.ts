import { z } from "zod";
import {
  CHAT_MESSAGE_MAX_LENGTH,
  MAX_VIDEO_DURATION_SEC,
  MIN_VIDEO_DURATION_SEC,
} from "../constants.js";
import { userPublicSchema } from "./auth.js";
import { chatMessageSchema } from "./chat.js";
import {
  activePresenceStatusSchema,
  clientDeviceKindSchema,
  isoDateStringSchema,
  mediaKindSchema,
  mediaProcessingStageSchema,
  mediaProcessingStatusSchema,
  mediaSourceSchema,
  presenceStatusSchema,
  roomPasswordSchema,
  usernameSchema,
  uuidSchema,
} from "./common.js";
import { mediaSenderSchema, queueEntrySchema } from "./media.js";
import {
  roomMemberSchema,
  roomSummarySchema,
  voteSkipStateSchema,
} from "./rooms.js";

const epochMsSchema = z.number().int().nonnegative();

// ============================================================================
// Client -> Server WebSocket Events (discriminated union on `type`)
// ============================================================================

export const wsClientAuthSchema = z.object({
  type: z.literal("auth"),
  token: z.string().min(16),
  clientVersion: z.string().min(1).max(32).optional(),
  deviceKind: clientDeviceKindSchema.optional(),
});

export const wsClientJoinRoomSchema = z.object({
  type: z.literal("room:join"),
  roomId: uuidSchema,
  password: roomPasswordSchema.optional(),
});

export const wsClientLeaveRoomSchema = z.object({
  type: z.literal("room:leave"),
  roomId: uuidSchema,
});

export const wsClientSetPresenceSchema = z.object({
  type: z.literal("presence:set"),
  status: activePresenceStatusSchema,
});

export const wsClientSyncPingSchema = z.object({
  type: z.literal("sync:ping"),
  clientTimeMs: epochMsSchema,
});

export const wsClientModSkipSchema = z.object({
  type: z.literal("mod:skip"),
  roomId: uuidSchema,
  queueEntryId: uuidSchema.optional(),
});

export const wsClientModClearQueueSchema = z.object({
  type: z.literal("mod:clear_queue"),
  roomId: uuidSchema,
});

export const wsClientModKickSchema = z.object({
  type: z.literal("mod:kick"),
  roomId: uuidSchema,
  targetUserId: uuidSchema,
  reason: z.string().trim().max(240).optional(),
});

export const wsClientModBanSchema = z.object({
  type: z.literal("mod:ban"),
  roomId: uuidSchema,
  targetUserId: uuidSchema,
  reason: z.string().trim().max(240).optional(),
});

export const wsClientQueueCancelSchema = z.object({
  type: z.literal("queue:cancel"),
  roomId: uuidSchema,
  queueEntryId: uuidSchema,
});

export const wsClientVoteSkipSchema = z.object({
  type: z.literal("playback:vote_skip"),
  roomId: uuidSchema,
  queueEntryId: uuidSchema.optional(),
});

export const wsClientRoomNudgeSchema = z.object({
  type: z.literal("room:nudge"),
  roomId: uuidSchema,
});

export const roomSignalKindSchema = z.enum([
  "ack",
  "call",
  "call1",
  "call2",
  "call3",
  "subscribe",
]);
export type RoomSignalKind = z.infer<typeof roomSignalKindSchema>;

export const wsClientRoomSignalSchema = z.object({
  type: z.literal("room:signal"),
  roomId: uuidSchema,
  kind: roomSignalKindSchema,
});

export const wsClientRoomInviteSchema = z.object({
  type: z.literal("room:invite"),
  fromRoomId: uuidSchema,
  targetRoomId: uuidSchema,
});

export const wsClientChatSendSchema = z.object({
  type: z.literal("chat:send"),
  roomId: uuidSchema,
  text: z.string().trim().min(1).max(CHAT_MESSAGE_MAX_LENGTH),
});

export const liveStreamKindSchema = z.enum(["audio", "video"]);
export type LiveStreamKind = z.infer<typeof liveStreamKindSchema>;

export const liveStreamStopReasonSchema = z.enum([
  "ended",
  "disconnected",
  "timeout",
  "moderated",
]);
export type LiveStreamStopReason = z.infer<typeof liveStreamStopReasonSchema>;

export const wsClientLiveStartSchema = z.object({
  type: z.literal("live:start"),
  roomId: uuidSchema,
  streamId: uuidSchema,
  kind: liveStreamKindSchema,
  mimeType: z.string().min(3).max(120),
  title: z.string().trim().max(120).optional(),
});

export const wsClientLiveChunkSchema = z.object({
  type: z.literal("live:chunk"),
  roomId: uuidSchema,
  streamId: uuidSchema,
  seq: z.number().int().nonnegative(),
  data: z.string().min(1).max(700_000),
  micLevel: z.number().min(0).max(1).optional(),
});

export const wsClientLiveStopSchema = z.object({
  type: z.literal("live:stop"),
  roomId: uuidSchema,
  streamId: uuidSchema,
});

export const clientWsMessageSchema = z.discriminatedUnion("type", [
  wsClientAuthSchema,
  wsClientJoinRoomSchema,
  wsClientLeaveRoomSchema,
  wsClientSetPresenceSchema,
  wsClientSyncPingSchema,
  wsClientModSkipSchema,
  wsClientModClearQueueSchema,
  wsClientModKickSchema,
  wsClientModBanSchema,
  wsClientQueueCancelSchema,
  wsClientVoteSkipSchema,
  wsClientRoomNudgeSchema,
  wsClientRoomSignalSchema,
  wsClientRoomInviteSchema,
  wsClientChatSendSchema,
  wsClientLiveStartSchema,
  wsClientLiveChunkSchema,
  wsClientLiveStopSchema,
]);
export type ClientWsMessage = z.infer<typeof clientWsMessageSchema>;

// ============================================================================
// Server -> Client WebSocket Events (discriminated union on `type`)
// ============================================================================

export const playbackPayloadFieldsSchema = z.object({
  roomId: uuidSchema,
  roomName: z.string().min(1).max(64).optional(),
  queueEntryId: uuidSchema,
  clipId: uuidSchema,
  mediaUrl: z.string().min(1),
  mediaType: mediaKindSchema,
  mediaSource: mediaSourceSchema.optional(),
  title: z.string().min(1).max(255),
  durationMs: z
    .number()
    .int()
    .min(MIN_VIDEO_DURATION_SEC * 1000)
    .max(MAX_VIDEO_DURATION_SEC * 1000),
  sender: mediaSenderSchema,
  serverTimeMs: epochMsSchema,
  startAtMs: epochMsSchema,
});
export type PlaybackPayload = z.infer<typeof playbackPayloadFieldsSchema>;

export const wsServerAuthOkSchema = z.object({
  type: z.literal("auth:ok"),
  user: userPublicSchema,
  defaultRoomId: uuidSchema,
  serverTimeMs: epochMsSchema,
});

export const wsServerErrorSchema = z.object({
  type: z.literal("error"),
  code: z.string().min(1),
  message: z.string().min(1),
});

export const wsServerPresenceUpdateSchema = z.object({
  type: z.literal("presence:update"),
  userId: uuidSchema,
  username: usernameSchema,
  status: presenceStatusSchema,
  devices: z.array(clientDeviceKindSchema).optional(),
  roomId: uuidSchema.nullable(),
  roomIds: z.array(uuidSchema).optional(),
  /** True when clients should display the online presence toast notification. */
  notifyToast: z.boolean(),
  /** True when the user's presence audio (SFX + TTS) is flap-muted, while still showing the toast. */
  muteSound: z.boolean().optional(),
  /** True when only TTS should be suppressed (SFX still plays) due to presence flapping. */
  muteTts: z.boolean().optional(),
  serverTimeMs: epochMsSchema,
});

export const wsServerRoomLeftSchema = z.object({
  type: z.literal("room:left"),
  roomId: uuidSchema,
  serverTimeMs: epochMsSchema,
});

export const wsServerRoomPresenceSchema = z.object({
  type: z.literal("room:presence"),
  roomId: uuidSchema,
  roomName: z.string().min(1).max(64).optional(),
  userId: uuidSchema,
  username: usernameSchema,
  action: z.enum(["joined", "left"]),
  muteSound: z.boolean().optional(),
  serverTimeMs: epochMsSchema,
});

export const wsServerRoomEjectedSchema = z.object({
  type: z.literal("room:ejected"),
  roomId: uuidSchema,
  action: z.enum(["kicked", "banned"]),
  reason: z.string().max(240).optional(),
  serverTimeMs: epochMsSchema,
});

export const wsServerRoomDeletedSchema = z.object({
  type: z.literal("room:deleted"),
  roomId: uuidSchema,
  serverTimeMs: epochMsSchema,
});

export const wsServerRoomStateSchema = z.object({
  type: z.literal("room:state"),
  room: roomSummarySchema,
  members: z.array(roomMemberSchema),
  queue: z.array(queueEntrySchema),
  nowPlaying: playbackPayloadFieldsSchema.nullable(),
  activePlaybacks: z.array(playbackPayloadFieldsSchema).optional(),
  voteSkip: voteSkipStateSchema.nullable().optional(),
  chatMessages: z.array(chatMessageSchema).optional(),
  radioNowPlaying: z.string().max(255).nullable().optional(),
  serverTimeMs: epochMsSchema,
});

export const wsServerQueueStateSchema = z.object({
  type: z.literal("queue:state"),
  roomId: uuidSchema,
  queue: z.array(queueEntrySchema),
  serverTimeMs: epochMsSchema,
});

export const wsServerPlaybackPrepareSchema = playbackPayloadFieldsSchema.extend({
  type: z.literal("playback:prepare"),
});

export const wsServerPlaybackStartSchema = playbackPayloadFieldsSchema.extend({
  type: z.literal("playback:start"),
});

export const wsServerPlaybackSkipSchema = z.object({
  type: z.literal("playback:skip"),
  roomId: uuidSchema,
  queueEntryId: uuidSchema,
  skippedBy: mediaSenderSchema,
  serverTimeMs: epochMsSchema,
});

export const wsServerPlaybackClearSchema = z.object({
  type: z.literal("playback:clear"),
  roomId: uuidSchema,
  clearedBy: mediaSenderSchema,
  serverTimeMs: epochMsSchema,
});

export const wsServerVoteSkipStateSchema = z.object({
  type: z.literal("playback:vote_skip_state"),
  roomId: uuidSchema,
  queueEntryId: uuidSchema,
  votes: z.number().int().min(0),
  required: z.number().int().min(1),
  voterUserIds: z.array(uuidSchema),
  serverTimeMs: epochMsSchema,
});

export const wsServerRoomNudgeSchema = z.object({
  type: z.literal("room:nudge"),
  roomId: uuidSchema,
  from: mediaSenderSchema,
  serverTimeMs: epochMsSchema,
});

export const wsServerRoomSignalSchema = z.object({
  type: z.literal("room:signal"),
  roomId: uuidSchema,
  kind: roomSignalKindSchema,
  from: mediaSenderSchema,
  serverTimeMs: epochMsSchema,
});

export const wsServerRoomInviteSchema = z.object({
  type: z.literal("room:invite"),
  inviteId: uuidSchema,
  fromRoomId: uuidSchema,
  fromRoomName: z.string().min(1).max(64),
  from: mediaSenderSchema,
  targetRoom: roomSummarySchema,
  radioNowPlaying: z.string().max(255).nullable().optional(),
  ttlMs: z.number().int().positive(),
  serverTimeMs: epochMsSchema,
});
export type WsServerRoomInvite = z.infer<typeof wsServerRoomInviteSchema>;

export const wsServerSyncPongSchema = z.object({
  type: z.literal("sync:pong"),
  clientTimeMs: epochMsSchema,
  serverTimeMs: epochMsSchema,
});

export const wsServerMediaStatusSchema = z.object({
  type: z.literal("media:status"),
  jobId: uuidSchema,
  roomId: uuidSchema,
  submittedByUserId: uuidSchema,
  status: mediaProcessingStatusSchema,
  stage: mediaProcessingStageSchema.optional(),
  title: z.string().min(1).max(255).optional(),
  mediaItemId: uuidSchema.optional(),
  queueEntryId: uuidSchema.optional(),
  errorMessage: z.string().max(500).optional(),
  serverTimeMs: epochMsSchema,
});
export type WsServerMediaStatus = z.infer<typeof wsServerMediaStatusSchema>;

export const wsServerClientUpdateAvailableSchema = z.object({
  type: z.literal("client:update_available"),
  version: z.string().min(1).max(32),
  notes: z.string().max(4000).optional(),
  mandatory: z.boolean(),
  publishedAt: isoDateStringSchema,
});

export const wsServerChatMessageSchema = z.object({
  type: z.literal("chat:message"),
  message: chatMessageSchema,
  serverTimeMs: epochMsSchema,
});

export const wsServerLiveStartSchema = z.object({
  type: z.literal("live:start"),
  roomId: uuidSchema,
  streamId: uuidSchema,
  kind: liveStreamKindSchema,
  mimeType: z.string().min(3).max(120),
  title: z.string().trim().max(120).optional(),
  sender: mediaSenderSchema,
  startedAtMs: epochMsSchema,
  maxDurationMs: z.number().int().positive(),
  serverTimeMs: epochMsSchema,
});

export const wsServerLiveChunkSchema = z.object({
  type: z.literal("live:chunk"),
  roomId: uuidSchema,
  streamId: uuidSchema,
  seq: z.number().int().nonnegative(),
  data: z.string().min(1).max(700_000),
  micLevel: z.number().min(0).max(1).optional(),
  serverTimeMs: epochMsSchema,
});

export const wsServerLiveStopSchema = z.object({
  type: z.literal("live:stop"),
  roomId: uuidSchema,
  streamId: uuidSchema,
  reason: liveStreamStopReasonSchema.optional(),
  serverTimeMs: epochMsSchema,
});

export const wsServerRadioNowPlayingSchema = z.object({
  type: z.literal("radio:now_playing"),
  roomId: uuidSchema,
  stationName: z.string().min(1).max(120),
  trackTitle: z.string().max(255).nullable(),
  serverTimeMs: epochMsSchema,
});

export const wsServerUserUpdatedSchema = z.object({
  type: z.literal("user:updated"),
  userId: uuidSchema,
  username: usernameSchema,
  avatarClosedUrl: z.string().min(1).nullable(),
  avatarOpenUrl: z.string().min(1).nullable(),
  serverTimeMs: epochMsSchema,
});

export const serverWsMessageSchema = z.discriminatedUnion("type", [
  wsServerAuthOkSchema,
  wsServerErrorSchema,
  wsServerPresenceUpdateSchema,
  wsServerRoomStateSchema,
  wsServerRoomLeftSchema,
  wsServerRoomPresenceSchema,
  wsServerRoomEjectedSchema,
  wsServerRoomDeletedSchema,
  wsServerQueueStateSchema,
  wsServerPlaybackPrepareSchema,
  wsServerPlaybackStartSchema,
  wsServerPlaybackSkipSchema,
  wsServerPlaybackClearSchema,
  wsServerVoteSkipStateSchema,
  wsServerRoomNudgeSchema,
  wsServerRoomSignalSchema,
  wsServerRoomInviteSchema,
  wsServerSyncPongSchema,
  wsServerMediaStatusSchema,
  wsServerClientUpdateAvailableSchema,
  wsServerChatMessageSchema,
  wsServerLiveStartSchema,
  wsServerLiveChunkSchema,
  wsServerLiveStopSchema,
  wsServerRadioNowPlayingSchema,
  wsServerUserUpdatedSchema,
]);
export type ServerWsMessage = z.infer<typeof serverWsMessageSchema>;

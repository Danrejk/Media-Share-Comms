import { z } from "zod";
import {
  MAX_VIDEO_DURATION_SEC,
  MAX_VOICE_DURATION_SEC,
  MIN_ROOM_CLIP_LIMIT_SEC,
  MIN_ROOM_VOICE_LIMIT_SEC,
} from "../constants.js";
import {
  clientDeviceKindSchema,
  isoDateStringSchema,
  presenceStatusSchema,
  roomPasswordSchema,
  userRoleSchema,
  usernameSchema,
  uuidSchema,
} from "./common.js";
import { radioStationSchema, roomKindSchema } from "./radio.js";

export const roomNameSchema = z
  .string()
  .trim()
  .min(2, "Room name must be at least 2 characters")
  .max(48, "Room name must be at most 48 characters");

export const roomMaxClipSecSchema = z
  .number()
  .int()
  .min(
    MIN_ROOM_CLIP_LIMIT_SEC,
    `Room clip limit must be at least ${MIN_ROOM_CLIP_LIMIT_SEC}s`,
  )
  .max(
    MAX_VIDEO_DURATION_SEC,
    `Room clip limit cannot exceed ${MAX_VIDEO_DURATION_SEC}s`,
  );

export const roomMaxVoiceSecSchema = z
  .number()
  .int()
  .min(
    MIN_ROOM_VOICE_LIMIT_SEC,
    `Room voice limit must be at least ${MIN_ROOM_VOICE_LIMIT_SEC}s`,
  )
  .max(
    MAX_VOICE_DURATION_SEC,
    `Room voice limit cannot exceed ${MAX_VOICE_DURATION_SEC}s`,
  );

export const roomSummarySchema = z.object({
  id: uuidSchema,
  slug: z.string().min(1).max(64),
  name: roomNameSchema,
  isDefault: z.boolean(),
  hasPassword: z.boolean(),
  ownerId: uuidSchema.nullable(),
  maxClipSec: roomMaxClipSecSchema,
  maxVoiceSec: roomMaxVoiceSecSchema.default(MAX_VOICE_DURATION_SEC),
  fifoQueue: z.boolean().default(false),
  kind: roomKindSchema.default("standard"),
  radioStation: radioStationSchema.nullable().default(null),
  memberCount: z.number().int().min(0),
  createdAt: isoDateStringSchema,
});
export type RoomSummary = z.infer<typeof roomSummarySchema>;

export const roomMemberSchema = z.object({
  userId: uuidSchema,
  username: usernameSchema,
  role: userRoleSchema,
  status: presenceStatusSchema,
  devices: z.array(clientDeviceKindSchema).optional(),
  isRoomOwner: z.boolean(),
  joinedAt: isoDateStringSchema,
  avatarClosedUrl: z.string().min(1).nullable().optional(),
  avatarOpenUrl: z.string().min(1).nullable().optional(),
});
export type RoomMember = z.infer<typeof roomMemberSchema>;

export const listRoomsResponseSchema = z.object({
  rooms: z.array(roomSummarySchema),
});
export type ListRoomsResponse = z.infer<typeof listRoomsResponseSchema>;

export const createRoomRequestSchema = z
  .object({
    name: roomNameSchema,
    password: roomPasswordSchema.optional(),
    maxClipSec: roomMaxClipSecSchema.default(MAX_VIDEO_DURATION_SEC),
    maxVoiceSec: roomMaxVoiceSecSchema.default(MAX_VOICE_DURATION_SEC),
    fifoQueue: z.boolean().default(false),
    kind: roomKindSchema.default("standard"),
    radioStation: radioStationSchema.nullable().optional(),
  })
  .superRefine((data, ctx) => {
    if (data.kind === "radio" && !data.radioStation) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["radioStation"],
        message: "Radio channel requires a selected radio station",
      });
    }
    if (data.kind === "standard" && data.radioStation) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["radioStation"],
        message: "Standard channel cannot have a radio station attached",
      });
    }
  });
export type CreateRoomRequest = z.infer<typeof createRoomRequestSchema>;

export const createRoomResponseSchema = z.object({
  room: roomSummarySchema,
});
export type CreateRoomResponse = z.infer<typeof createRoomResponseSchema>;

export const roomIdParamsSchema = z.object({
  roomId: uuidSchema,
});
export type RoomIdParams = z.infer<typeof roomIdParamsSchema>;

export const joinRoomRequestSchema = z.object({
  password: roomPasswordSchema.optional(),
});
export type JoinRoomRequest = z.infer<typeof joinRoomRequestSchema>;

export const joinRoomResponseSchema = z.object({
  room: roomSummarySchema,
  members: z.array(roomMemberSchema),
});
export type JoinRoomResponse = z.infer<typeof joinRoomResponseSchema>;

export const updateRoomSettingsRequestSchema = z
  .object({
    name: roomNameSchema.optional(),
    maxClipSec: roomMaxClipSecSchema.optional(),
    maxVoiceSec: roomMaxVoiceSecSchema.optional(),
    fifoQueue: z.boolean().optional(),
    /** Pass string to set/change password, null to make room open, omit to keep unchanged. */
    password: roomPasswordSchema.nullable().optional(),
    /** Replace pinned radio station on a radio channel. */
    radioStation: radioStationSchema.optional(),
  })
  .refine(
    (data) =>
      data.name !== undefined ||
      data.maxClipSec !== undefined ||
      data.maxVoiceSec !== undefined ||
      data.fifoQueue !== undefined ||
      data.password !== undefined ||
      data.radioStation !== undefined,
    { message: "At least one room setting must be provided" },
  );
export type UpdateRoomSettingsRequest = z.infer<
  typeof updateRoomSettingsRequestSchema
>;

export const updateRoomSettingsResponseSchema = z.object({
  room: roomSummarySchema,
});
export type UpdateRoomSettingsResponse = z.infer<
  typeof updateRoomSettingsResponseSchema
>;

export const deleteRoomResponseSchema = z.object({
  ok: z.literal(true),
  roomId: uuidSchema,
});
export type DeleteRoomResponse = z.infer<typeof deleteRoomResponseSchema>;

export const skipClipRequestSchema = z.object({
  queueEntryId: uuidSchema.optional(),
});
export type SkipClipRequest = z.infer<typeof skipClipRequestSchema>;

export const moderationTargetRequestSchema = z.object({
  userId: uuidSchema,
  reason: z.string().trim().max(240).optional(),
});
export type ModerationTargetRequest = z.infer<
  typeof moderationTargetRequestSchema
>;

export const kickUserRequestSchema = moderationTargetRequestSchema;
export type KickUserRequest = z.infer<typeof kickUserRequestSchema>;

export const banUserRequestSchema = moderationTargetRequestSchema;
export type BanUserRequest = z.infer<typeof banUserRequestSchema>;

export const moderationActionResponseSchema = z.object({
  ok: z.literal(true),
  roomId: uuidSchema,
});
export type ModerationActionResponse = z.infer<
  typeof moderationActionResponseSchema
>;

export const roomBanEntrySchema = z.object({
  roomId: uuidSchema,
  userId: uuidSchema,
  username: usernameSchema,
  bannedByUserId: uuidSchema.nullable(),
  bannedByUsername: usernameSchema.nullable(),
  reason: z.string().nullable(),
  createdAt: isoDateStringSchema,
});
export type RoomBanEntry = z.infer<typeof roomBanEntrySchema>;

export const listRoomBansResponseSchema = z.object({
  roomId: uuidSchema,
  bans: z.array(roomBanEntrySchema),
});
export type ListRoomBansResponse = z.infer<typeof listRoomBansResponseSchema>;

export const roomBanUserParamsSchema = z.object({
  roomId: uuidSchema,
  userId: uuidSchema,
});
export type RoomBanUserParams = z.infer<typeof roomBanUserParamsSchema>;

export const roomQueueEntryParamsSchema = z.object({
  roomId: uuidSchema,
  entryId: uuidSchema,
});
export type RoomQueueEntryParams = z.infer<typeof roomQueueEntryParamsSchema>;

export const cancelQueueEntryResponseSchema = z.object({
  ok: z.literal(true),
  roomId: uuidSchema,
  queueEntryId: uuidSchema,
});
export type CancelQueueEntryResponse = z.infer<
  typeof cancelQueueEntryResponseSchema
>;

export const voteSkipRequestSchema = z.object({
  queueEntryId: uuidSchema.optional(),
});
export type VoteSkipRequest = z.infer<typeof voteSkipRequestSchema>;

export const voteSkipStateSchema = z.object({
  roomId: uuidSchema,
  queueEntryId: uuidSchema,
  votes: z.number().int().min(0),
  required: z.number().int().min(1),
  voterUserIds: z.array(uuidSchema),
});
export type VoteSkipState = z.infer<typeof voteSkipStateSchema>;

export const voteSkipResponseSchema = z.object({
  ok: z.literal(true),
  roomId: uuidSchema,
  queueEntryId: uuidSchema,
  votes: z.number().int().min(0),
  required: z.number().int().min(1),
  skipped: z.boolean(),
  alreadyVoted: z.boolean(),
});
export type VoteSkipResponse = z.infer<typeof voteSkipResponseSchema>;

export const roomNudgeResponseSchema = z.object({
  ok: z.literal(true),
  roomId: uuidSchema,
  cooldownSec: z.number().int().positive(),
  nextAllowedAtMs: z.number().int().nonnegative(),
});
export type RoomNudgeResponse = z.infer<typeof roomNudgeResponseSchema>;

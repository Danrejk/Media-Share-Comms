import type { ChatAudioAttachment, RadioStation } from "@media-share/shared";
import {
  MAX_VIDEO_DURATION_SEC,
  MAX_VOICE_DURATION_SEC,
} from "@media-share/shared";
import {
  bigint,
  boolean,
  index,
  integer,
  jsonb,
  pgEnum,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uuid,
  varchar,
} from "drizzle-orm/pg-core";

export const userRoleEnum = pgEnum("user_role", ["admin", "user"]);
export const mediaKindEnum = pgEnum("media_kind", [
  "video",
  "image",
  "gif",
  "audio",
]);
export const mediaSourceEnum = pgEnum("media_source", [
  "upload",
  "link",
  "recording",
]);
export const queueStatusEnum = pgEnum("queue_status", [
  "queued",
  "playing",
  "played",
  "skipped",
  "failed",
]);
export const roomKindEnum = pgEnum("room_kind", ["standard", "radio"]);

export const users = pgTable("users", {
  id: uuid("id").defaultRandom().primaryKey(),
  username: varchar("username", { length: 32 }).notNull().unique(),
  /** Argon2id password hash — plaintext passwords are never persisted. */
  passwordHash: text("password_hash").notNull(),
  role: userRoleEnum("role").notNull().default("user"),
  avatarClosedPath: text("avatar_closed_path"),
  avatarOpenPath: text("avatar_open_path"),
  avatarUpdatedAt: timestamp("avatar_updated_at", { withTimezone: true }),
  createdAt: timestamp("created_at", { withTimezone: true })
    .notNull()
    .defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true })
    .notNull()
    .defaultNow(),
});

export const sessions = pgTable(
  "sessions",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    /** SHA-256 hash of the bearer session token. */
    tokenHash: text("token_hash").notNull().unique(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    index("sessions_user_id_idx").on(table.userId),
    index("sessions_expires_at_idx").on(table.expiresAt),
  ],
);

/**
 * Singleton row (id = 1) storing global server access settings,
 * including the Argon2id hash of the server registration password.
 */
export const serverSettings = pgTable("server_settings", {
  id: integer("id").primaryKey().default(1),
  joinPasswordHash: text("join_password_hash").notNull(),
  updatedByUserId: uuid("updated_by_user_id").references(() => users.id, {
    onDelete: "set null",
  }),
  updatedAt: timestamp("updated_at", { withTimezone: true })
    .notNull()
    .defaultNow(),
});

export const rooms = pgTable("rooms", {
  id: uuid("id").defaultRandom().primaryKey(),
  slug: varchar("slug", { length: 64 }).notNull().unique(),
  name: varchar("name", { length: 64 }).notNull(),
  isDefault: boolean("is_default").notNull().default(false),
  /** Optional Argon2id room password hash (null means open room). */
  passwordHash: text("password_hash"),
  ownerId: uuid("owner_id").references(() => users.id, {
    onDelete: "set null",
  }),
  maxClipSec: integer("max_clip_sec").notNull().default(MAX_VIDEO_DURATION_SEC),
  maxVoiceSec: integer("max_voice_sec").notNull().default(MAX_VOICE_DURATION_SEC),
  fifoQueue: boolean("fifo_queue").notNull().default(false),
  kind: roomKindEnum("kind").notNull().default("standard"),
  radioStation: jsonb("radio_station").$type<RadioStation | null>().default(null),
  createdAt: timestamp("created_at", { withTimezone: true })
    .notNull()
    .defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true })
    .notNull()
    .defaultNow(),
});

export const roomMembers = pgTable(
  "room_members",
  {
    roomId: uuid("room_id")
      .notNull()
      .references(() => rooms.id, { onDelete: "cascade" }),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    joinedAt: timestamp("joined_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    primaryKey({ columns: [table.roomId, table.userId] }),
    index("room_members_user_id_idx").on(table.userId),
  ],
);

export const roomBans = pgTable(
  "room_bans",
  {
    roomId: uuid("room_id")
      .notNull()
      .references(() => rooms.id, { onDelete: "cascade" }),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    bannedByUserId: uuid("banned_by_user_id").references(() => users.id, {
      onDelete: "set null",
    }),
    reason: text("reason"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [primaryKey({ columns: [table.roomId, table.userId] })],
);

export const mediaItems = pgTable(
  "media_items",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    roomId: uuid("room_id")
      .notNull()
      .references(() => rooms.id, { onDelete: "cascade" }),
    uploadedByUserId: uuid("uploaded_by_user_id").references(() => users.id, {
      onDelete: "set null",
    }),
    kind: mediaKindEnum("kind").notNull(),
    source: mediaSourceEnum("source").notNull(),
    sourceUrl: text("source_url"),
    title: varchar("title", { length: 255 }).notNull(),
    /** Relative path inside MEDIA_STORAGE_DIR for safe serving & cleanup. */
    filePath: text("file_path").notNull(),
    mimeType: varchar("mime_type", { length: 128 }).notNull(),
    /** Size in bytes on disk, used to enforce the 2 GB retention quota. */
    sizeBytes: bigint("size_bytes", { mode: "number" }).notNull(),
    durationMs: integer("duration_ms").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    /** Expiration timestamp for 24h automatic disk retention cleanup. */
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    deletedAt: timestamp("deleted_at", { withTimezone: true }),
  },
  (table) => [
    index("media_items_room_created_idx").on(table.roomId, table.createdAt),
    index("media_items_expires_at_idx").on(table.expiresAt),
  ],
);

export const queueEntries = pgTable(
  "queue_entries",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    roomId: uuid("room_id")
      .notNull()
      .references(() => rooms.id, { onDelete: "cascade" }),
    mediaItemId: uuid("media_item_id")
      .notNull()
      .references(() => mediaItems.id, { onDelete: "cascade" }),
    submittedByUserId: uuid("submitted_by_user_id").references(() => users.id, {
      onDelete: "set null",
    }),
    position: integer("position").notNull(),
    status: queueStatusEnum("status").notNull().default("queued"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    startedAt: timestamp("started_at", { withTimezone: true }),
    endedAt: timestamp("ended_at", { withTimezone: true }),
  },
  (table) => [
    index("queue_entries_room_status_pos_idx").on(
      table.roomId,
      table.status,
      table.position,
    ),
    index("queue_entries_room_created_idx").on(table.roomId, table.createdAt),
  ],
);

export const chatMessages = pgTable(
  "chat_messages",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    roomId: uuid("room_id")
      .notNull()
      .references(() => rooms.id, { onDelete: "cascade" }),
    senderUserId: uuid("sender_user_id").references(() => users.id, {
      onDelete: "set null",
    }),
    text: text("text").notNull().default(""),
    audio: jsonb("audio").$type<ChatAudioAttachment | null>(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    index("chat_messages_room_created_idx").on(table.roomId, table.createdAt),
  ],
);

export const radioStationHistory = pgTable(
  "radio_station_history",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    roomId: uuid("room_id")
      .notNull()
      .references(() => rooms.id, { onDelete: "cascade" }),
    station: jsonb("station").$type<RadioStation>().notNull(),
    playedByUsername: varchar("played_by_username", { length: 32 }),
    playedAt: timestamp("played_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    index("radio_station_history_room_played_idx").on(
      table.roomId,
      table.playedAt,
    ),
  ],
);

export type UserRow = typeof users.$inferSelect;
export type SessionRow = typeof sessions.$inferSelect;
export type ServerSettingsRow = typeof serverSettings.$inferSelect;
export type RoomRow = typeof rooms.$inferSelect;
export type RoomMemberRow = typeof roomMembers.$inferSelect;
export type RoomBanRow = typeof roomBans.$inferSelect;
export type MediaItemRow = typeof mediaItems.$inferSelect;
export type QueueEntryRow = typeof queueEntries.$inferSelect;
export type ChatMessageRow = typeof chatMessages.$inferSelect;
export type RadioStationHistoryRow = typeof radioStationHistory.$inferSelect;

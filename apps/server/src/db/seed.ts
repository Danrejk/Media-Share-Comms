import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  DEFAULT_ROOM_NAME,
  DEFAULT_ROOM_SLUG,
  MAX_VIDEO_DURATION_SEC,
  MAX_VOICE_DURATION_SEC,
  RADIO_MAP_ROOM_NAME,
  RADIO_MAP_ROOM_SLUG,
} from "@media-share/shared";
import argon2 from "argon2";
import { eq, sql } from "drizzle-orm";
import { loadEnv, type AppEnv } from "../config/env.js";
import { POLISH_RADIO_PRESETS } from "../modules/radio/radioBrowserClient.js";
import { createDatabase, type AppDatabase } from "./index.js";
import { rooms, serverSettings, users } from "./schema.js";

const __filename = fileURLToPath(import.meta.url);

export interface SeedResult {
  serverPasswordInitialized: boolean;
  adminBootstrapped: boolean;
  adminUserId: string | null;
  defaultRoomCreated: boolean;
  defaultRoomId: string;
  radioMapRoomCreated: boolean;
  radioMapRoomId: string;
}

/**
 * Idempotently ensures the permanent "Radio Mapa" room exists.
 * Kept `isDefault: false` so `Główny` remains the sole default auto-join room.
 */
export async function ensureRadioMapRoom(
  db: AppDatabase,
  ownerId: string | null = null,
): Promise<{ created: boolean; roomId: string }> {
  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS radio_station_history (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      room_id uuid NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
      station jsonb NOT NULL,
      played_by_username varchar(32),
      played_at timestamptz NOT NULL DEFAULT now()
    )
  `);
  await db.execute(sql`
    CREATE INDEX IF NOT EXISTS radio_station_history_room_played_idx
      ON radio_station_history (room_id, played_at DESC)
  `);

  const existing = await db
    .select({ id: rooms.id, name: rooms.name })
    .from(rooms)
    .where(eq(rooms.slug, RADIO_MAP_ROOM_SLUG))
    .limit(1);

  if (existing[0]) {
    if (existing[0].name !== RADIO_MAP_ROOM_NAME) {
      await db
        .update(rooms)
        .set({ name: RADIO_MAP_ROOM_NAME, updatedAt: new Date() })
        .where(eq(rooms.id, existing[0].id));
    }
    return { created: false, roomId: existing[0].id };
  }

  const defaultStation = POLISH_RADIO_PRESETS[0]?.fallback ?? null;
  const inserted = await db
    .insert(rooms)
    .values({
      slug: RADIO_MAP_ROOM_SLUG,
      name: RADIO_MAP_ROOM_NAME,
      isDefault: false,
      passwordHash: null,
      ownerId,
      maxClipSec: MAX_VIDEO_DURATION_SEC,
      maxVoiceSec: MAX_VOICE_DURATION_SEC,
      fifoQueue: false,
      kind: "radio",
      radioStation: defaultStation,
    })
    .onConflictDoNothing({ target: rooms.slug })
    .returning({ id: rooms.id });

  if (inserted[0]) {
    return { created: true, roomId: inserted[0].id };
  }

  const refetched = await db
    .select({ id: rooms.id })
    .from(rooms)
    .where(eq(rooms.slug, RADIO_MAP_ROOM_SLUG))
    .limit(1);
  if (!refetched[0]) {
    throw new Error(`Failed to resolve radio map room "${RADIO_MAP_ROOM_NAME}"`);
  }
  return { created: false, roomId: refetched[0].id };
}

/**
 * Idempotently bootstraps:
 * 1. Optional initial admin account from ADMIN_USERNAME / ADMIN_PASSWORD
 *    (if omitted, the first user registered via /api/auth/register gets admin).
 * 2. Singleton server_settings row (Argon2id hash of SERVER_JOIN_PASSWORD).
 * 3. Default "Główny" room.
 */
export async function runSeed(
  db: AppDatabase,
  env: Pick<
    AppEnv,
    "SERVER_JOIN_PASSWORD" | "ADMIN_USERNAME" | "ADMIN_PASSWORD"
  >,
): Promise<SeedResult> {
  let adminBootstrapped = false;
  let adminUserId: string | null = null;

  if (env.ADMIN_USERNAME && env.ADMIN_PASSWORD) {
    const existingAdmin = await db
      .select({ id: users.id })
      .from(users)
      .where(eq(users.username, env.ADMIN_USERNAME))
      .limit(1);

    if (existingAdmin[0]) {
      adminUserId = existingAdmin[0].id;
    } else {
      const passwordHash = await argon2.hash(env.ADMIN_PASSWORD, {
        type: argon2.argon2id,
      });
      const insertedAdmin = await db
        .insert(users)
        .values({
          username: env.ADMIN_USERNAME,
          passwordHash,
          role: "admin",
        })
        .onConflictDoNothing({ target: users.username })
        .returning({ id: users.id });

      if (insertedAdmin[0]) {
        adminUserId = insertedAdmin[0].id;
        adminBootstrapped = true;
      } else {
        const refetched = await db
          .select({ id: users.id })
          .from(users)
          .where(eq(users.username, env.ADMIN_USERNAME))
          .limit(1);
        adminUserId = refetched[0]?.id ?? null;
      }
    }
  }

  let serverPasswordInitialized = false;
  const existingSettings = await db
    .select({ id: serverSettings.id })
    .from(serverSettings)
    .where(eq(serverSettings.id, 1))
    .limit(1);

  if (existingSettings.length === 0) {
    const joinPasswordHash = await argon2.hash(env.SERVER_JOIN_PASSWORD, {
      type: argon2.argon2id,
    });
    await db
      .insert(serverSettings)
      .values({
        id: 1,
        joinPasswordHash,
        updatedByUserId: adminUserId,
      })
      .onConflictDoNothing({ target: serverSettings.id });
    serverPasswordInitialized = true;
  }

  let defaultRoomCreated = false;
  const existingRoom = await db
    .select({ id: rooms.id })
    .from(rooms)
    .where(eq(rooms.slug, DEFAULT_ROOM_SLUG))
    .limit(1);

  let defaultRoomId: string;
  if (existingRoom[0]) {
    defaultRoomId = existingRoom[0].id;
  } else {
    const inserted = await db
      .insert(rooms)
      .values({
        slug: DEFAULT_ROOM_SLUG,
        name: DEFAULT_ROOM_NAME,
        isDefault: true,
        passwordHash: null,
        ownerId: adminUserId,
        maxClipSec: MAX_VIDEO_DURATION_SEC,
        maxVoiceSec: MAX_VOICE_DURATION_SEC,
      })
      .onConflictDoNothing({ target: rooms.slug })
      .returning({ id: rooms.id });

    if (inserted[0]) {
      defaultRoomId = inserted[0].id;
      defaultRoomCreated = true;
    } else {
      const refetched = await db
        .select({ id: rooms.id })
        .from(rooms)
        .where(eq(rooms.slug, DEFAULT_ROOM_SLUG))
        .limit(1);
      if (!refetched[0]) {
        throw new Error(`Failed to resolve default room "${DEFAULT_ROOM_NAME}"`);
      }
      defaultRoomId = refetched[0].id;
    }
  }

  const radioMap = await ensureRadioMapRoom(db, adminUserId);

  return {
    serverPasswordInitialized,
    adminBootstrapped,
    adminUserId,
    defaultRoomCreated,
    defaultRoomId,
    radioMapRoomCreated: radioMap.created,
    radioMapRoomId: radioMap.roomId,
  };
}

const isDirectExecution =
  process.argv[1] !== undefined &&
  path.resolve(process.argv[1]) === path.resolve(__filename);

if (isDirectExecution) {
  const env = loadEnv();
  const dbCtx = createDatabase(env.DATABASE_URL);
  runSeed(dbCtx.db, env)
    .then((result) => {
      console.log("[db:seed] Seed completed:", JSON.stringify(result));
    })
    .catch((err: unknown) => {
      console.error("[db:seed] Seed failed:", err);
      process.exitCode = 1;
    })
    .finally(async () => {
      await dbCtx.close();
    });
}

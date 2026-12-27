import { DEFAULT_ROOM_SLUG } from "@media-share/shared";
import type { AvatarPhase, UserRole } from "@media-share/shared";
import { and, eq, gt, lte, ne, sql } from "drizzle-orm";
import type { AppDatabase } from "../../db/index.js";
import {
  roomMembers,
  rooms,
  serverSettings,
  sessions,
  users,
} from "../../db/schema.js";

const FIRST_ADMIN_ADVISORY_LOCK_KEY = 8_842_101;

export interface AuthUserRecord {
  id: string;
  username: string;
  passwordHash: string;
  role: UserRole;
  avatarClosedPath?: string | null;
  avatarOpenPath?: string | null;
  avatarUpdatedAt?: Date | null;
  createdAt: Date;
}

export interface SessionWithUserRecord {
  sessionId: string;
  expiresAt: Date;
  user: Omit<AuthUserRecord, "passwordHash">;
}

export interface RegisterTransactionParams {
  username: string;
  passwordHash: string;
  tokenHash: string;
  expiresAt: Date;
}

export interface RegisterTransactionResult {
  user: Omit<AuthUserRecord, "passwordHash">;
  sessionId: string;
}

export interface AuthRepository {
  getServerJoinPasswordHash(): Promise<string | null>;
  updateServerJoinPasswordHash(
    joinPasswordHash: string,
    updatedByUserId: string,
    updatedAt: Date,
  ): Promise<Date>;
  findUserByUsername(username: string): Promise<AuthUserRecord | null>;
  findUserById?(userId: string): Promise<Omit<AuthUserRecord, "passwordHash"> | null>;
  updateUsername?(
    userId: string,
    username: string,
    updatedAt: Date,
  ): Promise<Omit<AuthUserRecord, "passwordHash"> | { conflict: true } | null>;
  updateUserAvatarPath?(
    userId: string,
    phase: AvatarPhase,
    filePath: string | null,
    updatedAt: Date,
  ): Promise<{
    user: Omit<AuthUserRecord, "passwordHash">;
    previousPath: string | null;
  } | null>;
  findSessionWithUser(
    tokenHash: string,
    now: Date,
  ): Promise<SessionWithUserRecord | null>;
  createSession(
    userId: string,
    tokenHash: string,
    expiresAt: Date,
  ): Promise<{ id: string }>;
  deleteSession(sessionId: string): Promise<void>;
  deleteExpiredSessions?(now: Date): Promise<number>;
  registerUserWithFirstAdminRule(
    params: RegisterTransactionParams,
  ): Promise<RegisterTransactionResult | { conflict: true }>;
}

export function createDrizzleAuthRepository(db: AppDatabase): AuthRepository {
  return {
    async getServerJoinPasswordHash(): Promise<string | null> {
      const rows = await db
        .select({ joinPasswordHash: serverSettings.joinPasswordHash })
        .from(serverSettings)
        .where(eq(serverSettings.id, 1))
        .limit(1);
      return rows[0]?.joinPasswordHash ?? null;
    },

    async updateServerJoinPasswordHash(
      joinPasswordHash: string,
      updatedByUserId: string,
      updatedAt: Date,
    ): Promise<Date> {
      const rows = await db
        .insert(serverSettings)
        .values({
          id: 1,
          joinPasswordHash,
          updatedByUserId,
          updatedAt,
        })
        .onConflictDoUpdate({
          target: serverSettings.id,
          set: {
            joinPasswordHash,
            updatedByUserId,
            updatedAt,
          },
        })
        .returning({ updatedAt: serverSettings.updatedAt });
      return rows[0]?.updatedAt ?? updatedAt;
    },

    async findUserByUsername(username: string): Promise<AuthUserRecord | null> {
      const rows = await db
        .select({
          id: users.id,
          username: users.username,
          passwordHash: users.passwordHash,
          role: users.role,
          avatarClosedPath: users.avatarClosedPath,
          avatarOpenPath: users.avatarOpenPath,
          avatarUpdatedAt: users.avatarUpdatedAt,
          createdAt: users.createdAt,
        })
        .from(users)
        .where(eq(users.username, username))
        .limit(1);
      return rows[0] ?? null;
    },

    async findUserById(
      userId: string,
    ): Promise<Omit<AuthUserRecord, "passwordHash"> | null> {
      const rows = await db
        .select({
          id: users.id,
          username: users.username,
          role: users.role,
          avatarClosedPath: users.avatarClosedPath,
          avatarOpenPath: users.avatarOpenPath,
          avatarUpdatedAt: users.avatarUpdatedAt,
          createdAt: users.createdAt,
        })
        .from(users)
        .where(eq(users.id, userId))
        .limit(1);
      return rows[0] ?? null;
    },

    async updateUsername(
      userId: string,
      username: string,
      updatedAt: Date,
    ): Promise<Omit<AuthUserRecord, "passwordHash"> | { conflict: true } | null> {
      const existing = await db
        .select({ id: users.id })
        .from(users)
        .where(and(eq(users.username, username), ne(users.id, userId)))
        .limit(1);
      if (existing.length > 0) {
        return { conflict: true };
      }

      const rows = await db
        .update(users)
        .set({ username, updatedAt })
        .where(eq(users.id, userId))
        .returning({
          id: users.id,
          username: users.username,
          role: users.role,
          avatarClosedPath: users.avatarClosedPath,
          avatarOpenPath: users.avatarOpenPath,
          avatarUpdatedAt: users.avatarUpdatedAt,
          createdAt: users.createdAt,
        });
      return rows[0] ?? null;
    },

    async updateUserAvatarPath(
      userId: string,
      phase: AvatarPhase,
      filePath: string | null,
      updatedAt: Date,
    ): Promise<{
      user: Omit<AuthUserRecord, "passwordHash">;
      previousPath: string | null;
    } | null> {
      const currentRows = await db
        .select({
          avatarClosedPath: users.avatarClosedPath,
          avatarOpenPath: users.avatarOpenPath,
        })
        .from(users)
        .where(eq(users.id, userId))
        .limit(1);
      const current = currentRows[0];
      if (!current) {
        return null;
      }

      const previousPath =
        phase === "closed" ? current.avatarClosedPath : current.avatarOpenPath;

      const rows = await db
        .update(users)
        .set(
          phase === "closed"
            ? { avatarClosedPath: filePath, avatarUpdatedAt: updatedAt, updatedAt }
            : { avatarOpenPath: filePath, avatarUpdatedAt: updatedAt, updatedAt },
        )
        .where(eq(users.id, userId))
        .returning({
          id: users.id,
          username: users.username,
          role: users.role,
          avatarClosedPath: users.avatarClosedPath,
          avatarOpenPath: users.avatarOpenPath,
          avatarUpdatedAt: users.avatarUpdatedAt,
          createdAt: users.createdAt,
        });

      const updated = rows[0];
      if (!updated) {
        return null;
      }
      return { user: updated, previousPath };
    },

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

    async createSession(
      userId: string,
      tokenHash: string,
      expiresAt: Date,
    ): Promise<{ id: string }> {
      const rows = await db
        .insert(sessions)
        .values({
          userId,
          tokenHash,
          expiresAt,
        })
        .returning({ id: sessions.id });

      const inserted = rows[0];
      if (!inserted) {
        throw new Error("Failed to create session");
      }
      return inserted;
    },

    async deleteSession(sessionId: string): Promise<void> {
      await db.delete(sessions).where(eq(sessions.id, sessionId));
    },

    async deleteExpiredSessions(now: Date): Promise<number> {
      const result = await db
        .delete(sessions)
        .where(lte(sessions.expiresAt, now));
      return typeof result === "object" &&
        result !== null &&
        "rowCount" in result &&
        typeof (result as { rowCount?: unknown }).rowCount === "number"
        ? (result as { rowCount: number }).rowCount
        : 0;
    },

    async registerUserWithFirstAdminRule(
      params: RegisterTransactionParams,
    ): Promise<RegisterTransactionResult | { conflict: true }> {
      return db.transaction(async (tx) => {
        await tx.execute(
          sql`SELECT pg_advisory_xact_lock(${FIRST_ADMIN_ADVISORY_LOCK_KEY})`,
        );

        const existingUser = await tx
          .select({ id: users.id })
          .from(users)
          .where(eq(users.username, params.username))
          .limit(1);

        if (existingUser.length > 0) {
          return { conflict: true as const };
        }

        const existingAdmins = await tx
          .select({ id: users.id })
          .from(users)
          .where(eq(users.role, "admin"))
          .limit(1);

        const assignedRole: UserRole =
          existingAdmins.length === 0 ? "admin" : "user";

        const insertedUsers = await tx
          .insert(users)
          .values({
            username: params.username,
            passwordHash: params.passwordHash,
            role: assignedRole,
          })
          .returning({
            id: users.id,
            username: users.username,
            role: users.role,
            avatarClosedPath: users.avatarClosedPath,
            avatarOpenPath: users.avatarOpenPath,
            avatarUpdatedAt: users.avatarUpdatedAt,
            createdAt: users.createdAt,
          });

        const user = insertedUsers[0];
        if (!user) {
          throw new Error("Failed to insert user");
        }

        const insertedSessions = await tx
          .insert(sessions)
          .values({
            userId: user.id,
            tokenHash: params.tokenHash,
            expiresAt: params.expiresAt,
          })
          .returning({ id: sessions.id });

        const session = insertedSessions[0];
        if (!session) {
          throw new Error("Failed to create session during registration");
        }

        const defaultRooms = await tx
          .select({ id: rooms.id })
          .from(rooms)
          .where(eq(rooms.isDefault, true))
          .limit(1);

        let defaultRoomId = defaultRooms[0]?.id;
        if (!defaultRoomId) {
          const fallbackRooms = await tx
            .select({ id: rooms.id })
            .from(rooms)
            .where(eq(rooms.slug, DEFAULT_ROOM_SLUG))
            .limit(1);
          defaultRoomId = fallbackRooms[0]?.id;
        }

        if (defaultRoomId) {
          await tx
            .insert(roomMembers)
            .values({
              roomId: defaultRoomId,
              userId: user.id,
            })
            .onConflictDoNothing({
              target: [roomMembers.roomId, roomMembers.userId],
            });
        }

        return {
          user,
          sessionId: session.id,
        };
      });
    },
  };
}

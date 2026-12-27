import type {
  AuthResponse,
  AvatarPhase,
  ChangeServerPasswordResponse,
  LoginRequest,
  MeResponse,
  RegisterRequest,
  UpdateProfileResponse,
  UserPublic,
} from "@media-share/shared";
import type { FastifyRequest } from "fastify";
import type { AuthenticatedContext } from "../../types.js";
import { buildUserAvatarUrls } from "./avatars.js";
import {
  computeSessionExpiry,
  extractAuthToken,
  generateSessionToken,
  hashPassword,
  hashSessionToken,
  isUniqueViolationError,
  verifyPassword,
} from "./crypto.js";
import type { AuthRepository } from "./repository.js";

export const SERVER_VERSION = "0.1.0";
export const SESSION_CACHE_MAX_ENTRIES = 256;
export const SESSION_CACHE_TTL_MS = 15_000;

export class AuthServiceError extends Error {
  readonly statusCode: number;
  readonly code: string;

  constructor(statusCode: number, code: string, message: string) {
    super(message);
    this.name = "AuthServiceError";
    this.statusCode = statusCode;
    this.code = code;
  }
}

export interface AuthServiceConfig {
  sessionTtlDays: number;
  latestClientVersion: string;
  now?: () => number;
  sessionCacheTtlMs?: number;
  sessionCacheMaxEntries?: number;
}

export interface AuthService {
  authenticateToken(token: string): Promise<AuthenticatedContext | null>;
  authenticateRequest(
    request: FastifyRequest,
  ): Promise<AuthenticatedContext | null>;
  register(input: RegisterRequest): Promise<AuthResponse>;
  login(input: LoginRequest): Promise<AuthResponse>;
  logout(sessionId: string): Promise<{ ok: true }>;
  getMe(user: UserPublic): MeResponse;
  changeServerPassword(
    actor: UserPublic,
    newServerPassword: string,
  ): Promise<ChangeServerPasswordResponse>;
  updateProfile(
    userId: string,
    username: string,
  ): Promise<UpdateProfileResponse>;
  updateAvatar(
    userId: string,
    phase: AvatarPhase,
    filePath: string | null,
  ): Promise<{ user: UserPublic; previousPath: string | null }>;
  getAvatarFilePath(
    userId: string,
    phase: AvatarPhase,
  ): Promise<string | null>;
}

function toUserPublic(record: {
  id: string;
  username: string;
  role: "admin" | "user";
  avatarClosedPath?: string | null;
  avatarOpenPath?: string | null;
  avatarUpdatedAt?: Date | null;
  createdAt: Date;
}): UserPublic {
  const { avatarClosedUrl, avatarOpenUrl } = buildUserAvatarUrls(record);
  return {
    id: record.id,
    username: record.username,
    role: record.role,
    createdAt: record.createdAt.toISOString(),
    avatarClosedUrl,
    avatarOpenUrl,
  };
}

interface CachedSessionEntry {
  tokenHash: string;
  sessionId: string;
  userId: string;
  value: AuthenticatedContext;
  cachedUntilMs: number;
}

export function createAuthService(
  repo: AuthRepository,
  config: AuthServiceConfig,
): AuthService {
  const getNowMs = config.now ?? (() => Date.now());
  const sessionCacheTtlMs = config.sessionCacheTtlMs ?? SESSION_CACHE_TTL_MS;
  const sessionCacheMaxEntries =
    config.sessionCacheMaxEntries ?? SESSION_CACHE_MAX_ENTRIES;
  const sessionCache = new Map<string, CachedSessionEntry>();
  const sessionIdToTokenHash = new Map<string, string>();

  function deleteCachedSession(tokenHash: string): void {
    const entry = sessionCache.get(tokenHash);
    if (!entry) {
      return;
    }
    sessionCache.delete(tokenHash);
    sessionIdToTokenHash.delete(entry.sessionId);
  }

  function invalidateSessionById(sessionId: string): void {
    const tokenHash = sessionIdToTokenHash.get(sessionId);
    if (tokenHash !== undefined) {
      deleteCachedSession(tokenHash);
    }
  }

  function invalidateUserSessions(userId: string): void {
    for (const [tokenHash, entry] of sessionCache.entries()) {
      if (entry.userId === userId) {
        sessionCache.delete(tokenHash);
        sessionIdToTokenHash.delete(entry.sessionId);
      }
    }
  }

  async function authenticateToken(
    token: string,
  ): Promise<AuthenticatedContext | null> {
    if (!token || token.trim().length === 0) {
      return null;
    }

    const nowMs = getNowMs();
    const tokenHash = hashSessionToken(token);
    const cached = sessionCache.get(tokenHash);
    if (cached) {
      if (nowMs < cached.cachedUntilMs) {
        // Refresh LRU order on cache hit
        sessionCache.delete(tokenHash);
        sessionCache.set(tokenHash, cached);
        return cached.value;
      }
      deleteCachedSession(tokenHash);
    }

    const session = await repo.findSessionWithUser(
      tokenHash,
      new Date(nowMs),
    );
    if (!session) {
      return null;
    }

    const value: AuthenticatedContext = {
      sessionId: session.sessionId,
      user: toUserPublic(session.user),
    };

    const cachedUntilMs = Math.min(
      nowMs + sessionCacheTtlMs,
      session.expiresAt.getTime(),
    );
    if (
      sessionCacheMaxEntries > 0 &&
      sessionCacheTtlMs > 0 &&
      cachedUntilMs > nowMs
    ) {
      deleteCachedSession(tokenHash);
      while (sessionCache.size >= sessionCacheMaxEntries) {
        const oldestKey = sessionCache.keys().next().value;
        if (oldestKey === undefined) {
          break;
        }
        deleteCachedSession(oldestKey);
      }
      sessionCache.set(tokenHash, {
        tokenHash,
        sessionId: session.sessionId,
        userId: session.user.id,
        value,
        cachedUntilMs,
      });
      sessionIdToTokenHash.set(session.sessionId, tokenHash);
    }

    return value;
  }

  return {
    authenticateToken,

    async authenticateRequest(
      request: FastifyRequest,
    ): Promise<AuthenticatedContext | null> {
      const token = extractAuthToken(request);
      if (!token) {
        return null;
      }
      return authenticateToken(token);
    },

    async register(input: RegisterRequest): Promise<AuthResponse> {
      const joinPasswordHash = await repo.getServerJoinPasswordHash();
      if (!joinPasswordHash) {
        throw new AuthServiceError(
          503,
          "SERVER_NOT_INITIALIZED",
          "Server join password has not been initialized",
        );
      }

      const serverPasswordValid = await verifyPassword(
        joinPasswordHash,
        input.serverPassword,
      );
      if (!serverPasswordValid) {
        throw new AuthServiceError(
          403,
          "INVALID_SERVER_PASSWORD",
          "Invalid server join password",
        );
      }

      const existing = await repo.findUserByUsername(input.username);
      if (existing) {
        throw new AuthServiceError(
          409,
          "USERNAME_TAKEN",
          "Username is already registered",
        );
      }

      const passwordHash = await hashPassword(input.password);
      const token = generateSessionToken();
      const tokenHash = hashSessionToken(token);
      const expiresAt = computeSessionExpiry(
        config.sessionTtlDays,
        getNowMs(),
      );

      let result;
      try {
        result = await repo.registerUserWithFirstAdminRule({
          username: input.username,
          passwordHash,
          tokenHash,
          expiresAt,
        });
      } catch (err: unknown) {
        if (isUniqueViolationError(err)) {
          throw new AuthServiceError(
            409,
            "USERNAME_TAKEN",
            "Username is already registered",
          );
        }
        throw err;
      }

      if ("conflict" in result) {
        throw new AuthServiceError(
          409,
          "USERNAME_TAKEN",
          "Username is already registered",
        );
      }

      return {
        token,
        expiresAt: expiresAt.toISOString(),
        user: toUserPublic(result.user),
      };
    },

    async login(input: LoginRequest): Promise<AuthResponse> {
      const user = await repo.findUserByUsername(input.username);
      if (!user) {
        throw new AuthServiceError(
          401,
          "INVALID_CREDENTIALS",
          "Invalid username or password",
        );
      }

      const passwordValid = await verifyPassword(
        user.passwordHash,
        input.password,
      );
      if (!passwordValid) {
        throw new AuthServiceError(
          401,
          "INVALID_CREDENTIALS",
          "Invalid username or password",
        );
      }

      const token = generateSessionToken();
      const tokenHash = hashSessionToken(token);
      const expiresAt = computeSessionExpiry(
        config.sessionTtlDays,
        getNowMs(),
      );

      await repo.createSession(user.id, tokenHash, expiresAt);

      return {
        token,
        expiresAt: expiresAt.toISOString(),
        user: toUserPublic(user),
      };
    },

    async logout(sessionId: string): Promise<{ ok: true }> {
      await repo.deleteSession(sessionId);
      invalidateSessionById(sessionId);
      return { ok: true };
    },

    getMe(user: UserPublic): MeResponse {
      return {
        user,
        serverVersion: SERVER_VERSION,
        latestClientVersion: config.latestClientVersion,
      };
    },

    async changeServerPassword(
      actor: UserPublic,
      newServerPassword: string,
    ): Promise<ChangeServerPasswordResponse> {
      if (actor.role !== "admin") {
        throw new AuthServiceError(
          403,
          "FORBIDDEN",
          "Only server administrators can change the server password",
        );
      }

      const nextHash = await hashPassword(newServerPassword);
      const updatedAt = await repo.updateServerJoinPasswordHash(
        nextHash,
        actor.id,
        new Date(getNowMs()),
      );

      return {
        ok: true,
        updatedAt: updatedAt.toISOString(),
      };
    },

    async updateProfile(
      userId: string,
      username: string,
    ): Promise<UpdateProfileResponse> {
      if (!repo.updateUsername) {
        throw new AuthServiceError(
          501,
          "NOT_IMPLEMENTED",
          "Profile updates are not supported",
        );
      }

      let updated;
      try {
        updated = await repo.updateUsername(
          userId,
          username,
          new Date(getNowMs()),
        );
      } catch (err: unknown) {
        if (isUniqueViolationError(err)) {
          throw new AuthServiceError(
            409,
            "USERNAME_TAKEN",
            "Ten login jest już zajęty",
          );
        }
        throw err;
      }

      if (!updated) {
        throw new AuthServiceError(404, "USER_NOT_FOUND", "User not found");
      }
      if ("conflict" in updated) {
        throw new AuthServiceError(
          409,
          "USERNAME_TAKEN",
          "Ten login jest już zajęty",
        );
      }

      invalidateUserSessions(userId);
      return {
        user: toUserPublic(updated),
      };
    },

    async updateAvatar(
      userId: string,
      phase: AvatarPhase,
      filePath: string | null,
    ): Promise<{ user: UserPublic; previousPath: string | null }> {
      if (!repo.updateUserAvatarPath) {
        throw new AuthServiceError(
          501,
          "NOT_IMPLEMENTED",
          "Avatar updates are not supported",
        );
      }

      const result = await repo.updateUserAvatarPath(
        userId,
        phase,
        filePath,
        new Date(getNowMs()),
      );
      if (!result) {
        throw new AuthServiceError(404, "USER_NOT_FOUND", "User not found");
      }

      invalidateUserSessions(userId);
      return {
        user: toUserPublic(result.user),
        previousPath: result.previousPath,
      };
    },

    async getAvatarFilePath(
      userId: string,
      phase: AvatarPhase,
    ): Promise<string | null> {
      if (!repo.findUserById) {
        return null;
      }
      const user = await repo.findUserById(userId);
      if (!user) {
        return null;
      }
      return phase === "closed"
        ? (user.avatarClosedPath ?? null)
        : (user.avatarOpenPath ?? null);
    },
  };
}

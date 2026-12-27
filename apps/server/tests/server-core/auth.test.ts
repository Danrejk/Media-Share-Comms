import {
  authResponseSchema,
  changeServerPasswordResponseSchema,
  logoutResponseSchema,
  meResponseSchema,
} from "@media-share/shared";
import Fastify, { type FastifyRequest } from "fastify";
import { afterEach, describe, expect, it } from "vitest";
import {
  createAuthService,
  extractAuthToken,
  generateSessionToken,
  hashSessionToken,
  registerAuthRoutes,
} from "../../src/modules/auth/index.js";
import type { ServerAuthBridge } from "../../src/types.js";
import { InMemoryStore } from "./helpers/in-memory-store.js";

describe("auth crypto & token extraction helpers", () => {
  it("generates 64-char hex tokens and hashes them deterministically with SHA-256", () => {
    const tokenA = generateSessionToken();
    const tokenB = generateSessionToken();

    expect(tokenA).toMatch(/^[0-9a-f]{64}$/);
    expect(tokenB).toMatch(/^[0-9a-f]{64}$/);
    expect(tokenA).not.toBe(tokenB);

    const hashA1 = hashSessionToken(tokenA);
    const hashA2 = hashSessionToken(tokenA);
    expect(hashA1).toMatch(/^[0-9a-f]{64}$/);
    expect(hashA1).toBe(hashA2);
    expect(hashA1).not.toBe(tokenA);
  });

  it("extracts Bearer tokens and falls back to ?token= ONLY on GET/HEAD requests", () => {
    const bearerReq = {
      method: "POST",
      headers: { authorization: "Bearer header_token_123456" },
      query: { token: "query_token_ignored" },
      url: "/api/auth/logout?token=query_token_ignored",
    } as unknown as FastifyRequest;
    expect(extractAuthToken(bearerReq)).toBe("header_token_123456");

    const getQueryReq = {
      method: "GET",
      headers: {},
      query: { token: "stream_token_123456" },
      url: "/api/media/abc?token=stream_token_123456",
    } as unknown as FastifyRequest;
    expect(extractAuthToken(getQueryReq)).toBe("stream_token_123456");

    const headQueryReq = {
      method: "HEAD",
      headers: {},
      query: { token: "stream_token_123456" },
      url: "/api/media/abc?token=stream_token_123456",
    } as unknown as FastifyRequest;
    expect(extractAuthToken(headQueryReq)).toBe("stream_token_123456");

    const postQueryReq = {
      method: "POST",
      headers: {},
      query: { token: "stream_token_123456" },
      url: "/api/auth/logout?token=stream_token_123456",
    } as unknown as FastifyRequest;
    expect(extractAuthToken(postQueryReq)).toBeNull();
  });
});

describe("Auth REST module", () => {
  const openApps: Array<ReturnType<typeof Fastify>> = [];

  afterEach(async () => {
    while (openApps.length > 0) {
      const app = openApps.pop();
      if (app) {
        await app.close();
      }
    }
  });

  async function setupAuthApp(options?: {
    serverPassword?: string;
    adminUser?: { username: string; password: string };
    latestClientVersion?: string;
    now?: () => number;
  }) {
    const store = new InMemoryStore(options?.now);
    const seeded = await store.seedDefaults({
      serverPassword: options?.serverPassword ?? "join-secret-123",
      adminUser: options?.adminUser,
    });

    const app = Fastify({ logger: false });
    openApps.push(app);

    const authBridge: ServerAuthBridge = {
      authenticateRequest: async () => null,
    };

    const authService = createAuthService(store, {
      sessionTtlDays: 30,
      latestClientVersion: options?.latestClientVersion ?? "0.2.0",
      now: options?.now,
    });

    registerAuthRoutes(app, authService, authBridge);
    await app.ready();

    return { app, store, authBridge, seeded };
  }

  it("promotes the first registered user to admin when no admin exists, auto-joins Główny, and assigns user role to subsequent users", async () => {
    const { app, store, seeded } = await setupAuthApp();

    // Reject wrong server password
    const badServerPw = await app.inject({
      method: "POST",
      url: "/api/auth/register",
      payload: {
        username: "first_admin",
        password: "strongpassword1",
        serverPassword: "wrong-password",
      },
    });
    expect(badServerPw.statusCode).toBe(403);
    expect(badServerPw.json().error.code).toBe("INVALID_SERVER_PASSWORD");

    // Register first user -> becomes admin
    const firstRes = await app.inject({
      method: "POST",
      url: "/api/auth/register",
      payload: {
        username: "first_admin",
        password: "strongpassword1",
        serverPassword: "join-secret-123",
      },
    });
    expect(firstRes.statusCode).toBe(201);
    const firstBody = authResponseSchema.parse(firstRes.json());
    expect(firstBody.user.role).toBe("admin");
    expect(firstBody.user.username).toBe("first_admin");

    // Plaintext session token is never stored; only SHA-256 hash is stored
    const storedSessions = [...store.sessions.values()];
    expect(storedSessions).toHaveLength(1);
    expect(storedSessions[0]?.tokenHash).toBe(hashSessionToken(firstBody.token));
    expect(storedSessions[0]?.tokenHash).not.toBe(firstBody.token);

    // User is auto-added to default room Główny
    expect(
      await store.isRoomMember(seeded.defaultRoom.id, firstBody.user.id),
    ).toBe(true);

    // Duplicate username rejected with 409
    const dupRes = await app.inject({
      method: "POST",
      url: "/api/auth/register",
      payload: {
        username: "first_admin",
        password: "anotherpassword",
        serverPassword: "join-secret-123",
      },
    });
    expect(dupRes.statusCode).toBe(409);

    // Register second user -> becomes regular user
    const secondRes = await app.inject({
      method: "POST",
      url: "/api/auth/register",
      payload: {
        username: "second_friend",
        password: "strongpassword2",
        serverPassword: "join-secret-123",
      },
    });
    expect(secondRes.statusCode).toBe(201);
    const secondBody = authResponseSchema.parse(secondRes.json());
    expect(secondBody.user.role).toBe("user");
    expect(
      await store.isRoomMember(seeded.defaultRoom.id, secondBody.user.id),
    ).toBe(true);
  });

  it("does NOT promote the first registered user when a bootstrap admin already exists", async () => {
    const { app } = await setupAuthApp({
      adminUser: { username: "seed_admin", password: "adminpassword1" },
    });

    const res = await app.inject({
      method: "POST",
      url: "/api/auth/register",
      payload: {
        username: "regular_friend",
        password: "friendpassword1",
        serverPassword: "join-secret-123",
      },
    });
    expect(res.statusCode).toBe(201);
    const body = authResponseSchema.parse(res.json());
    expect(body.user.role).toBe("user");
  });

  it("supports login, GET /api/auth/me (via Bearer and ?token=), session expiration, and logout", async () => {
    let fakeNow = 1_797_454_800_000;
    const { app } = await setupAuthApp({
      latestClientVersion: "0.3.1",
      now: () => fakeNow,
    });

    const reg = await app.inject({
      method: "POST",
      url: "/api/auth/register",
      payload: {
        username: "alice_radio",
        password: "password1234",
        serverPassword: "join-secret-123",
      },
    });
    expect(reg.statusCode).toBe(201);

    // Wrong login password -> 401
    const badLogin = await app.inject({
      method: "POST",
      url: "/api/auth/login",
      payload: {
        username: "alice_radio",
        password: "wrongpassword",
      },
    });
    expect(badLogin.statusCode).toBe(401);

    // Valid login -> 200
    const loginRes = await app.inject({
      method: "POST",
      url: "/api/auth/login",
      payload: {
        username: "alice_radio",
        password: "password1234",
      },
    });
    expect(loginRes.statusCode).toBe(200);
    const loginBody = authResponseSchema.parse(loginRes.json());

    // /api/auth/me with Authorization Bearer
    const meBearer = await app.inject({
      method: "GET",
      url: "/api/auth/me",
      headers: { authorization: `Bearer ${loginBody.token}` },
    });
    expect(meBearer.statusCode).toBe(200);
    const meData = meResponseSchema.parse(meBearer.json());
    expect(meData.user.username).toBe("alice_radio");
    expect(meData.serverVersion).toBe("0.1.0");
    expect(meData.latestClientVersion).toBe("0.3.1");

    // /api/auth/me with GET ?token= fallback
    const meQuery = await app.inject({
      method: "GET",
      url: `/api/auth/me?token=${loginBody.token}`,
    });
    expect(meQuery.statusCode).toBe(200);

    // POST /api/auth/logout rejects ?token= query param
    const logoutQuery = await app.inject({
      method: "POST",
      url: `/api/auth/logout?token=${loginBody.token}`,
    });
    expect(logoutQuery.statusCode).toBe(401);

    // POST /api/auth/logout with Bearer deletes session
    const logoutRes = await app.inject({
      method: "POST",
      url: "/api/auth/logout",
      headers: { authorization: `Bearer ${loginBody.token}` },
    });
    expect(logoutRes.statusCode).toBe(200);
    expect(logoutResponseSchema.parse(logoutRes.json())).toEqual({ ok: true });

    // Token no longer valid after logout
    const meAfterLogout = await app.inject({
      method: "GET",
      url: "/api/auth/me",
      headers: { authorization: `Bearer ${loginBody.token}` },
    });
    expect(meAfterLogout.statusCode).toBe(401);

    // Register token expires after 31 days
    const regBody = authResponseSchema.parse(reg.json());
    fakeNow += 31 * 24 * 60 * 60 * 1000;
    const expiredMe = await app.inject({
      method: "GET",
      url: "/api/auth/me",
      headers: { authorization: `Bearer ${regBody.token}` },
    });
    expect(expiredMe.statusCode).toBe(401);
  });

  it("allows only admins to rotate the server join password", async () => {
    const { app } = await setupAuthApp();

    const adminReg = authResponseSchema.parse(
      (
        await app.inject({
          method: "POST",
          url: "/api/auth/register",
          payload: {
            username: "boss_admin",
            password: "adminpassword1",
            serverPassword: "join-secret-123",
          },
        })
      ).json(),
    );

    const userReg = authResponseSchema.parse(
      (
        await app.inject({
          method: "POST",
          url: "/api/auth/register",
          payload: {
            username: "normal_user",
            password: "userpassword1",
            serverPassword: "join-secret-123",
          },
        })
      ).json(),
    );

    // Regular user rejected with 403
    const userAttempt = await app.inject({
      method: "PUT",
      url: "/api/admin/server-password",
      headers: { authorization: `Bearer ${userReg.token}` },
      payload: { newServerPassword: "new-secret-999" },
    });
    expect(userAttempt.statusCode).toBe(403);

    // Admin succeeds
    const adminAttempt = await app.inject({
      method: "PUT",
      url: "/api/admin/server-password",
      headers: { authorization: `Bearer ${adminReg.token}` },
      payload: { newServerPassword: "new-secret-999" },
    });
    expect(adminAttempt.statusCode).toBe(200);
    expect(
      changeServerPasswordResponseSchema.parse(adminAttempt.json()).ok,
    ).toBe(true);

    // Old server password rejected
    const oldPwReg = await app.inject({
      method: "POST",
      url: "/api/auth/register",
      payload: {
        username: "late_friend",
        password: "friendpassword1",
        serverPassword: "join-secret-123",
      },
    });
    expect(oldPwReg.statusCode).toBe(403);

    // New server password accepted
    const newPwReg = await app.inject({
      method: "POST",
      url: "/api/auth/register",
      payload: {
        username: "late_friend",
        password: "friendpassword1",
        serverPassword: "new-secret-999",
      },
    });
    expect(newPwReg.statusCode).toBe(201);
  });

  it("caches authenticated sessions with short TTL and invalidates immediately on logout, profile, and avatar changes", async () => {
    let fakeNow = 1_800_000_000_000;
    const store = new InMemoryStore(() => fakeNow);
    await store.seedDefaults({ serverPassword: "join-secret-123" });

    let sessionLookupCount = 0;
    const origFind = store.findSessionWithUser.bind(store);
    store.findSessionWithUser = async (tokenHash, now) => {
      sessionLookupCount += 1;
      return origFind(tokenHash, now);
    };

    const service = createAuthService(store, {
      sessionTtlDays: 1,
      latestClientVersion: "1.0.0",
      now: () => fakeNow,
      sessionCacheTtlMs: 15_000,
      sessionCacheMaxEntries: 256,
    });

    const reg = await service.register({
      username: "cached_user",
      password: "strongpassword1",
      serverPassword: "join-secret-123",
    });

    const first = await service.authenticateToken(reg.token);
    const second = await service.authenticateToken(reg.token);
    expect(first?.user.username).toBe("cached_user");
    expect(second?.user.username).toBe("cached_user");
    expect(sessionLookupCount).toBe(1);

    // Advance past 15s TTL -> re-queries repository.
    fakeNow += 15_001;
    const afterTtl = await service.authenticateToken(reg.token);
    expect(afterTtl?.user.username).toBe("cached_user");
    expect(sessionLookupCount).toBe(2);

    // updateProfile immediately invalidates cached session.
    await service.updateProfile(reg.user.id, "renamed_user");
    const afterRename = await service.authenticateToken(reg.token);
    expect(afterRename?.user.username).toBe("renamed_user");
    expect(sessionLookupCount).toBe(3);

    // updateAvatar immediately invalidates cached session.
    await service.updateAvatar(reg.user.id, "closed", "avatars/c.webp");
    const afterAvatar = await service.authenticateToken(reg.token);
    expect(afterAvatar?.user.avatarClosedUrl).toContain(`/api/avatars/${reg.user.id}/closed`);
    expect(sessionLookupCount).toBe(4);

    // logout immediately invalidates cached session before TTL elapses.
    await service.logout(afterAvatar!.sessionId);
    const afterLogout = await service.authenticateToken(reg.token);
    expect(afterLogout).toBeNull();
    expect(sessionLookupCount).toBe(5);
  });
});

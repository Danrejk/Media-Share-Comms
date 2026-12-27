import { randomUUID } from "node:crypto";
import websocket from "@fastify/websocket";
import {
  CHAT_RATE_LIMIT_MAX_MESSAGES,
  CHAT_RATE_LIMIT_WINDOW_MS,
  CHAT_ROOM_HISTORY_LIMIT,
  NUDGE_COOLDOWN_MS,
  PREBUFFER_LEAD_MS,
  ROOM_ACK_COOLDOWN_MS,
  ROOM_CALL_COOLDOWN_MS,
  ROOM_SUBSCRIBE_MAX_PER_WINDOW,
  ROOM_SUBSCRIBE_RATE_WINDOW_MS,
  serverWsMessageSchema,
} from "@media-share/shared";
import Fastify from "fastify";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  generateSessionToken,
  hashPassword,
  hashSessionToken,
} from "../../src/modules/auth/index.js";
import {
  WsHub,
  computeVoteSkipThreshold,
  isSemverOlder,
} from "../../src/modules/ws/index.js";
import { ServerEventBus } from "../../src/types.js";
import {
  FakeWsSocket,
  InMemoryStore,
  flushMicrotasks,
  waitForCondition,
} from "./helpers/in-memory-store.js";

describe("semver version comparison", () => {
  it("detects strictly older client versions accurately", () => {
    expect(isSemverOlder("0.1.0", "0.2.0")).toBe(true);
    expect(isSemverOlder("0.1.9", "0.1.10")).toBe(true);
    expect(isSemverOlder("v0.1.0-alpha.1", "0.1.0")).toBe(true);
    expect(isSemverOlder("0.1.0-alpha.1", "0.1.0-beta.1")).toBe(true);

    expect(isSemverOlder("0.2.0", "0.2.0")).toBe(false);
    expect(isSemverOlder("0.3.0", "0.2.0")).toBe(false);
    expect(isSemverOlder("1.0.0", "0.9.9")).toBe(false);
    expect(isSemverOlder("invalid", "0.2.0")).toBe(false);
  });
});

describe("WebSocket Hub: auth, presence, clock sync, moderation, media:status & FIFO scheduler", () => {
  const hubsToShutdown: WsHub[] = [];

  afterEach(() => {
    while (hubsToShutdown.length > 0) {
      hubsToShutdown.pop()?.shutdown();
    }
    vi.useRealTimers();
  });

  async function setupWsEnv(options?: {
    latestClientVersion?: string;
    authTimeoutMs?: number;
  }) {
    const store = new InMemoryStore(() => Date.now());
    const { defaultRoom } = await store.seedDefaults();
    const events = new ServerEventBus();
    const hub = new WsHub({
      repo: store,
      events,
      latestClientVersion: options?.latestClientVersion ?? "0.2.0",
      authTimeoutMs: options?.authTimeoutMs ?? 5000,
    });
    hubsToShutdown.push(hub);

    async function createUserWithToken(
      username: string,
      role: "admin" | "user" = "user",
    ) {
      const id = randomUUID();
      const nowDate = new Date(Date.now());
      store.users.set(id, {
        id,
        username,
        passwordHash: await hashPassword("password1234"),
        role,
        createdAt: nowDate,
      });
      const token = generateSessionToken();
      await store.createSession(
        id,
        hashSessionToken(token),
        new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
      );
      return { id, username, role, token };
    }

    return { store, defaultRoom, events, hub, createUserWithToken };
  }

  it("rejects invalid auth tokens, handles auth timeout, sends auth:ok + update_available + room:state, and skips auto-join if banned", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-16T22:00:00.000Z"));

    const { store, defaultRoom, hub, createUserWithToken } = await setupWsEnv({
      latestClientVersion: "0.2.0",
      authTimeoutMs: 3000,
    });
    const alice = await createUserWithToken("alice", "admin");
    const bannedUser = await createUserWithToken("banned_bob", "user");

    // 1. Invalid token -> error + socket closed
    const badSock = new FakeWsSocket();
    hub.handleConnection(badSock);
    badSock.receive({
      type: "auth",
      token: "0123456789abcdef0123456789abcdef",
    });
    await flushMicrotasks();
    expect(badSock.closed).toBe(true);
    expect(badSock.closeCode).toBe(4001);
    expect(
      badSock
        .messages()
        .some((m) => m.type === "error" && m.code === "INVALID_TOKEN"),
    ).toBe(true);

    // 2. Auth timeout closes idle unauthenticated socket
    const idleSock = new FakeWsSocket();
    hub.handleConnection(idleSock);
    await vi.advanceTimersByTimeAsync(3000);
    expect(idleSock.closed).toBe(true);
    expect(
      idleSock
        .messages()
        .some((m) => m.type === "error" && m.code === "AUTH_TIMEOUT"),
    ).toBe(true);

    // 3. Valid auth with older clientVersion receives auth:ok, client:update_available, room:state
    const aliceSock = new FakeWsSocket();
    hub.handleConnection(aliceSock);
    aliceSock.receive({
      type: "auth",
      token: alice.token,
      clientVersion: "0.1.0",
    });
    await flushMicrotasks();

    const aliceMsgs = aliceSock.messages();
    expect(aliceMsgs.map((m) => m.type)).toEqual([
      "auth:ok",
      "client:update_available",
      "room:state",
    ]);
    const authOk = aliceMsgs[0];
    expect(authOk?.type === "auth:ok" && authOk.defaultRoomId).toBe(
      defaultRoom.id,
    );
    const updateMsg = aliceMsgs[1];
    expect(
      updateMsg?.type === "client:update_available" && updateMsg.version,
    ).toBe("0.2.0");

    // 4. Banned user from Główny gets auth:ok, NO update_available (current version), NO room:state
    await store.banUserFromRoom({
      roomId: defaultRoom.id,
      userId: bannedUser.id,
      bannedByUserId: alice.id,
      reason: "Banned from default",
      now: new Date(Date.now()),
    });

    const bannedSock = new FakeWsSocket();
    hub.handleConnection(bannedSock);
    bannedSock.receive({
      type: "auth",
      token: bannedUser.token,
      clientVersion: "0.2.0",
    });
    await flushMicrotasks();

    const bannedMsgs = bannedSock.messages();
    expect(bannedMsgs.map((m) => m.type)).toEqual(["auth:ok"]);
  });

  it("tracks online/afk/offline presence with MSN/GG notifyToast on offline<->online transitions to other users", async () => {
    const { defaultRoom, hub, createUserWithToken } = await setupWsEnv();
    const alice = await createUserWithToken("alice", "admin");
    const bob = await createUserWithToken("bob", "user");

    const aliceSock = new FakeWsSocket();
    hub.handleConnection(aliceSock);
    aliceSock.receive({ type: "auth", token: alice.token });
    await flushMicrotasks();
    aliceSock.clearMessages();

    // Bob comes online (offline -> online): Alice receives presence:update with notifyToast=true
    const bobSock1 = new FakeWsSocket();
    hub.handleConnection(bobSock1);
    bobSock1.receive({ type: "auth", token: bob.token });
    await flushMicrotasks();

    const alicePresenceMsgs = aliceSock
      .messages()
      .filter((m) => m.type === "presence:update");
    expect(alicePresenceMsgs).toHaveLength(1);
    expect(alicePresenceMsgs[0]).toMatchObject({
      type: "presence:update",
      userId: bob.id,
      username: "bob",
      status: "online",
      roomId: defaultRoom.id,
      notifyToast: true,
    });
    // Bob himself does NOT receive a toast for his own login
    expect(
      bobSock1.messages().some((m) => m.type === "presence:update"),
    ).toBe(false);

    // Bob opens a second socket -> notifyToast MUST be false
    aliceSock.clearMessages();
    const bobSock2 = new FakeWsSocket();
    hub.handleConnection(bobSock2);
    bobSock2.receive({ type: "auth", token: bob.token });
    await flushMicrotasks();

    expect(
      aliceSock.messages().find((m) => m.type === "presence:update"),
    ).toMatchObject({
      type: "presence:update",
      userId: bob.id,
      status: "online",
      notifyToast: false,
    });

    // Bob switches to AFK -> notifyToast=false
    aliceSock.clearMessages();
    bobSock1.receive({ type: "presence:set", status: "afk" });
    await flushMicrotasks();
    expect(hub.getUserPresence(bob.id)).toBe("afk");
    expect(aliceSock.messages()[0]).toMatchObject({
      type: "presence:update",
      userId: bob.id,
      status: "afk",
      notifyToast: false,
    });

    // Bob switches back to online from AFK -> notifyToast=false
    aliceSock.clearMessages();
    bobSock1.receive({ type: "presence:set", status: "online" });
    await flushMicrotasks();
    expect(hub.getUserPresence(bob.id)).toBe("online");
    expect(
      aliceSock.messages().find((m) => m.type === "presence:update"),
    ).toMatchObject({
      type: "presence:update",
      userId: bob.id,
      status: "online",
      notifyToast: false,
    });

    // Closing bobSock1 keeps Bob online because bobSock2 is still open
    aliceSock.clearMessages();
    bobSock1.disconnect();
    expect(hub.getUserPresence(bob.id)).toBe("online");
    expect(aliceSock.messages()).toHaveLength(0);

    // Closing bobSock2 marks Bob offline with notifyToast=true
    bobSock2.disconnect();
    expect(hub.getUserPresence(bob.id)).toBe("offline");
    expect(aliceSock.messages()[0]).toMatchObject({
      type: "presence:update",
      userId: bob.id,
      status: "offline",
      roomId: null,
      notifyToast: true,
    });
  });

  it("answers sync:ping immediately with sync:pong carrying clientTimeMs and serverTimeMs", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_797_454_800_123);

    const { hub } = await setupWsEnv();
    const sock = new FakeWsSocket();
    hub.handleConnection(sock);

    sock.receive({ type: "sync:ping", clientTimeMs: 1_797_454_800_100 });
    const msgs = sock.messages();
    expect(msgs).toHaveLength(1);
    expect(msgs[0]).toEqual({
      type: "sync:pong",
      clientTimeMs: 1_797_454_800_100,
      serverTimeMs: 1_797_454_800_123,
    });
  });

  it("forwards media:status events to all sockets in roomId and to submittedByUserId without duplicates", async () => {
    const { store, defaultRoom, events, hub, createUserWithToken } =
      await setupWsEnv();
    const sender = await createUserWithToken("clip_sender");
    const watcher = await createUserWithToken("room_watcher");
    const outsider = await createUserWithToken("other_room_user");

    const otherRoom = await store.createRoom({
      slug: "other-room",
      name: "Other Room",
      passwordHash: null,
      ownerId: outsider.id,
      maxClipSec: 60,
    });

    const senderSock = new FakeWsSocket();
    const watcherSock = new FakeWsSocket();
    const outsiderSock = new FakeWsSocket();
    for (const [sock, u] of [
      [senderSock, sender],
      [watcherSock, watcher],
      [outsiderSock, outsider],
    ] as const) {
      hub.handleConnection(sock);
      sock.receive({ type: "auth", token: u.token });
    }
    outsiderSock.receive({ type: "room:leave", roomId: defaultRoom.id });
    outsiderSock.receive({ type: "room:join", roomId: otherRoom.id });
    await flushMicrotasks();

    senderSock.clearMessages();
    watcherSock.clearMessages();
    outsiderSock.clearMessages();

    // Case 1: sender is IN defaultRoom -> sender and watcher each get it ONCE; outsider does NOT
    const jobId = randomUUID();
    events.emit("media:status", {
      type: "media:status",
      jobId,
      roomId: defaultRoom.id,
      submittedByUserId: sender.id,
      status: "processing",
      stage: "downloading",
      title: "Funny Cat",
      serverTimeMs: Date.now(),
    });

    expect(senderSock.messages()).toHaveLength(1);
    expect(watcherSock.messages()).toHaveLength(1);
    expect(outsiderSock.messages()).toHaveLength(0);

    // Case 2: sender switches to otherRoom -> still receives status for their submission in defaultRoom!
    senderSock.receive({ type: "room:join", roomId: otherRoom.id });
    await flushMicrotasks();
    senderSock.clearMessages();
    watcherSock.clearMessages();
    outsiderSock.clearMessages();

    events.emit("media:status", {
      type: "media:status",
      jobId,
      roomId: defaultRoom.id,
      submittedByUserId: sender.id,
      status: "failed",
      errorMessage: "Download failed",
      serverTimeMs: Date.now(),
    });

    expect(senderSock.messages()).toHaveLength(1);
    expect(watcherSock.messages()).toHaveLength(1);
    expect(outsiderSock.messages()).toHaveLength(0);
  });

  it("handles room:join (password check, owner bypass, banned check), room:leave, and WS mod:ban / admin protection", async () => {
    const { store, hub, createUserWithToken } = await setupWsEnv();
    const admin = await createUserWithToken("boss_admin", "admin");
    const owner = await createUserWithToken("vip_owner", "user");
    const guest = await createUserWithToken("vip_guest", "user");

    const vipRoom = await store.createRoom({
      slug: "vip-lounge",
      name: "VIP Lounge",
      passwordHash: await hashPassword("vip-pass"),
      ownerId: owner.id,
      maxClipSec: 30,
    });

    const adminSock = new FakeWsSocket();
    const ownerSock = new FakeWsSocket();
    const guestSock = new FakeWsSocket();
    for (const [sock, u] of [
      [adminSock, admin],
      [ownerSock, owner],
      [guestSock, guest],
    ] as const) {
      hub.handleConnection(sock);
      sock.receive({ type: "auth", token: u.token });
    }
    await flushMicrotasks();
    adminSock.clearMessages();
    ownerSock.clearMessages();
    guestSock.clearMessages();

    // Guest without password rejected
    guestSock.receive({ type: "room:join", roomId: vipRoom.id });
    await flushMicrotasks();
    expect(
      guestSock
        .messages()
        .some((m) => m.type === "error" && m.code === "INVALID_ROOM_PASSWORD"),
    ).toBe(true);

    // Guest with wrong password rejected
    guestSock.clearMessages();
    guestSock.receive({
      type: "room:join",
      roomId: vipRoom.id,
      password: "wrong",
    });
    await waitForCondition(() => guestSock.messages().length > 0);
    expect(
      guestSock
        .messages()
        .some((m) => m.type === "error" && m.code === "INVALID_ROOM_PASSWORD"),
    ).toBe(true);

    // Guest with right password joins VIP room
    guestSock.clearMessages();
    guestSock.receive({
      type: "room:join",
      roomId: vipRoom.id,
      password: "vip-pass",
    });
    await waitForCondition(() =>
      guestSock
        .messages()
        .some((m) => m.type === "room:state" && m.room.id === vipRoom.id),
    );
    expect(hub.getRoomOnlineCount(vipRoom.id)).toBe(1);

    // Owner joins without password and tries to ban global admin -> rejected
    ownerSock.receive({ type: "room:join", roomId: vipRoom.id });
    await flushMicrotasks();
    expect(hub.getRoomOnlineCount(vipRoom.id)).toBe(2);

    ownerSock.clearMessages();
    ownerSock.receive({
      type: "mod:ban",
      roomId: vipRoom.id,
      targetUserId: admin.id,
    });
    await flushMicrotasks();
    expect(
      ownerSock
        .messages()
        .some((m) => m.type === "error" && m.code === "CANNOT_MODERATE_ADMIN"),
    ).toBe(true);

    // Owner bans guest via WS -> guest ejected from VIP room with ROOM_BANNED (WS stays open for multi-room)
    guestSock.clearMessages();
    ownerSock.receive({
      type: "mod:ban",
      roomId: vipRoom.id,
      targetUserId: guest.id,
      reason: "No VIP invite",
    });
    await flushMicrotasks();
    expect(guestSock.closed).toBe(false);
    expect(hub.getRoomOnlineCount(vipRoom.id)).toBe(1);
    expect(
      guestSock
        .messages()
        .some(
          (m) =>
            m.type === "room:ejected" &&
            m.roomId === vipRoom.id &&
            m.action === "banned",
        ),
    ).toBe(true);
    expect(await store.isUserBanned(vipRoom.id, guest.id)).toBe(true);

    // Owner leaves VIP room -> room count drops to 0
    ownerSock.receive({ type: "room:leave", roomId: vipRoom.id });
    await flushMicrotasks();
    expect(hub.getRoomOnlineCount(vipRoom.id)).toBe(0);
  });

  it("schedules FIFO playback: prepare -> start at +2000ms -> played at +durationMs -> advance next clip", async () => {
    vi.useFakeTimers();
    const T0 = 1_797_454_800_000;
    vi.setSystemTime(T0);

    const { store, defaultRoom, events, hub, createUserWithToken } =
      await setupWsEnv();
    defaultRoom.fifoQueue = true;
    const sender = await createUserWithToken("dj_sender", "admin");
    const listener = await createUserWithToken("listener", "user");

    const senderSock = new FakeWsSocket();
    const listenerSock = new FakeWsSocket();
    hub.handleConnection(senderSock);
    hub.handleConnection(listenerSock);
    senderSock.receive({ type: "auth", token: sender.token });
    listenerSock.receive({ type: "auth", token: listener.token });
    await flushMicrotasks(10);
    senderSock.clearMessages();
    listenerSock.clearMessages();

    // Enqueue Clip 1 (5s video) into idle room
    const clip1 = store.enqueueTestMedia({
      roomId: defaultRoom.id,
      submittedByUserId: sender.id,
      title: "First Banger",
      kind: "video",
      durationMs: 5000,
    });
    events.emit("media:enqueued", {
      roomId: defaultRoom.id,
      queueEntryId: clip1.queueEntry.id,
    });
    await flushMicrotasks(10);

    // DB entry marked playing; both sender AND listener receive queue:state + playback:prepare
    expect(store.queueEntries.get(clip1.queueEntry.id)?.status).toBe("playing");

    for (const sock of [senderSock, listenerSock]) {
      const msgs = sock.messages();
      expect(msgs.map((m) => m.type)).toEqual([
        "queue:state",
        "playback:prepare",
      ]);
      const prepare = msgs[1];
      expect(prepare).toEqual({
        type: "playback:prepare",
        roomId: defaultRoom.id,
        queueEntryId: clip1.queueEntry.id,
        clipId: clip1.mediaItem.id,
        mediaUrl: `/api/media/${clip1.mediaItem.id}`,
        mediaType: "video",
        mediaSource: "upload",
        title: "First Banger",
        durationMs: 5000,
        sender: { id: sender.id, username: "dj_sender" },
        serverTimeMs: T0,
        startAtMs: T0 + PREBUFFER_LEAD_MS,
      });
    }

    // Enqueue Clip 2 (3s gif) while Clip 1 is prebuffering
    senderSock.clearMessages();
    listenerSock.clearMessages();
    const clip2 = store.enqueueTestMedia({
      roomId: defaultRoom.id,
      submittedByUserId: listener.id,
      title: "Second Meme",
      kind: "gif",
      durationMs: 3000,
    });
    events.emit("media:enqueued", {
      roomId: defaultRoom.id,
      queueEntryId: clip2.queueEntry.id,
    });
    await flushMicrotasks(10);

    // Clip 2 stays queued; queue:state broadcast with [Clip 2]
    expect(store.queueEntries.get(clip2.queueEntry.id)?.status).toBe("queued");
    const qMsgs = listenerSock.messages();
    expect(qMsgs).toHaveLength(1);
    expect(qMsgs[0]?.type === "queue:state" && qMsgs[0].queue).toHaveLength(1);

    // Advance by PREBUFFER_LEAD_MS (2000ms) -> playback:start fires with exact startAtMs
    senderSock.clearMessages();
    listenerSock.clearMessages();
    await vi.advanceTimersByTimeAsync(PREBUFFER_LEAD_MS);

    const startMsg = listenerSock.messages()[0];
    expect(startMsg).toEqual({
      type: "playback:start",
      roomId: defaultRoom.id,
      queueEntryId: clip1.queueEntry.id,
      clipId: clip1.mediaItem.id,
      mediaUrl: `/api/media/${clip1.mediaItem.id}`,
      mediaType: "video",
      mediaSource: "upload",
      title: "First Banger",
      durationMs: 5000,
      sender: { id: sender.id, username: "dj_sender" },
      serverTimeMs: T0 + PREBUFFER_LEAD_MS,
      startAtMs: T0 + PREBUFFER_LEAD_MS,
    });

    // Late joiner connecting mid-clip receives room:state with nowPlaying preserving startAtMs
    const lateUser = await createUserWithToken("late_friend");
    const lateSock = new FakeWsSocket();
    hub.handleConnection(lateSock);
    lateSock.receive({ type: "auth", token: lateUser.token });
    await flushMicrotasks(10);
    const lateState = lateSock
      .messages()
      .find((m) => m.type === "room:state");
    expect(lateState?.type === "room:state" && lateState.nowPlaying).toMatchObject(
      {
        queueEntryId: clip1.queueEntry.id,
        startAtMs: T0 + PREBUFFER_LEAD_MS,
      },
    );

    // Advance by Clip 1 duration (5000ms) -> Clip 1 marked played, Clip 2 immediately prepares!
    listenerSock.clearMessages();
    await vi.advanceTimersByTimeAsync(5000);
    await flushMicrotasks(10);

    expect(store.queueEntries.get(clip1.queueEntry.id)?.status).toBe("played");
    expect(store.queueEntries.get(clip1.queueEntry.id)?.endedAt).not.toBeNull();
    expect(store.queueEntries.get(clip2.queueEntry.id)?.status).toBe("playing");

    const clip2Prepare = listenerSock
      .messages()
      .find((m) => m.type === "playback:prepare");
    expect(clip2Prepare).toMatchObject({
      type: "playback:prepare",
      queueEntryId: clip2.queueEntry.id,
      clipId: clip2.mediaItem.id,
      mediaType: "gif",
      durationMs: 3000,
      sender: { id: listener.id, username: "listener" },
      startAtMs: T0 + PREBUFFER_LEAD_MS + 5000 + PREBUFFER_LEAD_MS,
    });

    // Finish Clip 2 (2000ms prebuffer + 3000ms duration) -> room returns to idle
    await vi.advanceTimersByTimeAsync(PREBUFFER_LEAD_MS + 3000);
    await flushMicrotasks(10);
    expect(store.queueEntries.get(clip2.queueEntry.id)?.status).toBe("played");
    expect(hub.getRoomNowPlaying(defaultRoom.id)).toBeNull();
  });

  it("handles WS moderation messages (mod:skip, mod:clear_queue, mod:kick, mod:ban) and cancels prebuffer timers on skip", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_797_454_800_000);

    const { store, defaultRoom, events, hub, createUserWithToken } =
      await setupWsEnv();
    const admin = await createUserWithToken("ws_admin", "admin");
    const regular = await createUserWithToken("ws_regular", "user");

    const adminSock = new FakeWsSocket();
    const regularSock = new FakeWsSocket();
    hub.handleConnection(adminSock);
    hub.handleConnection(regularSock);
    adminSock.receive({ type: "auth", token: admin.token });
    regularSock.receive({ type: "auth", token: regular.token });
    defaultRoom.fifoQueue = true;
    await flushMicrotasks(10);

    const clip1 = store.enqueueTestMedia({
      roomId: defaultRoom.id,
      submittedByUserId: regular.id,
      title: "Skip Me Before Start",
      durationMs: 8000,
    });
    const clip2 = store.enqueueTestMedia({
      roomId: defaultRoom.id,
      submittedByUserId: admin.id,
      title: "Next Up",
      durationMs: 4000,
    });
    events.emit("media:enqueued", {
      roomId: defaultRoom.id,
      queueEntryId: clip1.queueEntry.id,
    });
    await flushMicrotasks(10);

    // Regular user cannot mod:skip
    regularSock.clearMessages();
    regularSock.receive({ type: "mod:skip", roomId: defaultRoom.id });
    await flushMicrotasks(10);
    expect(
      regularSock
        .messages()
        .some((m) => m.type === "error" && m.code === "FORBIDDEN"),
    ).toBe(true);

    // Admin skips Clip 1 DURING the 2000ms prebuffer window -> Clip 1 playback:start must NEVER fire!
    adminSock.clearMessages();
    await vi.advanceTimersByTimeAsync(500);
    adminSock.receive({ type: "mod:skip", roomId: defaultRoom.id });
    await flushMicrotasks(10);

    expect(store.queueEntries.get(clip1.queueEntry.id)?.status).toBe("skipped");
    expect(hub.getRoomNowPlaying(defaultRoom.id)?.queueEntryId).toBe(
      clip2.queueEntry.id,
    );

    // Advance past Clip 1's original startAtMs (1500ms more) -> Clip 1 playback:start does NOT fire
    adminSock.clearMessages();
    await vi.advanceTimersByTimeAsync(1500);
    expect(
      adminSock
        .messages()
        .some(
          (m) =>
            m.type === "playback:start" &&
            m.queueEntryId === clip1.queueEntry.id,
        ),
    ).toBe(false);

    // Advance 500ms more -> Clip 2 playback:start DOES fire
    await vi.advanceTimersByTimeAsync(500);
    expect(
      adminSock
        .messages()
        .some(
          (m) =>
            m.type === "playback:start" &&
            m.queueEntryId === clip2.queueEntry.id,
        ),
    ).toBe(true);

    // Admin clears queue via WS mod:clear_queue
    adminSock.clearMessages();
    adminSock.receive({ type: "mod:clear_queue", roomId: defaultRoom.id });
    await flushMicrotasks(10);
    expect(hub.getRoomNowPlaying(defaultRoom.id)).toBeNull();
    expect(
      adminSock.messages().some((m) => m.type === "playback:clear"),
    ).toBe(true);

    // Admin kicks regular user via WS mod:kick
    regularSock.clearMessages();
    adminSock.receive({
      type: "mod:kick",
      roomId: defaultRoom.id,
      targetUserId: regular.id,
      reason: "AFK spam",
    });
    await flushMicrotasks(10);
    expect(regularSock.closed).toBe(false);
    expect(
      regularSock
        .messages()
        .some(
          (m) =>
            m.type === "room:ejected" &&
            m.roomId === defaultRoom.id &&
            m.action === "kicked",
        ),
    ).toBe(true);
  });

  it("wires GET /ws cleanly through @fastify/websocket", async () => {
    const { store, defaultRoom, hub, createUserWithToken } = await setupWsEnv();
    const user = await createUserWithToken("fastify_ws_user", "admin");

    const app = Fastify({ logger: false });
    await app.register(websocket);
    app.get("/ws", { websocket: true }, (socket) => {
      hub.handleConnection(socket);
    });
    app.addHook("onClose", async () => {
      hub.shutdown();
    });
    await app.ready();

    try {
      const ws = await app.injectWS("/ws");
      const received: unknown[] = [];

      const authDone = new Promise<void>((resolve) => {
        ws.on("message", (raw: Buffer) => {
          const parsed = serverWsMessageSchema.parse(
            JSON.parse(raw.toString("utf8")),
          );
          received.push(parsed);
          if (parsed.type === "sync:pong") {
            resolve();
          }
        });
      });

      ws.send(JSON.stringify({ type: "auth", token: user.token }));
      ws.send(JSON.stringify({ type: "sync:ping", clientTimeMs: 123456 }));

      await authDone;
      ws.close();

      expect(
        received.some(
          (m) =>
            typeof m === "object" &&
            m !== null &&
            "type" in m &&
            m.type === "sync:pong",
        ),
      ).toBe(true);
      // Allow auth DB/store promises to finish and confirm room membership
      await flushMicrotasks(10);
      expect(await store.isRoomMember(defaultRoom.id, user.id)).toBe(true);
    } finally {
      await app.close();
    }
  });

  it("enforces vote-skip threshold ceil(nonAfk/2), resets votes on next clip, and handles queue:cancel + room:nudge over WS", async () => {
    expect(computeVoteSkipThreshold(0)).toBe(1);
    expect(computeVoteSkipThreshold(1)).toBe(1);
    expect(computeVoteSkipThreshold(2)).toBe(1);
    expect(computeVoteSkipThreshold(3)).toBe(2);
    expect(computeVoteSkipThreshold(4)).toBe(2);

    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-17T12:00:00.000Z"));

    const { store, defaultRoom, events, hub, createUserWithToken } =
      await setupWsEnv();
    const u1 = await createUserWithToken("vote_u1", "user");
    const u2 = await createUserWithToken("vote_u2", "user");
    const u3 = await createUserWithToken("vote_u3", "user");
    const u4Afk = await createUserWithToken("vote_u4_afk", "user");

    const s1 = new FakeWsSocket();
    const s2 = new FakeWsSocket();
    const s3 = new FakeWsSocket();
    const s4Afk = new FakeWsSocket();

    for (const [sock, user] of [
      [s1, u1],
      [s2, u2],
      [s3, u3],
      [s4Afk, u4Afk],
    ] as const) {
      hub.handleConnection(sock);
      sock.receive({ type: "auth", token: user.token });
    }
    await flushMicrotasks(12);

    // Mark u4 as AFK -> active non-AFK count = 3 -> threshold ceil(3/2) = 2
    defaultRoom.fifoQueue = true;
    s4Afk.receive({ type: "presence:set", status: "afk" });
    await flushMicrotasks(8);

    const clip1 = store.enqueueTestMedia({
      roomId: defaultRoom.id,
      submittedByUserId: u1.id,
      title: "First Clip",
      durationMs: 15_000,
    });
    const clip2 = store.enqueueTestMedia({
      roomId: defaultRoom.id,
      submittedByUserId: u2.id,
      title: "Second Clip",
      durationMs: 15_000,
    });
    const clip3 = store.enqueueTestMedia({
      roomId: defaultRoom.id,
      submittedByUserId: u1.id,
      title: "Cancelled Clip",
      durationMs: 10_000,
    });

    events.emit("media:enqueued", {
      roomId: defaultRoom.id,
      queueEntryId: clip1.queueEntry.id,
    });
    await flushMicrotasks(10);
    expect(hub.getRoomNowPlaying(defaultRoom.id)?.queueEntryId).toBe(
      clip1.queueEntry.id,
    );

    // AFK member cannot vote-skip
    s4Afk.clearMessages();
    s4Afk.receive({ type: "playback:vote_skip", roomId: defaultRoom.id });
    await flushMicrotasks(8);
    expect(
      s4Afk
        .messages()
        .some((m) => m.type === "error" && m.code === "AFK_CANNOT_VOTE"),
    ).toBe(true);

    // First vote by u1 -> broadcasts playback:vote_skip_state 1/2
    s2.clearMessages();
    s1.receive({ type: "playback:vote_skip", roomId: defaultRoom.id });
    await flushMicrotasks(8);
    expect(
      s2.messages().some(
        (m) =>
          m.type === "playback:vote_skip_state" &&
          m.queueEntryId === clip1.queueEntry.id &&
          m.votes === 1 &&
          m.required === 2,
      ),
    ).toBe(true);

    // Duplicate vote by u1 is idempotent
    s2.clearMessages();
    s1.receive({ type: "playback:vote_skip", roomId: defaultRoom.id });
    await flushMicrotasks(8);
    expect(s2.messages().some((m) => m.type === "playback:skip")).toBe(false);

    // Second vote by u2 reaches 2/2 -> skips clip1 and prepares clip2 with clean vote state
    s1.clearMessages();
    s2.receive({ type: "playback:vote_skip", roomId: defaultRoom.id });
    await flushMicrotasks(12);
    expect(
      s1
        .messages()
        .some(
          (m) =>
            m.type === "playback:skip" &&
            m.queueEntryId === clip1.queueEntry.id,
        ),
    ).toBe(true);
    expect(hub.getRoomNowPlaying(defaultRoom.id)?.queueEntryId).toBe(
      clip2.queueEntry.id,
    );

    // Author u1 cancels queued clip3 over WS -> removed from queue:state
    s3.clearMessages();
    s1.receive({
      type: "queue:cancel",
      roomId: defaultRoom.id,
      queueEntryId: clip3.queueEntry.id,
    });
    await flushMicrotasks(10);
    expect(store.queueEntries.get(clip3.queueEntry.id)?.status).toBe("skipped");
    expect(
      s3
        .messages()
        .some(
          (m) =>
            m.type === "queue:state" &&
            !m.queue.some((entry) => entry.id === clip3.queueEntry.id),
        ),
    ).toBe(true);

    // Nudge over WS delivers to online peers, skips sender & AFK peer, and respects 30s cooldown
    s1.clearMessages();
    s2.clearMessages();
    s3.clearMessages();
    s4Afk.clearMessages();

    s1.receive({ type: "room:nudge", roomId: defaultRoom.id });
    await flushMicrotasks(8);

    expect(
      s2.messages().some((m) => m.type === "room:nudge" && m.from.id === u1.id),
    ).toBe(true);
    expect(
      s3.messages().some((m) => m.type === "room:nudge" && m.from.id === u1.id),
    ).toBe(true);
    expect(s1.messages().some((m) => m.type === "room:nudge")).toBe(false);
    expect(s4Afk.messages().some((m) => m.type === "room:nudge")).toBe(false);

    // Immediate retry within 30s returns NUDGE_COOLDOWN error
    s1.receive({ type: "room:nudge", roomId: defaultRoom.id });
    await flushMicrotasks(8);
    expect(
      s1
        .messages()
        .some((m) => m.type === "error" && m.code === "NUDGE_COOLDOWN"),
    ).toBe(true);

    // Advancing 30s allows next nudge
    await vi.advanceTimersByTimeAsync(NUDGE_COOLDOWN_MS);
    s2.clearMessages();
    s1.receive({ type: "room:nudge", roomId: defaultRoom.id });
    await flushMicrotasks(8);
    expect(
      s2.messages().some((m) => m.type === "room:nudge" && m.from.id === u1.id),
    ).toBe(true);

    // ACK/CALL signals broadcast to peers (not sender/AFK) with per-kind cooldown
    s1.clearMessages();
    s2.clearMessages();
    s3.clearMessages();
    s4Afk.clearMessages();
    s1.receive({ type: "room:signal", roomId: defaultRoom.id, kind: "ack" });
    await flushMicrotasks(8);
    expect(
      s2
        .messages()
        .some((m) => m.type === "room:signal" && m.kind === "ack" && m.from.id === u1.id),
    ).toBe(true);
    expect(
      s3.messages().some((m) => m.type === "room:signal" && m.kind === "ack"),
    ).toBe(true);
    expect(s1.messages().some((m) => m.type === "room:signal")).toBe(false);
    expect(s4Afk.messages().some((m) => m.type === "room:signal")).toBe(false);

    s1.receive({ type: "room:signal", roomId: defaultRoom.id, kind: "ack" });
    await flushMicrotasks(8);
    expect(
      s1
        .messages()
        .some((m) => m.type === "error" && m.code === "SIGNAL_COOLDOWN"),
    ).toBe(true);

    await vi.advanceTimersByTimeAsync(ROOM_ACK_COOLDOWN_MS);
    s2.clearMessages();
    s1.receive({ type: "room:signal", roomId: defaultRoom.id, kind: "call1" });
    await flushMicrotasks(8);
    expect(
      s2.messages().some((m) => m.type === "room:signal" && m.kind === "call1"),
    ).toBe(true);

    // All CALL ringtone variants share one cooldown window
    s1.clearMessages();
    s1.receive({ type: "room:signal", roomId: defaultRoom.id, kind: "call2" });
    await flushMicrotasks(8);
    expect(
      s1
        .messages()
        .some((m) => m.type === "error" && m.code === "SIGNAL_COOLDOWN"),
    ).toBe(true);
    await vi.advanceTimersByTimeAsync(ROOM_CALL_COOLDOWN_MS);
    s2.clearMessages();
    s1.receive({ type: "room:signal", roomId: defaultRoom.id, kind: "call3" });
    await flushMicrotasks(8);
    expect(
      s2.messages().some((m) => m.type === "room:signal" && m.kind === "call3"),
    ).toBe(true);

    // SUBSCRIBE signal broadcasts to peers (excluding sender/AFK) with sliding window limit
    for (let i = 0; i < ROOM_SUBSCRIBE_MAX_PER_WINDOW; i += 1) {
      s1.clearMessages();
      s2.clearMessages();
      s3.clearMessages();
      s4Afk.clearMessages();
      s1.receive({ type: "room:signal", roomId: defaultRoom.id, kind: "subscribe" });
      await flushMicrotasks(8);
      expect(
        s2
          .messages()
          .some((m) => m.type === "room:signal" && m.kind === "subscribe" && m.from.id === u1.id),
      ).toBe(true);
      expect(
        s3.messages().some((m) => m.type === "room:signal" && m.kind === "subscribe"),
      ).toBe(true);
      expect(s1.messages().some((m) => m.type === "room:signal")).toBe(false);
      expect(s4Afk.messages().some((m) => m.type === "room:signal")).toBe(false);
    }

    s1.clearMessages();
    s2.clearMessages();
    s1.receive({ type: "room:signal", roomId: defaultRoom.id, kind: "subscribe" });
    await flushMicrotasks(8);
    expect(
      s1
        .messages()
        .some((m) => m.type === "error" && m.code === "SIGNAL_COOLDOWN"),
    ).toBe(true);
    expect(s2.messages().some((m) => m.type === "room:signal")).toBe(false);

    await vi.advanceTimersByTimeAsync(ROOM_SUBSCRIBE_RATE_WINDOW_MS);
    s2.clearMessages();
    s1.receive({ type: "room:signal", roomId: defaultRoom.id, kind: "subscribe" });
    await flushMicrotasks(8);
    expect(
      s2.messages().some((m) => m.type === "room:signal" && m.kind === "subscribe"),
    ).toBe(true);
  });

  it("handles Walkie-Talkie room chat: broadcast, room:state.chatMessages, NOT_IN_ROOM, ROOM_BANNED, CHAT_RATE_LIMITED, and history cap", async () => {
    vi.useFakeTimers();
    const T0 = 1_797_454_800_000;
    vi.setSystemTime(T0);

    const { store, defaultRoom, hub, createUserWithToken } = await setupWsEnv();
    const alice = await createUserWithToken("chat_alice", "user");
    const bob = await createUserWithToken("chat_bob", "user");
    const charlie = await createUserWithToken("chat_charlie", "user");
    const outsider = await createUserWithToken("chat_outsider", "user");

    const otherRoom = await store.createRoom({
      slug: "chat-other",
      name: "Chat Other",
      passwordHash: null,
      ownerId: outsider.id,
      maxClipSec: 60,
    });

    const aliceSock = new FakeWsSocket();
    const bobSock = new FakeWsSocket();
    const outsiderSock = new FakeWsSocket();
    for (const [sock, u] of [
      [aliceSock, alice],
      [bobSock, bob],
      [outsiderSock, outsider],
    ] as const) {
      hub.handleConnection(sock);
      sock.receive({ type: "auth", token: u.token });
    }
    outsiderSock.receive({ type: "room:leave", roomId: defaultRoom.id });
    outsiderSock.receive({ type: "room:join", roomId: otherRoom.id });
    await flushMicrotasks();
    expect(
      outsiderSock
        .messages()
        .some((m) => m.type === "room:state" && m.room.id === otherRoom.id),
    ).toBe(true);

    aliceSock.clearMessages();
    bobSock.clearMessages();
    outsiderSock.clearMessages();

    // 1. Valid chat:send trims text, appends to history, and broadcasts to room members only
    aliceSock.receive({
      type: "chat:send",
      roomId: defaultRoom.id,
      text: "  Odbiór, zaczynamy!  ",
    });
    await flushMicrotasks();

    const aliceChatMsgs = aliceSock
      .messages()
      .filter((m) => m.type === "chat:message");
    const bobChatMsgs = bobSock
      .messages()
      .filter((m) => m.type === "chat:message");
    expect(aliceChatMsgs).toHaveLength(1);
    expect(bobChatMsgs).toHaveLength(1);
    expect(bobChatMsgs[0]).toMatchObject({
      type: "chat:message",
      serverTimeMs: T0,
      message: {
        roomId: defaultRoom.id,
        sender: { id: alice.id, username: "chat_alice" },
        text: "Odbiór, zaczynamy!",
        createdAt: new Date(T0).toISOString(),
      },
    });
    expect(outsiderSock.messages().some((m) => m.type === "chat:message")).toBe(
      false,
    );

    // getRoomChatHistory returns a shallow copy
    const historyCopy = hub.getRoomChatHistory(defaultRoom.id);
    expect(historyCopy).toHaveLength(1);
    historyCopy.pop();
    expect(hub.getRoomChatHistory(defaultRoom.id)).toHaveLength(1);

    // 2. Late joiner receives room:state with chatMessages
    const charlieSock = new FakeWsSocket();
    hub.handleConnection(charlieSock);
    charlieSock.receive({ type: "auth", token: charlie.token });
    await flushMicrotasks();
    const charlieState = charlieSock
      .messages()
      .find((m) => m.type === "room:state");
    expect(
      charlieState?.type === "room:state" && charlieState.chatMessages,
    ).toHaveLength(1);
    expect(
      charlieState?.type === "room:state" &&
      charlieState.chatMessages?.[0]?.text,
    ).toBe("Odbiór, zaczynamy!");

    // 3. NOT_IN_ROOM rejection
    outsiderSock.clearMessages();
    outsiderSock.receive({
      type: "chat:send",
      roomId: defaultRoom.id,
      text: "Hello from outside",
    });
    await flushMicrotasks();
    expect(
      outsiderSock
        .messages()
        .some((m) => m.type === "error" && m.code === "NOT_IN_ROOM"),
    ).toBe(true);

    // 4. ROOM_BANNED rejection
    await store.banUserFromRoom({
      roomId: defaultRoom.id,
      userId: bob.id,
      bannedByUserId: alice.id,
      reason: "Spam",
      now: new Date(Date.now()),
    });
    bobSock.clearMessages();
    bobSock.receive({
      type: "chat:send",
      roomId: defaultRoom.id,
      text: "Am I banned?",
    });
    await flushMicrotasks();
    expect(
      bobSock
        .messages()
        .some((m) => m.type === "error" && m.code === "ROOM_BANNED"),
    ).toBe(true);

    // 5. CHAT_RATE_LIMITED sliding window (1 already sent, send 7 more -> 8 allowed, 9th rejected)
    aliceSock.clearMessages();
    charlieSock.clearMessages();
    for (let i = 2; i <= CHAT_RATE_LIMIT_MAX_MESSAGES; i += 1) {
      await vi.advanceTimersByTimeAsync(100);
      aliceSock.receive({
        type: "chat:send",
        roomId: defaultRoom.id,
        text: `Msg ${i}`,
      });
    }
    await flushMicrotasks();
    expect(
      charlieSock.messages().filter((m) => m.type === "chat:message"),
    ).toHaveLength(CHAT_RATE_LIMIT_MAX_MESSAGES - 1);

    aliceSock.clearMessages();
    charlieSock.clearMessages();
    aliceSock.receive({
      type: "chat:send",
      roomId: defaultRoom.id,
      text: "Too fast!",
    });
    await flushMicrotasks();
    expect(aliceSock.messages()).toContainEqual({
      type: "error",
      code: "CHAT_RATE_LIMITED",
      message:
        "Piszesz za szybko — odczekaj chwilę przed kolejną wiadomością.",
    });
    expect(charlieSock.messages().some((m) => m.type === "chat:message")).toBe(
      false,
    );

    // Advancing past CHAT_RATE_LIMIT_WINDOW_MS allows sending again and history caps at CHAT_ROOM_HISTORY_LIMIT
    for (let batch = 0; batch < 10; batch += 1) {
      await vi.advanceTimersByTimeAsync(CHAT_RATE_LIMIT_WINDOW_MS + 10);
      for (let i = 0; i < CHAT_RATE_LIMIT_MAX_MESSAGES; i += 1) {
        aliceSock.receive({
          type: "chat:send",
          roomId: defaultRoom.id,
          text: `Batch ${batch}-${i}`,
        });
        await flushMicrotasks(8);
      }
    }

    const cappedHistory = hub.getRoomChatHistory(defaultRoom.id);
    expect(cappedHistory).toHaveLength(CHAT_ROOM_HISTORY_LIMIT);
    expect(cappedHistory[cappedHistory.length - 1]?.text).toBe(
      `Batch 9-${CHAT_RATE_LIMIT_MAX_MESSAGES - 1}`,
    );
  });

  it("broadcastClientUpdate notifies older and unknown clients, skips up-to-date clients, and persists for newly joining outdated clients", async () => {
    vi.useFakeTimers();
    const T0 = 1_797_454_800_000;
    vi.setSystemTime(T0);

    const { hub, createUserWithToken } = await setupWsEnv({
      latestClientVersion: "0.1.0",
    });

    const olderUser = await createUserWithToken("upd_older");
    const unknownUser = await createUserWithToken("upd_unknown");
    const currentUser = await createUserWithToken("upd_current");
    const newerUser = await createUserWithToken("upd_newer");
    const closedUser = await createUserWithToken("upd_closed");
    const lateOutdatedUser = await createUserWithToken("upd_late_old");
    const lateCurrentUser = await createUserWithToken("upd_late_new");

    const olderSock = new FakeWsSocket();
    const unknownSock = new FakeWsSocket();
    const currentSock = new FakeWsSocket();
    const newerSock = new FakeWsSocket();
    const closedSock = new FakeWsSocket();
    const unauthSock = new FakeWsSocket();

    hub.handleConnection(olderSock);
    hub.handleConnection(unknownSock);
    hub.handleConnection(currentSock);
    hub.handleConnection(newerSock);
    hub.handleConnection(closedSock);
    hub.handleConnection(unauthSock);

    olderSock.receive({
      type: "auth",
      token: olderUser.token,
      clientVersion: "0.1.0",
    });
    unknownSock.receive({ type: "auth", token: unknownUser.token });
    currentSock.receive({
      type: "auth",
      token: currentUser.token,
      clientVersion: "0.2.0",
    });
    newerSock.receive({
      type: "auth",
      token: newerUser.token,
      clientVersion: "0.3.0",
    });
    closedSock.receive({
      type: "auth",
      token: closedUser.token,
      clientVersion: "0.1.0",
    });
    await flushMicrotasks();

    closedSock.disconnect();
    olderSock.clearMessages();
    unknownSock.clearMessages();
    currentSock.clearMessages();
    newerSock.clearMessages();
    unauthSock.clearMessages();

    const pushAt = T0 + 5000;
    vi.setSystemTime(pushAt);
    const result = hub.broadcastClientUpdate({
      version: "0.2.0",
      notes: "Walkie-talkie chat and updater fixes",
      mandatory: true,
    });

    expect(result).toEqual({
      version: "0.2.0",
      notifiedClients: 2,
      publishedAt: new Date(pushAt).toISOString(),
    });

    const expectedPayload = {
      type: "client:update_available",
      version: "0.2.0",
      notes: "Walkie-talkie chat and updater fixes",
      mandatory: true,
      publishedAt: new Date(pushAt).toISOString(),
    };
    expect(olderSock.messages()).toEqual([expectedPayload]);
    expect(unknownSock.messages()).toEqual([expectedPayload]);
    expect(currentSock.messages()).toEqual([]);
    expect(newerSock.messages()).toEqual([]);
    expect(unauthSock.messages()).toEqual([]);

    // Newly joining outdated client gets persisted notes, mandatory flag, and publishedAt
    const lateOutdatedSock = new FakeWsSocket();
    hub.handleConnection(lateOutdatedSock);
    lateOutdatedSock.receive({
      type: "auth",
      token: lateOutdatedUser.token,
      clientVersion: "0.1.5",
    });
    await flushMicrotasks();
    expect(lateOutdatedSock.messages()).toContainEqual(expectedPayload);

    // Newly joining up-to-date client does NOT get client:update_available
    const lateCurrentSock = new FakeWsSocket();
    hub.handleConnection(lateCurrentSock);
    lateCurrentSock.receive({
      type: "auth",
      token: lateCurrentUser.token,
      clientVersion: "0.2.0",
    });
    await flushMicrotasks();
    expect(
      lateCurrentSock
        .messages()
        .some((m) => m.type === "client:update_available"),
    ).toBe(false);

    // Omitting notes falls back to default message (older, unknown, 0.2.0 current, lateOutdated, lateCurrent -> 5 clients; 0.3.0 skipped)
    lateCurrentSock.clearMessages();
    const pushDefaultAt = T0 + 10_000;
    vi.setSystemTime(pushDefaultAt);
    const secondPush = hub.broadcastClientUpdate({
      version: "0.2.1",
      mandatory: false,
    });
    expect(secondPush.notifiedClients).toBe(5);
    expect(lateCurrentSock.messages()).toEqual([
      {
        type: "client:update_available",
        version: "0.2.1",
        notes: "Client version 0.2.1 is available.",
        mandatory: false,
        publishedAt: new Date(pushDefaultAt).toISOString(),
      },
    ]);
  });

  it("does not send desktop client:update_available notifications to mobile clients", async () => {
    vi.useFakeTimers();
    const T0 = 1_797_454_850_000;
    vi.setSystemTime(T0);

    const { hub, createUserWithToken } = await setupWsEnv({
      latestClientVersion: "0.2.0",
    });
    const mobileUser = await createUserWithToken("mob_user");
    const desktopUser = await createUserWithToken("pc_user");

    const mobileSock = new FakeWsSocket();
    hub.handleConnection(mobileSock);
    mobileSock.receive({
      type: "auth",
      token: mobileUser.token,
      clientVersion: "0.1.0",
      deviceKind: "mobile",
    });
    await flushMicrotasks();

    const desktopSock = new FakeWsSocket();
    hub.handleConnection(desktopSock);
    desktopSock.receive({
      type: "auth",
      token: desktopUser.token,
      clientVersion: "0.1.0",
      deviceKind: "desktop",
    });
    await flushMicrotasks();

    expect(
      mobileSock.messages().some((m) => m.type === "client:update_available"),
    ).toBe(false);
    expect(
      desktopSock.messages().some((m) => m.type === "client:update_available"),
    ).toBe(true);

    mobileSock.clearMessages();
    desktopSock.clearMessages();
    const result = hub.broadcastClientUpdate({
      version: "0.3.0",
      notes: "Desktop release",
      mandatory: false,
    });
    expect(result.notifiedClients).toBe(1);
    expect(mobileSock.messages()).toEqual([]);
    expect(desktopSock.messages().map((m) => m.type)).toEqual([
      "client:update_available",
    ]);
  });

  it("relays live:start, live:chunk, and live:stop excluding sender, replays initChunk to late joiner, and stops on disconnect", async () => {
    vi.useFakeTimers();
    const T0 = 1_797_454_900_000;
    vi.setSystemTime(T0);

    const { defaultRoom, hub, createUserWithToken } = await setupWsEnv();
    const sender = await createUserWithToken("live_sender", "user");
    const receiver = await createUserWithToken("live_receiver", "user");
    const lateJoiner = await createUserWithToken("live_late", "user");
    const STREAM_ID = "77777777-7777-4777-8777-777777777777";

    const senderSock = new FakeWsSocket();
    const receiverSock = new FakeWsSocket();
    hub.handleConnection(senderSock);
    hub.handleConnection(receiverSock);
    senderSock.receive({ type: "auth", token: sender.token });
    receiverSock.receive({ type: "auth", token: receiver.token });
    await flushMicrotasks();

    senderSock.clearMessages();
    receiverSock.clearMessages();

    senderSock.receive({
      type: "live:start",
      roomId: defaultRoom.id,
      streamId: STREAM_ID,
      kind: "video",
      mimeType: "video/webm;codecs=vp8,opus",
      title: "Live test",
    });
    await flushMicrotasks();

    // Video live broadcasts echo to the sender too (displayed muted in sender's hologram overlay).
    expect(senderSock.messages().some((m) => m.type === "live:start")).toBe(true);
    expect(receiverSock.messages()).toContainEqual(
      expect.objectContaining({
        type: "live:start",
        roomId: defaultRoom.id,
        streamId: STREAM_ID,
        kind: "video",
        mimeType: "video/webm;codecs=vp8,opus",
        title: "Live test",
        sender: { id: sender.id, username: "live_sender" },
      }),
    );

    senderSock.receive({
      type: "live:chunk",
      roomId: defaultRoom.id,
      streamId: STREAM_ID,
      seq: 0,
      data: "INIT_CHUNK_BASE64",
      micLevel: 0.5,
    });
    senderSock.receive({
      type: "live:chunk",
      roomId: defaultRoom.id,
      streamId: STREAM_ID,
      seq: 1,
      data: "SECOND_CHUNK_BASE64",
      micLevel: 0.8,
    });
    await flushMicrotasks();

    expect(senderSock.messages().filter((m) => m.type === "live:chunk")).toHaveLength(2);
    const recvChunks = receiverSock.messages().filter((m) => m.type === "live:chunk");
    expect(recvChunks).toHaveLength(2);
    expect(recvChunks[0]).toMatchObject({ seq: 0, data: "INIT_CHUNK_BASE64", micLevel: 0.5 });
    expect(recvChunks[1]).toMatchObject({ seq: 1, data: "SECOND_CHUNK_BASE64", micLevel: 0.8 });

    // Late joiner receives live:start + cached initChunk (seq 0)
    const lateSock = new FakeWsSocket();
    hub.handleConnection(lateSock);
    lateSock.receive({ type: "auth", token: lateJoiner.token });
    await flushMicrotasks();

    expect(lateSock.messages().some((m) => m.type === "live:start" && m.streamId === STREAM_ID)).toBe(true);
    expect(
      lateSock
        .messages()
        .some((m) => m.type === "live:chunk" && m.streamId === STREAM_ID && m.seq === 0 && m.data === "INIT_CHUNK_BASE64"),
    ).toBe(true);

    // Disconnecting sender broadcasts live:stop with reason "disconnected"
    receiverSock.clearMessages();
    lateSock.clearMessages();
    senderSock.close();
    await flushMicrotasks();

    expect(receiverSock.messages()).toContainEqual(
      expect.objectContaining({
        type: "live:stop",
        roomId: defaultRoom.id,
        streamId: STREAM_ID,
        reason: "disconnected",
      }),
    );
    expect(lateSock.messages()).toContainEqual(
      expect.objectContaining({
        type: "live:stop",
        roomId: defaultRoom.id,
        streamId: STREAM_ID,
        reason: "disconnected",
      }),
    );
  });

  it("drops droppable live:chunk (seq > 0) for slow sockets above bufferedAmount threshold without dropping init chunk or control frames", async () => {
    const { defaultRoom, hub, createUserWithToken } = await setupWsEnv();
    const sender = await createUserWithToken("bp_sender");
    const slowViewer = await createUserWithToken("bp_slow");
    const fastViewer = await createUserWithToken("bp_fast");

    const senderSock = new FakeWsSocket();
    const slowSock = new FakeWsSocket() as FakeWsSocket & {
      bufferedAmount: number;
    };
    slowSock.bufferedAmount = 3 * 1024 * 1024;
    const fastSock = new FakeWsSocket() as FakeWsSocket & {
      bufferedAmount: number;
    };
    fastSock.bufferedAmount = 0;

    for (const [sock, u] of [
      [senderSock, sender],
      [slowSock, slowViewer],
      [fastSock, fastViewer],
    ] as const) {
      hub.handleConnection(sock);
      sock.receive({ type: "auth", token: u.token });
    }
    await flushMicrotasks();

    senderSock.clearMessages();
    slowSock.clearMessages();
    fastSock.clearMessages();

    const STREAM_ID = "88888888-8888-4888-8888-888888888888";
    senderSock.receive({
      type: "live:start",
      roomId: defaultRoom.id,
      streamId: STREAM_ID,
      kind: "video",
      mimeType: "video/webm;codecs=vp8,opus",
    });
    senderSock.receive({
      type: "live:chunk",
      roomId: defaultRoom.id,
      streamId: STREAM_ID,
      seq: 0,
      data: "INIT_CHUNK",
    });
    senderSock.receive({
      type: "live:chunk",
      roomId: defaultRoom.id,
      streamId: STREAM_ID,
      seq: 1,
      data: "DROPPABLE_CHUNK",
    });
    senderSock.receive({
      type: "live:stop",
      roomId: defaultRoom.id,
      streamId: STREAM_ID,
    });
    await flushMicrotasks();

    // Slow socket still gets live:start, init chunk (seq 0), and live:stop — only seq > 0 dropped.
    expect(slowSock.messages().some((m) => m.type === "live:start")).toBe(true);
    expect(slowSock.messages().some((m) => m.type === "live:stop")).toBe(true);
    const slowChunks = slowSock.messages().filter((m) => m.type === "live:chunk");
    expect(slowChunks).toHaveLength(1);
    expect(slowChunks[0]).toMatchObject({ seq: 0, data: "INIT_CHUNK" });

    // Healthy socket receives both seq 0 and seq 1.
    const fastChunks = fastSock.messages().filter((m) => m.type === "live:chunk");
    expect(fastChunks).toHaveLength(2);
  });

  it("broadcasts room:invite to peers on the current room with live target room info and enforces cooldown", async () => {
    vi.useFakeTimers();
    const T0 = 1_797_455_000_000;
    vi.setSystemTime(T0);

    const { hub, store, defaultRoom, createUserWithToken } = await setupWsEnv();
    const inviter = await createUserWithToken("inviter");
    const peerOnline = await createUserWithToken("peer_online");
    const peerAfk = await createUserWithToken("peer_afk");

    const targetRoom = await store.createRoom({
      slug: "muzyka-room",
      name: "Muzyka",
      ownerId: inviter.id,
      passwordHash: null,
      maxClipSec: 90,
      maxVoiceSec: 30,
      fifoQueue: true,
      kind: "standard",
      radioStationJson: null,
    });

    const inviterSock = new FakeWsSocket();
    const peerSock = new FakeWsSocket();
    const afkSock = new FakeWsSocket();
    for (const [sock, u] of [
      [inviterSock, inviter],
      [peerSock, peerOnline],
      [afkSock, peerAfk],
    ] as const) {
      hub.handleConnection(sock);
      sock.receive({ type: "auth", token: u.token });
    }
    await flushMicrotasks();

    afkSock.receive({ type: "presence:set", status: "afk" });
    await flushMicrotasks();

    inviterSock.clearMessages();
    peerSock.clearMessages();
    afkSock.clearMessages();

    // Same-room invite rejected
    inviterSock.receive({
      type: "room:invite",
      fromRoomId: defaultRoom.id,
      targetRoomId: defaultRoom.id,
    });
    await flushMicrotasks();
    expect(inviterSock.messages()).toContainEqual(
      expect.objectContaining({ type: "error", code: "INVITE_SAME_ROOM" }),
    );
    expect(peerSock.messages()).toEqual([]);

    inviterSock.clearMessages();

    // Valid invite broadcasts to non-AFK peers on fromRoomId (not sender, not AFK)
    inviterSock.receive({
      type: "room:invite",
      fromRoomId: defaultRoom.id,
      targetRoomId: targetRoom.id,
    });
    await flushMicrotasks();

    expect(inviterSock.messages()).toEqual([]);
    expect(afkSock.messages()).toEqual([]);
    const invites = peerSock.messages().filter((m) => m.type === "room:invite");
    expect(invites).toHaveLength(1);
    expect(invites[0]).toMatchObject({
      type: "room:invite",
      fromRoomId: defaultRoom.id,
      fromRoomName: defaultRoom.name,
      from: { id: inviter.id, username: "inviter" },
      targetRoom: {
        id: targetRoom.id,
        name: "Muzyka",
        maxClipSec: 90,
        maxVoiceSec: 30,
        fifoQueue: true,
        memberCount: 0,
      },
      ttlMs: 60_000,
    });

    // Immediate second invite hits cooldown
    inviterSock.receive({
      type: "room:invite",
      fromRoomId: defaultRoom.id,
      targetRoomId: targetRoom.id,
    });
    await flushMicrotasks();
    expect(inviterSock.messages()).toContainEqual(
      expect.objectContaining({ type: "error", code: "INVITE_COOLDOWN" }),
    );
  });
});

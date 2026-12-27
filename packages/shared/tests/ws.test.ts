import { describe, expect, it } from "vitest";
import {
  CHAT_MESSAGE_MAX_LENGTH,
  clientWsMessageSchema,
  serverWsMessageSchema,
} from "../src/index.js";

const USER_ID = "11111111-1111-4111-8111-111111111111";
const ROOM_ID = "22222222-2222-4222-8222-222222222222";
const QUEUE_ID = "33333333-3333-4333-8333-333333333333";
const CLIP_ID = "44444444-4444-4444-8444-444444444444";
const MSG_ID = "55555555-5555-4555-8555-555555555555";
const ISO = "2026-12-16T21:00:00.000Z";
const NOW_MS = 1797454800000;

describe("Client -> Server WebSocket schemas", () => {
  it("accepts all valid client event variants", () => {
    const validMessages = [
      { type: "auth", token: "0123456789abcdef0123456789abcdef", clientVersion: "0.1.0" },
      { type: "room:join", roomId: ROOM_ID, password: "secret" },
      { type: "room:leave", roomId: ROOM_ID },
      { type: "presence:set", status: "afk" },
      { type: "presence:set", status: "online" },
      { type: "sync:ping", clientTimeMs: NOW_MS },
      { type: "mod:skip", roomId: ROOM_ID, queueEntryId: QUEUE_ID },
      { type: "mod:clear_queue", roomId: ROOM_ID },
      { type: "mod:kick", roomId: ROOM_ID, targetUserId: USER_ID, reason: "Noise" },
      { type: "mod:ban", roomId: ROOM_ID, targetUserId: USER_ID },
      { type: "queue:cancel", roomId: ROOM_ID, queueEntryId: QUEUE_ID },
      { type: "playback:vote_skip", roomId: ROOM_ID, queueEntryId: QUEUE_ID },
      { type: "playback:vote_skip", roomId: ROOM_ID },
      { type: "room:nudge", roomId: ROOM_ID },
      { type: "room:signal", roomId: ROOM_ID, kind: "ack" },
      { type: "room:signal", roomId: ROOM_ID, kind: "call" },
      { type: "room:signal", roomId: ROOM_ID, kind: "call1" },
      { type: "room:signal", roomId: ROOM_ID, kind: "call2" },
      { type: "room:signal", roomId: ROOM_ID, kind: "call3" },
      { type: "room:signal", roomId: ROOM_ID, kind: "subscribe" },
      { type: "chat:send", roomId: ROOM_ID, text: "Hello chat!" },
    ];

    for (const msg of validMessages) {
      expect(clientWsMessageSchema.safeParse(msg).success).toBe(true);
    }
  });

  it("rejects invalid client event variants", () => {
    // Unknown event type
    expect(clientWsMessageSchema.safeParse({ type: "unknown:event" }).success).toBe(false);

    // Offline cannot be set directly by client presence:set
    expect(
      clientWsMessageSchema.safeParse({ type: "presence:set", status: "offline" }).success,
    ).toBe(false);

    // Negative clientTimeMs
    expect(
      clientWsMessageSchema.safeParse({ type: "sync:ping", clientTimeMs: -5 }).success,
    ).toBe(false);

    // Short auth token
    expect(
      clientWsMessageSchema.safeParse({ type: "auth", token: "short" }).success,
    ).toBe(false);

    // Invalid room:signal kind
    expect(
      clientWsMessageSchema.safeParse({
        type: "room:signal",
        roomId: ROOM_ID,
        kind: "sos",
      }).success,
    ).toBe(false);

    // Invalid UUID on queue:cancel
    expect(
      clientWsMessageSchema.safeParse({
        type: "queue:cancel",
        roomId: ROOM_ID,
        queueEntryId: "not-a-uuid",
      }).success,
    ).toBe(false);
  });

  it("validates chat:send text trimming and length limits", () => {
    const trimmed = clientWsMessageSchema.safeParse({
      type: "chat:send",
      roomId: ROOM_ID,
      text: "  yo everyone  ",
    });
    expect(trimmed.success).toBe(true);
    if (trimmed.success && trimmed.data.type === "chat:send") {
      expect(trimmed.data.text).toBe("yo everyone");
    }

    expect(
      clientWsMessageSchema.safeParse({
        type: "chat:send",
        roomId: ROOM_ID,
        text: "a".repeat(CHAT_MESSAGE_MAX_LENGTH),
      }).success,
    ).toBe(true);

    // Empty / whitespace-only rejected
    expect(
      clientWsMessageSchema.safeParse({
        type: "chat:send",
        roomId: ROOM_ID,
        text: "",
      }).success,
    ).toBe(false);

    expect(
      clientWsMessageSchema.safeParse({
        type: "chat:send",
        roomId: ROOM_ID,
        text: "   \n\t  ",
      }).success,
    ).toBe(false);

    // > 400 chars rejected
    expect(
      clientWsMessageSchema.safeParse({
        type: "chat:send",
        roomId: ROOM_ID,
        text: "a".repeat(CHAT_MESSAGE_MAX_LENGTH + 1),
      }).success,
    ).toBe(false);
  });
});

describe("Server -> Client WebSocket schemas", () => {
  it("accepts all valid server event variants", () => {
    const playbackBase = {
      roomId: ROOM_ID,
      queueEntryId: QUEUE_ID,
      clipId: CLIP_ID,
      mediaUrl: `/api/media/${CLIP_ID}`,
      mediaType: "video" as const,
      title: "Banger clip",
      durationMs: 30_000,
      sender: { id: USER_ID, username: "Danrejk" },
      serverTimeMs: NOW_MS,
      startAtMs: NOW_MS + 2000,
    };

    const validMessages = [
      {
        type: "auth:ok",
        user: { id: USER_ID, username: "Danrejk", role: "admin", createdAt: ISO },
        defaultRoomId: ROOM_ID,
        serverTimeMs: NOW_MS,
      },
      { type: "error", code: "FORBIDDEN", message: "No permission" },
      {
        type: "presence:update",
        userId: USER_ID,
        username: "Danrejk",
        status: "online",
        roomId: ROOM_ID,
        roomIds: [ROOM_ID],
        notifyToast: true,
        serverTimeMs: NOW_MS,
      },
      {
        type: "presence:update",
        userId: USER_ID,
        username: "Danrejk",
        status: "online",
        roomId: ROOM_ID,
        roomIds: [ROOM_ID],
        notifyToast: true,
        muteSound: false,
        muteTts: true,
        serverTimeMs: NOW_MS,
      },
      {
        type: "room:left",
        roomId: ROOM_ID,
        serverTimeMs: NOW_MS,
      },
      {
        type: "room:ejected",
        roomId: ROOM_ID,
        action: "kicked",
        reason: "Spam",
        serverTimeMs: NOW_MS,
      },
      {
        type: "queue:state",
        roomId: ROOM_ID,
        queue: [],
        serverTimeMs: NOW_MS,
      },
      { type: "playback:prepare", ...playbackBase },
      { type: "playback:start", ...playbackBase },
      {
        type: "playback:skip",
        roomId: ROOM_ID,
        queueEntryId: QUEUE_ID,
        skippedBy: { id: USER_ID, username: "Danrejk" },
        serverTimeMs: NOW_MS,
      },
      {
        type: "playback:clear",
        roomId: ROOM_ID,
        clearedBy: { id: USER_ID, username: "Danrejk" },
        serverTimeMs: NOW_MS,
      },
      {
        type: "playback:vote_skip_state",
        roomId: ROOM_ID,
        queueEntryId: QUEUE_ID,
        votes: 1,
        required: 2,
        voterUserIds: [USER_ID],
        serverTimeMs: NOW_MS,
      },
      {
        type: "room:nudge",
        roomId: ROOM_ID,
        from: { id: USER_ID, username: "Danrejk" },
        serverTimeMs: NOW_MS,
      },
      {
        type: "room:signal",
        roomId: ROOM_ID,
        kind: "call",
        from: { id: USER_ID, username: "Danrejk" },
        serverTimeMs: NOW_MS,
      },
      {
        type: "room:signal",
        roomId: ROOM_ID,
        kind: "subscribe",
        from: { id: USER_ID, username: "Danrejk" },
        serverTimeMs: NOW_MS,
      },
      {
        type: "room:invite",
        inviteId: MSG_ID,
        fromRoomId: ROOM_ID,
        fromRoomName: "Główny",
        from: { id: USER_ID, username: "Danrejk" },
        targetRoom: {
          id: CLIP_ID,
          slug: "radio-fm",
          name: "Radio FM",
          isDefault: false,
          hasPassword: false,
          ownerId: USER_ID,
          maxClipSec: 60,
          maxVoiceSec: 60,
          fifoQueue: false,
          kind: "radio",
          radioStation: {
            stationUuid: "st-1",
            name: "Radio FM",
            streamUrl: "https://example.com/stream.mp3",
          },
          memberCount: 3,
          createdAt: ISO,
        },
        radioNowPlaying: "Artist - Song",
        ttlMs: 60_000,
        serverTimeMs: NOW_MS,
      },
      { type: "sync:pong", clientTimeMs: NOW_MS, serverTimeMs: NOW_MS + 12 },
      {
        type: "media:status",
        jobId: QUEUE_ID,
        roomId: ROOM_ID,
        submittedByUserId: USER_ID,
        status: "processing",
        stage: "downloading",
        title: "YouTube banger",
        serverTimeMs: NOW_MS,
      },
      {
        type: "media:status",
        jobId: QUEUE_ID,
        roomId: ROOM_ID,
        submittedByUserId: USER_ID,
        status: "ready",
        stage: "enqueued",
        mediaItemId: CLIP_ID,
        queueEntryId: QUEUE_ID,
        serverTimeMs: NOW_MS + 3000,
      },
      {
        type: "media:status",
        jobId: QUEUE_ID,
        roomId: ROOM_ID,
        submittedByUserId: USER_ID,
        status: "failed",
        errorMessage: "Video unavailable",
        serverTimeMs: NOW_MS + 3500,
      },
      {
        type: "client:update_available",
        version: "0.2.0",
        notes: "Transceiver UI polish!",
        mandatory: false,
        publishedAt: ISO,
      },
      {
        type: "chat:message",
        message: {
          id: MSG_ID,
          roomId: ROOM_ID,
          sender: { id: USER_ID, username: "Danrejk" },
          text: "Hello room!",
          createdAt: ISO,
        },
        serverTimeMs: NOW_MS,
      },
      {
        type: "room:state",
        room: {
          id: ROOM_ID,
          slug: "glowny",
          name: "Główny",
          isDefault: true,
          hasPassword: false,
          ownerId: null,
          maxClipSec: 60,
          memberCount: 1,
          createdAt: ISO,
        },
        members: [
          {
            userId: USER_ID,
            username: "Danrejk",
            role: "admin",
            status: "online",
            isRoomOwner: true,
            joinedAt: ISO,
          },
        ],
        queue: [],
        nowPlaying: null,
        serverTimeMs: NOW_MS,
      },
      {
        type: "room:state",
        room: {
          id: ROOM_ID,
          slug: "glowny",
          name: "Główny",
          isDefault: true,
          hasPassword: false,
          ownerId: null,
          maxClipSec: 60,
          memberCount: 1,
          createdAt: ISO,
        },
        members: [
          {
            userId: USER_ID,
            username: "Danrejk",
            role: "admin",
            status: "online",
            isRoomOwner: true,
            joinedAt: ISO,
          },
        ],
        queue: [],
        nowPlaying: null,
        chatMessages: [
          {
            id: MSG_ID,
            roomId: ROOM_ID,
            sender: { id: USER_ID, username: "Danrejk" },
            text: "History message",
            createdAt: ISO,
          },
        ],
        serverTimeMs: NOW_MS,
      },
    ];

    for (const msg of validMessages) {
      expect(serverWsMessageSchema.safeParse(msg).success).toBe(true);
    }
  });

  it("rejects invalid server playback duration > 300s, invalid chat:message, and unknown types", () => {
    expect(
      serverWsMessageSchema.safeParse({
        type: "playback:start",
        roomId: ROOM_ID,
        queueEntryId: QUEUE_ID,
        clipId: CLIP_ID,
        mediaUrl: `/api/media/${CLIP_ID}`,
        mediaType: "video",
        title: "Too long",
        durationMs: 305_000,
        sender: { id: USER_ID, username: "Danrejk" },
        serverTimeMs: NOW_MS,
        startAtMs: NOW_MS + 2000,
      }).success,
    ).toBe(false);

    expect(
      serverWsMessageSchema.safeParse({
        type: "playback:vote_skip_state",
        roomId: ROOM_ID,
        queueEntryId: QUEUE_ID,
        votes: 0,
        required: 0,
        voterUserIds: [],
        serverTimeMs: NOW_MS,
      }).success,
    ).toBe(false);

    expect(
      serverWsMessageSchema.safeParse({
        type: "chat:message",
        message: {
          id: MSG_ID,
          roomId: ROOM_ID,
          sender: { id: USER_ID, username: "Danrejk" },
          text: "   ",
          createdAt: ISO,
        },
        serverTimeMs: NOW_MS,
      }).success,
    ).toBe(false);

    expect(
      serverWsMessageSchema.safeParse({
        type: "chat:message",
        message: {
          id: MSG_ID,
          roomId: ROOM_ID,
          sender: { id: USER_ID, username: "Danrejk" },
          text: "a".repeat(CHAT_MESSAGE_MAX_LENGTH + 1),
          createdAt: ISO,
        },
        serverTimeMs: NOW_MS,
      }).success,
    ).toBe(false);

    expect(
      serverWsMessageSchema.safeParse({
        type: "bogus:event",
      }).success,
    ).toBe(false);
  });

  it("accepts valid live:start, live:chunk, and live:stop client and server messages", () => {
    const STREAM_ID = "55555555-5555-4555-8555-555555555555";

    expect(
      clientWsMessageSchema.safeParse({
        type: "live:start",
        roomId: ROOM_ID,
        streamId: STREAM_ID,
        kind: "video",
        mimeType: "video/webm;codecs=vp8,opus",
        title: "Kamera live",
      }).success,
    ).toBe(true);

    expect(
      clientWsMessageSchema.safeParse({
        type: "live:chunk",
        roomId: ROOM_ID,
        streamId: STREAM_ID,
        seq: 0,
        data: "GkXfo59ChoEBQveBAULygQRC84EIQoKEd2VibUKHgQRChYECGFOAZwH/////////",
        micLevel: 0.42,
      }).success,
    ).toBe(true);

    expect(
      clientWsMessageSchema.safeParse({
        type: "live:stop",
        roomId: ROOM_ID,
        streamId: STREAM_ID,
      }).success,
    ).toBe(true);

    expect(
      serverWsMessageSchema.safeParse({
        type: "live:start",
        roomId: ROOM_ID,
        streamId: STREAM_ID,
        kind: "audio",
        mimeType: "audio/webm;codecs=opus",
        sender: { id: USER_ID, username: "Danrejk" },
        startedAtMs: NOW_MS,
        maxDurationMs: 60_000,
        serverTimeMs: NOW_MS,
      }).success,
    ).toBe(true);

    expect(
      serverWsMessageSchema.safeParse({
        type: "live:chunk",
        roomId: ROOM_ID,
        streamId: STREAM_ID,
        seq: 1,
        data: "AAAA",
        micLevel: 0.75,
        serverTimeMs: NOW_MS,
      }).success,
    ).toBe(true);

    expect(
      serverWsMessageSchema.safeParse({
        type: "live:stop",
        roomId: ROOM_ID,
        streamId: STREAM_ID,
        reason: "ended",
        serverTimeMs: NOW_MS,
      }).success,
    ).toBe(true);

    expect(
      clientWsMessageSchema.safeParse({
        type: "live:chunk",
        roomId: ROOM_ID,
        streamId: STREAM_ID,
        seq: -1,
        data: "AAAA",
      }).success,
    ).toBe(false);

    expect(
      clientWsMessageSchema.safeParse({
        type: "live:chunk",
        roomId: ROOM_ID,
        streamId: STREAM_ID,
        seq: 0,
        data: "",
      }).success,
    ).toBe(false);
  });
});

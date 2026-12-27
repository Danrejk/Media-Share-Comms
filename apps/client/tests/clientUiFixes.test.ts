import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PlaybackPayload } from "@media-share/shared";
import {
  getEffectiveClipDurationMs,
  getEffectiveMediaAudio,
} from "../src/components/MediaOverlayWindow";
import {
  MAX_PERSONAL_VIDEO_DURATION_SEC,
  MIN_PERSONAL_VIDEO_DURATION_SEC,
  clampPersonalMaxVideoDurationSec,
  loadPersonalMaxVideoDurationSec,
  savePersonalMaxVideoDurationSec,
} from "../src/services/storage";
import { TtsAnnouncementPlayer } from "../src/services/ttsPlayer";
import {
  RealtimeWsClient,
  SYNC_WATCHDOG_TIMEOUT_MS,
} from "../src/services/wsClient";
import {
  SUBSCRIBE_MAX_PER_WINDOW,
  evaluateSubscribeLimit,
} from "../src/utils/subscribeLimits";

function createMemoryStorage(): Storage {
  const store = new Map<string, string>();
  return {
    get length() {
      return store.size;
    },
    clear() {
      store.clear();
    },
    getItem(key: string) {
      return store.has(key) ? (store.get(key) ?? null) : null;
    },
    key(index: number) {
      return [...store.keys()][index] ?? null;
    },
    removeItem(key: string) {
      store.delete(key);
    },
    setItem(key: string, value: string) {
      store.set(key, value);
    },
  };
}

function makeClip(overrides: Partial<PlaybackPayload> = {}, isLive = false) {
  const payload: PlaybackPayload = {
    roomId: "room-1",
    roomName: "Ogólny",
    queueEntryId: "entry-1",
    clipId: "clip-1",
    mediaType: "video",
    mediaUrl: "http://localhost:3000/media/clip-1",
    title: "Test clip",
    durationMs: 45_000,
    startAtMs: 0,
    serverTimeMs: 0,
    sender: {
      id: "user-1",
      username: "Alice",
      avatarClosedUrl: null,
      avatarOpenUrl: null,
    },
    ...overrides,
  };
  return {
    payload,
    resolvedUrl: payload.mediaUrl,
    clockOffsetMs: 0,
    isLive,
  };
}

describe("personal max video duration storage & duration cap", () => {
  beforeEach(() => {
    vi.stubGlobal("window", { localStorage: createMemoryStorage() });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("defaults to null (server limit), clamps to 5..MAX_PERSONAL_VIDEO_DURATION_SEC, and resets on null", () => {
    expect(loadPersonalMaxVideoDurationSec()).toBeNull();
    expect(clampPersonalMaxVideoDurationSec(2)).toBe(MIN_PERSONAL_VIDEO_DURATION_SEC);
    expect(clampPersonalMaxVideoDurationSec(999)).toBe(MAX_PERSONAL_VIDEO_DURATION_SEC);

    savePersonalMaxVideoDurationSec(3);
    expect(loadPersonalMaxVideoDurationSec()).toBe(5);

    savePersonalMaxVideoDurationSec(22.6);
    expect(loadPersonalMaxVideoDurationSec()).toBe(23);

    savePersonalMaxVideoDurationSec(999);
    expect(loadPersonalMaxVideoDurationSec()).toBe(MAX_PERSONAL_VIDEO_DURATION_SEC);

    savePersonalMaxVideoDurationSec(null);
    expect(loadPersonalMaxVideoDurationSec()).toBeNull();
  });

  it("sets subscribe-overlay-mode on documentElement and loads CSS in main.tsx", () => {
    const mainSource = readFileSync(
      resolve(__dirname, "../src/main.tsx"),
      "utf8",
    );
    const branchStart = mainSource.indexOf('if (winMode === "subscribe-overlay")');
    expect(branchStart).toBeGreaterThan(-1);
    const branchBody = mainSource.slice(branchStart, branchStart + 500);
    expect(branchBody).toContain('document.documentElement.classList.add("subscribe-overlay-mode")');
    expect(branchBody).toContain("./styles/base.css");
    expect(branchBody).toContain("./styles/hardware-surfaces.css");
  });

  it("caps only non-preview non-live video clips when personal limit is set", () => {
    const video = makeClip({ durationMs: 45_000, mediaType: "video" });
    expect(getEffectiveClipDurationMs(video, null)).toBe(45_000);
    expect(getEffectiveClipDurationMs(video, 12)).toBe(12_000);
    expect(getEffectiveClipDurationMs(video, 60)).toBe(45_000);

    const preview = makeClip({
      queueEntryId: "preview:clip-1:123",
      durationMs: 45_000,
    });
    expect(getEffectiveClipDurationMs(preview, 10)).toBe(45_000);

    const image = makeClip({ mediaType: "image", durationMs: 15_000 });
    expect(getEffectiveClipDurationMs(image, 5)).toBe(15_000);

    const live = makeClip({ durationMs: 45_000 }, true);
    expect(getEffectiveClipDurationMs(live, 5)).toBe(45_000);
  });
});

describe("local-only overlay mute & mini muted mode", () => {
  const baseAudio = {
    volume: 0.8,
    muted: false,
    videoVolume: 0.5,
    tone: 0.5,
    personalMaxVideoDurationSec: null,
  };

  it("mutes only the matching queueEntryId locally and unmutes when clip changes", () => {
    const clip1 = makeClip({ queueEntryId: "entry-1", clipId: "same-clip" });
    const clip2 = makeClip({ queueEntryId: "entry-2", clipId: "same-clip" });

    expect(getEffectiveMediaAudio(baseAudio, clip1, false, "entry-1", false)).toEqual({
      volume: 0.4,
      muted: true,
    });
    expect(getEffectiveMediaAudio(baseAudio, clip2, false, "entry-1", false)).toEqual({
      volume: 0.4,
      muted: false,
    });
  });

  it("forces muted audio in mini mode without altering volume", () => {
    const clip = makeClip();
    expect(getEffectiveMediaAudio(baseAudio, clip, false, null, true)).toEqual({
      volume: 0.4,
      muted: true,
    });
    expect(getEffectiveMediaAudio(baseAudio, clip, false, null, false)).toEqual({
      volume: 0.4,
      muted: false,
    });
  });
});

describe("WS zombie-socket watchdog & wake liveness check", () => {
  class FakeWebSocket {
    static readonly CONNECTING = 0;
    static readonly OPEN = 1;
    static readonly CLOSING = 2;
    static readonly CLOSED = 3;
    static instances: FakeWebSocket[] = [];

    readyState = FakeWebSocket.OPEN;
    onopen: (() => void) | null = null;
    onmessage: ((event: MessageEvent<unknown>) => void) | null = null;
    onerror: (() => void) | null = null;
    onclose: (() => void) | null = null;
    sent: string[] = [];
    closed = false;

    constructor(public url: string) {
      FakeWebSocket.instances.push(this);
    }

    send(data: string) {
      this.sent.push(data);
    }

    close() {
      this.closed = true;
      this.readyState = FakeWebSocket.CLOSED;
    }

    triggerOpen() {
      this.readyState = FakeWebSocket.OPEN;
      this.onopen?.();
    }

    triggerMessage(payload: unknown) {
      this.onmessage?.({ data: JSON.stringify(payload) } as MessageEvent<unknown>);
    }
  }

  beforeEach(() => {
    FakeWebSocket.instances = [];
    vi.useFakeTimers();
    vi.stubGlobal("WebSocket", FakeWebSocket);
    vi.stubGlobal("window", {
      setTimeout: globalThis.setTimeout.bind(globalThis),
      clearTimeout: globalThis.clearTimeout.bind(globalThis),
      setInterval: globalThis.setInterval.bind(globalThis),
      clearInterval: globalThis.clearInterval.bind(globalThis),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  function sendAuthOk(socket: FakeWebSocket) {
    socket.triggerMessage({
      type: "auth:ok",
      user: {
        id: "11111111-1111-4111-8111-111111111111",
        username: "tester",
        role: "user",
        avatarClosedUrl: null,
        avatarOpenUrl: null,
        createdAt: "2026-01-01T00:00:00.000Z",
      },
      defaultRoomId: "22222222-2222-4222-8222-222222222222",
      serverTimeMs: Date.now(),
    });
  }

  it("force-closes a zombie socket after 20s without server messages and reconnects", () => {
    const statuses: string[] = [];
    const client = new RealtimeWsClient("http://localhost:3000", "token-123456789012", {
      onStatusChange: (status) => statuses.push(status),
      onMessage: () => {},
      onClockSync: () => {},
    });

    client.connect();
    expect(FakeWebSocket.instances).toHaveLength(1);
    const first = FakeWebSocket.instances[0]!;
    first.triggerOpen();
    sendAuthOk(first);

    expect(statuses).toContain("connected");
    expect(first.sent.some((raw) => raw.includes('"sync:ping"'))).toBe(true);

    vi.advanceTimersByTime(SYNC_WATCHDOG_TIMEOUT_MS + 10);

    expect(first.closed).toBe(true);
    expect(FakeWebSocket.instances).toHaveLength(2);
    expect(statuses[statuses.length - 1]).toBe("reconnecting");

    client.disconnect();
  });

  it("keeps the socket open when server messages arrive before watchdog timeout", () => {
    const statuses: string[] = [];
    const client = new RealtimeWsClient("http://localhost:3000", "token-123456789012", {
      onStatusChange: (status) => statuses.push(status),
      onMessage: () => {},
      onClockSync: () => {},
    });

    client.connect();
    const first = FakeWebSocket.instances[0]!;
    first.triggerOpen();
    sendAuthOk(first);
    expect(statuses).toContain("connected");

    vi.advanceTimersByTime(10_000);
    first.triggerMessage({
      type: "sync:pong",
      clientTimeMs: Date.now() - 10,
      serverTimeMs: Date.now(),
    });

    vi.advanceTimersByTime(10_000);
    expect(first.closed).toBe(false);
    expect(FakeWebSocket.instances).toHaveLength(1);

    client.disconnect();
  });

  it("checkLiveness sends sync:ping on open socket and reconnects immediately when closed", () => {
    const statuses: string[] = [];
    const client = new RealtimeWsClient("http://localhost:3000", "token-123456789012", {
      onStatusChange: (status) => statuses.push(status),
      onMessage: () => {},
      onClockSync: () => {},
    });

    client.connect();
    const first = FakeWebSocket.instances[0]!;
    first.triggerOpen();
    sendAuthOk(first);
    expect(statuses).toContain("connected");

    const pingsBefore = first.sent.filter((s) => s.includes('"sync:ping"')).length;
    client.checkLiveness();
    const pingsAfter = first.sent.filter((s) => s.includes('"sync:ping"')).length;
    expect(pingsAfter).toBe(pingsBefore + 1);

    first.readyState = FakeWebSocket.CLOSED;
    client.checkLiveness();
    expect(FakeWebSocket.instances).toHaveLength(2);

    client.disconnect();
  });
});

describe("TTS player warning logs & subscribe sound gating", () => {
  it("logs a warning when fetching TTS audio fails", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const player = new TtsAnnouncementPlayer({
      fetcher: async () => {
        throw new Error("TTS 503");
      },
      playback: async () => {},
    });
    player.setCredentials("http://localhost:3000", "token-123456789012");
    player.enqueue("online", "Bob");
    await new Promise((resolve) => setTimeout(resolve, 20));

    expect(warnSpy).toHaveBeenCalledWith(
      "[ttsPlayer] Failed to fetch TTS announcement:",
      expect.objectContaining({ kind: "online", username: "Bob" }),
    );
    warnSpy.mockRestore();
  });

  it("gates subscribe sound behind pushSubscribeOverlay resolution and limit check", () => {
    const now = 1_000_000;
    const recent = Array.from(
      { length: SUBSCRIBE_MAX_PER_WINDOW },
      (_, idx) => now - 50_000 + idx * 1000,
    );
    expect(evaluateSubscribeLimit(recent, 0, now).allowed).toBe(false);

    const appSource = readFileSync(
      resolve(__dirname, "../src/App.tsx"),
      "utf8",
    );
    const fnStart = appSource.indexOf("function triggerSubscribeEffect(");
    const fnEnd = appSource.indexOf("function handleTriggerSubscribe(");
    expect(fnStart).toBeGreaterThan(-1);
    expect(fnEnd).toBeGreaterThan(fnStart);
    const body = appSource.slice(fnStart, fnEnd);
    const pushIdx = body.indexOf(".pushSubscribeOverlay(");
    const firstPlayIdx = body.indexOf("soundEffects.playSubscribe()");
    expect(pushIdx).toBeGreaterThan(-1);
    expect(firstPlayIdx).toBeGreaterThan(pushIdx);
  });
});

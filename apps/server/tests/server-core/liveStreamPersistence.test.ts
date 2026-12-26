import { randomUUID } from "node:crypto";
import { access, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  MAX_FILE_SIZE_BYTES,
  MAX_VIDEO_DURATION_SEC,
  MIN_VIDEO_DURATION_SEC,
  ROOM_MEDIA_RETENTION_LIMIT,
} from "@media-share/shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  generateSessionToken,
  hashPassword,
  hashSessionToken,
} from "../../src/modules/auth/index.js";
import { WsHub } from "../../src/modules/ws/index.js";
import type { WsRepository } from "../../src/modules/ws/repository.js";
import { ServerEventBus } from "../../src/types.js";
import {
  FakeWsSocket,
  InMemoryStore,
  flushMicrotasks,
} from "./helpers/in-memory-store.js";

async function fileExists(targetPath: string): Promise<boolean> {
  try {
    await access(targetPath);
    return true;
  } catch {
    return false;
  }
}

describe("WsHub live stream persistence bounds & isolation", () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    for (const dir of tempDirs.splice(0)) {
      await rm(dir, { recursive: true, force: true });
    }
  });

  async function createHubWithUser(options: {
    storageDir: string;
    now: () => number;
    savedRecordings: Array<{
      id: string;
      roomId: string;
      userId: string;
      kind: "audio" | "video";
      title: string;
      filePath: string;
      mimeType: string;
      sizeBytes: number;
      durationMs: number;
      startedAt: Date;
      endedAt: Date;
      expiresAt: Date;
    }>;
    pruneExcessMediaForRoom?: WsRepository["pruneExcessMediaForRoom"];
  }) {
    const store = new InMemoryStore(options.now);
    const { defaultRoom } = await store.seedDefaults();
    const events = new ServerEventBus();
    const warn = vi.fn();

    const repo: WsRepository = Object.assign(store, {
      async saveLiveRecording(params: (typeof options.savedRecordings)[number]) {
        options.savedRecordings.push(params);
        return { mediaItemId: params.id };
      },
      ...(options.pruneExcessMediaForRoom
        ? { pruneExcessMediaForRoom: options.pruneExcessMediaForRoom }
        : {}),
    });

    const addUser = async (username: string) => {
      const id = randomUUID();
      store.users.set(id, {
        id,
        username,
        passwordHash: await hashPassword("secret123"),
        role: "user",
        createdAt: new Date(options.now()),
      });
      const token = generateSessionToken();
      store.sessions.set(randomUUID(), {
        id: randomUUID(),
        userId: id,
        tokenHash: hashSessionToken(token),
        expiresAt: new Date(options.now() + 60 * 60 * 1000),
        createdAt: new Date(options.now()),
      });
      return { id, token };
    };

    const hub = new WsHub({
      repo,
      events,
      latestClientVersion: "1.0.0",
      now: options.now,
      mediaStorageDir: options.storageDir,
      logger: {
        error: vi.fn(),
        warn,
        info: vi.fn(),
        debug: vi.fn(),
      },
    });

    return { hub, events, defaultRoom, addUser, warn };
  }

  it("clamps durationMs to [1000, 300000], trims/caps title to 255 chars, and prunes room excess", async () => {
    const storageDir = await mkdtemp(path.join(os.tmpdir(), "msc-live-persist-"));
    tempDirs.push(storageDir);
    const oldFile = path.join(storageDir, "old-pruned.webm");
    await writeFile(oldFile, "old");

    let currentNow = 1_760_000_000_000;
    const saved: Array<Parameters<NonNullable<WsRepository["saveLiveRecording"]>>[0]> = [];
    const deletedEvents: string[] = [];

    const pruneSpy = vi.fn(async (_roomId: string, limit: number) => {
      expect(limit).toBe(ROOM_MEDIA_RETENTION_LIMIT);
      return [{ id: "old-media-id", filePath: "old-pruned.webm" }];
    });

    const { hub, events, defaultRoom, addUser } = await createHubWithUser({
      storageDir,
      now: () => currentNow,
      savedRecordings: saved,
      pruneExcessMediaForRoom: pruneSpy,
    });
    events.on("media:deleted", ({ mediaItemId }) => deletedEvents.push(mediaItemId));

    const alice = await addUser("alice");
    const sock = new FakeWsSocket();
    hub.handleConnection(sock);
    sock.receive({ type: "auth", token: alice.token });
    await flushMicrotasks();

    // Stream 1: lasts 345 seconds (should clamp to 300_000ms) with a 120-char WS title
    const stream1 = randomUUID();
    const wsTitle = `   ${"A".repeat(120)}   `;
    sock.receive({
      type: "live:start",
      roomId: defaultRoom.id,
      streamId: stream1,
      kind: "video",
      mimeType: "video/webm",
      title: wsTitle,
    });
    await flushMicrotasks();

    sock.receive({
      type: "live:chunk",
      roomId: defaultRoom.id,
      streamId: stream1,
      seq: 0,
      data: Buffer.from("chunk-video-1").toString("base64"),
    });
    await flushMicrotasks();
    currentNow += 345_000;
    sock.receive({ type: "live:stop", roomId: defaultRoom.id, streamId: stream1 });
    await vi.waitFor(() => expect(saved).toHaveLength(1));

    // Stream 2: lasts 100ms (should clamp to 1_000ms) with blank title
    const stream2 = randomUUID();
    sock.receive({
      type: "live:start",
      roomId: defaultRoom.id,
      streamId: stream2,
      kind: "video",
      mimeType: "video/webm",
      title: "   ",
    });
    await flushMicrotasks();

    sock.receive({
      type: "live:chunk",
      roomId: defaultRoom.id,
      streamId: stream2,
      seq: 0,
      data: Buffer.from("chunk-video-2").toString("base64"),
    });
    await flushMicrotasks();
    currentNow += 100;
    sock.receive({ type: "live:stop", roomId: defaultRoom.id, streamId: stream2 });
    await vi.waitFor(() => expect(saved).toHaveLength(2));

    expect(saved).toHaveLength(2);
    expect(saved[0]?.durationMs).toBe(MAX_VIDEO_DURATION_SEC * 1000);
    expect(saved[0]?.title).toHaveLength(120);
    expect(saved[0]?.title.startsWith("A")).toBe(true);

    expect(saved[1]?.durationMs).toBe(MIN_VIDEO_DURATION_SEC * 1000);
    expect(saved[1]?.title).toBe("Transmisja na żywo");

    // Also verify persistLiveStreamRecording caps titles exceeding 255 chars directly
    await (
      hub as unknown as {
        persistLiveStreamRecording(
          active: Record<string, unknown>,
          endedAtMs: number,
          durationMs: number,
        ): Promise<void>;
      }
    ).persistLiveStreamRecording(
      {
        streamId: randomUUID(),
        roomId: defaultRoom.id,
        userId: alice.id,
        kind: "video",
        mimeType: "video/webm",
        title: `   ${"B".repeat(300)}   `,
        sender: { id: alice.id, username: "alice" },
        startedAtMs: currentNow - 5_000,
        maxDurationMs: 60_000,
        chunksRelayed: 1,
        recordedChunks: [Buffer.from("chunk-video-3")],
        recordedChunkTimestampsMs: [currentNow],
        recordedBytes: 13,
        micLevels: [],
        initChunk: null,
        timeoutHandle: null,
      },
      currentNow,
      5_000,
    );
    expect(saved).toHaveLength(3);
    expect(saved[2]?.title).toHaveLength(255);
    expect(saved[2]?.title).toBe("B".repeat(255));

    expect(pruneSpy).toHaveBeenCalledTimes(3);
    expect(deletedEvents).toContain("old-media-id");
    expect(await fileExists(oldFile)).toBe(false);

    hub.shutdown();
  });

  it("isolates concurrent live streams from two users by streamId", async () => {
    const storageDir = await mkdtemp(path.join(os.tmpdir(), "msc-live-conc-"));
    tempDirs.push(storageDir);
    let currentNow = 1_760_000_000_000;
    const saved: Array<Parameters<NonNullable<WsRepository["saveLiveRecording"]>>[0]> = [];

    const { hub, defaultRoom, addUser } = await createHubWithUser({
      storageDir,
      now: () => currentNow,
      savedRecordings: saved,
    });

    const alice = await addUser("alice");
    const bob = await addUser("bob");
    const sockA = new FakeWsSocket();
    const sockB = new FakeWsSocket();
    hub.handleConnection(sockA);
    hub.handleConnection(sockB);
    sockA.receive({ type: "auth", token: alice.token });
    sockB.receive({ type: "auth", token: bob.token });
    await flushMicrotasks();

    const streamA = randomUUID();
    const streamB = randomUUID();
    sockA.receive({
      type: "live:start",
      roomId: defaultRoom.id,
      streamId: streamA,
      kind: "video",
      mimeType: "video/webm",
      title: "Alice stream",
    });
    sockB.receive({
      type: "live:start",
      roomId: defaultRoom.id,
      streamId: streamB,
      kind: "video",
      mimeType: "video/webm",
      title: "Bob stream",
    });
    await flushMicrotasks();

    sockA.receive({
      type: "live:chunk",
      roomId: defaultRoom.id,
      streamId: streamA,
      seq: 0,
      data: Buffer.from("AAAA").toString("base64"),
    });
    sockB.receive({
      type: "live:chunk",
      roomId: defaultRoom.id,
      streamId: streamB,
      seq: 0,
      data: Buffer.from("BBBBBB").toString("base64"),
    });
    await flushMicrotasks();
    currentNow += 3_000;
    sockA.receive({ type: "live:stop", roomId: defaultRoom.id, streamId: streamA });
    await flushMicrotasks();
    currentNow += 2_000;
    sockB.receive({ type: "live:stop", roomId: defaultRoom.id, streamId: streamB });
    await vi.waitFor(() => expect(saved).toHaveLength(2));

    expect(saved).toHaveLength(2);
    const aliceRec = saved.find((r) => r.title === "Alice stream");
    const bobRec = saved.find((r) => r.title === "Bob stream");
    expect(aliceRec?.sizeBytes).toBe(4);
    expect(aliceRec?.durationMs).toBe(3_000);
    expect(bobRec?.sizeBytes).toBe(6);
    expect(bobRec?.durationMs).toBe(5_000);

    hub.shutdown();
  });

  it("rejects live stream recordings whose sizeBytes exceeds MAX_FILE_SIZE_BYTES", async () => {
    const storageDir = await mkdtemp(path.join(os.tmpdir(), "msc-live-size-"));
    tempDirs.push(storageDir);
    const currentNow = 1_760_000_000_000;
    const saved: Array<Parameters<NonNullable<WsRepository["saveLiveRecording"]>>[0]> = [];

    const { hub, defaultRoom, warn } = await createHubWithUser({
      storageDir,
      now: () => currentNow,
      savedRecordings: saved,
    });

    // Directly invoke persistLiveStreamRecording with oversized buffer (> MAX_FILE_SIZE_BYTES)
    const oversizedBuf = Buffer.alloc(MAX_FILE_SIZE_BYTES + 1, 0);
    await (
      hub as unknown as {
        persistLiveStreamRecording(
          active: Record<string, unknown>,
          endedAtMs: number,
          durationMs: number,
        ): Promise<void>;
      }
    ).persistLiveStreamRecording(
      {
        streamId: randomUUID(),
        roomId: defaultRoom.id,
        userId: randomUUID(),
        kind: "video",
        mimeType: "video/webm",
        title: "Huge",
        sender: { id: randomUUID(), username: "alice" },
        startedAtMs: currentNow - 5_000,
        maxDurationMs: 60_000,
        chunksRelayed: 1,
        recordedChunks: [oversizedBuf],
        recordedChunkTimestampsMs: [currentNow],
        recordedBytes: oversizedBuf.byteLength,
        micLevels: [],
        initChunk: null,
        timeoutHandle: null,
      },
      currentNow,
      5_000,
    );

    expect(saved).toHaveLength(0);
    expect(warn).toHaveBeenCalled();

    hub.shutdown();
  });
});

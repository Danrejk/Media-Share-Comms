import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import Fastify from "fastify";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  TTS_VOICE,
  buildAnnouncementText,
  createTtsService,
  registerTtsRoutes,
} from "../../src/modules/tts/index.js";

describe("TTS module", () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    for (const dir of tempDirs.splice(0)) {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("builds expected announcement texts for online, offline, ptt, and system events", () => {
    expect(buildAnnouncementText("online", "Chaineek")).toBe("Chaineek online");
    expect(buildAnnouncementText("offline", "Chaineek")).toBe(
      "Chaineek offline",
    );
    expect(buildAnnouncementText("ptt", "Chaineek")).toBe(
      "Chaineek has requested your attention. Agent - remain concentrated",
    );
    expect(buildAnnouncementText("online", "Agent_07-Alpha")).toBe(
      "Agent 07 Alpha online",
    );
    expect(buildAnnouncementText("system_online")).toBe("System online");
    expect(buildAnnouncementText("system_offline")).toBe("Shutting down");
  });

  it("caches synthesized audio in memory and on disk and deduplicates concurrent calls", async () => {
    const cacheDir = await mkdtemp(path.join(os.tmpdir(), "msc-tts-test-"));
    tempDirs.push(cacheDir);

    const fakeAudio = Buffer.from("ID3-fake-mp3-bytes");
    const synthesizer = vi.fn(async (_text: string, _voice: string) => {
      await new Promise((resolve) => setTimeout(resolve, 15));
      return fakeAudio;
    });

    const service1 = createTtsService({ cacheDir, synthesizer });

    // Parallel requests for the same announcement should deduplicate into 1 synthesis call.
    const [a, b] = await Promise.all([
      service1.getAnnouncementAudio("online", "Chaineek"),
      service1.getAnnouncementAudio("online", "chaineek"),
    ]);
    expect(a.equals(fakeAudio)).toBe(true);
    expect(b.equals(fakeAudio)).toBe(true);
    expect(synthesizer).toHaveBeenCalledTimes(1);
    expect(synthesizer).toHaveBeenCalledWith("Chaineek online", TTS_VOICE);

    // A fresh service instance pointing to the same disk cache should not call synthesizer again.
    const service2 = createTtsService({ cacheDir, synthesizer });
    const c = await service2.getAnnouncementAudio("online", "Chaineek");
    expect(c.equals(fakeAudio)).toBe(true);
    expect(synthesizer).toHaveBeenCalledTimes(1);
  });

  it("serves authenticated /api/tts/announcement and validates parameters", async () => {
    const cacheDir = await mkdtemp(path.join(os.tmpdir(), "msc-tts-route-"));
    tempDirs.push(cacheDir);

    const fakeAudio = Buffer.from("ID3-route-mp3");
    let shouldFail = false;
    const service = createTtsService({
      cacheDir,
      synthesizer: async () => {
        if (shouldFail) {
          throw new Error("upstream down");
        }
        return fakeAudio;
      },
    });

    const app = Fastify();
    registerTtsRoutes(app, service, {
      authenticateRequest: async (request) =>
        request.headers.authorization === "Bearer valid-token"
          ? {
              sessionId: "sess-1",
              user: {
                id: "00000000-0000-4000-8000-000000000001",
                username: "Tester",
                role: "user",
                createdAt: new Date().toISOString(),
              },
            }
          : null,
    });

    try {
      const unauth = await app.inject({
        method: "GET",
        url: "/api/tts/announcement?kind=online&username=Chaineek",
      });
      expect(unauth.statusCode).toBe(401);

      const invalid = await app.inject({
        method: "GET",
        url: "/api/tts/announcement?kind=invalid&username=Chaineek",
        headers: { authorization: "Bearer valid-token" },
      });
      expect(invalid.statusCode).toBe(400);

      const ok = await app.inject({
        method: "GET",
        url: "/api/tts/announcement?kind=ptt&username=Chaineek",
        headers: { authorization: "Bearer valid-token" },
      });
      expect(ok.statusCode).toBe(200);
      expect(ok.headers["content-type"]).toContain("audio/mpeg");
      expect(ok.headers["cache-control"]).toBe("private, max-age=86400, immutable");
      expect(ok.headers["content-length"]).toBe(String(fakeAudio.byteLength));
      const etag = ok.headers.etag;
      expect(typeof etag).toBe("string");
      expect(etag).toMatch(/^"tts-[0-9a-f]+-\d+"$/);
      expect(ok.rawPayload.equals(fakeAudio)).toBe(true);

      const notModified = await app.inject({
        method: "GET",
        url: "/api/tts/announcement?kind=ptt&username=Chaineek",
        headers: {
          authorization: "Bearer valid-token",
          "if-none-match": String(etag),
        },
      });
      expect(notModified.statusCode).toBe(304);
      expect(notModified.headers.etag).toBe(etag);
      expect(notModified.headers["cache-control"]).toBe(
        "private, max-age=86400, immutable",
      );
      expect(notModified.rawPayload.byteLength).toBe(0);

      const mismatch = await app.inject({
        method: "GET",
        url: "/api/tts/announcement?kind=ptt&username=Chaineek",
        headers: {
          authorization: "Bearer valid-token",
          "if-none-match": '"tts-stale-0"',
        },
      });
      expect(mismatch.statusCode).toBe(200);
      expect(mismatch.rawPayload.equals(fakeAudio)).toBe(true);

      const head = await app.inject({
        method: "HEAD",
        url: "/api/tts/announcement?kind=ptt&username=Chaineek",
        headers: { authorization: "Bearer valid-token" },
      });
      expect(head.statusCode).toBe(200);
      expect(head.headers.etag).toBe(etag);
      expect(head.headers["cache-control"]).toBe("private, max-age=86400, immutable");
      expect(head.headers["content-type"]).toContain("audio/mpeg");
      expect(head.headers["content-length"]).toBe(String(fakeAudio.byteLength));
      expect(head.rawPayload.byteLength).toBe(0);

      const sysOnline = await app.inject({
        method: "GET",
        url: "/api/tts/announcement?kind=system_online",
        headers: { authorization: "Bearer valid-token" },
      });
      expect(sysOnline.statusCode).toBe(200);
      expect(sysOnline.rawPayload.equals(fakeAudio)).toBe(true);

      const missingUser = await app.inject({
        method: "GET",
        url: "/api/tts/announcement?kind=online",
        headers: { authorization: "Bearer valid-token" },
      });
      expect(missingUser.statusCode).toBe(400);

      shouldFail = true;
      const unavailable = await app.inject({
        method: "GET",
        url: "/api/tts/announcement?kind=offline&username=OtherUser",
        headers: { authorization: "Bearer valid-token" },
      });
      expect(unavailable.statusCode).toBe(503);
    } finally {
      await app.close();
    }
  });

  it("evicts oldest LRU entries when byte cap is exceeded and skips caching oversized buffers", async () => {
    const cacheDir = await mkdtemp(path.join(os.tmpdir(), "msc-tts-bytes-"));
    tempDirs.push(cacheDir);

    const calls: string[] = [];
    const payloads = new Map<string, Buffer>([
      ["Alpha online", Buffer.alloc(40, 1)],
      ["Bravo online", Buffer.alloc(40, 2)],
      ["Charlie online", Buffer.alloc(40, 3)],
      ["Oversize online", Buffer.alloc(120, 4)],
    ]);

    const synthesizer = vi.fn(async (text: string) => {
      calls.push(text);
      return payloads.get(text) ?? Buffer.alloc(10, 9);
    });

    const service = createTtsService({
      cacheDir,
      synthesizer,
      maxMemoryBytes: 100,
    });

    // Insert Alpha (40B) and Bravo (40B) -> 80B total in memory.
    await service.getAnnouncementAudio("online", "Alpha");
    await service.getAnnouncementAudio("online", "Bravo");
    // Touch Alpha so Bravo becomes the oldest LRU entry.
    await service.getAnnouncementAudio("online", "Alpha");
    expect(synthesizer).toHaveBeenCalledTimes(2);

    // Insert Charlie (40B) -> 80 + 40 > 100, so Bravo is evicted, leaving Alpha + Charlie (80B).
    await service.getAnnouncementAudio("online", "Charlie");
    expect(synthesizer).toHaveBeenCalledTimes(3);

    // Oversized buffer (120B > 100B) still returns and disk-caches without entering memory or evicting Alpha/Charlie.
    const big = await service.getAnnouncementAudio("online", "Oversize");
    expect(big.byteLength).toBe(120);
    expect(synthesizer).toHaveBeenCalledTimes(4);

    // Confirm Oversize was written to disk cache (fresh service hits disk without re-synthesizing).
    const diskReader = createTtsService({
      cacheDir,
      synthesizer,
      maxMemoryBytes: 100,
    });
    const bigFromDisk = await diskReader.getAnnouncementAudio("online", "Oversize");
    expect(bigFromDisk.byteLength).toBe(120);
    expect(synthesizer).toHaveBeenCalledTimes(4);

    // Remove disk files to prove Alpha and Charlie remain in memory while Bravo and Oversize were not in memory.
    await rm(cacheDir, { recursive: true, force: true });

    await service.getAnnouncementAudio("online", "Alpha");
    await service.getAnnouncementAudio("online", "Charlie");
    expect(synthesizer).toHaveBeenCalledTimes(4);

    await service.getAnnouncementAudio("online", "Bravo");
    expect(synthesizer).toHaveBeenCalledTimes(5);

    await service.getAnnouncementAudio("online", "Oversize");
    expect(synthesizer).toHaveBeenCalledTimes(6);
  });
});

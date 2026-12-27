import { EventEmitter } from "node:events";
import net from "node:net";
import { PassThrough } from "node:stream";
import type { FastifyReply, FastifyRequest } from "fastify";
import { afterEach, describe, expect, it, vi } from "vitest";

// Allow loopback URLs strictly inside this unit test file
vi.mock("../src/modules/radio/icyMetadata.js", () => ({
  validateRadioStreamUrl: async (rawUrl: string) => new URL(rawUrl),
}));

import {
  clearStreamProxyCaches,
  disposeAllHubs,
  getActiveHubCount,
  normalizeStreamContentType,
  proxyRadioStream,
} from "../src/modules/radio/streamProxy.js";

class FakeResponse extends EventEmitter {
  chunks: Buffer[] = [];
  headers: Record<string, string> = {};
  statusCode = 0;
  headersSent = false;
  writableEnded = false;
  destroyed = false;
  writableLength = 0;
  socket = { setNoDelay: vi.fn() };

  writeHead(statusCode: number, headers: Record<string, string>): void {
    this.statusCode = statusCode;
    this.headers = headers;
    this.headersSent = true;
  }

  flushHeaders(): void {}

  write(chunk: Buffer | Uint8Array | string): boolean {
    if (this.destroyed || this.writableEnded) return false;
    this.chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    this.emit("data-written");
    return true;
  }

  end(): void {
    if (this.writableEnded) return;
    this.writableEnded = true;
    this.destroyed = true;
    this.emit("close");
  }
}

function createFakeReqReply() {
  const raw = new FakeResponse();
  let sentCode = 0;
  let sentBody: unknown = null;
  const reply = {
    raw,
    sent: false,
    hijack: vi.fn(),
    code(code: number) {
      sentCode = code;
      return {
        send(body: unknown) {
          sentBody = body;
          reply.sent = true;
          return Promise.resolve();
        },
      };
    },
  } as unknown as FastifyReply;

  const request = {
    socket: { setNoDelay: vi.fn() },
    log: { warn: vi.fn() },
  } as unknown as FastifyRequest;

  return {
    request,
    reply,
    raw,
    getSent: () => ({ code: sentCode, body: sentBody }),
  };
}

function webStreamFromNode(node: PassThrough): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      node.on("data", (chunk: Buffer) => {
        controller.enqueue(new Uint8Array(chunk));
      });
      node.on("end", () => {
        try {
          controller.close();
        } catch {
          // Already closed
        }
      });
      node.on("error", (err) => {
        try {
          controller.error(err);
        } catch {
          // Already closed
        }
      });
    },
    cancel() {
      node.destroy();
    },
  });
}

describe("normalizeStreamContentType", () => {
  it("normalizes audio/aacp to audio/aac and infers missing types from URL", () => {
    expect(
      normalizeStreamContentType("audio/aacp", "https://example.com/stream"),
    ).toBe("audio/aac");
    expect(
      normalizeStreamContentType(
        "application/octet-stream",
        "https://example.com/live.aac?token=1",
      ),
    ).toBe("audio/aac");
    expect(
      normalizeStreamContentType("", "https://example.com/live.ogg"),
    ).toBe("audio/ogg");
    expect(normalizeStreamContentType(null, "https://example.com/stream")).toBe(
      "audio/mpeg",
    );
    expect(
      normalizeStreamContentType(
        "audio/mpeg; charset=utf-8",
        "https://example.com/stream",
      ),
    ).toBe("audio/mpeg");
    expect(
      normalizeStreamContentType("audio/mp3", "https://example.com/stream"),
    ).toBe("audio/mpeg");
  });
});

describe("proxyRadioStream optimizations", () => {
  afterEach(() => {
    clearStreamProxyCaches();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it("multiplexes listeners on a shared hub and replays buffered burst bytes", async () => {
    const upstream = new PassThrough();
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValueOnce(
      new Response(webStreamFromNode(upstream), {
        status: 200,
        headers: {
          "content-type": "audio/aacp",
          "icy-br": "128",
        },
      }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const listener1 = createFakeReqReply();
    await proxyRadioStream(
      listener1.request,
      listener1.reply,
      "https://hub.example/live",
    );

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(listener1.raw.statusCode).toBe(200);
    expect(listener1.raw.headers["Content-Type"]).toBe("audio/aac");
    expect(listener1.raw.headers["Access-Control-Expose-Headers"]).toBe(
      "Content-Type, icy-br, icy-sr",
    );
    expect(listener1.raw.headers["icy-br"]).toBe("128");
    expect(getActiveHubCount()).toBe(1);

    // Emit initial burst chunk
    const burst = Buffer.alloc(1024, 0x42);
    upstream.write(burst);
    await new Promise((r) => setTimeout(r, 20));
    expect(Buffer.concat(listener1.raw.chunks)).toEqual(burst);

    // Second listener attaches -> zero extra upstream fetch + instant burst replay
    const listener2 = createFakeReqReply();
    await proxyRadioStream(
      listener2.request,
      listener2.reply,
      "https://hub.example/live",
    );

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(Buffer.concat(listener2.raw.chunks)).toEqual(burst);

    // Disconnect both -> idle grace keeps hub alive briefly until disposed
    listener1.raw.end();
    listener2.raw.end();
    expect(getActiveHubCount()).toBe(1);

    disposeAllHubs();
    expect(getActiveHubCount()).toBe(0);
    upstream.destroy();
  });

  it("caches resolved redirect URLs and evicts cache on upstream failure", async () => {
    const stream1 = new PassThrough();
    const stream2 = new PassThrough();
    const stream3 = new PassThrough();

    const fetchMock = vi
      .fn<typeof fetch>()
      // 1st call: initialUrl redirects to finalA
      .mockResolvedValueOnce(
        new Response(null, {
          status: 302,
          headers: { location: "https://cdn-a.example/audio.mp3" },
        }),
      )
      .mockResolvedValueOnce(
        new Response(webStreamFromNode(stream1), {
          status: 200,
          headers: { "content-type": "audio/mpeg" },
        }),
      )
      // 2nd connection after hub closed: hits cached finalA directly (1 fetch)
      .mockResolvedValueOnce(
        new Response(webStreamFromNode(stream2), {
          status: 200,
          headers: { "content-type": "audio/mpeg" },
        }),
      )
      // 3rd connection: cached finalA returns 404 -> evicts cache -> re-resolves initialUrl -> finalB
      .mockResolvedValueOnce(new Response("gone", { status: 404 }))
      .mockResolvedValueOnce(
        new Response(null, {
          status: 302,
          headers: { location: "https://cdn-b.example/audio.mp3" },
        }),
      )
      .mockResolvedValueOnce(
        new Response(webStreamFromNode(stream3), {
          status: 200,
          headers: { "content-type": "audio/mpeg" },
        }),
      );

    vi.stubGlobal("fetch", fetchMock);

    const r1 = createFakeReqReply();
    await proxyRadioStream(
      r1.request,
      r1.reply,
      "https://redir.example/start",
    );
    expect(fetchMock).toHaveBeenCalledTimes(2);
    disposeAllHubs();

    const r2 = createFakeReqReply();
    await proxyRadioStream(
      r2.request,
      r2.reply,
      "https://redir.example/start",
    );
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(String(fetchMock.mock.calls[2]?.[0])).toBe(
      "https://cdn-a.example/audio.mp3",
    );
    disposeAllHubs();

    const r3 = createFakeReqReply();
    await proxyRadioStream(
      r3.request,
      r3.reply,
      "https://redir.example/start",
    );
    expect(fetchMock).toHaveBeenCalledTimes(6);
    expect(String(fetchMock.mock.calls[5]?.[0])).toBe(
      "https://cdn-b.example/audio.mp3",
    );
    disposeAllHubs();

    stream1.destroy();
    stream2.destroy();
    stream3.destroy();
  });

  it("falls back to raw TCP socket for Shoutcast v1 ICY 200 OK streams", async () => {
    const audioPayload = Buffer.from("FAKE_MP3_AUDIO_FRAME_BYTES_123456");
    const server = net.createServer((socket) => {
      socket.once("data", () => {
        socket.write(
          [
            "ICY 200 OK",
            "icy-name:Test Shoutcast v1",
            "icy-br:192",
            "content-type:audio/mpeg",
            "",
            "",
          ].join("\r\n"),
        );
        socket.write(audioPayload);
        socket.end();
      });
    });

    await new Promise<void>((resolve) =>
      server.listen(0, "127.0.0.1", () => resolve()),
    );
    const addr = server.address() as net.AddressInfo;

    try {
      const rr = createFakeReqReply();
      await proxyRadioStream(
        rr.request,
        rr.reply,
        `http://127.0.0.1:${addr.port}/;`,
      );

      await new Promise((r) => setTimeout(r, 80));

      expect(rr.raw.statusCode).toBe(200);
      expect(rr.raw.headers["Content-Type"]).toBe("audio/mpeg");
      expect(rr.raw.headers["icy-br"]).toBe("192");
      expect(Buffer.concat(rr.raw.chunks)).toEqual(audioPayload);
    } finally {
      disposeAllHubs();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

import net from "node:net";
import type { ServerResponse } from "node:http";
import { PassThrough, Readable } from "node:stream";
import type { ReadableStream as NodeWebReadableStream } from "node:stream/web";
import type { FastifyReply, FastifyRequest } from "fastify";
import { validateRadioStreamUrl } from "./icyMetadata.js";
import {
  extractStreamUrlFromPlaylist,
  isPlaylistUrlOrContentType,
} from "./radioBrowserClient.js";

const MAX_REDIRECT_HOPS = 3;
const CONNECT_TIMEOUT_MS = 8_000;
const PROXY_USER_AGENT = "MediaShareComms/1.1.1 (Radio Stream Proxy)";

const RESOLVED_CACHE_TTL_MS = 5 * 60 * 1000;
const MAX_RESOLVED_CACHE_ENTRIES = 200;

const MAX_ICY_HEADER_BYTES = 16 * 1024;

const HUB_BURST_BUFFER_BYTES = 64 * 1024;
const HUB_IDLE_GRACE_MS = 10_000;
const HUB_MAX_LISTENER_BUFFER_BYTES = 256 * 1024;
const MAX_ACTIVE_HUBS = 20;

const FORWARDED_META_HEADERS = [
  "icy-br",
  "icy-sr",
  "ice-audio-info",
] as const;

interface ResolvedCacheEntry {
  finalUrl: string;
  expiresAt: number;
}

const resolvedUrlCache = new Map<string, ResolvedCacheEntry>();

function getCachedResolvedUrl(initialUrl: string): string | null {
  const entry = resolvedUrlCache.get(initialUrl);
  if (!entry) return null;
  if (entry.expiresAt <= Date.now()) {
    resolvedUrlCache.delete(initialUrl);
    return null;
  }
  return entry.finalUrl;
}

function setCachedResolvedUrl(initialUrl: string, finalUrl: string): void {
  if (resolvedUrlCache.has(initialUrl)) {
    resolvedUrlCache.delete(initialUrl);
  } else if (resolvedUrlCache.size >= MAX_RESOLVED_CACHE_ENTRIES) {
    const oldest = resolvedUrlCache.keys().next().value;
    if (oldest !== undefined) {
      resolvedUrlCache.delete(oldest);
    }
  }
  resolvedUrlCache.set(initialUrl, {
    finalUrl,
    expiresAt: Date.now() + RESOLVED_CACHE_TTL_MS,
  });
}

function deleteCachedResolvedUrl(initialUrl: string): void {
  resolvedUrlCache.delete(initialUrl);
}

export function normalizeStreamContentType(
  rawContentType: string | null | undefined,
  finalUrl: string,
): string {
  const baseMime = (rawContentType?.split(";", 1)[0] ?? "").trim().toLowerCase();

  // Chromium/WebView2 handles ADTS AAC+ streams reliably as audio/aac, not audio/aacp
  if (baseMime === "audio/aacp" || baseMime.includes("audio/aacp")) {
    return "audio/aac";
  }

  if (baseMime === "audio/mp3") {
    return "audio/mpeg";
  }

  if (
    !baseMime ||
    baseMime.includes("application/octet-stream") ||
    baseMime.includes("binary/octet-stream")
  ) {
    const cleanPath = finalUrl.split(/[?#]/, 1)[0]?.toLowerCase() ?? "";
    if (cleanPath.endsWith(".aac")) return "audio/aac";
    if (cleanPath.endsWith(".ogg") || cleanPath.endsWith(".opus")) {
      return "audio/ogg";
    }
    if (cleanPath.endsWith(".flac")) return "audio/flac";
    if (cleanPath.endsWith(".webm")) return "audio/webm";
    return "audio/mpeg";
  }

  return baseMime;
}

function isFrameSyncedContentType(contentType: string): boolean {
  const lower = contentType.toLowerCase();
  return (
    lower.includes("audio/mpeg") ||
    lower.includes("audio/mp3") ||
    lower.includes("audio/aac") ||
    lower.includes("audio/aacp")
  );
}

function isIcyHttpParseError(err: unknown): boolean {
  const check = (value: unknown): boolean => {
    if (!value || typeof value !== "object") return false;
    const obj = value as { code?: unknown; message?: unknown };
    if (obj.code === "HPE_INVALID_CONSTANT") return true;
    if (typeof obj.message === "string") {
      if (
        obj.message.includes("HPE_INVALID_CONSTANT") ||
        obj.message.includes("Expected HTTP/")
      ) {
        return true;
      }
    }
    return false;
  };

  if (check(err)) return true;
  if (err && typeof err === "object" && "cause" in err) {
    return check((err as { cause?: unknown }).cause);
  }
  return false;
}

function extractMetadataHeaders(
  headers: Headers | Record<string, string>,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const name of FORWARDED_META_HEADERS) {
    const value =
      headers instanceof Headers ? headers.get(name) : headers[name];
    if (value && value.trim()) {
      out[name] = value.trim();
    }
  }
  return out;
}

interface UpstreamStream {
  status: number;
  ok: boolean;
  contentType: string;
  metadataHeaders: Record<string, string>;
  nodeReadable: Readable | null;
  finalUrl: string;
  close: () => void;
}

function parseRawHeaderBlock(headerBlock: string): {
  status: number;
  headers: Record<string, string>;
} {
  const lines = headerBlock.split(/\r?\n/);
  const statusLine = lines[0] ?? "";
  const statusMatch = /^(?:ICY|HTTP\/1\.[01])\s+(\d{3})\b/i.exec(statusLine);
  const status = statusMatch?.[1] ? Number.parseInt(statusMatch[1], 10) : 0;

  const headers: Record<string, string> = {};
  for (let i = 1; i < lines.length; i += 1) {
    const line = lines[i] ?? "";
    const colon = line.indexOf(":");
    if (colon <= 0) continue;
    const key = line.slice(0, colon).trim().toLowerCase();
    const val = line.slice(colon + 1).trim();
    if (key) {
      headers[key] = val;
    }
  }
  return { status, headers };
}

function findHeaderEnd(buf: Buffer): { index: number; sepLen: number } | null {
  const crlf = buf.indexOf("\r\n\r\n");
  if (crlf !== -1) {
    return { index: crlf, sepLen: 4 };
  }
  const lf = buf.indexOf("\n\n");
  if (lf !== -1) {
    return { index: lf, sepLen: 2 };
  }
  return null;
}

async function openIcyV1TcpStream(
  safeUrl: URL,
  abortSignal: AbortSignal,
): Promise<UpstreamStream> {
  if (abortSignal.aborted) {
    throw new DOMException("The operation was aborted.", "AbortError");
  }

  const host = safeUrl.hostname.replace(/^\[|\]$/g, "");
  const port = safeUrl.port ? Number.parseInt(safeUrl.port, 10) : 80;
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error("Invalid radio stream port");
  }

  const pathWithQuery = `${safeUrl.pathname || "/"}${safeUrl.search}`;

  return new Promise<UpstreamStream>((resolve, reject) => {
    let settled = false;
    let headerBuf: Buffer = Buffer.alloc(0);

    const socket = net.connect({ host, port });
    socket.setNoDelay(true);

    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      abortSignal.removeEventListener("abort", onAbort);
      socket.removeAllListeners("data");
      socket.destroy();
      reject(err);
    };

    const onAbort = () => {
      fail(new DOMException("The operation was aborted.", "AbortError"));
    };
    abortSignal.addEventListener("abort", onAbort, { once: true });

    socket.once("error", (err) => {
      fail(err);
    });

    socket.once("end", () => {
      fail(new Error("Upstream closed connection before sending headers"));
    });

    socket.once("close", () => {
      if (!settled) {
        fail(new Error("Upstream closed connection before sending headers"));
      }
    });

    socket.on("connect", () => {
      if (settled || abortSignal.aborted) return;
      const reqLines = [
        `GET ${pathWithQuery} HTTP/1.0`,
        `Host: ${safeUrl.host}`,
        `User-Agent: ${PROXY_USER_AGENT}`,
        "Icy-MetaData: 0",
        "Accept: */*",
        "Connection: close",
        "",
        "",
      ];
      socket.write(reqLines.join("\r\n"));
    });

    const onHeaderData = (chunk: Buffer) => {
      if (settled) return;
      headerBuf =
        headerBuf.length === 0 ? chunk : Buffer.concat([headerBuf, chunk]);

      const marker = findHeaderEnd(headerBuf);
      if (!marker) {
        if (headerBuf.length > MAX_ICY_HEADER_BYTES) {
          fail(new Error("Upstream ICY response headers exceeded limit"));
        }
        return;
      }

      if (marker.index > MAX_ICY_HEADER_BYTES) {
        fail(new Error("Upstream ICY response headers exceeded limit"));
        return;
      }

      const headerBlock = headerBuf
        .subarray(0, marker.index)
        .toString("latin1");
      const remainder = headerBuf.subarray(marker.index + marker.sepLen);
      const { status, headers } = parseRawHeaderBlock(headerBlock);

      if (status !== 200) {
        fail(
          new Error(
            status > 0
              ? `Radio stream responded with status ${status}`
              : "Invalid ICY/HTTP response from upstream",
          ),
        );
        return;
      }

      settled = true;
      abortSignal.removeEventListener("abort", onAbort);
      socket.off("data", onHeaderData);

      const pass = new PassThrough();
      const closeStream = () => {
        if (!socket.destroyed) socket.destroy();
        if (!pass.destroyed) pass.destroy();
      };

      const onPostAbort = () => {
        closeStream();
      };
      abortSignal.addEventListener("abort", onPostAbort, { once: true });

      socket.on("error", () => {
        if (!pass.destroyed) pass.end();
      });
      pass.once("close", () => {
        abortSignal.removeEventListener("abort", onPostAbort);
        if (!socket.destroyed) socket.destroy();
      });

      if (remainder.length > 0) {
        pass.write(remainder);
      }
      socket.pipe(pass);

      const finalUrl = safeUrl.toString();
      resolve({
        status: 200,
        ok: true,
        contentType: normalizeStreamContentType(
          headers["content-type"],
          finalUrl,
        ),
        metadataHeaders: extractMetadataHeaders(headers),
        nodeReadable: pass,
        finalUrl,
        close: closeStream,
      });
    };

    socket.on("data", onHeaderData);
  });
}

async function openUpstreamFromUrl(
  initialUrl: string,
  abortSignal: AbortSignal,
): Promise<UpstreamStream> {
  let currentUrl = initialUrl;

  for (let hop = 0; hop <= MAX_REDIRECT_HOPS; hop += 1) {
    const safeUrl = await validateRadioStreamUrl(currentUrl);
    let response: Response;
    try {
      response = await fetch(safeUrl, {
        method: "GET",
        headers: {
          "User-Agent": PROXY_USER_AGENT,
          "Icy-MetaData": "0",
          "Accept-Encoding": "identity",
          Accept: "*/*",
        },
        redirect: "manual",
        signal: abortSignal,
      });
    } catch (err) {
      if (safeUrl.protocol === "http:" && isIcyHttpParseError(err)) {
        return openIcyV1TcpStream(safeUrl, abortSignal);
      }
      throw err;
    }

    if (
      response.status >= 300 &&
      response.status < 400 &&
      response.headers.get("location")
    ) {
      const location = response.headers.get("location")!;
      await response.body?.cancel().catch(() => {});
      currentUrl = new URL(location, safeUrl).toString();
      continue;
    }

    if (
      response.ok &&
      isPlaylistUrlOrContentType(
        safeUrl.toString(),
        response.headers.get("content-type"),
      )
    ) {
      const text = await response.text();
      const target = extractStreamUrlFromPlaylist(text);
      if (!target) {
        throw new Error("Playlist did not contain a valid stream URL");
      }
      currentUrl = target;
      continue;
    }

    const finalUrl = safeUrl.toString();
    if (!response.ok || !response.body) {
      await response.body?.cancel().catch(() => {});
      return {
        status: response.status,
        ok: false,
        contentType: "audio/mpeg",
        metadataHeaders: {},
        nodeReadable: null,
        finalUrl,
        close: () => {},
      };
    }

    const nodeReadable = Readable.fromWeb(
      response.body as unknown as NodeWebReadableStream<Uint8Array>,
    );
    return {
      status: response.status,
      ok: true,
      contentType: normalizeStreamContentType(
        response.headers.get("content-type"),
        finalUrl,
      ),
      metadataHeaders: extractMetadataHeaders(response.headers),
      nodeReadable,
      finalUrl,
      close: () => {
        if (!nodeReadable.destroyed) {
          nodeReadable.destroy();
        }
      },
    };
  }

  throw new Error("Too many redirects while connecting to radio stream");
}

async function openSafeUpstreamStream(
  initialUrl: string,
  abortSignal: AbortSignal,
): Promise<UpstreamStream> {
  const cachedFinalUrl = getCachedResolvedUrl(initialUrl);
  if (cachedFinalUrl && cachedFinalUrl !== initialUrl) {
    try {
      const cachedStream = await openUpstreamFromUrl(
        cachedFinalUrl,
        abortSignal,
      );
      if (cachedStream.ok && cachedStream.nodeReadable) {
        setCachedResolvedUrl(initialUrl, cachedStream.finalUrl);
        return cachedStream;
      }
      cachedStream.close();
      deleteCachedResolvedUrl(initialUrl);
    } catch {
      if (abortSignal.aborted) {
        throw new DOMException("The operation was aborted.", "AbortError");
      }
      deleteCachedResolvedUrl(initialUrl);
    }
  }

  const stream = await openUpstreamFromUrl(initialUrl, abortSignal);
  if (stream.ok && stream.nodeReadable) {
    setCachedResolvedUrl(initialUrl, stream.finalUrl);
  } else {
    deleteCachedResolvedUrl(initialUrl);
  }
  return stream;
}

interface HubEntry {
  finalUrl: string;
  contentType: string;
  metadataHeaders: Record<string, string>;
  frameSynced: boolean;
  ringChunks: Buffer[];
  ringBytes: number;
  listeners: Set<ServerResponse>;
  nodeReadable: Readable;
  abort: () => void;
  idleTimer: ReturnType<typeof setTimeout> | null;
  closed: boolean;
}

const activeHubs = new Map<string, HubEntry>();

function buildStreamResponseHeaders(
  contentType: string,
  metadataHeaders: Record<string, string>,
): Record<string, string> {
  return {
    "Content-Type": contentType,
    "Accept-Ranges": "none",
    "Cache-Control": "no-store, no-cache, no-transform",
    "X-Accel-Buffering": "no",
    "X-Content-Type-Options": "nosniff",
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Expose-Headers": "Content-Type, icy-br, icy-sr",
    Connection: "close",
    ...metadataHeaders,
  };
}

function closeHubEntry(entry: HubEntry): void {
  if (entry.closed) return;
  entry.closed = true;
  if (entry.idleTimer !== null) {
    clearTimeout(entry.idleTimer);
    entry.idleTimer = null;
  }
  if (activeHubs.get(entry.finalUrl) === entry) {
    activeHubs.delete(entry.finalUrl);
  }
  entry.abort();
  if (!entry.nodeReadable.destroyed) {
    entry.nodeReadable.destroy();
  }
  for (const res of entry.listeners) {
    if (!res.destroyed && !res.writableEnded) {
      res.end();
    }
  }
  entry.listeners.clear();
  entry.ringChunks = [];
  entry.ringBytes = 0;
}

function scheduleHubIdleClose(entry: HubEntry): void {
  if (entry.listeners.size === 0 && !entry.closed && entry.idleTimer === null) {
    entry.idleTimer = setTimeout(() => {
      entry.idleTimer = null;
      if (entry.listeners.size === 0) {
        closeHubEntry(entry);
      }
    }, HUB_IDLE_GRACE_MS);
    entry.idleTimer.unref?.();
  }
}

function detachHubListener(entry: HubEntry, res: ServerResponse): void {
  entry.listeners.delete(res);
  scheduleHubIdleClose(entry);
}

function pushRingChunk(entry: HubEntry, chunk: Buffer): void {
  if (chunk.length === 0) return;
  if (chunk.length >= HUB_BURST_BUFFER_BYTES) {
    entry.ringChunks = [chunk.subarray(chunk.length - HUB_BURST_BUFFER_BYTES)];
    entry.ringBytes = HUB_BURST_BUFFER_BYTES;
    return;
  }
  entry.ringChunks.push(chunk);
  entry.ringBytes += chunk.length;
  while (entry.ringBytes > HUB_BURST_BUFFER_BYTES && entry.ringChunks.length > 0) {
    const oldest = entry.ringChunks.shift()!;
    entry.ringBytes -= oldest.length;
  }
}

function createHubEntry(
  stream: UpstreamStream,
  abort: () => void,
): HubEntry {
  const nodeReadable = stream.nodeReadable!;
  const entry: HubEntry = {
    finalUrl: stream.finalUrl,
    contentType: stream.contentType,
    metadataHeaders: stream.metadataHeaders,
    frameSynced: isFrameSyncedContentType(stream.contentType),
    ringChunks: [],
    ringBytes: 0,
    listeners: new Set(),
    nodeReadable,
    abort,
    idleTimer: null,
    closed: false,
  };

  activeHubs.set(entry.finalUrl, entry);

  nodeReadable.on("data", (rawChunk: Buffer | Uint8Array | string) => {
    if (entry.closed) return;
    const chunk = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk);
    if (entry.frameSynced) {
      pushRingChunk(entry, chunk);
    }
    for (const res of entry.listeners) {
      if (
        res.destroyed ||
        res.writableEnded ||
        res.writableLength > HUB_MAX_LISTENER_BUFFER_BYTES
      ) {
        entry.listeners.delete(res);
        if (!res.destroyed && !res.writableEnded) {
          res.end();
        }
        continue;
      }
      res.write(chunk);
    }
    if (entry.listeners.size === 0 && entry.idleTimer === null) {
      scheduleHubIdleClose(entry);
    }
  });

  nodeReadable.once("end", () => {
    closeHubEntry(entry);
  });
  nodeReadable.once("error", () => {
    closeHubEntry(entry);
  });
  nodeReadable.once("close", () => {
    closeHubEntry(entry);
  });

  return entry;
}

function attachListenerToHub(
  request: FastifyRequest,
  reply: FastifyReply,
  entry: HubEntry,
): void {
  if (entry.idleTimer !== null) {
    clearTimeout(entry.idleTimer);
    entry.idleTimer = null;
  }

  request.socket?.setNoDelay?.(true);
  reply.raw.socket?.setNoDelay?.(true);

  reply.hijack();
  reply.raw.writeHead(
    200,
    buildStreamResponseHeaders(entry.contentType, entry.metadataHeaders),
  );
  reply.raw.flushHeaders?.();

  entry.listeners.add(reply.raw);

  reply.raw.once("close", () => {
    detachHubListener(entry, reply.raw);
  });
  reply.raw.once("error", () => {
    detachHubListener(entry, reply.raw);
  });

  if (entry.frameSynced && entry.ringChunks.length > 0) {
    for (const chunk of entry.ringChunks) {
      if (reply.raw.destroyed || reply.raw.writableEnded) {
        break;
      }
      reply.raw.write(chunk);
    }
  }
}

export function disposeAllHubs(): void {
  for (const entry of [...activeHubs.values()]) {
    closeHubEntry(entry);
  }
  activeHubs.clear();
}

export function clearStreamProxyCaches(): void {
  resolvedUrlCache.clear();
  disposeAllHubs();
}

export function getActiveHubCount(): number {
  return activeHubs.size;
}

export async function proxyRadioStream(
  request: FastifyRequest,
  reply: FastifyReply,
  streamUrl: string,
): Promise<void> {
  // Fast path: attach immediately to an active hub (zero DNS / upstream handshake)
  const cachedFinalUrl = getCachedResolvedUrl(streamUrl);
  const existingHub =
    (cachedFinalUrl ? activeHubs.get(cachedFinalUrl) : undefined) ??
    activeHubs.get(streamUrl);
  if (existingHub && !existingHub.closed) {
    attachListenerToHub(request, reply, existingHub);
    return;
  }

  const upstreamAbort = new AbortController();
  const connectTimer = setTimeout(
    () => upstreamAbort.abort(),
    CONNECT_TIMEOUT_MS,
  );

  const onClientClose = () => {
    if (!reply.raw.writableEnded) {
      upstreamAbort.abort();
    }
  };
  reply.raw.once("close", onClientClose);

  try {
    const stream = await openSafeUpstreamStream(
      streamUrl,
      upstreamAbort.signal,
    );
    clearTimeout(connectTimer);
    reply.raw.off("close", onClientClose);

    if (!stream.ok || !stream.nodeReadable) {
      stream.close();
      if (!reply.sent) {
        await reply.code(502).send({
          error: {
            code: "RADIO_UPSTREAM_ERROR",
            message: `Radio stream responded with status ${stream.status}`,
          },
        });
      }
      return;
    }

    // Client may have disconnected while awaiting upstream connection
    if (reply.raw.destroyed || reply.raw.writableEnded) {
      stream.close();
      upstreamAbort.abort();
      return;
    }

    // Deduplicate concurrent connections that resolved to the same finalUrl
    const raceWinner = activeHubs.get(stream.finalUrl);
    if (raceWinner && !raceWinner.closed) {
      stream.close();
      upstreamAbort.abort();
      attachListenerToHub(request, reply, raceWinner);
      return;
    }

    if (activeHubs.size < MAX_ACTIVE_HUBS) {
      const entry = createHubEntry(stream, () => upstreamAbort.abort());
      attachListenerToHub(request, reply, entry);
      return;
    }

    // Hub table full -> fall back to direct unshared pipe
    request.socket?.setNoDelay?.(true);
    reply.raw.socket?.setNoDelay?.(true);

    reply.hijack();
    reply.raw.writeHead(
      200,
      buildStreamResponseHeaders(stream.contentType, stream.metadataHeaders),
    );
    reply.raw.flushHeaders?.();

    const nodeReadable = stream.nodeReadable;
    nodeReadable.on("error", () => {
      upstreamAbort.abort();
      if (!reply.raw.destroyed) {
        reply.raw.end();
      }
    });

    reply.raw.once("close", () => {
      upstreamAbort.abort();
      stream.close();
    });

    nodeReadable.pipe(reply.raw);
  } catch (err) {
    clearTimeout(connectTimer);
    reply.raw.off("close", onClientClose);
    if (reply.raw.headersSent || reply.sent) {
      if (!reply.raw.destroyed) {
        reply.raw.end();
      }
      return;
    }
    const message =
      err instanceof Error ? err.message : "Failed to connect to radio stream";
    request.log.warn({ err, streamUrl }, "Radio stream proxy failed");
    await reply.code(502).send({
      error: {
        code: "RADIO_PROXY_FAILED",
        message,
      },
    });
  }
}

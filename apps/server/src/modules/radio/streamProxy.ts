import { Readable } from "node:stream";
import type { ReadableStream as NodeWebReadableStream } from "node:stream/web";
import type { FastifyReply, FastifyRequest } from "fastify";
import { validateRadioStreamUrl } from "./icyMetadata.js";
import {
  extractStreamUrlFromPlaylist,
  isPlaylistUrlOrContentType,
} from "./radioBrowserClient.js";

const MAX_REDIRECT_HOPS = 3;
const CONNECT_TIMEOUT_MS = 10_000;
const PROXY_USER_AGENT = "MediaShareComms/1.1.1 (Radio Stream Proxy)";

async function openSafeUpstreamStream(
  initialUrl: string,
  abortSignal: AbortSignal,
): Promise<{ response: Response; finalUrl: string }> {
  let currentUrl = initialUrl;

  for (let hop = 0; hop <= MAX_REDIRECT_HOPS; hop += 1) {
    const safeUrl = await validateRadioStreamUrl(currentUrl);
    const response = await fetch(safeUrl, {
      method: "GET",
      headers: {
        "User-Agent": PROXY_USER_AGENT,
        Accept: "*/*",
      },
      redirect: "manual",
      signal: abortSignal,
    });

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

    return { response, finalUrl: safeUrl.toString() };
  }

  throw new Error("Too many redirects while connecting to radio stream");
}

export async function proxyRadioStream(
  request: FastifyRequest,
  reply: FastifyReply,
  streamUrl: string,
): Promise<void> {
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
    const { response } = await openSafeUpstreamStream(
      streamUrl,
      upstreamAbort.signal,
    );
    clearTimeout(connectTimer);

    if (!response.ok || !response.body) {
      reply.raw.off("close", onClientClose);
      await response.body?.cancel().catch(() => {});
      if (!reply.sent) {
        reply.code(502).send({
          error: {
            code: "RADIO_UPSTREAM_ERROR",
            message: `Radio stream responded with status ${response.status}`,
          },
        });
      }
      return;
    }

    const rawCt = response.headers.get("content-type") || "audio/mpeg";
    const lowerCt = rawCt.toLowerCase();
    // Chromium/WebView2 handles ADTS AAC+ streams reliably as audio/aac, not audio/aacp
    const contentType = lowerCt.includes("audio/aacp") ? "audio/aac" : rawCt;
    reply.hijack();
    reply.raw.writeHead(200, {
      "Content-Type": contentType,
      "Accept-Ranges": "none",
      "Cache-Control": "no-store, no-cache, no-transform",
      "X-Accel-Buffering": "no",
      "X-Content-Type-Options": "nosniff",
      "Access-Control-Allow-Origin": "*",
      Connection: "close",
    });
    reply.raw.flushHeaders?.();

    const nodeReadable = Readable.fromWeb(
      response.body as unknown as NodeWebReadableStream<Uint8Array>,
    );

    nodeReadable.on("error", () => {
      upstreamAbort.abort();
      if (!reply.raw.destroyed) {
        reply.raw.end();
      }
    });

    reply.raw.once("close", () => {
      upstreamAbort.abort();
      nodeReadable.destroy();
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

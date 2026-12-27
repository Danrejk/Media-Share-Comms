import { isIP } from "node:net";
import {
  SsrfError,
  defaultDnsLookup,
  isPrivateOrReservedIp,
  type DnsLookupFn,
} from "../media/ssrf.js";
import {
  extractStreamUrlFromPlaylist,
  isPlaylistUrlOrContentType,
} from "./radioBrowserClient.js";

const ICY_PROBE_TIMEOUT_MS = 8_000;
const ICY_POLL_INTERVAL_MS = 12_000;
const ICY_MAX_PROBE_BYTES = 256 * 1024;
const ICY_MAX_REDIRECT_HOPS = 3;
const ICY_EMPTY_CLEAR_THRESHOLD = 2;
const ICY_USER_AGENT = "MediaShareComms/1.1.1 (ICY Metadata Reader)";
const DNS_CACHE_TTL_MS = 5 * 60 * 1000;
const DNS_CACHE_MAX_ENTRIES = 200;

const dnsValidationCache = new Map<string, number>();

export async function validateRadioStreamUrl(
  rawUrl: string,
  dnsLookup: DnsLookupFn = defaultDnsLookup,
): Promise<URL> {
  if (typeof rawUrl !== "string" || rawUrl.includes("\0")) {
    throw new SsrfError("INVALID_URL", "Invalid radio stream URL");
  }

  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed.length > 1024) {
    throw new SsrfError("INVALID_URL", "Radio stream URL length is invalid");
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new SsrfError("INVALID_URL", "Radio stream URL is malformed");
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new SsrfError(
      "SSRF_BLOCKED",
      "Only http:// and https:// radio stream URLs are permitted",
    );
  }

  if (parsed.username !== "" || parsed.password !== "") {
    throw new SsrfError(
      "SSRF_BLOCKED",
      "URLs with embedded credentials are not permitted",
    );
  }

  const normalizedHost = parsed.hostname
    .toLowerCase()
    .replace(/\.+$/, "")
    .replace(/^\[|\]$/g, "");

  if (
    !normalizedHost ||
    normalizedHost === "localhost" ||
    normalizedHost.endsWith(".localhost") ||
    normalizedHost.includes("..")
  ) {
    throw new SsrfError(
      "SSRF_BLOCKED",
      "Localhost radio stream URLs are not permitted",
    );
  }

  if (isIP(normalizedHost) !== 0) {
    if (isPrivateOrReservedIp(normalizedHost)) {
      throw new SsrfError(
        "SSRF_BLOCKED",
        "Private or reserved IP radio stream URLs are not permitted",
      );
    }
    return parsed;
  }

  const useCache = dnsLookup === defaultDnsLookup;
  if (useCache) {
    const expiresAt = dnsValidationCache.get(normalizedHost);
    if (expiresAt !== undefined && expiresAt > Date.now()) {
      return parsed;
    }
  }

  let records;
  try {
    records = await dnsLookup(normalizedHost);
  } catch {
    throw new SsrfError(
      "INVALID_URL",
      `Could not resolve host for radio stream: ${normalizedHost}`,
    );
  }

  if (records.length === 0) {
    throw new SsrfError(
      "INVALID_URL",
      `No DNS records found for radio stream host: ${normalizedHost}`,
    );
  }

  for (const record of records) {
    if (isPrivateOrReservedIp(record.address)) {
      throw new SsrfError(
        "SSRF_BLOCKED",
        "Radio stream host resolves to a private or reserved IP address",
      );
    }
  }

  if (useCache) {
    if (dnsValidationCache.size >= DNS_CACHE_MAX_ENTRIES) {
      const oldest = dnsValidationCache.keys().next().value;
      if (oldest !== undefined) {
        dnsValidationCache.delete(oldest);
      }
    }
    dnsValidationCache.set(normalizedHost, Date.now() + DNS_CACHE_TTL_MS);
  }

  return parsed;
}

export function parseIcyStreamTitle(metaString: string): string | null {
  const cleaned = metaString.replace(/\0/g, "").trim();
  if (!cleaned) {
    return null;
  }
  const match = /StreamTitle='((?:\\'|[^'])*)';?/i.exec(cleaned);
  if (!match?.[1]) {
    return null;
  }
  const title = match[1].replace(/\\'/g, "'").trim();
  if (!title || title === "-" || title === " - ") {
    return null;
  }
  return title.slice(0, 255);
}

/**
 * Parses the first ICY metadata block from a raw byte buffer given `metaint`.
 * Exported for unit testing.
 */
export function extractIcyTitleFromBuffer(
  buffer: Uint8Array,
  metaint: number,
): string | null {
  if (!Number.isInteger(metaint) || metaint <= 0) {
    return null;
  }
  if (buffer.length <= metaint) {
    return null;
  }
  const lengthByte = buffer[metaint];
  if (lengthByte === undefined) {
    return null;
  }
  const metaLength = lengthByte * 16;
  if (metaLength === 0) {
    return null;
  }
  const start = metaint + 1;
  const end = start + metaLength;
  if (buffer.length < end) {
    return null;
  }
  const metaBytes = buffer.slice(start, end);
  const decoder = new TextDecoder("utf-8", { fatal: false });
  return parseIcyStreamTitle(decoder.decode(metaBytes));
}

export interface ProbeIcyOptions {
  fetchFn?: (input: string | URL, init?: RequestInit) => Promise<Response>;
  dnsLookup?: DnsLookupFn;
  timeoutMs?: number;
}

export type IcyProbeResult =
  | { status: "ok"; title: string | null }
  | { status: "unsupported" }
  | { status: "error" };

export async function probeIcyNowPlayingDetailed(
  streamUrl: string,
  options: ProbeIcyOptions = {},
): Promise<IcyProbeResult> {
  const fetchFn = options.fetchFn ?? ((url, init) => fetch(url, init));
  const timeoutMs = options.timeoutMs ?? ICY_PROBE_TIMEOUT_MS;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    let currentUrl = streamUrl;
    let response: Response | null = null;

    for (let hop = 0; hop <= ICY_MAX_REDIRECT_HOPS; hop += 1) {
      const safeUrl = await validateRadioStreamUrl(currentUrl, options.dnsLookup);
      const res = await fetchFn(safeUrl, {
        method: "GET",
        headers: {
          "Icy-MetaData": "1",
          "User-Agent": ICY_USER_AGENT,
          "Cache-Control": "no-cache, no-store",
          Pragma: "no-cache",
          Connection: "close",
        },
        redirect: "manual",
        signal: controller.signal,
      });

      if (res.status >= 300 && res.status < 400) {
        const location = res.headers.get("location");
        await res.body?.cancel().catch(() => {});
        if (!location) {
          return { status: "error" };
        }
        currentUrl = new URL(location, safeUrl).toString();
        continue;
      }

      if (
        res.ok &&
        isPlaylistUrlOrContentType(
          safeUrl.toString(),
          res.headers.get("content-type"),
        )
      ) {
        const text = await res.text();
        const target = extractStreamUrlFromPlaylist(text);
        if (!target) {
          return { status: "error" };
        }
        currentUrl = target;
        continue;
      }

      if (res.url && res.url !== safeUrl.toString()) {
        await validateRadioStreamUrl(res.url, options.dnsLookup);
      }

      response = res;
      break;
    }

    if (!response || !response.ok || !response.body) {
      return { status: "error" };
    }

    const metaintRaw = response.headers.get("icy-metaint");
    const metaint = metaintRaw ? Number.parseInt(metaintRaw, 10) : 0;
    if (
      !Number.isInteger(metaint) ||
      metaint <= 0 ||
      metaint > ICY_MAX_PROBE_BYTES - 4096
    ) {
      await response.body.cancel().catch(() => {});
      return { status: "unsupported" };
    }

    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let totalBytes = 0;

    try {
      while (totalBytes < ICY_MAX_PROBE_BYTES) {
        const { value, done } = await reader.read();
        if (done || !value) {
          break;
        }
        chunks.push(value);
        totalBytes += value.byteLength;

        if (totalBytes > metaint) {
          const combined = new Uint8Array(totalBytes);
          let offset = 0;
          for (const chunk of chunks) {
            combined.set(chunk, offset);
            offset += chunk.byteLength;
          }
          const lengthByte = combined[metaint];
          if (lengthByte === undefined) {
            continue;
          }
          const needed = metaint + 1 + lengthByte * 16;
          if (totalBytes >= needed) {
            return {
              status: "ok",
              title: extractIcyTitleFromBuffer(combined, metaint),
            };
          }
        }
      }
    } finally {
      await reader.cancel().catch(() => {});
    }

    return { status: "error" };
  } catch {
    return { status: "error" };
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
}

export async function probeIcyNowPlaying(
  streamUrl: string,
  options: ProbeIcyOptions = {},
): Promise<string | null> {
  const result = await probeIcyNowPlayingDetailed(streamUrl, options);
  return result.status === "ok" ? result.title : null;
}

interface MonitoredRoomState {
  roomId: string;
  stationName: string;
  streamUrl: string;
  trackTitle: string | null;
  consecutiveEmptyReads: number;
  timer: ReturnType<typeof setInterval>;
  inFlight: boolean;
}

export interface RadioMetadataMonitorOptions {
  pollIntervalMs?: number;
  probeFn?: (streamUrl: string) => Promise<string | null>;
  onTrackChanged: (
    roomId: string,
    stationName: string,
    trackTitle: string | null,
  ) => void;
}

/**
 * Polls ICY metadata strictly for active radio rooms that currently have >= 1
 * connected listener. Uses short probe requests instead of persistent streams.
 */
export class RadioMetadataMonitor {
  private readonly pollIntervalMs: number;
  private readonly probeDetailedFn: (streamUrl: string) => Promise<IcyProbeResult>;
  private readonly onTrackChanged: RadioMetadataMonitorOptions["onTrackChanged"];
  private readonly rooms = new Map<string, MonitoredRoomState>();
  private disposed = false;

  constructor(options: RadioMetadataMonitorOptions) {
    this.pollIntervalMs = options.pollIntervalMs ?? ICY_POLL_INTERVAL_MS;
    this.probeDetailedFn = options.probeFn
      ? async (url) => ({ status: "ok", title: await options.probeFn!(url) })
      : (url) => probeIcyNowPlayingDetailed(url);
    this.onTrackChanged = options.onTrackChanged;
  }

  ensureMonitoring(
    roomId: string,
    stationName: string,
    streamUrl: string,
  ): void {
    if (this.disposed) return;

    const existing = this.rooms.get(roomId);
    if (existing) {
      if (
        existing.streamUrl === streamUrl &&
        existing.stationName === stationName
      ) {
        return;
      }
      this.updateStation(roomId, stationName, streamUrl);
      return;
    }

    const state: MonitoredRoomState = {
      roomId,
      stationName,
      streamUrl,
      trackTitle: null,
      consecutiveEmptyReads: 0,
      inFlight: false,
      timer: setInterval(() => {
        void this.pollRoom(roomId);
      }, this.pollIntervalMs),
    };
    state.timer.unref?.();

    this.rooms.set(roomId, state);
    void this.pollRoom(roomId);
  }

  updateStation(
    roomId: string,
    stationName: string,
    streamUrl: string,
  ): void {
    const existing = this.rooms.get(roomId);
    if (!existing) {
      return;
    }
    const streamChanged = existing.streamUrl !== streamUrl;
    existing.stationName = stationName;
    existing.streamUrl = streamUrl;
    if (streamChanged) {
      existing.trackTitle = null;
      existing.consecutiveEmptyReads = 0;
      this.onTrackChanged(roomId, stationName, null);
      void this.pollRoom(roomId);
    }
  }

  stopMonitoring(roomId: string): void {
    const existing = this.rooms.get(roomId);
    if (!existing) {
      return;
    }
    clearInterval(existing.timer);
    this.rooms.delete(roomId);
  }

  getNowPlaying(roomId: string): string | null {
    return this.rooms.get(roomId)?.trackTitle ?? null;
  }

  private async pollRoom(roomId: string): Promise<void> {
    const state = this.rooms.get(roomId);
    if (!state || state.inFlight || this.disposed) {
      return;
    }
    state.inFlight = true;
    const expectedUrl = state.streamUrl;
    try {
      const result = await this.probeDetailedFn(expectedUrl);
      // Ignore stale result if station changed or monitoring stopped while probing
      const current = this.rooms.get(roomId);
      if (!current || current.streamUrl !== expectedUrl || this.disposed) {
        return;
      }
      if (result.status === "ok") {
        if (result.title !== null) {
          current.consecutiveEmptyReads = 0;
          if (result.title !== current.trackTitle) {
            current.trackTitle = result.title;
            this.onTrackChanged(roomId, current.stationName, result.title);
          }
        } else {
          current.consecutiveEmptyReads += 1;
          if (
            current.consecutiveEmptyReads >= ICY_EMPTY_CLEAR_THRESHOLD &&
            current.trackTitle !== null
          ) {
            current.trackTitle = null;
            this.onTrackChanged(roomId, current.stationName, null);
          }
        }
      }
    } catch {
      // ICY metadata is best-effort and never breaks playback.
    } finally {
      const current = this.rooms.get(roomId);
      if (current) {
        current.inFlight = false;
      }
    }
  }

  dispose(): void {
    this.disposed = true;
    for (const state of this.rooms.values()) {
      clearInterval(state.timer);
    }
    this.rooms.clear();
  }
}

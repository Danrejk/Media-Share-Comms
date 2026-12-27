import type {
  RadioCountrySummary,
  RadioStation,
  RadioStationSearchQuery,
  RadioTagSummary,
} from "@media-share/shared";

const DEFAULT_MIRRORS = [
  "https://de1.api.radio-browser.info",
  "https://fi1.api.radio-browser.info",
  "https://at1.api.radio-browser.info",
] as const;

const USER_AGENT = "MediaShareComms/1.1.1 (+https://github.com/Danrejk/Media-Share-Comms)";
const SEARCH_CACHE_TTL_MS = 5 * 60 * 1000;
const PRESETS_CACHE_TTL_MS = 30 * 60 * 1000;
const MAX_CACHE_ENTRIES = 100;
const FETCH_TIMEOUT_MS = 6_000;
const HEDGE_DELAY_MS = 1_200;

interface RawRadioBrowserStation {
  stationuuid?: string;
  name?: string;
  url?: string;
  url_resolved?: string;
  homepage?: string;
  favicon?: string;
  countrycode?: string;
  country?: string;
  tags?: string;
  codec?: string;
  bitrate?: number;
  hls?: number;
  lastcheckok?: number;
  geo_lat?: number | null;
  geo_long?: number | null;
  clickcount?: number;
}

interface RawRadioBrowserTag {
  name?: string;
  stationcount?: number;
}

interface RawRadioBrowserCountry {
  name?: string;
  iso_3166_1?: string;
  stationcount?: number;
}

interface CacheEntry<T> {
  value: T;
  expiresAt: number;
}

export type FetchLike = (
  input: string | URL,
  init?: RequestInit,
) => Promise<Response>;

interface PresetDefinition {
  searchName: string;
  fallback: RadioStation;
}

export const POLISH_RADIO_PRESETS: readonly PresetDefinition[] = [
  {
    searchName: "Radio Kaszëbë",
    fallback: {
      stationUuid: null,
      name: "Radio Kaszëbë",
      streamUrl: "http://x.radiokaszebe.pl:9000/",
      homepageUrl: "https://radiokaszebe.pl",
      faviconUrl: null,
      countryCode: "PL",
      country: "Poland",
      tags: ["local", "kashubian", "polish"],
      codec: "MP3",
      bitrate: 128,
      geoLat: 54.5708,
      geoLong: 18.3879,
    },
  },
  {
    searchName: "Radio 357",
    fallback: {
      stationUuid: null,
      name: "Radio 357",
      streamUrl: "https://stream.radio357.pl/",
      homepageUrl: "https://radio357.pl",
      faviconUrl: null,
      countryCode: "PL",
      country: "Poland",
      tags: ["rock", "pop", "polish"],
      codec: "MP3",
      bitrate: 128,
      geoLat: 52.2319,
      geoLong: 21.0067,
    },
  },
  {
    searchName: "Radio Nowy Świat",
    fallback: {
      stationUuid: null,
      name: "Radio Nowy Świat",
      streamUrl: "https://stream.nowyswiat.online/mp3",
      homepageUrl: "https://nowyswiat.online",
      faviconUrl: null,
      countryCode: "PL",
      country: "Poland",
      tags: ["news", "music", "polish"],
      codec: "MP3",
      bitrate: 128,
      geoLat: 52.2255,
      geoLong: 21.0175,
    },
  },
  {
    searchName: "RMF FM",
    fallback: {
      stationUuid: null,
      name: "RMF FM",
      streamUrl: "https://rs6-krk2.rmfstream.pl/rmf_fm",
      homepageUrl: "https://www.rmf.fm",
      faviconUrl: null,
      countryCode: "PL",
      country: "Poland",
      tags: ["pop", "hits", "polish"],
      codec: "MP3",
      bitrate: 128,
      geoLat: 50.0647,
      geoLong: 19.945,
    },
  },
  {
    searchName: "Radio ZET",
    fallback: {
      stationUuid: null,
      name: "Radio ZET",
      streamUrl: "https://r.dcs.redcdn.pl/sc/o2/Eurozet/live/audio.livx?audio=5",
      homepageUrl: "https://www.radiozet.pl",
      faviconUrl: null,
      countryCode: "PL",
      country: "Poland",
      tags: ["pop", "hits", "polish"],
      codec: "AAC",
      bitrate: 128,
      geoLat: 52.219,
      geoLong: 21.012,
    },
  },
  {
    searchName: "Antyradio",
    fallback: {
      stationUuid: null,
      name: "Antyradio",
      streamUrl: "https://an.cdn.eurozet.pl/ant-waw.mp3",
      homepageUrl: "https://www.antyradio.pl",
      faviconUrl: null,
      countryCode: "PL",
      country: "Poland",
      tags: ["rock", "metal", "polish"],
      codec: "MP3",
      bitrate: 128,
      geoLat: 52.238,
      geoLong: 21.001,
    },
  },
  {
    searchName: "Radio Eska",
    fallback: {
      stationUuid: null,
      name: "Radio Eska",
      streamUrl: "https://ic1.smcdn.pl/2380-1.mp3",
      homepageUrl: "https://www.eska.pl",
      faviconUrl: null,
      countryCode: "PL",
      country: "Poland",
      tags: ["dance", "pop", "polish"],
      codec: "MP3",
      bitrate: 128,
      geoLat: 52.244,
      geoLong: 21.022,
    },
  },
  {
    searchName: "Chillizet",
    fallback: {
      stationUuid: null,
      name: "Chillizet",
      streamUrl: "https://ch.cdn.eurozet.pl/chi-waw.mp3",
      homepageUrl: "https://www.chillizet.pl",
      faviconUrl: null,
      countryCode: "PL",
      country: "Poland",
      tags: ["chillout", "jazz", "polish"],
      codec: "MP3",
      bitrate: 128,
      geoLat: 52.214,
      geoLong: 21.025,
    },
  },
  {
    searchName: "Radio Gdańsk",
    fallback: {
      stationUuid: null,
      name: "Radio Gdańsk",
      streamUrl: "https://stream.task.gda.pl:8443/rg1",
      homepageUrl: "https://radiogdansk.pl",
      faviconUrl: null,
      countryCode: "PL",
      country: "Poland",
      tags: ["local", "gdansk", "polish"],
      codec: "MP3",
      bitrate: 128,
      geoLat: 54.352,
      geoLong: 18.6466,
    },
  },
  {
    searchName: "Polskie Radio Trójka",
    fallback: {
      stationUuid: null,
      name: "Polskie Radio Trójka",
      streamUrl: "http://stream3.polskieradio.pl:8904/;",
      homepageUrl: "https://trojka.polskieradio.pl",
      faviconUrl: null,
      countryCode: "PL",
      country: "Poland",
      tags: ["rock", "alternative", "polish"],
      codec: "MP3",
      bitrate: 128,
      geoLat: 52.222,
      geoLong: 21.031,
    },
  },
];

function sanitizeHttpUrl(raw: string | undefined): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 1024) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return null;
    }
    return parsed.toString();
  } catch {
    return null;
  }
}

function normalizeTags(rawTags: string | undefined): string[] {
  if (!rawTags) return [];
  const seen = new Set<string>();
  const result: string[] = [];
  for (const part of rawTags.split(",")) {
    const tag = part.trim().slice(0, 40);
    if (!tag) continue;
    const key = tag.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(tag);
    if (result.length >= 6) break;
  }
  return result;
}

export function mapRawStation(raw: RawRadioBrowserStation): RadioStation | null {
  const name = raw.name?.trim().slice(0, 120);
  if (!name) return null;
  const streamUrl =
    sanitizeHttpUrl(raw.url_resolved) ?? sanitizeHttpUrl(raw.url);
  if (!streamUrl) return null;

  const bitrate =
    typeof raw.bitrate === "number" && Number.isFinite(raw.bitrate)
      ? Math.max(0, Math.min(2000, Math.round(raw.bitrate)))
      : null;

  const rawLat =
    typeof raw.geo_lat === "number" && Number.isFinite(raw.geo_lat)
      ? raw.geo_lat
      : null;
  const rawLong =
    typeof raw.geo_long === "number" && Number.isFinite(raw.geo_long)
      ? raw.geo_long
      : null;
  const hasValidGeo =
    rawLat !== null &&
    rawLong !== null &&
    rawLat >= -90 &&
    rawLat <= 90 &&
    rawLong >= -180 &&
    rawLong <= 180 &&
    !(rawLat === 0 && rawLong === 0);

  const clickCount =
    typeof raw.clickcount === "number" && Number.isFinite(raw.clickcount)
      ? Math.max(0, Math.round(raw.clickcount))
      : null;

  return {
    stationUuid: raw.stationuuid?.trim().slice(0, 128) || null,
    name,
    streamUrl,
    homepageUrl: sanitizeHttpUrl(raw.homepage),
    faviconUrl: sanitizeHttpUrl(raw.favicon),
    countryCode: raw.countrycode?.trim().slice(0, 8).toUpperCase() || null,
    country: raw.country?.trim().slice(0, 80) || null,
    tags: normalizeTags(raw.tags),
    codec: raw.codec?.trim().slice(0, 24).toUpperCase() || null,
    bitrate,
    geoLat: hasValidGeo ? rawLat : null,
    geoLong: hasValidGeo ? rawLong : null,
    clickCount,
  };
}

/**
 * Extracts the first HTTP(S) stream URL from an M3U or PLS playlist text body.
 */
export function extractStreamUrlFromPlaylist(body: string): string | null {
  const lines = body.split(/\r?\n/);
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) {
      continue;
    }
    const plsMatch = /^File\d+\s*=\s*(https?:\/\/\S+)/i.exec(line);
    if (plsMatch?.[1]) {
      return sanitizeHttpUrl(plsMatch[1]);
    }
    if (/^https?:\/\//i.test(line)) {
      return sanitizeHttpUrl(line);
    }
  }
  return null;
}

export function isPlaylistUrlOrContentType(
  url: string,
  contentType: string | null,
): boolean {
  const lowerUrl = url.toLowerCase().split("?")[0] ?? "";
  if (lowerUrl.endsWith(".m3u") || lowerUrl.endsWith(".pls")) {
    return true;
  }
  if (!contentType) {
    return false;
  }
  const lowerCt = contentType.toLowerCase();
  return (
    lowerCt.includes("audio/x-mpegurl") ||
    lowerCt.includes("audio/mpegurl") ||
    lowerCt.includes("audio/x-scpls") ||
    lowerCt.includes("application/pls+xml")
  );
}

export interface RadioBrowserClientOptions {
  mirrors?: readonly string[];
  fetchFn?: FetchLike;
  now?: () => number;
  timeoutMs?: number;
  hedgeDelayMs?: number;
}

export class RadioBrowserClient {
  private readonly mirrors: readonly string[];
  private readonly fetchFn: FetchLike;
  private readonly now: () => number;
  private readonly timeoutMs: number;
  private readonly hedgeDelayMs: number;
  private preferredMirrorIndex = 0;
  private readonly searchCache = new Map<string, CacheEntry<RadioStation[]>>();
  private readonly geoCache = new Map<string, CacheEntry<RadioStation[]>>();
  private tagsCache: CacheEntry<RadioTagSummary[]> | null = null;
  private countriesCache: CacheEntry<RadioCountrySummary[]> | null = null;
  private presetsCache: CacheEntry<RadioStation[]> | null = null;

  constructor(options: RadioBrowserClientOptions = {}) {
    this.mirrors = options.mirrors ?? DEFAULT_MIRRORS;
    this.fetchFn = options.fetchFn ?? ((url, init) => fetch(url, init));
    this.now = options.now ?? (() => Date.now());
    this.timeoutMs = options.timeoutMs ?? FETCH_TIMEOUT_MS;
    this.hedgeDelayMs = options.hedgeDelayMs ?? HEDGE_DELAY_MS;
  }

  private setCache(key: string, value: RadioStation[]): void {
    if (this.searchCache.size >= MAX_CACHE_ENTRIES) {
      const oldestKey = this.searchCache.keys().next().value;
      if (oldestKey !== undefined) {
        this.searchCache.delete(oldestKey);
      }
    }
    this.searchCache.set(key, {
      value,
      expiresAt: this.now() + SEARCH_CACHE_TTL_MS,
    });
  }

  private async fetchArrayFromMirrors<T>(
    pathnameWithQuery: string,
    timeoutMsOverride?: number,
  ): Promise<T[]> {
    const mirrorCount = this.mirrors.length;
    if (mirrorCount === 0) {
      throw new Error("No Radio Browser mirrors configured");
    }

    const effectiveTimeout = timeoutMsOverride ?? this.timeoutMs;
    const orderedIndices: number[] = [];
    const startIdx = this.preferredMirrorIndex % mirrorCount;
    for (let offset = 0; offset < mirrorCount; offset += 1) {
      orderedIndices.push((startIdx + offset) % mirrorCount);
    }

    return new Promise<T[]>((resolve, reject) => {
      let settled = false;
      let nextPos = 0;
      let failureCount = 0;
      let hedgeTimer: ReturnType<typeof setTimeout> | null = null;
      let lastError: unknown = new Error("No Radio Browser mirrors configured");
      const activeControllers = new Map<number, AbortController>();

      const clearHedgeTimer = () => {
        if (hedgeTimer !== null) {
          clearTimeout(hedgeTimer);
          hedgeTimer = null;
        }
      };

      const abortAllExcept = (winnerIdx: number) => {
        for (const [idx, controller] of activeControllers.entries()) {
          if (idx !== winnerIdx) {
            controller.abort();
          }
        }
        activeControllers.clear();
      };

      const launchMirror = (mirrorIdx: number) => {
        if (settled) return;
        const mirror = this.mirrors[mirrorIdx]!;
        const base = mirror.replace(/\/+$/, "");
        const url = `${base}${pathnameWithQuery}`;
        const controller = new AbortController();
        activeControllers.set(mirrorIdx, controller);
        const timer = setTimeout(() => controller.abort(), effectiveTimeout);

        void (async () => {
          try {
            const response = await this.fetchFn(url, {
              method: "GET",
              headers: {
                Accept: "application/json",
                "User-Agent": USER_AGENT,
              },
              signal: controller.signal,
            });
            if (!response.ok) {
              throw new Error(`Radio Browser returned HTTP ${response.status}`);
            }
            const data = (await response.json()) as unknown;
            if (!Array.isArray(data)) {
              throw new Error("Radio Browser returned invalid JSON payload");
            }
            if (!settled) {
              settled = true;
              clearHedgeTimer();
              this.preferredMirrorIndex = mirrorIdx;
              abortAllExcept(mirrorIdx);
              resolve(data as T[]);
            }
          } catch (err) {
            if (settled) return;
            lastError = err;
            activeControllers.delete(mirrorIdx);
            failureCount += 1;
            if (failureCount >= mirrorCount) {
              settled = true;
              clearHedgeTimer();
              reject(lastError);
              return;
            }
            // Start the next mirror immediately on failure (no hedge wait needed)
            if (nextPos < mirrorCount) {
              const nextIdx = orderedIndices[nextPos]!;
              nextPos += 1;
              launchMirror(nextIdx);
            }
          } finally {
            clearTimeout(timer);
          }
        })();
      };

      const firstIdx = orderedIndices[nextPos]!;
      nextPos += 1;
      launchMirror(firstIdx);

      if (mirrorCount > 1 && this.hedgeDelayMs >= 0) {
        hedgeTimer = setTimeout(() => {
          hedgeTimer = null;
          if (settled) return;
          while (nextPos < mirrorCount) {
            const idx = orderedIndices[nextPos]!;
            nextPos += 1;
            launchMirror(idx);
          }
        }, this.hedgeDelayMs);
        hedgeTimer.unref?.();
      }
    });
  }

  private async fetchFromMirrors(
    pathnameWithQuery: string,
    timeoutMsOverride?: number,
  ): Promise<RawRadioBrowserStation[]> {
    return this.fetchArrayFromMirrors<RawRadioBrowserStation>(
      pathnameWithQuery,
      timeoutMsOverride,
    );
  }

  private filterPlayableStations(
    rawStations: RawRadioBrowserStation[],
    limit: number,
    requireGeo = false,
  ): RadioStation[] {
    // Filter out HLS/.m3u8 streams that native HTML5 <audio> cannot decode in Chromium/WebView2
    const seenUrls = new Set<string>();
    const mapped: RadioStation[] = [];
    for (const raw of rawStations) {
      if (raw.hls === 1) continue;
      const station = mapRawStation(raw);
      if (!station) continue;
      if (/\.m3u8(\?|$)/i.test(station.streamUrl)) continue;
      if (requireGeo && (station.geoLat == null || station.geoLong == null)) {
        continue;
      }
      const dedupeKey = station.streamUrl.toLowerCase();
      if (seenUrls.has(dedupeKey)) continue;
      seenUrls.add(dedupeKey);
      mapped.push(station);
      if (mapped.length >= limit) break;
    }
    return mapped;
  }

  async searchStations(query: Partial<RadioStationSearchQuery>): Promise<RadioStation[]> {
    const normalizedQ = (query.q ?? "").trim();
    const normalizedCountry = (query.countryCode ?? "").trim().toUpperCase();
    const normalizedTag = (query.tag ?? "").trim().toLowerCase();
    const order = query.order ?? "clickcount";
    const offset = Math.max(0, Math.min(500, Math.round(query.offset ?? 0)));
    const hasGeo = Boolean(query.hasGeo);
    const limit = Math.max(1, Math.min(50, query.limit ?? 25));

    const cacheKey = `${normalizedQ}|${normalizedCountry}|${normalizedTag}|${order}|${offset}|${hasGeo ? 1 : 0}|${limit}`;
    if (order !== "random") {
      const cached = this.searchCache.get(cacheKey);
      if (cached && cached.expiresAt > this.now()) {
        return cached.value;
      }
    }

    const params = new URLSearchParams();
    params.set("hidebroken", "true");
    params.set("order", order);
    if (order !== "random") {
      params.set("reverse", "true");
    }
    if (offset > 0) {
      params.set("offset", String(offset));
    }
    if (hasGeo) {
      params.set("has_geo_info", "true");
    }
    params.set("limit", String(Math.min(100, limit * 2)));
    if (normalizedQ) {
      params.set("name", normalizedQ);
    }
    if (normalizedCountry) {
      params.set("countrycode", normalizedCountry);
    }
    if (normalizedTag) {
      params.set("tag", normalizedTag);
    }

    const rawStations = await this.fetchFromMirrors(
      `/json/stations/search?${params.toString()}`,
    );

    const mapped = this.filterPlayableStations(rawStations, limit, hasGeo);
    if (order !== "random") {
      this.setCache(cacheKey, mapped);
    }
    return mapped;
  }

  async getTopTags(limit = 60): Promise<RadioTagSummary[]> {
    const safeLimit = Math.max(1, Math.min(120, Math.round(limit)));
    if (this.tagsCache && this.tagsCache.expiresAt > this.now()) {
      return this.tagsCache.value.slice(0, safeLimit);
    }

    const params = new URLSearchParams();
    params.set("order", "stationcount");
    params.set("reverse", "true");
    params.set("hidebroken", "true");
    params.set("limit", String(Math.min(200, Math.max(80, safeLimit * 2))));

    const rawTags = await this.fetchArrayFromMirrors<RawRadioBrowserTag>(
      `/json/tags?${params.toString()}`,
    );

    const seen = new Set<string>();
    const tags: RadioTagSummary[] = [];
    for (const raw of rawTags) {
      const name = (raw.name ?? "").trim().toLowerCase();
      if (name.length < 2 || name.length > 32) continue;
      if (/^https?:\/\//i.test(name) || /[^\p{L}\p{N}\s\-&/+]/u.test(name)) {
        continue;
      }
      const stationCount =
        typeof raw.stationcount === "number" && Number.isFinite(raw.stationcount)
          ? Math.max(0, Math.round(raw.stationcount))
          : 0;
      if (stationCount <= 0) continue;
      if (seen.has(name)) continue;
      seen.add(name);
      tags.push({ name, stationCount });
      if (tags.length >= 120) break;
    }

    this.tagsCache = {
      value: tags,
      expiresAt: this.now() + PRESETS_CACHE_TTL_MS,
    };
    return tags.slice(0, safeLimit);
  }

  async getCountries(limit = 120): Promise<RadioCountrySummary[]> {
    const safeLimit = Math.max(1, Math.min(200, Math.round(limit)));
    if (this.countriesCache && this.countriesCache.expiresAt > this.now()) {
      return this.countriesCache.value.slice(0, safeLimit);
    }

    const params = new URLSearchParams();
    params.set("order", "stationcount");
    params.set("reverse", "true");
    params.set("hidebroken", "true");
    params.set("limit", "250");

    const rawCountries = await this.fetchArrayFromMirrors<RawRadioBrowserCountry>(
      `/json/countries?${params.toString()}`,
    );

    const seen = new Set<string>();
    const countries: RadioCountrySummary[] = [];
    for (const raw of rawCountries) {
      const code = (raw.iso_3166_1 ?? "").trim().toUpperCase();
      const name = (raw.name ?? "").trim().slice(0, 80);
      const stationCount =
        typeof raw.stationcount === "number" && Number.isFinite(raw.stationcount)
          ? Math.max(0, Math.round(raw.stationcount))
          : 0;
      if (!/^[A-Z]{2}$/.test(code) || !name || stationCount <= 0) continue;
      if (seen.has(code)) continue;
      seen.add(code);
      countries.push({ code, name, stationCount });
      if (countries.length >= 200) break;
    }

    this.countriesCache = {
      value: countries,
      expiresAt: this.now() + PRESETS_CACHE_TTL_MS,
    };
    return countries.slice(0, safeLimit);
  }

  async getRandomStation(opts: {
    countryCode?: string;
    tag?: string;
  } = {}): Promise<RadioStation | null> {
    const normalizedCountry = (opts.countryCode ?? "").trim().toUpperCase();
    const normalizedTag = (opts.tag ?? "").trim().toLowerCase();

    const params = new URLSearchParams();
    params.set("hidebroken", "true");
    params.set("order", "random");
    params.set("limit", "30");
    if (normalizedCountry) {
      params.set("countrycode", normalizedCountry);
    }
    if (normalizedTag) {
      params.set("tag", normalizedTag);
    }

    const rawStations = await this.fetchFromMirrors(
      `/json/stations/search?${params.toString()}`,
    );
    const working = this.filterPlayableStations(
      rawStations.filter((r) => r.lastcheckok !== 0),
      30,
      false,
    );
    const pool =
      working.length > 0
        ? working
        : this.filterPlayableStations(rawStations, 30, false);
    if (pool.length === 0) {
      return null;
    }
    const idx = Math.floor(Math.random() * pool.length);
    return pool[idx] ?? pool[0] ?? null;
  }

  async getGeoStations(opts: {
    q?: string;
    countryCode?: string;
    tag?: string;
    limit?: number;
  } = {}): Promise<RadioStation[]> {
    const normalizedQ = (opts.q ?? "").trim();
    const normalizedQLower = normalizedQ.toLowerCase();
    const normalizedCountry = (opts.countryCode ?? "").trim().toUpperCase();
    const normalizedTag = (opts.tag ?? "").trim().toLowerCase();
    const limit = Math.max(1, Math.min(4000, Math.round(opts.limit ?? 2500)));

    const cacheKey = `${normalizedQLower}|${normalizedCountry}|${normalizedTag}|${limit}`;
    const cached = this.geoCache.get(cacheKey);
    if (cached && cached.expiresAt > this.now()) {
      return cached.value;
    }

    const params = new URLSearchParams();
    params.set("hidebroken", "true");
    params.set("order", "clickcount");
    params.set("reverse", "true");
    const includeNonGeo = Boolean(normalizedQ || normalizedCountry);
    if (normalizedQ) {
      // When searching by name, include stations even without GPS coordinates
      // so niche/regional stations (e.g. Kaaos Radio, Radio Kaszëbë) are always found.
      params.set("name", normalizedQ);
      params.set("limit", String(Math.min(200, Math.max(80, limit))));
    } else if (normalizedCountry) {
      // When clicking/filtering a country, include all top stations in that country
      // even if Radio Browser lacks GPS coordinates for them.
      params.set("limit", String(Math.min(600, Math.max(250, limit))));
    } else {
      params.set("has_geo_info", "true");
      params.set("limit", String(Math.min(5000, Math.round(limit * 1.35))));
    }
    if (normalizedCountry) {
      params.set("countrycode", normalizedCountry);
    }
    if (normalizedTag) {
      params.set("tag", normalizedTag);
    }

    const rawStations = await this.fetchFromMirrors(
      `/json/stations/search?${params.toString()}`,
      normalizedQ ? this.timeoutMs : 12_000,
    );
    const mapped = this.filterPlayableStations(rawStations, limit, !includeNonGeo);

    // Always merge matching Polish presets (with accurate city coords) when relevant
    if (!normalizedTag && (!normalizedCountry || normalizedCountry === "PL")) {
      const seenUrls = new Set(mapped.map((s) => s.streamUrl.toLowerCase()));
      const seenNames = new Set(mapped.map((s) => s.name.toLowerCase()));
      const presetsToMerge: RadioStation[] = [];
      for (const preset of POLISH_RADIO_PRESETS) {
        const fb = preset.fallback;
        if (normalizedQLower && !fb.name.toLowerCase().includes(normalizedQLower)) {
          continue;
        }
        if (
          seenUrls.has(fb.streamUrl.toLowerCase()) ||
          seenNames.has(fb.name.toLowerCase())
        ) {
          continue;
        }
        presetsToMerge.push(fb);
      }
      if (presetsToMerge.length > 0) {
        mapped.unshift(...presetsToMerge);
      }
    }

    if (this.geoCache.size >= MAX_CACHE_ENTRIES) {
      const oldestKey = this.geoCache.keys().next().value;
      if (oldestKey !== undefined) {
        this.geoCache.delete(oldestKey);
      }
    }
    this.geoCache.set(cacheKey, {
      value: mapped,
      expiresAt: this.now() + (normalizedQ ? SEARCH_CACHE_TTL_MS : PRESETS_CACHE_TTL_MS),
    });
    return mapped;
  }

  async getPolishPresets(): Promise<RadioStation[]> {
    if (this.presetsCache && this.presetsCache.expiresAt > this.now()) {
      return this.presetsCache.value;
    }

    let resolved: RadioStation[];
    try {
      const results = await Promise.all(
        POLISH_RADIO_PRESETS.map(async (preset): Promise<RadioStation> => {
          try {
            const matches = await this.searchStations({
              q: preset.searchName,
              countryCode: "PL",
              limit: 3,
            });
            const exact = matches.find(
              (s) => s.name.toLowerCase() === preset.searchName.toLowerCase(),
            );
            return exact ?? matches[0] ?? preset.fallback;
          } catch {
            return preset.fallback;
          }
        }),
      );
      resolved = results;
    } catch {
      resolved = POLISH_RADIO_PRESETS.map((p) => p.fallback);
    }

    this.presetsCache = {
      value: resolved,
      expiresAt: this.now() + PRESETS_CACHE_TTL_MS,
    };
    return resolved;
  }
}

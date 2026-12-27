import { describe, expect, it, vi } from "vitest";
import {
  RADIO_MAP_ROOM_NAME,
  RADIO_MAP_ROOM_SLUG,
  type RadioStation,
  type UserPublic,
} from "@media-share/shared";
import {
  POLISH_RADIO_PRESETS,
  RadioBrowserClient,
  RadioMetadataMonitor,
  extractIcyTitleFromBuffer,
  extractStreamUrlFromPlaylist,
  parseIcyStreamTitle,
  probeIcyNowPlayingDetailed,
  validateRadioStreamUrl,
} from "../src/modules/radio/index.js";
import { createRoomsService } from "../src/modules/rooms/service.js";
import { InMemoryStore } from "./server-core/helpers/in-memory-store.js";

const KASZEBE_STATION: RadioStation = {
  stationUuid: "kaszebe-uuid",
  name: "Radio Kaszëbë",
  streamUrl: "https://stream.radiokaszebe.pl/live.mp3",
  homepageUrl: "https://radiokaszebe.pl",
  faviconUrl: null,
  countryCode: "PL",
  country: "Poland",
  tags: ["local", "kashubian"],
  codec: "MP3",
  bitrate: 128,
};

const ALT_STATION: RadioStation = {
  stationUuid: "radio357-uuid",
  name: "Radio 357",
  streamUrl: "https://stream.radio357.pl/",
  homepageUrl: "https://radio357.pl",
  faviconUrl: null,
  countryCode: "PL",
  country: "Poland",
  tags: ["rock", "pop"],
  codec: "MP3",
  bitrate: 128,
};

describe("Radio Browser client & playlist parser", () => {
  it("fails over to second mirror when first mirror fails", async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response("boom", { status: 503 }))
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify([
            {
              stationuuid: "1",
              name: "Radio Kaszëbë",
              url_resolved: "https://stream.radiokaszebe.pl/live.mp3",
              countrycode: "pl",
              country: "Poland",
              tags: "local,kashubian,local",
              codec: "mp3",
              bitrate: 128,
              hls: 0,
            },
          ]),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
      );

    const client = new RadioBrowserClient({
      mirrors: ["https://m1.example", "https://m2.example"],
      fetchFn: fetchMock,
    });

    const results = await client.searchStations({
      q: "kaszebe",
      countryCode: "PL",
      limit: 10,
    });

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(results).toHaveLength(1);
    expect(results[0]?.name).toBe("Radio Kaszëbë");
    expect(results[0]?.tags).toEqual(["local", "kashubian"]);
    expect(results[0]?.countryCode).toBe("PL");
    expect(results[0]?.codec).toBe("MP3");

    // Second identical query hits TTL cache
    const cached = await client.searchStations({
      q: "kaszebe",
      countryCode: "PL",
      limit: 10,
    });
    expect(cached).toEqual(results);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("filters out HLS and .m3u8 stations from search results", async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValueOnce(
      new Response(
        JSON.stringify([
          {
            stationuuid: "hls-1",
            name: "HLS Station",
            url_resolved: "https://example.com/live/stream.mp3",
            hls: 1,
          },
          {
            stationuuid: "m3u8-1",
            name: "M3U8 Station",
            url_resolved: "https://example.com/live/playlist.m3u8?token=abc",
            hls: 0,
          },
          {
            stationuuid: "mp3-1",
            name: "Direct MP3",
            url_resolved: "https://example.com/live.mp3",
            hls: 0,
          },
        ]),
        { status: 200, headers: { "Content-Type": "application/json" } },
      ),
    );

    const client = new RadioBrowserClient({
      mirrors: ["https://m1.example"],
      fetchFn: fetchMock,
    });
    const results = await client.searchStations({ q: "test", limit: 10 });
    expect(results.map((s) => s.name)).toEqual(["Direct MP3"]);
  });

  it("extracts direct stream URLs from M3U and PLS playlists", () => {
    const m3u = "#EXTM3U\n#EXTINF:-1,Radio Kaszebe\nhttps://stream.radiokaszebe.pl/live.mp3\n";
    expect(extractStreamUrlFromPlaylist(m3u)).toBe(
      "https://stream.radiokaszebe.pl/live.mp3",
    );

    const pls = "[playlist]\nNumberOfEntries=1\nFile1=http://icecast.example.com:8000/radio\n";
    expect(extractStreamUrlFromPlaylist(pls)).toBe(
      "http://icecast.example.com:8000/radio",
    );
  });

  it("includes Radio Kaszëbë first in Polish presets and falls back gracefully", async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockRejectedValue(new Error("offline"));
    const client = new RadioBrowserClient({
      mirrors: ["https://offline.example"],
      fetchFn: fetchMock,
    });
    const presets = await client.getPolishPresets();
    expect(presets.length).toBe(POLISH_RADIO_PRESETS.length);
    expect(presets[0]?.name).toBe("Radio Kaszëbë");
  });

  it("supports pagination offset, order, top tags, countries, random, and geo stations", async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify([
            {
              stationuuid: "trend-1",
              name: "Trend FM",
              url_resolved: "https://trend.example/live.mp3",
              clickcount: 500,
              hls: 0,
            },
          ]),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify([
            { name: "lofi", stationcount: 120 },
            { name: "https://spam.example", stationcount: 99 },
            { name: "rock", stationcount: 900 },
          ]),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify([
            { iso_3166_1: "PL", name: "Poland", stationcount: 450 },
            { iso_3166_1: "BAD", name: "Invalid", stationcount: 10 },
            { iso_3166_1: "DE", name: "Germany", stationcount: 3000 },
          ]),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify([
            {
              stationuuid: "rnd-1",
              name: "Random Jazz",
              url_resolved: "https://jazz.example/live.mp3",
              lastcheckok: 1,
              hls: 0,
            },
          ]),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify([
            {
              stationuuid: "geo-1",
              name: "Gdansk Radio",
              url_resolved: "https://gdansk.example/live.mp3",
              geo_lat: 54.352,
              geo_long: 18.6466,
              hls: 0,
            },
            {
              stationuuid: "geo-zero",
              name: "Null Island",
              url_resolved: "https://zero.example/live.mp3",
              geo_lat: 0,
              geo_long: 0,
              hls: 0,
            },
            {
              stationuuid: "geo-missing",
              name: "No Coords",
              url_resolved: "https://nocoords.example/live.mp3",
              hls: 0,
            },
          ]),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
      );

    const client = new RadioBrowserClient({
      mirrors: ["https://m1.example"],
      fetchFn: fetchMock,
    });

    const trending = await client.searchStations({
      order: "clicktrend",
      offset: 25,
      limit: 10,
    });
    expect(trending[0]?.clickCount).toBe(500);
    expect(String(fetchMock.mock.calls[0]?.[0])).toContain("order=clicktrend");
    expect(String(fetchMock.mock.calls[0]?.[0])).toContain("offset=25");

    const tags = await client.getTopTags(10);
    expect(tags).toEqual([
      { name: "lofi", stationCount: 120 },
      { name: "rock", stationCount: 900 },
    ]);

    const countries = await client.getCountries(10);
    expect(countries).toEqual([
      { code: "PL", name: "Poland", stationCount: 450 },
      { code: "DE", name: "Germany", stationCount: 3000 },
    ]);

    const random = await client.getRandomStation({ tag: "jazz" });
    expect(random?.name).toBe("Random Jazz");

    const geo = await client.getGeoStations({ limit: 50 });
    expect(geo.some((s) => s.name === "Gdansk Radio")).toBe(true);
    expect(geo.some((s) => s.name === "Radio Kaszëbë")).toBe(true);
    expect(geo.some((s) => s.name === "Null Island")).toBe(false);
    expect(geo.some((s) => s.name === "No Coords")).toBe(false);
    const gdansk = geo.find((s) => s.name === "Gdansk Radio");
    expect(gdansk?.geoLat).toBeCloseTo(54.352);
    expect(gdansk?.geoLong).toBeCloseTo(18.6466);
  });

  it("includes stations without GPS coordinates when searching geo stations by query", async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValueOnce(
      new Response(
        JSON.stringify([
          {
            stationuuid: "kaaos-1",
            name: "Kaaos Radio",
            url_resolved: "https://kaaos.example/live.mp3",
            countrycode: "FI",
            country: "Finland",
            hls: 0,
          },
        ]),
        { status: 200, headers: { "Content-Type": "application/json" } },
      ),
    );

    const client = new RadioBrowserClient({
      mirrors: ["https://m1.example"],
      fetchFn: fetchMock,
    });
    const results = await client.getGeoStations({ q: "kaaos", limit: 100 });
    expect(results).toHaveLength(1);
    expect(results[0]?.name).toBe("Kaaos Radio");
    expect(String(fetchMock.mock.calls[0]?.[0])).toContain("name=kaaos");
    expect(String(fetchMock.mock.calls[0]?.[0])).not.toContain("has_geo_info=true");
  });

  it("includes non-GPS stations when exploring a clicked country", async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValueOnce(
      new Response(
        JSON.stringify([
          {
            stationuuid: "kaaos-fi",
            name: "Kaaos Radio",
            url_resolved: "https://kaaos.example/fi.mp3",
            countrycode: "FI",
            country: "Finland",
            hls: 0,
          },
        ]),
        { status: 200, headers: { "Content-Type": "application/json" } },
      ),
    );

    const client = new RadioBrowserClient({
      mirrors: ["https://m1.example"],
      fetchFn: fetchMock,
    });
    const results = await client.getGeoStations({ countryCode: "FI", limit: 400 });
    expect(results).toHaveLength(1);
    expect(results[0]?.name).toBe("Kaaos Radio");
    expect(String(fetchMock.mock.calls[0]?.[0])).toContain("countrycode=FI");
    expect(String(fetchMock.mock.calls[0]?.[0])).not.toContain("has_geo_info=true");
  });
});

describe("ICY metadata & SSRF protection", () => {
  it("parses StreamTitle from raw ICY metadata string and binary buffer", () => {
    expect(
      parseIcyStreamTitle("StreamTitle='Daft Punk - One More Time';StreamUrl='';\0\0"),
    ).toBe("Daft Punk - One More Time");
    expect(parseIcyStreamTitle("StreamTitle='';")).toBeNull();
    expect(parseIcyStreamTitle("StreamTitle='-';")).toBeNull();

    const metaint = 8;
    const metaText = "StreamTitle='Test Artist - Song';";
    const metaBytes = new TextEncoder().encode(metaText);
    const blocks = Math.ceil(metaBytes.length / 16);
    const buf = new Uint8Array(metaint + 1 + blocks * 16);
    buf[metaint] = blocks;
    buf.set(metaBytes, metaint + 1);

    expect(extractIcyTitleFromBuffer(buf, metaint)).toBe("Test Artist - Song");
  });

  it("blocks private, loopback, and metadata IP addresses", async () => {
    await expect(
      validateRadioStreamUrl("http://127.0.0.1:8000/stream"),
    ).rejects.toThrow();
    await expect(
      validateRadioStreamUrl("http://169.254.169.254/latest/meta-data/"),
    ).rejects.toThrow();
    await expect(
      validateRadioStreamUrl("http://10.0.0.5/live.mp3"),
    ).rejects.toThrow();
    await expect(
      validateRadioStreamUrl("http://localhost:8080/radio"),
    ).rejects.toThrow();
    await expect(
      validateRadioStreamUrl("https://evil.example/live.mp3", async () => [
        { address: "192.168.1.10", family: 4 },
      ]),
    ).rejects.toThrow();

    const ok = await validateRadioStreamUrl(
      "https://stream.radiokaszebe.pl/live.mp3",
      async () => [{ address: "195.201.100.42", family: 4 }],
    );
    expect(ok.hostname).toBe("stream.radiokaszebe.pl");
  });

  it("tracks title changes and clears on station update via RadioMetadataMonitor", async () => {
    const events: Array<{ roomId: string; stationName: string; title: string | null }> = [];
    const probeFn = vi
      .fn<(url: string) => Promise<string | null>>()
      .mockResolvedValueOnce("Artist A - Track 1")
      .mockResolvedValueOnce("Artist B - Track 2");

    const monitor = new RadioMetadataMonitor({
      pollIntervalMs: 60_000,
      probeFn,
      onTrackChanged: (roomId, stationName, title) => {
        events.push({ roomId, stationName, title });
      },
    });

    monitor.ensureMonitoring("r1", "Radio Kaszëbë", KASZEBE_STATION.streamUrl);
    await vi.waitFor(() => {
      expect(monitor.getNowPlaying("r1")).toBe("Artist A - Track 1");
    });

    monitor.updateStation("r1", "Radio 357", ALT_STATION.streamUrl);
    await vi.waitFor(() => {
      expect(monitor.getNowPlaying("r1")).toBe("Artist B - Track 2");
    });

    expect(events).toEqual([
      { roomId: "r1", stationName: "Radio Kaszëbë", title: "Artist A - Track 1" },
      { roomId: "r1", stationName: "Radio 357", title: null },
      { roomId: "r1", stationName: "Radio 357", title: "Artist B - Track 2" },
    ]);
    monitor.dispose();
  });

  it("updates track across polls and clears stale title after 2 consecutive empty reads", async () => {
    vi.useFakeTimers();
    try {
      const events: Array<{ roomId: string; stationName: string; title: string | null }> = [];
      const probeFn = vi
        .fn<(url: string) => Promise<string | null>>()
        .mockResolvedValueOnce("Artist 1 - Track 1")
        .mockResolvedValueOnce("Artist 2 - Track 2")
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce(null);

      const monitor = new RadioMetadataMonitor({
        pollIntervalMs: 1_000,
        probeFn,
        onTrackChanged: (roomId, stationName, title) => {
          events.push({ roomId, stationName, title });
        },
      });

      monitor.ensureMonitoring("r1", "Radio Kaszëbë", KASZEBE_STATION.streamUrl);
      await vi.advanceTimersByTimeAsync(0);
      expect(monitor.getNowPlaying("r1")).toBe("Artist 1 - Track 1");

      await vi.advanceTimersByTimeAsync(1_000);
      expect(monitor.getNowPlaying("r1")).toBe("Artist 2 - Track 2");

      // First empty read keeps current track to avoid flicker
      await vi.advanceTimersByTimeAsync(1_000);
      expect(monitor.getNowPlaying("r1")).toBe("Artist 2 - Track 2");

      // Second consecutive empty read clears stale track title
      await vi.advanceTimersByTimeAsync(1_000);
      expect(monitor.getNowPlaying("r1")).toBeNull();

      expect(events).toEqual([
        { roomId: "r1", stationName: "Radio Kaszëbë", title: "Artist 1 - Track 1" },
        { roomId: "r1", stationName: "Radio Kaszëbë", title: "Artist 2 - Track 2" },
        { roomId: "r1", stationName: "Radio Kaszëbë", title: null },
      ]);
      monitor.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it("probeIcyNowPlayingDetailed follows .m3u playlists and sends no-cache headers", async () => {
    const metaint = 8;
    const metaText = "StreamTitle='Live Artist - Live Song';";
    const metaBytes = new TextEncoder().encode(metaText);
    const blocks = Math.ceil(metaBytes.length / 16);
    const icyBuf = new Uint8Array(metaint + 1 + blocks * 16);
    icyBuf[metaint] = blocks;
    icyBuf.set(metaBytes, metaint + 1);

    const seenHeaders: Array<Headers> = [];
    const seenUrls: string[] = [];

    const fetchMock = vi.fn<typeof fetch>(async (input, init) => {
      seenUrls.push(String(input));
      seenHeaders.push(new Headers(init?.headers));
      if (String(input).endsWith(".m3u")) {
        return new Response(
          "#EXTM3U\nhttps://stream.example.com/live.mp3\n",
          {
            status: 200,
            headers: { "Content-Type": "audio/x-mpegurl" },
          },
        );
      }
      return new Response(icyBuf, {
        status: 200,
        headers: {
          "Content-Type": "audio/mpeg",
          "icy-metaint": String(metaint),
        },
      });
    });

    const result = await probeIcyNowPlayingDetailed(
      "https://stream.example.com/listen.m3u",
      {
        fetchFn: fetchMock,
        dnsLookup: async () => [{ address: "195.201.100.42", family: 4 }],
      },
    );

    expect(result).toEqual({ status: "ok", title: "Live Artist - Live Song" });
    expect(seenUrls).toEqual([
      "https://stream.example.com/listen.m3u",
      "https://stream.example.com/live.mp3",
    ]);
    for (const headers of seenHeaders) {
      expect(headers.get("cache-control")).toBe("no-cache, no-store");
      expect(headers.get("pragma")).toBe("no-cache");
      expect(headers.get("icy-metadata")).toBe("1");
      expect(headers.get("connection")).toBe("close");
    }
  });
});

describe("RoomsService radio channel support", () => {
  function setup() {
    const store = new InMemoryStore(() => Date.now());
    const updatedCalls: Array<{ roomId: string; name: string; url: string }> = [];
    const service = createRoomsService({
      repo: store,
      validateRadioUrl: async (url) => {
        if (url.includes("127.0.0.1")) {
          throw new Error("Private IP blocked");
        }
      },
      getCoordinator: () => ({
        getRoomOnlineCount: () => 1,
        getRoomActiveNonAfkCount: () => 1,
        getActiveRoomsCount: () => 1,
        getOnlineUsersCount: () => 1,
        getUserPresence: () => "online",
        getUserDevices: () => ["desktop"],
        skipClip: async () => ({ skipped: false, found: false }),
        clearRoomQueue: async () => {},
        cancelQueuedClip: async () => ({ ok: true }),
        voteSkipActiveClip: async () => ({
          ok: false,
          statusCode: 404,
          code: "NOT_FOUND",
          message: "none",
        }),
        nudgeRoom: () => ({ ok: true, cooldownSec: 30, nextAllowedAtMs: 0 }),
        ejectUserFromRoom: async () => {},
        broadcastRoomState: async () => {},
        onRoomRadioStationUpdated: (roomId, name, url) => {
          updatedCalls.push({ roomId, name, url });
        },
        advanceRoomPlayback: async () => {},
        handleRoomDeleted: async () => {},
        broadcastClientUpdate: () => ({
          version: "1.0.0",
          notifiedClients: 0,
          publishedAt: new Date().toISOString(),
        }),
        publishChatAudioMessage: () => ({ ok: false, code: "NO", message: "NO" }),
        broadcastUserUpdated: () => {},
      }),
    });

    const owner: UserPublic = {
      id: "11111111-1111-4111-8111-111111111111",
      username: "dj_owner",
      role: "user",
      createdAt: new Date().toISOString(),
    };
    const admin: UserPublic = {
      id: "22222222-2222-4222-8222-222222222222",
      username: "admin_user",
      role: "admin",
      createdAt: new Date().toISOString(),
    };
    const stranger: UserPublic = {
      id: "33333333-3333-4333-8333-333333333333",
      username: "stranger",
      role: "user",
      createdAt: new Date().toISOString(),
    };

    return { service, store, owner, admin, stranger, updatedCalls };
  }

  it("sorts radio channels after standard channels and rejects SSRF URLs", async () => {
    const { service, owner } = setup();
    await service.createRoom(owner, {
      name: "Główny",
      maxClipSec: 120,
      maxVoiceSec: 60,
      fifoQueue: false,
      kind: "standard",
    });

    const radio = await service.createRoom(owner, {
      name: "Radio Kaszëbë",
      maxClipSec: 120,
      maxVoiceSec: 60,
      fifoQueue: false,
      kind: "radio",
      radioStation: KASZEBE_STATION,
    });
    expect(radio.room.kind).toBe("radio");
    expect(radio.room.radioStation?.name).toBe("Radio Kaszëbë");

    // Create a standard room AFTER the radio room
    await service.createRoom(owner, {
      name: "Rozmowy",
      maxClipSec: 120,
      maxVoiceSec: 60,
      fifoQueue: false,
      kind: "standard",
    });

    const listed = await service.listRooms();
    expect(listed.rooms.map((r) => r.name)).toEqual([
      "Główny",
      "Rozmowy",
      "Radio Kaszëbë",
    ]);

    await expect(
      service.createRoom(owner, {
        name: "Evil Radio",
        maxClipSec: 120,
        maxVoiceSec: 60,
        fifoQueue: false,
        kind: "radio",
        radioStation: {
          ...KASZEBE_STATION,
          streamUrl: "http://127.0.0.1:8000/secret",
        },
      }),
    ).rejects.toThrow(/Private IP/i);
  });

  it("allows owner and admin to replace station, forbids other users", async () => {
    const { service, owner, admin, stranger, updatedCalls } = setup();

    const { room } = await service.createRoom(owner, {
      name: "Stacja Live",
      maxClipSec: 120,
      maxVoiceSec: 60,
      fifoQueue: false,
      kind: "radio",
      radioStation: KASZEBE_STATION,
    });

    await expect(
      service.updateRoomSettings(stranger, room.id, {
        radioStation: ALT_STATION,
      }),
    ).rejects.toThrow(/Only the room owner/i);

    const byOwner = await service.updateRoomSettings(owner, room.id, {
      radioStation: ALT_STATION,
    });
    expect(byOwner.room.radioStation?.name).toBe("Radio 357");

    const byAdmin = await service.updateRoomSettings(admin, room.id, {
      radioStation: KASZEBE_STATION,
    });
    expect(byAdmin.room.radioStation?.name).toBe("Radio Kaszëbë");

    expect(updatedCalls).toHaveLength(2);
    expect(updatedCalls[0]?.name).toBe("Radio 357");
    expect(updatedCalls[1]?.name).toBe("Radio Kaszëbë");
  });

  it("allows any non-banned user to tune permanent Radio Mapa room while blocking rename/lock/delete", async () => {
    const { service, store, owner, admin, stranger, updatedCalls } = setup();

    await store.createRoom({
      slug: "glowny",
      name: "Główny",
      isDefault: true,
      passwordHash: null,
      ownerId: admin.id,
      maxClipSec: 120,
      maxVoiceSec: 60,
      fifoQueue: false,
      kind: "standard",
      radioStation: null,
    });

    const radioMapRoom = await store.createRoom({
      slug: RADIO_MAP_ROOM_SLUG,
      name: RADIO_MAP_ROOM_NAME,
      isDefault: false,
      passwordHash: null,
      ownerId: null,
      maxClipSec: 120,
      maxVoiceSec: 60,
      fifoQueue: false,
      kind: "radio",
      radioStation: KASZEBE_STATION,
    });

    await service.createRoom(owner, {
      name: "Other Radio",
      maxClipSec: 120,
      maxVoiceSec: 60,
      fifoQueue: false,
      kind: "radio",
      radioStation: ALT_STATION,
    });

    const listed = await service.listRooms();
    expect(listed.rooms.map((r) => r.name)).toEqual([
      "Główny",
      RADIO_MAP_ROOM_NAME,
      "Other Radio",
    ]);

    // Regular user CAN tune the station live
    const tuned = await service.updateRoomSettings(stranger, radioMapRoom.id, {
      radioStation: ALT_STATION,
    });
    expect(tuned.room.radioStation?.name).toBe("Radio 357");
    expect(updatedCalls).toHaveLength(1);
    expect(updatedCalls[0]?.name).toBe("Radio 357");

    // Regular user CANNOT rename or lock it
    await expect(
      service.updateRoomSettings(stranger, radioMapRoom.id, {
        name: "Hacked",
      }),
    ).rejects.toThrow(/Only the room owner/i);

    // Admin CANNOT rename, lock, or delete permanent Radio Mapa
    await expect(
      service.updateRoomSettings(admin, radioMapRoom.id, {
        name: "Renamed",
      }),
    ).rejects.toThrow(/Radio Mapa/i);

    await expect(
      service.deleteRoom(admin, radioMapRoom.id),
    ).rejects.toThrow(/Radio Mapa/i);
  });

  it("records radio station history when tuning a radio channel", async () => {
    const { service, store, owner, stranger } = setup();
    const recorded: Array<{ roomId: string; url: string; by: string | null; limit: number }> = [];
    store.recordRadioStationHistory = async (roomId, station, by, _at, limit) => {
      recorded.push({ roomId, url: station.streamUrl, by, limit });
    };

    const radioMapRoom = await store.createRoom({
      slug: RADIO_MAP_ROOM_SLUG,
      name: RADIO_MAP_ROOM_NAME,
      isDefault: false,
      passwordHash: null,
      ownerId: owner.id,
      maxClipSec: 120,
      maxVoiceSec: 60,
      fifoQueue: false,
      kind: "radio",
      radioStation: KASZEBE_STATION,
    });

    await service.updateRoomSettings(stranger, radioMapRoom.id, {
      radioStation: ALT_STATION,
    });

    expect(recorded).toHaveLength(1);
    expect(recorded[0]).toEqual({
      roomId: radioMapRoom.id,
      url: ALT_STATION.streamUrl,
      by: stranger.username,
      limit: 50,
    });
  });

  it("uses verified Polish preset fallback URLs for Kaszëbë, Gdańsk, and Trójka", () => {
    const byName = new Map(
      POLISH_RADIO_PRESETS.map((p) => [p.searchName, p.fallback.streamUrl]),
    );
    expect(byName.get("Radio Kaszëbë")).toBe("http://x.radiokaszebe.pl:9000/");
    expect(byName.get("Radio Gdańsk")).toBe(
      "https://stream.task.gda.pl:8443/rg1",
    );
    expect(byName.get("Polskie Radio Trójka")).toBe(
      "http://stream3.polskieradio.pl:8904/;",
    );
  });

  it("hedges slow Radio Browser mirror and remembers winning mirror", async () => {
    vi.useFakeTimers();
    try {
      const fetchMock = vi.fn<typeof fetch>((input) => {
        const url = String(input);
        if (url.startsWith("https://m1.example")) {
          // Hang until aborted by hedge winner
          return new Promise<Response>(() => {});
        }
        return Promise.resolve(
          new Response(
            JSON.stringify([
              {
                stationuuid: "fast-2",
                name: "Fast Mirror FM",
                url_resolved: "https://fast.example/live.mp3",
                hls: 0,
              },
            ]),
            { status: 200, headers: { "Content-Type": "application/json" } },
          ),
        );
      });

      const client = new RadioBrowserClient({
        mirrors: ["https://m1.example", "https://m2.example"],
        fetchFn: fetchMock,
        hedgeDelayMs: 50,
      });

      const searchPromise = client.searchStations({ q: "fast", limit: 5 });
      expect(fetchMock).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(50);
      const results = await searchPromise;
      expect(results.map((s) => s.name)).toEqual(["Fast Mirror FM"]);
      expect(fetchMock).toHaveBeenCalledTimes(2);

      // Next distinct query starts directly with winning mirror (m2)
      const secondResults = await client.searchStations({
        q: "fast2",
        limit: 5,
      });
      expect(secondResults.map((s) => s.name)).toEqual(["Fast Mirror FM"]);
      expect(fetchMock).toHaveBeenCalledTimes(3);
      expect(String(fetchMock.mock.calls[2]?.[0])).toContain("m2.example");
    } finally {
      vi.useRealTimers();
    }
  });
});

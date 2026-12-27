import { afterEach, describe, expect, it, vi } from "vitest";
import {
  clearRadioTransportCache,
  computeEffectiveRadioGain,
  getCachedRadioTransport,
  radioPlayer,
  resolveMseMimeType,
  shouldPreferProxy,
} from "../src/services/radioPlayer";
import { formatRadioChannelHeading } from "../src/components/RadioOverlayWindow";
import { formatRadioRowSubtitle } from "../src/components/transceiver/ChannelLcdPanels";

describe("computeEffectiveRadioGain", () => {
  it("returns base volume when unmuted and not ducked", () => {
    expect(
      computeEffectiveRadioGain({
        volume: 0.5,
        globalMuted: false,
        channelMuted: false,
        previewActive: false,
        ducked: false,
        duckingEnabled: true,
      }),
    ).toBeCloseTo(0.5);
  });

  it("ducks volume to 22% when ducking is enabled and active", () => {
    expect(
      computeEffectiveRadioGain({
        volume: 0.5,
        globalMuted: false,
        channelMuted: false,
        previewActive: false,
        ducked: true,
        duckingEnabled: true,
      }),
    ).toBeCloseTo(0.11);
  });

  it("ignores ducking when duckingEnabled is false", () => {
    expect(
      computeEffectiveRadioGain({
        volume: 0.6,
        globalMuted: false,
        channelMuted: false,
        previewActive: false,
        ducked: true,
        duckingEnabled: false,
      }),
    ).toBeCloseTo(0.6);
  });

  it("returns 0 when globally muted, channel muted, or preview is active", () => {
    expect(
      computeEffectiveRadioGain({
        volume: 0.8,
        globalMuted: true,
        channelMuted: false,
        previewActive: false,
        ducked: false,
        duckingEnabled: true,
      }),
    ).toBe(0);
    expect(
      computeEffectiveRadioGain({
        volume: 0.8,
        globalMuted: false,
        channelMuted: true,
        previewActive: false,
        ducked: false,
        duckingEnabled: true,
      }),
    ).toBe(0);
    expect(
      computeEffectiveRadioGain({
        volume: 0.8,
        globalMuted: false,
        channelMuted: false,
        previewActive: true,
        ducked: false,
        duckingEnabled: true,
      }),
    ).toBe(0);
  });
});

describe("formatRadioChannelHeading", () => {
  it("shows station name (or room fallback) in single-station mode", () => {
    expect(
      formatRadioChannelHeading("Pokój 1", "Kaaosradio - 24h", false),
    ).toBe("Kaaosradio - 24h");
    expect(formatRadioChannelHeading("Pokój 1", "   ", false)).toBe("Pokój 1");
    expect(formatRadioChannelHeading("", "", false)).toBe("Radio");
  });

  it("avoids duplicate room and station names in multi-station mode", () => {
    expect(
      formatRadioChannelHeading("Radio 357", "Radio 357", true),
    ).toBe("Radio 357");
    expect(
      formatRadioChannelHeading("  radio kaszëbë ", "Radio Kaszëbë", true),
    ).toBe("Radio Kaszëbë");
    expect(
      formatRadioChannelHeading("Kaaosradio - 24h", "Kaaosradio - 24h", true),
    ).toBe("Kaaosradio - 24h");
  });

  it("joins distinct room and station names with a separator in multi-station mode", () => {
    expect(
      formatRadioChannelHeading("Muzyka", "Radio 357", true),
    ).toBe("Muzyka · Radio 357");
    expect(formatRadioChannelHeading("", "Radio 357", true)).toBe("Radio 357");
    expect(formatRadioChannelHeading("Muzyka", "", true)).toBe("Muzyka");
  });
});

describe("formatRadioRowSubtitle", () => {
  it("omits subtitle when not joined and station name equals room name", () => {
    expect(
      formatRadioRowSubtitle("Radio 357", "Radio 357", false, null),
    ).toBeNull();
    expect(
      formatRadioRowSubtitle("  radio kaszëbë ", "Radio Kaszëbë", false, "Song"),
    ).toBeNull();
  });

  it("prefixes FM station name when not joined and names differ", () => {
    expect(
      formatRadioRowSubtitle("Muzyka", "Radio 357", false, null),
    ).toBe("FM Radio 357");
  });

  it("shows only track title when joined and station name equals room name", () => {
    expect(
      formatRadioRowSubtitle(
        "Radio Kaszëbë",
        "Radio Kaszëbë",
        true,
        "Tina Turner - The Best",
      ),
    ).toBe("Tina Turner - The Best");
  });

  it("joins station name and track title when joined and names differ", () => {
    expect(
      formatRadioRowSubtitle(
        "Muzyka",
        "Radio Kaszëbë",
        true,
        "Tina Turner - The Best",
      ),
    ).toBe("Radio Kaszëbë · Tina Turner - The Best");
  });
});

interface FakeAudio {
  src: string;
  preload: string;
  autoplay: boolean;
  volume: number;
  muted: boolean;
  readyState: number;
  pause: ReturnType<typeof vi.fn>;
  load: ReturnType<typeof vi.fn>;
  play: ReturnType<typeof vi.fn>;
  removeAttribute: ReturnType<typeof vi.fn>;
  addEventListener: (event: string, cb: () => void) => void;
  dispatch: (event: string) => void;
}

function createFakeAudio(): FakeAudio {
  const listeners = new Map<string, Array<() => void>>();
  const audio: FakeAudio = {
    src: "",
    preload: "auto",
    autoplay: true,
    volume: 1,
    muted: false,
    readyState: 0,
    pause: vi.fn(),
    load: vi.fn(),
    play: vi.fn(() => Promise.resolve()),
    removeAttribute: vi.fn((attr: string) => {
      if (attr === "src") audio.src = "";
    }),
    addEventListener: (event, cb) => {
      const list = listeners.get(event) ?? [];
      list.push(cb);
      listeners.set(event, list);
    },
    dispatch: (event) => {
      for (const cb of listeners.get(event) ?? []) {
        cb();
      }
    },
  };
  return audio;
}

describe("shouldPreferProxy", () => {
  it("routes known incompatible stream URLs directly through proxy", () => {
    expect(shouldPreferProxy("https://example.com/listen.pls")).toBe(true);
    expect(shouldPreferProxy("https://example.com/listen.m3u?x=1")).toBe(true);
    expect(
      shouldPreferProxy(
        "http://stream3.nadaje.com:8048/0872561763972044stream.nsv",
      ),
    ).toBe(true);
    expect(shouldPreferProxy("http://x.radiokaszebe.pl:9000/")).toBe(true);
    expect(shouldPreferProxy("http://stream3.polskieradio.pl:8904/;")).toBe(
      true,
    );
    expect(shouldPreferProxy("http://stream3.polskieradio.pl:8080/;.mp3")).toBe(
      true,
    );
    expect(shouldPreferProxy("https://cdn.example.com/live/aacp")).toBe(true);
    expect(shouldPreferProxy("https://cdn.example.com/live?format=aacp")).toBe(
      true,
    );
  });

  it("keeps standard HTTPS direct streams unproxied", () => {
    expect(
      shouldPreferProxy("https://stream.24dubstep.pl/listen/dubstep/mp3_best"),
    ).toBe(false);
    expect(shouldPreferProxy("https://stream.nowyswiat.online/mp3")).toBe(
      false,
    );
    expect(shouldPreferProxy("https://ic1.smcdn.pl/2380-1.mp3")).toBe(false);
  });
});

describe("radioPlayer transport cache & watchdogs", () => {
  afterEach(() => {
    radioPlayer.disposeAll();
    clearRadioTransportCache();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it("caches proxy preference after direct failure and skips direct on next play", () => {
    vi.useFakeTimers();
    const audios: FakeAudio[] = [];
    vi.stubGlobal("document", {
      createElement: vi.fn(() => {
        const a = createFakeAudio();
        audios.push(a);
        return a;
      }),
    });

    const streamUrl = "https://direct-then-fail.example/live.mp3";
    const auth = { serverBaseUrl: "https://api.example.com", token: "tok" };

    radioPlayer.syncChannels(
      [
        {
          roomId: "room-1",
          roomName: "Test FM",
          station: {
            stationUuid: "u1",
            name: "Test FM",
            streamUrl,
            homepageUrl: null,
            faviconUrl: null,
            countryCode: "PL",
            country: "Poland",
            tags: [],
            codec: "MP3",
            bitrate: 128,
          },
        },
      ],
      auth,
    );

    const firstAudio = audios[0]!;
    expect(firstAudio.src).toBe(streamUrl);

    // Direct error triggers immediate proxy switch & caches proxy mode
    firstAudio.dispatch("error");
    expect(firstAudio.src).toContain("/api/radio/rooms/room-1/stream");
    expect(getCachedRadioTransport(streamUrl)).toBe("proxy");

    // Next preview of the same URL starts straight on proxy
    radioPlayer.startPreview(streamUrl);
    const previewAudio = audios[1]!;
    expect(previewAudio.src).toContain("/api/radio/preview?url=");
  });

  it("extends direct watchdog when metadata is loaded and switches when stuck", () => {
    vi.useFakeTimers();
    const audios: FakeAudio[] = [];
    vi.stubGlobal("document", {
      createElement: vi.fn(() => {
        const a = createFakeAudio();
        audios.push(a);
        return a;
      }),
    });

    const slowDirectUrl = "https://slow-direct.example/live.mp3";
    const stuckDirectUrl = "https://stuck-direct.example/live.mp3";
    const auth = { serverBaseUrl: "https://api.example.com", token: "tok" };

    radioPlayer.syncChannels(
      [
        {
          roomId: "slow",
          roomName: "Slow",
          station: {
            stationUuid: null,
            name: "Slow",
            streamUrl: slowDirectUrl,
            homepageUrl: null,
            faviconUrl: null,
            countryCode: "PL",
            country: "Poland",
            tags: [],
            codec: "MP3",
            bitrate: 128,
          },
        },
        {
          roomId: "stuck",
          roomName: "Stuck",
          station: {
            stationUuid: null,
            name: "Stuck",
            streamUrl: stuckDirectUrl,
            homepageUrl: null,
            faviconUrl: null,
            countryCode: "PL",
            country: "Poland",
            tags: [],
            codec: "MP3",
            bitrate: 128,
          },
        },
      ],
      auth,
    );

    const slowAudio = audios[0]!;
    const stuckAudio = audios[1]!;
    slowAudio.readyState = 1; // HAVE_METADATA
    stuckAudio.readyState = 0; // HAVE_NOTHING

    vi.advanceTimersByTime(2500);
    // Slow stream already has metadata so it stays direct during grace period
    expect(slowAudio.src).toBe(slowDirectUrl);
    // Stuck stream has no progress so it immediately switches to proxy
    expect(stuckAudio.src).toContain("/api/radio/rooms/stuck/stream");

    // Grace period expires -> slow stream finally switches to proxy
    vi.advanceTimersByTime(4500);
    expect(slowAudio.src).toContain("/api/radio/rooms/slow/stream");
  });

  it("clears pending preview watchdog timers when stopPreview is called", () => {
    vi.useFakeTimers();
    const audios: FakeAudio[] = [];
    vi.stubGlobal("document", {
      createElement: vi.fn(() => {
        const a = createFakeAudio();
        audios.push(a);
        return a;
      }),
    });

    const url = "https://preview-cancel.example/live.mp3";
    radioPlayer.syncChannels([], {
      serverBaseUrl: "https://api.example.com",
      token: "tok",
    });

    radioPlayer.startPreview(url);
    expect(audios[0]!.src).toBe(url);

    radioPlayer.stopPreview();
    vi.advanceTimersByTime(15_000);
    expect(getCachedRadioTransport(url)).toBeNull();
    expect(radioPlayer.getSnapshot().previewStatus).toBe("idle");
  });
});

class FakeSourceBuffer {
  mode = "segments";
  updating = false;
  appended: Uint8Array[] = [];
  buffered = {
    length: 0,
    start: () => 0,
    end: () => 0,
  };
  private listeners = new Map<string, Array<() => void>>();

  addEventListener(event: string, cb: () => void): void {
    const list = this.listeners.get(event) ?? [];
    list.push(cb);
    this.listeners.set(event, list);
  }

  appendBuffer(data: BufferSource): void {
    const view =
      data instanceof Uint8Array
        ? data
        : new Uint8Array(data as ArrayBuffer);
    this.appended.push(new Uint8Array(view));
    this.buffered = {
      length: 1,
      start: () => 0,
      end: () => 1,
    };
    this.updating = false;
    for (const cb of this.listeners.get("updateend") ?? []) {
      cb();
    }
  }

  remove(): void {}
}

class FakeMediaSource {
  static instances: FakeMediaSource[] = [];
  static isTypeSupported = vi.fn(
    (mime: string) => mime === "audio/mpeg" || mime === "audio/aac",
  );
  readyState: "open" | "closed" | "ended" = "open";
  sourceBuffers: FakeSourceBuffer[] = [];
  private listeners = new Map<string, Array<() => void>>();

  constructor() {
    FakeMediaSource.instances.push(this);
  }

  addEventListener(event: string, cb: () => void): void {
    const list = this.listeners.get(event) ?? [];
    list.push(cb);
    this.listeners.set(event, list);
  }

  addSourceBuffer(): FakeSourceBuffer {
    const sb = new FakeSourceBuffer();
    this.sourceBuffers.push(sb);
    return sb;
  }

  triggerSourceOpen(): void {
    for (const cb of this.listeners.get("sourceopen") ?? []) {
      cb();
    }
  }
}

describe("resolveMseMimeType & MSE playback", () => {
  afterEach(() => {
    radioPlayer.disposeAll();
    clearRadioTransportCache();
    FakeMediaSource.instances = [];
    FakeMediaSource.isTypeSupported.mockClear();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("normalizes supported audio MIME types and rejects unsupported ones", () => {
    vi.stubGlobal("MediaSource", FakeMediaSource);
    const origCreate = URL.createObjectURL;
    Object.defineProperty(URL, "createObjectURL", {
      value: () => "blob:test",
      configurable: true,
    });
    try {
      expect(resolveMseMimeType("audio/mpeg")).toBe("audio/mpeg");
      expect(resolveMseMimeType("audio/mpeg; charset=utf-8")).toBe("audio/mpeg");
      expect(resolveMseMimeType("audio/mp3")).toBe("audio/mpeg");
      expect(resolveMseMimeType("audio/aacp")).toBe("audio/aac");
      expect(resolveMseMimeType("audio/aac")).toBe("audio/aac");
      expect(resolveMseMimeType("audio/ogg")).toBeNull();
      expect(resolveMseMimeType(null)).toBeNull();
    } finally {
      Object.defineProperty(URL, "createObjectURL", {
        value: origCreate,
        configurable: true,
      });
    }
  });

  it("streams chunks into SourceBuffer in sequence mode and revokes blob URL on dispose", async () => {
    vi.stubGlobal("MediaSource", FakeMediaSource);
    const createObjectURL = vi.fn(() => "blob:radio-mse-1");
    const revokeObjectURL = vi.fn();
    const origCreate = URL.createObjectURL;
    const origRevoke = URL.revokeObjectURL;
    Object.defineProperty(URL, "createObjectURL", {
      value: createObjectURL,
      configurable: true,
    });
    Object.defineProperty(URL, "revokeObjectURL", {
      value: revokeObjectURL,
      configurable: true,
    });

    const audios: FakeAudio[] = [];
    vi.stubGlobal("document", {
      createElement: vi.fn(() => {
        const a = createFakeAudio();
        audios.push(a);
        return a;
      }),
    });

    const firstChunk = new Uint8Array([0xff, 0xfb, 0x90, 0x64]);
    let sent = false;
    const fetchMock = vi.fn(async () => {
      return new Response(
        new ReadableStream<Uint8Array>({
          pull(controller) {
            if (!sent) {
              sent = true;
              controller.enqueue(firstChunk);
            }
          },
        }),
        {
          status: 200,
          headers: { "content-type": "audio/mpeg; charset=utf-8" },
        },
      );
    });
    vi.stubGlobal("fetch", fetchMock);

    try {
      radioPlayer.syncChannels(
        [
          {
            roomId: "mse-room",
            roomName: "1LIVE",
            station: {
              stationUuid: null,
              name: "1LIVE",
              streamUrl: "https://wdr-1live-live.icecastssl.wdr.de/wdr/1live/live/mp3/128/stream.mp3",
              homepageUrl: null,
              faviconUrl: null,
              countryCode: "DE",
              country: "Germany",
              tags: [],
              codec: "MP3",
              bitrate: 128,
            },
          },
        ],
        { serverBaseUrl: "https://api.example.com", token: "tok" },
      );

      await new Promise((r) => setTimeout(r, 20));

      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(createObjectURL).toHaveBeenCalledTimes(1);
      expect(audios[0]!.src).toBe("blob:radio-mse-1");

      const ms = FakeMediaSource.instances[0]!;
      ms.triggerSourceOpen();

      await new Promise((r) => setTimeout(r, 20));

      const sb = ms.sourceBuffers[0]!;
      expect(sb.mode).toBe("sequence");
      expect(sb.appended).toHaveLength(1);
      expect(sb.appended[0]).toEqual(firstChunk);

      radioPlayer.disposeAll();
      expect(revokeObjectURL).toHaveBeenCalledWith("blob:radio-mse-1");
    } finally {
      Object.defineProperty(URL, "createObjectURL", {
        value: origCreate,
        configurable: true,
      });
      Object.defineProperty(URL, "revokeObjectURL", {
        value: origRevoke,
        configurable: true,
      });
    }
  });

  it("caches proxy and switches to proxy MSE fetch when direct fetch fails with CORS", async () => {
    vi.stubGlobal("MediaSource", FakeMediaSource);
    const origCreate = URL.createObjectURL;
    const origRevoke = URL.revokeObjectURL;
    Object.defineProperty(URL, "createObjectURL", {
      value: vi.fn(() => "blob:radio-mse-proxy"),
      configurable: true,
    });
    Object.defineProperty(URL, "revokeObjectURL", {
      value: vi.fn(),
      configurable: true,
    });

    const audios: FakeAudio[] = [];
    vi.stubGlobal("document", {
      createElement: vi.fn(() => {
        const a = createFakeAudio();
        audios.push(a);
        return a;
      }),
    });

    const directUrl = "https://cors-blocked.example/live.mp3";
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockRejectedValueOnce(new TypeError("Failed to fetch"))
      .mockImplementationOnce(async () => {
        return new Response(
          new ReadableStream<Uint8Array>({
            pull() {},
          }),
          {
            status: 200,
            headers: { "content-type": "audio/mpeg" },
          },
        );
      });
    vi.stubGlobal("fetch", fetchMock);

    try {
      radioPlayer.syncChannels(
        [
          {
            roomId: "cors-room",
            roomName: "CORS FM",
            station: {
              stationUuid: null,
              name: "CORS FM",
              streamUrl: directUrl,
              homepageUrl: null,
              faviconUrl: null,
              countryCode: "PL",
              country: "Poland",
              tags: [],
              codec: "MP3",
              bitrate: 128,
            },
          },
        ],
        { serverBaseUrl: "https://api.example.com", token: "tok" },
      );

      await new Promise((r) => setTimeout(r, 30));

      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(String(fetchMock.mock.calls[0]?.[0])).toBe(directUrl);
      expect(String(fetchMock.mock.calls[1]?.[0])).toContain(
        "/api/radio/rooms/cors-room/stream",
      );
      expect(getCachedRadioTransport(directUrl)).toBe("proxy");
    } finally {
      Object.defineProperty(URL, "createObjectURL", {
        value: origCreate,
        configurable: true,
      });
      Object.defineProperty(URL, "revokeObjectURL", {
        value: origRevoke,
        configurable: true,
      });
    }
  });
});

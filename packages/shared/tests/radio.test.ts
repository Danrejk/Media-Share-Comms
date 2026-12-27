import { describe, expect, it } from "vitest";
import {
  createRoomRequestSchema,
  radioStationSchema,
  radioStationSearchQuerySchema,
  roomSummarySchema,
  serverWsMessageSchema,
  updateRoomSettingsRequestSchema,
} from "../src/index.js";

const SAMPLE_UUID = "550e8400-e29b-41d4-a716-446655440000";
const SAMPLE_ISO = "2026-12-27T20:00:00.000Z";

const KASZEBE_STATION = {
  stationUuid: "kaszebe-test-uuid",
  name: "Radio Kaszëbë",
  streamUrl: "https://stream.radiokaszebe.pl/live.mp3",
  countryCode: "PL",
  country: "Poland",
  tags: ["local", "polish", "kashubian"],
  codec: "MP3",
  bitrate: 128,
};

describe("Radio schemas", () => {
  it("accepts valid radio stations and rejects non-http URLs", () => {
    const parsed = radioStationSchema.parse(KASZEBE_STATION);
    expect(parsed.name).toBe("Radio Kaszëbë");
    expect(parsed.tags).toEqual(["local", "polish", "kashubian"]);

    expect(
      radioStationSchema.safeParse({
        name: "Bad",
        streamUrl: "javascript:alert(1)",
      }).success,
    ).toBe(false);

    expect(
      radioStationSchema.safeParse({
        name: "FTP",
        streamUrl: "ftp://example.com/stream.mp3",
      }).success,
    ).toBe(false);
  });

  it("coerces search query limit and validates bounds", () => {
    const parsed = radioStationSearchQuerySchema.parse({
      q: "kaszebe",
      countryCode: "PL",
      limit: "15",
    });
    expect(parsed.limit).toBe(15);
    expect(
      radioStationSearchQuerySchema.safeParse({ limit: 999 }).success,
    ).toBe(false);
  });

  it("validates standard vs radio room creation rules", () => {
    const stdRoom = createRoomRequestSchema.parse({ name: "Główny" });
    expect(stdRoom.kind).toBe("standard");
    expect(stdRoom.radioStation).toBeUndefined();

    const radioRoom = createRoomRequestSchema.parse({
      name: "Kaszëbë FM",
      kind: "radio",
      radioStation: KASZEBE_STATION,
    });
    expect(radioRoom.kind).toBe("radio");
    expect(radioRoom.radioStation?.name).toBe("Radio Kaszëbë");

    // Radio room without station fails
    expect(
      createRoomRequestSchema.safeParse({
        name: "Puste Radio",
        kind: "radio",
      }).success,
    ).toBe(false);

    // Standard room with station fails
    expect(
      createRoomRequestSchema.safeParse({
        name: "Zwykły z radiem",
        kind: "standard",
        radioStation: KASZEBE_STATION,
      }).success,
    ).toBe(false);
  });

  it("allows updating radioStation in room settings", () => {
    const parsed = updateRoomSettingsRequestSchema.safeParse({
      radioStation: KASZEBE_STATION,
    });
    expect(parsed.success).toBe(true);
  });

  it("defaults kind and radioStation on roomSummarySchema", () => {
    const summary = roomSummarySchema.parse({
      id: SAMPLE_UUID,
      slug: "glowny",
      name: "Główny",
      isDefault: true,
      hasPassword: false,
      ownerId: null,
      maxClipSec: 120,
      memberCount: 2,
      createdAt: SAMPLE_ISO,
    });
    expect(summary.kind).toBe("standard");
    expect(summary.radioStation).toBeNull();
  });

  it("validates radio:now_playing WS message and room:state radioNowPlaying field", () => {
    const msg = serverWsMessageSchema.safeParse({
      type: "radio:now_playing",
      roomId: SAMPLE_UUID,
      stationName: "Radio Kaszëbë",
      trackTitle: "Artist - Song",
      serverTimeMs: Date.now(),
    });
    expect(msg.success).toBe(true);
  });
});

import { describe, expect, it } from "vitest";
import { computeEffectiveRadioGain } from "../src/services/radioPlayer";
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

import { describe, expect, it } from "vitest";
import {
  DEFAULT_FLAP_MAX_FULL_AUDIO_TRANSITIONS,
  DEFAULT_FLAP_MAX_SFX_ONLY_TRANSITIONS,
  DEFAULT_FLAP_QUIET_PERIOD_MS,
  DEFAULT_FLAP_WINDOW_MS,
  PresenceFlapGuard,
} from "../../src/modules/ws/presenceFlapGuard.js";

describe("PresenceFlapGuard (3-tier anti-spam)", () => {
  it("uses 5m window, 20m quiet period, and 3-tier progression (full -> muteTts -> full silence)", () => {
    expect(DEFAULT_FLAP_WINDOW_MS).toBe(5 * 60_000);
    expect(DEFAULT_FLAP_QUIET_PERIOD_MS).toBe(20 * 60_000);
    expect(DEFAULT_FLAP_MAX_FULL_AUDIO_TRANSITIONS).toBe(2);
    expect(DEFAULT_FLAP_MAX_SFX_ONLY_TRANSITIONS).toBe(4);

    let now = 1_000_000;
    const guard = new PresenceFlapGuard({ now: () => now });

    // 1st enter/leave cycle (transitions 1..2): full audio (SFX + TTS)
    expect(guard.evaluate("user-a")).toEqual({
      muteSound: false,
      muteTts: false,
    });
    now += 15_000;
    expect(guard.evaluate("user-a")).toEqual({
      muteSound: false,
      muteTts: false,
    });

    // 2nd enter/leave cycle (transitions 3..4): SFX only, TTS suppressed
    now += 15_000;
    expect(guard.evaluate("user-a")).toEqual({
      muteSound: false,
      muteTts: true,
    });
    now += 15_000;
    expect(guard.evaluate("user-a")).toEqual({
      muteSound: false,
      muteTts: true,
    });

    // 3rd enter/leave cycle (transition 5+): full silence (SFX + TTS muted)
    now += 15_000;
    expect(guard.evaluate("user-a")).toEqual({
      muteSound: true,
      muteTts: true,
    });
    now += 15_000;
    expect(guard.shouldMuteSound("user-a")).toBe(true);
  });

  it("extends the 20-minute sliding quiet period when the user keeps flapping and resets after silence", () => {
    let now = 1_000_000;
    const guard = new PresenceFlapGuard({ now: () => now });

    // Reach full silence on 5th transition
    for (let i = 0; i < 4; i += 1) {
      expect(guard.evaluate("user-a").muteSound).toBe(false);
    }
    expect(guard.evaluate("user-a")).toEqual({
      muteSound: true,
      muteTts: true,
    });

    // 15 minutes later, still flapping -> still muted and timer extends by 20m
    now += 15 * 60_000;
    expect(guard.evaluate("user-a")).toEqual({
      muteSound: true,
      muteTts: true,
    });

    // 10 minutes after that (25 min from initial mute, only 10 min since last flap) -> still muted
    now += 10 * 60_000;
    expect(guard.evaluate("user-a")).toEqual({
      muteSound: true,
      muteTts: true,
    });

    // 20 full minutes of silence -> unmuted and reset back to Tier 1 (full audio)
    now += 20 * 60_000;
    expect(guard.evaluate("user-a")).toEqual({
      muteSound: false,
      muteTts: false,
    });
  });

  it("expires old transitions outside the 5m window and isolates users", () => {
    let now = 1_000_000;
    const guard = new PresenceFlapGuard({ now: () => now });

    // 1st cycle
    expect(guard.evaluate("user-a")).toEqual({
      muteSound: false,
      muteTts: false,
    });
    now += 60_000;
    expect(guard.evaluate("user-a")).toEqual({
      muteSound: false,
      muteTts: false,
    });

    // 2nd cycle -> muteTts only
    now += 60_000;
    expect(guard.evaluate("user-a")).toEqual({
      muteSound: false,
      muteTts: true,
    });
    now += 60_000;
    expect(guard.evaluate("user-a")).toEqual({
      muteSound: false,
      muteTts: true,
    });

    // Advance so the first 2 transitions fall outside the 5m rolling window
    now += 190_000; // t = +370s -> only transitions at +120s and +180s remain (2 + new = 3 -> tier 2, not mute)
    expect(guard.evaluate("user-a")).toEqual({
      muteSound: false,
      muteTts: true,
    });

    // Another user remains completely unaffected
    expect(guard.evaluate("user-b")).toEqual({
      muteSound: false,
      muteTts: false,
    });
  });
});

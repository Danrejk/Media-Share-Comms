import { afterEach, describe, expect, it, vi } from "vitest";
import {
  PLUTA_DOMAIN_MAX,
  PLUTA_DOMAIN_MIN,
  clampPlutaValue,
  formatPlutaValue,
  PLUTOMETER_SEGMENT_COUNT,
  buildPlutometerSegments,
  parsePlutomierzMessage,
  plutaNeedleAngleDeg,
  plutometerRatio,
} from "../src/utils/plutomierz";

const hookState: {
  states: unknown[];
  setCounts: number[];
  refs: Array<{ current: unknown }>;
  stateCursor: number;
  refCursor: number;
  effects: Array<() => void | (() => void)>;
  cleanups: Array<(() => void) | undefined>;
} = {
  states: [],
  setCounts: [],
  refs: [],
  stateCursor: 0,
  refCursor: 0,
  effects: [],
  cleanups: [],
};

function resetHookState() {
  hookState.states = [];
  hookState.setCounts = [];
  hookState.refs = [];
  hookState.stateCursor = 0;
  hookState.refCursor = 0;
  hookState.effects = [];
  hookState.cleanups = [];
}

vi.mock("react", () => ({
  useState: <T,>(initial: T | (() => T)) => {
    const idx = hookState.stateCursor++;
    if (!(idx in hookState.states)) {
      hookState.states[idx] =
        typeof initial === "function" ? (initial as () => T)() : initial;
      hookState.setCounts[idx] = 0;
    }
    const setState = (next: T | ((prev: T) => T)) => {
      const prev = hookState.states[idx] as T;
      const resolved =
        typeof next === "function" ? (next as (prev: T) => T)(prev) : next;
      if (!Object.is(resolved, prev)) {
        hookState.states[idx] = resolved;
        hookState.setCounts[idx] = (hookState.setCounts[idx] ?? 0) + 1;
      }
    };
    return [hookState.states[idx] as T, setState] as const;
  },
  useRef: <T,>(initial: T) => {
    const idx = hookState.refCursor++;
    if (!(idx in hookState.refs)) {
      hookState.refs[idx] = { current: initial };
    }
    return hookState.refs[idx] as { current: T };
  },
  useCallback: <T extends (...args: never[]) => unknown>(fn: T) => fn,
  useEffect: (fn: () => void | (() => void)) => {
    hookState.effects.push(fn);
  },
}));

import { usePlutomierz } from "../src/hooks/usePlutomierz";

describe("Plutomierz WebSocket helpers", () => {
  it("parses pluta and activeUsers messages including JSON strings", () => {
    expect(parsePlutomierzMessage('{"type":"pluta","value":23.3}')).toEqual({
      kind: "pluta",
      value: 23.3,
    });
    expect(
      parsePlutomierzMessage(JSON.stringify({ statusCode: 200, type: "pluta", value: -12 })),
    ).toEqual({ kind: "pluta", value: -12 });
    expect(parsePlutomierzMessage({ type: "activeUsers", count: 4 })).toEqual({
      kind: "activeUsers",
      count: 4,
    });
    expect(parsePlutomierzMessage({ type: "activeUsers", count: -2 })).toEqual({
      kind: "activeUsers",
      count: 0,
    });
  });

  it("ignores malformed or unrelated messages", () => {
    expect(parsePlutomierzMessage("not json")).toBeNull();
    expect(parsePlutomierzMessage({ type: "pluta", value: "NaN" })).toBeNull();
    expect(parsePlutomierzMessage({ type: "pluta", value: Number.NaN })).toBeNull();
    expect(parsePlutomierzMessage({ type: "history", messages: [] })).toBeNull();
    expect(parsePlutomierzMessage(null)).toBeNull();
  });

  it("maps the -30..50 Pluta domain onto the full gauge arc", () => {
    expect(plutaNeedleAngleDeg(-30)).toBe(-90);
    expect(plutaNeedleAngleDeg(10)).toBe(0);
    expect(plutaNeedleAngleDeg(50)).toBe(90);
    expect(plutometerRatio(-30)).toBe(0);
    expect(plutometerRatio(50)).toBe(1);
  });

  it("clamps values outside the gauge range", () => {
    expect(clampPlutaValue(-200)).toBe(PLUTA_DOMAIN_MIN);
    expect(clampPlutaValue(200)).toBe(PLUTA_DOMAIN_MAX);
    expect(plutaNeedleAngleDeg(-999)).toBe(-90);
    expect(plutaNeedleAngleDeg(999)).toBe(90);
  });

  it("formats the readout like the official Plutomierz", () => {
    expect(formatPlutaValue(null)).toBe("--");
    expect(formatPlutaValue(5)).toBe("5");
    expect(formatPlutaValue(23.34)).toBe("23.3");
  });
});

describe("Plutometer segmented LED bargraph", () => {
  it("builds 20 segments with zone colors across the -30..50 scale", () => {
    const segments = buildPlutometerSegments(null);
    expect(segments).toHaveLength(PLUTOMETER_SEGMENT_COUNT);
    expect(segments.every((seg) => !seg.lit)).toBe(true);
    expect(segments[0]?.color).toBe("red");
    expect(segments[2]?.color).toBe("orange");
    expect(segments[5]?.color).toBe("yellow");
    expect(segments[10]?.color).toBe("green");
    expect(segments[19]?.color).toBe("mint");
  });

  it("lights segments up to the current value and none when offline", () => {
    const low = buildPlutometerSegments(-30);
    expect(low.filter((seg) => seg.lit)).toHaveLength(1);
    const mid = buildPlutometerSegments(2.6);
    expect(mid.filter((seg) => seg.lit)).toHaveLength(9);
    const high = buildPlutometerSegments(50);
    expect(high.filter((seg) => seg.lit)).toHaveLength(PLUTOMETER_SEGMENT_COUNT);
    expect(buildPlutometerSegments(null).filter((seg) => seg.lit)).toHaveLength(0);
  });

  it("clamps values outside the domain when lighting segments", () => {
    const below = buildPlutometerSegments(-999);
    expect(below.filter((seg) => seg.lit)).toHaveLength(1);
    const above = buildPlutometerSegments(999);
    expect(above.filter((seg) => seg.lit)).toHaveLength(PLUTOMETER_SEGMENT_COUNT);
  });
});

describe("usePlutomierz visibility & unchanged-value guards", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it("skips setLastUpdatedMs on unchanged value and pauses WS while hidden", () => {
    resetHookState();
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-27T12:00:00Z"));

    const sockets: FakeSocket[] = [];
    class FakeSocket {
      onopen: (() => void) | null = null;
      onmessage: ((ev: { data: string }) => void) | null = null;
      onerror: (() => void) | null = null;
      onclose: (() => void) | null = null;
      closed = false;
      constructor(_url: string) {
        sockets.push(this);
      }
      close() {
        this.closed = true;
      }
    }

    const listeners = new Map<string, () => void>();
    const fakeDoc = {
      hidden: false,
      addEventListener: (event: string, cb: () => void) => {
        listeners.set(event, cb);
      },
      removeEventListener: (event: string) => {
        listeners.delete(event);
      },
    };
    const mem = new Map<string, string>();
    vi.stubGlobal("document", fakeDoc);
    vi.stubGlobal("WebSocket", FakeSocket);
    vi.stubGlobal("window", {
      localStorage: {
        getItem: (k: string) => mem.get(k) ?? null,
        setItem: (k: string, v: string) => mem.set(k, v),
        removeItem: (k: string) => mem.delete(k),
      },
      setTimeout: globalThis.setTimeout.bind(globalThis),
      clearTimeout: globalThis.clearTimeout.bind(globalThis),
    });

    usePlutomierz();
    for (const eff of hookState.effects) {
      const cleanup = eff();
      if (typeof cleanup === "function") {
        hookState.cleanups.push(cleanup);
      }
    }

    expect(sockets).toHaveLength(1);
    const ws1 = sockets[0]!;
    ws1.onopen?.();
    ws1.onmessage?.({ data: JSON.stringify({ type: "pluta", value: 12.5 }) });
    // state indices: 0=value, 1=activeUsers, 2=lastUpdatedMs, 3=status
    expect(hookState.setCounts[0]).toBe(1);
    expect(hookState.setCounts[2]).toBe(1);

    // Same value at a later timestamp must NOT trigger setLastUpdatedMs or setValue
    vi.setSystemTime(new Date("2026-12-27T12:00:10Z"));
    ws1.onmessage?.({ data: JSON.stringify({ type: "pluta", value: 12.5 }) });
    expect(hookState.setCounts[0]).toBe(1);
    expect(hookState.setCounts[2]).toBe(1);

    // New value updates both value and lastUpdatedMs
    vi.setSystemTime(new Date("2026-12-27T12:00:20Z"));
    ws1.onmessage?.({ data: JSON.stringify({ type: "pluta", value: 15.0 }) });
    expect(hookState.setCounts[0]).toBe(2);
    expect(hookState.setCounts[2]).toBe(2);

    // Hiding document closes WS and suppresses reconnect timers
    fakeDoc.hidden = true;
    listeners.get("visibilitychange")?.();
    expect(ws1.closed).toBe(true);
    vi.advanceTimersByTime(60_000);
    expect(sockets).toHaveLength(1);

    // Revealing document opens a fresh WS
    fakeDoc.hidden = false;
    listeners.get("visibilitychange")?.();
    expect(sockets).toHaveLength(2);

    for (const cleanup of hookState.cleanups) {
      cleanup?.();
    }
    expect(sockets[1]!.closed).toBe(true);
    expect(listeners.size).toBe(0);
  });
});

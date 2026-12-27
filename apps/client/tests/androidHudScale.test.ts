import { afterEach, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_ANDROID_HUD_SCALE,
  MAX_ANDROID_HUD_SCALE,
  MIN_ANDROID_HUD_SCALE,
  clampAndroidHudScale,
  loadAndroidHudScale,
  saveAndroidHudScale,
} from "../src/services/storage";
import { nativeBridge } from "../src/services/nativeBridge";

function installAndroidMock(setOverlayScale = vi.fn().mockResolvedValue(undefined)) {
  const data = new Map<string, string>();
  const storage: Storage = {
    get length() {
      return data.size;
    },
    clear() {
      data.clear();
    },
    getItem(key) {
      return data.get(key) ?? null;
    },
    key(index) {
      return [...data.keys()][index] ?? null;
    },
    removeItem(key) {
      data.delete(key);
    },
    setItem(key, value) {
      data.set(key, String(value));
    },
  };
  const doc = {
    documentElement: { style: { zoom: "" } },
  } as unknown as Document;
  const win = {
    location: { search: "" },
    localStorage: storage,
    matchMedia: () => ({ matches: false }),
    Capacitor: {
      isNativePlatform: () => true,
      getPlatform: () => "android",
      Plugins: {
        RadioBridge: {
          setOverlayScale,
        },
      },
    },
  } as unknown as Window & typeof globalThis;

  vi.stubGlobal("window", win);
  vi.stubGlobal("localStorage", storage);
  vi.stubGlobal("document", doc);
  return { doc, setOverlayScale };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("independent Android HUD overlay scale", () => {
  it("defaults to 0.5 (50%) and clamps values into [0.25, 1.1]", () => {
    installAndroidMock();
    expect(loadAndroidHudScale()).toBe(DEFAULT_ANDROID_HUD_SCALE);
    expect(DEFAULT_ANDROID_HUD_SCALE).toBe(0.5);
    expect(clampAndroidHudScale(0.1)).toBe(MIN_ANDROID_HUD_SCALE);
    expect(clampAndroidHudScale(1.8)).toBe(MAX_ANDROID_HUD_SCALE);
    expect(clampAndroidHudScale(Number.NaN)).toBe(0.5);

    saveAndroidHudScale(0.75);
    expect(loadAndroidHudScale()).toBe(0.75);
  });

  it("routes setAndroidHudScale to Kotlin and never zooms main window via setUiScale", async () => {
    const { doc, setOverlayScale } = installAndroidMock();

    await nativeBridge.setUiScale(0.7);
    expect(doc.documentElement.style.zoom).toBe("");

    await nativeBridge.setAndroidHudScale(0.45);
    expect(loadAndroidHudScale()).toBe(0.45);
    expect(setOverlayScale).toHaveBeenCalledWith({ scale: 0.45 });
  });
});

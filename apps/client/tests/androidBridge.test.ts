import { afterEach, describe, expect, it, vi } from "vitest";
import {
  androidBridge,
  computeAndroidRadioMode,
  subscribeAndroidEvent,
} from "../src/services/androidBridge";
import {
  extractShareUrl,
  sharedFileToBrowserFile,
} from "../src/services/androidShareHelper";
import {
  getRuntimePlatform,
  isAndroidMobile,
  isAndroidOverlayWebview,
  isAndroidRuntime,
} from "../src/services/platform";
import {
  loadAndroidOverlayEnabled,
  loadAndroidRadioActive,
  saveAndroidOverlayEnabled,
  saveAndroidRadioActive,
} from "../src/services/storage";
import { nativeBridge } from "../src/services/nativeBridge";

function createMemoryStorage(): Storage {
  const data = new Map<string, string>();
  return {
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
}

function installWindowMock(opts: {
  search?: string;
  capacitor?: Window["Capacitor"];
  storage?: Storage;
}) {
  const win = {
    location: { search: opts.search ?? "" },
    Capacitor: opts.capacitor,
    localStorage: opts.storage ?? createMemoryStorage(),
    matchMedia: () => ({ matches: false }),
  } as unknown as Window & typeof globalThis;

  vi.stubGlobal("window", win);
  vi.stubGlobal("localStorage", win.localStorage);
  return win;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("platform detection", () => {
  it("detects Capacitor Android runtime and overlay query param", () => {
    installWindowMock({
      capacitor: {
        isNativePlatform: () => true,
        getPlatform: () => "android",
        Plugins: {},
      },
    });
    expect(isAndroidMobile()).toBe(true);
    expect(isAndroidRuntime()).toBe(true);
    expect(getRuntimePlatform()).toBe("capacitor-android");

    installWindowMock({ search: "?window=overlay&platform=android" });
    expect(isAndroidMobile()).toBe(false);
    expect(isAndroidOverlayWebview()).toBe(true);
    expect(isAndroidRuntime()).toBe(true);
    expect(getRuntimePlatform()).toBe("capacitor-android");
  });

  it("defaults to web platform when neither Tauri nor Capacitor is present", () => {
    installWindowMock({});
    expect(isAndroidRuntime()).toBe(false);
    expect(getRuntimePlatform()).toBe("web");
  });
});

describe("computeAndroidRadioMode", () => {
  it("computes hud, background, dnd, and off modes correctly", () => {
    expect(
      computeAndroidRadioMode({
        active: false,
        presence: "online",
        overlayEnabled: true,
        overlayPermitted: true,
      }),
    ).toBe("off");
    expect(
      computeAndroidRadioMode({
        active: true,
        presence: "afk",
        overlayEnabled: true,
        overlayPermitted: true,
      }),
    ).toBe("dnd");
    expect(
      computeAndroidRadioMode({
        active: true,
        presence: "online",
        overlayEnabled: true,
        overlayPermitted: true,
      }),
    ).toBe("hud");
    expect(
      computeAndroidRadioMode({
        active: true,
        presence: "online",
        overlayEnabled: true,
        overlayPermitted: false,
      }),
    ).toBe("background");
    expect(
      computeAndroidRadioMode({
        active: true,
        presence: "online",
        overlayEnabled: false,
        overlayPermitted: true,
      }),
    ).toBe("background");
  });
});

describe("android event dispatcher and plugin routing", () => {
  it("dispatches Kotlin -> JS events via window.__MSC_ANDROID_EVENT__", () => {
    const win = installWindowMock({});
    const received: unknown[] = [];
    const unsubscribe = subscribeAndroidEvent<{ id: number }>(
      "subscribe_overlay:trigger",
      (payload) => received.push(payload),
    );

    win.__MSC_ANDROID_EVENT__?.("subscribe_overlay:trigger", { id: 7 });
    expect(received).toEqual([{ id: 7 }]);

    unsubscribe();
    win.__MSC_ANDROID_EVENT__?.("subscribe_overlay:trigger", { id: 8 });
    expect(received).toEqual([{ id: 7 }]);
  });

  it("routes nativeBridge calls to Capacitor RadioBridge plugin on Android", async () => {
    const updateRadioService = vi.fn().mockResolvedValue(undefined);
    const stopRadioService = vi.fn().mockResolvedValue(undefined);
    const postNotification = vi.fn().mockResolvedValue(undefined);
    const triggerHaptic = vi.fn().mockResolvedValue(undefined);
    const showOverlay = vi.fn().mockResolvedValue(undefined);
    const checkOverlayPermission = vi.fn().mockResolvedValue({ granted: true });

    installWindowMock({
      capacitor: {
        isNativePlatform: () => true,
        getPlatform: () => "android",
        Plugins: {
          RadioBridge: {
            checkOverlayPermission,
            requestOverlayPermission: vi.fn(),
            requestRuntimePermissions: vi.fn(),
            openBatterySettings: vi.fn(),
            startRadioService: vi.fn(),
            updateRadioService,
            stopRadioService,
            postNotification,
            triggerHaptic,
            consumePendingShare: vi.fn().mockResolvedValue({ share: null }),
            showOverlay,
            hideOverlay: vi.fn(),
            moveOverlayBy: vi.fn(),
            resizeOverlay: vi.fn(),
            sendOverlayCommand: vi.fn(),
            notifyOverlayPresented: vi.fn(),
            notifyClipMuteToggle: vi.fn(),
            pushChatOverlay: vi.fn(),
            hideChatOverlay: vi.fn(),
            pushChatLiveVoice: vi.fn(),
            pushToastOverlay: vi.fn(),
            hideToastOverlay: vi.fn(),
            pushSubscribeOverlay: vi.fn(),
            hideSubscribeOverlay: vi.fn(),
          },
        },
      },
    });

    expect(await nativeBridge.getAndroidOverlayPermission()).toBe(true);
    await nativeBridge.setAndroidRadioServiceState({
      active: true,
      roomName: "Główny",
      presence: "online",
      overlayEnabled: true,
      mode: "hud",
    });
    expect(updateRadioService).toHaveBeenCalledWith({
      active: true,
      roomName: "Główny",
      presence: "online",
      overlayEnabled: true,
      mode: "hud",
    });

    await androidBridge.setRadioServiceState({
      active: false,
      roomName: "Główny",
      presence: "online",
      overlayEnabled: false,
      mode: "off",
    });
    expect(stopRadioService).toHaveBeenCalledTimes(1);

    await nativeBridge.postMobileNotification({
      id: "n1",
      channel: "chat",
      title: "Jan",
      body: "Siema",
    });
    expect(postNotification).toHaveBeenCalledWith({
      id: "n1",
      channel: "chat",
      title: "Jan",
      body: "Siema",
    });

    await nativeBridge.triggerHaptic("click");
    expect(triggerHaptic).toHaveBeenCalledWith({ style: "click" });

    const payload = {
      roomId: "00000000-0000-4000-8000-000000000001",
      queueEntryId: "00000000-0000-4000-8000-000000000002",
      clipId: "00000000-0000-4000-8000-000000000003",
      mediaUrl: "https://example.com/clip.mp4",
      mediaType: "video" as const,
      title: "Test",
      durationMs: 5000,
      sender: { id: "u1", username: "jan" },
      serverTimeMs: 1000,
      startAtMs: 1000,
    };
    await nativeBridge.showOverlay(payload);
    expect(showOverlay).toHaveBeenCalledWith({ payload });
  });

  it("routes notifyOverlayVoteSkip and setOverlayMiniMode to host or plugin", async () => {
    const notifyOverlayVoteSkip = vi.fn().mockResolvedValue(undefined);
    const setOverlayMiniMode = vi.fn().mockResolvedValue(undefined);

    installWindowMock({
      capacitor: {
        isNativePlatform: () => true,
        getPlatform: () => "android",
        Plugins: {
          RadioBridge: {
            checkOverlayPermission: vi.fn(),
            requestOverlayPermission: vi.fn(),
            requestRuntimePermissions: vi.fn(),
            openBatterySettings: vi.fn(),
            startRadioService: vi.fn(),
            updateRadioService: vi.fn(),
            stopRadioService: vi.fn(),
            postNotification: vi.fn(),
            triggerHaptic: vi.fn(),
            consumePendingShare: vi.fn(),
            showOverlay: vi.fn(),
            hideOverlay: vi.fn(),
            moveOverlayBy: vi.fn(),
            resizeOverlay: vi.fn(),
            sendOverlayCommand: vi.fn(),
            notifyOverlayPresented: vi.fn(),
            notifyClipMuteToggle: vi.fn(),
            notifyOverlayVoteSkip,
            setOverlayMiniMode,
            pushChatOverlay: vi.fn(),
            hideChatOverlay: vi.fn(),
            pushChatLiveVoice: vi.fn(),
            pushToastOverlay: vi.fn(),
            hideToastOverlay: vi.fn(),
            pushSubscribeOverlay: vi.fn(),
            hideSubscribeOverlay: vi.fn(),
          },
        },
      },
    });

    await androidBridge.notifyOverlayVoteSkip("entry-42");
    expect(notifyOverlayVoteSkip).toHaveBeenCalledWith({ queueEntryId: "entry-42" });

    await androidBridge.setOverlayMiniMode(true, 200, 126);
    expect(setOverlayMiniMode).toHaveBeenCalledWith({ enabled: true, width: 200, height: 126 });

    await androidBridge.setOverlayMiniMode(false);
    expect(setOverlayMiniMode).toHaveBeenCalledWith({ enabled: false });
  });
});

describe("android share helper and storage flags", () => {
  it("extracts URL from shared text and converts base64 share to File", () => {
    expect(
      extractShareUrl("Zobacz to https://youtu.be/dQw4w9WgXcQ mega"),
    ).toBe("https://youtu.be/dQw4w9WgXcQ");
    expect(extractShareUrl("tylko tekst bez linku")).toBeNull();

    const file = sharedFileToBrowserFile({
      kind: "file",
      name: "clip.txt",
      mimeType: "text/plain",
      base64Data: btoa("hello"),
    });
    expect(file.name).toBe("clip.txt");
    expect(file.type).toBe("text/plain");
    expect(file.size).toBe(5);
  });

  it("persists androidOverlayEnabled and androidRadioActive flags with true defaults", () => {
    installWindowMock({});
    expect(loadAndroidOverlayEnabled()).toBe(true);
    expect(loadAndroidRadioActive()).toBe(true);

    saveAndroidOverlayEnabled(false);
    saveAndroidRadioActive(false);
    expect(loadAndroidOverlayEnabled()).toBe(false);
    expect(loadAndroidRadioActive()).toBe(false);
  });
});

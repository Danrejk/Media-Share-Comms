import { beforeEach, describe, expect, it, vi } from "vitest";
import { nativeBridge } from "../src/services/nativeBridge";
import {
  loadLiveBroadcastMode,
  saveLiveBroadcastMode,
} from "../src/services/storage";
import {
  base64ToUint8Array,
  handleOverlayCloseOrVoteSkip,
} from "../src/utils/liveStreamPlayer";

function createMemoryStorage(): Storage {
  const store = new Map<string, string>();
  return {
    get length() {
      return store.size;
    },
    clear() {
      store.clear();
    },
    getItem(key: string) {
      return store.get(key) ?? null;
    },
    key(index: number) {
      return [...store.keys()][index] ?? null;
    },
    removeItem(key: string) {
      store.delete(key);
    },
    setItem(key: string, value: string) {
      store.set(key, value);
    },
  };
}

describe("live broadcast mode settings & browser fallbacks", () => {
  beforeEach(() => {
    const localStorage = createMemoryStorage();
    Object.defineProperty(globalThis, "window", {
      value: { localStorage },
      configurable: true,
      writable: true,
    });
  });

  it("defaults liveBroadcastMode to false and persists changes", () => {
    expect(loadLiveBroadcastMode()).toBe(false);

    saveLiveBroadcastMode(true);
    expect(loadLiveBroadcastMode()).toBe(true);

    saveLiveBroadcastMode(false);
    expect(loadLiveBroadcastMode()).toBe(false);
  });

  it("decodes base64 chunks into Uint8Array", () => {
    const bytes = base64ToUint8Array(btoa("hello"));
    expect(Array.from(bytes)).toEqual([104, 101, 108, 108, 111]);
  });

  it("handles live voice overlay bridge methods safely outside Tauri", async () => {
    await expect(
      nativeBridge.pushChatOverlayLiveVoice({
        action: "start",
        streamId: "stream-1",
        senderUsername: "Alice",
        startedAtMs: 1000,
        micLevel: 0.4,
      }),
    ).resolves.toBeUndefined();

    await expect(nativeBridge.getChatOverlayLiveVoices()).resolves.toEqual([]);
  });
});

describe("handleOverlayCloseOrVoteSkip", () => {
  it("stops broadcaster's own live video via recorder stop handle without vote skipping", () => {
    const stopOwnLiveVideo = vi.fn(() => true);
    const fallbackLiveStop = vi.fn();
    const voteSkip = vi.fn();

    const outcome = handleOverlayCloseOrVoteSkip({
      queueEntryId: "live-1",
      isOwnLiveVideo: true,
      isActiveLiveVideo: true,
      stopOwnLiveVideo,
      fallbackLiveStop,
      voteSkip,
    });

    expect(outcome).toBe("stopped_own_live");
    expect(stopOwnLiveVideo).toHaveBeenCalledWith("live-1");
    expect(fallbackLiveStop).not.toHaveBeenCalled();
    expect(voteSkip).not.toHaveBeenCalled();
  });

  it("falls back to direct live stop when recorder stop handle returns false", () => {
    const stopOwnLiveVideo = vi.fn(() => false);
    const fallbackLiveStop = vi.fn();
    const voteSkip = vi.fn();

    const outcome = handleOverlayCloseOrVoteSkip({
      queueEntryId: "live-2",
      isOwnLiveVideo: true,
      isActiveLiveVideo: true,
      stopOwnLiveVideo,
      fallbackLiveStop,
      voteSkip,
    });

    expect(outcome).toBe("stopped_own_live");
    expect(stopOwnLiveVideo).toHaveBeenCalledWith("live-2");
    expect(fallbackLiveStop).toHaveBeenCalledWith("live-2");
    expect(voteSkip).not.toHaveBeenCalled();
  });

  it("ignores close/vote-skip events for remote live video streams", () => {
    const stopOwnLiveVideo = vi.fn(() => true);
    const fallbackLiveStop = vi.fn();
    const voteSkip = vi.fn();

    const outcome = handleOverlayCloseOrVoteSkip({
      queueEntryId: "live-remote",
      isOwnLiveVideo: false,
      isActiveLiveVideo: true,
      stopOwnLiveVideo,
      fallbackLiveStop,
      voteSkip,
    });

    expect(outcome).toBe("ignored_remote_live");
    expect(stopOwnLiveVideo).not.toHaveBeenCalled();
    expect(fallbackLiveStop).not.toHaveBeenCalled();
    expect(voteSkip).not.toHaveBeenCalled();
  });

  it("routes regular clip close events to vote skip", () => {
    const stopOwnLiveVideo = vi.fn(() => true);
    const fallbackLiveStop = vi.fn();
    const voteSkip = vi.fn();

    const outcome = handleOverlayCloseOrVoteSkip({
      queueEntryId: "entry-42",
      isOwnLiveVideo: false,
      isActiveLiveVideo: false,
      stopOwnLiveVideo,
      fallbackLiveStop,
      voteSkip,
    });

    expect(outcome).toBe("vote_skip");
    expect(voteSkip).toHaveBeenCalledWith("entry-42");
    expect(stopOwnLiveVideo).not.toHaveBeenCalled();
    expect(fallbackLiveStop).not.toHaveBeenCalled();
  });
});

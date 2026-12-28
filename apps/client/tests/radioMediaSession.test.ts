import { describe, expect, it, vi } from "vitest";
import {
  bindRadioMediaSessionHandlers,
  clearRadioMediaSession,
  syncRadioMediaSessionState,
  type RadioMediaSessionLike,
} from "../src/utils/radioMediaSession";

function createFakeMediaSession() {
  const handlers = new Map<MediaSessionAction, MediaSessionActionHandler | null>();
  const mediaSession: RadioMediaSessionLike = {
    metadata: null,
    playbackState: "none",
    setActionHandler: vi.fn((action, handler) => {
      handlers.set(action, handler);
    }),
  };
  return { mediaSession, handlers };
}

describe("radioMediaSession", () => {
  it("sets metadata and playing state when radio is active and unmuted", () => {
    const { mediaSession } = createFakeMediaSession();
    const createMetadata = vi.fn((init) => ({ ...init }));

    syncRadioMediaSessionState({
      mediaSession,
      metadata: {
        title: "Track One",
        artist: "RMF FM",
        album: "Radio Room",
      },
      muted: false,
      createMetadata,
    });

    expect(createMetadata).toHaveBeenCalledWith({
      title: "Track One",
      artist: "RMF FM",
      album: "Radio Room",
    });
    expect(mediaSession.metadata).toEqual({
      title: "Track One",
      artist: "RMF FM",
      album: "Radio Room",
    });
    expect(mediaSession.playbackState).toBe("playing");
  });

  it("sets playbackState to paused when radio is muted", () => {
    const { mediaSession } = createFakeMediaSession();

    syncRadioMediaSessionState({
      mediaSession,
      metadata: {
        title: "RMF FM",
        artist: "Media Share Comms · FM",
        album: "Radio Room",
      },
      muted: true,
      createMetadata: (init) => ({ ...init }),
    });

    expect(mediaSession.playbackState).toBe("paused");
  });

  it("clears metadata and sets playbackState to none when no radio is active", () => {
    const { mediaSession } = createFakeMediaSession();
    mediaSession.metadata = { title: "Old Track" };
    mediaSession.playbackState = "playing";

    syncRadioMediaSessionState({
      mediaSession,
      metadata: null,
      muted: false,
    });

    expect(mediaSession.metadata).toBeNull();
    expect(mediaSession.playbackState).toBe("none");
  });

  it("mutes radio on system pause and stop actions, and unmutes on play", () => {
    const { mediaSession, handlers } = createFakeMediaSession();
    const onPause = vi.fn();
    const onPlay = vi.fn();

    const cleanup = bindRadioMediaSessionHandlers({ onPause, onPlay }, mediaSession);

    expect(handlers.get("pause")).toBeTypeOf("function");
    expect(handlers.get("stop")).toBeTypeOf("function");
    expect(handlers.get("play")).toBeTypeOf("function");

    handlers.get("pause")?.({ action: "pause" });
    expect(onPause).toHaveBeenCalledTimes(1);
    expect(mediaSession.playbackState).toBe("paused");

    handlers.get("play")?.({ action: "play" });
    expect(onPlay).toHaveBeenCalledTimes(1);
    expect(mediaSession.playbackState).toBe("playing");

    handlers.get("stop")?.({ action: "stop" });
    expect(onPause).toHaveBeenCalledTimes(2);
    expect(mediaSession.playbackState).toBe("paused");

    cleanup();
    expect(handlers.get("pause")).toBeNull();
    expect(handlers.get("stop")).toBeNull();
    expect(handlers.get("play")).toBeNull();
  });

  it("clears metadata, playbackState, and handlers via clearRadioMediaSession", () => {
    const { mediaSession, handlers } = createFakeMediaSession();
    mediaSession.metadata = { title: "Active" };
    mediaSession.playbackState = "playing";
    bindRadioMediaSessionHandlers({ onPause: vi.fn(), onPlay: vi.fn() }, mediaSession);

    clearRadioMediaSession(mediaSession);

    expect(mediaSession.metadata).toBeNull();
    expect(mediaSession.playbackState).toBe("none");
    expect(handlers.get("pause")).toBeNull();
    expect(handlers.get("stop")).toBeNull();
    expect(handlers.get("play")).toBeNull();
  });

  it("gracefully handles missing mediaSession and throwing setActionHandler", () => {
    expect(() =>
      syncRadioMediaSessionState({
        mediaSession: null,
        metadata: { title: "A", artist: "B", album: "C" },
        muted: false,
      }),
    ).not.toThrow();

    const badSession: RadioMediaSessionLike = {
      metadata: null,
      playbackState: "none",
      setActionHandler: () => {
        throw new Error("unsupported action");
      },
    };
    const cleanup = bindRadioMediaSessionHandlers(
      { onPause: vi.fn(), onPlay: vi.fn() },
      badSession,
    );
    expect(() => cleanup()).not.toThrow();
    expect(() => clearRadioMediaSession(badSession)).not.toThrow();
  });
});

export interface RadioMediaSessionMetadataInput {
  title: string;
  artist: string;
  album: string;
}

export interface RadioMediaSessionLike {
  metadata: unknown;
  playbackState?: MediaSessionPlaybackState;
  setActionHandler?: (
    action: MediaSessionAction,
    handler: MediaSessionActionHandler | null,
  ) => void;
}

export interface RadioMediaSessionHandlers {
  /**
   * Called on system "pause". Returning a boolean updates playbackState
   * synchronously (`true` -> "paused", `false` -> "playing") so platforms
   * that dispatch "pause" as a toggle can both mute and unmute cleanly.
   */
  onPause: () => boolean | void;
  /** Called on system "stop". Defaults to `onPause` if omitted. */
  onStop?: () => void;
  /** Called on system "play" to unmute/resume playback. */
  onPlay: () => void;
}

export interface SyncRadioMediaSessionOptions {
  mediaSession?: RadioMediaSessionLike | null;
  metadata: RadioMediaSessionMetadataInput | null;
  muted: boolean;
  createMetadata?: (init: RadioMediaSessionMetadataInput) => unknown;
}

const HANDLED_ACTIONS: readonly MediaSessionAction[] = ["pause", "stop", "play"];
const lastMetadataKeyBySession = new WeakMap<object, string>();

function getDefaultMediaSession(): RadioMediaSessionLike | null {
  if (typeof navigator === "undefined" || !("mediaSession" in navigator)) {
    return null;
  }
  return (navigator.mediaSession as unknown as RadioMediaSessionLike) ?? null;
}

function defaultCreateMetadata(init: RadioMediaSessionMetadataInput): unknown {
  if (typeof MediaMetadata !== "function") {
    return null;
  }
  return new MediaMetadata(init);
}

/**
 * Updates MediaSession metadata and playbackState for the active FM radio.
 * Works across Web, desktop Tauri (Windows SMTC, macOS Now Playing, Linux MPRIS),
 * and Android WebView.
 */
export function syncRadioMediaSessionState({
  mediaSession = getDefaultMediaSession(),
  metadata,
  muted,
  createMetadata = defaultCreateMetadata,
}: SyncRadioMediaSessionOptions): void {
  if (!mediaSession) {
    return;
  }

  if (!metadata) {
    lastMetadataKeyBySession.delete(mediaSession);
    try {
      mediaSession.metadata = null;
    } catch {
      // Ignore metadata errors on older WebViews.
    }
    try {
      mediaSession.playbackState = "none";
    } catch {
      // Ignore playbackState errors on older WebViews.
    }
    return;
  }

  const metaKey = `${metadata.title}\0${metadata.artist}\0${metadata.album}`;
  if (lastMetadataKeyBySession.get(mediaSession) !== metaKey) {
    try {
      const nextMeta = createMetadata(metadata);
      if (nextMeta !== null) {
        mediaSession.metadata = nextMeta;
        lastMetadataKeyBySession.set(mediaSession, metaKey);
      }
    } catch {
      // Ignore MediaMetadata errors on older WebView/browser versions.
    }
  }

  try {
    mediaSession.playbackState = muted ? "paused" : "playing";
  } catch {
    // Ignore playbackState errors on older WebView/browser versions.
  }
}

/**
 * Registers system media player action handlers so clicking Pause/Stop in the
 * OS media controls mutes the currently playing radio, and clicking Play (or
 * toggling Pause again on platforms that keep dispatching "pause" for muted
 * streams) unmutes it.
 * Returns a cleanup function that clears all registered handlers.
 */
export function bindRadioMediaSessionHandlers(
  handlers: RadioMediaSessionHandlers,
  mediaSession: RadioMediaSessionLike | null | undefined = getDefaultMediaSession(),
): () => void {
  if (!mediaSession || typeof mediaSession.setActionHandler !== "function") {
    return () => {};
  }

  const setHandler = (
    action: MediaSessionAction,
    handler: MediaSessionActionHandler | null,
  ) => {
    try {
      mediaSession.setActionHandler?.(action, handler);
    } catch {
      // Ignore unsupported actions on older WebView/browser versions.
    }
  };

  const setPlaybackState = (state: MediaSessionPlaybackState) => {
    try {
      mediaSession.playbackState = state;
    } catch {
      // Ignore playbackState errors.
    }
  };

  const handlePause: MediaSessionActionHandler = () => {
    const nextMuted = handlers.onPause();
    setPlaybackState(nextMuted === false ? "playing" : "paused");
  };

  const handleStop: MediaSessionActionHandler = () => {
    setPlaybackState("paused");
    if (handlers.onStop) {
      handlers.onStop();
    } else {
      handlers.onPause();
    }
  };

  const handlePlay: MediaSessionActionHandler = () => {
    setPlaybackState("playing");
    handlers.onPlay();
  };

  setHandler("pause", handlePause);
  setHandler("stop", handleStop);
  setHandler("play", handlePlay);

  return () => {
    for (const action of HANDLED_ACTIONS) {
      setHandler(action, null);
    }
  };
}

export function clearRadioMediaSession(
  mediaSession: RadioMediaSessionLike | null | undefined = getDefaultMediaSession(),
): void {
  if (!mediaSession) {
    return;
  }
  lastMetadataKeyBySession.delete(mediaSession);
  try {
    mediaSession.metadata = null;
  } catch {
    // Ignore metadata errors.
  }
  try {
    mediaSession.playbackState = "none";
  } catch {
    // Ignore playbackState errors.
  }
  if (typeof mediaSession.setActionHandler === "function") {
    for (const action of HANDLED_ACTIONS) {
      try {
        mediaSession.setActionHandler(action, null);
      } catch {
        // Ignore unsupported actions.
      }
    }
  }
}

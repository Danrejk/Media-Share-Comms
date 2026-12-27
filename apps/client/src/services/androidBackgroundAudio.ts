import { resolveAuthenticatedMediaUrl } from "../utils/mediaLimits";
import { androidBridge } from "./androidBridge";

const BACKGROUND_AUDIO_SAFETY_TIMEOUT_MS = 120_000;
let bgTrackCounter = 0;

export function playBackgroundVoiceNote(params: {
  serverBaseUrl: string;
  mediaUrl: string;
  token: string;
  volume: number;
  muted: boolean;
}): void {
  if (params.muted || typeof document === "undefined") {
    return;
  }
  const url = resolveAuthenticatedMediaUrl(
    params.serverBaseUrl,
    params.mediaUrl,
    params.token,
  );
  if (!url) {
    return;
  }
  const clampedVolume = Math.max(0, Math.min(1, params.volume));
  if (androidBridge.hasNotificationAudio()) {
    bgTrackCounter += 1;
    const trackId = `bg_voice_${bgTrackCounter}`;
    void androidBridge.playNotificationTrack({
      trackId,
      url,
      volume: clampedVolume,
      muted: params.muted,
      startMs: 0,
    });
    setTimeout(() => {
      void androidBridge.stopNotificationTrack(trackId);
    }, BACKGROUND_AUDIO_SAFETY_TIMEOUT_MS);
    return;
  }
  const audioEl = document.createElement("audio");
  audioEl.src = url;
  audioEl.volume = clampedVolume;
  audioEl.autoplay = true;
  audioEl.style.display = "none";

  let cleanedUp = false;
  let safetyTimer: ReturnType<typeof setTimeout> | null = null;

  const cleanup = () => {
    if (cleanedUp) {
      return;
    }
    cleanedUp = true;
    if (safetyTimer !== null) {
      clearTimeout(safetyTimer);
      safetyTimer = null;
    }
    audioEl.onended = null;
    audioEl.onerror = null;
    audioEl.pause();
    audioEl.removeAttribute("src");
    audioEl.load();
    audioEl.remove();
  };

  safetyTimer = setTimeout(cleanup, BACKGROUND_AUDIO_SAFETY_TIMEOUT_MS);
  audioEl.onended = cleanup;
  audioEl.onerror = cleanup;
  document.body.appendChild(audioEl);
  void audioEl.play().catch(cleanup);
}

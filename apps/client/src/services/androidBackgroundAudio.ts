import { resolveAuthenticatedMediaUrl } from "../utils/mediaLimits";

const BACKGROUND_AUDIO_SAFETY_TIMEOUT_MS = 120_000;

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
  const audioEl = document.createElement("audio");
  audioEl.src = url;
  audioEl.volume = Math.max(0, Math.min(1, params.volume));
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

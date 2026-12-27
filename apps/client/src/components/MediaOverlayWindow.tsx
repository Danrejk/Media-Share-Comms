import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { MouseEvent as ReactMouseEvent, PointerEvent as ReactPointerEvent } from "react";
import type { PlaybackPayload, VoteSkipState } from "@media-share/shared";
import { nativeBridge } from "../services/nativeBridge";
import type { OverlayCommandEvent } from "../services/nativeBridge";
import { isAndroidOverlayWebview } from "../services/platform";
import { soundEffects } from "../services/soundEffects";
import {
  loadAudioSettings,
  loadAudioTone,
  loadAuthToken,
  loadPersonalMaxVideoDurationSec,
  loadServerUrl,
  loadSfxVolume,
  loadVideoVolume,
} from "../services/storage";
import {
  formatCountdownMs,
  resolveAuthenticatedMediaUrl,
} from "../utils/mediaLimits";
import { LiveMsePlayer } from "../utils/liveStreamPlayer";
import { LIVE_FRAME_MIME, LiveFramePlayer } from "../utils/liveFrameStream";
import {
  computeDriftCorrection,
  computeTargetPositionMs,
} from "../utils/playbackSync";
import {
  attachRadioFilterToMediaElement,
  type AttachedMediaElementRadioFilter,
} from "../utils/radioAudioFilter";
import { buildSliceClipPath, useHoloGlitch } from "../utils/holoGlitch";
import "../styles/hud-overlays.css";

type OverlayPhase = "idle" | "prepared" | "playing";
type SyncLockState = "none" | "syncing" | "locking";

interface ActiveOverlayClip {
  payload: PlaybackPayload;
  resolvedUrl: string;
  clockOffsetMs: number;
  isLive?: boolean;
  liveMimeType?: string;
  forceMuted?: boolean;
  initialOffsetMs?: number;
  displaySource?: DisplayMediaSource;
  displayEffectiveDurationMs?: number;
}

export interface DisplayMediaSource {
  src: string | undefined;
  preload: "none" | "metadata" | "auto";
  shouldSkipLoad: boolean;
}

interface OverlayAudioState {
  volume: number;
  muted: boolean;
  videoVolume: number;
  tone: number;
  personalMaxVideoDurationSec: number | null;
}

function clampUnit(value: number | undefined, fallback: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return fallback;
  }
  return Math.max(0, Math.min(1, value));
}

export function getEffectiveClipDurationMs(
  clip: ActiveOverlayClip | null,
  personalMaxVideoDurationSec: number | null,
): number {
  if (!clip) {
    return 0;
  }
  const baseMs = clip.payload.durationMs;
  const isLocalPreview = clip.payload.queueEntryId.startsWith("preview:");
  if (
    personalMaxVideoDurationSec === null ||
    isLocalPreview ||
    clip.isLive ||
    clip.payload.mediaType !== "video"
  ) {
    return baseMs;
  }
  return Math.min(baseMs, personalMaxVideoDurationSec * 1000);
}

export function getEffectiveMediaAudio(
  audioState: OverlayAudioState,
  clip: ActiveOverlayClip | null,
  autoplayBlocked: boolean,
  localMutedEntryId: string | null,
  isMiniMode: boolean,
): { volume: number; muted: boolean } {
  const clipMuted = Boolean(
    clip && localMutedEntryId === clip.payload.queueEntryId,
  );
  return {
    volume: clampUnit(audioState.volume * audioState.videoVolume, 0),
    muted:
      Boolean(clip?.forceMuted) ||
      clipMuted ||
      isMiniMode ||
      audioState.muted ||
      autoplayBlocked,
  };
}

export function resolveDisplayMediaSource(params: {
  resolvedUrl: string;
  mediaType: PlaybackPayload["mediaType"];
  isLive?: boolean;
  targetOffsetMs: number;
  effectiveDurationMs: number;
  fullDurationMs: number;
}): DisplayMediaSource {
  if (params.isLive) {
    return { src: undefined, preload: "none", shouldSkipLoad: false };
  }
  if (
    params.effectiveDurationMs <= 0 ||
    params.targetOffsetMs >= params.effectiveDurationMs
  ) {
    return { src: undefined, preload: "none", shouldSkipLoad: true };
  }
  if (params.mediaType !== "video") {
    return { src: params.resolvedUrl, preload: "auto", shouldSkipLoad: false };
  }

  const startSec =
    params.targetOffsetMs > 500
      ? Number((params.targetOffsetMs / 1000).toFixed(2))
      : 0;
  const isCapped = params.effectiveDurationMs < params.fullDurationMs;
  const endSec = Number((params.effectiveDurationMs / 1000).toFixed(2));
  const hashIdx = params.resolvedUrl.indexOf("#");
  const baseUrl =
    hashIdx >= 0 ? params.resolvedUrl.slice(0, hashIdx) : params.resolvedUrl;
  const src =
    startSec > 0 || isCapped
      ? `${baseUrl}#t=${startSec}${isCapped ? `,${endSec}` : ""}`
      : baseUrl;
  const preload =
    startSec > 0 || isCapped || params.effectiveDurationMs > 45_000
      ? "metadata"
      : "auto";
  return { src, preload, shouldSkipLoad: false };
}

const HOLOGRAM_EXIT_ANIM_MS = 220;

const LIVE_URL_PREFIX = "live://";

function parseLiveUrl(rawMediaUrl: string): { mimeType: string; forceMuted: boolean } | null {
  if (!rawMediaUrl.startsWith(LIVE_URL_PREFIX)) {
    return null;
  }
  const rest = rawMediaUrl.slice(LIVE_URL_PREFIX.length);
  const queryIdx = rest.indexOf("?");
  const encodedMime = queryIdx >= 0 ? rest.slice(0, queryIdx) : rest;
  const query = queryIdx >= 0 ? rest.slice(queryIdx + 1) : "";
  const forceMuted = new URLSearchParams(query).get("muted") === "1";
  try {
    const decoded = decodeURIComponent(encodedMime);
    return { mimeType: decoded || "video/webm;codecs=vp8,opus", forceMuted };
  } catch {
    return { mimeType: "video/webm;codecs=vp8,opus", forceMuted };
  }
}

const DRIFT_LOOP_INTERVAL_MS = 250;
const COUNTDOWN_TICK_MS = 100;
const SYNC_LOCK_TRANSITION_MS = 160;

function ensureAbsoluteMediaUrl(rawMediaUrl: string): string {
  if (/^https?:\/\//i.test(rawMediaUrl.trim())) {
    return rawMediaUrl.trim();
  }
  const serverUrl = loadServerUrl();
  const token = loadAuthToken() ?? "";
  return resolveAuthenticatedMediaUrl(serverUrl, rawMediaUrl, token);
}

export function isAutoplayNotAllowedError(err: unknown): boolean {
  if (err instanceof DOMException) {
    return err.name === "NotAllowedError";
  }
  if (typeof err === "object" && err !== null && "name" in err) {
    return (err as { name?: unknown }).name === "NotAllowedError";
  }
  return false;
}

/**
 * Dedicated floating non-closable Tactical Phosphor HUD overlay player (`?window=overlay`).
 * Supports concurrent lazily-created overlay windows (`overlay_s0_1`, `overlay_s1_2`, ...).
 * Has NO close (`X`) button; top drag bar supports moving via `data-tauri-drag-region`.
 */
export function isHologramVideoClip(
  clip:
    | {
        isLive?: boolean;
        payload: Pick<PlaybackPayload, "mediaType" | "mediaSource">;
      }
    | null
    | undefined,
): boolean {
  return (
    clip?.payload.mediaType === "video" &&
    (Boolean(clip.isLive) || clip.payload.mediaSource === "recording")
  );
}

export function MediaOverlayWindow() {
  const [phase, setPhase] = useState<OverlayPhase>("idle");
  const [activeClip, setActiveClip] = useState<ActiveOverlayClip | null>(null);
  const [remainingMs, setRemainingMs] = useState<number>(0);
  const [waitingToStartMs, setWaitingToStartMs] = useState<number>(0);
  const [audio, setAudio] = useState<OverlayAudioState>(() => ({
    ...loadAudioSettings(),
    videoVolume: loadVideoVolume(),
    tone: loadAudioTone(),
    personalMaxVideoDurationSec: loadPersonalMaxVideoDurationSec(),
  }));
  const [localMutedEntryId, setLocalMutedEntryId] = useState<string | null>(null);
  const [isMiniMode, setIsMiniMode] = useState<boolean>(false);
  const [isExiting, setIsExiting] = useState<boolean>(false);
  const [activeVoteSkip, setActiveVoteSkip] = useState<VoteSkipState | null>(null);
  const [localVotedEntryId, setLocalVotedEntryId] = useState<string | null>(null);
  const [autoplayBlocked, setAutoplayBlocked] = useState(false);
  const [audioFocusYielded, setAudioFocusYielded] = useState(false);
  const [playbackNotice, setPlaybackNotice] = useState<string | null>(null);
  const [syncLockState, setSyncLockState] = useState<SyncLockState>("none");
  const [liveElapsedMs, setLiveElapsedMs] = useState<number>(0);
  const [commandListenerReady, setCommandListenerReady] = useState<boolean>(false);
  const [layerShellDrag, setLayerShellDrag] = useState<boolean>(() =>
    isAndroidOverlayWebview(),
  );
  const isAndroidOverlay = isAndroidOverlayWebview();

  const videoRef = useRef<HTMLVideoElement | null>(null);
  const liveFrameCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const glitchCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const livePlayerRef = useRef<LiveMsePlayer | LiveFramePlayer | null>(null);
  const radioFilterRef = useRef<AttachedMediaElementRadioFilter | null>(null);
  const [corsFallbackEntryId, setCorsFallbackEntryId] = useState<string | null>(
    null,
  );
  const audioRef = useRef<OverlayAudioState>(audio);
  const localMutedEntryIdRef = useRef<string | null>(localMutedEntryId);
  localMutedEntryIdRef.current = localMutedEntryId;
  const isMiniModeRef = useRef<boolean>(isMiniMode);
  isMiniModeRef.current = isMiniMode;
  const isExitingRef = useRef<boolean>(false);
  const exitTimerRef = useRef<number | null>(null);
  const lastTapRef = useRef<{ time: number; x: number; y: number } | null>(null);
  const lastTouchToggleMsRef = useRef<number>(0);
  const longPressTimerRef = useRef<number | null>(null);
  const touchStartPosRef = useRef<{ x: number; y: number } | null>(null);
  const lastLongPressMsRef = useRef<number>(0);
  const lastPlayRetryMsRef = useRef<number>(0);
  const lastExtraHeightRef = useRef<number>(0);
  const autoplayBlockedRef = useRef(false);
  const audioFocusYieldedRef = useRef(false);
  const clipRef = useRef<ActiveOverlayClip | null>(null);
  const startedEntryIdRef = useRef<string | null>(null);
  const presentedEntryIdRef = useRef<string | null>(null);
  const lastReportedAspectRef = useRef<string | null>(null);
  const lastDisplayedRemainingSecRef = useRef<string>("");
  const lastLiveElapsedSecRef = useRef<number>(-1);
  const rafIdRef = useRef<number | null>(null);
  const startTimerRef = useRef<number | null>(null);
  const driftIntervalRef = useRef<number | null>(null);
  const countdownIntervalRef = useRef<number | null>(null);
  const lockTimerRef = useRef<number | null>(null);
  const preLockTimerRef = useRef<number | null>(null);

  function updateRemainingMsIfChanged(nextMs: number, force = false) {
    const safeMs = Math.max(0, nextMs);
    const label = formatCountdownMs(safeMs);
    if (!force && safeMs !== 0 && lastDisplayedRemainingSecRef.current === label) {
      return;
    }
    lastDisplayedRemainingSecRef.current = label;
    setRemainingMs(safeMs);
  }

  function updateLiveElapsedMsIfChanged(nextMs: number, force = false) {
    const safeMs = Math.max(0, nextMs);
    const sec = Math.floor(safeMs / 1000);
    if (!force && lastLiveElapsedSecRef.current === sec) {
      return;
    }
    lastLiveElapsedSecRef.current = sec;
    setLiveElapsedMs(safeMs);
  }
  const syncLockStateRef = useRef<SyncLockState>("none");
  const activeRunIdRef = useRef(0);
  const dragStateRef = useRef<{
    pointerId: number;
    lastX: number;
    lastY: number;
    pendingX: number;
    pendingY: number;
    rafId: number | null;
  } | null>(null);

  function updateSyncLockState(next: SyncLockState) {
    syncLockStateRef.current = next;
    setSyncLockState(next);
  }

  function clearSyncLockTimers() {
    if (lockTimerRef.current !== null) {
      window.clearTimeout(lockTimerRef.current);
      lockTimerRef.current = null;
    }
    if (preLockTimerRef.current !== null) {
      window.clearTimeout(preLockTimerRef.current);
      preLockTimerRef.current = null;
    }
  }

  function triggerSyncLockRelease(runId: number) {
    if (activeRunIdRef.current !== runId) {
      return;
    }
    clearSyncLockTimers();
    updateSyncLockState("locking");
    lockTimerRef.current = window.setTimeout(() => {
      lockTimerRef.current = null;
      if (activeRunIdRef.current === runId) {
        updateSyncLockState("none");
      }
    }, SYNC_LOCK_TRANSITION_MS);
  }

  function notifyAspectRatio(width: number, height: number) {
    const currentClip = clipRef.current;
    if (!currentClip) {
      return;
    }
    const safeW = Math.round(width);
    const safeH = Math.round(height);
    if (
      !Number.isFinite(safeW) ||
      !Number.isFinite(safeH) ||
      safeW <= 0 ||
      safeH <= 0
    ) {
      return;
    }
    const key = `${currentClip.payload.queueEntryId}:${safeW}x${safeH}`;
    if (lastReportedAspectRef.current === key) {
      return;
    }
    lastReportedAspectRef.current = key;
    void nativeBridge.resizeOverlayForAspect(safeW, safeH);
  }

  function clearPlaybackTimers() {
    if (rafIdRef.current !== null) {
      window.cancelAnimationFrame(rafIdRef.current);
      rafIdRef.current = null;
    }
    if (startTimerRef.current !== null) {
      window.clearTimeout(startTimerRef.current);
      startTimerRef.current = null;
    }
    if (driftIntervalRef.current !== null) {
      window.clearInterval(driftIntervalRef.current);
      driftIntervalRef.current = null;
    }
    if (countdownIntervalRef.current !== null) {
      window.clearInterval(countdownIntervalRef.current);
      countdownIntervalRef.current = null;
    }
    clearSyncLockTimers();
  }

  function scheduleAnimationFrame(callback: () => void) {
    if (rafIdRef.current !== null) {
      window.cancelAnimationFrame(rafIdRef.current);
    }
    rafIdRef.current = window.requestAnimationFrame(() => {
      rafIdRef.current = null;
      callback();
    });
  }

  function applyAudioToVideo(volume: number, muted: boolean) {
    const video = videoRef.current;
    if (!video) {
      return;
    }
    if (
      isAndroidOverlay &&
      clipRef.current &&
      !clipRef.current.isLive &&
      clipRef.current.payload.mediaType === "video"
    ) {
      radioFilterRef.current?.setVolume(0, true);
      video.muted = true;
      return;
    }
    if (audioFocusYieldedRef.current) {
      radioFilterRef.current?.setVolume(0, true);
      video.muted = true;
      return;
    }
    const clampedVol = Math.max(0, Math.min(1, volume));
    if (radioFilterRef.current) {
      radioFilterRef.current.setVolume(clampedVol, muted);
      video.volume = 1;
      video.muted = false;
      return;
    }
    video.volume = clampedVol;
    video.muted = muted;
  }

  function yieldAudioFocusAndResume(video: HTMLVideoElement) {
    audioFocusYieldedRef.current = true;
    setAudioFocusYielded(true);
    radioFilterRef.current?.setVolume(0, true);
    video.muted = true;
    void video.play().catch(() => undefined);
  }

  function releaseVideoElement() {
    radioFilterRef.current?.dispose();
    radioFilterRef.current = null;
    if (glitchCanvasRef.current) {
      glitchCanvasRef.current.width = 0;
      glitchCanvasRef.current.height = 0;
    }
    if (liveFrameCanvasRef.current) {
      liveFrameCanvasRef.current.width = 0;
      liveFrameCanvasRef.current.height = 0;
    }
    const video = videoRef.current;
    if (!video) {
      return;
    }
    video.pause();
    video.playbackRate = 1;
    video.removeAttribute("src");
    video.load();
  }

  function clearExitAnimation() {
    if (exitTimerRef.current !== null) {
      window.clearTimeout(exitTimerRef.current);
      exitTimerRef.current = null;
    }
    if (isExitingRef.current) {
      isExitingRef.current = false;
      setIsExiting(false);
    }
  }

  function closeWithHologramExit(playSound: boolean, hideWindow = true) {
    if (isExitingRef.current) {
      return;
    }
    if (!clipRef.current) {
      stopAndReset(hideWindow);
      return;
    }
    isExitingRef.current = true;
    setIsExiting(true);
    clearPlaybackTimers();
    const video = videoRef.current;
    if (video) {
      video.pause();
      video.muted = true;
    }
    if (livePlayerRef.current) {
      livePlayerRef.current.setAudio(0, true);
    }
    if (playSound) {
      soundEffects.setSfxVolume(loadSfxVolume());
      soundEffects.playHologramOut();
    }
    exitTimerRef.current = window.setTimeout(() => {
      exitTimerRef.current = null;
      stopAndReset(hideWindow);
    }, HOLOGRAM_EXIT_ANIM_MS);
  }

  function stopAndReset(hideWindow: boolean) {
    const endedEntryId = clipRef.current?.payload.queueEntryId;
    clearExitAnimation();
    activeRunIdRef.current += 1;
    clearPlaybackTimers();
    if (livePlayerRef.current) {
      livePlayerRef.current.destroy();
      livePlayerRef.current = null;
    }
    releaseVideoElement();
    clipRef.current = null;
    startedEntryIdRef.current = null;
    presentedEntryIdRef.current = null;
    lastReportedAspectRef.current = null;
    lastPlayRetryMsRef.current = 0;
    if (longPressTimerRef.current !== null) {
      window.clearTimeout(longPressTimerRef.current);
      longPressTimerRef.current = null;
    }
    touchStartPosRef.current = null;
    autoplayBlockedRef.current = false;
    audioFocusYieldedRef.current = false;
    if (isMiniModeRef.current) {
      isMiniModeRef.current = false;
      setIsMiniMode(false);
      void nativeBridge.setOverlayMiniMode(false);
    }
    if (lastExtraHeightRef.current !== 0) {
      lastExtraHeightRef.current = 0;
      void nativeBridge.setOverlayExtraHeight(0);
    }
    localMutedEntryIdRef.current = null;
    setLocalMutedEntryId(null);
    setActiveVoteSkip(null);
    setLocalVotedEntryId(null);
    setActiveClip(null);
    setPhase("idle");
    updateRemainingMsIfChanged(0, true);
    updateLiveElapsedMsIfChanged(0, true);
    setWaitingToStartMs(0);
    setAutoplayBlocked(false);
    setAudioFocusYielded(false);
    setPlaybackNotice(null);
    updateSyncLockState("none");

    if (hideWindow) {
      void nativeBridge.hideOverlay(endedEntryId);
    }
  }

  function handleUnlockAudio() {
    const video = videoRef.current;
    autoplayBlockedRef.current = false;
    lastPlayRetryMsRef.current = 0;
    setAutoplayBlocked(false);
    setPlaybackNotice(null);
    updateSyncLockState("none");

    if (!video) {
      return;
    }
    const effectiveAudio = getEffectiveMediaAudio(
      audioRef.current,
      clipRef.current,
      false,
      localMutedEntryIdRef.current,
      isMiniModeRef.current,
    );
    applyAudioToVideo(effectiveAudio.volume, effectiveAudio.muted);
    void video.play().catch((err: unknown) => {
      if (isAutoplayNotAllowedError(err)) {
        autoplayBlockedRef.current = true;
        setAutoplayBlocked(true);
      }
    });
  }

  function startMediaPlaybackNow(clip: ActiveOverlayClip, runId: number) {
    if (activeRunIdRef.current !== runId) {
      return;
    }
    setWaitingToStartMs(0);
    setPhase("playing");
    if (syncLockStateRef.current === "syncing") {
      triggerSyncLockRelease(runId);
    }
    autoplayBlockedRef.current = false;
    lastPlayRetryMsRef.current = 0;
    setAutoplayBlocked(false);

    const { payload, clockOffsetMs } = clip;
    const elapsedNowMs = computeTargetPositionMs(
      payload.startAtMs,
      clockOffsetMs,
      Date.now(),
    );
    const effectiveDurationMs = getEffectiveClipDurationMs(
      clip,
      audioRef.current.personalMaxVideoDurationSec,
    );

    if (elapsedNowMs >= effectiveDurationMs) {
      const isPreviewClip = payload.queueEntryId.startsWith("preview:");
      closeWithHologramExit(isPreviewClip);
      return;
    }

    const startRemaining = Math.max(
      0,
      effectiveDurationMs - Math.max(0, elapsedNowMs),
    );
    updateRemainingMsIfChanged(startRemaining, true);

    if (payload.mediaType === "video") {
      const beginVideo = () => {
        if (activeRunIdRef.current !== runId) {
          return;
        }
        const video = videoRef.current;
        if (!video) {
          return;
        }
        if (video.videoWidth > 0 && video.videoHeight > 0) {
          notifyAspectRatio(video.videoWidth, video.videoHeight);
        }
        const targetNowMs = Math.max(
          0,
          computeTargetPositionMs(payload.startAtMs, clockOffsetMs, Date.now()),
        );
        const targetSec = targetNowMs / 1000;
        if (Number.isFinite(targetSec) && targetSec > 0.05) {
          try {
            video.currentTime = targetSec;
          } catch {
            // Seek will be applied by the drift correction loop once metadata loads.
          }
        }

        // Apply volume & muted strictly BEFORE calling play().
        video.playbackRate = 1;
        const effectiveAudio = getEffectiveMediaAudio(
          audioRef.current,
          clipRef.current,
          autoplayBlockedRef.current,
          localMutedEntryIdRef.current,
          isMiniModeRef.current,
        );
        applyAudioToVideo(effectiveAudio.volume, effectiveAudio.muted);

        void video.play().catch((err: unknown) => {
          if (activeRunIdRef.current !== runId) {
            return;
          }
          const currentVideo = videoRef.current;
          if (!currentVideo) {
            return;
          }
          if (isAutoplayNotAllowedError(err)) {
            // Keep clip synchronized muted and present an explicit clickable unmute CTA.
            autoplayBlockedRef.current = true;
            setAutoplayBlocked(true);
            currentVideo.muted = true;
            void currentVideo.play().catch(() => {
              // Ignore if element was unmounted or browser blocked muted play as well.
            });
            return;
          }
          if (err instanceof DOMException && err.name === "AbortError") {
            // Fast src reload aborted this play(); onCanPlay / drift loop will resume cleanly.
            return;
          }
          setPlaybackNotice("Nie udało się uruchomić wideo");
        });
      };

      // Give React one animation frame if the <video> element just mounted.
      scheduleAnimationFrame(beginVideo);

      driftIntervalRef.current = window.setInterval(() => {
        if (activeRunIdRef.current !== runId) {
          return;
        }
        const expectedMs = computeTargetPositionMs(
          payload.startAtMs,
          clockOffsetMs,
          Date.now(),
        );
        const capDurationMs = getEffectiveClipDurationMs(
          clipRef.current,
          audioRef.current.personalMaxVideoDurationSec,
        );
        const rem = Math.max(0, capDurationMs - Math.max(0, expectedMs));
        updateRemainingMsIfChanged(rem);

        const isPersonalCapped =
          audioRef.current.personalMaxVideoDurationSec !== null &&
          capDurationMs < payload.durationMs;
        if (expectedMs >= capDurationMs + (isPersonalCapped ? 0 : 250)) {
          const isPreviewClip = payload.queueEntryId.startsWith("preview:");
          closeWithHologramExit(isPreviewClip);
          return;
        }

        const video = videoRef.current;
        if (!video || video.readyState < 2 || video.seeking || expectedMs < 0) {
          return;
        }
        if (
          video.paused &&
          !video.ended &&
          !autoplayBlockedRef.current &&
          !isExitingRef.current
        ) {
          if (isAndroidOverlay) {
            if (!clipRef.current?.isLive) {
              video.muted = true;
              void video.play().catch(() => undefined);
            } else {
              yieldAudioFocusAndResume(video);
            }
          } else if (Date.now() - lastPlayRetryMsRef.current >= 300) {
            lastPlayRetryMsRef.current = Date.now();
            const effectiveAudio = getEffectiveMediaAudio(
              audioRef.current,
              clipRef.current,
              autoplayBlockedRef.current,
              localMutedEntryIdRef.current,
              isMiniModeRef.current,
            );
            applyAudioToVideo(effectiveAudio.volume, effectiveAudio.muted);
            void video.play().catch((err: unknown) => {
              if (activeRunIdRef.current !== runId) {
                return;
              }
              if (isAutoplayNotAllowedError(err)) {
                autoplayBlockedRef.current = true;
                setAutoplayBlocked(true);
              }
            });
          }
          return;
        }

        const currentMs = video.currentTime * 1000;
        const correction = computeDriftCorrection(currentMs, expectedMs);

        if (correction.action === "seek") {
          try {
            video.currentTime = correction.targetSec;
          } catch {
            // Ignore transient seek errors while buffering.
          }
          video.playbackRate = 1;
        } else if (correction.action === "rate") {
          video.playbackRate = correction.playbackRate;
        } else if (video.playbackRate !== 1) {
          video.playbackRate = 1;
        }
      }, DRIFT_LOOP_INTERVAL_MS);
      return;
    }

    // Image / GIF countdown loop
    countdownIntervalRef.current = window.setInterval(() => {
      if (activeRunIdRef.current !== runId) {
        return;
      }
      const elapsedMs = computeTargetPositionMs(
        payload.startAtMs,
        clockOffsetMs,
        Date.now(),
      );
      const rem = Math.max(0, payload.durationMs - Math.max(0, elapsedMs));
      updateRemainingMsIfChanged(rem);

      if (elapsedMs >= payload.durationMs) {
        const isPreviewClip = payload.queueEntryId.startsWith("preview:");
        closeWithHologramExit(isPreviewClip);
      }
    }, COUNTDOWN_TICK_MS);
  }

  // Signal `main` on the exact paint frame the hologram frame mounts so
  // `hologram-in.mp3` fires in lockstep with the `hud-visor-snap` animation.
  useLayoutEffect(() => {
    const entryId = activeClip?.payload.queueEntryId ?? null;
    if (!entryId || !commandListenerReady || presentedEntryIdRef.current === entryId) {
      return;
    }
    presentedEntryIdRef.current = entryId;
    void nativeBridge.notifyOverlayPresented(entryId);
  }, [activeClip?.payload.queueEntryId, commandListenerReady]);

  useEffect(() => {
    let disposed = false;
    let receivedStopEvent = false;

    const handleCommand = (
      command: OverlayCommandEvent,
      fromInitHydration = false,
    ) => {
      if (!fromInitHydration && command.type === "stop") {
        receivedStopEvent = true;
      }

      switch (command.type) {
        case "set_audio": {
          const prevAudio = audioRef.current;
          const nextAudio: OverlayAudioState = {
            volume: clampUnit(command.volume, prevAudio.volume),
            muted: command.muted,
            videoVolume: clampUnit(
              command.videoVolume,
              prevAudio.videoVolume,
            ),
            tone: clampUnit(command.tone, prevAudio.tone),
            personalMaxVideoDurationSec:
              command.personalMaxVideoDurationSec !== undefined
                ? command.personalMaxVideoDurationSec
                : prevAudio.personalMaxVideoDurationSec,
          };
          audioRef.current = nextAudio;
          setAudio(nextAudio);
          setPlaybackNotice(null);
          const capChanged =
            nextAudio.personalMaxVideoDurationSec !==
            prevAudio.personalMaxVideoDurationSec;
          if (capChanged && clipRef.current && !clipRef.current.isLive) {
            const currentClip = clipRef.current;
            const nextCapMs = getEffectiveClipDurationMs(
              currentClip,
              nextAudio.personalMaxVideoDurationSec,
            );
            const isStarted =
              startedEntryIdRef.current === currentClip.payload.queueEntryId;
            const elapsedMs = isStarted
              ? computeTargetPositionMs(
                  currentClip.payload.startAtMs,
                  currentClip.clockOffsetMs,
                  Date.now(),
                )
              : 0;
            if (isStarted && elapsedMs >= nextCapMs) {
              const isPreviewClip = currentClip.payload.queueEntryId.startsWith("preview:");
              closeWithHologramExit(isPreviewClip);
              break;
            }
            updateRemainingMsIfChanged(Math.max(0, nextCapMs - Math.max(0, elapsedMs)));
          }
          const effectiveAudio = getEffectiveMediaAudio(
            nextAudio,
            clipRef.current,
            autoplayBlockedRef.current,
            localMutedEntryIdRef.current,
            isMiniModeRef.current,
          );
          applyAudioToVideo(effectiveAudio.volume, effectiveAudio.muted);
          if (livePlayerRef.current) {
            livePlayerRef.current.setAudio(
              effectiveAudio.volume,
              effectiveAudio.muted,
            );
          }
          break;
        }

        case "vote_skip_state": {
          setActiveVoteSkip(command.voteSkip);
          break;
        }

        case "prepare": {
          clearExitAnimation();
          if (
            clipRef.current?.payload.queueEntryId === command.payload.queueEntryId
          ) {
            break;
          }
          activeRunIdRef.current += 1;
          const runId = activeRunIdRef.current;
          clearPlaybackTimers();
          if (livePlayerRef.current) {
            livePlayerRef.current.destroy();
            livePlayerRef.current = null;
          }
          startedEntryIdRef.current = null;
          autoplayBlockedRef.current = false;
          audioFocusYieldedRef.current = false;
          if (isMiniModeRef.current) {
            isMiniModeRef.current = false;
            setIsMiniMode(false);
            void nativeBridge.setOverlayMiniMode(false);
          }
          localMutedEntryIdRef.current = null;
          setLocalMutedEntryId(null);
          setLocalVotedEntryId(null);
          setActiveVoteSkip((prev) =>
            prev?.queueEntryId === command.payload.queueEntryId ? prev : null,
          );
          setAutoplayBlocked(false);
          setAudioFocusYielded(false);

          const liveInfo = parseLiveUrl(command.payload.mediaUrl);
          if (liveInfo) {
            const liveClip: ActiveOverlayClip = {
              payload: command.payload,
              resolvedUrl: "",
              clockOffsetMs: 0,
              isLive: true,
              liveMimeType: liveInfo.mimeType,
              forceMuted: liveInfo.forceMuted,
              displaySource: resolveDisplayMediaSource({
                resolvedUrl: "",
                mediaType: command.payload.mediaType,
                isLive: true,
                targetOffsetMs: 0,
                effectiveDurationMs: command.payload.durationMs,
                fullDurationMs: command.payload.durationMs,
              }),
            };
            clipRef.current = liveClip;
            startedEntryIdRef.current = command.payload.queueEntryId;
            setActiveClip(liveClip);
            setPhase("playing");
            updateLiveElapsedMsIfChanged(0, true);
            setWaitingToStartMs(0);
            setPlaybackNotice(null);
            updateSyncLockState("none");

            const useFrameTransport = liveInfo.mimeType === LIVE_FRAME_MIME;
            const player = useFrameTransport
              ? new LiveFramePlayer({
                  onError: (msg) => setPlaybackNotice(msg),
                  onDimensions: (width, height) =>
                    notifyAspectRatio(width, height),
                })
              : new LiveMsePlayer(liveInfo.mimeType, {
                  onError: (msg) => setPlaybackNotice(msg),
                  onAutoplayBlocked: () => {
                    autoplayBlockedRef.current = true;
                    setAutoplayBlocked(true);
                    const video = videoRef.current;
                    if (video) {
                      video.muted = true;
                      void video.play().catch(() => {});
                    }
                  },
                });
            livePlayerRef.current = player;

            const startedAt = Date.now();
            countdownIntervalRef.current = window.setInterval(() => {
              if (activeRunIdRef.current !== runId) {
                return;
              }
              updateLiveElapsedMsIfChanged(Math.max(0, Date.now() - startedAt));
            }, 250);

            scheduleAnimationFrame(() => {
              if (activeRunIdRef.current !== runId || livePlayerRef.current !== player) {
                return;
              }
              const effectiveAudio = getEffectiveMediaAudio(
                audioRef.current,
                liveClip,
                autoplayBlockedRef.current,
                localMutedEntryIdRef.current,
                isMiniModeRef.current,
              );
              const initialAudio = liveInfo.forceMuted
                ? { volume: 0, muted: true }
                : effectiveAudio;
              if (player instanceof LiveFramePlayer) {
                const canvas = liveFrameCanvasRef.current;
                if (canvas) {
                  player.attach(canvas, initialAudio);
                }
                return;
              }
              const video = videoRef.current;
              if (video) {
                player.attach(video, initialAudio);
              }
            });
            break;
          }

          const resolvedUrl = ensureAbsoluteMediaUrl(command.payload.mediaUrl);
          const prepareTargetOffsetMs =
            typeof command.payload.serverTimeMs === "number" &&
            Number.isFinite(command.payload.serverTimeMs)
              ? Math.max(0, command.payload.serverTimeMs - command.payload.startAtMs)
              : 0;
          const nextClipBase: ActiveOverlayClip = {
            payload: command.payload,
            resolvedUrl,
            clockOffsetMs: 0,
            initialOffsetMs: prepareTargetOffsetMs,
          };
          const effectivePrepareDurationMs = getEffectiveClipDurationMs(
            nextClipBase,
            audioRef.current.personalMaxVideoDurationSec,
          );
          const prepareDisplaySource = resolveDisplayMediaSource({
            resolvedUrl,
            mediaType: command.payload.mediaType,
            isLive: false,
            targetOffsetMs: prepareTargetOffsetMs,
            effectiveDurationMs: effectivePrepareDurationMs,
            fullDurationMs: command.payload.durationMs,
          });
          if (prepareDisplaySource.shouldSkipLoad) {
            stopAndReset(true);
            return;
          }
          const nextClip: ActiveOverlayClip = {
            ...nextClipBase,
            displaySource: prepareDisplaySource,
            displayEffectiveDurationMs: effectivePrepareDurationMs,
          };
          clipRef.current = nextClip;
          setActiveClip(nextClip);
          setPhase("prepared");
          updateRemainingMsIfChanged(effectivePrepareDurationMs, true);
          setWaitingToStartMs(0);
          setPlaybackNotice(null);
          updateSyncLockState("syncing");

          scheduleAnimationFrame(() => {
            if (activeRunIdRef.current !== runId) {
              return;
            }
            const video = videoRef.current;
            if (video) {
              video.muted = true;
              video.pause();
              if (prepareTargetOffsetMs <= 500) {
                video.currentTime = 0;
              }
            }
          });
          break;
        }

        case "start": {
          clearExitAnimation();
          if (startedEntryIdRef.current === command.payload.queueEntryId) {
            break;
          }
          startedEntryIdRef.current = command.payload.queueEntryId;

          const wasSyncing =
            syncLockStateRef.current === "syncing" ||
            syncLockStateRef.current === "locking";
          activeRunIdRef.current += 1;
          const runId = activeRunIdRef.current;
          clearPlaybackTimers();
          autoplayBlockedRef.current = false;
          if (
            clipRef.current?.payload.queueEntryId !==
            command.payload.queueEntryId
          ) {
            if (isMiniModeRef.current) {
              isMiniModeRef.current = false;
              setIsMiniMode(false);
              void nativeBridge.setOverlayMiniMode(false);
            }
            localMutedEntryIdRef.current = null;
            setLocalMutedEntryId(null);
            setLocalVotedEntryId(null);
            setActiveVoteSkip((prev) =>
              prev?.queueEntryId === command.payload.queueEntryId ? prev : null,
            );
          }
          setAutoplayBlocked(false);

          const resolvedUrl = ensureAbsoluteMediaUrl(command.payload.mediaUrl);
          const targetOffsetMs = computeTargetPositionMs(
            command.payload.startAtMs,
            command.clockOffsetMs,
            Date.now(),
          );
          const safeStartOffsetMs = Math.max(0, targetOffsetMs);
          const nextClipBase: ActiveOverlayClip = {
            payload: command.payload,
            resolvedUrl,
            clockOffsetMs: command.clockOffsetMs,
            initialOffsetMs: safeStartOffsetMs,
          };

          const effectiveStartDurationMs = getEffectiveClipDurationMs(
            nextClipBase,
            audioRef.current.personalMaxVideoDurationSec,
          );
          const computedStartSource = resolveDisplayMediaSource({
            resolvedUrl,
            mediaType: command.payload.mediaType,
            isLive: false,
            targetOffsetMs,
            effectiveDurationMs: effectiveStartDurationMs,
            fullDurationMs: command.payload.durationMs,
          });
          if (computedStartSource.shouldSkipLoad) {
            stopAndReset(true);
            return;
          }
          const prevClip = clipRef.current;
          const canReusePreparedSource = Boolean(
            prevClip &&
              prevClip.payload.queueEntryId === command.payload.queueEntryId &&
              !prevClip.isLive &&
              prevClip.displaySource &&
              prevClip.displayEffectiveDurationMs === effectiveStartDurationMs &&
              Math.abs((prevClip.initialOffsetMs ?? 0) - safeStartOffsetMs) < 1000 &&
              ((prevClip.initialOffsetMs ?? 0) > 500) === (safeStartOffsetMs > 500),
          );
          const nextClip: ActiveOverlayClip = {
            ...nextClipBase,
            initialOffsetMs:
              canReusePreparedSource && prevClip
                ? prevClip.initialOffsetMs
                : safeStartOffsetMs,
            displaySource:
              canReusePreparedSource && prevClip
                ? prevClip.displaySource
                : computedStartSource,
            displayEffectiveDurationMs: effectiveStartDurationMs,
          };
          clipRef.current = nextClip;
          setActiveClip(nextClip);
          setPlaybackNotice(null);

          if (targetOffsetMs < 0) {
            const waitMs = Math.abs(targetOffsetMs);
            setPhase("prepared");
            updateRemainingMsIfChanged(effectiveStartDurationMs, true);
            setWaitingToStartMs(waitMs);
            updateSyncLockState("syncing");

            if (waitMs > 180) {
              preLockTimerRef.current = window.setTimeout(() => {
                preLockTimerRef.current = null;
                triggerSyncLockRelease(runId);
              }, Math.max(0, waitMs - SYNC_LOCK_TRANSITION_MS));
            }

            countdownIntervalRef.current = window.setInterval(() => {
              if (activeRunIdRef.current !== runId) {
                return;
              }
              const remWait = Math.max(
                0,
                -computeTargetPositionMs(
                  command.payload.startAtMs,
                  command.clockOffsetMs,
                  Date.now(),
                ),
              );
              setWaitingToStartMs(remWait);
            }, 80);

            startTimerRef.current = window.setTimeout(() => {
              if (countdownIntervalRef.current !== null) {
                window.clearInterval(countdownIntervalRef.current);
                countdownIntervalRef.current = null;
              }
              startMediaPlaybackNow(nextClip, runId);
            }, waitMs);
          } else {
            if (wasSyncing) {
              triggerSyncLockRelease(runId);
            } else {
              updateSyncLockState("none");
            }
            startMediaPlaybackNow(nextClip, runId);
          }
          break;
        }

        case "stop": {
          if (clipRef.current) {
            const isPreviewClip =
              clipRef.current.payload.queueEntryId.startsWith("preview:");
            closeWithHologramExit(isPreviewClip, false);
          } else {
            stopAndReset(false);
          }
          break;
        }

        case "live_chunk": {
          if (
            clipRef.current?.isLive &&
            clipRef.current.payload.queueEntryId === command.streamId &&
            livePlayerRef.current
          ) {
            livePlayerRef.current.appendBase64Chunk(command.seq, command.data);
          }
          break;
        }

        case "live_stop": {
          if (
            clipRef.current?.isLive &&
            clipRef.current.payload.queueEntryId === command.streamId
          ) {
            if (livePlayerRef.current) {
              livePlayerRef.current.finish();
            }
            closeWithHologramExit(false);
          }
          break;
        }
      }
    };

    const hydrateFromRustState = () => {
      void nativeBridge.getOverlayWindowState().then((initState) => {
        if (disposed || receivedStopEvent || !initState) {
          return;
        }
        if (initState.volume !== null && initState.muted !== null) {
          handleCommand(
            {
              type: "set_audio",
              volume: initState.volume,
              muted: initState.muted,
              videoVolume: initState.videoVolume ?? undefined,
              tone: initState.tone ?? undefined,
            },
            true,
          );
        }
        if (initState.startPayload) {
          handleCommand(
            {
              type: "start",
              payload: initState.startPayload,
              clockOffsetMs: initState.clockOffsetMs ?? 0,
            },
            true,
          );
        } else if (initState.preparePayload) {
          handleCommand(
            {
              type: "prepare",
              payload: initState.preparePayload,
            },
            true,
          );
        }
      });
    };

    // Hydrate immediately in parallel with registering the event listener to
    // eliminate an extra IPC roundtrip, then re-check once `listen()` is active
    // so a `start` event arriving mid-registration can never be missed.
    hydrateFromRustState();
    const unsubscribe = nativeBridge.onOverlayCommand(
      (cmd) => {
        handleCommand(cmd, false);
      },
      () => {
        if (!disposed) {
          setCommandListenerReady(true);
        }
        if (!startedEntryIdRef.current) {
          hydrateFromRustState();
        }
      },
    );

    return () => {
      disposed = true;
      activeRunIdRef.current += 1;
      unsubscribe();
      clearPlaybackTimers();
      if (livePlayerRef.current) {
        livePlayerRef.current.destroy();
        livePlayerRef.current = null;
      }
      releaseVideoElement();
    };
  }, []);

  const isHologramVideo = isHologramVideoClip(activeClip);
  const isLiveHologram = Boolean(isHologramVideo && activeClip?.isLive);
  const liveGlitch = useHoloGlitch(isLiveHologram && !isMiniMode, {
    maxShiftPx: 10,
    minDelayMs: 1500,
    maxDelayMs: 5400,
  });

  // Snapshot the active 240p live video frame once per split-slice glitch step.
  useEffect(() => {
    const canvas = glitchCanvasRef.current;
    const video = videoRef.current;
    if (!canvas || !video || !liveGlitch || liveGlitch.kind !== "slice") {
      return;
    }
    if (video.readyState < 2 || video.videoWidth <= 0 || video.videoHeight <= 0) {
      return;
    }
    const MAX_GLITCH_W = 480;
    const MAX_GLITCH_H = 270;
    let targetW = video.videoWidth;
    let targetH = video.videoHeight;
    if (targetW > MAX_GLITCH_W || targetH > MAX_GLITCH_H) {
      const scale = Math.min(MAX_GLITCH_W / targetW, MAX_GLITCH_H / targetH);
      targetW = Math.max(1, Math.round(targetW * scale));
      targetH = Math.max(1, Math.round(targetH * scale));
    }
    if (canvas.width !== targetW || canvas.height !== targetH) {
      canvas.width = targetW;
      canvas.height = targetH;
    }
    const ctx2d = canvas.getContext("2d");
    if (!ctx2d) {
      return;
    }
    try {
      ctx2d.clearRect(0, 0, canvas.width, canvas.height);
      ctx2d.drawImage(video, 0, 0, canvas.width, canvas.height);
    } catch {
      // Ignore transient frame-read failures on stream transitions.
    }
  }, [liveGlitch]);

  const useCorsForVideo =
    isHologramVideo &&
    !activeClip?.isLive &&
    corsFallbackEntryId !== activeClip?.payload.queueEntryId;

  const filterAudioState = getEffectiveMediaAudio(
    audio,
    activeClip,
    autoplayBlocked,
    localMutedEntryId,
    isMiniMode,
  );
  const hasAudibleVolume =
    !filterAudioState.muted && filterAudioState.volume > 0.001;

  // Keep ALL hooks unconditionally before any early `return null;` so React's
  // hook order stays invariant across idle <-> active transitions in Tauri.
  useEffect(() => {
    const isCorsFallback =
      corsFallbackEntryId === activeClip?.payload.queueEntryId;
    const filterAudio = getEffectiveMediaAudio(
      audioRef.current,
      activeClip,
      autoplayBlocked,
      localMutedEntryId,
      isMiniMode,
    );
    const shouldFilter =
      Boolean(isHologramVideo) &&
      !isAndroidOverlay &&
      !isCorsFallback &&
      phase === "playing" &&
      hasAudibleVolume;
    const video = videoRef.current;

    if (!shouldFilter || !video) {
      radioFilterRef.current?.dispose();
      radioFilterRef.current = null;
      return;
    }

    let cancelled = false;
    void attachRadioFilterToMediaElement(video, {
      volume: filterAudio.volume,
      muted: filterAudio.muted,
      tone: audioRef.current.tone,
    }).then((attached) => {
      if (cancelled) {
        attached?.dispose();
        return;
      }
      radioFilterRef.current?.dispose();
      radioFilterRef.current = attached;
      if (attached) {
        const latest = getEffectiveMediaAudio(
          audioRef.current,
          clipRef.current,
          autoplayBlockedRef.current,
          localMutedEntryIdRef.current,
          isMiniModeRef.current,
        );
        attached.setVolume(latest.volume, latest.muted);
        attached.setTone(audioRef.current.tone);
        attached.setNoiseActive(true);
      }
    });

    return () => {
      cancelled = true;
      radioFilterRef.current?.dispose();
      radioFilterRef.current = null;
    };
  }, [
    isHologramVideo,
    corsFallbackEntryId,
    phase,
    activeClip?.payload.queueEntryId,
    activeClip?.payload.clipId,
    activeClip?.forceMuted,
    autoplayBlocked,
    hasAudibleVolume,
    localMutedEntryId,
    isMiniMode,
  ]);

  useEffect(() => {
    if (radioFilterRef.current) {
      const effectiveAudio = getEffectiveMediaAudio(
        audioRef.current,
        clipRef.current,
        autoplayBlockedRef.current,
        localMutedEntryIdRef.current,
        isMiniModeRef.current,
      );
      radioFilterRef.current.setVolume(
        effectiveAudio.volume,
        effectiveAudio.muted,
      );
      radioFilterRef.current.setTone(audio.tone);
    }
  }, [
    audio.volume,
    audio.muted,
    audio.videoVolume,
    audio.tone,
    localMutedEntryId,
    isMiniMode,
    activeClip?.payload.clipId,
    activeClip?.forceMuted,
  ]);

  useEffect(() => {
    if (
      !activeClip ||
      activeClip.isLive ||
      phase !== "playing" ||
      corsFallbackEntryId !== activeClip.payload.queueEntryId
    ) {
      return;
    }
    const video = videoRef.current;
    if (!video) {
      return;
    }
    const effectiveAudio = getEffectiveMediaAudio(
      audioRef.current,
      activeClip,
      autoplayBlocked,
      localMutedEntryId,
      isMiniMode,
    );
    applyAudioToVideo(effectiveAudio.volume, effectiveAudio.muted);
    void video.play().catch((err: unknown) => {
      if (isAutoplayNotAllowedError(err)) {
        autoplayBlockedRef.current = true;
        setAutoplayBlocked(true);
        video.muted = true;
        void video.play().catch(() => undefined);
      }
    });
  }, [corsFallbackEntryId, activeClip, phase, autoplayBlocked]);

  useEffect(() => {
    let cancelled = false;
    void nativeBridge.isLayerShellActive().then((active) => {
      if (!cancelled) {
        setLayerShellDrag(active);
      }
    });
    return () => {
      cancelled = true;
      const drag = dragStateRef.current;
      if (drag?.rafId !== null && drag?.rafId !== undefined) {
        window.cancelAnimationFrame(drag.rafId);
      }
      dragStateRef.current = null;
    };
  }, []);

  const flushLayerShellDrag = () => {
    const drag = dragStateRef.current;
    if (!drag) {
      return;
    }
    drag.rafId = null;
    const dx = drag.pendingX;
    const dy = drag.pendingY;
    drag.pendingX = 0;
    drag.pendingY = 0;
    if (dx !== 0 || dy !== 0) {
      void nativeBridge.moveOverlayWindowBy(dx, dy);
    }
  };

  const handleDragPointerDown = (event: ReactPointerEvent<HTMLElement>) => {
    if (!layerShellDrag || event.button !== 0) {
      return;
    }
    if (
      event.target instanceof Element &&
      event.target.closest("button, a, input, textarea, select")
    ) {
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    event.currentTarget.setPointerCapture(event.pointerId);
    dragStateRef.current = {
      pointerId: event.pointerId,
      lastX: event.clientX,
      lastY: event.clientY,
      pendingX: 0,
      pendingY: 0,
      rafId: null,
    };
  };

  const handleDragPointerMove = (event: ReactPointerEvent<HTMLElement>) => {
    const drag = dragStateRef.current;
    if (!drag || drag.pointerId !== event.pointerId) {
      return;
    }
    const dx = event.clientX - drag.lastX;
    const dy = event.clientY - drag.lastY;
    drag.lastX = event.clientX;
    drag.lastY = event.clientY;
    drag.pendingX += dx;
    drag.pendingY += dy;
    if (drag.rafId === null) {
      drag.rafId = window.requestAnimationFrame(flushLayerShellDrag);
    }
  };

  const handleDragPointerEnd = (event: ReactPointerEvent<HTMLElement>) => {
    const drag = dragStateRef.current;
    if (!drag || drag.pointerId !== event.pointerId) {
      return;
    }
    if (drag.rafId !== null) {
      window.cancelAnimationFrame(drag.rafId);
      drag.rafId = null;
    }
    flushLayerShellDrag();
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
    dragStateRef.current = null;
  };

  // Prevent Tauri's injected document-level drag listener from calling
  // start_dragging() on Wayland layer-shell surfaces (which cannot be
  // compositor-moved); the custom pointer drag above moves margins instead.
  const handleDragMouseDown = (event: ReactMouseEvent<HTMLElement>) => {
    if (layerShellDrag) {
      event.stopPropagation();
    }
  };

  const isLocalPreview = Boolean(
    activeClip?.payload.queueEntryId.startsWith("preview:"),
  );
  const isOwnLiveStream = Boolean(activeClip?.isLive && activeClip.forceMuted);
  const activeClipMuted = Boolean(
    activeClip && localMutedEntryId === activeClip.payload.queueEntryId,
  );
  const matchingVoteSkip =
    activeClip &&
    !isLocalPreview &&
    !activeClip.isLive &&
    activeVoteSkip &&
    activeVoteSkip.votes > 0 &&
    activeVoteSkip.queueEntryId === activeClip.payload.queueEntryId
      ? activeVoteSkip
      : null;
  const showVoteSkipPopup = Boolean(
    matchingVoteSkip &&
      !isMiniMode &&
      activeClip &&
      localVotedEntryId !== activeClip.payload.queueEntryId,
  );

  // Expand overlay window downward by 40px (36px dock + 4px gap) when the Vote
  // Skip dock is visible so the video area itself keeps its exact size.
  useEffect(() => {
    const targetExtraPx = showVoteSkipPopup ? 40 : 0;
    if (lastExtraHeightRef.current === targetExtraPx) {
      return;
    }
    lastExtraHeightRef.current = targetExtraPx;
    void nativeBridge.setOverlayExtraHeight(targetExtraPx);
  }, [showVoteSkipPopup]);

  useEffect(() => {
    return () => {
      if (lastExtraHeightRef.current !== 0) {
        lastExtraHeightRef.current = 0;
        void nativeBridge.setOverlayExtraHeight(0);
      }
    };
  }, []);

  if (!activeClip && nativeBridge.isTauriRuntime()) {
    return null;
  }

  const playInstanceKey = activeClip ? activeClip.payload.queueEntryId : "idle";
  const displaySource = activeClip
    ? (activeClip.displaySource ??
      resolveDisplayMediaSource({
        resolvedUrl: activeClip.resolvedUrl,
        mediaType: activeClip.payload.mediaType,
        isLive: activeClip.isLive,
        targetOffsetMs: activeClip.initialOffsetMs ?? 0,
        effectiveDurationMs: getEffectiveClipDurationMs(
          activeClip,
          audio.personalMaxVideoDurationSec,
        ),
        fullDurationMs: activeClip.payload.durationMs,
      }))
    : { src: undefined, preload: "none" as const, shouldSkipLoad: false };
  const mediaSyncClass =
    syncLockState === "syncing"
      ? " is-syncing"
      : syncLockState === "locking"
        ? " is-locking"
        : "";
  const opticVideoClass = isHologramVideo
    ? ` is-optic${activeClip?.isLive ? " is-optic-live" : ""}`
    : "";

  const cancelLongPress = () => {
    if (longPressTimerRef.current !== null) {
      window.clearTimeout(longPressTimerRef.current);
      longPressTimerRef.current = null;
    }
    touchStartPosRef.current = null;
  };

  const toggleLocalClipMute = () => {
    const currentClip = clipRef.current;
    if (
      !currentClip ||
      currentClip.payload.mediaType !== "video" ||
      currentClip.isLive
    ) {
      return;
    }
    const entryId = currentClip.payload.queueEntryId;
    const nextMutedEntryId =
      localMutedEntryIdRef.current === entryId ? null : entryId;
    localMutedEntryIdRef.current = nextMutedEntryId;
    setLocalMutedEntryId(nextMutedEntryId);
    const effectiveAudio = getEffectiveMediaAudio(
      audioRef.current,
      currentClip,
      autoplayBlockedRef.current,
      nextMutedEntryId,
      isMiniModeRef.current,
    );
    applyAudioToVideo(effectiveAudio.volume, effectiveAudio.muted);
    if (livePlayerRef.current) {
      livePlayerRef.current.setAudio(
        effectiveAudio.volume,
        effectiveAudio.muted,
      );
    }
    if (isAndroidOverlay) {
      void nativeBridge.notifyClipMuteToggle(currentClip.payload.clipId);
    }
  };

  const toggleMiniMode = () => {
    if (!activeClip) {
      return;
    }
    const prevEffective = getEffectiveMediaAudio(
      audioRef.current,
      clipRef.current,
      autoplayBlockedRef.current,
      localMutedEntryIdRef.current,
      isMiniModeRef.current,
    );
    const nextMini = !isMiniModeRef.current;
    isMiniModeRef.current = nextMini;
    setIsMiniMode(nextMini);
    void nativeBridge.setOverlayMiniMode(nextMini);
    const effectiveAudio = getEffectiveMediaAudio(
      audioRef.current,
      clipRef.current,
      autoplayBlockedRef.current,
      localMutedEntryIdRef.current,
      nextMini,
    );
    applyAudioToVideo(effectiveAudio.volume, effectiveAudio.muted);
    if (livePlayerRef.current) {
      livePlayerRef.current.setAudio(
        effectiveAudio.volume,
        effectiveAudio.muted,
      );
    }
    if (
      isAndroidOverlay &&
      activeClip.payload.mediaType === "video" &&
      !activeClip.isLive &&
      prevEffective.muted !== effectiveAudio.muted
    ) {
      void nativeBridge.notifyClipMuteToggle(activeClip.payload.clipId);
    }
  };

  const handleToggleMiniMode = (event: ReactMouseEvent<HTMLElement>) => {
    if (!activeClip) {
      return;
    }
    if (
      Date.now() - lastTouchToggleMsRef.current < 400 ||
      Date.now() - lastLongPressMsRef.current < 600
    ) {
      return;
    }
    if (
      event.target instanceof Element &&
      event.target.closest("button, a, input, textarea, select")
    ) {
      return;
    }
    toggleMiniMode();
  };

  const handleStagePointerDown = (event: ReactPointerEvent<HTMLElement>) => {
    if (!activeClip || event.pointerType !== "touch") {
      return;
    }
    if (
      event.target instanceof Element &&
      event.target.closest("button, a, input, textarea, select")
    ) {
      return;
    }
    cancelLongPress();
    touchStartPosRef.current = { x: event.clientX, y: event.clientY };
    longPressTimerRef.current = window.setTimeout(() => {
      longPressTimerRef.current = null;
      touchStartPosRef.current = null;
      lastLongPressMsRef.current = Date.now();
      lastTapRef.current = null;
      toggleLocalClipMute();
      void nativeBridge.triggerHaptic("tick");
    }, 420);
  };

  const handleStagePointerMove = (event: ReactPointerEvent<HTMLElement>) => {
    const start = touchStartPosRef.current;
    if (!start || event.pointerType !== "touch") {
      return;
    }
    if (Math.hypot(event.clientX - start.x, event.clientY - start.y) > 10) {
      cancelLongPress();
    }
  };

  const handleStagePointerUp = (event: ReactPointerEvent<HTMLElement>) => {
    if (!activeClip || event.pointerType !== "touch") {
      return;
    }
    cancelLongPress();
    if (Date.now() - lastLongPressMsRef.current < 600) {
      return;
    }
    if (
      event.target instanceof Element &&
      event.target.closest("button, a, input, textarea, select")
    ) {
      return;
    }
    const now = Date.now();
    const prev = lastTapRef.current;
    if (
      prev &&
      now - prev.time <= 320 &&
      Math.hypot(event.clientX - prev.x, event.clientY - prev.y) < 16
    ) {
      lastTapRef.current = null;
      lastTouchToggleMsRef.current = now;
      toggleMiniMode();
    } else {
      lastTapRef.current = { time: now, x: event.clientX, y: event.clientY };
    }
  };

  const handleOverlayVoteSkipClick = (entryId: string) => {
    setLocalVotedEntryId(entryId);
    void nativeBridge.notifyOverlayVoteSkip(entryId);
  };

  return (
    <main
      key={playInstanceKey}
      className={`hud-media-frame${isMiniMode ? " is-mini" : ""}${isExiting ? " is-exiting" : ""}`}
      data-window="overlay"
    >
      <div
        className={`hud-media-shell${syncLockState === "locking" ? " is-locking" : ""}`}
      >
        <div className="hud-media-inner">
          {/* Top telemetry dragbar — strictly 32px tall; close button only for local history previews */}
          <header
            className="hud-media-dragbar"
            data-tauri-drag-region
            onPointerDown={handleDragPointerDown}
            onPointerMove={handleDragPointerMove}
            onPointerUp={handleDragPointerEnd}
            onPointerCancel={handleDragPointerEnd}
            onMouseDown={handleDragMouseDown}
          >
            <div className="hud-media-dragbar-left" data-tauri-drag-region>
              {activeClip ? (
                <>
                  {isLocalPreview ? (
                    <span
                      className="hud-sender-tag hud-preview-tag"
                      data-tauri-drag-region
                    >
                      PODGLĄD
                    </span>
                  ) : (
                    activeClip.payload.roomName && (
                      <span
                        className="hud-sender-tag"
                        data-tauri-drag-region
                        style={{ opacity: 0.85 }}
                      >
                        [{activeClip.payload.roomName}]
                      </span>
                    )
                  )}
                  <span className="hud-sender-tag" data-tauri-drag-region>
                    {activeClip.payload.sender.username}
                  </span>
                  <span className="hud-media-title" data-tauri-drag-region>
                    {activeClip.payload.title}
                  </span>
                </>
              ) : (
                <>
                  <span className="hud-sender-tag" data-tauri-drag-region>
                    HUD
                  </span>
                  <span className="hud-media-title" data-tauri-drag-region>
                    Media Share Overlay
                  </span>
                </>
              )}
            </div>

            <span
              className="hud-dragbar-divider"
              aria-hidden="true"
              data-tauri-drag-region
            />

            <div className="hud-media-dragbar-right" data-tauri-drag-region>
              {!isMiniMode && activeClipMuted && (
                <span className="hud-muted-tag" data-tauri-drag-region>
                  [WYCISZONY]
                </span>
              )}
              {!isMiniMode &&
                !activeClipMuted &&
                !activeClip?.forceMuted &&
                (audio.muted || autoplayBlocked) && (
                  <span className="hud-muted-tag" data-tauri-drag-region>
                    [WYCISZONO]
                  </span>
                )}
              {activeClip?.isLive && !isMiniMode && (
                <span
                  className="hud-sender-tag"
                  data-tauri-drag-region
                  style={{
                    backgroundColor: "#e55248",
                    color: "#0b0d0f",
                    boxShadow: "0 0 10px rgba(229, 82, 72, 0.5)",
                  }}
                >
                  NA ŻYWO
                </span>
              )}
              <span className="hud-timer" data-tauri-drag-region>
                {activeClip
                  ? activeClip.isLive
                    ? formatCountdownMs(liveElapsedMs)
                    : phase === "prepared" && waitingToStartMs > 0
                      ? `Start za ${(waitingToStartMs / 1000).toFixed(1)}s`
                      : formatCountdownMs(remainingMs)
                  : "--:--"}
              </span>
              {activeClip && isLocalPreview && (
                <button
                  type="button"
                  className="hud-preview-close-btn"
                  onClick={() => closeWithHologramExit(true)}
                  aria-label="Zamknij podgląd"
                  title="Zamknij podgląd"
                >
                  ×
                </button>
              )}
              {activeClip && !isLocalPreview && isOwnLiveStream && (
                <button
                  type="button"
                  className="hud-preview-close-btn"
                  onClick={() =>
                    handleOverlayVoteSkipClick(activeClip.payload.queueEntryId)
                  }
                  aria-label="Zakończ transmisję na żywo"
                  title="Zakończ transmisję na żywo"
                >
                  ×
                </button>
              )}
              {activeClip && !isLocalPreview && !activeClip.isLive && (
                <>
                  {matchingVoteSkip && (
                    <span className="hud-voteskip-count" data-tauri-drag-region>
                      {matchingVoteSkip.votes}/{matchingVoteSkip.required}
                    </span>
                  )}
                  <button
                    type="button"
                    className="hud-preview-close-btn"
                    onClick={() =>
                      handleOverlayVoteSkipClick(activeClip.payload.queueEntryId)
                    }
                    aria-label="Głosuj pomiń (Vote Skip)"
                    title="Głosuj pomiń (Vote Skip)"
                  >
                    ×
                  </button>
                </>
              )}
            </div>
          </header>

          <section
            className="hud-media-stage"
            aria-label="Odtwarzacz overlay"
            onDoubleClick={handleToggleMiniMode}
            onPointerDown={handleStagePointerDown}
            onPointerMove={handleStagePointerMove}
            onPointerUp={handleStagePointerUp}
            onPointerCancel={cancelLongPress}
            onContextMenu={(e) => {
              if (
                activeClip &&
                activeClip.payload.mediaType === "video" &&
                !activeClip.isLive
              ) {
                e.preventDefault();
                if (Date.now() - lastLongPressMsRef.current < 600) {
                  return;
                }
                toggleLocalClipMute();
              }
            }}
          >
            {!activeClip ? (
              <div className="hud-media-idle">
                <span className="hud-media-idle-label">
                  GOTOWOŚĆ // OCZEKIWANIE NA SYGNAŁ
                </span>
              </div>
            ) : activeClip.payload.mediaType === "video" ? (
              <>
                {activeClip.isLive &&
                activeClip.liveMimeType === LIVE_FRAME_MIME ? (
                  <canvas
                    key={`${activeClip.payload.queueEntryId}:frames`}
                    ref={liveFrameCanvasRef}
                    width={480}
                    height={270}
                    aria-label={activeClip.payload.title}
                    className={`hud-media-element${mediaSyncClass}${opticVideoClass}`}
                    style={
                      isLiveHologram && liveGlitch && liveGlitch.kind !== "slice"
                        ? {
                            objectFit: "contain",
                            transform:
                              liveGlitch.kind === "shear"
                                ? `translate3d(${liveGlitch.shiftPx}px, 0, 0) skewX(${liveGlitch.skewDeg}deg)`
                                : `translate3d(${liveGlitch.shiftPx}px, 0, 0)`,
                            opacity: liveGlitch.opacity,
                          }
                        : { objectFit: "contain" }
                    }
                  />
                ) : (
                <video
                  key={`${activeClip.payload.queueEntryId}:${useCorsForVideo ? "cors" : "plain"}`}
                  ref={videoRef}
                  className={`hud-media-element${mediaSyncClass}${opticVideoClass}`}
                  style={
                    isLiveHologram && liveGlitch && liveGlitch.kind !== "slice"
                      ? {
                          transform:
                            liveGlitch.kind === "shear"
                              ? `translate3d(${liveGlitch.shiftPx}px, 0, 0) skewX(${liveGlitch.skewDeg}deg)`
                              : `translate3d(${liveGlitch.shiftPx}px, 0, 0)`,
                          opacity: liveGlitch.opacity,
                        }
                      : undefined
                  }
                  src={displaySource.src}
                  crossOrigin={useCorsForVideo ? "anonymous" : undefined}
                  preload={displaySource.preload}
                  playsInline
                  muted={
                    (isAndroidOverlay && !activeClip.isLive) ||
                    Boolean(activeClip.forceMuted) ||
                    activeClipMuted ||
                    isMiniMode ||
                    phase !== "playing" ||
                    audio.muted ||
                    autoplayBlocked ||
                    audioFocusYielded
                  }
                  onPause={(e) => {
                    if (
                      isAndroidOverlay &&
                      phase === "playing" &&
                      !activeClip.isLive &&
                      !e.currentTarget.ended
                    ) {
                      e.currentTarget.muted = true;
                      void e.currentTarget.play().catch(() => undefined);
                    }
                  }}
                  onCanPlay={(e) => {
                    if (
                      phase === "playing" &&
                      !isExitingRef.current &&
                      !autoplayBlockedRef.current &&
                      e.currentTarget.paused &&
                      !e.currentTarget.ended
                    ) {
                      const effectiveAudio = getEffectiveMediaAudio(
                        audioRef.current,
                        clipRef.current,
                        false,
                        localMutedEntryIdRef.current,
                        isMiniModeRef.current,
                      );
                      applyAudioToVideo(
                        effectiveAudio.volume,
                        effectiveAudio.muted,
                      );
                      void e.currentTarget.play().catch((err: unknown) => {
                        if (isAutoplayNotAllowedError(err)) {
                          autoplayBlockedRef.current = true;
                          setAutoplayBlocked(true);
                        }
                      });
                    }
                  }}
                  onLoadedMetadata={(e) => {
                    notifyAspectRatio(
                      e.currentTarget.videoWidth,
                      e.currentTarget.videoHeight,
                    );
                  }}
                  onEnded={() => closeWithHologramExit(isLocalPreview)}
                  onError={() => {
                    if (!activeClip.isLive) {
                      if (useCorsForVideo) {
                        // CORS/Web Audio rejected the anonymous request — fall back
                        // to plain <video> so the visual feed always plays reliably.
                        radioFilterRef.current?.dispose();
                        radioFilterRef.current = null;
                        setCorsFallbackEntryId(activeClip.payload.queueEntryId);
                        return;
                      }
                      setPlaybackNotice("Nie udało się załadować wideo");
                    }
                  }}
                />
                )}
                {isLiveHologram && (
                  <canvas
                    ref={glitchCanvasRef}
                    aria-hidden="true"
                    className="hud-optic-glitch-slice"
                    style={
                      liveGlitch?.kind === "slice"
                        ? {
                            display: "block",
                            clipPath: buildSliceClipPath(liveGlitch),
                            transform: `translate3d(${liveGlitch.shiftPx}px, 0, 0)`,
                          }
                        : { display: "none" }
                    }
                  />
                )}
              </>
            ) : (
              <img
                key={activeClip.payload.queueEntryId}
                className={`hud-media-element${mediaSyncClass}`}
                src={activeClip.resolvedUrl}
                alt={activeClip.payload.title}
                decoding="async"
                onLoad={(e) => {
                  notifyAspectRatio(
                    e.currentTarget.naturalWidth,
                    e.currentTarget.naturalHeight,
                  );
                }}
                onError={() => {
                  setPlaybackNotice("Nie udało się załadować obrazka");
                }}
              />
            )}

            {isHologramVideo && activeClip && (
              <div
                className={`hud-optic-layer${activeClip.isLive ? " is-live" : ""}${syncLockState === "syncing" ? " is-waiting-sync" : ""}`}
                data-optic-mode={activeClip.isLive ? "live" : "recording"}
                aria-hidden="true"
              >
                {activeClip.isLive && <div className="hud-optic-sweep" />}
                <div className="hud-optic-artifacts" />
                <div className="hud-optic-ticks hud-optic-ticks--left" />
                <div className="hud-optic-ticks hud-optic-ticks--right" />
                <div className="hud-optic-tag hud-optic-tag--tl">
                  {activeClip.isLive ? (
                    <>
                      <span className="hud-optic-live-dot" />
                      <span>OPTIC·LIVE // TX</span>
                    </>
                  ) : (
                    <span>OPTIC·CAM // ENC</span>
                  )}
                </div>
                <div className="hud-optic-tag hud-optic-tag--br">
                  <span>
                    {activeClip.isLive
                      ? formatCountdownMs(liveElapsedMs)
                      : "REC·FEED"}
                  </span>
                </div>
              </div>
            )}

            {syncLockState !== "none" && activeClip && (
              <div
                className={`hud-crt-sync-layer${syncLockState === "locking" ? " is-locking" : ""}`}
                aria-hidden="true"
              >
                <div className="hud-crt-scan-beam" />
              </div>
            )}

            {/* 12x12, 2px amber reticle corner brackets */}
            <span className="hud-reticle hud-reticle-tl" aria-hidden="true" />
            <span className="hud-reticle hud-reticle-tr" aria-hidden="true" />
            <span className="hud-reticle hud-reticle-bl" aria-hidden="true" />
            <span className="hud-reticle hud-reticle-br" aria-hidden="true" />

            {((phase === "prepared" && activeClip) ||
              (autoplayBlocked && phase === "playing" && activeClip) ||
              playbackNotice) && (
              <div className="hud-stage-hud-stack">
                {phase === "prepared" && activeClip && (
                  <div className="hud-sync-bar">
                    <span>
                      {waitingToStartMs > 0
                        ? `SYNCHRONIZACJA // ${(waitingToStartMs / 1000).toFixed(1)}S`
                        : "SYNCHRONIZACJA"}
                    </span>
                    <span className="hud-blink-cursor" aria-hidden="true">
                      _
                    </span>
                  </div>
                )}

                {autoplayBlocked && phase === "playing" && activeClip && (
                  <button
                    type="button"
                    className="hud-unlock-btn"
                    onClick={handleUnlockAudio}
                  >
                    <span className="hud-unlock-hazard" aria-hidden="true" />
                    <span className="hud-unlock-label">
                      AUDIO ZABLOKOWANE // ODBLOKUJ
                    </span>
                  </button>
                )}

                {playbackNotice && (
                  <div className="hud-alert-bar" role="status">
                    <span className="hud-alert-hazard" aria-hidden="true" />
                    <span className="hud-alert-text">{playbackNotice}</span>
                  </div>
                )}
              </div>
            )}
          </section>
        </div>
      </div>

      {showVoteSkipPopup && matchingVoteSkip && activeClip && (
        <div
          className="hud-voteskip-popup"
          role="dialog"
          aria-label="Głosowanie za pominięciem klipu"
        >
          <span className="hud-voteskip-text">
            POMIŃ? ({matchingVoteSkip.votes}/{matchingVoteSkip.required})
          </span>
          <div className="hud-voteskip-actions">
            <button
              type="button"
              className="hud-voteskip-btn hud-voteskip-btn--yes"
              onClick={() =>
                handleOverlayVoteSkipClick(activeClip.payload.queueEntryId)
              }
            >
              TAK
            </button>
          </div>
        </div>
      )}
    </main>
  );
}

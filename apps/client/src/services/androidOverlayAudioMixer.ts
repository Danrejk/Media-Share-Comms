import type { PlaybackPayload } from "@media-share/shared";
import { isAndroidOverlayWebview, isAndroidRuntime } from "./platform";
import {
  loadAudioSettings,
  loadAuthToken,
  loadPersonalMaxVideoDurationSec,
  loadServerUrl,
  loadVideoVolume,
} from "./storage";
import { resolveAuthenticatedMediaUrl } from "../utils/mediaLimits";
import { computeDriftCorrection, computeTargetPositionMs } from "../utils/playbackSync";

export interface MixerAudioState {
  volume: number;
  muted: boolean;
  videoVolume: number;
  mutedClipIds: string[];
  personalMaxVideoDurationSec?: number | null;
}

export interface MixerAudioUpdate {
  volume: number;
  muted: boolean;
  videoVolume?: number;
  mutedClipIds?: string[];
  tone?: number;
  personalMaxVideoDurationSec?: number | null;
}

export interface MixerAudioElement {
  src: string;
  preload: string;
  volume: number;
  muted: boolean;
  currentTime: number;
  playbackRate: number;
  readyState: number;
  paused: boolean;
  ended: boolean;
  onended: (() => void) | null;
  play(): Promise<void>;
  pause(): void;
  removeAttribute(name: string): void;
  load(): void;
}

interface MixerTrack {
  entryId: string;
  payload: PlaybackPayload;
  clockOffsetMs: number;
  audio: MixerAudioElement;
  startTimer: ReturnType<typeof setTimeout> | null;
  driftInterval: ReturnType<typeof setInterval> | null;
  started: boolean;
}

export interface MixerAudioContext {
  state: "suspended" | "running" | "closed";
  suspend(): Promise<void>;
  resume(): Promise<void>;
}

export interface AndroidOverlayAudioMixerDeps {
  isEnabled?: () => boolean;
  createAudioElement?: () => MixerAudioElement | null;
  getAudioContext?: () => MixerAudioContext | null;
  resolveUrl?: (rawMediaUrl: string) => string;
  loadInitialAudio?: () => MixerAudioState;
  now?: () => number;
  maxTracks?: number;
}

const DRIFT_LOOP_INTERVAL_MS = 250;
const DEFAULT_MAX_TRACKS = 3;

const clampUnit = (v: number | undefined, fallback: number) =>
  typeof v === "number" && Number.isFinite(v) ? Math.max(0, Math.min(1, v)) : fallback;

const defaultResolveUrl = (rawMediaUrl: string) => {
  const trimmed = rawMediaUrl.trim();
  return /^https?:\/\//i.test(trimmed)
    ? trimmed
    : resolveAuthenticatedMediaUrl(loadServerUrl(), trimmed, loadAuthToken() ?? "");
};

const defaultLoadInitialAudio = (): MixerAudioState => {
  const s = loadAudioSettings();
  return {
    volume: clampUnit(s.volume, 0.8),
    muted: Boolean(s.muted),
    videoVolume: clampUnit(loadVideoVolume(), 1),
    mutedClipIds: [],
    personalMaxVideoDurationSec: loadPersonalMaxVideoDurationSec(),
  };
};

const isMixableVideo = (p: PlaybackPayload) => p.mediaType === "video" && !p.mediaUrl.startsWith("live://");

const isTrackMuted = (payload: PlaybackPayload, state: MixerAudioState) =>
  state.muted ||
  clampUnit(state.volume * state.videoVolume, 0) <= 0.001 ||
  state.mutedClipIds.includes(payload.clipId);

const getEffectiveTrackDurationMs = (
  payload: PlaybackPayload,
  state: MixerAudioState,
): { durationMs: number; isCapped: boolean } => {
  const capSec = state.personalMaxVideoDurationSec;
  const isLocalPreview = payload.queueEntryId.startsWith("preview:");
  if (
    isLocalPreview ||
    !isMixableVideo(payload) ||
    typeof capSec !== "number" ||
    !Number.isFinite(capSec) ||
    capSec <= 0
  ) {
    return { durationMs: payload.durationMs, isCapped: false };
  }
  const durationMs = Math.min(payload.durationMs, capSec * 1000);
  return { durationMs, isCapped: durationMs < payload.durationMs };
};

/**
 * Plays up to 3 concurrent non-live Android overlay video audio tracks inside
 * the single Main WebView so Chromium mixes them polyphonically under one
 * AudioFocusDelegate while muted overlay WebViews render smoothly at 60 FPS.
 */
export function createAndroidOverlayAudioMixer(deps: AndroidOverlayAudioMixerDeps = {}) {
  const isEnabled = deps.isEnabled ?? (() => isAndroidRuntime() && !isAndroidOverlayWebview());
  const createAudioElement =
    deps.createAudioElement ??
    (() => (typeof Audio === "function" ? (new Audio() as unknown as MixerAudioElement) : null));
  const getAudioContext = deps.getAudioContext ?? (() => null);
  const resolveUrl = deps.resolveUrl ?? defaultResolveUrl;
  const loadInitialAudio = deps.loadInitialAudio ?? defaultLoadInitialAudio;
  const now = deps.now ?? (() => Date.now());
  const maxTracks = deps.maxTracks ?? DEFAULT_MAX_TRACKS;

  let audioState: MixerAudioState | null = null;
  const tracks = new Map<string, MixerTrack>();
  const audioBuffers = new Map<string, unknown>();

  const suspendIfIdle = () => {
    if (tracks.size > 0) return;
    audioBuffers.clear();
    const ctx = getAudioContext();
    if (ctx && ctx.state === "running") {
      void ctx.suspend().catch(() => undefined);
    }
  };

  const resumeAudioContext = () => {
    const ctx = getAudioContext();
    if (ctx && ctx.state === "suspended") {
      void ctx.resume().catch(() => undefined);
    }
  };

  const getAudioState = () => (audioState ??= loadInitialAudio());

  const applyTrackAudio = (track: MixerTrack) => {
    const state = getAudioState();
    track.audio.volume = clampUnit(state.volume * state.videoVolume, 0);
    track.audio.muted = state.muted || state.mutedClipIds.includes(track.payload.clipId);
  };

  const clearTrackTimers = (track: MixerTrack) => {
    if (track.startTimer !== null) clearTimeout(track.startTimer);
    if (track.driftInterval !== null) clearInterval(track.driftInterval);
    track.startTimer = null;
    track.driftInterval = null;
  };

  const disposeTrack = (track: MixerTrack) => {
    clearTrackTimers(track);
    track.audio.onended = null;
    track.audio.pause();
    track.audio.playbackRate = 1;
    try {
      track.audio.currentTime = 0;
    } catch {
      // Ignore seek errors on unloaded elements.
    }
    track.audio.removeAttribute("src");
    track.audio.load();
    audioBuffers.delete(track.entryId);
  };

  const stop = (queueEntryId?: string) => {
    if (!queueEntryId) {
      tracks.forEach(disposeTrack);
      tracks.clear();
      suspendIfIdle();
      return;
    }
    const existing = tracks.get(queueEntryId);
    if (!existing) {
      suspendIfIdle();
      return;
    }
    tracks.delete(queueEntryId);
    disposeTrack(existing);
    suspendIfIdle();
  };

  const prepare = (payload: PlaybackPayload): MixerTrack | null => {
    if (!isEnabled() || !isMixableVideo(payload)) return null;
    const entryId = payload.queueEntryId;
    const existing = tracks.get(entryId);
    if (existing) return existing;
    while (tracks.size >= maxTracks) {
      const oldestKey = tracks.keys().next().value;
      if (oldestKey === undefined) break;
      stop(oldestKey);
    }
    const audio = createAudioElement();
    if (!audio) return null;
    const state = getAudioState();
    audio.preload = isTrackMuted(payload, state) ? "none" : "auto";
    audio.src = resolveUrl(payload.mediaUrl);
    const track: MixerTrack = {
      entryId, payload, clockOffsetMs: 0, audio, startTimer: null, driftInterval: null, started: false,
    };
    applyTrackAudio(track);
    audio.onended = () => stop(entryId);
    tracks.set(entryId, track);
    return track;
  };

  const beginPlay = (track: MixerTrack) => {
    if (tracks.get(track.entryId) !== track) return;
    clearTrackTimers(track);
    const state = getAudioState();
    const expectedNowMs = computeTargetPositionMs(track.payload.startAtMs, track.clockOffsetMs, now());
    const { durationMs: effectiveDurationMs } = getEffectiveTrackDurationMs(track.payload, state);
    if (expectedNowMs >= effectiveDurationMs) {
      stop(track.entryId);
      return;
    }
    applyTrackAudio(track);
    const deferForMute = track.audio.preload === "none" && isTrackMuted(track.payload, state);
    if (!deferForMute) {
      resumeAudioContext();
      const targetSec = Math.max(0, expectedNowMs / 1000);
      if (Number.isFinite(targetSec) && targetSec > 0.05) {
        try { track.audio.currentTime = targetSec; } catch { /* retry in drift loop */ }
      }
      track.audio.playbackRate = 1;
      void track.audio.play().catch(() => undefined);
    }

    track.driftInterval = setInterval(() => {
      if (tracks.get(track.entryId) !== track) return;
      const currentState = getAudioState();
      const expectedMs = computeTargetPositionMs(track.payload.startAtMs, track.clockOffsetMs, now());
      const { durationMs: capDurationMs, isCapped } = getEffectiveTrackDurationMs(track.payload, currentState);
      if (expectedMs >= capDurationMs + (isCapped ? 0 : 250)) { stop(track.entryId); return; }
      if (track.audio.preload === "none" || isTrackMuted(track.payload, currentState)) return;
      if (track.audio.readyState < 2 || expectedMs < 0) return;
      if (track.audio.paused && !track.audio.ended) void track.audio.play().catch(() => undefined);
      const correction = computeDriftCorrection(track.audio.currentTime * 1000, expectedMs);
      if (correction.action === "seek") {
        try { track.audio.currentTime = correction.targetSec; } catch { /* ignore */ }
        track.audio.playbackRate = 1;
      } else if (correction.action === "rate") {
        track.audio.playbackRate = correction.playbackRate;
      } else if (track.audio.playbackRate !== 1) {
        track.audio.playbackRate = 1;
      }
    }, DRIFT_LOOP_INTERVAL_MS);
  };

  const start = (payload: PlaybackPayload, clockOffsetMs: number) => {
    if (!isEnabled() || !isMixableVideo(payload)) return;
    const expectedMs = computeTargetPositionMs(payload.startAtMs, clockOffsetMs, now());
    const { durationMs: effectiveDurationMs } = getEffectiveTrackDurationMs(payload, getAudioState());
    if (expectedMs >= effectiveDurationMs) {
      if (tracks.has(payload.queueEntryId)) stop(payload.queueEntryId);
      return;
    }
    const track = prepare(payload);
    if (!track) return;
    track.payload = payload;
    track.clockOffsetMs = clockOffsetMs;
    if (track.started) { applyTrackAudio(track); return; }
    track.started = true;
    if (expectedMs < -20) {
      track.startTimer = setTimeout(() => { track.startTimer = null; beginPlay(track); }, Math.abs(expectedMs));
    } else {
      beginPlay(track);
    }
  };

  const setAudio = (next: MixerAudioUpdate) => {
    const prev = getAudioState();
    const nextState: MixerAudioState = {
      volume: clampUnit(next.volume, prev.volume),
      muted: next.muted,
      videoVolume: clampUnit(next.videoVolume, prev.videoVolume),
      mutedClipIds: next.mutedClipIds !== undefined ? next.mutedClipIds : prev.mutedClipIds,
      personalMaxVideoDurationSec:
        next.personalMaxVideoDurationSec !== undefined
          ? next.personalMaxVideoDurationSec
          : prev.personalMaxVideoDurationSec,
    };
    audioState = nextState;
    for (const track of [...tracks.values()]) {
      if (tracks.get(track.entryId) !== track) continue;
      const expectedMs = computeTargetPositionMs(track.payload.startAtMs, track.clockOffsetMs, now());
      const { durationMs: effectiveDurationMs } = getEffectiveTrackDurationMs(track.payload, nextState);
      if (track.started && expectedMs >= effectiveDurationMs) {
        stop(track.entryId);
        continue;
      }
      const wasPreloadNone = track.audio.preload === "none";
      const nowMuted = isTrackMuted(track.payload, nextState);
      applyTrackAudio(track);
      if (nowMuted) {
        if (track.started && !track.audio.paused) {
          track.audio.pause();
        }
        continue;
      }
      if (wasPreloadNone) {
        track.audio.preload = "auto";
      }
      if (track.started && expectedMs >= 0 && (wasPreloadNone || track.audio.paused)) {
        resumeAudioContext();
        const targetSec = expectedMs / 1000;
        if (Number.isFinite(targetSec) && targetSec > 0.05) {
          try { track.audio.currentTime = targetSec; } catch { /* retry in drift loop */ }
        }
        track.audio.playbackRate = 1;
        void track.audio.play().catch(() => undefined);
      }
    }
  };

  return {
    prepare,
    start,
    setAudio,
    stop,
    getActiveCount: () => tracks.size,
    suspendIfIdle,
  };
}

export const androidOverlayAudioMixer = createAndroidOverlayAudioMixer();

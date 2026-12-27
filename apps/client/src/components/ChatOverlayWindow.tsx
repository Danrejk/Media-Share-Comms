import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
} from "react";
import type { ChatMessage } from "@media-share/shared";
import { nativeBridge } from "../services/nativeBridge";
import { SOUND_EFFECT_ASSETS, soundEffects } from "../services/soundEffects";
import type { LiveVoiceOverlayEvent } from "../services/nativeBridge";
import {
  loadAudioSettings,
  loadAudioTone,
  loadAuthToken,
  loadServerUrl,
  loadSfxVolume,
} from "../services/storage";
import {
  AUDIO_OUTRO_FADE_SEC,
  computeAudioOutroGainMultiplier,
  hashAudioOutroSeed,
  scheduleWebAudioOutroDegradation,
  shouldApplyAudioOutro,
} from "../utils/audioOutro";
import {
  extractSpeechEnvelopeFromAudioBuffer,
  extractSpeechEnvelopeFromUrl,
  sampleSpeechEnvelopeAtTime,
  type SpeechEnvelopeData,
} from "../utils/audioWaveform";
import { resolveAuthenticatedMediaUrl } from "../utils/mediaLimits";
import {
  AvatarSpeechAnimator,
  sampleWaveformEnergy,
  type SpeechAvatarFrame,
} from "../utils/avatarLipSync";
import {
  createRadioFilterChain,
  ensureSharedRadioAudioContextRunning,
  type RadioFilterChain,
} from "../utils/radioAudioFilter";
import { TalkingAvatar } from "./AvatarImage";
import "../styles/hud-overlays.css";

const IDLE_SPEECH_FRAME: SpeechAvatarFrame = {
  isOpen: false,
  energy: 0,
  translateY: 0,
  scale: 1,
  rotateDeg: 0,
};

const OVERLAY_MESSAGE_MIN_TTL_MS = 7000;
const OVERLAY_MESSAGE_MAX_TTL_MS = 35000;
const OVERLAY_MESSAGE_BASE_MS = 5000;
const OVERLAY_MESSAGE_MS_PER_CHAR = 65;
const OVERLAY_MESSAGE_MS_PER_LINEBREAK = 450;
const OVERLAY_MESSAGE_MAX_COUNTED_LINEBREAKS = 8;
const VOICE_OVERLAY_MIN_TTL_MS = 4500;
const VOICE_OVERLAY_EXIT_BUFFER_MS = 2000;
const FILE_DUCK_VOLUME_MULTIPLIER = 0.25;
const VOX_BAR_COUNT = 24;
const TEXT_AVATAR_BASE_PX = 58;
const TEXT_CONTENT_WIDTH_PX = 365;
const VOX_AVATAR_BASE_PX = 96;
const VOX_CONTENT_WIDTH_PX = 327;
const OVERLAY_AVATAR_MAX_PX = 420;
const CHAT_DISMISS_EXIT_MS = 330;
export const MAX_CHAT_OVERLAY_ITEMS = 24;

function useProportionalAvatarSize(
  contentRef: React.RefObject<HTMLDivElement | null>,
  baseSize: number,
  contentWidthPx: number,
  maxSize: number = OVERLAY_AVATAR_MAX_PX,
): number {
  const [size, setSize] = useState(baseSize);

  useLayoutEffect(() => {
    const el = contentRef.current;
    if (!el) {
      return;
    }
    const update = () => {
      const measured = Math.round(el.offsetHeight || el.getBoundingClientRect().height);
      const viewportW =
        typeof document !== "undefined" && document.documentElement.clientWidth > 0
          ? document.documentElement.clientWidth
          : typeof window !== "undefined"
            ? window.innerWidth
            : 0;
      const viewportCap =
        viewportW > 0
          ? Math.max(baseSize, Math.floor(viewportW - contentWidthPx - 20))
          : maxSize;
      const effectiveMax = Math.min(maxSize, viewportCap);
      const next = Math.max(baseSize, Math.min(effectiveMax, measured));
      setSize((prev) => (prev === next ? prev : next));
    };
    update();
    window.addEventListener("resize", update);
    if (typeof ResizeObserver === "undefined") {
      return () => window.removeEventListener("resize", update);
    }
    const ro = new ResizeObserver(update);
    ro.observe(el);
    return () => {
      ro.disconnect();
      window.removeEventListener("resize", update);
    };
  }, [contentRef, baseSize, contentWidthPx, maxSize]);

  return size;
}

export function isVoiceFileSource(audio: NonNullable<ChatMessage["audio"]>): boolean {
  if (audio.source === "file") {
    return true;
  }
  if (audio.source === "voice") {
    return false;
  }
  const t = audio.title?.trim().toLowerCase() ?? "";
  return t.length > 0 && t !== "głosówka" && t !== "głosówka na żywo";
}

export interface ActiveOverlayAudioIds {
  activeVoxId: string | null;
  activeFileId: string | null;
}

/**
 * Picks the currently playing voice message (`RX·VOX`) and audio file (`RX·FILE`)
 * independently so a long audio file never blocks or silences incoming voice messages.
 * Within each lane, packets still play sequentially in arrival order.
 */
export function selectActiveOverlayAudioIds(
  messages: readonly ChatMessage[],
  completedIds: readonly string[],
): ActiveOverlayAudioIds {
  let activeVoxId: string | null = null;
  let activeFileId: string | null = null;
  for (const msg of messages) {
    if (!msg.audio || completedIds.includes(msg.id)) {
      continue;
    }
    if (isVoiceFileSource(msg.audio)) {
      if (activeFileId === null) {
        activeFileId = msg.id;
      }
    } else if (activeVoxId === null) {
      activeVoxId = msg.id;
    }
    if (activeVoxId !== null && activeFileId !== null) {
      break;
    }
  }
  return { activeVoxId, activeFileId };
}

/**
 * Computes how long a Walkie-Talkie overlay packet remains visible.
 * Voice messages stay visible for their full audio duration plus exit buffer.
 * Text messages scale with character count and line breaks (~15.4 chars/sec HUD
 * reading pace plus glance/animation overhead), clamped between 7s and 35s.
 */
export function computeChatOverlayTtlMs(message: ChatMessage): number {
  if (message.audio) {
    return Math.max(
      VOICE_OVERLAY_MIN_TTL_MS,
      message.audio.durationMs + VOICE_OVERLAY_EXIT_BUFFER_MS,
    );
  }
  const trimmed = message.text.trim();
  const charCount = Array.from(trimmed).length;
  const lineBreaks = Math.min(
    OVERLAY_MESSAGE_MAX_COUNTED_LINEBREAKS,
    (trimmed.match(/\n/g) ?? []).length,
  );
  const readingMs =
    OVERLAY_MESSAGE_BASE_MS +
    charCount * OVERLAY_MESSAGE_MS_PER_CHAR +
    lineBreaks * OVERLAY_MESSAGE_MS_PER_LINEBREAK;
  return Math.max(
    OVERLAY_MESSAGE_MIN_TTL_MS,
    Math.min(OVERLAY_MESSAGE_MAX_TTL_MS, Math.round(readingMs)),
  );
}

export type OverlaySignalTone = "ack" | "call";

export interface OverlaySignalMeta {
  tone: OverlaySignalTone;
  direction: "in" | "out";
  variant?: 1 | 2 | 3;
  ttlMs: number;
}

export type ChatOverlaySignalMessage = ChatMessage & {
  overlaySignal: OverlaySignalMeta;
};

export function getOverlaySignalMeta(
  message: ChatMessage,
): OverlaySignalMeta | undefined {
  const candidate = (message as Partial<ChatOverlaySignalMessage>).overlaySignal;
  if (
    candidate &&
    (candidate.tone === "ack" || candidate.tone === "call") &&
    (candidate.direction === "in" || candidate.direction === "out") &&
    typeof candidate.ttlMs === "number" &&
    candidate.ttlMs > 0
  ) {
    return candidate;
  }
  return undefined;
}

export function getChatOverlayMessageTtlMs(message: ChatMessage): number {
  const signal = getOverlaySignalMeta(message);
  return signal ? signal.ttlMs : computeChatOverlayTtlMs(message);
}

function formatVoiceSec(msOrSec: number, isMs = false): string {
  const totalSec = Math.max(0, Math.round(isMs ? msOrSec / 1000 : msOrSec));
  const min = Math.floor(totalSec / 60);
  const rem = totalSec % 60;
  return `${String(min).padStart(2, "0")}:${String(rem).padStart(2, "0")}`;
}

function resolveVoiceMediaUrl(rawMediaUrl: string): string {
  if (/^https?:\/\//i.test(rawMediaUrl.trim())) {
    return rawMediaUrl.trim();
  }
  return resolveAuthenticatedMediaUrl(
    loadServerUrl(),
    rawMediaUrl,
    loadAuthToken() ?? "",
  );
}

function buildBaselineBars(waveform?: readonly number[]): number[] {
  if (waveform && waveform.length > 0) {
    const out: number[] = [];
    for (let i = 0; i < VOX_BAR_COUNT; i += 1) {
      const idx = Math.min(
        waveform.length - 1,
        Math.floor((i / VOX_BAR_COUNT) * waveform.length),
      );
      out.push(Math.max(0.14, Math.min(1, waveform[idx] ?? 0.3)));
    }
    return out;
  }
  return Array.from({ length: VOX_BAR_COUNT }, (_, i) =>
    Number((0.22 + 0.55 * Math.abs(Math.sin((i + 1) * 0.62))).toFixed(3)),
  );
}

/**
 * Adds a Walkie-Talkie message to the screen overlay stack, deduplicating by `id`
 * and capping the stack to the newest `maxItems` entries.
 */
export function pushWalkieTalkieOverlayItem(
  items: readonly ChatMessage[],
  message: ChatMessage,
  maxItems = MAX_CHAT_OVERLAY_ITEMS,
): ChatMessage[] {
  if (maxItems <= 0) {
    return [];
  }
  if (items.some((item) => item.id === message.id)) {
    return items.slice(-maxItems);
  }
  return [...items, message].slice(-maxItems);
}

function formatBurstTime(iso: string): string {
  const parsed = new Date(iso);
  if (Number.isNaN(parsed.getTime())) {
    return "";
  }
  return parsed.toLocaleTimeString("pl-PL", {
    hour: "2-digit",
    minute: "2-digit",
  });
}

const TYPEWRITER_START_DELAY_MS = 220;
const TYPEWRITER_CHAR_MS = 22;
const TYPEWRITER_MAX_TOTAL_MS = 1300;
const TYPEWRITER_CURSOR_LINGER_MS = 500;

function prefersReducedMotion(): boolean {
  return (
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-reduced-motion: reduce)").matches
  );
}

function TypewriterPacketText({
  text,
  onMouthStateChange,
}: {
  text: string;
  onMouthStateChange?: (isOpen: boolean) => void;
}) {
  const chars = Array.from(text);
  const reduced = prefersReducedMotion();
  const [visibleCount, setVisibleCount] = useState<number>(() =>
    reduced ? chars.length : 0,
  );
  const [showCursor, setShowCursor] = useState<boolean>(
    () => !reduced && chars.length > 0,
  );
  const onMouthRef = useRef(onMouthStateChange);
  onMouthRef.current = onMouthStateChange;

  useEffect(() => {
    const glyphs = Array.from(text);
    if (prefersReducedMotion() || glyphs.length === 0) {
      setVisibleCount(glyphs.length);
      setShowCursor(false);
      onMouthRef.current?.(false);
      return;
    }

    setVisibleCount(0);
    setShowCursor(true);
    onMouthRef.current?.(false);

    let intervalId: number | null = null;
    let cursorTimerId: number | null = null;
    let mouthOpen = false;
    let lastFlipAt = 0;

    const totalMs = Math.min(
      TYPEWRITER_MAX_TOTAL_MS,
      glyphs.length * TYPEWRITER_CHAR_MS,
    );

    const startTimerId = window.setTimeout(() => {
      const startedAt = performance.now();
      setVisibleCount(1);
      const firstChar = glyphs[0] ?? "";
      mouthOpen = /\S/.test(firstChar) && !/[.,!?;:\-–—]/.test(firstChar);
      lastFlipAt = startedAt;
      onMouthRef.current?.(mouthOpen);

      if (glyphs.length <= 1) {
        cursorTimerId = window.setTimeout(() => {
          setShowCursor(false);
          onMouthRef.current?.(false);
        }, Math.min(180, TYPEWRITER_CURSOR_LINGER_MS));
        return;
      }

      intervalId = window.setInterval(() => {
        const now = performance.now();
        const elapsed = now - startedAt;
        const nextCount = Math.min(
          glyphs.length,
          Math.max(1, Math.floor((elapsed / totalMs) * glyphs.length)),
        );
        setVisibleCount(nextCount);

        if (nextCount >= glyphs.length) {
          if (intervalId !== null) {
            window.clearInterval(intervalId);
            intervalId = null;
          }
          mouthOpen = false;
          onMouthRef.current?.(false);
          cursorTimerId = window.setTimeout(() => {
            setShowCursor(false);
          }, TYPEWRITER_CURSOR_LINGER_MS);
        } else {
          const ch = glyphs[nextCount - 1] ?? "";
          if (/[\s.,!?;:\-–—]/.test(ch)) {
            if (mouthOpen) {
              mouthOpen = false;
              lastFlipAt = now;
              onMouthRef.current?.(false);
            }
          } else if (now - lastFlipAt >= 75) {
            mouthOpen = !mouthOpen;
            lastFlipAt = now;
            onMouthRef.current?.(mouthOpen);
          }
        }
      }, TYPEWRITER_CHAR_MS);
    }, TYPEWRITER_START_DELAY_MS);

    return () => {
      window.clearTimeout(startTimerId);
      if (intervalId !== null) {
        window.clearInterval(intervalId);
      }
      if (cursorTimerId !== null) {
        window.clearTimeout(cursorTimerId);
      }
      onMouthRef.current?.(false);
    };
  }, [text]);

  return (
    <span className="hud-chat-text">
      <span className="hud-chat-text-spacer" aria-hidden="true">
        {text}
      </span>
      <span className="hud-chat-text-live">
        {chars.slice(0, visibleCount).join("")}
        {showCursor && (
          <span className="hud-type-cursor" aria-hidden="true">
            _
          </span>
        )}
      </span>
    </span>
  );
}

export function resolveVoiceOverlayAudioAttrs(params: {
  isFileSource: boolean;
  shouldPlay: boolean;
  useRawAudioFallback: boolean;
  resolvedUrl: string;
}): { src: string | undefined; preload: "none" | "metadata" | "auto" } {
  return {
    src:
      params.isFileSource || params.useRawAudioFallback
        ? params.resolvedUrl
        : undefined,
    preload: params.isFileSource
      ? params.shouldPlay
        ? "auto"
        : "metadata"
      : "none",
  };
}

interface TacticalVoicePacketBodyProps {
  message: ChatMessage;
  shouldPlay: boolean;
  ducked?: boolean;
  onPlaybackEnded: (messageId: string) => void;
  onSpeechFrame?: (frame: SpeechAvatarFrame) => void;
}

function TacticalVoicePacketBody({
  message,
  shouldPlay,
  ducked = false,
  onPlaybackEnded,
  onSpeechFrame,
}: TacticalVoicePacketBodyProps) {
  const audio = message.audio!;
  const isFileSource = isVoiceFileSource(audio);
  const duckedRef = useRef(ducked);
  duckedRef.current = ducked;
  const waveformBars = useRef<number[]>(buildBaselineBars(audio.waveform));
  const [currentSec, setCurrentSec] = useState(0);
  const [durationSec, setDurationSec] = useState(audio.durationMs / 1000);
  const durationSecRef = useRef(audio.durationMs / 1000);
  const lastReportedSecRef = useRef(0);
  const [playState, setPlayState] = useState<"queued" | "playing" | "ended">(
    shouldPlay ? "playing" : "queued",
  );
  const [useRawAudioFallback, setUseRawAudioFallback] = useState(false);
  const [pulsePhase, setPulsePhase] = useState(0);

  const audioRef = useRef<HTMLAudioElement | null>(null);
  const rafRef = useRef<number | null>(null);
  const endedReportedRef = useRef(false);
  const outroSeedRef = useRef(hashAudioOutroSeed(message.id));
  const outroGainRef = useRef(1);
  const radioModeRef = useRef<{
    active: boolean;
    ctx: AudioContext | null;
    source: AudioBufferSourceNode | null;
    outroFilter: BiquadFilterNode | null;
    outroGain: GainNode | null;
    chain: RadioFilterChain | null;
    safetyTimer: number | null;
    startedAtCtxSec: number;
    durationSec: number;
  }>({
    active: false,
    ctx: null,
    source: null,
    outroFilter: null,
    outroGain: null,
    chain: null,
    safetyTimer: null,
    startedAtCtxSec: 0,
    durationSec: 0,
  });
  const animatorRef = useRef(new AvatarSpeechAnimator());
  const speechEnvelopeRef = useRef<SpeechEnvelopeData | null>(null);
  const onSpeechFrameRef = useRef(onSpeechFrame);
  onSpeechFrameRef.current = onSpeechFrame;

  const resolvedUrl = resolveVoiceMediaUrl(audio.mediaUrl);

  const reportEnded = useCallback(() => {
    if (endedReportedRef.current) {
      return;
    }
    endedReportedRef.current = true;
    soundEffects.setSfxVolume(loadSfxVolume());
    soundEffects.playMessageOut();
    setPlayState("ended");
    onPlaybackEnded(message.id);
  }, [message.id, onPlaybackEnded]);
  const reportEndedRef = useRef(reportEnded);
  reportEndedRef.current = reportEnded;

  // Apply user's saved volume & mute settings (ducking file audio when a voice message plays)
  useEffect(() => {
    const syncVolume = () => {
      const settings = loadAudioSettings();
      const baseVol = Math.max(0, Math.min(1, settings.volume));
      const effectiveVol =
        isFileSource && duckedRef.current
          ? baseVol * FILE_DUCK_VOLUME_MULTIPLIER
          : baseVol;
      if (radioModeRef.current.active && radioModeRef.current.chain) {
        radioModeRef.current.chain.setVolume(baseVol, settings.muted);
      }
      const el = audioRef.current;
      if (!el) {
        return;
      }
      el.muted = settings.muted;
      el.volume = effectiveVol * outroGainRef.current;
    };
    syncVolume();
    window.addEventListener("storage", syncVolume);
    return () => {
      window.removeEventListener("storage", syncVolume);
    };
  }, [isFileSource, ducked]);

  // Start playback when it is this packet's turn in the sequential queue.
  // - For `audio.source === "voice"`: decode via fetch + AudioContext and route through
  //   the Tactical HUD radio filter (with automatic fallback to raw <audio> if WebView2
  //   blocks AudioContext or decoding fails).
  // - For `audio.source === "file"`: ALWAYS play raw <audio> cleanly in hi-fi.
  useEffect(() => {
    const el = audioRef.current;
    if (!el || !shouldPlay || endedReportedRef.current) {
      return;
    }

    let cancelled = false;

    const startRawElementFallback = () => {
      const elRef = audioRef.current;
      if (cancelled || endedReportedRef.current || !elRef) {
        return;
      }
      if (!isFileSource) {
        setUseRawAudioFallback(true);
        if (elRef.getAttribute("src") !== resolvedUrl) {
          elRef.src = resolvedUrl;
        }
        if (!speechEnvelopeRef.current && onSpeechFrameRef.current) {
          void extractSpeechEnvelopeFromUrl(resolvedUrl, 30).then((env) => {
            if (!cancelled && env) {
              speechEnvelopeRef.current = env;
            }
          });
        }
      }
      const settings = loadAudioSettings();
      const baseVol = Math.max(0, Math.min(1, settings.volume));
      elRef.muted = settings.muted;
      elRef.volume =
        isFileSource && duckedRef.current
          ? baseVol * FILE_DUCK_VOLUME_MULTIPLIER
          : baseVol;
      setPlayState("playing");
      void elRef.play().catch(() => {
        // Retry once audio is ready if initial play raced with loading
      });
    };

    const stopRadioPlayback = () => {
      const r = radioModeRef.current;
      if (r.safetyTimer !== null) {
        window.clearTimeout(r.safetyTimer);
        r.safetyTimer = null;
      }
      if (r.source) {
        r.source.onended = null;
        try {
          r.source.stop();
        } catch {
          // Ignore already stopped source.
        }
        try {
          r.source.disconnect();
        } catch {
          // Ignore disconnect errors.
        }
        try {
          r.source.buffer = null;
        } catch {
          // Ignore buffer cleanup errors.
        }
        r.source = null;
      }
      if (r.outroFilter) {
        try {
          r.outroFilter.disconnect();
        } catch {
          // Ignore disconnect errors.
        }
        r.outroFilter = null;
      }
      if (r.outroGain) {
        try {
          r.outroGain.disconnect();
        } catch {
          // Ignore disconnect errors.
        }
        r.outroGain = null;
      }
      r.chain?.dispose();
      r.chain = null;
      // Never close the shared singleton AudioContext — keep it alive for queued packets.
      r.ctx = null;
      r.active = false;
    };

    const attemptPlayWithRadioFilter = async () => {
      const ctx = await ensureSharedRadioAudioContextRunning();
      if (!ctx || cancelled || endedReportedRef.current) {
        startRawElementFallback();
        return;
      }
      try {
        const res = await fetch(resolvedUrl);
        if (!res.ok || cancelled || endedReportedRef.current) {
          startRawElementFallback();
          return;
        }
        const arrayBuf = await res.arrayBuffer();
        const decoded = await ctx.decodeAudioData(arrayBuf);
        if (cancelled || endedReportedRef.current) {
          return;
        }
        if (onSpeechFrameRef.current) {
          speechEnvelopeRef.current = extractSpeechEnvelopeFromAudioBuffer(
            decoded,
            30,
            resolvedUrl,
          );
        }
        if (ctx.state !== "running") {
          startRawElementFallback();
          return;
        }

        const settings = loadAudioSettings();
        const chain = createRadioFilterChain(
          ctx,
          { volume: settings.volume, muted: settings.muted, tone: loadAudioTone() },
          { enableCarrierNoise: true, destination: ctx.destination },
        );
        const source = ctx.createBufferSource();
        source.buffer = decoded;

        const resolvedDur =
          Number.isFinite(decoded.duration) && decoded.duration > 0
            ? decoded.duration
            : durationSecRef.current;
        durationSecRef.current = resolvedDur;
        setDurationSec(resolvedDur);
        lastReportedSecRef.current = 0;
        setCurrentSec(0);

        let outroFilter: BiquadFilterNode | null = null;
        let outroGain: GainNode | null = null;
        if (shouldApplyAudioOutro(resolvedDur)) {
          outroFilter = ctx.createBiquadFilter();
          outroFilter.type = "lowpass";
          outroFilter.frequency.setValueAtTime(18_000, ctx.currentTime);
          outroFilter.Q.setValueAtTime(0.9, ctx.currentTime);
          outroGain = ctx.createGain();
          outroGain.gain.setValueAtTime(1, ctx.currentTime);
          source.connect(outroFilter);
          outroFilter.connect(outroGain);
          outroGain.connect(chain.input);
          scheduleWebAudioOutroDegradation({
            ctx,
            gainNode: outroGain,
            filterNode: outroFilter,
            startAtCtxSec: ctx.currentTime,
            durationSec: resolvedDur,
            seed: outroSeedRef.current,
          });
        } else {
          source.connect(chain.input);
        }

        const safetyMs = Math.max(
          500,
          Math.min(180_000, Math.ceil(resolvedDur * 1000) + 450),
        );
        const safetyTimer = window.setTimeout(() => {
          if (cancelled || endedReportedRef.current) {
            return;
          }
          stopRadioPlayback();
          reportEndedRef.current();
        }, safetyMs);

        radioModeRef.current = {
          active: true,
          ctx,
          source,
          outroFilter,
          outroGain,
          chain,
          safetyTimer,
          startedAtCtxSec: ctx.currentTime,
          durationSec: resolvedDur,
        };
        chain.setNoiseActive(true);
        setPlayState("playing");

        source.onended = () => {
          if (cancelled) {
            return;
          }
          stopRadioPlayback();
          reportEndedRef.current();
        };
        source.start(0);
      } catch {
        stopRadioPlayback();
        startRawElementFallback();
      }
    };

    if (!isFileSource) {
      void attemptPlayWithRadioFilter();
      return () => {
        cancelled = true;
        stopRadioPlayback();
      };
    }

    const handleCanPlay = () => {
      if (audioRef.current && audioRef.current.paused && !endedReportedRef.current) {
        startRawElementFallback();
      }
    };

    el.addEventListener("canplay", handleCanPlay);
    startRawElementFallback();

    return () => {
      cancelled = true;
      el.removeEventListener("canplay", handleCanPlay);
    };
  }, [shouldPlay, isFileSource, resolvedUrl]);

  // Subtle living shimmer on the actual recorded waveform bars + lip-sync animation while playing
  useEffect(() => {
    if (playState !== "playing") {
      onSpeechFrameRef.current?.(animatorRef.current.reset(performance.now()));
      return;
    }
    const reduced = prefersReducedMotion();
    const speechWaveform =
      audio.waveform && audio.waveform.length > 0
        ? audio.waveform
        : waveformBars.current;
    animatorRef.current.reset(performance.now());
    let lastPulseAt = 0;

    const tick = (now: number) => {
      if (!reduced && now - lastPulseAt >= 50) {
        lastPulseAt = now;
        setPulsePhase(now / 260);
      }
      const el = audioRef.current;
      const radio = radioModeRef.current;
      const isRadioActive = radio.active && radio.ctx !== null;
      const totalDur = isRadioActive
        ? radio.durationSec || durationSec
        : el && Number.isFinite(el.duration) && el.duration > 0
          ? el.duration
          : durationSec;
      const liveTime = isRadioActive
        ? Math.max(0, radio.ctx!.currentTime - radio.startedAtCtxSec)
        : el
          ? el.currentTime
          : currentSec;
      if (isRadioActive) {
        const clampedSec = Math.min(totalDur, liveTime);
        if (Math.abs(clampedSec - lastReportedSecRef.current) >= 0.08) {
          lastReportedSecRef.current = clampedSec;
          setCurrentSec(clampedSec);
        }
      } else if (el && shouldApplyAudioOutro(totalDur)) {
        const remainingSec = totalDur - liveTime;
        const mult =
          remainingSec <= AUDIO_OUTRO_FADE_SEC
            ? computeAudioOutroGainMultiplier(remainingSec, outroSeedRef.current)
            : 1;
        outroGainRef.current = mult;
        const settings = loadAudioSettings();
        const baseVol = Math.max(0, Math.min(1, settings.volume));
        const effectiveVol =
          isFileSource && duckedRef.current
            ? baseVol * FILE_DUCK_VOLUME_MULTIPLIER
            : baseVol;
        el.volume = effectiveVol * mult;
      }
      const liveProgress =
        totalDur > 0 ? Math.max(0, Math.min(1, liveTime / totalDur)) : 0;
      const isAudiblyPlaying = isRadioActive
        ? true
        : el
          ? !el.paused && !el.ended
          : true;
      const pcmEnvelope = speechEnvelopeRef.current;
      const level = pcmEnvelope
        ? sampleSpeechEnvelopeAtTime(pcmEnvelope, liveTime)
        : sampleWaveformEnergy(speechWaveform, liveProgress);
      const frame = animatorRef.current.step(
        level,
        now,
        isAudiblyPlaying,
        pcmEnvelope !== null,
      );
      onSpeechFrameRef.current?.(frame);
      rafRef.current = window.requestAnimationFrame(tick);
    };
    rafRef.current = window.requestAnimationFrame(tick);
    return () => {
      if (rafRef.current !== null) {
        window.cancelAnimationFrame(rafRef.current);
        rafRef.current = null;
      }
      onSpeechFrameRef.current?.(animatorRef.current.reset(performance.now()));
    };
  }, [playState, audio.waveform, durationSec]);

  useEffect(() => {
    return () => {
      if (rafRef.current !== null) {
        window.cancelAnimationFrame(rafRef.current);
      }
      const el = audioRef.current;
      if (el) {
        el.pause();
        el.onloadedmetadata = null;
        el.ontimeupdate = null;
        el.onended = null;
        el.onerror = null;
        el.removeAttribute("src");
        el.load();
      }
    };
  }, []);

  const audioAttrs = resolveVoiceOverlayAudioAttrs({
    isFileSource,
    shouldPlay,
    useRawAudioFallback,
    resolvedUrl,
  });

  const progressRatio =
    playState === "ended"
      ? 1
      : durationSec > 0
        ? Math.max(0, Math.min(1, currentSec / durationSec))
        : 0;
  const progressPct = progressRatio * 100;
  const playheadIdx = Math.min(
    waveformBars.current.length - 1,
    Math.floor(progressRatio * waveformBars.current.length),
  );
  const caption =
    message.text.trim().length > 0
      ? message.text.trim()
      : audio.title && audio.title.trim().toLowerCase() !== "głosówka"
        ? audio.title.trim()
        : "";
  const modeLabel = isFileSource ? "FILE" : "VOX";

  return (
    <div className="hud-vox-body">
      <audio
        ref={audioRef}
        src={audioAttrs.src}
        preload={audioAttrs.preload}
        onLoadedMetadata={(e) => {
          const d = e.currentTarget.duration;
          if (Number.isFinite(d) && d > 0) {
            durationSecRef.current = d;
            setDurationSec(d);
          }
        }}
        onTimeUpdate={(e) => {
          if (!radioModeRef.current.active) {
            setCurrentSec(e.currentTarget.currentTime);
          }
        }}
        onEnded={() => {
          if (!radioModeRef.current.active) {
            reportEnded();
          }
        }}
        onError={() => {
          if (!radioModeRef.current.active) {
            reportEnded();
          }
        }}
      />

      <div className="hud-vox-telemetry">
        <span className="hud-vox-status">
          <span
            className={`hud-vox-dot${playState === "playing" ? " is-live" : ""}`}
            aria-hidden="true"
          />
          {playState === "playing"
            ? `${modeLabel} ACTIVE`
            : playState === "queued"
              ? `${modeLabel} QUEUED`
              : `${modeLabel} COMPLETE`}
        </span>
        <span className="hud-vox-time">
          {formatVoiceSec(currentSec)} / {formatVoiceSec(durationSec)}
        </span>
      </div>

      <div
        className={`hud-vox-visualizer${playState === "playing" ? " is-live" : ""}`}
        aria-hidden="true"
      >
        <div className="hud-vox-scanline" />
        {waveformBars.current.map((baseVal, idx) => {
          const isPassed = idx / waveformBars.current.length <= progressRatio;
          const distFromHead = Math.abs(idx - playheadIdx);
          const subtleBreath =
            playState === "playing"
              ? distFromHead === 0
                ? 1 + 0.16 * Math.abs(Math.sin(pulsePhase * 1.4))
                : distFromHead === 1
                  ? 1 + 0.08 * Math.abs(Math.sin(pulsePhase + idx * 0.5))
                  : 1 + 0.03 * Math.sin(pulsePhase * 0.8 + idx * 0.4)
              : 1;
          const heightPct = Math.max(
            14,
            Math.min(100, Math.round(baseVal * subtleBreath * 100)),
          );
          return (
            <span
              key={idx}
              className={`hud-vox-bar${isPassed ? " is-passed" : ""}${
                playState === "playing" && distFromHead === 0 ? " is-head" : ""
              }`}
              style={{ height: `${heightPct}%` }}
            />
          );
        })}
      </div>

      <div className="hud-vox-progress-track" aria-hidden="true">
        <div
          className="hud-vox-progress-fill"
          style={{ width: `${progressPct}%` }}
        />
      </div>

      {caption && <div className="hud-vox-caption">{caption}</div>}
    </div>
  );
}

function TacticalTextPacketCard({
  message,
  timeStr,
}: {
  message: ChatMessage;
  timeStr: string;
}) {
  const [mouthOpen, setMouthOpen] = useState(false);
  const contentColRef = useRef<HTMLDivElement | null>(null);
  const avatarSize = useProportionalAvatarSize(
    contentColRef,
    TEXT_AVATAR_BASE_PX,
    TEXT_CONTENT_WIDTH_PX,
  );

  const frame: SpeechAvatarFrame = {
    isOpen: mouthOpen,
    energy: mouthOpen ? 0.5 : 0,
    translateY: 0,
    scale: 1,
    rotateDeg: 0,
  };

  const reduced = prefersReducedMotion();

  return (
    <div className="hud-packet-inner hud-packet-inner--vox">
      <TalkingAvatar
        closedUrl={message.sender.avatarClosedUrl}
        openUrl={message.sender.avatarOpenUrl}
        alt={message.sender.username}
        frame={frame}
        tone="amber"
        reducedMotion={reduced}
        className="hud-text-avatar-slot"
        style={{ width: avatarSize, minHeight: avatarSize }}
      />
      <div
        ref={contentColRef}
        className="hud-vox-content-col hud-text-content-col"
      >
        <div className="hud-packet-header-wrap">
          <header className="hud-packet-header">
            <span className="hud-rx-tag">RX</span>
            {timeStr && <span className="hud-packet-time">// {timeStr}</span>}
            <span className="hud-packet-sender">{message.sender.username}</span>
          </header>
        </div>
        <div className="hud-packet-body-wrap">
          <TypewriterPacketText
            key={message.id}
            text={message.text}
            onMouthStateChange={setMouthOpen}
          />
        </div>
        <div className="hud-packet-ttl-slot" aria-hidden="true">
          <div className="hud-packet-ttl-track">
            <div className="hud-packet-ttl-bar" />
          </div>
        </div>
      </div>
    </div>
  );
}

function TacticalSignalPacketCard({
  message,
  timeStr,
}: {
  message: ChatOverlaySignalMessage;
  timeStr: string;
}) {
  const meta = message.overlaySignal;
  const isCall = meta.tone === "call";
  const variant = meta.variant ?? 1;
  const contentColRef = useRef<HTMLDivElement | null>(null);
  const avatarSize = useProportionalAvatarSize(
    contentColRef,
    TEXT_AVATAR_BASE_PX,
    TEXT_CONTENT_WIDTH_PX,
  );
  const reduced = prefersReducedMotion();
  const [mouthOpen, setMouthOpen] = useState(false);
  const [callFrame, setCallFrame] = useState<SpeechAvatarFrame>(IDLE_SPEECH_FRAME);
  const callAnimatorRef = useRef(new AvatarSpeechAnimator());
  const callEnvelopeRef = useRef<SpeechEnvelopeData | null>(null);

  // Lip-sync the CALL avatar to the real ringtone audio envelope (with a rhythmic
  // fallback until the asset decodes or if decoding is unavailable).
  useEffect(() => {
    setCallFrame(IDLE_SPEECH_FRAME);
    callEnvelopeRef.current = null;
    if (!isCall) {
      return;
    }
    const soundId = variant === 2 ? "call2" : variant === 3 ? "call3" : "call1";
    const soundUrl = SOUND_EFFECT_ASSETS[soundId];
    let cancelled = false;
    void extractSpeechEnvelopeFromUrl(soundUrl, 30)
      .then((env) => {
        if (!cancelled && env) {
          callEnvelopeRef.current = env;
        }
      })
      .catch(() => {
        // Rhythmic fallback animation still runs.
      });

    if (reduced) {
      return () => {
        cancelled = true;
      };
    }

    const fallbackDurationSec = variant === 2 ? 2.368 : variant === 3 ? 2.1 : 3.826;
    let rafId: number | null = null;
    let prevFrame: SpeechAvatarFrame = IDLE_SPEECH_FRAME;
    const isSameSpeechFrame = (a: SpeechAvatarFrame, b: SpeechAvatarFrame) =>
      a.isOpen === b.isOpen &&
      Math.round(a.energy * 100) === Math.round(b.energy * 100) &&
      Math.round(a.translateY * 100) === Math.round(b.translateY * 100) &&
      Math.round(a.scale * 1000) === Math.round(b.scale * 1000) &&
      Math.round(a.rotateDeg * 100) === Math.round(b.rotateDeg * 100);
    const startedAt = performance.now();
    callAnimatorRef.current.reset(startedAt);

    const tick = (now: number) => {
      if (cancelled) {
        return;
      }
      const elapsedSec = Math.max(0, (now - startedAt) / 1000);
      const envelope = callEnvelopeRef.current;
      const durationSec = envelope?.durationSec ?? fallbackDurationSec;
      const active = elapsedSec <= durationSec + 0.06;
      let level = 0;
      if (active) {
        if (envelope) {
          level = sampleSpeechEnvelopeAtTime(envelope, elapsedSec);
        } else {
          const speed = variant === 2 ? 15 : variant === 3 ? 19 : 11;
          const wave = Math.abs(Math.sin(elapsedSec * speed));
          const gate =
            variant === 1
              ? elapsedSec % 1.05 < 0.78
                ? 1
                : 0.18
              : variant === 2
                ? elapsedSec % 0.72 < 0.5
                  ? 1
                  : 0.22
                : elapsedSec % 0.6 < 0.4
                  ? 1
                  : 0.18;
          level = Math.max(0.08, wave * gate);
        }
      }
      const nextFrame = callAnimatorRef.current.step(
        level,
        now,
        active,
        true,
      );
      if (!isSameSpeechFrame(prevFrame, nextFrame)) {
        prevFrame = nextFrame;
        setCallFrame(nextFrame);
      }
      if (elapsedSec <= durationSec + 0.4) {
        rafId = window.requestAnimationFrame(tick);
      } else {
        rafId = null;
        if (!isSameSpeechFrame(prevFrame, IDLE_SPEECH_FRAME)) {
          prevFrame = IDLE_SPEECH_FRAME;
          setCallFrame(IDLE_SPEECH_FRAME);
        }
      }
    };
    rafId = window.requestAnimationFrame(tick);

    return () => {
      cancelled = true;
      if (rafId !== null) {
        window.cancelAnimationFrame(rafId);
      }
      callAnimatorRef.current.reset(performance.now());
      setCallFrame(IDLE_SPEECH_FRAME);
    };
  }, [isCall, variant, message.id]);

  const frame: SpeechAvatarFrame = isCall
    ? callFrame
    : {
        isOpen: mouthOpen,
        energy: mouthOpen ? 0.45 : 0,
        translateY: 0,
        scale: 1,
        rotateDeg: 0,
      };

  const barCount = isCall ? 22 : 15;
  const bars = Array.from({ length: barCount }, (_, index) => {
    const wave = isCall
      ? Math.abs(Math.sin((index + 1) * 0.72))
      : Math.abs(Math.sin((index + 1) * 0.55 + 0.4));
    return isCall
      ? 26 + Math.round(wave * 72)
      : 16 + Math.round(wave * 44);
  });

  const tag = `${meta.direction === "out" ? "TX" : "RX"}·${
    isCall ? `CALL ${variant}` : "ACK"
  }`;

  return (
    <div className="hud-packet-inner hud-packet-inner--vox">
      <TalkingAvatar
        closedUrl={message.sender.avatarClosedUrl}
        openUrl={message.sender.avatarOpenUrl}
        alt={message.sender.username}
        frame={frame}
        tone="amber"
        reducedMotion={reduced}
        className="hud-text-avatar-slot hud-signal-avatar"
        style={{ width: avatarSize, minHeight: avatarSize }}
      />
      <div
        ref={contentColRef}
        className="hud-vox-content-col hud-text-content-col"
      >
        <div className="hud-packet-header-wrap">
          <header className="hud-packet-header">
            <span className="hud-rx-tag hud-signal-tag">{tag}</span>
            {timeStr && <span className="hud-packet-time">// {timeStr}</span>}
            <span className="hud-packet-sender">{message.sender.username}</span>
          </header>
        </div>
        <div className="hud-packet-body-wrap">
          <div className="hud-signal-body">
            <div className="hud-signal-telemetry">
              <span className="hud-signal-status">
                <span className="hud-signal-dot" aria-hidden="true" />
                {isCall ? "WYWOŁANIE KANAŁU" : "POTWIERDZENIE ODBIORU"}
              </span>
              <span className="hud-signal-variant">
                {isCall ? `CALL ${variant}` : "ACK"}
              </span>
            </div>
            <div
              className={`hud-signal-visualizer${isCall ? " is-call" : " is-ack"}`}
              aria-hidden="true"
            >
              {bars.map((peak, index) => (
                <span
                  key={index}
                  className="hud-signal-bar"
                  style={
                    {
                      "--bar-h": `${peak}%`,
                      "--bar-i": index,
                    } as CSSProperties
                  }
                />
              ))}
            </div>
            <div className="hud-signal-text">
              <TypewriterPacketText
                key={message.id}
                text={message.text}
                onMouthStateChange={setMouthOpen}
              />
            </div>
          </div>
        </div>
        <div className="hud-packet-ttl-slot" aria-hidden="true">
          <div className="hud-packet-ttl-track">
            <div className="hud-packet-ttl-bar" />
          </div>
        </div>
      </div>
    </div>
  );
}

function TacticalVoxPacketCard({
  message,
  timeStr,
  shouldPlay,
  onPlaybackEnded,
}: {
  message: ChatMessage;
  timeStr: string;
  shouldPlay: boolean;
  onPlaybackEnded: (id: string) => void;
}) {
  const [speechFrame, setSpeechFrame] = useState<SpeechAvatarFrame>(IDLE_SPEECH_FRAME);
  const contentColRef = useRef<HTMLDivElement | null>(null);
  const avatarSize = useProportionalAvatarSize(
    contentColRef,
    VOX_AVATAR_BASE_PX,
    VOX_CONTENT_WIDTH_PX,
  );
  const reduced = prefersReducedMotion();

  return (
    <div className="hud-packet-inner hud-packet-inner--vox">
      <TalkingAvatar
        closedUrl={message.sender.avatarClosedUrl}
        openUrl={message.sender.avatarOpenUrl}
        alt={message.sender.username}
        frame={speechFrame}
        tone="amber"
        reducedMotion={reduced}
        className="hud-vox-avatar-slot"
        style={{ width: avatarSize, minHeight: avatarSize }}
      />
      <div ref={contentColRef} className="hud-vox-content-col">
        <div className="hud-packet-header-wrap">
          <header className="hud-packet-header">
            <span className="hud-rx-tag hud-rx-tag--vox">RX·VOX</span>
            {timeStr && <span className="hud-packet-time">// {timeStr}</span>}
            <span className="hud-packet-sender">{message.sender.username}</span>
            {message.audio && (
              <span className="hud-vox-duration">
                {formatVoiceSec(message.audio.durationMs, true)}
              </span>
            )}
          </header>
        </div>
        <div className="hud-packet-body-wrap">
          <TacticalVoicePacketBody
            key={message.id}
            message={message}
            shouldPlay={shouldPlay}
            onPlaybackEnded={onPlaybackEnded}
            onSpeechFrame={setSpeechFrame}
          />
        </div>
        <div className="hud-packet-ttl-slot" aria-hidden="true">
          <div className="hud-packet-ttl-track">
            <div className="hud-packet-ttl-bar" />
          </div>
        </div>
      </div>
    </div>
  );
}

export interface ActiveLiveVoiceCard {
  streamId: string;
  senderUsername: string;
  senderAvatarClosedUrl?: string | null;
  senderAvatarOpenUrl?: string | null;
  startedAtMs: number;
  micLevel: number;
}

function LiveVoicePacketCard({ item }: { item: ActiveLiveVoiceCard }) {
  const [elapsedSec, setElapsedSec] = useState(0);
  const [speechFrame, setSpeechFrame] = useState<SpeechAvatarFrame>(IDLE_SPEECH_FRAME);
  const micLevelRef = useRef(item.micLevel);
  micLevelRef.current = item.micLevel;
  const animatorRef = useRef(new AvatarSpeechAnimator());
  const reduced = prefersReducedMotion();

  useEffect(() => {
    const update = () => {
      setElapsedSec(Math.max(0, (Date.now() - item.startedAtMs) / 1000));
    };
    update();
    const id = window.setInterval(update, 160);
    return () => window.clearInterval(id);
  }, [item.startedAtMs]);

  useEffect(() => {
    let rafId: number | null = null;
    let prevFrame: SpeechAvatarFrame = IDLE_SPEECH_FRAME;
    animatorRef.current.reset(performance.now());
    const tick = (now: number) => {
      const frame = animatorRef.current.step(micLevelRef.current, now, true, true);
      if (
        prevFrame.isOpen !== frame.isOpen ||
        Math.round(prevFrame.energy * 100) !== Math.round(frame.energy * 100) ||
        Math.round(prevFrame.translateY * 100) !== Math.round(frame.translateY * 100) ||
        Math.round(prevFrame.scale * 1000) !== Math.round(frame.scale * 1000) ||
        Math.round(prevFrame.rotateDeg * 100) !== Math.round(frame.rotateDeg * 100)
      ) {
        prevFrame = frame;
        setSpeechFrame(frame);
      }
      rafId = window.requestAnimationFrame(tick);
    };
    rafId = window.requestAnimationFrame(tick);
    return () => {
      if (rafId !== null) {
        window.cancelAnimationFrame(rafId);
      }
      setSpeechFrame(IDLE_SPEECH_FRAME);
    };
  }, [item.streamId]);

  const level = Math.max(0.08, Math.min(1, item.micLevel));
  const timeStr = formatBurstTime(new Date(item.startedAtMs).toISOString());

  return (
    <div className="hud-chat-exit-wrap" style={{ "--hud-ttl-ms": "600000ms" } as CSSProperties}>
      <span
        className="hud-packet-signal-bar"
        aria-hidden="true"
        style={{ backgroundColor: "#e55248", boxShadow: "0 0 8px rgba(229, 82, 72, 0.85)" }}
      />
      <div className="hud-chat-card-enter">
        <article
          className="hud-packet-shell"
          style={{
            borderColor: "rgba(229, 82, 72, 0.58)",
            boxShadow: "0 0 18px rgba(229, 82, 72, 0.24)",
          }}
        >
          <div className="hud-packet-inner hud-packet-inner--vox">
            <TalkingAvatar
              closedUrl={item.senderAvatarClosedUrl}
              openUrl={item.senderAvatarOpenUrl}
              alt={item.senderUsername}
              frame={speechFrame}
              tone="live"
              reducedMotion={reduced}
              className="hud-vox-avatar-slot"
            />
            <div className="hud-vox-content-col">
              <div className="hud-packet-header-wrap">
                <header className="hud-packet-header">
                  <span
                    className="hud-rx-tag hud-rx-tag--vox"
                    style={{
                      color: "#ff9b93",
                      borderColor: "rgba(229, 82, 72, 0.65)",
                      backgroundColor: "rgba(229, 82, 72, 0.2)",
                    }}
                  >
                    RX·VOX
                  </span>
                  {timeStr && (
                    <span className="hud-packet-time">// {timeStr}</span>
                  )}
                  <span className="hud-packet-sender">{item.senderUsername}</span>
                  <span className="hud-vox-duration" style={{ color: "#ff9b93" }}>
                    {formatVoiceSec(elapsedSec)}
                  </span>
                </header>
              </div>
              <div className="hud-packet-body-wrap">
                <div className="hud-vox-body">
                  <div className="hud-vox-telemetry">
                    <span className="hud-vox-status" style={{ color: "#ff9b93" }}>
                      <span
                        className="hud-vox-dot is-live"
                        aria-hidden="true"
                        style={{
                          backgroundColor: "#e55248",
                          boxShadow: "0 0 8px rgba(229, 82, 72, 0.9)",
                        }}
                      />
                      VOX LIVE
                    </span>
                    <span className="hud-vox-time" style={{ color: "#ff9b93" }}>
                      {formatVoiceSec(elapsedSec)}
                    </span>
                  </div>

                  <div
                    className="hud-vox-visualizer is-live"
                    aria-hidden="true"
                    style={{ borderColor: "rgba(229, 82, 72, 0.35)" }}
                  >
                    <div
                      className="hud-vox-scanline"
                      style={{ background: "rgba(229, 82, 72, 0.2)" }}
                    />
                    {Array.from({ length: VOX_BAR_COUNT }, (_, idx) => {
                      const weight =
                        0.3 +
                        0.7 * Math.abs(Math.sin((idx + 1) * 0.68 + elapsedSec * 6));
                      const heightPct = Math.max(
                        14,
                        Math.min(100, Math.round(level * weight * 115)),
                      );
                      return (
                        <span
                          key={idx}
                          className="hud-vox-bar is-passed"
                          style={{
                            height: `${heightPct}%`,
                            backgroundColor: heightPct > 72 ? "#ff7b72" : "#e55248",
                            boxShadow:
                              heightPct > 72
                                ? "0 0 6px rgba(255, 123, 114, 0.75)"
                                : undefined,
                          }}
                        />
                      );
                    })}
                  </div>

                  <div
                    className="hud-vox-progress-track"
                    aria-hidden="true"
                    style={{ backgroundColor: "rgba(229, 82, 72, 0.2)" }}
                  >
                    <div
                      className="hud-vox-progress-fill"
                      style={{
                        width: "100%",
                        backgroundColor: "#e55248",
                      }}
                    />
                  </div>
                </div>
              </div>
              <div className="hud-packet-ttl-slot" aria-hidden="true">
                <div
                  className="hud-packet-ttl-track"
                  style={{ backgroundColor: "rgba(229, 82, 72, 0.18)" }}
                >
                  <div
                    className="hud-packet-ttl-bar"
                    style={{ backgroundColor: "#e55248", width: "100%" }}
                  />
                </div>
              </div>
            </div>
          </div>
        </article>
      </div>
    </div>
  );
}

interface WalkieTalkieOverlayStackProps {
  messages: readonly ChatMessage[];
  liveVoices?: readonly ActiveLiveVoiceCard[];
  standalone?: boolean;
  onPruneOldest?: (messageId: string) => void;
  onDismissStart?: (messageId: string) => void;
  onDismissMessage?: (messageId: string) => void;
}

/**
 * Bottom-right Tactical Comms Packet stack for Walkie-Talkie text & voice messages.
 * Supports both standalone Tauri click-through window and browser fallback.
 * Messages stack up to the full screen height and only prune the oldest item
 * once the stack exceeds the available viewport height.
 */
export function WalkieTalkieOverlayStack({
  messages,
  liveVoices = [],
  standalone = false,
  onPruneOldest,
  onDismissStart,
  onDismissMessage,
}: WalkieTalkieOverlayStackProps) {
  const [completedVoiceIds, setCompletedVoiceIds] = useState<string[]>([]);
  const [dismissingIds, setDismissingIds] = useState<string[]>([]);
  const dismissTimersRef = useRef<Map<string, number>>(new Map());
  const audioExitTimersRef = useRef<Map<string, number>>(new Map());
  const stackRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    const timers = dismissTimersRef.current;
    const audioTimers = audioExitTimersRef.current;
    return () => {
      for (const timerId of timers.values()) {
        window.clearTimeout(timerId);
      }
      timers.clear();
      for (const timerId of audioTimers.values()) {
        window.clearTimeout(timerId);
      }
      audioTimers.clear();
    };
  }, []);

  // Drop stale timers once a message is removed from `messages`
  useEffect(() => {
    const activeSet = new Set(messages.map((m) => m.id));
    for (const [id, timerId] of audioExitTimersRef.current.entries()) {
      if (!activeSet.has(id)) {
        window.clearTimeout(timerId);
        audioExitTimersRef.current.delete(id);
      }
    }
    if (dismissingIds.length === 0) {
      return;
    }
    setDismissingIds((prev) => {
      const filtered = prev.filter((id) => activeSet.has(id));
      return filtered.length === prev.length ? prev : filtered;
    });
  }, [messages, dismissingIds.length]);

  const handleDismissClick = useCallback(
    (messageId: string) => {
      if (!onDismissMessage || dismissTimersRef.current.has(messageId)) {
        return;
      }
      onDismissStart?.(messageId);
      setDismissingIds((prev) =>
        prev.includes(messageId) ? prev : [...prev, messageId],
      );
      const timerId = window.setTimeout(() => {
        dismissTimersRef.current.delete(messageId);
        onDismissMessage(messageId);
      }, CHAT_DISMISS_EXIT_MS);
      dismissTimersRef.current.set(messageId, timerId);
    },
    [onDismissMessage, onDismissStart],
  );

  const handleVoiceEnded = useCallback(
    (id: string) => {
      setCompletedVoiceIds((prev) =>
        prev.includes(id) ? prev : [...prev.slice(-32), id],
      );
      if (audioExitTimersRef.current.has(id)) {
        return;
      }
      const timerId = window.setTimeout(() => {
        audioExitTimersRef.current.delete(id);
        setDismissingIds((prev) => (prev.includes(id) ? prev : [...prev, id]));
        const finishTimer = window.setTimeout(() => {
          audioExitTimersRef.current.delete(id);
          if (onDismissMessage) {
            onDismissMessage(id);
          } else {
            onPruneOldest?.(id);
          }
        }, CHAT_DISMISS_EXIT_MS);
        audioExitTimersRef.current.set(id, finishTimer);
      }, VOICE_OVERLAY_EXIT_BUFFER_MS);
      audioExitTimersRef.current.set(id, timerId);
    },
    [onDismissMessage, onPruneOldest],
  );

  // Report clickable message card bounding rects to the standalone Tauri window
  // so empty space stays click-through while clicking any message dismisses it.
  useEffect(() => {
    if (!standalone) {
      return;
    }
    const syncHitRects = () => {
      const root = stackRef.current;
      if (!root) {
        void nativeBridge.setChatOverlayHitRects([]);
        return;
      }
      const viewportWidth =
        document.documentElement.clientWidth || window.innerWidth;
      const viewportHeight =
        document.documentElement.clientHeight || window.innerHeight;
      const nodes = root.querySelectorAll<HTMLElement>(
        '[data-chat-dismiss-card="true"]',
      );
      const rects = Array.from(nodes)
        .map((node) => {
          const r = node.getBoundingClientRect();
          return {
            x: r.left,
            y: r.top,
            width: r.width,
            height: r.height,
            viewportWidth,
            viewportHeight,
          };
        })
        .filter((r) => r.width > 0 && r.height > 0);
      void nativeBridge.setChatOverlayHitRects(rects);
    };

    syncHitRects();
    const rafId = window.requestAnimationFrame(syncHitRects);
    window.addEventListener("resize", syncHitRects);
    let ro: ResizeObserver | null = null;
    if (typeof ResizeObserver !== "undefined" && stackRef.current) {
      ro = new ResizeObserver(syncHitRects);
      ro.observe(stackRef.current);
    }
    return () => {
      window.cancelAnimationFrame(rafId);
      window.removeEventListener("resize", syncHitRects);
      ro?.disconnect();
    };
  }, [standalone, messages, dismissingIds, liveVoices.length]);

  useLayoutEffect(() => {
    const el = stackRef.current;
    if (!el || messages.length <= 1 || !onPruneOldest) {
      return;
    }
    const maxHeight = Math.max(
      160,
      window.innerHeight - (standalone ? 14 : 36),
    );
    if (el.scrollHeight > maxHeight) {
      const oldest = messages[0];
      if (oldest) {
        onPruneOldest(oldest.id);
      }
    }
  }, [messages, onPruneOldest, standalone]);

  // Independent lanes: voice messages (`RX·VOX`) play immediately even while an audio file (`RX·FILE`) is playing.
  const { activeVoxId, activeFileId } = selectActiveOverlayAudioIds(
    messages,
    completedVoiceIds,
  );

  // Start a safety expiration timer ONLY for the currently playing audio in each lane,
  // never while a message is waiting in the queue.
  useEffect(() => {
    const activeIds = [activeVoxId, activeFileId].filter(
      (id): id is string => id !== null,
    );
    const timers: number[] = [];
    for (const id of activeIds) {
      const msg = messages.find((m) => m.id === id);
      if (!msg?.audio) {
        continue;
      }
      const safetyMs = getChatOverlayMessageTtlMs(msg) + 5000;
      const timerId = window.setTimeout(() => {
        handleVoiceEnded(id);
      }, safetyMs);
      timers.push(timerId);
    }
    return () => {
      for (const timerId of timers) {
        window.clearTimeout(timerId);
      }
    };
  }, [activeVoxId, activeFileId, messages, handleVoiceEnded]);

  if (messages.length === 0 && liveVoices.length === 0) {
    return null;
  }

  return (
    <aside
      className={`hud-chat-root${standalone ? " standalone" : ""}`}
      aria-live="polite"
      aria-label="Nakładka Walkie-Talkie"
    >
      <div ref={stackRef} className="hud-chat-stack">
        {liveVoices.map((lv) => (
          <LiveVoicePacketCard key={`live-${lv.streamId}`} item={lv} />
        ))}
        {messages.map((msg) => {
          const timeStr = formatBurstTime(msg.createdAt);
          const isVoice = Boolean(msg.audio);
          const isFile = msg.audio ? isVoiceFileSource(msg.audio) : false;
          const isAudioActive =
            isVoice && (activeVoxId === msg.id || activeFileId === msg.id);
          const isAudioCompleted =
            isVoice && completedVoiceIds.includes(msg.id);
          const isAudioQueued =
            isVoice && !isAudioActive && !isAudioCompleted;
          const isDismissing = dismissingIds.includes(msg.id);
          const isDismissible = Boolean(onDismissMessage) && !isDismissing;
          const signalMeta = getOverlaySignalMeta(msg);
          const signalToneClass = signalMeta
            ? ` hud-signal-packet ${
                signalMeta.tone === "call"
                  ? `hud-signal-packet--v${signalMeta.variant ?? 1}`
                  : "hud-signal-packet--ack"
              }`
            : "";
          const audioStateClass = isAudioQueued
            ? " is-audio-queued"
            : isAudioActive
              ? " is-audio-playing"
              : "";
          const filePacketClass = isVoice && isFile ? " is-file-packet" : "";
          const ttlStyle = {
            "--hud-ttl-ms": `${getChatOverlayMessageTtlMs(msg)}ms`,
          } as CSSProperties;

          return (
            <div
              key={msg.id}
              data-chat-dismiss-card={isDismissible ? "true" : undefined}
              className={`hud-chat-exit-wrap${signalToneClass}${audioStateClass}${filePacketClass}${
                isDismissing
                  ? " is-dismissing"
                  : isDismissible
                    ? " is-dismissible"
                    : ""
              }`}
              style={ttlStyle}
              title={
                isDismissible
                  ? signalMeta
                    ? "Kliknij, aby zamknąć sygnał"
                    : "Kliknij, aby zamknąć wiadomość"
                  : undefined
              }
              onClick={
                isDismissible ? () => handleDismissClick(msg.id) : undefined
              }
            >
              <span className="hud-packet-signal-bar" aria-hidden="true" />
              <div className="hud-chat-card-enter">
                <article className="hud-packet-shell">
                  {signalMeta ? (
                    <TacticalSignalPacketCard
                      message={msg as ChatOverlaySignalMessage}
                      timeStr={timeStr}
                    />
                  ) : isVoice && !isFile ? (
                    <TacticalVoxPacketCard
                      message={msg}
                      timeStr={timeStr}
                      shouldPlay={activeVoxId === msg.id}
                      onPlaybackEnded={handleVoiceEnded}
                    />
                  ) : !isVoice ? (
                    <TacticalTextPacketCard message={msg} timeStr={timeStr} />
                  ) : (
                    <div className="hud-packet-inner hud-packet-inner--file">
                      <div className="hud-packet-header-wrap">
                        <header className="hud-packet-header">
                          <span className="hud-rx-tag hud-rx-tag--vox">
                            RX·FILE
                          </span>
                          {timeStr && (
                            <span className="hud-packet-time">// {timeStr}</span>
                          )}
                          <span className="hud-packet-sender">
                            {msg.sender.username}
                          </span>
                          {msg.audio && (
                            <span className="hud-vox-duration">
                              {formatVoiceSec(msg.audio.durationMs, true)}
                            </span>
                          )}
                        </header>
                      </div>
                      <div className="hud-packet-body-wrap">
                        <TacticalVoicePacketBody
                          key={msg.id}
                          message={msg}
                          shouldPlay={activeFileId === msg.id}
                          ducked={activeVoxId !== null}
                          onPlaybackEnded={handleVoiceEnded}
                        />
                      </div>
                      <div className="hud-packet-ttl-slot" aria-hidden="true">
                        <div className="hud-packet-ttl-track">
                          <div className="hud-packet-ttl-bar" />
                        </div>
                      </div>
                    </div>
                  )}
                </article>
              </div>
            </div>
          );
        })}
      </div>
    </aside>
  );
}

/**
 * Dedicated transparent click-through Walkie-Talkie overlay window (`?window=chat-overlay`).
 */
export function ChatOverlayWindow() {
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [liveVoices, setLiveVoices] = useState<ActiveLiveVoiceCard[]>([]);
  const timersRef = useRef<Map<string, number>>(new Map());
  const hadContentRef = useRef(false);
  const messagesCountRef = useRef(0);
  const liveCountRef = useRef(0);
  messagesCountRef.current = messages.length;
  liveCountRef.current = liveVoices.length;

  useEffect(() => {
    let disposed = false;

    const clearAllTimers = () => {
      for (const timerId of timersRef.current.values()) {
        window.clearTimeout(timerId);
      }
      timersRef.current.clear();
    };

    const maybeHideIfEmpty = (nextMsgCount: number, nextLiveCount: number) => {
      if (nextMsgCount === 0 && nextLiveCount === 0 && hadContentRef.current) {
        hadContentRef.current = false;
        void nativeBridge.hideChatOverlay();
      }
    };

    const handleIncomingMessage = (message: ChatMessage) => {
      if (disposed) {
        return;
      }
      hadContentRef.current = true;
      setMessages((prev) => {
        const next = pushWalkieTalkieOverlayItem(
          prev,
          message,
          MAX_CHAT_OVERLAY_ITEMS,
        );
        const activeIds = new Set(next.map((item) => item.id));
        for (const [id, timerId] of timersRef.current.entries()) {
          if (!activeIds.has(id)) {
            window.clearTimeout(timerId);
            timersRef.current.delete(id);
          }
        }
        return next;
      });

      const existingTimer = timersRef.current.get(message.id);
      if (existingTimer !== undefined) {
        window.clearTimeout(existingTimer);
        timersRef.current.delete(message.id);
      }

      // Audio messages are expired by WalkieTalkieOverlayStack only after they
      // actually start and finish playing, so queued clips never expire while waiting.
      if (message.audio) {
        return;
      }

      const timerId = window.setTimeout(() => {
        timersRef.current.delete(message.id);
        setMessages((prev) => {
          const remaining = prev.filter((item) => item.id !== message.id);
          maybeHideIfEmpty(remaining.length, liveCountRef.current);
          return remaining;
        });
      }, getChatOverlayMessageTtlMs(message));

      timersRef.current.set(message.id, timerId);
    };

    const handleLiveVoiceEvent = (event: LiveVoiceOverlayEvent) => {
      if (disposed) {
        return;
      }
      if (event.action === "start") {
        hadContentRef.current = true;
        setLiveVoices((prev) => [
          ...prev.filter((item) => item.streamId !== event.streamId),
          {
            streamId: event.streamId,
            senderUsername: event.senderUsername,
            senderAvatarClosedUrl: event.senderAvatarClosedUrl ?? null,
            senderAvatarOpenUrl: event.senderAvatarOpenUrl ?? null,
            startedAtMs: event.startedAtMs,
            micLevel: event.micLevel ?? 0,
          },
        ]);
      } else if (event.action === "level") {
        setLiveVoices((prev) =>
          prev.map((item) =>
            item.streamId === event.streamId
              ? { ...item, micLevel: event.micLevel }
              : item,
          ),
        );
      } else if (event.action === "stop") {
        setLiveVoices((prev) => {
          const remaining = prev.filter((item) => item.streamId !== event.streamId);
          maybeHideIfEmpty(messagesCountRef.current, remaining.length);
          return remaining;
        });
      }
    };

    const hydrateInitialMessages = () => {
      void nativeBridge
        .getChatOverlayMessages()
        .then((initial) => {
          if (disposed) {
            return;
          }
          for (const msg of initial) {
            handleIncomingMessage(msg);
          }
        })
        .catch((err) => {
          console.error("[chat-overlay] Failed to hydrate initial messages:", err);
        });
      void nativeBridge
        .getChatOverlayLiveVoices()
        .then((initialLive) => {
          if (disposed) {
            return;
          }
          for (const ev of initialLive) {
            handleLiveVoiceEvent(ev);
          }
        })
        .catch(() => {
          // Ignore hydration errors for live voice state.
        });
    };

    hydrateInitialMessages();
    const unsubMessage = nativeBridge.onChatOverlayMessage(
      handleIncomingMessage,
      hydrateInitialMessages,
    );
    const unsubLiveVoice = nativeBridge.onChatOverlayLiveVoice(handleLiveVoiceEvent);

    const unsubClear = nativeBridge.onChatOverlayClear(() => {
      clearAllTimers();
      hadContentRef.current = false;
      setMessages([]);
      setLiveVoices([]);
    });

    return () => {
      disposed = true;
      unsubMessage();
      unsubLiveVoice();
      unsubClear();
      clearAllTimers();
    };
  }, []);

  const handleDismissStart = useCallback((messageId: string) => {
    const timer = timersRef.current.get(messageId);
    if (timer !== undefined) {
      window.clearTimeout(timer);
      timersRef.current.delete(messageId);
    }
    void nativeBridge.dismissChatOverlayMessage(messageId);
  }, []);

  const handleRemoveMessage = useCallback((messageId: string) => {
    const timer = timersRef.current.get(messageId);
    if (timer !== undefined) {
      window.clearTimeout(timer);
      timersRef.current.delete(messageId);
    }
    void nativeBridge.dismissChatOverlayMessage(messageId);
    setMessages((prev) => {
      const remaining = prev.filter((item) => item.id !== messageId);
      if (
        remaining.length === 0 &&
        liveCountRef.current === 0 &&
        hadContentRef.current
      ) {
        hadContentRef.current = false;
        void nativeBridge.hideChatOverlay();
      }
      return remaining;
    });
  }, []);

  if (messages.length === 0 && liveVoices.length === 0) {
    return null;
  }

  return (
    <WalkieTalkieOverlayStack
      messages={messages}
      liveVoices={liveVoices}
      standalone
      onPruneOldest={handleRemoveMessage}
      onDismissStart={handleDismissStart}
      onDismissMessage={handleRemoveMessage}
    />
  );
}

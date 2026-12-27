import buttonUrl from "../assets/sounds/button.mp3";
import errorUrl from "../assets/sounds/error.mp3";
import hologramInUrl from "../assets/sounds/hologram-in.mp3";
import hologramOutUrl from "../assets/sounds/hologram-out.mp3";
import joinUrl from "../assets/sounds/join.mp3";
import leaveUrl from "../assets/sounds/leave.mp3";
import messageInUrl from "../assets/sounds/message-in.mp3";
import messageOutUrl from "../assets/sounds/message-out.mp3";
import radioUrl from "../assets/sounds/radio.mp3";
import motorolaPttUrl from "../assets/sounds/motorola-ptt.mp3";
import call1Url from "../assets/sounds/fnaf-1-phone-call.mp3";
import call2Url from "../assets/sounds/fnaf-2-phone-call.mp3";
import call3Url from "../assets/sounds/fnaf-3-phone-call.mp3";
import subscribeUrl from "../assets/sounds/subscribe.mp3";
import volumeClickUrl from "../assets/sounds/volume-click.mp3";
import { loadDefaultAudioOutputId } from "./storage";
import { isAndroidRuntime } from "./platform";
import { androidBridge } from "./androidBridge";

// TODO: gdy dodasz plik ptt.mp3 do apps/client/src/assets/sounds/, odkomentuj poniższą linię i usuń fallback:
// import pttUrl from "../assets/sounds/ptt.mp3";
const pttUrl = radioUrl;

export type SoundEffectId =
  | "userOnline"
  | "userOffline"
  | "messageIn"
  | "messageOut"
  | "hologramIn"
  | "hologramOut"
  | "roomSwitch"
  | "ptt"
  | "ack"
  | "call1"
  | "call2"
  | "call3"
  | "subscribe"
  | "volumeClick"
  | "click"
  | "error";

export const SOUND_EFFECT_ASSETS: Readonly<Record<SoundEffectId, string>> = {
  userOnline: joinUrl,
  userOffline: leaveUrl,
  messageIn: messageInUrl,
  messageOut: messageOutUrl,
  hologramIn: hologramInUrl,
  hologramOut: hologramOutUrl,
  roomSwitch: radioUrl,
  ptt: pttUrl,
  ack: motorolaPttUrl,
  call1: call1Url,
  call2: call2Url,
  call3: call3Url,
  subscribe: subscribeUrl,
  volumeClick: volumeClickUrl,
  click: buttonUrl,
  error: errorUrl,
};

const PRELOAD_SOUND_IDS: readonly SoundEffectId[] = [
  "click",
  "volumeClick",
  "messageIn",
  "messageOut",
  "hologramIn",
  "hologramOut",
  "userOnline",
  "userOffline",
  "roomSwitch",
  "ptt",
  "ack",
];

const EPHEMERAL_SOUND_IDS: ReadonlySet<SoundEffectId> = new Set([
  "call1",
  "call2",
  "call3",
]);

function clamp01(value: number): number {
  if (!Number.isFinite(value)) {
    return 0;
  }
  return Math.max(0, Math.min(1, value));
}

/**
 * Desktop UI sound engine backed exclusively by bundled WAV/MP3 audio files.
 * Uses Web Audio `AudioBufferSourceNode` + `GainNode` for crisp overlapping
 * playback, with automatic `HTMLAudioElement` fallback.
 */
export class SoundEffectsEngine {
  private ctx: AudioContext | null = null;
  private sfxVolume = 0.75;
  private readonly bufferCache = new Map<SoundEffectId, AudioBuffer>();
  private readonly inFlightLoads = new Map<
    SoundEffectId,
    Promise<AudioBuffer | null>
  >();
  private preloadStarted = false;

  setSfxVolume(volume: number): void {
    this.sfxVolume = Number.isFinite(volume) ? clamp01(volume) : 0.75;
    if (this.sfxVolume <= 0.001) {
      for (const id of EPHEMERAL_SOUND_IDS) {
        this.bufferCache.delete(id);
      }
    }
  }

  getSfxVolume(): number {
    return this.sfxVolume;
  }

  preload(): void {
    if (this.sfxVolume <= 0.001) {
      return;
    }
    const ctx = this.getContext();
    if (!ctx) {
      return;
    }
    this.startBackgroundPreload(ctx);
  }

  private getContext(ignoreMute = false): AudioContext | null {
    if ((!ignoreMute && this.sfxVolume <= 0.001) || typeof window === "undefined") {
      return null;
    }
    const AudioCtx = window.AudioContext;
    if (!AudioCtx) {
      return null;
    }
    try {
      if (!this.ctx) {
        this.ctx = new AudioCtx();
      }
      if (this.ctx.state === "suspended") {
        void this.ctx.resume().catch(() => {
          // AudioContext resume requires prior user gesture; ignore silently.
        });
      }
      const sinkId = loadDefaultAudioOutputId();
      const ctxWithSink = this.ctx as AudioContext & { setSinkId?: (id: string) => Promise<void> };
      if (sinkId && typeof ctxWithSink.setSinkId === "function") {
        void ctxWithSink.setSinkId(sinkId).catch(() => {});
      }
      return this.ctx;
    } catch {
      return null;
    }
  }

  private startBackgroundPreload(ctx: AudioContext): void {
    if (this.preloadStarted) {
      return;
    }
    this.preloadStarted = true;
    for (const id of PRELOAD_SOUND_IDS) {
      if (!this.bufferCache.has(id)) {
        void this.loadBuffer(ctx, id);
      }
    }
  }

  private loadBuffer(
    ctx: AudioContext,
    id: SoundEffectId,
  ): Promise<AudioBuffer | null> {
    const cached = this.bufferCache.get(id);
    if (cached) {
      return Promise.resolve(cached);
    }

    const existing = this.inFlightLoads.get(id);
    if (existing) {
      return existing;
    }

    if (typeof fetch !== "function") {
      return Promise.resolve(null);
    }

    const assetUrl = SOUND_EFFECT_ASSETS[id];
    const loadPromise = (async (): Promise<AudioBuffer | null> => {
      try {
        const response = await fetch(assetUrl);
        if (!response.ok) {
          return null;
        }
        const arrayBuffer = await response.arrayBuffer();
        const decoded = await ctx.decodeAudioData(arrayBuffer);
        this.bufferCache.set(id, decoded);
        return decoded;
      } catch {
        return null;
      } finally {
        this.inFlightLoads.delete(id);
      }
    })();

    this.inFlightLoads.set(id, loadPromise);
    return loadPromise;
  }

  private playBuffer(
    ctx: AudioContext,
    buffer: AudioBuffer,
    gainScale: number,
    volumeOverride?: number,
    evictId?: SoundEffectId,
  ): Promise<void> {
    if (volumeOverride === undefined && this.sfxVolume <= 0.001) {
      if (evictId) {
        this.bufferCache.delete(evictId);
      }
      return Promise.resolve();
    }
    return new Promise<void>((resolve) => {
      let settled = false;
      let source: AudioBufferSourceNode | null = null;
      let gain: GainNode | null = null;
      const done = () => {
        if (!settled) {
          settled = true;
          if (source) {
            try {
              source.onended = null;
              source.disconnect();
            } catch {
              // Ignore disconnect errors in restricted/mocked audio environments.
            }
            try {
              source.buffer = null;
            } catch {
              // Ignore buffer clear errors in restricted/mocked audio environments.
            }
            source = null;
          }
          if (gain) {
            try {
              gain.disconnect();
            } catch {
              // Ignore disconnect errors in restricted/mocked audio environments.
            }
            gain = null;
          }
          if (evictId) {
            this.bufferCache.delete(evictId);
          }
          resolve();
        }
      };
      try {
        source = ctx.createBufferSource();
        gain = ctx.createGain();
        source.buffer = buffer;
        gain.gain.value =
          volumeOverride !== undefined
            ? clamp01(volumeOverride)
            : clamp01(this.sfxVolume * gainScale);
        source.connect(gain);
        gain.connect(ctx.destination);
        const fallbackMs = Math.max(
          200,
          Math.min(5000, Math.ceil((buffer.duration || 0.5) * 1000) + 120),
        );
        const timer = globalThis.setTimeout(done, fallbackMs);
        source.onended = () => {
          globalThis.clearTimeout(timer);
          done();
        };
        source.start(0);
      } catch {
        // Ignore playback errors in restricted/headlessly mocked audio environments.
        done();
      }
    });
  }

  private playHtmlAudio(
    id: SoundEffectId,
    gainScale: number,
    volumeOverride?: number,
  ): Promise<void> {
    if (
      (volumeOverride === undefined && this.sfxVolume <= 0.001) ||
      typeof Audio === "undefined"
    ) {
      return Promise.resolve();
    }
    return new Promise<void>((resolve) => {
      let settled = false;
      let audio: HTMLAudioElement | null = null;
      const done = () => {
        if (!settled) {
          settled = true;
          if (audio) {
            try {
              audio.onended = null;
              audio.onerror = null;
              audio.pause();
              audio.removeAttribute("src");
              audio.load();
            } catch {
              // Ignore cleanup errors in mocked audio environments.
            }
            audio = null;
          }
          resolve();
        }
      };
      try {
        audio = new Audio(SOUND_EFFECT_ASSETS[id]);
        const sinkId = loadDefaultAudioOutputId();
        const audioWithSink = audio as HTMLAudioElement & { setSinkId?: (id: string) => Promise<void> };
        if (sinkId && typeof audioWithSink.setSinkId === "function") {
          void audioWithSink.setSinkId(sinkId).catch(() => {});
        }
        audio.volume =
          volumeOverride !== undefined
            ? clamp01(volumeOverride)
            : clamp01(this.sfxVolume * gainScale);
        const timer = globalThis.setTimeout(done, 2500);
        const finish = () => {
          globalThis.clearTimeout(timer);
          done();
        };
        audio.onended = finish;
        audio.onerror = finish;
        void audio.play().catch(() => {
          // Ignore autoplay restrictions before user gesture.
          finish();
        });
      } catch {
        // Ignore environments without HTMLAudioElement support.
        done();
      }
    });
  }

  private playSound(id: SoundEffectId, gainScale = 1): Promise<void> {
    if (this.sfxVolume <= 0.001 || typeof window === "undefined") {
      return Promise.resolve();
    }

    if (isAndroidRuntime() && androidBridge.hasNotificationEffect()) {
      const vol = clamp01(this.sfxVolume * gainScale);
      return androidBridge.playNotificationEffect(SOUND_EFFECT_ASSETS[id], vol);
    }

    const ctx = this.getContext();
    if (!ctx) {
      return this.playHtmlAudio(id, gainScale);
    }

    this.startBackgroundPreload(ctx);

    const evictId = EPHEMERAL_SOUND_IDS.has(id) ? id : undefined;
    const cached = this.bufferCache.get(id);
    if (cached) {
      return this.playBuffer(ctx, cached, gainScale, undefined, evictId);
    }

    return this.loadBuffer(ctx, id).then((decoded) => {
      if (decoded) {
        return this.playBuffer(ctx, decoded, gainScale, undefined, evictId);
      }
      return this.playHtmlAudio(id, gainScale);
    });
  }

  playUserOnline(): Promise<void> {
    return this.playSound("userOnline", 1);
  }

  playUserOffline(): Promise<void> {
    return this.playSound("userOffline", 1);
  }

  playMessageIn(): void {
    this.playSound("messageIn", 1);
  }

  playMessageOut(): void {
    this.playSound("messageOut", 1);
  }

  playHologramIn(): void {
    this.playSound("hologramIn", 1);
  }

  playHologramOut(): void {
    this.playSound("hologramOut", 1);
  }

  playRoomSwitch(): void {
    this.playSound("roomSwitch", 1);
  }

  playPtt(): Promise<void> {
    return this.playSound("ptt", 1);
  }

  playAck(): Promise<void> {
    return this.playSound("ack", 1);
  }

  playCall(variant: 1 | 2 | 3 = 1): Promise<void> {
    const id: SoundEffectId =
      variant === 2 ? "call2" : variant === 3 ? "call3" : "call1";
    return this.playSound(id, 1);
  }

  playSubscribe(): Promise<void> {
    return this.playSound("subscribe", 1);
  }

  playVoiceStart(): Promise<void> {
    return this.playSound("roomSwitch", 1);
  }

  playVoiceEnd(): Promise<void> {
    return this.playSound("messageOut", 1);
  }

  playClick(): void {
    this.playSound("click", 0.7);
  }

  /**
   * Mechanical rotary-knob detent click when snapping into or out of OFF/muted.
   * Audible even when `sfxVolume === 0` using a subtle floor gain (~0.28).
   */
  playDetentClick(): void {
    if (typeof window === "undefined") {
      return;
    }
    const effectiveGain =
      this.sfxVolume <= 0.001
        ? 0.28
        : clamp01(Math.max(0.28, this.sfxVolume * 0.7));

    if (isAndroidRuntime() && androidBridge.hasNotificationEffect()) {
      void androidBridge.playNotificationEffect(
        SOUND_EFFECT_ASSETS.volumeClick,
        effectiveGain,
      );
      return;
    }

    const ctx = this.getContext(true);
    if (!ctx) {
      this.playHtmlAudio("volumeClick", 1, effectiveGain);
      return;
    }

    const cached = this.bufferCache.get("volumeClick");
    if (cached) {
      this.playBuffer(ctx, cached, 1, effectiveGain);
      return;
    }

    void this.loadBuffer(ctx, "volumeClick").then((decoded) => {
      if (decoded) {
        this.playBuffer(ctx, decoded, 1, effectiveGain);
      } else {
        this.playHtmlAudio("volumeClick", 1, effectiveGain);
      }
    });
  }

  playSuccess(): void {
    this.playClick();
  }

  playError(): void {
    this.playSound("error", 1);
  }
}

export const soundEffects = new SoundEffectsEngine();

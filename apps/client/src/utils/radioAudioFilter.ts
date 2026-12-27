/**
 * Shared Tactical HUD walkie-talkie audio DSP module.
 *
 * Strictly scoped to:
 * - recorded voice messages (`audio.source === "voice"`)
 * - live voice streams (`liveAudioReceiversRef`)
 * - in-app recorded webcam video (`mediaSource === "recording"`) & live video (`isLive`)
 * - TTS announcements (`ttsPlayer.ts`)
 *
 * Excluded (must remain 100% clean hi-fi):
 * - uploaded MP3/audio files (`audio.source === "file"`)
 * - uploaded video files (`mediaSource === "upload"`)
 * - external video links (`mediaSource === "link"`)
 */

export interface RadioAudioSettings {
  volume: number;
  muted: boolean;
  /** Radio tone/filter intensity 0..1 (0.5 = legacy preset). */
  tone?: number;
}

export interface RadioFilterChain {
  input: GainNode;
  output: GainNode;
  setVolume: (volume: number, muted?: boolean) => void;
  setTone: (tone: number) => void;
  setNoiseActive: (active: boolean) => void;
  dispose: () => void;
}

export interface AttachedMediaElementRadioFilter {
  setVolume: (volume: number, muted?: boolean) => void;
  setTone: (tone: number) => void;
  setNoiseActive: (active: boolean) => void;
  dispose: () => void;
}

export const RADIO_FILTER_PARAMS = {
  highPassHz: 340,
  highPassQ: 0.7,
  lowPassHz: 3400,
  lowPassQ: 0.7,
  presenceHz: 1850,
  presenceGainDb: 2.5,
  presenceQ: 0.9,
  carrierNoiseGain: 0.0018,
  outputMakeupGain: 1.05,
} as const;

import {
  toneToHighpassHz,
  toneToLowpassHz,
  toneToPresenceGainDb,
} from "./knobs";

let sharedAudioContext: AudioContext | null = null;

const mediaElementSourceCache = new WeakMap<
  HTMLMediaElement,
  { ctx: AudioContext; source: MediaElementAudioSourceNode }
>();

const sharedNoiseBufferCache = new WeakMap<AudioContext, AudioBuffer>();

function clamp01(value: number): number {
  if (!Number.isFinite(value)) {
    return 0;
  }
  return Math.max(0, Math.min(1, value));
}

function getAudioContextConstructor(): typeof AudioContext | null {
  if (typeof window === "undefined") {
    return null;
  }
  const ctor = window.AudioContext;
  return typeof ctor === "function" ? ctor : null;
}

/**
 * Returns a single shared AudioContext instance across the window to avoid
 * hitting Chromium / WebView2's hard limit of active AudioContexts.
 * Never call `.close()` on this shared instance.
 */
export function getSharedRadioAudioContext(): AudioContext | null {
  const AudioCtx = getAudioContextConstructor();
  if (!AudioCtx) {
    return null;
  }
  try {
    if (!sharedAudioContext || sharedAudioContext.state === "closed") {
      sharedAudioContext = new AudioCtx();
    }
    return sharedAudioContext;
  } catch {
    return null;
  }
}

export async function ensureSharedRadioAudioContextRunning(): Promise<AudioContext | null> {
  const ctx = getSharedRadioAudioContext();
  if (!ctx) {
    return null;
  }
  if (ctx.state === "suspended") {
    try {
      await ctx.resume();
    } catch {
      // Check state below.
    }
  }
  return (ctx.state as AudioContextState) === "running" ? ctx : null;
}

function getCarrierNoiseBuffer(ctx: AudioContext): AudioBuffer {
  const existing = sharedNoiseBufferCache.get(ctx);
  if (existing) {
    return existing;
  }
  const length = Math.max(1, Math.floor(ctx.sampleRate * 2));
  const buffer = ctx.createBuffer(1, length, ctx.sampleRate);
  const data = buffer.getChannelData(0);
  for (let i = 0; i < length; i += 1) {
    data[i] = (Math.random() * 2 - 1) * 0.5;
  }
  sharedNoiseBufferCache.set(ctx, buffer);
  return buffer;
}

/**
 * Creates a clean, single-path subtle walkie-talkie voice filter (~50% effect).
 * Uses a strictly serial filter chain with NO parallel dry/wet split and NO
 * DynamicsCompressorNode lookahead, eliminating comb-filtering / metallic echo.
 */
export function createRadioFilterChain(
  ctx: AudioContext,
  settings: RadioAudioSettings,
  options?: { enableCarrierNoise?: boolean; destination?: AudioNode },
): RadioFilterChain {
  const input = ctx.createGain();
  input.gain.value = 1;

  const initialTone = clamp01(settings.tone ?? 0.5);

  // Mild comms band + gentle presence bump in a single phase-coherent serial path.
  const highPass = ctx.createBiquadFilter();
  highPass.type = "highpass";
  highPass.frequency.value = toneToHighpassHz(initialTone);
  highPass.Q.value = RADIO_FILTER_PARAMS.highPassQ;

  const lowPass = ctx.createBiquadFilter();
  lowPass.type = "lowpass";
  lowPass.frequency.value = toneToLowpassHz(initialTone);
  lowPass.Q.value = RADIO_FILTER_PARAMS.lowPassQ;

  const presence = ctx.createBiquadFilter();
  presence.type = "peaking";
  presence.frequency.value = RADIO_FILTER_PARAMS.presenceHz;
  presence.gain.value = toneToPresenceGainDb(initialTone);
  presence.Q.value = RADIO_FILTER_PARAMS.presenceQ;

  const output = ctx.createGain();
  const computeTargetGain = (volume: number, muted?: boolean) =>
    muted ? 0 : clamp01(volume) * RADIO_FILTER_PARAMS.outputMakeupGain;
  output.gain.value = computeTargetGain(settings.volume, settings.muted);

  input.connect(highPass);
  highPass.connect(lowPass);
  lowPass.connect(presence);
  presence.connect(output);

  if (options?.destination) {
    output.connect(options.destination);
  }

  // Ultra-subtle band-limited radio carrier hiss active only during playback.
  const enableNoise =
    options?.enableCarrierNoise !== false &&
    RADIO_FILTER_PARAMS.carrierNoiseGain > 0;
  let noiseSource: AudioBufferSourceNode | null = null;
  let noiseFilter: BiquadFilterNode | null = null;
  let noiseGain: GainNode | null = null;
  let disposed = false;

  const setNoiseActive = (active: boolean) => {
    if (disposed || !enableNoise) {
      return;
    }
    if (active) {
      if (noiseSource) {
        return;
      }
      try {
        noiseSource = ctx.createBufferSource();
        noiseSource.buffer = getCarrierNoiseBuffer(ctx);
        noiseSource.loop = true;

        noiseFilter = ctx.createBiquadFilter();
        noiseFilter.type = "bandpass";
        noiseFilter.frequency.value = 1800;
        noiseFilter.Q.value = 0.8;

        noiseGain = ctx.createGain();
        noiseGain.gain.value = RADIO_FILTER_PARAMS.carrierNoiseGain;

        noiseSource.connect(noiseFilter);
        noiseFilter.connect(noiseGain);
        noiseGain.connect(output);
        noiseSource.start();
      } catch {
        noiseSource = null;
        noiseFilter = null;
        noiseGain = null;
      }
      return;
    }

    if (noiseSource) {
      try {
        noiseSource.stop();
      } catch {
        // Ignore already stopped noise source.
      }
      try {
        noiseSource.disconnect();
        noiseFilter?.disconnect();
        noiseGain?.disconnect();
      } catch {
        // Ignore disconnect errors.
      }
      try {
        noiseSource.buffer = null;
      } catch {
        // Ignore buffer cleanup errors.
      }
      noiseSource = null;
      noiseFilter = null;
      noiseGain = null;
    }
  };

  const setVolume = (volume: number, muted?: boolean) => {
    if (disposed) {
      return;
    }
    const target = computeTargetGain(volume, muted);
    try {
      output.gain.setTargetAtTime(target, ctx.currentTime, 0.015);
    } catch {
      output.gain.value = target;
    }
  };

  const setTone = (tone: number) => {
    if (disposed) {
      return;
    }
    const nextTone = clamp01(tone);
    const applyParam = (param: AudioParam, value: number) => {
      try {
        param.setTargetAtTime(value, ctx.currentTime, 0.02);
      } catch {
        param.value = value;
      }
    };
    applyParam(lowPass.frequency, toneToLowpassHz(nextTone));
    applyParam(highPass.frequency, toneToHighpassHz(nextTone));
    applyParam(presence.gain, toneToPresenceGainDb(nextTone));
  };

  const dispose = () => {
    if (disposed) {
      return;
    }
    setNoiseActive(false);
    disposed = true;
    try {
      input.disconnect();
      highPass.disconnect();
      lowPass.disconnect();
      presence.disconnect();
      output.disconnect();
    } catch {
      // Ignore disconnect errors.
    }
  };

  return {
    input,
    output,
    setVolume,
    setTone,
    setNoiseActive,
    dispose,
  };
}

/**
 * Safely attaches the radio filter chain to an HTMLMediaElement using the
 * shared singleton AudioContext.
 *
 * CRITICAL WebView2 safety:
 * - If AudioContext is unavailable, throws, or cannot reach `"running"`,
 *   returns `null` so the caller continues playing raw audio cleanly.
 */
export async function attachRadioFilterToMediaElement(
  element: HTMLMediaElement,
  settings: RadioAudioSettings,
): Promise<AttachedMediaElementRadioFilter | null> {
  const ctx = await ensureSharedRadioAudioContextRunning();
  if (!ctx) {
    return null;
  }

  let cached = mediaElementSourceCache.get(element);
  if (!cached) {
    try {
      const source = ctx.createMediaElementSource(element);
      cached = { ctx, source };
      mediaElementSourceCache.set(element, cached);
    } catch {
      return null;
    }
  } else if (cached.ctx.state !== "running") {
    try {
      await cached.ctx.resume();
    } catch {
      // Check state below.
    }
    if ((cached.ctx.state as AudioContextState) !== "running") {
      try {
        cached.source.disconnect();
        cached.source.connect(cached.ctx.destination);
      } catch {
        // Best-effort passthrough.
      }
      return null;
    }
  }

  const { ctx: activeCtx, source } = cached;
  let chain: RadioFilterChain | null = null;
  try {
    source.disconnect();
    chain = createRadioFilterChain(activeCtx, settings, {
      enableCarrierNoise: true,
      destination: activeCtx.destination,
    });
    source.connect(chain.input);
    // Keep element at full gain so Web Audio controls volume/mute once.
    element.muted = false;
    element.volume = 1;
  } catch {
    chain?.dispose();
    try {
      source.disconnect();
      source.connect(activeCtx.destination);
    } catch {
      // Best-effort passthrough.
    }
    element.muted = settings.muted;
    element.volume = clamp01(settings.volume);
    return null;
  }

  return {
    setVolume: (volume, muted) => chain?.setVolume(volume, muted),
    setTone: (tone) => chain?.setTone(tone),
    setNoiseActive: (active) => chain?.setNoiseActive(active),
    dispose: () => {
      chain?.dispose();
      try {
        source.disconnect();
        if (activeCtx.state === "running") {
          source.connect(activeCtx.destination);
        }
      } catch {
        // Ignore teardown errors.
      }
    },
  };
}

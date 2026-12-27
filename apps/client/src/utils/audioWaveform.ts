/**
 * Extracts normalized amplitude peak bars `[0.08..1]` directly from an audio File
 * (MP3, WAV, OGG, WebM, M4A, FLAC) via Web Audio `decodeAudioData`.
 */
export async function extractWaveformFromAudioFile(
  file: File,
  bins = 32,
): Promise<number[]> {
  if (typeof window === "undefined") {
    return [];
  }
  const AudioCtx =
    window.AudioContext ||
    (window as unknown as { webkitAudioContext?: typeof AudioContext })
      .webkitAudioContext;
  if (!AudioCtx) {
    return [];
  }

  let audioCtx: AudioContext | null = null;
  try {
    const arrayBuffer = await file.arrayBuffer();
    audioCtx = new AudioCtx();
    const audioBuffer = await audioCtx.decodeAudioData(arrayBuffer);
    const channelCount = audioBuffer.numberOfChannels;
    if (channelCount === 0 || audioBuffer.length === 0) {
      return [];
    }

    const ch0 = audioBuffer.getChannelData(0);
    const ch1 = channelCount > 1 ? audioBuffer.getChannelData(1) : null;
    const totalSamples = ch0.length;
    const targetBins = Math.max(8, Math.min(48, bins));
    const samplesPerBin = Math.max(1, Math.floor(totalSamples / targetBins));

    const rawPeaks: number[] = [];
    let maxPeak = 0;

    for (let i = 0; i < targetBins; i += 1) {
      const start = i * samplesPerBin;
      const end =
        i === targetBins - 1
          ? totalSamples
          : Math.min(totalSamples, start + samplesPerBin);
      const stride = Math.max(1, Math.floor((end - start) / 256));
      let sumSq = 0;
      let count = 0;
      for (let j = start; j < end; j += stride) {
        const s0 = ch0[j] ?? 0;
        const s1 = ch1 ? (ch1[j] ?? 0) : s0;
        const mono = (s0 + s1) * 0.5;
        sumSq += mono * mono;
        count += 1;
      }
      const rms = count > 0 ? Math.sqrt(sumSq / count) : 0;
      rawPeaks.push(rms);
      if (rms > maxPeak) {
        maxPeak = rms;
      }
    }

    if (maxPeak <= 0.0001) {
      return Array.from({ length: targetBins }, () => 0.12);
    }

    return rawPeaks.map((val) => {
      const normalized = Math.pow(val / maxPeak, 0.72);
      return Number(Math.max(0.08, Math.min(1, normalized)).toFixed(3));
    });
  } catch {
    return [];
  } finally {
    if (audioCtx) {
      void audioCtx.close().catch(() => undefined);
    }
  }
}

/**
 * Slices and resamples a full-file waveform array to match a trimmed `[startSec, endSec]` range.
 */
export function sliceWaveformForTrim(
  waveform: readonly number[],
  durationSec: number | null,
  startSec: number,
  endSec: number,
  targetBins = 28,
): number[] {
  if (waveform.length === 0) {
    return [];
  }
  if (!durationSec || durationSec <= 0) {
    return waveform.slice(0, targetBins);
  }
  const startFrac = Math.max(0, Math.min(1, startSec / durationSec));
  const endFrac = Math.max(startFrac + 0.01, Math.min(1, endSec / durationSec));
  const startIdx = Math.floor(startFrac * waveform.length);
  const endIdx = Math.max(startIdx + 1, Math.ceil(endFrac * waveform.length));
  const slice = waveform.slice(startIdx, endIdx);
  if (slice.length === 0) {
    return [];
  }

  const out: number[] = [];
  for (let i = 0; i < targetBins; i += 1) {
    const pos = (i / Math.max(1, targetBins - 1)) * (slice.length - 1);
    const lo = Math.floor(pos);
    const hi = Math.min(slice.length - 1, Math.ceil(pos));
    const t = pos - lo;
    const interpolated = (slice[lo] ?? 0.15) * (1 - t) + (slice[hi] ?? 0.15) * t;
    out.push(Number(Math.max(0.08, Math.min(1, interpolated)).toFixed(3)));
  }
  return out;
}

export interface SpeechEnvelopeData {
  frames: Float32Array;
  frameMs: number;
  durationSec: number;
}

const SPEECH_ENVELOPE_CACHE_MAX = 8;
const speechEnvelopeCache = new Map<string, SpeechEnvelopeData>();

function setSpeechEnvelopeCache(cacheKey: string, value: SpeechEnvelopeData): void {
  if (speechEnvelopeCache.has(cacheKey)) {
    speechEnvelopeCache.delete(cacheKey);
  } else if (speechEnvelopeCache.size >= SPEECH_ENVELOPE_CACHE_MAX) {
    const oldestKey = speechEnvelopeCache.keys().next().value;
    if (oldestKey !== undefined) {
      speechEnvelopeCache.delete(oldestKey);
    }
  }
  speechEnvelopeCache.set(cacheKey, value);
}

/**
 * Extracts a high-resolution (default 30ms) voice-focused RMS speech envelope
 * in `[0..1]` directly from an already-decoded `AudioBuffer` for 1:1 lip-sync.
 */
export function extractSpeechEnvelopeFromAudioBuffer(
  audioBuffer: AudioBuffer,
  frameMs = 30,
  cacheKey?: string,
): SpeechEnvelopeData | null {
  if (cacheKey) {
    const cached = speechEnvelopeCache.get(cacheKey);
    if (cached && cached.frameMs === frameMs) {
      setSpeechEnvelopeCache(cacheKey, cached);
      return cached;
    }
  }

  const channelCount = audioBuffer.numberOfChannels;
  if (channelCount === 0 || audioBuffer.length === 0) {
    return null;
  }

  const sampleRate = audioBuffer.sampleRate;
  const samplesPerFrame = Math.max(1, Math.round((sampleRate * frameMs) / 1000));
  const totalSamples = audioBuffer.length;
  const frameCount = Math.max(1, Math.ceil(totalSamples / samplesPerFrame));
  const ch0 = audioBuffer.getChannelData(0);
  const ch1 = channelCount > 1 ? audioBuffer.getChannelData(1) : null;

  const rawRms = new Float32Array(frameCount);
  const nonZeroVals: number[] = [];

  // Voice-band pre-emphasis (rejects low-frequency rumble/bumps, highlights speech formants)
  let prevSample = 0;
  for (let f = 0; f < frameCount; f += 1) {
    const start = f * samplesPerFrame;
    const end = Math.min(totalSamples, start + samplesPerFrame);
    let sumSq = 0;
    let count = 0;
    for (let i = start; i < end; i += 2) {
      const s0 = ch0[i] ?? 0;
      const s1 = ch1 ? (ch1[i] ?? 0) : s0;
      const mono = (s0 + s1) * 0.5;
      const emphasized = mono - 0.92 * prevSample;
      prevSample = mono;
      sumSq += emphasized * emphasized;
      count += 1;
    }
    const rms = count > 0 ? Math.sqrt(sumSq / count) : 0;
    rawRms[f] = rms;
    if (rms > 0.002) {
      nonZeroVals.push(rms);
    }
  }

  // Normalize against 95th percentile so a single loud pop doesn't crush quiet speech
  let refPeak = 0.05;
  if (nonZeroVals.length > 0) {
    nonZeroVals.sort((a, b) => a - b);
    const p95Idx = Math.min(
      nonZeroVals.length - 1,
      Math.floor(nonZeroVals.length * 0.95),
    );
    refPeak = Math.max(0.015, nonZeroVals[p95Idx] ?? 0.05);
  }

  const frames = new Float32Array(frameCount);
  for (let f = 0; f < frameCount; f += 1) {
    const norm = Math.min(1, (rawRms[f] ?? 0) / refPeak);
    // Slight gamma compression for natural dynamic range without boosting silence
    frames[f] = norm < 0.04 ? 0 : Math.pow(norm, 0.78);
  }

  const result: SpeechEnvelopeData = {
    frames,
    frameMs,
    durationSec: audioBuffer.duration,
  };

  if (cacheKey) {
    setSpeechEnvelopeCache(cacheKey, result);
  }
  return result;
}

/**
 * Decodes an audio URL via Web Audio API and extracts a high-resolution (default 30ms)
 * voice-focused RMS speech envelope in `[0..1]` for accurate 1:1 lip-sync.
 */
export async function extractSpeechEnvelopeFromUrl(
  url: string,
  frameMs = 30,
): Promise<SpeechEnvelopeData | null> {
  if (typeof window === "undefined" || !url) {
    return null;
  }

  const cached = speechEnvelopeCache.get(url);
  if (cached && cached.frameMs === frameMs) {
    setSpeechEnvelopeCache(url, cached);
    return cached;
  }

  const AudioCtx =
    window.AudioContext ||
    (window as unknown as { webkitAudioContext?: typeof AudioContext })
      .webkitAudioContext;
  if (!AudioCtx) {
    return null;
  }

  let audioCtx: AudioContext | null = null;
  try {
    const response = await fetch(url);
    if (!response.ok) {
      return null;
    }
    const arrayBuffer = await response.arrayBuffer();
    audioCtx = new AudioCtx();
    const audioBuffer = await audioCtx.decodeAudioData(arrayBuffer);
    return extractSpeechEnvelopeFromAudioBuffer(audioBuffer, frameMs, url);
  } catch {
    return null;
  } finally {
    if (audioCtx) {
      void audioCtx.close().catch(() => undefined);
    }
  }
}

export function sampleSpeechEnvelopeAtTime(
  envelope: SpeechEnvelopeData,
  timeSec: number,
): number {
  if (envelope.frames.length === 0 || !Number.isFinite(timeSec) || timeSec < 0) {
    return 0;
  }
  const exactIdx = (timeSec * 1000) / envelope.frameMs;
  const lo = Math.floor(exactIdx);
  if (lo >= envelope.frames.length) {
    return 0;
  }
  const hi = Math.min(envelope.frames.length - 1, lo + 1);
  const frac = exactIdx - lo;
  const v0 = envelope.frames[lo] ?? 0;
  const v1 = envelope.frames[hi] ?? v0;
  return v0 * (1 - frac) + v1 * frac;
}

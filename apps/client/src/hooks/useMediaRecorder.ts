import { useCallback, useEffect, useRef, useState } from "react";
import {
  loadDefaultAudioInputId,
  loadDefaultVideoInputId,
  loadMicGain,
} from "../services/storage";
import { isAndroidMobile } from "../services/platform";
import { micGainToLinear } from "../utils/knobs";
import { LIVE_FRAME_MIME, LiveFrameSender } from "../utils/liveFrameStream";

export type RecorderMode = "video" | "audio";
export type RecorderStatus =
  | "idle"
  | "requesting"
  | "ready"
  | "recording"
  | "paused"
  | "stopped"
  | "error";

export interface RecordedResult {
  file: File;
  objectUrl: string;
  durationSec: number;
  mimeType: string;
  waveform: number[];
}

export interface UseMediaRecorderOptions {
  mode: RecorderMode;
  maxDurationSec: number;
  onFinished?: (result: RecordedResult) => void;
  liveStreaming?: boolean;
  liveVideoFrameTransport?: boolean;
  timesliceMs?: number;
  onStreamStart?: (info: { mimeType: string }) => void;
  onStreamChunk?: (chunk: { blob: Blob; seq: number; micLevel: number }) => void;
  onStreamStop?: () => void;
  onRecordingStart?: () => void;
  onRecordingEnd?: () => void;
}

// Disable browser AEC/NS/AGC so app playback never pumps or compresses mic recordings.
const MIC_AUDIO_CONSTRAINTS: MediaTrackConstraints = {
  echoCancellation: false,
  noiseSuppression: false,
  autoGainControl: false,
};

// Lower resolution & bitrate for live video broadcasts to cut latency/delay.
const LIVE_VIDEO_CONSTRAINTS: MediaTrackConstraints = {
  width: { ideal: 426, max: 480 },
  height: { ideal: 240, max: 270 },
  frameRate: { ideal: 24, max: 24 },
};

const RECORDED_VIDEO_CONSTRAINTS: MediaTrackConstraints = {
  width: { ideal: 854, max: 854 },
  height: { ideal: 480, max: 480 },
  frameRate: { ideal: 30, max: 30 },
};

const ANDROID_PORTRAIT_LIVE_VIDEO_CONSTRAINTS: MediaTrackConstraints = {
  width: { ideal: 240, max: 270 },
  height: { ideal: 426, max: 480 },
  frameRate: { ideal: 20, max: 24 },
};

const ANDROID_PORTRAIT_RECORDED_VIDEO_CONSTRAINTS: MediaTrackConstraints = {
  width: { ideal: 480, max: 540 },
  height: { ideal: 854, max: 960 },
  frameRate: { ideal: 30, max: 30 },
};

function isPortraitViewport(): boolean {
  return (
    typeof window !== "undefined" && window.innerHeight >= window.innerWidth
  );
}

function resolveVideoConstraints(
  live: boolean,
  isAndroid: boolean,
): MediaTrackConstraints {
  if (isAndroid && isPortraitViewport()) {
    return live
      ? ANDROID_PORTRAIT_LIVE_VIDEO_CONSTRAINTS
      : ANDROID_PORTRAIT_RECORDED_VIDEO_CONSTRAINTS;
  }
  return live ? LIVE_VIDEO_CONSTRAINTS : RECORDED_VIDEO_CONSTRAINTS;
}

// Prefer VP8+Opus over VP9 for WebView2/Chromium MediaRecorder stability
// (VP9 software encoding frequently produces broken clusters/seeks in WebView2).
const VIDEO_MIME_CANDIDATES = [
  "video/webm;codecs=vp8,opus",
  "video/webm",
  "video/mp4",
  "video/webm;codecs=vp9,opus",
];

const AUDIO_MIME_CANDIDATES = [
  "audio/webm;codecs=opus",
  "audio/ogg;codecs=opus",
  "audio/webm",
  "audio/mp4",
];

const LIVE_VIDEO_MIME_WITH_AUDIO = [
  "video/webm;codecs=vp8,opus",
  "video/webm",
];

const LIVE_VIDEO_MIME_NO_AUDIO = [
  "video/webm;codecs=vp8",
  "video/webm",
];

const LIVE_AUDIO_MIME_CANDIDATES = [
  "audio/webm;codecs=opus",
  "audio/webm",
];

function pickLiveMimeType(mode: RecorderMode, hasAudio: boolean): string | undefined {
  if (typeof MediaRecorder === "undefined") {
    return undefined;
  }
  const candidates =
    mode === "video"
      ? hasAudio
        ? LIVE_VIDEO_MIME_WITH_AUDIO
        : LIVE_VIDEO_MIME_NO_AUDIO
      : LIVE_AUDIO_MIME_CANDIDATES;
  for (const mime of candidates) {
    if (MediaRecorder.isTypeSupported(mime)) {
      return mime;
    }
  }
  return pickSupportedMimeType(mode);
}

function pickSupportedMimeType(mode: RecorderMode): string | undefined {
  if (typeof MediaRecorder === "undefined") {
    return undefined;
  }
  const candidates =
    mode === "video" ? VIDEO_MIME_CANDIDATES : AUDIO_MIME_CANDIDATES;
  for (const mime of candidates) {
    if (MediaRecorder.isTypeSupported(mime)) {
      return mime;
    }
  }
  return undefined;
}

function downsampleWaveform(samples: readonly number[], targetBins = 32): number[] {
  if (samples.length === 0) {
    return [];
  }
  if (samples.length <= targetBins) {
    return samples.map((v) => Number(Math.max(0.08, Math.min(1, v)).toFixed(3)));
  }
  const out: number[] = [];
  const step = samples.length / targetBins;
  for (let i = 0; i < targetBins; i += 1) {
    const start = Math.floor(i * step);
    const end = Math.max(start + 1, Math.floor((i + 1) * step));
    let peak = 0;
    for (let j = start; j < end && j < samples.length; j += 1) {
      const val = samples[j] ?? 0;
      if (val > peak) {
        peak = val;
      }
    }
    out.push(Number(Math.max(0.08, Math.min(1, peak)).toFixed(3)));
  }
  return out;
}

function formatRecordingDate(date: Date): string {
  const yyyy = date.getFullYear();
  const mm = String(date.getMonth() + 1).padStart(2, "0");
  const dd = String(date.getDate()).padStart(2, "0");
  const hh = String(date.getHours()).padStart(2, "0");
  const min = String(date.getMinutes()).padStart(2, "0");
  return `${yyyy}-${mm}-${dd}_${hh}-${min}`;
}

function mapMediaDeviceError(err: unknown, mode: RecorderMode): string {
  if (err instanceof DOMException) {
    if (err.name === "NotAllowedError" || err.name === "PermissionDeniedError") {
      return mode === "video"
        ? "Brak uprawnień do kamery lub mikrofonu. Zezwól na dostęp w ustawieniach systemu/przeglądarki."
        : "Brak uprawnień do mikrofonu. Zezwól na dostęp w ustawieniach systemu/przeglądarki.";
    }
    if (err.name === "NotFoundError" || err.name === "DevicesNotFoundError") {
      return mode === "video"
        ? "Nie znaleziono kamery lub mikrofonu."
        : "Nie znaleziono mikrofonu.";
    }
    if (err.name === "NotReadableError" || err.name === "TrackStartError") {
      return mode === "video"
        ? "Kamera lub mikrofon są obecnie używane przez inną aplikację."
        : "Mikrofon jest obecnie używany przez inną aplikację.";
    }
    if (err.name === "OverconstrainedError") {
      return "Nie udało się uruchomić urządzenia nagrywającego w wymaganej konfiguracji.";
    }
  }
  if (err instanceof Error && err.message.trim().length > 0) {
    return err.message;
  }
  return "Nie udało się rozpocząć nagrywania.";
}

function delayMs(ms: number): Promise<void> {
  return new Promise((resolve) => {
    window.setTimeout(resolve, ms);
  });
}

async function acquireMediaStream(
  mode: RecorderMode,
  opts: { live: boolean; facingMode: "user" | "environment" },
): Promise<MediaStream> {
  const isAndroid = isAndroidMobile();
  const audioDeviceId = isAndroid ? null : loadDefaultAudioInputId();
  const videoDeviceId = isAndroid ? null : loadDefaultVideoInputId();
  const audioConstraints: MediaTrackConstraints | boolean = isAndroid
    ? true
    : audioDeviceId
      ? { ...MIC_AUDIO_CONSTRAINTS, deviceId: { ideal: audioDeviceId } }
      : MIC_AUDIO_CONSTRAINTS;
  const baseVideoConstraints = resolveVideoConstraints(opts.live, isAndroid);
  const videoConstraints: MediaTrackConstraints = isAndroid
    ? { ...baseVideoConstraints, facingMode: { exact: opts.facingMode } }
    : videoDeviceId
      ? { ...baseVideoConstraints, deviceId: { ideal: videoDeviceId } }
      : baseVideoConstraints;

  try {
    return await navigator.mediaDevices.getUserMedia(
      mode === "video"
        ? { video: videoConstraints, audio: audioConstraints }
        : { video: false, audio: audioConstraints },
    );
  } catch (primaryErr) {
    const errName =
      primaryErr instanceof DOMException ? primaryErr.name : "";
    const shouldRetryRelaxed =
      errName === "OverconstrainedError" ||
      errName === "NotReadableError" ||
      errName === "TrackStartError";
    if (!shouldRetryRelaxed) {
      throw primaryErr;
    }

    if (mode === "video") {
      console.warn(
        "[useMediaRecorder] Primary video getUserMedia failed, retrying relaxed constraints:",
        primaryErr,
      );
      if (isAndroid && (errName === "NotReadableError" || errName === "TrackStartError")) {
        await delayMs(220);
      }
      try {
        return await navigator.mediaDevices.getUserMedia({
          video: { facingMode: { ideal: opts.facingMode } },
          audio: true,
        });
      } catch (relaxedErr) {
        console.warn(
          "[useMediaRecorder] Relaxed video+audio failed, retrying after short delay:",
          relaxedErr,
        );
        await delayMs(220);
        try {
          return await navigator.mediaDevices.getUserMedia({
            video: { facingMode: { ideal: opts.facingMode } },
            audio: true,
          });
        } catch (secondErr) {
          console.warn(
            "[useMediaRecorder] Second video+audio retry failed, falling back to video-only:",
            secondErr,
          );
          return await navigator.mediaDevices.getUserMedia({
            video: { facingMode: { ideal: opts.facingMode } },
            audio: false,
          });
        }
      }
    }

    console.warn(
      "[useMediaRecorder] Primary audio getUserMedia failed, retrying relaxed constraints:",
      primaryErr,
    );
    await delayMs(180);
    if (isAndroid) {
      try {
        return await navigator.mediaDevices.getUserMedia({
          video: false,
          audio: MIC_AUDIO_CONSTRAINTS,
        });
      } catch (relaxedAudioErr) {
        console.warn(
          "[useMediaRecorder] Android explicit mic constraints failed, retrying default audio:",
          relaxedAudioErr,
        );
        await delayMs(180);
      }
    }
    return await navigator.mediaDevices.getUserMedia({
      video: false,
      audio: true,
    });
  }
}

export function useMediaRecorder({
  mode,
  maxDurationSec,
  onFinished,
  liveStreaming = false,
  liveVideoFrameTransport = false,
  timesliceMs = 250,
  onStreamStart,
  onStreamChunk,
  onStreamStop,
  onRecordingStart,
  onRecordingEnd,
}: UseMediaRecorderOptions) {
  const [status, setStatus] = useState<RecorderStatus>("idle");
  const [stream, setStream] = useState<MediaStream | null>(null);
  const [elapsedMs, setElapsedMs] = useState(0);
  const [micLevel, setMicLevel] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [hasAudioTrack, setHasAudioTrack] = useState(true);
  const [facingMode, setFacingMode] = useState<"user" | "environment">("user");
  const facingModeRef = useRef<"user" | "environment">("user");
  facingModeRef.current = facingMode;

  const recorderRef = useRef<MediaRecorder | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const chunksRef = useRef<Blob[]>([]);
  const audioCtxRef = useRef<AudioContext | null>(null);
  const analyserRef = useRef<AnalyserNode | null>(null);
  const rafIdRef = useRef<number | null>(null);
  const timerIdRef = useRef<number | null>(null);
  const activeSegmentStartRef = useRef<number | null>(null);
  const accumulatedMsRef = useRef<number>(0);
  const statusRef = useRef<RecorderStatus>("idle");
  const cancelledRef = useRef<boolean>(false);
  const waveformSamplesRef = useRef<number[]>([]);
  const lastSampleTsRef = useRef<number>(0);
  const pendingStopResolverRef = useRef<((res: RecordedResult | null) => void) | null>(null);
  const onFinishedRef = useRef(onFinished);
  const maxDurationSecRef = useRef(maxDurationSec);
  const liveStreamingRef = useRef(liveStreaming);
  const liveVideoFrameTransportRef = useRef(liveVideoFrameTransport);
  const liveFrameSenderRef = useRef<LiveFrameSender | null>(null);
  const timesliceMsRef = useRef(timesliceMs);
  const onStreamStartRef = useRef(onStreamStart);
  const onStreamChunkRef = useRef(onStreamChunk);
  const onStreamStopRef = useRef(onStreamStop);
  const onRecordingStartRef = useRef(onRecordingStart);
  const onRecordingEndRef = useRef(onRecordingEnd);
  const micLevelRef = useRef(0);
  const lastUiMicLevelRef = useRef(0);
  const lastUiMicEmitTsRef = useRef(0);
  const streamSeqRef = useRef(0);
  const streamStartedRef = useRef(false);
  const micGainCleanupRef = useRef<(() => void) | null>(null);

  onFinishedRef.current = onFinished;
  maxDurationSecRef.current = maxDurationSec;
  liveStreamingRef.current = liveStreaming;
  liveVideoFrameTransportRef.current = liveVideoFrameTransport;
  timesliceMsRef.current = timesliceMs;
  onStreamStartRef.current = onStreamStart;
  onStreamChunkRef.current = onStreamChunk;
  onStreamStopRef.current = onStreamStop;
  onRecordingStartRef.current = onRecordingStart;
  onRecordingEndRef.current = onRecordingEnd;

  const setStatusSynced = useCallback((next: RecorderStatus) => {
    statusRef.current = next;
    setStatus(next);
  }, []);

  const stopTimer = useCallback(() => {
    if (timerIdRef.current !== null) {
      window.clearInterval(timerIdRef.current);
      timerIdRef.current = null;
    }
  }, []);

  const stopMeterAndTimers = useCallback(() => {
    stopTimer();
    if (rafIdRef.current !== null) {
      window.cancelAnimationFrame(rafIdRef.current);
      rafIdRef.current = null;
    }
    if (audioCtxRef.current) {
      void audioCtxRef.current.close().catch(() => undefined);
      audioCtxRef.current = null;
    }
    analyserRef.current = null;
    micLevelRef.current = 0;
    lastUiMicLevelRef.current = 0;
    lastUiMicEmitTsRef.current = 0;
    setMicLevel(0);
  }, [stopTimer]);

  const runMicGainCleanup = useCallback(() => {
    const cleanup = micGainCleanupRef.current;
    micGainCleanupRef.current = null;
    if (cleanup) {
      try {
        cleanup();
      } catch {
        // Ignore cleanup errors.
      }
    }
  }, []);

  const releaseStream = useCallback(() => {
    runMicGainCleanup();
    if (streamRef.current) {
      for (const track of streamRef.current.getTracks()) {
        track.stop();
      }
      streamRef.current = null;
    }
    setStream(null);
  }, [runMicGainCleanup]);

  const applyMicGain = useCallback(async (mediaStream: MediaStream): Promise<MediaStream> => {
    runMicGainCleanup();
    const linearGain = micGainToLinear(loadMicGain());
    if (
      Math.abs(linearGain - 1) < 0.005 ||
      mediaStream.getAudioTracks().length === 0
    ) {
      return mediaStream;
    }
    try {
      const AudioCtx =
        window.AudioContext ||
        (window as unknown as { webkitAudioContext?: typeof AudioContext })
          .webkitAudioContext;
      if (!AudioCtx) {
        return mediaStream;
      }
      const ctx = new AudioCtx();
      await ctx.resume().catch(() => {});
      const source = ctx.createMediaStreamSource(mediaStream);
      const gainNode = ctx.createGain();
      gainNode.gain.value = linearGain;
      const dest = ctx.createMediaStreamDestination();
      source.connect(gainNode);
      gainNode.connect(dest);
      const destTrack = dest.stream.getAudioTracks()[0];
      if (!destTrack) {
        try {
          source.disconnect();
          gainNode.disconnect();
        } catch {
          // Ignore disconnect errors.
        }
        void ctx.close().catch(() => {});
        return mediaStream;
      }
      const originalAudioTracks = mediaStream.getAudioTracks();
      const processed = new MediaStream([
        ...mediaStream.getVideoTracks(),
        destTrack,
      ]);
      micGainCleanupRef.current = () => {
        for (const track of originalAudioTracks) {
          try {
            track.stop();
          } catch {
            // Ignore track stop errors.
          }
        }
        try {
          source.disconnect();
          gainNode.disconnect();
        } catch {
          // Ignore disconnect errors.
        }
        try {
          destTrack.stop();
        } catch {
          // Ignore track stop errors.
        }
        void ctx.close().catch(() => {});
      };
      return processed;
    } catch {
      return mediaStream;
    }
  }, [runMicGainCleanup]);

  const computeCurrentElapsedMs = useCallback((): number => {
    const segStart = activeSegmentStartRef.current;
    if (segStart !== null && statusRef.current === "recording") {
      return accumulatedMsRef.current + Math.max(0, performance.now() - segStart);
    }
    return accumulatedMsRef.current;
  }, []);

  const stop = useCallback((): Promise<RecordedResult | null> => {
    const frameSender = liveFrameSenderRef.current;
    if (frameSender) {
      if (activeSegmentStartRef.current !== null && statusRef.current === "recording") {
        accumulatedMsRef.current += Math.max(
          0,
          performance.now() - activeSegmentStartRef.current,
        );
        activeSegmentStartRef.current = null;
      }
      liveFrameSenderRef.current = null;
      frameSender.stop();
      stopMeterAndTimers();
      releaseStream();
      const wasStreaming = streamStartedRef.current;
      streamStartedRef.current = false;
      streamSeqRef.current = 0;
      if (wasStreaming) {
        onStreamStopRef.current?.();
      }
      setStatusSynced("idle");
      return Promise.resolve(null);
    }

    const recorder = recorderRef.current;
    if (
      !recorder ||
      (recorder.state !== "recording" && recorder.state !== "paused")
    ) {
      return Promise.resolve(null);
    }

    if (activeSegmentStartRef.current !== null && statusRef.current === "recording") {
      accumulatedMsRef.current += Math.max(
        0,
        performance.now() - activeSegmentStartRef.current,
      );
      activeSegmentStartRef.current = null;
    }

    return new Promise<RecordedResult | null>((resolve) => {
      pendingStopResolverRef.current = resolve;
      try {
        recorder.stop();
      } catch {
        pendingStopResolverRef.current = null;
        stopMeterAndTimers();
        releaseStream();
        setStatusSynced("idle");
        resolve(null);
      }
    });
  }, [releaseStream, setStatusSynced, stopMeterAndTimers]);

  const cancel = useCallback(() => {
    cancelledRef.current = true;
    const frameSender = liveFrameSenderRef.current;
    liveFrameSenderRef.current = null;
    frameSender?.stop();
    const recorder = recorderRef.current;
    recorderRef.current = null;
    if (
      recorder &&
      (recorder.state === "recording" || recorder.state === "paused")
    ) {
      try {
        recorder.stop();
      } catch {
        // Ignore stop errors during cancel
      }
    }
    if (pendingStopResolverRef.current) {
      pendingStopResolverRef.current(null);
      pendingStopResolverRef.current = null;
    }
    const wasStreaming = streamStartedRef.current;
    streamStartedRef.current = false;
    streamSeqRef.current = 0;
    if (wasStreaming) {
      onStreamStopRef.current?.();
    }
    stopMeterAndTimers();
    releaseStream();
    chunksRef.current = [];
    waveformSamplesRef.current = [];
    accumulatedMsRef.current = 0;
    activeSegmentStartRef.current = null;
    setElapsedMs(0);
    setError(null);
    setStatusSynced("idle");
  }, [releaseStream, setStatusSynced, stopMeterAndTimers]);

  const startElapsedTimer = useCallback(() => {
    timerIdRef.current = window.setInterval(() => {
      if (statusRef.current !== "recording") {
        return;
      }
      const current = computeCurrentElapsedMs();
      setElapsedMs(current);
      const limitMs = Math.max(1, maxDurationSecRef.current) * 1000;
      if (current >= limitMs) {
        void stop();
      }
    }, 100);
  }, [computeCurrentElapsedMs, stop]);

  const beginMediaRecorderOnStream = useCallback(
    (mediaStream: MediaStream) => {
      chunksRef.current = [];
      waveformSamplesRef.current = [];
      accumulatedMsRef.current = 0;
      lastSampleTsRef.current = 0;
      setElapsedMs(0);

      const isLive = liveStreamingRef.current;
      const hasAudio = mediaStream.getAudioTracks().length > 0;

      if (isLive && mode === "video" && liveVideoFrameTransportRef.current) {
        streamSeqRef.current = 0;
        streamStartedRef.current = false;
        const sender = new LiveFrameSender(mediaStream, {
          onPacket: (packet, micLevel) => {
            if (cancelledRef.current) {
              return;
            }
            const seq = streamSeqRef.current;
            streamSeqRef.current += 1;
            onStreamChunkRef.current?.({ blob: packet, seq, micLevel });
          },
        });
        liveFrameSenderRef.current = sender;
        activeSegmentStartRef.current = performance.now();
        setStatusSynced("recording");
        streamStartedRef.current = true;
        onStreamStartRef.current?.({ mimeType: LIVE_FRAME_MIME });
        sender.start();
        startElapsedTimer();
        return;
      }

      const chosenMime = isLive
        ? pickLiveMimeType(mode, hasAudio)
        : pickSupportedMimeType(mode);
      let recorder: MediaRecorder;
      try {
        recorder = chosenMime
          ? new MediaRecorder(mediaStream, {
              mimeType: chosenMime,
              ...(mode === "video"
                ? {
                    videoBitsPerSecond: isLive ? 260_000 : 950_000,
                    audioBitsPerSecond: isLive ? 64_000 : 96_000,
                  }
                : { audioBitsPerSecond: 64_000 }),
            })
          : new MediaRecorder(mediaStream);
      } catch (err) {
        stopMeterAndTimers();
        releaseStream();
        setError(mapMediaDeviceError(err, mode));
        setStatusSynced("error");
        return;
      }

      recorderRef.current = recorder;
      streamSeqRef.current = 0;
      streamStartedRef.current = false;

      const resolvedLiveMime =
        recorder.mimeType ||
        chosenMime ||
        (mode === "video" ? "video/webm;codecs=vp8,opus" : "audio/webm;codecs=opus");

      recorder.ondataavailable = (ev) => {
        if (!ev.data || ev.data.size === 0) {
          return;
        }
        if (isLive) {
          if (cancelledRef.current) {
            return;
          }
          const seq = streamSeqRef.current;
          streamSeqRef.current += 1;
          onStreamChunkRef.current?.({
            blob: ev.data,
            seq,
            micLevel: micLevelRef.current,
          });
          return;
        }
        chunksRef.current.push(ev.data);
      };

      recorder.onerror = () => {
        const wasStreaming = streamStartedRef.current;
        streamStartedRef.current = false;
        stopMeterAndTimers();
        releaseStream();
        recorderRef.current = null;
        if (wasStreaming) {
          onStreamStopRef.current?.();
        }
        setError("Wystąpił błąd podczas nagrywania.");
        setStatusSynced("error");
        if (pendingStopResolverRef.current) {
          pendingStopResolverRef.current(null);
          pendingStopResolverRef.current = null;
        }
      };

      recorder.onstop = () => {
        stopMeterAndTimers();
        releaseStream();
        recorderRef.current = null;

        if (isLive) {
          const wasStreaming = streamStartedRef.current;
          streamStartedRef.current = false;
          streamSeqRef.current = 0;
          chunksRef.current = [];
          if (wasStreaming) {
            onStreamStopRef.current?.();
          }
          setStatusSynced("idle");
          if (pendingStopResolverRef.current) {
            const resolver = pendingStopResolverRef.current;
            pendingStopResolverRef.current = null;
            resolver(null);
          }
          return;
        }

        if (cancelledRef.current) {
          chunksRef.current = [];
          if (pendingStopResolverRef.current) {
            pendingStopResolverRef.current(null);
            pendingStopResolverRef.current = null;
          }
          return;
        }

        onRecordingEndRef.current?.();
        const finalMime =
          recorder.mimeType ||
          chosenMime ||
          (mode === "video" ? "video/webm" : "audio/webm");
        const blob = new Blob(chunksRef.current, { type: finalMime });
        chunksRef.current = [];

        const totalMs = Math.max(500, accumulatedMsRef.current);
        const durationSec = Math.max(0.5, Math.round(totalMs / 100) / 10);
        const ext = finalMime.includes("mp4")
          ? mode === "video"
            ? "mp4"
            : "m4a"
          : finalMime.includes("ogg")
            ? "ogg"
            : "webm";
        const dateStamp = formatRecordingDate(new Date());
        const fileName =
          mode === "video"
            ? `${dateStamp}-TRANSMITION.${ext}`
            : `glosowka-${dateStamp}.${ext}`;
        const file = new File([blob], fileName, { type: finalMime });
        const objectUrl = URL.createObjectURL(blob);
        const waveform = downsampleWaveform(waveformSamplesRef.current, 48);

        const result: RecordedResult = {
          file,
          objectUrl,
          durationSec,
          mimeType: finalMime,
          waveform,
        };

        setStatusSynced("stopped");
        if (pendingStopResolverRef.current) {
          const resolver = pendingStopResolverRef.current;
          pendingStopResolverRef.current = null;
          resolver(result);
        }
        onFinishedRef.current?.(result);
      };

      activeSegmentStartRef.current = performance.now();
      setStatusSynced("recording");
      if (isLive) {
        streamStartedRef.current = true;
        onStreamStartRef.current?.({ mimeType: resolvedLiveMime });
        recorder.start(Math.max(100, timesliceMsRef.current));
      } else {
        recorder.start();
        onRecordingStartRef.current?.();
      }

      startElapsedTimer();
    },
    [
      mode,
      releaseStream,
      setStatusSynced,
      startElapsedTimer,
      stopMeterAndTimers,
    ],
  );

  const attachMicMeter = useCallback((mediaStream: MediaStream) => {
    if (rafIdRef.current !== null) {
      window.cancelAnimationFrame(rafIdRef.current);
      rafIdRef.current = null;
    }
    if (audioCtxRef.current) {
      void audioCtxRef.current.close().catch(() => undefined);
      audioCtxRef.current = null;
    }
    analyserRef.current = null;

    if (mediaStream.getAudioTracks().length === 0) {
      return;
    }
    try {
      const AudioCtx =
        window.AudioContext ||
        (window as unknown as { webkitAudioContext?: typeof AudioContext })
          .webkitAudioContext;
      if (!AudioCtx) {
        return;
      }
      const audioCtx = new AudioCtx();
      const source = audioCtx.createMediaStreamSource(mediaStream);
      const analyser = audioCtx.createAnalyser();
      analyser.fftSize = 256;
      analyser.smoothingTimeConstant = 0.65;
      source.connect(analyser);
      audioCtxRef.current = audioCtx;
      analyserRef.current = analyser;

      const dataArray = new Uint8Array(analyser.fftSize);
      const tickMeter = () => {
        if (!analyserRef.current) {
          return;
        }
        const now = performance.now();
        const isHidden =
          typeof document !== "undefined" && Boolean(document.hidden);
        if (statusRef.current === "paused") {
          micLevelRef.current = 0;
          if (lastUiMicLevelRef.current !== 0) {
            lastUiMicLevelRef.current = 0;
            lastUiMicEmitTsRef.current = now;
            if (!isHidden) {
              setMicLevel(0);
            }
          }
        } else {
          analyserRef.current.getByteTimeDomainData(dataArray);
          let sumSq = 0;
          for (let i = 0; i < dataArray.length; i += 1) {
            const centered = ((dataArray[i] ?? 128) - 128) / 128;
            sumSq += centered * centered;
          }
          const rms = Math.sqrt(sumSq / dataArray.length);
          const normalized = Math.min(1, Math.pow(rms * 3.6, 0.78));
          micLevelRef.current = normalized;

          const delta = Math.abs(normalized - lastUiMicLevelRef.current);
          const shouldEmitZero =
            normalized === 0 && lastUiMicLevelRef.current !== 0;
          if (
            !isHidden &&
            (shouldEmitZero ||
              (now - lastUiMicEmitTsRef.current >= 50 && delta >= 0.02))
          ) {
            lastUiMicLevelRef.current = normalized;
            lastUiMicEmitTsRef.current = now;
            setMicLevel(normalized);
          }

          if (
            statusRef.current === "recording" &&
            now - lastSampleTsRef.current >= 90
          ) {
            lastSampleTsRef.current = now;
            waveformSamplesRef.current.push(normalized);
          }
        }
        rafIdRef.current = window.requestAnimationFrame(tickMeter);
      };
      rafIdRef.current = window.requestAnimationFrame(tickMeter);
    } catch {
      // Non-fatal
    }
  }, []);

  /**
   * Opens camera/microphone stream and live VU meter.
   * When `autoStart` is true (e.g. MSG voice), recording begins immediately;
   * otherwise enters `ready` standby state until `startRecording()` is called.
   */
  const prepare = useCallback(
    async (options?: { autoStart?: boolean }) => {
      if (
        statusRef.current === "requesting" ||
        statusRef.current === "ready" ||
        statusRef.current === "recording" ||
        statusRef.current === "paused"
      ) {
        return;
      }

      if (
        typeof navigator === "undefined" ||
        !navigator.mediaDevices ||
        typeof navigator.mediaDevices.getUserMedia !== "function"
      ) {
        setError(
          "Twoja przeglądarka lub system nie obsługuje nagrywania z urządzeń.",
        );
        setStatusSynced("error");
        return;
      }

      if (typeof MediaRecorder === "undefined") {
        setError(
          "Nagrywanie MediaRecorder nie jest obsługiwane w tym środowisku.",
        );
        setStatusSynced("error");
        return;
      }

      cancelledRef.current = false;
      setError(null);
      setElapsedMs(0);
      accumulatedMsRef.current = 0;
      activeSegmentStartRef.current = null;
      chunksRef.current = [];
      waveformSamplesRef.current = [];
      lastSampleTsRef.current = 0;
      setStatusSynced("requesting");

      let mediaStream: MediaStream;
      try {
        mediaStream = await acquireMediaStream(mode, {
          live: liveStreamingRef.current,
          facingMode: facingModeRef.current,
        });
      } catch (err) {
        if (cancelledRef.current) {
          return;
        }
        console.error(
          "[useMediaRecorder] prepare getUserMedia failed:",
          err instanceof DOMException
            ? { name: err.name, message: err.message }
            : err,
          err,
        );
        setError(mapMediaDeviceError(err, mode));
        setStatusSynced("error");
        return;
      }

      if (cancelledRef.current) {
        for (const track of mediaStream.getTracks()) {
          track.stop();
        }
        return;
      }

      const processedStream = await applyMicGain(mediaStream);
      if (cancelledRef.current) {
        for (const track of processedStream.getTracks()) {
          track.stop();
        }
        for (const track of mediaStream.getTracks()) {
          track.stop();
        }
        runMicGainCleanup();
        return;
      }

      streamRef.current = processedStream;
      setStream(processedStream);
      setHasAudioTrack(processedStream.getAudioTracks().length > 0);
      attachMicMeter(processedStream);

      if (options?.autoStart) {
        beginMediaRecorderOnStream(processedStream);
      } else {
        setStatusSynced("ready");
      }
    },
    [applyMicGain, attachMicMeter, beginMediaRecorderOnStream, mode, runMicGainCleanup, setStatusSynced],
  );

  /**
   * Starts MediaRecorder capture from `ready` standby state.
   * For video, reacquires a fresh MediaStream so Chromium/WebView2 resets WebM
   * frame timestamps to 0.0s instead of carrying over standby preview elapsed time.
   */
  const startRecording = useCallback(async () => {
    const existingStream = streamRef.current;
    if (!existingStream || statusRef.current !== "ready") {
      return;
    }

    if (mode === "video" && !isAndroidMobile()) {
      runMicGainCleanup();
      for (const track of existingStream.getTracks()) {
        track.stop();
      }
      streamRef.current = null;
      try {
        const freshStream = await acquireMediaStream("video", {
          live: liveStreamingRef.current,
          facingMode: facingModeRef.current,
        });
        if (cancelledRef.current) {
          for (const track of freshStream.getTracks()) {
            track.stop();
          }
          return;
        }
        const processedFresh = await applyMicGain(freshStream);
        if (cancelledRef.current) {
          for (const track of processedFresh.getTracks()) {
            track.stop();
          }
          for (const track of freshStream.getTracks()) {
            track.stop();
          }
          runMicGainCleanup();
          return;
        }
        streamRef.current = processedFresh;
        setStream(processedFresh);
        setHasAudioTrack(processedFresh.getAudioTracks().length > 0);
        attachMicMeter(processedFresh);
        beginMediaRecorderOnStream(processedFresh);
      } catch (err) {
        stopMeterAndTimers();
        releaseStream();
        setError(mapMediaDeviceError(err, mode));
        setStatusSynced("error");
      }
      return;
    }

    beginMediaRecorderOnStream(existingStream);
  }, [
    applyMicGain,
    attachMicMeter,
    beginMediaRecorderOnStream,
    mode,
    releaseStream,
    runMicGainCleanup,
    setStatusSynced,
    stopMeterAndTimers,
  ]);

  const pause = useCallback(() => {
    const frameSender = liveFrameSenderRef.current;
    if (frameSender) {
      if (activeSegmentStartRef.current !== null) {
        accumulatedMsRef.current += Math.max(
          0,
          performance.now() - activeSegmentStartRef.current,
        );
        activeSegmentStartRef.current = null;
        setElapsedMs(accumulatedMsRef.current);
      }
      frameSender.pause();
      setStatusSynced("paused");
      return;
    }
    const recorder = recorderRef.current;
    if (!recorder || recorder.state !== "recording") {
      return;
    }
    if (activeSegmentStartRef.current !== null) {
      accumulatedMsRef.current += Math.max(
        0,
        performance.now() - activeSegmentStartRef.current,
      );
      activeSegmentStartRef.current = null;
      setElapsedMs(accumulatedMsRef.current);
    }
    try {
      recorder.pause();
      setStatusSynced("paused");
    } catch {
      // Some platforms may not support pause
    }
  }, [setStatusSynced]);

  const resume = useCallback(() => {
    const frameSender = liveFrameSenderRef.current;
    if (frameSender) {
      frameSender.resume();
      activeSegmentStartRef.current = performance.now();
      setStatusSynced("recording");
      return;
    }
    const recorder = recorderRef.current;
    if (!recorder || recorder.state !== "paused") {
      return;
    }
    try {
      recorder.resume();
      activeSegmentStartRef.current = performance.now();
      setStatusSynced("recording");
    } catch {
      // Ignore resume errors
    }
  }, [setStatusSynced]);

  useEffect(() => {
    return () => {
      cancelledRef.current = true;
      const frameSender = liveFrameSenderRef.current;
      liveFrameSenderRef.current = null;
      frameSender?.stop();
      const recorder = recorderRef.current;
      recorderRef.current = null;
      if (
        recorder &&
        (recorder.state === "recording" || recorder.state === "paused")
      ) {
        try {
          recorder.stop();
        } catch {
          // ignore
        }
      }
      if (streamStartedRef.current) {
        streamStartedRef.current = false;
        onStreamStopRef.current?.();
      }
      stopMeterAndTimers();
      releaseStream();
    };
  }, [releaseStream, stopMeterAndTimers]);

  const toggleFacingMode = useCallback(() => {
    setFacingMode((prev) => {
      const next = prev === "user" ? "environment" : "user";
      facingModeRef.current = next;
      return next;
    });
  }, []);

  const switchCamera = useCallback(async () => {
    if (mode !== "video") {
      return;
    }
    const nextFacing: "user" | "environment" =
      facingModeRef.current === "user" ? "environment" : "user";
    facingModeRef.current = nextFacing;
    setFacingMode(nextFacing);

    const currentStatus = statusRef.current;
    const currentStream = streamRef.current;

    if (currentStatus === "ready" && currentStream) {
      runMicGainCleanup();
      for (const track of currentStream.getTracks()) {
        track.stop();
      }
      streamRef.current = null;
      await delayMs(180);
      if (cancelledRef.current) {
        return;
      }
      try {
        const fresh = await acquireMediaStream("video", {
          live: liveStreamingRef.current,
          facingMode: nextFacing,
        });
        const processed = await applyMicGain(fresh);
        if (cancelledRef.current) {
          for (const track of processed.getTracks()) {
            track.stop();
          }
          return;
        }
        streamRef.current = processed;
        setStream(processed);
        setHasAudioTrack(processed.getAudioTracks().length > 0);
        attachMicMeter(processed);
      } catch (err) {
        console.error("[useMediaRecorder] switchCamera (ready) failed:", err);
        setError(mapMediaDeviceError(err, "video"));
        setStatusSynced("error");
      }
      return;
    }

    if (
      currentStatus === "recording" &&
      liveFrameSenderRef.current &&
      currentStream
    ) {
      for (const track of currentStream.getVideoTracks()) {
        track.stop();
      }
      await delayMs(180);
      if (cancelledRef.current || statusRef.current !== "recording") {
        return;
      }
      try {
        const baseVideoConstraints = resolveVideoConstraints(
          liveStreamingRef.current,
          isAndroidMobile(),
        );
        let nextVideoStream: MediaStream;
        try {
          nextVideoStream = await navigator.mediaDevices.getUserMedia({
            video: { ...baseVideoConstraints, facingMode: { exact: nextFacing } },
            audio: false,
          });
        } catch {
          nextVideoStream = await navigator.mediaDevices.getUserMedia({
            video: { ...baseVideoConstraints, facingMode: { ideal: nextFacing } },
            audio: false,
          });
        }
        const nextVideoTrack = nextVideoStream.getVideoTracks()[0];
        if (!nextVideoTrack) {
          return;
        }
        const combined = new MediaStream([
          nextVideoTrack,
          ...currentStream.getAudioTracks(),
        ]);
        streamRef.current = combined;
        setStream(combined);
        liveFrameSenderRef.current?.replaceVideoStream(combined);
      } catch (err) {
        console.error("[useMediaRecorder] switchCamera (live) failed:", err);
      }
    }
  }, [applyMicGain, attachMicMeter, mode, runMicGainCleanup, setStatusSynced]);

  return {
    status,
    stream,
    elapsedMs,
    elapsedSec: elapsedMs / 1000,
    micLevel,
    hasAudioTrack,
    facingMode,
    error,
    prepare,
    startRecording,
    pause,
    resume,
    stop,
    cancel,
    toggleFacingMode,
    switchCamera,
  };
}

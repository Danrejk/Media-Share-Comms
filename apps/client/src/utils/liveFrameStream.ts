import { isAndroidMobile } from "../services/platform";
import { base64ToUint8Array } from "./liveStreamPlayer";

/**
 * Frame-based live camera transport used in place of WebKitGTK's broken
 * MediaSource/WebM playback path. Each base64 packet starts with a one-byte
 * kind marker:
 *   0x01 + JPEG frame bytes
 *   0x02 + u32le sample rate + mono Int16LE PCM samples
 */
export const LIVE_FRAME_MIME = "video/x-msc-frames";

export type LivePacket =
  | { kind: "frame"; jpeg: Uint8Array }
  | { kind: "audio"; sampleRate: number; samples: Float32Array };

export function wrapFramePacket(jpeg: Uint8Array): Uint8Array {
  const packet = new Uint8Array(1 + jpeg.byteLength);
  packet[0] = 0x01;
  packet.set(jpeg, 1);
  return packet;
}

export function buildAudioPacket(
  samples: Float32Array,
  sampleRate: number,
): Uint8Array {
  const packet = new Uint8Array(5 + samples.length * 2);
  packet[0] = 0x02;
  const view = new DataView(packet.buffer);
  view.setUint32(1, Math.max(8000, Math.round(sampleRate)), true);
  for (let i = 0; i < samples.length; i += 1) {
    const sample = Math.max(-1, Math.min(1, samples[i] ?? 0));
    const int16 =
      sample < 0 ? Math.round(sample * 0x8000) : Math.round(sample * 0x7fff);
    view.setInt16(5 + i * 2, int16, true);
  }
  return packet;
}

export function parseLivePacket(bytes: Uint8Array): LivePacket | null {
  if (bytes.byteLength < 2) {
    return null;
  }
  if (bytes[0] === 0x01) {
    return { kind: "frame", jpeg: bytes.subarray(1) };
  }
  if (bytes[0] === 0x02 && bytes.byteLength >= 6) {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const sampleRate = view.getUint32(1, true);
    if (!Number.isFinite(sampleRate) || sampleRate < 8000 || sampleRate > 192000) {
      return null;
    }
    const sampleCount = Math.floor((bytes.byteLength - 5) / 2);
    if (sampleCount <= 0) {
      return null;
    }
    const samples = new Float32Array(sampleCount);
    for (let i = 0; i < sampleCount; i += 1) {
      samples[i] = view.getInt16(5 + i * 2, true) / 0x8000;
    }
    return { kind: "audio", sampleRate, samples };
  }
  return null;
}

export function computeLiveFrameDimensions(
  videoWidth: number,
  videoHeight: number,
  maxLongSide: number,
): { width: number; height: number } {
  if (
    !Number.isFinite(videoWidth) ||
    !Number.isFinite(videoHeight) ||
    videoWidth <= 0 ||
    videoHeight <= 0
  ) {
    return { width: 320, height: 180 };
  }
  const longSide = Math.max(videoWidth, videoHeight);
  const scale = Math.min(1, maxLongSide / longSide);
  const width = Math.max(2, Math.round((videoWidth * scale) / 2) * 2);
  const height = Math.max(2, Math.round((videoHeight * scale) / 2) * 2);
  return { width, height };
}

export function downsampleMonoPcm(
  samples: Float32Array,
  inputSampleRate: number,
  targetSampleRate: number,
): { samples: Float32Array; sampleRate: number } {
  if (
    !Number.isFinite(inputSampleRate) ||
    !Number.isFinite(targetSampleRate) ||
    inputSampleRate <= targetSampleRate ||
    targetSampleRate <= 0 ||
    samples.length === 0
  ) {
    return { samples, sampleRate: inputSampleRate };
  }
  const ratio = inputSampleRate / targetSampleRate;
  const outLength = Math.max(1, Math.floor(samples.length / ratio));
  const out = new Float32Array(outLength);
  const lastIndex = samples.length - 1;
  for (let i = 0; i < outLength; i += 1) {
    const srcPos = i * ratio;
    const idx0 = Math.floor(srcPos);
    const idx1 = Math.min(lastIndex, idx0 + 1);
    const frac = srcPos - idx0;
    const s0 = samples[idx0] ?? 0;
    const s1 = samples[idx1] ?? s0;
    out[i] = s0 + (s1 - s0) * frac;
  }
  return { samples: out, sampleRate: targetSampleRate };
}

const DESKTOP_MAX_LONG_SIDE = 426;
const DESKTOP_FRAME_INTERVAL_MS = 100;
const DESKTOP_JPEG_QUALITY = 0.62;
const DESKTOP_AUDIO_BUFFER_SIZE = 4096;

const MOBILE_MAX_LONG_SIDE = 288;
const MOBILE_FRAME_INTERVAL_MS = 140;
const MOBILE_JPEG_QUALITY = 0.48;
const MOBILE_AUDIO_BUFFER_SIZE = 4096;

const LIVE_AUDIO_TARGET_SAMPLE_RATE = 16000;

const FRAME_PACKET_PREFIX = new Uint8Array([0x01]);

export interface LiveFrameSenderOptions {
  onPacket: (packet: Blob, micLevel: number) => void;
}

export class LiveFrameSender {
  private readonly stream: MediaStream;
  private readonly options: LiveFrameSenderOptions;
  private video: HTMLVideoElement | null = null;
  private canvas: HTMLCanvasElement | null = null;
  private ctx: CanvasRenderingContext2D | null = null;
  private frameTimer: number | null = null;
  private frameBusy = false;
  private audioCtx: AudioContext | null = null;
  private processor: ScriptProcessorNode | null = null;
  private processorSource: MediaStreamAudioSourceNode | null = null;
  private sinkGain: GainNode | null = null;
  private running = false;
  private paused = false;
  private micLevel = 0;

  constructor(stream: MediaStream, options: LiveFrameSenderOptions) {
    this.stream = stream;
    this.options = options;
  }

  start(): void {
    if (this.running) {
      return;
    }
    this.running = true;

    const video = document.createElement("video");
    video.muted = true;
    video.playsInline = true;
    video.autoplay = true;
    video.srcObject = this.stream;
    this.video = video;
    void video.play().catch(() => {
      // The preview video element already has permission; ignore autoplay quirks.
    });

    const mobile = isAndroidMobile();
    const maxLongSide = mobile ? MOBILE_MAX_LONG_SIDE : DESKTOP_MAX_LONG_SIDE;
    const canvas = document.createElement("canvas");
    const initialDims = computeLiveFrameDimensions(
      video.videoWidth,
      video.videoHeight,
      maxLongSide,
    );
    canvas.width = initialDims.width;
    canvas.height = initialDims.height;
    this.canvas = canvas;
    this.ctx =
      canvas.getContext("2d", { alpha: false }) ?? canvas.getContext("2d");

    this.frameTimer = window.setInterval(() => {
      this.captureFrame(
        mobile ? MOBILE_JPEG_QUALITY : DESKTOP_JPEG_QUALITY,
        maxLongSide,
      );
    }, mobile ? MOBILE_FRAME_INTERVAL_MS : DESKTOP_FRAME_INTERVAL_MS);

    this.startAudio(mobile ? MOBILE_AUDIO_BUFFER_SIZE : DESKTOP_AUDIO_BUFFER_SIZE);
  }

  pause(): void {
    if (!this.running || this.paused) {
      return;
    }
    this.paused = true;
  }

  resume(): void {
    if (!this.running) {
      return;
    }
    this.paused = false;
  }

  replaceVideoStream(nextStream: MediaStream): void {
    const video = this.video;
    if (!video || !this.running) {
      return;
    }
    video.srcObject = nextStream;
    void video.play().catch(() => {
      // Ignore autoplay quirks while switching cameras.
    });
  }

  stop(): void {
    if (!this.running) {
      return;
    }
    this.running = false;
    this.paused = false;
    if (this.frameTimer !== null) {
      window.clearInterval(this.frameTimer);
      this.frameTimer = null;
    }
    this.frameBusy = false;
    if (this.video) {
      try {
        this.video.pause();
        this.video.srcObject = null;
      } catch {
        // Ignore teardown errors.
      }
      this.video = null;
    }
    if (this.canvas) {
      this.canvas.width = 0;
      this.canvas.height = 0;
      this.canvas = null;
    }
    this.ctx = null;
    this.stopAudio();
  }

  private emitPacket(blob: Blob): void {
    if (!this.running) {
      return;
    }
    this.options.onPacket(blob, this.micLevel);
  }

  private captureFrame(jpegQuality: number, maxLongSide: number): void {
    if (!this.running || this.paused || this.frameBusy) {
      return;
    }
    const video = this.video;
    const canvas = this.canvas;
    const ctx = this.ctx;
    if (!video || !canvas || !ctx || video.readyState < 2 || video.videoWidth <= 0) {
      return;
    }
    const { width, height } = computeLiveFrameDimensions(
      video.videoWidth,
      video.videoHeight,
      maxLongSide,
    );
    if (canvas.width !== width || canvas.height !== height) {
      canvas.width = width;
      canvas.height = height;
    }
    try {
      ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
    } catch {
      return;
    }
    this.frameBusy = true;
    canvas.toBlob(
      (jpeg) => {
        this.frameBusy = false;
        if (!jpeg || this.paused || !this.running) {
          return;
        }
        const packet = new Blob([FRAME_PACKET_PREFIX, jpeg], {
          type: "application/octet-stream",
        });
        this.emitPacket(packet);
      },
      "image/jpeg",
      jpegQuality,
    );
  }

  private startAudio(bufferSize: number): void {
    if (this.stream.getAudioTracks().length === 0) {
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
      const ctx = new AudioCtx();
      this.audioCtx = ctx;
      void ctx.resume().catch(() => {});
      const source = ctx.createMediaStreamSource(this.stream);
      const processor = ctx.createScriptProcessor(bufferSize, 1, 1);
      const sink = ctx.createGain();
      sink.gain.value = 0;
      processor.onaudioprocess = (event) => {
        if (!this.running || this.paused) {
          return;
        }
        const input = event.inputBuffer.getChannelData(0);
        let sumSq = 0;
        for (let i = 0; i < input.length; i += 1) {
          const sample = input[i] ?? 0;
          sumSq += sample * sample;
        }
        const rms = Math.sqrt(sumSq / Math.max(1, input.length));
        this.micLevel = Math.min(1, Math.pow(rms * 3.6, 0.78));
        const downsampled = downsampleMonoPcm(
          input,
          event.inputBuffer.sampleRate,
          LIVE_AUDIO_TARGET_SAMPLE_RATE,
        );
        const pcmBytes = buildAudioPacket(
          downsampled.samples,
          downsampled.sampleRate,
        );
        this.emitPacket(
          new Blob([pcmBytes.buffer as ArrayBuffer], {
            type: "application/octet-stream",
          }),
        );
      };
      source.connect(processor);
      processor.connect(sink);
      sink.connect(ctx.destination);
      this.processorSource = source;
      this.processor = processor;
      this.sinkGain = sink;
    } catch (err) {
      console.warn("[LiveFrameSender] startAudio failed:", err);
    }
  }

  private stopAudio(): void {
    if (this.processor) {
      try {
        this.processor.onaudioprocess = null;
        this.processor.disconnect();
      } catch {
        // Ignore disconnect errors.
      }
      this.processor = null;
    }
    if (this.processorSource) {
      try {
        this.processorSource.disconnect();
      } catch {
        // Ignore disconnect errors.
      }
      this.processorSource = null;
    }
    if (this.sinkGain) {
      try {
        this.sinkGain.disconnect();
      } catch {
        // Ignore disconnect errors.
      }
      this.sinkGain = null;
    }
    if (this.audioCtx) {
      void this.audioCtx.close().catch(() => {});
      this.audioCtx = null;
    }
  }
}

export interface LiveFramePlayerOptions {
  onError?: (message: string) => void;
  onDimensions?: (width: number, height: number) => void;
}

export class LiveFramePlayer {
  private readonly options: LiveFramePlayerOptions;
  private canvas: HTMLCanvasElement | null = null;
  private ctx: CanvasRenderingContext2D | null = null;
  private destroyed = false;
  private finished = false;
  private imageLoading = false;
  private pendingFrame: Uint8Array | null = null;
  private currentFrameUrl: string | null = null;
  private fallbackImg: HTMLImageElement | null = null;
  private lastReportedWidth = 0;
  private lastReportedHeight = 0;

  private audioCtx: AudioContext | null = null;
  private audioGain: GainNode | null = null;
  private nextAudioTime = 0;
  private readonly activeAudioSources = new Set<AudioBufferSourceNode>();
  private audioState: { volume: number; muted: boolean } = {
    volume: 1,
    muted: false,
  };

  constructor(options: LiveFramePlayerOptions = {}) {
    this.options = options;
  }

  attach(
    canvas: HTMLCanvasElement,
    initialAudio: { volume: number; muted: boolean },
  ): boolean {
    if (this.destroyed) {
      return false;
    }
    this.canvas = canvas;
    this.ctx =
      canvas.getContext("2d", { alpha: false }) ?? canvas.getContext("2d");
    this.setAudio(initialAudio.volume, initialAudio.muted);
    return true;
  }

  appendBase64Chunk(_seq: number, data: string): void {
    if (this.destroyed || this.finished) {
      return;
    }
    let bytes: Uint8Array;
    try {
      bytes = base64ToUint8Array(data);
    } catch {
      return;
    }
    if (bytes.byteLength < 2) {
      return;
    }
    const packet = parseLivePacket(bytes);
    if (!packet) {
      return;
    }
    if (packet.kind === "frame") {
      this.handleFrameBytes(packet.jpeg);
    } else {
      this.handleAudioSamples(packet.samples, packet.sampleRate);
    }
  }

  setAudio(volume: number, muted: boolean): void {
    this.audioState = {
      volume: Math.max(0, Math.min(1, Number.isFinite(volume) ? volume : 1)),
      muted,
    };
    if (this.audioGain) {
      this.audioGain.gain.value = muted ? 0 : this.audioState.volume;
    }
  }

  finish(): void {
    this.finished = true;
  }

  destroy(): void {
    if (this.destroyed) {
      return;
    }
    this.destroyed = true;
    this.finished = true;
    this.pendingFrame = null;
    if (this.currentFrameUrl) {
      URL.revokeObjectURL(this.currentFrameUrl);
      this.currentFrameUrl = null;
    }
    if (this.fallbackImg) {
      this.fallbackImg.onload = null;
      this.fallbackImg.onerror = null;
      this.fallbackImg.src = "";
      this.fallbackImg = null;
    }
    for (const source of this.activeAudioSources) {
      source.onended = null;
      try {
        source.stop();
      } catch {
        // Ignore already stopped sources.
      }
      try {
        source.disconnect();
      } catch {
        // Ignore disconnect errors.
      }
      try {
        source.buffer = null;
      } catch {
        // Ignore buffer cleanup errors.
      }
    }
    this.activeAudioSources.clear();
    if (this.audioGain) {
      try {
        this.audioGain.disconnect();
      } catch {
        // Ignore disconnect errors.
      }
      this.audioGain = null;
    }
    if (this.audioCtx) {
      void this.audioCtx.close().catch(() => {});
      this.audioCtx = null;
    }
    if (this.canvas) {
      this.canvas.width = 0;
      this.canvas.height = 0;
      this.canvas = null;
    }
    this.ctx = null;
  }

  private handleFrameBytes(jpegBytes: Uint8Array): void {
    if (!this.ctx || jpegBytes.byteLength === 0) {
      return;
    }
    if (this.imageLoading) {
      // Latest-frame-wins: drop older pending frames while one decodes.
      this.pendingFrame = jpegBytes.slice();
      return;
    }
    this.loadFrame(jpegBytes);
  }

  private finishFrameLoad(): void {
    this.imageLoading = false;
    const pending = this.pendingFrame;
    this.pendingFrame = null;
    if (pending && !this.destroyed) {
      this.loadFrame(pending);
    }
  }

  private loadFrame(jpegBytes: Uint8Array): void {
    const ctx = this.ctx;
    if (!ctx || this.destroyed) {
      return;
    }
    this.imageLoading = true;
    const blob = new Blob([jpegBytes as BlobPart], { type: "image/jpeg" });

    if (typeof createImageBitmap === "function") {
      try {
        createImageBitmap(blob)
          .then((bitmap) => {
            try {
              if (this.destroyed) {
                return;
              }
              const canvas = this.canvas;
              const drawCtx = this.ctx;
              const frameW = bitmap.width;
              const frameH = bitmap.height;
              if (
                canvas &&
                frameW > 0 &&
                frameH > 0 &&
                (canvas.width !== frameW || canvas.height !== frameH)
              ) {
                canvas.width = frameW;
                canvas.height = frameH;
              }
              const drawWidth = canvas?.width ?? frameW;
              const drawHeight = canvas?.height ?? frameH;
              try {
                if (drawCtx) {
                  drawCtx.drawImage(bitmap, 0, 0, drawWidth, drawHeight);
                }
              } catch {
                // Ignore transient draw errors.
              }
              if (
                frameW > 0 &&
                frameH > 0 &&
                (frameW !== this.lastReportedWidth ||
                  frameH !== this.lastReportedHeight)
              ) {
                this.lastReportedWidth = frameW;
                this.lastReportedHeight = frameH;
                this.options.onDimensions?.(frameW, frameH);
              }
            } finally {
              bitmap.close();
            }
            this.finishFrameLoad();
          })
          .catch(() => {
            this.finishFrameLoad();
          });
      } catch {
        this.finishFrameLoad();
      }
      return;
    }

    const url = URL.createObjectURL(blob);
    this.currentFrameUrl = url;
    const img = this.fallbackImg ?? (this.fallbackImg = new Image());
    img.onload = () => {
      if (this.destroyed) {
        URL.revokeObjectURL(url);
        return;
      }
      const canvas = this.canvas;
      const drawCtx = this.ctx;
      const frameW = img.naturalWidth;
      const frameH = img.naturalHeight;
      if (
        canvas &&
        frameW > 0 &&
        frameH > 0 &&
        (canvas.width !== frameW || canvas.height !== frameH)
      ) {
        canvas.width = frameW;
        canvas.height = frameH;
      }
      const drawWidth = canvas?.width ?? frameW;
      const drawHeight = canvas?.height ?? frameH;
      try {
        if (drawCtx) {
          drawCtx.drawImage(img, 0, 0, drawWidth, drawHeight);
        }
      } catch {
        // Ignore transient draw errors.
      }
      if (
        frameW > 0 &&
        frameH > 0 &&
        (frameW !== this.lastReportedWidth ||
          frameH !== this.lastReportedHeight)
      ) {
        this.lastReportedWidth = frameW;
        this.lastReportedHeight = frameH;
        this.options.onDimensions?.(frameW, frameH);
      }
      if (this.currentFrameUrl === url) {
        this.currentFrameUrl = null;
      }
      URL.revokeObjectURL(url);
      this.finishFrameLoad();
    };
    img.onerror = () => {
      URL.revokeObjectURL(url);
      if (this.currentFrameUrl === url) {
        this.currentFrameUrl = null;
      }
      this.finishFrameLoad();
    };
    img.src = url;
  }

  private ensureAudioGraph(): AudioContext | null {
    if (this.audioCtx) {
      return this.audioCtx;
    }
    try {
      const AudioCtx =
        window.AudioContext ||
        (window as unknown as { webkitAudioContext?: typeof AudioContext })
          .webkitAudioContext;
      if (!AudioCtx) {
        return null;
      }
      const ctx = new AudioCtx();
      const gain = ctx.createGain();
      gain.gain.value = this.audioState.muted ? 0 : this.audioState.volume;
      gain.connect(ctx.destination);
      this.audioCtx = ctx;
      this.audioGain = gain;
      return ctx;
    } catch {
      return null;
    }
  }

  private handleAudioSamples(samples: Float32Array, sampleRate: number): void {
    if (this.audioState.muted || this.audioState.volume <= 0.001) {
      return;
    }
    if (samples.length <= 0) {
      return;
    }
    const ctx = this.ensureAudioGraph();
    if (!ctx) {
      return;
    }
    if (ctx.state === "suspended") {
      void ctx.resume().catch(() => {});
    }
    try {
      const buffer = ctx.createBuffer(1, samples.length, sampleRate);
      const channel = buffer.getChannelData(0);
      for (let i = 0; i < samples.length; i += 1) {
        channel[i] = samples[i] ?? 0;
      }
      const source = ctx.createBufferSource();
      source.buffer = buffer;
      if (this.audioGain) {
        source.connect(this.audioGain);
      } else {
        source.connect(ctx.destination);
      }
      const now = ctx.currentTime;
      let startAt = this.nextAudioTime;
      if (startAt < now - 0.05 || startAt > now + 0.6) {
        // Initial lead or recover from drift/stall without accumulating latency.
        startAt = now + 0.08;
      }
      this.nextAudioTime = startAt + buffer.duration;
      source.start(startAt);
      this.activeAudioSources.add(source);
      source.onended = () => {
        source.onended = null;
        this.activeAudioSources.delete(source);
        try {
          source.disconnect();
        } catch {
          // Ignore disconnect errors.
        }
        try {
          source.buffer = null;
        } catch {
          // Ignore buffer cleanup errors.
        }
      };
    } catch {
      // Ignore transient audio queue failures.
    }
  }
}

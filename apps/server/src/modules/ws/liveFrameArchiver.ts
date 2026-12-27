import { execFile } from "node:child_process";
import { mkdtemp, open, rm, stat, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

const PACKET_KIND_FRAME = 0x01;
const PACKET_KIND_AUDIO = 0x02;
const MIN_SAMPLE_RATE = 8000;
const MAX_SAMPLE_RATE = 192000;
const MIN_FRAME_DURATION_MS = 30;
const MAX_FRAME_DURATION_MS = 2000;
const DEFAULT_LAST_FRAME_DURATION_MS = 100;
const DEFAULT_TIMEOUT_MS = 30_000;
const MAX_STDERR_BYTES = 2 * 1024 * 1024;

// Serialize live FFmpeg archiving across the server (max 1 process at a time)
// so a small hobby VPS never spikes CPU or RAM when several broadcasts end together.
let archiveQueue: Promise<void> = Promise.resolve();

function enqueueArchiveTask<T>(task: () => Promise<T>): Promise<T> {
  const run = archiveQueue.then(task, task);
  archiveQueue = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

export interface RecordedLivePacket {
  buf: Buffer;
  receivedAtMs: number;
}

export interface ExtractedLiveMedia {
  frames: Array<{ jpeg: Buffer; timestampMs: number }>;
  audioPcm: Buffer | null;
  audioSampleRate: number | null;
}

interface ExtractedLiveStreams {
  frames: Array<{ jpeg: Buffer; timestampMs: number }>;
  audioChunks: Buffer[];
  audioSampleRate: number | null;
}

function extractLiveFrameStreams(
  packets: readonly RecordedLivePacket[],
): ExtractedLiveStreams {
  const frames: Array<{ jpeg: Buffer; timestampMs: number }> = [];
  const audioChunks: Buffer[] = [];
  let audioSampleRate: number | null = null;

  for (const packet of packets) {
    const { buf, receivedAtMs } = packet;
    if (buf.byteLength < 2) {
      continue;
    }
    const kind = buf[0];
    if (kind === PACKET_KIND_FRAME) {
      frames.push({
        jpeg: buf.subarray(1),
        timestampMs: receivedAtMs,
      });
      continue;
    }
    if (kind === PACKET_KIND_AUDIO && buf.byteLength >= 7) {
      const sampleRate = buf.readUInt32LE(1);
      if (
        !Number.isFinite(sampleRate) ||
        sampleRate < MIN_SAMPLE_RATE ||
        sampleRate > MAX_SAMPLE_RATE
      ) {
        continue;
      }
      if (audioSampleRate === null) {
        audioSampleRate = sampleRate;
      } else if (audioSampleRate !== sampleRate) {
        continue;
      }
      let pcm = buf.subarray(5);
      if (pcm.byteLength % 2 !== 0) {
        pcm = pcm.subarray(0, pcm.byteLength - 1);
      }
      if (pcm.byteLength > 0) {
        audioChunks.push(pcm);
      }
    }
  }

  return {
    frames,
    audioChunks,
    audioSampleRate,
  };
}

export function extractLiveFrameMedia(
  packets: readonly RecordedLivePacket[],
): ExtractedLiveMedia {
  const extracted = extractLiveFrameStreams(packets);
  return {
    frames: extracted.frames,
    audioPcm:
      extracted.audioChunks.length > 0
        ? Buffer.concat(extracted.audioChunks)
        : null,
    audioSampleRate: extracted.audioSampleRate,
  };
}

function clampFrameDurationMs(rawMs: number): number {
  if (!Number.isFinite(rawMs)) {
    return DEFAULT_LAST_FRAME_DURATION_MS;
  }
  return Math.max(MIN_FRAME_DURATION_MS, Math.min(MAX_FRAME_DURATION_MS, Math.round(rawMs)));
}

export function buildFfconcatManifest(
  frames: ReadonlyArray<{ fileName: string; timestampMs: number }>,
  totalDurationMs: number,
): string {
  if (frames.length === 0) {
    return "ffconcat version 1.0\n";
  }
  const lines: string[] = ["ffconcat version 1.0"];
  const firstTs = frames[0]!.timestampMs;
  for (let i = 0; i < frames.length; i += 1) {
    const frame = frames[i]!;
    const safeName = frame.fileName.replace(/'/g, "'\\''");
    lines.push(`file '${safeName}'`);
    let rawDurationMs: number;
    if (i < frames.length - 1) {
      rawDurationMs = frames[i + 1]!.timestampMs - frame.timestampMs;
    } else {
      const elapsedMs = Math.max(0, frame.timestampMs - firstTs);
      rawDurationMs = Math.max(
        DEFAULT_LAST_FRAME_DURATION_MS,
        totalDurationMs - elapsedMs,
      );
    }
    const durationSec = (clampFrameDurationMs(rawDurationMs) / 1000).toFixed(3);
    lines.push(`duration ${durationSec}`);
  }
  // Repeat the final frame entry so FFmpeg's concat demuxer respects the last duration.
  const lastSafeName = frames[frames.length - 1]!.fileName.replace(/'/g, "'\\''");
  lines.push(`file '${lastSafeName}'`);
  return `${lines.join("\n")}\n`;
}

export interface ArchiveLiveFramesOptions {
  packets: readonly RecordedLivePacket[];
  outputPath: string;
  totalDurationMs: number;
  tempParentDir?: string;
  timeoutMs?: number;
}

export interface ArchiveLiveFramesResult {
  sizeBytes: number;
  frameCount: number;
  hasAudio: boolean;
}

export function archiveLiveFramesToWebm(
  options: ArchiveLiveFramesOptions,
): Promise<ArchiveLiveFramesResult | null> {
  return enqueueArchiveTask(() => runArchiveLiveFramesToWebm(options));
}

async function runArchiveLiveFramesToWebm(
  options: ArchiveLiveFramesOptions,
): Promise<ArchiveLiveFramesResult | null> {
  const extracted = extractLiveFrameStreams(options.packets);
  if (extracted.frames.length === 0) {
    return null;
  }

  const frameCount = extracted.frames.length;
  const tempDir = await mkdtemp(join(options.tempParentDir ?? tmpdir(), "msc-live-"));
  try {
    const manifestFrames: Array<{ fileName: string; timestampMs: number }> = [];
    for (let i = 0; i < extracted.frames.length; i += 1) {
      const frame = extracted.frames[i]!;
      const fileName = `f${String(i + 1).padStart(6, "0")}.jpg`;
      await writeFile(join(tempDir, fileName), frame.jpeg);
      manifestFrames.push({ fileName, timestampMs: frame.timestampMs });
    }
    extracted.frames.length = 0;

    const concatPath = join(tempDir, "frames.ffconcat");
    const manifest = buildFfconcatManifest(manifestFrames, options.totalDurationMs);
    await writeFile(concatPath, manifest, "utf8");

    const hasAudio =
      extracted.audioChunks.length > 0 && extracted.audioSampleRate !== null;
    const args: string[] = [
      "-nostdin",
      "-y",
      "-loglevel",
      "error",
      "-f",
      "concat",
      "-safe",
      "0",
      "-i",
      concatPath,
    ];

    if (hasAudio && extracted.audioSampleRate !== null) {
      const audioPath = join(tempDir, "audio.pcm");
      const audioHandle = await open(audioPath, "w");
      try {
        for (const chunk of extracted.audioChunks) {
          let offset = 0;
          while (offset < chunk.byteLength) {
            const { bytesWritten } = await audioHandle.write(
              chunk,
              offset,
              chunk.byteLength - offset,
            );
            if (bytesWritten <= 0) {
              throw new Error("Short write while streaming live PCM audio");
            }
            offset += bytesWritten;
          }
        }
      } finally {
        await audioHandle.close();
      }
      extracted.audioChunks.length = 0;
      args.push(
        "-f",
        "s16le",
        "-ar",
        String(extracted.audioSampleRate),
        "-ac",
        "1",
        "-i",
        audioPath,
      );
    }

    args.push(
      "-threads",
      "1",
      "-vf",
      "scale='min(320,iw)':-2:flags=fast_bilinear,scale=trunc(iw/2)*2:trunc(ih/2)*2",
      "-r",
      "8",
      "-c:v",
      "libvpx",
      "-deadline",
      "realtime",
      "-cpu-used",
      "8",
      "-crf",
      "40",
      "-b:v",
      "180k",
      "-pix_fmt",
      "yuv420p",
    );

    if (hasAudio) {
      args.push("-c:a", "libopus", "-ar", "48000", "-ac", "1", "-b:a", "32k");
    } else {
      args.push("-an");
    }

    args.push(
      "-reserve_index_space",
      "8192",
      "-cluster_time_limit",
      "1500",
      "-f",
      "webm",
      options.outputPath,
    );

    await execFileAsync("ffmpeg", args, {
      timeout: options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
      maxBuffer: MAX_STDERR_BYTES,
    });

    const info = await stat(options.outputPath);
    if (info.size <= 0) {
      await unlink(options.outputPath).catch(() => undefined);
      return null;
    }
    return {
      sizeBytes: info.size,
      frameCount,
      hasAudio,
    };
  } catch (err) {
    await unlink(options.outputPath).catch(() => undefined);
    throw err;
  } finally {
    await rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

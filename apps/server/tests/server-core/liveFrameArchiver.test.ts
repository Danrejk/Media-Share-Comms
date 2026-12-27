import { execFile } from "node:child_process";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";
import {
  archiveLiveFramesToWebm,
  buildFfconcatManifest,
  extractLiveFrameMedia,
  type RecordedLivePacket,
} from "../../src/modules/ws/liveFrameArchiver.js";

const execFileAsync = promisify(execFile);

function makeFramePacket(jpeg: Buffer, receivedAtMs: number): RecordedLivePacket {
  return {
    buf: Buffer.concat([Buffer.from([0x01]), jpeg]),
    receivedAtMs,
  };
}

function makeAudioPacket(
  sampleRate: number,
  pcmSamples: Int16Array,
  receivedAtMs: number,
): RecordedLivePacket {
  const header = Buffer.alloc(5);
  header[0] = 0x02;
  header.writeUInt32LE(sampleRate, 1);
  const pcmBuf = Buffer.from(
    pcmSamples.buffer,
    pcmSamples.byteOffset,
    pcmSamples.byteLength,
  );
  return {
    buf: Buffer.concat([header, pcmBuf]),
    receivedAtMs,
  };
}

describe("liveFrameArchiver", () => {
  it("extracts JPEG frames and matching-rate PCM audio while skipping invalid packets", () => {
    const pcmA = new Int16Array([0, 1000, -1000, 500]);
    const pcmMismatch = new Int16Array([10, 20]);
    const oddAudio = Buffer.concat([
      Buffer.from([0x02]),
      (() => {
        const sr = Buffer.alloc(4);
        sr.writeUInt32LE(16000, 0);
        return sr;
      })(),
      Buffer.from([0x01, 0x02, 0x03]),
    ]);

    const extracted = extractLiveFrameMedia([
      { buf: Buffer.from([0x01]), receivedAtMs: 10 }, // too short
      makeFramePacket(Buffer.from([0xff, 0xd8, 0x01]), 100),
      makeAudioPacket(16000, pcmA, 120),
      makeAudioPacket(48000, pcmMismatch, 140), // ignored sample rate mismatch
      { buf: oddAudio, receivedAtMs: 160 }, // trailing byte trimmed
      makeAudioPacket(999, pcmA, 180), // out-of-range sample rate
      { buf: Buffer.from([0x09, 0xaa, 0xbb]), receivedAtMs: 200 }, // unknown kind
      makeFramePacket(Buffer.from([0xff, 0xd8, 0x02]), 250),
    ]);

    expect(extracted.frames).toHaveLength(2);
    expect(extracted.frames[0]?.timestampMs).toBe(100);
    expect(extracted.frames[1]?.timestampMs).toBe(250);
    expect(extracted.audioSampleRate).toBe(16000);
    expect(extracted.audioPcm?.byteLength).toBe(pcmA.byteLength + 2);
  });

  it("builds ffconcat manifest with clamped durations and repeats last frame", () => {
    const manifest = buildFfconcatManifest(
      [
        { fileName: "f000001.jpg", timestampMs: 1000 },
        { fileName: "f000002.jpg", timestampMs: 1005 }, // clamped to 0.030
        { fileName: "f000003.jpg", timestampMs: 6000 }, // clamped to 2.000
      ],
      6500,
    );

    const lines = manifest.trim().split("\n");
    expect(lines[0]).toBe("ffconcat version 1.0");
    expect(lines).toContain("file 'f000001.jpg'");
    expect(lines).toContain("duration 0.030");
    expect(lines).toContain("file 'f000002.jpg'");
    expect(lines).toContain("duration 2.000");
    expect(lines).toContain("file 'f000003.jpg'");
    expect(lines[lines.length - 1]).toBe("file 'f000003.jpg'");
  });

  it("archives JPEG frames + PCM audio and video-only streams into valid WebM files", async () => {
    const workDir = await mkdtemp(join(tmpdir(), "msc-live-test-"));
    try {
      const sampleJpegPath = join(workDir, "frame.jpg");
      await execFileAsync("ffmpeg", [
        "-nostdin",
        "-y",
        "-loglevel",
        "error",
        "-f",
        "lavfi",
        "-i",
        "color=c=orange:s=320x180:d=0.1",
        "-frames:v",
        "1",
        sampleJpegPath,
      ]);
      const jpeg = await readFile(sampleJpegPath);

      const sampleRate = 16000;
      const samples = new Int16Array(8000);
      for (let i = 0; i < samples.length; i += 1) {
        samples[i] = Math.round(Math.sin((2 * Math.PI * 440 * i) / sampleRate) * 12000);
      }

      const withAudioPath = join(workDir, "with-audio.webm");
      const withAudio = await archiveLiveFramesToWebm({
        packets: [
          makeFramePacket(jpeg, 1000),
          makeAudioPacket(sampleRate, samples, 1050),
          makeFramePacket(jpeg, 1150),
          makeFramePacket(jpeg, 1300),
        ],
        outputPath: withAudioPath,
        totalDurationMs: 600,
        tempParentDir: workDir,
      });

      expect(withAudio).not.toBeNull();
      expect(withAudio?.frameCount).toBe(3);
      expect(withAudio?.hasAudio).toBe(true);
      expect(withAudio!.sizeBytes).toBeGreaterThan(0);

      const header = (await readFile(withAudioPath)).subarray(0, 4);
      expect(header.equals(Buffer.from([0x1a, 0x45, 0xdf, 0xa3]))).toBe(true);

      const videoOnlyPath = join(workDir, "video-only.webm");
      const videoOnly = await archiveLiveFramesToWebm({
        packets: [makeFramePacket(jpeg, 1000), makeFramePacket(jpeg, 1200)],
        outputPath: videoOnlyPath,
        totalDurationMs: 400,
        tempParentDir: workDir,
      });

      expect(videoOnly).not.toBeNull();
      expect(videoOnly?.frameCount).toBe(2);
      expect(videoOnly?.hasAudio).toBe(false);
      expect(videoOnly!.sizeBytes).toBeGreaterThan(0);

      // Concurrent archive requests serialize cleanly through the single-worker FIFO queue.
      const q1Path = join(workDir, "queued-1.webm");
      const q2Path = join(workDir, "queued-2.webm");
      const [q1, q2] = await Promise.all([
        archiveLiveFramesToWebm({
          packets: [makeFramePacket(jpeg, 1000), makeFramePacket(jpeg, 1150)],
          outputPath: q1Path,
          totalDurationMs: 300,
          tempParentDir: workDir,
        }),
        archiveLiveFramesToWebm({
          packets: [makeFramePacket(jpeg, 1000), makeFramePacket(jpeg, 1150)],
          outputPath: q2Path,
          totalDurationMs: 300,
          tempParentDir: workDir,
        }),
      ]);
      expect(q1?.sizeBytes).toBeGreaterThan(0);
      expect(q2?.sizeBytes).toBeGreaterThan(0);

      // A failing FFmpeg archive must not poison subsequent tasks and must clean up temp dirs.
      const badPath = join(workDir, "bad.webm");
      const recoveryPath = join(workDir, "recovery.webm");
      await expect(
        archiveLiveFramesToWebm({
          packets: [makeFramePacket(Buffer.from("not-a-valid-jpeg"), 1000)],
          outputPath: badPath,
          totalDurationMs: 300,
          tempParentDir: workDir,
        }),
      ).rejects.toThrow();

      const afterError = await archiveLiveFramesToWebm({
        packets: [makeFramePacket(jpeg, 1000), makeFramePacket(jpeg, 1150)],
        outputPath: recoveryPath,
        totalDurationMs: 300,
        tempParentDir: workDir,
      });
      expect(afterError?.sizeBytes).toBeGreaterThan(0);

      const leftovers = await readdir(workDir);
      expect(leftovers.filter((name) => name.startsWith("msc-live-"))).toEqual([]);
      expect(leftovers).not.toContain("bad.webm");
    } finally {
      await rm(workDir, { recursive: true, force: true });
    }
  });

  it("streams multiple PCM audio chunks sequentially when archiving to WebM", async () => {
    const workDir = await mkdtemp(join(tmpdir(), "msc-live-chunks-"));
    try {
      const sampleJpegPath = join(workDir, "frame.jpg");
      await execFileAsync("ffmpeg", [
        "-nostdin",
        "-y",
        "-loglevel",
        "error",
        "-f",
        "lavfi",
        "-i",
        "color=c=navy:s=320x180:d=0.1",
        "-frames:v",
        "1",
        sampleJpegPath,
      ]);
      const jpeg = await readFile(sampleJpegPath);

      const sampleRate = 16000;
      const chunkCount = 4;
      const samplesPerChunk = 2000;
      const packets: RecordedLivePacket[] = [makeFramePacket(jpeg, 1000)];
      for (let c = 0; c < chunkCount; c += 1) {
        const samples = new Int16Array(samplesPerChunk);
        for (let i = 0; i < samples.length; i += 1) {
          const idx = c * samplesPerChunk + i;
          samples[i] = Math.round(Math.sin((2 * Math.PI * 520 * idx) / sampleRate) * 10000);
        }
        packets.push(makeAudioPacket(sampleRate, samples, 1050 + c * 125));
      }
      packets.push(makeFramePacket(jpeg, 1300));
      packets.push(makeFramePacket(jpeg, 1600));

      const outPath = join(workDir, "chunked-audio.webm");
      const concatSpy = Buffer.concat;
      let largeConcatCalled = false;
      Buffer.concat = ((list: readonly Uint8Array[], totalLength?: number) => {
        const total =
          totalLength ?? list.reduce((sum, item) => sum + item.byteLength, 0);
        if (total >= chunkCount * samplesPerChunk * 2) {
          largeConcatCalled = true;
        }
        return concatSpy(list, totalLength);
      }) as typeof Buffer.concat;

      let result;
      try {
        result = await archiveLiveFramesToWebm({
          packets,
          outputPath: outPath,
          totalDurationMs: 700,
          tempParentDir: workDir,
        });
      } finally {
        Buffer.concat = concatSpy;
      }

      expect(largeConcatCalled).toBe(false);
      expect(result).not.toBeNull();
      expect(result?.frameCount).toBe(3);
      expect(result?.hasAudio).toBe(true);
      expect(result!.sizeBytes).toBeGreaterThan(0);

      const webmBytes = await readFile(outPath);
      expect(webmBytes.subarray(0, 4).equals(Buffer.from([0x1a, 0x45, 0xdf, 0xa3]))).toBe(true);
    } finally {
      await rm(workDir, { recursive: true, force: true });
    }
  });
});

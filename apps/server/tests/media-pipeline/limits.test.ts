import {
  DEFAULT_IMAGE_DISPLAY_SEC,
  MAX_IMAGE_DISPLAY_SEC,
  MAX_VIDEO_DURATION_SEC,
  MIN_IMAGE_DISPLAY_SEC,
} from "@media-share/shared";
import { describe, expect, it } from "vitest";
import {
  MediaValidationError,
  clampVideoDurationMs,
  clampVideoTrimRange,
  computePreviewDefaultRange,
  parseHttpByteRange,
  resolveImageDisplaySec,
  sanitizePublicErrorMessage,
  sanitizeStderrForLog,
} from "../../src/modules/media/limits.js";
import { ProcessExecutionError } from "../../src/modules/media/runner.js";

describe("Media Limits & Clamping (limits.ts)", () => {
  describe("clampVideoTrimRange", () => {
    it("clamps requested video duration to MAX_VIDEO_DURATION_SEC (300s)", () => {
      const result = clampVideoTrimRange({
        startSec: 10,
        endSec: 450,
        sourceDurationSec: 600,
        roomMaxClipSec: MAX_VIDEO_DURATION_SEC,
      });

      expect(result.startSec).toBe(10);
      expect(result.endSec).toBe(10 + MAX_VIDEO_DURATION_SEC);
      expect(result.durationSec).toBe(MAX_VIDEO_DURATION_SEC);
    });

    it("preserves fractional trim bounds and handles IEEE-754 boundary durations", () => {
      const fractional = clampVideoTrimRange({
        startSec: 12.5,
        endSec: 27.3,
        sourceDurationSec: 60,
        roomMaxClipSec: 60,
      });
      expect(fractional).toEqual({
        startSec: 12.5,
        endSec: 27.3,
        durationSec: 14.8,
        effectiveMaxSec: 60,
      });

      const exactOneSec = clampVideoTrimRange({
        startSec: 9.3,
        endSec: 10.3,
        sourceDurationSec: 30,
        roomMaxClipSec: 60,
      });
      expect(exactOneSec.durationSec).toBe(1);
    });

    it("clamps requested video duration to room.maxClipSec when stricter than 60s", () => {
      const result = clampVideoTrimRange({
        startSec: 5,
        endSec: 55,
        sourceDurationSec: 120,
        roomMaxClipSec: 20,
      });

      expect(result.startSec).toBe(5);
      expect(result.endSec).toBe(25);
      expect(result.durationSec).toBe(20);
      expect(result.effectiveMaxSec).toBe(20);
    });

    it("clamps untrimmed uploads to min(sourceDurationSec, roomMaxClipSec, 60s)", () => {
      expect(
        clampVideoTrimRange({
          sourceDurationSec: 180,
          roomMaxClipSec: 45,
        }),
      ).toEqual({
        startSec: 0,
        endSec: 45,
        durationSec: 45,
        effectiveMaxSec: 45,
      });

      expect(
        clampVideoTrimRange({
          sourceDurationSec: 12.5,
          roomMaxClipSec: 60,
        }),
      ).toEqual({
        startSec: 0,
        endSec: 12.5,
        durationSec: 12.5,
        effectiveMaxSec: 60,
      });
    });

    it("rejects partial trims, invalid ordering, or clips shorter than 1s", () => {
      expect(() =>
        clampVideoTrimRange({ startSec: 5, roomMaxClipSec: 60 }),
      ).toThrow(MediaValidationError);

      expect(() =>
        clampVideoTrimRange({ endSec: 20, roomMaxClipSec: 60 }),
      ).toThrow(MediaValidationError);

      expect(() =>
        clampVideoTrimRange({
          startSec: 20,
          endSec: 10,
          roomMaxClipSec: 60,
        }),
      ).toThrow(MediaValidationError);

      expect(() =>
        clampVideoTrimRange({
          startSec: 10,
          endSec: 10.4,
          roomMaxClipSec: 60,
        }),
      ).toThrow(MediaValidationError);

      expect(() =>
        clampVideoTrimRange({
          startSec: 50,
          endSec: 60,
          sourceDurationSec: 40,
          roomMaxClipSec: 60,
        }),
      ).toThrow(MediaValidationError);
    });
  });

  describe("resolveImageDisplaySec", () => {
    it("defaults to DEFAULT_IMAGE_DISPLAY_SEC (5s) and allows fractional 3..15s", () => {
      expect(resolveImageDisplaySec(undefined)).toBe(DEFAULT_IMAGE_DISPLAY_SEC);
      expect(resolveImageDisplaySec(MIN_IMAGE_DISPLAY_SEC)).toBe(3);
      expect(resolveImageDisplaySec(3.5)).toBe(3.5);
      expect(resolveImageDisplaySec(7.25)).toBe(7.25);
      expect(resolveImageDisplaySec(MAX_IMAGE_DISPLAY_SEC)).toBe(15);
    });

    it.each([0, -2, 2.9, 15.1, 30])(
      "rejects out-of-range image/GIF displaySec %s",
      (sec) => {
        expect(() => resolveImageDisplaySec(sec)).toThrow(MediaValidationError);
      },
    );
  });

  describe("clampVideoDurationMs", () => {
    it("bounds milliseconds strictly between 1000ms and min(60s, roomMaxClipSec)", () => {
      expect(clampVideoDurationMs(0.3, 60)).toBe(1000);
      expect(clampVideoDurationMs(12.345, 60)).toBe(12345);
      expect(clampVideoDurationMs(75, 60)).toBe(60000);
      expect(clampVideoDurationMs(40, 25)).toBe(25000);
    });
  });

  describe("computePreviewDefaultRange", () => {
    it("respects ?t= start timestamp and clamps end to duration or start+MAX_VIDEO_DURATION_SEC", () => {
      expect(computePreviewDefaultRange(500, 90)).toEqual({
        defaultStartSec: 90,
        defaultEndSec: 90 + MAX_VIDEO_DURATION_SEC,
      });

      expect(computePreviewDefaultRange(110, 90)).toEqual({
        defaultStartSec: 90,
        defaultEndSec: 110,
      });

      expect(computePreviewDefaultRange(25, 0)).toEqual({
        defaultStartSec: 0,
        defaultEndSec: 25,
      });

      expect(computePreviewDefaultRange(50, 120)).toEqual({
        defaultStartSec: 0,
        defaultEndSec: 50,
      });

      expect(computePreviewDefaultRange(null, 15)).toEqual({
        defaultStartSec: 15,
        defaultEndSec: 15 + MAX_VIDEO_DURATION_SEC,
      });
    });
  });

  describe("parseHttpByteRange", () => {
    it("parses standard, open-ended, clamped, and suffix byte ranges", () => {
      expect(parseHttpByteRange("bytes=0-99", 1000)).toEqual({
        start: 0,
        end: 99,
      });
      expect(parseHttpByteRange("bytes=500-", 1000)).toEqual({
        start: 500,
        end: 999,
      });
      expect(parseHttpByteRange("bytes=0-5000", 1000)).toEqual({
        start: 0,
        end: 999,
      });
      expect(parseHttpByteRange("bytes=-200", 1000)).toEqual({
        start: 800,
        end: 999,
      });
    });

    it("rejects invalid, out-of-bounds, and multi-range headers", () => {
      expect(parseHttpByteRange("bytes=1000-1005", 1000)).toBeNull();
      expect(parseHttpByteRange("bytes=500-400", 1000)).toBeNull();
      expect(parseHttpByteRange("bytes=0-10, 20-30", 1000)).toBeNull();
      expect(parseHttpByteRange("items=0-10", 1000)).toBeNull();
      expect(parseHttpByteRange("bytes=-0", 1000)).toBeNull();
      expect(parseHttpByteRange("bytes=0-0", 0)).toBeNull();
    });
  });

  describe("sanitizeStderrForLog & sanitizePublicErrorMessage", () => {
    it("redacts local filesystem paths and query tokens/signatures from stderr logs", () => {
      const raw =
        "ERROR: failed writing file:/tmp/job-123/source.webm.part from /app/storage/secret.mp4\n" +
        "https://rr3.googlevideo.com/videoplayback?expire=123&sig=SECRET_SIG&lsig=ANOTHER_SIG&token=ABC_TOKEN Authorization: Bearer TOP_SECRET";
      const sanitized = sanitizeStderrForLog(raw);
      expect(sanitized).not.toContain("/tmp/job-123");
      expect(sanitized).not.toContain("/app/storage");
      expect(sanitized).not.toContain("SECRET_SIG");
      expect(sanitized).not.toContain("ANOTHER_SIG");
      expect(sanitized).not.toContain("ABC_TOKEN");
      expect(sanitized).not.toContain("TOP_SECRET");
      expect(sanitized).toContain("[path]");
      expect(sanitized).toContain("[REDACTED]");
    });

    it.each([
      [
        "ERROR: [youtube] abc: Sign in to confirm you\u2019re not a bot. Use --cookies-from-browser",
        /bot verification/i,
      ],
      ["ERROR: [youtube] abc: Private video", /private/i],
      [
        "ERROR: [youtube] abc: Sign in to confirm your age. This video may be inappropriate for some users.",
        /age-restricted/i,
      ],
      [
        "ERROR: [youtube] abc: The uploader has not made this video available in your country",
        /region-blocked/i,
      ],
      [
        "ERROR: [youtube] abc: This live event will begin in 2 hours",
        /live streams/i,
      ],
      ["ERROR: [youtube] abc: Video unavailable", /unavailable or has been removed/i],
      [
        "WARNING: [Reddit] Session request failed: HTTP Error 403: Blocked\nERROR: [Reddit] 6rrwyj: Account authentication is required.",
        /reddit blocked/i,
      ],
      [
        "ERROR: [Reddit] 1ykopvl: Your IP address is unable to access the Reddit API",
        /reddit blocked/i,
      ],
      [
        "ERROR: [tiktok] 123: Login required to view this video",
        /account authentication/i,
      ],
      [
        "ERROR: [Instagram] C1abcDEF234: There is no video in this post",
        /does not contain a video/i,
      ],
      [
        "ERROR: [Instagram] C1abcDEF234: Instagram sent an empty media response",
        /account authentication/i,
      ],
      [
        "ERROR: [Instagram] C1abcDEF234: Requested content is not available, rate-limit reached",
        /rate-limiting/i,
      ],
      ["ERROR: HTTP Error 429: Too Many Requests", /rate-limiting/i],
      ["ERROR: unable to download video data: HTTP Error 403: Forbidden", /HTTP 403/i],
      ["ERROR: [youtube] abc: Requested format is not available", /No compatible video format/i],
      ["ERROR: Unsupported URL: https://www.reddit.com/r/x/s/y", /not supported/i],
      [
        "SyntaxError: Invalid filter specification 'url^=https://'",
        /selecting video format/i,
      ],
      [
        "ERROR: /internal/secret/path failed unexpectedly",
        /^Failed to fetch media from the provided link$/,
      ],
    ])(
      "maps yt-dlp stderr to actionable non-leaky user message: %s",
      (stderr, expectedPattern) => {
        const err = new ProcessExecutionError("yt-dlp", "failed", 1, false, stderr);
        const msg = sanitizePublicErrorMessage(err);
        expect(msg).toMatch(expectedPattern);
        expect(msg).not.toContain("/internal/secret");
      },
    );
  });
});

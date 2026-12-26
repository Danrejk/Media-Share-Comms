import { describe, expect, it } from "vitest";
import {
  MAX_FILE_SIZE_BYTES,
  enqueueImageMediaRequestSchema,
  enqueueJobResponseSchema,
  enqueueMediaRequestSchema,
  enqueueVideoLinkRequestSchema,
  enqueueVideoMediaRequestSchema,
  getMediaParamsSchema,
  imageDisplaySecSchema,
  linkPreviewRequestSchema,
  mediaSourceSchema,
  playbackPayloadFieldsSchema,
  roomHistoryQuerySchema,
  uploadMediaFieldsSchema,
  videoTrimRangeSchema,
} from "../src/index.js";

const ROOM_ID = "11111111-1111-4111-8111-111111111111";
const MEDIA_ID = "22222222-2222-4222-8222-222222222222";

describe("Media upload and limit schemas", () => {
  it("accepts valid 50 MB video upload with trim range <= 300s", () => {
    const result = uploadMediaFieldsSchema.safeParse({
      roomId: ROOM_ID,
      fileName: "funny.mp4",
      mimeType: "video/mp4",
      sizeBytes: MAX_FILE_SIZE_BYTES,
      startSec: 15,
      endSec: 315,
    });
    expect(result.success).toBe(true);
  });

  it("rejects file exceeding 50 MB limit", () => {
    const result = uploadMediaFieldsSchema.safeParse({
      roomId: ROOM_ID,
      fileName: "too-big.mp4",
      mimeType: "video/mp4",
      sizeBytes: MAX_FILE_SIZE_BYTES + 1,
    });
    expect(result.success).toBe(false);
  });

  it("rejects empty files and unsupported mime types", () => {
    expect(
      uploadMediaFieldsSchema.safeParse({
        roomId: ROOM_ID,
        fileName: "empty.mp4",
        mimeType: "video/mp4",
        sizeBytes: 0,
      }).success,
    ).toBe(false);

    expect(
      uploadMediaFieldsSchema.safeParse({
        roomId: ROOM_ID,
        fileName: "payload.exe",
        mimeType: "application/x-msdownload",
        sizeBytes: 1024,
      }).success,
    ).toBe(false);
  });

  it("validates video trim range (1s to 300s), including fractional seconds and IEEE-754 boundaries", () => {
    expect(videoTrimRangeSchema.safeParse({ startSec: 0, endSec: 60 }).success).toBe(true);
    expect(videoTrimRangeSchema.safeParse({ startSec: 0, endSec: 300 }).success).toBe(true);
    expect(videoTrimRangeSchema.safeParse({ startSec: 120, endSec: 420 }).success).toBe(true);
    expect(videoTrimRangeSchema.safeParse({ startSec: 10, endSec: 11 }).success).toBe(true);
    expect(videoTrimRangeSchema.safeParse({ startSec: 1.5, endSec: 6.5 }).success).toBe(true);
    expect(videoTrimRangeSchema.safeParse({ startSec: 12.25, endSec: 27.75 }).success).toBe(true);
    // IEEE-754 boundary tolerance around MIN_VIDEO_DURATION_SEC (1s) and MAX_VIDEO_DURATION_SEC (300s)
    expect(videoTrimRangeSchema.safeParse({ startSec: 9.3, endSec: 10.3 }).success).toBe(true);
    expect(videoTrimRangeSchema.safeParse({ startSec: 1.4, endSec: 301.4 }).success).toBe(true);
    expect(videoTrimRangeSchema.safeParse({ startSec: 0, endSec: 300 + 1e-7 }).success).toBe(true);

    // > 300s
    expect(videoTrimRangeSchema.safeParse({ startSec: 0, endSec: 300.5 }).success).toBe(false);
    // < 1s
    expect(videoTrimRangeSchema.safeParse({ startSec: 10, endSec: 10.5 }).success).toBe(false);
    // inverted or equal
    expect(videoTrimRangeSchema.safeParse({ startSec: 20, endSec: 10 }).success).toBe(false);
    expect(videoTrimRangeSchema.safeParse({ startSec: 10, endSec: 10 }).success).toBe(false);
    // non-finite or negative
    expect(videoTrimRangeSchema.safeParse({ startSec: -0.5, endSec: 5 }).success).toBe(false);
    expect(videoTrimRangeSchema.safeParse({ startSec: 0, endSec: Number.POSITIVE_INFINITY }).success).toBe(false);
    expect(videoTrimRangeSchema.safeParse({ startSec: Number.NaN, endSec: 5 }).success).toBe(false);
  });

  it("validates image and GIF display duration (3s to 15s), including fractional seconds", () => {
    expect(imageDisplaySecSchema.safeParse(3).success).toBe(true);
    expect(imageDisplaySecSchema.safeParse(15).success).toBe(true);
    expect(imageDisplaySecSchema.safeParse(3.5).success).toBe(true);
    expect(imageDisplaySecSchema.safeParse(7.25).success).toBe(true);
    expect(imageDisplaySecSchema.safeParse(14.9).success).toBe(true);

    expect(imageDisplaySecSchema.safeParse(2.9).success).toBe(false);
    expect(imageDisplaySecSchema.safeParse(15.1).success).toBe(false);
    expect(imageDisplaySecSchema.safeParse(Number.POSITIVE_INFINITY).success).toBe(false);
    expect(imageDisplaySecSchema.safeParse(Number.NaN).success).toBe(false);

    // Rejects startSec/endSec on image uploads
    expect(
      uploadMediaFieldsSchema.safeParse({
        roomId: ROOM_ID,
        fileName: "meme.gif",
        mimeType: "image/gif",
        sizeBytes: 500_000,
        startSec: 0,
        endSec: 10,
      }).success,
    ).toBe(false);

    // Accepts fractional displaySec on image/GIF uploads and fractional startSec/endSec on video
    expect(
      uploadMediaFieldsSchema.safeParse({
        roomId: ROOM_ID,
        fileName: "meme.gif",
        mimeType: "image/gif",
        sizeBytes: 500_000,
        displaySec: 4.5,
      }).success,
    ).toBe(true);

    expect(
      uploadMediaFieldsSchema.safeParse({
        roomId: ROOM_ID,
        fileName: "clip.mp4",
        mimeType: "video/mp4",
        sizeBytes: 500_000,
        startSec: 1.5,
        endSec: 6.5,
      }).success,
    ).toBe(true);
  });
});

describe("Link preview, enqueue, and history schemas", () => {
  it("accepts valid link preview and enqueue requests including fractional trim seconds", () => {
    expect(
      linkPreviewRequestSchema.safeParse({
        url: "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
      }).success,
    ).toBe(true);

    expect(
      enqueueVideoLinkRequestSchema.safeParse({
        roomId: ROOM_ID,
        source: "link",
        url: "https://vm.tiktok.com/ZM8abc123/",
        startSec: 1.5,
        endSec: 6.5,
      }).success,
    ).toBe(true);

    expect(
      enqueueVideoLinkRequestSchema.safeParse({
        roomId: ROOM_ID,
        source: "link",
        url: "https://youtu.be/dQw4w9WgXcQ",
        startSec: 9.3,
        endSec: 10.3,
      }).success,
    ).toBe(true);

    expect(
      enqueueVideoMediaRequestSchema.safeParse({
        roomId: ROOM_ID,
        source: "upload",
        mediaItemId: MEDIA_ID,
        startSec: 12.25,
        endSec: 27.75,
      }).success,
    ).toBe(true);

    expect(
      enqueueImageMediaRequestSchema.safeParse({
        roomId: ROOM_ID,
        source: "upload",
        mediaItemId: MEDIA_ID,
        displaySec: 7.5,
      }).success,
    ).toBe(true);

    expect(
      enqueueMediaRequestSchema.safeParse({
        roomId: ROOM_ID,
        source: "link",
        url: "https://v.redd.it/xyz123",
        startSec: 0,
        endSec: 45,
      }).success,
    ).toBe(true);
  });

  it("rejects link enqueue exceeding 300s or pointing to disallowed domain", () => {
    expect(
      enqueueVideoLinkRequestSchema.safeParse({
        roomId: ROOM_ID,
        source: "link",
        url: "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
        startSec: 0,
        endSec: 300,
      }).success,
    ).toBe(true);

    expect(
      enqueueVideoLinkRequestSchema.safeParse({
        roomId: ROOM_ID,
        source: "link",
        url: "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
        startSec: 0,
        endSec: 305,
      }).success,
    ).toBe(false);

    expect(
      enqueueVideoLinkRequestSchema.safeParse({
        roomId: ROOM_ID,
        source: "link",
        url: "http://127.0.0.1/secret",
        startSec: 0,
        endSec: 10,
      }).success,
    ).toBe(false);
  });

  it("coerces and bounds room history query params and media params", () => {
    const parsed = roomHistoryQuerySchema.parse({ limit: "40" });
    expect(parsed.limit).toBe(40);
    expect(roomHistoryQuerySchema.safeParse({ limit: "200" }).success).toBe(false);
    expect(getMediaParamsSchema.safeParse({ mediaId: MEDIA_ID }).success).toBe(true);
    expect(getMediaParamsSchema.safeParse({ mediaId: "bad" }).success).toBe(false);
  });

  it("validates async media processing job statuses (processing/ready/failed)", () => {
    expect(
      enqueueJobResponseSchema.safeParse({
        job: {
          jobId: MEDIA_ID,
          roomId: ROOM_ID,
          status: "processing",
          stage: "transcoding",
          title: "Cool clip",
        },
      }).success,
    ).toBe(true);

    expect(
      enqueueJobResponseSchema.safeParse({
        job: {
          jobId: MEDIA_ID,
          roomId: ROOM_ID,
          status: "failed",
          errorMessage: "yt-dlp failed to fetch clip",
        },
      }).success,
    ).toBe(true);

    expect(
      enqueueJobResponseSchema.safeParse({
        job: {
          jobId: MEDIA_ID,
          roomId: ROOM_ID,
          status: "unknown_status",
        },
      }).success,
    ).toBe(false);
  });

  it("accepts 'recording' in mediaSourceSchema, uploadMediaFieldsSchema, and playbackPayloadFieldsSchema", () => {
    expect(mediaSourceSchema.safeParse("recording").success).toBe(true);
    expect(mediaSourceSchema.safeParse("upload").success).toBe(true);
    expect(mediaSourceSchema.safeParse("link").success).toBe(true);
    expect(mediaSourceSchema.safeParse("other").success).toBe(false);

    expect(
      uploadMediaFieldsSchema.safeParse({
        roomId: ROOM_ID,
        fileName: "cam.webm",
        mimeType: "video/webm",
        sizeBytes: 4096,
        source: "recording",
        startSec: 0,
        endSec: 5,
      }).success,
    ).toBe(true);

    expect(
      playbackPayloadFieldsSchema.safeParse({
        roomId: ROOM_ID,
        queueEntryId: MEDIA_ID,
        clipId: MEDIA_ID,
        mediaUrl: `/api/media/${MEDIA_ID}`,
        mediaType: "video",
        mediaSource: "recording",
        title: "Webcam clip",
        durationMs: 5000,
        sender: { id: MEDIA_ID, username: "tester" },
        serverTimeMs: 1_700_000_000_000,
        startAtMs: 1_700_000_000_500,
      }).success,
    ).toBe(true);
  });
});

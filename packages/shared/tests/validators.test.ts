import { describe, expect, it } from "vitest";
import {
  ALLOWED_MEDIA_DOMAINS,
  DEFAULT_ROOM_NAME,
  MAX_FILE_SIZE_BYTES,
  MAX_IMAGE_DISPLAY_SEC,
  MAX_VIDEO_DURATION_SEC,
  MEDIA_MAX_STORAGE_BYTES,
  MEDIA_RETENTION_HOURS,
  MIN_IMAGE_DISPLAY_SEC,
  allowedMediaUrlSchema,
  detectMediaProvider,
  isAllowedMediaUrl,
} from "../src/index.js";

describe("shared system constants", () => {
  it("matches specification limits", () => {
    expect(MAX_FILE_SIZE_BYTES).toBe(50 * 1024 * 1024);
    expect(MAX_VIDEO_DURATION_SEC).toBe(300);
    expect(MIN_IMAGE_DISPLAY_SEC).toBe(3);
    expect(MAX_IMAGE_DISPLAY_SEC).toBe(15);
    expect(MEDIA_RETENTION_HOURS).toBe(24);
    expect(MEDIA_MAX_STORAGE_BYTES).toBe(2 * 1024 * 1024 * 1024);
    expect(DEFAULT_ROOM_NAME).toBe("Główny");
    expect(ALLOWED_MEDIA_DOMAINS).toEqual(
      expect.arrayContaining([
        "youtube.com",
        "youtu.be",
        "tiktok.com",
        "reddit.com",
        "facebook.com",
        "instagram.com",
        "instagr.am",
      ]),
    );
  });
});

describe("allowedMediaUrlSchema & domain detection", () => {
  const validUrls: Array<
    [string, "youtube" | "tiktok" | "reddit" | "facebook" | "instagram"]
  > = [
    ["https://www.youtube.com/watch?v=dQw4w9WgXcQ", "youtube"],
    ["https://youtu.be/dQw4w9WgXcQ?t=42", "youtube"],
    ["https://www.youtube.com/shorts/abc123", "youtube"],
    ["https://m.youtube.com/shorts/abc123", "youtube"],
    ["https://www.tiktok.com/@creator/video/123456789", "tiktok"],
    ["https://vm.tiktok.com/ZM8abc123/", "tiktok"],
    ["https://vt.tiktok.com/ZS8abc123/", "tiktok"],
    ["https://www.reddit.com/r/videos/comments/abc123/test/", "reddit"],
    ["https://old.reddit.com/r/funny/comments/xyz/", "reddit"],
    ["https://www.reddit.com/r/videos/s/abc123XYZ", "reddit"],
    ["https://www.reddit.com/video/zv89llsvexdz", "reddit"],
    ["https://redd.it/abc123", "reddit"],
    ["https://v.redd.it/abcdef12345", "reddit"],
    ["https://www.facebook.com/watch/?v=1234567890", "facebook"],
    ["https://m.facebook.com/watch/?v=1234567890", "facebook"],
    ["https://www.facebook.com/reel/1234567890", "facebook"],
    ["https://www.facebook.com/share/r/1AbCdEfGhI/", "facebook"],
    ["https://fb.watch/abc123XYZ/", "facebook"],
    ["https://fb.com/reel/1234567890", "facebook"],
    ["https://www.instagram.com/reel/C1abcDEF234/", "instagram"],
    ["https://www.instagram.com/p/C1abcDEF234/", "instagram"],
    ["https://www.instagram.com/share/reel/BA123xyz/", "instagram"],
    ["https://www.instagram.com/stories/creator/1234567890/", "instagram"],
    ["https://m.instagram.com/reel/C1abcDEF234/", "instagram"],
    ["https://instagr.am/p/C1abcDEF234/", "instagram"],
  ];

  it.each(validUrls)("accepts allowed provider URL %s as %s", (url, expectedProvider) => {
    expect(detectMediaProvider(url)).toBe(expectedProvider);
    expect(isAllowedMediaUrl(url)).toBe(true);
    expect(allowedMediaUrlSchema.safeParse(url).success).toBe(true);
  });

  const rejectedUrls = [
    "",
    "not-a-url",
    "file:///etc/passwd",
    "javascript:alert(1)",
    "ftp://youtube.com/video.mp4",
    "http://localhost/video",
    "http://127.0.0.1/video",
    "http://192.168.1.10/video",
    "http://169.254.169.254/latest/meta-data/",
    "https://evil-youtube.com/watch?v=123",
    "https://youtube.com.evil.org/watch?v=123",
    "https://evil-instagram.com/reel/C1abcDEF234/",
    "https://instagram.com.evil.org/reel/C1abcDEF234/",
    "https://user:pass@www.youtube.com/watch?v=123",
    "https://www.youtube.com:8443/watch?v=123",
    "https://vimeo.com/123456",
    "https://example.com/clip.mp4",
  ];

  it.each(rejectedUrls)("rejects unsafe or disallowed URL: %s", (url) => {
    expect(detectMediaProvider(url)).toBeNull();
    expect(isAllowedMediaUrl(url)).toBe(false);
    expect(allowedMediaUrlSchema.safeParse(url).success).toBe(false);
  });
});

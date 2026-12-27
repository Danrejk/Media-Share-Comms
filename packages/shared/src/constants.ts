export const MAX_FILE_SIZE_MB = 50;
export const MAX_FILE_SIZE_BYTES = MAX_FILE_SIZE_MB * 1024 * 1024;

export const MIN_VIDEO_DURATION_SEC = 1;
export const MAX_VIDEO_DURATION_SEC = 300;
export const MIN_ROOM_CLIP_LIMIT_SEC = 5;

export const MIN_VOICE_DURATION_SEC = 1;
export const MAX_VOICE_DURATION_SEC = 60;
export const MIN_ROOM_VOICE_LIMIT_SEC = 5;
export const MAX_VOICE_FILE_SIZE_MB = 15;
export const MAX_VOICE_FILE_SIZE_BYTES = MAX_VOICE_FILE_SIZE_MB * 1024 * 1024;

export const MAX_AVATAR_FILE_SIZE_MB = 2;
export const MAX_AVATAR_FILE_SIZE_BYTES = MAX_AVATAR_FILE_SIZE_MB * 1024 * 1024;

export const ALLOWED_AVATAR_MIME_TYPES = [
  "image/jpeg",
  "image/png",
  "image/webp",
] as const;

export const MIN_IMAGE_DISPLAY_SEC = 3;
export const MAX_IMAGE_DISPLAY_SEC = 15;
export const DEFAULT_IMAGE_DISPLAY_SEC = 5;


export const MEDIA_RETENTION_HOURS = 24;
export const MEDIA_MAX_STORAGE_GB = 2;
export const MEDIA_MAX_STORAGE_BYTES = MEDIA_MAX_STORAGE_GB * 1024 * 1024 * 1024;
export const ROOM_MEDIA_RETENTION_LIMIT = 50;
export const ROOM_CHAT_RETENTION_LIMIT = 150;

export const DEFAULT_ROOM_NAME = "Główny";
export const DEFAULT_ROOM_SLUG = "glowny";

export const RADIO_MAP_ROOM_NAME = "RADIO MAPA";
export const RADIO_MAP_ROOM_SLUG = "radio-mapa";
export const RADIO_STATION_HISTORY_LIMIT = 50;

export function isRadioMapRoom(
  room: { slug?: string | null; kind?: string | null } | null | undefined,
): boolean {
  return Boolean(room && room.slug === RADIO_MAP_ROOM_SLUG && room.kind === "radio");
}

export const PREBUFFER_LEAD_MS = 2000;
export const ROOM_HISTORY_DEFAULT_LIMIT = 25;
export const ROOM_HISTORY_MAX_LIMIT = 100;

export const NUDGE_COOLDOWN_SEC = 30;
export const ROOM_ACK_COOLDOWN_MS = 1500;
export const ROOM_CALL_COOLDOWN_MS = 3000;
export const ROOM_SUBSCRIBE_MAX_PER_WINDOW = 6;
export const ROOM_SUBSCRIBE_RATE_WINDOW_MS = 60_000;
export const ROOM_INVITE_TTL_MS = 60_000;
export const ROOM_INVITE_COOLDOWN_MS = 10_000;
export const NUDGE_COOLDOWN_MS = NUDGE_COOLDOWN_SEC * 1000;

export const CHAT_MESSAGE_MAX_LENGTH = 400;
export const CHAT_ROOM_HISTORY_LIMIT = 80;
export const CHAT_RATE_LIMIT_MAX_MESSAGES = 8;
export const CHAT_RATE_LIMIT_WINDOW_MS = 10_000;

export const OVERLAY_DEFAULT_TARGET_AREA_PX = 100_000;
export const OVERLAY_MIN_ASPECT_RATIO = 0.35;
export const OVERLAY_MAX_ASPECT_RATIO = 3.0;

export const ALLOWED_MEDIA_PROVIDERS = [
  "youtube",
  "tiktok",
  "reddit",
  "facebook",
  "instagram",
] as const;

export type MediaProvider = (typeof ALLOWED_MEDIA_PROVIDERS)[number];

/**
 * Root domains permitted for server-side yt-dlp fetching.
 * Subdomains of these roots (e.g. www.youtube.com, m.tiktok.com, old.reddit.com, www.instagram.com)
 * are allowed; arbitrary domains, IPs, localhost, and custom ports are rejected.
 */
export const ALLOWED_MEDIA_DOMAIN_MAP: Record<MediaProvider, readonly string[]> = {
  youtube: ["youtube.com", "youtu.be"],
  tiktok: ["tiktok.com"],
  reddit: ["reddit.com", "redd.it", "v.redd.it"],
  facebook: ["facebook.com", "fb.watch", "fb.com"],
  instagram: ["instagram.com", "instagr.am"],
} as const;

export const ALLOWED_MEDIA_DOMAINS: readonly string[] = Object.values(
  ALLOWED_MEDIA_DOMAIN_MAP,
).flat();

export const ALLOWED_VIDEO_MIME_TYPES = [
  "video/mp4",
  "video/webm",
  "video/quicktime",
  "video/x-matroska",
] as const;

export const ALLOWED_IMAGE_MIME_TYPES = [
  "image/jpeg",
  "image/png",
  "image/webp",
  "image/gif",
] as const;

export const ALLOWED_AUDIO_MIME_TYPES = [
  "audio/mpeg",
  "audio/wav",
  "audio/ogg",
  "audio/webm",
  "audio/mp4",
  "audio/flac",
] as const;

export const ALLOWED_UPLOAD_MIME_TYPES = [
  ...ALLOWED_VIDEO_MIME_TYPES,
  ...ALLOWED_IMAGE_MIME_TYPES,
] as const;

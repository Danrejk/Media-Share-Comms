import type { ActivePresenceStatus } from "@media-share/shared";

const STORAGE_KEYS = {
  serverUrl: "msc:serverUrl",
  authToken: "msc:authToken",
  audioSettings: "msc:audioSettings",
  sfxVolume: "msc:sfxVolume",
  theme: "msc:theme",
  presence: "msc:presence",
  lastRoomId: "msc:lastRoomId",
  uiScale: "msc:uiScale",
} as const;

export const DEFAULT_SERVER_URL = "http://localhost:3000";
export const DEFAULT_SFX_VOLUME = 0.75;
export const DEFAULT_UI_SCALE = 1.0;
export const MIN_UI_SCALE = 0.6;
export const MAX_UI_SCALE = 1.2;

export type AeroTheme = "vista" | "dark";

export interface StoredAudioSettings {
  volume: number;
  muted: boolean;
}

const DEFAULT_AUDIO_SETTINGS: StoredAudioSettings = {
  volume: 0.85,
  muted: false,
};

function safeGetItem(key: string): string | null {
  try {
    if (typeof window === "undefined" || !window.localStorage) {
      return null;
    }
    return window.localStorage.getItem(key);
  } catch {
    return null;
  }
}

function safeSetItem(key: string, value: string): void {
  try {
    if (typeof window === "undefined" || !window.localStorage) {
      return;
    }
    window.localStorage.setItem(key, value);
  } catch {
    // Ignore storage quota or sandbox restrictions.
  }
}

function safeRemoveItem(key: string): void {
  try {
    if (typeof window === "undefined" || !window.localStorage) {
      return;
    }
    window.localStorage.removeItem(key);
  } catch {
    // Ignore storage quota or sandbox restrictions.
  }
}

/**
 * Normalizes a user-provided server base URL (ensuring http(s) scheme and
 * stripping trailing slashes). Throws an Error if invalid.
 */
export function normalizeServerBaseUrl(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new Error("Podaj adres serwera (np. http://localhost:3000).");
  }

  const withScheme = /^https?:\/\//i.test(trimmed)
    ? trimmed
    : `http://${trimmed}`;

  let parsed: URL;
  try {
    parsed = new URL(withScheme);
  } catch {
    throw new Error("Nieprawidłowy adres URL serwera.");
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error("Adres serwera musi używać protokołu http:// lub https://.");
  }

  return parsed.origin + parsed.pathname.replace(/\/+$/, "");
}

/**
 * Converts an HTTP(S) server base URL into the corresponding WebSocket `/ws` endpoint.
 */
export function buildWebSocketUrl(serverBaseUrl: string): string {
  const normalized = normalizeServerBaseUrl(serverBaseUrl);
  const wsBase = normalized.replace(/^http/i, "ws");
  return `${wsBase}/ws`;
}

export function loadServerUrl(): string {
  const stored = safeGetItem(STORAGE_KEYS.serverUrl);
  if (!stored) {
    return DEFAULT_SERVER_URL;
  }
  try {
    return normalizeServerBaseUrl(stored);
  } catch {
    return DEFAULT_SERVER_URL;
  }
}

export function saveServerUrl(url: string): void {
  safeSetItem(STORAGE_KEYS.serverUrl, url);
}

export function loadAuthToken(): string | null {
  const token = safeGetItem(STORAGE_KEYS.authToken);
  return token && token.trim().length >= 16 ? token.trim() : null;
}

export function saveAuthToken(token: string): void {
  safeSetItem(STORAGE_KEYS.authToken, token);
}

export function clearAuthToken(): void {
  safeRemoveItem(STORAGE_KEYS.authToken);
}

export function loadAudioSettings(): StoredAudioSettings {
  const raw = safeGetItem(STORAGE_KEYS.audioSettings);
  if (!raw) {
    return { ...DEFAULT_AUDIO_SETTINGS };
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    if (
      typeof parsed === "object" &&
      parsed !== null &&
      "volume" in parsed &&
      "muted" in parsed
    ) {
      const candidate = parsed as { volume: unknown; muted: unknown };
      const volume =
        typeof candidate.volume === "number" && Number.isFinite(candidate.volume)
          ? Math.max(0, Math.min(1, candidate.volume))
          : DEFAULT_AUDIO_SETTINGS.volume;
      const muted =
        typeof candidate.muted === "boolean"
          ? candidate.muted
          : DEFAULT_AUDIO_SETTINGS.muted;
      return { volume, muted };
    }
  } catch {
    // Fallback to defaults.
  }
  return { ...DEFAULT_AUDIO_SETTINGS };
}

export function saveAudioSettings(settings: StoredAudioSettings): void {
  safeSetItem(STORAGE_KEYS.audioSettings, JSON.stringify(settings));
}

export function loadSfxVolume(): number {
  const raw = safeGetItem(STORAGE_KEYS.sfxVolume);
  if (raw === null) {
    return DEFAULT_SFX_VOLUME;
  }
  const num = Number.parseFloat(raw);
  if (!Number.isFinite(num)) {
    return DEFAULT_SFX_VOLUME;
  }
  return Math.max(0, Math.min(1, num));
}

export function saveSfxVolume(volume: number): void {
  const clamped = Math.max(0, Math.min(1, Number.isFinite(volume) ? volume : DEFAULT_SFX_VOLUME));
  safeSetItem(STORAGE_KEYS.sfxVolume, String(clamped));
}

export function loadTheme(): AeroTheme {
  return safeGetItem(STORAGE_KEYS.theme) === "dark" ? "dark" : "vista";
}

export function saveTheme(theme: AeroTheme): void {
  safeSetItem(STORAGE_KEYS.theme, theme);
}

export function applyDocumentTheme(theme: AeroTheme): void {
  if (typeof document !== "undefined" && document.documentElement) {
    document.documentElement.dataset.theme = theme;
  }
}

export function loadPresenceStatus(): ActivePresenceStatus {
  const stored = safeGetItem(STORAGE_KEYS.presence);
  return stored === "afk" ? "afk" : "online";
}

export function savePresenceStatus(status: ActivePresenceStatus): void {
  safeSetItem(STORAGE_KEYS.presence, status);
}

export function clampUiScale(scale: number): number {
  if (!Number.isFinite(scale)) {
    return DEFAULT_UI_SCALE;
  }
  const rounded = Math.round(scale * 100) / 100;
  return Math.max(MIN_UI_SCALE, Math.min(MAX_UI_SCALE, rounded));
}

export function loadUiScale(): number {
  const raw = safeGetItem(STORAGE_KEYS.uiScale);
  if (raw === null) {
    return DEFAULT_UI_SCALE;
  }
  const parsed = Number.parseFloat(raw);
  return clampUiScale(parsed);
}

export function saveUiScale(scale: number): void {
  safeSetItem(STORAGE_KEYS.uiScale, String(clampUiScale(scale)));
}

export function loadLastRoomId(): string | null {
  return safeGetItem(STORAGE_KEYS.lastRoomId);
}

export function saveLastRoomId(roomId: string): void {
  safeSetItem(STORAGE_KEYS.lastRoomId, roomId);
}

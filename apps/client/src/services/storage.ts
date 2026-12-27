import { MAX_VIDEO_DURATION_SEC } from "@media-share/shared";
import type { ActivePresenceStatus } from "@media-share/shared";
import {
  defaultAntennaState,
  normalizeAntennaState,
  type AntennaState,
} from "../utils/antenna";
import { isAndroidRuntime } from "./platform";

const STORAGE_KEYS = {
  serverUrl: "msc:serverUrl",
  authToken: "msc:authToken",
  savedCredentials: "msc:savedCredentials",
  rememberCredentials: "msc:rememberCredentials",
  audioSettings: "msc:audioSettings",
  sfxVolume: "msc:sfxVolume",
  presence: "msc:presence",
  lastRoomId: "msc:lastRoomId",
  joinedRoomIds: "msc:joinedRoomIds",
  uiScale: "msc:uiScale",
  liveBroadcastMode: "msc:liveBroadcastMode",
  ttsEnabled: "msc:ttsEnabled",
  defaultAudioInputId: "msc:defaultAudioInputId",
  defaultVideoInputId: "msc:defaultVideoInputId",
  defaultAudioOutputId: "msc:defaultAudioOutputId",
  antennaState: "msc:antennaState",
  videoVolume: "msc:videoVolume",
  mutedClipIds: "msc:mutedClipIds",
  micGain: "msc:micGain",
  audioTone: "msc:audioTone",
  lcdLevel: "msc:lcdLevel",
  ttsVolume: "msc:ttsVolume",
  androidOverlayEnabled: "msc:androidOverlayEnabled",
  androidRadioActive: "msc:androidRadioActive",
  androidHudScale: "msc:androidHudScale",
  androidShareAutoSend: "msc:android-share-auto-send",
  personalMaxVideoDurationSec: "msc:personalMaxVideoDurationSec",
  systemOnlineAnnouncedUser: "msc_system_online_announced_user",
  radioVolume: "msc:radioVolume",
  radioMuted: "msc:radioMuted",
  radioDuckingEnabled: "msc:radioDuckingEnabled",
  radioHudMode: "msc:radioHudMode",
} as const;

export const MIN_PERSONAL_VIDEO_DURATION_SEC = 5;
export const MAX_PERSONAL_VIDEO_DURATION_SEC = MAX_VIDEO_DURATION_SEC;

export const DEFAULT_SERVER_URL = "http://localhost:3000";
export const DEFAULT_MOBILE_SERVER_URL = "https://media-share-comms.404fra.pl";
export const DEFAULT_SFX_VOLUME = 0.75;
export const DEFAULT_UI_SCALE = 1.0;
export const MIN_UI_SCALE = 0.6;
export const MAX_UI_SCALE = 1.2;
export const DEFAULT_ANDROID_HUD_SCALE = 0.5;
export const MIN_ANDROID_HUD_SCALE = 0.25;
export const MAX_ANDROID_HUD_SCALE = 1.1;

export interface SavedCredentials {
  username: string;
  password: string;
}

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
  const defaultUrl = isAndroidRuntime()
    ? DEFAULT_MOBILE_SERVER_URL
    : DEFAULT_SERVER_URL;
  const stored = safeGetItem(STORAGE_KEYS.serverUrl);
  if (!stored) {
    return defaultUrl;
  }
  try {
    const normalized = normalizeServerBaseUrl(stored);
    if (isAndroidRuntime() && normalized === DEFAULT_SERVER_URL) {
      return DEFAULT_MOBILE_SERVER_URL;
    }
    return normalized;
  } catch {
    return defaultUrl;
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

function readCredentialsMap(): Record<string, SavedCredentials> {
  const raw = safeGetItem(STORAGE_KEYS.savedCredentials);
  if (!raw) {
    return {};
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      return {};
    }
    const result: Record<string, SavedCredentials> = {};
    for (const [key, value] of Object.entries(parsed)) {
      if (
        typeof value === "object" &&
        value !== null &&
        "username" in value &&
        "password" in value &&
        typeof (value as { username: unknown }).username === "string" &&
        typeof (value as { password: unknown }).password === "string"
      ) {
        result[key] = {
          username: (value as { username: string }).username,
          password: (value as { password: string }).password,
        };
      }
    }
    return result;
  } catch {
    return {};
  }
}

function normalizeCredentialsKey(serverUrl: string): string | null {
  try {
    return normalizeServerBaseUrl(serverUrl);
  } catch {
    return null;
  }
}

export function loadSavedCredentials(serverUrl: string): SavedCredentials | null {
  const key = normalizeCredentialsKey(serverUrl);
  if (!key) {
    return null;
  }
  const map = readCredentialsMap();
  return map[key] ?? null;
}

export function saveSavedCredentials(
  serverUrl: string,
  credentials: SavedCredentials,
): void {
  const key = normalizeCredentialsKey(serverUrl);
  if (!key) {
    return;
  }
  const map = readCredentialsMap();
  map[key] = {
    username: credentials.username,
    password: credentials.password,
  };
  safeSetItem(STORAGE_KEYS.savedCredentials, JSON.stringify(map));
}

export function clearSavedCredentials(serverUrl?: string): void {
  if (!serverUrl) {
    safeRemoveItem(STORAGE_KEYS.savedCredentials);
    return;
  }
  const key = normalizeCredentialsKey(serverUrl);
  if (!key) {
    return;
  }
  const map = readCredentialsMap();
  if (!(key in map)) {
    return;
  }
  delete map[key];
  if (Object.keys(map).length === 0) {
    safeRemoveItem(STORAGE_KEYS.savedCredentials);
  } else {
    safeSetItem(STORAGE_KEYS.savedCredentials, JSON.stringify(map));
  }
}

export function loadRememberCredentials(): boolean {
  const raw = safeGetItem(STORAGE_KEYS.rememberCredentials);
  if (raw === null) {
    return true;
  }
  return raw !== "false";
}

export function saveRememberCredentials(remember: boolean): void {
  safeSetItem(STORAGE_KEYS.rememberCredentials, remember ? "true" : "false");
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

export const DEFAULT_VIDEO_VOLUME = 1.0;

export function loadVideoVolume(): number {
  const raw = safeGetItem(STORAGE_KEYS.videoVolume);
  if (raw === null) {
    return DEFAULT_VIDEO_VOLUME;
  }
  const num = Number.parseFloat(raw);
  if (!Number.isFinite(num)) {
    return DEFAULT_VIDEO_VOLUME;
  }
  return Math.max(0, Math.min(1, num));
}

export function saveVideoVolume(volume: number): void {
  const clamped = Math.max(
    0,
    Math.min(1, Number.isFinite(volume) ? volume : DEFAULT_VIDEO_VOLUME),
  );
  safeSetItem(STORAGE_KEYS.videoVolume, String(clamped));
}

const MAX_MUTED_CLIP_IDS = 500;

export function loadMutedClipIds(): string[] {
  const raw = safeGetItem(STORAGE_KEYS.mutedClipIds);
  if (!raw) {
    return [];
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) {
      return [];
    }
    const unique = new Set<string>();
    for (const item of parsed) {
      if (typeof item === "string" && item.trim().length > 0) {
        unique.add(item);
      }
    }
    return Array.from(unique).slice(-MAX_MUTED_CLIP_IDS);
  } catch {
    return [];
  }
}

export function saveMutedClipIds(ids: Iterable<string>): void {
  const unique = new Set<string>();
  for (const item of ids) {
    if (typeof item === "string" && item.trim().length > 0) {
      unique.add(item);
    }
  }
  safeSetItem(
    STORAGE_KEYS.mutedClipIds,
    JSON.stringify(Array.from(unique).slice(-MAX_MUTED_CLIP_IDS)),
  );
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

export function clearLastRoomId(): void {
  safeRemoveItem(STORAGE_KEYS.lastRoomId);
}

export function loadJoinedRoomIds(): string[] {
  const raw = safeGetItem(STORAGE_KEYS.joinedRoomIds);
  if (!raw) {
    return [];
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) {
      return [];
    }
    const seen = new Set<string>();
    const result: string[] = [];
    for (const item of parsed) {
      if (typeof item === "string" && item.trim().length > 0 && !seen.has(item)) {
        seen.add(item);
        result.push(item);
      }
    }
    return result;
  } catch {
    return [];
  }
}

export function saveJoinedRoomIds(roomIds: readonly string[]): void {
  const unique = [...new Set(roomIds.filter((id) => id.trim().length > 0))];
  safeSetItem(STORAGE_KEYS.joinedRoomIds, JSON.stringify(unique));
}

export function loadLiveBroadcastMode(): boolean {
  return safeGetItem(STORAGE_KEYS.liveBroadcastMode) === "true";
}

export function saveLiveBroadcastMode(enabled: boolean): void {
  safeSetItem(STORAGE_KEYS.liveBroadcastMode, enabled ? "true" : "false");
}

export function loadTtsEnabled(): boolean {
  const raw = safeGetItem(STORAGE_KEYS.ttsEnabled);
  if (raw === null) {
    return true;
  }
  return raw !== "false";
}

export function saveTtsEnabled(enabled: boolean): void {
  safeSetItem(STORAGE_KEYS.ttsEnabled, enabled ? "true" : "false");
}

export function loadDefaultAudioInputId(): string {
  return safeGetItem(STORAGE_KEYS.defaultAudioInputId) ?? "";
}

export function saveDefaultAudioInputId(deviceId: string): void {
  if (!deviceId) {
    safeRemoveItem(STORAGE_KEYS.defaultAudioInputId);
    return;
  }
  safeSetItem(STORAGE_KEYS.defaultAudioInputId, deviceId);
}

export function loadDefaultVideoInputId(): string {
  return safeGetItem(STORAGE_KEYS.defaultVideoInputId) ?? "";
}

export function saveDefaultVideoInputId(deviceId: string): void {
  if (!deviceId) {
    safeRemoveItem(STORAGE_KEYS.defaultVideoInputId);
    return;
  }
  safeSetItem(STORAGE_KEYS.defaultVideoInputId, deviceId);
}

export function loadDefaultAudioOutputId(): string {
  return safeGetItem(STORAGE_KEYS.defaultAudioOutputId) ?? "";
}

export function saveDefaultAudioOutputId(deviceId: string): void {
  if (!deviceId) {
    safeRemoveItem(STORAGE_KEYS.defaultAudioOutputId);
    return;
  }
  safeSetItem(STORAGE_KEYS.defaultAudioOutputId, deviceId);
}

export function loadAntennaState(): AntennaState {
  const raw = safeGetItem(STORAGE_KEYS.antennaState);
  if (!raw) {
    return defaultAntennaState();
  }
  try {
    return normalizeAntennaState(JSON.parse(raw));
  } catch {
    return defaultAntennaState();
  }
}

export function saveAntennaState(state: AntennaState): void {
  safeSetItem(
    STORAGE_KEYS.antennaState,
    JSON.stringify(normalizeAntennaState(state)),
  );
}

function loadNormalizedUnit(key: string, fallback: number): number {
  const raw = safeGetItem(key);
  if (raw === null) {
    return fallback;
  }
  const parsed = Number.parseFloat(raw);
  if (!Number.isFinite(parsed)) {
    return fallback;
  }
  return Math.max(0, Math.min(1, parsed));
}

export function loadMicGain(): number {
  return loadNormalizedUnit(STORAGE_KEYS.micGain, 0.5);
}

export function saveMicGain(value: number): void {
  safeSetItem(
    STORAGE_KEYS.micGain,
    String(Math.max(0, Math.min(1, Number.isFinite(value) ? value : 0.5))),
  );
}

export function loadAudioTone(): number {
  return loadNormalizedUnit(STORAGE_KEYS.audioTone, 0.5);
}

export function saveAudioTone(value: number): void {
  safeSetItem(
    STORAGE_KEYS.audioTone,
    String(Math.max(0, Math.min(1, Number.isFinite(value) ? value : 0.5))),
  );
}

export function loadLcdLevel(): number {
  return loadNormalizedUnit(STORAGE_KEYS.lcdLevel, 1);
}

export function saveLcdLevel(value: number): void {
  safeSetItem(
    STORAGE_KEYS.lcdLevel,
    String(Math.max(0, Math.min(1, Number.isFinite(value) ? value : 1))),
  );
}

export function loadTtsVolume(): number {
  return loadNormalizedUnit(STORAGE_KEYS.ttsVolume, 0.75);
}

export function saveTtsVolume(value: number): void {
  safeSetItem(
    STORAGE_KEYS.ttsVolume,
    String(Math.max(0, Math.min(1, Number.isFinite(value) ? value : 0.75))),
  );
}

export function loadAndroidOverlayEnabled(): boolean {
  const raw = safeGetItem(STORAGE_KEYS.androidOverlayEnabled);
  if (raw === null) {
    return true;
  }
  return raw !== "0" && raw !== "false";
}

export function saveAndroidOverlayEnabled(enabled: boolean): void {
  safeSetItem(STORAGE_KEYS.androidOverlayEnabled, enabled ? "1" : "0");
}

export function loadAndroidRadioActive(): boolean {
  const raw = safeGetItem(STORAGE_KEYS.androidRadioActive);
  if (raw === null) {
    return true;
  }
  return raw !== "0" && raw !== "false";
}

export function saveAndroidRadioActive(active: boolean): void {
  safeSetItem(STORAGE_KEYS.androidRadioActive, active ? "1" : "0");
}

export function clampAndroidHudScale(value: number): number {
  if (!Number.isFinite(value)) {
    return DEFAULT_ANDROID_HUD_SCALE;
  }
  const clamped = Math.max(
    MIN_ANDROID_HUD_SCALE,
    Math.min(MAX_ANDROID_HUD_SCALE, value),
  );
  return Math.round(clamped * 100) / 100;
}

export function loadAndroidHudScale(): number {
  const raw = safeGetItem(STORAGE_KEYS.androidHudScale);
  if (raw === null) {
    return DEFAULT_ANDROID_HUD_SCALE;
  }
  const parsed = Number.parseFloat(raw);
  return clampAndroidHudScale(parsed);
}

export function saveAndroidHudScale(scale: number): void {
  safeSetItem(STORAGE_KEYS.androidHudScale, String(clampAndroidHudScale(scale)));
}

export function loadAndroidShareAutoSend(): boolean {
  const raw = safeGetItem(STORAGE_KEYS.androidShareAutoSend);
  if (raw === null) {
    return true;
  }
  return raw !== "0" && raw !== "false";
}

export function saveAndroidShareAutoSend(enabled: boolean): void {
  safeSetItem(STORAGE_KEYS.androidShareAutoSend, enabled ? "1" : "0");
}

export function clampPersonalMaxVideoDurationSec(sec: number): number {
  if (!Number.isFinite(sec)) {
    return MAX_PERSONAL_VIDEO_DURATION_SEC;
  }
  return Math.max(
    MIN_PERSONAL_VIDEO_DURATION_SEC,
    Math.min(MAX_PERSONAL_VIDEO_DURATION_SEC, Math.round(sec)),
  );
}

export function loadPersonalMaxVideoDurationSec(): number | null {
  const raw = safeGetItem(STORAGE_KEYS.personalMaxVideoDurationSec);
  if (raw === null || raw.trim() === "" || raw === "null") {
    return null;
  }
  const parsed = Number.parseFloat(raw);
  if (!Number.isFinite(parsed)) {
    return null;
  }
  return clampPersonalMaxVideoDurationSec(parsed);
}

export function savePersonalMaxVideoDurationSec(sec: number | null): void {
  if (sec === null) {
    safeRemoveItem(STORAGE_KEYS.personalMaxVideoDurationSec);
    return;
  }
  safeSetItem(
    STORAGE_KEYS.personalMaxVideoDurationSec,
    String(clampPersonalMaxVideoDurationSec(sec)),
  );
}

export function loadSystemOnlineAnnouncedUser(): string | null {
  const raw = safeGetItem(STORAGE_KEYS.systemOnlineAnnouncedUser);
  return raw && raw.trim().length > 0 ? raw : null;
}

export function saveSystemOnlineAnnouncedUser(userId: string | null): void {
  if (!userId) {
    safeRemoveItem(STORAGE_KEYS.systemOnlineAnnouncedUser);
    return;
  }
  safeSetItem(STORAGE_KEYS.systemOnlineAnnouncedUser, userId);
}

export type StoredRadioHudMode = "expanded" | "minimized" | "hidden";
export const DEFAULT_RADIO_VOLUME = 0.35;

export function loadRadioVolume(): number {
  const raw = safeGetItem(STORAGE_KEYS.radioVolume);
  if (raw === null) {
    return DEFAULT_RADIO_VOLUME;
  }
  const parsed = Number.parseFloat(raw);
  if (!Number.isFinite(parsed)) {
    return DEFAULT_RADIO_VOLUME;
  }
  return Math.max(0, Math.min(1, parsed));
}

export function saveRadioVolume(volume: number): void {
  const clamped = Number.isFinite(volume)
    ? Math.max(0, Math.min(1, volume))
    : DEFAULT_RADIO_VOLUME;
  safeSetItem(STORAGE_KEYS.radioVolume, String(clamped));
}

export function loadRadioMuted(): boolean {
  const raw = safeGetItem(STORAGE_KEYS.radioMuted);
  return raw === "1" || raw === "true";
}

export function saveRadioMuted(muted: boolean): void {
  safeSetItem(STORAGE_KEYS.radioMuted, muted ? "1" : "0");
}

export function loadRadioDuckingEnabled(): boolean {
  const raw = safeGetItem(STORAGE_KEYS.radioDuckingEnabled);
  if (raw === null) {
    return true;
  }
  return raw !== "0" && raw !== "false";
}

export function saveRadioDuckingEnabled(enabled: boolean): void {
  safeSetItem(STORAGE_KEYS.radioDuckingEnabled, enabled ? "1" : "0");
}

export function loadRadioHudMode(): StoredRadioHudMode {
  const raw = safeGetItem(STORAGE_KEYS.radioHudMode);
  if (raw === "minimized" || raw === "hidden") {
    return raw;
  }
  return "expanded";
}

export function saveRadioHudMode(mode: StoredRadioHudMode): void {
  safeSetItem(STORAGE_KEYS.radioHudMode, mode);
}

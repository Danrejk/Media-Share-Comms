import type {
  ActivePresenceStatus,
  ChatMessage,
  PlaybackPayload,
} from "@media-share/shared";
import { invoke } from "@tauri-apps/api/core";
import { emitTo, listen } from "@tauri-apps/api/event";
import type { UnlistenFn } from "@tauri-apps/api/event";
import { getCurrentWebviewWindow } from "@tauri-apps/api/webviewWindow";
import {
  disable as disableAutostart,
  enable as enableAutostart,
  isEnabled as isAutostartEnabled,
} from "@tauri-apps/plugin-autostart";
import { clampUiScale, loadUiScale, saveUiScale } from "./storage";
import type { AeroTheme } from "./storage";

export interface OverlayPosition {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface UpdateCheckResult {
  available: boolean;
  version?: string;
  notes?: string;
}

export interface UpdaterProgressEvent {
  stage: "downloading" | "installing" | "restarting" | string;
  chunkLength: number;
  downloadedBytes: number;
  contentLength?: number;
}

export type PresenceToastTone = "online" | "offline" | "nudge";

export interface PresenceToastPayload {
  id: string;
  username: string;
  subtitle: string;
  tone?: PresenceToastTone;
}

/**
 * Events emitted from the native system tray menu back to the main React UI
 * for two-way state sync (mute, AFK/DND, check updates, focus window).
 */
export type TrayActionEvent =
  | { type: "toggle_mute" }
  | { type: "set_presence"; status: ActivePresenceStatus }
  | { type: "check_updates" }
  | { type: "focus_main" };

/**
 * Commands sent from the main window / Rust shell to the dedicated non-closable
 * overlay window (`?window=overlay`).
 */
export type OverlayCommandEvent =
  | { type: "prepare"; payload: PlaybackPayload }
  | { type: "start"; payload: PlaybackPayload; clockOffsetMs: number }
  | { type: "stop" }
  | { type: "set_audio"; volume: number; muted: boolean };

export type Unsubscribe = () => void;

/**
 * Frozen contract between `tauri-native-release` (implementation owner) and
 * `client-ui` (consumer) for Wave 2 parallel swarm execution.
 */
export interface NativeBridge {
  isTauriRuntime(): boolean;

  // Autostart
  getAutostartEnabled(): Promise<boolean>;
  setAutostartEnabled(enabled: boolean): Promise<void>;

  // Overlay lifecycle, positioning, aspect sizing, and Main -> Overlay command channel
  showOverlay(payload: PlaybackPayload): Promise<void>;
  hideOverlay(expectedQueueEntryId?: string): Promise<void>;
  getOverlayPosition(): Promise<OverlayPosition | null>;
  saveOverlayPosition(pos: OverlayPosition): Promise<void>;
  resizeOverlayForAspect(width: number, height: number): Promise<void>;
  sendOverlayCommand(command: OverlayCommandEvent): Promise<void>;
  onOverlayCommand(handler: (command: OverlayCommandEvent) => void): Unsubscribe;

  // Dedicated transparent click-through Walkie-Talkie chat overlay
  pushChatOverlayMessage(message: ChatMessage): Promise<void>;
  hideChatOverlay(): Promise<void>;
  onChatOverlayMessage(handler: (message: ChatMessage) => void): Unsubscribe;
  onChatOverlayClear(handler: () => void): Unsubscribe;

  // Dedicated transparent click-through top-right presence toast overlay
  pushPresenceToast(toast: PresenceToastPayload): Promise<void>;
  hidePresenceToastOverlay(): Promise<void>;
  onPresenceToast(handler: (toast: PresenceToastPayload) => void): Unsubscribe;
  onPresenceToastClear(handler: () => void): Unsubscribe;

  // Theme sync between Main, Media Overlay, and Chat Overlay windows
  broadcastTheme(theme: AeroTheme): Promise<void>;
  onThemeChange(handler: (theme: AeroTheme) => void): Unsubscribe;

  // Two-way Tray <-> Main Window sync (AFK/DND, volume/mute, update trigger)
  setPresenceInTray(status: ActivePresenceStatus): Promise<void>;
  setVolumeInTray(volume: number, muted: boolean): Promise<void>;
  onTrayAction(handler: (action: TrayActionEvent) => void): Unsubscribe;

  // Global UI scale (main window + overlays)
  getUiScale(): Promise<number>;
  setUiScale(scale: number): Promise<void>;

  // App metadata & Ed25519 signed auto-updater
  getAppVersion(): Promise<string>;
  checkForUpdates(): Promise<UpdateCheckResult>;
  installAvailableUpdate(): Promise<void>;
  onUpdaterProgress(handler: (progress: UpdaterProgressEvent) => void): Unsubscribe;

  // Quick-send context menu session & OS explorer menu integration
  syncQuickSendSession(session: QuickSendSessionPayload): Promise<void>;
  clearQuickSendSession(): Promise<void>;
  getContextMenuStatus(): Promise<ContextMenuStatus>;
  setContextMenuEnabled(enabled: boolean): Promise<ContextMenuStatus>;
}

const OVERLAY_BROADCAST_CHANNEL = "media-share-comms:overlay-commands";
const CHAT_OVERLAY_BROADCAST_CHANNEL = "media-share-comms:chat-overlay";
const TOAST_OVERLAY_BROADCAST_CHANNEL = "media-share-comms:toast-overlay";
const THEME_BROADCAST_CHANNEL = "media-share-comms:theme";
const OVERLAY_POSITION_STORAGE_KEY = "media-share-comms:overlay-position";
const THEME_STORAGE_KEY = "msc:theme";
const OVERLAY_COMMAND_EVENT = "overlay:command";
const CHAT_OVERLAY_MESSAGE_EVENT = "chat_overlay:message";
const CHAT_OVERLAY_CLEAR_EVENT = "chat_overlay:clear";
const TOAST_OVERLAY_PUSH_EVENT = "toast_overlay:push";
const TOAST_OVERLAY_CLEAR_EVENT = "toast_overlay:clear";
const THEME_CHANGE_EVENT = "ui:theme";
const TRAY_ACTION_EVENT = "tray:action";
const UPDATER_PROGRESS_EVENT = "updater:progress";
const OVERLAY_WINDOW_LABEL = "overlay";
const CHAT_OVERLAY_WINDOW_LABEL = "chat_overlay";
const TOAST_OVERLAY_WINDOW_LABEL = "toast_overlay";
const MAIN_WINDOW_LABEL = "main";

function isTauriEnvironment(): boolean {
  return typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
}

function getCurrentTauriWindowLabel(): string | null {
  try {
    return getCurrentWebviewWindow().label;
  } catch {
    return null;
  }
}

function subscribeTauriEvent<T>(
  eventName: string,
  targetLabel: string,
  handler: (payload: T) => void,
): Unsubscribe {
  let disposed = false;
  let unlisten: UnlistenFn | null = null;

  void listen<T>(
    eventName,
    (event) => {
      if (!disposed) {
        handler(event.payload);
      }
    },
    { target: targetLabel },
  )
    .then((fn) => {
      if (disposed) {
        fn();
      } else {
        unlisten = fn;
      }
    })
    .catch(() => {
      // Ignore subscription failures if the webview tears down before registration completes.
    });

  return () => {
    disposed = true;
    if (unlisten !== null) {
      const release = unlisten;
      unlisten = null;
      release();
    }
  };
}

function parseOverlayPosition(raw: string | null): OverlayPosition | null {
  if (!raw) {
    return null;
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null) {
      return null;
    }
    const candidate = parsed as Partial<Record<keyof OverlayPosition, unknown>>;
    if (
      typeof candidate.x === "number" &&
      Number.isFinite(candidate.x) &&
      typeof candidate.y === "number" &&
      Number.isFinite(candidate.y) &&
      typeof candidate.width === "number" &&
      Number.isFinite(candidate.width) &&
      typeof candidate.height === "number" &&
      Number.isFinite(candidate.height)
    ) {
      return {
        x: Math.round(candidate.x),
        y: Math.round(candidate.y),
        width: Math.max(1, Math.round(candidate.width)),
        height: Math.max(1, Math.round(candidate.height)),
      };
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Tauri v2 native IPC/event bridge with full browser-safe fallbacks when
 * running outside the desktop shell (`vite dev` / Vitest).
 */
export const nativeBridge: NativeBridge = {
  isTauriRuntime() {
    return isTauriEnvironment();
  },

  async getUiScale() {
    if (isTauriEnvironment()) {
      return invoke<number>("get_ui_scale");
    }
    return loadUiScale();
  },

  async setUiScale(scale) {
    const clamped = clampUiScale(scale);
    if (isTauriEnvironment()) {
      await invoke<void>("set_ui_scale", { scale: clamped });
      saveUiScale(clamped);
      return;
    }
    saveUiScale(clamped);
    if (typeof document !== "undefined" && document.documentElement) {
      document.documentElement.style.zoom = String(clamped);
    }
  },

  async getAutostartEnabled() {
    if (!isTauriEnvironment()) {
      return false;
    }
    return isAutostartEnabled();
  },

  async setAutostartEnabled(enabled) {
    if (!isTauriEnvironment()) {
      return;
    }
    if (enabled) {
      await enableAutostart();
    } else {
      await disableAutostart();
    }
  },

  async showOverlay(payload) {
    if (isTauriEnvironment()) {
      await invoke<void>("show_overlay", { payload });
      return;
    }
    await nativeBridge.sendOverlayCommand({ type: "prepare", payload });
  },

  async hideOverlay(expectedQueueEntryId) {
    if (isTauriEnvironment()) {
      await invoke<void>("hide_overlay", {
        expectedQueueEntryId: expectedQueueEntryId ?? null,
      });
      return;
    }
    await nativeBridge.sendOverlayCommand({ type: "stop" });
  },

  async getOverlayPosition() {
    if (isTauriEnvironment()) {
      return invoke<OverlayPosition | null>("get_overlay_position");
    }
    if (typeof localStorage === "undefined") {
      return null;
    }
    try {
      return parseOverlayPosition(localStorage.getItem(OVERLAY_POSITION_STORAGE_KEY));
    } catch {
      return null;
    }
  },

  async saveOverlayPosition(pos) {
    if (isTauriEnvironment()) {
      await invoke<OverlayPosition>("save_overlay_position", { pos });
      return;
    }
    if (typeof localStorage !== "undefined") {
      try {
        localStorage.setItem(OVERLAY_POSITION_STORAGE_KEY, JSON.stringify(pos));
      } catch {
        // Ignore storage quota or restricted browser context errors.
      }
    }
  },

  async resizeOverlayForAspect(width, height) {
    if (!isTauriEnvironment()) {
      return;
    }
    if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
      return;
    }
    await invoke<void>("resize_overlay_for_aspect", {
      width: Math.round(width),
      height: Math.round(height),
    });
  },

  async sendOverlayCommand(command) {
    if (isTauriEnvironment()) {
      await invoke<void>("send_overlay_command", { command });
      return;
    }
    if (typeof BroadcastChannel !== "undefined") {
      const channel = new BroadcastChannel(OVERLAY_BROADCAST_CHANNEL);
      channel.postMessage(command);
      channel.close();
    }
  },

  onOverlayCommand(handler) {
    if (isTauriEnvironment()) {
      return subscribeTauriEvent<OverlayCommandEvent>(
        OVERLAY_COMMAND_EVENT,
        OVERLAY_WINDOW_LABEL,
        handler,
      );
    }
    if (typeof BroadcastChannel === "undefined") {
      return () => {};
    }
    const channel = new BroadcastChannel(OVERLAY_BROADCAST_CHANNEL);
    const listener = (event: MessageEvent<OverlayCommandEvent>) => {
      handler(event.data);
    };
    channel.addEventListener("message", listener);
    return () => {
      channel.removeEventListener("message", listener);
      channel.close();
    };
  },

  async pushChatOverlayMessage(message) {
    if (isTauriEnvironment()) {
      await invoke<void>("push_chat_overlay_message", { payload: message });
      return;
    }
    if (typeof BroadcastChannel !== "undefined") {
      const channel = new BroadcastChannel(CHAT_OVERLAY_BROADCAST_CHANNEL);
      channel.postMessage({ type: "message", message });
      channel.close();
    }
  },

  async hideChatOverlay() {
    if (isTauriEnvironment()) {
      await invoke<void>("hide_chat_overlay");
      return;
    }
    if (typeof BroadcastChannel !== "undefined") {
      const channel = new BroadcastChannel(CHAT_OVERLAY_BROADCAST_CHANNEL);
      channel.postMessage({ type: "clear" });
      channel.close();
    }
  },

  onChatOverlayMessage(handler) {
    if (isTauriEnvironment()) {
      return subscribeTauriEvent<ChatMessage>(
        CHAT_OVERLAY_MESSAGE_EVENT,
        CHAT_OVERLAY_WINDOW_LABEL,
        handler,
      );
    }
    if (typeof BroadcastChannel === "undefined") {
      return () => {};
    }
    const channel = new BroadcastChannel(CHAT_OVERLAY_BROADCAST_CHANNEL);
    const listener = (event: MessageEvent<unknown>) => {
      const data = event.data as { type?: unknown; message?: ChatMessage } | null;
      if (data?.type === "message" && data.message) {
        handler(data.message);
      }
    };
    channel.addEventListener("message", listener);
    return () => {
      channel.removeEventListener("message", listener);
      channel.close();
    };
  },

  onChatOverlayClear(handler) {
    if (isTauriEnvironment()) {
      return subscribeTauriEvent<unknown>(
        CHAT_OVERLAY_CLEAR_EVENT,
        CHAT_OVERLAY_WINDOW_LABEL,
        () => {
          handler();
        },
      );
    }
    if (typeof BroadcastChannel === "undefined") {
      return () => {};
    }
    const channel = new BroadcastChannel(CHAT_OVERLAY_BROADCAST_CHANNEL);
    const listener = (event: MessageEvent<unknown>) => {
      const data = event.data as { type?: unknown } | null;
      if (data?.type === "clear") {
        handler();
      }
    };
    channel.addEventListener("message", listener);
    return () => {
      channel.removeEventListener("message", listener);
      channel.close();
    };
  },

  async pushPresenceToast(toast) {
    if (isTauriEnvironment()) {
      await invoke<void>("push_toast_overlay", { payload: toast });
      return;
    }
    if (typeof BroadcastChannel !== "undefined") {
      const channel = new BroadcastChannel(TOAST_OVERLAY_BROADCAST_CHANNEL);
      channel.postMessage({ type: "push", toast });
      channel.close();
    }
  },

  async hidePresenceToastOverlay() {
    if (isTauriEnvironment()) {
      await invoke<void>("hide_toast_overlay");
      return;
    }
    if (typeof BroadcastChannel !== "undefined") {
      const channel = new BroadcastChannel(TOAST_OVERLAY_BROADCAST_CHANNEL);
      channel.postMessage({ type: "clear" });
      channel.close();
    }
  },

  onPresenceToast(handler) {
    if (isTauriEnvironment()) {
      return subscribeTauriEvent<PresenceToastPayload>(
        TOAST_OVERLAY_PUSH_EVENT,
        TOAST_OVERLAY_WINDOW_LABEL,
        handler,
      );
    }
    if (typeof BroadcastChannel === "undefined") {
      return () => {};
    }
    const channel = new BroadcastChannel(TOAST_OVERLAY_BROADCAST_CHANNEL);
    const listener = (event: MessageEvent<unknown>) => {
      const data = event.data as { type?: unknown; toast?: PresenceToastPayload } | null;
      if (data?.type === "push" && data.toast) {
        handler(data.toast);
      }
    };
    channel.addEventListener("message", listener);
    return () => {
      channel.removeEventListener("message", listener);
      channel.close();
    };
  },

  onPresenceToastClear(handler) {
    if (isTauriEnvironment()) {
      return subscribeTauriEvent<unknown>(
        TOAST_OVERLAY_CLEAR_EVENT,
        TOAST_OVERLAY_WINDOW_LABEL,
        () => {
          handler();
        },
      );
    }
    if (typeof BroadcastChannel === "undefined") {
      return () => {};
    }
    const channel = new BroadcastChannel(TOAST_OVERLAY_BROADCAST_CHANNEL);
    const listener = (event: MessageEvent<unknown>) => {
      const data = event.data as { type?: unknown } | null;
      if (data?.type === "clear") {
        handler();
      }
    };
    channel.addEventListener("message", listener);
    return () => {
      channel.removeEventListener("message", listener);
      channel.close();
    };
  },

  async broadcastTheme(theme) {
    if (isTauriEnvironment()) {
      try {
        await emitTo(OVERLAY_WINDOW_LABEL, THEME_CHANGE_EVENT, { theme });
      } catch {
        // Ignore if overlay webview is not yet listening.
      }
      try {
        await emitTo(CHAT_OVERLAY_WINDOW_LABEL, THEME_CHANGE_EVENT, { theme });
      } catch {
        // Ignore if chat_overlay webview is not yet listening.
      }
      try {
        await emitTo(TOAST_OVERLAY_WINDOW_LABEL, THEME_CHANGE_EVENT, { theme });
      } catch {
        // Ignore if toast_overlay webview is not yet listening.
      }
    }
    if (typeof BroadcastChannel !== "undefined") {
      const channel = new BroadcastChannel(THEME_BROADCAST_CHANNEL);
      channel.postMessage(theme);
      channel.close();
    }
  },

  onThemeChange(handler) {
    const cleanups: Unsubscribe[] = [];

    if (isTauriEnvironment()) {
      const currentLabel = getCurrentTauriWindowLabel();
      const targetLabels =
        currentLabel !== null
          ? [currentLabel]
          : [
            OVERLAY_WINDOW_LABEL,
            CHAT_OVERLAY_WINDOW_LABEL,
            TOAST_OVERLAY_WINDOW_LABEL,
          ];

      for (const targetLabel of targetLabels) {
        cleanups.push(
          subscribeTauriEvent<{ theme?: unknown }>(
            THEME_CHANGE_EVENT,
            targetLabel,
            (payload) => {
              if (payload?.theme === "dark" || payload?.theme === "vista") {
                handler(payload.theme);
              }
            },
          ),
        );
      }
    }

    if (typeof BroadcastChannel !== "undefined") {
      const channel = new BroadcastChannel(THEME_BROADCAST_CHANNEL);
      const listener = (event: MessageEvent<unknown>) => {
        if (event.data === "dark" || event.data === "vista") {
          handler(event.data);
        }
      };
      channel.addEventListener("message", listener);
      cleanups.push(() => {
        channel.removeEventListener("message", listener);
        channel.close();
      });
    }

    if (typeof window !== "undefined") {
      const storageListener = (event: StorageEvent) => {
        if (event.key === THEME_STORAGE_KEY) {
          handler(event.newValue === "dark" ? "dark" : "vista");
        }
      };
      window.addEventListener("storage", storageListener);
      cleanups.push(() => {
        window.removeEventListener("storage", storageListener);
      });
    }

    return () => {
      for (const cleanup of cleanups) {
        cleanup();
      }
    };
  },

  async setPresenceInTray(status) {
    if (!isTauriEnvironment()) {
      return;
    }
    await invoke<void>("set_presence_in_tray", { status });
  },

  async setVolumeInTray(volume, muted) {
    if (!isTauriEnvironment()) {
      return;
    }
    await invoke<void>("set_volume_in_tray", { volume, muted });
  },

  onTrayAction(handler) {
    if (!isTauriEnvironment()) {
      return () => {};
    }
    return subscribeTauriEvent<TrayActionEvent>(
      TRAY_ACTION_EVENT,
      MAIN_WINDOW_LABEL,
      handler,
    );
  },

  async getAppVersion() {
    if (!isTauriEnvironment()) {
      return "0.1.0";
    }
    return invoke<string>("get_app_version");
  },

  async checkForUpdates() {
    if (!isTauriEnvironment()) {
      return { available: false };
    }
    return invoke<UpdateCheckResult>("check_update");
  },

  async installAvailableUpdate() {
    if (!isTauriEnvironment()) {
      return;
    }
    await invoke<void>("install_update");
  },

  onUpdaterProgress(handler) {
    if (!isTauriEnvironment()) {
      return () => {};
    }
    return subscribeTauriEvent<UpdaterProgressEvent>(
      UPDATER_PROGRESS_EVENT,
      MAIN_WINDOW_LABEL,
      handler,
    );
  },

  async syncQuickSendSession(session) {
    if (!isTauriEnvironment()) {
      return;
    }
    await invoke<void>("sync_quick_send_session", { session });
  },

  async clearQuickSendSession() {
    if (!isTauriEnvironment()) {
      return;
    }
    await invoke<void>("clear_quick_send_session");
  },

  async getContextMenuStatus() {
    if (!isTauriEnvironment()) {
      return { supported: false, enabled: false, targets: [] };
    }
    return invoke<ContextMenuStatus>("get_context_menu_status");
  },

  async setContextMenuEnabled(enabled) {
    if (!isTauriEnvironment()) {
      return { supported: false, enabled: false, targets: [] };
    }
    return invoke<ContextMenuStatus>("set_context_menu_enabled", { enabled });
  },
};

export interface QuickSendSessionPayload {
  serverUrl: string;
  token: string;
  roomId: string;
  roomName?: string;
}

export interface ContextMenuStatus {
  supported: boolean;
  enabled: boolean;
  targets: string[];
}

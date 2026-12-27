import type {
  ActivePresenceStatus,
  ChatMessage,
  PlaybackPayload,
  RadioStation,
  VoteSkipState,
  WsServerRoomInvite,
} from "@media-share/shared";
import { convertFileSrc, invoke } from "@tauri-apps/api/core";
import { emitTo, listen } from "@tauri-apps/api/event";
import type { UnlistenFn } from "@tauri-apps/api/event";
import { getCurrentWebviewWindow } from "@tauri-apps/api/webviewWindow";
import {
  disable as disableAutostart,
  enable as enableAutostart,
  isEnabled as isAutostartEnabled,
} from "@tauri-apps/plugin-autostart";
import { CLIENT_VERSION } from "../utils/mediaLimits";
import { androidBridge, subscribeAndroidEvent } from "./androidBridge";
import type {
  AndroidRadioActionEvent,
  AndroidRadioMode,
  AndroidRadioServiceState,
  HapticStyle,
  IncomingAndroidShare,
  MobileNotificationPayload,
} from "./androidBridge";
import { isAndroidRuntime } from "./platform";
import {
  clampAndroidHudScale,
  clampUiScale,
  loadUiScale,
  saveAndroidHudScale,
  saveUiScale,
} from "./storage";

export type {
  AndroidRadioActionEvent,
  AndroidRadioMode,
  AndroidRadioServiceState,
  HapticStyle,
  IncomingAndroidShare,
  MobileNotificationPayload,
};

export interface ChannelInviteActionEvent {
  invite: WsServerRoomInvite;
  action: "join" | "decline";
}

export interface OverlayPosition {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface SubscribeOverlayTrigger {
  id: number;
}

export interface OverlayWindowInitState {
  windowLabel: string;
  isPrimary: boolean;
  preparePayload: PlaybackPayload | null;
  startPayload: PlaybackPayload | null;
  clockOffsetMs: number | null;
  volume: number | null;
  muted: boolean | null;
  videoVolume: number | null;
  mutedClipIds: string[] | null;
  tone: number | null;
}

export interface UpdateCheckResult {
  available: boolean;
  version?: string;
  notes?: string;
  channel?: "tauri" | "play_store" | "none";
  message?: string;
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
  | { type: "replay_last" }
  | { type: "check_updates" }
  | { type: "focus_main" }
  | { type: "request_quit" }
  | { type: "toggle_radio_hud" }
  | { type: "toggle_radio_mute" };

export type RadioHudMode = "expanded" | "minimized" | "hidden";

export interface RadioOverlayChannelInfo {
  roomId: string;
  roomName: string;
  stationName: string;
  trackTitle: string | null;
  status: string;
  muted: boolean;
}

export interface RadioOverlayStatePayload {
  channels: RadioOverlayChannelInfo[];
  volume: number;
  muted: boolean;
  duckingEnabled: boolean;
  mode: "expanded" | "minimized";
}

export type RadioOverlayActionEvent =
  | { type: "set_volume"; volume: number }
  | { type: "toggle_mute" }
  | { type: "toggle_channel_mute"; roomId: string }
  | { type: "set_mode"; mode: "expanded" | "minimized" }
  | { type: "dismiss" }
  | { type: "toggle_ducking" };

export interface RadioMapStatePayload {
  serverBaseUrl: string;
  token: string;
  selectedStationUrl: string | null;
  previewUrl: string | null;
  previewStatus: string;
  initialCountryCode?: string | null;
  initialTag?: string | null;
  chassisTopOffsetLogical?: number;
  dockSide?: "right" | "left";
  mode?: "picker" | "live-channel";
}

export type RadioMapActionEvent =
  | { type: "select"; station: RadioStation }
  | { type: "preview"; streamUrl: string }
  | { type: "stop_preview" }
  | { type: "close" };

/**
 * Commands sent from the main window / Rust shell to the dedicated non-closable
 * overlay window (`?window=overlay`).
 */
export type OverlayCommandEvent =
  | { type: "prepare"; payload: PlaybackPayload }
  | { type: "start"; payload: PlaybackPayload; clockOffsetMs: number }
  | { type: "stop" }
  | {
      type: "set_audio";
      volume: number;
      muted: boolean;
      videoVolume?: number;
      mutedClipIds?: string[];
      tone?: number;
      personalMaxVideoDurationSec?: number | null;
    }
  | { type: "vote_skip_state"; voteSkip: VoteSkipState | null }
  | { type: "live_chunk"; streamId: string; seq: number; data: string }
  | { type: "live_stop"; streamId: string };

export interface ChatOverlayHitRect {
  x: number;
  y: number;
  width: number;
  height: number;
  viewportWidth?: number;
  viewportHeight?: number;
}

export type LiveVoiceOverlayEvent =
  | {
      action: "start";
      streamId: string;
      senderUsername: string;
      senderAvatarClosedUrl?: string | null;
      senderAvatarOpenUrl?: string | null;
      startedAtMs: number;
      micLevel?: number;
    }
  | {
      action: "level";
      streamId: string;
      micLevel: number;
    }
  | {
      action: "stop";
      streamId: string;
    };

export type Unsubscribe = () => void;

export type NativeFileDragDropEvent =
  | { type: "enter"; paths: string[] }
  | { type: "over" }
  | { type: "drop"; paths: string[] }
  | { type: "leave" };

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
  onNativeFileDrop(handler: (event: NativeFileDragDropEvent) => void): Unsubscribe;
  readDroppedFile(path: string): Promise<File>;
  isLayerShellActive(): Promise<boolean>;
  moveOverlayWindowBy(deltaX: number, deltaY: number): Promise<void>;
  sendOverlayCommand(command: OverlayCommandEvent): Promise<void>;
  getOverlayWindowState(): Promise<OverlayWindowInitState | null>;
  onOverlayCommand(
    handler: (command: OverlayCommandEvent) => void,
    onReady?: () => void,
  ): Unsubscribe;
  notifyOverlayPresented(queueEntryId: string): Promise<void>;
  onOverlayPresented(handler: (queueEntryId: string) => void): Unsubscribe;
  notifyClipMuteToggle(mediaId: string): Promise<void>;
  onClipMuteToggle(handler: (mediaId: string) => void): Unsubscribe;
  setMainWindowTopZoneHeight(deltaLogicalPx: number, targetTopZonePx: number): Promise<void>;
  setOverlayMiniMode(enabled: boolean, width?: number, height?: number): Promise<void>;
  setOverlayExtraHeight(extraLogicalPx: number): Promise<void>;
  notifyOverlayVoteSkip(queueEntryId: string): Promise<void>;
  onOverlayVoteSkip(cb: (queueEntryId: string) => void): () => void;

  // Dedicated transparent always-on-top subscribe effect window
  pushSubscribeOverlay(payload: SubscribeOverlayTrigger): Promise<void>;
  hideSubscribeOverlay(): Promise<void>;
  getSubscribeOverlayTrigger(): Promise<SubscribeOverlayTrigger | null>;
  onSubscribeOverlayTrigger(
    handler: (payload: SubscribeOverlayTrigger) => void,
    onReady?: () => void,
  ): Unsubscribe;
  onSubscribeOverlayClear(handler: () => void): Unsubscribe;

  // Dedicated transparent click-through Walkie-Talkie chat overlay
  pushChatOverlayMessage(message: ChatMessage): Promise<void>;
  hideChatOverlay(): Promise<void>;
  setChatOverlayHitRects(rects: ChatOverlayHitRect[]): Promise<void>;
  dismissChatOverlayMessage(messageId: string): Promise<void>;
  getChatOverlayMessages(): Promise<ChatMessage[]>;
  onChatOverlayMessage(
    handler: (message: ChatMessage) => void,
    onReady?: () => void,
  ): Unsubscribe;
  onChatOverlayClear(handler: () => void): Unsubscribe;
  onChatOverlayDismissed(handler: (messageId: string) => void): Unsubscribe;
  pushChatOverlayLiveVoice(event: LiveVoiceOverlayEvent): Promise<void>;
  getChatOverlayLiveVoices(): Promise<LiveVoiceOverlayEvent[]>;
  onChatOverlayLiveVoice(
    handler: (event: LiveVoiceOverlayEvent) => void,
    onReady?: () => void,
  ): Unsubscribe;

  // Dedicated transparent click-through top-right presence toast overlay
  pushPresenceToast(toast: PresenceToastPayload): Promise<void>;
  hidePresenceToastOverlay(): Promise<void>;
  getToastOverlayItems(): Promise<PresenceToastPayload[]>;
  onPresenceToast(
    handler: (toast: PresenceToastPayload) => void,
    onReady?: () => void,
  ): Unsubscribe;
  onPresenceToastClear(handler: () => void): Unsubscribe;

  // Dedicated transparent centered channel invite hologram overlay
  pushChannelInviteOverlay(invite: WsServerRoomInvite): Promise<void>;
  hideChannelInviteOverlay(): Promise<void>;
  postChannelInviteNotification(invite: WsServerRoomInvite): Promise<void>;
  getChannelInviteOverlayItems(): Promise<WsServerRoomInvite[]>;
  respondChannelInviteOverlay(
    invite: WsServerRoomInvite,
    action: "join" | "decline",
  ): Promise<void>;
  startChannelInviteOverlayDrag(): Promise<void>;
  updateChannelInviteOverlayDrag(): Promise<void>;
  endChannelInviteOverlayDrag(): Promise<void>;
  onChannelInviteOverlayPush(
    handler: (invite: WsServerRoomInvite) => void,
    onReady?: () => void,
  ): Unsubscribe;
  onChannelInviteOverlayClear(handler: () => void): Unsubscribe;
  onChannelInviteOverlayAction(
    handler: (event: ChannelInviteActionEvent) => void,
  ): Unsubscribe;

  // Dedicated semi-transparent Desktop Radio HUD overlay
  syncRadioOverlay(payload: RadioOverlayStatePayload): Promise<void>;
  hideRadioOverlay(): Promise<void>;
  getRadioOverlayState(): Promise<RadioOverlayStatePayload | null>;
  onRadioOverlayState(
    handler: (payload: RadioOverlayStatePayload) => void,
    onReady?: () => void,
  ): Unsubscribe;
  emitRadioOverlayAction(action: RadioOverlayActionEvent): Promise<void>;
  onRadioOverlayAction(
    handler: (action: RadioOverlayActionEvent) => void,
  ): Unsubscribe;
  startRadioOverlayDrag(): Promise<void>;
  updateRadioOverlayDrag(): Promise<void>;
  endRadioOverlayDrag(): Promise<void>;
  moveRadioOverlayBy(deltaX: number, deltaY: number): Promise<void>;
  setRadioStateInTray(
    active: boolean,
    hudVisible: boolean,
    muted: boolean,
  ): Promise<void>;

  // Dedicated docked Hologram Radio Map overlay
  openRadioMapOverlay(payload: RadioMapStatePayload): Promise<void>;
  syncRadioMapOverlay(payload: RadioMapStatePayload): Promise<void>;
  closeRadioMapOverlay(): Promise<void>;
  getRadioMapOverlayState(): Promise<RadioMapStatePayload | null>;
  onRadioMapState(
    handler: (payload: RadioMapStatePayload) => void,
    onReady?: () => void,
  ): Unsubscribe;
  emitRadioMapAction(action: RadioMapActionEvent): Promise<void>;
  onRadioMapAction(handler: (action: RadioMapActionEvent) => void): Unsubscribe;
  isDockedRadioMapSupported(): Promise<boolean>;

  // Two-way Tray <-> Main Window sync (AFK/DND, volume/mute, update trigger)
  setPresenceInTray(status: ActivePresenceStatus): Promise<void>;
  setVolumeInTray(volume: number, muted: boolean): Promise<void>;
  onTrayAction(handler: (action: TrayActionEvent) => void): Unsubscribe;
  confirmQuit(): Promise<void>;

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

  // Android mobile runtime (Capacitor 7 + RadioForegroundService + Share Sheet)
  isAndroidRuntime(): boolean;
  getAndroidOverlayPermission(): Promise<boolean>;
  requestAndroidOverlayPermission(): Promise<void>;
  requestAndroidRuntimePermissions(): Promise<void>;
  openAndroidBatterySettings(): Promise<void>;
  setAndroidRadioServiceState(state: AndroidRadioServiceState): Promise<void>;
  stopAndroidRadioService(): Promise<void>;
  postMobileNotification(payload: MobileNotificationPayload): Promise<void>;
  onAndroidRadioAction(handler: (event: AndroidRadioActionEvent) => void): Unsubscribe;
  onIncomingAndroidShare(handler: (share: IncomingAndroidShare) => void): Unsubscribe;
  onAndroidPreviewRequest(handler: (payload: PlaybackPayload) => void): Unsubscribe;
  setAndroidHudScale(scale: number): Promise<void>;
  onAndroidHudScaleChange(handler: (scale: number) => void): Unsubscribe;
  triggerHaptic(style: HapticStyle): Promise<void>;
}

const OVERLAY_BROADCAST_CHANNEL = "media-share-comms:overlay-commands";
const CHAT_OVERLAY_BROADCAST_CHANNEL = "media-share-comms:chat-overlay";
const TOAST_OVERLAY_BROADCAST_CHANNEL = "media-share-comms:toast-overlay";
const RADIO_OVERLAY_BROADCAST_CHANNEL = "media-share-comms:radio-overlay";
const OVERLAY_POSITION_STORAGE_KEY = "media-share-comms:overlay-position";
const OVERLAY_COMMAND_EVENT = "overlay:command";
const OVERLAY_PRESENTED_EVENT = "overlay:presented";
const OVERLAY_PRESENTED_BROADCAST_CHANNEL = "media-share-comms:overlay-presented";
const OVERLAY_CLIP_MUTE_EVENT = "overlay:clip_mute_toggle";
const OVERLAY_CLIP_MUTE_BROADCAST_CHANNEL = "media-share-comms:overlay-clip-mute";
const OVERLAY_VOTE_SKIP_EVENT = "overlay:vote_skip";
const OVERLAY_VOTE_SKIP_BROADCAST_CHANNEL = "media-share-comms:overlay-vote-skip";
const CHAT_OVERLAY_MESSAGE_EVENT = "chat_overlay:message";
const CHAT_OVERLAY_CLEAR_EVENT = "chat_overlay:clear";
const CHAT_OVERLAY_LIVE_VOICE_EVENT = "chat_overlay:live_voice";
const TOAST_OVERLAY_PUSH_EVENT = "toast_overlay:push";
const TOAST_OVERLAY_CLEAR_EVENT = "toast_overlay:clear";
const INVITE_OVERLAY_PUSH_EVENT = "invite_overlay:push";
const INVITE_OVERLAY_CLEAR_EVENT = "invite_overlay:clear";
const INVITE_OVERLAY_ACTION_EVENT = "invite_overlay:action";
const RADIO_OVERLAY_STATE_EVENT = "radio_overlay:state";
const RADIO_OVERLAY_ACTION_EVENT = "radio_overlay:action";
const RADIO_MAP_STATE_EVENT = "radio_map:state";
const RADIO_MAP_ACTION_EVENT = "radio_map:action";
const SUBSCRIBE_OVERLAY_WINDOW_LABEL = "subscribe_overlay";
const RADIO_MAP_WINDOW_LABEL = "radio_map";
const SUBSCRIBE_OVERLAY_TRIGGER_EVENT = "subscribe_overlay:trigger";
const SUBSCRIBE_OVERLAY_CLEAR_EVENT = "subscribe_overlay:clear";
const SUBSCRIBE_OVERLAY_BROADCAST_CHANNEL = "media-share-comms:subscribe-overlay";
const TRAY_ACTION_EVENT = "tray:action";
const UPDATER_PROGRESS_EVENT = "updater:progress";
const OVERLAY_WINDOW_LABEL = "overlay";
const CHAT_OVERLAY_WINDOW_LABEL = "chat_overlay";
const TOAST_OVERLAY_WINDOW_LABEL = "toast_overlay";
const INVITE_OVERLAY_WINDOW_LABEL = "invite_overlay";
const RADIO_OVERLAY_WINDOW_LABEL = "radio_overlay";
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
  onReady?: () => void,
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
        onReady?.();
      }
    })
    .catch((err) => {
      if (!disposed) {
        console.error(
          `[nativeBridge] Failed to listen to '${eventName}' on '${targetLabel}':`,
          err,
        );
      }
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
    if (isAndroidRuntime()) {
      // Android main transceiver never scales with desktop uiScale; overlays use androidHudScale.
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
    if (isAndroidRuntime()) {
      await androidBridge.showOverlay(payload);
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
    if (isAndroidRuntime()) {
      await androidBridge.hideOverlay(expectedQueueEntryId);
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
    if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
      return;
    }
    if (isTauriEnvironment()) {
      await invoke<void>("resize_overlay_for_aspect", {
        width: Math.round(width),
        height: Math.round(height),
      });
      return;
    }
    if (isAndroidRuntime()) {
      await androidBridge.resizeOverlay(Math.round(width), Math.round(height));
    }
  },

  onNativeFileDrop(handler) {
    if (!isTauriEnvironment()) {
      return () => {};
    }
    let disposed = false;
    let unlisten: UnlistenFn | null = null;
    const subscribe = async () => {
      try {
        const fn = await getCurrentWebviewWindow().onDragDropEvent((event) => {
          if (disposed) {
            return;
          }
          const payload = event.payload;
          if (payload.type === "enter") {
            handler({ type: "enter", paths: payload.paths });
          } else if (payload.type === "drop") {
            handler({ type: "drop", paths: payload.paths });
          } else if (payload.type === "over") {
            handler({ type: "over" });
          } else if (payload.type === "leave") {
            handler({ type: "leave" });
          }
        });
        if (disposed) {
          fn();
        } else {
          unlisten = fn;
        }
      } catch (err) {
        if (!disposed) {
          console.error("[nativeBridge] Failed to listen for native drag/drop:", err);
        }
      }
    };
    void subscribe();
    return () => {
      disposed = true;
      if (unlisten !== null) {
        const release = unlisten;
        unlisten = null;
        release();
      }
    };
  },

  async readDroppedFile(path) {
    if (!isTauriEnvironment()) {
      throw new Error("Odczyt upuszczonych plików wymaga aplikacji desktopowej.");
    }
    const normalized = path.trim();
    if (!normalized) {
      throw new Error("Nieprawidłowa ścieżka upuszczonego pliku.");
    }
    const name = normalized.split(/[\\/]/).filter(Boolean).pop() || "plik";
    let response: Response;
    try {
      response = await fetch(convertFileSrc(normalized));
    } catch {
      throw new Error("Nie udało się odczytać upuszczonego pliku.");
    }
    if (!response.ok) {
      throw new Error(
        response.status === 403 || response.status === 404
          ? "Nie udało się odczytać upuszczonego pliku (brak dostępu lub to folder)."
          : `Nie udało się odczytać upuszczonego pliku (HTTP ${response.status}).`,
      );
    }
    const blob = await response.blob();
    const headerType = response.headers
      .get("content-type")
      ?.split(";")[0]
      ?.trim();
    return new File([blob], name, {
      type: headerType || blob.type || "application/octet-stream",
      lastModified: Date.now(),
    });
  },

  async isLayerShellActive() {
    if (!isTauriEnvironment()) {
      return false;
    }
    try {
      return await invoke<boolean>("is_layer_shell_active");
    } catch {
      return false;
    }
  },

  async moveOverlayWindowBy(deltaX, deltaY) {
    if (!Number.isFinite(deltaX) || !Number.isFinite(deltaY)) {
      return;
    }
    if (isTauriEnvironment()) {
      try {
        await invoke<void>("move_overlay_window_by", { deltaX, deltaY });
      } catch {
        // Ignore transient drag errors if the overlay window is closing.
      }
      return;
    }
    if (isAndroidRuntime()) {
      await androidBridge.moveOverlayBy(deltaX, deltaY);
    }
  },

  async sendOverlayCommand(command) {
    if (isTauriEnvironment()) {
      await invoke<void>("send_overlay_command", { command });
      return;
    }
    if (isAndroidRuntime()) {
      await androidBridge.sendOverlayCommand(command);
      return;
    }
    if (typeof BroadcastChannel !== "undefined") {
      const channel = new BroadcastChannel(OVERLAY_BROADCAST_CHANNEL);
      channel.postMessage(command);
      channel.close();
    }
  },

  async getOverlayWindowState() {
    if (!isTauriEnvironment()) {
      return null;
    }
    return invoke<OverlayWindowInitState>("get_overlay_window_state");
  },

  onOverlayCommand(handler, onReady) {
    if (isTauriEnvironment()) {
      const targetLabel = getCurrentTauriWindowLabel() ?? OVERLAY_WINDOW_LABEL;
      return subscribeTauriEvent<OverlayCommandEvent>(
        OVERLAY_COMMAND_EVENT,
        targetLabel,
        handler,
        onReady,
      );
    }
    if (isAndroidRuntime()) {
      return subscribeAndroidEvent<OverlayCommandEvent>(
        OVERLAY_COMMAND_EVENT,
        handler,
        onReady,
      );
    }
    if (typeof BroadcastChannel === "undefined") {
      onReady?.();
      return () => {};
    }
    const channel = new BroadcastChannel(OVERLAY_BROADCAST_CHANNEL);
    const listener = (event: MessageEvent<OverlayCommandEvent>) => {
      handler(event.data);
    };
    channel.addEventListener("message", listener);
    onReady?.();
    return () => {
      channel.removeEventListener("message", listener);
      channel.close();
    };
  },

  async notifyOverlayPresented(queueEntryId) {
    if (isTauriEnvironment()) {
      try {
        await emitTo(MAIN_WINDOW_LABEL, OVERLAY_PRESENTED_EVENT, { queueEntryId });
      } catch {
        // Ignore if main webview is tearing down.
      }
      return;
    }
    if (isAndroidRuntime()) {
      await androidBridge.notifyOverlayPresented(queueEntryId);
      return;
    }
    if (typeof BroadcastChannel !== "undefined") {
      const channel = new BroadcastChannel(OVERLAY_PRESENTED_BROADCAST_CHANNEL);
      channel.postMessage({ queueEntryId });
      channel.close();
    }
  },

  onOverlayPresented(handler) {
    if (isTauriEnvironment()) {
      return subscribeTauriEvent<{ queueEntryId?: unknown }>(
        OVERLAY_PRESENTED_EVENT,
        MAIN_WINDOW_LABEL,
        (payload) => {
          if (typeof payload?.queueEntryId === "string" && payload.queueEntryId.length > 0) {
            handler(payload.queueEntryId);
          }
        },
      );
    }
    if (isAndroidRuntime()) {
      return subscribeAndroidEvent<{ queueEntryId?: unknown }>(
        OVERLAY_PRESENTED_EVENT,
        (payload) => {
          if (typeof payload?.queueEntryId === "string" && payload.queueEntryId.length > 0) {
            handler(payload.queueEntryId);
          }
        },
      );
    }
    if (typeof BroadcastChannel === "undefined") {
      return () => {};
    }
    const channel = new BroadcastChannel(OVERLAY_PRESENTED_BROADCAST_CHANNEL);
    const listener = (event: MessageEvent<{ queueEntryId?: unknown }>) => {
      if (typeof event.data?.queueEntryId === "string" && event.data.queueEntryId.length > 0) {
        handler(event.data.queueEntryId);
      }
    };
    channel.addEventListener("message", listener);
    return () => {
      channel.removeEventListener("message", listener);
      channel.close();
    };
  },

  async notifyClipMuteToggle(mediaId) {
    if (typeof mediaId !== "string" || mediaId.length === 0) {
      return;
    }
    if (isTauriEnvironment()) {
      try {
        await emitTo(MAIN_WINDOW_LABEL, OVERLAY_CLIP_MUTE_EVENT, { mediaId });
      } catch {
        // Ignore if main webview is tearing down.
      }
      return;
    }
    if (isAndroidRuntime()) {
      await androidBridge.notifyClipMuteToggle(mediaId);
      return;
    }
    if (typeof BroadcastChannel !== "undefined") {
      const channel = new BroadcastChannel(OVERLAY_CLIP_MUTE_BROADCAST_CHANNEL);
      channel.postMessage({ mediaId });
      channel.close();
    }
  },

  onClipMuteToggle(handler) {
    if (isTauriEnvironment()) {
      return subscribeTauriEvent<{ mediaId?: unknown }>(
        OVERLAY_CLIP_MUTE_EVENT,
        MAIN_WINDOW_LABEL,
        (payload) => {
          if (typeof payload?.mediaId === "string" && payload.mediaId.length > 0) {
            handler(payload.mediaId);
          }
        },
      );
    }
    if (isAndroidRuntime()) {
      return subscribeAndroidEvent<{ mediaId?: unknown }>(
        OVERLAY_CLIP_MUTE_EVENT,
        (payload) => {
          if (typeof payload?.mediaId === "string" && payload.mediaId.length > 0) {
            handler(payload.mediaId);
          }
        },
      );
    }
    if (typeof BroadcastChannel === "undefined") {
      return () => {};
    }
    const channel = new BroadcastChannel(OVERLAY_CLIP_MUTE_BROADCAST_CHANNEL);
    const listener = (event: MessageEvent<{ mediaId?: unknown }>) => {
      if (typeof event.data?.mediaId === "string" && event.data.mediaId.length > 0) {
        handler(event.data.mediaId);
      }
    };
    channel.addEventListener("message", listener);
    return () => {
      channel.removeEventListener("message", listener);
      channel.close();
    };
  },

  async pushSubscribeOverlay(payload) {
    if (isTauriEnvironment()) {
      await invoke<void>("push_subscribe_overlay", { payload });
      return;
    }
    if (isAndroidRuntime()) {
      await androidBridge.pushSubscribeOverlay(payload);
      return;
    }
    if (typeof BroadcastChannel !== "undefined") {
      const channel = new BroadcastChannel(SUBSCRIBE_OVERLAY_BROADCAST_CHANNEL);
      channel.postMessage({ type: "trigger", payload });
      channel.close();
    }
  },

  async hideSubscribeOverlay() {
    if (isTauriEnvironment()) {
      try {
        await invoke<void>("hide_subscribe_overlay");
      } catch {
        // Ignore if subscribe overlay is already closing or unavailable.
      }
      return;
    }
    if (isAndroidRuntime()) {
      await androidBridge.hideSubscribeOverlay();
      return;
    }
    if (typeof BroadcastChannel !== "undefined") {
      const channel = new BroadcastChannel(SUBSCRIBE_OVERLAY_BROADCAST_CHANNEL);
      channel.postMessage({ type: "clear" });
      channel.close();
    }
  },

  async getSubscribeOverlayTrigger() {
    if (!isTauriEnvironment()) {
      return null;
    }
    try {
      const trigger = await invoke<SubscribeOverlayTrigger | null>(
        "get_subscribe_overlay_trigger",
      );
      return trigger && typeof trigger.id === "number" ? trigger : null;
    } catch {
      return null;
    }
  },

  onSubscribeOverlayTrigger(handler, onReady) {
    if (isTauriEnvironment()) {
      const targetLabel =
        getCurrentTauriWindowLabel() ?? SUBSCRIBE_OVERLAY_WINDOW_LABEL;
      return subscribeTauriEvent<SubscribeOverlayTrigger>(
        SUBSCRIBE_OVERLAY_TRIGGER_EVENT,
        targetLabel,
        (payload) => {
          if (payload && typeof payload.id === "number") {
            handler(payload);
          }
        },
        onReady,
      );
    }
    if (isAndroidRuntime()) {
      return subscribeAndroidEvent<SubscribeOverlayTrigger>(
        SUBSCRIBE_OVERLAY_TRIGGER_EVENT,
        (payload) => {
          if (payload && typeof payload.id === "number") {
            handler(payload);
          }
        },
        onReady,
      );
    }
    if (typeof BroadcastChannel === "undefined") {
      onReady?.();
      return () => {};
    }
    const channel = new BroadcastChannel(SUBSCRIBE_OVERLAY_BROADCAST_CHANNEL);
    const listener = (event: MessageEvent<unknown>) => {
      const data = event.data as
        | { type?: unknown; payload?: SubscribeOverlayTrigger }
        | null;
      if (data?.type === "trigger" && data.payload && typeof data.payload.id === "number") {
        handler(data.payload);
      }
    };
    channel.addEventListener("message", listener);
    onReady?.();
    return () => {
      channel.removeEventListener("message", listener);
      channel.close();
    };
  },

  onSubscribeOverlayClear(handler) {
    if (isTauriEnvironment()) {
      const targetLabel =
        getCurrentTauriWindowLabel() ?? SUBSCRIBE_OVERLAY_WINDOW_LABEL;
      return subscribeTauriEvent<unknown>(
        SUBSCRIBE_OVERLAY_CLEAR_EVENT,
        targetLabel,
        () => handler(),
      );
    }
    if (isAndroidRuntime()) {
      return subscribeAndroidEvent<unknown>(
        SUBSCRIBE_OVERLAY_CLEAR_EVENT,
        () => handler(),
      );
    }
    if (typeof BroadcastChannel === "undefined") {
      return () => {};
    }
    const channel = new BroadcastChannel(SUBSCRIBE_OVERLAY_BROADCAST_CHANNEL);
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

  async pushChatOverlayMessage(message) {
    if (isTauriEnvironment()) {
      await invoke<void>("push_chat_overlay_message", { payload: message });
      return;
    }
    if (isAndroidRuntime()) {
      await androidBridge.pushChatOverlay(message);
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
    if (isAndroidRuntime()) {
      await androidBridge.hideChatOverlay();
      return;
    }
    if (typeof BroadcastChannel !== "undefined") {
      const channel = new BroadcastChannel(CHAT_OVERLAY_BROADCAST_CHANNEL);
      channel.postMessage({ type: "clear" });
      channel.close();
    }
  },

  async setChatOverlayHitRects(rects) {
    if (!isTauriEnvironment()) {
      return;
    }
    try {
      await invoke<void>("set_chat_overlay_hit_rects", { rects });
    } catch {
      // Ignore hit-rect sync errors if the overlay window is closing.
    }
  },

  async dismissChatOverlayMessage(messageId) {
    if (!isTauriEnvironment()) {
      return;
    }
    try {
      await invoke<void>("dismiss_chat_overlay_message", { messageId });
    } catch {
      // Ignore dismiss sync errors if the overlay window is closing.
    }
  },

  async getChatOverlayMessages() {
    if (!isTauriEnvironment()) {
      return [];
    }
    return invoke<ChatMessage[]>("get_chat_overlay_messages");
  },

  onChatOverlayMessage(handler, onReady) {
    if (isTauriEnvironment()) {
      const targetLabel = getCurrentTauriWindowLabel() ?? CHAT_OVERLAY_WINDOW_LABEL;
      return subscribeTauriEvent<ChatMessage>(
        CHAT_OVERLAY_MESSAGE_EVENT,
        targetLabel,
        handler,
        onReady,
      );
    }
    if (isAndroidRuntime()) {
      return subscribeAndroidEvent<ChatMessage>(
        CHAT_OVERLAY_MESSAGE_EVENT,
        handler,
        onReady,
      );
    }
    if (typeof BroadcastChannel === "undefined") {
      onReady?.();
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
    onReady?.();
    return () => {
      channel.removeEventListener("message", listener);
      channel.close();
    };
  },

  onChatOverlayClear(handler) {
    if (isTauriEnvironment()) {
      const targetLabel = getCurrentTauriWindowLabel() ?? CHAT_OVERLAY_WINDOW_LABEL;
      return subscribeTauriEvent<unknown>(
        CHAT_OVERLAY_CLEAR_EVENT,
        targetLabel,
        () => {
          handler();
        },
      );
    }
    if (isAndroidRuntime()) {
      return subscribeAndroidEvent<unknown>(CHAT_OVERLAY_CLEAR_EVENT, () => {
        handler();
      });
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

  onChatOverlayDismissed(handler) {
    if (!isTauriEnvironment()) {
      return () => {};
    }
    return subscribeTauriEvent<{ messageId?: string }>(
      "chat_overlay:dismissed",
      MAIN_WINDOW_LABEL,
      (payload) => {
        if (payload?.messageId) {
          handler(payload.messageId);
        }
      },
    );
  },

  async pushChatOverlayLiveVoice(event) {
    if (isTauriEnvironment()) {
      await invoke<void>("push_chat_overlay_live_voice", { payload: event });
      return;
    }
    if (isAndroidRuntime()) {
      await androidBridge.pushChatLiveVoice(event);
      return;
    }
    if (typeof BroadcastChannel !== "undefined") {
      const channel = new BroadcastChannel(CHAT_OVERLAY_BROADCAST_CHANNEL);
      channel.postMessage({ type: "live_voice", event });
      channel.close();
    }
  },

  async getChatOverlayLiveVoices() {
    if (!isTauriEnvironment()) {
      return [];
    }
    return invoke<LiveVoiceOverlayEvent[]>("get_chat_overlay_live_voices");
  },

  onChatOverlayLiveVoice(handler, onReady) {
    if (isTauriEnvironment()) {
      const targetLabel = getCurrentTauriWindowLabel() ?? CHAT_OVERLAY_WINDOW_LABEL;
      return subscribeTauriEvent<LiveVoiceOverlayEvent>(
        CHAT_OVERLAY_LIVE_VOICE_EVENT,
        targetLabel,
        handler,
        onReady,
      );
    }
    if (isAndroidRuntime()) {
      return subscribeAndroidEvent<LiveVoiceOverlayEvent>(
        CHAT_OVERLAY_LIVE_VOICE_EVENT,
        handler,
        onReady,
      );
    }
    if (typeof BroadcastChannel === "undefined") {
      onReady?.();
      return () => {};
    }
    const channel = new BroadcastChannel(CHAT_OVERLAY_BROADCAST_CHANNEL);
    const listener = (event: MessageEvent<unknown>) => {
      const data = event.data as { type?: unknown; event?: LiveVoiceOverlayEvent } | null;
      if (data?.type === "live_voice" && data.event) {
        handler(data.event);
      }
    };
    channel.addEventListener("message", listener);
    onReady?.();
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
    if (isAndroidRuntime()) {
      await androidBridge.pushToastOverlay(toast);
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
    if (isAndroidRuntime()) {
      await androidBridge.hideToastOverlay();
      return;
    }
    if (typeof BroadcastChannel !== "undefined") {
      const channel = new BroadcastChannel(TOAST_OVERLAY_BROADCAST_CHANNEL);
      channel.postMessage({ type: "clear" });
      channel.close();
    }
  },

  async getToastOverlayItems() {
    if (!isTauriEnvironment()) {
      return [];
    }
    return invoke<PresenceToastPayload[]>("get_toast_overlay_items");
  },

  async pushChannelInviteOverlay(invite) {
    if (isAndroidRuntime()) {
      await androidBridge.pushInviteOverlay(invite);
      return;
    }
    if (isTauriEnvironment()) {
      await invoke<void>("push_invite_overlay", { payload: invite });
    }
  },

  async hideChannelInviteOverlay() {
    if (isAndroidRuntime()) {
      await androidBridge.hideInviteOverlay();
      return;
    }
    if (isTauriEnvironment()) {
      await invoke<void>("hide_invite_overlay");
    }
  },

  async postChannelInviteNotification(invite) {
    if (isAndroidRuntime()) {
      await androidBridge.postInviteNotification(invite);
    }
  },

  async getChannelInviteOverlayItems() {
    if (!isTauriEnvironment()) {
      return [];
    }
    return invoke<WsServerRoomInvite[]>("get_invite_overlay_items");
  },

  async respondChannelInviteOverlay(invite, action) {
    if (isAndroidRuntime()) {
      androidBridge.notifyInviteOverlayAction(action, invite);
      return;
    }
    if (isTauriEnvironment()) {
      await invoke<void>("respond_invite_overlay", {
        payload: { invite, action } satisfies ChannelInviteActionEvent,
      });
    }
  },

  async startChannelInviteOverlayDrag() {
    if (isTauriEnvironment()) {
      await invoke<void>("start_invite_overlay_drag");
    }
  },

  async updateChannelInviteOverlayDrag() {
    if (isTauriEnvironment()) {
      await invoke<void>("update_invite_overlay_drag");
    }
  },

  async endChannelInviteOverlayDrag() {
    if (isTauriEnvironment()) {
      await invoke<void>("end_invite_overlay_drag");
    }
  },

  onChannelInviteOverlayPush(handler, onReady) {
    if (isAndroidRuntime()) {
      const unsub = subscribeAndroidEvent<WsServerRoomInvite>(
        INVITE_OVERLAY_PUSH_EVENT,
        handler,
      );
      window.__MSC_OVERLAY_HOST__?.onOverlayReady?.();
      onReady?.();
      return unsub;
    }
    if (isTauriEnvironment()) {
      const targetLabel =
        getCurrentTauriWindowLabel() ?? INVITE_OVERLAY_WINDOW_LABEL;
      return subscribeTauriEvent<WsServerRoomInvite>(
        INVITE_OVERLAY_PUSH_EVENT,
        targetLabel,
        handler,
        onReady,
      );
    }
    onReady?.();
    return () => {};
  },

  onChannelInviteOverlayClear(handler) {
    if (isAndroidRuntime()) {
      return subscribeAndroidEvent<Record<string, never>>(
        INVITE_OVERLAY_CLEAR_EVENT,
        () => handler(),
      );
    }
    if (isTauriEnvironment()) {
      const targetLabel =
        getCurrentTauriWindowLabel() ?? INVITE_OVERLAY_WINDOW_LABEL;
      return subscribeTauriEvent<Record<string, never>>(
        INVITE_OVERLAY_CLEAR_EVENT,
        targetLabel,
        () => handler(),
      );
    }
    return () => {};
  },

  onChannelInviteOverlayAction(handler) {
    if (isAndroidRuntime()) {
      return subscribeAndroidEvent<AndroidRadioActionEvent>(
        "radio:action",
        (event) => {
          if (event && event.type === "invite_action") {
            handler({ invite: event.invite, action: event.action });
          }
        },
      );
    }
    if (isTauriEnvironment()) {
      return subscribeTauriEvent<ChannelInviteActionEvent>(
        INVITE_OVERLAY_ACTION_EVENT,
        MAIN_WINDOW_LABEL,
        handler,
      );
    }
    return () => {};
  },

  onPresenceToast(handler, onReady) {
    if (isTauriEnvironment()) {
      const targetLabel = getCurrentTauriWindowLabel() ?? TOAST_OVERLAY_WINDOW_LABEL;
      return subscribeTauriEvent<PresenceToastPayload>(
        TOAST_OVERLAY_PUSH_EVENT,
        targetLabel,
        handler,
        onReady,
      );
    }
    if (isAndroidRuntime()) {
      return subscribeAndroidEvent<PresenceToastPayload>(
        TOAST_OVERLAY_PUSH_EVENT,
        handler,
        onReady,
      );
    }
    if (typeof BroadcastChannel === "undefined") {
      onReady?.();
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
    onReady?.();
    return () => {
      channel.removeEventListener("message", listener);
      channel.close();
    };
  },

  onPresenceToastClear(handler) {
    if (isTauriEnvironment()) {
      const targetLabel = getCurrentTauriWindowLabel() ?? TOAST_OVERLAY_WINDOW_LABEL;
      return subscribeTauriEvent<unknown>(
        TOAST_OVERLAY_CLEAR_EVENT,
        targetLabel,
        () => {
          handler();
        },
      );
    }
    if (isAndroidRuntime()) {
      return subscribeAndroidEvent<unknown>(TOAST_OVERLAY_CLEAR_EVENT, () => {
        handler();
      });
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

  async confirmQuit() {
    if (!isTauriEnvironment()) {
      return;
    }
    await invoke<void>("quit_app");
  },

  async getAppVersion() {
    if (!isTauriEnvironment()) {
      return `v${CLIENT_VERSION}`;
    }
    return invoke<string>("get_app_version");
  },

  async checkForUpdates() {
    if (isAndroidRuntime()) {
      const status = await androidBridge.checkPlayUpdate();
      if (status.updateAvailable) {
        return {
          available: true,
          version:
            status.availableVersionCode !== undefined
              ? String(status.availableVersionCode)
              : undefined,
          channel: "play_store",
        };
      }
      return {
        available: false,
        channel: "play_store",
        message:
          status.status === "not_published"
            ? "Aktualizacje będą dostępne przez Google Play po publikacji."
            : "Masz najnowszą wersję z Google Play.",
      };
    }
    if (!isTauriEnvironment()) {
      return { available: false, channel: "none" };
    }
    return invoke<UpdateCheckResult>("check_update");
  },

  async installAvailableUpdate() {
    if (isAndroidRuntime()) {
      await androidBridge.startPlayUpdate(true);
      return;
    }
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

  isAndroidRuntime() {
    return isAndroidRuntime();
  },

  async getAndroidOverlayPermission() {
    if (!isAndroidRuntime()) {
      return false;
    }
    return androidBridge.checkOverlayPermission();
  },

  async requestAndroidOverlayPermission() {
    if (!isAndroidRuntime()) {
      return;
    }
    await androidBridge.requestOverlayPermission();
  },

  async requestAndroidRuntimePermissions() {
    if (!isAndroidRuntime()) {
      return;
    }
    await androidBridge.requestRuntimePermissions();
  },

  async openAndroidBatterySettings() {
    if (!isAndroidRuntime()) {
      return;
    }
    await androidBridge.openBatterySettings();
  },

  async setAndroidRadioServiceState(state) {
    if (!isAndroidRuntime()) {
      return;
    }
    await androidBridge.setRadioServiceState(state);
  },

  async stopAndroidRadioService() {
    if (!isAndroidRuntime()) {
      return;
    }
    await androidBridge.stopRadioService();
  },

  async postMobileNotification(payload) {
    if (!isAndroidRuntime()) {
      return;
    }
    await androidBridge.postNotification(payload);
  },

  onAndroidRadioAction(handler) {
    if (!isAndroidRuntime()) {
      return () => {};
    }
    return subscribeAndroidEvent<AndroidRadioActionEvent>("radio:action", handler);
  },

  onIncomingAndroidShare(handler) {
    if (!isAndroidRuntime()) {
      return () => {};
    }
    const unsub = subscribeAndroidEvent<IncomingAndroidShare>("share:incoming", handler);
    void androidBridge.consumePendingShare().then((pending) => {
      if (pending) {
        handler(pending);
      }
    });
    return unsub;
  },

  onAndroidPreviewRequest(handler) {
    if (!isAndroidRuntime()) {
      return () => {};
    }
    const unsub = subscribeAndroidEvent<PlaybackPayload>("preview:open", handler);
    void androidBridge.consumePendingPreview().then((pending) => {
      if (pending) {
        handler(pending);
      }
    });
    return unsub;
  },

  async setAndroidHudScale(scale) {
    const clamped = clampAndroidHudScale(scale);
    saveAndroidHudScale(clamped);
    if (!isAndroidRuntime()) {
      return;
    }
    await androidBridge.setOverlayScale(clamped);
  },

  onAndroidHudScaleChange(handler) {
    if (!isAndroidRuntime()) {
      return () => {};
    }
    return subscribeAndroidEvent<{ scale?: unknown }>("ui:hud_scale", (payload) => {
      if (typeof payload?.scale === "number" && Number.isFinite(payload.scale)) {
        handler(clampAndroidHudScale(payload.scale));
      }
    });
  },

  async triggerHaptic(style) {
    if (!isAndroidRuntime()) {
      return;
    }
    await androidBridge.triggerHaptic(style);
  },

  async setMainWindowTopZoneHeight(deltaLogicalPx, targetTopZonePx) {
    if (!Number.isFinite(deltaLogicalPx) || !Number.isFinite(targetTopZonePx)) {
      return;
    }
    if (isTauriEnvironment()) {
      try {
        await invoke<void>("set_main_window_antenna_height", {
          deltaLogicalPx,
          targetTopZonePx,
        });
      } catch {
        // Ignore non-fatal resize failures (e.g. Wayland without window positioning).
      }
    }
  },

  async setOverlayMiniMode(enabled, width, height) {
    if (isTauriEnvironment()) {
      try {
        await invoke<void>("set_overlay_mini_mode", {
          enabled: Boolean(enabled),
          width:
            typeof width === "number" && Number.isFinite(width) && width > 0
              ? Math.round(width)
              : null,
          height:
            typeof height === "number" && Number.isFinite(height) && height > 0
              ? Math.round(height)
              : null,
        });
      } catch {
        // Ignore transient mini-mode errors if the overlay window is closing.
      }
      return;
    }
    if (isAndroidRuntime()) {
      const bridge = androidBridge as typeof androidBridge & {
        setOverlayMiniMode?: (
          enabled: boolean,
          width?: number,
          height?: number,
        ) => Promise<void>;
      };
      await bridge.setOverlayMiniMode?.(Boolean(enabled), width, height);
    }
  },

  async setOverlayExtraHeight(extraLogicalPx) {
    if (!Number.isFinite(extraLogicalPx)) {
      return;
    }
    const clamped = Math.max(0, Math.min(160, Math.round(extraLogicalPx)));
    if (isTauriEnvironment()) {
      try {
        await invoke<void>("set_overlay_extra_height", {
          extraLogicalPx: clamped,
        });
      } catch {
        // Ignore transient errors if the overlay window is closing or unsupported.
      }
    }
  },

  async notifyOverlayVoteSkip(queueEntryId) {
    if (typeof queueEntryId !== "string" || queueEntryId.length === 0) {
      return;
    }
    if (isTauriEnvironment()) {
      try {
        await invoke<void>("notify_overlay_vote_skip", { queueEntryId });
      } catch {
        // Ignore if main webview is tearing down.
      }
      return;
    }
    if (isAndroidRuntime()) {
      const bridge = androidBridge as typeof androidBridge & {
        notifyOverlayVoteSkip?: (id: string) => Promise<void>;
      };
      await bridge.notifyOverlayVoteSkip?.(queueEntryId);
      return;
    }
    if (typeof BroadcastChannel !== "undefined") {
      const channel = new BroadcastChannel(OVERLAY_VOTE_SKIP_BROADCAST_CHANNEL);
      channel.postMessage({ queueEntryId });
      channel.close();
    }
  },

  onOverlayVoteSkip(cb) {
    const extractId = (payload: unknown): string | null => {
      if (typeof payload === "string" && payload.length > 0) {
        return payload;
      }
      if (
        payload &&
        typeof payload === "object" &&
        "queueEntryId" in payload &&
        typeof (payload as { queueEntryId?: unknown }).queueEntryId === "string" &&
        (payload as { queueEntryId: string }).queueEntryId.length > 0
      ) {
        return (payload as { queueEntryId: string }).queueEntryId;
      }
      return null;
    };

    if (isTauriEnvironment()) {
      return subscribeTauriEvent<unknown>(
        OVERLAY_VOTE_SKIP_EVENT,
        MAIN_WINDOW_LABEL,
        (payload) => {
          const id = extractId(payload);
          if (id) {
            cb(id);
          }
        },
      );
    }
    if (isAndroidRuntime()) {
      return subscribeAndroidEvent<unknown>("radio:action", (payload) => {
        if (
          payload &&
          typeof payload === "object" &&
          (payload as { type?: unknown }).type === "overlay_vote_skip"
        ) {
          const id = extractId(payload);
          if (id) {
            cb(id);
          }
        }
      });
    }
    if (typeof BroadcastChannel === "undefined") {
      return () => {};
    }
    const channel = new BroadcastChannel(OVERLAY_VOTE_SKIP_BROADCAST_CHANNEL);
    const listener = (event: MessageEvent<unknown>) => {
      const id = extractId(event.data);
      if (id) {
        cb(id);
      }
    };
    channel.addEventListener("message", listener);
    return () => {
      channel.removeEventListener("message", listener);
      channel.close();
    };
  },

  async syncRadioOverlay(payload) {
    if (isTauriEnvironment()) {
      await invoke("sync_radio_overlay", { payload });
      return;
    }
    if (typeof BroadcastChannel !== "undefined") {
      const channel = new BroadcastChannel(RADIO_OVERLAY_BROADCAST_CHANNEL);
      channel.postMessage({ kind: "state", payload });
      channel.close();
    }
  },

  async hideRadioOverlay() {
    if (isTauriEnvironment()) {
      await invoke("hide_radio_overlay");
      return;
    }
    if (typeof BroadcastChannel !== "undefined") {
      const channel = new BroadcastChannel(RADIO_OVERLAY_BROADCAST_CHANNEL);
      channel.postMessage({ kind: "hide" });
      channel.close();
    }
  },

  async getRadioOverlayState() {
    if (!isTauriEnvironment()) {
      return null;
    }
    try {
      return await invoke<RadioOverlayStatePayload | null>(
        "get_radio_overlay_state",
      );
    } catch {
      return null;
    }
  },

  onRadioOverlayState(handler, onReady) {
    if (isTauriEnvironment()) {
      const targetLabel = getCurrentTauriWindowLabel() ?? RADIO_OVERLAY_WINDOW_LABEL;
      return subscribeTauriEvent<RadioOverlayStatePayload>(
        RADIO_OVERLAY_STATE_EVENT,
        targetLabel,
        handler,
        onReady,
      );
    }
    if (typeof BroadcastChannel === "undefined") {
      onReady?.();
      return () => {};
    }
    const channel = new BroadcastChannel(RADIO_OVERLAY_BROADCAST_CHANNEL);
    const listener = (event: MessageEvent<unknown>) => {
      const data = event.data as { kind?: string; payload?: RadioOverlayStatePayload } | null;
      if (data?.kind === "state" && data.payload) {
        handler(data.payload);
      }
    };
    channel.addEventListener("message", listener);
    onReady?.();
    return () => {
      channel.removeEventListener("message", listener);
      channel.close();
    };
  },

  async emitRadioOverlayAction(action) {
    if (isTauriEnvironment()) {
      await invoke("emit_radio_overlay_action", { action });
      return;
    }
    if (typeof BroadcastChannel !== "undefined") {
      const channel = new BroadcastChannel(RADIO_OVERLAY_BROADCAST_CHANNEL);
      channel.postMessage({ kind: "action", action });
      channel.close();
    }
  },

  onRadioOverlayAction(handler) {
    if (isTauriEnvironment()) {
      return subscribeTauriEvent<RadioOverlayActionEvent>(
        RADIO_OVERLAY_ACTION_EVENT,
        MAIN_WINDOW_LABEL,
        handler,
      );
    }
    if (typeof BroadcastChannel === "undefined") {
      return () => {};
    }
    const channel = new BroadcastChannel(RADIO_OVERLAY_BROADCAST_CHANNEL);
    const listener = (event: MessageEvent<unknown>) => {
      const data = event.data as { kind?: string; action?: RadioOverlayActionEvent } | null;
      if (data?.kind === "action" && data.action) {
        handler(data.action);
      }
    };
    channel.addEventListener("message", listener);
    return () => {
      channel.removeEventListener("message", listener);
      channel.close();
    };
  },

  async startRadioOverlayDrag() {
    if (!isTauriEnvironment()) {
      return;
    }
    await invoke("start_radio_overlay_drag");
  },

  async updateRadioOverlayDrag() {
    if (!isTauriEnvironment()) {
      return;
    }
    await invoke("update_radio_overlay_drag");
  },

  async endRadioOverlayDrag() {
    if (!isTauriEnvironment()) {
      return;
    }
    await invoke("end_radio_overlay_drag");
  },

  async moveRadioOverlayBy(deltaX, deltaY) {
    if (!isTauriEnvironment()) {
      return;
    }
    await invoke("move_radio_overlay_by", { deltaX, deltaY });
  },

  async setRadioStateInTray(active, hudVisible, muted) {
    if (!isTauriEnvironment()) {
      return;
    }
    try {
      await invoke("set_radio_state_in_tray", { active, hudVisible, muted });
    } catch {
      // Ignore if tray command not yet available.
    }
  },

  async openRadioMapOverlay(payload) {
    if (!isTauriEnvironment()) {
      return;
    }
    await invoke("open_radio_map_overlay", { payload });
  },

  async syncRadioMapOverlay(payload) {
    if (!isTauriEnvironment()) {
      return;
    }
    try {
      await invoke("sync_radio_map_overlay", { payload });
    } catch {
      // Ignore when window is not open.
    }
  },

  async closeRadioMapOverlay() {
    if (!isTauriEnvironment()) {
      return;
    }
    try {
      await invoke("close_radio_map_overlay");
    } catch {
      // Ignore if already closed.
    }
  },

  async getRadioMapOverlayState() {
    if (!isTauriEnvironment()) {
      return null;
    }
    try {
      return await invoke<RadioMapStatePayload | null>(
        "get_radio_map_overlay_state",
      );
    } catch {
      return null;
    }
  },

  onRadioMapState(handler, onReady) {
    if (!isTauriEnvironment()) {
      onReady?.();
      return () => {};
    }
    const targetLabel = getCurrentTauriWindowLabel() ?? RADIO_MAP_WINDOW_LABEL;
    return subscribeTauriEvent<RadioMapStatePayload>(
      RADIO_MAP_STATE_EVENT,
      targetLabel,
      handler,
      onReady,
    );
  },

  async emitRadioMapAction(action) {
    if (!isTauriEnvironment()) {
      return;
    }
    await invoke("emit_radio_map_action", { action });
  },

  onRadioMapAction(handler) {
    if (!isTauriEnvironment()) {
      return () => {};
    }
    return subscribeTauriEvent<RadioMapActionEvent>(
      RADIO_MAP_ACTION_EVENT,
      MAIN_WINDOW_LABEL,
      handler,
    );
  },

  async isDockedRadioMapSupported() {
    if (!isTauriEnvironment()) {
      return false;
    }
    try {
      return await invoke<boolean>("is_docked_radio_map_supported");
    } catch {
      return true;
    }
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

import type {
  ActivePresenceStatus,
  ChatMessage,
  PlaybackPayload,
  WsServerRoomInvite,
} from "@media-share/shared";

export type HapticStyle = "tick" | "click" | "heavy" | "error";

export type AndroidRadioMode = "hud" | "background" | "dnd" | "off";

export interface AndroidRadioServiceState {
  active: boolean;
  roomName: string;
  presence: ActivePresenceStatus;
  overlayEnabled: boolean;
  mode: AndroidRadioMode;
  radioActive?: boolean;
  radioSummary?: string | null;
  radioMuted?: boolean;
}

export interface MobileNotificationPayload {
  id: string;
  channel: "chat" | "media" | "presence";
  title: string;
  body: string;
  silent?: boolean;
  mediaUrl?: string;
  mediaType?: "image" | "gif" | "video";
  previewPayload?: PlaybackPayload;
}

export type IncomingAndroidShare =
  | { kind: "text"; text: string }
  | { kind: "file"; name: string; mimeType: string; base64Data: string };

export type AndroidRadioActionEvent =
  | { type: "toggle_overlay" }
  | { type: "toggle_dnd" }
  | { type: "toggle_radio_mute" }
  | { type: "power_off" }
  | { type: "focus_main" }
  | { type: "network_available" }
  | { type: "overlay_vote_skip"; queueEntryId: string }
  | { type: "overlay_dismissed"; queueEntryId?: string }
  | { type: "overlay_permission_changed"; granted: boolean }
  | { type: "screen_state_changed"; interactive: boolean }
  | { type: "invite_action"; action: "join" | "decline"; invite: WsServerRoomInvite };

export interface AndroidPlayUpdateStatus {
  channel: "play_store";
  status: "not_published" | "up_to_date" | "available" | "unsupported";
  updateAvailable: boolean;
  availableVersionCode?: number;
  playStoreUrl?: string;
}

export interface RadioBridgeNativePlugin {
  checkOverlayPermission(): Promise<{ granted: boolean }>;
  requestOverlayPermission(): Promise<void>;
  requestRuntimePermissions(): Promise<void>;
  openBatterySettings(): Promise<void>;
  startRadioService(state: AndroidRadioServiceState): Promise<void>;
  updateRadioService(state: AndroidRadioServiceState): Promise<void>;
  stopRadioService(): Promise<void>;
  postNotification(payload: MobileNotificationPayload): Promise<void>;
  triggerHaptic(options: { style: HapticStyle }): Promise<void>;
  consumePendingShare(): Promise<{ share: IncomingAndroidShare | null }>;
  consumePendingPreview?(): Promise<{ payload: PlaybackPayload | null }>;
  showOverlay(options: { payload: PlaybackPayload }): Promise<void>;
  hideOverlay(options: { expectedQueueEntryId?: string | null }): Promise<void>;
  moveOverlayBy(options: { deltaX: number; deltaY: number }): Promise<void>;
  resizeOverlay(options: { width: number; height: number }): Promise<void>;
  sendOverlayCommand(options: { command: unknown }): Promise<void>;
  notifyOverlayPresented(options: { queueEntryId: string }): Promise<void>;
  notifyClipMuteToggle(options: { mediaId: string }): Promise<void>;
  notifyOverlayVoteSkip?(options: { queueEntryId: string }): Promise<void>;
  setOverlayMiniMode?(options: {
    enabled: boolean;
    width?: number;
    height?: number;
  }): Promise<void>;
  pushChatOverlay(options: { payload: ChatMessage }): Promise<void>;
  hideChatOverlay(): Promise<void>;
  pushChatLiveVoice(options: { payload: unknown }): Promise<void>;
  pushToastOverlay(options: { payload: unknown }): Promise<void>;
  hideToastOverlay(): Promise<void>;
  pushSubscribeOverlay(options: { payload: unknown }): Promise<void>;
  hideSubscribeOverlay(): Promise<void>;
  pushInviteOverlay?(options: { payload: WsServerRoomInvite }): Promise<void>;
  hideInviteOverlay?(): Promise<void>;
  postInviteNotification?(options: { payload: WsServerRoomInvite }): Promise<void>;
  setOverlayScale?(options: { scale: number }): Promise<void>;
  playNotificationEffect?(options: { assetPath: string; volume: number }): Promise<void>;
  playNotificationTrack?(options: {
    trackId: string;
    url: string;
    volume: number;
    muted: boolean;
    startMs?: number;
    clipId?: string;
  }): Promise<void>;
  updateNotificationTrack?(options: {
    trackId: string;
    volume?: number;
    muted?: boolean;
    seekMs?: number;
    playbackRate?: number;
  }): Promise<void>;
  stopNotificationTrack?(options: { trackId: string }): Promise<void>;
  stopAllNotificationTracks?(): Promise<void>;
  checkPlayUpdate?(): Promise<AndroidPlayUpdateStatus>;
  startPlayUpdate?(options: { immediate?: boolean }): Promise<{ started: boolean; reason?: string }>;
  openPlayStoreListing?(): Promise<{ opened: boolean }>;
}

declare global {
  interface Window {
    Capacitor?: {
      isNativePlatform?: () => boolean;
      getPlatform?: () => string;
      Plugins?: {
        RadioBridge?: RadioBridgeNativePlugin;
      };
    };
    __MSC_ANDROID_EVENT__?: (channel: string, payload: unknown) => void;
    __MSC_OVERLAY_HOST__?: {
      onOverlayReady?: () => void;
      moveOverlayBy?: (deltaX: number, deltaY: number) => void;
      hideOverlay?: (queueEntryId: string) => void;
      notifyOverlayPresented?: (queueEntryId: string) => void;
      notifyClipMuteToggle?: (mediaId: string) => void;
      notifyOverlayVoteSkip?: (queueEntryId: string) => void;
      resizeOverlay?: (width: number, height: number) => void;
      setOverlayMiniMode?: (enabled: boolean, widthDp: number, heightDp: number) => void;
      onInviteAction?: (action: string, inviteJson: string) => void;
      onHideInviteOverlay?: () => void;
    };
    __MSC_BG_RADIO__?: {
      checkOverlayPermission: () => boolean;
      updateRadioService: (json: string) => void;
      postNotification: (json: string) => void;
      triggerHaptic: (style: string) => void;
      showOverlay: (json: string) => void;
      hideOverlay: (expectedQueueEntryId: string) => void;
      sendOverlayCommand: (json: string) => void;
      pushChatOverlay: (json: string) => void;
      hideChatOverlay: () => void;
      pushChatLiveVoice: (json: string) => void;
      pushToastOverlay: (json: string) => void;
      hideToastOverlay: () => void;
      pushSubscribeOverlay: (json: string) => void;
      hideSubscribeOverlay: () => void;
      pushInviteOverlay?: (json: string) => void;
      hideInviteOverlay?: () => void;
      postInviteNotification?: (json: string) => void;
      playNotificationEffect: (assetPath: string, volume: number) => void;
      playNotificationTrack: (trackId: string, url: string, volume: number, muted: boolean, startMs: number, clipId: string) => void;
      updateNotificationTrack: (json: string) => void;
      stopNotificationTrack: (trackId: string) => void;
      stopAllNotificationTracks: () => void;
    };
  }
}

export function computeAndroidRadioMode(params: {
  active: boolean;
  presence: ActivePresenceStatus;
  overlayEnabled: boolean;
  overlayPermitted: boolean;
}): AndroidRadioMode {
  if (!params.active) {
    return "off";
  }
  if (params.presence === "afk") {
    return "dnd";
  }
  if (params.overlayEnabled && params.overlayPermitted) {
    return "hud";
  }
  return "background";
}

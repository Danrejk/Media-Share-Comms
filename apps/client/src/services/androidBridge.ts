import type { ChatMessage, PlaybackPayload, WsServerRoomInvite } from "@media-share/shared";
import type {
  AndroidPlayUpdateStatus,
  AndroidRadioActionEvent,
  AndroidRadioMode,
  AndroidRadioServiceState,
  HapticStyle,
  IncomingAndroidShare,
  MobileNotificationPayload,
  RadioBridgeNativePlugin,
} from "./androidTypes";
import { subscribeAndroidEvent } from "./androidEvents";
import { androidOverlayAudioMixer } from "./androidOverlayAudioMixer";
import { computeAndroidRadioMode } from "./androidTypes";
import type { OverlayCommandEvent } from "./nativeBridge";

export type {
  AndroidPlayUpdateStatus,
  AndroidRadioActionEvent,
  AndroidRadioMode,
  AndroidRadioServiceState,
  HapticStyle,
  IncomingAndroidShare,
  MobileNotificationPayload,
};
export { computeAndroidRadioMode, subscribeAndroidEvent };

function getHeadlessPluginAdapter(): RadioBridgeNativePlugin | null {
  const host = typeof window !== "undefined" ? window.__MSC_BG_RADIO__ : undefined;
  if (!host) {
    return null;
  }
  const noop = async () => undefined;
  return {
    async checkOverlayPermission() {
      return { granted: Boolean(host.checkOverlayPermission()) };
    },
    requestOverlayPermission: noop,
    requestRuntimePermissions: noop,
    openBatterySettings: noop,
    async startRadioService(state) {
      host.updateRadioService(JSON.stringify(state));
    },
    async updateRadioService(state) {
      host.updateRadioService(JSON.stringify(state));
    },
    stopRadioService: noop,
    async postNotification(payload) {
      host.postNotification(JSON.stringify(payload));
    },
    async triggerHaptic(options) {
      host.triggerHaptic(options.style);
    },
    async consumePendingShare() {
      return { share: null };
    },
    async showOverlay(options) {
      host.showOverlay(JSON.stringify(options.payload));
    },
    async hideOverlay(options) {
      host.hideOverlay(options.expectedQueueEntryId ?? "");
    },
    moveOverlayBy: noop,
    resizeOverlay: noop,
    async sendOverlayCommand(options) {
      host.sendOverlayCommand(JSON.stringify(options.command));
    },
    notifyOverlayPresented: noop,
    notifyClipMuteToggle: noop,
    async pushChatOverlay(options) {
      host.pushChatOverlay(JSON.stringify(options.payload));
    },
    async hideChatOverlay() {
      host.hideChatOverlay();
    },
    async pushChatLiveVoice(options) {
      host.pushChatLiveVoice(JSON.stringify(options.payload));
    },
    async pushToastOverlay(options) {
      host.pushToastOverlay(JSON.stringify(options.payload));
    },
    async hideToastOverlay() {
      host.hideToastOverlay();
    },
    async pushSubscribeOverlay(options) {
      host.pushSubscribeOverlay(JSON.stringify(options.payload));
    },
    async hideSubscribeOverlay() {
      host.hideSubscribeOverlay();
    },
    async pushInviteOverlay(options) {
      host.pushInviteOverlay?.(JSON.stringify(options.payload));
    },
    async hideInviteOverlay() {
      host.hideInviteOverlay?.();
    },
    async postInviteNotification(options) {
      host.postInviteNotification?.(JSON.stringify(options.payload));
    },
    async playNotificationEffect(options) {
      host.playNotificationEffect(options.assetPath, options.volume);
    },
    async playNotificationTrack(options) {
      host.playNotificationTrack(
        options.trackId,
        options.url,
        options.volume,
        options.muted,
        options.startMs ?? 0,
        options.clipId ?? "",
      );
    },
    async updateNotificationTrack(options) {
      host.updateNotificationTrack(JSON.stringify(options));
    },
    async stopNotificationTrack(options) {
      host.stopNotificationTrack(options.trackId);
    },
    async stopAllNotificationTracks() {
      host.stopAllNotificationTracks();
    },
  };
}

function getPlugin(): RadioBridgeNativePlugin | null {
  if (typeof window === "undefined") {
    return null;
  }
  return window.Capacitor?.Plugins?.RadioBridge ?? getHeadlessPluginAdapter();
}

export const androidBridge = {
  async checkOverlayPermission(): Promise<boolean> {
    const plugin = getPlugin();
    if (!plugin) {
      return false;
    }
    try {
      const result = await plugin.checkOverlayPermission();
      return Boolean(result?.granted);
    } catch {
      return false;
    }
  },

  async requestOverlayPermission(): Promise<void> {
    await getPlugin()?.requestOverlayPermission();
  },

  async requestRuntimePermissions(): Promise<void> {
    await getPlugin()?.requestRuntimePermissions();
  },

  async openBatterySettings(): Promise<void> {
    await getPlugin()?.openBatterySettings();
  },

  async setRadioServiceState(state: AndroidRadioServiceState): Promise<void> {
    const plugin = getPlugin();
    if (!plugin) {
      return;
    }
    if (!state.active) {
      await plugin.stopRadioService();
      return;
    }
    await plugin.updateRadioService(state);
  },

  async stopRadioService(): Promise<void> {
    await getPlugin()?.stopRadioService();
  },

  async postNotification(payload: MobileNotificationPayload): Promise<void> {
    await getPlugin()?.postNotification(payload);
  },

  async triggerHaptic(style: HapticStyle): Promise<void> {
    try {
      await getPlugin()?.triggerHaptic({ style });
    } catch {
      // Ignore haptic failures on devices without vibrator support.
    }
  },

  async consumePendingShare(): Promise<IncomingAndroidShare | null> {
    const plugin = getPlugin();
    if (!plugin) {
      return null;
    }
    try {
      const res = await plugin.consumePendingShare();
      return res?.share ?? null;
    } catch {
      return null;
    }
  },

  async consumePendingPreview(): Promise<PlaybackPayload | null> {
    const plugin = getPlugin();
    if (!plugin?.consumePendingPreview) {
      return null;
    }
    try {
      const res = await plugin.consumePendingPreview();
      return res?.payload ?? null;
    } catch {
      return null;
    }
  },

  async showOverlay(payload: PlaybackPayload): Promise<void> {
    androidOverlayAudioMixer.prepare(payload);
    await getPlugin()?.showOverlay({ payload });
  },

  async hideOverlay(expectedQueueEntryId?: string): Promise<void> {
    const host = typeof window !== "undefined" ? window.__MSC_OVERLAY_HOST__ : undefined;
    if (host?.hideOverlay) {
      host.hideOverlay(expectedQueueEntryId ?? "");
      return;
    }
    androidOverlayAudioMixer.stop(expectedQueueEntryId);
    await getPlugin()?.hideOverlay({
      expectedQueueEntryId: expectedQueueEntryId ?? null,
    });
  },

  async moveOverlayBy(deltaX: number, deltaY: number): Promise<void> {
    const host = typeof window !== "undefined" ? window.__MSC_OVERLAY_HOST__ : undefined;
    if (host?.moveOverlayBy) {
      host.moveOverlayBy(deltaX, deltaY);
      return;
    }
    await getPlugin()?.moveOverlayBy({ deltaX, deltaY });
  },

  async resizeOverlay(width: number, height: number): Promise<void> {
    const host = typeof window !== "undefined" ? window.__MSC_OVERLAY_HOST__ : undefined;
    if (host?.resizeOverlay) {
      host.resizeOverlay(width, height);
      return;
    }
    await getPlugin()?.resizeOverlay({ width, height });
  },

  async sendOverlayCommand(command: unknown): Promise<void> {
    if (command && typeof command === "object" && "type" in command) {
      const cmd = command as OverlayCommandEvent;
      if (cmd.type === "set_audio") {
        androidOverlayAudioMixer.setAudio(cmd);
      } else if (cmd.type === "start") {
        androidOverlayAudioMixer.start(cmd.payload, cmd.clockOffsetMs);
      } else if (cmd.type === "stop") {
        androidOverlayAudioMixer.stop();
      }
    }
    await getPlugin()?.sendOverlayCommand({ command });
  },

  async notifyOverlayPresented(queueEntryId: string): Promise<void> {
    const host = typeof window !== "undefined" ? window.__MSC_OVERLAY_HOST__ : undefined;
    if (host?.notifyOverlayPresented) {
      host.notifyOverlayPresented(queueEntryId);
      return;
    }
    await getPlugin()?.notifyOverlayPresented({ queueEntryId });
  },

  async notifyClipMuteToggle(mediaId: string): Promise<void> {
    const host = typeof window !== "undefined" ? window.__MSC_OVERLAY_HOST__ : undefined;
    if (host?.notifyClipMuteToggle) {
      host.notifyClipMuteToggle(mediaId);
      return;
    }
    await getPlugin()?.notifyClipMuteToggle({ mediaId });
  },

  async notifyOverlayVoteSkip(queueEntryId: string): Promise<void> {
    const host = typeof window !== "undefined" ? window.__MSC_OVERLAY_HOST__ : undefined;
    if (host?.notifyOverlayVoteSkip) {
      host.notifyOverlayVoteSkip(queueEntryId);
      return;
    }
    await getPlugin()?.notifyOverlayVoteSkip?.({ queueEntryId });
  },

  async setOverlayMiniMode(enabled: boolean, width?: number, height?: number): Promise<void> {
    const host = typeof window !== "undefined" ? window.__MSC_OVERLAY_HOST__ : undefined;
    if (host?.setOverlayMiniMode) {
      host.setOverlayMiniMode(Boolean(enabled), width ?? -1, height ?? -1);
      return;
    }
    await getPlugin()?.setOverlayMiniMode?.({
      enabled,
      ...(width !== undefined ? { width } : {}),
      ...(height !== undefined ? { height } : {}),
    });
  },

  async pushChatOverlay(payload: ChatMessage): Promise<void> {
    await getPlugin()?.pushChatOverlay({ payload });
  },

  async hideChatOverlay(): Promise<void> {
    await getPlugin()?.hideChatOverlay();
  },

  async pushChatLiveVoice(payload: unknown): Promise<void> {
    await getPlugin()?.pushChatLiveVoice({ payload });
  },

  async pushToastOverlay(payload: unknown): Promise<void> {
    await getPlugin()?.pushToastOverlay({ payload });
  },

  async hideToastOverlay(): Promise<void> {
    await getPlugin()?.hideToastOverlay();
  },

  async pushSubscribeOverlay(payload: unknown): Promise<void> {
    await getPlugin()?.pushSubscribeOverlay({ payload });
  },

  async hideSubscribeOverlay(): Promise<void> {
    await getPlugin()?.hideSubscribeOverlay();
  },

  async pushInviteOverlay(payload: WsServerRoomInvite): Promise<void> {
    await getPlugin()?.pushInviteOverlay?.({ payload });
  },

  async hideInviteOverlay(): Promise<void> {
    const host = typeof window !== "undefined" ? window.__MSC_OVERLAY_HOST__ : undefined;
    if (host?.onHideInviteOverlay) {
      host.onHideInviteOverlay();
      return;
    }
    await getPlugin()?.hideInviteOverlay?.();
  },

  async postInviteNotification(payload: WsServerRoomInvite): Promise<void> {
    await getPlugin()?.postInviteNotification?.({ payload });
  },

  notifyInviteOverlayAction(action: "join" | "decline", invite: WsServerRoomInvite): void {
    const host = typeof window !== "undefined" ? window.__MSC_OVERLAY_HOST__ : undefined;
    host?.onInviteAction?.(action, JSON.stringify(invite));
  },

  async setOverlayScale(scale: number): Promise<void> {
    await getPlugin()?.setOverlayScale?.({ scale });
  },

  hasNotificationAudio(): boolean {
    return typeof getPlugin()?.playNotificationTrack === "function";
  },

  hasNotificationEffect(): boolean {
    return typeof getPlugin()?.playNotificationEffect === "function";
  },

  async playNotificationEffect(assetPath: string, volume: number): Promise<void> {
    await getPlugin()?.playNotificationEffect?.({ assetPath, volume });
  },

  async playNotificationTrack(params: {
    trackId: string;
    url: string;
    volume: number;
    muted: boolean;
    startMs?: number;
    clipId?: string;
  }): Promise<void> {
    await getPlugin()?.playNotificationTrack?.(params);
  },

  async updateNotificationTrack(params: {
    trackId: string;
    volume?: number;
    muted?: boolean;
    seekMs?: number;
    playbackRate?: number;
  }): Promise<void> {
    await getPlugin()?.updateNotificationTrack?.(params);
  },

  async stopNotificationTrack(trackId: string): Promise<void> {
    await getPlugin()?.stopNotificationTrack?.({ trackId });
  },

  async stopAllNotificationTracks(): Promise<void> {
    await getPlugin()?.stopAllNotificationTracks?.();
  },

  async checkPlayUpdate(): Promise<AndroidPlayUpdateStatus> {
    const plugin = getPlugin();
    if (!plugin?.checkPlayUpdate) {
      return {
        channel: "play_store",
        status: "not_published",
        updateAvailable: false,
      };
    }
    try {
      return await plugin.checkPlayUpdate();
    } catch {
      return {
        channel: "play_store",
        status: "unsupported",
        updateAvailable: false,
      };
    }
  },

  async startPlayUpdate(immediate = false): Promise<{ started: boolean; reason?: string }> {
    const plugin = getPlugin();
    if (!plugin?.startPlayUpdate) {
      return { started: false, reason: "unsupported" };
    }
    try {
      return await plugin.startPlayUpdate({ immediate });
    } catch {
      return { started: false, reason: "error" };
    }
  },

  async openPlayStoreListing(): Promise<boolean> {
    const plugin = getPlugin();
    if (!plugin?.openPlayStoreListing) {
      return false;
    }
    try {
      const result = await plugin.openPlayStoreListing();
      return Boolean(result?.opened);
    } catch {
      return false;
    }
  },
};

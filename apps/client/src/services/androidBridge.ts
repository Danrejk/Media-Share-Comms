import type { ChatMessage, PlaybackPayload } from "@media-share/shared";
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

function getPlugin(): RadioBridgeNativePlugin | null {
  if (typeof window === "undefined") {
    return null;
  }
  return window.Capacitor?.Plugins?.RadioBridge ?? null;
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

  async setOverlayScale(scale: number): Promise<void> {
    await getPlugin()?.setOverlayScale?.({ scale });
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

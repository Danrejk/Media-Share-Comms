import { useCallback, useEffect, useRef, useState } from "react";
import {
  CHAT_ROOM_HISTORY_LIMIT,
  MAX_VIDEO_DURATION_SEC,
  MIN_VIDEO_DURATION_SEC,
  PREBUFFER_LEAD_MS,
} from "@media-share/shared";
import type {
  ActivePresenceStatus,
  AuthResponse,
  ChatMessage,
  LinkPreviewResponse,
  PlaybackPayload,
  QueueEntry,
  RoomMember,
  RoomSummary,
  ServerWsMessage,
  UserPublic,
  VoteSkipState,
} from "@media-share/shared";
import { AuthScreen } from "./components/AuthScreen";
import {
  ChatOverlayWindow,
  WalkieTalkieOverlayStack,
  pushWalkieTalkieOverlayItem,
} from "./components/ChatOverlayWindow";
import type { ActiveMediaJob } from "./components/MediaComposer";
import {
  CreateRoomModal,
  JoinPasswordModal,
  RoomSettingsModal,
  UpdateAvailableModal,
} from "./components/Modals";
import type { PendingUpdateInfo } from "./components/Modals";
import { OverlayWindow } from "./components/OverlayWindow";
import {
  PresenceToastOverlayWindow,
  PresenceToastStack,
} from "./components/PresenceToastStack";
import type {
  PresenceToastItem,
  PresenceToastTone,
} from "./components/PresenceToastStack";
import { ChassisPlate } from "./components/hardware/ChassisPlate";
import { TactileKey } from "./components/hardware/TactileKey";
import { WalkieTalkieShell } from "./components/hardware/WalkieTalkieShell";
import { MediaDeck } from "./components/transceiver/MediaDeck";
import type {
  HandheldLcdTab,
  IncomingDropFile,
  LcdNotice,
  SubmitFilePayload,
  SubmitLinkPayload,
} from "./components/transceiver/MediaDeck";
import { TopFaceplate } from "./components/transceiver/TopFaceplate";
import "./styles/hardware-tokens.css";
import "./styles/hardware-surfaces.css";
import { ApiClientError, apiClient } from "./services/apiClient";
import { nativeBridge } from "./services/nativeBridge";
import type { TrayActionEvent } from "./services/nativeBridge";
import { retroSounds } from "./services/retroSounds";
import {
  applyDocumentTheme,
  clampUiScale,
  clearAuthToken,
  loadAudioSettings,
  loadAuthToken,
  loadLastRoomId,
  loadPresenceStatus,
  loadServerUrl,
  loadSfxVolume,
  loadTheme,
  loadUiScale,
  MAX_UI_SCALE,
  MIN_UI_SCALE,
  saveAudioSettings,
  saveAuthToken,
  saveLastRoomId,
  savePresenceStatus,
  saveServerUrl,
  saveSfxVolume,
  saveUiScale,
} from "./services/storage";
import type { AeroTheme } from "./services/storage";
import { RealtimeWsClient } from "./services/wsClient";
import type { WsConnectionStatus } from "./services/wsClient";
import {
  clampImageDisplaySec,
  resolveAuthenticatedMediaUrl,
  shouldPlayOverlayForEvent,
} from "./utils/mediaLimits";
import { computeTargetPositionMs } from "./utils/playbackSync";

const CHAT_OVERLAY_TTL_MS = 7000;
const CHAT_OVERLAY_EXIT_LEAD_MS = 320;
const HOLOGRAM_OUT_LEAD_MS = 320;

function detectWindowMode():
  | "main"
  | "overlay"
  | "chat-overlay"
  | "toast-overlay" {
  const params = new URLSearchParams(window.location.search);
  const win = params.get("window");
  if (win === "overlay") {
    return "overlay";
  }
  if (win === "chat-overlay") {
    return "chat-overlay";
  }
  if (win === "toast-overlay") {
    return "toast-overlay";
  }
  return "main";
}

function MainApp() {
  const initialAudio = loadAudioSettings();
  const initialPresence = loadPresenceStatus();
  const isTauri = nativeBridge.isTauriRuntime();

  // --- Auth & connection state ---
  const [serverBaseUrl, setServerBaseUrl] = useState<string>(() => loadServerUrl());
  const [token, setToken] = useState<string | null>(() => loadAuthToken());
  const [user, setUser] = useState<UserPublic | null>(null);
  const [restoringSession, setRestoringSession] = useState<boolean>(
    () => loadAuthToken() !== null,
  );
  const [sessionMessage, setSessionMessage] = useState<string | null>(null);

  // --- Audio, SFX, Theme, Presence, Tray & Autostart ---
  const [volume, setVolume] = useState<number>(initialAudio.volume);
  const [muted, setMuted] = useState<boolean>(initialAudio.muted);
  const [sfxVolume, setSfxVolume] = useState<number>(() => loadSfxVolume());
  const [theme] = useState<AeroTheme>(() => loadTheme());
  const [presence, setPresence] = useState<ActivePresenceStatus>(initialPresence);
  const [autostartEnabled, setAutostartEnabled] = useState<boolean>(false);
  const [uiScale, setUiScale] = useState<number>(() => loadUiScale());
  const [contextMenuSupported, setContextMenuSupported] = useState<boolean>(false);
  const [contextMenuEnabled, setContextMenuEnabled] = useState<boolean>(false);
  const [contextMenuTargets, setContextMenuTargets] = useState<string[]>([]);

  // --- Realtime & Room state ---
  const [wsStatus, setWsStatus] = useState<WsConnectionStatus>("disconnected");
  const [clockRttMs, setClockRttMs] = useState<number>(0);
  const [clockOffsetMs, setClockOffsetMs] = useState<number>(0);
  const [rooms, setRooms] = useState<RoomSummary[]>([]);
  const [activeRoom, setActiveRoom] = useState<RoomSummary | null>(null);
  const [members, setMembers] = useState<RoomMember[]>([]);
  const [queue, setQueue] = useState<QueueEntry[]>([]);
  const [nowPlaying, setNowPlaying] = useState<PlaybackPayload | null>(null);
  const [voteSkip, setVoteSkip] = useState<VoteSkipState | null>(null);
  const [voteSkipSubmitting, setVoteSkipSubmitting] = useState<boolean>(false);
  const [cancellingEntryId, setCancellingEntryId] = useState<string | null>(null);
  const [nudgeCooldownSec, setNudgeCooldownSec] = useState<number>(0);
  const [nudgeBusy, setNudgeBusy] = useState<boolean>(false);
  const [isNudgeShaking, setIsNudgeShaking] = useState<boolean>(false);
  const [history, setHistory] = useState<QueueEntry[]>([]);
  const [historyLoading, setHistoryLoading] = useState<boolean>(false);
  const [historyError, setHistoryError] = useState<string | null>(null);
  const [replayingId, setReplayingId] = useState<string | null>(null);
  const [activeJobs, setActiveJobs] = useState<ActiveMediaJob[]>([]);
  const [chatMessages, setChatMessages] = useState<ChatMessage[]>([]);
  const [browserChatOverlayItems, setBrowserChatOverlayItems] = useState<
    ChatMessage[]
  >([]);
  const [toasts, setToasts] = useState<PresenceToastItem[]>([]);
  const [bannerError, setBannerError] = useState<string | null>(null);

  // --- Modals & Updates ---
  const [createRoomOpen, setCreateRoomOpen] = useState(false);
  const [joinPasswordRoom, setJoinPasswordRoom] = useState<RoomSummary | null>(null);
  const [joinPasswordError, setJoinPasswordError] = useState<string | null>(null);
  const [joinPasswordSubmitting, setJoinPasswordSubmitting] = useState(false);
  const [roomSettingsOpen, setRoomSettingsOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [activeTab, setActiveTab] = useState<HandheldLcdTab>("media");
  const [mediaSubmitting, setMediaSubmitting] = useState(false);
  const [transientNotice, setTransientNotice] = useState<string | null>(null);
  const transientNoticeTimerRef = useRef<number | null>(null);
  const [incomingDropFile, setIncomingDropFile] = useState<IncomingDropFile | null>(
    null,
  );
  const dropFileSeqRef = useRef(0);
  const [isDraggingFile, setIsDraggingFile] = useState(false);
  const dragDepthRef = useRef(0);
  const [pendingUpdate, setPendingUpdate] = useState<PendingUpdateInfo | null>(null);
  const [checkingUpdate, setCheckingUpdate] = useState(false);
  const [updateFeedback, setUpdateFeedback] = useState<string | null>(null);

  // --- Mutable refs for WS & Tray listeners ---
  const wsClientRef = useRef<RealtimeWsClient | null>(null);
  const serverBaseUrlRef = useRef(serverBaseUrl);
  const tokenRef = useRef(token);
  const userRef = useRef(user);
  const activeRoomIdRef = useRef<string | null>(null);
  const presenceRef = useRef<ActivePresenceStatus>(presence);
  const audioRef = useRef({ volume, muted });
  const clockOffsetRef = useRef<number>(0);
  const overlayHideTimerRef = useRef<number | null>(null);
  const overlayHologramOutTimerRef = useRef<number | null>(null);
  const hologramOutPlayedForEntryIdRef = useRef<string | null>(null);
  const nudgeShakeTimerRef = useRef<number | null>(null);
  const updateFeedbackTimerRef = useRef<number | null>(null);
  const startupUpdateCheckedForUserRef = useRef<string | null>(null);
  const browserChatOverlayTimersRef = useRef<Map<string, number>>(new Map());
  const chatOverlayOutTimersRef = useRef<Map<string, number>>(new Map());
  const chatOverlayIdsRef = useRef<string[]>([]);
  const activeOverlayEntryIdRef = useRef<string | null>(null);
  const overlayCommandChainRef = useRef<Promise<void>>(Promise.resolve());

  serverBaseUrlRef.current = serverBaseUrl;
  tokenRef.current = token;
  userRef.current = user;
  activeRoomIdRef.current = activeRoom?.id ?? null;
  presenceRef.current = presence;
  audioRef.current = { volume, muted };

  const enqueueOverlayTask = useCallback((task: () => Promise<void>) => {
    overlayCommandChainRef.current = overlayCommandChainRef.current
      .then(task)
      .catch(() => {
        // Keep the overlay command chain alive even if an individual IPC call fails.
      });
  }, []);

  const clearOverlayHideTimer = useCallback(() => {
    if (overlayHideTimerRef.current !== null) {
      window.clearTimeout(overlayHideTimerRef.current);
      overlayHideTimerRef.current = null;
    }
    if (overlayHologramOutTimerRef.current !== null) {
      window.clearTimeout(overlayHologramOutTimerRef.current);
      overlayHologramOutTimerRef.current = null;
    }
  }, []);

  const playHologramOutOnce = useCallback((entryId: string | null) => {
    if (!entryId || hologramOutPlayedForEntryIdRef.current === entryId) {
      return;
    }
    hologramOutPlayedForEntryIdRef.current = entryId;
    retroSounds.playHologramOut();
  }, []);

  const clearChatOverlayOutTimers = useCallback(() => {
    for (const timerId of chatOverlayOutTimersRef.current.values()) {
      window.clearTimeout(timerId);
    }
    chatOverlayOutTimersRef.current.clear();
    chatOverlayIdsRef.current = [];
  }, []);

  const scheduleChatOverlayExitSound = useCallback((messageId: string) => {
    const prevIds = chatOverlayIdsRef.current;
    const nextIds = prevIds.includes(messageId)
      ? prevIds.slice(-4)
      : [...prevIds, messageId].slice(-4);
    chatOverlayIdsRef.current = nextIds;

    const activeIdSet = new Set(nextIds);
    for (const [id, timerId] of chatOverlayOutTimersRef.current.entries()) {
      if (!activeIdSet.has(id)) {
        window.clearTimeout(timerId);
        chatOverlayOutTimersRef.current.delete(id);
      }
    }

    const existingTimer = chatOverlayOutTimersRef.current.get(messageId);
    if (existingTimer !== undefined) {
      window.clearTimeout(existingTimer);
    }

    const delayMs = Math.max(0, CHAT_OVERLAY_TTL_MS - CHAT_OVERLAY_EXIT_LEAD_MS);
    const timerId = window.setTimeout(() => {
      chatOverlayOutTimersRef.current.delete(messageId);
      chatOverlayIdsRef.current = chatOverlayIdsRef.current.filter(
        (id) => id !== messageId,
      );
      if (presenceRef.current !== "afk") {
        retroSounds.playMessageOut();
      }
    }, delayMs);

    chatOverlayOutTimersRef.current.set(messageId, timerId);
  }, []);

  const clearAllChatOverlays = useCallback(() => {
    clearChatOverlayOutTimers();
    for (const timerId of browserChatOverlayTimersRef.current.values()) {
      window.clearTimeout(timerId);
    }
    browserChatOverlayTimersRef.current.clear();
    setBrowserChatOverlayItems([]);
    void nativeBridge.hideChatOverlay();
  }, [clearChatOverlayOutTimers]);

  const pushBrowserChatOverlay = useCallback((message: ChatMessage) => {
    setBrowserChatOverlayItems((prev) => {
      const next = pushWalkieTalkieOverlayItem(prev, message, 4);
      const nextIds = new Set(next.map((item) => item.id));
      for (const [id, timerId] of browserChatOverlayTimersRef.current.entries()) {
        if (!nextIds.has(id)) {
          window.clearTimeout(timerId);
          browserChatOverlayTimersRef.current.delete(id);
        }
      }
      return next;
    });

    const existingTimer = browserChatOverlayTimersRef.current.get(message.id);
    if (existingTimer !== undefined) {
      window.clearTimeout(existingTimer);
    }

    const timerId = window.setTimeout(() => {
      browserChatOverlayTimersRef.current.delete(message.id);
      setBrowserChatOverlayItems((prev) =>
        prev.filter((item) => item.id !== message.id),
      );
    }, CHAT_OVERLAY_TTL_MS);

    browserChatOverlayTimersRef.current.set(message.id, timerId);
  }, []);

  const stopOverlayNow = useCallback(() => {
    clearOverlayHideTimer();
    const activeEntryId = activeOverlayEntryIdRef.current;
    activeOverlayEntryIdRef.current = null;
    playHologramOutOnce(activeEntryId);
    enqueueOverlayTask(async () => {
      await nativeBridge.sendOverlayCommand({ type: "stop" });
      await nativeBridge.hideOverlay();
    });
  }, [clearOverlayHideTimer, enqueueOverlayTask, playHologramOutOnce]);

  const scheduleOverlayCompletionCleanup = useCallback(
    (payload: PlaybackPayload, overlayVisible: boolean) => {
      clearOverlayHideTimer();
      if (overlayVisible) {
        activeOverlayEntryIdRef.current = payload.queueEntryId;
      }
      const elapsedMs = computeTargetPositionMs(
        payload.startAtMs,
        clockOffsetRef.current,
        Date.now(),
      );
      const remainingMs = Math.max(0, payload.durationMs - elapsedMs);

      if (overlayVisible) {
        const outDelayMs = Math.max(0, remainingMs - HOLOGRAM_OUT_LEAD_MS);
        overlayHologramOutTimerRef.current = window.setTimeout(() => {
          overlayHologramOutTimerRef.current = null;
          if (activeOverlayEntryIdRef.current === payload.queueEntryId) {
            playHologramOutOnce(payload.queueEntryId);
          }
        }, outDelayMs);
      }

      overlayHideTimerRef.current = window.setTimeout(() => {
        overlayHideTimerRef.current = null;
        if (
          overlayVisible &&
          activeOverlayEntryIdRef.current === payload.queueEntryId
        ) {
          activeOverlayEntryIdRef.current = null;
          playHologramOutOnce(payload.queueEntryId);
          enqueueOverlayTask(async () => {
            await nativeBridge.hideOverlay(payload.queueEntryId);
          });
        }
        setNowPlaying((prev) =>
          prev?.queueEntryId === payload.queueEntryId ? null : prev,
        );
        setVoteSkip((prev) =>
          prev?.queueEntryId === payload.queueEntryId ? null : prev,
        );
      }, remainingMs + 250);
    },
    [clearOverlayHideTimer, enqueueOverlayTask, playHologramOutOnce],
  );

  const buildAuthenticatedPayload = useCallback(
    (payload: PlaybackPayload): PlaybackPayload => {
      const currentToken = tokenRef.current ?? "";
      return {
        ...payload,
        mediaUrl: resolveAuthenticatedMediaUrl(
          serverBaseUrlRef.current,
          payload.mediaUrl,
          currentToken,
        ),
      };
    },
    [],
  );

  const dispatchOverlayPrepare = useCallback(
    (payload: PlaybackPayload) => {
      if (
        !shouldPlayOverlayForEvent(
          presenceRef.current,
          activeRoomIdRef.current,
          payload.roomId,
        )
      ) {
        return;
      }
      clearOverlayHideTimer();
      const authedPayload = buildAuthenticatedPayload(payload);
      const isNewOverlayClip =
        activeOverlayEntryIdRef.current !== payload.queueEntryId;
      activeOverlayEntryIdRef.current = payload.queueEntryId;
      if (isNewOverlayClip) {
        hologramOutPlayedForEntryIdRef.current = null;
        retroSounds.playHologramIn();
      }
      const prepareFallbackMs = PREBUFFER_LEAD_MS + payload.durationMs + 2500;
      overlayHologramOutTimerRef.current = window.setTimeout(() => {
        overlayHologramOutTimerRef.current = null;
        if (activeOverlayEntryIdRef.current === payload.queueEntryId) {
          playHologramOutOnce(payload.queueEntryId);
        }
      }, Math.max(0, PREBUFFER_LEAD_MS + payload.durationMs - HOLOGRAM_OUT_LEAD_MS));
      overlayHideTimerRef.current = window.setTimeout(() => {
        overlayHideTimerRef.current = null;
        if (activeOverlayEntryIdRef.current === payload.queueEntryId) {
          activeOverlayEntryIdRef.current = null;
          playHologramOutOnce(payload.queueEntryId);
          setNowPlaying((prev) =>
            prev?.queueEntryId === payload.queueEntryId ? null : prev,
          );
          setVoteSkip((prev) =>
            prev?.queueEntryId === payload.queueEntryId ? null : prev,
          );
          enqueueOverlayTask(async () => {
            await nativeBridge.hideOverlay(payload.queueEntryId);
          });
        }
      }, prepareFallbackMs);
      enqueueOverlayTask(async () => {
        await nativeBridge.showOverlay(authedPayload);
        await nativeBridge.sendOverlayCommand({
          type: "set_audio",
          volume: audioRef.current.volume,
          muted: audioRef.current.muted,
        });
      });
    },
    [
      buildAuthenticatedPayload,
      clearOverlayHideTimer,
      enqueueOverlayTask,
      playHologramOutOnce,
    ],
  );

  const dispatchOverlayStart = useCallback(
    (payload: PlaybackPayload) => {
      const canPlayOverlay = shouldPlayOverlayForEvent(
        presenceRef.current,
        activeRoomIdRef.current,
        payload.roomId,
      );
      const alreadyPrepared = activeOverlayEntryIdRef.current === payload.queueEntryId;
      scheduleOverlayCompletionCleanup(payload, canPlayOverlay);
      if (!canPlayOverlay) {
        return;
      }
      if (!alreadyPrepared) {
        hologramOutPlayedForEntryIdRef.current = null;
        retroSounds.playHologramIn();
      }
      const authedPayload = buildAuthenticatedPayload(payload);
      const offsetMs = clockOffsetRef.current;
      enqueueOverlayTask(async () => {
        if (!alreadyPrepared) {
          await nativeBridge.showOverlay(authedPayload);
        }
        await nativeBridge.sendOverlayCommand({
          type: "set_audio",
          volume: audioRef.current.volume,
          muted: audioRef.current.muted,
        });
        await nativeBridge.sendOverlayCommand({
          type: "start",
          payload: authedPayload,
          clockOffsetMs: offsetMs,
        });
      });
    },
    [buildAuthenticatedPayload, enqueueOverlayTask, scheduleOverlayCompletionCleanup],
  );

  const pushPresenceToast = useCallback(
    (username: string, subtitle: string, tone: PresenceToastTone = "online") => {
      const id = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      const toast: PresenceToastItem = { id, username, subtitle, tone };
      if (isTauri) {
        void nativeBridge.pushPresenceToast(toast);
        return;
      }
      setToasts((prev) => [...prev.slice(-3), toast]);
      window.setTimeout(() => {
        setToasts((prev) => prev.filter((item) => item.id !== id));
      }, 5200);
    },
    [isTauri],
  );

  const triggerNudgeShake = useCallback(() => {
    if (nudgeShakeTimerRef.current !== null) {
      window.clearTimeout(nudgeShakeTimerRef.current);
      nudgeShakeTimerRef.current = null;
    }
    setIsNudgeShaking(false);
    window.requestAnimationFrame(() => {
      setIsNudgeShaking(true);
      nudgeShakeTimerRef.current = window.setTimeout(() => {
        setIsNudgeShaking(false);
        nudgeShakeTimerRef.current = null;
      }, 650);
    });
  }, []);

  const applyAudio = useCallback((nextVolume: number, nextMuted: boolean) => {
    const clampedVol = Math.max(0, Math.min(1, nextVolume));
    setVolume(clampedVol);
    setMuted(nextMuted);
    audioRef.current = { volume: clampedVol, muted: nextMuted };
    saveAudioSettings({ volume: clampedVol, muted: nextMuted });
    void nativeBridge.setVolumeInTray(clampedVol, nextMuted);
    void nativeBridge.sendOverlayCommand({
      type: "set_audio",
      volume: clampedVol,
      muted: nextMuted,
    });
  }, []);

  const applySfxVolume = useCallback((nextSfxVolume: number) => {
    const clamped = Math.max(0, Math.min(1, nextSfxVolume));
    setSfxVolume(clamped);
    saveSfxVolume(clamped);
    retroSounds.setSfxVolume(clamped);
  }, []);

  const applyUiScale = useCallback((nextScale: number) => {
    const clamped = clampUiScale(nextScale);
    setUiScale(clamped);
    saveUiScale(clamped);
    void nativeBridge.setUiScale(clamped).catch(() => {
      // Ignore scale application errors outside desktop runtime.
    });
  }, []);

  const applyPresence = useCallback(
    (nextPresence: ActivePresenceStatus) => {
      setPresence(nextPresence);
      presenceRef.current = nextPresence;
      savePresenceStatus(nextPresence);
      void nativeBridge.setPresenceInTray(nextPresence);
      wsClientRef.current?.send({
        type: "presence:set",
        status: nextPresence,
      });

      if (nextPresence === "afk") {
        stopOverlayNow();
        clearAllChatOverlays();
      }
    },
    [clearAllChatOverlays, stopOverlayNow],
  );

  const showUpdateFeedback = useCallback((text: string, durationMs: number) => {
    if (updateFeedbackTimerRef.current !== null) {
      window.clearTimeout(updateFeedbackTimerRef.current);
    }
    setUpdateFeedback(text);
    updateFeedbackTimerRef.current = window.setTimeout(() => {
      setUpdateFeedback(null);
      updateFeedbackTimerRef.current = null;
    }, durationMs);
  }, []);

  const handleCheckForUpdates = useCallback(async () => {
    setCheckingUpdate(true);
    setUpdateFeedback(null);
    try {
      const result = await nativeBridge.checkForUpdates();
      if (result.available && result.version) {
        setPendingUpdate({
          version: result.version,
          notes: result.notes,
          mandatory: false,
        });
      } else {
        showUpdateFeedback("Masz najnowszą wersję", 4000);
      }
    } catch (err: unknown) {
      const rawMessage =
        err instanceof Error
          ? err.message
          : typeof err === "string"
            ? err
            : "";
      const message = rawMessage.trim() || "Błąd sprawdzania aktualizacji";
      showUpdateFeedback(message, 9000);
    } finally {
      setCheckingUpdate(false);
    }
  }, [showUpdateFeedback]);

  // --- Initial SFX, theme, UI scale, tray & autostart sync on mount ---
  useEffect(() => {
    retroSounds.setSfxVolume(sfxVolume);
  }, [sfxVolume]);

  useEffect(() => {
    if (isTauri) {
      void nativeBridge
        .getUiScale()
        .then((scale) => {
          const clamped = clampUiScale(scale);
          setUiScale(clamped);
          saveUiScale(clamped);
        })
        .catch(() => {
          // Ignore UI scale read failures and keep local fallback.
        });
    } else if (typeof document !== "undefined" && document.documentElement) {
      document.documentElement.style.zoom = String(clampUiScale(loadUiScale()));
    }
  }, [isTauri]);

  useEffect(() => {
    if (!isTauri) {
      return;
    }
    const handleUiScaleKeyDown = (event: KeyboardEvent) => {
      if (!(event.ctrlKey || event.metaKey) || event.altKey) {
        return;
      }
      if (event.key === "-" || event.key === "_") {
        event.preventDefault();
        applyUiScale(uiScale - 0.05);
      } else if (event.key === "=" || event.key === "+") {
        event.preventDefault();
        applyUiScale(uiScale + 0.05);
      } else if (event.key === "0") {
        event.preventDefault();
        applyUiScale(1);
      }
    };
    window.addEventListener("keydown", handleUiScaleKeyDown);
    return () => {
      window.removeEventListener("keydown", handleUiScaleKeyDown);
    };
  }, [isTauri, uiScale, applyUiScale]);

  useEffect(() => {
    applyDocumentTheme(theme);
  }, [theme]);

  useEffect(() => {
    if (nudgeCooldownSec <= 0) {
      return;
    }
    const timer = window.setInterval(() => {
      setNudgeCooldownSec((prev) => (prev > 1 ? prev - 1 : 0));
    }, 1000);
    return () => {
      window.clearInterval(timer);
    };
  }, [nudgeCooldownSec > 0]);

  useEffect(() => {
    return () => {
      if (nudgeShakeTimerRef.current !== null) {
        window.clearTimeout(nudgeShakeTimerRef.current);
      }
      if (updateFeedbackTimerRef.current !== null) {
        window.clearTimeout(updateFeedbackTimerRef.current);
      }
      if (transientNoticeTimerRef.current !== null) {
        window.clearTimeout(transientNoticeTimerRef.current);
      }
      for (const timerId of browserChatOverlayTimersRef.current.values()) {
        window.clearTimeout(timerId);
      }
      browserChatOverlayTimersRef.current.clear();
      for (const timerId of chatOverlayOutTimersRef.current.values()) {
        window.clearTimeout(timerId);
      }
      chatOverlayOutTimersRef.current.clear();
      chatOverlayIdsRef.current = [];
    };
  }, []);

  // --- Silent startup update check 5s after authentication in Tauri ---
  useEffect(() => {
    if (!isTauri || !user?.id) {
      return;
    }
    if (startupUpdateCheckedForUserRef.current === user.id) {
      return;
    }

    let cancelled = false;
    const timer = window.setTimeout(() => {
      startupUpdateCheckedForUserRef.current = user.id;
      void nativeBridge
        .checkForUpdates()
        .then((result) => {
          if (!cancelled && result.available && result.version) {
            setPendingUpdate((prev) =>
                prev ?? {
                  version: result.version!,
                  notes: result.notes,
                  mandatory: false,
                },
            );
          }
        })
        .catch(() => {
          // Silently ignore startup update errors.
        });
    }, 5000);

    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [isTauri, user?.id]);

  useEffect(() => {
    void nativeBridge.setVolumeInTray(audioRef.current.volume, audioRef.current.muted);
    void nativeBridge.setPresenceInTray(presenceRef.current);

    if (isTauri) {
      void nativeBridge
        .getAutostartEnabled()
        .then((enabled) => setAutostartEnabled(enabled))
        .catch(() => {
          // Ignore if autostart plugin is unavailable.
        });
      void nativeBridge
        .getContextMenuStatus()
        .then((status) => {
          setContextMenuSupported(status.supported);
          setContextMenuEnabled(status.enabled);
          setContextMenuTargets(status.targets);
        })
        .catch(() => {
          // Ignore if context menu status command is unavailable.
        });
    }
  }, [isTauri]);

  useEffect(() => {
    if (!isTauri) {
      return;
    }
    if (token && serverBaseUrl && activeRoom?.id) {
      void nativeBridge
        .syncQuickSendSession({
          serverUrl: serverBaseUrl,
          token,
          roomId: activeRoom.id,
          roomName: activeRoom.name,
        })
        .catch(() => {
          // Ignore quick-send session sync errors outside Tauri runtime.
        });
    } else {
      void nativeBridge.clearQuickSendSession().catch(() => {
        // Ignore cleanup errors.
      });
    }
  }, [isTauri, token, serverBaseUrl, activeRoom?.id, activeRoom?.name]);

  // --- Two-way system tray action listener ---
  useEffect(() => {
    const handleTrayAction = (action: TrayActionEvent) => {
      switch (action.type) {
        case "toggle_mute": {
          applyAudio(audioRef.current.volume, !audioRef.current.muted);
          break;
        }
        case "set_presence": {
          applyPresence(action.status);
          break;
        }
        case "check_updates": {
          void handleCheckForUpdates();
          break;
        }
        case "focus_main": {
          window.focus();
          break;
        }
      }
    };

    const unsubscribe = nativeBridge.onTrayAction(handleTrayAction);
    return unsubscribe;
  }, [applyAudio, applyPresence, handleCheckForUpdates]);

  // --- Automatic session restoration on startup ---
  useEffect(() => {
    const savedToken = loadAuthToken();
    if (!savedToken) {
      setRestoringSession(false);
      return;
    }
    const savedUrl = loadServerUrl();
    let cancelled = false;

    void apiClient
      .getMe(savedUrl, savedToken)
      .then((me) => {
        if (cancelled) {
          return;
        }
        setServerBaseUrl(savedUrl);
        setToken(savedToken);
        setUser(me.user);
        setSessionMessage(null);
      })
      .catch((err: unknown) => {
        if (cancelled) {
          return;
        }
        if (err instanceof ApiClientError && err.status === 401) {
          clearAuthToken();
          setToken(null);
          setUser(null);
          setSessionMessage("Zapisana sesja wygasła — zaloguj się ponownie.");
        } else {
          setUser(null);
          setSessionMessage(
            "Nie udało się automatycznie połączyć z serwerem. Zaloguj się ręcznie.",
          );
        }
      })
      .finally(() => {
        if (!cancelled) {
          setRestoringSession(false);
        }
      });

    return () => {
      cancelled = true;
    };
  }, []);

  const refreshRoomsList = useCallback(async (): Promise<RoomSummary[]> => {
    const currentToken = tokenRef.current;
    if (!currentToken) {
      return [];
    }
    const res = await apiClient.listRooms(serverBaseUrlRef.current, currentToken);
    setRooms(res.rooms);
    return res.rooms;
  }, []);

  const fetchRoomHistory = useCallback(async (roomId: string) => {
    const currentToken = tokenRef.current;
    if (!currentToken) {
      return;
    }
    setHistoryLoading(true);
    setHistoryError(null);
    try {
      const res = await apiClient.getRoomHistory(
        serverBaseUrlRef.current,
        currentToken,
        roomId,
        30,
      );
      setHistory(res.items);
    } catch (err) {
      setHistoryError(
        err instanceof ApiClientError
          ? err.message
          : "Nie udało się pobrać historii pokoju.",
      );
    } finally {
      setHistoryLoading(false);
    }
  }, []);

  const performJoinRoom = useCallback(
    async (roomId: string, password?: string) => {
      const currentToken = tokenRef.current;
      if (!currentToken) {
        return;
      }
      const previousRoomId = activeRoomIdRef.current;
      const joined = await apiClient.joinRoom(
        serverBaseUrlRef.current,
        currentToken,
        roomId,
        password ? { password } : {},
      );

      if (previousRoomId && previousRoomId !== roomId) {
        wsClientRef.current?.send({
          type: "room:leave",
          roomId: previousRoomId,
        });
        stopOverlayNow();
        clearAllChatOverlays();
        retroSounds.playRoomSwitch();
      }

      setActiveRoom(joined.room);
      setMembers(joined.members);
      setQueue([]);
      setNowPlaying(null);
      setVoteSkip(null);
      setNudgeCooldownSec(0);
      setHistory([]);
      setChatMessages([]);
      saveLastRoomId(joined.room.id);

      setRooms((prev) => {
        const exists = prev.some((r) => r.id === joined.room.id);
        return exists
          ? prev.map((r) => (r.id === joined.room.id ? joined.room : r))
          : [...prev, joined.room];
      });

      wsClientRef.current?.send({
        type: "room:join",
        roomId: joined.room.id,
        password,
      });

      void fetchRoomHistory(joined.room.id);
    },
    [clearAllChatOverlays, fetchRoomHistory, stopOverlayNow],
  );

  // --- Realtime WebSocket connection lifecycle ---
  useEffect(() => {
    if (!user || !token) {
      wsClientRef.current?.disconnect();
      wsClientRef.current = null;
      return;
    }

    const handleWsMessage = (msg: ServerWsMessage) => {
      switch (msg.type) {
        case "auth:ok": {
          setUser(msg.user);
          wsClientRef.current?.send({
            type: "presence:set",
            status: presenceRef.current,
          });
          void refreshRoomsList()
            .then((listed) => {
              const savedRoomId = loadLastRoomId();
              const savedRoom = savedRoomId
                ? listed.find((r) => r.id === savedRoomId && !r.hasPassword)
                : undefined;
              const targetRoomId =
                activeRoomIdRef.current ??
                savedRoom?.id ??
                msg.defaultRoomId;
              return performJoinRoom(targetRoomId);
            })
            .catch((err: unknown) => {
              if (err instanceof ApiClientError) {
                setBannerError(err.message);
              }
            });
          break;
        }

        case "room:state": {
          setActiveRoom(msg.room);
          setMembers(msg.members);
          setQueue(msg.queue);
          setNowPlaying(msg.nowPlaying);
          setVoteSkip(msg.voteSkip ?? null);
          setChatMessages((msg.chatMessages ?? []).slice(-CHAT_ROOM_HISTORY_LIMIT));
          saveLastRoomId(msg.room.id);
          setRooms((prev) => {
            const exists = prev.some((r) => r.id === msg.room.id);
            return exists
              ? prev.map((r) => (r.id === msg.room.id ? msg.room : r))
              : [...prev, msg.room];
          });

          if (msg.nowPlaying) {
            const elapsedMs = computeTargetPositionMs(
              msg.nowPlaying.startAtMs,
              clockOffsetRef.current,
              Date.now(),
            );
            if (elapsedMs < msg.nowPlaying.durationMs - 500) {
              dispatchOverlayStart(msg.nowPlaying);
            } else {
              stopOverlayNow();
            }
          } else {
            stopOverlayNow();
          }
          break;
        }

        case "queue:state": {
          if (msg.roomId === activeRoomIdRef.current) {
            setQueue(msg.queue);
          }
          break;
        }

        case "presence:update": {
          setMembers((prev) =>
            prev.map((member) =>
              member.userId === msg.userId
                ? { ...member, status: msg.status }
                : member,
            ),
          );
          if (
            msg.notifyToast &&
            userRef.current &&
            msg.userId !== userRef.current.id
          ) {
            if (msg.status === "offline") {
              retroSounds.playBuddyOffline();
              pushPresenceToast(msg.username, "wyszedł(a) offline.", "offline");
            } else {
              retroSounds.playBuddyOnline();
              pushPresenceToast(
                msg.username,
                "właśnie dołączył(a) online!",
                "online",
              );
            }
          }
          void refreshRoomsList().catch(() => {
            // Silent background room count refresh.
          });
          break;
        }

        case "playback:prepare": {
          if (msg.roomId === activeRoomIdRef.current) {
            setNowPlaying(msg);
            setVoteSkip(null);
            dispatchOverlayPrepare(msg);
          }
          break;
        }

        case "playback:start": {
          if (msg.roomId === activeRoomIdRef.current) {
            setNowPlaying(msg);
            dispatchOverlayStart(msg);
          }
          break;
        }

        case "playback:skip": {
          if (msg.roomId === activeRoomIdRef.current) {
            setVoteSkip(null);
            setNowPlaying((prev) => {
              if (!prev || prev.queueEntryId === msg.queueEntryId) {
                stopOverlayNow();
                return null;
              }
              return prev;
            });
            void fetchRoomHistory(msg.roomId);
          }
          break;
        }

        case "playback:clear": {
          if (msg.roomId === activeRoomIdRef.current) {
            setNowPlaying(null);
            setVoteSkip(null);
            setQueue([]);
            stopOverlayNow();
            void fetchRoomHistory(msg.roomId);
          }
          break;
        }

        case "playback:vote_skip_state": {
          if (msg.roomId === activeRoomIdRef.current) {
            setVoteSkip({
              roomId: msg.roomId,
              queueEntryId: msg.queueEntryId,
              votes: msg.votes,
              required: msg.required,
              voterUserIds: msg.voterUserIds,
            });
          }
          break;
        }

        case "room:nudge": {
          if (
            msg.roomId === activeRoomIdRef.current &&
            presenceRef.current !== "afk"
          ) {
            triggerNudgeShake();
            retroSounds.playPtt();
            pushPresenceToast(msg.from.username, "szturchnął(a) pokój!", "nudge");
          }
          break;
        }

        case "chat:message": {
          if (msg.message.roomId === activeRoomIdRef.current) {
            setChatMessages((prev) => {
              if (prev.some((existing) => existing.id === msg.message.id)) {
                return prev;
              }
              return [...prev, msg.message].slice(-CHAT_ROOM_HISTORY_LIMIT);
            });
            if (presenceRef.current !== "afk") {
              retroSounds.playMessageIn();
              scheduleChatOverlayExitSound(msg.message.id);
              if (isTauri) {
                void nativeBridge.pushChatOverlayMessage(msg.message);
              } else {
                pushBrowserChatOverlay(msg.message);
              }
            }
          }
          break;
        }

        case "media:status": {
          const nextJob: ActiveMediaJob = {
            jobId: msg.jobId,
            roomId: msg.roomId,
            status: msg.status,
            stage: msg.stage,
            title: msg.title,
            errorMessage: msg.errorMessage,
            updatedAtMs: Date.now(),
          };
          setActiveJobs((prev) => {
            const exists = prev.some((j) => j.jobId === msg.jobId);
            if (exists) {
              return prev.map((j) =>
                j.jobId === msg.jobId ? { ...j, ...nextJob, title: nextJob.title ?? j.title } : j,
              );
            }
            return [nextJob, ...prev].slice(0, 5);
          });

          if (msg.status === "ready" || msg.stage === "enqueued") {
            retroSounds.playSuccess();
            window.setTimeout(() => {
              setActiveJobs((prev) => prev.filter((j) => j.jobId !== msg.jobId));
            }, 5000);
          } else if (msg.status === "failed") {
            retroSounds.playErrorBonk();
          }
          break;
        }

        case "client:update_available": {
          setPendingUpdate({
            version: msg.version,
            notes: msg.notes,
            mandatory: msg.mandatory,
          });
          break;
        }

        case "sync:pong": {
          // Handled inside RealtimeWsClient via onClockSync.
          break;
        }

        case "error": {
          retroSounds.playErrorBonk();
          setBannerError(msg.message);
          if (
            msg.code.toUpperCase().includes("KICK") ||
            msg.code.toUpperCase().includes("BAN")
          ) {
            stopOverlayNow();
            clearAllChatOverlays();
            void refreshRoomsList().catch(() => {
              // Ignore secondary refresh error.
            });
          }
          break;
        }
      }
    };

    const client = new RealtimeWsClient(serverBaseUrl, token, {
      onStatusChange: (status) => setWsStatus(status),
      onMessage: handleWsMessage,
      onClockSync: (offsetMs, rttMs) => {
        clockOffsetRef.current = offsetMs;
        setClockOffsetMs(offsetMs);
        setClockRttMs(rttMs);
      },
    });

    wsClientRef.current = client;
    client.connect();

    return () => {
      client.disconnect();
      if (wsClientRef.current === client) {
        wsClientRef.current = null;
      }
      clearOverlayHideTimer();
    };
  }, [
    user?.id,
    token,
    serverBaseUrl,
    isTauri,
    clearAllChatOverlays,
    clearOverlayHideTimer,
    dispatchOverlayPrepare,
    dispatchOverlayStart,
    fetchRoomHistory,
    performJoinRoom,
    pushBrowserChatOverlay,
    pushPresenceToast,
    refreshRoomsList,
    scheduleChatOverlayExitSound,
    stopOverlayNow,
    triggerNudgeShake,
  ]);

  // --- Handlers ---
  function handleAuthenticated(normalizedUrl: string, auth: AuthResponse) {
    saveServerUrl(normalizedUrl);
    saveAuthToken(auth.token);
    setServerBaseUrl(normalizedUrl);
    setToken(auth.token);
    setUser(auth.user);
    setSessionMessage(null);
    setBannerError(null);
  }

  async function handleLogout() {
    const currentToken = tokenRef.current;
    stopOverlayNow();
    clearAllChatOverlays();
    setToasts([]);
    void nativeBridge.hidePresenceToastOverlay();
    wsClientRef.current?.disconnect();
    wsClientRef.current = null;

    if (currentToken) {
      void apiClient.logout(serverBaseUrlRef.current, currentToken).catch(() => {
        // Ignore network errors during logout.
      });
    }

    startupUpdateCheckedForUserRef.current = null;
    clearAuthToken();
    if (isTauri) {
      void nativeBridge.clearQuickSendSession().catch(() => {
        // Ignore cleanup errors.
      });
    }
    setToken(null);
    setUser(null);
    setRooms([]);
    setActiveRoom(null);
    setMembers([]);
    setQueue([]);
    setNowPlaying(null);
    setVoteSkip(null);
    setNudgeCooldownSec(0);
    setClockOffsetMs(0);
    setHistory([]);
    setChatMessages([]);
    setActiveJobs([]);
    setBannerError(null);
  }

  function handleSendChatMessage(text: string): boolean {
    const roomId = activeRoomIdRef.current;
    const trimmed = text.trim();
    if (!roomId || !trimmed || !wsClientRef.current) {
      return false;
    }
    return wsClientRef.current.send({
      type: "chat:send",
      roomId,
      text: trimmed,
    });
  }

  function handleSelectRoom(room: RoomSummary) {
    if (activeRoom?.id === room.id) {
      return;
    }
    setBannerError(null);
    if (room.hasPassword) {
      setJoinPasswordRoom(room);
      setJoinPasswordError(null);
      return;
    }
    void performJoinRoom(room.id).catch((err: unknown) => {
      retroSounds.playErrorBonk();
      setBannerError(
        err instanceof ApiClientError
          ? err.message
          : "Nie udało się dołączyć do pokoju.",
      );
    });
  }

  async function handleSubmitRoomPassword(password: string) {
    if (!joinPasswordRoom) {
      return;
    }
    setJoinPasswordSubmitting(true);
    setJoinPasswordError(null);
    try {
      await performJoinRoom(joinPasswordRoom.id, password);
      setJoinPasswordRoom(null);
    } catch (err) {
      retroSounds.playErrorBonk();
      setJoinPasswordError(
        err instanceof ApiClientError
          ? err.message
          : "Nieprawidłowe hasło pokoju.",
      );
    } finally {
      setJoinPasswordSubmitting(false);
    }
  }

  async function handleModSkip(queueEntryId?: string) {
    if (!activeRoom || !token) {
      return;
    }
    setBannerError(null);
    try {
      await apiClient.modSkip(
        serverBaseUrl,
        token,
        activeRoom.id,
        queueEntryId ? { queueEntryId } : {},
      );
    } catch (err) {
      retroSounds.playErrorBonk();
      setBannerError(
        err instanceof ApiClientError ? err.message : "Błąd pomijania klipu.",
      );
    }
  }

  async function handleModClearQueue() {
    if (!activeRoom || !token) {
      return;
    }
    setBannerError(null);
    try {
      await apiClient.modClearQueue(serverBaseUrl, token, activeRoom.id);
    } catch (err) {
      retroSounds.playErrorBonk();
      setBannerError(
        err instanceof ApiClientError ? err.message : "Błąd czyszczenia kolejki.",
      );
    }
  }

  async function handleKickMember(member: RoomMember) {
    if (!activeRoom || !token) {
      return;
    }
    setBannerError(null);
    try {
      await apiClient.modKick(serverBaseUrl, token, activeRoom.id, {
        userId: member.userId,
      });
      retroSounds.playSuccess();
      setMembers((prev) => prev.filter((m) => m.userId !== member.userId));
    } catch (err) {
      retroSounds.playErrorBonk();
      setBannerError(
        err instanceof ApiClientError ? err.message : "Nie udało się wyrzucić użytkownika.",
      );
    }
  }

  async function handleBanMember(member: RoomMember) {
    if (!activeRoom || !token) {
      return;
    }
    setBannerError(null);
    try {
      await apiClient.modBan(serverBaseUrl, token, activeRoom.id, {
        userId: member.userId,
      });
      retroSounds.playSuccess();
      setMembers((prev) => prev.filter((m) => m.userId !== member.userId));
    } catch (err) {
      retroSounds.playErrorBonk();
      setBannerError(
        err instanceof ApiClientError ? err.message : "Nie udało się zbanować użytkownika.",
      );
    }
  }

  async function handleReplayHistoryItem(entry: QueueEntry) {
    if (!activeRoom || !token) {
      return;
    }
    setReplayingId(entry.id);
    setBannerError(null);
    try {
      if (entry.media.kind === "video") {
        const durationSec = Math.max(
          MIN_VIDEO_DURATION_SEC,
          Math.min(
            MAX_VIDEO_DURATION_SEC,
            activeRoom.maxClipSec,
            Number((entry.media.durationMs / 1000).toFixed(1)),
          ),
        );
        await apiClient.replayHistoryMedia(serverBaseUrl, token, {
          roomId: activeRoom.id,
          source: "upload",
          mediaItemId: entry.media.id,
          startSec: 0,
          endSec: durationSec,
        });
      } else {
        await apiClient.replayHistoryMedia(serverBaseUrl, token, {
          roomId: activeRoom.id,
          source: "upload",
          mediaItemId: entry.media.id,
          displaySec: clampImageDisplaySec(entry.media.durationMs / 1000),
        });
      }
      retroSounds.playMessageOut();
    } catch (err) {
      retroSounds.playErrorBonk();
      setBannerError(
        err instanceof ApiClientError
          ? err.message
          : "Nie udało się ponownie odtworzyć klipu.",
      );
    } finally {
      setReplayingId(null);
    }
  }

  async function handleToggleAutostart(enabled: boolean) {
    setAutostartEnabled(enabled);
    try {
      await nativeBridge.setAutostartEnabled(enabled);
      retroSounds.playClick();
    } catch {
      setAutostartEnabled(!enabled);
      retroSounds.playErrorBonk();
      setBannerError("Nie udało się zmienić ustawienia autostartu.");
    }
  }

  async function handleToggleContextMenu(enabled: boolean) {
    setContextMenuEnabled(enabled);
    try {
      const status = await nativeBridge.setContextMenuEnabled(enabled);
      setContextMenuSupported(status.supported);
      setContextMenuEnabled(status.enabled);
      setContextMenuTargets(status.targets);
      retroSounds.playClick();
    } catch (err) {
      setContextMenuEnabled(!enabled);
      retroSounds.playErrorBonk();
      const message =
        err instanceof Error && err.message.trim().length > 0
          ? err.message
          : "Nie udało się zmienić ustawienia menu kontekstowego PPM.";
      setBannerError(message);
    }
  }

  async function handleCancelQueueEntry(queueEntryId: string) {
    if (!activeRoom || !token) {
      return;
    }
    setCancellingEntryId(queueEntryId);
    setBannerError(null);
    try {
      await apiClient.cancelQueueEntry(
        serverBaseUrl,
        token,
        activeRoom.id,
        queueEntryId,
      );
      setQueue((prev) => prev.filter((item) => item.id !== queueEntryId));
    } catch (err) {
      retroSounds.playErrorBonk();
      setBannerError(
        err instanceof ApiClientError
          ? err.message
          : "Nie udało się anulować klipu w kolejce.",
      );
    } finally {
      setCancellingEntryId(null);
    }
  }

  async function handleVoteSkip() {
    if (!activeRoom || !token || !user || !nowPlaying) {
      return;
    }
    setVoteSkipSubmitting(true);
    setBannerError(null);
    try {
      const result = await apiClient.voteSkip(
        serverBaseUrl,
        token,
        activeRoom.id,
        { queueEntryId: nowPlaying.queueEntryId },
      );
      if (result.skipped) {
        setVoteSkip(null);
      } else {
        setVoteSkip((prev) => {
          const baseVoters =
            prev && prev.queueEntryId === result.queueEntryId
              ? prev.voterUserIds
              : [];
          const nextVoters = baseVoters.includes(user.id)
            ? baseVoters
            : [...baseVoters, user.id];
          return {
            roomId: result.roomId,
            queueEntryId: result.queueEntryId,
            votes: result.votes,
            required: result.required,
            voterUserIds: nextVoters,
          };
        });
      }
    } catch (err) {
      retroSounds.playErrorBonk();
      setBannerError(
        err instanceof ApiClientError
          ? err.message
          : "Nie udało się oddać głosu na pominięcie.",
      );
    } finally {
      setVoteSkipSubmitting(false);
    }
  }

  async function handleSendNudge() {
    if (!activeRoom || !token || nudgeCooldownSec > 0 || nudgeBusy) {
      return;
    }
    setNudgeBusy(true);
    setBannerError(null);
    try {
      const result = await apiClient.nudgeRoom(
        serverBaseUrl,
        token,
        activeRoom.id,
      );
      retroSounds.playPtt();
      setNudgeCooldownSec(Math.max(1, result.cooldownSec));
    } catch (err) {
      retroSounds.playErrorBonk();
      if (err instanceof ApiClientError && err.status === 429) {
        const retryDetails = err.details;
        const detailsRetry =
          typeof retryDetails === "object" &&
          retryDetails !== null &&
          "retryAfterSec" in retryDetails &&
          typeof retryDetails.retryAfterSec === "number" &&
          Number.isFinite(retryDetails.retryAfterSec)
            ? retryDetails.retryAfterSec
            : undefined;
        const retryAfter = err.retryAfterSec ?? detailsRetry;
        if (retryAfter !== undefined) {
          setNudgeCooldownSec(Math.max(1, Math.ceil(retryAfter)));
        }
        setBannerError(err.message);
      } else {
        setBannerError(
          err instanceof ApiClientError
            ? err.message
            : "Nie udało się wysłać szturchnięcia.",
        );
      }
    } finally {
      setNudgeBusy(false);
    }
  }

  const showTransientNotice = useCallback((text: string, durationMs = 3500) => {
    if (transientNoticeTimerRef.current !== null) {
      window.clearTimeout(transientNoticeTimerRef.current);
    }
    setTransientNotice(text);
    transientNoticeTimerRef.current = window.setTimeout(() => {
      setTransientNotice(null);
      transientNoticeTimerRef.current = null;
    }, durationMs);
  }, []);

  const handlePreviewLink = useCallback(
    async (rawUrl: string): Promise<LinkPreviewResponse> => {
      const currentToken = tokenRef.current;
      if (!currentToken) {
        throw new Error("Brak aktywnej sesji.");
      }
      return apiClient.previewLink(serverBaseUrlRef.current, currentToken, {
        url: rawUrl.trim(),
      });
    },
    [],
  );

  async function handleSubmitLink(payload: SubmitLinkPayload): Promise<boolean> {
    if (!activeRoom || !token || mediaSubmitting) {
      return false;
    }
    const url = payload.url.trim();
    if (!url) {
      return false;
    }
    setMediaSubmitting(true);
    setBannerError(null);
    showTransientNotice("Dodawanie linku do kolejki...", 6000);
    try {
      const roomMax = Math.max(
        MIN_VIDEO_DURATION_SEC,
        Math.min(MAX_VIDEO_DURATION_SEC, activeRoom.maxClipSec),
      );
      const startSec = Math.max(0, payload.startSec);
      const endSec = Math.max(
        startSec + MIN_VIDEO_DURATION_SEC,
        Math.min(startSec + roomMax, payload.endSec),
      );
      await apiClient.enqueueLink(serverBaseUrl, token, {
        roomId: activeRoom.id,
        source: "link",
        url,
        startSec,
        endSec,
        ...(payload.title ? { title: payload.title } : {}),
      });
      retroSounds.playMessageOut();
      showTransientNotice("Dodano link do kolejki.", 3000);
      return true;
    } catch (err) {
      retroSounds.playErrorBonk();
      setTransientNotice(null);
      setBannerError(
        err instanceof ApiClientError
          ? err.message
          : "Nie udało się dodać linku do kolejki.",
      );
      return false;
    } finally {
      setMediaSubmitting(false);
    }
  }

  async function handleUploadFile(payload: SubmitFilePayload): Promise<boolean> {
    if (!activeRoom || !token || mediaSubmitting) {
      return false;
    }
    setMediaSubmitting(true);
    setBannerError(null);
    const displayTitle = payload.title?.trim() || payload.file.name;
    showTransientNotice(`Wysyłanie: ${displayTitle}`, 12000);
    try {
      const isImage = payload.file.type.startsWith("image/");
      const roomMax = Math.max(
        MIN_VIDEO_DURATION_SEC,
        Math.min(MAX_VIDEO_DURATION_SEC, activeRoom.maxClipSec),
      );
      const startSec = Math.max(0, payload.startSec ?? 0);
      const endSec = Math.max(
        startSec + MIN_VIDEO_DURATION_SEC,
        Math.min(startSec + roomMax, payload.endSec ?? roomMax),
      );
      await apiClient.uploadMedia(serverBaseUrl, token, {
        file: payload.file,
        roomId: activeRoom.id,
        ...(payload.title ? { title: payload.title } : {}),
        ...(isImage
          ? { displaySec: clampImageDisplaySec(payload.displaySec ?? 6) }
          : { startSec, endSec }),
      });
      retroSounds.playMessageOut();
      showTransientNotice(`Dodano plik: ${displayTitle}`, 3000);
      return true;
    } catch (err) {
      retroSounds.playErrorBonk();
      setTransientNotice(null);
      setBannerError(
        err instanceof ApiClientError
          ? err.message
          : "Nie udało się przesłać pliku.",
      );
      return false;
    } finally {
      setMediaSubmitting(false);
    }
  }

  // --- Auth screen ---
  if (!user || !token) {
    return (
      <AuthScreen
        initialServerUrl={serverBaseUrl}
        restoringSession={restoringSession}
        sessionMessage={sessionMessage}
        onAuthenticated={handleAuthenticated}
      />
    );
  }

  const isAdmin = user.role === "admin";
  const isRoomOwner = activeRoom !== null && activeRoom.ownerId === user.id;
  const canModerate = isAdmin || isRoomOwner;
  const lcdNotice: LcdNotice | null = bannerError
    ? { kind: "error", text: bannerError }
    : transientNotice
      ? { kind: "info", text: transientNotice }
      : null;

  return (
    <main
      className={isNudgeShaking ? "nudge-shake" : undefined}
      data-window="main"
      onDragEnter={(e) => {
        if (e.dataTransfer.types.includes("Files")) {
          e.preventDefault();
          dragDepthRef.current += 1;
          setIsDraggingFile(true);
        }
      }}
      onDragOver={(e) => {
        if (e.dataTransfer.types.includes("Files")) {
          e.preventDefault();
        }
      }}
      onDragLeave={(e) => {
        if (e.dataTransfer.types.includes("Files")) {
          e.preventDefault();
          dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
          if (dragDepthRef.current === 0) {
            setIsDraggingFile(false);
          }
        }
      }}
      onDrop={(e) => {
        e.preventDefault();
        dragDepthRef.current = 0;
        setIsDraggingFile(false);
        const file = e.dataTransfer.files?.[0];
        if (file && activeRoom) {
          dropFileSeqRef.current += 1;
          setIncomingDropFile({ id: dropFileSeqRef.current, file });
        }
      }}
      style={{
        height: "100vh",
        width: "100vw",
        background: "transparent",
        padding: 0,
        margin: 0,
        boxSizing: "border-box",
        overflow: "hidden",
        position: "relative",
      }}
    >
      <WalkieTalkieShell
        wsStatus={wsStatus}
        clockRttMs={clockRttMs}
        isPlaying={nowPlaying !== null}
        isAdmin={isAdmin}
        hasActiveRoom={activeRoom !== null}
        nudgeCooldownSec={nudgeCooldownSec}
        nudgeBusy={nudgeBusy}
        volume={volume}
        muted={muted}
        sfxVolume={sfxVolume}
        presence={presence}
        onSendNudge={() => void handleSendNudge()}
        onOpenSettings={() => {
          retroSounds.playClick();
          setSettingsOpen(true);
        }}
        onVolumeChange={(nextVol) => applyAudio(nextVol, nextVol <= 0.001)}
        onToggleMute={() => {
          retroSounds.playClick();
          applyAudio(volume, !muted);
        }}
        onSfxVolumeChange={applySfxVolume}
        onTogglePresence={() => {
          retroSounds.playClick();
          applyPresence(presence === "online" ? "afk" : "online");
        }}
        onKnobOsd={(text) => showTransientNotice(text, 1200)}
        modalOverlay={
          <>
            {settingsOpen && (
              <div
                className="hw-modal-backdrop"
                role="dialog"
                aria-modal="true"
                aria-label="Ustawienia / Admin"
              >
                <ChassisPlate
                  variant="matte"
                  screws
                  style={{
                    width: "100%",
                    maxHeight: "100%",
                    overflowY: "auto",
                    padding: "16px 18px",
                    display: "flex",
                    flexDirection: "column",
                    gap: 12,
                  }}
                >
                  <div
                    style={{
                      display: "flex",
                      alignItems: "center",
                      justifyContent: "space-between",
                      gap: 12,
                    }}
                  >
                    <span className="hw-silkscreen" style={{ fontSize: 11, color: "#d6dce2" }}>
                      {isAdmin ? "Ustawienia / Admin" : "Ustawienia"}
                    </span>
                    <TactileKey
                      onClick={() => setSettingsOpen(false)}
                      style={{ minHeight: 26, padding: "2px 10px" }}
                    >
                      Zamknij
                    </TactileKey>
                  </div>

                  <hr className="hw-seam" />

                  {/* Autostart & Menu kontekstowe */}
                  <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
                    <span className="hw-silkscreen">Autostart i system</span>
                    <div
                      className="hw-recessed"
                      style={{
                        padding: "10px 12px",
                        display: "flex",
                        flexDirection: "column",
                        gap: 8,
                      }}
                    >
                      <div
                        style={{
                          display: "flex",
                          alignItems: "center",
                          justifyContent: "space-between",
                          gap: 10,
                        }}
                      >
                        <span style={{ fontSize: 12, color: "#d6dce2" }}>
                          Uruchamiaj z systemem (Autostart)
                        </span>
                        <TactileKey
                          active={autostartEnabled}
                          led={autostartEnabled ? "green" : "off"}
                          disabled={!isTauri}
                          onClick={() => void handleToggleAutostart(!autostartEnabled)}
                          style={{ minHeight: 26, padding: "2px 10px" }}
                        >
                          {autostartEnabled ? "Włączony" : "Wyłączony"}
                        </TactileKey>
                      </div>

                      {isTauri && contextMenuSupported && (
                        <div
                          style={{
                            display: "flex",
                            alignItems: "center",
                            justifyContent: "space-between",
                            gap: 10,
                          }}
                        >
                          <span
                            style={{ fontSize: 12, color: "#d6dce2" }}
                            title={contextMenuTargets.join(", ")}
                          >
                            Menu kontekstowe PPM
                          </span>
                          <TactileKey
                            active={contextMenuEnabled}
                            led={contextMenuEnabled ? "green" : "off"}
                            onClick={() => void handleToggleContextMenu(!contextMenuEnabled)}
                            style={{ minHeight: 26, padding: "2px 10px" }}
                          >
                            {contextMenuEnabled ? "Włączone" : "Wyłączone"}
                          </TactileKey>
                        </div>
                      )}
                    </div>
                  </div>

                  {/* Skala interfejsu */}
                  <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
                    <span className="hw-silkscreen">Skala interfejsu</span>
                    <div
                      className="hw-recessed"
                      style={{
                        padding: "10px 12px",
                        display: "flex",
                        flexDirection: "column",
                        gap: 8,
                      }}
                    >
                      <div
                        style={{
                          display: "flex",
                          alignItems: "center",
                          justifyContent: "space-between",
                          gap: 10,
                        }}
                      >
                        <span style={{ fontSize: 12, color: "#d6dce2" }}>
                          Skala okien i nakładek
                        </span>
                        <span
                          style={{
                            fontFamily: "var(--hw-font-mono)",
                            fontSize: 11,
                            color: "#f5a623",
                            minWidth: 38,
                            textAlign: "right",
                          }}
                        >
                          {Math.round(uiScale * 100)}%
                        </span>
                      </div>
                      <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                        <TactileKey
                          disabled={uiScale <= MIN_UI_SCALE + 0.001}
                          onClick={() => applyUiScale(uiScale - 0.05)}
                          style={{ minHeight: 26, padding: "2px 10px" }}
                        >
                          −
                        </TactileKey>
                        <input
                          type="range"
                          min={Math.round(MIN_UI_SCALE * 100)}
                          max={Math.round(MAX_UI_SCALE * 100)}
                          step={5}
                          value={Math.round(uiScale * 100)}
                          onChange={(event) =>
                            applyUiScale(Number(event.target.value) / 100)
                          }
                          aria-label="Skala interfejsu"
                          style={{
                            flex: 1,
                            minWidth: 0,
                            accentColor: "#f5a623",
                          }}
                        />
                        <TactileKey
                          disabled={uiScale >= MAX_UI_SCALE - 0.001}
                          onClick={() => applyUiScale(uiScale + 0.05)}
                          style={{ minHeight: 26, padding: "2px 10px" }}
                        >
                          +
                        </TactileKey>
                        <TactileKey
                          onClick={() => applyUiScale(1)}
                          style={{ minHeight: 26, padding: "2px 10px" }}
                        >
                          100%
                        </TactileKey>
                      </div>
                      <span style={{ fontSize: 10.5, color: "#8b939c" }}>
                        Skróty: Ctrl + − / Ctrl + + / Ctrl + 0
                      </span>
                    </div>
                  </div>

                  {/* Aktualizacje */}
                  <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
                    <span className="hw-silkscreen">Aktualizacje</span>
                    <div
                      className="hw-recessed"
                      style={{
                        padding: "10px 12px",
                        display: "flex",
                        alignItems: "center",
                        justifyContent: "space-between",
                        gap: 10,
                      }}
                    >
                      <span style={{ fontSize: 12, color: "#8b939c" }}>
                        {updateFeedback ?? "Wersja aplikacji: v0.1.0"}
                      </span>
                      <TactileKey
                        disabled={checkingUpdate}
                        onClick={() => {
                          retroSounds.playClick();
                          void handleCheckForUpdates();
                        }}
                        style={{ minHeight: 26, padding: "2px 10px", whiteSpace: "nowrap" }}
                      >
                        {checkingUpdate ? "Sprawdzanie..." : "Sprawdź aktualizacje"}
                      </TactileKey>
                    </div>
                  </div>

                  {/* Diagnostyka */}
                  <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
                    <span className="hw-silkscreen">Diagnostyka</span>
                    <div
                      className="hw-recessed"
                      style={{
                        padding: "10px 12px",
                        display: "grid",
                        gridTemplateColumns: "1fr 1fr",
                        gap: 6,
                        fontFamily: "var(--hw-font-mono)",
                        fontSize: 11,
                        color: "#f5a623",
                      }}
                    >
                      <span>Status: {wsStatus}</span>
                      <span>Ping: {clockRttMs}ms</span>
                      <span>Offset: {clockOffsetMs}ms</span>
                      <span>Tryb: {isTauri ? "Desktop" : "Web"}</span>
                      <span style={{ gridColumn: "1 / -1", color: "#8b939c" }}>
                        Serwer: {serverBaseUrl}
                      </span>
                    </div>
                  </div>

                  {canModerate && activeRoom && (
                    <>
                      <hr className="hw-seam" />
                      <div style={{ display: "flex", justifyContent: "flex-end" }}>
                        <TactileKey
                          variant="primary"
                          onClick={() => {
                            setSettingsOpen(false);
                            setRoomSettingsOpen(true);
                          }}
                        >
                          Ustawienia pokoju
                        </TactileKey>
                      </div>
                    </>
                  )}
                </ChassisPlate>
              </div>
            )}

            {createRoomOpen && (
              <CreateRoomModal
                serverBaseUrl={serverBaseUrl}
                token={token}
                onClose={() => setCreateRoomOpen(false)}
                onCreated={(room, roomPassword) => {
                  setCreateRoomOpen(false);
                  setRooms((prev) => [...prev, room]);
                  void performJoinRoom(room.id, roomPassword).catch((err: unknown) => {
                    setBannerError(
                      err instanceof ApiClientError
                        ? err.message
                        : "Utworzono pokój, ale nie udało się do niego dołączyć.",
                    );
                  });
                }}
              />
            )}

            {joinPasswordRoom && (
              <JoinPasswordModal
                room={joinPasswordRoom}
                error={joinPasswordError}
                submitting={joinPasswordSubmitting}
                onClose={() => {
                  setJoinPasswordRoom(null);
                  setJoinPasswordError(null);
                }}
                onSubmit={(pw) => void handleSubmitRoomPassword(pw)}
              />
            )}

            {roomSettingsOpen && activeRoom && (
              <RoomSettingsModal
                serverBaseUrl={serverBaseUrl}
                token={token}
                room={activeRoom}
                isAdmin={isAdmin}
                onClose={() => setRoomSettingsOpen(false)}
                onRoomUpdated={(updated) => {
                  setActiveRoom(updated);
                  setRooms((prev) =>
                    prev.map((room) => (room.id === updated.id ? updated : room)),
                  );
                }}
              />
            )}

            {pendingUpdate && (
              <UpdateAvailableModal
                update={pendingUpdate}
                onClose={() => setPendingUpdate(null)}
              />
            )}
          </>
        }
      >
        <TopFaceplate
          currentUser={user}
          presence={presence}
          rooms={rooms}
          activeRoom={activeRoom}
          members={members}
          canModerate={canModerate}
          onSelectRoom={handleSelectRoom}
          onOpenCreateRoom={() => {
            retroSounds.playClick();
            setCreateRoomOpen(true);
          }}
          onKickMember={(member) => void handleKickMember(member)}
          onBanMember={(member) => void handleBanMember(member)}
          onLogout={() => void handleLogout()}
        />

        <MediaDeck
          activeTab={activeTab}
          onChangeTab={(nextTab) => {
            if (nextTab !== activeTab) {
              retroSounds.playClick();
              setActiveTab(nextTab);
            }
          }}
          currentUser={user}
          wsStatus={wsStatus}
          canModerate={canModerate}
          activeRoom={activeRoom}
          queue={queue}
          nowPlaying={nowPlaying}
          voteSkip={voteSkip}
          voteSkipSubmitting={voteSkipSubmitting}
          cancellingEntryId={cancellingEntryId}
          history={history}
          historyLoading={historyLoading}
          historyError={historyError}
          replayingId={replayingId}
          activeJobs={activeJobs}
          chatMessages={chatMessages}
          mediaSubmitting={mediaSubmitting}
          notice={lcdNotice}
          incomingDropFile={incomingDropFile}
          onDismissNotice={() => {
            setBannerError(null);
            setTransientNotice(null);
          }}
          onPreviewLink={handlePreviewLink}
          onSubmitLink={handleSubmitLink}
          onSelectFile={handleUploadFile}
          onDismissJob={(jobId) =>
            setActiveJobs((prev) => prev.filter((job) => job.jobId !== jobId))
          }
          onRefreshHistory={() => {
            retroSounds.playClick();
            if (activeRoom) {
              void fetchRoomHistory(activeRoom.id);
            }
          }}
          onReplayHistoryItem={(entry) => void handleReplayHistoryItem(entry)}
          onCancelQueueEntry={(entryId) => {
            retroSounds.playClick();
            void handleCancelQueueEntry(entryId);
          }}
          onVoteSkip={() => {
            retroSounds.playClick();
            void handleVoteSkip();
          }}
          onModSkip={(entryId) => {
            retroSounds.playClick();
            void handleModSkip(entryId);
          }}
          onModClearQueue={() => {
            retroSounds.playClick();
            void handleModClearQueue();
          }}
          onSendChatMessage={handleSendChatMessage}
        />
      </WalkieTalkieShell>

      {isDraggingFile && (
        <div
          style={{
            position: "fixed",
            inset: 0,
            backgroundColor: "rgba(10, 12, 14, 0.82)",
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            zIndex: 60,
            pointerEvents: "none",
          }}
        >
          <ChassisPlate
            variant="brushed"
            screws
            style={{
              padding: "24px 36px",
              borderColor: "#f5a623",
            }}
          >
            <span
              className="hw-silkscreen"
              style={{ fontSize: 13, color: "#f5a623" }}
            >
              Upuść plik, aby dodać do kolejki
            </span>
          </ChassisPlate>
        </div>
      )}

      {!isTauri && browserChatOverlayItems.length > 0 && (
        <WalkieTalkieOverlayStack messages={browserChatOverlayItems} />
      )}

      {!isTauri && (
        <PresenceToastStack
          toasts={toasts}
          onDismiss={(id) =>
            setToasts((prev) => prev.filter((item) => item.id !== id))
          }
        />
      )}
    </main>
  );
}

export function App() {
  const mode = detectWindowMode();

  useEffect(() => {
    applyDocumentTheme(loadTheme());
    const unsubscribeTheme = nativeBridge.onThemeChange((nextTheme) => {
      applyDocumentTheme(nextTheme);
    });

    document.body.classList.remove(
      "overlay-mode",
      "chat-overlay-mode",
      "toast-overlay-mode",
    );
    if (mode === "overlay") {
      document.body.classList.add("overlay-mode");
    } else if (mode === "chat-overlay") {
      document.body.classList.add("chat-overlay-mode");
    } else if (mode === "toast-overlay") {
      document.body.classList.add("toast-overlay-mode");
    }

    return () => {
      unsubscribeTheme();
      document.body.classList.remove(
        "overlay-mode",
        "chat-overlay-mode",
        "toast-overlay-mode",
      );
    };
  }, [mode]);

  if (mode === "overlay") {
    return <OverlayWindow />;
  }
  if (mode === "chat-overlay") {
    return <ChatOverlayWindow />;
  }
  if (mode === "toast-overlay") {
    return <PresenceToastOverlayWindow />;
  }
  return <MainApp />;
}

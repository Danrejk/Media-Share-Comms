import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  CHAT_ROOM_HISTORY_LIMIT,
  MAX_VIDEO_DURATION_SEC,
  MAX_VOICE_DURATION_SEC,
  MIN_VIDEO_DURATION_SEC,
  MIN_VOICE_DURATION_SEC,
  PREBUFFER_LEAD_MS,
  ROOM_INVITE_TTL_MS,
  isRadioMapRoom,
} from "@media-share/shared";
import type {
  ActivePresenceStatus,
  AuthResponse,
  ChatMessage,
  LinkPreviewResponse,
  LiveStreamKind,
  PlaybackPayload,
  QueueEntry,
  RadioStation,
  RadioStationHistoryEntry,
  RoomMember,
  RoomSignalKind,
  RoomSummary,
  ServerWsMessage,
  UserPublic,
  VoteSkipState,
} from "@media-share/shared";
import { AccountModal } from "./components/AccountModal";
import { AndroidSettingsSection } from "./components/AndroidSettingsSection";
import { AuthScreen } from "./components/AuthScreen";
import type { StartupAuthState } from "./components/AuthScreen";
import {
  ChatOverlayWindow,
  MAX_CHAT_OVERLAY_ITEMS,
  WalkieTalkieOverlayStack,
  computeChatOverlayTtlMs,
  getChatOverlayMessageTtlMs,
  pushWalkieTalkieOverlayItem,
} from "./components/ChatOverlayWindow";
import type {
  ActiveLiveVoiceCard,
  ChatOverlaySignalMessage,
} from "./components/ChatOverlayWindow";
import type { ActiveMediaJob } from "./utils/uploadBatch";
import {
  CreateRoomModal,
  JoinPasswordModal,
  RoomSettingsModal,
  UpdateAvailableModal,
} from "./components/Modals";
import type { PendingUpdateInfo } from "./components/Modals";
import { MediaOverlayWindow } from "./components/MediaOverlayWindow";
import { RadioMapHologram } from "./components/RadioMapHologram";
import {
  attachRadioFilterToMediaElement,
  type AttachedMediaElementRadioFilter,
} from "./utils/radioAudioFilter";
import {
  PresenceToastOverlayWindow,
  PresenceToastStack,
} from "./components/PresenceToastStack";
import type {
  PresenceToastItem,
  PresenceToastTone,
} from "./components/PresenceToastStack";
import {
  ChannelInviteOverlayStack,
  ChannelInviteOverlayWindow,
} from "./components/ChannelInviteOverlay";
import type {
  ActiveChannelInviteEntry,
  ChannelInvitePayload,
} from "./components/ChannelInviteOverlay";
import { ChassisPlate } from "./components/hardware/ChassisPlate";
import { LedPip } from "./components/hardware/LedPip";
import { TactileKey } from "./components/hardware/TactileKey";
import { WalkieTalkieShell } from "./components/hardware/WalkieTalkieShell";
import { MediaDeck } from "./components/transceiver/MediaDeck";
import {
  SideQuickKeys,
  SideRepeatKey,
  type SideSignalsLedState,
} from "./components/transceiver/SideQuickKeys";
import {
  SubscribeEffectOverlay,
  SubscribeEffectWindow,
} from "./components/SubscribeEffectOverlay";
import { useUploadBatch } from "./hooks/useUploadBatch";
import { extractDroppedFiles } from "./utils/uploadBatch";
import {
  formatLcdBrightnessPercent,
  formatMicGainPercent,
  lcdLevelToBrightness,
} from "./utils/knobs";
import {
  evaluateSubscribeLimit,
  SUBSCRIBE_MAX_CONCURRENT,
  SUBSCRIBE_MAX_PER_WINDOW,
} from "./utils/subscribeLimits";
import type {
  HandheldLcdTab,
  IncomingDropFile,
  IncomingShareLink,
  LcdNotice,
  SubmitFilePayload,
  SubmitLinkPayload,
  SubmitVoicePayload,
} from "./components/transceiver/MediaDeck";
import { TopFaceplate } from "./components/transceiver/TopFaceplate";
import { RadioTunerBar } from "./components/transceiver/RadioTunerBar";
import { radioPlayer, type RadioStreamStatus } from "./services/radioPlayer";
import {
  bindRadioMediaSessionHandlers,
  clearRadioMediaSession,
  syncRadioMediaSessionState,
} from "./utils/radioMediaSession";
import "./styles/hardware-tokens.css";
import "./styles/hardware-surfaces.css";
import {
  ApiClientError,
  apiClient,
  isServerUnavailableError,
} from "./services/apiClient";
import { nativeBridge } from "./services/nativeBridge";
import type {
  RadioHudMode,
  RadioOverlayActionEvent,
  TrayActionEvent,
} from "./services/nativeBridge";
import { computeAndroidRadioMode } from "./services/androidBridge";
import { androidOverlayAudioMixer } from "./services/androidOverlayAudioMixer";
import { playBackgroundVoiceNote } from "./services/androidBackgroundAudio";
import {
  extractShareUrl,
  sharedFileToBrowserFile,
} from "./services/androidShareHelper";
import { isAndroidHeadlessRadio, isAndroidMobile } from "./services/platform";
import { soundEffects } from "./services/soundEffects";
import { ServerWaiter } from "./services/serverWaiter";
import { ttsPlayer } from "./services/ttsPlayer";
import {
  clampAndroidHudScale,
  clampUiScale,
  clearAuthToken,
  clearLastRoomId,
  loadAndroidHudScale,
  loadAndroidShareAutoSend,
  loadAudioSettings,
  loadAudioTone,
  loadAndroidOverlayEnabled,
  loadAndroidRadioActive,
  loadAuthToken,
  loadDefaultAudioInputId,
  loadDefaultAudioOutputId,
  loadDefaultVideoInputId,
  loadJoinedRoomIds,
  loadLastRoomId,
  loadLcdLevel,
  loadLiveBroadcastMode,
  loadMicGain,
  loadPersonalMaxVideoDurationSec,
  loadPresenceStatus,
  loadRadioHudMode,
  loadRadioMuted,
  loadRadioVolume,
  loadSavedCredentials,
  loadServerUrl,
  loadSfxVolume,
  loadSystemOnlineAnnouncedUser,
  loadTtsEnabled,
  loadTtsVolume,
  loadUiScale,
  loadVideoVolume,
  MAX_PERSONAL_VIDEO_DURATION_SEC,
  MAX_UI_SCALE,
  MIN_PERSONAL_VIDEO_DURATION_SEC,
  MIN_UI_SCALE,
  saveAudioSettings,
  saveAudioTone,
  saveAndroidOverlayEnabled,
  saveAndroidRadioActive,
  saveAndroidShareAutoSend,
  saveAuthToken,
  saveDefaultAudioInputId,
  saveDefaultAudioOutputId,
  saveDefaultVideoInputId,
  saveJoinedRoomIds,
  saveLastRoomId,
  saveLcdLevel,
  saveLiveBroadcastMode,
  saveMicGain,
  savePersonalMaxVideoDurationSec,
  savePresenceStatus,
  saveRadioHudMode,
  saveRadioMuted,
  saveRadioVolume,
  saveServerUrl,
  saveSfxVolume,
  saveSystemOnlineAnnouncedUser,
  saveTtsEnabled,
  saveTtsVolume,
  saveUiScale,
  saveVideoVolume,
} from "./services/storage";
import { RealtimeWsClient } from "./services/wsClient";
import type { WsConnectionStatus, WsReconnectState } from "./services/wsClient";
import {
  CLIENT_VERSION,
  SHOULD_SUPPRESS_AUTO_UPDATE_POPUP,
  clampImageDisplaySec,
  resolveAuthenticatedMediaUrl,
  selectLastPlayedEntry,
  shouldPlayOverlayForEvent,
} from "./utils/mediaLimits";
import { computeTargetPositionMs } from "./utils/playbackSync";
import {
  handleOverlayCloseOrVoteSkip,
  LiveMsePlayer,
} from "./utils/liveStreamPlayer";

const CHAT_OVERLAY_TTL_MS = 7000;
const CHAT_OVERLAY_EXIT_LEAD_MS = 320;
const HOLOGRAM_OUT_LEAD_MS = 320;
const HOLOGRAM_PLAYED_ENTRY_IDS_MAX = 64;
const LIVE_VIDEO_PENDING_CHUNKS_MAX = 32;

function resolveEffectiveOverlayDurationMs(
  payload: PlaybackPayload,
  personalMaxSec: number | null,
): number {
  if (
    payload.mediaType === "video" &&
    !payload.mediaUrl.startsWith("live://") &&
    !payload.queueEntryId.startsWith("preview:") &&
    personalMaxSec !== null
  ) {
    return Math.min(payload.durationMs, personalMaxSec * 1000);
  }
  return payload.durationMs;
}

function addBoundedSetEntry(
  set: Set<string>,
  entryId: string,
  maxSize: number,
): void {
  set.add(entryId);
  while (set.size > maxSize) {
    const oldest = set.values().next().value;
    if (oldest === undefined) {
      break;
    }
    set.delete(oldest);
  }
}

interface JoinedRoomState {
  room: RoomSummary;
  members: RoomMember[];
  queue: QueueEntry[];
  voteSkip: VoteSkipState | null;
  chatMessages: ChatMessage[];
  history: QueueEntry[];
}

function createEmptyRoomState(room: RoomSummary): JoinedRoomState {
  return {
    room,
    members: [],
    queue: [],
    voteSkip: null,
    chatMessages: [],
    history: [],
  };
}

function detectWindowMode():
  | "main"
  | "overlay"
  | "chat-overlay"
  | "toast-overlay"
  | "invite-overlay"
  | "subscribe-overlay" {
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
  if (win === "invite-overlay") {
    return "invite-overlay";
  }
  if (win === "subscribe-overlay") {
    return "subscribe-overlay";
  }
  return "main";
}

function MainApp() {
  const initialAudio = loadAudioSettings();
  const initialPresence = loadPresenceStatus();
  const isTauri = nativeBridge.isTauriRuntime();
  const isAndroid = isAndroidMobile();

  // --- Auth & connection state ---
  const [serverBaseUrl, setServerBaseUrl] = useState<string>(() => loadServerUrl());
  const [subscribeEffects, setSubscribeEffects] = useState<number[]>([]);
  const [subscribeLockedUntilMs, setSubscribeLockedUntilMs] = useState<number>(0);
  const [subscribeCooldownSec, setSubscribeCooldownSec] = useState<number>(0);
  const [sideSignalsLed, setSideSignalsLed] = useState<SideSignalsLedState>({
    ack: false,
    call: false,
    sub: false,
  });
  const [repeatLedActive, setRepeatLedActive] = useState<boolean>(false);
  const subscribeTriggerSeqRef = useRef(0);
  const subscribeSendTimesRef = useRef<number[]>([]);
  const [token, setToken] = useState<string | null>(() => loadAuthToken());
  const [user, setUser] = useState<UserPublic | null>(null);
  const [startupAuthState, setStartupAuthState] = useState<StartupAuthState>(() => {
    const savedToken = loadAuthToken();
    if (!savedToken) {
      return { status: "idle" };
    }
    return {
      status: "checking",
      serverUrl: loadServerUrl(),
      message: "Automatyczne logowanie z zapisanej sesji...",
    };
  });
  const startupWaiterRef = useRef<ServerWaiter | null>(null);
  const [sessionMessage, setSessionMessage] = useState<string | null>(null);

  // --- Audio, SFX, Theme, Presence, Tray & Autostart ---
  const [volume, setVolume] = useState<number>(initialAudio.volume);
  const [muted, setMuted] = useState<boolean>(initialAudio.muted);
  const [videoVolume, setVideoVolume] = useState<number>(() => loadVideoVolume());
  const [personalMaxVideoDurationSec, setPersonalMaxVideoDurationSec] =
    useState<number | null>(() => loadPersonalMaxVideoDurationSec());
  const [sfxVolume, setSfxVolume] = useState<number>(() => loadSfxVolume());
  const [micGain, setMicGain] = useState<number>(() => loadMicGain());
  const [audioTone, setAudioTone] = useState<number>(() => loadAudioTone());
  const [lcdLevel, setLcdLevel] = useState<number>(() => loadLcdLevel());
  const [ttsVolume, setTtsVolume] = useState<number>(() => loadTtsVolume());
  const [presence, setPresence] = useState<ActivePresenceStatus>(initialPresence);
  const [autostartEnabled, setAutostartEnabled] = useState<boolean>(false);
  const [liveBroadcastMode, setLiveBroadcastMode] = useState<boolean>(() =>
    loadLiveBroadcastMode(),
  );
  const [ttsEnabled, setTtsEnabled] = useState<boolean>(() => loadTtsEnabled());
  const [defaultAudioInputId, setDefaultAudioInputId] = useState<string>(() =>
    loadDefaultAudioInputId(),
  );
  const [defaultVideoInputId, setDefaultVideoInputId] = useState<string>(() =>
    loadDefaultVideoInputId(),
  );
  const [defaultAudioOutputId, setDefaultAudioOutputId] = useState<string>(() =>
    loadDefaultAudioOutputId(),
  );
  const [mediaDevicesList, setMediaDevicesList] = useState<MediaDeviceInfo[]>([]);
  const [uiScale, setUiScale] = useState<number>(() => loadUiScale());
  const [contextMenuSupported, setContextMenuSupported] = useState<boolean>(false);
  const [contextMenuEnabled, setContextMenuEnabled] = useState<boolean>(false);
  const [contextMenuTargets, setContextMenuTargets] = useState<string[]>([]);

  // --- Realtime & Room state ---
  const [wsStatus, setWsStatus] = useState<WsConnectionStatus>("disconnected");
  const [wsReconnectState, setWsReconnectState] = useState<WsReconnectState | null>(null);
  const [wsReconnectNowMs, setWsReconnectNowMs] = useState<number>(() => Date.now());
  const [clockRttMs, setClockRttMs] = useState<number>(0);
  const [clockOffsetMs, setClockOffsetMs] = useState<number>(0);
  const [rooms, setRooms] = useState<RoomSummary[]>([]);
  const [joinedRoomIds, setJoinedRoomIds] = useState<string[]>([]);
  const [focusedRoomId, setFocusedRoomId] = useState<string | null>(null);
  const [roomStates, setRoomStates] = useState<Record<string, JoinedRoomState>>({});
  const [nowPlaying, setNowPlaying] = useState<PlaybackPayload | null>(null);
  const [voteSkipSubmitting, setVoteSkipSubmitting] = useState<boolean>(false);
  const [cancellingEntryId, setCancellingEntryId] = useState<string | null>(null);
  const [nudgeCooldownSec, setNudgeCooldownSec] = useState<number>(0);
  const [nudgeBusy, setNudgeBusy] = useState<boolean>(false);
  const [isNudgeShaking, setIsNudgeShaking] = useState<boolean>(false);
  const [historyLoading, setHistoryLoading] = useState<boolean>(false);
  const [historyError, setHistoryError] = useState<string | null>(null);
  const [replayingId, setReplayingId] = useState<string | null>(null);
  const [activeJobs, setActiveJobs] = useState<ActiveMediaJob[]>([]);
  const [browserChatOverlayItems, setBrowserChatOverlayItems] = useState<
    ChatMessage[]
  >([]);
  const [browserLiveVoices, setBrowserLiveVoices] = useState<
    ActiveLiveVoiceCard[]
  >([]);
  const [toasts, setToasts] = useState<PresenceToastItem[]>([]);
  const [bannerError, setBannerError] = useState<string | null>(null);

  // --- Modals & Updates ---
  const [createRoomOpen, setCreateRoomOpen] = useState(false);
  const [createRoomInitialKind, setCreateRoomInitialKind] = useState<"standard" | "radio">("standard");
  const [joinPasswordRoom, setJoinPasswordRoom] = useState<RoomSummary | null>(null);

  // --- Radio Channels state ---
  const [radioVolume, setRadioVolume] = useState<number>(() => loadRadioVolume());
  const [radioMuted, setRadioMuted] = useState<boolean>(() => loadRadioMuted());
  const [radioHudMode, setRadioHudMode] = useState<RadioHudMode>(() =>
    loadRadioHudMode(),
  );
  const [mutedRadioRoomIds, setMutedRadioRoomIds] = useState<Set<string>>(
    () => new Set(),
  );
  const [radioNowPlayingByRoomId, setRadioNowPlayingByRoomId] = useState<
    Record<string, string | null>
  >({});
  const [radioChannelStatuses, setRadioChannelStatuses] = useState<
    Record<string, RadioStreamStatus>
  >({});
  const [radioDucked, setRadioDucked] = useState<boolean>(false);
  const [liveRadioMapOpen, setLiveRadioMapOpen] = useState(false);
  const [liveRadioMapUserHidden, setLiveRadioMapUserHidden] = useState(false);
  const [liveRadioMapTuning, setLiveRadioMapTuning] = useState(false);
  const [dockedRadioMapSupported, setDockedRadioMapSupported] = useState<boolean | null>(
    isTauri ? null : false,
  );
  useEffect(() => {
    if (!isTauri) {
      setDockedRadioMapSupported(false);
      return;
    }
    let cancelled = false;
    void nativeBridge.isDockedRadioMapSupported().then((ok) => {
      if (!cancelled) {
        setDockedRadioMapSupported(ok);
      }
    });
    return () => {
      cancelled = true;
    };
  }, [isTauri]);
  const useDockedRadioMap = dockedRadioMapSupported === true;
  const [radioStationHistory, setRadioStationHistory] = useState<
    RadioStationHistoryEntry[]
  >([]);
  const [radioStationHistoryLoading, setRadioStationHistoryLoading] = useState(false);
  const [radioPreviewUrl, setRadioPreviewUrl] = useState<string | null>(null);
  const [radioPreviewStatus, setRadioPreviewStatus] = useState<RadioStreamStatus>("idle");
  const [joinPasswordFocus, setJoinPasswordFocus] = useState<boolean>(true);
  const [joinPasswordError, setJoinPasswordError] = useState<string | null>(null);
  const [joinPasswordSubmitting, setJoinPasswordSubmitting] = useState(false);
  const [roomSettingsOpen, setRoomSettingsOpen] = useState(false);
  const [roomSettingsTargetId, setRoomSettingsTargetId] = useState<string | null>(null);
  const [incomingInvites, setIncomingInvites] = useState<ActiveChannelInviteEntry[]>([]);
  const inviteTimersRef = useRef<Map<string, number>>(new Map());
  const inviteExitTimersRef = useRef<Map<string, number>>(new Map());
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [accountOpen, setAccountOpen] = useState(false);
  const [activeTab, setActiveTab] = useState<HandheldLcdTab>("media");
  const [channelsModeOpen, setChannelsModeOpen] = useState(false);
  const [mediaSubmitting, setMediaSubmitting] = useState(false);
  const [voiceSubmitting, setVoiceSubmitting] = useState(false);
  const [transientNotice, setTransientNotice] = useState<string | null>(null);
  const transientNoticeTimerRef = useRef<number | null>(null);
  const [incomingDropFile, setIncomingDropFile] = useState<IncomingDropFile | null>(
    null,
  );
  const dropFileSeqRef = useRef(0);
  const [incomingShareLink, setIncomingShareLink] =
    useState<IncomingShareLink | null>(null);
  const shareLinkSeqRef = useRef(0);
  const [androidOverlayEnabled, setAndroidOverlayEnabled] = useState<boolean>(() =>
    loadAndroidOverlayEnabled(),
  );
  const [androidOverlayPermitted, setAndroidOverlayPermitted] =
    useState<boolean>(false);
  const [androidRadioActive, setAndroidRadioActive] = useState<boolean>(() =>
    loadAndroidRadioActive(),
  );
  const [androidHudScale, setAndroidHudScale] = useState<number>(() =>
    loadAndroidHudScale(),
  );
  const [androidShareAutoSend, setAndroidShareAutoSend] = useState<boolean>(() =>
    loadAndroidShareAutoSend(),
  );
  const androidOverlayEnabledRef = useRef(androidOverlayEnabled);
  const androidOverlayPermittedRef = useRef(androidOverlayPermitted);
  const androidRadioActiveRef = useRef(androidRadioActive);
  const androidShareAutoSendRef = useRef(androidShareAutoSend);
  const androidScreenVisibleRef = useRef<boolean>(true);
  androidOverlayEnabledRef.current = androidOverlayEnabled;
  androidOverlayPermittedRef.current = androidOverlayPermitted;
  androidRadioActiveRef.current = androidRadioActive;
  androidShareAutoSendRef.current = androidShareAutoSend;
  const androidRadioMode = computeAndroidRadioMode({
    active: androidRadioActive,
    presence,
    overlayEnabled: androidOverlayEnabled,
    overlayPermitted: androidOverlayPermitted,
  });
  const canRenderAndroidOverlay = () =>
    androidRadioActiveRef.current &&
    androidOverlayEnabledRef.current &&
    androidOverlayPermittedRef.current &&
    androidScreenVisibleRef.current;
  const [isDraggingFile, setIsDraggingFile] = useState(false);
  const dragDepthRef = useRef(0);
  const [pendingUpdate, setPendingUpdate] = useState<PendingUpdateInfo | null>(null);
  const [checkingUpdate, setCheckingUpdate] = useState(false);
  const [updateFeedback, setUpdateFeedback] = useState<string | null>(null);
  const [appVersion, setAppVersion] = useState<string>(`v${CLIENT_VERSION}`);

  // --- Mutable refs for WS & Tray listeners ---
  const wsClientRef = useRef<RealtimeWsClient | null>(null);
  const serverBaseUrlRef = useRef(serverBaseUrl);
  const tokenRef = useRef(token);
  const userRef = useRef(user);
  const activeRoomIdRef = useRef<string | null>(null);
  const joinedRoomIdsRef = useRef<Set<string>>(new Set());
  const initialSessionRestoredRef = useRef<boolean>(false);
  const pendingSessionRestoreRef = useRef<boolean>(false);
  const roomsRef = useRef<RoomSummary[]>(rooms);
  const presenceRef = useRef<ActivePresenceStatus>(presence);
  const audioRef = useRef({ volume, muted });
  const videoVolumeRef = useRef(videoVolume);
  const personalMaxVideoDurationSecRef = useRef<number | null>(
    personalMaxVideoDurationSec,
  );
  const historyErrorRef = useRef<string | null>(null);
  const handleVoteSkipRef = useRef<((targetEntryId?: string) => Promise<void>) | null>(
    null,
  );
  const audioToneRef = useRef(audioTone);
  const clockOffsetRef = useRef<number>(0);
  const overlayHideTimersRef = useRef<Map<string, number>>(new Map());
  const overlayHologramOutTimersRef = useRef<Map<string, number>>(new Map());
  const hologramInPlayedEntryIdsRef = useRef<Set<string>>(new Set());
  const activeLocalPreviewEntryIdsRef = useRef<Set<string>>(new Set());
  const lastPreviewOpenMsRef = useRef<number>(0);
  const mutedOverlayClipIdsRef = useRef<Set<string>>(new Set());
  const activeRoomRef = useRef<RoomSummary | null>(null);
  const historyRef = useRef<QueueEntry[]>([]);
  const handlePreviewHistoryItemRef = useRef<((entry: QueueEntry) => void) | null>(null);
  const handleSubmitLinkRef = useRef<
    ((payload: SubmitLinkPayload) => Promise<boolean>) | null
  >(null);
  const handleUploadFileRef = useRef<
    ((payload: SubmitFilePayload) => Promise<boolean>) | null
  >(null);
  const hologramOutPlayedEntryIdsRef = useRef<Set<string>>(new Set());
  const nudgeShakeTimerRef = useRef<number | null>(null);
  const updateFeedbackTimerRef = useRef<number | null>(null);
  const startupUpdateCheckedForUserRef = useRef<string | null>(null);
  const systemOnlineAnnouncedForUserRef = useRef<string | null>(null);
  const browserChatOverlayTimersRef = useRef<Map<string, number>>(new Map());
  const chatOverlayOutTimersRef = useRef<Map<string, number>>(new Map());
  const chatOverlayIdsRef = useRef<string[]>([]);
  const activeOverlayEntryIdsRef = useRef<Set<string>>(new Set());
  const activePlaybacksRef = useRef<Map<string, PlaybackPayload>>(new Map());
  const overlayCommandChainRef = useRef<Promise<void>>(Promise.resolve());
  const liveVideoPendingChunksRef = useRef<
    Map<string, Array<{ seq: number; data: string }>>
  >(new Map());
  const liveVideoReadyIdsRef = useRef<Set<string>>(new Set());
  const liveVideoRoomIdsRef = useRef<Map<string, string>>(new Map());
  const liveAudioReceiversRef = useRef<
    Map<
      string,
      {
        roomId: string;
        player: LiveMsePlayer;
        audioEl: HTMLAudioElement;
        radioFilter: AttachedMediaElementRadioFilter | null;
      }
    >
  >(new Map());
  const ownLiveVoiceStreamIdsRef = useRef<Set<string>>(new Set());
  const ownLiveVideoStreamIdsRef = useRef<Set<string>>(new Set());
  const stopLiveVideoRef = useRef<((streamId?: string) => boolean) | null>(null);
  const handleLiveStopRef = useRef<(streamId: string) => boolean>(() => false);

  const activeRoom = useMemo<RoomSummary | null>(() => {
    if (!focusedRoomId) {
      return null;
    }
    return (
      roomStates[focusedRoomId]?.room ??
      rooms.find((r) => r.id === focusedRoomId) ??
      null
    );
  }, [focusedRoomId, roomStates, rooms]);

  const members = useMemo<RoomMember[]>(() => {
    if (!focusedRoomId) {
      return [];
    }
    return roomStates[focusedRoomId]?.members ?? [];
  }, [focusedRoomId, roomStates]);

  const queue = useMemo<QueueEntry[]>(() => {
    if (!focusedRoomId) {
      return [];
    }
    return roomStates[focusedRoomId]?.queue ?? [];
  }, [focusedRoomId, roomStates]);

  const voteSkip = useMemo<VoteSkipState | null>(() => {
    if (!focusedRoomId) {
      return null;
    }
    return roomStates[focusedRoomId]?.voteSkip ?? null;
  }, [focusedRoomId, roomStates]);

  const history = useMemo<QueueEntry[]>(() => {
    if (!focusedRoomId) {
      return [];
    }
    return roomStates[focusedRoomId]?.history ?? [];
  }, [focusedRoomId, roomStates]);

  const chatMessages = useMemo<ChatMessage[]>(() => {
    if (!focusedRoomId) {
      return [];
    }
    return roomStates[focusedRoomId]?.chatMessages ?? [];
  }, [focusedRoomId, roomStates]);

  const {
    items: batchItems,
    enqueueFiles: enqueueBatchFiles,
    enqueuePaths: enqueueBatchPaths,
    removeItem: removeBatchItem,
    retryItem: retryBatchItem,
    clearAll: clearUploadBatch,
  } = useUploadBatch({
    serverBaseUrl,
    token,
  });

  const useNativeFileDrop =
    isTauri &&
    typeof document !== "undefined" &&
    document.documentElement.classList.contains("msc-linux");

  useEffect(() => {
    if (!useNativeFileDrop) {
      return;
    }
    const preventFileNavigation = (event: Event) => {
      const dragEvent = event as DragEvent;
      if (dragEvent.dataTransfer?.types?.includes("Files")) {
        dragEvent.preventDefault();
      }
    };
    window.addEventListener("dragover", preventFileNavigation);
    window.addEventListener("drop", preventFileNavigation);

    const unsubscribe = nativeBridge.onNativeFileDrop((event) => {
      if (event.type === "enter") {
        if (event.paths.length > 0) {
          setIsDraggingFile(true);
        }
        return;
      }
      if (event.type === "leave") {
        setIsDraggingFile(false);
        return;
      }
      if (event.type !== "drop") {
        return;
      }
      setIsDraggingFile(false);
      const paths = event.paths
        .map((path) => path.trim())
        .filter((path) => path.length > 0);
      if (paths.length === 0) {
        return;
      }
      if (!activeRoom) {
        setBannerError("Dołącz do kanału, aby wysyłać pliki.");
        return;
      }
      if (paths.length === 1) {
        const firstPath = paths[0];
        if (!firstPath) {
          return;
        }
        void nativeBridge
          .readDroppedFile(firstPath)
          .then((file) => {
            dropFileSeqRef.current += 1;
            setIncomingDropFile({ id: dropFileSeqRef.current, file });
          })
          .catch((err: unknown) => {
            soundEffects.playError();
            setBannerError(
              err instanceof Error && err.message.trim().length > 0
                ? err.message
                : "Nie udało się odczytać upuszczonego pliku.",
            );
          });
        return;
      }
      enqueueBatchPaths(paths, activeRoom);
    });

    return () => {
      unsubscribe();
      window.removeEventListener("dragover", preventFileNavigation);
      window.removeEventListener("drop", preventFileNavigation);
    };
  }, [useNativeFileDrop, activeRoom, enqueueBatchPaths]);

  serverBaseUrlRef.current = serverBaseUrl;
  tokenRef.current = token;
  userRef.current = user;
  activeRoomIdRef.current = focusedRoomId;
  joinedRoomIdsRef.current = new Set(joinedRoomIds);
  roomsRef.current = rooms;
  presenceRef.current = presence;
  audioRef.current = { volume, muted };
  videoVolumeRef.current = videoVolume;
  personalMaxVideoDurationSecRef.current = personalMaxVideoDurationSec;
  historyErrorRef.current = historyError;
  audioToneRef.current = audioTone;

  const resolveRoomNameById = useCallback((roomId: string): string | undefined => {
    return roomsRef.current.find((r) => r.id === roomId)?.name;
  }, []);

  const updateRoomState = useCallback(
    (
      roomId: string,
      updater: (prev: JoinedRoomState) => JoinedRoomState,
      fallbackRoom?: RoomSummary,
    ) => {
      setRoomStates((prev) => {
        const existing = prev[roomId];
        if (existing) {
          return { ...prev, [roomId]: updater(existing) };
        }
        const baseRoom =
          fallbackRoom ?? roomsRef.current.find((r) => r.id === roomId);
        if (!baseRoom) {
          return prev;
        }
        return { ...prev, [roomId]: updater(createEmptyRoomState(baseRoom)) };
      });
    },
    [],
  );

  const enqueueOverlayTask = useCallback((task: () => Promise<void>) => {
    overlayCommandChainRef.current = overlayCommandChainRef.current
      .then(task)
      .catch(() => {
        // Keep the overlay command chain alive even if an individual IPC call fails.
      });
  }, []);

  const syncNowPlayingFromMap = useCallback(() => {
    const focused = activeRoomIdRef.current;
    let latestFocused: PlaybackPayload | null = null;
    let latestAny: PlaybackPayload | null = null;
    for (const clip of activePlaybacksRef.current.values()) {
      latestAny = clip;
      if (focused && clip.roomId === focused) {
        latestFocused = clip;
      }
    }
    setNowPlaying(latestFocused ?? latestAny);
  }, []);

  useEffect(() => {
    syncNowPlayingFromMap();
  }, [focusedRoomId, syncNowPlayingFromMap]);

  const clearOverlayTimersForEntry = useCallback((entryId: string) => {
    const hideTimer = overlayHideTimersRef.current.get(entryId);
    if (hideTimer !== undefined) {
      window.clearTimeout(hideTimer);
      overlayHideTimersRef.current.delete(entryId);
    }
    const outTimer = overlayHologramOutTimersRef.current.get(entryId);
    if (outTimer !== undefined) {
      window.clearTimeout(outTimer);
      overlayHologramOutTimersRef.current.delete(entryId);
    }
  }, []);

  const clearAllOverlayTimers = useCallback(() => {
    for (const timerId of overlayHideTimersRef.current.values()) {
      window.clearTimeout(timerId);
    }
    overlayHideTimersRef.current.clear();
    for (const timerId of overlayHologramOutTimersRef.current.values()) {
      window.clearTimeout(timerId);
    }
    overlayHologramOutTimersRef.current.clear();
  }, []);

  const playHologramInOnce = useCallback((entryId: string | null) => {
    if (!entryId || hologramInPlayedEntryIdsRef.current.has(entryId)) {
      return;
    }
    addBoundedSetEntry(
      hologramInPlayedEntryIdsRef.current,
      entryId,
      HOLOGRAM_PLAYED_ENTRY_IDS_MAX,
    );
    soundEffects.playHologramIn();
  }, []);

  const playHologramOutOnce = useCallback((entryId: string | null) => {
    if (!entryId || hologramOutPlayedEntryIdsRef.current.has(entryId)) {
      return;
    }
    addBoundedSetEntry(
      hologramOutPlayedEntryIdsRef.current,
      entryId,
      HOLOGRAM_PLAYED_ENTRY_IDS_MAX,
    );
    soundEffects.playHologramOut();
  }, []);

  const clearChatOverlayOutTimers = useCallback(() => {
    for (const timerId of chatOverlayOutTimersRef.current.values()) {
      window.clearTimeout(timerId);
    }
    chatOverlayOutTimersRef.current.clear();
    chatOverlayIdsRef.current = [];
  }, []);

  const scheduleChatOverlayExitSound = useCallback(
    (messageId: string, ttlMs = CHAT_OVERLAY_TTL_MS) => {
      const prevIds = chatOverlayIdsRef.current;
      const nextIds = prevIds.includes(messageId)
        ? prevIds.slice(-MAX_CHAT_OVERLAY_ITEMS)
        : [...prevIds, messageId].slice(-MAX_CHAT_OVERLAY_ITEMS);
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

      const delayMs = Math.max(0, ttlMs - CHAT_OVERLAY_EXIT_LEAD_MS);
      const timerId = window.setTimeout(() => {
        chatOverlayOutTimersRef.current.delete(messageId);
        chatOverlayIdsRef.current = chatOverlayIdsRef.current.filter(
          (id) => id !== messageId,
        );
        if (presenceRef.current !== "afk") {
          soundEffects.playMessageOut();
        }
      }, delayMs);

      chatOverlayOutTimersRef.current.set(messageId, timerId);
    },
    [],
  );

  const triggerChatOverlayExitNow = useCallback((messageId: string) => {
    const existingTimer = chatOverlayOutTimersRef.current.get(messageId);
    if (existingTimer === undefined) {
      return;
    }
    window.clearTimeout(existingTimer);
    chatOverlayOutTimersRef.current.delete(messageId);
    chatOverlayIdsRef.current = chatOverlayIdsRef.current.filter(
      (id) => id !== messageId,
    );
    if (presenceRef.current !== "afk") {
      soundEffects.playMessageOut();
    }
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
      const next = pushWalkieTalkieOverlayItem(
        prev,
        message,
        MAX_CHAT_OVERLAY_ITEMS,
      );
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
      browserChatOverlayTimersRef.current.delete(message.id);
    }

    // Audio messages are expired by WalkieTalkieOverlayStack only after they
    // actually start and finish playing, so queued clips never expire while waiting.
    if (message.audio) {
      return;
    }

    const ttlMs = getChatOverlayMessageTtlMs(message);
    const timerId = window.setTimeout(() => {
      browserChatOverlayTimersRef.current.delete(message.id);
      setBrowserChatOverlayItems((prev) =>
        prev.filter((item) => item.id !== message.id),
      );
    }, ttlMs);

    browserChatOverlayTimersRef.current.set(message.id, timerId);
  }, []);

  const pushChatOverlaySignal = useCallback(
    (params: {
      tone: "ack" | "call";
      direction: "in" | "out";
      variant?: 1 | 2 | 3;
      ttlMs: number;
      subtitle: string;
      sender: {
        id?: string;
        username: string;
        avatarClosedUrl?: string | null;
        avatarOpenUrl?: string | null;
      };
    }) => {
      const id = `signal:${params.tone}:${Date.now()}-${Math.random()
        .toString(36)
        .slice(2, 8)}`;
      const message: ChatOverlaySignalMessage = {
        id,
        roomId:
          activeRoomIdRef.current ?? "00000000-0000-4000-8000-000000000000",
        sender: {
          id:
            params.sender.id ??
            (params.direction === "out"
              ? userRef.current?.id ?? "00000000-0000-4000-8000-000000000001"
              : "00000000-0000-4000-8000-000000000002"),
          username: params.sender.username,
          ...(params.sender.avatarClosedUrl
            ? { avatarClosedUrl: params.sender.avatarClosedUrl }
            : {}),
          ...(params.sender.avatarOpenUrl
            ? { avatarOpenUrl: params.sender.avatarOpenUrl }
            : {}),
        },
        text: params.subtitle,
        createdAt: new Date().toISOString(),
        overlaySignal: {
          tone: params.tone,
          direction: params.direction,
          ttlMs: params.ttlMs,
          ...(params.variant ? { variant: params.variant } : {}),
        },
      };
      if (isTauri || (isAndroid && canRenderAndroidOverlay())) {
        void nativeBridge.pushChatOverlayMessage(message).catch((err) => {
          console.error("[chat-overlay] Failed to push signal packet:", err);
        });
        return;
      }
      if (isAndroid) {
        return;
      }
      pushBrowserChatOverlay(message);
    },
    [isAndroid, isTauri, pushBrowserChatOverlay],
  );

  const stopSingleOverlay = useCallback(
    (queueEntryId: string) => {
      const removedClip = activePlaybacksRef.current.get(queueEntryId);
      if (removedClip) {
        mutedOverlayClipIdsRef.current.delete(removedClip.clipId);
      }
      clearOverlayTimersForEntry(queueEntryId);
      activePlaybacksRef.current.delete(queueEntryId);
      hologramInPlayedEntryIdsRef.current.delete(queueEntryId);
      syncNowPlayingFromMap();
      if (activeOverlayEntryIdsRef.current.delete(queueEntryId)) {
        playHologramOutOnce(queueEntryId);
        enqueueOverlayTask(async () => {
          await nativeBridge.hideOverlay(queueEntryId);
        });
      }
    },
    [
      clearOverlayTimersForEntry,
      enqueueOverlayTask,
      playHologramOutOnce,
      syncNowPlayingFromMap,
    ],
  );

  const stopRoomOverlays = useCallback(
    (roomId: string) => {
      const entryIdsToStop: string[] = [];
      for (const [entryId, clip] of activePlaybacksRef.current.entries()) {
        if (clip.roomId === roomId) {
          entryIdsToStop.push(entryId);
        }
      }
      for (const entryId of entryIdsToStop) {
        stopSingleOverlay(entryId);
      }

      for (const [streamId, entry] of [...liveAudioReceiversRef.current.entries()]) {
        if (entry.roomId === roomId) {
          liveAudioReceiversRef.current.delete(streamId);
          entry.player.destroy();
          entry.audioEl.remove();
          if (isTauri) {
            void nativeBridge.pushChatOverlayLiveVoice({ action: "stop", streamId });
          } else {
            setBrowserLiveVoices((prev) =>
              prev.filter((item) => item.streamId !== streamId),
            );
          }
        }
      }

      for (const [streamId, streamRoomId] of [...liveVideoRoomIdsRef.current.entries()]) {
        if (streamRoomId === roomId) {
          liveVideoRoomIdsRef.current.delete(streamId);
          liveVideoPendingChunksRef.current.delete(streamId);
          liveVideoReadyIdsRef.current.delete(streamId);
          activeOverlayEntryIdsRef.current.delete(streamId);
          playHologramOutOnce(streamId);
          enqueueOverlayTask(async () => {
            await nativeBridge.sendOverlayCommand({ type: "live_stop", streamId });
            await nativeBridge.hideOverlay(streamId);
          });
        }
      }
    },
    [enqueueOverlayTask, isTauri, playHologramOutOnce, stopSingleOverlay],
  );

  const stopOverlayNow = useCallback(() => {
    clearAllOverlayTimers();
    const hadActive = activeOverlayEntryIdsRef.current.size > 0;
    const firstActiveId = hadActive
      ? activeOverlayEntryIdsRef.current.values().next().value ?? null
      : null;
    activeOverlayEntryIdsRef.current.clear();
    activeLocalPreviewEntryIdsRef.current.clear();
    activePlaybacksRef.current.clear();
    hologramInPlayedEntryIdsRef.current.clear();
    hologramOutPlayedEntryIdsRef.current.clear();
    setNowPlaying(null);
    if (firstActiveId) {
      playHologramOutOnce(firstActiveId);
    }
    enqueueOverlayTask(async () => {
      await nativeBridge.sendOverlayCommand({ type: "stop" });
      await nativeBridge.hideOverlay();
    });
  }, [clearAllOverlayTimers, enqueueOverlayTask, playHologramOutOnce]);

  const scheduleOverlayCompletionCleanup = useCallback(
    (payload: PlaybackPayload, overlayVisible: boolean) => {
      const entryId = payload.queueEntryId;
      clearOverlayTimersForEntry(entryId);
      activePlaybacksRef.current.set(entryId, payload);
      syncNowPlayingFromMap();

      if (overlayVisible) {
        activeOverlayEntryIdsRef.current.add(entryId);
      }

      const effectiveDurationMs = resolveEffectiveOverlayDurationMs(
        payload,
        personalMaxVideoDurationSecRef.current,
      );
      const elapsedMs = computeTargetPositionMs(
        payload.startAtMs,
        clockOffsetRef.current,
        Date.now(),
      );
      const remainingMs = Math.max(0, effectiveDurationMs - elapsedMs);

      if (overlayVisible) {
        const outDelayMs = Math.max(0, remainingMs - HOLOGRAM_OUT_LEAD_MS);
        const outTimerId = window.setTimeout(() => {
          overlayHologramOutTimersRef.current.delete(entryId);
          if (activeOverlayEntryIdsRef.current.has(entryId)) {
            playHologramOutOnce(entryId);
          }
        }, outDelayMs);
        overlayHologramOutTimersRef.current.set(entryId, outTimerId);
      }

      const hideTimerId = window.setTimeout(() => {
        overlayHideTimersRef.current.delete(entryId);
        if (overlayVisible && activeOverlayEntryIdsRef.current.delete(entryId)) {
          playHologramOutOnce(entryId);
          enqueueOverlayTask(async () => {
            await nativeBridge.hideOverlay(entryId);
          });
        }
        hologramInPlayedEntryIdsRef.current.delete(entryId);
        activePlaybacksRef.current.delete(entryId);
        syncNowPlayingFromMap();
        updateRoomState(payload.roomId, (prev) => ({
          ...prev,
          voteSkip: prev.voteSkip?.queueEntryId === entryId ? null : prev.voteSkip,
        }));
      }, remainingMs + 250);
      overlayHideTimersRef.current.set(entryId, hideTimerId);
    },
    [
      clearOverlayTimersForEntry,
      enqueueOverlayTask,
      playHologramOutOnce,
      syncNowPlayingFromMap,
      updateRoomState,
    ],
  );

  const buildAuthenticatedPayload = useCallback(
    (payload: PlaybackPayload): PlaybackPayload => {
      const currentToken = tokenRef.current ?? "";
      const roomName =
        payload.roomName ??
        (joinedRoomIdsRef.current.size > 1
          ? resolveRoomNameById(payload.roomId)
          : undefined);
      return {
        ...payload,
        ...(roomName ? { roomName } : {}),
        mediaUrl: resolveAuthenticatedMediaUrl(
          serverBaseUrlRef.current,
          payload.mediaUrl,
          currentToken,
        ),
      };
    },
    [resolveRoomNameById],
  );

  const dispatchOverlayPrepare = useCallback(
    (payload: PlaybackPayload) => {
      const entryId = payload.queueEntryId;
      const effectiveDurationMs = resolveEffectiveOverlayDurationMs(
        payload,
        personalMaxVideoDurationSecRef.current,
      );
      const elapsedMs = computeTargetPositionMs(
        payload.startAtMs,
        clockOffsetRef.current,
        Date.now(),
      );
      if (elapsedMs >= effectiveDurationMs) {
        stopSingleOverlay(entryId);
        return;
      }

      activePlaybacksRef.current.set(entryId, payload);
      syncNowPlayingFromMap();

      if (
        !shouldPlayOverlayForEvent(
          presenceRef.current,
          joinedRoomIdsRef.current,
          payload.roomId,
        )
      ) {
        return;
      }

      if (isAndroid && !canRenderAndroidOverlay()) {
        return;
      }

      clearOverlayTimersForEntry(entryId);
      const authedPayload = buildAuthenticatedPayload(payload);
      const isNewOverlayClip = !activeOverlayEntryIdsRef.current.has(entryId);
      activeOverlayEntryIdsRef.current.add(entryId);
      if (isNewOverlayClip) {
        hologramInPlayedEntryIdsRef.current.delete(entryId);
        hologramOutPlayedEntryIdsRef.current.delete(entryId);
        // In Tauri desktop mode, `hologram-in.mp3` is triggered frame-locked
        // when the lazy overlay window emits `overlay:presented` on first paint.
        if (!isTauri) {
          playHologramInOnce(entryId);
        }
      }

      const prepareFallbackMs = PREBUFFER_LEAD_MS + effectiveDurationMs + 2500;
      const outTimerId = window.setTimeout(() => {
        overlayHologramOutTimersRef.current.delete(entryId);
        if (activeOverlayEntryIdsRef.current.has(entryId)) {
          playHologramOutOnce(entryId);
        }
      }, Math.max(0, PREBUFFER_LEAD_MS + effectiveDurationMs - HOLOGRAM_OUT_LEAD_MS));
      overlayHologramOutTimersRef.current.set(entryId, outTimerId);

      const hideTimerId = window.setTimeout(() => {
        overlayHideTimersRef.current.delete(entryId);
        if (activeOverlayEntryIdsRef.current.delete(entryId)) {
          playHologramOutOnce(entryId);
          hologramInPlayedEntryIdsRef.current.delete(entryId);
          activePlaybacksRef.current.delete(entryId);
          syncNowPlayingFromMap();
          updateRoomState(payload.roomId, (prev) => ({
            ...prev,
            voteSkip: prev.voteSkip?.queueEntryId === entryId ? null : prev.voteSkip,
          }));
          enqueueOverlayTask(async () => {
            await nativeBridge.hideOverlay(entryId);
          });
        }
      }, prepareFallbackMs);
      overlayHideTimersRef.current.set(entryId, hideTimerId);

      enqueueOverlayTask(async () => {
        await nativeBridge.showOverlay(authedPayload);
        await nativeBridge.sendOverlayCommand({
          type: "set_audio",
          volume: audioRef.current.volume,
          muted: audioRef.current.muted,
          videoVolume: videoVolumeRef.current,
          tone: audioToneRef.current,
          personalMaxVideoDurationSec: personalMaxVideoDurationSecRef.current,
        });
      });
    },
    [
      buildAuthenticatedPayload,
      clearOverlayTimersForEntry,
      enqueueOverlayTask,
      isAndroid,
      isTauri,
      playHologramInOnce,
      playHologramOutOnce,
      stopSingleOverlay,
      syncNowPlayingFromMap,
      updateRoomState,
    ],
  );

  const dispatchOverlayStart = useCallback(
    (payload: PlaybackPayload) => {
      const entryId = payload.queueEntryId;
      const effectiveDurationMs = resolveEffectiveOverlayDurationMs(
        payload,
        personalMaxVideoDurationSecRef.current,
      );
      const elapsedMs = computeTargetPositionMs(
        payload.startAtMs,
        clockOffsetRef.current,
        Date.now(),
      );
      if (elapsedMs >= effectiveDurationMs) {
        stopSingleOverlay(entryId);
        return;
      }

      const canPlayOverlay = shouldPlayOverlayForEvent(
        presenceRef.current,
        joinedRoomIdsRef.current,
        payload.roomId,
      );
      const alreadyPrepared = activeOverlayEntryIdsRef.current.has(entryId);
      scheduleOverlayCompletionCleanup(payload, canPlayOverlay);
      if (!canPlayOverlay) {
        return;
      }
      if (isAndroid && androidRadioActiveRef.current) {
        const authedPayload = buildAuthenticatedPayload(payload);
        void nativeBridge.postMobileNotification({
          id: `media:${entryId}`,
          channel: "media",
          title: `${payload.sender.username}${payload.roomName ? ` · #${payload.roomName}` : ""}`,
          body: payload.title,
          silent: true,
          ...(payload.mediaType !== "audio"
            ? { mediaUrl: authedPayload.mediaUrl, mediaType: payload.mediaType }
            : {}),
          previewPayload: authedPayload,
        });
        if (!canRenderAndroidOverlay()) {
          return;
        }
      }
      if (!alreadyPrepared) {
        hologramInPlayedEntryIdsRef.current.delete(entryId);
        hologramOutPlayedEntryIdsRef.current.delete(entryId);
        if (!isTauri) {
          playHologramInOnce(entryId);
        }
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
          videoVolume: videoVolumeRef.current,
          tone: audioToneRef.current,
          personalMaxVideoDurationSec: personalMaxVideoDurationSecRef.current,
        });
        await nativeBridge.sendOverlayCommand({
          type: "start",
          payload: authedPayload,
          clockOffsetMs: offsetMs,
        });
      });
    },
    [
      buildAuthenticatedPayload,
      enqueueOverlayTask,
      isAndroid,
      isTauri,
      playHologramInOnce,
      scheduleOverlayCompletionCleanup,
      stopSingleOverlay,
    ],
  );

  const pushPresenceToast = useCallback(
    (username: string, subtitle: string, tone: PresenceToastTone = "online") => {
      const id = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      const toast: PresenceToastItem = { id, username, subtitle, tone };
      if (isTauri || (isAndroid && canRenderAndroidOverlay())) {
        void nativeBridge.pushPresenceToast(toast).catch((err) => {
          console.error("[toast-overlay] pushPresenceToast failed:", err);
        });
        return;
      }
      if (isAndroid && presenceRef.current !== "afk" && tone === "nudge") {
        void nativeBridge.postMobileNotification({
          id: `nudge:${id}`,
          channel: "presence",
          title: username,
          body: subtitle,
          silent: true,
        });
      }
      setToasts((prev) => [...prev.slice(-3), toast]);
      window.setTimeout(() => {
        setToasts((prev) => prev.filter((item) => item.id !== id));
      }, 5200);
    },
    [isAndroid, isTauri],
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

  const clearAllLiveReceivers = useCallback(() => {
    for (const [streamId, entry] of liveAudioReceiversRef.current.entries()) {
      entry.radioFilter?.dispose();
      entry.player.destroy();
      entry.audioEl.remove();
      void nativeBridge.pushChatOverlayLiveVoice({ action: "stop", streamId });
    }
    liveAudioReceiversRef.current.clear();
    for (const streamId of ownLiveVoiceStreamIdsRef.current) {
      void nativeBridge.pushChatOverlayLiveVoice({ action: "stop", streamId });
    }
    ownLiveVoiceStreamIdsRef.current.clear();
    ownLiveVideoStreamIdsRef.current.clear();
    setBrowserLiveVoices([]);

    for (const streamId of liveVideoReadyIdsRef.current) {
      void nativeBridge.sendOverlayCommand({ type: "live_stop", streamId });
      void nativeBridge.hideOverlay(streamId);
    }
    for (const streamId of liveVideoPendingChunksRef.current.keys()) {
      void nativeBridge.hideOverlay(streamId);
    }
    liveVideoReadyIdsRef.current.clear();
    liveVideoPendingChunksRef.current.clear();
    liveVideoRoomIdsRef.current.clear();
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
      videoVolume: videoVolumeRef.current,
      tone: audioToneRef.current,
      personalMaxVideoDurationSec: personalMaxVideoDurationSecRef.current,
    });
    for (const entry of liveAudioReceiversRef.current.values()) {
      if (entry.radioFilter) {
        entry.radioFilter.setVolume(clampedVol, nextMuted);
        entry.radioFilter.setTone(audioToneRef.current);
      } else {
        entry.player.setAudio(clampedVol, nextMuted);
      }
    }
  }, []);

  const applySfxVolume = useCallback((nextSfxVolume: number) => {
    const clamped = Math.max(0, Math.min(1, nextSfxVolume));
    setSfxVolume(clamped);
    saveSfxVolume(clamped);
    soundEffects.setSfxVolume(clamped);
  }, []);

  const applyTtsVolume = useCallback((nextTtsVolume: number) => {
    const clamped = Math.max(0, Math.min(1, Number.isFinite(nextTtsVolume) ? nextTtsVolume : 0.75));
    setTtsVolume(clamped);
    saveTtsVolume(clamped);
    const master = audioRef.current.muted ? 0 : audioRef.current.volume;
    ttsPlayer.setVolume(clamped * master);
  }, []);

  const applyMicGain = useCallback((nextMicGain: number) => {
    const clamped = Math.max(0, Math.min(1, Number.isFinite(nextMicGain) ? nextMicGain : 0.5));
    setMicGain(clamped);
    saveMicGain(clamped);
  }, []);

  const applyAudioTone = useCallback((nextAudioTone: number) => {
    const clamped = Math.max(0, Math.min(1, Number.isFinite(nextAudioTone) ? nextAudioTone : 0.5));
    setAudioTone(clamped);
    audioToneRef.current = clamped;
    saveAudioTone(clamped);
    void nativeBridge.sendOverlayCommand({
      type: "set_audio",
      volume: audioRef.current.volume,
      muted: audioRef.current.muted,
      videoVolume: videoVolumeRef.current,
      tone: clamped,
      personalMaxVideoDurationSec: personalMaxVideoDurationSecRef.current,
    });
    for (const entry of liveAudioReceiversRef.current.values()) {
      entry.radioFilter?.setTone(clamped);
    }
  }, []);

  const applyLcdLevel = useCallback((nextLcdLevel: number) => {
    const clamped = Math.max(0, Math.min(1, Number.isFinite(nextLcdLevel) ? nextLcdLevel : 1));
    setLcdLevel(clamped);
    saveLcdLevel(clamped);
    if (typeof document !== "undefined" && document.documentElement) {
      document.documentElement.style.setProperty(
        "--lcd-brightness",
        lcdLevelToBrightness(clamped).toFixed(3),
      );
    }
  }, []);

  const applyVideoVolume = useCallback((nextVideoVolume: number) => {
    const clamped = Math.max(
      0,
      Math.min(1, Number.isFinite(nextVideoVolume) ? nextVideoVolume : 1),
    );
    setVideoVolume(clamped);
    videoVolumeRef.current = clamped;
    saveVideoVolume(clamped);
    void nativeBridge.sendOverlayCommand({
      type: "set_audio",
      volume: audioRef.current.volume,
      muted: audioRef.current.muted,
      videoVolume: clamped,
      tone: audioToneRef.current,
      personalMaxVideoDurationSec: personalMaxVideoDurationSecRef.current,
    });
  }, []);

  const applyPersonalMaxVideoDurationSec = useCallback((nextSec: number | null) => {
    const normalized =
      nextSec === null
        ? null
        : Math.max(
            MIN_PERSONAL_VIDEO_DURATION_SEC,
            Math.min(MAX_PERSONAL_VIDEO_DURATION_SEC, Math.round(nextSec)),
          );
    setPersonalMaxVideoDurationSec(normalized);
    personalMaxVideoDurationSecRef.current = normalized;
    savePersonalMaxVideoDurationSec(normalized);
    void nativeBridge.sendOverlayCommand({
      type: "set_audio",
      volume: audioRef.current.volume,
      muted: audioRef.current.muted,
      videoVolume: videoVolumeRef.current,
      tone: audioToneRef.current,
      personalMaxVideoDurationSec: normalized,
    });
  }, []);

  const applyUiScale = useCallback((nextScale: number) => {
    const clamped = clampUiScale(nextScale);
    setUiScale(clamped);
    saveUiScale(clamped);
    void nativeBridge.setUiScale(clamped).catch(() => {
      // Ignore scale application errors outside desktop runtime.
    });
  }, []);

  const applyLiveBroadcastMode = useCallback((enabled: boolean) => {
    setLiveBroadcastMode(enabled);
    saveLiveBroadcastMode(enabled);
  }, []);

  const applyTtsEnabled = useCallback((enabled: boolean) => {
    setTtsEnabled(enabled);
    saveTtsEnabled(enabled);
    ttsPlayer.setEnabled(enabled);
  }, []);

  useEffect(() => {
    if (!settingsOpen || typeof navigator === "undefined" || !navigator.mediaDevices?.enumerateDevices) {
      return;
    }
    let active = true;
    const refreshDevices = () => {
      void navigator.mediaDevices
        .enumerateDevices()
        .then((list) => {
          if (active) {
            setMediaDevicesList(list);
          }
        })
        .catch(() => {});
    };
    refreshDevices();
    navigator.mediaDevices.addEventListener?.("devicechange", refreshDevices);
    return () => {
      active = false;
      navigator.mediaDevices.removeEventListener?.("devicechange", refreshDevices);
    };
  }, [settingsOpen]);

  const handleLiveStart = useCallback(
    (payload: {
      streamId: string;
      kind: LiveStreamKind;
      mimeType: string;
      title?: string;
    }) => {
      const roomId = activeRoomIdRef.current;
      if (!roomId || !wsClientRef.current) {
        return false;
      }
      const sent = wsClientRef.current.send({
        type: "live:start",
        roomId,
        streamId: payload.streamId,
        kind: payload.kind,
        mimeType: payload.mimeType,
        ...(payload.title ? { title: payload.title } : {}),
      });
      if (sent && payload.kind === "video") {
        ownLiveVideoStreamIdsRef.current.add(payload.streamId);
      }
      if (
        sent &&
        payload.kind === "audio" &&
        userRef.current &&
        presenceRef.current !== "afk"
      ) {
        const startedAtMs = Date.now();
        ownLiveVoiceStreamIdsRef.current.add(payload.streamId);
        if (isTauri) {
          void nativeBridge.pushChatOverlayLiveVoice({
            action: "start",
            streamId: payload.streamId,
            senderUsername: userRef.current.username,
            senderAvatarClosedUrl: userRef.current.avatarClosedUrl ?? null,
            senderAvatarOpenUrl: userRef.current.avatarOpenUrl ?? null,
            startedAtMs,
            micLevel: 0,
          });
        } else if (!isAndroid) {
          const username = userRef.current.username;
          const avatarClosedUrl = userRef.current.avatarClosedUrl ?? null;
          const avatarOpenUrl = userRef.current.avatarOpenUrl ?? null;
          setBrowserLiveVoices((prev) => [
            ...prev.filter((item) => item.streamId !== payload.streamId),
            {
              streamId: payload.streamId,
              senderUsername: username,
              senderAvatarClosedUrl: avatarClosedUrl,
              senderAvatarOpenUrl: avatarOpenUrl,
              startedAtMs,
              micLevel: 0,
            },
          ]);
        }
      }
      return sent;
    },
    [isAndroid, isTauri],
  );

  const handleLiveChunk = useCallback(
    (payload: {
      streamId: string;
      seq: number;
      data: string;
      micLevel?: number;
    }) => {
      const roomId = activeRoomIdRef.current;
      if (!roomId || !wsClientRef.current) {
        return false;
      }
      if (
        ownLiveVoiceStreamIdsRef.current.has(payload.streamId) &&
        payload.micLevel !== undefined
      ) {
        if (isTauri) {
          void nativeBridge.pushChatOverlayLiveVoice({
            action: "level",
            streamId: payload.streamId,
            micLevel: payload.micLevel,
          });
        } else if (!isAndroid) {
          const level = payload.micLevel;
          setBrowserLiveVoices((prev) =>
            prev.map((item) =>
              item.streamId === payload.streamId
                ? { ...item, micLevel: level }
                : item,
            ),
          );
        }
      }
      return wsClientRef.current.send({
        type: "live:chunk",
        roomId,
        streamId: payload.streamId,
        seq: payload.seq,
        data: payload.data,
        ...(payload.micLevel !== undefined
          ? { micLevel: payload.micLevel }
          : {}),
      });
    },
    [isAndroid, isTauri],
  );

  const handleLiveStop = useCallback(
    (streamId: string) => {
      ownLiveVideoStreamIdsRef.current.delete(streamId);
      if (ownLiveVoiceStreamIdsRef.current.delete(streamId)) {
        if (isTauri) {
          void nativeBridge.pushChatOverlayLiveVoice({
            action: "stop",
            streamId,
          });
        } else if (!isAndroid) {
          setBrowserLiveVoices((prev) =>
            prev.filter((item) => item.streamId !== streamId),
          );
        }
      }
      const roomId = activeRoomIdRef.current;
      if (!roomId || !wsClientRef.current) {
        return false;
      }
      return wsClientRef.current.send({
        type: "live:stop",
        roomId,
        streamId,
      });
    },
    [isAndroid, isTauri],
  );
  handleLiveStopRef.current = handleLiveStop;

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
        clearAllLiveReceivers();
      }
    },
    [clearAllChatOverlays, clearAllLiveReceivers, stopOverlayNow],
  );

  const handleAndroidHudScaleChange = useCallback(
    (nextScale: number) => {
      if (!isAndroid) {
        return;
      }
      const clamped = clampAndroidHudScale(nextScale);
      setAndroidHudScale(clamped);
      void nativeBridge.setAndroidHudScale(clamped);
      void nativeBridge.triggerHaptic("tick");
    },
    [isAndroid],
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
    soundEffects.setSfxVolume(sfxVolume);
  }, [sfxVolume]);

  useEffect(() => {
    const master = muted ? 0 : volume;
    ttsPlayer.setVolume(ttsVolume * master);
  }, [ttsVolume, volume, muted]);

  useEffect(() => {
    if (typeof document !== "undefined" && document.documentElement) {
      document.documentElement.style.setProperty(
        "--lcd-brightness",
        lcdLevelToBrightness(lcdLevel).toFixed(3),
      );
    }
  }, [lcdLevel]);

  useEffect(() => {
    ttsPlayer.setEnabled(ttsEnabled);
  }, [ttsEnabled]);

  useEffect(() => {
    ttsPlayer.setCredentials(serverBaseUrl, token);
  }, [serverBaseUrl, token]);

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

  // --- Sync click-to-dismiss from standalone chat overlay window to the real exit timer ---
  useEffect(() => {
    if (!isTauri) {
      return;
    }
    return nativeBridge.onChatOverlayDismissed((messageId) => {
      triggerChatOverlayExitNow(messageId);
    });
  }, [isTauri, triggerChatOverlayExitNow]);

  // --- Silent startup update check 5s after authentication in Tauri ---
  useEffect(() => {
    if (!isTauri || !user?.id || SHOULD_SUPPRESS_AUTO_UPDATE_POPUP) {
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
        .getAppVersion()
        .then((version) => {
          const trimmed = version.trim();
          if (trimmed.length > 0) {
            setAppVersion(trimmed.startsWith("v") ? trimmed : `v${trimmed}`);
          }
        })
        .catch(() => {
          // Keep Vite package version fallback.
        });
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

  // --- Frame-locked hologram-in SFX when lazy overlay window renders ---
  useEffect(() => {
    return nativeBridge.onOverlayPresented((queueEntryId) => {
      if (
        isTauri &&
        presenceRef.current !== "afk" &&
        (activeOverlayEntryIdsRef.current.has(queueEntryId) ||
          queueEntryId.startsWith("preview:"))
      ) {
        playHologramInOnce(queueEntryId);
      }
      const pending = liveVideoPendingChunksRef.current.get(queueEntryId);
      if (pending !== undefined) {
        liveVideoPendingChunksRef.current.delete(queueEntryId);
        liveVideoReadyIdsRef.current.add(queueEntryId);
        for (const chunk of pending) {
          void nativeBridge.sendOverlayCommand({
            type: "live_chunk",
            streamId: queueEntryId,
            seq: chunk.seq,
            data: chunk.data,
          });
        }
      }
    });
  }, [isTauri, playHologramInOnce]);

  // Forward active room vote-skip state to the overlay window so its HUD popup
  // and dragbar counter stay in lockstep with the server.
  useEffect(() => {
    void nativeBridge.sendOverlayCommand({
      type: "vote_skip_state",
      voteSkip,
    });
  }, [voteSkip]);

  // Trigger live stop (for broadcaster's own stream) or Vote Skip from the overlay dragbar `×` button or HUD popup.
  useEffect(() => {
    return nativeBridge.onOverlayVoteSkip((queueEntryId) => {
      handleOverlayCloseOrVoteSkip({
        queueEntryId,
        isOwnLiveVideo: ownLiveVideoStreamIdsRef.current.has(queueEntryId),
        isActiveLiveVideo: liveVideoRoomIdsRef.current.has(queueEntryId),
        stopOwnLiveVideo: (streamId) =>
          stopLiveVideoRef.current?.(streamId) ?? false,
        fallbackLiveStop: (streamId) => {
          handleLiveStopRef.current(streamId);
        },
        voteSkip: (entryId) => {
          void handleVoteSkipRef.current?.(entryId);
        },
      });
    });
  }, []);

  // Forward per-clip mute toggles from overlay WebViews (Android long-press / double-tap mini).
  useEffect(() => {
    return nativeBridge.onClipMuteToggle((clipId) => {
      if (mutedOverlayClipIdsRef.current.has(clipId)) {
        mutedOverlayClipIdsRef.current.delete(clipId);
      } else {
        mutedOverlayClipIdsRef.current.add(clipId);
      }
      androidOverlayAudioMixer.setAudio({
        volume: audioRef.current.volume,
        muted: audioRef.current.muted,
        videoVolume: videoVolumeRef.current,
        tone: audioToneRef.current,
        mutedClipIds: Array.from(mutedOverlayClipIdsRef.current),
        personalMaxVideoDurationSec: personalMaxVideoDurationSecRef.current,
      });
    });
  }, []);

  // Re-check WebSocket liveness whenever the app window wakes/becomes visible.
  useEffect(() => {
    if (typeof document === "undefined") {
      return;
    }
    const onVisibilityChange = () => {
      if (!document.hidden) {
        wsClientRef.current?.checkLiveness();
      }
    };
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => {
      document.removeEventListener("visibilitychange", onVisibilityChange);
    };
  }, []);

  // --- Subscribe rate-limit lock countdown ---
  useEffect(() => {
    if (subscribeLockedUntilMs <= 0) {
      setSubscribeCooldownSec(0);
      return;
    }
    const updateRemaining = () => {
      const remainingMs = subscribeLockedUntilMs - Date.now();
      if (remainingMs <= 0) {
        setSubscribeLockedUntilMs(0);
        setSubscribeCooldownSec(0);
        return false;
      }
      setSubscribeCooldownSec(Math.max(1, Math.ceil(remainingMs / 1000)));
      return true;
    };
    if (!updateRemaining()) {
      return;
    }
    const timer = window.setInterval(() => {
      if (!updateRemaining()) {
        window.clearInterval(timer);
      }
    }, 500);
    return () => window.clearInterval(timer);
  }, [subscribeLockedUntilMs]);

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
        case "replay_last": {
          const lastEntry = selectLastPlayedEntry(historyRef.current);
          if (activeRoomRef.current && lastEntry) {
            soundEffects.playClick();
            handlePreviewHistoryItemRef.current?.(lastEntry);
          }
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
        case "request_quit": {
          void ttsPlayer
            .playShutdownAndWait()
            .finally(() => {
              void nativeBridge.confirmQuit();
            });
          break;
        }
        case "toggle_radio_hud": {
          setRadioHudMode((prev) => {
            const next: RadioHudMode = prev === "hidden" ? "expanded" : "hidden";
            saveRadioHudMode(next);
            return next;
          });
          break;
        }
        case "toggle_radio_mute": {
          setRadioMuted((prev) => {
            const next = !prev;
            saveRadioMuted(next);
            return next;
          });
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
      setStartupAuthState({ status: "idle" });
      return;
    }
    const savedUrl = loadServerUrl();
    let cancelled = false;

    const stopStartupWaiter = () => {
      startupWaiterRef.current?.stop();
      startupWaiterRef.current = null;
    };

    const startWaitingForServer = (message: string) => {
      if (cancelled) {
        return;
      }
      stopStartupWaiter();
      const waiter = new ServerWaiter({
        serverUrl: savedUrl,
        onStatusChange: (state) => {
          if (cancelled) {
            return;
          }
          setStartupAuthState({
            status: "waiting",
            serverUrl: savedUrl,
            attempt: state.attempt,
            checking: state.checking,
            nextRetryAtMs: state.nextRetryAtMs,
            message,
          });
        },
        onServerReady: async () => {
          if (cancelled) {
            return;
          }
          await attemptRestoreSession(true);
        },
      });
      startupWaiterRef.current = waiter;
      waiter.start();
    };

    const attemptAutoRelogin = async () => {
      const savedCreds = loadSavedCredentials(savedUrl);
      if (!savedCreds) {
        clearAuthToken();
        setToken(null);
        setUser(null);
        setStartupAuthState({ status: "idle" });
        setSessionMessage("Zapisana sesja wygasła — zaloguj się ponownie.");
        return;
      }

      setStartupAuthState({
        status: "checking",
        serverUrl: savedUrl,
        message: "Odświeżanie sesji zapisanymi danymi...",
      });

      try {
        const auth = await apiClient.login(savedUrl, savedCreds);
        if (cancelled) {
          return;
        }
        saveServerUrl(savedUrl);
        saveAuthToken(auth.token);
        setServerBaseUrl(savedUrl);
        setToken(auth.token);
        setUser(auth.user);
        setSessionMessage(null);
        setStartupAuthState({ status: "idle" });
      } catch (err: unknown) {
        if (cancelled) {
          return;
        }
        if (isServerUnavailableError(err)) {
          startWaitingForServer(
            "Serwer jest obecnie niedostępny. Czekamy na jego uruchomienie, aby zalogować się automatycznie.",
          );
          return;
        }
        clearAuthToken();
        setToken(null);
        setUser(null);
        setStartupAuthState({ status: "idle" });
        setSessionMessage(
          "Zapisana sesja wygasła i nie udało się zalogować zapisanymi danymi — sprawdź login i hasło.",
        );
      }
    };

    const attemptRestoreSession = async (isAfterWait: boolean) => {
      if (cancelled) {
        return;
      }
      setStartupAuthState({
        status: "checking",
        serverUrl: savedUrl,
        message: isAfterWait
          ? "Serwer online — logowanie z zapisanej sesji..."
          : "Automatyczne logowanie z zapisanej sesji...",
      });

      try {
        const me = await apiClient.getMe(savedUrl, savedToken);
        if (cancelled) {
          return;
        }
        setServerBaseUrl(savedUrl);
        setToken(savedToken);
        setUser(me.user);
        setSessionMessage(null);
        setStartupAuthState({ status: "idle" });
      } catch (err: unknown) {
        if (cancelled) {
          return;
        }
        if (err instanceof ApiClientError && err.status === 401) {
          await attemptAutoRelogin();
          return;
        }
        if (isServerUnavailableError(err)) {
          startWaitingForServer(
            "Serwer jest obecnie wyłączony lub niedostępny. Czekamy na jego uruchomienie — zalogujemy się automatycznie.",
          );
          return;
        }
        setUser(null);
        setStartupAuthState({ status: "idle" });
        setSessionMessage(
          "Nie udało się automatycznie połączyć z serwerem. Zaloguj się ręcznie.",
        );
      }
    };

    void attemptRestoreSession(false);

    return () => {
      cancelled = true;
      stopStartupWaiter();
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
      updateRoomState(roomId, (prev) => ({
        ...prev,
        history: res.items,
      }));
    } catch (err) {
      setHistoryError(
        err instanceof ApiClientError
          ? err.message
          : "Nie udało się pobrać historii kanału.",
      );
    } finally {
      setHistoryLoading(false);
    }
  }, []);

  const performJoinRoom = useCallback(
    async (
      roomId: string,
      password?: string,
      options?: { focus?: boolean },
    ) => {
      const currentToken = tokenRef.current;
      if (!currentToken) {
        return;
      }
      const shouldFocus = options?.focus !== false;
      const joined = await apiClient.joinRoom(
        serverBaseUrlRef.current,
        currentToken,
        roomId,
        password ? { password } : {},
      );

      setJoinedRoomIds((prev) => {
        const next = prev.includes(joined.room.id)
          ? prev
          : [...prev, joined.room.id];
        joinedRoomIdsRef.current = new Set(next);
        saveJoinedRoomIds(next);
        return next;
      });

      setRoomStates((prev) => {
        const existing = prev[joined.room.id];
        return {
          ...prev,
          [joined.room.id]: existing
            ? { ...existing, room: joined.room, members: joined.members }
            : {
                ...createEmptyRoomState(joined.room),
                members: joined.members,
              },
        };
      });

      if (shouldFocus || !activeRoomIdRef.current) {
        if (activeRoomIdRef.current && activeRoomIdRef.current !== joined.room.id) {
          soundEffects.playRoomSwitch();
        }
        setFocusedRoomId(joined.room.id);
        setNudgeCooldownSec(0);
        saveLastRoomId(joined.room.id);
      }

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
    [fetchRoomHistory],
  );

  const removeLocalRoomMembership = useCallback(
    (roomId: string) => {
      stopRoomOverlays(roomId);

      setJoinedRoomIds((prev) => {
        const next = prev.filter((id) => id !== roomId);
        joinedRoomIdsRef.current = new Set(next);
        saveJoinedRoomIds(next);

        if (activeRoomIdRef.current === roomId) {
          const fallbackId = next[0] ?? null;
          setFocusedRoomId(fallbackId);
          setNudgeCooldownSec(0);
          if (fallbackId) {
            saveLastRoomId(fallbackId);
          } else {
            clearLastRoomId();
          }
        }
        return next;
      });

      setRoomStates((prev) => {
        if (!(roomId in prev)) {
          return prev;
        }
        const copy = { ...prev };
        delete copy[roomId];
        return copy;
      });
    },
    [stopRoomOverlays],
  );

  const performLeaveRoom = useCallback(
    (roomId: string) => {
      if (!joinedRoomIdsRef.current.has(roomId)) {
        return;
      }
      wsClientRef.current?.send({
        type: "room:leave",
        roomId,
      });
      removeLocalRoomMembership(roomId);
      setRooms((prev) =>
        prev.map((r) =>
          r.id === roomId
            ? { ...r, memberCount: Math.max(0, r.memberCount - 1) }
            : r,
        ),
      );
      void refreshRoomsList().catch(() => {
        // Ignore secondary refresh errors.
      });
      soundEffects.playRoomSwitch();
    },
    [removeLocalRoomMembership, refreshRoomsList],
  );

  // --- Realtime WebSocket connection lifecycle ---
  useEffect(() => {
    if (!user || !token || (isAndroid && !androidRadioActive)) {
      wsClientRef.current?.disconnect();
      wsClientRef.current = null;
      return;
    }

    const handleWsMessage = (msg: ServerWsMessage) => {
      switch (msg.type) {
        case "auth:ok": {
          const storedJoinedSnapshot = loadJoinedRoomIds();
          const storedFocusedSnapshot = loadLastRoomId();
          const isInitialRestore = !initialSessionRestoredRef.current;
          if (isInitialRestore) {
            pendingSessionRestoreRef.current = true;
          }
          setUser(msg.user);
          if (systemOnlineAnnouncedForUserRef.current !== msg.user.id) {
            systemOnlineAnnouncedForUserRef.current = msg.user.id;
            ttsPlayer.setCredentials(serverBaseUrlRef.current, tokenRef.current);
            const suppressSystemOnline =
              isAndroid &&
              (isAndroidHeadlessRadio() ||
                loadSystemOnlineAnnouncedUser() === msg.user.id);
            if (!suppressSystemOnline) {
              ttsPlayer.enqueue("system_online");
              if (isAndroid) {
                saveSystemOnlineAnnouncedUser(msg.user.id);
              }
            }
            ttsPlayer.preload("system_offline");
          }
          if (activeRoomIdRef.current) {
            void fetchRoomHistory(activeRoomIdRef.current);
          }
          wsClientRef.current?.send({
            type: "presence:set",
            status: presenceRef.current,
          });
          void refreshRoomsList()
            .then(async (listed) => {
              const currentJoined = [...joinedRoomIdsRef.current];
              const savedFocusedId = isInitialRestore
                ? storedFocusedSnapshot ?? activeRoomIdRef.current
                : activeRoomIdRef.current ?? storedFocusedSnapshot;

              const candidateIds = isInitialRestore
                ? storedJoinedSnapshot.length > 0
                  ? storedJoinedSnapshot
                  : savedFocusedId
                    ? [savedFocusedId]
                    : [msg.defaultRoomId]
                : currentJoined.length > 0
                  ? currentJoined
                  : storedJoinedSnapshot.length > 0
                    ? storedJoinedSnapshot
                    : [msg.defaultRoomId];

              const validRoomIds = candidateIds.filter((id) => {
                const found = listed.find((r) => r.id === id);
                if (!found) {
                  return false;
                }
                return !found.hasPassword || currentJoined.includes(id);
              });

              const roomsToJoin =
                validRoomIds.length > 0 ? validRoomIds : [msg.defaultRoomId];
              const focusTarget =
                savedFocusedId && roomsToJoin.includes(savedFocusedId)
                  ? savedFocusedId
                  : roomsToJoin[0];

              initialSessionRestoredRef.current = true;
              pendingSessionRestoreRef.current = false;

              // If the server auto-joined defaultRoomId, leave it when it wasn't in the restored set
              if (
                !roomsToJoin.includes(msg.defaultRoomId) &&
                joinedRoomIdsRef.current.has(msg.defaultRoomId)
              ) {
                wsClientRef.current?.send({
                  type: "room:leave",
                  roomId: msg.defaultRoomId,
                });
                removeLocalRoomMembership(msg.defaultRoomId);
              }

              for (const rid of roomsToJoin) {
                try {
                  await performJoinRoom(rid, undefined, {
                    focus: rid === focusTarget,
                  });
                } catch {
                  // Continue joining remaining rooms if one fails
                }
              }

              saveJoinedRoomIds(roomsToJoin);
              if (focusTarget) {
                saveLastRoomId(focusTarget);
              }
            })
            .catch((err: unknown) => {
              pendingSessionRestoreRef.current = false;
              if (err instanceof ApiClientError) {
                setBannerError(err.message);
              }
            });
          break;
        }

        case "room:state": {
          const roomId = msg.room.id;
          setJoinedRoomIds((prev) => {
            if (prev.includes(roomId)) {
              return prev;
            }
            const next = [...prev, roomId];
            joinedRoomIdsRef.current = new Set(next);
            if (!pendingSessionRestoreRef.current) {
              saveJoinedRoomIds(next);
            }
            return next;
          });
          if (!activeRoomIdRef.current && !pendingSessionRestoreRef.current) {
            setFocusedRoomId(roomId);
            saveLastRoomId(roomId);
          }

          setRoomStates((prev) => {
            const existing = prev[roomId];
            return {
              ...prev,
              [roomId]: {
                room: msg.room,
                members: msg.members,
                queue: msg.queue,
                voteSkip: msg.voteSkip ?? null,
                chatMessages: (msg.chatMessages ?? []).slice(
                  -CHAT_ROOM_HISTORY_LIMIT,
                ),
                history: existing?.history ?? [],
              },
            };
          });

          setRooms((prev) => {
            const exists = prev.some((r) => r.id === roomId);
            return exists
              ? prev.map((r) => (r.id === roomId ? msg.room : r))
              : [...prev, msg.room];
          });

          if (msg.room.kind === "radio" && msg.radioNowPlaying !== undefined) {
            setRadioNowPlayingByRoomId((prev) => ({
              ...prev,
              [roomId]: msg.radioNowPlaying ?? null,
            }));
          }

          const activeList =
            msg.activePlaybacks && msg.activePlaybacks.length > 0
              ? msg.activePlaybacks
              : msg.nowPlaying
                ? [msg.nowPlaying]
                : [];
          const validActive = activeList.filter((clip) => {
            const elapsedMs = computeTargetPositionMs(
              clip.startAtMs,
              clockOffsetRef.current,
              Date.now(),
            );
            return elapsedMs < clip.durationMs - 500;
          });

          const validIds = new Set(validActive.map((c) => c.queueEntryId));
          for (const [existingId, existingClip] of [
            ...activePlaybacksRef.current.entries(),
          ]) {
            if (existingClip.roomId === roomId && !validIds.has(existingId)) {
              stopSingleOverlay(existingId);
            }
          }
          for (const clip of validActive) {
            activePlaybacksRef.current.set(clip.queueEntryId, clip);
            if (!activeOverlayEntryIdsRef.current.has(clip.queueEntryId)) {
              dispatchOverlayStart(clip);
            }
          }
          syncNowPlayingFromMap();
          break;
        }

        case "room:left": {
          if (joinedRoomIdsRef.current.has(msg.roomId)) {
            removeLocalRoomMembership(msg.roomId);
          }
          break;
        }

        case "room:presence": {
          if (
            joinedRoomIdsRef.current.has(msg.roomId) &&
            userRef.current &&
            msg.userId !== userRef.current.id
          ) {
            const roomLabel = msg.roomName ?? resolveRoomNameById(msg.roomId);
            if (!msg.muteSound) {
              soundEffects.playRoomSwitch();
            }
            if (msg.action === "left") {
              pushPresenceToast(
                msg.username,
                roomLabel
                  ? `wyszedł(a) z kanału ${roomLabel}.`
                  : "wyszedł(a) z kanału.",
                "offline",
              );
            } else {
              pushPresenceToast(
                msg.username,
                roomLabel
                  ? `wszedł(a) na kanał ${roomLabel}.`
                  : "wszedł(a) na kanał.",
                "online",
              );
            }
          }
          break;
        }

        case "room:ejected": {
          const roomName = resolveRoomNameById(msg.roomId) ?? "kanału";
          removeLocalRoomMembership(msg.roomId);
          soundEffects.playError();
          const verb = msg.action === "banned" ? "Zostałeś zbanowany" : "Zostałeś wyrzucony";
          setBannerError(
            msg.reason
              ? `${verb} z kanału ${roomName}: ${msg.reason}`
              : `${verb} z kanału ${roomName}.`,
          );
          void refreshRoomsList().catch(() => {
            // Ignore secondary refresh error.
          });
          break;
        }

        case "room:deleted": {
          const deletedName = resolveRoomNameById(msg.roomId);
          removeLocalRoomMembership(msg.roomId);
          setRooms((prev) => prev.filter((r) => r.id !== msg.roomId));
          setRadioNowPlayingByRoomId((prev) => {
            if (!(msg.roomId in prev)) return prev;
            const copy = { ...prev };
            delete copy[msg.roomId];
            return copy;
          });
          if (deletedName) {
            showTransientNotice(`Kanał "${deletedName}" został usunięty.`);
          }
          break;
        }

        case "radio:now_playing": {
          setRadioNowPlayingByRoomId((prev) => ({
            ...prev,
            [msg.roomId]: msg.trackTitle,
          }));
          break;
        }

        case "queue:state": {
          if (joinedRoomIdsRef.current.has(msg.roomId)) {
            updateRoomState(msg.roomId, (prev) => ({
              ...prev,
              queue: msg.queue,
            }));
            void fetchRoomHistory(msg.roomId);
          }
          break;
        }

        case "presence:update": {
          const liveCountsByRoomId = new Map<string, number>();
          setRoomStates((prev) => {
            let changed = false;
            const next: Record<string, JoinedRoomState> = {};
            for (const [rid, state] of Object.entries(prev)) {
              const hasMember = state.members.some(
                (member) => member.userId === msg.userId,
              );
              if (hasMember) {
                const isInThisRoom =
                  msg.status !== "offline" &&
                  (msg.roomIds !== undefined
                    ? msg.roomIds.includes(rid)
                    : msg.roomId === rid);
                const nextStatus = isInThisRoom ? msg.status : "offline";
                const updatedMembers = state.members.map((member) =>
                  member.userId === msg.userId
                    ? {
                        ...member,
                        status: nextStatus,
                        devices: isInThisRoom ? (msg.devices ?? member.devices) : [],
                      }
                    : member,
                );
                const liveOnlineCount = updatedMembers.filter(
                  (m) => m.status !== "offline",
                ).length;
                liveCountsByRoomId.set(rid, liveOnlineCount);
                changed = true;
                next[rid] = {
                  ...state,
                  room: { ...state.room, memberCount: liveOnlineCount },
                  members: updatedMembers,
                };
              } else {
                next[rid] = state;
              }
            }
            return changed ? next : prev;
          });
          if (liveCountsByRoomId.size > 0) {
            setRooms((prev) =>
              prev.map((room) => {
                const count = liveCountsByRoomId.get(room.id);
                return count !== undefined && count !== room.memberCount
                  ? { ...room, memberCount: count }
                  : room;
              }),
            );
          }
          if (
            msg.notifyToast &&
            userRef.current &&
            msg.userId !== userRef.current.id
          ) {
            const playAudio = !msg.muteSound;
            const playTts = playAudio && !msg.muteTts;
            if (msg.status === "offline") {
              if (playAudio) {
                const sfxDone = soundEffects.playUserOffline();
                if (playTts) {
                  ttsPlayer.enqueue("offline", msg.username, sfxDone);
                }
              }
              pushPresenceToast(msg.username, "wyszedł(a) offline.", "offline");
            } else {
              if (playAudio) {
                const sfxDone = soundEffects.playUserOnline();
                if (playTts) {
                  ttsPlayer.enqueue("online", msg.username, sfxDone);
                }
              }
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
          if (joinedRoomIdsRef.current.has(msg.roomId)) {
            updateRoomState(msg.roomId, (prev) => ({
              ...prev,
              voteSkip: null,
            }));
            dispatchOverlayPrepare(msg);
          }
          break;
        }

        case "playback:start": {
          if (joinedRoomIdsRef.current.has(msg.roomId)) {
            dispatchOverlayStart(msg);
            void fetchRoomHistory(msg.roomId);
          }
          break;
        }

        case "playback:skip": {
          if (joinedRoomIdsRef.current.has(msg.roomId)) {
            updateRoomState(msg.roomId, (prev) => ({
              ...prev,
              voteSkip:
                prev.voteSkip?.queueEntryId === msg.queueEntryId
                  ? null
                  : prev.voteSkip,
            }));
            stopSingleOverlay(msg.queueEntryId);
            void fetchRoomHistory(msg.roomId);
          }
          break;
        }

        case "playback:clear": {
          if (joinedRoomIdsRef.current.has(msg.roomId)) {
            updateRoomState(msg.roomId, (prev) => ({
              ...prev,
              voteSkip: null,
              queue: [],
            }));
            stopRoomOverlays(msg.roomId);
            void fetchRoomHistory(msg.roomId);
          }
          break;
        }

        case "playback:vote_skip_state": {
          if (joinedRoomIdsRef.current.has(msg.roomId)) {
            updateRoomState(msg.roomId, (prev) => ({
              ...prev,
              voteSkip: {
                roomId: msg.roomId,
                queueEntryId: msg.queueEntryId,
                votes: msg.votes,
                required: msg.required,
                voterUserIds: msg.voterUserIds,
              },
            }));
          }
          break;
        }

        case "room:nudge": {
          if (
            joinedRoomIdsRef.current.has(msg.roomId) &&
            presenceRef.current !== "afk"
          ) {
            triggerNudgeShake();
            const sfxDone = soundEffects.playPtt();
            ttsPlayer.enqueue("ptt", msg.from.username, sfxDone);
            pushPresenceToast(msg.from.username, "szturchnął(a) kanał!", "nudge");
          }
          break;
        }

        case "room:signal": {
          if (
            joinedRoomIdsRef.current.has(msg.roomId) &&
            presenceRef.current !== "afk"
          ) {
            if (msg.kind === "subscribe") {
              triggerSubscribeEffect(false);
            } else if (msg.kind === "ack") {
              void soundEffects.playAck();
              pushChatOverlaySignal({
                tone: "ack",
                direction: "in",
                ttlMs: 2600,
                subtitle: "potwierdza odbiór",
                sender: msg.from,
              });
            } else {
              const variant: 1 | 2 | 3 =
                msg.kind === "call2" ? 2 : msg.kind === "call3" ? 3 : 1;
              void soundEffects.playCall(variant);
              pushChatOverlaySignal({
                tone: "call",
                direction: "in",
                variant,
                ttlMs: 3800,
                subtitle: "wywołuje kanał",
                sender: msg.from,
              });
            }
          }
          break;
        }

        case "room:invite": {
          if (presenceRef.current !== "afk") {
            if (isTauri || (isAndroid && canRenderAndroidOverlay())) {
              void nativeBridge.pushChannelInviteOverlay(msg).catch((err) => {
                console.error("[invite-overlay] pushChannelInviteOverlay failed:", err);
                if (isAndroid) {
                  void nativeBridge.postChannelInviteNotification(msg).catch(() => {});
                }
              });
            } else {
              if (isAndroid) {
                void nativeBridge.postChannelInviteNotification(msg).catch(() => {});
              }
              soundEffects.playHologramIn();
              const ttlMs = msg.ttlMs > 0 ? msg.ttlMs : ROOM_INVITE_TTL_MS;
              const now = Date.now();
              setIncomingInvites((prev) => {
                const filtered = prev.filter(
                  (e) => e.invite.inviteId !== msg.inviteId,
                );
                return [...filtered, { invite: msg, receivedAtMs: now }].slice(-3);
              });
              const existingTimer = inviteTimersRef.current.get(msg.inviteId);
              if (existingTimer !== undefined) {
                window.clearTimeout(existingTimer);
              }
              const timer = window.setTimeout(() => {
                inviteTimersRef.current.delete(msg.inviteId);
                setIncomingInvites((prev) =>
                  prev.map((e) =>
                    e.invite.inviteId === msg.inviteId
                      ? { ...e, dismissing: true }
                      : e,
                  ),
                );
                const exitTimer = window.setTimeout(() => {
                  inviteExitTimersRef.current.delete(msg.inviteId);
                  setIncomingInvites((prev) =>
                    prev.filter((e) => e.invite.inviteId !== msg.inviteId),
                  );
                }, 280);
                inviteExitTimersRef.current.set(msg.inviteId, exitTimer);
              }, ttlMs);
              inviteTimersRef.current.set(msg.inviteId, timer);
            }
          }
          break;
        }

        case "chat:message": {
          if (joinedRoomIdsRef.current.has(msg.message.roomId)) {
            updateRoomState(msg.message.roomId, (prev) => {
              if (prev.chatMessages.some((existing) => existing.id === msg.message.id)) {
                return prev;
              }
              return {
                ...prev,
                chatMessages: [...prev.chatMessages, msg.message].slice(
                  -CHAT_ROOM_HISTORY_LIMIT,
                ),
              };
            });
            const isLiveVoiceArchive =
              msg.message.audio?.title === "Głosówka na żywo" ||
              (!msg.message.audio &&
                msg.message.text.startsWith("● Głosówka na żywo"));
            if (presenceRef.current !== "afk" && !isLiveVoiceArchive) {
              soundEffects.playMessageIn();
              scheduleChatOverlayExitSound(
                msg.message.id,
                computeChatOverlayTtlMs(msg.message),
              );
              if (isAndroid && androidRadioActiveRef.current) {
                void nativeBridge.postMobileNotification({
                  id: `chat:${msg.message.id}`,
                  channel: "chat",
                  title: msg.message.sender.username,
                  body: msg.message.audio
                    ? `Głosówka: ${msg.message.audio.title || "wiadomość głosowa"}`
                    : msg.message.text,
                  silent: true,
                });
              }
              if (isTauri || (isAndroid && canRenderAndroidOverlay())) {
                void nativeBridge.pushChatOverlayMessage(msg.message);
              } else if (isAndroid) {
                if (msg.message.audio?.mediaUrl) {
                  playBackgroundVoiceNote({
                    serverBaseUrl: serverBaseUrlRef.current,
                    mediaUrl: msg.message.audio.mediaUrl,
                    token: tokenRef.current ?? "",
                    volume: audioRef.current.volume,
                    muted: audioRef.current.muted,
                  });
                }
              } else {
                pushBrowserChatOverlay(msg.message);
              }
            }
          }
          break;
        }

        case "live:start": {
          if (
            !joinedRoomIdsRef.current.has(msg.roomId) ||
            presenceRef.current === "afk"
          ) {
            break;
          }
          const isOwnLocalStream =
            ownLiveVideoStreamIdsRef.current.has(msg.streamId) ||
            ownLiveVoiceStreamIdsRef.current.has(msg.streamId);
          if (msg.kind === "video") {
            if (isAndroid && isOwnLocalStream) {
              break;
            }
            if (isAndroid && androidRadioActiveRef.current) {
              void nativeBridge.postMobileNotification({
                id: `live-video:${msg.streamId}`,
                channel: "media",
                title: msg.sender.username,
                body: msg.title ?? "Transmisja wideo na żywo",
                silent: true,
              });
              if (!canRenderAndroidOverlay()) {
                break;
              }
            }
            const roomName =
              joinedRoomIdsRef.current.size > 1
                ? resolveRoomNameById(msg.roomId)
                : undefined;
            const payload: PlaybackPayload = {
              roomId: msg.roomId,
              ...(roomName ? { roomName } : {}),
              queueEntryId: msg.streamId,
              clipId: msg.streamId,
              mediaUrl: `live://${encodeURIComponent(msg.mimeType)}${isOwnLocalStream ? "?muted=1" : ""}`,
              mediaType: "video",
              title: msg.title ?? "Transmisja na żywo",
              durationMs: Math.min(MAX_VIDEO_DURATION_SEC * 1000, Math.max(MIN_VIDEO_DURATION_SEC * 1000, msg.maxDurationMs)),
              sender: msg.sender,
              serverTimeMs: msg.serverTimeMs,
              startAtMs: msg.startedAtMs,
            };
            liveVideoPendingChunksRef.current.set(msg.streamId, []);
            liveVideoRoomIdsRef.current.set(msg.streamId, msg.roomId);
            activeOverlayEntryIdsRef.current.add(msg.streamId);
            playHologramInOnce(msg.streamId);
            enqueueOverlayTask(async () => {
              await nativeBridge.showOverlay(payload);
            });
          } else if (!isOwnLocalStream) {
            const existing = liveAudioReceiversRef.current.get(msg.streamId);
            if (existing) {
              existing.radioFilter?.dispose();
              existing.player.destroy();
              existing.audioEl.remove();
            }
            const audioEl = document.createElement("audio");
            audioEl.autoplay = true;
            audioEl.style.display = "none";
            document.body.appendChild(audioEl);
            const player = new LiveMsePlayer(msg.mimeType);
            player.attach(audioEl, audioRef.current);
            const receiverEntry: {
              roomId: string;
              player: LiveMsePlayer;
              audioEl: HTMLAudioElement;
              radioFilter: AttachedMediaElementRadioFilter | null;
            } = {
              roomId: msg.roomId,
              player,
              audioEl,
              radioFilter: null,
            };
            liveAudioReceiversRef.current.set(msg.streamId, receiverEntry);
            void attachRadioFilterToMediaElement(audioEl, {
              volume: audioRef.current.volume,
              muted: audioRef.current.muted,
              tone: audioToneRef.current,
            }).then(
              (attached) => {
                if (
                  liveAudioReceiversRef.current.get(msg.streamId) !==
                  receiverEntry
                ) {
                  attached?.dispose();
                  return;
                }
                receiverEntry.radioFilter = attached;
                attached?.setVolume(
                  audioRef.current.volume,
                  audioRef.current.muted,
                );
                attached?.setTone(audioToneRef.current);
                attached?.setNoiseActive(true);
              },
            );
            if (isAndroid && androidRadioActiveRef.current) {
              void nativeBridge.postMobileNotification({
                id: `live-voice:${msg.streamId}`,
                channel: "chat",
                title: msg.sender.username,
                body: "Nadaje na żywo (PTT)...",
                silent: true,
              });
            }
            if (isTauri || (isAndroid && canRenderAndroidOverlay())) {
              void nativeBridge.pushChatOverlayLiveVoice({
                action: "start",
                streamId: msg.streamId,
                senderUsername: msg.sender.username,
                senderAvatarClosedUrl: msg.sender.avatarClosedUrl ?? null,
                senderAvatarOpenUrl: msg.sender.avatarOpenUrl ?? null,
                startedAtMs: msg.startedAtMs,
                micLevel: 0,
              });
            } else if (isAndroid) {
              // Silent notification already posted above.
            } else {
              setBrowserLiveVoices((prev) => [
                ...prev.filter((item) => item.streamId !== msg.streamId),
                {
                  streamId: msg.streamId,
                  senderUsername: msg.sender.username,
                  senderAvatarClosedUrl: msg.sender.avatarClosedUrl ?? null,
                  senderAvatarOpenUrl: msg.sender.avatarOpenUrl ?? null,
                  startedAtMs: msg.startedAtMs,
                  micLevel: 0,
                },
              ]);
            }
          }
          break;
        }

        case "live:chunk": {
          if (!joinedRoomIdsRef.current.has(msg.roomId) || presenceRef.current === "afk") {
            break;
          }
          const audioEntry = liveAudioReceiversRef.current.get(msg.streamId);
          if (audioEntry) {
            audioEntry.player.appendBase64Chunk(msg.seq, msg.data);
            if (msg.micLevel !== undefined) {
              if (isTauri || (isAndroid && canRenderAndroidOverlay())) {
                void nativeBridge.pushChatOverlayLiveVoice({
                  action: "level",
                  streamId: msg.streamId,
                  micLevel: msg.micLevel,
                });
              } else if (!isAndroid) {
                setBrowserLiveVoices((prev) =>
                  prev.map((item) =>
                    item.streamId === msg.streamId
                      ? { ...item, micLevel: msg.micLevel ?? item.micLevel }
                      : item,
                  ),
                );
              }
            }
            break;
          }
          if (liveVideoReadyIdsRef.current.has(msg.streamId)) {
            void nativeBridge.sendOverlayCommand({
              type: "live_chunk",
              streamId: msg.streamId,
              seq: msg.seq,
              data: msg.data,
            });
          } else {
            const buf = liveVideoPendingChunksRef.current.get(msg.streamId);
            if (buf) {
              if (buf.length >= LIVE_VIDEO_PENDING_CHUNKS_MAX) {
                buf.splice(buf[0]?.seq === 0 ? 1 : 0, 1);
              }
              buf.push({ seq: msg.seq, data: msg.data });
            }
          }
          break;
        }

        case "live:stop": {
          const audioEntry = liveAudioReceiversRef.current.get(msg.streamId);
          if (audioEntry) {
            liveAudioReceiversRef.current.delete(msg.streamId);
            audioEntry.player.finish();
            window.setTimeout(() => {
              audioEntry.radioFilter?.dispose();
              audioEntry.player.destroy();
              audioEntry.audioEl.remove();
            }, 600);
            if (isTauri || (isAndroid && canRenderAndroidOverlay())) {
              void nativeBridge.pushChatOverlayLiveVoice({
                action: "stop",
                streamId: msg.streamId,
              });
            } else if (!isAndroid) {
              setBrowserLiveVoices((prev) =>
                prev.filter((item) => item.streamId !== msg.streamId),
              );
            }
            break;
          }
          const hadPending = liveVideoPendingChunksRef.current.delete(msg.streamId);
          const hadReady = liveVideoReadyIdsRef.current.delete(msg.streamId);
          const streamRoomId = liveVideoRoomIdsRef.current.get(msg.streamId);
          liveVideoRoomIdsRef.current.delete(msg.streamId);
          if (hadPending || hadReady) {
            activeOverlayEntryIdsRef.current.delete(msg.streamId);
            playHologramOutOnce(msg.streamId);
            void nativeBridge.sendOverlayCommand({
              type: "live_stop",
              streamId: msg.streamId,
            });
            window.setTimeout(() => {
              void nativeBridge.hideOverlay(msg.streamId);
            }, 250);
            const targetHistoryRoomId = streamRoomId ?? msg.roomId;
            if (targetHistoryRoomId) {
              for (const delayMs of [600, 2800]) {
                window.setTimeout(() => {
                  if (joinedRoomIdsRef.current.has(targetHistoryRoomId)) {
                    void fetchRoomHistory(targetHistoryRoomId);
                  }
                }, delayMs);
              }
            }
          }
          break;
        }

        case "user:updated": {
          const patchSender = <
            T extends {
              id: string;
              username: string;
              avatarClosedUrl?: string | null;
              avatarOpenUrl?: string | null;
            },
          >(
            sender: T,
          ): T =>
            sender.id === msg.userId
              ? {
                  ...sender,
                  username: msg.username,
                  avatarClosedUrl: msg.avatarClosedUrl,
                  avatarOpenUrl: msg.avatarOpenUrl,
                }
              : sender;

          setUser((prev) =>
            prev && prev.id === msg.userId
              ? {
                  ...prev,
                  username: msg.username,
                  avatarClosedUrl: msg.avatarClosedUrl,
                  avatarOpenUrl: msg.avatarOpenUrl,
                }
              : prev,
          );

          setRoomStates((prev) => {
            const next: Record<string, JoinedRoomState> = {};
            for (const [roomId, state] of Object.entries(prev)) {
              next[roomId] = {
                ...state,
                members: state.members.map((m) =>
                  m.userId === msg.userId
                    ? {
                        ...m,
                        username: msg.username,
                        avatarClosedUrl: msg.avatarClosedUrl,
                        avatarOpenUrl: msg.avatarOpenUrl,
                      }
                    : m,
                ),
                chatMessages: state.chatMessages.map((cm) =>
                  cm.sender.id === msg.userId
                    ? { ...cm, sender: patchSender(cm.sender) }
                    : cm,
                ),
                history: state.history.map((entry) =>
                  entry.media.sender.id === msg.userId
                    ? {
                        ...entry,
                        media: {
                          ...entry.media,
                          sender: patchSender(entry.media.sender),
                        },
                      }
                    : entry,
                ),
                queue: state.queue.map((entry) =>
                  entry.media.sender.id === msg.userId
                    ? {
                        ...entry,
                        media: {
                          ...entry.media,
                          sender: patchSender(entry.media.sender),
                        },
                      }
                    : entry,
                ),
              };
            }
            return next;
          });

          setNowPlaying((prev) =>
            prev && prev.sender.id === msg.userId
              ? { ...prev, sender: patchSender(prev.sender) }
              : prev,
          );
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
            soundEffects.playSuccess();
            window.setTimeout(() => {
              setActiveJobs((prev) => prev.filter((j) => j.jobId !== msg.jobId));
            }, 2500);
          } else if (msg.status === "failed") {
            soundEffects.playError();
          }
          break;
        }

        case "client:update_available": {
          if (isAndroid || SHOULD_SUPPRESS_AUTO_UPDATE_POPUP) {
            break;
          }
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
          soundEffects.playError();
          setBannerError(msg.message);
          if (
            msg.code.toUpperCase().includes("KICK") ||
            msg.code.toUpperCase().includes("BAN")
          ) {
            stopOverlayNow();
            clearAllChatOverlays();
            clearAllLiveReceivers();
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
      onReconnectStateChange: (state) => setWsReconnectState(state),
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
      clearAllLiveReceivers();
      clearAllOverlayTimers();
    };
  }, [
    androidRadioActive,
    user?.id,
    token,
    serverBaseUrl,
    isAndroid,
    isTauri,
    clearAllChatOverlays,
    clearAllLiveReceivers,
    clearAllOverlayTimers,
    dispatchOverlayPrepare,
    dispatchOverlayStart,
    enqueueOverlayTask,
    fetchRoomHistory,
    performJoinRoom,
    playHologramInOnce,
    playHologramOutOnce,
    pushBrowserChatOverlay,
    pushChatOverlaySignal,
    pushPresenceToast,
    refreshRoomsList,
    scheduleChatOverlayExitSound,
    stopOverlayNow,
    stopSingleOverlay,
    syncNowPlayingFromMap,
    triggerNudgeShake,
  ]);

  // --- Handlers ---
  function handleAuthenticated(normalizedUrl: string, auth: AuthResponse) {
    startupWaiterRef.current?.stop();
    startupWaiterRef.current = null;
    setStartupAuthState({ status: "idle" });
    saveServerUrl(normalizedUrl);
    saveAuthToken(auth.token);
    setServerBaseUrl(normalizedUrl);
    setToken(auth.token);
    setUser(auth.user);
    setSessionMessage(null);
    setBannerError(null);
  }

  function handleCancelStartupWait() {
    startupWaiterRef.current?.stop();
    startupWaiterRef.current = null;
    setStartupAuthState({ status: "idle" });
  }

  function handleRetryStartupNow() {
    startupWaiterRef.current?.retryNow();
  }

  // Countdown tick while reconnecting WS overlay is visible.
  useEffect(() => {
    if (
      wsStatus !== "reconnecting" ||
      !wsReconnectState ||
      wsReconnectState.checking ||
      wsReconnectState.nextRetryAtMs === null
    ) {
      return;
    }
    setWsReconnectNowMs(Date.now());
    const id = window.setInterval(() => {
      setWsReconnectNowMs(Date.now());
    }, 500);
    return () => window.clearInterval(id);
  }, [wsStatus, wsReconnectState]);

  function handleRetryWsNow() {
    wsClientRef.current?.retryNow();
  }

  function handleSwitchServer() {
    void handleLogout(false);
  }

  async function handleLogout(notifyServer = true) {
    const currentToken = tokenRef.current;
    stopOverlayNow();
    clearAllChatOverlays();
    clearAllLiveReceivers();
    setToasts([]);
    void nativeBridge.hidePresenceToastOverlay();
    wsClientRef.current?.disconnect();
    wsClientRef.current = null;
    setWsReconnectState(null);

    if (notifyServer && currentToken) {
      void apiClient.logout(serverBaseUrlRef.current, currentToken).catch(() => {
        // Ignore network errors during logout.
      });
    }

    startupUpdateCheckedForUserRef.current = null;
    systemOnlineAnnouncedForUserRef.current = null;
    initialSessionRestoredRef.current = false;
    pendingSessionRestoreRef.current = false;
    saveSystemOnlineAnnouncedUser(null);
    if (currentToken) {
      void ttsPlayer.playShutdownAndWait();
    }
    clearAuthToken();
    if (isTauri) {
      void nativeBridge.clearQuickSendSession().catch(() => {
        // Ignore cleanup errors.
      });
    }
    setToken(null);
    setUser(null);
    setRooms([]);
    setJoinedRoomIds([]);
    joinedRoomIdsRef.current = new Set();
    setFocusedRoomId(null);
    setRoomStates({});
    setNowPlaying(null);
    setNudgeCooldownSec(0);
    setClockOffsetMs(0);
    setActiveJobs([]);
    clearUploadBatch();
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

  const handleToggleChannelsMode = useCallback(() => {
    soundEffects.playClick();
    setChannelsModeOpen((prev) => {
      const next = !prev;
      if (next) {
        void refreshRoomsList().catch(() => {
          // Ignore secondary refresh errors.
        });
      }
      return next;
    });
  }, [refreshRoomsList]);

  const handleCloseChannelsMode = useCallback(() => {
    soundEffects.playClick();
    setChannelsModeOpen(false);
  }, []);

  // --- Radio Channels audio & HUD sync ---
  const joinedRadioRooms = useMemo(() => {
    const joinedSet = new Set(joinedRoomIds);
    return rooms.filter(
      (room) => joinedSet.has(room.id) && room.kind === "radio" && room.radioStation !== null,
    );
  }, [rooms, joinedRoomIds]);

  const applyRadioVolume = useCallback((nextVolume: number) => {
    const clamped = Math.max(0, Math.min(1, Number.isFinite(nextVolume) ? nextVolume : 0.35));
    setRadioVolume(clamped);
    saveRadioVolume(clamped);
    if (clamped > 0 && radioMuted) {
      setRadioMuted(false);
      saveRadioMuted(false);
    }
  }, [radioMuted]);

  const handleToggleRadioMute = useCallback(() => {
    setRadioMuted((prev) => {
      const next = !prev;
      saveRadioMuted(next);
      return next;
    });
  }, []);

  const handleToggleRadioChannelMute = useCallback((roomId: string) => {
    setMutedRadioRoomIds((prev) => {
      const next = new Set(prev);
      if (next.has(roomId)) {
        next.delete(roomId);
      } else {
        next.add(roomId);
      }
      return next;
    });
  }, []);

  const handleToggleRadioHud = useCallback(() => {
    setRadioHudMode((prev) => {
      const next: RadioHudMode = prev === "hidden" ? "expanded" : "hidden";
      saveRadioHudMode(next);
      return next;
    });
  }, []);

  useEffect(() => {
    return radioPlayer.subscribe((snap) => {
      setRadioChannelStatuses(snap.statuses);
      setRadioPreviewUrl(snap.previewUrl);
      setRadioPreviewStatus(snap.previewStatus);
      setRadioDucked(snap.ducked);
    });
  }, []);

  useEffect(() => {
    radioPlayer.setVolume(radioVolume);
  }, [radioVolume]);

  useEffect(() => {
    radioPlayer.setMuted(radioMuted);
  }, [radioMuted]);

  useEffect(() => {
    radioPlayer.setDuckingEnabled(true);
  }, []);

  useEffect(() => {
    radioPlayer.setMutedChannelIds([...mutedRadioRoomIds]);
  }, [mutedRadioRoomIds]);

  useEffect(() => {
    const authCtx = token ? { serverBaseUrl, token } : null;
    radioPlayer.syncChannels(
      joinedRadioRooms.map((r) => ({
        roomId: r.id,
        roomName: r.name,
        station: r.radioStation!,
      })),
      authCtx,
    );
  }, [joinedRadioRooms, serverBaseUrl, token]);

  useEffect(() => {
    return () => {
      radioPlayer.disposeAll();
      void nativeBridge.hideRadioOverlay();
    };
  }, []);

  useEffect(() => {
    const hasActiveAudio =
      nowPlaying !== null ||
      browserLiveVoices.length > 0 ||
      browserChatOverlayItems.some((m) => Boolean(m.audio));
    radioPlayer.setDucked(hasActiveAudio);
  }, [nowPlaying, browserLiveVoices, browserChatOverlayItems]);

  useEffect(() => {
    const isActive = joinedRadioRooms.length > 0;
    const hudVisible = isActive && radioHudMode !== "hidden";
    void nativeBridge.setRadioStateInTray(isActive, hudVisible, radioMuted);
    if (!hudVisible) {
      void nativeBridge.hideRadioOverlay();
      return;
    }
    void nativeBridge.syncRadioOverlay({
      channels: joinedRadioRooms.map((r) => ({
        roomId: r.id,
        roomName: r.name,
        stationName: r.radioStation?.name ?? r.name,
        trackTitle: radioNowPlayingByRoomId[r.id] ?? null,
        status: radioChannelStatuses[r.id] ?? "connecting",
        muted: mutedRadioRoomIds.has(r.id),
      })),
      volume: radioVolume,
      muted: radioMuted,
      duckingEnabled: true,
      mode: radioHudMode === "minimized" ? "minimized" : "expanded",
    });
  }, [
    joinedRadioRooms,
    radioHudMode,
    radioVolume,
    radioMuted,
    mutedRadioRoomIds,
    radioNowPlayingByRoomId,
    radioChannelStatuses,
  ]);

  useEffect(() => {
    return nativeBridge.onRadioOverlayAction((action: RadioOverlayActionEvent) => {
      switch (action.type) {
        case "set_volume": {
          applyRadioVolume(action.volume);
          break;
        }
        case "toggle_mute": {
          handleToggleRadioMute();
          break;
        }
        case "toggle_channel_mute": {
          handleToggleRadioChannelMute(action.roomId);
          break;
        }
        case "set_mode": {
          setRadioHudMode(action.mode);
          saveRadioHudMode(action.mode);
          break;
        }
        case "dismiss": {
          setRadioHudMode("hidden");
          saveRadioHudMode("hidden");
          break;
        }
        case "toggle_ducking": {
          // Auto-ducking is always enabled.
          break;
        }
      }
    });
  }, [
    applyRadioVolume,
    handleToggleRadioChannelMute,
    handleToggleRadioMute,
  ]);

  const handleOpenCreateRoom = useCallback(() => {
    soundEffects.playClick();
    setCreateRoomInitialKind("standard");
    setCreateRoomOpen(true);
  }, []);

  const handleOpenCreateRadioRoom = useCallback(() => {
    soundEffects.playClick();
    setCreateRoomInitialKind("radio");
    setCreateRoomOpen(true);
  }, []);

  const handleSelectRoom = useCallback((room: RoomSummary) => {
    setBannerError(null);
    if (!joinedRoomIdsRef.current.has(room.id)) {
      return;
    }
    if (activeRoomIdRef.current !== room.id) {
      setFocusedRoomId(room.id);
      setNudgeCooldownSec(0);
      saveLastRoomId(room.id);
      soundEffects.playRoomSwitch();
    }
  }, []);

  const handleToggleJoinRoom = useCallback(
    (room: RoomSummary) => {
      setBannerError(null);
      if (joinedRoomIdsRef.current.has(room.id)) {
        performLeaveRoom(room.id);
        return;
      }
      if (room.hasPassword) {
        setJoinPasswordRoom(room);
        setJoinPasswordFocus(joinedRoomIdsRef.current.size === 0);
        setJoinPasswordError(null);
        return;
      }
      void performJoinRoom(room.id, undefined, {
        focus: joinedRoomIdsRef.current.size === 0 || isRadioMapRoom(room),
      })
        .then(() => {
          if (isRadioMapRoom(room)) {
            setChannelsModeOpen(false);
            setActiveTab("media");
            setLiveRadioMapUserHidden(false);
          }
        })
        .catch((err: unknown) => {
          soundEffects.playError();
          setBannerError(
            err instanceof ApiClientError
              ? err.message
              : "Nie udało się dołączyć do kanału.",
          );
        });
    },
    [performJoinRoom, performLeaveRoom],
  );

  const dismissLocalInvite = useCallback((inviteId: string) => {
    const ttlTimer = inviteTimersRef.current.get(inviteId);
    if (ttlTimer !== undefined) {
      window.clearTimeout(ttlTimer);
      inviteTimersRef.current.delete(inviteId);
    }
    if (inviteExitTimersRef.current.has(inviteId)) {
      return;
    }
    setIncomingInvites((prev) =>
      prev.map((e) =>
        e.invite.inviteId === inviteId ? { ...e, dismissing: true } : e,
      ),
    );
    const exitTimer = window.setTimeout(() => {
      inviteExitTimersRef.current.delete(inviteId);
      setIncomingInvites((prev) =>
        prev.filter((e) => e.invite.inviteId !== inviteId),
      );
    }, 280);
    inviteExitTimersRef.current.set(inviteId, exitTimer);
  }, []);

  const handleInviteRoom = useCallback(
    (targetRoom: RoomSummary) => {
      setBannerError(null);
      const currentRoomId = activeRoomIdRef.current;
      if (!currentRoomId) {
        soundEffects.playError();
        setBannerError("Najpierw dołącz do dowolnego kanału.");
        return;
      }
      if (currentRoomId === targetRoom.id) {
        return;
      }
      const client = wsClientRef.current;
      if (!client) {
        soundEffects.playError();
        setBannerError("Brak połączenia z serwerem.");
        return;
      }
      const sent = client.send({
        type: "room:invite",
        fromRoomId: currentRoomId,
        targetRoomId: targetRoom.id,
      });
      if (sent) {
        soundEffects.playClick();
        setTransientNotice(`Wysłano zaproszenie na kanał "${targetRoom.name}".`);
        if (transientNoticeTimerRef.current !== null) {
          window.clearTimeout(transientNoticeTimerRef.current);
        }
        transientNoticeTimerRef.current = window.setTimeout(() => {
          transientNoticeTimerRef.current = null;
          setTransientNotice(null);
        }, 3500);
      } else {
        soundEffects.playError();
        setBannerError("Nie udało się wysłać zaproszenia — brak połączenia WS.");
      }
    },
    [],
  );

  const handleEditRoom = useCallback((room: RoomSummary) => {
    soundEffects.playClick();
    setRoomSettingsTargetId(room.id);
    setRoomSettingsOpen(true);
  }, []);

  const handleAcceptChannelInvite = useCallback(
    (invite: ChannelInvitePayload) => {
      dismissLocalInvite(invite.inviteId);
      setBannerError(null);
      const target =
        rooms.find((r) => r.id === invite.targetRoom.id) ?? invite.targetRoom;

      if (joinedRoomIdsRef.current.has(target.id)) {
        handleSelectRoom(target);
        if (isRadioMapRoom(target)) {
          setChannelsModeOpen(false);
          setActiveTab("media");
          setLiveRadioMapUserHidden(false);
        }
        return;
      }

      const canBypassPassword =
        user?.role === "admin" ||
        (target.ownerId !== null && target.ownerId === user?.id);

      if (target.hasPassword && !canBypassPassword) {
        setJoinPasswordRoom(target);
        setJoinPasswordFocus(true);
        setJoinPasswordError(null);
        if (isTauri) {
          void import("@tauri-apps/api/webviewWindow")
            .then(({ getCurrentWebviewWindow }) => {
              const win = getCurrentWebviewWindow();
              void win.unminimize();
              void win.show();
              void win.setFocus();
            })
            .catch(() => {});
        }
        return;
      }

      void performJoinRoom(target.id, undefined, { focus: true })
        .then(() => {
          if (isRadioMapRoom(target)) {
            setChannelsModeOpen(false);
            setActiveTab("media");
            setLiveRadioMapUserHidden(false);
          }
        })
        .catch((err: unknown) => {
          soundEffects.playError();
          setBannerError(
            err instanceof ApiClientError
              ? err.message
              : "Nie udało się dołączyć do kanału z zaproszenia.",
          );
        });
    },
    [dismissLocalInvite, handleSelectRoom, isTauri, performJoinRoom, rooms, user],
  );

  const handleDeclineChannelInvite = useCallback(
    (invite: ChannelInvitePayload) => {
      dismissLocalInvite(invite.inviteId);
    },
    [dismissLocalInvite],
  );

  useEffect(() => {
    if (!isTauri && !isAndroid) {
      return;
    }
    return nativeBridge.onChannelInviteOverlayAction((event) => {
      if (event.action === "join") {
        handleAcceptChannelInvite(event.invite);
      } else {
        handleDeclineChannelInvite(event.invite);
      }
    });
  }, [handleAcceptChannelInvite, handleDeclineChannelInvite, isAndroid, isTauri]);

  useEffect(() => {
    return () => {
      for (const timer of inviteTimersRef.current.values()) {
        window.clearTimeout(timer);
      }
      for (const timer of inviteExitTimersRef.current.values()) {
        window.clearTimeout(timer);
      }
      inviteTimersRef.current.clear();
      inviteExitTimersRef.current.clear();
    };
  }, []);

  // Reset "user hid live map" whenever the focused room changes
  const activeIsRadioMap = isRadioMapRoom(activeRoom);
  useEffect(() => {
    setLiveRadioMapUserHidden(false);
  }, [activeRoom?.id]);

  const fetchRadioStationHistory = useCallback(
    async (roomId: string) => {
      if (!token) return;
      setRadioStationHistoryLoading(true);
      try {
        const res = await apiClient.getRadioRoomHistory(
          serverBaseUrl,
          token,
          roomId,
        );
        setRadioStationHistory(res.entries);
      } catch {
        // Non-fatal; keep existing list
      } finally {
        setRadioStationHistoryLoading(false);
      }
    },
    [serverBaseUrl, token],
  );

  useEffect(() => {
    if (!activeIsRadioMap || !activeRoom || !token) {
      setRadioStationHistory([]);
      return;
    }
    void fetchRadioStationHistory(activeRoom.id);
  }, [
    activeIsRadioMap,
    activeRoom?.id,
    activeRoom?.radioStation?.streamUrl,
    token,
    fetchRadioStationHistory,
  ]);

  const handleTuneRadioMapStation = useCallback(
    async (station: RadioStation) => {
      if (!activeRoom || !token || !isRadioMapRoom(activeRoom)) {
        return;
      }
      setLiveRadioMapTuning(true);
      setBannerError(null);
      try {
        const res = await apiClient.updateRoomSettings(
          serverBaseUrl,
          token,
          activeRoom.id,
          { radioStation: station },
        );
        radioPlayer.stopPreview();
        updateRoomState(res.room.id, (prev) => ({ ...prev, room: res.room }), res.room);
        setRooms((prev) =>
          prev.map((r) => (r.id === res.room.id ? res.room : r)),
        );
        void fetchRadioStationHistory(res.room.id);
      } catch (err) {
        soundEffects.playError();
        setBannerError(
          err instanceof ApiClientError
            ? err.message
            : "Nie udało się przełączyć stacji na kanale Radio Mapa.",
        );
      } finally {
        setLiveRadioMapTuning(false);
      }
    },
    [activeRoom, token, serverBaseUrl, updateRoomState, fetchRadioStationHistory],
  );

  const handleToggleLiveRadioMap = useCallback(() => {
    if (!activeRoom || !token || !activeIsRadioMap) return;
    if (liveRadioMapOpen) {
      setLiveRadioMapOpen(false);
      setLiveRadioMapUserHidden(true);
      soundEffects.playHologramOut();
      if (useDockedRadioMap) {
        void nativeBridge.closeRadioMapOverlay();
      }
    } else {
      setLiveRadioMapUserHidden(false);
      setLiveRadioMapOpen(true);
      soundEffects.playHologramIn();
      if (useDockedRadioMap) {
        const chassisTop = Math.max(
          0,
          Math.round(document.querySelector(".hw-wt-chassis")?.getBoundingClientRect().top ?? 58),
        );
        void nativeBridge.openRadioMapOverlay({
          serverBaseUrl,
          token,
          selectedStationUrl: activeRoom.radioStation?.streamUrl ?? null,
          previewUrl: radioPreviewUrl,
          previewStatus: radioPreviewStatus,
          chassisTopOffsetLogical: chassisTop,
          mode: "live-channel",
        });
      }
    }
  }, [
    activeRoom,
    token,
    activeIsRadioMap,
    liveRadioMapOpen,
    useDockedRadioMap,
    serverBaseUrl,
    radioPreviewUrl,
    radioPreviewStatus,
  ]);

  // Auto-open/close the live hologram map when entering/leaving the permanent "RADIO MAPA" room
  const liveRadioMapOpenRef = useRef(false);
  liveRadioMapOpenRef.current = liveRadioMapOpen;
  useEffect(() => {
    if (createRoomOpen || roomSettingsOpen) {
      if (liveRadioMapOpenRef.current) {
        setLiveRadioMapOpen(false);
      }
      return;
    }
    if (!activeIsRadioMap || !activeRoom || !token) {
      if (liveRadioMapOpenRef.current) {
        setLiveRadioMapOpen(false);
        if (isTauri) {
          void nativeBridge.closeRadioMapOverlay();
        }
      }
      return;
    }
    if (
      useDockedRadioMap &&
      !liveRadioMapUserHidden &&
      !liveRadioMapOpenRef.current &&
      !document.hidden
    ) {
      const chassisTop = Math.max(
        0,
        Math.round(document.querySelector(".hw-wt-chassis")?.getBoundingClientRect().top ?? 58),
      );
      setLiveRadioMapOpen(true);
      soundEffects.playHologramIn();
      void nativeBridge.openRadioMapOverlay({
        serverBaseUrl,
        token,
        selectedStationUrl: activeRoom.radioStation?.streamUrl ?? null,
        previewUrl: radioPreviewUrl,
        previewStatus: radioPreviewStatus,
        chassisTopOffsetLogical: chassisTop,
        mode: "live-channel",
      });
    }
  }, [
    activeIsRadioMap,
    activeRoom,
    token,
    createRoomOpen,
    roomSettingsOpen,
    liveRadioMapUserHidden,
    isTauri,
    useDockedRadioMap,
    serverBaseUrl,
    radioPreviewUrl,
    radioPreviewStatus,
  ]);

  // Keep docked live-channel hologram synced with currently playing station & preview
  useEffect(() => {
    if (!useDockedRadioMap || !liveRadioMapOpen || !activeIsRadioMap || !activeRoom || !token) {
      return;
    }
    if (createRoomOpen || roomSettingsOpen) {
      return;
    }
    const chassisTop = Math.max(
      0,
      Math.round(document.querySelector(".hw-wt-chassis")?.getBoundingClientRect().top ?? 58),
    );
    void nativeBridge.syncRadioMapOverlay({
      serverBaseUrl,
      token,
      selectedStationUrl: activeRoom.radioStation?.streamUrl ?? null,
      previewUrl: radioPreviewUrl,
      previewStatus: radioPreviewStatus,
      chassisTopOffsetLogical: chassisTop,
      mode: "live-channel",
    });
  }, [
    useDockedRadioMap,
    liveRadioMapOpen,
    activeIsRadioMap,
    activeRoom,
    token,
    createRoomOpen,
    roomSettingsOpen,
    serverBaseUrl,
    radioPreviewUrl,
    radioPreviewStatus,
  ]);

  // Handle actions sent from the docked live-channel hologram window
  useEffect(() => {
    if (!useDockedRadioMap || !activeIsRadioMap || createRoomOpen || roomSettingsOpen) {
      return;
    }
    return nativeBridge.onRadioMapAction((action) => {
      if (action.type === "select") {
        void handleTuneRadioMapStation(action.station);
      } else if (action.type === "preview") {
        radioPlayer.startPreview(action.streamUrl);
      } else if (action.type === "stop_preview") {
        radioPlayer.stopPreview();
      } else if (action.type === "close") {
        setLiveRadioMapOpen(false);
        setLiveRadioMapUserHidden(true);
        soundEffects.playHologramOut();
        void nativeBridge.closeRadioMapOverlay();
      }
    });
  }, [useDockedRadioMap, activeIsRadioMap, createRoomOpen, roomSettingsOpen, handleTuneRadioMapStation]);

  async function handleSubmitRoomPassword(password: string) {
    if (!joinPasswordRoom) {
      return;
    }
    setJoinPasswordSubmitting(true);
    setJoinPasswordError(null);
    try {
      await performJoinRoom(joinPasswordRoom.id, password, {
        focus: joinPasswordFocus,
      });
      setJoinPasswordRoom(null);
    } catch (err) {
      soundEffects.playError();
      setJoinPasswordError(
        err instanceof ApiClientError
          ? err.message
          : "Nieprawidłowe hasło kanału.",
      );
    } finally {
      setJoinPasswordSubmitting(false);
    }
  }

  async function handleDeleteRoom(room: RoomSummary) {
    if (!token) {
      return;
    }
    setBannerError(null);
    try {
      await apiClient.deleteRoom(serverBaseUrl, token, room.id);
      soundEffects.playSuccess();
      removeLocalRoomMembership(room.id);
      setRooms((prev) => prev.filter((r) => r.id !== room.id));
      showTransientNotice(`Usunięto kanał "${room.name}".`);
    } catch (err) {
      soundEffects.playError();
      setBannerError(
        err instanceof ApiClientError
          ? err.message
          : "Nie udało się usunąć kanału.",
      );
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
      soundEffects.playError();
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
      soundEffects.playError();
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
      soundEffects.playSuccess();
      updateRoomState(activeRoom.id, (prev) => ({
        ...prev,
        members: prev.members.filter((m) => m.userId !== member.userId),
      }));
    } catch (err) {
      soundEffects.playError();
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
      soundEffects.playSuccess();
      updateRoomState(activeRoom.id, (prev) => ({
        ...prev,
        members: prev.members.filter((m) => m.userId !== member.userId),
      }));
    } catch (err) {
      soundEffects.playError();
      setBannerError(
        err instanceof ApiClientError ? err.message : "Nie udało się zbanować użytkownika.",
      );
    }
  }

  function handlePreviewHistoryItem(entry: QueueEntry) {
    const nowMs = Date.now();
    if (nowMs - lastPreviewOpenMsRef.current < 200) {
      return;
    }
    lastPreviewOpenMsRef.current = nowMs;

    const previousPreviewIds = Array.from(activeLocalPreviewEntryIdsRef.current);
    activeLocalPreviewEntryIdsRef.current.clear();

    const previewEntryId = `preview:${entry.id}:${nowMs}`;
    activeLocalPreviewEntryIdsRef.current.add(previewEntryId);

    const mediaType: PlaybackPayload["mediaType"] =
      entry.media.kind === "video"
        ? "video"
        : entry.media.kind === "gif"
          ? "gif"
          : "image";
    const durationMs = Math.max(1500, Math.round(entry.media.durationMs || 5000));
    const payload: PlaybackPayload = {
      queueEntryId: previewEntryId,
      clipId: entry.media.id,
      roomId: activeRoom?.id ?? "",
      roomName: "PODGLĄD",
      mediaType,
      mediaSource: entry.media.source,
      mediaUrl: entry.media.mediaUrl,
      title: entry.media.title ?? entry.media.id,
      durationMs,
      startAtMs: nowMs,
      serverTimeMs: nowMs,
      sender: entry.media.sender,
    };

    const authedPayload = buildAuthenticatedPayload(payload);
    hologramInPlayedEntryIdsRef.current.delete(previewEntryId);
    if (!isTauri) {
      playHologramInOnce(previewEntryId);
    }

    enqueueOverlayTask(async () => {
      if (previousPreviewIds.length > 0) {
        soundEffects.playHologramOut();
        for (const prevId of previousPreviewIds) {
          await nativeBridge.hideOverlay(prevId);
        }
      }
      await nativeBridge.showOverlay(authedPayload);
      await nativeBridge.sendOverlayCommand({
        type: "set_audio",
        volume: audioRef.current.volume,
        muted: audioRef.current.muted,
        videoVolume: videoVolumeRef.current,
        tone: audioToneRef.current,
        personalMaxVideoDurationSec: personalMaxVideoDurationSecRef.current,
      });
      await nativeBridge.sendOverlayCommand({
        type: "start",
        payload: authedPayload,
        clockOffsetMs: 0,
      });
    });
  }

  async function handleReplayHistoryItem(entry: QueueEntry): Promise<boolean> {
    if (!activeRoom || !token) {
      return false;
    }
    if (isRadioMapRoom(activeRoom)) {
      setBannerError("Na kanale RADIO MAPA nie można wysyłać mediów.");
      return false;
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
      soundEffects.playMessageOut();
      showTransientNotice(`Ponownie dodano: ${entry.media.title}`, 4000);
      return true;
    } catch (err) {
      soundEffects.playError();
      setBannerError(
        err instanceof ApiClientError
          ? err.message
          : "Nie udało się ponownie odtworzyć klipu.",
      );
      return false;
    } finally {
      setReplayingId(null);
    }
  }

  function handleSendRoomSignal(kind: RoomSignalKind): boolean {
    const roomId = activeRoomIdRef.current;
    const client = wsClientRef.current;
    if (!roomId || !client) {
      return false;
    }
    const sent = client.send({ type: "room:signal", roomId, kind });
    if (!sent) {
      return false;
    }
    const sender = userRef.current
      ? {
          id: userRef.current.id,
          username: userRef.current.username,
          avatarClosedUrl: userRef.current.avatarClosedUrl ?? null,
          avatarOpenUrl: userRef.current.avatarOpenUrl ?? null,
        }
      : { username: "Ty" };
    if (kind === "ack") {
      void soundEffects.playAck();
      pushChatOverlaySignal({
        tone: "ack",
        direction: "out",
        ttlMs: 2400,
        subtitle: "potwierdzenie wysłane",
        sender,
      });
    } else {
      const variant: 1 | 2 | 3 =
        kind === "call2" ? 2 : kind === "call3" ? 3 : 1;
      void soundEffects.playCall(variant);
      pushChatOverlaySignal({
        tone: "call",
        direction: "out",
        variant,
        ttlMs: 3400,
        subtitle: "sygnał wysłany",
        sender,
      });
    }
    return true;
  }

  function triggerSubscribeEffect(
    isLocal: boolean,
    previousTimes?: number[],
  ): void {
    const nextId = (subscribeTriggerSeqRef.current += 1);
    if (isTauri || (isAndroid && canRenderAndroidOverlay())) {
      void nativeBridge
        .pushSubscribeOverlay({ id: nextId })
        .then(() => {
          void soundEffects.playSubscribe();
        })
        .catch((err: unknown) => {
          const message =
            err instanceof Error ? err.message : typeof err === "string" ? err : "";
          if (message.includes("SUBSCRIBE_LIMIT_ACTIVE")) {
            if (isLocal) {
              if (previousTimes) {
                subscribeSendTimesRef.current = previousTimes;
              }
              setSubscribeLockedUntilMs(Date.now() + 3000);
              soundEffects.playError();
              showTransientNotice(
                `Limit SUBSCRIBE: maksymalnie ${SUBSCRIBE_MAX_CONCURRENT} efektów naraz.`,
                3000,
              );
            }
            return;
          }
          if (message.includes("SUBSCRIBE_RATE_LIMIT")) {
            if (isLocal) {
              if (previousTimes) {
                subscribeSendTimesRef.current = previousTimes;
              }
              const retrySec = Number.parseInt(message.split(":")[1] ?? "60", 10);
              const safeRetrySec = Number.isFinite(retrySec) && retrySec > 0 ? retrySec : 60;
              setSubscribeLockedUntilMs(Date.now() + safeRetrySec * 1000);
              soundEffects.playError();
              showTransientNotice(
                `Limit SUBSCRIBE: odczekaj ${safeRetrySec}s (maks. ${SUBSCRIBE_MAX_PER_WINDOW} na minutę).`,
                3000,
              );
            }
            return;
          }
          // Fallback to the in-window effect if the native window cannot open.
          void soundEffects.playSubscribe();
          setSubscribeEffects((prev) => [...prev, nextId]);
        });
      return;
    }
    if (isAndroid) {
      return;
    }
    void soundEffects.playSubscribe();
    setSubscribeEffects((prev) => [...prev, nextId]);
  }

  function handleTriggerSubscribe(): void {
    const roomId = activeRoomIdRef.current;
    const client = wsClientRef.current;
    if (!roomId || !client) {
      soundEffects.playError();
      showTransientNotice(
        !roomId
          ? "Dołącz do kanału, aby wysłać SUBSCRIBE."
          : "Brak połączenia z kanałem — SUBSCRIBE nie został wysłany.",
        3000,
      );
      return;
    }

    const nowMs = Date.now();
    const activeCount = isTauri ? 0 : subscribeEffects.length;
    const check = evaluateSubscribeLimit(
      subscribeSendTimesRef.current,
      activeCount,
      nowMs,
    );
    subscribeSendTimesRef.current = check.recent;
    if (!check.allowed) {
      soundEffects.playError();
      if (check.reason === "active") {
        showTransientNotice(
          `Limit SUBSCRIBE: maksymalnie ${SUBSCRIBE_MAX_CONCURRENT} efektów naraz.`,
          3000,
        );
      } else {
        setSubscribeLockedUntilMs(nowMs + check.retryAfterSec * 1000);
        showTransientNotice(
          `Limit SUBSCRIBE: odczekaj ${check.retryAfterSec}s (maks. ${SUBSCRIBE_MAX_PER_WINDOW} na minutę).`,
          3000,
        );
      }
      return;
    }

    if (!client.send({ type: "room:signal", roomId, kind: "subscribe" })) {
      soundEffects.playError();
      showTransientNotice(
        "Brak połączenia z kanałem — SUBSCRIBE nie został wysłany.",
        3000,
      );
      return;
    }

    const previousTimes = subscribeSendTimesRef.current;
    const nextTimes = [...previousTimes, nowMs];
    subscribeSendTimesRef.current = nextTimes;
    const afterCheck = evaluateSubscribeLimit(
      nextTimes,
      activeCount + (isTauri ? 0 : 1),
      nowMs,
    );
    if (!afterCheck.allowed && afterCheck.reason === "rate") {
      setSubscribeLockedUntilMs(nowMs + afterCheck.retryAfterSec * 1000);
    }
    triggerSubscribeEffect(true, previousTimes);
  }

  async function handleToggleAutostart(enabled: boolean) {
    setAutostartEnabled(enabled);
    try {
      await nativeBridge.setAutostartEnabled(enabled);
      soundEffects.playClick();
    } catch {
      setAutostartEnabled(!enabled);
      soundEffects.playError();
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
      soundEffects.playClick();
    } catch (err) {
      setContextMenuEnabled(!enabled);
      soundEffects.playError();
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
      updateRoomState(activeRoom.id, (prev) => ({
        ...prev,
        queue: prev.queue.filter((item) => item.id !== queueEntryId),
      }));
    } catch (err) {
      soundEffects.playError();
      setBannerError(
        err instanceof ApiClientError
          ? err.message
          : "Nie udało się anulować klipu w kolejce.",
      );
    } finally {
      setCancellingEntryId(null);
    }
  }

  async function handleVoteSkip(targetEntryId?: string) {
    const currentToken = tokenRef.current;
    const currentUser = userRef.current;
    const entryId = targetEntryId ?? nowPlaying?.queueEntryId;
    if (!currentToken || !currentUser || !entryId) {
      return;
    }
    const playbackForEntry = activePlaybacksRef.current.get(entryId);
    const roomId =
      playbackForEntry?.roomId ??
      (activeRoom?.id && nowPlaying?.queueEntryId === entryId
        ? activeRoom.id
        : activeRoomIdRef.current);
    if (!roomId) {
      return;
    }
    setVoteSkipSubmitting(true);
    setBannerError(null);
    try {
      const result = await apiClient.voteSkip(
        serverBaseUrlRef.current,
        currentToken,
        roomId,
        { queueEntryId: entryId },
      );
      if (result.skipped) {
        updateRoomState(result.roomId, (prev) => ({ ...prev, voteSkip: null }));
      } else {
        updateRoomState(result.roomId, (prev) => {
          const baseVoters =
            prev.voteSkip && prev.voteSkip.queueEntryId === result.queueEntryId
              ? prev.voteSkip.voterUserIds
              : [];
          const nextVoters = baseVoters.includes(currentUser.id)
            ? baseVoters
            : [...baseVoters, currentUser.id];
          return {
            ...prev,
            voteSkip: {
              roomId: result.roomId,
              queueEntryId: result.queueEntryId,
              votes: result.votes,
              required: result.required,
              voterUserIds: nextVoters,
            },
          };
        });
      }
    } catch (err) {
      soundEffects.playError();
      setBannerError(
        err instanceof ApiClientError
          ? err.message
          : "Nie udało się oddać głosu na pominięcie.",
      );
    } finally {
      setVoteSkipSubmitting(false);
    }
  }
  handleVoteSkipRef.current = handleVoteSkip;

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
      soundEffects.playPtt();
      setNudgeCooldownSec(Math.max(1, result.cooldownSec));
    } catch (err) {
      soundEffects.playError();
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
    const effectiveMs = Math.max(400, Math.round(durationMs / 2));
    transientNoticeTimerRef.current = window.setTimeout(() => {
      setTransientNotice(null);
      transientNoticeTimerRef.current = null;
    }, effectiveMs);
  }, []);

  const handleToggleAndroidOverlay = useCallback(() => {
    if (!isAndroid) {
      return;
    }
    const next = !androidOverlayEnabledRef.current;
    if (next && !androidOverlayPermittedRef.current) {
      setAndroidOverlayEnabled(true);
      androidOverlayEnabledRef.current = true;
      saveAndroidOverlayEnabled(true);
      showTransientNotice(
        "Przyznaj zgodę „Wyświetlanie nad innymi aplikacjami”, aby włączyć HUD.",
        4000,
      );
      void nativeBridge.requestAndroidOverlayPermission();
      return;
    }
    setAndroidOverlayEnabled(next);
    androidOverlayEnabledRef.current = next;
    saveAndroidOverlayEnabled(next);
    if (!next) {
      stopOverlayNow();
      clearAllChatOverlays();
      showTransientNotice("Tryb TŁO (Zello): powiadomienia + audio PTT.", 2600);
    } else {
      showTransientNotice("Tryb HUD: nakładki nad innymi aplikacjami ON.", 2400);
    }
  }, [clearAllChatOverlays, isAndroid, showTransientNotice, stopOverlayNow]);

  const handleToggleAndroidRadioPower = useCallback(() => {
    if (!isAndroid) {
      return;
    }
    const nextActive = !androidRadioActiveRef.current;
    setAndroidRadioActive(nextActive);
    androidRadioActiveRef.current = nextActive;
    saveAndroidRadioActive(nextActive);
    if (!nextActive) {
      systemOnlineAnnouncedForUserRef.current = null;
      saveSystemOnlineAnnouncedUser(null);
      stopOverlayNow();
      clearAllChatOverlays();
      clearAllLiveReceivers();
      wsClientRef.current?.disconnect();
      wsClientRef.current = null;
      void nativeBridge.stopAndroidRadioService();
      showTransientNotice("Radio wyłączone (oszczędzanie baterii).", 2600);
    } else {
      showTransientNotice("Radio włączone — łączenie z serwerem...", 2200);
    }
  }, [
    clearAllChatOverlays,
    clearAllLiveReceivers,
    isAndroid,
    showTransientNotice,
    stopOverlayNow,
  ]);

  // Poll Android overlay permission and request runtime perms after login
  useEffect(() => {
    if (!isAndroid) {
      return;
    }
    let cancelled = false;
    const refreshPermission = () => {
      void nativeBridge.getAndroidOverlayPermission().then((granted) => {
        if (!cancelled) {
          setAndroidOverlayPermitted(granted);
        }
      });
    };
    refreshPermission();
    const onVisibility = () => {
      if (!document.hidden) {
        refreshPermission();
      }
    };
    document.addEventListener("visibilitychange", onVisibility);
    if (user) {
      void nativeBridge.requestAndroidRuntimePermissions();
    }
    void nativeBridge.setAndroidHudScale(loadAndroidHudScale());
    return () => {
      cancelled = true;
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [isAndroid, user]);

  // Sync Zello-style persistent foreground service state
  useEffect(() => {
    if (!isAndroid || !user || !token) {
      return;
    }
    if (!androidRadioActive) {
      void nativeBridge.stopAndroidRadioService();
      return;
    }
    const radioActive = joinedRadioRooms.length > 0;
    const primaryRadio = joinedRadioRooms[0] ?? null;
    const primaryTrack = primaryRadio ? radioNowPlayingByRoomId[primaryRadio.id] : null;
    const radioSummary = radioActive
      ? joinedRadioRooms.length === 1 && primaryRadio
        ? `${primaryRadio.name}${primaryTrack ? ` · ${primaryTrack}` : ""}`
        : `${joinedRadioRooms.length}× FM`
      : null;

    void nativeBridge.setAndroidRadioServiceState({
      active: true,
      roomName: activeRoom?.name ?? "Media Share",
      presence,
      overlayEnabled: androidOverlayEnabled && androidOverlayPermitted,
      mode: androidRadioMode,
      radioActive,
      radioSummary,
      radioMuted,
    });
  }, [
    activeRoom?.name,
    androidOverlayEnabled,
    androidOverlayPermitted,
    androidRadioActive,
    androidRadioMode,
    isAndroid,
    joinedRadioRooms,
    presence,
    radioMuted,
    radioNowPlayingByRoomId,
    token,
    user,
  ]);

  // Expose active FM radio metadata & controls via MediaSession API on all platforms
  // (Web, desktop Tauri SMTC/Now Playing/MPRIS, and Android WebView).
  useEffect(() => {
    const primaryRadio = joinedRadioRooms[0] ?? null;
    if (!primaryRadio) {
      syncRadioMediaSessionState({ metadata: null, muted: radioMuted });
      return;
    }
    const track = radioNowPlayingByRoomId[primaryRadio.id];
    const stationName = primaryRadio.radioStation?.name ?? primaryRadio.name;
    syncRadioMediaSessionState({
      metadata: {
        title: track || stationName,
        artist: track ? stationName : "Media Share Comms · FM",
        album: primaryRadio.name,
      },
      muted: radioMuted,
    });
  }, [joinedRadioRooms, radioMuted, radioNowPlayingByRoomId]);

  const radioMutedRef = useRef<boolean>(radioMuted);
  radioMutedRef.current = radioMuted;

  useEffect(() => {
    if (joinedRadioRooms.length === 0) {
      clearRadioMediaSession();
      return;
    }
    return bindRadioMediaSessionHandlers({
      onPause: () => {
        const nextMuted = !radioMutedRef.current;
        radioMutedRef.current = nextMuted;
        setRadioMuted(nextMuted);
        saveRadioMuted(nextMuted);
        return nextMuted;
      },
      onStop: () => {
        radioMutedRef.current = true;
        setRadioMuted(true);
        saveRadioMuted(true);
      },
      onPlay: () => {
        radioMutedRef.current = false;
        setRadioMuted(false);
        saveRadioMuted(false);
      },
    });
  }, [joinedRadioRooms.length]);

  // Handle Zello notification buttons (HUD / DND / POWER OFF)
  useEffect(() => {
    if (!isAndroid) {
      return;
    }
    return nativeBridge.onAndroidRadioAction((action) => {
      const actionType = (action as { type: string }).type;
      if (actionType === "network_available") {
        wsClientRef.current?.checkLiveness();
        return;
      }
      switch (action.type) {
        case "toggle_overlay":
          handleToggleAndroidOverlay();
          break;
        case "toggle_dnd":
          applyPresence(presenceRef.current === "online" ? "afk" : "online");
          break;
        case "toggle_radio_mute":
          handleToggleRadioMute();
          break;
        case "power_off":
          if (androidRadioActiveRef.current) {
            handleToggleAndroidRadioPower();
          }
          break;
        case "overlay_dismissed":
          if (action.queueEntryId) {
            androidOverlayAudioMixer.stop(action.queueEntryId);
            activeOverlayEntryIdsRef.current.delete(action.queueEntryId);
            activeLocalPreviewEntryIdsRef.current.delete(action.queueEntryId);
          }
          break;
        case "overlay_permission_changed":
          setAndroidOverlayPermitted(action.granted);
          androidOverlayPermittedRef.current = action.granted;
          break;
        case "screen_state_changed":
          androidScreenVisibleRef.current = action.interactive;
          break;
        case "focus_main":
          break;
      }
    });
  }, [
    applyPresence,
    handleToggleAndroidOverlay,
    handleToggleAndroidRadioPower,
    handleToggleRadioMute,
    isAndroid,
  ]);

  // Handle tapping a rich media notification → open clip preview
  useEffect(() => {
    if (!isAndroid || !user) {
      return;
    }
    return nativeBridge.onAndroidPreviewRequest((payload) => {
      setActiveTab("media");
      setChannelsModeOpen(false);
      if (androidOverlayPermittedRef.current) {
        const previewEntryId = `preview:${payload.clipId}:${Date.now()}`;
        activeLocalPreviewEntryIdsRef.current.add(previewEntryId);
        const nowMs = Date.now();
        const authedPayload = buildAuthenticatedPayload({
          ...payload,
          queueEntryId: previewEntryId,
          roomName: "PODGLĄD",
          startAtMs: nowMs,
          serverTimeMs: nowMs,
        });
        playHologramInOnce(previewEntryId);
        enqueueOverlayTask(async () => {
          await nativeBridge.showOverlay(authedPayload);
          await nativeBridge.sendOverlayCommand({
            type: "set_audio",
            volume: audioRef.current.volume,
            muted: audioRef.current.muted,
            videoVolume: videoVolumeRef.current,
            tone: audioToneRef.current,
            personalMaxVideoDurationSec: personalMaxVideoDurationSecRef.current,
          });
          await nativeBridge.sendOverlayCommand({
            type: "start",
            payload: authedPayload,
            clockOffsetMs: 0,
          });
        });
        return;
      }
      if (payload.roomId) {
        void fetchRoomHistory(payload.roomId);
      }
      showTransientNotice(
        `Otwarto: ${payload.title} (znajdziesz w historii kanału).`,
        3000,
      );
    });
  }, [
    buildAuthenticatedPayload,
    enqueueOverlayTask,
    fetchRoomHistory,
    isAndroid,
    playHologramInOnce,
    showTransientNotice,
    user,
  ]);

  const handleToggleAndroidShareAutoSend = useCallback(() => {
    setAndroidShareAutoSend((prev) => {
      const next = !prev;
      saveAndroidShareAutoSend(next);
      androidShareAutoSendRef.current = next;
      return next;
    });
  }, []);

  // Handle Android Share Sheet (ACTION_SEND links & media files)
  useEffect(() => {
    if (!isAndroid || !user) {
      return;
    }
    return nativeBridge.onIncomingAndroidShare((share) => {
      const currentRoom = activeRoomRef.current;
      const canAutoSend =
        androidShareAutoSendRef.current &&
        Boolean(currentRoom) &&
        Boolean(tokenRef.current);

      if (share.kind === "text") {
        const extractedUrl = extractShareUrl(share.text) ?? share.text.trim();
        if (!extractedUrl) {
          return;
        }
        const isHttpUrl = /^https?:\/\//i.test(extractedUrl);
        if (canAutoSend && isHttpUrl && currentRoom && handleSubmitLinkRef.current) {
          void handleSubmitLinkRef
            .current({
              url: extractedUrl,
              startSec: 0,
              endSec: currentRoom.maxClipSec,
            })
            .then((ok) => {
              if (ok) {
                showTransientNotice(`Wysłano link na kanał ${currentRoom.name}.`, 2600);
              }
            });
          return;
        }
        setActiveTab("media");
        setChannelsModeOpen(false);
        shareLinkSeqRef.current += 1;
        setIncomingShareLink({ id: shareLinkSeqRef.current, url: extractedUrl });
        showTransientNotice("Wstawiono link z Udostępnij.", 2600);
        return;
      }
      try {
        const file = sharedFileToBrowserFile(share);
        if (canAutoSend && currentRoom && handleUploadFileRef.current) {
          void handleUploadFileRef
            .current({ file, source: "upload" })
            .then((ok) => {
              if (ok) {
                showTransientNotice(
                  `Wysłano ${file.name} na kanał ${currentRoom.name}.`,
                  2600,
                );
              }
            });
          return;
        }
        setActiveTab("media");
        setChannelsModeOpen(false);
        dropFileSeqRef.current += 1;
        setIncomingDropFile({ id: dropFileSeqRef.current, file });
        showTransientNotice(`Wstawiono plik: ${file.name}`, 2600);
      } catch {
        soundEffects.playError();
        setBannerError("Nie udało się odczytać udostępnionego pliku.");
      }
    });
  }, [isAndroid, showTransientNotice, user]);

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
    if (isRadioMapRoom(activeRoom)) {
      setBannerError("Na kanale RADIO MAPA nie można wysyłać mediów.");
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
      soundEffects.playMessageOut();
      showTransientNotice("Dodano link do kolejki.", 3000);
      return true;
    } catch (err) {
      soundEffects.playError();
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
    if (isRadioMapRoom(activeRoom)) {
      setBannerError("Na kanale RADIO MAPA nie można wysyłać mediów.");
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
        ...(payload.source ? { source: payload.source } : {}),
        ...(payload.title ? { title: payload.title } : {}),
        ...(isImage
          ? { displaySec: clampImageDisplaySec(payload.displaySec ?? 6) }
          : { startSec, endSec }),
      });
      soundEffects.playMessageOut();
      showTransientNotice(`Dodano plik: ${displayTitle}`, 3000);
      return true;
    } catch (err) {
      soundEffects.playError();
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

  activeRoomRef.current = activeRoom;
  historyRef.current = history;
  handlePreviewHistoryItemRef.current = handlePreviewHistoryItem;
  handleSubmitLinkRef.current = handleSubmitLink;
  handleUploadFileRef.current = handleUploadFile;

  async function handleSendVoiceMessage(
    payload: SubmitVoicePayload,
  ): Promise<boolean> {
    if (!activeRoom || !token || voiceSubmitting) {
      return false;
    }
    setVoiceSubmitting(true);
    setBannerError(null);
    const displayLabel = payload.title?.trim() || "Głosówka";
    showTransientNotice(`Wysyłanie głosówki: ${displayLabel}`, 12000);
    try {
      const roomMaxVoice = Math.max(
        MIN_VOICE_DURATION_SEC,
        Math.min(
          MAX_VOICE_DURATION_SEC,
          activeRoom.maxVoiceSec ?? MAX_VOICE_DURATION_SEC,
        ),
      );
      const startSec = Math.max(0, payload.startSec ?? 0);
      const endSec = Math.max(
        startSec + MIN_VOICE_DURATION_SEC,
        Math.min(startSec + roomMaxVoice, payload.endSec ?? roomMaxVoice),
      );
      await apiClient.uploadVoiceMessage(serverBaseUrl, token, {
        file: payload.file,
        roomId: activeRoom.id,
        source: payload.source,
        ...(payload.title ? { title: payload.title } : {}),
        ...(payload.text ? { text: payload.text } : {}),
        startSec,
        endSec,
        ...(payload.waveform && payload.waveform.length > 0
          ? { waveform: payload.waveform }
          : {}),
      });
      soundEffects.playMessageOut();
      showTransientNotice("Wysłano wiadomość głosową.", 2500);
      return true;
    } catch (err) {
      soundEffects.playError();
      setTransientNotice(null);
      setBannerError(
        err instanceof ApiClientError
          ? err.message
          : "Nie udało się wysłać wiadomości głosowej.",
      );
      return false;
    } finally {
      setVoiceSubmitting(false);
    }
  }

  // --- Auth screen ---
  if (!user || !token) {
    return (
      <AuthScreen
        initialServerUrl={serverBaseUrl}
        startupAuthState={startupAuthState}
        sessionMessage={sessionMessage}
        onCancelStartupWait={handleCancelStartupWait}
        onRetryStartupNow={handleRetryStartupNow}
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
        if (useNativeFileDrop) {
          return;
        }
        if (e.dataTransfer.types.includes("Files")) {
          e.preventDefault();
          dragDepthRef.current += 1;
          setIsDraggingFile(true);
        }
      }}
      onDragOver={(e) => {
        if (useNativeFileDrop) {
          return;
        }
        if (e.dataTransfer.types.includes("Files")) {
          e.preventDefault();
        }
      }}
      onDragLeave={(e) => {
        if (useNativeFileDrop) {
          return;
        }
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
        if (useNativeFileDrop) {
          return;
        }
        const files = extractDroppedFiles(e.dataTransfer);
        if (files.length === 0) {
          return;
        }
        if (!activeRoom) {
          setBannerError("Dołącz do kanału, aby wysyłać pliki.");
          return;
        }
        if (files.length === 1) {
          const firstFile = files[0];
          if (firstFile) {
            dropFileSeqRef.current += 1;
            setIncomingDropFile({ id: dropFileSeqRef.current, file: firstFile });
          }
        } else {
          if (isRadioMapRoom(activeRoom)) {
            setBannerError("Na kanale RADIO MAPA nie można wysyłać mediów.");
            return;
          }
          enqueueBatchFiles(files, activeRoom);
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
        sideLedState={{
          ack: sideSignalsLed.ack,
          call: sideSignalsLed.call,
          sub: sideSignalsLed.sub,
          repeat: repeatLedActive,
          repeatDisabled: !activeRoom || selectLastPlayedEntry(history) === null,
        }}
        sideActions={
          <SideQuickKeys
            activeRoom={activeRoom}
            wsStatus={wsStatus}
            subscribeDisabled={
              subscribeCooldownSec > 0 ||
              (!isTauri && subscribeEffects.length >= SUBSCRIBE_MAX_CONCURRENT)
            }
            subscribeCooldownSec={subscribeCooldownSec}
            onSendRoomSignal={handleSendRoomSignal}
            onTriggerSubscribe={handleTriggerSubscribe}
            onLedStateChange={setSideSignalsLed}
          />
        }
        rightMidAction={
          <SideRepeatKey
            history={history}
            activeRoom={activeRoom}
            onOpenPreview={(entry) => handlePreviewHistoryItem(entry)}
            onRepeatActiveChange={setRepeatLedActive}
          />
        }
        onSendNudge={() => void handleSendNudge()}
        onOpenSettings={() => {
          soundEffects.playClick();
          setSettingsOpen(true);
        }}
        onOpenAccount={() => {
          soundEffects.playClick();
          setAccountOpen(true);
        }}
        onVolumeChange={(nextVol) => applyAudio(nextVol, nextVol <= 0.001)}
        onToggleMute={() => {
          soundEffects.playClick();
          applyAudio(volume, !muted);
        }}
        onSfxVolumeChange={applySfxVolume}
        onTogglePresence={() => {
          soundEffects.playClick();
          applyPresence(presence === "online" ? "afk" : "online");
        }}
        androidOverlayEnabled={androidOverlayEnabled}
        androidOverlayPermitted={androidOverlayPermitted}
        androidRadioActive={androidRadioActive}
        onToggleAndroidOverlay={handleToggleAndroidOverlay}
        onToggleAndroidRadioPower={handleToggleAndroidRadioPower}
        onKnobOsd={(text) => showTransientNotice(text, 1200)}
        modalOverlay={
          <>
            {wsStatus === "reconnecting" && (
              <div
                className="hw-modal-backdrop"
                role="dialog"
                aria-modal="true"
                aria-label="Utracono połączenie z serwerem"
                style={{ zIndex: 90 }}
              >
                <div className="hw-modal-card hw-lcd-scroll">
                  <div className="hw-modal-header">
                    <span className="hw-modal-title">
                      <LedPip state="amber" pulse label="Ponowne łączenie" />
                      <span
                        className="hw-silkscreen"
                        style={{ fontSize: 10, color: "#d6dce2" }}
                      >
                        Brak połączenia
                      </span>
                    </span>
                  </div>
                  <div
                    className="hw-modal-body"
                    style={{ display: "flex", flexDirection: "column", gap: 10 }}
                  >
                    <div
                      className="hw-info-box"
                      style={{ display: "flex", flexDirection: "column", gap: 6 }}
                      role="status"
                      aria-live="polite"
                    >
                      <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                        <LedPip state="amber" pulse />
                        <strong>Nie można połączyć się z serwerem</strong>
                      </div>
                      <div>
                        Utracono połączenie. Próbujemy połączyć się ponownie automatycznie.
                      </div>
                      <div
                        style={{
                          fontSize: 11.5,
                          opacity: 0.85,
                          wordBreak: "break-all",
                        }}
                      >
                        Serwer: <code>{serverBaseUrl}</code>
                      </div>
                      <div style={{ fontSize: 11.5, opacity: 0.85 }}>
                        {wsReconnectState?.checking
                          ? `Łączenie z serwerem… (próba #${Math.max(1, wsReconnectState.attempt)})`
                          : wsReconnectState?.nextRetryAtMs != null
                            ? `Następna próba za ${Math.max(
                                0,
                                Math.ceil(
                                  (wsReconnectState.nextRetryAtMs - wsReconnectNowMs) / 1000,
                                ),
                              )} s${wsReconnectState.attempt > 0 ? ` (próba #${wsReconnectState.attempt})` : ""}`
                            : "Przygotowywanie kolejnej próby…"}
                      </div>
                    </div>
                    <div style={{ display: "flex", gap: 8 }}>
                      <TactileKey
                        type="button"
                        variant="primary"
                        disabled={Boolean(wsReconnectState?.checking)}
                        style={{ flex: 1, minHeight: 34 }}
                        onClick={() => {
                          soundEffects.playClick();
                          handleRetryWsNow();
                        }}
                      >
                        {wsReconnectState?.checking ? "Łączenie..." : "Spróbuj teraz"}
                      </TactileKey>
                      <TactileKey
                        type="button"
                        variant="default"
                        style={{ flex: 1, minHeight: 34 }}
                        onClick={() => {
                          soundEffects.playClick();
                          handleSwitchServer();
                        }}
                      >
                        Zmień serwer
                      </TactileKey>
                    </div>
                  </div>
                </div>
              </div>
            )}

            {accountOpen && user && token && (
              <AccountModal
                serverBaseUrl={serverBaseUrl}
                token={token}
                user={user}
                onClose={() => setAccountOpen(false)}
                onUserUpdated={(updatedUser) => {
                  setUser(updatedUser);
                  const closed = updatedUser.avatarClosedUrl ?? null;
                  const open = updatedUser.avatarOpenUrl ?? null;
                  setRoomStates((prev) => {
                    const next: Record<string, JoinedRoomState> = {};
                    for (const [roomId, state] of Object.entries(prev)) {
                      next[roomId] = {
                        ...state,
                        members: state.members.map((m) =>
                          m.userId === updatedUser.id
                            ? {
                                ...m,
                                username: updatedUser.username,
                                avatarClosedUrl: closed,
                                avatarOpenUrl: open,
                              }
                            : m,
                        ),
                        chatMessages: state.chatMessages.map((cm) =>
                          cm.sender.id === updatedUser.id
                            ? {
                                ...cm,
                                sender: {
                                  ...cm.sender,
                                  username: updatedUser.username,
                                  avatarClosedUrl: closed,
                                  avatarOpenUrl: open,
                                },
                              }
                            : cm,
                        ),
                        history: state.history.map((entry) =>
                          entry.media.sender.id === updatedUser.id
                            ? {
                                ...entry,
                                media: {
                                  ...entry.media,
                                  sender: {
                                    ...entry.media.sender,
                                    username: updatedUser.username,
                                    avatarClosedUrl: closed,
                                    avatarOpenUrl: open,
                                  },
                                },
                              }
                            : entry,
                        ),
                      };
                    }
                    return next;
                  });
                }}
              />
            )}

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
                    padding: "11px 13px",
                    display: "flex",
                    flexDirection: "column",
                    gap: 7,
                  }}
                >
                  <div
                    style={{
                      display: "flex",
                      alignItems: "center",
                      justifyContent: "space-between",
                      gap: 8,
                    }}
                  >
                    <span className="hw-silkscreen" style={{ fontSize: 10, color: "#d6dce2" }}>
                      {isAdmin ? "Ustawienia / Admin" : "Ustawienia"}
                    </span>
                    <TactileKey
                      onClick={() => setSettingsOpen(false)}
                      style={{ minHeight: 22, padding: "1px 8px", fontSize: 10 }}
                    >
                      Zamknij
                    </TactileKey>
                  </div>

                  <hr className="hw-seam" />

                  {/* Autostart & Menu kontekstowe */}
                  <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
                    <span className="hw-silkscreen" style={{ fontSize: 8.5 }}>
                      Autostart i system
                    </span>
                    <div
                      className="hw-recessed"
                      style={{
                        padding: "7px 9px",
                        display: "flex",
                        flexDirection: "column",
                        gap: 5,
                      }}
                    >
                      <div
                        style={{
                          display: "flex",
                          alignItems: "center",
                          justifyContent: "space-between",
                          gap: 8,
                        }}
                      >
                        <span style={{ fontSize: 10.5, color: "#d6dce2" }}>
                          Uruchamiaj z systemem (Autostart)
                        </span>
                        <TactileKey
                          active={autostartEnabled}
                          led={autostartEnabled ? "green" : "off"}
                          disabled={!isTauri}
                          onClick={() => void handleToggleAutostart(!autostartEnabled)}
                          style={{ minHeight: 22, padding: "1px 8px", fontSize: 9.5 }}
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
                            gap: 8,
                          }}
                        >
                          <span
                            style={{ fontSize: 10.5, color: "#d6dce2" }}
                            title={contextMenuTargets.join(", ")}
                          >
                            Menu kontekstowe PPM
                          </span>
                          <TactileKey
                            active={contextMenuEnabled}
                            led={contextMenuEnabled ? "green" : "off"}
                            onClick={() => void handleToggleContextMenu(!contextMenuEnabled)}
                            style={{ minHeight: 22, padding: "1px 8px", fontSize: 9.5 }}
                          >
                            {contextMenuEnabled ? "Włączone" : "Wyłączone"}
                          </TactileKey>
                        </div>
                      )}
                    </div>
                  </div>

                  {/* Audio i wyświetlacz — suwaki przeniesione z gałek */}
                  <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
                    <span className="hw-silkscreen" style={{ fontSize: 8.5 }}>
                      Audio i wyświetlacz
                    </span>
                    <div
                      className="hw-recessed"
                      style={{
                        padding: "7px 9px",
                        display: "flex",
                        flexDirection: "column",
                        gap: 7,
                      }}
                    >
                      {[
                        {
                          key: "video",
                          label: "VIDEO",
                          aria: "Głośność wideo",
                          value: Math.round(videoVolume * 100),
                          display: `${Math.round(videoVolume * 100)}%`,
                          onChange: (v: number) => applyVideoVolume(v / 100),
                        },
                        {
                          key: "tts",
                          label: "TTS",
                          aria: "Głośność zapowiedzi TTS",
                          value: Math.round(ttsVolume * 100),
                          display: `${Math.round(ttsVolume * 100)}%`,
                          onChange: (v: number) => applyTtsVolume(v / 100),
                        },
                        {
                          key: "mic",
                          label: "MIC",
                          aria: "Wzmocnienie mikrofonu",
                          value: Math.round(micGain * 100),
                          display: `${formatMicGainPercent(micGain)}%`,
                          onChange: (v: number) => applyMicGain(v / 100),
                        },
                        {
                          key: "tone",
                          label: "TONE",
                          aria: "Barwa radiowa",
                          value: Math.round(audioTone * 100),
                          display: `${Math.round(audioTone * 100)}%`,
                          onChange: (v: number) => applyAudioTone(v / 100),
                        },
                        {
                          key: "lcd",
                          label: "LCD",
                          aria: "Jasność LCD",
                          value: Math.round(lcdLevel * 100),
                          display: `${formatLcdBrightnessPercent(lcdLevel)}%`,
                          onChange: (v: number) => applyLcdLevel(v / 100),
                        },
                      ].map((row) => (
                        <div
                          key={row.key}
                          style={{
                            display: "grid",
                            gridTemplateColumns: "46px 1fr 42px",
                            alignItems: "center",
                            gap: 8,
                          }}
                        >
                          <span style={{ fontSize: 10, color: "#d6dce2" }}>
                            {row.label}
                          </span>
                          <input
                            type="range"
                            className="hw-range"
                            min={0}
                            max={100}
                            step={5}
                            value={row.value}
                            aria-label={row.aria}
                            onChange={(e) => row.onChange(Number(e.target.value))}
                            style={{ margin: 0 }}
                          />
                          <span
                            style={{
                              fontFamily: "var(--hw-font-mono)",
                              fontSize: 9.5,
                              textAlign: "right",
                              color: "#ffd27d",
                              fontVariantNumeric: "tabular-nums",
                            }}
                          >
                            {row.display}
                          </span>
                        </div>
                      ))}
                    </div>
                  </div>

                  {/* Urządzenia (Mikrofon / Kamera / Głośnik) */}
                  <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
                    <span className="hw-silkscreen" style={{ fontSize: 8.5 }}>
                      Urządzenia
                    </span>
                    <div
                      className="hw-recessed"
                      style={{
                        padding: "6px 8px",
                        display: "grid",
                        gridTemplateColumns: "auto 1fr",
                        gap: "4px 8px",
                        alignItems: "center",
                      }}
                    >
                      <span style={{ fontSize: 10, color: "#d6dce2" }}>Mikrofon</span>
                      <select
                        className="hw-select"
                        aria-label="Domyślny mikrofon"
                        value={defaultAudioInputId}
                        onChange={(e) => {
                          setDefaultAudioInputId(e.target.value);
                          saveDefaultAudioInputId(e.target.value);
                        }}
                        style={{ padding: "2px 6px", fontSize: 10, height: 22 }}
                      >
                        <option value="">Domyślny</option>
                        {mediaDevicesList
                          .filter((d) => d.kind === "audioinput")
                          .map((d, i) => (
                            <option key={d.deviceId || `mic-${i}`} value={d.deviceId}>
                              {d.label || `Mikrofon ${i + 1}`}
                            </option>
                          ))}
                      </select>

                      <span style={{ fontSize: 10, color: "#d6dce2" }}>Kamera</span>
                      <select
                        className="hw-select"
                        aria-label="Domyślna kamera"
                        value={defaultVideoInputId}
                        onChange={(e) => {
                          setDefaultVideoInputId(e.target.value);
                          saveDefaultVideoInputId(e.target.value);
                        }}
                        style={{ padding: "2px 6px", fontSize: 10, height: 22 }}
                      >
                        <option value="">Domyślna</option>
                        {mediaDevicesList
                          .filter((d) => d.kind === "videoinput")
                          .map((d, i) => (
                            <option key={d.deviceId || `cam-${i}`} value={d.deviceId}>
                              {d.label || `Kamera ${i + 1}`}
                            </option>
                          ))}
                      </select>

                      <span style={{ fontSize: 10, color: "#d6dce2" }}>Głośnik</span>
                      <select
                        className="hw-select"
                        aria-label="Domyślny głośnik"
                        value={defaultAudioOutputId}
                        onChange={(e) => {
                          setDefaultAudioOutputId(e.target.value);
                          saveDefaultAudioOutputId(e.target.value);
                        }}
                        style={{ padding: "2px 6px", fontSize: 10, height: 22 }}
                      >
                        <option value="">Domyślny</option>
                        {mediaDevicesList
                          .filter((d) => d.kind === "audiooutput")
                          .map((d, i) => (
                            <option key={d.deviceId || `spk-${i}`} value={d.deviceId}>
                              {d.label || `Głośnik ${i + 1}`}
                            </option>
                          ))}
                      </select>
                    </div>
                  </div>

                  {/* Nadawanie na żywo (Live) */}
                  <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
                    <span className="hw-silkscreen" style={{ fontSize: 8.5 }}>
                      Transmisja na żywo
                    </span>
                    <div
                      className="hw-recessed"
                      style={{
                        padding: "7px 9px",
                        display: "flex",
                        flexDirection: "column",
                        gap: 4,
                      }}
                    >
                      <div
                        style={{
                          display: "flex",
                          alignItems: "center",
                          justifyContent: "space-between",
                          gap: 8,
                        }}
                      >
                        <span style={{ fontSize: 10.5, color: "#d6dce2" }}>
                          Nadawanie na żywo (Live)
                        </span>
                        <TactileKey
                          active={liveBroadcastMode}
                          led={liveBroadcastMode ? "red" : "off"}
                          onClick={() => applyLiveBroadcastMode(!liveBroadcastMode)}
                          style={{ minHeight: 22, padding: "1px 8px", fontSize: 9.5 }}
                        >
                          {liveBroadcastMode ? "Włączone" : "Wyłączone"}
                        </TactileKey>
                      </div>
                      <span style={{ fontSize: 9.5, color: "#8b939c", lineHeight: 1.3 }}>
                        Głosówki i wideo są od razu streamowane live na kanał bez edycji i bez audio feedback.
                      </span>
                    </div>
                  </div>

                  {/* Komunikaty głosowe (TTS) */}
                  <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
                    <span className="hw-silkscreen" style={{ fontSize: 8.5 }}>
                      Komunikaty głosowe (TTS)
                    </span>
                    <div
                      className="hw-recessed"
                      style={{
                        padding: "7px 9px",
                        display: "flex",
                        flexDirection: "column",
                        gap: 4,
                      }}
                    >
                      <div
                        style={{
                          display: "flex",
                          alignItems: "center",
                          justifyContent: "space-between",
                          gap: 8,
                        }}
                      >
                        <span style={{ fontSize: 10.5, color: "#d6dce2" }}>
                          Lektor TTS (JennyNeural)
                        </span>
                        <TactileKey
                          active={ttsEnabled}
                          led={ttsEnabled ? "green" : "off"}
                          onClick={() => applyTtsEnabled(!ttsEnabled)}
                          style={{ minHeight: 22, padding: "1px 8px", fontSize: 9.5 }}
                        >
                          {ttsEnabled ? "Włączony" : "Wyłączony"}
                        </TactileKey>
                      </div>
                      <span style={{ fontSize: 9.5, color: "#8b939c", lineHeight: 1.3 }}>
                        Czyta wejścia/wyjścia użytkowników oraz kliknięcia PTT (głośność podpięta pod SFX).
                      </span>
                    </div>
                  </div>

                  {/* Lokalny limit długości wideo */}
                  <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
                    <span className="hw-silkscreen" style={{ fontSize: 8.5 }}>
                      Lokalny limit długości wideo
                    </span>
                    <div
                      className="hw-recessed"
                      style={{
                        padding: "7px 9px",
                        display: "flex",
                        flexDirection: "column",
                        gap: 6,
                      }}
                    >
                      <div
                        style={{
                          display: "flex",
                          alignItems: "center",
                          justifyContent: "space-between",
                          gap: 8,
                        }}
                      >
                        <span style={{ fontSize: 10.5, color: "#d6dce2" }}>
                          {personalMaxVideoDurationSec === null
                            ? "Limit serwera"
                            : `Własny limit: ${personalMaxVideoDurationSec}s`}
                        </span>
                        <TactileKey
                          active={personalMaxVideoDurationSec !== null}
                          led={personalMaxVideoDurationSec !== null ? "amber" : "off"}
                          onClick={() =>
                            applyPersonalMaxVideoDurationSec(
                              personalMaxVideoDurationSec === null ? 15 : null,
                            )
                          }
                          style={{ minHeight: 22, padding: "1px 8px", fontSize: 9.5 }}
                        >
                          {personalMaxVideoDurationSec === null
                            ? "Limit serwera"
                            : "Własny"}
                        </TactileKey>
                      </div>
                      {personalMaxVideoDurationSec !== null && (
                        <div
                          style={{
                            display: "grid",
                            gridTemplateColumns: "1fr 42px",
                            alignItems: "center",
                            gap: 8,
                          }}
                        >
                          <input
                            type="range"
                            className="hw-range"
                            min={MIN_PERSONAL_VIDEO_DURATION_SEC}
                            max={MAX_PERSONAL_VIDEO_DURATION_SEC}
                            step={1}
                            value={personalMaxVideoDurationSec}
                            aria-label="Lokalny limit długości wideo w sekundach"
                            onChange={(e) =>
                              applyPersonalMaxVideoDurationSec(
                                Number(e.target.value),
                              )
                            }
                            style={{ margin: 0 }}
                          />
                          <span
                            style={{
                              fontFamily: "var(--hw-font-mono)",
                              fontSize: 9.5,
                              textAlign: "right",
                              color: "#ffd27d",
                              fontVariantNumeric: "tabular-nums",
                            }}
                          >
                            {personalMaxVideoDurationSec}s
                          </span>
                        </div>
                      )}
                      <span style={{ fontSize: 9.5, color: "#8b939c", lineHeight: 1.3 }}>
                        Automatycznie zatrzymuje wideo na Twoim ekranie po wybranym czasie ({MIN_PERSONAL_VIDEO_DURATION_SEC}–{MAX_PERSONAL_VIDEO_DURATION_SEC}s). Nie wpływa na innych.
                      </span>
                    </div>
                  </div>

                  {/* Skala interfejsu (desktop/web only; Android uses independent HUD overlay scale) */}
                  {!isAndroid && (
                  <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
                    <span className="hw-silkscreen" style={{ fontSize: 8.5 }}>
                      Skala interfejsu
                    </span>
                    <div
                      className="hw-recessed"
                      style={{
                        padding: "7px 9px",
                        display: "flex",
                        flexDirection: "column",
                        gap: 5,
                      }}
                    >
                      <div
                        style={{
                          display: "flex",
                          alignItems: "center",
                          justifyContent: "space-between",
                          gap: 8,
                        }}
                      >
                        <span style={{ fontSize: 10.5, color: "#d6dce2" }}>
                          Skala okien i nakładek
                        </span>
                        <span
                          style={{
                            fontFamily: "var(--hw-font-mono)",
                            fontSize: 10,
                            color: "#f5a623",
                            minWidth: 34,
                            textAlign: "right",
                          }}
                        >
                          {Math.round(uiScale * 100)}%
                        </span>
                      </div>
                      <div style={{ display: "flex", alignItems: "center", gap: 5 }}>
                        <TactileKey
                          disabled={uiScale <= MIN_UI_SCALE + 0.001}
                          onClick={() => applyUiScale(uiScale - 0.05)}
                          style={{ minHeight: 22, padding: "1px 8px", fontSize: 10 }}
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
                          style={{ minHeight: 22, padding: "1px 8px", fontSize: 10 }}
                        >
                          +
                        </TactileKey>
                        <TactileKey
                          onClick={() => applyUiScale(1)}
                          style={{ minHeight: 22, padding: "1px 7px", fontSize: 9.5 }}
                        >
                          100%
                        </TactileKey>
                      </div>
                      <span style={{ fontSize: 9.5, color: "#8b939c" }}>
                        Skróty: Ctrl + − / Ctrl + + / Ctrl + 0
                      </span>
                    </div>
                  </div>
                  )}

                  {/* Aktualizacje */}
                  <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
                    <span className="hw-silkscreen" style={{ fontSize: 8.5 }}>
                      Aktualizacje
                    </span>
                    <div
                      className="hw-recessed"
                      style={{
                        padding: "7px 9px",
                        display: "flex",
                        alignItems: "center",
                        justifyContent: "space-between",
                        gap: 8,
                      }}
                    >
                      {isAndroid ? (
                        <>
                          <span style={{ fontSize: 10.5, color: "#8b939c" }}>
                            Wersja: {appVersion} · Aktualizacje przez Google Play
                          </span>
                          <span
                            style={{
                              fontFamily: "var(--hw-font-mono)",
                              fontSize: 9,
                              fontWeight: 700,
                              color: "#f5a623",
                              border: "1px solid rgba(245, 166, 35, 0.35)",
                              borderRadius: 3,
                              padding: "1px 6px",
                              whiteSpace: "nowrap",
                              flexShrink: 0,
                            }}
                          >
                            Google Play (wkrótce)
                          </span>
                        </>
                      ) : (
                        <>
                          <span style={{ fontSize: 10.5, color: "#8b939c" }}>
                            {updateFeedback ?? `Wersja: ${appVersion}`}
                          </span>
                          <TactileKey
                            disabled={checkingUpdate}
                            onClick={() => {
                              soundEffects.playClick();
                              void handleCheckForUpdates();
                            }}
                            style={{ minHeight: 22, padding: "1px 8px", fontSize: 9.5, whiteSpace: "nowrap" }}
                          >
                            {checkingUpdate ? "Sprawdzanie..." : "Sprawdź aktualizacje"}
                          </TactileKey>
                        </>
                      )}
                    </div>
                  </div>

                  {/* Diagnostyka */}
                  <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
                    <span className="hw-silkscreen" style={{ fontSize: 8.5 }}>
                      Diagnostyka
                    </span>
                    <div
                      className="hw-recessed"
                      style={{
                        padding: "7px 9px",
                        display: "grid",
                        gridTemplateColumns: "1fr 1fr",
                        gap: 4,
                        fontFamily: "var(--hw-font-mono)",
                        fontSize: 10,
                        color: "#f5a623",
                      }}
                    >
                      <span>Status: {wsStatus}</span>
                      <span>Ping: {clockRttMs}ms</span>
                      <span>Offset: {clockOffsetMs}ms</span>
                      <span>Tryb: {isTauri ? "Desktop" : isAndroid ? "Android" : "Web"}</span>
                      <span style={{ gridColumn: "1 / -1", color: "#8b939c" }}>
                        Serwer: {serverBaseUrl}
                      </span>
                    </div>
                  </div>

                  {isAndroid && (
                    <AndroidSettingsSection
                      radioMode={androidRadioMode}
                      radioActive={androidRadioActive}
                      overlayEnabled={androidOverlayEnabled}
                      overlayPermitted={androidOverlayPermitted}
                      hudScale={androidHudScale}
                      shareAutoSend={androidShareAutoSend}
                      onHudScaleChange={handleAndroidHudScaleChange}
                      onToggleShareAutoSend={handleToggleAndroidShareAutoSend}
                      onToggleOverlay={handleToggleAndroidOverlay}
                      onToggleRadioPower={handleToggleAndroidRadioPower}
                      onRequestOverlayPermission={() => {
                        void nativeBridge.requestAndroidOverlayPermission();
                      }}
                      onOpenBatterySettings={() => {
                        void nativeBridge.openAndroidBatterySettings();
                      }}
                    />
                  )}

                  {canModerate && activeRoom && (
                    <>
                      <hr className="hw-seam" />
                      <div style={{ display: "flex", justifyContent: "flex-end" }}>
                        <TactileKey
                          variant="primary"
                          onClick={() => {
                            setSettingsOpen(false);
                            setRoomSettingsTargetId(activeRoom.id);
                            setRoomSettingsOpen(true);
                          }}
                          style={{ minHeight: 24, padding: "2px 10px", fontSize: 10 }}
                        >
                          Ustawienia kanału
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
                initialKind={createRoomInitialKind}
                onClose={() => setCreateRoomOpen(false)}
                onCreated={(room, roomPassword) => {
                  setCreateRoomOpen(false);
                  setRooms((prev) => [...prev, room]);
                  void performJoinRoom(room.id, roomPassword).catch((err: unknown) => {
                    setBannerError(
                      err instanceof ApiClientError
                        ? err.message
                        : "Utworzono kanał, ale nie udało się do niego dołączyć.",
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

            {roomSettingsOpen && (rooms.find((r) => r.id === roomSettingsTargetId) ?? activeRoom) && (
              <RoomSettingsModal
                serverBaseUrl={serverBaseUrl}
                token={token}
                room={(rooms.find((r) => r.id === roomSettingsTargetId) ?? activeRoom)!}
                isAdmin={isAdmin}
                onClose={() => {
                  setRoomSettingsOpen(false);
                  setRoomSettingsTargetId(null);
                }}
                onRoomUpdated={(updated) => {
                  updateRoomState(updated.id, (prev) => ({ ...prev, room: updated }), updated);
                  setRooms((prev) =>
                    prev.map((room) => (room.id === updated.id ? updated : room)),
                  );
                }}
                onRoomDeleted={(deletedRoomId) => {
                  setRoomSettingsOpen(false);
                  setRoomSettingsTargetId(null);
                  removeLocalRoomMembership(deletedRoomId);
                  setRooms((prev) => prev.filter((r) => r.id !== deletedRoomId));
                }}
              />
            )}

            {!isAndroid && pendingUpdate && (
              <UpdateAvailableModal
                update={pendingUpdate}
                onClose={() => setPendingUpdate(null)}
              />
            )}

            {isDraggingFile && (
              <div
                style={{
                  position: "absolute",
                  inset: 0,
                  borderRadius: "inherit",
                  backgroundColor: "rgba(10, 12, 14, 0.84)",
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "center",
                  padding: 16,
                  zIndex: 60,
                  pointerEvents: "none",
                }}
              >
                <ChassisPlate
                  variant="brushed"
                  screws
                  style={{
                    padding: "20px 26px",
                    borderColor: "#f5a623",
                    textAlign: "center",
                  }}
                >
                  <span
                    className="hw-silkscreen"
                    style={{ fontSize: 12, color: "#f5a623" }}
                  >
                    Upuść pliki, aby dodać do kolejki
                  </span>
                </ChassisPlate>
              </div>
            )}
          </>
        }
      >
        <TopFaceplate
          rooms={rooms}
          joinedRoomIds={joinedRoomIds}
          activeRoom={activeRoom}
          members={members}
          channelsModeOpen={channelsModeOpen}
          onToggleChannelsMode={handleToggleChannelsMode}
          onSelectRoom={handleSelectRoom}
          onOpenCreateRoom={handleOpenCreateRoom}
        />

        <MediaDeck
          radioStrip={
            <RadioTunerBar
              joinedRadioRooms={joinedRadioRooms}
              nowPlayingByRoomId={radioNowPlayingByRoomId}
              statuses={radioChannelStatuses}
              mutedRoomIds={mutedRadioRoomIds}
              muted={radioMuted}
              ducked={radioDucked}
              hudMode={radioHudMode}
              extraActions={
                activeIsRadioMap ? (
                  <button
                    type="button"
                    className={`hw-radio-pill-btn${liveRadioMapOpen ? " is-active" : ""}`}
                    onClick={handleToggleLiveRadioMap}
                    title={
                      liveRadioMapOpen
                        ? "Schowaj mapę hologramową"
                        : "Pokaż mapę hologramową"
                    }
                  >
                    MAPA
                  </button>
                ) : undefined
              }
              onToggleMute={handleToggleRadioMute}
              onToggleChannelMute={handleToggleRadioChannelMute}
              onToggleHud={handleToggleRadioHud}
              onRetryAll={() => radioPlayer.retryAll()}
            />
          }
          activeTab={activeTab}
          onChangeTab={(nextTab) => {
            if (channelsModeOpen) {
              setChannelsModeOpen(false);
            }
            if (nextTab !== activeTab) {
              soundEffects.playClick();
              setActiveTab(nextTab);
            }
          }}
          channelsModeOpen={channelsModeOpen}
          onCloseChannelsMode={handleCloseChannelsMode}
          currentUser={user}
          presence={presence}
          wsStatus={wsStatus}
          canModerate={canModerate}
          rooms={rooms}
          joinedRoomIds={joinedRoomIds}
          activeRoom={activeRoom}
          members={members}
          onSelectRoom={handleSelectRoom}
          onToggleJoinRoom={handleToggleJoinRoom}
          onInviteRoom={handleInviteRoom}
          onEditRoom={handleEditRoom}
          onDeleteRoom={(room) => void handleDeleteRoom(room)}
          onOpenCreateRoom={handleOpenCreateRoom}
          onOpenCreateRadioRoom={handleOpenCreateRadioRoom}
          radioNowPlayingByRoomId={radioNowPlayingByRoomId}
          mutedRadioRoomIds={mutedRadioRoomIds}
          onToggleMuteRadioRoom={handleToggleRadioChannelMute}
          serverBaseUrl={serverBaseUrl}
          authToken={token}
          liveRadioMapOpen={liveRadioMapOpen}
          liveRadioMapTuning={liveRadioMapTuning}
          onToggleLiveRadioMap={handleToggleLiveRadioMap}
          onTuneRadioMapStation={(station) => void handleTuneRadioMapStation(station)}
          radioStationHistory={radioStationHistory}
          radioStationHistoryLoading={radioStationHistoryLoading}
          onKickMember={(member) => void handleKickMember(member)}
          onBanMember={(member) => void handleBanMember(member)}
          onLogout={() => {
            setChannelsModeOpen(false);
            void handleLogout();
          }}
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
          voiceSubmitting={voiceSubmitting}
          notice={lcdNotice}
          incomingDropFile={incomingDropFile}
          incomingShareLink={incomingShareLink}
          batchItems={batchItems}
          onRemoveBatchItem={removeBatchItem}
          onRetryBatchItem={retryBatchItem}
          onEnqueueBatch={(files) => {
            if (activeRoom) {
              if (isRadioMapRoom(activeRoom)) {
            setBannerError("Na kanale RADIO MAPA nie można wysyłać mediów.");
            return;
          }
          enqueueBatchFiles(files, activeRoom);
            }
          }}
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
            soundEffects.playClick();
            if (activeRoom) {
              void fetchRoomHistory(activeRoom.id);
            }
          }}
          onReplayHistoryItem={(entry) => handleReplayHistoryItem(entry)}
          onPreviewHistoryItem={handlePreviewHistoryItem}
          onCancelQueueEntry={(entryId) => {
            soundEffects.playClick();
            void handleCancelQueueEntry(entryId);
          }}
          onVoteSkip={() => {
            soundEffects.playClick();
            void handleVoteSkip();
          }}
          onModSkip={(entryId) => {
            soundEffects.playClick();
            void handleModSkip(entryId);
          }}
          onModClearQueue={() => {
            soundEffects.playClick();
            void handleModClearQueue();
          }}
          onSendChatMessage={handleSendChatMessage}
          onSendVoiceMessage={handleSendVoiceMessage}
          liveBroadcastMode={liveBroadcastMode}
          onLiveBroadcastModeChange={(enabled) => {
            soundEffects.playClick();
            applyLiveBroadcastMode(enabled);
          }}
          onLiveStart={handleLiveStart}
          onLiveChunk={handleLiveChunk}
          onLiveStop={handleLiveStop}
          stopLiveVideoRef={stopLiveVideoRef}
        />
      </WalkieTalkieShell>

      {dockedRadioMapSupported === false && liveRadioMapOpen && activeIsRadioMap && activeRoom && token && !createRoomOpen && !roomSettingsOpen && (
        <RadioMapHologram
          serverBaseUrl={serverBaseUrl}
          token={token}
          selectedStationUrl={activeRoom.radioStation?.streamUrl ?? null}
          previewUrl={radioPreviewUrl}
          previewStatus={radioPreviewStatus}
          dockSide="fullscreen"
          mode="live-channel"
          onSelectStation={(st) => void handleTuneRadioMapStation(st)}
          onPreviewStation={(url) => radioPlayer.startPreview(url)}
          onStopPreview={() => radioPlayer.stopPreview()}
          onClose={() => {
            setLiveRadioMapOpen(false);
            setLiveRadioMapUserHidden(true);
            soundEffects.playHologramOut();
          }}
        />
      )}

      {!isTauri && !isAndroid && (browserChatOverlayItems.length > 0 || browserLiveVoices.length > 0) && (
        <WalkieTalkieOverlayStack
          messages={browserChatOverlayItems}
          liveVoices={browserLiveVoices}
          onPruneOldest={(messageId) => {
            const timer = browserChatOverlayTimersRef.current.get(messageId);
            if (timer !== undefined) {
              window.clearTimeout(timer);
              browserChatOverlayTimersRef.current.delete(messageId);
            }
            setBrowserChatOverlayItems((prev) =>
              prev.filter((item) => item.id !== messageId),
            );
          }}
          onDismissMessage={(messageId) => {
            const timer = browserChatOverlayTimersRef.current.get(messageId);
            if (timer !== undefined) {
              window.clearTimeout(timer);
              browserChatOverlayTimersRef.current.delete(messageId);
            }
            setBrowserChatOverlayItems((prev) =>
              prev.filter((item) => item.id !== messageId),
            );
          }}
        />
      )}

      {!isTauri && !(isAndroid && canRenderAndroidOverlay()) && (
        <PresenceToastStack
          toasts={toasts}
          onDismiss={(id) =>
            setToasts((prev) => prev.filter((item) => item.id !== id))
          }
        />
      )}

      {!isTauri && incomingInvites.length > 0 && (
        <ChannelInviteOverlayStack
          entries={incomingInvites}
          onAccept={handleAcceptChannelInvite}
          onDecline={handleDeclineChannelInvite}
        />
      )}

      {!isTauri &&
        !isAndroid &&
        subscribeEffects.map((effectId) => (
          <SubscribeEffectOverlay
            key={effectId}
            randomPlacement
            onDone={() =>
              setSubscribeEffects((prev) =>
                prev.filter((id) => id !== effectId),
              )
            }
          />
        ))}
    </main>
  );
}

export function App() {
  const mode = detectWindowMode();

  useEffect(() => {
    document.documentElement.classList.remove("subscribe-overlay-mode");
    document.body.classList.remove(
      "overlay-mode",
      "chat-overlay-mode",
      "toast-overlay-mode",
      "invite-overlay-mode",
      "subscribe-overlay-mode",
    );
    if (mode === "overlay") {
      document.body.classList.add("overlay-mode");
    } else if (mode === "chat-overlay") {
      document.body.classList.add("chat-overlay-mode");
    } else if (mode === "toast-overlay") {
      document.body.classList.add("toast-overlay-mode");
    } else if (mode === "invite-overlay") {
      document.body.classList.add("invite-overlay-mode");
    } else if (mode === "subscribe-overlay") {
      document.documentElement.classList.add("subscribe-overlay-mode");
      document.body.classList.add("subscribe-overlay-mode");
    }

    return () => {
      document.documentElement.classList.remove("subscribe-overlay-mode");
      document.body.classList.remove(
        "overlay-mode",
        "chat-overlay-mode",
        "toast-overlay-mode",
        "invite-overlay-mode",
        "subscribe-overlay-mode",
      );
    };
  }, [mode]);

  if (mode === "overlay") {
    return <MediaOverlayWindow />;
  }
  if (mode === "chat-overlay") {
    return <ChatOverlayWindow />;
  }
  if (mode === "toast-overlay") {
    return <PresenceToastOverlayWindow />;
  }
  if (mode === "invite-overlay") {
    return <ChannelInviteOverlayWindow />;
  }
  if (mode === "subscribe-overlay") {
    return <SubscribeEffectWindow />;
  }
  return <MainApp />;
}

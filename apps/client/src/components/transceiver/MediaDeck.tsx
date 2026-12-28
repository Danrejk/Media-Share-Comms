import {
  type MutableRefObject,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";
import {
  CHAT_MESSAGE_MAX_LENGTH,
  MAX_VIDEO_DURATION_SEC,
  MAX_VOICE_DURATION_SEC,
  MIN_VIDEO_DURATION_SEC,
  MIN_VOICE_DURATION_SEC,
  isRadioMapRoom,
} from "@media-share/shared";
import type {
  ActivePresenceStatus,
  ChatMessage,
  LinkPreviewResponse,
  PlaybackPayload,
  QueueEntry,
  RadioStation,
  RadioStationHistoryEntry,
  RoomMember,
  RoomSummary,
  UserPublic,
  VoteSkipState,
} from "@media-share/shared";
import { useMediaRecorder } from "../../hooks/useMediaRecorder";
import { useLongPressLiveToggle } from "../../hooks/useLongPressLiveToggle";
import { isAndroidMobile } from "../../services/platform";
import { blobToBase64 } from "../../utils/liveStreamPlayer";
import type { LiveStreamKind } from "@media-share/shared";
import type { WsConnectionStatus } from "../../services/wsClient";
import { soundEffects } from "../../services/soundEffects";
import {
  extractWaveformFromAudioFile,
  sliceWaveformForTrim,
} from "../../utils/audioWaveform";
import { extractPastedMedia } from "../../utils/clipboardMedia";
import { clampImageDisplaySec } from "../../utils/mediaLimits";
import { analyzeMediaLinkInput } from "../../utils/mediaProviderUi";
import type { ActiveMediaJob, UploadBatchItem } from "../../utils/uploadBatch";
import { AvatarImage } from "../AvatarImage";
import { LcdBay } from "../hardware/LcdBay";
import { LedPip } from "../hardware/LedPip";
import { TactileKey } from "../hardware/TactileKey";
import {
  ChannelListLcdPanel,
  ChannelMembersLcdPanel,
} from "./ChannelLcdPanels";
import { BatchUploadPanel } from "./BatchUploadPanel";
import { ChatComposer } from "./ChatComposer";
import { CommsTerminal } from "./CommsTerminal";
import { DebouncedTextInput } from "./DebouncedTextInput";
import { LiveRadioMapDeck } from "./LiveRadioMapDeck";
import { MicLevelMeter } from "./MicLevelMeter";
import { RadioStationHistoryPanel } from "./RadioStationHistoryPanel";

export type HandheldLcdTab = "media" | "chat";

export interface LcdNotice {
  kind: "error" | "info";
  text: string;
}

export interface SubmitLinkPayload {
  url: string;
  title?: string;
  startSec: number;
  endSec: number;
}

export interface SubmitFilePayload {
  file: File;
  source?: "upload" | "recording";
  title?: string;
  startSec?: number;
  endSec?: number;
  displaySec?: number;
}

export interface SubmitVoicePayload {
  file: File;
  source?: "voice" | "file";
  title?: string;
  text?: string;
  startSec?: number;
  endSec?: number;
  waveform?: number[];
}

export interface IncomingDropFile {
  id: number;
  file: File;
}

export interface IncomingShareLink {
  id: number;
  url: string;
}

export interface MediaDeckProps {
  activeTab: HandheldLcdTab;
  onChangeTab: (tab: HandheldLcdTab) => void;
  channelsModeOpen: boolean;
  onCloseChannelsMode: () => void;
  currentUser: UserPublic;
  presence: ActivePresenceStatus;
  wsStatus: WsConnectionStatus;
  canModerate: boolean;
  rooms: RoomSummary[];
  joinedRoomIds: string[];
  activeRoom: RoomSummary | null;
  members: RoomMember[];
  onSelectRoom: (room: RoomSummary) => void;
  onToggleJoinRoom: (room: RoomSummary) => void;
  onInviteRoom: (room: RoomSummary) => void;
  onEditRoom: (room: RoomSummary) => void;
  onDeleteRoom: (room: RoomSummary) => void;
  onOpenCreateRoom: () => void;
  onOpenCreateRadioRoom?: () => void;
  radioNowPlayingByRoomId?: Record<string, string | null>;
  mutedRadioRoomIds?: ReadonlySet<string>;
  onToggleMuteRadioRoom?: (roomId: string) => void;
  radioStrip?: React.ReactNode;
  serverBaseUrl?: string;
  authToken?: string | null;
  liveRadioMapOpen?: boolean;
  liveRadioMapTuning?: boolean;
  onToggleLiveRadioMap?: () => void;
  onTuneRadioMapStation?: (station: RadioStation) => void;
  radioStationHistory?: RadioStationHistoryEntry[];
  radioStationHistoryLoading?: boolean;
  onKickMember: (member: RoomMember) => void;
  onBanMember: (member: RoomMember) => void;
  onLogout: () => void;
  queue: QueueEntry[];
  nowPlaying: PlaybackPayload | null;
  voteSkip: VoteSkipState | null;
  voteSkipSubmitting: boolean;
  cancellingEntryId: string | null;
  history: QueueEntry[];
  historyLoading: boolean;
  historyError: string | null;
  replayingId: string | null;
  activeJobs: ActiveMediaJob[];
  chatMessages: ChatMessage[];
  mediaSubmitting: boolean;
  voiceSubmitting: boolean;
  notice: LcdNotice | null;
  incomingDropFile: IncomingDropFile | null;
  incomingShareLink?: IncomingShareLink | null;
  batchItems: readonly UploadBatchItem[];
  onRemoveBatchItem: (id: string) => void;
  onRetryBatchItem: (id: string) => void;
  onEnqueueBatch: (files: File[]) => void;
  onDismissNotice: () => void;
  onPreviewLink: (url: string) => Promise<LinkPreviewResponse>;
  onSubmitLink: (payload: SubmitLinkPayload) => Promise<boolean>;
  onSelectFile: (payload: SubmitFilePayload) => Promise<boolean>;
  onDismissJob: (jobId: string) => void;
  onRefreshHistory: () => void;
  onReplayHistoryItem: (entry: QueueEntry) => void | Promise<boolean>;
  onPreviewHistoryItem: (entry: QueueEntry) => void;
  onCancelQueueEntry: (entryId: string) => void;
  onVoteSkip: () => void;
  onModSkip: (entryId?: string) => void;
  onModClearQueue: () => void;
  onSendChatMessage: (text: string) => boolean;
  onSendVoiceMessage: (payload: SubmitVoicePayload) => Promise<boolean>;
  liveBroadcastMode: boolean;
  onLiveBroadcastModeChange: (enabled: boolean) => void;
  onLiveStart: (payload: {
    streamId: string;
    kind: LiveStreamKind;
    mimeType: string;
    title?: string;
  }) => boolean;
  onLiveChunk: (payload: {
    streamId: string;
    seq: number;
    data: string;
    micLevel?: number;
  }) => boolean;
  onLiveStop: (streamId: string) => boolean;
  stopLiveVideoRef?: MutableRefObject<((streamId?: string) => boolean) | null>;
}

type StagedFileClip = {
  kind: "file";
  file: File;
  objectUrl: string;
  mediaKind: "video" | "audio" | "image";
  title: string;
  durationSec: number | null;
  startSec: number;
  endSec: number;
  displaySec: number;
  fromRecording?: boolean;
};

type StagedVoiceClip = {
  file: File;
  objectUrl: string;
  source: "file" | "recording";
  redirectedFromMed: boolean;
  title: string;
  caption: string;
  durationSec: number | null;
  startSec: number;
  endSec: number;
  waveform: number[];
};

type StagedLinkClip = {
  kind: "link";
  url: string;
  title: string;
  loadingPreview: boolean;
  preview: LinkPreviewResponse | null;
  previewError: string | null;
  durationSec: number | null;
  startSec: number;
  endSec: number;
};

type StagedClip = StagedFileClip | StagedLinkClip;

function formatDuration(durationMs: number): string {
  const totalSec = Math.max(0, Math.round(durationMs / 1000));
  const min = Math.floor(totalSec / 60);
  const sec = totalSec % 60;
  return `${String(min).padStart(2, "0")}:${String(sec).padStart(2, "0")}`;
}

function formatSeconds(sec: number): string {
  const safe = Math.max(0, Number.isFinite(sec) ? sec : 0);
  const min = Math.floor(safe / 60);
  const rem = safe % 60;
  return `${String(min).padStart(2, "0")}:${rem.toFixed(1).padStart(4, "0")}`;
}

function stripExtension(filename: string): string {
  const idx = filename.lastIndexOf(".");
  if (idx <= 0) {
    return filename;
  }
  return filename.slice(0, idx);
}

function defaultTitleFromUrl(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    return parsed.hostname.replace(/^www\./, "");
  } catch {
    return "Klip z linku";
  }
}

const AUDIO_FILE_EXT_RE = /\.(mp3|wav|ogg|opus|m4a|flac|aac)$/i;
const IMAGE_FILE_EXT_RE = /\.(png|jpe?g|webp|gif)$/i;

function detectFileMediaKind(file: File): "video" | "audio" | "image" {
  if (file.type.startsWith("image/")) {
    return "image";
  }
  if (file.type.startsWith("audio/")) {
    return "audio";
  }
  if (file.type.startsWith("video/")) {
    return "video";
  }
  if (AUDIO_FILE_EXT_RE.test(file.name)) {
    return "audio";
  }
  if (IMAGE_FILE_EXT_RE.test(file.name)) {
    return "image";
  }
  return "video";
}

function formatTimerSec(sec: number): string {
  const total = Math.max(0, Math.floor(Number.isFinite(sec) ? sec : 0));
  const min = Math.floor(total / 60);
  const rem = total % 60;
  return `${String(min).padStart(2, "0")}:${String(rem).padStart(2, "0")}`;
}

function roundTenth(value: number): number {
  return Math.round(value * 10) / 10;
}

function isEditableElement(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) {
    return false;
  }
  const tag = target.tagName;
  if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") {
    return true;
  }
  return target.isContentEditable;
}

function releaseMediaElement(el: HTMLMediaElement | null): void {
  if (!el) {
    return;
  }
  el.pause();
  el.removeAttribute("src");
  el.load();
}

export function MediaDeck({
  activeTab,
  onChangeTab,
  channelsModeOpen,
  onCloseChannelsMode,
  currentUser,
  presence,
  wsStatus,
  canModerate,
  rooms,
  joinedRoomIds,
  activeRoom,
  members,
  onSelectRoom,
  onToggleJoinRoom,
  onInviteRoom,
  onEditRoom,
  onDeleteRoom,
  onOpenCreateRoom,
  onOpenCreateRadioRoom,
  radioNowPlayingByRoomId,
  mutedRadioRoomIds,
  onToggleMuteRadioRoom,
  radioStrip,
  serverBaseUrl,
  authToken,
  liveRadioMapTuning = false,
  onTuneRadioMapStation,
  radioStationHistory = [],
  radioStationHistoryLoading = false,
  onKickMember,
  onBanMember,
  onLogout,
  queue,
  nowPlaying,
  voteSkip,
  voteSkipSubmitting,
  cancellingEntryId,
  history,
  historyLoading,
  historyError,
  replayingId,
  activeJobs,
  chatMessages,
  mediaSubmitting,
  voiceSubmitting,
  notice,
  incomingDropFile,
  incomingShareLink,
  batchItems,
  onRemoveBatchItem,
  onRetryBatchItem,
  onEnqueueBatch,
  onDismissNotice,
  onPreviewLink,
  onSubmitLink,
  onSelectFile,
  onDismissJob,
  onRefreshHistory,
  onReplayHistoryItem,
  onPreviewHistoryItem,
  onCancelQueueEntry,
  onVoteSkip,
  onModSkip,
  onModClearQueue,
  onSendChatMessage,
  onSendVoiceMessage,
  liveBroadcastMode,
  onLiveBroadcastModeChange,
  onLiveStart,
  onLiveChunk,
  onLiveStop,
  stopLiveVideoRef,
}: MediaDeckProps) {
  const [linkInput, setLinkInput] = useState("");
  const [stagedClip, setStagedClip] = useState<StagedClip | null>(null);
  const [stagedVoiceClip, setStagedVoiceClip] = useState<StagedVoiceClip | null>(
    null,
  );
  const handleToggleLiveMode = useCallback(() => {
    onLiveBroadcastModeChange(!liveBroadcastMode);
  }, [liveBroadcastMode, onLiveBroadcastModeChange]);

  const recLiveToggle = useLongPressLiveToggle(
    handleToggleLiveMode,
    !activeRoom || mediaSubmitting,
  );

  const [previewPlaying, setPreviewPlaying] = useState(false);
  const [previewCurrentSec, setPreviewCurrentSec] = useState(0);
  const [voicePreviewPlaying, setVoicePreviewPlaying] = useState(false);
  const [voicePreviewCurrentSec, setVoicePreviewCurrentSec] = useState(0);
  const [hasUnreadChat, setHasUnreadChat] = useState(false);
  const [copiedErrorToast, setCopiedErrorToast] = useState(false);
  const [videoRecTitle, setVideoRecTitle] = useState("");
  const videoRecTitleRef = useRef("");
  videoRecTitleRef.current = videoRecTitle;

  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const galleryInputRef = useRef<HTMLInputElement | null>(null);
  const mediaPreviewRef = useRef<HTMLVideoElement | HTMLAudioElement | null>(null);
  const liveCameraRef = useRef<HTMLVideoElement | null>(null);
  const voiceAudioRef = useRef<HTMLAudioElement | null>(null);
  const sendVideoOnStopRef = useRef(false);
  const sendVoiceOnStopRef = useRef(false);
  const activeLiveVideoStreamIdRef = useRef<string | null>(null);
  const lastStoppedLiveVideoStreamIdRef = useRef<string | null>(null);
  const activeLiveVoiceStreamIdRef = useRef<string | null>(null);
  const liveVideoEncodeChainRef = useRef<Promise<void>>(Promise.resolve());
  const liveVoiceEncodeChainRef = useRef<Promise<void>>(Promise.resolve());

  const createStreamId = () =>
    typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
      ? crypto.randomUUID()
      : "00000000-0000-4000-8000-" + String(Date.now()).padStart(12, "0").slice(-12);
  const previewReqSeqRef = useRef(0);
  const copiedToastTimerRef = useRef<number | null>(null);
  const lastDropIdRef = useRef<number | null>(null);
  const lastShareLinkIdRef = useRef<number | null>(null);
  const lastRoomIdRef = useRef<string | null>(activeRoom?.id ?? null);
  const lastSeenChatIdRef = useRef<string | null>(
    chatMessages.length > 0 ? chatMessages[chatMessages.length - 1]!.id : null,
  );
  const prevMessageCountRef = useRef<number>(chatMessages.length);

  const roomMaxClipSec = Math.max(
    MIN_VIDEO_DURATION_SEC,
    Math.min(MAX_VIDEO_DURATION_SEC, activeRoom?.maxClipSec ?? MAX_VIDEO_DURATION_SEC),
  );
  const roomMaxVoiceSec = Math.max(
    MIN_VOICE_DURATION_SEC,
    Math.min(
      MAX_VOICE_DURATION_SEC,
      activeRoom?.maxVoiceSec ?? MAX_VOICE_DURATION_SEC,
    ),
  );

  const videoRecorder = useMediaRecorder({
    mode: "video",
    maxDurationSec: roomMaxClipSec,
    liveStreaming: liveBroadcastMode,
    liveVideoFrameTransport: true,
    timesliceMs: 250,
    onStreamStart: ({ mimeType }) => {
      const streamId = createStreamId();
      lastStoppedLiveVideoStreamIdRef.current = null;
      activeLiveVideoStreamIdRef.current = streamId;
      liveVideoEncodeChainRef.current = Promise.resolve();
      onLiveStart({
        streamId,
        kind: "video",
        mimeType,
        title: videoRecTitleRef.current.trim() || "Transmisja na żywo",
      });
    },
    onStreamChunk: ({ blob, seq, micLevel }) => {
      const streamId = activeLiveVideoStreamIdRef.current;
      if (!streamId) {
        return;
      }
      liveVideoEncodeChainRef.current = liveVideoEncodeChainRef.current
        .then(async () => {
          if (
            activeLiveVideoStreamIdRef.current !== null &&
            activeLiveVideoStreamIdRef.current !== streamId
          ) {
            return;
          }
          const data = await blobToBase64(blob);
          if (
            activeLiveVideoStreamIdRef.current !== null &&
            activeLiveVideoStreamIdRef.current !== streamId
          ) {
            return;
          }
          onLiveChunk({ streamId, seq, data, micLevel });
        })
        .catch(() => {
          // Ignore encoding errors for dropped chunks.
        });
    },
    onStreamStop: () => {
      const streamId = activeLiveVideoStreamIdRef.current;
      if (streamId) {
        lastStoppedLiveVideoStreamIdRef.current = streamId;
      }
      activeLiveVideoStreamIdRef.current = null;
      if (!streamId) {
        return;
      }
      liveVideoEncodeChainRef.current = liveVideoEncodeChainRef.current
        .catch(() => {
          // Ignore prior chunk errors before sending stop.
        })
        .then(() => {
          onLiveStop(streamId);
        });
    },
    onFinished: (result) => {
      const clampedEnd = roundTenth(
        Math.max(
          MIN_VIDEO_DURATION_SEC,
          Math.min(result.durationSec, roomMaxClipSec),
        ),
      );
      const resolvedTitle = (
        videoRecTitleRef.current.trim() || stripExtension(result.file.name)
      ).slice(0, 255);
      if (sendVideoOnStopRef.current) {
        sendVideoOnStopRef.current = false;
        URL.revokeObjectURL(result.objectUrl);
        void onSelectFile({
          file: result.file,
          source: "recording",
          title: resolvedTitle,
          startSec: 0,
          endSec: clampedEnd,
        });
        return;
      }
      previewReqSeqRef.current += 1;
      setLinkInput("");
      setPreviewPlaying(false);
      setPreviewCurrentSec(0);
      setStagedClip({
        kind: "file",
        file: result.file,
        objectUrl: result.objectUrl,
        mediaKind: "video",
        title: resolvedTitle,
        durationSec: result.durationSec,
        startSec: 0,
        endSec: clampedEnd,
        displaySec: clampImageDisplaySec(6),
        fromRecording: true,
      });
    },
  });

  const { stop: stopVideoRecorder } = videoRecorder;
  useEffect(() => {
    if (!stopLiveVideoRef) {
      return;
    }
    stopLiveVideoRef.current = (targetStreamId?: string) => {
      const activeId = activeLiveVideoStreamIdRef.current;
      if (activeId && (!targetStreamId || activeId === targetStreamId)) {
        lastStoppedLiveVideoStreamIdRef.current = activeId;
        void stopVideoRecorder();
        return true;
      }
      if (
        targetStreamId &&
        lastStoppedLiveVideoStreamIdRef.current === targetStreamId
      ) {
        return true;
      }
      return false;
    };
    return () => {
      stopLiveVideoRef.current = null;
    };
  }, [stopLiveVideoRef, stopVideoRecorder]);

  const voiceRecorder = useMediaRecorder({
    mode: "audio",
    maxDurationSec: roomMaxVoiceSec,
    liveStreaming: liveBroadcastMode,
    timesliceMs: 250,
    onRecordingStart: () => {
      void soundEffects.playVoiceStart();
    },
    onRecordingEnd: () => {
      void soundEffects.playVoiceEnd();
    },
    onStreamStart: ({ mimeType }) => {
      void soundEffects.playVoiceStart();
      const streamId = createStreamId();
      activeLiveVoiceStreamIdRef.current = streamId;
      liveVoiceEncodeChainRef.current = Promise.resolve();
      onLiveStart({
        streamId,
        kind: "audio",
        mimeType,
        title: "Głosówka live",
      });
    },
    onStreamChunk: ({ blob, seq, micLevel }) => {
      const streamId = activeLiveVoiceStreamIdRef.current;
      if (!streamId) {
        return;
      }
      liveVoiceEncodeChainRef.current = liveVoiceEncodeChainRef.current
        .then(async () => {
          if (
            activeLiveVoiceStreamIdRef.current !== null &&
            activeLiveVoiceStreamIdRef.current !== streamId
          ) {
            return;
          }
          const data = await blobToBase64(blob);
          if (
            activeLiveVoiceStreamIdRef.current !== null &&
            activeLiveVoiceStreamIdRef.current !== streamId
          ) {
            return;
          }
          onLiveChunk({ streamId, seq, data, micLevel });
        })
        .catch(() => {
          // Ignore encoding errors for dropped chunks.
        });
    },
    onStreamStop: () => {
      void soundEffects.playVoiceEnd();
      const streamId = activeLiveVoiceStreamIdRef.current;
      activeLiveVoiceStreamIdRef.current = null;
      if (!streamId) {
        return;
      }
      liveVoiceEncodeChainRef.current = liveVoiceEncodeChainRef.current
        .catch(() => {
          // Ignore prior chunk errors before sending stop.
        })
        .then(() => {
          onLiveStop(streamId);
        });
    },
    onFinished: (result) => {
      const clampedEnd = roundTenth(
        Math.max(
          MIN_VOICE_DURATION_SEC,
          Math.min(result.durationSec, roomMaxVoiceSec),
        ),
      );
      if (sendVoiceOnStopRef.current) {
        sendVoiceOnStopRef.current = false;
        URL.revokeObjectURL(result.objectUrl);
        void onSendVoiceMessage({
          file: result.file,
          source: "voice",
          title: "Głosówka",
          startSec: 0,
          endSec: clampedEnd,
          waveform: result.waveform,
        });
        return;
      }
      setVoicePreviewPlaying(false);
      setVoicePreviewCurrentSec(0);
      setStagedVoiceClip({
        file: result.file,
        objectUrl: result.objectUrl,
        source: "recording",
        redirectedFromMed: false,
        title: "Głosówka",
        caption: "",
        durationSec: result.durationSec,
        startSec: 0,
        endSec: clampedEnd,
        waveform: result.waveform,
      });
    },
  });

  const isVideoRecordingActive =
    videoRecorder.status === "requesting" ||
    videoRecorder.status === "ready" ||
    videoRecorder.status === "recording" ||
    videoRecorder.status === "paused";
  const isVoiceRecordingActive =
    voiceRecorder.status === "requesting" ||
    voiceRecorder.status === "ready" ||
    voiceRecorder.status === "recording" ||
    voiceRecorder.status === "paused";

  // Attach live camera MediaStream to top LCD video element
  useEffect(() => {
    const el = liveCameraRef.current;
    if (!el) {
      return;
    }
    if (videoRecorder.stream) {
      el.srcObject = videoRecorder.stream;
      void el.play().catch(() => undefined);
    } else {
      el.srcObject = null;
    }
  }, [videoRecorder.stream, isVideoRecordingActive]);

  // Revoke staged voice object URL whenever it changes or unmounts
  useEffect(() => {
    if (!stagedVoiceClip) {
      return;
    }
    const url = stagedVoiceClip.objectUrl;
    return () => {
      URL.revokeObjectURL(url);
    };
  }, [stagedVoiceClip?.objectUrl ?? null]);

  // Auto-refresh history when MED view is active or room changes
  const medScrollRef = useRef<HTMLDivElement | null>(null);
  const historyContextMenuRef = useRef<HTMLDivElement | null>(null);
  const [historyContextMenu, setHistoryContextMenu] = useState<{
    x: number;
    y: number;
    entry: QueueEntry;
  } | null>(null);

  const chronologicalHistory = useMemo(
    () => [...history].reverse(),
    [history],
  );

  // Close context menu when switching room or tab
  useEffect(() => {
    setHistoryContextMenu(null);
  }, [activeRoom?.id, activeTab]);

  // Promote context menu to top layer (when supported) and focus first item
  useLayoutEffect(() => {
    const el = historyContextMenuRef.current;
    if (!historyContextMenu || !el) {
      return;
    }
    const supportsPopover = typeof el.showPopover === "function";
    if (supportsPopover) {
      try {
        el.showPopover();
      } catch {
        // Ignore if already open or unsupported in current environment.
      }
    }
    const firstBtn = el.querySelector<HTMLButtonElement>("button:not(:disabled)");
    firstBtn?.focus({ preventScroll: true });
    return () => {
      if (supportsPopover && typeof el.hidePopover === "function") {
        try {
          if (el.matches(":popover-open")) {
            el.hidePopover();
          }
        } catch {
          // Ignore cleanup errors when element is already disconnected.
        }
      }
    };
  }, [historyContextMenu]);

  // Dismiss context menu on outside click, Escape, resize, blur, or scroll
  useEffect(() => {
    if (!historyContextMenu) {
      return;
    }
    const close = () => setHistoryContextMenu(null);
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        close();
      }
    };
    window.addEventListener("mousedown", close);
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("scroll", close, true);
    window.addEventListener("resize", close);
    window.addEventListener("blur", close);
    return () => {
      window.removeEventListener("mousedown", close);
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("scroll", close, true);
      window.removeEventListener("resize", close);
      window.removeEventListener("blur", close);
    };
  }, [historyContextMenu]);

  const isRadioMapActive = isRadioMapRoom(activeRoom);
  const isHistoryListVisible =
    activeTab === "media" &&
    !channelsModeOpen &&
    !isVideoRecordingActive &&
    !stagedClip &&
    !isRadioMapActive;
  const lastHistoryId =
    chronologicalHistory.length > 0
      ? chronologicalHistory[chronologicalHistory.length - 1]?.id ?? null
      : null;
  const currentNowPlayingId = nowPlaying?.queueEntryId ?? null;
  const prevMedRoomIdRef = useRef<string | null>(null);
  const prevHistoryVisibleRef = useRef<boolean>(false);
  const prevHistoryLoadingRef = useRef<boolean>(false);
  const prevLastHistoryIdRef = useRef<string | null>(null);
  const prevNowPlayingIdRef = useRef<string | null>(null);
  const settleScrollTimersRef = useRef<number[]>([]);

  const cancelPendingScrollSettle = useCallback(() => {
    for (const timerId of settleScrollTimersRef.current) {
      window.clearTimeout(timerId);
    }
    settleScrollTimersRef.current = [];
  }, []);

  useLayoutEffect(() => {
    const currentRoomId = activeRoom?.id ?? null;
    const wasVisible = prevHistoryVisibleRef.current;
    const wasLoading = prevHistoryLoadingRef.current;

    if (!isHistoryListVisible) {
      prevHistoryVisibleRef.current = false;
      prevHistoryLoadingRef.current = historyLoading;
      cancelPendingScrollSettle();
      return;
    }

    prevHistoryLoadingRef.current = historyLoading;

    if (historyLoading) {
      return;
    }

    prevHistoryVisibleRef.current = true;
    const roomChanged = prevMedRoomIdRef.current !== currentRoomId;
    const becameVisible = !wasVisible && isHistoryListVisible;
    const finishedLoading = wasLoading && !historyLoading;
    const newItemAdded =
      lastHistoryId !== null && lastHistoryId !== prevLastHistoryIdRef.current;
    const playbackStarted =
      currentNowPlayingId !== null &&
      currentNowPlayingId !== prevNowPlayingIdRef.current;

    prevMedRoomIdRef.current = currentRoomId;
    prevLastHistoryIdRef.current = lastHistoryId;
    prevNowPlayingIdRef.current = currentNowPlayingId;

    if (
      !roomChanged &&
      !becameVisible &&
      !finishedLoading &&
      !newItemAdded &&
      !playbackStarted
    ) {
      return;
    }

    cancelPendingScrollSettle();
    const scrollToBottom = () => {
      if (medScrollRef.current) {
        medScrollRef.current.scrollTop = medScrollRef.current.scrollHeight;
      }
    };
    scrollToBottom();
    const rafId = window.requestAnimationFrame(scrollToBottom);
    settleScrollTimersRef.current = [
      window.setTimeout(scrollToBottom, 80),
      window.setTimeout(scrollToBottom, 220),
    ];
    return () => {
      window.cancelAnimationFrame(rafId);
      cancelPendingScrollSettle();
    };
  }, [
    isHistoryListVisible,
    activeRoom?.id,
    lastHistoryId,
    currentNowPlayingId,
    historyLoading,
    cancelPendingScrollSettle,
  ]);

  useEffect(() => {
    if (activeTab === "media" && activeRoom && !isRadioMapRoom(activeRoom)) {
      onRefreshHistory();
    }
  }, [activeTab, activeRoom?.id]);

  // Revoke object URL whenever staged file changes or unmounts
  useEffect(() => {
    if (stagedClip?.kind !== "file") {
      return;
    }
    const url = stagedClip.objectUrl;
    return () => {
      URL.revokeObjectURL(url);
    };
  }, [stagedClip?.kind === "file" ? stagedClip.objectUrl : null]);

  const linkInputLatestRef = useRef(linkInput);
  useEffect(() => {
    linkInputLatestRef.current = linkInput;
  }, [linkInput]);

  const linkDetection = useMemo(
    () => analyzeMediaLinkInput(linkInput),
    [linkInput],
  );

  // Stage local file: audio files redirect to MSG preview; video/image stay in MED
  const stageLocalFile = useCallback(
    (file: File) => {
      if (isRadioMapRoom(activeRoom)) {
        return;
      }
      const mediaKind = detectFileMediaKind(file);
      const objectUrl = URL.createObjectURL(file);

      if (mediaKind === "audio") {
        videoRecorder.cancel();
        voiceRecorder.cancel();
        previewReqSeqRef.current += 1;
        setStagedClip(null);
        setLinkInput("");
        setPreviewPlaying(false);
        setPreviewCurrentSec(0);
        setVoicePreviewPlaying(false);
        setVoicePreviewCurrentSec(0);
        setStagedVoiceClip({
          file,
          objectUrl,
          source: "file",
          redirectedFromMed: activeTab === "media",
          title: stripExtension(file.name).slice(0, 120),
          caption: "",
          durationSec: null,
          startSec: 0,
          endSec: roomMaxVoiceSec,
          waveform: [],
        });
        void extractWaveformFromAudioFile(file, 32).then((peaks) => {
          if (peaks.length === 0) {
            return;
          }
          setStagedVoiceClip((prev) =>
            prev && prev.objectUrl === objectUrl
              ? { ...prev, waveform: peaks }
              : prev,
          );
        });
        if (activeTab !== "chat" || channelsModeOpen) {
          onChangeTab("chat");
        }
        return;
      }

      videoRecorder.cancel();
      previewReqSeqRef.current += 1;
      setLinkInput("");
      setPreviewPlaying(false);
      setPreviewCurrentSec(0);
      setStagedClip({
        kind: "file",
        file,
        objectUrl,
        mediaKind,
        title: stripExtension(file.name).slice(0, 255),
        durationSec: null,
        startSec: 0,
        endSec: roomMaxClipSec,
        displaySec: clampImageDisplaySec(6),
      });
      if (activeTab !== "media" || channelsModeOpen) {
        onChangeTab("media");
      }
    },
    [
      activeTab,
      channelsModeOpen,
      onChangeTab,
      roomMaxClipSec,
      roomMaxVoiceSec,
      videoRecorder,
      voiceRecorder,
    ],
  );

  const stageLinkUrl = useCallback(
    (rawUrl: string) => {
      const url = rawUrl.trim();
      if (!url) {
        return;
      }
      const reqId = ++previewReqSeqRef.current;
      setPreviewPlaying(false);
      setPreviewCurrentSec(0);
      setStagedClip({
        kind: "link",
        url,
        title: defaultTitleFromUrl(url),
        loadingPreview: true,
        preview: null,
        previewError: null,
        durationSec: null,
        startSec: 0,
        endSec: roomMaxClipSec,
      });
      if (activeTab !== "media" || channelsModeOpen) {
        onChangeTab("media");
      }

      void onPreviewLink(url)
        .then((preview) => {
          if (previewReqSeqRef.current !== reqId) {
            return;
          }
          const durationSec = preview.durationSec;
          const startSec = roundTenth(Math.max(0, preview.defaultStartSec));
          const maxEnd = durationSec
            ? Math.min(durationSec, startSec + roomMaxClipSec)
            : startSec + roomMaxClipSec;
          const rawEnd = Math.min(preview.defaultEndSec, maxEnd);
          const endSec = roundTenth(
            Math.max(startSec + MIN_VIDEO_DURATION_SEC, rawEnd),
          );
          setStagedClip((prev) => {
            if (!prev || prev.kind !== "link" || prev.url !== url) {
              return prev;
            }
            return {
              ...prev,
              loadingPreview: false,
              preview,
              previewError: null,
              title: preview.title.slice(0, 255),
              durationSec,
              startSec,
              endSec: durationSec ? Math.min(durationSec, endSec) : endSec,
            };
          });
        })
        .catch((err: unknown) => {
          if (previewReqSeqRef.current !== reqId) {
            return;
          }
          const message =
            err instanceof Error && err.message.trim().length > 0
              ? err.message
              : "Nie udało się pobrać podglądu (nadal możesz wysłać link).";
          setStagedClip((prev) => {
            if (!prev || prev.kind !== "link" || prev.url !== url) {
              return prev;
            }
            return {
              ...prev,
              loadingPreview: false,
              previewError: message,
            };
          });
        });
    },
    [activeTab, channelsModeOpen, onChangeTab, onPreviewLink, roomMaxClipSec],
  );

  // Auto-stage supported links typed/pasted into the MED input, and revert to History when cleared or invalid
  useEffect(() => {
    if (!activeRoom) {
      return;
    }

    if (linkDetection.status === "detected") {
      if (
        stagedClip?.kind === "link" &&
        stagedClip.url === linkDetection.normalizedUrl
      ) {
        return;
      }
      const timer = window.setTimeout(() => {
        stageLinkUrl(linkDetection.normalizedUrl);
      }, 250);
      return () => {
        window.clearTimeout(timer);
      };
    }

    if (stagedClip?.kind === "link") {
      previewReqSeqRef.current += 1;
      setStagedClip(null);
      setPreviewPlaying(false);
      setPreviewCurrentSec(0);
    }
  }, [activeRoom, linkDetection, stagedClip, stageLinkUrl]);

  // Stage incoming drag-and-drop files from App.tsx
  useEffect(() => {
    if (!incomingDropFile || incomingDropFile.id === lastDropIdRef.current) {
      return;
    }
    lastDropIdRef.current = incomingDropFile.id;
    stageLocalFile(incomingDropFile.file);
  }, [incomingDropFile, stageLocalFile]);

  // Stage incoming shared URLs from Android Share Sheet
  useEffect(() => {
    if (!incomingShareLink || incomingShareLink.id === lastShareLinkIdRef.current) {
      return;
    }
    lastShareLinkIdRef.current = incomingShareLink.id;
    if (isRadioMapRoom(activeRoom)) {
      return;
    }
    setLinkInput(incomingShareLink.url);
    if (activeRoom) {
      void stageLinkUrl(incomingShareLink.url);
    }
  }, [activeRoom, incomingShareLink, stageLinkUrl]);

  // Track unread chat messages arriving while on MED view
  useEffect(() => {
    const roomId = activeRoom?.id ?? null;
    const latestId =
      chatMessages.length > 0 ? chatMessages[chatMessages.length - 1]!.id : null;

    if (roomId !== lastRoomIdRef.current) {
      lastRoomIdRef.current = roomId;
      lastSeenChatIdRef.current = latestId;
      prevMessageCountRef.current = chatMessages.length;
      setHasUnreadChat(false);
      return;
    }

    if (activeTab === "chat" && !channelsModeOpen) {
      lastSeenChatIdRef.current = latestId;
      prevMessageCountRef.current = chatMessages.length;
      setHasUnreadChat(false);
      return;
    }

    if (
      latestId &&
      latestId !== lastSeenChatIdRef.current &&
      chatMessages.length > prevMessageCountRef.current
    ) {
      setHasUnreadChat(true);
    }
    prevMessageCountRef.current = chatMessages.length;
  }, [activeRoom?.id, activeTab, channelsModeOpen, chatMessages]);

  // Global Ctrl+V paste handler: media files (image/video/audio) always redirect even when
  // focused in chat or another input; supported links only redirect when not editing text.
  useEffect(() => {
    const handleGlobalPaste = (event: ClipboardEvent) => {
      if (!activeRoom || mediaSubmitting || voiceSubmitting) {
        return;
      }
      if (document.querySelector(".hw-modal-backdrop")) {
        return;
      }

      const pasted = extractPastedMedia(event.clipboardData);
      if (pasted.kind === "none") {
        return;
      }

      if (pasted.kind === "file") {
        event.preventDefault();
        stageLocalFile(pasted.file);
        return;
      }

      if (
        isEditableElement(event.target) ||
        isEditableElement(document.activeElement)
      ) {
        return;
      }

      event.preventDefault();
      setLinkInput(pasted.url);
      stageLinkUrl(pasted.url);
    };

    window.addEventListener("paste", handleGlobalPaste);
    return () => {
      window.removeEventListener("paste", handleGlobalPaste);
    };
  }, [activeRoom, mediaSubmitting, stageLinkUrl, stageLocalFile, voiceSubmitting]);

  const handleUplinkBarSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!activeRoom || mediaSubmitting) {
      return;
    }
    const currentDetection = analyzeMediaLinkInput(linkInputLatestRef.current);
    if (currentDetection.status === "detected") {
      if (
        stagedClip?.kind !== "link" ||
        stagedClip.url !== currentDetection.normalizedUrl
      ) {
        stageLinkUrl(currentDetection.normalizedUrl);
      }
    }
  };

  const handleLinkInputPaste = (e: React.ClipboardEvent<HTMLInputElement>) => {
    if (!activeRoom || mediaSubmitting) {
      return;
    }
    const pasted = extractPastedMedia(e.clipboardData);
    if (pasted.kind === "file") {
      e.preventDefault();
      stageLocalFile(pasted.file);
      return;
    }
    if (pasted.kind === "link") {
      e.preventDefault();
      setLinkInput(pasted.url);
      stageLinkUrl(pasted.url);
      return;
    }

    const pastedText = e.clipboardData.getData("text");
    const parsed = analyzeMediaLinkInput(pastedText);
    if (parsed.status === "detected") {
      e.preventDefault();
      setLinkInput(parsed.normalizedUrl);
      stageLinkUrl(parsed.normalizedUrl);
    }
  };

  const updateTrimStart = (nextStartRaw: number) => {
    setStagedClip((prev) => {
      if (!prev || (prev.kind === "file" && prev.mediaKind === "image")) {
        return prev;
      }
      const maxDur = prev.durationSec ?? Math.max(prev.endSec, roomMaxClipSec);
      const safeStart = roundTenth(
        Math.max(0, Math.min(nextStartRaw, Math.max(0, maxDur - MIN_VIDEO_DURATION_SEC))),
      );
      let nextEnd = prev.endSec;
      if (nextEnd - safeStart < MIN_VIDEO_DURATION_SEC) {
        nextEnd = roundTenth(Math.min(maxDur, safeStart + MIN_VIDEO_DURATION_SEC));
      } else if (nextEnd - safeStart > roomMaxClipSec) {
        nextEnd = roundTenth(Math.min(maxDur, safeStart + roomMaxClipSec));
      }
      if (mediaPreviewRef.current) {
        mediaPreviewRef.current.currentTime = safeStart;
      }
      return { ...prev, startSec: safeStart, endSec: nextEnd };
    });
  };

  const updateTrimEnd = (nextEndRaw: number) => {
    setStagedClip((prev) => {
      if (!prev || (prev.kind === "file" && prev.mediaKind === "image")) {
        return prev;
      }
      const maxDur = prev.durationSec ?? Math.max(nextEndRaw, roomMaxClipSec);
      const clampedEnd = roundTenth(
        Math.max(MIN_VIDEO_DURATION_SEC, Math.min(nextEndRaw, maxDur)),
      );
      let nextStart = prev.startSec;
      if (clampedEnd - nextStart < MIN_VIDEO_DURATION_SEC) {
        nextStart = roundTenth(Math.max(0, clampedEnd - MIN_VIDEO_DURATION_SEC));
      } else if (clampedEnd - nextStart > roomMaxClipSec) {
        nextStart = roundTenth(Math.max(0, clampedEnd - roomMaxClipSec));
      }
      return { ...prev, startSec: nextStart, endSec: clampedEnd };
    });
  };

  const handleTogglePreviewPlay = () => {
    const el = mediaPreviewRef.current;
    if (!el || !stagedClip) {
      return;
    }
    if (el.paused) {
      if (stagedClip.kind !== "file" || stagedClip.mediaKind !== "image") {
        if (el.currentTime < stagedClip.startSec || el.currentTime >= stagedClip.endSec) {
          el.currentTime = stagedClip.startSec;
        }
      }
      void el.play().catch(() => {
        // Ignore browser autoplay rejection.
      });
    } else {
      el.pause();
    }
  };

  const handleConfirmStagedSend = async () => {
    if (!stagedClip || !activeRoom || mediaSubmitting) {
      return;
    }
    const clip = stagedClip;
    const cleanTitle = clip.title.trim() || undefined;

    previewReqSeqRef.current += 1;
    releaseMediaElement(mediaPreviewRef.current);
    setStagedClip(null);
    setLinkInput("");
    setPreviewPlaying(false);
    setPreviewCurrentSec(0);

    if (clip.kind === "file") {
      if (clip.mediaKind === "image") {
        await onSelectFile({
          file: clip.file,
          title: cleanTitle,
          displaySec: clampImageDisplaySec(clip.displaySec),
        });
      } else {
        const startSec = roundTenth(Math.max(0, clip.startSec));
        const endSec = roundTenth(
          Math.max(
            startSec + MIN_VIDEO_DURATION_SEC,
            Math.min(startSec + roomMaxClipSec, clip.endSec),
          ),
        );
        await onSelectFile({
          file: clip.file,
          ...(clip.fromRecording ? { source: "recording" as const } : {}),
          title: cleanTitle,
          startSec,
          endSec,
        });
      }
    } else {
      const startSec = roundTenth(Math.max(0, clip.startSec));
      const endSec = roundTenth(
        Math.max(
          startSec + MIN_VIDEO_DURATION_SEC,
          Math.min(startSec + roomMaxClipSec, clip.endSec),
        ),
      );
      await onSubmitLink({
        url: clip.url,
        title: cleanTitle,
        startSec,
        endSec,
      });
    }
  };

  const handleCancelStaged = () => {
    previewReqSeqRef.current += 1;
    releaseMediaElement(mediaPreviewRef.current);
    setStagedClip(null);
    setLinkInput("");
    setPreviewPlaying(false);
    setPreviewCurrentSec(0);
  };

  const handleStartVideoRecording = () => {
    if (!activeRoom || mediaSubmitting) {
      return;
    }
    handleCancelStaged();
    voiceRecorder.cancel();
    sendVideoOnStopRef.current = false;
    setVideoRecTitle("");
    void videoRecorder.prepare({ autoStart: false });
  };

  const handleStopAndSendVideoNow = () => {
    if (!activeRoom || mediaSubmitting) {
      return;
    }
    sendVideoOnStopRef.current = true;
    void videoRecorder.stop();
  };

  const handleStopVideoToPreview = () => {
    sendVideoOnStopRef.current = false;
    void videoRecorder.stop();
  };

  const handleStartVoiceRecording = () => {
    if (!activeRoom || wsStatus !== "connected" || voiceSubmitting) {
      return;
    }
    videoRecorder.cancel();
    releaseMediaElement(voiceAudioRef.current);
    setStagedVoiceClip(null);
    setVoicePreviewPlaying(false);
    setVoicePreviewCurrentSec(0);
    sendVoiceOnStopRef.current = false;
    void voiceRecorder.prepare({ autoStart: true });
  };

  const handleStopAndSendVoiceNow = () => {
    if (!activeRoom || voiceSubmitting) {
      return;
    }
    sendVoiceOnStopRef.current = true;
    void voiceRecorder.stop();
  };

  const handleStopVoiceToPreview = () => {
    sendVoiceOnStopRef.current = false;
    void voiceRecorder.stop();
  };

  const handleCancelStagedVoice = () => {
    releaseMediaElement(voiceAudioRef.current);
    setStagedVoiceClip(null);
    setVoicePreviewPlaying(false);
    setVoicePreviewCurrentSec(0);
  };

  const updateVoiceTrimStart = (rawStart: number) => {
    setStagedVoiceClip((prev) => {
      if (!prev) {
        return prev;
      }
      const dur = prev.durationSec ?? roomMaxVoiceSec;
      const maxStart = Math.max(0, dur - MIN_VOICE_DURATION_SEC);
      const startSec = roundTenth(Math.max(0, Math.min(rawStart, maxStart)));
      let endSec = prev.endSec;
      if (endSec < startSec + MIN_VOICE_DURATION_SEC) {
        endSec = roundTenth(Math.min(dur, startSec + MIN_VOICE_DURATION_SEC));
      }
      if (endSec - startSec > roomMaxVoiceSec) {
        endSec = roundTenth(Math.min(dur, startSec + roomMaxVoiceSec));
      }
      if (voiceAudioRef.current) {
        voiceAudioRef.current.currentTime = startSec;
      }
      setVoicePreviewCurrentSec(startSec);
      return { ...prev, startSec, endSec };
    });
  };

  const updateVoiceTrimEnd = (rawEnd: number) => {
    setStagedVoiceClip((prev) => {
      if (!prev) {
        return prev;
      }
      const dur = prev.durationSec ?? roomMaxVoiceSec;
      const clampedEnd = roundTenth(
        Math.max(MIN_VOICE_DURATION_SEC, Math.min(rawEnd, dur)),
      );
      let startSec = prev.startSec;
      if (clampedEnd < startSec + MIN_VOICE_DURATION_SEC) {
        startSec = roundTenth(Math.max(0, clampedEnd - MIN_VOICE_DURATION_SEC));
      }
      if (clampedEnd - startSec > roomMaxVoiceSec) {
        startSec = roundTenth(Math.max(0, clampedEnd - roomMaxVoiceSec));
      }
      return { ...prev, startSec, endSec: clampedEnd };
    });
  };

  const handleToggleVoicePreviewPlay = () => {
    const el = voiceAudioRef.current;
    if (!el || !stagedVoiceClip) {
      return;
    }
    if (el.paused) {
      if (
        el.currentTime < stagedVoiceClip.startSec ||
        el.currentTime >= stagedVoiceClip.endSec - 0.05
      ) {
        el.currentTime = stagedVoiceClip.startSec;
      }
      void el.play().catch(() => undefined);
    } else {
      el.pause();
    }
  };

  const handleConfirmStagedVoiceSend = async () => {
    if (!stagedVoiceClip || !activeRoom || voiceSubmitting) {
      return;
    }
    const clip = stagedVoiceClip;
    if (voiceAudioRef.current) {
      voiceAudioRef.current.pause();
    }
    const startSec = roundTenth(Math.max(0, clip.startSec));
    const endSec = roundTenth(
      Math.max(
        startSec + MIN_VOICE_DURATION_SEC,
        Math.min(startSec + roomMaxVoiceSec, clip.endSec),
      ),
    );
    const trimmedWaveform = sliceWaveformForTrim(
      clip.waveform,
      clip.durationSec,
      startSec,
      endSec,
      28,
    );
    const ok = await onSendVoiceMessage({
      file: clip.file,
      source: clip.source === "file" ? "file" : "voice",
      title: clip.title.trim() || undefined,
      text: clip.caption.trim() || undefined,
      startSec,
      endSec,
      waveform: trimmedWaveform.length > 0 ? trimmedWaveform : undefined,
    });
    if (ok) {
      releaseMediaElement(voiceAudioRef.current);
      setStagedVoiceClip(null);
      setVoicePreviewPlaying(false);
      setVoicePreviewCurrentSec(0);
    }
  };

  const hasVotedSkip = voteSkip
    ? voteSkip.voterUserIds.includes(currentUser.id)
    : false;

  // Combine notice + active media job into a single floating non-shifting overlay inside LCD
  const activeJobBanner = activeJobs[0] ?? null;
  const floatingOverlay: {
    kind: "error" | "info";
    text: string;
    onDismiss: () => void;
  } | null = notice
    ? { kind: notice.kind, text: notice.text, onDismiss: onDismissNotice }
    : activeJobBanner
      ? {
          kind: activeJobBanner.status === "failed" ? "error" : "info",
          text: `${activeJobBanner.title ?? activeJobBanner.stage ?? activeJobBanner.status}${
            activeJobBanner.errorMessage ? ` (${activeJobBanner.errorMessage})` : ""
          }`,
          onDismiss: () => onDismissJob(activeJobBanner.jobId),
        }
      : null;

  // Floating Non-Shifting Status / Error / Knob OSD Toast at Top of Top LCD
  const handleToastClick = () => {
    if (!floatingOverlay || floatingOverlay.kind !== "error") {
      return;
    }
    if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
      void navigator.clipboard.writeText(floatingOverlay.text).then(() => {
        setCopiedErrorToast(true);
        if (copiedToastTimerRef.current !== null) {
          window.clearTimeout(copiedToastTimerRef.current);
        }
        copiedToastTimerRef.current = window.setTimeout(() => {
          setCopiedErrorToast(false);
          copiedToastTimerRef.current = null;
        }, 900);
      });
    }
  };

  useEffect(() => {
    return () => {
      if (copiedToastTimerRef.current !== null) {
        window.clearTimeout(copiedToastTimerRef.current);
      }
    };
  }, []);

  const hasActiveMediaBlock = nowPlaying !== null || queue.length > 0;

  return (
    <div
      style={{
        flex: 1,
        minWidth: 0,
        minHeight: 0,
        display: "flex",
        flexDirection: "column",
        gap: 7,
      }}
    >
      {/* Hidden File & Gallery Pickers (always mounted for media staging) */}
      <input
        ref={galleryInputRef}
        type="file"
        accept="image/*,video/*"
        multiple
        style={{ display: "none" }}
        onChange={(e) => {
          const files = Array.from(e.target.files ?? []);
          e.target.value = "";
          if (files.length === 0) {
            return;
          }
          if (files.length === 1) {
            const firstFile = files[0];
            if (firstFile) {
              stageLocalFile(firstFile);
            }
          } else {
            onEnqueueBatch(files);
          }
        }}
      />
      <input
        ref={fileInputRef}
        type="file"
        accept="video/*,image/*,audio/*"
        multiple
        style={{ display: "none" }}
        onChange={(e) => {
          const files = Array.from(e.target.files ?? []);
          e.target.value = "";
          if (files.length === 0) {
            return;
          }
          if (files.length === 1) {
            const firstFile = files[0];
            if (firstFile) {
              stageLocalFile(firstFile);
            }
          } else {
            onEnqueueBatch(files);
          }
        }}
      />

      {/* Rigid Dual Equal-Height Amber LCDs (always 50% / 50%) */}
      <div className="hw-dual-lcd-grid">
        {/* TOP LCD — MED: Preview (when staged) or Queue+History | MSG: Message History */}
        <LcdBay flush>
          <div
            style={{
              flex: 1,
              minHeight: 0,
              overflow: "hidden",
              display: "flex",
              flexDirection: "column",
              position: "relative",
              padding: "8px 9px",
            }}
          >
            {channelsModeOpen ? (
              <ChannelMembersLcdPanel
                currentUser={currentUser}
                presence={presence}
                activeRoom={activeRoom}
                members={members}
                canModerate={canModerate}
                onKickMember={onKickMember}
                onBanMember={onBanMember}
                onLogout={onLogout}
              />
            ) : activeTab === "chat" ? (
              <CommsTerminal messages={chatMessages} activeRoom={activeRoom} />
            ) : isRadioMapActive &&
              activeRoom &&
              onTuneRadioMapStation ? (
              <RadioStationHistoryPanel
                room={activeRoom}
                radioStrip={radioStrip}
                history={radioStationHistory}
                loading={radioStationHistoryLoading}
                tuning={liveRadioMapTuning}
                onTuneStation={onTuneRadioMapStation}
              />
            ) : isVideoRecordingActive ? (
              /* Live Camera Preview on Top LCD while Recording Video */
              <div
                style={{
                  flex: 1,
                  minHeight: 0,
                  display: "flex",
                  flexDirection: "column",
                  overflow: "hidden",
                }}
              >
                <div
                  style={{
                    position: "relative",
                    flex: 1,
                    minWidth: 0,
                    minHeight: 0,
                    backgroundColor: "#050607",
                    border:
                      videoRecorder.status === "recording"
                        ? "1px solid rgba(229, 82, 72, 0.72)"
                        : "1px solid rgba(245, 166, 35, 0.45)",
                    borderRadius: 3,
                    overflow: "hidden",
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "center",
                  }}
                >
                  {videoRecorder.status === "requesting" ? (
                    <span className="hw-lcd-dim" style={{ fontSize: 11 }}>
                      Uruchamianie kamery i mikrofonu...
                    </span>
                  ) : videoRecorder.status === "recording" &&
                    liveBroadcastMode &&
                    !isAndroidMobile() ? (
                    <div
                      style={{
                        display: "flex",
                        flexDirection: "column",
                        alignItems: "center",
                        justifyContent: "center",
                        gap: 6,
                        padding: "12px 16px",
                        textAlign: "center",
                      }}
                    >
                      <span
                        style={{
                          fontSize: 11,
                          fontWeight: 700,
                          color: "#ff8f87",
                          letterSpacing: "0.08em",
                          textTransform: "uppercase",
                        }}
                      >
                        ● TRANSMISJA NA ŻYWO
                      </span>
                      <span className="hw-lcd-dim" style={{ fontSize: 10, lineHeight: 1.4 }}>
                        Podgląd wyświetla się w oknie hologramu na ekranie (bez dźwięku).
                      </span>
                    </div>
                  ) : (
                    <>
                      <video
                        ref={liveCameraRef}
                        autoPlay
                        muted
                        playsInline
                        className="hud-optic-preview-video"
                        style={{
                          width: "100%",
                          height: "100%",
                          objectFit: "contain",
                          background: "#050607",
                        }}
                      />
                      <div className="hud-optic-preview-overlay" aria-hidden="true">
                        <span className="hud-optic-preview-tag">
                          OPTIC·CAM // REC
                        </span>
                      </div>
                    </>
                  )}

                  {/* Top-left REC / PAUZA HUD badge */}
                  <div
                    style={{
                      position: "absolute",
                      top: 6,
                      left: 6,
                      display: "flex",
                      alignItems: "center",
                      gap: 5,
                      padding: "2px 7px",
                      borderRadius: 3,
                      backgroundColor: "rgba(8, 11, 9, 0.82)",
                      border:
                        videoRecorder.status === "recording"
                          ? "1px solid rgba(229, 82, 72, 0.65)"
                          : "1px solid rgba(245, 166, 35, 0.45)",
                      fontSize: 10,
                      fontWeight: 700,
                      color:
                        videoRecorder.status === "recording"
                          ? "#ff8f87"
                          : "#ffd27d",
                    }}
                  >
                    <span
                      style={{
                        width: 7,
                        height: 7,
                        borderRadius: "50%",
                        backgroundColor:
                          videoRecorder.status === "recording"
                            ? "#e55248"
                            : "#f5a623",
                        boxShadow:
                          videoRecorder.status === "recording"
                            ? "0 0 8px #e55248"
                            : "none",
                      }}
                    />
                    <span>
                      {videoRecorder.status === "paused"
                        ? "PAUZA"
                        : videoRecorder.status === "requesting"
                          ? "KAMERA..."
                          : videoRecorder.status === "ready"
                            ? "GOTOWY"
                            : liveBroadcastMode
                              ? "NA ŻYWO"
                              : "REC"}
                    </span>
                  </div>

                  {/* Top-right elapsed seconds counter */}
                  <div
                    style={{
                      position: "absolute",
                      top: 6,
                      right: 6,
                      padding: "2px 7px",
                      borderRadius: 3,
                      backgroundColor: "rgba(8, 11, 9, 0.82)",
                      border: "1px solid rgba(245, 166, 35, 0.35)",
                      fontSize: 10,
                      fontVariantNumeric: "tabular-nums",
                      color: "#ffd27d",
                    }}
                  >
                    {formatTimerSec(videoRecorder.elapsedSec)} /{" "}
                    {formatTimerSec(roomMaxClipSec)}
                  </div>

                  {isVideoRecordingActive &&
                    !videoRecorder.hasAudioTrack &&
                    videoRecorder.status !== "requesting" && (
                      <div
                        style={{
                          position: "absolute",
                          top: 30,
                          left: 6,
                          padding: "2px 6px",
                          borderRadius: 3,
                          backgroundColor: "rgba(92, 28, 24, 0.9)",
                          border: "1px solid rgba(229, 82, 72, 0.7)",
                          fontSize: 9,
                          fontWeight: 700,
                          color: "#ff9c95",
                        }}
                      >
                        [BRAK AUDIO]
                      </div>
                    )}

                  {isAndroidMobile() &&
                    (videoRecorder.status === "ready" ||
                      (videoRecorder.status === "recording" && liveBroadcastMode)) && (
                      <button
                        type="button"
                        className="hw-wt-mobile-cam-flip"
                        onClick={() => {
                          void videoRecorder.switchCamera();
                        }}
                        aria-label="Przełącz kamerę przód/tył"
                      >
                        {videoRecorder.facingMode === "user" ? "↺ TYŁ" : "↺ PRZÓD"}
                      </button>
                    )}
                </div>
              </div>
            ) : stagedClip ? (
              <div
                style={{
                  flex: 1,
                  minHeight: 0,
                  display: "flex",
                  flexDirection: "column",
                  gap: 6,
                  overflow: "hidden",
                }}
              >
                {/* Media Preview Stage (fills top LCD proportionally, controls overlaid) */}
                <div
                  style={{
                    position: "relative",
                    flex: 1,
                    minWidth: 0,
                    minHeight: 0,
                    backgroundColor: "rgba(5, 7, 6, 0.82)",
                    border: "1px solid rgba(245, 166, 35, 0.24)",
                    borderRadius: 3,
                    padding: 5,
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "center",
                    overflow: "hidden",
                  }}
                >
                  {stagedClip.kind === "file" && stagedClip.mediaKind === "image" ? (
                    <img
                      src={stagedClip.objectUrl}
                      alt={stagedClip.title}
                      style={{
                        maxWidth: "100%",
                        maxHeight: "100%",
                        width: "100%",
                        height: "100%",
                        objectFit: "contain",
                        borderRadius: 2,
                        background: "#050607",
                      }}
                    />
                  ) : stagedClip.kind === "file" && stagedClip.mediaKind === "video" ? (
                    <>
                      <video
                        key={stagedClip.objectUrl}
                        ref={(el) => {
                          mediaPreviewRef.current = el;
                        }}
                        src={stagedClip.objectUrl}
                        playsInline
                        preload="metadata"
                        className={
                          stagedClip.fromRecording
                            ? "hud-optic-preview-video"
                            : undefined
                        }
                        onLoadedMetadata={(e) => {
                          const dur = e.currentTarget.duration;
                          if (Number.isFinite(dur) && dur > 0) {
                            const roundedDur = roundTenth(dur);
                            setStagedClip((prev) => {
                              if (!prev || prev.kind !== "file") {
                                return prev;
                              }
                              return {
                                ...prev,
                                durationSec: roundedDur,
                                startSec: 0,
                                endSec: roundTenth(Math.min(roundedDur, roomMaxClipSec)),
                              };
                            });
                          }
                        }}
                        onPlay={() => setPreviewPlaying(true)}
                        onPause={() => setPreviewPlaying(false)}
                        onEnded={() => {
                          setPreviewPlaying(false);
                          setPreviewCurrentSec(stagedClip.startSec);
                        }}
                        onTimeUpdate={(e) => {
                          const t = e.currentTarget.currentTime;
                          setPreviewCurrentSec(t);
                          const isRecordedFile =
                            stagedClip.kind === "file" &&
                            Boolean(stagedClip.fromRecording);
                          if (!isRecordedFile && t >= stagedClip.endSec) {
                            e.currentTarget.pause();
                            e.currentTarget.currentTime = stagedClip.startSec;
                          } else if (
                            isRecordedFile &&
                            stagedClip.durationSec &&
                            stagedClip.endSec < stagedClip.durationSec - 0.15 &&
                            t >= stagedClip.endSec
                          ) {
                            e.currentTarget.pause();
                          }
                        }}
                        style={{
                          maxWidth: "100%",
                          maxHeight: "100%",
                          width: "100%",
                          height: "100%",
                          objectFit: "contain",
                          borderRadius: 2,
                          background: "#050607",
                        }}
                      />
                      {stagedClip.fromRecording && (
                        <div className="hud-optic-preview-overlay" aria-hidden="true">
                          <span className="hud-optic-preview-tag">
                            OPTIC·CAM // ENC
                          </span>
                        </div>
                      )}
                    </>
                  ) : stagedClip.kind === "file" && stagedClip.mediaKind === "audio" ? (
                    <div
                      style={{
                        display: "flex",
                        flexDirection: "column",
                        alignItems: "center",
                        gap: 6,
                        padding: 8,
                        textAlign: "center",
                      }}
                    >
                      <span style={{ fontSize: 11, fontWeight: 700, color: "#ffd27d" }}>
                        AUDIO · {stagedClip.file.name}
                      </span>
                      <audio
                        ref={(el) => {
                          mediaPreviewRef.current = el;
                        }}
                        src={stagedClip.objectUrl}
                        preload="metadata"
                        onLoadedMetadata={(e) => {
                          const dur = e.currentTarget.duration;
                          if (Number.isFinite(dur) && dur > 0) {
                            const roundedDur = roundTenth(dur);
                            setStagedClip((prev) => {
                              if (!prev || prev.kind !== "file") {
                                return prev;
                              }
                              return {
                                ...prev,
                                durationSec: roundedDur,
                                startSec: 0,
                                endSec: roundTenth(Math.min(roundedDur, roomMaxClipSec)),
                              };
                            });
                          }
                        }}
                        onPlay={() => setPreviewPlaying(true)}
                        onPause={() => setPreviewPlaying(false)}
                        onTimeUpdate={(e) => {
                          const t = e.currentTarget.currentTime;
                          setPreviewCurrentSec(t);
                          if (t >= stagedClip.endSec) {
                            e.currentTarget.pause();
                            e.currentTarget.currentTime = stagedClip.startSec;
                          }
                        }}
                      />
                    </div>
                  ) : stagedClip.kind === "link" && stagedClip.preview?.previewStreamUrl ? (
                    <video
                      ref={(el) => {
                        mediaPreviewRef.current = el;
                      }}
                      src={stagedClip.preview.previewStreamUrl}
                      poster={stagedClip.preview.thumbnailUrl ?? undefined}
                      playsInline
                      preload="metadata"
                      onPlay={() => setPreviewPlaying(true)}
                      onPause={() => setPreviewPlaying(false)}
                      onEnded={() => {
                        setPreviewPlaying(false);
                        setPreviewCurrentSec(stagedClip.startSec);
                      }}
                      onTimeUpdate={(e) => {
                        const t = e.currentTarget.currentTime;
                        setPreviewCurrentSec(t);
                        if (t >= stagedClip.endSec) {
                          e.currentTarget.pause();
                          e.currentTarget.currentTime = stagedClip.startSec;
                        }
                      }}
                      style={{
                        maxWidth: "100%",
                        maxHeight: "100%",
                        width: "100%",
                        height: "100%",
                        objectFit: "contain",
                        borderRadius: 2,
                        background: "#050607",
                      }}
                    />
                  ) : stagedClip.kind === "link" && stagedClip.preview?.thumbnailUrl ? (
                    <img
                      src={stagedClip.preview.thumbnailUrl}
                      alt={stagedClip.title}
                      loading="lazy"
                      decoding="async"
                      style={{
                        maxWidth: "100%",
                        maxHeight: "100%",
                        width: "100%",
                        height: "100%",
                        objectFit: "contain",
                        borderRadius: 2,
                        background: "#050607",
                      }}
                    />
                  ) : (
                    <div
                      className="hw-lcd-dim"
                      style={{
                        padding: "10px 6px",
                        fontSize: 10,
                        textAlign: "center",
                        wordBreak: "break-all",
                      }}
                    >
                      {stagedClip.kind === "link" && stagedClip.loadingPreview
                        ? "Pobieranie podglądu linku..."
                        : stagedClip.kind === "link"
                          ? stagedClip.url
                          : stagedClip.file.name}
                    </div>
                  )}

                  {((stagedClip.kind === "file" && stagedClip.mediaKind !== "image") ||
                    (stagedClip.kind === "link" &&
                      Boolean(stagedClip.preview?.previewStreamUrl))) && (
                    <div
                      style={{
                        position: "absolute",
                        left: 6,
                        right: 6,
                        bottom: 6,
                        display: "flex",
                        alignItems: "center",
                        justifyContent: "space-between",
                        gap: 8,
                        pointerEvents: "none",
                        zIndex: 2,
                      }}
                    >
                      <span
                        style={{
                          fontSize: 10,
                          color: "#ffd27d",
                          backgroundColor: "rgba(8, 11, 9, 0.78)",
                          border: "1px solid rgba(245, 166, 35, 0.28)",
                          borderRadius: 3,
                          padding: "2px 6px",
                          whiteSpace: "nowrap",
                        }}
                      >
                        {formatSeconds(previewCurrentSec)}
                        {stagedClip.durationSec
                          ? ` / ${formatSeconds(stagedClip.durationSec)}`
                          : ""}
                      </span>

                      <TactileKey
                        type="button"
                        onClick={handleTogglePreviewPlay}
                        aria-label={previewPlaying ? "Pauza" : "Odtwórz"}
                        title={previewPlaying ? "Pauza" : "Odtwórz"}
                        style={{
                          pointerEvents: "auto",
                          minHeight: 24,
                          minWidth: 28,
                          padding: "2px 8px",
                          fontSize: 11,
                          lineHeight: 1,
                          whiteSpace: "nowrap",
                          backgroundColor: "rgba(22, 26, 30, 0.9)",
                        }}
                      >
                        {previewPlaying ? "❚❚" : "▶︎"}
                      </TactileKey>
                    </div>
                  )}
                </div>

                {stagedClip.kind === "link" && stagedClip.previewError && (
                  <div style={{ fontSize: 10, color: "#ff9c95", flexShrink: 0 }}>
                    {stagedClip.previewError}
                  </div>
                )}
              </div>
            ) : (
              /* Unified MED View (Pinned Legend + Scrollable History defaulted to bottom) */
            <div
              style={{
                flex: 1,
                minHeight: 0,
                overflow: "hidden",
                display: "flex",
                flexDirection: "column",
                gap: 6,
              }}
            >
              {/* 1. Compact Active Playback / Queue Block (only when playing or queued) */}
              {hasActiveMediaBlock && (
                <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
                  <div
                    className="hw-lcd-dim"
                    style={{
                      display: "flex",
                      alignItems: "center",
                      justifyContent: "space-between",
                      gap: 6,
                      fontSize: 10,
                      borderBottom: "1px solid rgba(245, 166, 35, 0.2)",
                      paddingBottom: 3,
                    }}
                  >
                    <span>
                      {nowPlaying ? "Teraz gra" : `Kolejka (${queue.length})`}
                    </span>
                    {canModerate && queue.length > 0 && (
                      <button
                        type="button"
                        onClick={onModClearQueue}
                        style={{
                          background: "none",
                          border: "none",
                          color: "#e55248",
                          fontFamily: "var(--hw-font-mono)",
                          fontSize: 10,
                          cursor: "pointer",
                          padding: 0,
                          textDecoration: "underline",
                        }}
                      >
                        Wyczyść
                      </button>
                    )}
                  </div>

                  {/* Active Now-Playing Row */}
                  {nowPlaying && (
                    <div
                      style={{
                        display: "flex",
                        alignItems: "center",
                        justifyContent: "space-between",
                        gap: 8,
                        padding: "5px 6px",
                        backgroundColor: "rgba(245, 166, 35, 0.14)",
                        borderLeft: "2px solid #f5a623",
                        fontSize: 11,
                      }}
                    >
                      <span
                        style={{
                          overflow: "hidden",
                          textOverflow: "ellipsis",
                          whiteSpace: "nowrap",
                          color: "#ffd27d",
                          fontWeight: 700,
                        }}
                        title={nowPlaying.title}
                      >
                        ▶ {nowPlaying.title}
                      </span>
                      <button
                        type="button"
                        disabled={voteSkipSubmitting || hasVotedSkip}
                        onClick={canModerate ? () => onModSkip() : onVoteSkip}
                        style={{
                          background: "rgba(245, 166, 35, 0.16)",
                          border: "1px solid rgba(245, 166, 35, 0.35)",
                          borderRadius: 2,
                          color: "#ffd27d",
                          fontFamily: "var(--hw-font-mono)",
                          fontSize: 9,
                          padding: "1px 6px",
                          cursor:
                            voteSkipSubmitting || hasVotedSkip ? "default" : "pointer",
                          opacity: voteSkipSubmitting || hasVotedSkip ? 0.5 : 1,
                          whiteSpace: "nowrap",
                          flexShrink: 0,
                        }}
                      >
                        {voteSkip && !canModerate
                          ? `Pomiń ${voteSkip.votes}/${voteSkip.required}`
                          : "Pomiń"}
                      </button>
                    </div>
                  )}

                  {/* Queued Entries */}
                  {queue.map((entry, idx) => {
                    const isOwn = entry.media.sender.id === currentUser.id;
                    const isPlaying = nowPlaying?.queueEntryId === entry.id;
                    if (isPlaying) {
                      return null;
                    }
                    return (
                      <div
                        key={entry.id}
                        style={{
                          display: "grid",
                          gridTemplateColumns: "22px 1fr 40px 64px",
                          gap: 6,
                          alignItems: "center",
                          padding: "3px 4px",
                          borderLeft: "2px solid rgba(122, 83, 20, 0.35)",
                          fontSize: 11,
                        }}
                      >
                        <span className="hw-lcd-dim">
                          {String(idx + 1).padStart(2, "0")}
                        </span>
                        <span
                          style={{
                            overflow: "hidden",
                            textOverflow: "ellipsis",
                            whiteSpace: "nowrap",
                          }}
                          title={`${entry.media.title ?? entry.media.id} — ${entry.media.sender.username}`}
                        >
                          {entry.media.title ?? entry.media.id}
                        </span>
                        <span style={{ whiteSpace: "nowrap" }}>
                          {formatDuration(entry.media.durationMs)}
                        </span>
                        <div style={{ display: "flex", justifyContent: "flex-end", gap: 5 }}>
                          {isOwn && (
                            <button
                              type="button"
                              disabled={cancellingEntryId === entry.id}
                              onClick={() => onCancelQueueEntry(entry.id)}
                              style={{
                                background: "none",
                                border: "none",
                                color: "#f5a623",
                                fontFamily: "var(--hw-font-mono)",
                                fontSize: 10,
                                cursor: "pointer",
                                padding: 0,
                                textDecoration: "underline",
                                whiteSpace: "nowrap",
                              }}
                            >
                              Usuń
                            </button>
                          )}
                          {canModerate && (
                            <button
                              type="button"
                              onClick={() => onModSkip(entry.id)}
                              style={{
                                background: "none",
                                border: "none",
                                color: "#e55248",
                                fontFamily: "var(--hw-font-mono)",
                                fontSize: 10,
                                cursor: "pointer",
                                padding: 0,
                                textDecoration: "underline",
                                whiteSpace: "nowrap",
                              }}
                            >
                              Pomiń
                            </button>
                          )}
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}

              {/* 2. Pinned Legend + Scrollable History List Directly Underneath */}
              <div
                style={{
                  flex: 1,
                  minHeight: 0,
                  display: "flex",
                  flexDirection: "column",
                  overflow: "hidden",
                }}
              >
                {radioStrip}
                <div
                  className="hw-lcd-dim"
                  style={{
                    display: "grid",
                    gridTemplateColumns: "22px 1fr 40px 58px",
                    gap: 6,
                    fontSize: 10,
                    borderBottom: "1px solid rgba(245, 166, 35, 0.18)",
                    paddingBottom: 3,
                    marginBottom: 3,
                    paddingRight: 6,
                    flexShrink: 0,
                  }}
                >
                  <span title="Nadawca">Od</span>
                  <span>Historia</span>
                  <span>Czas</span>
                  <span style={{ textAlign: "right" }}>Akcja</span>
                </div>

                <div
                  ref={medScrollRef}
                  className="hw-lcd-scroll"
                  onWheel={cancelPendingScrollSettle}
                  onPointerDown={cancelPendingScrollSettle}
                  onTouchStart={cancelPendingScrollSettle}
                  style={{
                    flex: 1,
                    minHeight: 0,
                    overflowY: "auto",
                    display: "flex",
                    flexDirection: "column",
                    gap: 2,
                    paddingRight: 2,
                  }}
                >
                  {historyError ? (
                    <div
                      style={{
                        display: "flex",
                        alignItems: "center",
                        justifyContent: "space-between",
                        gap: 8,
                        color: "#e55248",
                        padding: "8px 4px",
                        fontSize: 11,
                      }}
                    >
                      <span style={{ minWidth: 0, flex: 1 }}>{historyError}</span>
                      <TactileKey
                        type="button"
                        onClick={onRefreshHistory}
                        style={{
                          minHeight: 22,
                          padding: "1px 8px",
                          fontSize: 9.5,
                          whiteSpace: "nowrap",
                          flexShrink: 0,
                        }}
                      >
                        Ponów
                      </TactileKey>
                    </div>
                  ) : historyLoading && history.length === 0 ? (
                    <div className="hw-lcd-dim" style={{ padding: "8px 4px", fontSize: 11 }}>
                      Ładowanie historii...
                    </div>
                  ) : history.length === 0 ? (
                    <div className="hw-lcd-dim" style={{ padding: "8px 4px", fontSize: 11 }}>
                      Brak klipów w historii. Wklej link lub dodaj plik poniżej.
                    </div>
                  ) : (
                    chronologicalHistory.map((entry) => {
                      const isLiveEntry = entry.media.mediaUrl.startsWith("live://");
                      return (
                        <div
                          key={entry.id}
                          className="hw-cv-row"
                          onContextMenu={(e) => {
                            if (isLiveEntry) {
                              return;
                            }
                            e.preventDefault();
                            const rawZoom = parseFloat(
                              document.documentElement.style.zoom || "1",
                            );
                            const cssZoom =
                              Number.isFinite(rawZoom) && rawZoom > 0 ? rawZoom : 1;
                            const menuW = 176;
                            const menuH = 72;
                            const viewW = window.innerWidth / cssZoom;
                            const viewH = window.innerHeight / cssZoom;
                            const pointerX = e.clientX / cssZoom;
                            const pointerY = e.clientY / cssZoom;
                            const nextX =
                              pointerX + menuW > viewW - 8
                                ? Math.max(8, pointerX - menuW)
                                : Math.max(8, pointerX);
                            const nextY =
                              pointerY + menuH > viewH - 8
                                ? Math.max(8, pointerY - menuH)
                                : Math.max(8, pointerY);
                            setHistoryContextMenu({
                              x: Math.round(nextX),
                              y: Math.round(nextY),
                              entry,
                            });
                          }}
                          style={{
                            display: "grid",
                            gridTemplateColumns: "22px 1fr 40px 58px",
                            gap: 6,
                            alignItems: "center",
                            padding: "2px 4px",
                            borderLeft: isLiveEntry
                              ? "2px solid #e55248"
                              : "2px solid rgba(122, 83, 20, 0.28)",
                            backgroundColor: isLiveEntry
                              ? "rgba(229, 82, 72, 0.08)"
                              : undefined,
                            fontSize: 11,
                            lineHeight: 1.3,
                          }}
                        >
                          <AvatarImage
                            src={entry.media.sender.avatarClosedUrl}
                            phase="closed"
                            alt={entry.media.sender.username}
                            title={entry.media.sender.username}
                            size={16}
                          />
                          <span
                            style={{
                              overflow: "hidden",
                              textOverflow: "ellipsis",
                              whiteSpace: "nowrap",
                              color: isLiveEntry ? "#ff9b93" : undefined,
                            }}
                            title={`${entry.media.title ?? entry.media.id} — ${entry.media.sender.username}${!isLiveEntry ? " (PPM: szybkie wysyłanie)" : ""}`}
                          >
                            {entry.media.title ?? entry.media.id}
                          </span>
                          <span style={{ whiteSpace: "nowrap" }}>
                            {formatDuration(entry.media.durationMs)}
                          </span>
                          <div style={{ display: "flex", justifyContent: "flex-end" }}>
                            {isLiveEntry ? (
                              <span
                                style={{
                                  fontFamily: "var(--hw-font-mono)",
                                  fontSize: 9.5,
                                  fontWeight: 700,
                                  color: "#ff8f87",
                                  letterSpacing: "0.06em",
                                  whiteSpace: "nowrap",
                                }}
                              >
                                ● LIVE
                              </span>
                            ) : (
                              <button
                                type="button"
                                onClick={() => onPreviewHistoryItem(entry)}
                                title="Otwórz lokalny podgląd w hologramie (PPM na wierszu aby wysłać na kanał)"
                                style={{
                                  background: "none",
                                  border: "none",
                                  color: "#f5a623",
                                  fontFamily: "var(--hw-font-mono)",
                                  fontSize: 10,
                                  cursor: "pointer",
                                  padding: 0,
                                  textDecoration: "underline",
                                  whiteSpace: "nowrap",
                                }}
                              >
                                {replayingId === entry.id ? "..." : "Podgląd"}
                              </button>
                            )}
                          </div>
                        </div>
                      );
                    })
                  )}
                </div>
              </div>
              {historyContextMenu &&
                typeof document !== "undefined" &&
                createPortal(
                  <div
                    ref={historyContextMenuRef}
                    role="menu"
                    aria-label="Akcje klipu z historii"
                    {...({ popover: "manual" } as Record<string, string>)}
                    onMouseDown={(e) => e.stopPropagation()}
                    style={{
                      position: "fixed",
                      inset: "auto",
                      margin: 0,
                      left: historyContextMenu.x,
                      top: historyContextMenu.y,
                      zIndex: 9500,
                      minWidth: 168,
                      padding: 4,
                      display: "flex",
                      flexDirection: "column",
                      gap: 2,
                      backgroundColor: "#111613",
                      border: "1px solid rgba(245, 166, 35, 0.65)",
                      borderRadius: 3,
                      boxShadow: "0 8px 24px rgba(0, 0, 0, 0.72)",
                      fontFamily: "var(--hw-font-mono)",
                    }}
                  >
                    <button
                      type="button"
                      role="menuitem"
                      disabled={replayingId === historyContextMenu.entry.id}
                      onClick={() => {
                        const target = historyContextMenu.entry;
                        setHistoryContextMenu(null);
                        void onReplayHistoryItem(target);
                      }}
                      style={{
                        display: "flex",
                        alignItems: "center",
                        gap: 6,
                        width: "100%",
                        textAlign: "left",
                        padding: "5px 8px",
                        background: "rgba(245, 166, 35, 0.14)",
                        border: "1px solid rgba(245, 166, 35, 0.32)",
                        borderRadius: 2,
                        color: "#ffd27d",
                        fontFamily: "var(--hw-font-mono)",
                        fontSize: 10.5,
                        fontWeight: 700,
                        cursor: "pointer",
                      }}
                    >
                      <span>▶</span>
                      <span>Wyślij na kanał</span>
                    </button>
                    <button
                      type="button"
                      role="menuitem"
                      onClick={() => {
                        const target = historyContextMenu.entry;
                        setHistoryContextMenu(null);
                        onPreviewHistoryItem(target);
                      }}
                      style={{
                        display: "flex",
                        alignItems: "center",
                        gap: 6,
                        width: "100%",
                        textAlign: "left",
                        padding: "5px 8px",
                        background: "transparent",
                        border: "1px solid transparent",
                        borderRadius: 2,
                        color: "#c8d0d8",
                        fontFamily: "var(--hw-font-mono)",
                        fontSize: 10.5,
                        cursor: "pointer",
                      }}
                    >
                      <span>◎</span>
                      <span>Podgląd lokalny</span>
                    </button>
                  </div>,
                  document.body,
                )}
            </div>
          )}

          {/* Floating Non-Shifting Status / Error / Knob OSD Toast at Top of Top LCD */}
          {floatingOverlay && (
            <div
              role={floatingOverlay.kind === "error" ? "alert" : "status"}
              title={floatingOverlay.kind === "error" ? floatingOverlay.text : undefined}
              onClick={handleToastClick}
              className={`hw-lcd-toast${
                floatingOverlay.kind === "error" ? " hw-lcd-toast--error" : ""
              }`}
            >
              <span
                style={{
                  overflow: "hidden",
                  textOverflow: "ellipsis",
                  whiteSpace: "nowrap",
                  minWidth: 0,
                  flex: 1,
                }}
              >
                {copiedErrorToast && floatingOverlay.kind === "error"
                  ? "Skopiowano treść błędu do schowka"
                  : floatingOverlay.text}
              </span>
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  floatingOverlay.onDismiss();
                }}
                aria-label="Zamknij komunikat"
                style={{
                  background: "none",
                  border: "none",
                  color: "inherit",
                  fontFamily: "var(--hw-font-mono)",
                  fontSize: 11,
                  lineHeight: 1,
                  cursor: "pointer",
                  padding: "0 2px",
                  flexShrink: 0,
                }}
              >
                ×
              </button>
            </div>
          )}
        </div>
      </LcdBay>

      {/* BOTTOM LCD — MED: Link Input + Provider Indicator + Trim/Controls | MSG: 2-line Textarea + Wyślij */}
      <LcdBay flush>
        <div
          style={{
            flex: 1,
            minHeight: 0,
            overflow: "hidden",
            display: "flex",
            flexDirection: "column",
            padding: "8px 9px",
          }}
        >
          <BatchUploadPanel
            items={batchItems}
            onRemove={onRemoveBatchItem}
            onRetry={onRetryBatchItem}
          />
          {channelsModeOpen ? (
            <ChannelListLcdPanel
              currentUser={currentUser}
              rooms={rooms}
              joinedRoomIds={joinedRoomIds}
              activeRoom={activeRoom}
              radioNowPlayingByRoomId={radioNowPlayingByRoomId}
              mutedRadioRoomIds={mutedRadioRoomIds}
              onSelectRoom={onSelectRoom}
              onToggleJoinRoom={onToggleJoinRoom}
              onToggleMuteRadioRoom={onToggleMuteRadioRoom}
              onInviteRoom={onInviteRoom}
              onEditRoom={onEditRoom}
              onDeleteRoom={onDeleteRoom}
              onOpenCreateRoom={onOpenCreateRoom}
              onOpenCreateRadioRoom={onOpenCreateRadioRoom}
            />
          ) : activeTab === "media" ? (
            isVideoRecordingActive || videoRecorder.status === "error" ? (
              /* MED Bottom LCD: Active Video Recording Controls + Vertical Mic VU Meter */
              <div
                style={{
                  flex: 1,
                  minHeight: 0,
                  display: "flex",
                  gap: 8,
                  overflow: "hidden",
                }}
              >
                <div
                  style={{
                    flex: 1,
                    minWidth: 0,
                    minHeight: 0,
                    display: "flex",
                    flexDirection: "column",
                    justifyContent: "space-between",
                    gap: 6,
                  }}
                >
                  {/* Header + Timer */}
                  <div
                    style={{
                      display: "flex",
                      alignItems: "center",
                      justifyContent: "space-between",
                      gap: 6,
                      borderBottom: "1px solid rgba(245, 166, 35, 0.18)",
                      paddingBottom: 4,
                    }}
                  >
                    <span
                      style={{
                        fontSize: 9.5,
                        fontWeight: 700,
                        letterSpacing: "0.08em",
                        color:
                          videoRecorder.status === "recording"
                            ? "#ff8f87"
                            : "#ffd27d",
                      }}
                    >
                      {videoRecorder.status === "error"
                        ? "BŁĄD NAGRYWANIA"
                        : videoRecorder.status === "paused"
                          ? "NAGRYWANIE · PAUZA"
                          : videoRecorder.status === "requesting"
                            ? "INICJALIZACJA KAMERY..."
                            : videoRecorder.status === "ready"
                              ? "KAMERA GOTOWA"
                              : liveBroadcastMode
                                ? "● TRANSMISJA NA ŻYWO"
                                : "● NAGRYWANIE WIDEO"}
                    </span>
                    <span
                      style={{
                        fontSize: 12,
                        fontWeight: 700,
                        fontVariantNumeric: "tabular-nums",
                        color: "#ffd27d",
                      }}
                    >
                      {formatTimerSec(videoRecorder.elapsedSec)}
                      <span className="hw-lcd-dim" style={{ fontSize: 10 }}>
                        {" "}
                        / {formatTimerSec(roomMaxClipSec)}
                      </span>
                    </span>
                  </div>

                  {videoRecorder.status === "error" ? (
                    <div
                      style={{
                        flex: 1,
                        display: "flex",
                        flexDirection: "column",
                        justifyContent: "center",
                        gap: 6,
                      }}
                    >
                      <div style={{ fontSize: 10.5, color: "#ff9c95", lineHeight: 1.35 }}>
                        {videoRecorder.error ?? "Nie udało się uruchomić nagrywania."}
                      </div>
                      <div style={{ display: "flex", gap: 6 }}>
                        <TactileKey
                          type="button"
                          onClick={() => videoRecorder.cancel()}
                          style={{ minHeight: 28, padding: "2px 10px", fontSize: 9.5 }}
                        >
                          Wróć
                        </TactileKey>
                        <TactileKey
                          type="button"
                          className="hw-key--amber"
                          onClick={handleStartVideoRecording}
                          style={{ flex: 1, minHeight: 28, fontSize: 9.5 }}
                        >
                          Spróbuj ponownie
                        </TactileKey>
                      </div>
                    </div>
                  ) : videoRecorder.status === "ready" ||
                    videoRecorder.status === "requesting" ? (
                    /* Standby Mode: Camera & Mic live preview — user sets optional title and clicks Nagraj */
                    <>
                      <input
                        type="text"
                        value={videoRecTitle}
                        onChange={(e) => setVideoRecTitle(e.target.value)}
                        maxLength={120}
                        placeholder={
                          liveBroadcastMode
                            ? "Nazwa transmisji (opcjonalnie)..."
                            : "Nazwa nagrania (opcjonalnie)..."
                        }
                        aria-label="Nazwa nagrania"
                        disabled={videoRecorder.status !== "ready"}
                        className="hw-lcd-input"
                        style={{ width: "100%", minWidth: 0, fontSize: 10.5 }}
                      />

                      <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                        <TactileKey
                          type="button"
                          onClick={() => videoRecorder.cancel()}
                          style={{
                            minHeight: 30,
                            padding: "2px 10px",
                            fontSize: 9.5,
                            whiteSpace: "nowrap",
                            flexShrink: 0,
                          }}
                        >
                          Anuluj
                        </TactileKey>

                        <TactileKey
                          type="button"
                          className={liveBroadcastMode ? "hw-key--danger" : "hw-key--amber"}
                          disabled={videoRecorder.status !== "ready"}
                          onClick={() => videoRecorder.startRecording()}
                          style={{
                            flex: 1,
                            minHeight: 30,
                            fontSize: 10,
                            whiteSpace: "nowrap",
                          }}
                        >
                          ● Nagraj
                        </TactileKey>
                      </div>
                    </>
                  ) : liveBroadcastMode ? (
                    <>
                      <div
                        className="hw-lcd-dim"
                        style={{
                          fontSize: 10,
                          lineHeight: 1.35,
                          textAlign: "center",
                          padding: "2px 4px",
                          color: "#ff9c95",
                        }}
                      >
                        Nadajesz na żywo — podgląd widoczny w oknie hologramu (bez dźwięku).
                      </div>
                      <TactileKey
                        type="button"
                        className="hw-key--danger"
                        onClick={() => void videoRecorder.stop()}
                        style={{
                          width: "100%",
                          minHeight: 32,
                          fontSize: 10,
                          whiteSpace: "nowrap",
                        }}
                      >
                        ■ Zakończ LIVE
                      </TactileKey>
                    </>
                  ) : (
                    <>
                      {/* Middle Row: Pause/Resume + Stop/Preview */}
                      <div
                        style={{
                          display: "grid",
                          gridTemplateColumns: "1fr 1fr",
                          gap: 6,
                        }}
                      >
                        <TactileKey
                          type="button"
                          onClick={
                            videoRecorder.status === "paused"
                              ? videoRecorder.resume
                              : videoRecorder.pause
                          }
                          style={{ minHeight: 32, fontSize: 9.5 }}
                        >
                          {videoRecorder.status === "paused"
                            ? "▶ Wznów"
                            : "❚❚ Pauza"}
                        </TactileKey>

                        <TactileKey
                          type="button"
                          disabled={videoRecorder.elapsedSec < 0.4}
                          onClick={handleStopVideoToPreview}
                          style={{ minHeight: 32, fontSize: 9.5 }}
                        >
                          ■ Edytuj
                        </TactileKey>
                      </div>

                      {/* Bottom Row: Cancel + Send immediately */}
                      <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                        <TactileKey
                          type="button"
                          onClick={() => videoRecorder.cancel()}
                          style={{
                            minHeight: 30,
                            padding: "2px 10px",
                            fontSize: 9.5,
                            whiteSpace: "nowrap",
                            flexShrink: 0,
                          }}
                        >
                          Anuluj
                        </TactileKey>

                        <TactileKey
                          type="button"
                          className="hw-key--amber"
                          disabled={
                            !activeRoom ||
                            mediaSubmitting ||
                            videoRecorder.elapsedSec < 0.4
                          }
                          onClick={handleStopAndSendVideoNow}
                          style={{
                            flex: 1,
                            minHeight: 30,
                            fontSize: 10,
                            whiteSpace: "nowrap",
                          }}
                        >
                          {mediaSubmitting ? "Wysyłanie..." : "Wyślij"}
                        </TactileKey>
                      </div>
                    </>
                  )}
                </div>

                {/* Vertical Microphone Level Meter on the right side */}
                <MicLevelMeter
                  level={videoRecorder.micLevel}
                  paused={videoRecorder.status === "paused"}
                  hasAudio={videoRecorder.hasAudioTrack}
                  orientation="vertical"
                />
              </div>
            ) : isRadioMapRoom(activeRoom) &&
              serverBaseUrl &&
              authToken &&
              onTuneRadioMapStation ? (
              <LiveRadioMapDeck
                room={activeRoom!}
                serverBaseUrl={serverBaseUrl}
                token={authToken}
                tuning={liveRadioMapTuning}
                onTuneStation={onTuneRadioMapStation}
              />
            ) : (
            <div
              style={{
                flex: 1,
                minHeight: 0,
                display: "flex",
                flexDirection: "column",
                gap: 6,
                overflow: "hidden",
              }}
            >
              {/* Compact single-row uplink bar: icon keys + LIVE + link input */}
              <form
                onSubmit={handleUplinkBarSubmit}
                style={{
                  display: "flex",
                  flexDirection: "column",
                  gap: 6,
                  minWidth: 0,
                  flexShrink: 0,
                }}
              >
                <div className="hw-uplink-bar">
                  <div className="hw-uplink-tray" role="group" aria-label="Źródła mediów">
                    {isAndroidMobile() && (
                      <button
                        type="button"
                        className="hw-uplink-key hw-uplink-key--amber"
                        disabled={!activeRoom || mediaSubmitting}
                        onClick={() => galleryInputRef.current?.click()}
                        title="Galeria"
                        aria-label="Wybierz z galerii"
                      >
                        <svg
                          className="hw-uplink-icon"
                          viewBox="0 0 16 16"
                          fill="none"
                          stroke="currentColor"
                          strokeWidth="1.5"
                          strokeLinecap="round"
                          strokeLinejoin="round"
                          aria-hidden="true"
                        >
                          <rect x="2" y="2.5" width="12" height="11" rx="1.5" />
                          <circle cx="5.5" cy="6" r="1.2" />
                          <path d="M2.5 11.5l3.2-3 2.4 2.2 2.2-2 3.2 2.8" />
                        </svg>
                      </button>
                    )}

                    <button
                      type="button"
                      className={`hw-uplink-key${
                        isAndroidMobile() ? "" : " hw-uplink-key--amber"
                      }`}
                      disabled={!activeRoom || mediaSubmitting}
                      onClick={() => fileInputRef.current?.click()}
                      title="Wybierz plik (wideo / obraz / audio)"
                      aria-label="Wybierz plik"
                    >
                      <svg
                        className="hw-uplink-icon"
                        viewBox="0 0 16 16"
                        fill="none"
                        stroke="currentColor"
                        strokeWidth="1.5"
                        strokeLinecap="round"
                        strokeLinejoin="round"
                        aria-hidden="true"
                      >
                        <path d="M2 4.5A1.5 1.5 0 0 1 3.5 3h3l1.4 1.6h4.6A1.5 1.5 0 0 1 14 6.1v5.4A1.5 1.5 0 0 1 12.5 13h-9A1.5 1.5 0 0 1 2 11.5v-7Z" />
                      </svg>
                    </button>

                    <button
                      type="button"
                      className={`hw-uplink-key hw-uplink-key--rec${
                        liveBroadcastMode ? " is-live" : ""
                      }`}
                      disabled={!activeRoom || mediaSubmitting}
                      onClick={() => {
                        if (recLiveToggle.consumeLongPress()) {
                          return;
                        }
                        handleStartVideoRecording();
                      }}
                      onPointerDown={recLiveToggle.onPointerDown}
                      onPointerUp={recLiveToggle.onPointerUp}
                      onPointerCancel={recLiveToggle.onPointerCancel}
                      onPointerLeave={recLiveToggle.onPointerLeave}
                      onContextMenu={recLiveToggle.onContextMenu}
                      title={
                        liveBroadcastMode
                          ? "Rozpocznij transmisję wideo NA ŻYWO (PPM lub przytrzymaj: przełącz tryb Live)"
                          : "Otwórz kamerę i nagraj wideo (PPM lub przytrzymaj: przełącz tryb Live)"
                      }
                      aria-label={liveBroadcastMode ? "Nadaj wideo na żywo" : "Nagraj wideo"}
                    >
                      <span className="hw-uplink-rec-dot" aria-hidden="true" />
                      <span className="hw-uplink-rec-label">
                        {liveBroadcastMode ? "LIVE" : "REC"}
                      </span>
                    </button>
                  </div>

                  <DebouncedTextInput
                    type="text"
                    value={linkInput}
                    delayMs={280}
                    onValueChange={setLinkInput}
                    onImmediateValueChange={(next) => {
                      linkInputLatestRef.current = next;
                    }}
                    onPaste={handleLinkInputPaste}
                    placeholder={
                      isAndroidMobile() ? "Wklej link..." : "Wklej link lub Ctrl+V..."
                    }
                    aria-label="Link do mediów"
                    disabled={!activeRoom || mediaSubmitting}
                    className="hw-lcd-input hw-uplink-link-input"
                  />
                </div>

                {/* Service / Source Indicator (only when a file/link is active) */}
                {(stagedClip !== null ||
                  linkDetection.status === "detected" ||
                  linkDetection.status === "unsupported") && (
                  <div className="hw-uplink-status-row">
                  {stagedClip?.kind === "file" ? (
                    <div className="hw-provider-pill hw-provider-pill--file" role="status">
                      <div
                        style={{
                          display: "flex",
                          alignItems: "center",
                          gap: 6,
                          flexShrink: 0,
                        }}
                      >
                        <span
                          className="hw-provider-dot"
                          style={{
                            backgroundColor: "#f5a623",
                            boxShadow: "0 0 6px rgba(245, 166, 35, 0.8)",
                          }}
                        />
                        <span
                          style={{
                            fontWeight: 700,
                            whiteSpace: "nowrap",
                          }}
                        >
                          PLIK ·{" "}
                          {stagedClip.mediaKind === "image"
                            ? "OBRAZ"
                            : stagedClip.mediaKind === "audio"
                              ? "AUDIO"
                              : "WIDEO"}
                        </span>
                      </div>
                      <span
                        className="hw-lcd-dim"
                        style={{
                          flex: 1,
                          minWidth: 0,
                          overflow: "hidden",
                          textOverflow: "ellipsis",
                          whiteSpace: "nowrap",
                          textAlign: "right",
                        }}
                        title={stagedClip.file.name}
                      >
                        {stagedClip.file.name}
                      </span>
                    </div>
                  ) : linkDetection.status === "detected" ? (
                    <div
                      className="hw-provider-pill hw-provider-pill--detected"
                      role="status"
                    >
                      <div
                        style={{
                          display: "flex",
                          alignItems: "center",
                          gap: 6,
                          minWidth: 0,
                        }}
                      >
                        <span
                          className="hw-provider-dot"
                          style={{
                            backgroundColor: linkDetection.provider.accentColor,
                            boxShadow: `0 0 6px ${linkDetection.provider.accentColor}`,
                          }}
                        />
                        <span style={{ fontWeight: 700, whiteSpace: "nowrap" }}>
                          {linkDetection.provider.label.toUpperCase()}
                        </span>
                      </div>
                      <span
                        style={{
                          fontSize: 9.5,
                          color: "#9de8b8",
                          whiteSpace: "nowrap",
                        }}
                      >
                        {stagedClip?.kind === "link" && stagedClip.loadingPreview
                          ? "Pobieranie..."
                          : "Gotowy"}
                      </span>
                    </div>
                  ) : linkDetection.status === "unsupported" ? (
                    <div
                      className="hw-provider-pill hw-provider-pill--unsupported"
                      role="status"
                    >
                      <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                        <span
                          className="hw-provider-dot"
                          style={{ backgroundColor: "#d43f35" }}
                        />
                        <span style={{ fontWeight: 700, whiteSpace: "nowrap" }}>
                          Nieobsługiwany link
                        </span>
                      </div>
                    </div>
                  ) : null}
                  </div>
                )}
              </form>

              {/* Middle Scrollable Zone & Bottom Action Bar */}
              {!stagedClip ? (
                <div className="hw-uplink-idle-bay" aria-hidden="true">
                  <span className="hw-uplink-idle-title">
                    {activeRoom ? "Gotowy do nadawania" : "Wybierz kanał"}
                  </span>
                  <span className="hw-uplink-idle-hint">
                    {isAndroidMobile()
                      ? "Wklej link, wybierz plik lub nagraj klip"
                      : "Wklej link (Ctrl+V), upuść plik lub użyj REC / Folder"}
                  </span>
                </div>
              ) : (
                <>
                  <div
                    className="hw-lcd-scroll"
                    style={{
                      flex: 1,
                      minHeight: 0,
                      overflowY: "auto",
                      display: "flex",
                      flexDirection: "column",
                      justifyContent: "flex-start",
                      gap: 6,
                      paddingRight: 2,
                    }}
                  >
                    <>
                    {/* Compact Inline Nazwa Input */}
                    <div
                      style={{
                        display: "flex",
                        alignItems: "center",
                        gap: 6,
                        flexShrink: 0,
                      }}
                    >
                      <label
                        htmlFor="staged-clip-title"
                        className="hw-lcd-dim"
                        style={{ fontSize: 10, whiteSpace: "nowrap" }}
                      >
                        Nazwa
                      </label>
                      <DebouncedTextInput
                        id="staged-clip-title"
                        type="text"
                        maxLength={255}
                        value={stagedClip.title}
                        onValueChange={(nextTitle) => {
                          setStagedClip((prev) =>
                            prev ? { ...prev, title: nextTitle } : prev,
                          );
                        }}
                        placeholder="Nazwa klipu..."
                        className="hw-lcd-input"
                        style={{ flex: 1, minWidth: 0, height: 26 }}
                      />
                    </div>

                    {/* Compact Trim Controls (Od – Do) or Image Duration */}
                    {stagedClip.kind === "file" && stagedClip.mediaKind === "image" ? (
                      <div
                        style={{
                          display: "flex",
                          flexDirection: "column",
                          gap: 3,
                          flexShrink: 0,
                        }}
                      >
                        <div
                          style={{
                            display: "flex",
                            alignItems: "center",
                            justifyContent: "space-between",
                            fontSize: 10,
                          }}
                        >
                          <span className="hw-lcd-dim">Czas wyświetlania</span>
                          <span>{stagedClip.displaySec}s</span>
                        </div>
                        <input
                          type="range"
                          min={2}
                          max={15}
                          step={1}
                          value={stagedClip.displaySec}
                          onChange={(e) => {
                            const val = clampImageDisplaySec(Number(e.target.value));
                            setStagedClip((prev) =>
                              prev && prev.kind === "file"
                                ? { ...prev, displaySec: val }
                                : prev,
                            );
                          }}
                          className="hw-fader-input"
                        />
                      </div>
                    ) : (
                      <div
                        style={{
                          display: "flex",
                          flexDirection: "column",
                          gap: 4,
                          flexShrink: 0,
                        }}
                      >
                        <div
                          style={{
                            display: "flex",
                            alignItems: "center",
                            justifyContent: "space-between",
                            gap: 6,
                            fontSize: 10,
                          }}
                        >
                          <div style={{ display: "flex", alignItems: "center", gap: 5 }}>
                            <span className="hw-lcd-dim">Od</span>
                            <input
                              type="number"
                              min={0}
                              max={
                                stagedClip.durationSec
                                  ? Math.max(
                                      0,
                                      stagedClip.durationSec - MIN_VIDEO_DURATION_SEC,
                                    )
                                  : undefined
                              }
                              step={0.5}
                              value={stagedClip.startSec}
                              onChange={(e) =>
                                updateTrimStart(Number(e.target.value) || 0)
                              }
                              className="hw-lcd-input"
                              style={{ width: 54, height: 24, padding: "0 5px" }}
                            />
                            <span className="hw-lcd-dim">– Do</span>
                            <input
                              type="number"
                              min={MIN_VIDEO_DURATION_SEC}
                              max={stagedClip.durationSec ?? undefined}
                              step={0.5}
                              value={stagedClip.endSec}
                              onChange={(e) =>
                                updateTrimEnd(
                                  Number(e.target.value) || MIN_VIDEO_DURATION_SEC,
                                )
                              }
                              className="hw-lcd-input"
                              style={{ width: 54, height: 24, padding: "0 5px" }}
                            />
                          </div>
                          <span style={{ whiteSpace: "nowrap" }}>
                            {roundTenth(
                              Math.max(0, stagedClip.endSec - stagedClip.startSec),
                            )}
                            s / {roomMaxClipSec}s
                          </span>
                        </div>

                        {stagedClip.durationSec !== null &&
                          stagedClip.durationSec > MIN_VIDEO_DURATION_SEC && (
                            <div
                              style={{
                                display: "grid",
                                gridTemplateColumns: "1fr 1fr",
                                gap: 8,
                              }}
                            >
                              <input
                                type="range"
                                aria-label="Początek przycięcia"
                                min={0}
                                max={Math.max(
                                  0,
                                  stagedClip.durationSec - MIN_VIDEO_DURATION_SEC,
                                )}
                                step={0.1}
                                value={stagedClip.startSec}
                                onChange={(e) =>
                                  updateTrimStart(Number(e.target.value))
                                }
                                className="hw-fader-input"
                              />
                              <input
                                type="range"
                                aria-label="Koniec przycięcia"
                                min={MIN_VIDEO_DURATION_SEC}
                                max={stagedClip.durationSec}
                                step={0.1}
                                value={stagedClip.endSec}
                                onChange={(e) => updateTrimEnd(Number(e.target.value))}
                                className="hw-fader-input"
                              />
                            </div>
                          )}
                      </div>
                    )}
                  </>
                  </div>

                  {/* Bottom Action Bar inside Bottom LCD: Anuluj + Wyślij */}
                  <div
                    style={{
                      display: "flex",
                      alignItems: "center",
                      gap: 6,
                      flexShrink: 0,
                    }}
                  >
                    <TactileKey
                      type="button"
                      disabled={mediaSubmitting}
                      onClick={handleCancelStaged}
                      style={{
                        minHeight: 30,
                        padding: "2px 10px",
                        fontSize: 9.5,
                        whiteSpace: "nowrap",
                        flexShrink: 0,
                      }}
                    >
                      Anuluj
                    </TactileKey>

                    <TactileKey
                      type="button"
                      disabled={!activeRoom || mediaSubmitting}
                      onClick={() => void handleConfirmStagedSend()}
                      className="hw-key--amber"
                      style={{
                        flex: 1,
                        minHeight: 30,
                        fontSize: 10,
                        whiteSpace: "nowrap",
                      }}
                    >
                      {mediaSubmitting ? "Wysyłanie..." : "Wyślij"}
                    </TactileKey>
                  </div>
                </>
              )}
            </div>
            )
          ) : isVoiceRecordingActive || voiceRecorder.status === "error" ? (
            /* MSG Bottom Screen: Active Voice Recording UI */
            <div
              style={{
                flex: 1,
                minHeight: 0,
                display: "flex",
                flexDirection: "column",
                justifyContent: "space-between",
                gap: 6,
                overflow: "hidden",
              }}
            >
              <div
                style={{
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "space-between",
                  gap: 6,
                  borderBottom: "1px solid rgba(245, 166, 35, 0.18)",
                  paddingBottom: 4,
                  flexShrink: 0,
                }}
              >
                <span
                  style={{
                    fontSize: 9.5,
                    fontWeight: 700,
                    letterSpacing: "0.08em",
                    color:
                      voiceRecorder.status === "recording" ||
                      (liveBroadcastMode && voiceRecorder.status === "requesting")
                        ? "#ff8f87"
                        : "#ffd27d",
                  }}
                >
                  {voiceRecorder.status === "error"
                    ? "BŁĄD MIKROFONU"
                    : voiceRecorder.status === "paused"
                      ? "GŁOSÓWKA · PAUZA"
                      : voiceRecorder.status === "requesting"
                        ? liveBroadcastMode
                          ? "● URUCHAMIANIE NA ŻYWO..."
                          : "URUCHAMIANIE MIKROFONU..."
                        : voiceRecorder.status === "ready"
                          ? "MIKROFON GOTOWY"
                          : liveBroadcastMode
                            ? "● GŁOSÓWKA NA ŻYWO"
                            : "● NAGRYWANIE GŁOSÓWKI"}
                </span>
                <span
                  style={{
                    fontSize: 11.5,
                    fontWeight: 700,
                    fontVariantNumeric: "tabular-nums",
                    color: "#ffd27d",
                  }}
                >
                  {formatTimerSec(voiceRecorder.elapsedSec)}
                  <span className="hw-lcd-dim" style={{ fontSize: 9.5 }}>
                    {" "}
                    / {formatTimerSec(roomMaxVoiceSec)}
                  </span>
                </span>
              </div>

              {voiceRecorder.status === "error" ? (
                <div
                  style={{
                    flex: 1,
                    display: "flex",
                    flexDirection: "column",
                    justifyContent: "center",
                    gap: 6,
                  }}
                >
                  <div style={{ fontSize: 10.5, color: "#ff9c95", lineHeight: 1.35 }}>
                    {voiceRecorder.error ?? "Nie udało się uruchomić mikrofonu."}
                  </div>
                  <div style={{ display: "flex", gap: 6 }}>
                    <TactileKey
                      type="button"
                      onClick={() => voiceRecorder.cancel()}
                      style={{ minHeight: 28, padding: "2px 10px", fontSize: 9.5 }}
                    >
                      Wróć
                    </TactileKey>
                    <TactileKey
                      type="button"
                      className="hw-key--amber"
                      onClick={handleStartVoiceRecording}
                      style={{ flex: 1, minHeight: 28, fontSize: 9.5 }}
                    >
                      Spróbuj ponownie
                    </TactileKey>
                  </div>
                </div>
              ) : liveBroadcastMode ? (
                <>
                  <div
                    style={{
                      display: "flex",
                      alignItems: "center",
                      gap: 6,
                    }}
                  >
                    <span className="hw-lcd-dim" style={{ fontSize: 9 }}>
                      MIC
                    </span>
                    <MicLevelMeter
                      level={voiceRecorder.micLevel}
                      paused={false}
                      hasAudio={voiceRecorder.hasAudioTrack}
                      orientation="horizontal"
                      segments={18}
                    />
                  </div>
                  <div
                    style={{
                      fontSize: 9.5,
                      color: "#ff9c95",
                      textAlign: "center",
                    }}
                  >
                    {voiceRecorder.status === "requesting"
                      ? "Uruchamianie transmisji NA ŻYWO..."
                      : "Nadajesz głosówkę NA ŻYWO (bez odsłuchu)"}
                  </div>
                  <TactileKey
                    type="button"
                    className="hw-key--danger"
                    disabled={voiceRecorder.status !== "recording"}
                    onClick={() => void voiceRecorder.stop()}
                    style={{
                      width: "100%",
                      minHeight: 30,
                      fontSize: 10,
                      whiteSpace: "nowrap",
                    }}
                  >
                    {voiceRecorder.status === "requesting"
                      ? "● Łączenie..."
                      : "■ Zakończ LIVE"}
                  </TactileKey>
                </>
              ) : voiceRecorder.status === "ready" ||
                voiceRecorder.status === "requesting" ? (
                <>
                  <div
                    style={{
                      display: "flex",
                      alignItems: "center",
                      gap: 6,
                    }}
                  >
                    <span className="hw-lcd-dim" style={{ fontSize: 9 }}>
                      MIC
                    </span>
                    <MicLevelMeter
                      level={voiceRecorder.micLevel}
                      paused={false}
                      hasAudio={voiceRecorder.hasAudioTrack}
                      orientation="horizontal"
                      segments={18}
                    />
                  </div>

                  <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                    <TactileKey
                      type="button"
                      onClick={() => voiceRecorder.cancel()}
                      style={{
                        minHeight: 30,
                        padding: "2px 10px",
                        fontSize: 9.5,
                        whiteSpace: "nowrap",
                        flexShrink: 0,
                      }}
                    >
                      Anuluj
                    </TactileKey>
                    <TactileKey
                      type="button"
                      className="hw-key--amber"
                      disabled={voiceRecorder.status !== "ready"}
                      onClick={() => voiceRecorder.startRecording()}
                      style={{
                        flex: 1,
                        minHeight: 30,
                        fontSize: 10,
                        whiteSpace: "nowrap",
                      }}
                    >
                      ● Nagraj
                    </TactileKey>
                  </div>
                </>
              ) : (
                <>
                  <div
                    style={{
                      display: "flex",
                      alignItems: "center",
                      gap: 6,
                    }}
                  >
                    <span className="hw-lcd-dim" style={{ fontSize: 9 }}>
                      MIC
                    </span>
                    <MicLevelMeter
                      level={voiceRecorder.micLevel}
                      paused={voiceRecorder.status === "paused"}
                      hasAudio={voiceRecorder.hasAudioTrack}
                      orientation="horizontal"
                      segments={18}
                    />
                  </div>

                  <div
                    style={{
                      display: "grid",
                      gridTemplateColumns: "1fr 1fr",
                      gap: 6,
                    }}
                  >
                    <TactileKey
                      type="button"
                      onClick={
                        voiceRecorder.status === "paused"
                          ? voiceRecorder.resume
                          : voiceRecorder.pause
                      }
                      style={{ minHeight: 30, fontSize: 9.5 }}
                    >
                      {voiceRecorder.status === "paused"
                        ? "▶ Wznów"
                        : "❚❚ Pauza"}
                    </TactileKey>
                    <TactileKey
                      type="button"
                      disabled={voiceRecorder.elapsedSec < 0.4}
                      onClick={handleStopVoiceToPreview}
                      style={{ minHeight: 30, fontSize: 9.5 }}
                    >
                      ■ Edytuj
                    </TactileKey>
                  </div>

                  <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                    <TactileKey
                      type="button"
                      onClick={() => voiceRecorder.cancel()}
                      style={{
                        minHeight: 30,
                        padding: "2px 10px",
                        fontSize: 9.5,
                        whiteSpace: "nowrap",
                        flexShrink: 0,
                      }}
                    >
                      Anuluj
                    </TactileKey>
                    <TactileKey
                      type="button"
                      className="hw-key--amber"
                      disabled={
                        !activeRoom ||
                        voiceSubmitting ||
                        voiceRecorder.elapsedSec < 0.4
                      }
                      onClick={handleStopAndSendVoiceNow}
                      style={{
                        flex: 1,
                        minHeight: 30,
                        fontSize: 10,
                        whiteSpace: "nowrap",
                      }}
                    >
                      {voiceSubmitting ? "Wysyłanie..." : "Wyślij głosówkę"}
                    </TactileKey>
                  </div>
                </>
              )}
            </div>
          ) : stagedVoiceClip ? (
            /* MSG Bottom Screen: Tactical Audio Preview & Trim Panel (from MED redirect or Mic Recording) */
            <div
              style={{
                flex: 1,
                minHeight: 0,
                display: "flex",
                flexDirection: "column",
                gap: 5,
                overflow: "hidden",
              }}
            >
              <audio
                ref={voiceAudioRef}
                src={stagedVoiceClip.objectUrl}
                preload="metadata"
                onLoadedMetadata={(e) => {
                  const dur = e.currentTarget.duration;
                  if (Number.isFinite(dur) && dur > 0) {
                    const roundedDur = roundTenth(dur);
                    setStagedVoiceClip((prev) => {
                      if (!prev) {
                        return prev;
                      }
                      return {
                        ...prev,
                        durationSec: roundedDur,
                        startSec: 0,
                        endSec: roundTenth(Math.min(roundedDur, roomMaxVoiceSec)),
                      };
                    });
                  }
                }}
                onPlay={() => {
                  void soundEffects.playVoiceStart();
                  setVoicePreviewPlaying(true);
                }}
                onPause={() => setVoicePreviewPlaying(false)}
                onEnded={() => {
                  void soundEffects.playVoiceEnd();
                  setVoicePreviewPlaying(false);
                }}
                onTimeUpdate={(e) => {
                  const t = e.currentTarget.currentTime;
                  setVoicePreviewCurrentSec(t);
                  if (t >= stagedVoiceClip.endSec) {
                    e.currentTarget.pause();
                    e.currentTarget.currentTime = stagedVoiceClip.startSec;
                  }
                }}
              />

              {/* Header */}
              <div
                style={{
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "space-between",
                  gap: 6,
                  fontSize: 9.5,
                  letterSpacing: "0.06em",
                  textTransform: "uppercase",
                  borderBottom: "1px solid rgba(245, 166, 35, 0.18)",
                  paddingBottom: 3,
                  flexShrink: 0,
                }}
              >
                <span style={{ color: "#ffd27d", fontWeight: 700, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                  {stagedVoiceClip.redirectedFromMed
                    ? "AUDIO · PRZENIESIONO Z MED"
                    : stagedVoiceClip.source === "recording"
                      ? "GŁOSÓWKA · PODGLĄD"
                      : `AUDIO · ${stagedVoiceClip.file.name}`}
                </span>
                <span
                  className="hw-lcd-dim"
                  style={{ whiteSpace: "nowrap", fontVariantNumeric: "tabular-nums" }}
                >
                  {roundTenth(
                    Math.max(0, stagedVoiceClip.endSec - stagedVoiceClip.startSec),
                  )}
                  s / {roomMaxVoiceSec}s
                </span>
              </div>

              {/* Scrollable preview + trim controls */}
              <div
                className="hw-lcd-scroll"
                style={{
                  flex: 1,
                  minHeight: 0,
                  overflowY: "auto",
                  display: "flex",
                  flexDirection: "column",
                  gap: 5,
                  paddingRight: 2,
                }}
              >
                {/* Play/Pause + mini waveform/progress bar */}
                <div
                  style={{
                    display: "flex",
                    alignItems: "center",
                    gap: 6,
                    padding: "4px 6px",
                    backgroundColor: "rgba(5, 7, 6, 0.78)",
                    border: "1px solid rgba(245, 166, 35, 0.25)",
                    borderRadius: 3,
                  }}
                >
                  <TactileKey
                    type="button"
                    onClick={handleToggleVoicePreviewPlay}
                    aria-label={voicePreviewPlaying ? "Pauza" : "Odtwórz"}
                    style={{
                      minHeight: 24,
                      minWidth: 28,
                      padding: "2px 7px",
                      fontSize: 10,
                      flexShrink: 0,
                    }}
                  >
                    {voicePreviewPlaying ? "❚❚" : "▶"}
                  </TactileKey>

                  <div
                    style={{
                      flex: 1,
                      minWidth: 0,
                      display: "flex",
                      alignItems: "flex-end",
                      gap: 2,
                      height: 20,
                    }}
                  >
                    {(stagedVoiceClip.waveform.length > 0
                      ? sliceWaveformForTrim(
                          stagedVoiceClip.waveform,
                          stagedVoiceClip.durationSec,
                          stagedVoiceClip.startSec,
                          stagedVoiceClip.endSec,
                          24,
                        )
                      : Array.from({ length: 24 }, () => 0.22)
                    ).map((bar, idx, arr) => {
                      const span = Math.max(
                        0.1,
                        stagedVoiceClip.endSec - stagedVoiceClip.startSec,
                      );
                      const progress = Math.max(
                        0,
                        Math.min(
                          1,
                          (voicePreviewCurrentSec - stagedVoiceClip.startSec) / span,
                        ),
                      );
                      const headIdx = Math.min(
                        arr.length - 1,
                        Math.floor(progress * arr.length),
                      );
                      const filled = idx / arr.length <= progress;
                      const isHead = voicePreviewPlaying && idx === headIdx;
                      return (
                        <span
                          key={idx}
                          style={{
                            flex: 1,
                            height: `${Math.max(16, Math.round(bar * (isHead ? 115 : 100)))}%`,
                            borderRadius: 1,
                            backgroundColor: isHead
                              ? "#fff4df"
                              : filled
                                ? "#f5a623"
                                : "rgba(245, 166, 35, 0.26)",
                            boxShadow: isHead
                              ? "0 0 8px rgba(255, 210, 125, 0.9)"
                              : "none",
                            transition: "height 80ms linear, background-color 100ms linear",
                          }}
                        />
                      );
                    })}
                  </div>

                  <span
                    style={{
                      fontSize: 9.5,
                      color: "#ffd27d",
                      fontVariantNumeric: "tabular-nums",
                      whiteSpace: "nowrap",
                    }}
                  >
                    {formatSeconds(voicePreviewCurrentSec)}
                  </span>
                </div>

                {/* Compact Od - Do Trim Controls */}
                <div
                  style={{
                    display: "flex",
                    flexDirection: "column",
                    gap: 3,
                  }}
                >
                  <div
                    style={{
                      display: "flex",
                      alignItems: "center",
                      justifyContent: "space-between",
                      gap: 4,
                      fontSize: 9.5,
                    }}
                  >
                    <div style={{ display: "flex", alignItems: "center", gap: 4 }}>
                      <span className="hw-lcd-dim">Od</span>
                      <input
                        type="number"
                        min={0}
                        max={
                          stagedVoiceClip.durationSec
                            ? Math.max(
                                0,
                                stagedVoiceClip.durationSec - MIN_VOICE_DURATION_SEC,
                              )
                            : undefined
                        }
                        step={0.5}
                        value={stagedVoiceClip.startSec}
                        onChange={(e) =>
                          updateVoiceTrimStart(Number(e.target.value) || 0)
                        }
                        className="hw-lcd-input"
                        style={{ width: 50, height: 22, padding: "0 4px" }}
                      />
                      <span className="hw-lcd-dim">– Do</span>
                      <input
                        type="number"
                        min={MIN_VOICE_DURATION_SEC}
                        max={stagedVoiceClip.durationSec ?? undefined}
                        step={0.5}
                        value={stagedVoiceClip.endSec}
                        onChange={(e) =>
                          updateVoiceTrimEnd(
                            Number(e.target.value) || MIN_VOICE_DURATION_SEC,
                          )
                        }
                        className="hw-lcd-input"
                        style={{ width: 50, height: 22, padding: "0 4px" }}
                      />
                    </div>
                    <span
                      className="hw-lcd-dim"
                      style={{
                        overflow: "hidden",
                        textOverflow: "ellipsis",
                        whiteSpace: "nowrap",
                        maxWidth: 110,
                      }}
                      title={stagedVoiceClip.file.name}
                    >
                      {stagedVoiceClip.title}
                    </span>
                  </div>

                  {stagedVoiceClip.durationSec !== null &&
                    stagedVoiceClip.durationSec > MIN_VOICE_DURATION_SEC && (
                      <div
                        style={{
                          display: "grid",
                          gridTemplateColumns: "1fr 1fr",
                          gap: 8,
                        }}
                      >
                        <input
                          type="range"
                          aria-label="Początek przycięcia głosówki"
                          min={0}
                          max={Math.max(
                            0,
                            stagedVoiceClip.durationSec - MIN_VOICE_DURATION_SEC,
                          )}
                          step={0.1}
                          value={stagedVoiceClip.startSec}
                          onChange={(e) =>
                            updateVoiceTrimStart(Number(e.target.value))
                          }
                          className="hw-fader-input"
                        />
                        <input
                          type="range"
                          aria-label="Koniec przycięcia głosówki"
                          min={MIN_VOICE_DURATION_SEC}
                          max={stagedVoiceClip.durationSec}
                          step={0.1}
                          value={stagedVoiceClip.endSec}
                          onChange={(e) =>
                            updateVoiceTrimEnd(Number(e.target.value))
                          }
                          className="hw-fader-input"
                        />
                      </div>
                    )}
                </div>

                {/* Optional caption input */}
                <input
                  type="text"
                  maxLength={CHAT_MESSAGE_MAX_LENGTH}
                  value={stagedVoiceClip.caption}
                  onChange={(e) => {
                    const val = e.target.value;
                    setStagedVoiceClip((prev) =>
                      prev ? { ...prev, caption: val } : prev,
                    );
                  }}
                  placeholder="Opcjonalny podpis do głosówki..."
                  className="hw-lcd-input"
                  style={{ width: "100%", height: 24, fontSize: 10 }}
                />
              </div>

              {/* Bottom Action Bar: Anuluj + (Ponów) + Wyślij */}
              <div
                style={{
                  display: "flex",
                  alignItems: "center",
                  gap: 6,
                  flexShrink: 0,
                }}
              >
                <TactileKey
                  type="button"
                  disabled={voiceSubmitting}
                  onClick={handleCancelStagedVoice}
                  style={{
                    minHeight: 30,
                    padding: "2px 10px",
                    fontSize: 9.5,
                    whiteSpace: "nowrap",
                    flexShrink: 0,
                  }}
                >
                  Anuluj
                </TactileKey>

                {stagedVoiceClip.source === "recording" && (
                  <TactileKey
                    type="button"
                    disabled={voiceSubmitting}
                    onClick={handleStartVoiceRecording}
                    title="Nagraj głosówkę ponownie"
                    style={{
                      minHeight: 30,
                      padding: "2px 8px",
                      fontSize: 9.5,
                      whiteSpace: "nowrap",
                      flexShrink: 0,
                    }}
                  >
                    ● Ponów
                  </TactileKey>
                )}

                <TactileKey
                  type="button"
                  className="hw-key--amber"
                  disabled={!activeRoom || voiceSubmitting}
                  onClick={() => void handleConfirmStagedVoiceSend()}
                  style={{
                    flex: 1,
                    minHeight: 30,
                    fontSize: 10,
                    whiteSpace: "nowrap",
                  }}
                >
                  {voiceSubmitting ? "Wysyłanie..." : "Wyślij"}
                </TactileKey>
              </div>
            </div>
          ) : (
            /* MSG Bottom Screen: isolated composer keeps typing cheap */
            <ChatComposer
              activeRoom={activeRoom}
              wsStatus={wsStatus}
              liveBroadcastMode={liveBroadcastMode}
              voiceSubmitting={voiceSubmitting}
              roomMaxVoiceSec={roomMaxVoiceSec}
              onSendChatMessage={onSendChatMessage}
              onStartVoiceRecording={handleStartVoiceRecording}
              onToggleLiveMode={handleToggleLiveMode}
            />
          )}
        </div>
      </LcdBay>
      </div>

      {/* Row 2 — Centered Narrow Hardware Mode Toggle Key with External Chassis LEDs */}
      <div className="hw-mode-row">
        <div
          className={`hw-mode-indicator${
            !channelsModeOpen && activeTab === "media"
              ? " hw-mode-indicator--active"
              : ""
          }`}
        >
          <span>{isRadioMapActive ? "RAD" : "MED"}</span>
          <LedPip
            state={
              !channelsModeOpen && activeTab === "media"
                ? isRadioMapActive
                  ? "green"
                  : "amber"
                : "off"
            }
          />
        </div>

        <div className="hw-deck-well hw-deck-well--mode">
          <TactileKey
            type="button"
            className="hw-vfo-key"
            onClick={() => {
              if (channelsModeOpen) {
                onCloseChannelsMode();
                return;
              }
              if (stagedClip) {
                handleCancelStaged();
              }
              if (isVideoRecordingActive) {
                videoRecorder.cancel();
              }
              if (isVoiceRecordingActive) {
                voiceRecorder.cancel();
              }
              onChangeTab(activeTab === "media" ? "chat" : "media");
            }}
            aria-label={
              channelsModeOpen
                ? "Wróć do poprzedniego widoku"
                : isRadioMapActive
                  ? "Przełącz widok Radio / Czat"
                  : "Przełącz widok Media / Czat"
            }
            title={
              channelsModeOpen
                ? activeTab === "media"
                  ? isRadioMapActive
                    ? "Wróć do widoku Radio (RAD)"
                    : "Wróć do widoku Media (MED)"
                  : "Wróć do widoku Czatu (MSG)"
                : isRadioMapActive
                  ? "Przełącz między Radiem (RAD) i Czatem (MSG)"
                  : "Przełącz między Media (MED) i Czatem (MSG)"
            }
          >
            <span>
              {isRadioMapActive
                ? "RAD"
                : queue.length > 0
                  ? `MED·${queue.length}`
                  : "MED"}
            </span>
            <span style={{ color: "#525a63", fontWeight: 400 }}>/</span>
            <span>MSG</span>
          </TactileKey>
        </div>

        <div
          className={`hw-mode-indicator${
            !channelsModeOpen && activeTab === "chat"
              ? " hw-mode-indicator--active"
              : ""
          }${
            hasUnreadChat && (channelsModeOpen || activeTab !== "chat")
              ? " hw-unread-tab"
              : ""
          }`}
        >
          <LedPip
            state={
              (!channelsModeOpen && activeTab === "chat") || hasUnreadChat
                ? "amber"
                : "off"
            }
          />
          <span>MSG</span>
        </div>

      </div>
    </div>
  );
}

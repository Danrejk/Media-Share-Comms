import { memo, useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { ChatMessage, RoomSummary } from "@media-share/shared";
import {
  loadAudioSettings,
  loadAuthToken,
  loadServerUrl,
} from "../../services/storage";
import type { WsConnectionStatus } from "../../services/wsClient";
import { resolveAuthenticatedMediaUrl } from "../../utils/mediaLimits";
import { soundEffects } from "../../services/soundEffects";
import { AvatarImage } from "../AvatarImage";

export interface CommsTerminalProps {
  messages: ChatMessage[];
  activeRoom?: RoomSummary | null;
  wsStatus?: WsConnectionStatus;
  onSendMessage?: (text: string) => boolean;
}

function formatChatTime(createdAt: string): string {
  const date = new Date(createdAt);
  const hh = String(date.getHours()).padStart(2, "0");
  const mm = String(date.getMinutes()).padStart(2, "0");
  return `${hh}:${mm}`;
}

function formatVoiceDuration(durationMs: number): string {
  const totalSec = Math.max(0, Math.round(durationMs / 1000));
  const min = Math.floor(totalSec / 60);
  const sec = totalSec % 60;
  return `${String(min).padStart(2, "0")}:${String(sec).padStart(2, "0")}`;
}

function resolveVoiceUrl(rawMediaUrl: string): string {
  if (/^https?:\/\//i.test(rawMediaUrl.trim())) {
    return rawMediaUrl.trim();
  }
  return resolveAuthenticatedMediaUrl(
    loadServerUrl(),
    rawMediaUrl,
    loadAuthToken() ?? "",
  );
}

function releaseAudio(el: HTMLAudioElement | null): void {
  if (!el) {
    return;
  }
  el.pause();
  el.ontimeupdate = null;
  el.onended = null;
  el.onerror = null;
  el.removeAttribute("src");
  el.load();
}

export const CommsTerminal = memo(function CommsTerminal({
  messages,
  activeRoom,
}: CommsTerminalProps) {
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const contentRef = useRef<HTMLDivElement | null>(null);
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const [playingId, setPlayingId] = useState<string | null>(null);
  const [progressRatio, setProgressRatio] = useState(0);

  const lastMessageId =
    messages.length > 0 ? messages[messages.length - 1]?.id ?? null : null;

  const scrollToBottom = useCallback(() => {
    const container = scrollRef.current;
    if (!container) {
      return;
    }
    container.scrollTop = container.scrollHeight;
  }, []);

  // Depend on the last message id as well as length: once the room history hits
  // CHAT_ROOM_HISTORY_LIMIT, a new message shifts the array but keeps the same
  // length. Scroll after layout and again on the next frames because WebKitGTK
  // may relayout new messages/avatars asynchronously.
  useLayoutEffect(() => {
    scrollToBottom();
    let secondRaf = 0;
    const firstRaf = window.requestAnimationFrame(() => {
      scrollToBottom();
      secondRaf = window.requestAnimationFrame(scrollToBottom);
    });
    return () => {
      window.cancelAnimationFrame(firstRaf);
      if (secondRaf !== 0) {
        window.cancelAnimationFrame(secondRaf);
      }
    };
  }, [lastMessageId, messages.length, activeRoom?.id, scrollToBottom]);

  // Catch late layout growth (loaded avatars, wrapped text) while new content
  // is appended so the newest message stays visible at the bottom.
  useEffect(() => {
    const content = contentRef.current;
    if (!content || typeof ResizeObserver === "undefined") {
      return;
    }
    const observer = new ResizeObserver(() => {
      scrollToBottom();
    });
    observer.observe(content);
    return () => observer.disconnect();
  }, [scrollToBottom]);

  useEffect(() => {
    return () => {
      releaseAudio(audioRef.current);
      audioRef.current = null;
    };
  }, []);

  const handleToggleVoicePlay = (msg: ChatMessage) => {
    if (!msg.audio) {
      return;
    }

    if (playingId === msg.id && audioRef.current) {
      releaseAudio(audioRef.current);
      audioRef.current = null;
      void soundEffects.playVoiceEnd();
      setPlayingId(null);
      setProgressRatio(0);
      return;
    }

    if (audioRef.current) {
      releaseAudio(audioRef.current);
      audioRef.current = null;
    }

    const audio = new Audio(resolveVoiceUrl(msg.audio.mediaUrl));
    const settings = loadAudioSettings();
    audio.muted = settings.muted;
    audio.volume = Math.max(0, Math.min(1, settings.volume));
    audioRef.current = audio;
    setPlayingId(msg.id);
    setProgressRatio(0);

    audio.ontimeupdate = () => {
      if (Number.isFinite(audio.duration) && audio.duration > 0) {
        setProgressRatio(
          Math.max(0, Math.min(1, audio.currentTime / audio.duration)),
        );
      }
    };
    audio.onended = () => {
      releaseAudio(audio);
      if (audioRef.current === audio) {
        audioRef.current = null;
      }
      void soundEffects.playVoiceEnd();
      setPlayingId((curr) => (curr === msg.id ? null : curr));
      setProgressRatio(0);
    };
    audio.onerror = () => {
      releaseAudio(audio);
      if (audioRef.current === audio) {
        audioRef.current = null;
      }
      void soundEffects.playVoiceEnd();
      setPlayingId((curr) => (curr === msg.id ? null : curr));
      setProgressRatio(0);
    };

    void soundEffects.playVoiceStart();
    void audio.play().catch(() => {
      releaseAudio(audio);
      if (audioRef.current === audio) {
        audioRef.current = null;
      }
      setPlayingId((curr) => (curr === msg.id ? null : curr));
      setProgressRatio(0);
    });
  };

  return (
    <div
      style={{
        flex: 1,
        minHeight: 0,
        display: "flex",
        flexDirection: "column",
        overflow: "hidden",
      }}
    >
      {/* Full-Height Borderless Monospace Message Log */}
      <div
        ref={scrollRef}
        className="hw-lcd-scroll"
        style={{
          flex: 1,
          minHeight: 0,
          overflowY: "auto",
          fontSize: 11,
          lineHeight: 1.35,
          paddingRight: 2,
        }}
      >
        <div
          ref={contentRef}
          style={{
            display: "flex",
            flexDirection: "column",
            gap: 5,
            minHeight: "min-content",
            flexShrink: 0,
          }}
        >
        {messages.length === 0 ? (
          <span className="hw-lcd-dim">Brak wiadomości na kanale.</span>
        ) : (
          messages.map((msg) => {
            if (msg.audio) {
              const isPlaying = playingId === msg.id;
              const isLiveVoice = msg.audio.title === "Głosówka na żywo";
              const label =
                msg.text.trim().length > 0
                  ? msg.text.trim()
                  : msg.audio.title && msg.audio.title.trim().length > 0
                    ? msg.audio.title.trim()
                    : "Głosówka";
              return (
                <div
                  key={msg.id}
                  className="hw-cv-row"
                  style={{
                    display: "flex",
                    flexDirection: "column",
                    gap: 3,
                    flexShrink: 0,
                    padding: "4px 6px",
                    backgroundColor: isLiveVoice
                      ? isPlaying
                        ? "rgba(229, 82, 72, 0.16)"
                        : "rgba(229, 82, 72, 0.08)"
                      : isPlaying
                        ? "rgba(245, 166, 35, 0.14)"
                        : "rgba(245, 166, 35, 0.06)",
                    borderLeft: isLiveVoice
                      ? "2px solid #e55248"
                      : "2px solid #f5a623",
                    borderRadius: 2,
                  }}
                >
                  <div
                    style={{
                      display: "flex",
                      alignItems: "center",
                      gap: 6,
                      minWidth: 0,
                    }}
                  >
                    <span className="hw-lcd-dim" style={{ flexShrink: 0 }}>
                      {formatChatTime(msg.createdAt)}
                    </span>
                    <AvatarImage
                      src={msg.sender.avatarClosedUrl}
                      phase="closed"
                      alt={msg.sender.username}
                      title={msg.sender.username}
                      size={14}
                    />
                    <span style={{ fontWeight: 700, flexShrink: 0 }}>
                      {msg.sender.username}:
                    </span>
                    <button
                      type="button"
                      onClick={() => handleToggleVoicePlay(msg)}
                      aria-label={isPlaying ? "Zatrzymaj głosówkę" : "Odtwórz głosówkę"}
                      style={{
                        display: "inline-flex",
                        alignItems: "center",
                        justifyContent: "center",
                        minWidth: 74,
                        gap: 4,
                        background: isLiveVoice
                          ? "rgba(229, 82, 72, 0.22)"
                          : "rgba(245, 166, 35, 0.2)",
                        border: isLiveVoice
                          ? "1px solid rgba(229, 82, 72, 0.55)"
                          : "1px solid rgba(245, 166, 35, 0.45)",
                        borderRadius: 2,
                        color: isLiveVoice ? "#ff9b93" : "#ffd27d",
                        fontFamily: "var(--hw-font-mono)",
                        fontSize: 9.5,
                        fontWeight: 700,
                        padding: "1px 6px",
                        cursor: "pointer",
                        flexShrink: 0,
                      }}
                    >
                      <span>{isPlaying ? "❚❚" : "▶"}</span>
                      <span>
                        {msg.audio.source === "file" ||
                        (msg.audio.source === undefined &&
                          Boolean(
                            msg.audio.title &&
                              msg.audio.title.trim().length > 0 &&
                              msg.audio.title.trim().toLowerCase() !== "głosówka" &&
                              msg.audio.title.trim().toLowerCase() !== "głosówka na żywo",
                          ))
                          ? "FILE"
                          : "VOX"}{" "}
                        {formatVoiceDuration(msg.audio.durationMs)}
                      </span>
                    </button>
                    <span
                      className="hw-lcd-dim"
                      style={{
                        overflow: "hidden",
                        textOverflow: "ellipsis",
                        whiteSpace: "nowrap",
                        fontSize: 10,
                      }}
                      title={label}
                    >
                      {label}
                    </span>
                  </div>
                  {isPlaying && (
                    <div
                      style={{
                        height: 2,
                        width: "100%",
                        backgroundColor: isLiveVoice
                          ? "rgba(229, 82, 72, 0.2)"
                          : "rgba(245, 166, 35, 0.18)",
                        overflow: "hidden",
                      }}
                    >
                      <div
                        style={{
                          height: "100%",
                          width: `${Math.round(progressRatio * 100)}%`,
                          backgroundColor: isLiveVoice ? "#e55248" : "#f5a623",
                          transition: "width 120ms linear",
                        }}
                      />
                    </div>
                  )}
                </div>
              );
            }

            const liveVoiceMatch = !msg.audio
              ? msg.text.match(/^● Głosówka na żywo \((\d{2}:\d{2})\)$/)
              : null;
            if (liveVoiceMatch) {
              const durationLabel = liveVoiceMatch[1] ?? "00:00";
              return (
                <div
                  key={msg.id}
                  className="hw-cv-row"
                  style={{
                    display: "flex",
                    flexDirection: "column",
                    gap: 3,
                    flexShrink: 0,
                    padding: "4px 6px",
                    backgroundColor: "rgba(229, 82, 72, 0.08)",
                    borderLeft: "2px solid #e55248",
                    borderRadius: 2,
                  }}
                >
                  <div
                    style={{
                      display: "flex",
                      alignItems: "center",
                      gap: 6,
                      minWidth: 0,
                    }}
                  >
                    <span className="hw-lcd-dim" style={{ flexShrink: 0 }}>
                      {formatChatTime(msg.createdAt)}
                    </span>
                    <AvatarImage
                      src={msg.sender.avatarClosedUrl}
                      phase="closed"
                      alt={msg.sender.username}
                      title={msg.sender.username}
                      size={14}
                    />
                    <span style={{ fontWeight: 700, flexShrink: 0 }}>
                      {msg.sender.username}:
                    </span>
                    <span
                      style={{
                        display: "inline-flex",
                        alignItems: "center",
                        justifyContent: "center",
                        minWidth: 74,
                        gap: 4,
                        background: "rgba(229, 82, 72, 0.2)",
                        border: "1px solid rgba(229, 82, 72, 0.55)",
                        borderRadius: 2,
                        color: "#ff9b93",
                        fontFamily: "var(--hw-font-mono)",
                        fontSize: 9.5,
                        fontWeight: 700,
                        padding: "1px 6px",
                        flexShrink: 0,
                      }}
                    >
                      <span>●</span>
                      <span>VOX {durationLabel}</span>
                    </span>
                    <span
                      className="hw-lcd-dim"
                      style={{
                        overflow: "hidden",
                        textOverflow: "ellipsis",
                        whiteSpace: "nowrap",
                        fontSize: 10,
                      }}
                      title="Głosówka na żywo"
                    >
                      Głosówka na żywo
                    </span>
                  </div>
                </div>
              );
            }

            return (
              <div
                key={msg.id}
                className="hw-cv-row"
                style={{ wordBreak: "break-word", flexShrink: 0 }}
              >
                <span className="hw-lcd-dim">{formatChatTime(msg.createdAt)} </span>
                <AvatarImage
                  src={msg.sender.avatarClosedUrl}
                  phase="closed"
                  alt={msg.sender.username}
                  title={msg.sender.username}
                  size={14}
                  style={{
                    display: "inline-block",
                    verticalAlign: "-2px",
                    marginRight: 4,
                  }}
                />
                <span style={{ fontWeight: 700 }}>{msg.sender.username}: </span>
                <span>{msg.text}</span>
              </div>
            );
          })
        )}
        </div>
      </div>
    </div>
  );
});

import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type CSSProperties,
  type PointerEvent as ReactPointerEvent,
} from "react";
import { createPortal } from "react-dom";
import { isRadioMapRoom, ROOM_INVITE_TTL_MS } from "@media-share/shared";
import type { WsServerRoomInvite } from "@media-share/shared";
import { nativeBridge } from "../services/nativeBridge";
import { soundEffects } from "../services/soundEffects";
import { loadAuthToken, loadServerUrl } from "../services/storage";
import { resolveAuthenticatedMediaUrl } from "../utils/mediaLimits";
import { AvatarImage } from "./AvatarImage";
import {
  CheckJoinIcon,
  ClockIcon,
  CloseRejectIcon,
  InviteChannelIcon,
  LockIcon,
  MicIcon,
  MusicNoteIcon,
  QueueFifoIcon,
  UsersOnlineIcon,
} from "./hardware/RadioIcons";
import "../styles/hud-overlays.css";

export type ChannelInvitePayload = WsServerRoomInvite;

const INVITE_EXIT_MS = 280;
const MAX_VISIBLE_INVITES = 3;

function formatInviteTime(epochMs: number): string {
  const date = new Date(epochMs);
  if (Number.isNaN(date.getTime())) {
    return "";
  }
  const hh = String(date.getHours()).padStart(2, "0");
  const mm = String(date.getMinutes()).padStart(2, "0");
  return `${hh}:${mm}`;
}

function resolveAvatarUrl(raw: string | null | undefined): string | null {
  if (!raw) return null;
  if (/^https?:\/\//i.test(raw.trim())) {
    return raw.trim();
  }
  return resolveAuthenticatedMediaUrl(
    loadServerUrl(),
    raw,
    loadAuthToken() ?? "",
  );
}

interface InviteCardProps {
  invite: ChannelInvitePayload;
  receivedAtMs: number;
  dismissing: boolean;
  standalone?: boolean;
  onAccept: (invite: ChannelInvitePayload) => void;
  onDecline: (invite: ChannelInvitePayload) => void;
}

function ChannelInviteHologramCard({
  invite,
  receivedAtMs,
  dismissing,
  standalone = false,
  onAccept,
  onDecline,
}: InviteCardProps) {
  const ttlMs = invite.ttlMs > 0 ? invite.ttlMs : ROOM_INVITE_TTL_MS;
  const [remainingSec, setRemainingSec] = useState(() =>
    Math.max(0, Math.ceil((receivedAtMs + ttlMs - Date.now()) / 1000)),
  );
  const [dragOffset, setDragOffset] = useState<{ x: number; y: number }>({
    x: 0,
    y: 0,
  });
  const draggingRef = useRef(false);
  const dragRafRef = useRef<number | null>(null);
  const pointerStartRef = useRef<{ x: number; y: number; ox: number; oy: number }>({
    x: 0,
    y: 0,
    ox: 0,
    oy: 0,
  });

  useEffect(() => {
    const tick = () => {
      const left = Math.max(0, Math.ceil((receivedAtMs + ttlMs - Date.now()) / 1000));
      setRemainingSec(left);
    };
    tick();
    const timer = window.setInterval(tick, 500);
    return () => window.clearInterval(timer);
  }, [receivedAtMs, ttlMs]);

  useEffect(() => {
    return () => {
      if (dragRafRef.current !== null) {
        window.cancelAnimationFrame(dragRafRef.current);
      }
    };
  }, []);

  const handleDragPointerDown = useCallback(
    (e: ReactPointerEvent<HTMLElement>) => {
      if (e.button !== 0) return;
      const target = e.target as HTMLElement | null;
      if (target?.closest("button")) {
        return;
      }
      e.currentTarget.setPointerCapture(e.pointerId);
      draggingRef.current = true;
      if (standalone) {
        void nativeBridge.startChannelInviteOverlayDrag();
      } else {
        pointerStartRef.current = {
          x: e.clientX,
          y: e.clientY,
          ox: dragOffset.x,
          oy: dragOffset.y,
        };
      }
    },
    [dragOffset.x, dragOffset.y, standalone],
  );

  const handleDragPointerMove = useCallback(
    (e: ReactPointerEvent<HTMLElement>) => {
      if (!draggingRef.current) return;
      if (standalone) {
        if (dragRafRef.current !== null) return;
        dragRafRef.current = window.requestAnimationFrame(() => {
          dragRafRef.current = null;
          if (draggingRef.current) {
            void nativeBridge.updateChannelInviteOverlayDrag();
          }
        });
      } else {
        const dx = e.clientX - pointerStartRef.current.x;
        const dy = e.clientY - pointerStartRef.current.y;
        setDragOffset({
          x: pointerStartRef.current.ox + dx,
          y: pointerStartRef.current.oy + dy,
        });
      }
    },
    [standalone],
  );

  const handleDragPointerUp = useCallback(
    (e: ReactPointerEvent<HTMLElement>) => {
      if (!draggingRef.current) return;
      draggingRef.current = false;
      if (dragRafRef.current !== null) {
        window.cancelAnimationFrame(dragRafRef.current);
        dragRafRef.current = null;
      }
      try {
        if (e.currentTarget.hasPointerCapture(e.pointerId)) {
          e.currentTarget.releasePointerCapture(e.pointerId);
        }
      } catch {
        // Ignore stale pointer capture release errors.
      }
      if (standalone) {
        void nativeBridge.endChannelInviteOverlayDrag();
      }
    },
    [standalone],
  );

  const { targetRoom } = invite;
  const isRadio = targetRoom.kind === "radio";
  const isRadioMap = isRadioMapRoom(targetRoom);
  const timeStr = formatInviteTime(invite.serverTimeMs);
  const avatarUrl = resolveAvatarUrl(invite.from.avatarClosedUrl);
  const stationName = isRadio ? targetRoom.radioStation?.name?.trim() ?? "" : "";
  const nowPlaying = isRadio ? invite.radioNowPlaying?.trim() ?? "" : "";

  const wrapStyle: CSSProperties = {
    ["--hud-ttl-ms" as string]: `${ttlMs}ms`,
    ...(!standalone && (dragOffset.x !== 0 || dragOffset.y !== 0)
      ? { transform: `translate3d(${dragOffset.x}px, ${dragOffset.y}px, 0)` }
      : {}),
  };

  return (
    <div
      className={`hud-invite-exit-wrap${isRadio ? " is-radio" : ""}${
        dismissing ? " is-dismissing" : ""
      }`}
      style={wrapStyle}
      role="dialog"
      aria-label={`Zaproszenie na kanał ${targetRoom.name}`}
    >
      <span className="hud-packet-signal-bar" aria-hidden="true" />
      <div className="hud-chat-card-enter">
        <article className="hud-packet-shell hud-invite-shell">
          <div className="hud-packet-inner hud-invite-inner">
            {/* Draggable header matching chat packet HUD */}
            <div
              className="hud-packet-header-wrap hud-invite-dragbar"
              onPointerDown={handleDragPointerDown}
              onPointerMove={handleDragPointerMove}
              onPointerUp={handleDragPointerUp}
              onPointerCancel={handleDragPointerUp}
              title="Przeciągnij, aby przesunąć zaproszenie"
            >
              <header className="hud-packet-header">
                <span className="hud-rx-tag">{isRadio ? "RX·RAD" : "RX·INV"}</span>
                {timeStr && <span className="hud-packet-time">// {timeStr}</span>}
                <span className="hud-packet-sender">{invite.from.username}</span>
                <span className="hud-invite-countdown">{remainingSec}s</span>
              </header>
            </div>

            {/* Body */}
            <div className="hud-packet-body-wrap hud-invite-body">
              <div className="hud-invite-top-row">
                {avatarUrl && (
                  <div className="hud-invite-avatar-box">
                    <AvatarImage
                      src={avatarUrl}
                      alt={invite.from.username}
                      size={44}
                    />
                  </div>
                )}

                <div className="hud-invite-headline-col">
                  <div className="hud-invite-subtitle">
                    <strong>{invite.from.username}</strong> zaprosił(a) Cię na kanał
                  </div>
                  <div className="hud-invite-channel-row">
                    <span className="hud-invite-channel-icon">
                      {isRadio ? (
                        <MusicNoteIcon size={14} />
                      ) : (
                        <InviteChannelIcon size={14} />
                      )}
                    </span>
                    <span className="hud-invite-channel-name">
                      {targetRoom.name}
                    </span>
                    {targetRoom.hasPassword && (
                      <span
                        className="hud-invite-badge hud-invite-badge--amber"
                        title="Kanał chroniony hasłem"
                      >
                        <LockIcon size={10} />
                      </span>
                    )}
                    {isRadioMap ? (
                      <span className="hud-invite-badge hud-invite-badge--cyan">
                        RADIO MAPA
                      </span>
                    ) : isRadio ? (
                      <span className="hud-invite-badge hud-invite-badge--green">
                        RADIO
                      </span>
                    ) : targetRoom.fifoQueue ? (
                      <span className="hud-invite-badge hud-invite-badge--amber">
                        FIFO
                      </span>
                    ) : null}
                  </div>
                </div>
              </div>

              {/* Concise channel details */}
              <div className="hud-invite-meta">
                <span className="hud-invite-meta-chip">
                  <UsersOnlineIcon size={11} />
                  <span>{targetRoom.memberCount} os. online</span>
                </span>

                {isRadio ? (
                  stationName && (
                    <span
                      className="hud-invite-meta-chip hud-invite-meta-chip--green"
                      title={stationName}
                    >
                      <MusicNoteIcon size={11} />
                      <span className="hud-invite-meta-truncate">{stationName}</span>
                    </span>
                  )
                ) : (
                  <>
                    <span className="hud-invite-meta-chip">
                      <ClockIcon size={11} />
                      <span>WID {targetRoom.maxClipSec}s</span>
                    </span>
                    <span className="hud-invite-meta-chip">
                      <MicIcon size={11} />
                      <span>GŁOS {targetRoom.maxVoiceSec}s</span>
                    </span>
                    {targetRoom.fifoQueue && (
                      <span className="hud-invite-meta-chip hud-invite-meta-chip--amber">
                        <QueueFifoIcon size={11} />
                        <span>FIFO</span>
                      </span>
                    )}
                  </>
                )}
              </div>

              {/* Embedded now-playing line with normal radio equalizer animation */}
              {isRadio && nowPlaying && (
                <div className="hud-invite-now-playing" title={nowPlaying}>
                  <span className="hud-invite-now-playing-text">{nowPlaying}</span>
                  <div className="hud-radio-eq" aria-hidden="true">
                    <span />
                    <span />
                    <span />
                    <span />
                  </div>
                </div>
              )}

              {/* Actions */}
              <div className="hud-invite-actions">
                <button
                  type="button"
                  className="hud-invite-btn hud-invite-btn--join"
                  onClick={() => onAccept(invite)}
                >
                  <CheckJoinIcon size={12} />
                  <span>Dołącz</span>
                </button>
                <button
                  type="button"
                  className="hud-invite-btn hud-invite-btn--decline"
                  onClick={() => onDecline(invite)}
                >
                  <CloseRejectIcon size={12} />
                  <span>Odrzuć</span>
                </button>
              </div>
            </div>

            {/* Bottom 60s TTL drain bar */}
            <div className="hud-packet-ttl-slot" aria-hidden="true">
              <div className="hud-packet-ttl-track">
                <div className="hud-packet-ttl-bar" />
              </div>
            </div>
          </div>
        </article>
      </div>
    </div>
  );
}

export interface ActiveChannelInviteEntry {
  invite: ChannelInvitePayload;
  receivedAtMs: number;
  dismissing?: boolean;
}

export interface ChannelInviteOverlayStackProps {
  entries: readonly ActiveChannelInviteEntry[];
  onAccept: (invite: ChannelInvitePayload) => void;
  onDecline: (invite: ChannelInvitePayload) => void;
  standalone?: boolean;
}

export function ChannelInviteOverlayStack({
  entries,
  onAccept,
  onDecline,
  standalone = false,
}: ChannelInviteOverlayStackProps) {
  if (entries.length === 0) {
    return null;
  }

  const content = (
    <aside
      className={`hud-invite-root${standalone ? " standalone" : ""}`}
      aria-live="assertive"
      aria-label="Zaproszenia na kanał"
    >
      <div className="hud-invite-stack">
        {entries.map((entry) => (
          <ChannelInviteHologramCard
            key={entry.invite.inviteId}
            invite={entry.invite}
            receivedAtMs={entry.receivedAtMs}
            dismissing={Boolean(entry.dismissing)}
            standalone={standalone}
            onAccept={onAccept}
            onDecline={onDecline}
          />
        ))}
      </div>
    </aside>
  );

  if (standalone || typeof document === "undefined") {
    return content;
  }
  return createPortal(content, document.body);
}

/**
 * Dedicated transparent centered always-on-top invite hologram overlay window
 * (`?window=invite-overlay`) for Desktop Tauri.
 */
export function ChannelInviteOverlayWindow() {
  const [entries, setEntries] = useState<ActiveChannelInviteEntry[]>([]);
  const timersRef = useRef<Map<string, number>>(new Map());
  const exitTimersRef = useRef<Map<string, number>>(new Map());
  const playedIdsRef = useRef<Set<string>>(new Set());
  const hadContentRef = useRef(false);

  const removeInviteWithAnimation = useCallback((inviteId: string) => {
    const ttlTimer = timersRef.current.get(inviteId);
    if (ttlTimer !== undefined) {
      window.clearTimeout(ttlTimer);
      timersRef.current.delete(inviteId);
    }
    if (exitTimersRef.current.has(inviteId)) {
      return;
    }

    setEntries((prev) =>
      prev.map((e) =>
        e.invite.inviteId === inviteId ? { ...e, dismissing: true } : e,
      ),
    );

    const exitTimer = window.setTimeout(() => {
      exitTimersRef.current.delete(inviteId);
      setEntries((prev) => {
        const next = prev.filter((e) => e.invite.inviteId !== inviteId);
        if (next.length === 0 && hadContentRef.current) {
          hadContentRef.current = false;
          void nativeBridge.hideChannelInviteOverlay();
        }
        return next;
      });
    }, INVITE_EXIT_MS);
    exitTimersRef.current.set(inviteId, exitTimer);
  }, []);

  useEffect(() => {
    let disposed = false;

    const clearAllTimers = () => {
      for (const id of timersRef.current.values()) {
        window.clearTimeout(id);
      }
      for (const id of exitTimersRef.current.values()) {
        window.clearTimeout(id);
      }
      timersRef.current.clear();
      exitTimersRef.current.clear();
    };

    const pushInvite = (invite: ChannelInvitePayload) => {
      if (disposed) return;
      hadContentRef.current = true;
      if (!playedIdsRef.current.has(invite.inviteId)) {
        playedIdsRef.current.add(invite.inviteId);
        soundEffects.playHologramIn();
      }
      const now = Date.now();
      const ttlMs = invite.ttlMs > 0 ? invite.ttlMs : ROOM_INVITE_TTL_MS;

      setEntries((prev) => {
        const filtered = prev.filter((e) => e.invite.inviteId !== invite.inviteId);
        const next = [...filtered, { invite, receivedAtMs: now }];
        return next.slice(-MAX_VISIBLE_INVITES);
      });

      const existingTimer = timersRef.current.get(invite.inviteId);
      if (existingTimer !== undefined) {
        window.clearTimeout(existingTimer);
      }
      const timer = window.setTimeout(() => {
        timersRef.current.delete(invite.inviteId);
        removeInviteWithAnimation(invite.inviteId);
      }, ttlMs);
      timersRef.current.set(invite.inviteId, timer);
    };

    const hydrate = () => {
      void nativeBridge
        .getChannelInviteOverlayItems()
        .then((items) => {
          if (disposed) return;
          for (const item of items) {
            pushInvite(item);
          }
        })
        .catch(() => {});
    };

    hydrate();
    const unsubPush = nativeBridge.onChannelInviteOverlayPush(pushInvite, () => {
      hydrate();
    });
    const unsubClear = nativeBridge.onChannelInviteOverlayClear(() => {
      clearAllTimers();
      hadContentRef.current = false;
      setEntries([]);
    });

    return () => {
      disposed = true;
      clearAllTimers();
      unsubPush();
      unsubClear();
    };
  }, [removeInviteWithAnimation]);

  const handleAccept = useCallback(
    (invite: ChannelInvitePayload) => {
      void nativeBridge.respondChannelInviteOverlay(invite, "join");
      removeInviteWithAnimation(invite.inviteId);
    },
    [removeInviteWithAnimation],
  );

  const handleDecline = useCallback(
    (invite: ChannelInvitePayload) => {
      void nativeBridge.respondChannelInviteOverlay(invite, "decline");
      removeInviteWithAnimation(invite.inviteId);
    },
    [removeInviteWithAnimation],
  );

  return (
    <ChannelInviteOverlayStack
      entries={entries}
      onAccept={handleAccept}
      onDecline={handleDecline}
      standalone
    />
  );
}

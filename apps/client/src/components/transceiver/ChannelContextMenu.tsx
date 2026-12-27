import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { isRadioMapRoom } from "@media-share/shared";
import type { RoomSummary, UserPublic } from "@media-share/shared";
import {
  ClockIcon,
  DeleteChannelIcon,
  EditChannelIcon,
  InviteChannelIcon,
  LockIcon,
  MicIcon,
  MusicWaveIcon,
  QueueFifoIcon,
  RadioSignalIcon,
  UnlockIcon,
  UsersOnlineIcon,
} from "../hardware/RadioIcons";

export interface ChannelContextPermissions {
  canEdit: boolean;
  canDelete: boolean;
  canInvite: boolean;
  inviteDisabledReason: string | null;
}

export function getChannelContextPermissions(
  room: RoomSummary,
  currentUser: Pick<UserPublic, "id" | "role">,
  activeRoom: Pick<RoomSummary, "id"> | null,
): ChannelContextPermissions {
  const isRadioMap = isRadioMapRoom(room);
  const canManage =
    currentUser.role === "admin" ||
    (room.ownerId !== null && room.ownerId === currentUser.id);
  const canEdit = canManage;
  const canDelete = !room.isDefault && !isRadioMap && canManage;

  if (!activeRoom) {
    return {
      canEdit,
      canDelete,
      canInvite: false,
      inviteDisabledReason: "Najpierw dołącz do dowolnego kanału",
    };
  }
  if (activeRoom.id === room.id) {
    return {
      canEdit,
      canDelete,
      canInvite: false,
      inviteDisabledReason: "Jesteś już na tym kanale",
    };
  }

  return {
    canEdit,
    canDelete,
    canInvite: true,
    inviteDisabledReason: null,
  };
}

export interface ChannelDetailRow {
  key: string;
  label: string;
  value: string;
  icon: "users" | "lock" | "unlock" | "clock" | "mic" | "fifo" | "radio" | "music";
  accent?: "cyan" | "amber" | "green";
}

export function buildChannelDetailRows(
  room: RoomSummary,
  radioNowPlaying: string | null,
): ChannelDetailRow[] {
  const isRadio = room.kind === "radio";
  const rows: ChannelDetailRow[] = [
    {
      key: "online",
      label: "Online",
      value: `${room.memberCount} os.`,
      icon: "users",
      accent: room.memberCount > 0 ? (isRadio ? "green" : "amber") : undefined,
    },
    {
      key: "access",
      label: "Dostęp",
      value: room.hasPassword ? "Hasło" : "Otwarty",
      icon: room.hasPassword ? "lock" : "unlock",
    },
  ];

  if (isRadio) {
    if (room.radioStation?.name) {
      const extraParts: string[] = [];
      if (room.radioStation.countryCode) {
        extraParts.push(room.radioStation.countryCode.toUpperCase());
      }
      if (room.radioStation.bitrate && room.radioStation.bitrate > 0) {
        extraParts.push(`${room.radioStation.bitrate} kbps`);
      }
      const stationValue =
        extraParts.length > 0
          ? `${room.radioStation.name} (${extraParts.join(" · ")})`
          : room.radioStation.name;
      rows.push({
        key: "station",
        label: "Stacja",
        value: stationValue,
        icon: "radio",
        accent: "green",
      });
    }
    const trimmedTrack = radioNowPlaying?.trim() ?? "";
    if (trimmedTrack.length > 0) {
      rows.push({
        key: "track",
        label: "Teraz gra",
        value: trimmedTrack,
        icon: "music",
        accent: "cyan",
      });
    }
  } else {
    rows.push(
      {
        key: "clip",
        label: "Maks. wideo",
        value: `${room.maxClipSec}s`,
        icon: "clock",
      },
      {
        key: "voice",
        label: "Maks. głosówka",
        value: `${room.maxVoiceSec}s`,
        icon: "mic",
      },
      {
        key: "fifo",
        label: "Kolejka FIFO",
        value: room.fifoQueue ? "Włączona" : "Wyłączona",
        icon: "fifo",
        accent: room.fifoQueue ? "amber" : undefined,
      },
    );
  }

  return rows;
}

function renderDetailIcon(icon: ChannelDetailRow["icon"]) {
  switch (icon) {
    case "users":
      return <UsersOnlineIcon size={11} />;
    case "lock":
      return <LockIcon size={11} />;
    case "unlock":
      return <UnlockIcon size={11} />;
    case "clock":
      return <ClockIcon size={11} />;
    case "mic":
      return <MicIcon size={11} />;
    case "fifo":
      return <QueueFifoIcon size={11} />;
    case "radio":
      return <RadioSignalIcon size={11} />;
    case "music":
      return <MusicWaveIcon size={11} />;
  }
}

export interface ChannelContextMenuProps {
  room: RoomSummary;
  x: number;
  y: number;
  currentUser: UserPublic;
  activeRoom: RoomSummary | null;
  radioNowPlaying: string | null;
  onClose: () => void;
  onInvite: (room: RoomSummary) => void;
  onEdit: (room: RoomSummary) => void;
  onDelete: (room: RoomSummary) => void;
}

const VIEWPORT_MARGIN_PX = 8;

export function ChannelContextMenu({
  room,
  x,
  y,
  currentUser,
  activeRoom,
  radioNowPlaying,
  onClose,
  onInvite,
  onEdit,
  onDelete,
}: ChannelContextMenuProps) {
  const menuRef = useRef<HTMLDivElement | null>(null);
  const [pos, setPos] = useState<{ left: number; top: number }>({ left: x, top: y });
  const [confirmDelete, setConfirmDelete] = useState(false);

  const perms = getChannelContextPermissions(room, currentUser, activeRoom);
  const detailRows = buildChannelDetailRows(room, radioNowPlaying);
  const isRadio = room.kind === "radio";
  const isRadioMap = isRadioMapRoom(room);
  const showManagement = perms.canEdit || perms.canDelete;

  useLayoutEffect(() => {
    const el = menuRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    let nextLeft = x;
    let nextTop = y;
    if (nextLeft + rect.width + VIEWPORT_MARGIN_PX > vw) {
      nextLeft = Math.max(VIEWPORT_MARGIN_PX, x - rect.width);
    }
    if (nextTop + rect.height + VIEWPORT_MARGIN_PX > vh) {
      nextTop = Math.max(VIEWPORT_MARGIN_PX, y - rect.height);
    }
    nextLeft = Math.max(
      VIEWPORT_MARGIN_PX,
      Math.min(nextLeft, Math.max(VIEWPORT_MARGIN_PX, vw - rect.width - VIEWPORT_MARGIN_PX)),
    );
    nextTop = Math.max(
      VIEWPORT_MARGIN_PX,
      Math.min(nextTop, Math.max(VIEWPORT_MARGIN_PX, vh - rect.height - VIEWPORT_MARGIN_PX)),
    );
    setPos({ left: Math.round(nextLeft), top: Math.round(nextTop) });
  }, [x, y, confirmDelete]);

  useEffect(() => {
    const firstBtn = menuRef.current?.querySelector<HTMLButtonElement>(
      'button[role="menuitem"]:not(:disabled)',
    );
    firstBtn?.focus();
  }, []);

  useEffect(() => {
    const handlePointerDown = (e: PointerEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) {
        onClose();
      }
    };
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        onClose();
        return;
      }
      if (
        e.key === "ArrowDown" ||
        e.key === "ArrowUp" ||
        e.key === "Home" ||
        e.key === "End"
      ) {
        const items = Array.from(
          menuRef.current?.querySelectorAll<HTMLButtonElement>(
            'button[role="menuitem"]:not(:disabled)',
          ) ?? [],
        );
        if (items.length === 0) return;
        e.preventDefault();
        const activeIdx = items.indexOf(
          document.activeElement as HTMLButtonElement,
        );
        let nextIdx = 0;
        if (e.key === "ArrowDown") {
          nextIdx = activeIdx < 0 ? 0 : (activeIdx + 1) % items.length;
        } else if (e.key === "ArrowUp") {
          nextIdx =
            activeIdx <= 0 ? items.length - 1 : (activeIdx - 1) % items.length;
        } else if (e.key === "End") {
          nextIdx = items.length - 1;
        }
        items[nextIdx]?.focus();
      }
    };
    const handleDismiss = () => onClose();

    window.addEventListener("pointerdown", handlePointerDown, true);
    window.addEventListener("keydown", handleKeyDown, true);
    window.addEventListener("resize", handleDismiss);
    window.addEventListener("blur", handleDismiss);
    return () => {
      window.removeEventListener("pointerdown", handlePointerDown, true);
      window.removeEventListener("keydown", handleKeyDown, true);
      window.removeEventListener("resize", handleDismiss);
      window.removeEventListener("blur", handleDismiss);
    };
  }, [onClose]);

  const menuNode = (
    <div
      ref={menuRef}
      role="menu"
      aria-label={`Opcje kanału ${room.name}`}
      onContextMenu={(e) => e.preventDefault()}
      style={{
        position: "fixed",
        left: pos.left,
        top: pos.top,
        zIndex: 1200,
        width: 248,
        maxWidth: "calc(100vw - 16px)",
        background: "rgba(13, 17, 14, 0.97)",
        border: "1px solid rgba(245, 166, 35, 0.62)",
        boxShadow:
          "0 10px 28px rgba(0, 0, 0, 0.72), 0 0 12px rgba(245, 166, 35, 0.16)",
        color: "#fff4df",
        fontFamily: "var(--hw-font-mono)",
        padding: 6,
        display: "flex",
        flexDirection: "column",
        gap: 6,
        userSelect: "none",
      }}
    >
      {/* 1. Top Action: Zaproś na kanał */}
      <button
        type="button"
        role="menuitem"
        disabled={!perms.canInvite}
        title={perms.inviteDisabledReason ?? `Zaproś osoby z obecnego kanału na ${room.name}`}
        onClick={() => {
          if (!perms.canInvite) return;
          onInvite(room);
          onClose();
        }}
        style={{
          display: "flex",
          flexDirection: "column",
          alignItems: "flex-start",
          gap: 2,
          width: "100%",
          padding: "7px 8px",
          background: perms.canInvite
            ? "rgba(245, 166, 35, 0.16)"
            : "rgba(255, 255, 255, 0.03)",
          border: perms.canInvite
            ? "1px solid rgba(245, 166, 35, 0.55)"
            : "1px solid rgba(255, 255, 255, 0.1)",
          color: perms.canInvite ? "#ffd27d" : "#6f7780",
          fontFamily: "var(--hw-font-mono)",
          fontSize: 11,
          fontWeight: 700,
          letterSpacing: "0.03em",
          cursor: perms.canInvite ? "pointer" : "not-allowed",
          textAlign: "left",
        }}
      >
        <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
          <InviteChannelIcon size={13} />
          <span>Zaproś na kanał</span>
        </span>
        {perms.inviteDisabledReason && (
          <span style={{ fontSize: 9.5, fontWeight: 500, color: "#7f8892" }}>
            {perms.inviteDisabledReason}
          </span>
        )}
      </button>

      {/* 2. Channel Details */}
      <div
        style={{
          display: "flex",
          flexDirection: "column",
          gap: 4,
          padding: "6px 7px",
          background: "rgba(255, 255, 255, 0.025)",
          border: "1px solid rgba(245, 166, 35, 0.2)",
        }}
      >
        <div
          style={{
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            gap: 6,
            borderBottom: "1px solid rgba(245, 166, 35, 0.16)",
            paddingBottom: 4,
          }}
        >
          <span
            style={{
              fontSize: 11,
              fontWeight: 700,
              color: isRadio ? "#86efac" : "#ffd27d",
              overflow: "hidden",
              textOverflow: "ellipsis",
              whiteSpace: "nowrap",
            }}
          >
            {room.name}
          </span>
          <span
            style={{
              flexShrink: 0,
              fontSize: 8.5,
              fontWeight: 700,
              padding: "1px 4px",
              letterSpacing: "0.05em",
              color: isRadioMap ? "#b5f2ff" : isRadio ? "#86efac" : "#f5a623",
              border: isRadioMap
                ? "1px solid rgba(107, 228, 255, 0.45)"
                : isRadio
                  ? "1px solid rgba(56, 217, 119, 0.45)"
                  : "1px solid rgba(245, 166, 35, 0.4)",
              background: isRadioMap
                ? "rgba(107, 228, 255, 0.12)"
                : isRadio
                  ? "rgba(56, 217, 119, 0.1)"
                  : "rgba(245, 166, 35, 0.1)",
            }}
          >
            {isRadioMap ? "RADIO MAPA" : isRadio ? "RADIO" : room.isDefault ? "DOMYŚLNY" : "ZWYKŁY"}
          </span>
        </div>

        <div style={{ display: "flex", flexDirection: "column", gap: 3 }}>
          {detailRows.map((row) => (
            <div
              key={row.key}
              style={{
                display: "flex",
                alignItems: "center",
                justifyContent: "space-between",
                gap: 8,
                fontSize: 10,
                lineHeight: 1.3,
              }}
            >
              <span
                style={{
                  display: "inline-flex",
                  alignItems: "center",
                  gap: 5,
                  color: "#9aa2ab",
                  flexShrink: 0,
                }}
              >
                {renderDetailIcon(row.icon)}
                <span>{row.label}</span>
              </span>
              <span
                title={row.value}
                style={{
                  color:
                    row.accent === "cyan"
                      ? "#6be4ff"
                      : row.accent === "green"
                        ? "#86efac"
                        : row.accent === "amber"
                          ? "#ffd27d"
                          : "#dde3ea",
                  fontWeight: 600,
                  overflow: "hidden",
                  textOverflow: "ellipsis",
                  whiteSpace: "nowrap",
                  textAlign: "right",
                  minWidth: 0,
                }}
              >
                {row.value}
              </span>
            </div>
          ))}
        </div>
      </div>

      {/* 3. Horizontal Separator + Permission-Gated Management Actions */}
      {showManagement && (
        <>
          <div
            role="separator"
            style={{
              height: 1,
              background: "rgba(245, 166, 35, 0.32)",
              margin: "1px 0",
            }}
          />

          <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
            {perms.canEdit && (
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  onEdit(room);
                  onClose();
                }}
                style={{
                  display: "flex",
                  alignItems: "center",
                  gap: 7,
                  width: "100%",
                  padding: "6px 8px",
                  background: "rgba(255, 255, 255, 0.03)",
                  border: "1px solid rgba(255, 255, 255, 0.12)",
                  color: "#e2e8f0",
                  fontFamily: "var(--hw-font-mono)",
                  fontSize: 11,
                  fontWeight: 600,
                  cursor: "pointer",
                  textAlign: "left",
                }}
              >
                <EditChannelIcon size={12} />
                <span>Edytuj kanał</span>
              </button>
            )}

            {perms.canDelete &&
              (!confirmDelete ? (
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => setConfirmDelete(true)}
                  style={{
                    display: "flex",
                    alignItems: "center",
                    gap: 7,
                    width: "100%",
                    padding: "6px 8px",
                    background: "rgba(229, 82, 72, 0.1)",
                    border: "1px solid rgba(229, 82, 72, 0.36)",
                    color: "#ff9a92",
                    fontFamily: "var(--hw-font-mono)",
                    fontSize: 11,
                    fontWeight: 600,
                    cursor: "pointer",
                    textAlign: "left",
                  }}
                >
                  <DeleteChannelIcon size={12} />
                  <span>Usuń kanał</span>
                </button>
              ) : (
                <div
                  style={{
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "space-between",
                    gap: 6,
                    padding: "5px 7px",
                    background: "rgba(229, 82, 72, 0.16)",
                    border: "1px solid rgba(229, 82, 72, 0.55)",
                    fontSize: 10,
                    color: "#ffb4ad",
                  }}
                >
                  <span>Usunąć kanał?</span>
                  <div style={{ display: "inline-flex", gap: 4 }}>
                    <button
                      type="button"
                      role="menuitem"
                      onClick={() => {
                        onDelete(room);
                        onClose();
                      }}
                      style={{
                        background: "rgba(229, 82, 72, 0.38)",
                        border: "1px solid rgba(229, 82, 72, 0.78)",
                        color: "#fff",
                        fontFamily: "var(--hw-font-mono)",
                        fontSize: 10,
                        fontWeight: 700,
                        padding: "2px 6px",
                        cursor: "pointer",
                      }}
                    >
                      Tak
                    </button>
                    <button
                      type="button"
                      role="menuitem"
                      onClick={() => setConfirmDelete(false)}
                      style={{
                        background: "none",
                        border: "1px solid rgba(255, 255, 255, 0.22)",
                        color: "#c8d0d8",
                        fontFamily: "var(--hw-font-mono)",
                        fontSize: 10,
                        padding: "2px 6px",
                        cursor: "pointer",
                      }}
                    >
                      Anuluj
                    </button>
                  </div>
                </div>
              ))}
          </div>
        </>
      )}
    </div>
  );

  if (typeof document === "undefined") {
    return menuNode;
  }
  return createPortal(menuNode, document.body);
}

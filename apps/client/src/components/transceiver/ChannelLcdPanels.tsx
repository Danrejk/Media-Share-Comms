import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { isRadioMapRoom } from "@media-share/shared";
import type {
  ActivePresenceStatus,
  ClientDeviceKind,
  RoomMember,
  RoomSummary,
  UserPublic,
} from "@media-share/shared";
import { androidBridge } from "../../services/androidBridge";
import { isAndroidMobile, isDesktopTauri } from "../../services/platform";
import { DevicePresenceIcons } from "../hardware/DevicePresenceIcons";
import { LedPip } from "../hardware/LedPip";
import { RadioSignalIcon, VolumeMutedIcon, VolumeOnIcon } from "../hardware/RadioIcons";
import { TactileKey } from "../hardware/TactileKey";
import { ChannelContextMenu } from "./ChannelContextMenu";

export interface ChannelMembersLcdPanelProps {
  currentUser: UserPublic;
  presence: ActivePresenceStatus;
  activeRoom: RoomSummary | null;
  members: RoomMember[];
  canModerate: boolean;
  onKickMember: (member: RoomMember) => void;
  onBanMember: (member: RoomMember) => void;
  onLogout: () => void;
}

export const ChannelMembersLcdPanel = memo(function ChannelMembersLcdPanel({
  currentUser,
  presence,
  activeRoom,
  members,
  canModerate,
  onKickMember,
  onBanMember,
  onLogout,
}: ChannelMembersLcdPanelProps) {
  const onlineInActive = activeRoom
    ? members.filter((m) => m.status !== "offline").length
    : 0;
  const totalInActive = activeRoom ? Math.max(onlineInActive, members.length) : 0;

  return (
    <div
      style={{
        flex: 1,
        minHeight: 0,
        display: "flex",
        flexDirection: "column",
        gap: 4,
        overflow: "hidden",
      }}
    >
      {/* Header */}
      <div
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 6,
          borderBottom: "1px solid rgba(245, 166, 35, 0.2)",
          paddingBottom: 3,
          flexShrink: 0,
        }}
      >
        <span
          className="hw-silkscreen"
          style={{
            fontSize: 9,
            color: "#ffd27d",
            overflow: "hidden",
            textOverflow: "ellipsis",
            whiteSpace: "nowrap",
          }}
        >
          {activeRoom
            ? `Uczestnicy · ${activeRoom.name} (${onlineInActive}/${totalInActive})`
            : "Uczestnicy (0/0)"}
        </span>
      </div>

      {/* Scrollable Members List */}
      <div
        className="hw-lcd-scroll"
        style={{
          flex: 1,
          minHeight: 0,
          overflowY: "auto",
          display: "flex",
          flexDirection: "column",
          gap: 3,
          paddingRight: 2,
        }}
      >
        {!activeRoom ? (
          <span className="hw-lcd-dim" style={{ fontSize: 11 }}>
            Nie wybrano aktywnego kanału. Połącz się z kanałem na liście poniżej.
          </span>
        ) : members.length === 0 ? (
          <span className="hw-lcd-dim" style={{ fontSize: 11 }}>
            Brak uczestników na kanale.
          </span>
        ) : (
          members.map((member) => {
            const isSelf = member.userId === currentUser.id;
            const isOnline = member.status !== "offline";
            const localDeviceKind: ClientDeviceKind = isAndroidMobile()
              ? "mobile"
              : isDesktopTauri()
                ? "desktop"
                : "web";
            const effectiveDevices: readonly ClientDeviceKind[] | undefined =
              isOnline
                ? member.devices && member.devices.length > 0
                  ? member.devices
                  : isSelf
                    ? [localDeviceKind]
                    : undefined
                : undefined;
            return (
              <div
                key={member.userId}
                style={{
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "space-between",
                  gap: 6,
                  padding: "3px 5px",
                  borderRadius: 2,
                  backgroundColor: isSelf
                    ? "rgba(245, 166, 35, 0.08)"
                    : "rgba(255, 255, 255, 0.02)",
                  fontSize: 11.5,
                  color: isOnline ? "#ffdca0" : "#7e8690",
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
                  <LedPip
                    state={
                      member.status === "online"
                        ? "green"
                        : member.status === "afk"
                          ? "amber"
                          : "off"
                    }
                    label={member.status}
                  />
                  <span
                    style={{
                      overflow: "hidden",
                      textOverflow: "ellipsis",
                      whiteSpace: "nowrap",
                      fontWeight: isSelf ? 700 : 500,
                    }}
                  >
                    {member.username}
                    {isSelf ? " (Ty)" : ""}
                  </span>
                  <DevicePresenceIcons devices={effectiveDevices} size={13} />
                </div>

                {canModerate && !isSelf && (
                  <div style={{ display: "flex", gap: 6, flexShrink: 0 }}>
                    <button
                      type="button"
                      onClick={() => onKickMember(member)}
                      style={{
                        background: "none",
                        border: "none",
                        color: "#f5a623",
                        fontSize: 10,
                        fontFamily: "var(--hw-font-mono)",
                        cursor: "pointer",
                        padding: 0,
                      }}
                      title="Wyrzuć z kanału"
                    >
                      Wyrzuć
                    </button>
                    <button
                      type="button"
                      onClick={() => onBanMember(member)}
                      style={{
                        background: "none",
                        border: "none",
                        color: "#e55248",
                        fontSize: 10,
                        fontFamily: "var(--hw-font-mono)",
                        cursor: "pointer",
                        padding: 0,
                      }}
                      title="Zbanuj na kanale"
                    >
                      Ban
                    </button>
                  </div>
                )}
              </div>
            );
          })
        )}
      </div>

      {/* Pinned Footer: Current User + Wyloguj */}
      <div
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 8,
          paddingTop: 5,
          borderTop: "1px solid rgba(245, 166, 35, 0.18)",
          flexShrink: 0,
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
          <LedPip
            state={presence === "online" ? "green" : "amber"}
            label="Status użytkownika"
          />
          <span
            style={{
              fontSize: 11,
              fontWeight: 600,
              color: "#d6dce2",
              overflow: "hidden",
              textOverflow: "ellipsis",
              whiteSpace: "nowrap",
            }}
          >
            {currentUser.username}
          </span>
        </div>

        <TactileKey
          type="button"
          onClick={onLogout}
          style={{
            minHeight: 22,
            padding: "1px 8px",
            fontSize: 9,
            whiteSpace: "nowrap",
          }}
        >
          Wyloguj
        </TactileKey>
      </div>
    </div>
  );
});

export function formatRadioRowSubtitle(
  roomName: string,
  stationName: string | null | undefined,
  isJoined: boolean,
  nowPlaying: string | null,
): string | null {
  const room = roomName.trim();
  const station = (stationName ?? "").trim();
  const track = (nowPlaying ?? "").trim();
  const stationDiffers =
    station.length > 0 && station.toLowerCase() !== room.toLowerCase();

  if (isJoined && track) {
    return stationDiffers ? `${station} · ${track}` : track;
  }
  if (stationDiffers) {
    return `FM ${station}`;
  }
  return null;
}

export interface ChannelListLcdPanelProps {
  currentUser: UserPublic;
  rooms: RoomSummary[];
  joinedRoomIds: string[];
  activeRoom: RoomSummary | null;
  radioNowPlayingByRoomId?: Record<string, string | null>;
  mutedRadioRoomIds?: ReadonlySet<string>;
  onSelectRoom: (room: RoomSummary) => void;
  onToggleJoinRoom: (room: RoomSummary) => void;
  onToggleMuteRadioRoom?: (roomId: string) => void;
  onInviteRoom: (room: RoomSummary) => void;
  onEditRoom: (room: RoomSummary) => void;
  onDeleteRoom: (room: RoomSummary) => void;
  onOpenCreateRoom: () => void;
  onOpenCreateRadioRoom?: () => void;
}

export const ChannelListLcdPanel = memo(function ChannelListLcdPanel({
  currentUser,
  rooms,
  joinedRoomIds,
  activeRoom,
  radioNowPlayingByRoomId,
  mutedRadioRoomIds,
  onToggleJoinRoom,
  onToggleMuteRadioRoom,
  onInviteRoom,
  onEditRoom,
  onDeleteRoom,
  onOpenCreateRoom,
  onOpenCreateRadioRoom,
}: ChannelListLcdPanelProps) {
  const [contextMenu, setContextMenu] = useState<{
    roomId: string;
    x: number;
    y: number;
  } | null>(null);
  const longPressTimerRef = useRef<number | null>(null);
  const longPressStartRef = useRef<{ x: number; y: number } | null>(null);
  const longPressTriggeredRef = useRef(false);

  const cancelLongPress = useCallback(() => {
    if (longPressTimerRef.current !== null) {
      window.clearTimeout(longPressTimerRef.current);
      longPressTimerRef.current = null;
    }
    longPressStartRef.current = null;
  }, []);

  useEffect(() => () => cancelLongPress(), [cancelLongPress]);

  const contextMenuRoom = useMemo(
    () => (contextMenu ? rooms.find((r) => r.id === contextMenu.roomId) ?? null : null),
    [contextMenu, rooms],
  );
  const joinedSet = useMemo(() => new Set(joinedRoomIds), [joinedRoomIds]);
  const standardRooms = useMemo(
    () => rooms.filter((r) => r.kind !== "radio"),
    [rooms],
  );
  const radioRooms = useMemo(
    () => rooms.filter((r) => r.kind === "radio"),
    [rooms],
  );
  const joinedRadioCount = useMemo(
    () => radioRooms.filter((r) => joinedSet.has(r.id)).length,
    [radioRooms, joinedSet],
  );

  const renderRoomRow = (room: RoomSummary) => {
    const isRadio = room.kind === "radio";
    const isRadioMap = isRadioMapRoom(room);
    const isActive = activeRoom?.id === room.id;
    const isJoined = joinedSet.has(room.id);
    const isRadioMuted = isRadio && (mutedRadioRoomIds?.has(room.id) ?? false);
    const nowPlaying = isRadio ? radioNowPlayingByRoomId?.[room.id] ?? null : null;
    const radioSubtitle = isRadio
      ? formatRadioRowSubtitle(
          room.name,
          room.radioStation?.name,
          isJoined,
          nowPlaying,
        )
      : null;
    const rowTooltip = isRadio
      ? `${isJoined ? "Kliknij, aby opuścić" : "Kliknij, aby dołączyć"} · PPM: opcje i szczegóły · ${room.memberCount} os. online${room.radioStation?.name ? ` · ${room.radioStation.name}` : ""}${isJoined && nowPlaying ? ` · ${nowPlaying}` : ""}`
      : `${isJoined ? "Kliknij, aby opuścić" : "Kliknij, aby dołączyć"} · PPM: opcje i szczegóły · ${room.memberCount} os. online · WID ${room.maxClipSec}s · GŁOS ${room.maxVoiceSec}s${room.fifoQueue ? " · FIFO" : ""}`;

    return (
      <div
        key={room.id}
        role="button"
        tabIndex={0}
        onClick={() => {
          if (longPressTriggeredRef.current) {
            longPressTriggeredRef.current = false;
            return;
          }
          onToggleJoinRoom(room);
        }}
        onPointerDown={(e) => {
          if (e.pointerType !== "touch" && e.pointerType !== "pen") {
            return;
          }
          cancelLongPress();
          longPressTriggeredRef.current = false;
          const clientX = e.clientX;
          const clientY = e.clientY;
          longPressStartRef.current = { x: clientX, y: clientY };
          longPressTimerRef.current = window.setTimeout(() => {
            longPressTimerRef.current = null;
            longPressStartRef.current = null;
            longPressTriggeredRef.current = true;
            if (isAndroidMobile()) {
              void androidBridge.triggerHaptic("tick");
            } else if (typeof navigator !== "undefined" && typeof navigator.vibrate === "function") {
              navigator.vibrate(18);
            }
            setContextMenu({
              roomId: room.id,
              x: clientX,
              y: clientY,
            });
          }, 420);
        }}
        onPointerMove={(e) => {
          const start = longPressStartRef.current;
          if (!start) return;
          if (Math.hypot(e.clientX - start.x, e.clientY - start.y) > 10) {
            cancelLongPress();
          }
        }}
        onPointerUp={cancelLongPress}
        onPointerCancel={cancelLongPress}
        onContextMenu={(e) => {
          e.preventDefault();
          e.stopPropagation();
          cancelLongPress();
          setContextMenu({
            roomId: room.id,
            x: e.clientX,
            y: e.clientY,
          });
        }}
        onKeyDown={(e) => {
          if (e.key === "Enter" || e.key === " ") {
            e.preventDefault();
            onToggleJoinRoom(room);
          }
        }}
        style={{
          width: "100%",
          boxSizing: "border-box",
          display: "flex",
          flexDirection: "column",
          gap: 2,
          padding: "3px 6px",
          borderRadius: 3,
          cursor: "pointer",
          userSelect: "none",
          WebkitTouchCallout: "none",
          backgroundColor: isRadioMap
            ? isActive
              ? "rgba(107, 228, 255, 0.2)"
              : isJoined
                ? "rgba(107, 228, 255, 0.12)"
                : "rgba(56, 217, 150, 0.06)"
            : isActive
              ? isRadio
                ? "rgba(56, 217, 119, 0.16)"
                : "rgba(245, 166, 35, 0.14)"
              : isJoined
                ? isRadio
                  ? "rgba(56, 217, 119, 0.1)"
                  : "rgba(74, 222, 128, 0.08)"
                : "rgba(255, 255, 255, 0.025)",
          border: isRadioMap
            ? isActive
              ? "1px solid rgba(107, 228, 255, 0.78)"
              : "1px solid rgba(107, 228, 255, 0.4)"
            : isActive
              ? isRadio
                ? "1px solid rgba(56, 217, 119, 0.6)"
                : "1px solid rgba(245, 166, 35, 0.55)"
              : isJoined
                ? "1px solid rgba(74, 222, 128, 0.36)"
                : "1px solid rgba(255, 255, 255, 0.07)",
        }}
        title={rowTooltip}
      >
        <div
          style={{
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            gap: 6,
          }}
        >
          <div
            style={{
              flex: 1,
              minWidth: 0,
              display: "inline-flex",
              alignItems: "center",
              gap: 5,
              color: isActive
                ? isRadio
                  ? "#86efac"
                  : "#ffd27d"
                : isJoined
                  ? "#b9f6ca"
                  : "#9aa2ab",
              fontFamily: "var(--hw-font-sans)",
              fontSize: 11,
              textAlign: "left",
            }}
          >
            <LedPip
              state={
                isRadio
                  ? isJoined
                    ? isRadioMuted
                      ? "off"
                      : "green"
                    : "off"
                  : isActive
                    ? "amber"
                    : isJoined
                      ? "green"
                      : "off"
              }
            />
            <span
              style={{
                overflow: "hidden",
                textOverflow: "ellipsis",
                whiteSpace: "nowrap",
                fontWeight: isActive ? 700 : isJoined ? 600 : 500,
              }}
            >
              {room.hasPassword ? "* " : ""}
              {room.name}
            </span>
            {isRadioMap && (
              <span
                style={{
                  flexShrink: 0,
                  padding: "0 4px",
                  borderRadius: 2,
                  backgroundColor: "rgba(107, 228, 255, 0.18)",
                  border: "1px solid rgba(107, 228, 255, 0.58)",
                  color: "#b5f2ff",
                  fontFamily: "var(--hw-font-mono)",
                  fontSize: 8,
                  fontWeight: 700,
                  lineHeight: 1.35,
                  letterSpacing: "0.04em",
                }}
                title="Stały kanał radiowy z interaktywną mapą stacji"
              >
                CUSTOM
              </span>
            )}
            {!isRadio && room.fifoQueue && (
              <span
                style={{
                  flexShrink: 0,
                  padding: "0 3px",
                  borderRadius: 2,
                  backgroundColor: "rgba(245, 166, 35, 0.16)",
                  border: "1px solid rgba(245, 166, 35, 0.45)",
                  color: "#f5a623",
                  fontFamily: "var(--hw-font-mono)",
                  fontSize: 8.5,
                  fontWeight: 700,
                  lineHeight: 1.3,
                }}
                title="Kolejka FIFO włączona (1 filmik naraz na tym kanale)"
              >
                FIFO
              </span>
            )}
          </div>

          <div
            style={{
              display: "inline-flex",
              alignItems: "center",
              gap: 4,
              flexShrink: 0,
            }}
          >
            <span
              style={{
                fontFamily: "var(--hw-font-mono)",
                fontSize: 9.5,
                color:
                  room.memberCount > 0
                    ? isRadio
                      ? "#86efac"
                      : "#c8d0d8"
                    : "#6b737c",
                whiteSpace: "nowrap",
              }}
            >
              {room.memberCount} os.
            </span>
            {isRadio && isJoined && joinedRadioCount > 1 && onToggleMuteRadioRoom && (
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  onToggleMuteRadioRoom(room.id);
                }}
                style={{
                  display: "inline-flex",
                  alignItems: "center",
                  justifyContent: "center",
                  background: isRadioMuted
                    ? "rgba(255, 255, 255, 0.06)"
                    : "rgba(56, 217, 119, 0.14)",
                  border: isRadioMuted
                    ? "1px solid rgba(255, 255, 255, 0.18)"
                    : "1px solid rgba(56, 217, 119, 0.45)",
                  borderRadius: 3,
                  color: isRadioMuted ? "#8b939c" : "#86efac",
                  width: 18,
                  height: 16,
                  padding: 0,
                  cursor: "pointer",
                }}
                aria-label={isRadioMuted ? "Odcisz to radio" : "Wycisz to radio"}
                title={isRadioMuted ? "Odcisz to radio" : "Wycisz to radio"}
              >
                {isRadioMuted ? <VolumeMutedIcon size={10} /> : <VolumeOnIcon size={10} />}
              </button>
            )}
          </div>
        </div>

        {radioSubtitle && (
          <div
            style={{
              paddingLeft: 13,
              fontFamily: "var(--hw-font-mono)",
              fontSize: 9,
              lineHeight: 1.2,
              color: isJoined && nowPlaying ? "#6be4ff" : "#7fa5b0",
              overflow: "hidden",
              textOverflow: "ellipsis",
              whiteSpace: "nowrap",
            }}
          >
            {isJoined && nowPlaying ? `♪ ${radioSubtitle}` : radioSubtitle}
          </div>
        )}
      </div>
    );
  };

  return (
    <div
      style={{
        flex: 1,
        minHeight: 0,
        display: "flex",
        flexDirection: "column",
        gap: 4,
        overflow: "hidden",
      }}
    >
      {/* Header */}
      <div
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 6,
          borderBottom: "1px solid rgba(245, 166, 35, 0.2)",
          paddingBottom: 3,
          flexShrink: 0,
        }}
      >
        <span
          className="hw-silkscreen"
          style={{ fontSize: 9, color: "#ffd27d" }}
        >
          Kanały ({joinedRoomIds.length}/{rooms.length})
        </span>
        <button
          type="button"
          onClick={onOpenCreateRoom}
          style={{
            background: "none",
            border: "none",
            color: "#f5a623",
            fontFamily: "var(--hw-font-mono)",
            fontSize: 10,
            fontWeight: 700,
            cursor: "pointer",
            padding: 0,
          }}
        >
          + Nowy kanał
        </button>
      </div>

      {/* Scrollable Standard Channels List */}
      <div
        className="hw-lcd-scroll"
        style={{
          flex: 1,
          minHeight: 0,
          overflowY: "auto",
          display: "flex",
          flexDirection: "column",
          gap: 3,
          paddingRight: 2,
        }}
      >
        {standardRooms.length === 0 ? (
          <span className="hw-lcd-dim" style={{ fontSize: 11 }}>
            Brak zwykłych kanałów.
          </span>
        ) : (
          standardRooms.map(renderRoomRow)
        )}

        {/* Dedicated Radio Channels enclosure ("zagródka") pinned at the bottom */}
        <div
          className="hw-radio-corral"
          style={{
            marginTop: "auto",
            paddingTop: 4,
          }}
        >
          <div
            style={{
              display: "flex",
              flexDirection: "column",
              gap: 3,
              padding: "4px 5px",
              borderRadius: 4,
              backgroundColor: "rgba(11, 20, 16, 0.72)",
              border: "1px solid rgba(56, 217, 119, 0.34)",
              boxShadow: "inset 0 1px 4px rgba(0, 0, 0, 0.55)",
            }}
          >
            <div
              style={{
                display: "flex",
                alignItems: "center",
                justifyContent: "space-between",
                gap: 6,
                borderBottom: "1px solid rgba(56, 217, 119, 0.2)",
                paddingBottom: 2,
              }}
            >
              <span
                className="hw-silkscreen"
                style={{ fontSize: 9, color: "#86efac", display: "inline-flex", alignItems: "center", gap: 4 }}
              >
                <RadioSignalIcon size={10} />
                Kanały radiowe ({joinedRadioCount}/{radioRooms.length})
              </span>
              {onOpenCreateRadioRoom && (
                <button
                  type="button"
                  onClick={onOpenCreateRadioRoom}
                  style={{
                    background: "none",
                    border: "none",
                    color: "#38d977",
                    fontFamily: "var(--hw-font-mono)",
                    fontSize: 9.5,
                    fontWeight: 700,
                    cursor: "pointer",
                    padding: 0,
                  }}
                >
                  + Radio
                </button>
              )}
            </div>

            {radioRooms.length === 0 ? (
              <span
                className="hw-lcd-dim"
                style={{ fontSize: 10, color: "#79a88c" }}
              >
                Brak kanałów radiowych — kliknij + Radio, aby podpiąć stację.
              </span>
            ) : (
              radioRooms.map(renderRoomRow)
            )}
          </div>
        </div>
      </div>

      {contextMenu && contextMenuRoom && (
        <ChannelContextMenu
          room={contextMenuRoom}
          x={contextMenu.x}
          y={contextMenu.y}
          currentUser={currentUser}
          activeRoom={activeRoom}
          radioNowPlaying={
            contextMenuRoom.kind === "radio"
              ? radioNowPlayingByRoomId?.[contextMenuRoom.id] ?? null
              : null
          }
          onClose={() => setContextMenu(null)}
          onInvite={onInviteRoom}
          onEdit={onEditRoom}
          onDelete={onDeleteRoom}
        />
      )}
    </div>
  );
});

import { memo, useMemo, useState } from "react";
import type {
  ActivePresenceStatus,
  ClientDeviceKind,
  RoomMember,
  RoomSummary,
  UserPublic,
} from "@media-share/shared";
import { isAndroidMobile, isDesktopTauri } from "../../services/platform";
import { DevicePresenceIcons } from "../hardware/DevicePresenceIcons";
import { LedPip } from "../hardware/LedPip";
import { TactileKey } from "../hardware/TactileKey";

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
    ? Math.max(
        activeRoom.memberCount,
        members.filter((m) => m.status !== "offline").length,
      )
    : 0;
  const totalInActive = activeRoom ? Math.max(onlineInActive, members.length) : 0;

  return (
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
      {/* Header */}
      <div
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 6,
          borderBottom: "1px solid rgba(245, 166, 35, 0.2)",
          paddingBottom: 4,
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

export interface ChannelListLcdPanelProps {
  currentUser: UserPublic;
  rooms: RoomSummary[];
  joinedRoomIds: string[];
  activeRoom: RoomSummary | null;
  onSelectRoom: (room: RoomSummary) => void;
  onToggleJoinRoom: (room: RoomSummary) => void;
  onDeleteRoom: (room: RoomSummary) => void;
  onOpenCreateRoom: () => void;
}

export const ChannelListLcdPanel = memo(function ChannelListLcdPanel({
  currentUser,
  rooms,
  joinedRoomIds,
  activeRoom,
  onSelectRoom,
  onToggleJoinRoom,
  onDeleteRoom,
  onOpenCreateRoom,
}: ChannelListLcdPanelProps) {
  const [confirmDeleteRoomId, setConfirmDeleteRoomId] = useState<string | null>(
    null,
  );
  const joinedSet = useMemo(() => new Set(joinedRoomIds), [joinedRoomIds]);

  return (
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
      {/* Header */}
      <div
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 6,
          borderBottom: "1px solid rgba(245, 166, 35, 0.2)",
          paddingBottom: 4,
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

      {/* Scrollable Channels List */}
      <div
        className="hw-lcd-scroll"
        style={{
          flex: 1,
          minHeight: 0,
          overflowY: "auto",
          display: "flex",
          flexDirection: "column",
          gap: 4,
          paddingRight: 2,
        }}
      >
        {rooms.length === 0 ? (
          <span className="hw-lcd-dim" style={{ fontSize: 11 }}>
            Brak dostępnych kanałów.
          </span>
        ) : (
          rooms.map((room) => {
            const isActive = activeRoom?.id === room.id;
            const isJoined = joinedSet.has(room.id);
            const canDelete =
              !room.isDefault &&
              (currentUser.role === "admin" || room.ownerId === currentUser.id);
            const isConfirmingDelete = confirmDeleteRoomId === room.id;

            return (
              <div
                key={room.id}
                style={{
                  width: "100%",
                  display: "flex",
                  flexDirection: "column",
                  gap: 3,
                  padding: "4px 6px",
                  borderRadius: 3,
                  backgroundColor: isActive
                    ? "rgba(245, 166, 35, 0.14)"
                    : isJoined
                      ? "rgba(74, 222, 128, 0.08)"
                      : "rgba(255, 255, 255, 0.025)",
                  border: isActive
                    ? "1px solid rgba(245, 166, 35, 0.55)"
                    : isJoined
                      ? "1px solid rgba(74, 222, 128, 0.32)"
                      : "1px solid rgba(255, 255, 255, 0.07)",
                }}
              >
                <div
                  style={{
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "space-between",
                    gap: 4,
                  }}
                >
                  <button
                    type="button"
                    disabled={!isJoined}
                    onClick={() => {
                      if (isJoined) {
                        onSelectRoom(room);
                      }
                    }}
                    style={{
                      flex: 1,
                      minWidth: 0,
                      display: "inline-flex",
                      alignItems: "center",
                      gap: 6,
                      background: "none",
                      border: "none",
                      padding: "1px 2px",
                      color: isActive
                        ? "#ffd27d"
                        : isJoined
                          ? "#b9f6ca"
                          : "#9aa2ab",
                      fontFamily: "var(--hw-font-sans)",
                      fontSize: 11.5,
                      textAlign: "left",
                      cursor: isJoined ? "pointer" : "default",
                    }}
                    title={
                      isActive
                        ? "Aktywny kanał (cel wysyłania i podgląd historii)"
                        : isJoined
                          ? "Połączony w tle — kliknij, aby przełączyć aktywny kanał"
                          : "Kliknij + Połącz, aby dołączyć do tego kanału"
                    }
                  >
                    <LedPip
                      state={isActive ? "amber" : isJoined ? "green" : "off"}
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
                  </button>

                  <div
                    style={{
                      display: "inline-flex",
                      alignItems: "center",
                      gap: 4,
                      flexShrink: 0,
                    }}
                  >
                    {canDelete && !isConfirmingDelete && (
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          setConfirmDeleteRoomId(room.id);
                        }}
                        style={{
                          background: "rgba(229, 82, 72, 0.1)",
                          border: "1px solid rgba(229, 82, 72, 0.35)",
                          borderRadius: 3,
                          color: "#ff8a80",
                          fontFamily: "var(--hw-font-mono)",
                          fontSize: 9,
                          fontWeight: 700,
                          padding: "1px 5px",
                          cursor: "pointer",
                        }}
                        title="Usuń kanał"
                      >
                        Usuń
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        onToggleJoinRoom(room);
                      }}
                      style={{
                        background: isJoined
                          ? "rgba(229, 82, 72, 0.14)"
                          : "rgba(74, 222, 128, 0.14)",
                        border: isJoined
                          ? "1px solid rgba(229, 82, 72, 0.45)"
                          : "1px solid rgba(74, 222, 128, 0.45)",
                        borderRadius: 3,
                        color: isJoined ? "#ff8a80" : "#86efac",
                        fontFamily: "var(--hw-font-mono)",
                        fontSize: 9,
                        fontWeight: 700,
                        padding: "1px 5px",
                        cursor: "pointer",
                      }}
                      title={
                        isJoined
                          ? "Opuść ten kanał (pozostałe kanały zostaną połączone)"
                          : "Połącz z tym kanałem (nasłuchuj jednocześnie z innymi)"
                      }
                    >
                      {isJoined ? "Opuść" : "+ Połącz"}
                    </button>
                  </div>
                </div>

                {/* Metadane kanału: online, maks. wideo, maks. głosówka, FIFO */}
                <div
                  style={{
                    display: "flex",
                    alignItems: "center",
                    flexWrap: "wrap",
                    gap: 5,
                    paddingLeft: 14,
                    fontFamily: "var(--hw-font-mono)",
                    fontSize: 9.5,
                    color: "#8b939c",
                  }}
                >
                  <span>{room.memberCount} os. online</span>
                  <span>·</span>
                  <span>WID {room.maxClipSec}s</span>
                  <span>·</span>
                  <span>GŁOS {room.maxVoiceSec}s</span>
                  {room.fifoQueue && (
                    <span
                      style={{
                        padding: "0 4px",
                        borderRadius: 3,
                        backgroundColor: "rgba(245, 166, 35, 0.16)",
                        border: "1px solid rgba(245, 166, 35, 0.45)",
                        color: "#f5a623",
                        fontWeight: 700,
                      }}
                      title="Kolejka FIFO włączona (1 filmik naraz na tym kanale)"
                    >
                      FIFO
                    </span>
                  )}
                </div>

                {isConfirmingDelete && (
                  <div
                    style={{
                      display: "flex",
                      alignItems: "center",
                      justifyContent: "space-between",
                      gap: 6,
                      padding: "3px 6px",
                      borderRadius: 3,
                      backgroundColor: "rgba(229, 82, 72, 0.12)",
                      border: "1px solid rgba(229, 82, 72, 0.4)",
                      fontSize: 10,
                      color: "#ffb4ad",
                    }}
                  >
                    <span>Usunąć kanał?</span>
                    <div style={{ display: "inline-flex", gap: 4 }}>
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          setConfirmDeleteRoomId(null);
                          onDeleteRoom(room);
                        }}
                        style={{
                          background: "rgba(229, 82, 72, 0.28)",
                          border: "1px solid rgba(229, 82, 72, 0.65)",
                          borderRadius: 3,
                          color: "#fff",
                          fontSize: 9.5,
                          fontWeight: 700,
                          padding: "1px 6px",
                          cursor: "pointer",
                        }}
                      >
                        Tak, usuń
                      </button>
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          setConfirmDeleteRoomId(null);
                        }}
                        style={{
                          background: "none",
                          border: "1px solid rgba(255, 255, 255, 0.2)",
                          borderRadius: 3,
                          color: "#c8d0d8",
                          fontSize: 9.5,
                          padding: "1px 6px",
                          cursor: "pointer",
                        }}
                      >
                        Anuluj
                      </button>
                    </div>
                  </div>
                )}
              </div>
            );
          })
        )}
      </div>
    </div>
  );
});

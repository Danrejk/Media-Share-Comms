import { memo, useMemo } from "react";
import type { RoomMember, RoomSummary } from "@media-share/shared";
import { LedPip } from "../hardware/LedPip";
import { TactileKey } from "../hardware/TactileKey";

export interface TopFaceplateProps {
  rooms: RoomSummary[];
  joinedRoomIds: string[];
  activeRoom: RoomSummary | null;
  members: RoomMember[];
  channelsModeOpen: boolean;
  onToggleChannelsMode: () => void;
  onSelectRoom: (room: RoomSummary) => void;
  onOpenCreateRoom: () => void;
}

export const TopFaceplate = memo(function TopFaceplate({
  rooms,
  joinedRoomIds,
  activeRoom,
  members,
  channelsModeOpen,
  onToggleChannelsMode,
  onSelectRoom,
  onOpenCreateRoom,
}: TopFaceplateProps) {
  const joinedRooms = useMemo(() => {
    const joinedSet = new Set(joinedRoomIds);
    return rooms.filter((room) => joinedSet.has(room.id));
  }, [rooms, joinedRoomIds]);
  const canCycle = joinedRooms.length > 1;
  const activeIndex = activeRoom
    ? joinedRooms.findIndex((room) => room.id === activeRoom.id)
    : -1;

  const handleCycle = (delta: -1 | 1) => {
    if (!canCycle) {
      return;
    }
    const baseIndex = activeIndex >= 0 ? activeIndex : 0;
    const nextIndex = (baseIndex + delta + joinedRooms.length) % joinedRooms.length;
    const nextRoom = joinedRooms[nextIndex];
    if (nextRoom) {
      onSelectRoom(nextRoom);
    }
  };

  const onlineInRoom = activeRoom
    ? Math.max(
        activeRoom.memberCount,
        members.filter((m) => m.status !== "offline").length,
      )
    : 0;
  const totalMembers = activeRoom
    ? Math.max(onlineInRoom, members.length)
    : 0;
  const extraJoinedCount = Math.max(0, joinedRooms.length - (activeRoom ? 1 : 0));
  const roomLabel = activeRoom
    ? `${activeRoom.hasPassword ? "* " : ""}${activeRoom.name} · ${onlineInRoom}/${totalMembers} os.${extraJoinedCount > 0 ? ` (+${extraJoinedCount})` : ""}`
    : joinedRooms.length > 0
      ? `Połączono: ${joinedRooms.length} kan.`
      : "Brak połączonych kanałów";

  return (
    <div
      style={{
        position: "relative",
        height: 36,
        flexShrink: 0,
        display: "flex",
        alignItems: "center",
        gap: 5,
      }}
    >
      <TactileKey
        type="button"
        disabled={!canCycle}
        onClick={() => handleCycle(-1)}
        style={{
          minHeight: 32,
          minWidth: 28,
          padding: "0 6px",
          fontSize: 10,
          flexShrink: 0,
        }}
        aria-label="Poprzedni połączony kanał"
        title="Poprzedni połączony kanał"
      >
        ◀
      </TactileKey>

      <button
        type="button"
        aria-pressed={channelsModeOpen}
        onClick={onToggleChannelsMode}
        className="hw-recessed"
        style={{
          flex: 1,
          minWidth: 0,
          height: 32,
          padding: "0 10px",
          display: "flex",
          alignItems: "center",
          justifyContent: "center",
          gap: 7,
          backgroundColor: channelsModeOpen ? "#171c15" : "#0e1210",
          borderColor: channelsModeOpen ? "rgba(245, 166, 35, 0.65)" : undefined,
          boxShadow: channelsModeOpen
            ? "0 0 8px rgba(245, 166, 35, 0.2), inset 0 1px 2px rgba(0, 0, 0, 0.6)"
            : undefined,
          color: "#ffd27d",
          fontFamily: "var(--hw-font-mono)",
          fontSize: 11,
          fontWeight: 600,
          cursor: "pointer",
        }}
        title={
          channelsModeOpen
            ? "Kliknij, aby zamknąć widok kanałów i uczestników"
            : "Kliknij, aby otworzyć widok kanałów i uczestników"
        }
      >
        <LedPip state={activeRoom ? "amber" : "off"} />
        <span
          style={{
            whiteSpace: "nowrap",
            overflow: "hidden",
            textOverflow: "ellipsis",
          }}
        >
          {roomLabel}
        </span>
        <span
          style={{
            fontSize: 11,
            color: "#f5a623",
            flexShrink: 0,
          }}
          aria-hidden="true"
        >
          {channelsModeOpen ? "▴" : "▾"}
        </span>
      </button>

      <TactileKey
        type="button"
        disabled={!canCycle}
        onClick={() => handleCycle(1)}
        style={{
          minHeight: 32,
          minWidth: 28,
          padding: "0 6px",
          fontSize: 10,
          flexShrink: 0,
        }}
        aria-label="Następny połączony kanał"
        title="Następny połączony kanał"
      >
        ▶
      </TactileKey>

      <TactileKey
        type="button"
        variant="primary"
        onClick={onOpenCreateRoom}
        style={{
          minHeight: 32,
          minWidth: 30,
          padding: "0 8px",
          fontSize: 13,
          lineHeight: 1,
          flexShrink: 0,
        }}
        aria-label="Nowy kanał"
        title="Nowy kanał"
      >
        +
      </TactileKey>
    </div>
  );
});

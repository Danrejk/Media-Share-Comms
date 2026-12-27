import { memo } from "react";
import type { RoomSummary } from "@media-share/shared";
import type { RadioHudMode } from "../../services/nativeBridge";
import type { RadioStreamStatus } from "../../services/radioPlayer";
import { isDesktopTauri } from "../../services/platform";
import {
  RefreshIcon,
  VolumeMutedIcon,
  VolumeOnIcon,
} from "../hardware/RadioIcons";

export interface RadioTunerBarProps {
  joinedRadioRooms: RoomSummary[];
  nowPlayingByRoomId: Record<string, string | null>;
  statuses: Record<string, RadioStreamStatus>;
  mutedRoomIds: ReadonlySet<string>;
  muted: boolean;
  ducked: boolean;
  hudMode: RadioHudMode;
  extraActions?: React.ReactNode;
  onToggleMute: () => void;
  onToggleChannelMute: (roomId: string) => void;
  onToggleHud: () => void;
  onRetryAll: () => void;
}

/**
 * Ultra-compact single-line radio strip rendered inside the top LCD screen
 * directly above the History table (never placed outside the screens on the chassis).
 */
export const RadioTunerBar = memo(function RadioTunerBar({
  joinedRadioRooms,
  nowPlayingByRoomId,
  statuses,
  mutedRoomIds,
  muted,
  ducked,
  hudMode,
  extraActions,
  onToggleMute,
  onToggleHud,
  onRetryAll,
}: RadioTunerBarProps) {
  if (joinedRadioRooms.length === 0) {
    return null;
  }

  const singleRoom = joinedRadioRooms.length === 1 ? joinedRadioRooms[0] : null;
  const singleTrack = singleRoom ? nowPlayingByRoomId[singleRoom.id] : null;
  const hasError = joinedRadioRooms.some((r) => statuses[r.id] === "error");

  const label = singleRoom
    ? `FM · ${singleRoom.name}${singleTrack ? ` · ${singleTrack}` : ""}`
    : `${joinedRadioRooms.length}× FM · ${joinedRadioRooms
        .map((r) => `${r.name}${mutedRoomIds.has(r.id) ? " (wyc.)" : ""}`)
        .join(", ")}`;

  return (
    <div className="hw-radio-lcd-strip" role="region" aria-label="Radio na żywo">
      <div className="hw-radio-lcd-left">
        <span
          className={`hw-radio-led${
            muted
              ? " is-muted"
              : hasError
                ? " is-error"
                : ducked
                  ? " is-ducked"
                  : ""
          }`}
          aria-hidden="true"
        />
        <span className="hw-radio-lcd-label" title={label}>
          {hasError ? "FM · Błąd połączenia" : label}
        </span>
      </div>

      <div className="hw-radio-lcd-actions">
        {hasError && (
          <button
            type="button"
            className="hw-radio-lcd-icon-btn"
            onClick={onRetryAll}
            aria-label="Ponów połączenie"
            title="Ponów połączenie"
          >
            <RefreshIcon size={10} />
          </button>
        )}
        <button
          type="button"
          className={`hw-radio-lcd-icon-btn${muted ? " is-muted" : ""}`}
          onClick={onToggleMute}
          aria-label={muted ? "Odcisz radio" : "Wycisz radio"}
          title={muted ? "Odcisz radio" : "Wycisz radio"}
        >
          {muted ? <VolumeMutedIcon size={11} /> : <VolumeOnIcon size={11} />}
        </button>
        {isDesktopTauri() && (
          <button
            type="button"
            className={`hw-radio-pill-btn${hudMode !== "hidden" ? " is-active" : ""}`}
            onClick={onToggleHud}
            title={
              hudMode === "hidden"
                ? "Pokaż nakładkę HUD radia"
                : "Ukryj nakładkę HUD radia"
            }
          >
            HUD
          </button>
        )}
        {extraActions}
      </div>
    </div>
  );
});

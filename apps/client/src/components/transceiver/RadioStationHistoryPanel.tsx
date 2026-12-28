import { memo, useCallback, useLayoutEffect, useMemo, useRef } from "react";
import type { ReactNode } from "react";
import { RADIO_STATION_HISTORY_LIMIT } from "@media-share/shared";
import type {
  RadioStation,
  RadioStationHistoryEntry,
  RoomSummary,
} from "@media-share/shared";
import { PlayIcon, StopIcon } from "../hardware/RadioIcons";

export interface RadioStationHistoryPanelProps {
  room: RoomSummary;
  radioStrip?: ReactNode;
  history: RadioStationHistoryEntry[];
  loading: boolean;
  tuning: boolean;
  onTuneStation: (station: RadioStation) => void;
}

function formatPlayedAt(iso: string): string {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return "";
  const d = new Date(ms);
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  const now = new Date();
  const sameDay =
    d.getFullYear() === now.getFullYear() &&
    d.getMonth() === now.getMonth() &&
    d.getDate() === now.getDate();
  if (sameDay) {
    return `${hh}:${mm}`;
  }
  const day = String(d.getDate()).padStart(2, "0");
  const mon = String(d.getMonth() + 1).padStart(2, "0");
  return `${day}.${mon} ${hh}:${mm}`;
}

export const RadioStationHistoryPanel = memo(function RadioStationHistoryPanel({
  room,
  radioStrip,
  history,
  loading,
  tuning,
  onTuneStation,
}: RadioStationHistoryPanelProps) {
  const currentStation = room.radioStation;
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const prevRoomIdRef = useRef<string | null>(null);
  const prevLoadingRef = useRef<boolean>(false);
  const prevLastEntryIdRef = useRef<string | null>(null);
  const settleScrollTimersRef = useRef<number[]>([]);

  const chronologicalHistory = useMemo(
    () => [...history].reverse(),
    [history],
  );
  const lastEntryId =
    chronologicalHistory.length > 0
      ? chronologicalHistory[chronologicalHistory.length - 1]?.id ?? null
      : null;

  const cancelPendingScrollSettle = useCallback(() => {
    for (const timerId of settleScrollTimersRef.current) {
      window.clearTimeout(timerId);
    }
    settleScrollTimersRef.current = [];
  }, []);

  useLayoutEffect(() => {
    const currentRoomId = room.id;
    const wasLoading = prevLoadingRef.current;
    prevLoadingRef.current = loading;

    if (loading) {
      return;
    }

    const roomChanged = prevRoomIdRef.current !== currentRoomId;
    const finishedLoading = wasLoading && !loading;
    const newEntryArrived =
      lastEntryId !== null && lastEntryId !== prevLastEntryIdRef.current;

    prevRoomIdRef.current = currentRoomId;
    prevLastEntryIdRef.current = lastEntryId;

    if (!roomChanged && !finishedLoading && !newEntryArrived) {
      return;
    }

    cancelPendingScrollSettle();
    const scrollToBottom = () => {
      if (scrollRef.current) {
        scrollRef.current.scrollTop = scrollRef.current.scrollHeight;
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
  }, [room.id, loading, lastEntryId, cancelPendingScrollSettle]);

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
      {/* Unified Radio strip (identical to standard channels: mute, HUD, MAPA) */}
      {radioStrip}

      {/* Section header */}
      <div
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          fontSize: 9,
          fontFamily: "var(--hw-font-mono)",
          color: "#6be4ff",
          letterSpacing: "0.06em",
          padding: "0 2px",
          flexShrink: 0,
        }}
      >
        <span>HISTORIA STACJI ({history.length}/{RADIO_STATION_HISTORY_LIMIT})</span>
        <span style={{ color: "#7eb8a2", fontSize: 8.5 }}>TYLKO RADIO + MSG</span>
      </div>

      {/* Scrollable history list (oldest at top, newest at bottom) */}
      <div
        ref={scrollRef}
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
          gap: 3,
          padding: 4,
          borderRadius: 3,
          backgroundColor: "rgba(0, 0, 0, 0.28)",
          border: "1px solid rgba(107, 228, 255, 0.16)",
        }}
      >
        {loading && history.length === 0 ? (
          <span className="hw-lcd-dim" style={{ fontSize: 10, padding: 6 }}>
            Ładowanie historii stacji...
          </span>
        ) : history.length === 0 ? (
          <span className="hw-lcd-dim" style={{ fontSize: 10, padding: 6 }}>
            Brak poprzednich stacji. Wybierz stację z mapy lub listy poniżej.
          </span>
        ) : (
          chronologicalHistory.map((entry) => {
            const st = entry.station;
            const isPlaying = currentStation?.streamUrl === st.streamUrl;
            const meta = [
              st.countryCode,
              st.codec,
              st.bitrate ? `${st.bitrate}k` : null,
              entry.playedByUsername ? `od: ${entry.playedByUsername}` : null,
              formatPlayedAt(entry.playedAt),
            ]
              .filter(Boolean)
              .join(" · ");

            return (
              <div
                key={entry.id}
                style={{
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "space-between",
                  gap: 6,
                  padding: "3px 6px",
                  borderRadius: 3,
                  flexShrink: 0,
                  backgroundColor: isPlaying
                    ? "rgba(107, 228, 255, 0.16)"
                    : "rgba(255, 255, 255, 0.025)",
                  border: isPlaying
                    ? "1px solid rgba(107, 228, 255, 0.62)"
                    : "1px solid rgba(255, 255, 255, 0.06)",
                }}
              >
                <div style={{ flex: 1, minWidth: 0 }}>
                  <div
                    style={{
                      fontSize: 10.5,
                      fontWeight: isPlaying ? 700 : 500,
                      color: isPlaying ? "#e4fbff" : "#d6dce2",
                      overflow: "hidden",
                      textOverflow: "ellipsis",
                      whiteSpace: "nowrap",
                    }}
                  >
                    {st.name}
                  </div>
                  <div
                    style={{
                      fontSize: 8.5,
                      color: isPlaying ? "#8be4ff" : "#8b939c",
                      overflow: "hidden",
                      textOverflow: "ellipsis",
                      whiteSpace: "nowrap",
                    }}
                  >
                    {meta}
                  </div>
                </div>
                <button
                  type="button"
                  disabled={tuning || isPlaying}
                  onClick={() => onTuneStation(st)}
                  style={{
                    display: "inline-flex",
                    alignItems: "center",
                    gap: 3,
                    padding: "2px 6px",
                    borderRadius: 3,
                    fontSize: 9,
                    fontFamily: "var(--hw-font-mono)",
                    fontWeight: 700,
                    cursor: isPlaying ? "default" : tuning ? "wait" : "pointer",
                    backgroundColor: isPlaying
                      ? "rgba(56, 217, 119, 0.2)"
                      : "rgba(107, 228, 255, 0.14)",
                    border: isPlaying
                      ? "1px solid rgba(56, 217, 119, 0.55)"
                      : "1px solid rgba(107, 228, 255, 0.45)",
                    color: isPlaying ? "#86efac" : "#b5f2ff",
                    flexShrink: 0,
                  }}
                >
                  {isPlaying ? (
                    <>
                      <StopIcon size={7} />
                      <span>Gra</span>
                    </>
                  ) : (
                    <>
                      <PlayIcon size={7} />
                      <span>Graj</span>
                    </>
                  )}
                </button>
              </div>
            );
          })
        )}
      </div>
    </div>
  );
});

import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type CSSProperties,
  type PointerEvent as ReactPointerEvent,
  type WheelEvent as ReactWheelEvent,
} from "react";
import {
  nativeBridge,
  type RadioOverlayStatePayload,
} from "../services/nativeBridge";
import {
  VolumeLowIcon,
  VolumeMutedIcon,
  VolumeOnIcon,
} from "./hardware/RadioIcons";
import "../styles/hud-overlays.css";

const EMPTY_STATE: RadioOverlayStatePayload = {
  channels: [],
  volume: 0.35,
  muted: false,
  duckingEnabled: true,
  mode: "expanded",
};

const TRACK_TOOLTIP_DELAY_MS = 1000;

interface TrackTooltipState {
  text: string;
  top: number;
  placeBelow: boolean;
}

function renderVolumeIcon(muted: boolean, volumePct: number, size = 12) {
  if (muted || volumePct === 0) {
    return <VolumeMutedIcon size={size} />;
  }
  if (volumePct < 40) {
    return <VolumeLowIcon size={size} />;
  }
  return <VolumeOnIcon size={size} />;
}

export function formatRadioChannelHeading(
  roomName: string,
  stationName: string,
  isMultiple: boolean,
): string {
  const room = roomName.trim();
  const station = stationName.trim();
  if (!isMultiple) {
    return station || room || "Radio";
  }
  if (!room) {
    return station || "Radio";
  }
  if (!station) {
    return room;
  }
  if (room.toLowerCase() === station.toLowerCase()) {
    return station;
  }
  return `${room} · ${station}`;
}

export function RadioOverlayWindow() {
  const [state, setState] = useState<RadioOverlayStatePayload>(EMPTY_STATE);
  const [trackTooltip, setTrackTooltip] = useState<TrackTooltipState | null>(null);
  const draggingRef = useRef(false);
  const dragRafRef = useRef<number | null>(null);
  const tooltipTimerRef = useRef<number | null>(null);

  const clearTrackTooltip = useCallback(() => {
    if (tooltipTimerRef.current !== null) {
      window.clearTimeout(tooltipTimerRef.current);
      tooltipTimerRef.current = null;
    }
    setTrackTooltip(null);
  }, []);

  const scheduleTrackTooltip = useCallback(
    (e: ReactPointerEvent<HTMLDivElement>, text: string) => {
      if (tooltipTimerRef.current !== null) {
        window.clearTimeout(tooltipTimerRef.current);
        tooltipTimerRef.current = null;
      }
      setTrackTooltip(null);
      const rect = e.currentTarget.getBoundingClientRect();
      const placeBelow = rect.top < 46;
      const top = placeBelow ? rect.bottom + 4 : rect.top - 4;
      tooltipTimerRef.current = window.setTimeout(() => {
        tooltipTimerRef.current = null;
        setTrackTooltip({ text, top, placeBelow });
      }, TRACK_TOOLTIP_DELAY_MS);
    },
    [],
  );

  useEffect(() => {
    return () => {
      if (tooltipTimerRef.current !== null) {
        window.clearTimeout(tooltipTimerRef.current);
      }
      if (dragRafRef.current !== null) {
        window.cancelAnimationFrame(dragRafRef.current);
      }
    };
  }, []);

  useEffect(() => {
    let active = true;
    const fetchLatest = () => {
      void nativeBridge.getRadioOverlayState().then((latest) => {
        if (active && latest) {
          setState(latest);
        }
      });
    };
    fetchLatest();
    const unsub = nativeBridge.onRadioOverlayState((next) => {
      if (active) {
        setState(next);
      }
    }, fetchLatest);
    return () => {
      active = false;
      unsub();
    };
  }, []);

  const handleVolumeChange = useCallback((nextVolume: number) => {
    const clamped = Math.max(0, Math.min(1, nextVolume));
    setState((prev) => ({
      ...prev,
      volume: clamped,
      muted: clamped > 0 ? false : prev.muted,
    }));
    void nativeBridge.emitRadioOverlayAction({
      type: "set_volume",
      volume: clamped,
    });
  }, []);

  const handleToggleMute = useCallback(() => {
    setState((prev) => ({ ...prev, muted: !prev.muted }));
    void nativeBridge.emitRadioOverlayAction({ type: "toggle_mute" });
  }, []);

  const handleToggleChannelMute = useCallback((roomId: string) => {
    setState((prev) => ({
      ...prev,
      channels: prev.channels.map((ch) =>
        ch.roomId === roomId ? { ...ch, muted: !ch.muted } : ch,
      ),
    }));
    void nativeBridge.emitRadioOverlayAction({
      type: "toggle_channel_mute",
      roomId,
    });
  }, []);

  const handleSetMode = useCallback((mode: "expanded" | "minimized") => {
    setState((prev) => ({ ...prev, mode }));
    void nativeBridge.emitRadioOverlayAction({ type: "set_mode", mode });
  }, []);

  const handleDismiss = useCallback(() => {
    void nativeBridge.emitRadioOverlayAction({ type: "dismiss" });
  }, []);

  const handleWheelVolume = useCallback(
    (e: ReactWheelEvent<HTMLElement>) => {
      e.preventDefault();
      const delta = e.deltaY < 0 ? 0.05 : -0.05;
      handleVolumeChange((state.muted ? 0 : state.volume) + delta);
    },
    [handleVolumeChange, state.muted, state.volume],
  );

  const handleDragPointerDown = useCallback(
    (e: ReactPointerEvent<HTMLElement>) => {
      if (e.button !== 0) return;
      const target = e.target as HTMLElement | null;
      if (target?.closest("button, input")) {
        return;
      }
      clearTrackTooltip();
      e.currentTarget.setPointerCapture(e.pointerId);
      draggingRef.current = true;
      void nativeBridge.startRadioOverlayDrag();
    },
    [clearTrackTooltip],
  );

  const handleDragPointerMove = useCallback(() => {
    if (!draggingRef.current || dragRafRef.current !== null) return;
    dragRafRef.current = window.requestAnimationFrame(() => {
      dragRafRef.current = null;
      if (draggingRef.current) {
        void nativeBridge.updateRadioOverlayDrag();
      }
    });
  }, []);

  const handleDragPointerUp = useCallback(
    (e: ReactPointerEvent<HTMLElement>) => {
      if (draggingRef.current) {
        draggingRef.current = false;
        if (dragRafRef.current !== null) {
          window.cancelAnimationFrame(dragRafRef.current);
          dragRafRef.current = null;
        }
        try {
          e.currentTarget.releasePointerCapture(e.pointerId);
        } catch {
          // Ignore if already released.
        }
        void nativeBridge.endRadioOverlayDrag();
      }
    },
    [],
  );

  const volumePct = Math.round((state.muted ? 0 : state.volume) * 100);
  const sliderStyle = {
    "--control-value": String(volumePct),
    "--attr-min": "0",
    "--attr-max": "100",
  } as CSSProperties;

  const isMultiple = state.channels.length > 1;
  const primary = state.channels[0] ?? null;

  if (state.mode === "minimized") {
    return (
      <div
        className="hud-radio-pill"
        onWheel={handleWheelVolume}
        onPointerDown={handleDragPointerDown}
        onPointerMove={handleDragPointerMove}
        onPointerUp={handleDragPointerUp}
        onPointerCancel={handleDragPointerUp}
      >
        <div className="hud-radio-pill-inner">
          <span
            className={`hud-radio-dot${state.muted ? " is-muted" : ""}`}
            aria-hidden="true"
          />
          <button
            type="button"
            className="hud-radio-icon-btn"
            onClick={handleToggleMute}
            aria-label={state.muted ? "Odcisz radio" : "Wycisz radio"}
          >
            {renderVolumeIcon(state.muted, volumePct, 11)}
          </button>
          <span className="hud-radio-pill-label">
            {isMultiple
              ? `${state.channels.length}× FM`
              : primary?.roomName || "RADIO"}
          </span>
          <span className="hud-radio-pill-vol">{volumePct}%</span>
          <button
            type="button"
            className="hud-radio-icon-btn"
            onClick={() => handleSetMode("expanded")}
            aria-label="Rozwiń widget radia"
          >
            ▲
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="hud-radio-shell" onWheel={handleWheelVolume}>
      <div className="hud-radio-inner">
        <div
          className="hud-radio-dragbar"
          onPointerDown={handleDragPointerDown}
          onPointerMove={handleDragPointerMove}
          onPointerUp={handleDragPointerUp}
          onPointerCancel={handleDragPointerUp}
        >
          <div className="hud-radio-dragbar-left">
            <span
              className={`hud-radio-dot${state.muted ? " is-muted" : ""}`}
              aria-hidden="true"
            />
            <span className="hud-radio-tag">
              {isMultiple ? `${state.channels.length}× FM` : "FM LIVE"}
            </span>
            <span className="hud-radio-channel-title">
              {isMultiple
                ? "Aktywne stacje"
                : primary?.roomName || "Radio"}
            </span>
          </div>
          <div className="hud-radio-win-btns">
            <button
              type="button"
              className="hud-radio-icon-btn"
              onClick={() => handleSetMode("minimized")}
              aria-label="Zminimalizuj widget radia"
            >
              —
            </button>
            <button
              type="button"
              className="hud-radio-icon-btn is-close"
              onClick={handleDismiss}
              aria-label="Ukryj widget radia"
            >
              ×
            </button>
          </div>
        </div>

        <div className={`hud-radio-body${isMultiple ? " is-multiple" : ""}`}>
          {state.channels.length === 0 ? (
            <div className="hud-radio-empty">Brak aktywnych kanałów radiowych</div>
          ) : (
            state.channels.map((ch) => {
              const heading = formatRadioChannelHeading(
                ch.roomName,
                ch.stationName,
                isMultiple,
              );
              const trackText =
                ch.status === "error"
                  ? "Błąd połączenia"
                  : ch.status === "reconnecting"
                    ? "Ponawianie..."
                    : ch.trackTitle || "NA ŻYWO";
              const tooltipText =
                ch.status === "error" || ch.status === "reconnecting"
                  ? null
                  : ch.trackTitle;
              return (
                <div
                  key={ch.roomId}
                  className={`hud-radio-row${ch.muted ? " is-muted" : ""}`}
                >
                  <div className="hud-radio-row-text">
                    <div className="hud-radio-station">{heading}</div>
                    <div
                      className="hud-radio-track"
                      onPointerEnter={
                        tooltipText
                          ? (e) => scheduleTrackTooltip(e, tooltipText)
                          : undefined
                      }
                      onPointerLeave={clearTrackTooltip}
                    >
                      {trackText}
                    </div>
                  </div>
                  {isMultiple ? (
                    <button
                      type="button"
                      className={`hud-radio-icon-btn${ch.muted ? " is-muted" : ""}`}
                      onClick={() => handleToggleChannelMute(ch.roomId)}
                      aria-label={ch.muted ? "Odcisz tę stację" : "Wycisz tę stację"}
                    >
                      {ch.muted ? (
                        <VolumeMutedIcon size={11} />
                      ) : (
                        <VolumeOnIcon size={11} />
                      )}
                    </button>
                  ) : (
                    <div
                      className={`hud-radio-eq${
                        state.muted || ch.muted || ch.status !== "playing" ? " is-idle" : ""
                      }`}
                      aria-hidden="true"
                    >
                      <span />
                      <span />
                      <span />
                      <span />
                    </div>
                  )}
                </div>
              );
            })
          )}
        </div>

        <div className="hud-radio-controls">
          <button
            type="button"
            className={`hud-radio-icon-btn${state.muted ? " is-muted" : ""}`}
            onClick={handleToggleMute}
            aria-label={state.muted ? "Odcisz radio" : "Wycisz radio"}
          >
            {renderVolumeIcon(state.muted, volumePct, 12)}
          </button>
          <input
            type="range"
            className="hud-radio-slider"
            min={0}
            max={100}
            step={1}
            value={volumePct}
            aria-label="Głośność radia"
            aria-valuetext={`${volumePct}%`}
            style={sliderStyle}
            onChange={(e) => handleVolumeChange(Number(e.target.value) / 100)}
          />
          <span className="hud-radio-vol-pct">{volumePct}%</span>
        </div>
      </div>

      {trackTooltip && (
        <div
          className={`hud-radio-track-tooltip${trackTooltip.placeBelow ? " is-below" : ""}`}
          style={{ top: trackTooltip.top }}
          role="tooltip"
        >
          {trackTooltip.text}
        </div>
      )}
    </div>
  );
}

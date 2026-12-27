import { useCallback, useEffect, useRef, useState } from "react";
import type { PointerEvent as ReactPointerEvent, ReactNode } from "react";
import type { ActivePresenceStatus } from "@media-share/shared";
import { soundEffects } from "../../services/soundEffects";
import { loadAntennaState, saveAntennaState } from "../../services/storage";
import {
  ANTENNA_DEFAULT_MAST_HEIGHT,
  ANTENNA_MAX_MAST_HEIGHT,
  ANTENNA_TOP_ZONE_HEIGHT,
  antennaMountPosition,
  antennaTotalHeight,
  clampAntennaMastHeight,
  clampAntennaPosition,
  isNearAntennaMount,
  type AntennaState,
} from "../../utils/antenna";
import type { WsConnectionStatus } from "../../services/wsClient";
import { nativeBridge } from "../../services/nativeBridge";
import { isAndroidMobile } from "../../services/platform";
import { LedPip } from "./LedPip";
import { MobileHardwareSwitches } from "./MobileHardwareSwitches";
import { PlutometerGauge } from "./PlutometerGauge";
import { TactileKey } from "./TactileKey";

const MIN_TOP_ZONE_HEIGHT = 58;

function computeTopZoneHeight(state: AntennaState): number {
  if (state.detached) {
    return MIN_TOP_ZONE_HEIGHT;
  }
  return Math.max(
    MIN_TOP_ZONE_HEIGHT,
    Math.min(ANTENNA_TOP_ZONE_HEIGHT, antennaTotalHeight(state.mastHeight) + 8),
  );
}

type ResizeDirection =
  | "East"
  | "North"
  | "NorthEast"
  | "NorthWest"
  | "South"
  | "SouthEast"
  | "SouthWest"
  | "West";

export interface WalkieTalkieShellProps {
  wsStatus: WsConnectionStatus;
  clockRttMs: number;
  isPlaying: boolean;
  isAdmin: boolean;
  hasActiveRoom: boolean;
  nudgeCooldownSec: number;
  nudgeBusy: boolean;
  volume: number;
  muted: boolean;
  sfxVolume: number;
  presence: ActivePresenceStatus;
  onSendNudge: () => void;
  onOpenSettings: () => void;
  onOpenAccount: () => void;
  onVolumeChange: (volume: number) => void;
  onToggleMute: () => void;
  onSfxVolumeChange: (sfxVolume: number) => void;
  onTogglePresence: () => void;
  onKnobOsd?: (text: string) => void;
  androidOverlayEnabled?: boolean;
  androidOverlayPermitted?: boolean;
  androidRadioActive?: boolean;
  onToggleAndroidOverlay?: () => void;
  onToggleAndroidRadioPower?: () => void;
  modalOverlay?: ReactNode;
  sideActions?: ReactNode;
  rightMidAction?: ReactNode;
  sideLedState?: {
    ack?: boolean;
    call?: boolean;
    sub?: boolean;
    repeat?: boolean;
    repeatDisabled?: boolean;
  };
  children: ReactNode;
}

function isTauriEnvironment(): boolean {
  return typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
}

async function handleWindowMinimize(): Promise<void> {
  if (!isTauriEnvironment()) {
    return;
  }
  try {
    const { getCurrentWindow } = await import("@tauri-apps/api/window");
    await getCurrentWindow().minimize();
  } catch {
    // Gracefully no-op outside Tauri or if window action is unavailable.
  }
}

async function handleWindowClose(): Promise<void> {
  if (!isTauriEnvironment()) {
    return;
  }
  try {
    const { getCurrentWindow } = await import("@tauri-apps/api/window");
    await getCurrentWindow().close();
  } catch {
    // Gracefully no-op outside Tauri or if window action is unavailable.
  }
}

function handleStartResize(
  e: ReactPointerEvent<HTMLDivElement>,
  direction: ResizeDirection,
): void {
  if (e.button !== 0 || !isTauriEnvironment()) {
    return;
  }
  e.preventDefault();
  void (async () => {
    try {
      const { getCurrentWindow } = await import("@tauri-apps/api/window");
      await getCurrentWindow().startResizeDragging(direction);
    } catch {
      // Gracefully no-op outside Tauri or if resize-dragging is unavailable.
    }
  })();
}

interface RotaryKnobProps {
  label: string;
  value: number; // 0..1
  muted?: boolean;
  tooltip: string;
  onChange: (nextValue: number) => void;
  onDoubleClick: () => void;
}

const SNAP_OFF_THRESHOLD = 0.005;
const UNMUTE_LAND_VALUE = 0.01;
const BREAKAWAY_PX = 20;

function RotaryKnob({
                      label,
                      value,
                      muted = false,
                      tooltip,
                      onChange,
                      onDoubleClick,
                    }: RotaryKnobProps) {
  const dragRef = useRef<{
    anchorX: number;
    anchorVal: number;
    inDetent: boolean;
    lastVal: number;
  } | null>(null);

  const [tensionPct, setTensionPct] = useState(0);

  const effectiveValue = muted ? 0 : Math.max(0, Math.min(1, value));
  const isOff = muted || effectiveValue <= 0.001;

  const indicatorLeftPct = isOff
    ? 10 + tensionPct
    : 22 +
    Math.max(0, (effectiveValue - 0.01) / 0.99) *
    68;

  return (
    <button
      type="button"
      className="hw-wt-rotary-knob"
      aria-label={label}
      title={tooltip}
      onWheel={(e) => {
        e.preventDefault();
        if (e.deltaY < 0) {
          const next = isOff
            ? UNMUTE_LAND_VALUE
            : effectiveValue < 0.1
              ? Math.min(0.1, Math.round((effectiveValue + 0.01) * 100) / 100)
              : Math.min(1, Math.round((effectiveValue + 0.05) * 20) / 20);
          if (next === effectiveValue && !isOff) {
            return;
          }
          if (isOff) {
            soundEffects.playDetentClick();
            void nativeBridge.triggerHaptic("click");
          }
          onChange(next);
        } else {
          if (isOff) {
            return;
          }
          const rawNext =
            effectiveValue <= 0.101
              ? Math.round((effectiveValue - 0.01) * 100) / 100
              : Math.max(0.1, Math.round((effectiveValue - 0.05) * 20) / 20);
          const next = rawNext <= SNAP_OFF_THRESHOLD ? 0 : rawNext;
          if (next === 0) {
            soundEffects.playDetentClick();
            void nativeBridge.triggerHaptic("click");
          }
          onChange(next);
        }
      }}
      onPointerDown={(e) => {
        if (e.button !== 0) {
          return;
        }
        e.preventDefault();
        e.currentTarget.setPointerCapture(e.pointerId);
        dragRef.current = {
          anchorX: e.clientX,
          anchorVal: effectiveValue,
          inDetent: isOff,
          lastVal: effectiveValue,
        };
        setTensionPct(0);
      }}
      onPointerMove={(e) => {
        const drag = dragRef.current;
        if (!drag) {
          return;
        }

        if (drag.inDetent) {
          const pullPx = e.clientX - drag.anchorX;

          if (pullPx <= 0) {
            drag.anchorX = e.clientX;
            setTensionPct(0);
            return;
          }

          if (pullPx < BREAKAWAY_PX) {
            const progress = pullPx / BREAKAWAY_PX;
            setTensionPct(Math.pow(progress, 0.7) * 4.5);
            return;
          }

          drag.inDetent = false;
          drag.anchorX = e.clientX;
          drag.anchorVal = UNMUTE_LAND_VALUE;
          drag.lastVal = UNMUTE_LAND_VALUE;
          setTensionPct(0);
          soundEffects.playDetentClick();
          void nativeBridge.triggerHaptic("click");
          onChange(UNMUTE_LAND_VALUE);
          return;
        }

        const dx = e.clientX - drag.anchorX;
        const raw = drag.anchorVal + dx / 150;

        if (raw <= -0.05) {
          drag.inDetent = true;
          drag.anchorX = e.clientX;
          drag.anchorVal = 0;
          drag.lastVal = 0;
          setTensionPct(0);
          soundEffects.playDetentClick();
          void nativeBridge.triggerHaptic("click");
          onChange(0);
          return;
        }

        const next =
          raw <= 0.015
            ? 0.01
            : Math.max(0.01, Math.min(1, Math.round(raw * 100) / 100));
        if (next === drag.lastVal) {
          return;
        }
        drag.lastVal = next;
        onChange(next);
      }}
      onPointerUp={(e) => {
        if (dragRef.current) {
          dragRef.current = null;
          setTensionPct(0);
          if (e.currentTarget.hasPointerCapture(e.pointerId)) {
            e.currentTarget.releasePointerCapture(e.pointerId);
          }
        }
      }}
      onPointerCancel={() => {
        dragRef.current = null;
        setTensionPct(0);
      }}
      onDoubleClick={(e) => {
        e.preventDefault();
        setTensionPct(0);
        soundEffects.playDetentClick();
        onDoubleClick();
      }}
    >
      <div className="hw-wt-knob-barrel">
        <div className="hw-wt-knob-knurl" aria-hidden="true" />
        <div className="hw-wt-knob-track" aria-hidden="true">
          <span className="hw-wt-knob-detent" />
          <span
            className={`hw-wt-knob-indicator${
              isOff ? " hw-wt-knob-indicator--off" : ""
            }${tensionPct > 0 ? " hw-wt-knob-indicator--straining" : ""}`}
            style={{ left: `${indicatorLeftPct}%` }}
          />
        </div>
      </div>
      <div className="hw-wt-knob-base" />
    </button>
  );
}

export function WalkieTalkieShell({
  wsStatus,
  clockRttMs,
  isPlaying,
  isAdmin,
  hasActiveRoom,
  nudgeCooldownSec,
  nudgeBusy,
  volume,
  muted,
  sfxVolume,
  presence,
  onSendNudge,
  onOpenSettings,
  onOpenAccount,
  onVolumeChange,
  onToggleMute,
  onSfxVolumeChange,
  onTogglePresence,
  onKnobOsd,
  androidOverlayEnabled = true,
  androidOverlayPermitted = false,
  androidRadioActive = true,
  onToggleAndroidOverlay,
  onToggleAndroidRadioPower,
  modalOverlay,
  sideActions,
  rightMidAction,
  sideLedState,
  children,
}: WalkieTalkieShellProps) {
  const isAndroid = isAndroidMobile();
  const lastNonZeroSfxRef = useRef<number>(sfxVolume > 0.01 ? sfxVolume : 0.6);
  if (sfxVolume > 0.01) {
    lastNonZeroSfxRef.current = sfxVolume;
  }

  const shellRef = useRef<HTMLDivElement | null>(null);
  const [antenna, setAntenna] = useState<AntennaState>(() => loadAntennaState());
  const antennaRef = useRef(antenna);
  antennaRef.current = antenna;
  const [committedTopZoneHeight, setCommittedTopZoneHeight] = useState<number>(
    () => (isAndroid ? MIN_TOP_ZONE_HEIGHT : computeTopZoneHeight(antenna)),
  );
  const TOP_ZONE_SESSION_KEY = "msc:main_window_top_zone_px";
  const prevTopZoneHeightRef = useRef<number>(
    (() => {
      try {
        const raw = window.sessionStorage.getItem(TOP_ZONE_SESSION_KEY);
        const parsed = raw !== null ? Number(raw) : Number.NaN;
        if (Number.isFinite(parsed) && parsed > 0) {
          return parsed;
        }
      } catch {
        // Ignore sessionStorage errors.
      }
      return ANTENNA_TOP_ZONE_HEIGHT;
    })(),
  );

  const commitTopZoneHeight = (nextHeight: number) => {
    if (isAndroid) {
      return;
    }
    setCommittedTopZoneHeight(nextHeight);
    const prev = prevTopZoneHeightRef.current;
    if (prev === nextHeight) {
      return;
    }
    const delta = nextHeight - prev;
    prevTopZoneHeightRef.current = nextHeight;
    try {
      window.sessionStorage.setItem(TOP_ZONE_SESSION_KEY, String(nextHeight));
    } catch {
      // Ignore sessionStorage errors.
    }
    void nativeBridge.setMainWindowTopZoneHeight(delta, nextHeight);
  };

  // Sync window height once on initial mount if saved antenna state differs from default.
  useEffect(() => {
    if (isAndroid) {
      return;
    }
    commitTopZoneHeight(computeTopZoneHeight(antennaRef.current));
  }, [isAndroid]);
  const antennaDragRef = useRef<{
    mode: "extend" | "move";
    pointerId: number;
    startX: number;
    startY: number;
    startMastHeight: number;
    startPosX: number;
    startPosY: number;
  } | null>(null);
  const antennaRafRef = useRef<number | null>(null);
  const pendingAntennaRef = useRef<Partial<Pick<AntennaState, "mastHeight" | "x" | "y">> | null>(
    null,
  );

  const flushPendingAntenna = () => {
    if (antennaRafRef.current !== null) {
      window.cancelAnimationFrame(antennaRafRef.current);
      antennaRafRef.current = null;
    }
    const patch = pendingAntennaRef.current;
    pendingAntennaRef.current = null;
    if (!patch) {
      return;
    }
    const current = antennaRef.current;
    if (
      (patch.mastHeight === undefined || patch.mastHeight === current.mastHeight) &&
      (patch.x === undefined || patch.x === current.x) &&
      (patch.y === undefined || patch.y === current.y)
    ) {
      return;
    }
    updateAntenna((prev) => ({ ...prev, ...patch }));
  };

  const scheduleAntennaPatch = (
    patch: Partial<Pick<AntennaState, "mastHeight" | "x" | "y">>,
  ) => {
    pendingAntennaRef.current = { ...pendingAntennaRef.current, ...patch };
    if (antennaRafRef.current !== null) {
      return;
    }
    antennaRafRef.current = window.requestAnimationFrame(() => {
      antennaRafRef.current = null;
      flushPendingAntenna();
    });
  };

  useEffect(() => {
    return () => {
      if (antennaRafRef.current !== null) {
        window.cancelAnimationFrame(antennaRafRef.current);
        antennaRafRef.current = null;
      }
    };
  }, []);

  const updateAntenna = (updater: (prev: AntennaState) => AntennaState) => {
    const next = updater(antennaRef.current);
    antennaRef.current = next;
    setAntenna(next);
    return next;
  };

  const toggleAntennaDetached = () => {
    if (isAndroid) {
      return;
    }
    const current = antennaRef.current;
    const mount = antennaMountPosition(current.mastHeight);
    const next: AntennaState = current.detached
      ? { ...current, detached: false, x: mount.x, y: mount.y }
      : { ...current, detached: true, x: mount.x, y: mount.y };
    updateAntenna(() => next);
    commitTopZoneHeight(computeTopZoneHeight(next));
    saveAntennaState(next);
    soundEffects.playDetentClick();
    onKnobOsd?.(
      next.detached
        ? "Antena odkręcona — przeciągnij ją"
        : "Antena przykręcona",
    );
  };

  const handleAntennaPointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (isAndroid || event.button !== 0) {
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    event.currentTarget.setPointerCapture(event.pointerId);
    const current = antennaRef.current;
    antennaDragRef.current = {
      mode: current.detached ? "move" : "extend",
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      startMastHeight: current.mastHeight,
      startPosX: current.x,
      startPosY: current.y,
    };
  };

  const handleAntennaPointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    const drag = antennaDragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) {
      return;
    }
    const current = antennaRef.current;
    if (drag.mode === "extend") {
      const nextHeight = clampAntennaMastHeight(
        drag.startMastHeight + (drag.startY - event.clientY),
      );
      if (nextHeight !== current.mastHeight) {
        scheduleAntennaPatch({ mastHeight: nextHeight });
      }
      return;
    }
    const rect = shellRef.current?.getBoundingClientRect();
    const viewportWidth =
      rect?.width ?? (typeof window !== "undefined" ? window.innerWidth : 500);
    const viewportHeight =
      rect?.height ?? (typeof window !== "undefined" ? window.innerHeight : 1000);
    const rawX = drag.startPosX + (event.clientX - drag.startX);
    const rawY = drag.startPosY + (event.clientY - drag.startY);
    const position = clampAntennaPosition(
      rawX,
      rawY,
      viewportWidth,
      viewportHeight,
      current.mastHeight,
    );
    if (position.x !== current.x || position.y !== current.y) {
      scheduleAntennaPatch({ x: position.x, y: position.y });
    }
  };

  const handleAntennaPointerEnd = (event: ReactPointerEvent<HTMLDivElement>) => {
    const drag = antennaDragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) {
      return;
    }
    flushPendingAntenna();
    antennaDragRef.current = null;
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
    const current = antennaRef.current;
    let next = current;
    if (drag.mode === "move" && current.detached) {
      if (isNearAntennaMount(current.x, current.y, current.mastHeight)) {
        const mount = antennaMountPosition(current.mastHeight);
        next = { ...current, detached: false, x: mount.x, y: mount.y };
        soundEffects.playDetentClick();
        onKnobOsd?.("Antena przykręcona");
      }
    } else if (drag.mode === "extend" && current.mastHeight !== drag.startMastHeight) {
      soundEffects.playDetentClick();
      onKnobOsd?.(
        `Antena: ${Math.round((current.mastHeight / ANTENNA_MAX_MAST_HEIGHT) * 100)}%`,
      );
    }
    if (next !== current) {
      updateAntenna(() => next);
    }
    commitTopZoneHeight(computeTopZoneHeight(next));
    saveAntennaState(next);
  };

  const handleAntennaDoubleClick = (event: React.MouseEvent<HTMLDivElement>) => {
    if (isAndroid) {
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    const current = antennaRef.current;
    if (current.detached) {
      toggleAntennaDetached();
      return;
    }
    const nextHeight =
      current.mastHeight >= ANTENNA_MAX_MAST_HEIGHT - 2
        ? ANTENNA_DEFAULT_MAST_HEIGHT
        : ANTENNA_MAX_MAST_HEIGHT;
    const next = { ...current, mastHeight: nextHeight };
    updateAntenna(() => next);
    commitTopZoneHeight(computeTopZoneHeight(next));
    saveAntennaState(next);
    soundEffects.playDetentClick();
    onKnobOsd?.(
      nextHeight >= ANTENNA_MAX_MAST_HEIGHT - 2
        ? "Antena maksymalnie wysunięta"
        : "Antena schowana",
    );
  };

  const handleAntennaKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (isAndroid) {
      return;
    }
    if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      toggleAntennaDetached();
      return;
    }
    if (event.key === "ArrowUp" || event.key === "ArrowDown") {
      event.preventDefault();
      const current = antennaRef.current;
      const delta = event.key === "ArrowUp" ? 8 : -8;
      const next = {
        ...current,
        mastHeight: clampAntennaMastHeight(current.mastHeight + delta),
      };
      updateAntenna(() => next);
      commitTopZoneHeight(computeTopZoneHeight(next));
      saveAntennaState(next);
    }
  };

  useEffect(() => {
    const clampDetachedAntenna = () => {
      const current = antennaRef.current;
      if (!current.detached) {
        return;
      }
      const rect = shellRef.current?.getBoundingClientRect();
      const width = rect?.width ?? window.innerWidth;
      const height = rect?.height ?? window.innerHeight;
      const position = clampAntennaPosition(
        current.x,
        current.y,
        width,
        height,
        current.mastHeight,
      );
      if (position.x !== current.x || position.y !== current.y) {
        const next = { ...current, ...position };
        antennaRef.current = next;
        setAntenna(next);
        saveAntennaState(next);
      }
    };
    window.addEventListener("resize", clampDetachedAntenna);
    return () => window.removeEventListener("resize", clampDetachedAntenna);
  }, []);

  const antennaLedState = isPlaying
    ? "amber"
    : wsStatus === "connected"
      ? "green"
      : wsStatus === "connecting"
        ? "amber"
        : "off";

  const connectionTelemetry =
    wsStatus === "connected"
      ? `Połączono · ${clockRttMs}ms`
      : wsStatus === "connecting"
        ? "Łączenie..."
        : "Rozłączono";

  const volumePct = muted ? 0 : Math.round(volume * 100);
  const sfxPct = Math.round(sfxVolume * 100);
  const pttDisabled = !hasActiveRoom || nudgeCooldownSec > 0 || nudgeBusy;
  const bodyWrapRef = useRef<HTMLDivElement | null>(null);
  const triggerSideButton = useCallback((selector: string) => {
    const btn = bodyWrapRef.current?.querySelector<HTMLButtonElement>(selector);
    if (btn && !btn.disabled) {
      btn.click();
    }
  }, []);

  const isAntennaDetached = !isAndroid && antenna.detached;

  const renderAntenna = (floating: boolean) => (
    <div
      className={`hw-wt-antenna${
        floating ? " hw-wt-antenna--floating" : ""
      }`}
      style={floating ? { left: antenna.x, top: antenna.y } : undefined}
      role={isAndroid ? undefined : "button"}
      tabIndex={isAndroid ? -1 : 0}
      aria-label={
        isAndroid
          ? "Antena — status połączenia"
          : "Antena — przeciągnij w górę lub w dół, aby wysunąć albo schować; PPM, aby odkręcić lub przykręcić"
      }
      title={
        isAndroid
          ? connectionTelemetry
          : `${connectionTelemetry} · Przeciągnij: wysuń/schowaj · 2× klik: maks./domyślna · PPM: ${
              antenna.detached ? "przykręć" : "odkręć"
            } antenę`
      }
      onPointerDown={handleAntennaPointerDown}
      onPointerMove={handleAntennaPointerMove}
      onPointerUp={handleAntennaPointerEnd}
      onPointerCancel={handleAntennaPointerEnd}
      onContextMenu={(event) => {
        event.preventDefault();
        event.stopPropagation();
        if (!isAndroid) {
          toggleAntennaDetached();
        }
      }}
      onDoubleClick={handleAntennaDoubleClick}
      onKeyDown={handleAntennaKeyDown}
    >
      <div className="hw-wt-antenna-tip">
        <LedPip
          state={antennaLedState}
          pulse={isPlaying || wsStatus === "connecting"}
          label="Status anteny"
        />
      </div>
      <div
        className="hw-wt-antenna-mast"
        style={{ height: antenna.mastHeight }}
        aria-hidden="true"
      />
      <div className="hw-wt-antenna-strain" aria-hidden="true" />
      <div className="hw-wt-antenna-collar" aria-hidden="true" />
    </div>
  );

  return (
    <div className="hw-wt-shell" ref={shellRef}>
      {/* Top transparent zone: height commits only on pointer release / toggle / mount */}
      <div
        className="hw-wt-top-zone"
        style={isAndroid ? undefined : { height: committedTopZoneHeight }}
      >
        {isAntennaDetached ? (
          <div className="hw-wt-antenna-socket" aria-hidden="true" />
        ) : (
          renderAntenna(false)
        )}

        <div className="hw-wt-knobs-group">
          <RotaryKnob
            label="Główna głośność (MASTER)"
            value={volume}
            muted={muted}
            tooltip={`MASTER: ${volumePct}% — główna głośność wszystkiego (radio, video, SFX, TTS); 2× klik wycisz`}
            onChange={(next) => {
              onVolumeChange(next);
              onKnobOsd?.(`Master: ${Math.round(next * 100)}%`);
            }}
            onDoubleClick={() => {
              onToggleMute();
              const nextMuted = !muted;
              onKnobOsd?.(
                nextMuted
                  ? "Master: Wyciszono"
                  : `Master: ${Math.round(volume * 100)}%`,
              );
            }}
          />

          <RotaryKnob
            label="Efekty SFX"
            value={sfxVolume}
            muted={sfxVolume <= 0.005}
            tooltip={`SFX: ${sfxPct}% (kółko / przeciągnij / 2× klik wycisz)`}
            onChange={(next) => {
              onSfxVolumeChange(next);
              onKnobOsd?.(`SFX: ${Math.round(next * 100)}%`);
            }}
            onDoubleClick={() => {
              const next = sfxVolume > 0.01 ? 0 : lastNonZeroSfxRef.current;
              onSfxVolumeChange(next);
              onKnobOsd?.(`SFX: ${Math.round(next * 100)}%`);
            }}
          />

        </div>
      </div>

      {/* Unified sculpted polymer DMR body + true side-profile left overmold & right DND/Repeat rail */}
      <div className="hw-wt-body-wrap" ref={bodyWrapRef}>
        {/* Left Outer Rail: Rugged Rubber Overmold (PTT + ACK/CALL Rocker + SUB Dome) */}
        <div className="hw-wt-left-rail">
          <div className="hw-wt-side-overmold">
            <button
              type="button"
              className="hw-wt-side-ptt"
              disabled={pttDisabled}
              onClick={onSendNudge}
              aria-label="Szturchnij"
              title={
                nudgeCooldownSec > 0
                  ? `Szturchnij (odczekaj ${nudgeCooldownSec}s)`
                  : "Szturchnij (PTT)"
              }
            >
              <span className="hw-wt-side-ptt-cap" aria-hidden="true" />
            </button>
            {sideActions}
          </div>

          <div className="hw-wt-bumper hw-wt-bumper--left" aria-hidden="true" />
        </div>

        <div className="hw-wt-chassis">
          {/* Continuous top drag region covering top padding, VOL/SFX shoulder row, gap, and Media Share bar */}
          <div
            data-tauri-drag-region
            style={{
              margin: "-6px -12px 0",
              padding: "6px 12px 0",
              display: "flex",
              flexDirection: "column",
              gap: 8,
              flexShrink: 0,
              cursor: "grab",
            }}
          >
            {/* Micro-Silkscreen Shoulder Markings Directly Beneath VOL / SFX Knobs */}
            <div
              data-tauri-drag-region
              style={{
                height: 11,
                display: "flex",
                alignItems: "center",
                justifyContent: "flex-end",
                paddingRight: 10,
                gap: 14,
                flexShrink: 0,
                cursor: "grab",
              }}
            >
              <span
                data-tauri-drag-region
                className="hw-silkscreen"
                style={{
                  width: 44,
                  textAlign: "center",
                  fontSize: 8,
                  letterSpacing: "0.14em",
                  color: muted ? "#d43f35" : "#8b939c",
                }}
              >
                MASTER
              </span>
              <span
                data-tauri-drag-region
                className="hw-silkscreen"
                style={{
                  width: 44,
                  textAlign: "center",
                  fontSize: 8,
                  letterSpacing: "0.14em",
                  color: sfxVolume <= 0.005 ? "#d43f35" : "#8b939c",
                }}
              >
                SFX
              </span>
            </div>

            {/* Slim Top Title Bar (Window Drag Region) */}
            <header
              data-tauri-drag-region
              style={{
                height: 30,
                padding: "0 2px",
                display: "flex",
                alignItems: "center",
                justifyContent: "space-between",
                gap: 6,
                minWidth: 0,
                overflow: "hidden",
                flexShrink: 0,
                cursor: "grab",
              }}
            >
              <span
                data-tauri-drag-region
                className="hw-silkscreen hw-wt-title-brand"
                style={{
                  color: "#c8d0d8",
                  fontSize: 10,
                  letterSpacing: "0.08em",
                  whiteSpace: "nowrap",
                  flexShrink: 0,
                }}
              >
                Media Share
              </span>

              <PlutometerGauge />

              <div
                style={{
                  display: "flex",
                  alignItems: "center",
                  gap: 3,
                  flexShrink: 0,
                }}
              >
                <TactileKey
                  type="button"
                  variant="default"
                  onClick={onOpenSettings}
                  style={{
                    minHeight: 24,
                    minWidth: 26,
                    padding: "0 6px",
                    fontSize: 12,
                    lineHeight: 1,
                  }}
                  aria-label="Ustawienia"
                  title={isAdmin ? "Ustawienia / Admin" : "Ustawienia"}
                >
                  ⚙
                </TactileKey>

                <TactileKey
                  type="button"
                  variant="default"
                  onClick={onOpenAccount}
                  style={{
                    minHeight: 24,
                    minWidth: 26,
                    padding: "0 6px",
                    fontSize: 12,
                    lineHeight: 1,
                    display: "inline-flex",
                    alignItems: "center",
                    justifyContent: "center",
                  }}
                  aria-label="Konto i awatar"
                  title="Konto i awatar"
                >
                  <svg
                    width="12"
                    height="12"
                    viewBox="0 0 16 16"
                    fill="none"
                    aria-hidden="true"
                  >
                    <circle
                      cx="8"
                      cy="5.2"
                      r="3"
                      stroke="currentColor"
                      strokeWidth="1.6"
                    />
                    <path
                      d="M2.6 13.8C3.2 11 5.3 9.5 8 9.5C10.7 9.5 12.8 11 13.4 13.8"
                      stroke="currentColor"
                      strokeWidth="1.6"
                      strokeLinecap="round"
                    />
                  </svg>
                </TactileKey>

                {isAndroid ? (
                  <MobileHardwareSwitches
                    androidOverlayEnabled={androidOverlayEnabled}
                    androidOverlayPermitted={androidOverlayPermitted}
                    androidRadioActive={androidRadioActive}
                    presence={presence}
                    onToggleAndroidOverlay={onToggleAndroidOverlay}
                    onToggleAndroidRadioPower={onToggleAndroidRadioPower}
                  />
                ) : (
                  <>
                    <TactileKey
                      type="button"
                      variant="default"
                      onClick={() => void handleWindowMinimize()}
                      style={{
                        minHeight: 24,
                        minWidth: 24,
                        padding: "0 6px",
                        fontSize: 11,
                        lineHeight: 1,
                      }}
                      aria-label="Minimalizuj okno"
                      title="Minimalizuj"
                    >
                      _
                    </TactileKey>

                    <TactileKey
                      type="button"
                      variant="danger"
                      onClick={() => void handleWindowClose()}
                      style={{
                        minHeight: 24,
                        minWidth: 24,
                        padding: "0 6px",
                        fontSize: 12,
                        lineHeight: 1,
                      }}
                      aria-label="Zamknij okno"
                      title="Zamknij"
                    >
                      ×
                    </TactileKey>
                  </>
                )}
              </div>
            </header>
          </div>

          {/* Unified Handheld Transceiver Interior */}
          <div
            style={{
              flex: 1,
              minWidth: 0,
              minHeight: 0,
              display: "flex",
              flexDirection: "column",
              gap: 8,
              position: "relative",
            }}
          >
            {isAndroid && (
              <div className="hw-wt-mobile-action-bar" role="toolbar" aria-label="Szybkie klawisze radia">
                <button
                  type="button"
                  className="hw-wt-mobile-ptt"
                  disabled={pttDisabled}
                  onClick={() => {
                    void nativeBridge.triggerHaptic("heavy");
                    onSendNudge();
                  }}
                  aria-label="Szturchnij"
                >
                  <span>PTT</span>
                </button>
                <div className="hw-wt-mobile-side-wrap">{sideActions}</div>
                {rightMidAction && (
                  <div className="hw-wt-mobile-replay-wrap">{rightMidAction}</div>
                )}
                <button
                  type="button"
                  className={`hw-wt-mobile-dnd${presence === "afk" ? " is-active" : ""}`}
                  onClick={() => {
                    void nativeBridge.triggerHaptic("click");
                    onTogglePresence();
                  }}
                  aria-label={presence === "online" ? "Dostępny" : "Nie przeszkadzać (DND)"}
                  aria-pressed={presence === "afk"}
                >
                  <LedPip state={presence === "afk" ? "red" : "green"} />
                  <span>DND</span>
                </button>
              </div>
            )}
            {children}
          </div>

          {/* Left front-bezel etched silkscreen (strictly above chassis edge, buttons stay behind) */}
          <button
            type="button"
            tabIndex={-1}
            className="hw-wt-chassis-silk hw-wt-chassis-silk--left hw-wt-chassis-silk--ptt"
            aria-hidden="true"
            onClick={() => triggerSideButton(".hw-wt-side-ptt")}
          >
            PTT
          </button>
          <button
            type="button"
            tabIndex={-1}
            className="hw-wt-chassis-silk hw-wt-chassis-silk--left hw-wt-chassis-silk--ack"
            aria-hidden="true"
            onClick={() => triggerSideButton(".hw-side-rocker-half--top")}
          >
            <LedPip state={sideLedState?.ack ? "green" : "off"} pulse={Boolean(sideLedState?.ack)} />
            <span>ACK</span>
          </button>
          <button
            type="button"
            tabIndex={-1}
            className="hw-wt-chassis-silk hw-wt-chassis-silk--left hw-wt-chassis-silk--call"
            aria-hidden="true"
            onClick={() => triggerSideButton(".hw-side-rocker-half--bot")}
          >
            <LedPip state={sideLedState?.call ? "amber" : "off"} pulse={Boolean(sideLedState?.call)} />
            <span>CALL</span>
          </button>
          <button
            type="button"
            tabIndex={-1}
            className="hw-wt-chassis-silk hw-wt-chassis-silk--left hw-wt-chassis-silk--sub"
            aria-hidden="true"
            onClick={() => triggerSideButton(".hw-side-sub")}
          >
            <LedPip state={sideLedState?.sub ? "red" : "off"} pulse={Boolean(sideLedState?.sub)} />
            <span>SUB</span>
          </button>

          <button
            type="button"
            tabIndex={-1}
            className={`hw-wt-dnd-silkscreen${
              presence === "afk" ? " hw-wt-dnd-silkscreen--active" : ""
            }`}
            aria-hidden="true"
            onClick={() => triggerSideButton(".hw-wt-dnd")}
          >
            DND
          </button>

          <button
            type="button"
            tabIndex={-1}
            className={`hw-wt-repeat-silkscreen${
              sideLedState?.repeatDisabled ? " hw-wt-repeat-silkscreen--dim" : ""
            }`}
            aria-hidden="true"
            onClick={() => triggerSideButton(".hw-wt-right-repeat")}
          >
            <LedPip state={sideLedState?.repeat ? "green" : "off"} />
            <svg
              className="hw-wt-repeat-silk-icon"
              viewBox="0 0 16 16"
              fill="none"
              stroke="currentColor"
              strokeWidth="2.1"
              strokeLinecap="round"
              strokeLinejoin="round"
            >
              <path d="M13 8a5 5 0 1 1-1.6-3.7" />
              <path d="M13.2 2.6v3.2H10" />
            </svg>
            <span>REPEAT</span>
          </button>

          {modalOverlay}
        </div>

        {/* Right Outer Rail: True Side-Profile Mute/DND Slide Switch */}
        <div className="hw-wt-right-rail">
          <button
            type="button"
            className={`hw-wt-dnd${
              presence === "afk" ? " hw-wt-dnd--active" : ""
            }`}
            onClick={() => {
              void nativeBridge.triggerHaptic("click");
              onTogglePresence();
            }}
            aria-label={presence === "online" ? "Dostępny" : "Nie przeszkadzać (DND)"}
            aria-pressed={presence === "afk"}
            title={`${
              presence === "online" ? "Dostępny (DND wył.)" : "Nie przeszkadzać (DND wł.)"
            } · ${connectionTelemetry}`}
          >
            <span className="hw-wt-dnd-collar" aria-hidden="true">
              <span className="hw-wt-dnd-armed" />
              <span className="hw-wt-dnd-lug">
                <span className="hw-wt-dnd-stem" />
                <span className="hw-wt-dnd-cap" />
              </span>
            </span>
          </button>

          <div className="hw-wt-bumper hw-wt-bumper--right hw-wt-bumper--right-upper" aria-hidden="true" />
          {rightMidAction}
          <div className="hw-wt-bumper hw-wt-bumper--right hw-wt-bumper--right-lower" aria-hidden="true" />
        </div>

        {/* Invisible native resize grips positioned along the visible chassis/bumper borders */}
        <div
          className="hw-wt-resize-grip hw-wt-resize-grip--west-top"
          aria-hidden="true"
          onPointerDown={(e) => handleStartResize(e, "West")}
        />
        <div
          className="hw-wt-resize-grip hw-wt-resize-grip--west-bottom"
          aria-hidden="true"
          onPointerDown={(e) => handleStartResize(e, "West")}
        />
        <div
          className="hw-wt-resize-grip hw-wt-resize-grip--east-top"
          aria-hidden="true"
          onPointerDown={(e) => handleStartResize(e, "East")}
        />
        <div
          className="hw-wt-resize-grip hw-wt-resize-grip--east-bottom"
          aria-hidden="true"
          onPointerDown={(e) => handleStartResize(e, "East")}
        />
        <div
          className="hw-wt-resize-grip hw-wt-resize-grip--south"
          aria-hidden="true"
          onPointerDown={(e) => handleStartResize(e, "South")}
        />
        <div
          className="hw-wt-resize-grip hw-wt-resize-grip--sw"
          aria-hidden="true"
          onPointerDown={(e) => handleStartResize(e, "SouthWest")}
        />
        <div
          className="hw-wt-resize-grip hw-wt-resize-grip--se"
          aria-hidden="true"
          onPointerDown={(e) => handleStartResize(e, "SouthEast")}
        />
      </div>

      {isAntennaDetached && renderAntenna(true)}
    </div>
  );
}

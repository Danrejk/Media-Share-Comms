import { useEffect, useMemo, useRef, useState } from "react";
import type { QueueEntry, RoomSignalKind, RoomSummary } from "@media-share/shared";
import type { WsConnectionStatus } from "../../services/wsClient";
import { soundEffects } from "../../services/soundEffects";
import { pickRandomCallVariant, type CallVariant } from "../../utils/sideSignals";
import { selectLastPlayedEntry } from "../../utils/mediaLimits";
import { LedPip } from "../hardware/LedPip";

export interface SideSignalsLedState {
  ack: boolean;
  call: boolean;
  sub: boolean;
}

function ReplayIcon() {
  return (
    <svg
      className="hw-side-key-icon"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="2.1"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M13 8a5 5 0 1 1-1.6-3.7" />
      <path d="M13.2 2.6v3.2H10" />
    </svg>
  );
}

export interface SideQuickKeysProps {
  activeRoom: RoomSummary | null;
  wsStatus: WsConnectionStatus;
  subscribeDisabled?: boolean;
  subscribeCooldownSec?: number;
  onSendRoomSignal: (kind: RoomSignalKind) => boolean;
  onTriggerSubscribe: () => void;
  onLedStateChange?: (state: SideSignalsLedState) => void;
}

export function SideQuickKeys({
  activeRoom,
  wsStatus,
  subscribeDisabled = false,
  subscribeCooldownSec = 0,
  onSendRoomSignal,
  onTriggerSubscribe,
  onLedStateChange,
}: SideQuickKeysProps) {
  const [ackCooling, setAckCooling] = useState(false);
  const [callCooling, setCallCooling] = useState(false);
  const [subFlashing, setSubFlashing] = useState(false);
  const ackTimerRef = useRef<number | null>(null);
  const callTimerRef = useRef<number | null>(null);
  const subTimerRef = useRef<number | null>(null);
  const lastCallVariantRef = useRef<CallVariant | null>(null);

  useEffect(() => {
    onLedStateChange?.({
      ack: ackCooling,
      call: callCooling,
      sub: subFlashing,
    });
  }, [ackCooling, callCooling, subFlashing, onLedStateChange]);

  useEffect(() => {
    return () => {
      if (ackTimerRef.current !== null) {
        window.clearTimeout(ackTimerRef.current);
      }
      if (callTimerRef.current !== null) {
        window.clearTimeout(callTimerRef.current);
      }
      if (subTimerRef.current !== null) {
        window.clearTimeout(subTimerRef.current);
      }
    };
  }, []);

  const sendQuickSignal = (signal: "ACK" | "CALL") => {
    if (!activeRoom || wsStatus !== "connected") {
      return;
    }
    if (signal === "ACK" && ackCooling) {
      return;
    }
    if (signal === "CALL" && callCooling) {
      return;
    }

    let kind: RoomSignalKind;
    if (signal === "ACK") {
      kind = "ack";
    } else {
      // Single CALL button plays a random one of the 3 ringtones (avoid immediate repeats).
      const variant = pickRandomCallVariant(lastCallVariantRef.current);
      lastCallVariantRef.current = variant;
      kind = variant === 1 ? "call1" : variant === 2 ? "call2" : "call3";
    }

    if (!onSendRoomSignal(kind)) {
      return;
    }
    if (signal === "ACK") {
      setAckCooling(true);
      ackTimerRef.current = window.setTimeout(() => {
        ackTimerRef.current = null;
        setAckCooling(false);
      }, 1500);
    } else {
      setCallCooling(true);
      callTimerRef.current = window.setTimeout(() => {
        callTimerRef.current = null;
        setCallCooling(false);
      }, 3000);
    }
  };

  const isSubDisabled =
    !activeRoom || wsStatus !== "connected" || subscribeDisabled;
  const subTitle = !activeRoom
    ? "Dołącz do kanału, aby wysłać SUBSCRIBE"
    : wsStatus !== "connected"
      ? "Brak połączenia z kanałem"
      : subscribeDisabled
        ? subscribeCooldownSec > 0
          ? `Limit SUBSCRIBE — odczekaj ${subscribeCooldownSec}s`
          : "Limit SUBSCRIBE — zbyt wiele aktywnych efektów"
        : "Subskrybuj — efekt na ekranie i dzwonek u wszystkich w pokoju";

  return (
    <div className="hw-side-keys" aria-label="Szybkie klawisze radia">
      {/* Dual Rocker Switch in True Side Profile (ACK top / CALL bottom) */}
      <div className="hw-side-rocker" role="group" aria-label="Sygnały ACK i CALL">
        <button
          type="button"
          className="hw-side-key hw-side-rocker-half hw-side-rocker-half--top"
          disabled={!activeRoom || wsStatus !== "connected" || ackCooling}
          data-pressed={ackCooling ? "true" : undefined}
          aria-label="Potwierdź odbiór (ACK)"
          title={
            !activeRoom
              ? "Dołącz do kanału, aby nadać ACK"
              : wsStatus !== "connected"
                ? "Brak połączenia z kanałem"
                : ackCooling
                  ? "ACK wysłane — odczekaj chwilę"
                  : "Potwierdź odbiór — nadaj sygnał ACK"
          }
          onClick={() => sendQuickSignal("ACK")}
        >
          <span className="hw-side-rocker-cap hw-side-rocker-cap--top" aria-hidden="true" />
          <span className="hw-side-mobile-label" aria-hidden="true">
            <LedPip
              state={ackCooling ? "green" : "off"}
              pulse={ackCooling}
              label="Stan ACK"
            />
            <span className="hw-side-key-label">ACK</span>
          </span>
        </button>

        <button
          type="button"
          className="hw-side-key hw-side-key--amber hw-side-rocker-half hw-side-rocker-half--bot"
          disabled={!activeRoom || wsStatus !== "connected" || callCooling}
          data-pressed={callCooling ? "true" : undefined}
          aria-label="Wywołaj kanał (CALL — losowy dzwonek)"
          title={
            !activeRoom
              ? "Dołącz do kanału, aby nadać CALL"
              : wsStatus !== "connected"
                ? "Brak połączenia z kanałem"
                : callCooling
                  ? "CALL nadany — odczekaj chwilę"
                  : "Wywołaj kanał — losowy dzwonek (1 z 3)"
          }
          onClick={() => sendQuickSignal("CALL")}
        >
          <span className="hw-side-rocker-cap hw-side-rocker-cap--bot" aria-hidden="true" />
          <span className="hw-side-mobile-label hw-side-mobile-label--amber" aria-hidden="true">
            <LedPip
              state={callCooling ? "amber" : "off"}
              pulse={callCooling}
              label="Stan CALL"
            />
            <span className="hw-side-key-label">CALL</span>
          </span>
        </button>
      </div>

      {/* Recessed Red Dome Profile Button (SUBSCRIBE) */}
      <button
        type="button"
        className="hw-side-key hw-side-key--red hw-side-sub"
        aria-label="Subskrybuj (efekt wideo + dzwonek)"
        disabled={isSubDisabled}
        data-pressed={subFlashing ? "true" : undefined}
        title={subTitle}
        onClick={() => {
          if (isSubDisabled) {
            return;
          }
          soundEffects.playClick();
          onTriggerSubscribe();
          setSubFlashing(true);
          if (subTimerRef.current !== null) {
            window.clearTimeout(subTimerRef.current);
          }
          subTimerRef.current = window.setTimeout(() => {
            subTimerRef.current = null;
            setSubFlashing(false);
          }, 1200);
        }}
      >
        <span className="hw-side-sub-cap" aria-hidden="true" />
        <span className="hw-side-mobile-label hw-side-mobile-label--red" aria-hidden="true">
          <LedPip
            state={subFlashing ? "red" : "off"}
            pulse={subFlashing}
            label="Stan SUBSCRIBE"
          />
          <span className="hw-side-key-label">SUB</span>
        </span>
      </button>
    </div>
  );
}

export interface SideRepeatKeyProps {
  history: readonly QueueEntry[];
  activeRoom: RoomSummary | null;
  onOpenPreview: (entry: QueueEntry) => void;
  onRepeatActiveChange?: (active: boolean) => void;
}

export function SideRepeatKey({
  history,
  activeRoom,
  onOpenPreview,
  onRepeatActiveChange,
}: SideRepeatKeyProps) {
  const [replayDone, setReplayDone] = useState(false);
  const replayTimerRef = useRef<number | null>(null);

  useEffect(() => {
    onRepeatActiveChange?.(replayDone);
  }, [replayDone, onRepeatActiveChange]);

  useEffect(() => {
    return () => {
      if (replayTimerRef.current !== null) {
        window.clearTimeout(replayTimerRef.current);
      }
    };
  }, []);

  const lastPlayedEntry = useMemo(
    () => selectLastPlayedEntry(history),
    [history],
  );
  const replayDisabled = !activeRoom || !lastPlayedEntry;
  const replayTitle = !activeRoom
    ? "Dołącz do kanału, aby powtórzyć ostatni klip"
    : !lastPlayedEntry
      ? "Brak ostatniego zagranego klipu w historii"
      : `Powtórz ostatni klip: ${lastPlayedEntry.media.title} (od ${lastPlayedEntry.media.sender.username})`;

  return (
    <button
      type="button"
      className="hw-wt-right-repeat"
      disabled={replayDisabled}
      data-pressed={replayDone ? "true" : undefined}
      aria-label="Powtórz ostatni zagrany klip (Repeat)"
      title={replayTitle}
      onClick={() => {
        if (replayDisabled || !lastPlayedEntry) {
          return;
        }
        soundEffects.playClick();
        onOpenPreview(lastPlayedEntry);
        setReplayDone(true);
        if (replayTimerRef.current !== null) {
          window.clearTimeout(replayTimerRef.current);
        }
        replayTimerRef.current = window.setTimeout(() => {
          replayTimerRef.current = null;
          setReplayDone(false);
        }, 1500);
      }}
    >
      <span className="hw-wt-right-repeat-collar" aria-hidden="true" />
      <span className="hw-wt-right-repeat-cap" aria-hidden="true" />
      <span className="hw-wt-right-repeat-mobile" aria-hidden="true">
        <ReplayIcon />
      </span>
    </button>
  );
}

import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import subscribeSheetUrl from "../assets/sounds/subscribe-sheet.webp";
import { nativeBridge } from "../services/nativeBridge";
import type { SubscribeOverlayTrigger } from "../services/nativeBridge";
import { soundEffects } from "../services/soundEffects";

export interface SubscribeEffectOverlayProps {
  onDone: () => void;
  playSound?: boolean;
  randomPlacement?: boolean;
}

const FRAME_W = 480;
const FRAME_H = 270;
const SHEET_COLS = 10;
const FRAME_COUNT = 98;
const EFFECT_DURATION_MS = 4950;

export function SubscribeEffectOverlay({
  onDone,
  playSound = false,
  randomPlacement = false,
}: SubscribeEffectOverlayProps) {
  const onDoneRef = useRef(onDone);
  onDoneRef.current = onDone;
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const [freePosition] = useState<{ left: string; top: string } | null>(() => {
    if (!randomPlacement) {
      return null;
    }
    const leftPct = 4 + Math.random() * 62;
    const topPct = 4 + Math.random() * 64;
    return { left: `${leftPct.toFixed(1)}vw`, top: `${topPct.toFixed(1)}vh` };
  });

  useEffect(() => {
    if (playSound) {
      void soundEffects.playSubscribe();
    }
  }, [playSound]);

  useEffect(() => {
    let rafId: number | null = null;
    let errorTimer: number | null = null;
    let cancelled = false;
    let done = false;
    let started = false;
    const startedAt = performance.now();

    const sheet = new Image();
    sheet.decoding = "async";

    const releaseResources = () => {
      sheet.onload = null;
      sheet.onerror = null;
      sheet.src = "";
      const canvas = canvasRef.current;
      if (canvas) {
        canvas.width = 0;
        canvas.height = 0;
      }
    };

    const finish = () => {
      if (done) {
        return;
      }
      done = true;
      releaseResources();
      onDoneRef.current();
    };

    const drawFrame = (elapsedMs: number) => {
      if (done || cancelled) {
        return;
      }
      const ratio = Math.max(0, Math.min(1, elapsedMs / EFFECT_DURATION_MS));
      const frameIndex = Math.min(
        FRAME_COUNT - 1,
        Math.floor(ratio * FRAME_COUNT),
      );
      const sx = (frameIndex % SHEET_COLS) * FRAME_W;
      const sy = Math.floor(frameIndex / SHEET_COLS) * FRAME_H;

      const canvas = canvasRef.current;
      const ctx = canvas?.getContext("2d");
      if (canvas && ctx) {
        ctx.clearRect(0, 0, canvas.width, canvas.height);
        if (sheet.naturalWidth > 0) {
          try {
            ctx.drawImage(
              sheet,
              sx,
              sy,
              FRAME_W,
              FRAME_H,
              0,
              0,
              FRAME_W,
              FRAME_H,
            );
          } catch {
            // Ignore transient decode errors; animation still advances.
          }
        }
      }

      if (elapsedMs >= EFFECT_DURATION_MS) {
        finish();
        return;
      }
      rafId = window.requestAnimationFrame(loop);
    };

    const loop = (now: number) => {
      drawFrame(now - startedAt);
    };

    const startAnimation = () => {
      if (cancelled || done || started) {
        return;
      }
      started = true;
      rafId = window.requestAnimationFrame(loop);
    };

    sheet.onload = startAnimation;
    sheet.onerror = () => {
      errorTimer = window.setTimeout(finish, EFFECT_DURATION_MS);
    };
    sheet.src = subscribeSheetUrl;
    if (sheet.complete && sheet.naturalWidth > 0) {
      startAnimation();
    }

    const safetyTimer = window.setTimeout(finish, EFFECT_DURATION_MS + 250);

    return () => {
      cancelled = true;
      if (rafId !== null) {
        window.cancelAnimationFrame(rafId);
      }
      if (errorTimer !== null) {
        window.clearTimeout(errorTimer);
      }
      window.clearTimeout(safetyTimer);
      releaseResources();
    };
  }, []);

  const overlay = (
    <div
      className={`hw-subscribe-fx${freePosition ? " hw-subscribe-fx--free" : ""}`}
      style={freePosition ?? undefined}
      aria-hidden="true"
    >
      <canvas
        ref={canvasRef}
        width={FRAME_W}
        height={FRAME_H}
        className="hw-subscribe-canvas"
      />
    </div>
  );

  if (typeof document === "undefined") {
    return overlay;
  }
  return createPortal(overlay, document.body);
}


/**
 * Dedicated transparent always-on-top window (`?window=subscribe-overlay`).
 * Listens for triggers from the main window and plays the effect + its audio
 * in this separate screen-space window.
 */
export function SubscribeEffectWindow() {
  const [triggerId, setTriggerId] = useState<number | null>(null);
  const lastTriggerIdRef = useRef<number | null>(null);

  useEffect(() => {
    let disposed = false;

    const handleTrigger = (payload: SubscribeOverlayTrigger) => {
      if (disposed || lastTriggerIdRef.current === payload.id) {
        return;
      }
      lastTriggerIdRef.current = payload.id;
      setTriggerId(payload.id);
    };

    const hydrate = () => {
      void nativeBridge
        .getSubscribeOverlayTrigger()
        .then((trigger) => {
          if (!disposed && trigger) {
            handleTrigger(trigger);
          }
        })
        .catch(() => {
          // Ignore hydration errors when the window is closing.
        });
    };

    hydrate();
    const unsubscribeTrigger = nativeBridge.onSubscribeOverlayTrigger(
      handleTrigger,
      hydrate,
    );
    const unsubscribeClear = nativeBridge.onSubscribeOverlayClear(() => {
      lastTriggerIdRef.current = null;
      setTriggerId(null);
    });

    return () => {
      disposed = true;
      unsubscribeTrigger();
      unsubscribeClear();
    };
  }, []);

  if (triggerId === null) {
    return null;
  }

  return (
    <SubscribeEffectOverlay
      key={triggerId}
      onDone={() => {
        setTriggerId(null);
        void nativeBridge.hideSubscribeOverlay();
      }}
    />
  );
}

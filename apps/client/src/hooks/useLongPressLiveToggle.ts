import { useCallback, useEffect, useRef } from "react";
import type { MouseEvent, PointerEvent } from "react";
import { nativeBridge } from "../services/nativeBridge";
import { isAndroidMobile } from "../services/platform";
import { soundEffects } from "../services/soundEffects";

export const LONG_PRESS_LIVE_TOGGLE_MS = 450;
export const LIVE_TOGGLE_DEBOUNCE_MS = 700;

export function shouldAllowContextMenuToggle(
  lastToggleAtMs: number,
  nowMs: number,
): boolean {
  return nowMs - lastToggleAtMs > LIVE_TOGGLE_DEBOUNCE_MS;
}

/**
 * Toggles LIVE mode via desktop right-click (contextmenu) or mobile touch
 * long-press (450ms hold with haptic click and click suppression on release).
 */
export function useLongPressLiveToggle(
  onToggle: () => void,
  disabled = false,
) {
  const timerRef = useRef<number | null>(null);
  const longPressedRef = useRef(false);
  const lastToggleAtRef = useRef(0);

  const clearTimer = useCallback(() => {
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  }, []);

  useEffect(() => clearTimer, [clearTimer]);

  const onPointerDown = useCallback(
    (e: PointerEvent<HTMLButtonElement>) => {
      if (disabled) {
        return;
      }
      if (e.pointerType === "mouse" && e.button !== 0) {
        return;
      }
      clearTimer();
      longPressedRef.current = false;
      timerRef.current = window.setTimeout(() => {
        timerRef.current = null;
        longPressedRef.current = true;
        lastToggleAtRef.current = Date.now();
        if (isAndroidMobile()) {
          void nativeBridge.triggerHaptic("heavy");
        }
        soundEffects.playClick();
        onToggle();
      }, LONG_PRESS_LIVE_TOGGLE_MS);
    },
    [clearTimer, disabled, onToggle],
  );

  const onContextMenu = useCallback(
    (e: MouseEvent<HTMLButtonElement>) => {
      e.preventDefault();
      if (disabled) {
        return;
      }
      const now = Date.now();
      if (!shouldAllowContextMenuToggle(lastToggleAtRef.current, now)) {
        return;
      }
      lastToggleAtRef.current = now;
      soundEffects.playClick();
      onToggle();
    },
    [disabled, onToggle],
  );

  const consumeLongPress = useCallback(() => {
    if (!longPressedRef.current) {
      return false;
    }
    longPressedRef.current = false;
    return true;
  }, []);

  return {
    onPointerDown,
    onPointerUp: clearTimer,
    onPointerCancel: clearTimer,
    onPointerLeave: clearTimer,
    onContextMenu,
    consumeLongPress,
  };
}

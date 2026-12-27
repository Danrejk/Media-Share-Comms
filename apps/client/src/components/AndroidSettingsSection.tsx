import type { AndroidRadioMode } from "../services/androidBridge";
import {
  DEFAULT_ANDROID_HUD_SCALE,
  MAX_ANDROID_HUD_SCALE,
  MIN_ANDROID_HUD_SCALE,
} from "../services/storage";
import { LedPip } from "./hardware/LedPip";
import { TactileKey } from "./hardware/TactileKey";

export interface AndroidSettingsSectionProps {
  radioMode: AndroidRadioMode;
  radioActive: boolean;
  overlayEnabled: boolean;
  overlayPermitted: boolean;
  hudScale: number;
  shareAutoSend: boolean;
  onHudScaleChange: (scale: number) => void;
  onToggleShareAutoSend: () => void;
  onToggleOverlay: () => void;
  onToggleRadioPower: () => void;
  onRequestOverlayPermission: () => void;
  onOpenBatterySettings: () => void;
}

function describeMode(mode: AndroidRadioMode): {
  label: string;
  detail: string;
  led: "green" | "amber" | "red" | "off";
} {
  switch (mode) {
    case "hud":
      return {
        label: "HUD NAD APKAMI",
        detail: "Wszystkie 4 nakładki + audio na żywo nad innymi aplikacjami.",
        led: "green",
      };
    case "background":
      return {
        label: "TŁO (ZELLO)",
        detail: "Brak okienek nad ekranem. Głosówki/PTT grają w tle + powiadomienia.",
        led: "amber",
      };
    case "dnd":
      return {
        label: "DND (CISZA)",
        detail: "Brak nakładek, dźwięków i powiadomień. Status widoczny na kanale.",
        led: "red",
      };
    case "off":
    default:
      return {
        label: "WYŁĄCZONE",
        detail: "Usługa radia zatrzymana, WebSocket rozłączony (0% baterii).",
        led: "off",
      };
  }
}

export function AndroidSettingsSection({
  radioMode,
  radioActive,
  overlayEnabled,
  overlayPermitted,
  hudScale,
  shareAutoSend,
  onHudScaleChange,
  onToggleShareAutoSend,
  onToggleOverlay,
  onToggleRadioPower,
  onRequestOverlayPermission,
  onOpenBatterySettings,
}: AndroidSettingsSectionProps) {
  const modeInfo = describeMode(radioMode);

  return (
    <>
      <hr className="hw-seam" />
      <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
        <span className="hw-silkscreen" style={{ fontSize: 9.5, color: "#8b939c" }}>
          Android · Tryb Zello i nakładki
        </span>

        <div
          className="hw-recessed"
          style={{
            padding: "8px 10px",
            display: "flex",
            flexDirection: "column",
            gap: 6,
          }}
        >
          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
            <span
              style={{
                display: "inline-flex",
                alignItems: "center",
                gap: 6,
                fontFamily: "var(--hw-font-mono)",
                fontSize: 10.5,
                color: "#f5a623",
                fontWeight: 700,
              }}
            >
              <LedPip state={modeInfo.led} pulse={radioMode === "hud"} />
              {modeInfo.label}
            </span>
            <TactileKey
              variant={radioActive ? "danger" : "primary"}
              onClick={onToggleRadioPower}
              style={{ minHeight: 32, padding: "4px 10px", fontSize: 9.5 }}
            >
              {radioActive ? "Wyłącz radio" : "Włącz radio"}
            </TactileKey>
          </div>

          <span style={{ fontSize: 10, color: "#b7c0c9", lineHeight: 1.35 }}>
            {modeInfo.detail}
          </span>

          <div
            style={{
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
              gap: 8,
              paddingTop: 2,
            }}
          >
            <span style={{ fontSize: 10, color: "#d6dce2" }}>
              Nakładki nad innymi aplikacjami (HUD)
            </span>
            <TactileKey
              variant={overlayEnabled ? "primary" : "default"}
              onClick={onToggleOverlay}
              aria-pressed={overlayEnabled}
              style={{ minHeight: 32, padding: "4px 10px", fontSize: 9.5 }}
            >
              {overlayEnabled ? "ON" : "OFF"}
            </TactileKey>
          </div>

          {!overlayPermitted && (
            <div
              style={{
                display: "flex",
                flexDirection: "column",
                gap: 5,
                padding: "6px 8px",
                border: "1px solid rgba(245, 166, 35, 0.35)",
                borderRadius: 4,
                backgroundColor: "rgba(245, 166, 35, 0.08)",
              }}
            >
              <span style={{ fontSize: 9.5, color: "#ffd27d", lineHeight: 1.35 }}>
                Zgoda jest dobrowolna. Umożliwia wyświetlanie filmów, dymków czatu,
                toastów i efektu subskrypcji nad innymi aplikacjami. Bez niej radio
                działa w trybie TŁO (powiadomienia + audio PTT).
              </span>
              <TactileKey
                variant="primary"
                onClick={onRequestOverlayPermission}
                style={{ minHeight: 32, fontSize: 9.5 }}
              >
                Przyznaj zgodę „Nad innymi aplikacjami”
              </TactileKey>
            </div>
          )}

          <div style={{ display: "flex", flexDirection: "column", gap: 4, paddingTop: 4 }}>
            <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
              <span style={{ fontSize: 10, color: "#d6dce2" }}>
                Skala nakładek HUD
              </span>
              <span
                style={{
                  fontFamily: "var(--hw-font-mono)",
                  fontSize: 10,
                  color: "#f5a623",
                  fontWeight: 700,
                }}
              >
                {Math.round(hudScale * 100)}%
              </span>
            </div>
            <div style={{ display: "flex", alignItems: "center", gap: 5 }}>
              <TactileKey
                disabled={hudScale <= MIN_ANDROID_HUD_SCALE + 0.001}
                onClick={() => onHudScaleChange(hudScale - 0.05)}
                style={{ minHeight: 28, padding: "2px 9px", fontSize: 11 }}
              >
                −
              </TactileKey>
              <input
                type="range"
                min={Math.round(MIN_ANDROID_HUD_SCALE * 100)}
                max={Math.round(MAX_ANDROID_HUD_SCALE * 100)}
                step={5}
                value={Math.round(hudScale * 100)}
                onChange={(event) =>
                  onHudScaleChange(Number(event.target.value) / 100)
                }
                aria-label="Skala nakładek HUD"
                className="hw-fader-input"
                style={{ flex: 1, minWidth: 0 }}
              />
              <TactileKey
                disabled={hudScale >= MAX_ANDROID_HUD_SCALE - 0.001}
                onClick={() => onHudScaleChange(hudScale + 0.05)}
                style={{ minHeight: 28, padding: "2px 9px", fontSize: 11 }}
              >
                +
              </TactileKey>
              <TactileKey
                onClick={() => onHudScaleChange(DEFAULT_ANDROID_HUD_SCALE)}
                style={{ minHeight: 28, padding: "2px 8px", fontSize: 9.5 }}
              >
                50%
              </TactileKey>
            </div>
            <span style={{ fontSize: 9, color: "#8b939c", lineHeight: 1.3 }}>
              Zmienia wyłącznie wielkość pływających nakładek (nie skaluje radia).
            </span>
          </div>

          <div style={{ display: "flex", flexWrap: "wrap", gap: 6, paddingTop: 2 }}>
            <TactileKey
              variant="default"
              onClick={onOpenBatterySettings}
              style={{ minHeight: 32, padding: "4px 10px", fontSize: 9.5 }}
            >
              Bateria (praca 24/7)
            </TactileKey>
          </div>

          <div
            style={{
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
              gap: 8,
              paddingTop: 2,
            }}
          >
            <div style={{ display: "flex", flexDirection: "column", gap: 2 }}>
              <span style={{ fontSize: 10, color: "#d6dce2" }}>
                Auto-wyślij po Udostępnij
              </span>
              <span style={{ fontSize: 9, color: "#8b939c", lineHeight: 1.3 }}>
                Linki z YouTube/TikTok/IG i pliki z Messengera lecą od razu na aktywny kanał.
              </span>
            </div>
            <TactileKey
              variant={shareAutoSend ? "primary" : "default"}
              onClick={onToggleShareAutoSend}
              aria-pressed={shareAutoSend}
              style={{ minHeight: 32, padding: "4px 10px", fontSize: 9.5, flexShrink: 0 }}
            >
              {shareAutoSend ? "ON" : "OFF"}
            </TactileKey>
          </div>

          <span style={{ fontSize: 9.5, color: "#8b939c", lineHeight: 1.35 }}>
            Wskazówka: użyj „Udostępnij → Media Share Comms” w TikToku, YouTube lub
            Galerii, aby szybko wysłać link/plik do aktywnego kanału.
          </span>
        </div>
      </div>
    </>
  );
}

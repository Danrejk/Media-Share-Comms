import type { ActivePresenceStatus } from "@media-share/shared";
import { nativeBridge } from "../../services/nativeBridge";
import { soundEffects } from "../../services/soundEffects";
import { LedPip } from "./LedPip";

export interface MobileHardwareSwitchesProps {
  androidOverlayEnabled?: boolean;
  androidOverlayPermitted?: boolean;
  androidRadioActive?: boolean;
  presence: ActivePresenceStatus;
  onToggleAndroidOverlay?: () => void;
  onToggleAndroidRadioPower?: () => void;
}

function VerticalToggleCore({
  label,
  ledState,
}: {
  label: string;
  ledState: "off" | "green" | "amber" | "red";
}) {
  return (
    <>
      <span className="hw-vtoggle-well" aria-hidden="true">
        <span className="hw-vtoggle-guard hw-vtoggle-guard--left" />
        <span className="hw-vtoggle-guard hw-vtoggle-guard--right" />
        <span className="hw-vtoggle-slot hw-vtoggle-slot--top" />
        <span className="hw-vtoggle-slot hw-vtoggle-slot--bottom" />
        <span className="hw-vtoggle-nut">
          <span className="hw-vtoggle-bore" />
        </span>
        <span className="hw-vtoggle-bat">
          <span className="hw-vtoggle-tip" />
        </span>
      </span>
      <span className="hw-vtoggle-meta">
        <span className="hw-vtoggle-jewel">
          <LedPip state={ledState} />
        </span>
        <span className="hw-vtoggle-label">{label}</span>
      </span>
    </>
  );
}

/**
 * Twin vertical cast-metal walkie-talkie toggle switches ("HUD" and "PWR") for
 * the Android header plate. Matte silkscreen labels sit below the guarded wells
 * in the same style as MASTER / SFX under the rotary knobs.
 */
export function MobileHardwareSwitches({
  androidOverlayEnabled = false,
  androidOverlayPermitted = false,
  androidRadioActive = false,
  presence,
  onToggleAndroidOverlay,
  onToggleAndroidRadioPower,
}: MobileHardwareSwitchesProps) {
  const hudOn = Boolean(androidOverlayEnabled && androidOverlayPermitted);
  const pwrOn = Boolean(androidRadioActive);

  const hudLed: "off" | "green" | "amber" =
    !pwrOn || presence === "afk" ? "off" : hudOn ? "green" : "amber";
  const pwrLed: "green" | "red" = pwrOn ? "green" : "red";

  const hudTitle = !androidOverlayPermitted
    ? "Brak zgody na wyświetlanie nad innymi aplikacjami"
    : hudOn
      ? "Nakładki HUD włączone"
      : "Tryb tła (Zello)";

  return (
    <div className="hw-vtoggle-group" aria-label="Przełączniki sprzętowe radia">
      <button
        type="button"
        role="switch"
        aria-checked={hudOn}
        aria-label="Przełącz nakładki HUD nad innymi aplikacjami"
        title={hudTitle}
        className={`hw-vtoggle hw-vtoggle--hud${hudOn ? " is-on" : ""}${
          !pwrOn || presence === "afk" ? " is-dim" : ""
        }`}
        onClick={() => {
          void nativeBridge.triggerHaptic("click");
          soundEffects.playClick();
          onToggleAndroidOverlay?.();
        }}
      >
        <VerticalToggleCore label="HUD" ledState={hudLed} />
      </button>

      <button
        type="button"
        role="switch"
        aria-checked={pwrOn}
        aria-label={pwrOn ? "Wyłącz radio" : "Włącz radio"}
        title={pwrOn ? "Wyłącz radio w tle" : "Włącz radio w tle"}
        className={`hw-vtoggle hw-vtoggle--pwr${pwrOn ? " is-on" : ""}`}
        onClick={() => {
          void nativeBridge.triggerHaptic("heavy");
          soundEffects.playClick();
          onToggleAndroidRadioPower?.();
        }}
      >
        <VerticalToggleCore label="PWR" ledState={pwrLed} />
      </button>
    </div>
  );
}

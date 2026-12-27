import { useEffect, useState } from "react";
import { nativeBridge } from "../services/nativeBridge";
import type { RadioMapStatePayload } from "../services/nativeBridge";
import { RadioMapHologram } from "./RadioMapHologram";

export function RadioMapOverlayWindow() {
  const [state, setState] = useState<RadioMapStatePayload | null>(null);

  useEffect(() => {
    let active = true;
    const refresh = () => {
      void nativeBridge.getRadioMapOverlayState().then((initial) => {
        if (active && initial) {
          setState(initial);
        }
      });
    };
    refresh();
    const unsub = nativeBridge.onRadioMapState((next) => {
      setState(next);
    }, refresh);
    return () => {
      active = false;
      unsub();
    };
  }, []);

  if (!state) {
    return (
      <div className="holo-radio-map-shell holo-radio-map-shell--right">
        <div className="holo-radio-map-panel" style={{ alignItems: "center", justifyContent: "center" }}>
          <div className="holo-radio-map-status">Inicjalizacja hologramu...</div>
        </div>
      </div>
    );
  }

  return (
    <RadioMapHologram
      serverBaseUrl={state.serverBaseUrl}
      token={state.token}
      selectedStationUrl={state.selectedStationUrl}
      previewUrl={state.previewUrl}
      previewStatus={state.previewStatus}
      dockSide={state.dockSide ?? "right"}
      mode={state.mode ?? "picker"}
      initialCountryCode={state.initialCountryCode}
      initialTag={state.initialTag}
      onSelectStation={(station) => {
        void nativeBridge.emitRadioMapAction({ type: "select", station });
      }}
      onPreviewStation={(streamUrl) => {
        void nativeBridge.emitRadioMapAction({ type: "preview", streamUrl });
      }}
      onStopPreview={() => {
        void nativeBridge.emitRadioMapAction({ type: "stop_preview" });
      }}
      onClose={() => {
        void nativeBridge.emitRadioMapAction({ type: "close" });
      }}
    />
  );
}

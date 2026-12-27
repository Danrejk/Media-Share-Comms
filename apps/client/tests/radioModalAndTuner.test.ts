import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  findCountryAtLonLat,
  getCountryCentroidByCode,
  getWorldCountries,
} from "../src/utils/worldMapContours";

const CLIENT_ROOT = path.resolve(__dirname, "..");

function readClientFile(rel: string): string {
  return fs.readFileSync(path.join(CLIENT_ROOT, rel), "utf8");
}

describe("Channel creation modal & radio tuner improvements", () => {
  it("keeps top walkie-talkie drag bar uncovered and pins modal header/footer", () => {
    const css = readClientFile("src/styles/hardware-surfaces.css");
    expect(css).toMatch(/\.hw-modal-backdrop\s*\{[\s\S]*?top:\s*56px;/);
    expect(css).toMatch(/\.hw-modal-card\s*\{[\s\S]*?overflow:\s*hidden;/);
    expect(css).toMatch(/\.hw-modal-form\s*\{[\s\S]*?display:\s*flex;/);

    const mobileCss = readClientFile("src/styles/mobile-transceiver.css");
    expect(mobileCss).toMatch(/html\.msc-android\s+\.hw-modal-backdrop\s*\{[\s\S]*?top:\s*0;/);
  });

  it("enables Tauri window dragging from modal headers and implements 2-step radio wizard", () => {
    const modals = readClientFile("src/components/Modals.tsx");
    const account = readClientFile("src/components/AccountModal.tsx");

    expect(modals).toContain('className="hw-modal-header" data-tauri-drag-region');
    expect(account).toContain('className="hw-modal-header" data-tauri-drag-region');
    expect(modals).toContain("1/2 · Wybierz stację");
    expect(modals).toContain("2/2 · Konfiguracja");
    expect(modals).toContain("Dalej →");
    expect(modals).toContain("← Wstecz");
    expect(modals).toContain("nativeBridge.closeRadioMapOverlay()");
  });

  it("exposes tuner discovery tabs, SCAN, MAPA, and pagination in RadioStationPicker", () => {
    const picker = readClientFile("src/components/RadioStationPicker.tsx");
    expect(picker).toContain("Polecane");
    expect(picker).toContain("Gatunki");
    expect(picker).toContain("Kraje");
    expect(picker).toContain("Trending");
    expect(picker).toContain("SCAN");
    expect(picker).toContain("MAPA");
    expect(picker).toContain("Załaduj więcej");
    expect(picker).toContain('dockSide="fullscreen"');
  });

  it("provides high-resolution world-atlas countries, centroids, and lookup", () => {
    const countries = getWorldCountries();
    expect(countries.length).toBeGreaterThanOrEqual(200);
    const pl = getCountryCentroidByCode("PL", "Poland");
    expect(pl).not.toBeNull();
    expect(findCountryAtLonLat(19.4, 52.1)).toBe("Poland");
    expect(findCountryAtLonLat(18.6466, 54.352)).toBe("Poland");
  });

  it("wires dynamic genres, search, deep zoom, world-space clustering, and live-channel mode in RadioMapHologram", () => {
    const holo = readClientFile("src/components/RadioMapHologram.tsx");
    expect(holo).toContain("getRadioTags");
    expect(holo).toContain("GEO_FETCH_LIMIT = 2500");
    expect(holo).toContain("Szukaj stacji na mapie");
    expect(holo).toContain("Gatunek:");
    expect(holo).toContain("Math.min(140, z)");
    expect(holo).toContain("worldClusters");
    expect(holo).toContain("zoomTier");
    expect(holo).toContain('mode === "live-channel"');
  });

  it("auto-opens map in CreateRoomModal without desktop MAPA button and mounts LiveRadioMapDeck", () => {
    const modals = readClientFile("src/components/Modals.tsx");
    expect(modals).toContain("autoOpenMap");

    const picker = readClientFile("src/components/RadioStationPicker.tsx");
    expect(picker).toContain("autoOpenMap = false");
    expect(picker).toContain("dockedMapSupported === false && (");
    expect(picker).toContain("isDockedRadioMapSupported");

    const mapRs = readClientFile("src-tauri/src/radio_map_overlay.rs");
    const mapCodeOnly = mapRs
      .split(/\r?\n/)
      .filter((line) => !line.trimStart().startsWith("//"))
      .join("\n");
    expect(mapCodeOnly).toContain("GWLP_HWNDPARENT");
    expect(mapCodeOnly).toContain("HWND_NOTOPMOST");
    expect(mapCodeOnly).not.toContain("HWND_TOPMOST");
    expect(mapCodeOnly).not.toContain("show_overlay_without_focus");
    expect(mapCodeOnly).not.toContain("apply_position_best_effort");
    expect(mapCodeOnly).toContain("set_transient_for");
    expect(mapCodeOnly).toContain("destroy_other_map_windows");
    expect(mapCodeOnly).toContain("is_valid_main_rect");

    const trayRs = readClientFile("src-tauri/src/tray.rs");
    expect(trayRs).toContain("radio_map_overlay::set_main_window_suspended(app, true)");
    expect(trayRs).toContain("radio_map_overlay::set_main_window_suspended(app, false)");

    const mediaDeck = readClientFile("src/components/transceiver/MediaDeck.tsx");
    expect(mediaDeck).toContain("isRadioMapRoom(activeRoom)");
    expect(mediaDeck).toContain("<LiveRadioMapDeck");
    expect(mediaDeck).toContain("<RadioStationHistoryPanel");
    expect(mediaDeck).toContain('isRadioMapActive ? "RAD" : "MED"');

    const historyPanel = readClientFile("src/components/transceiver/RadioStationHistoryPanel.tsx");
    expect(historyPanel).toContain("HISTORIA STACJI");
    expect(historyPanel).toContain("{radioStrip}");

    const app = readClientFile("src/App.tsx");
    expect(app).toContain("hw-radio-pill-btn");
    expect(app).toContain("extraActions");

    const holo = readClientFile("src/components/RadioMapHologram.tsx");
    expect(holo).toContain("RADIO-MAPA //");
    expect(holo).not.toContain("HOLO-RADAR //");

    const channels = readClientFile("src/components/transceiver/ChannelLcdPanels.tsx");
    expect(channels).toContain("CUSTOM");

    const caps = JSON.parse(readClientFile("src-tauri/capabilities/default.json")) as {
      windows: string[];
    };
    expect(caps.windows).toContain("radio_map");
    expect(caps.windows).toContain("radio_map_*");
  });

  it("wires radio-map hologram window mode cleanly in main.tsx and hud-overlays.css", () => {
    const main = readClientFile("src/main.tsx");
    expect(main).toContain('winMode === "radio-map"');
    expect(main).toContain("RadioMapOverlayWindow");

    const hudCss = readClientFile("src/styles/hud-overlays.css");
    expect(hudCss).toContain(".holo-radio-map-shell");
    expect(hudCss).toContain(".holo-radio-map-beam--right");
    expect(hudCss).toContain(".holo-radio-map-beam--left");
    expect(hudCss).not.toMatch(/,\s*@media\s*\(/);
  });
});

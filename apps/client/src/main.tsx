import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { isAndroidMobile, isAndroidOverlayWebview, isAndroidRuntime } from "./services/platform";
import "./styles/linux-performance.css";

const rootEl = document.getElementById("root");
if (!rootEl) {
  throw new Error("Root element #root not found");
}

// WebKitGTK on Linux rasterizes CSS filters, backdrop blurs, blend modes and
// continuous keyframe animations on the CPU, which turns typing and live video
// into slow-motion. Tag the document before any stylesheet is evaluated so the
// Linux performance overrides never flash the expensive effects.
{
  const ua = typeof navigator !== "undefined" ? navigator.userAgent : "";
  const isLinuxDesktop =
    /Linux/i.test(ua) && !/Android/i.test(ua) && !/CrOS/i.test(ua);
  if (isLinuxDesktop) {
    document.documentElement.classList.add("msc-linux");
  }
  if (isAndroidRuntime()) {
    document.documentElement.classList.add("msc-android");
  }
}

const winMode = new URLSearchParams(window.location.search).get("window");

async function setupMainWindowVisibilityClass() {
  const applyHidden = (hidden: boolean) => {
    document.documentElement.classList.toggle("msc-window-hidden", hidden);
  };

  let tauriHidden = false;
  const sync = () => {
    applyHidden(tauriHidden || document.hidden);
  };

  document.addEventListener("visibilitychange", sync);
  sync();

  if (typeof window !== "undefined" && "__TAURI_INTERNALS__" in window) {
    try {
      const { listen } = await import("@tauri-apps/api/event");
      await listen<{ hidden: boolean }>("window:visibility", (event) => {
        tauriHidden = Boolean(event.payload?.hidden);
        sync();
      });
    } catch {
      // Fall back to document.visibilitychange only.
    }
  }
}

async function setupAndroidHudScale(mode: string | null) {
  if (!isAndroidRuntime()) {
    return;
  }
  const { clampAndroidHudScale, loadAndroidHudScale } = await import(
    "./services/storage"
  );
  const applyScale = (rawScale: number) => {
    const scale = clampAndroidHudScale(rawScale);
    document.documentElement.style.setProperty("--android-hud-scale", String(scale));
    if (
      mode === "chat-overlay" ||
      mode === "toast-overlay" ||
      mode === "subscribe-overlay"
    ) {
      document.documentElement.style.zoom = String(scale);
    } else if (mode === "overlay" || mode === "invite-overlay") {
      // Native WindowManager sizes the media & invite windows itself; keep chrome sharp.
      document.documentElement.style.zoom = "";
    }
  };

  if (isAndroidOverlayWebview() && mode !== null) {
    applyScale(loadAndroidHudScale());
    const { nativeBridge } = await import("./services/nativeBridge");
    nativeBridge.onAndroidHudScaleChange(applyScale);
    return;
  }

  if (isAndroidMobile() && mode === null) {
    // Ensure the main walkie-talkie window is never zoomed by desktop uiScale.
    document.documentElement.style.zoom = "";
  }
}

async function bootstrap() {
  void setupAndroidHudScale(winMode);

  if (winMode === "overlay") {
    document.body.classList.add("overlay-mode");
    const { MediaOverlayWindow } = await import("./components/MediaOverlayWindow");
    createRoot(rootEl!).render(
      <StrictMode>
        <MediaOverlayWindow />
      </StrictMode>,
    );
    return;
  }

  if (winMode === "chat-overlay") {
    document.body.classList.add("chat-overlay-mode");
    const { ChatOverlayWindow } = await import("./components/ChatOverlayWindow");
    createRoot(rootEl!).render(
      <StrictMode>
        <ChatOverlayWindow />
      </StrictMode>,
    );
    return;
  }

  if (winMode === "toast-overlay") {
    document.body.classList.add("toast-overlay-mode");
    await Promise.all([
      import("./styles/hardware-tokens.css"),
      import("./styles/hardware-surfaces.css"),
    ]);
    const { PresenceToastOverlayWindow } = await import(
      "./components/PresenceToastStack"
      );
    createRoot(rootEl!).render(
      <StrictMode>
        <PresenceToastOverlayWindow />
      </StrictMode>,
    );
    return;
  }

  if (winMode === "invite-overlay") {
    document.documentElement.classList.add("invite-overlay-mode");
    document.body.classList.add("invite-overlay-mode");
    const { ChannelInviteOverlayWindow } = await import(
      "./components/ChannelInviteOverlay"
    );
    createRoot(rootEl!).render(
      <StrictMode>
        <ChannelInviteOverlayWindow />
      </StrictMode>,
    );
    return;
  }

  if (winMode === "subscribe-overlay") {
    document.documentElement.classList.add("subscribe-overlay-mode");
    document.body.classList.add("subscribe-overlay-mode");
    await Promise.all([
      import("./styles/base.css"),
      import("./styles/hardware-tokens.css"),
      import("./styles/hardware-surfaces.css"),
    ]);
    const { SubscribeEffectWindow } = await import(
      "./components/SubscribeEffectOverlay"
    );
    createRoot(rootEl!).render(
      <StrictMode>
        <SubscribeEffectWindow />
      </StrictMode>,
    );
    return;
  }

  if (winMode === "radio-overlay") {
    document.body.classList.add("radio-overlay-mode");
    const { RadioOverlayWindow } = await import(
      "./components/RadioOverlayWindow"
    );
    createRoot(rootEl!).render(
      <StrictMode>
        <RadioOverlayWindow />
      </StrictMode>,
    );
    return;
  }

  if (winMode === "radio-map") {
    document.documentElement.classList.add("radio-map-overlay-mode");
    document.body.classList.add("radio-map-overlay-mode");
    await Promise.all([
      import("./styles/hardware-tokens.css"),
      import("./styles/hardware-surfaces.css"),
      import("./styles/hud-overlays.css"),
    ]);
    const { RadioMapOverlayWindow } = await import(
      "./components/RadioMapOverlayWindow"
    );
    createRoot(rootEl!).render(
      <StrictMode>
        <RadioMapOverlayWindow />
      </StrictMode>,
    );
    return;
  }

  if (winMode === "bg-radio") {
    document.documentElement.classList.add("msc-window-hidden");
    const { App } = await import("./App");
    createRoot(rootEl!).render(
      <StrictMode>
        <App />
      </StrictMode>,
    );
    return;
  }

  void setupMainWindowVisibilityClass();

  const [, , , , , { App }] = await Promise.all([
    import("./styles/base.css"),
    import("./styles/mobile-transceiver.css"),
    import("./styles/hardware-toggles.css"),
    import("./styles/uplink-deck.css"),
    import("./styles/mobile-hardware-controls.css"),
    import("./App"),
  ]);
  createRoot(rootEl!).render(
    <StrictMode>
      <App />
    </StrictMode>,
  );
}

void bootstrap().catch((err) => {
  console.error("[bootstrap] Failed to mount Media Share Comms:", err);
  if (rootEl) {
    rootEl.innerHTML = `<div style="margin:16px;padding:16px;border-radius:8px;background:#181c20;border:1px solid #e55248;color:#f3d6c8;font-family:monospace;font-size:12px;line-height:1.5">
      <div style="font-weight:700;color:#ff8f87;margin-bottom:8px">Błąd uruchamiania aplikacji</div>
      <div style="opacity:0.85;margin-bottom:12px;word-break:break-word">${String(err instanceof Error ? err.message : err)}</div>
      <button type="button" onclick="location.reload()" style="padding:6px 12px;background:#f5a623;color:#111;border:none;border-radius:4px;font-weight:700;cursor:pointer">Odśwież</button>
    </div>`;
  }
});

export type RuntimePlatform = "tauri" | "capacitor-android" | "web";

interface CapacitorLike {
  isNativePlatform?: () => boolean;
  getPlatform?: () => string;
  Plugins?: Record<string, unknown>;
}

function getCapacitorGlobal(): CapacitorLike | null {
  if (typeof window === "undefined") {
    return null;
  }
  const candidate = (window as { Capacitor?: CapacitorLike }).Capacitor;
  return candidate && typeof candidate === "object" ? candidate : null;
}

export function isDesktopTauri(): boolean {
  return typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
}

export function isAndroidOverlayWebview(): boolean {
  if (typeof window === "undefined") {
    return false;
  }
  try {
    const params = new URLSearchParams(window.location.search);
    const win = params.get("window");
    return params.get("platform") === "android" && win !== "bg-radio";
  } catch {
    return false;
  }
}

export function isAndroidMobile(): boolean {
  if (typeof window !== "undefined" && "__MSC_BG_RADIO__" in window) {
    return true;
  }
  const cap = getCapacitorGlobal();
  if (cap?.isNativePlatform?.() && cap.getPlatform?.() === "android") {
    return true;
  }
  return false;
}

export function isAndroidHeadlessRadio(): boolean {
  if (typeof window === "undefined") {
    return false;
  }
  if ("__MSC_BG_RADIO__" in window) {
    return true;
  }
  try {
    return new URLSearchParams(window.location.search).get("window") === "bg-radio";
  } catch {
    return false;
  }
}

export function isAndroidRuntime(): boolean {
  return isAndroidMobile() || isAndroidOverlayWebview();
}

export function getRuntimePlatform(): RuntimePlatform {
  if (isDesktopTauri()) {
    return "tauri";
  }
  if (isAndroidRuntime()) {
    return "capacitor-android";
  }
  return "web";
}

export function isTouchPrimary(): boolean {
  if (isAndroidMobile()) {
    return true;
  }
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
    return false;
  }
  return window.matchMedia("(pointer: coarse)").matches;
}

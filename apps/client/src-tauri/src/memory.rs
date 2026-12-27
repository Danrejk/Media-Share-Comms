//! Main window and auxiliary overlay memory management.
//!
//! On Windows, switches WebView2's `MemoryUsageTargetLevel` to `LOW` while the
//! main window is hidden in the tray or minimized to the taskbar, and on
//! auxiliary overlay windows (chat, toast, subscribe), so Chromium aggressively
//! discards idle JS, cache, and GPU buffers without disconnecting WebSockets or
//! interrupting audio. On Linux, clears WebKitGTK caches and hints glibc to
//! release free heap pages via `malloc_trim(0)`. Also emits `window:visibility`
//! so the frontend pauses CSS animations.

use std::sync::atomic::{AtomicU8, Ordering};

use tauri::{AppHandle, Emitter};
#[cfg(any(target_os = "windows", target_os = "linux"))]
use tauri::Manager;

use crate::overlay::MAIN_WINDOW_LABEL;

pub const WINDOW_VISIBILITY_EVENT: &str = "window:visibility";

#[cfg_attr(not(target_os = "windows"), allow(dead_code))]
pub const WINDOWS_WEBVIEW2_BROWSER_ARGS: &str = "--autoplay-policy=no-user-gesture-required --disable-features=Translate,BackForwardCache,MediaRouter,OptimizationHints --disk-cache-size=33554432 --media-cache-size=33554432";

const WINDOW_STATE_UNKNOWN: u8 = 0;
const WINDOW_STATE_VISIBLE: u8 = 1;
const WINDOW_STATE_HIDDEN: u8 = 2;

static LAST_MAIN_WINDOW_STATE: AtomicU8 = AtomicU8::new(WINDOW_STATE_UNKNOWN);

#[derive(Debug, Clone, Copy, serde::Serialize)]
struct WindowVisibilityPayload {
    hidden: bool,
}

fn should_apply_hidden_transition(prev_state: u8, hidden: bool) -> Option<u8> {
    let next_state = if hidden {
        WINDOW_STATE_HIDDEN
    } else {
        WINDOW_STATE_VISIBLE
    };
    if prev_state == next_state {
        None
    } else {
        Some(next_state)
    }
}

fn try_begin_hidden_transition(hidden: bool) -> bool {
    let mut prev = LAST_MAIN_WINDOW_STATE.load(Ordering::Acquire);
    loop {
        let Some(next) = should_apply_hidden_transition(prev, hidden) else {
            return false;
        };
        match LAST_MAIN_WINDOW_STATE.compare_exchange_weak(
            prev,
            next,
            Ordering::AcqRel,
            Ordering::Acquire,
        ) {
            Ok(_) => return true,
            Err(actual) => prev = actual,
        }
    }
}

#[cfg(all(target_os = "linux", target_env = "gnu"))]
pub(crate) fn trim_process_heap() {
    unsafe extern "C" {
        fn malloc_trim(pad: usize) -> i32;
    }
    // SAFETY: `malloc_trim(0)` is a thread-safe glibc call that returns free
    // top-of-heap arena pages back to the OS.
    unsafe {
        let _ = malloc_trim(0);
    }
}

#[cfg(not(all(target_os = "linux", target_env = "gnu")))]
pub(crate) fn trim_process_heap() {}

#[cfg(target_os = "windows")]
pub(crate) fn apply_auxiliary_webview_low_memory(window: &tauri::WebviewWindow) {
    let _ = window.with_webview(move |platform_webview| {
        use webview2_com::Microsoft::Web::WebView2::Win32::{
            ICoreWebView2_19, COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_LOW,
        };
        use windows_core::Interface;

        unsafe {
            if let Ok(core) = platform_webview.controller().CoreWebView2() {
                if let Ok(core_19) = core.cast::<ICoreWebView2_19>() {
                    let _ = core_19
                        .SetMemoryUsageTargetLevel(COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_LOW);
                }
            }
        }
    });
}

#[cfg(not(target_os = "windows"))]
pub(crate) fn apply_auxiliary_webview_low_memory(_window: &tauri::WebviewWindow) {}

#[cfg(target_os = "windows")]
fn apply_webview_memory_level(app: &AppHandle, low: bool) {
    let Some(main_window) = app.get_webview_window(MAIN_WINDOW_LABEL) else {
        return;
    };

    let _ = main_window.with_webview(move |platform_webview| {
        use webview2_com::Microsoft::Web::WebView2::Win32::{
            ICoreWebView2_19, COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_LOW,
            COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_NORMAL,
        };
        use windows_core::Interface;

        let target = if low {
            COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_LOW
        } else {
            COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_NORMAL
        };

        unsafe {
            if let Ok(core) = platform_webview.controller().CoreWebView2() {
                if let Ok(core_19) = core.cast::<ICoreWebView2_19>() {
                    let _ = core_19.SetMemoryUsageTargetLevel(target);
                }
            }
        }
    });
}

#[cfg(target_os = "linux")]
fn apply_webview_memory_level(app: &AppHandle, low: bool) {
    if !low {
        return;
    }
    if let Some(main_window) = app.get_webview_window(MAIN_WINDOW_LABEL) {
        let _ = main_window.with_webview(|webview| {
            use webkit2gtk::{WebContextExt, WebViewExt};
            if let Some(ctx) = webview.inner().context() {
                ctx.clear_cache();
            }
        });
    }
    trim_process_heap();
}

#[cfg(not(any(target_os = "windows", target_os = "linux")))]
fn apply_webview_memory_level(_app: &AppHandle, _low: bool) {}

/// Notifies the main window and WebView runtime whether the window is hidden
/// to the tray / minimized (`hidden = true`) or visible (`hidden = false`).
/// Deduplicates repeated calls with the same state.
pub(crate) fn set_main_window_hidden(app: &AppHandle, hidden: bool) {
    if !try_begin_hidden_transition(hidden) {
        return;
    }
    apply_webview_memory_level(app, hidden);
    let _ = app.emit_to(
        MAIN_WINDOW_LABEL,
        WINDOW_VISIBILITY_EVENT,
        WindowVisibilityPayload { hidden },
    );
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn deduplicates_hidden_state_transitions() {
        assert_eq!(should_apply_hidden_transition(0, true), Some(2));
        assert_eq!(should_apply_hidden_transition(2, true), None);
        assert_eq!(should_apply_hidden_transition(2, false), Some(1));
        assert_eq!(should_apply_hidden_transition(1, false), None);
        assert_eq!(should_apply_hidden_transition(1, true), Some(2));
        assert_eq!(should_apply_hidden_transition(0, false), Some(1));
    }

    #[test]
    fn trim_process_heap_executes_safely() {
        trim_process_heap();
    }

    #[test]
    fn windows_browser_args_include_autoplay_and_media_cache_cap() {
        assert!(WINDOWS_WEBVIEW2_BROWSER_ARGS.contains("--autoplay-policy=no-user-gesture-required"));
        assert!(WINDOWS_WEBVIEW2_BROWSER_ARGS.contains("--media-cache-size="));
    }
}

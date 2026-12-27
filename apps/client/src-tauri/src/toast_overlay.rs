//! Dedicated transparent click-through presence toast overlay window lifecycle
//! and top-right monitor placement.
//!
//! Lazily creates the WebView window only when a toast arrives and destroys
//! it cleanly once idle so zero background WebViews run when nothing is displayed.

use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Mutex;

use tauri::{
    AppHandle, Emitter, Manager, WebviewUrl, WebviewWindow, WebviewWindowBuilder,
};

use crate::overlay::{
    collect_monitors_from_webview, configure_overlay_no_focus_steal, hide_window_platform,
    monitor_to_bounds, schedule_window_destroy, show_click_through_overlay_without_focus,
    MonitorBounds,
};

pub const TOAST_OVERLAY_WINDOW_LABEL: &str = "toast_overlay";
pub const TOAST_OVERLAY_LABEL_PREFIX: &str = "toast_overlay_";
pub const TOAST_OVERLAY_PUSH_EVENT: &str = "toast_overlay:push";
pub const TOAST_OVERLAY_CLEAR_EVENT: &str = "toast_overlay:clear";

pub const TOAST_OVERLAY_WIDTH_LOGICAL: u32 = 336;
pub const TOAST_OVERLAY_HEIGHT_LOGICAL: u32 = 360;
pub const TOAST_OVERLAY_MARGIN_LOGICAL: i32 = 12;
const MAX_PENDING_TOASTS: usize = 4;

pub fn is_toast_overlay_window_label(label: &str) -> bool {
    label == TOAST_OVERLAY_WINDOW_LABEL || label.starts_with(TOAST_OVERLAY_LABEL_PREFIX)
}

#[derive(Default)]
pub struct ToastOverlayState {
    lifecycle_lock: Mutex<()>,
    active_label: Mutex<Option<String>>,
    next_seq: AtomicU64,
    pending_toasts: Mutex<Vec<serde_json::Value>>,
}

/// Computes top-right screen coordinates for the presence toast overlay window
/// inside the given monitor work area, clamped cleanly to monitor bounds.
pub fn compute_top_right_toast_position(
    monitor: MonitorBounds,
    width: u32,
    height: u32,
    margin_px: i32,
) -> (i32, i32) {
    let min_x = i64::from(monitor.x);
    let max_x = (i64::from(monitor.x) + i64::from(monitor.width) - i64::from(width)).max(min_x);
    let desired_x = i64::from(monitor.x) + i64::from(monitor.width)
        - i64::from(width)
        - i64::from(margin_px);

    let min_y = i64::from(monitor.y);
    let max_y = (i64::from(monitor.y) + i64::from(monitor.height) - i64::from(height)).max(min_y);
    let desired_y = i64::from(monitor.y) + i64::from(margin_px);

    (
        desired_x.clamp(min_x, max_x) as i32,
        desired_y.clamp(min_y, max_y) as i32,
    )
}

fn pick_target_monitor_and_scale(window: &WebviewWindow) -> Option<(MonitorBounds, f64)> {
    if let Some(primary) = window.primary_monitor().ok().flatten() {
        let bounds = monitor_to_bounds(&primary, Some(&primary));
        let scale = primary.scale_factor();
        return Some((bounds, scale));
    }

    let monitors = collect_monitors_from_webview(window);
    let target = monitors
        .iter()
        .copied()
        .find(|m| m.is_primary)
        .or_else(|| monitors.first().copied())?;
    let scale = window.scale_factor().unwrap_or(1.0);
    Some((target, scale))
}

fn place_toast_overlay_top_right(toast_window: &WebviewWindow, ui_scale: f64) {
    let Some((monitor, raw_scale)) = pick_target_monitor_and_scale(toast_window) else {
        return;
    };

    let display_scale = if raw_scale.is_finite() && raw_scale > 0.25 {
        raw_scale
    } else {
        1.0
    };
    let ui_scale = if ui_scale.is_finite() && ui_scale > 0.25 {
        ui_scale
    } else {
        1.0
    };
    let scale = display_scale * ui_scale;

    let width = ((f64::from(TOAST_OVERLAY_WIDTH_LOGICAL) * scale).round() as u32).max(1);
    let height = ((f64::from(TOAST_OVERLAY_HEIGHT_LOGICAL) * scale).round() as u32).max(1);
    let margin = (f64::from(TOAST_OVERLAY_MARGIN_LOGICAL) * scale).round() as i32;
    let (x, y) = compute_top_right_toast_position(monitor, width, height, margin);

    crate::overlay::apply_position_best_effort(
        toast_window,
        crate::overlay::OverlayPosition {
            x,
            y,
            width,
            height,
            target_area_logical: None,
        },
    );
}

fn create_toast_overlay_window(app: &AppHandle, label: &str) -> Result<WebviewWindow, String> {
    let builder = WebviewWindowBuilder::new(
        app,
        label,
        WebviewUrl::App("index.html?window=toast-overlay".into()),
    )
    .title("Presence Toast Overlay")
    .inner_size(
        f64::from(TOAST_OVERLAY_WIDTH_LOGICAL),
        f64::from(TOAST_OVERLAY_HEIGHT_LOGICAL),
    )
    .resizable(false)
    .visible(false)
    .focused(false)
    .always_on_top(true)
    .decorations(false)
    .transparent(true)
    .shadow(false)
    .closable(false)
    .skip_taskbar(true)
    .disable_drag_drop_handler();

    #[cfg(target_os = "windows")]
    let builder = builder.additional_browser_args(crate::memory::WINDOWS_WEBVIEW2_BROWSER_ARGS);

    let window = builder
        .build()
        .map_err(|err| format!("Failed to create toast overlay window '{label}': {err}"))?;

    crate::overlay::configure_webview_autoplay(&window);
    crate::memory::apply_auxiliary_webview_low_memory(&window);
    configure_overlay_no_focus_steal(&window);
    let _ = window.set_always_on_top(true);
    let _ = window.set_skip_taskbar(true);
    let ui_scale = crate::ui_scale::current_scale(app);
    let _ = window.set_zoom(ui_scale);
    place_toast_overlay_top_right(&window, ui_scale);

    Ok(window)
}

/// No-op startup hook kept for compatibility — toast overlay windows are now created lazily.
pub fn init_toast_overlay(app: &AppHandle) -> tauri::Result<()> {
    if let Some(toast_window) = app.get_webview_window(TOAST_OVERLAY_WINDOW_LABEL) {
        configure_overlay_no_focus_steal(&toast_window);
        let _ = toast_window.set_always_on_top(true);
        let _ = toast_window.set_skip_taskbar(true);
        let ui_scale = crate::ui_scale::current_scale(app);
        place_toast_overlay_top_right(&toast_window, ui_scale);
    }
    Ok(())
}

/// Repositions/rescales the active toast overlay window (if any) after a global UI scale change.
pub(crate) fn apply_ui_scale_to_window(app: &AppHandle, ui_scale: f64) {
    let active_label = app
        .try_state::<ToastOverlayState>()
        .and_then(|state| state.active_label.lock().ok().and_then(|g| g.clone()));
    if let Some(label) = active_label {
        if let Some(toast_window) = app.get_webview_window(&label) {
            let _ = toast_window.set_zoom(ui_scale);
            place_toast_overlay_top_right(&toast_window, ui_scale);
        }
    }
}

/// Returns buffered toasts for a freshly mounted toast overlay webview
/// and ensures the window is positioned and visible once WebView2 is ready.
pub fn get_toast_overlay_items(
    app: &AppHandle,
    window: &WebviewWindow,
) -> Vec<serde_json::Value> {
    let Some(state) = app.try_state::<ToastOverlayState>() else {
        return Vec::new();
    };
    let items = state
        .pending_toasts
        .lock()
        .map(|g| g.clone())
        .unwrap_or_default();
    if !items.is_empty() {
        let _ = show_click_through_overlay_without_focus(window);
    }
    items
}

/// Lazily creates or reuses the transparent click-through presence toast overlay
/// without stealing focus, and delivers the toast item to its webview.
/// MUST be invoked off the main UI thread (see `commands::push_toast_overlay`).
pub fn push_toast_overlay(app: &AppHandle, payload: serde_json::Value) -> Result<(), String> {
    let Some(state) = app.try_state::<ToastOverlayState>() else {
        return Err("Toast overlay state is not initialized".to_string());
    };
    let _guard = state
        .lifecycle_lock
        .lock()
        .unwrap_or_else(|e| e.into_inner());

    {
        let mut pending = state
            .pending_toasts
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        let new_id = payload.get("id").and_then(|v| v.as_str());
        if let Some(id) = new_id {
            pending.retain(|item| item.get("id").and_then(|v| v.as_str()) != Some(id));
        }
        pending.push(payload.clone());
        if pending.len() > MAX_PENDING_TOASTS {
            let drain_count = pending.len() - MAX_PENDING_TOASTS;
            pending.drain(0..drain_count);
        }
    }

    let existing_label = state
        .active_label
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .clone();

    let (label, toast_window, was_newly_created) = if let Some(lbl) = existing_label {
        if let Some(win) = app.get_webview_window(&lbl) {
            (lbl, win, false)
        } else {
            let seq = state.next_seq.fetch_add(1, Ordering::Relaxed) + 1;
            let new_label = format!("{TOAST_OVERLAY_LABEL_PREFIX}{seq}");
            let win = create_toast_overlay_window(app, &new_label)?;
            *state.active_label.lock().unwrap_or_else(|e| e.into_inner()) =
                Some(new_label.clone());
            (new_label, win, true)
        }
    } else {
        let seq = state.next_seq.fetch_add(1, Ordering::Relaxed) + 1;
        let new_label = format!("{TOAST_OVERLAY_LABEL_PREFIX}{seq}");
        let win = create_toast_overlay_window(app, &new_label)?;
        *state.active_label.lock().unwrap_or_else(|e| e.into_inner()) = Some(new_label.clone());
        (new_label, win, true)
    };

    if !was_newly_created {
        let ui_scale = crate::ui_scale::current_scale(app);
        place_toast_overlay_top_right(&toast_window, ui_scale);
        let _ = toast_window.set_always_on_top(true);
        let _ = toast_window.set_skip_taskbar(true);
    }
    show_click_through_overlay_without_focus(&toast_window)?;

    let _ = app.emit_to(&label, TOAST_OVERLAY_PUSH_EVENT, &payload);

    Ok(())
}

fn clear_toast_overlay_if_active(state: &ToastOverlayState, label: &str) -> bool {
    let _guard = state
        .lifecycle_lock
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    let mut active = state
        .active_label
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    if active.as_deref() != Some(label) {
        return false;
    }
    if let Ok(mut pending) = state.pending_toasts.lock() {
        pending.clear();
    }
    active.take();
    true
}

/// Cleans up toast overlay tracking when the OS/compositor destroys the window,
/// guarding against late `Destroyed` events from superseded windows.
pub fn handle_toast_overlay_window_destroyed(app: &AppHandle, label: &str) {
    let Some(state) = app.try_state::<ToastOverlayState>() else {
        return;
    };
    let _ = clear_toast_overlay_if_active(&state, label);
}

/// Clears active presence toast items, hides the toast overlay immediately,
/// and destroys the WebView cleanly so zero idle memory is retained.
pub fn hide_toast_overlay(
    app: &AppHandle,
    caller_label: Option<&str>,
) -> Result<(), String> {
    let label_to_destroy = if let Some(state) = app.try_state::<ToastOverlayState>() {
        let _guard = state
            .lifecycle_lock
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        let mut active = state
            .active_label
            .lock()
            .unwrap_or_else(|e| e.into_inner());

        if let Some(caller) = caller_label {
            if is_toast_overlay_window_label(caller) && active.as_deref() != Some(caller) {
                return Ok(());
            }
        }

        if let Ok(mut pending) = state.pending_toasts.lock() {
            pending.clear();
        }
        active.take()
    } else {
        None
    };

    if let Some(label) = label_to_destroy {
        let _ = app.emit_to(&label, TOAST_OVERLAY_CLEAR_EVENT, &serde_json::json!({}));
        if let Some(toast_window) = app.get_webview_window(&label) {
            let _ = hide_window_platform(&toast_window);
        }
        schedule_window_destroy(app.clone(), label);
    }

    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn places_toast_overlay_in_top_right_with_margin() {
        let monitor = MonitorBounds {
            x: 0,
            y: 0,
            width: 1920,
            height: 1040,
            is_primary: true,
        };
        assert_eq!(
            compute_top_right_toast_position(
                monitor,
                TOAST_OVERLAY_WIDTH_LOGICAL,
                TOAST_OVERLAY_HEIGHT_LOGICAL,
                TOAST_OVERLAY_MARGIN_LOGICAL
            ),
            (
                1920 - TOAST_OVERLAY_WIDTH_LOGICAL as i32 - TOAST_OVERLAY_MARGIN_LOGICAL,
                TOAST_OVERLAY_MARGIN_LOGICAL,
            )
        );
    }

    #[test]
    fn respects_non_zero_monitor_origin_and_clamps_small_displays() {
        let offset_monitor = MonitorBounds {
            x: 1920,
            y: 40,
            width: 1280,
            height: 760,
            is_primary: false,
        };
        assert_eq!(
            compute_top_right_toast_position(offset_monitor, 336, 360, 12),
            (1920 + 1280 - 336 - 12, 40 + 12)
        );

        let tiny_monitor = MonitorBounds {
            x: 100,
            y: 50,
            width: 300,
            height: 250,
            is_primary: true,
        };
        assert_eq!(
            compute_top_right_toast_position(tiny_monitor, 336, 360, 12),
            (100, 50)
        );
    }

    #[test]
    fn destroyed_toast_cleanup_ignores_stale_labels() {
        let state = ToastOverlayState::default();
        *state.active_label.lock().unwrap() = Some("toast_overlay_2".to_string());
        state
            .pending_toasts
            .lock()
            .unwrap()
            .push(serde_json::json!({ "id": "t1" }));

        assert!(!clear_toast_overlay_if_active(&state, "toast_overlay_1"));
        assert_eq!(
            state.active_label.lock().unwrap().as_deref(),
            Some("toast_overlay_2")
        );
        assert_eq!(state.pending_toasts.lock().unwrap().len(), 1);

        assert!(clear_toast_overlay_if_active(&state, "toast_overlay_2"));
        assert!(state.active_label.lock().unwrap().is_none());
        assert!(state.pending_toasts.lock().unwrap().is_empty());
    }
}

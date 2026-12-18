//! Dedicated transparent click-through presence toast overlay window lifecycle
//! and top-right monitor placement.

use tauri::{AppHandle, Emitter, Manager, PhysicalPosition, PhysicalSize, Position, Size, WebviewWindow};

use crate::overlay::{
    collect_monitors_from_webview, configure_overlay_no_focus_steal, hide_window_platform,
    monitor_to_bounds, show_overlay_without_focus, MonitorBounds,
};

pub const TOAST_OVERLAY_WINDOW_LABEL: &str = "toast_overlay";
pub const TOAST_OVERLAY_PUSH_EVENT: &str = "toast_overlay:push";
pub const TOAST_OVERLAY_CLEAR_EVENT: &str = "toast_overlay:clear";

pub const TOAST_OVERLAY_WIDTH_LOGICAL: u32 = 336;
pub const TOAST_OVERLAY_HEIGHT_LOGICAL: u32 = 360;
pub const TOAST_OVERLAY_MARGIN_LOGICAL: i32 = 12;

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

    if let Err(err) = toast_window.set_size(Size::Physical(PhysicalSize::new(width, height))) {
        eprintln!("[toast_overlay] Ignoring non-fatal set_size failure: {err}");
    }
    if let Err(err) = toast_window.set_position(Position::Physical(PhysicalPosition::new(x, y))) {
        eprintln!(
            "[toast_overlay] Ignoring non-fatal set_position failure (expected on Wayland): {err}"
        );
    }
}

/// Initializes the hidden transparent click-through presence toast overlay window.
pub fn init_toast_overlay(app: &AppHandle) -> tauri::Result<()> {
    if let Some(toast_window) = app.get_webview_window(TOAST_OVERLAY_WINDOW_LABEL) {
        configure_overlay_no_focus_steal(&toast_window);
        let _ = toast_window.set_always_on_top(true);
        let _ = toast_window.set_skip_taskbar(true);
        // Click-through cannot be applied on Linux before the hidden window has been
        // realized; it is set in `push_toast_overlay` after showing it.
        let ui_scale = crate::ui_scale::current_scale(app);
        place_toast_overlay_top_right(&toast_window, ui_scale);
    }
    Ok(())
}

/// Repositions/resizes the presence toast overlay after a global UI scale change.
pub(crate) fn apply_ui_scale_to_window(app: &AppHandle, ui_scale: f64) {
    if let Some(toast_window) = app.get_webview_window(TOAST_OVERLAY_WINDOW_LABEL) {
        place_toast_overlay_top_right(&toast_window, ui_scale);
    }
}

/// Places and shows the transparent click-through presence toast overlay in the
/// top-right corner of the primary monitor without stealing focus, and delivers
/// the toast item to its webview.
pub fn push_toast_overlay(app: &AppHandle, payload: serde_json::Value) -> Result<(), String> {
    let toast_window = app
        .get_webview_window(TOAST_OVERLAY_WINDOW_LABEL)
        .ok_or_else(|| "Toast overlay window is not available".to_string())?;

    let ui_scale = crate::ui_scale::current_scale(app);
    place_toast_overlay_top_right(&toast_window, ui_scale);
    let _ = toast_window.set_always_on_top(true);
    let _ = toast_window.set_skip_taskbar(true);
    show_overlay_without_focus(&toast_window)?;
    // Apply click-through only after the native window is visible/realized.
    let _ = toast_window.set_ignore_cursor_events(true);

    app.emit_to(TOAST_OVERLAY_WINDOW_LABEL, TOAST_OVERLAY_PUSH_EVENT, &payload)
        .map_err(|err| format!("Failed to emit toast overlay item: {err}"))?;

    Ok(())
}

/// Clears active presence toast items and hides the toast overlay window.
pub fn hide_toast_overlay(app: &AppHandle) -> Result<(), String> {
    let _ = app.emit_to(
        TOAST_OVERLAY_WINDOW_LABEL,
        TOAST_OVERLAY_CLEAR_EVENT,
        &serde_json::json!({}),
    );

    if let Some(toast_window) = app.get_webview_window(TOAST_OVERLAY_WINDOW_LABEL) {
        hide_window_platform(&toast_window)?;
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
}

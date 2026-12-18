//! Dedicated transparent click-through Walkie-Talkie chat overlay window lifecycle
//! and bottom-right monitor placement.

use tauri::{AppHandle, Emitter, Manager, PhysicalPosition, PhysicalSize, Position, Size, WebviewWindow};

use crate::overlay::{
    self, collect_monitors_from_webview, configure_overlay_no_focus_steal, hide_window_platform,
    monitor_to_bounds, show_overlay_without_focus, MonitorBounds,
};

pub const CHAT_OVERLAY_WINDOW_LABEL: &str = "chat_overlay";
pub const CHAT_OVERLAY_MESSAGE_EVENT: &str = "chat_overlay:message";
pub const CHAT_OVERLAY_CLEAR_EVENT: &str = "chat_overlay:clear";

pub const CHAT_OVERLAY_WIDTH_LOGICAL: u32 = 380;
pub const CHAT_OVERLAY_HEIGHT_LOGICAL: u32 = 340;
pub const CHAT_OVERLAY_MARGIN_LOGICAL: i32 = 18;

/// Computes bottom-right screen coordinates for the chat overlay window inside
/// the given monitor work area, clamped cleanly to monitor bounds.
pub fn compute_bottom_right_chat_position(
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
    let desired_y = i64::from(monitor.y) + i64::from(monitor.height)
        - i64::from(height)
        - i64::from(margin_px);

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

fn place_chat_overlay_bottom_right(chat_window: &WebviewWindow, ui_scale: f64) {
    let Some((monitor, raw_scale)) = pick_target_monitor_and_scale(chat_window) else {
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

    let width = ((f64::from(CHAT_OVERLAY_WIDTH_LOGICAL) * scale).round() as u32).max(1);
    let height = ((f64::from(CHAT_OVERLAY_HEIGHT_LOGICAL) * scale).round() as u32).max(1);
    let margin = (f64::from(CHAT_OVERLAY_MARGIN_LOGICAL) * scale).round() as i32;
    let (x, y) = compute_bottom_right_chat_position(monitor, width, height, margin);

    if let Err(err) = chat_window.set_size(Size::Physical(PhysicalSize::new(width, height))) {
        eprintln!("[chat_overlay] Ignoring non-fatal set_size failure: {err}");
    }
    if let Err(err) = chat_window.set_position(Position::Physical(PhysicalPosition::new(x, y))) {
        eprintln!(
            "[chat_overlay] Ignoring non-fatal set_position failure (expected on Wayland): {err}"
        );
    }
}

/// Initializes the hidden transparent click-through Walkie-Talkie chat overlay window.
pub fn init_chat_overlay(app: &AppHandle) -> tauri::Result<()> {
    if let Some(chat_window) = app.get_webview_window(CHAT_OVERLAY_WINDOW_LABEL) {
        overlay::configure_webview_autoplay(&chat_window);
        configure_overlay_no_focus_steal(&chat_window);
        let _ = chat_window.set_always_on_top(true);
        let _ = chat_window.set_skip_taskbar(true);
        // Click-through cannot be applied on Linux before the hidden window has been
        // realized; it is set in `push_chat_overlay_message` after showing it.
        let ui_scale = crate::ui_scale::current_scale(app);
        place_chat_overlay_bottom_right(&chat_window, ui_scale);
    }
    Ok(())
}

/// Repositions/resizes the chat overlay after a global UI scale change.
pub(crate) fn apply_ui_scale_to_window(app: &AppHandle, ui_scale: f64) {
    if let Some(chat_window) = app.get_webview_window(CHAT_OVERLAY_WINDOW_LABEL) {
        place_chat_overlay_bottom_right(&chat_window, ui_scale);
    }
}

/// Places and shows the transparent click-through Walkie-Talkie chat overlay without
/// stealing focus, and delivers the incoming chat message to its webview.
pub fn push_chat_overlay_message(
    app: &AppHandle,
    payload: serde_json::Value,
) -> Result<(), String> {
    let chat_window = app
        .get_webview_window(CHAT_OVERLAY_WINDOW_LABEL)
        .ok_or_else(|| "Chat overlay window is not available".to_string())?;

    let ui_scale = crate::ui_scale::current_scale(app);
    place_chat_overlay_bottom_right(&chat_window, ui_scale);
    let _ = chat_window.set_always_on_top(true);
    let _ = chat_window.set_skip_taskbar(true);
    show_overlay_without_focus(&chat_window)?;
    // Apply click-through only after the native window is visible/realized.
    let _ = chat_window.set_ignore_cursor_events(true);

    app.emit_to(CHAT_OVERLAY_WINDOW_LABEL, CHAT_OVERLAY_MESSAGE_EVENT, &payload)
        .map_err(|err| format!("Failed to emit chat overlay message: {err}"))?;

    Ok(())
}

/// Clears active Walkie-Talkie overlay items and hides the chat overlay window.
pub fn hide_chat_overlay(app: &AppHandle) -> Result<(), String> {
    let _ = app.emit_to(
        CHAT_OVERLAY_WINDOW_LABEL,
        CHAT_OVERLAY_CLEAR_EVENT,
        &serde_json::json!({}),
    );

    if let Some(chat_window) = app.get_webview_window(CHAT_OVERLAY_WINDOW_LABEL) {
        hide_window_platform(&chat_window)?;
    }

    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn places_chat_overlay_in_bottom_right_with_margin() {
        let monitor = MonitorBounds {
            x: 0,
            y: 0,
            width: 1920,
            height: 1040,
            is_primary: true,
        };
        assert_eq!(
            compute_bottom_right_chat_position(
                monitor,
                CHAT_OVERLAY_WIDTH_LOGICAL,
                CHAT_OVERLAY_HEIGHT_LOGICAL,
                CHAT_OVERLAY_MARGIN_LOGICAL
            ),
            (
                1920 - CHAT_OVERLAY_WIDTH_LOGICAL as i32 - CHAT_OVERLAY_MARGIN_LOGICAL,
                1040 - CHAT_OVERLAY_HEIGHT_LOGICAL as i32 - CHAT_OVERLAY_MARGIN_LOGICAL,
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
            compute_bottom_right_chat_position(offset_monitor, 380, 340, 18),
            (1920 + 1280 - 380 - 18, 40 + 760 - 340 - 18)
        );

        let tiny_monitor = MonitorBounds {
            x: 100,
            y: 50,
            width: 300,
            height: 250,
            is_primary: true,
        };
        assert_eq!(
            compute_bottom_right_chat_position(tiny_monitor, 380, 340, 18),
            (100, 50)
        );
    }
}

//! Dedicated semi-transparent, always-on-top Desktop Radio HUD overlay window.
//!
//! Lazily created when the user joins a radio channel (with HUD visible) and
//! destroyed cleanly when hidden or when leaving all radio channels so zero
//! idle WebViews remain in memory. Interactive without stealing focus from games.

use std::fs;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Mutex;

use serde::{Deserialize, Serialize};
use tauri::{
    AppHandle, Emitter, Manager, WebviewUrl, WebviewWindow, WebviewWindowBuilder,
};

use crate::overlay::{
    apply_position_best_effort, collect_monitors_from_webview, configure_overlay_no_focus_steal,
    hide_window_platform, monitor_to_bounds, schedule_window_destroy, show_overlay_without_focus,
    MonitorBounds, OverlayPosition, MAIN_WINDOW_LABEL,
};
use crate::quick_send::resolve_app_config_dir;

pub const RADIO_OVERLAY_WINDOW_LABEL: &str = "radio_overlay";
pub const RADIO_OVERLAY_LABEL_PREFIX: &str = "radio_overlay_";
pub const RADIO_OVERLAY_STATE_EVENT: &str = "radio_overlay:state";
pub const RADIO_OVERLAY_ACTION_EVENT: &str = "radio_overlay:action";

pub const RADIO_EXPANDED_WIDTH_LOGICAL: u32 = 316;
pub const RADIO_EXPANDED_BASE_HEIGHT_LOGICAL: u32 = 116;
pub const RADIO_EXTRA_ROW_HEIGHT_LOGICAL: u32 = 40;
pub const RADIO_MINIMIZED_WIDTH_LOGICAL: u32 = 176;
pub const RADIO_MINIMIZED_HEIGHT_LOGICAL: u32 = 34;
pub const RADIO_OVERLAY_MARGIN_LOGICAL: i32 = 18;
const SAVED_POS_FILE: &str = "radio-overlay-pos.json";

#[derive(Debug, Clone, Copy, Serialize, Deserialize)]
struct SavedRadioPos {
    x: i32,
    y: i32,
}

pub fn is_radio_overlay_window_label(label: &str) -> bool {
    label == RADIO_OVERLAY_WINDOW_LABEL || label.starts_with(RADIO_OVERLAY_LABEL_PREFIX)
}

#[derive(Default)]
pub struct RadioOverlayState {
    lifecycle_lock: Mutex<()>,
    active_label: Mutex<Option<String>>,
    next_seq: AtomicU64,
    last_state: Mutex<Option<serde_json::Value>>,
    saved_pos: Mutex<Option<(i32, i32)>>,
    drag_offset: Mutex<Option<(i32, i32)>>,
}

fn saved_pos_path() -> Option<PathBuf> {
    resolve_app_config_dir().map(|dir| dir.join(SAVED_POS_FILE))
}

fn load_saved_pos_from_disk() -> Option<(i32, i32)> {
    let path = saved_pos_path()?;
    let raw = fs::read_to_string(path).ok()?;
    let parsed: SavedRadioPos = serde_json::from_str(&raw).ok()?;
    Some((parsed.x, parsed.y))
}

fn persist_saved_pos_to_disk(pos: (i32, i32)) {
    let Some(path) = saved_pos_path() else {
        return;
    };
    if let Some(parent) = path.parent() {
        let _ = fs::create_dir_all(parent);
    }
    if let Ok(json) = serde_json::to_string_pretty(&SavedRadioPos { x: pos.0, y: pos.1 }) {
        let _ = fs::write(path, json);
    }
}

/// Computes logical `(width, height)` for the radio HUD based on mode and number of active channels.
pub fn compute_radio_logical_size(minimized: bool, channel_count: usize) -> (u32, u32) {
    if minimized {
        return (
            RADIO_MINIMIZED_WIDTH_LOGICAL,
            RADIO_MINIMIZED_HEIGHT_LOGICAL,
        );
    }
    let extra_rows = channel_count.saturating_sub(1) as u32;
    let height = RADIO_EXPANDED_BASE_HEIGHT_LOGICAL + extra_rows * RADIO_EXTRA_ROW_HEIGHT_LOGICAL;
    (RADIO_EXPANDED_WIDTH_LOGICAL, height)
}

/// Computes bottom-left screen coordinates clamped cleanly inside the monitor bounds.
pub fn compute_bottom_left_radio_position(
    monitor: MonitorBounds,
    width: u32,
    height: u32,
    margin_px: i32,
) -> (i32, i32) {
    let min_x = i64::from(monitor.x);
    let max_x = (i64::from(monitor.x) + i64::from(monitor.width) - i64::from(width)).max(min_x);
    let desired_x = i64::from(monitor.x) + i64::from(margin_px);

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

pub fn clamp_radio_position_to_monitor(
    monitor: MonitorBounds,
    x: i32,
    y: i32,
    width: u32,
    height: u32,
) -> (i32, i32) {
    let min_x = i64::from(monitor.x);
    let max_x = (i64::from(monitor.x) + i64::from(monitor.width) - i64::from(width)).max(min_x);
    let min_y = i64::from(monitor.y);
    let max_y = (i64::from(monitor.y) + i64::from(monitor.height) - i64::from(height)).max(min_y);
    (
        i64::from(x).clamp(min_x, max_x) as i32,
        i64::from(y).clamp(min_y, max_y) as i32,
    )
}

/// Allows dragging smoothly across the seam between connected monitors without
/// getting trapped on the current monitor. Only clamps back into the nearest
/// monitor when the window's center leaves all monitors.
pub fn clamp_radio_position_to_monitors(
    monitors: &[MonitorBounds],
    x: i32,
    y: i32,
    width: u32,
    height: u32,
) -> (i32, i32) {
    if monitors.is_empty() {
        return (x, y);
    }
    let center_x = i64::from(x) + i64::from(width) / 2;
    let center_y = i64::from(y) + i64::from(height) / 2;
    let center_on_any = monitors.iter().any(|m| {
        let right = i64::from(m.x) + i64::from(m.width);
        let bottom = i64::from(m.y) + i64::from(m.height);
        center_x >= i64::from(m.x)
            && center_x < right
            && center_y >= i64::from(m.y)
            && center_y < bottom
    });
    if center_on_any {
        return (x, y);
    }

    let nearest = monitors
        .iter()
        .copied()
        .min_by_key(|m| {
            let right = i64::from(m.x) + i64::from(m.width) - 1;
            let bottom = i64::from(m.y) + i64::from(m.height) - 1;
            let cx = center_x.clamp(i64::from(m.x), right.max(i64::from(m.x)));
            let cy = center_y.clamp(i64::from(m.y), bottom.max(i64::from(m.y)));
            let dx = center_x - cx;
            let dy = center_y - cy;
            dx * dx + dy * dy
        })
        .unwrap_or(monitors[0]);

    clamp_radio_position_to_monitor(nearest, x, y, width, height)
}

pub fn scale_css_delta_to_physical(
    delta_x_css: f64,
    delta_y_css: f64,
    scale: f64,
) -> (i32, i32) {
    let safe_scale = if scale.is_finite() && scale > 0.25 {
        scale
    } else {
        1.0
    };
    (
        (delta_x_css * safe_scale).round() as i32,
        (delta_y_css * safe_scale).round() as i32,
    )
}

fn pick_monitor_for_point(monitors: &[MonitorBounds], x: i32, y: i32) -> Option<MonitorBounds> {
    monitors
        .iter()
        .copied()
        .find(|m| {
            let right = i64::from(m.x) + i64::from(m.width);
            let bottom = i64::from(m.y) + i64::from(m.height);
            i64::from(x) >= i64::from(m.x)
                && i64::from(x) < right
                && i64::from(y) >= i64::from(m.y)
                && i64::from(y) < bottom
        })
        .or_else(|| monitors.iter().copied().find(|m| m.is_primary))
        .or_else(|| monitors.first().copied())
}

fn pick_target_monitor_and_scale(
    window: &WebviewWindow,
    preferred_point: Option<(i32, i32)>,
) -> Option<(MonitorBounds, f64)> {
    let monitors = collect_monitors_from_webview(window);
    if let Some((px, py)) = preferred_point {
        if let Some(target) = pick_monitor_for_point(&monitors, px, py) {
            let scale = window
                .current_monitor()
                .ok()
                .flatten()
                .map(|m| m.scale_factor())
                .unwrap_or_else(|| window.scale_factor().unwrap_or(1.0));
            return Some((target, scale));
        }
    }

    if let Some(primary) = window.primary_monitor().ok().flatten() {
        let bounds = monitor_to_bounds(&primary, Some(&primary));
        let scale = primary.scale_factor();
        return Some((bounds, scale));
    }

    let target = monitors
        .iter()
        .copied()
        .find(|m| m.is_primary)
        .or_else(|| monitors.first().copied())?;
    let scale = window.scale_factor().unwrap_or(1.0);
    Some((target, scale))
}

fn extract_mode_and_count(payload: Option<&serde_json::Value>) -> (bool, usize) {
    let minimized = payload
        .and_then(|v| v.get("mode"))
        .and_then(|m| m.as_str())
        == Some("minimized");
    let count = payload
        .and_then(|v| v.get("channels"))
        .and_then(|c| c.as_array())
        .map(|a| a.len())
        .unwrap_or(1);
    (minimized, count)
}

fn apply_radio_geometry(app: &AppHandle, window: &WebviewWindow, ui_scale: f64) {
    let (minimized, count, saved_pos) = if let Some(state) = app.try_state::<RadioOverlayState>() {
        let last = state.last_state.lock().ok().and_then(|g| g.clone());
        let (min, cnt) = extract_mode_and_count(last.as_ref());
        let pos = state.saved_pos.lock().ok().and_then(|g| *g);
        (min, cnt, pos)
    } else {
        (false, 1, None)
    };

    let Some((monitor, raw_scale)) = pick_target_monitor_and_scale(window, saved_pos) else {
        return;
    };
    let display_scale = if raw_scale.is_finite() && raw_scale > 0.25 {
        raw_scale
    } else {
        1.0
    };
    let safe_ui_scale = if ui_scale.is_finite() && ui_scale > 0.25 {
        ui_scale
    } else {
        1.0
    };
    let scale = display_scale * safe_ui_scale;

    let (log_w, log_h) = compute_radio_logical_size(minimized, count);
    let width = ((f64::from(log_w) * scale).round() as u32).max(1);
    let height = ((f64::from(log_h) * scale).round() as u32).max(1);
    let margin = (f64::from(RADIO_OVERLAY_MARGIN_LOGICAL) * scale).round() as i32;

    let (x, y) = if let Some((sx, sy)) = saved_pos {
        clamp_radio_position_to_monitor(monitor, sx, sy, width, height)
    } else {
        compute_bottom_left_radio_position(monitor, width, height, margin)
    };

    apply_position_best_effort(
        window,
        OverlayPosition {
            x,
            y,
            width,
            height,
            target_area_logical: None,
        },
    );
}

fn create_radio_overlay_window(app: &AppHandle, label: &str) -> Result<WebviewWindow, String> {
    let builder = WebviewWindowBuilder::new(
        app,
        label,
        WebviewUrl::App("index.html?window=radio-overlay".into()),
    )
    .title("Radio HUD Overlay")
    .inner_size(
        f64::from(RADIO_EXPANDED_WIDTH_LOGICAL),
        f64::from(RADIO_EXPANDED_BASE_HEIGHT_LOGICAL),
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
        .map_err(|err| format!("Failed to create radio overlay window '{label}': {err}"))?;

    crate::overlay::configure_webview_autoplay(&window);
    crate::memory::apply_auxiliary_webview_low_memory(&window);
    configure_overlay_no_focus_steal(&window);
    let _ = window.set_always_on_top(true);
    let _ = window.set_skip_taskbar(true);
    let ui_scale = crate::ui_scale::current_scale(app);
    let _ = window.set_zoom(ui_scale);
    apply_radio_geometry(app, &window, ui_scale);

    Ok(window)
}

pub fn init_radio_overlay(app: &AppHandle) -> tauri::Result<()> {
    if let Some(state) = app.try_state::<RadioOverlayState>() {
        if let Some(pos) = load_saved_pos_from_disk() {
            if let Ok(mut guard) = state.saved_pos.lock() {
                *guard = Some(pos);
            }
        }
    }
    Ok(())
}

pub(crate) fn apply_ui_scale_to_window(app: &AppHandle, ui_scale: f64) {
    let active_label = app
        .try_state::<RadioOverlayState>()
        .and_then(|state| state.active_label.lock().ok().and_then(|g| g.clone()));
    if let Some(label) = active_label {
        if let Some(window) = app.get_webview_window(&label) {
            let _ = window.set_zoom(ui_scale);
            apply_radio_geometry(app, &window, ui_scale);
        }
    }
}

pub fn get_radio_overlay_state(app: &AppHandle) -> Option<serde_json::Value> {
    app.try_state::<RadioOverlayState>()
        .and_then(|state| state.last_state.lock().ok().and_then(|g| g.clone()))
}

pub fn sync_radio_overlay(app: &AppHandle, payload: serde_json::Value) -> Result<(), String> {
    let Some(state) = app.try_state::<RadioOverlayState>() else {
        return Err("Radio overlay state is not initialized".to_string());
    };
    let _guard = state
        .lifecycle_lock
        .lock()
        .unwrap_or_else(|e| e.into_inner());

    let (prev_minimized, prev_count) = {
        let mut last = state.last_state.lock().unwrap_or_else(|e| e.into_inner());
        let prev = extract_mode_and_count(last.as_ref());
        *last = Some(payload.clone());
        prev
    };
    let (next_minimized, next_count) = extract_mode_and_count(Some(&payload));

    let existing_label = state
        .active_label
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .clone();

    let (label, radio_window, was_newly_created) = if let Some(lbl) = existing_label {
        if let Some(win) = app.get_webview_window(&lbl) {
            (lbl, win, false)
        } else {
            let seq = state.next_seq.fetch_add(1, Ordering::Relaxed) + 1;
            let new_label = format!("{RADIO_OVERLAY_LABEL_PREFIX}{seq}");
            let win = create_radio_overlay_window(app, &new_label)?;
            *state.active_label.lock().unwrap_or_else(|e| e.into_inner()) =
                Some(new_label.clone());
            (new_label, win, true)
        }
    } else {
        let seq = state.next_seq.fetch_add(1, Ordering::Relaxed) + 1;
        let new_label = format!("{RADIO_OVERLAY_LABEL_PREFIX}{seq}");
        let win = create_radio_overlay_window(app, &new_label)?;
        *state.active_label.lock().unwrap_or_else(|e| e.into_inner()) = Some(new_label.clone());
        (new_label, win, true)
    };

    if !was_newly_created {
        let geometry_changed =
            prev_minimized != next_minimized || prev_count != next_count;
        if geometry_changed {
            let ui_scale = crate::ui_scale::current_scale(app);
            apply_radio_geometry(app, &radio_window, ui_scale);
        }
        let _ = radio_window.set_always_on_top(true);
        let _ = radio_window.set_skip_taskbar(true);
    }

    if was_newly_created || !radio_window.is_visible().unwrap_or(false) {
        show_overlay_without_focus(&radio_window)?;
    }
    let _ = app.emit_to(&label, RADIO_OVERLAY_STATE_EVENT, &payload);
    Ok(())
}

pub fn hide_radio_overlay(app: &AppHandle) -> Result<(), String> {
    let label_to_destroy = if let Some(state) = app.try_state::<RadioOverlayState>() {
        let _guard = state
            .lifecycle_lock
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        let mut active = state
            .active_label
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        active.take()
    } else {
        None
    };

    if let Some(label) = label_to_destroy {
        if let Some(win) = app.get_webview_window(&label) {
            let _ = hide_window_platform(&win);
        }
        schedule_window_destroy(app.clone(), label);
    }
    Ok(())
}

pub fn emit_radio_overlay_action(app: &AppHandle, action: serde_json::Value) -> Result<(), String> {
    let _ = app.emit_to(MAIN_WINDOW_LABEL, RADIO_OVERLAY_ACTION_EVENT, &action);
    Ok(())
}

pub fn compute_dragged_window_position(
    cursor_x: f64,
    cursor_y: f64,
    grab_offset: (i32, i32),
) -> (i32, i32) {
    (
        (cursor_x.round() as i32).saturating_sub(grab_offset.0),
        (cursor_y.round() as i32).saturating_sub(grab_offset.1),
    )
}

pub fn start_radio_overlay_drag(app: &AppHandle) -> Result<(), String> {
    let Some(state) = app.try_state::<RadioOverlayState>() else {
        return Ok(());
    };
    let active_label = state.active_label.lock().ok().and_then(|g| g.clone());
    let Some(label) = active_label else {
        return Ok(());
    };
    let Some(window) = app.get_webview_window(&label) else {
        return Ok(());
    };
    let Ok(cursor) = window.cursor_position() else {
        return Ok(());
    };
    let Ok(pos) = window.outer_position() else {
        return Ok(());
    };
    let offset = (
        (cursor.x.round() as i32).saturating_sub(pos.x),
        (cursor.y.round() as i32).saturating_sub(pos.y),
    );
    if let Ok(mut guard) = state.drag_offset.lock() {
        *guard = Some(offset);
    }
    Ok(())
}

pub fn update_radio_overlay_drag(app: &AppHandle) -> Result<(), String> {
    let Some(state) = app.try_state::<RadioOverlayState>() else {
        return Ok(());
    };
    let (active_label, grab_offset) = {
        let label = state.active_label.lock().ok().and_then(|g| g.clone());
        let offset = state.drag_offset.lock().ok().and_then(|g| *g);
        (label, offset)
    };
    let (Some(label), Some(offset)) = (active_label, grab_offset) else {
        return Ok(());
    };
    let Some(window) = app.get_webview_window(&label) else {
        return Ok(());
    };
    let Ok(cursor) = window.cursor_position() else {
        return Ok(());
    };
    let Ok(size) = window.outer_size() else {
        return Ok(());
    };

    let (raw_x, raw_y) = compute_dragged_window_position(cursor.x, cursor.y, offset);
    let monitors = collect_monitors_from_webview(&window);
    let (final_x, final_y) =
        clamp_radio_position_to_monitors(&monitors, raw_x, raw_y, size.width, size.height);

    let _ = window.set_position(tauri::PhysicalPosition::new(final_x, final_y));
    if let Ok(mut saved) = state.saved_pos.lock() {
        *saved = Some((final_x, final_y));
    }
    Ok(())
}

pub fn end_radio_overlay_drag(app: &AppHandle) -> Result<(), String> {
    let Some(state) = app.try_state::<RadioOverlayState>() else {
        return Ok(());
    };
    if let Ok(mut guard) = state.drag_offset.lock() {
        *guard = None;
    }
    let pos_to_save = state.saved_pos.lock().ok().and_then(|g| *g);
    if let Some(pos) = pos_to_save {
        persist_saved_pos_to_disk(pos);
    }
    Ok(())
}

pub fn move_radio_overlay_by(app: &AppHandle, delta_x: f64, delta_y: f64) -> Result<(), String> {
    if !delta_x.is_finite() || !delta_y.is_finite() {
        return Ok(());
    }
    let Some(state) = app.try_state::<RadioOverlayState>() else {
        return Ok(());
    };
    let active_label = state.active_label.lock().ok().and_then(|g| g.clone());
    let Some(label) = active_label else {
        return Ok(());
    };
    let Some(window) = app.get_webview_window(&label) else {
        return Ok(());
    };
    let Ok(pos) = window.outer_position() else {
        return Ok(());
    };
    let Ok(size) = window.outer_size() else {
        return Ok(());
    };

    let raw_scale = window.scale_factor().unwrap_or(1.0) * crate::ui_scale::current_scale(app);
    let (dx, dy) = scale_css_delta_to_physical(delta_x, delta_y, raw_scale);
    if dx == 0 && dy == 0 {
        return Ok(());
    }

    let raw_x = pos.x.saturating_add(dx);
    let raw_y = pos.y.saturating_add(dy);
    let monitors = collect_monitors_from_webview(&window);
    let (final_x, final_y) =
        clamp_radio_position_to_monitors(&monitors, raw_x, raw_y, size.width, size.height);

    let _ = window.set_position(tauri::PhysicalPosition::new(final_x, final_y));
    if let Ok(mut saved) = state.saved_pos.lock() {
        *saved = Some((final_x, final_y));
    }
    persist_saved_pos_to_disk((final_x, final_y));
    Ok(())
}

pub fn handle_radio_overlay_window_destroyed(app: &AppHandle, label: &str) {
    let Some(state) = app.try_state::<RadioOverlayState>() else {
        return;
    };
    let _guard = state
        .lifecycle_lock
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    let mut active = state
        .active_label
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    if active.as_deref() == Some(label) {
        active.take();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn computes_radio_logical_size_for_expanded_and_minimized() {
        assert_eq!(compute_radio_logical_size(true, 1), (176, 34));
        assert_eq!(compute_radio_logical_size(true, 4), (176, 34));
        assert_eq!(compute_radio_logical_size(false, 1), (316, 116));
        assert_eq!(compute_radio_logical_size(false, 2), (316, 156));
        assert_eq!(compute_radio_logical_size(false, 3), (316, 196));
        assert_eq!(compute_radio_logical_size(false, 6), (316, 316));
    }

    #[test]
    fn computes_dragged_window_position_from_physical_cursor() {
        // Grabbed at (120, 14) inside a window at (1000, 1200) -> cursor at (1120, 1214)
        let offset = (120, 14);
        assert_eq!(
            compute_dragged_window_position(1120.0, 1214.0, offset),
            (1000, 1200)
        );
        // Dragged up to top of a 1440p monitor (cursor at 2100, 30)
        assert_eq!(
            compute_dragged_window_position(2100.0, 30.0, offset),
            (1980, 16)
        );
    }

    #[test]
    fn scales_css_deltas_to_physical_pixels() {
        assert_eq!(scale_css_delta_to_physical(100.0, -50.0, 1.0), (100, -50));
        assert_eq!(scale_css_delta_to_physical(100.0, -50.0, 1.25), (125, -63));
        assert_eq!(scale_css_delta_to_physical(100.0, -50.0, 1.5), (150, -75));
        assert_eq!(scale_css_delta_to_physical(100.0, -50.0, 2.0), (200, -100));
        // Invalid scale safely falls back to 1.0
        assert_eq!(scale_css_delta_to_physical(40.0, 20.0, 0.0), (40, 20));
    }

    #[test]
    fn allows_crossing_seam_between_monitors_and_clamps_outer_edges() {
        let primary = MonitorBounds {
            x: 0,
            y: 0,
            width: 1920,
            height: 1080,
            is_primary: true,
        };
        let secondary = MonitorBounds {
            x: 1920,
            y: 0,
            width: 2560,
            height: 1440,
            is_primary: false,
        };
        let monitors = [primary, secondary];

        // Straddling the seam between primary (0..1920) and secondary (1920..4480)
        // center_x = 1750 + 158 = 1908 (on primary) -> allowed freely without clamping back to 1604
        assert_eq!(
            clamp_radio_position_to_monitors(&monitors, 1750, 200, 316, 156),
            (1750, 200)
        );
        // center_x = 1800 + 158 = 1958 (on secondary) -> allowed freely
        assert_eq!(
            clamp_radio_position_to_monitors(&monitors, 1800, 200, 316, 156),
            (1800, 200)
        );
        // Moving past the far-left outer edge of primary clamps back onto primary
        assert_eq!(
            clamp_radio_position_to_monitors(&monitors, -250, 200, 316, 156),
            (0, 200)
        );
        // Moving past the far-right outer edge of secondary clamps back onto secondary
        assert_eq!(
            clamp_radio_position_to_monitors(&monitors, 4400, 200, 316, 156),
            (4164, 200)
        );
    }

    #[test]
    fn computes_and_clamps_bottom_left_position() {
        let monitor = MonitorBounds {
            x: 0,
            y: 0,
            width: 1920,
            height: 1080,
            is_primary: true,
        };
        assert_eq!(
            compute_bottom_left_radio_position(monitor, 316, 104, 18),
            (18, 958)
        );
        assert_eq!(
            clamp_radio_position_to_monitor(monitor, -50, 2000, 316, 104),
            (0, 976)
        );
        assert_eq!(
            clamp_radio_position_to_monitor(monitor, 5000, -10, 316, 104),
            (1604, 0)
        );
    }
}

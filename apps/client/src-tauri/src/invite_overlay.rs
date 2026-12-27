//! Dedicated transparent centered channel invite hologram overlay windows
//! lifecycle and primary-monitor placement.
//!
//! Each incoming invitation spawns its own independent WebView window
//! (`invite_overlay_<seq>`) of fixed size so multiple invitations can be
//! viewed, dragged, accepted, or dismissed independently — just like media
//! overlay windows. Each window is destroyed cleanly once dismissed or expired.

use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Mutex;

use tauri::{
    AppHandle, Emitter, Manager, WebviewUrl, WebviewWindow, WebviewWindowBuilder,
};

use crate::overlay::{
    collect_monitors_from_webview, configure_overlay_no_focus_steal, hide_window_platform,
    monitor_to_bounds, schedule_window_destroy, show_overlay_without_focus, MonitorBounds,
    MAIN_WINDOW_LABEL,
};

pub const INVITE_OVERLAY_WINDOW_LABEL: &str = "invite_overlay";
pub const INVITE_OVERLAY_LABEL_PREFIX: &str = "invite_overlay_";
pub const INVITE_OVERLAY_PUSH_EVENT: &str = "invite_overlay:push";
pub const INVITE_OVERLAY_CLEAR_EVENT: &str = "invite_overlay:clear";
pub const INVITE_OVERLAY_ACTION_EVENT: &str = "invite_overlay:action";

pub const INVITE_OVERLAY_WIDTH_LOGICAL: u32 = 468;
pub const INVITE_OVERLAY_HEIGHT_LOGICAL: u32 = 340;
const INVITE_CASCADE_STEP_PX: i32 = 28;
const INVITE_CASCADE_WRAP: usize = 6;

pub fn is_invite_overlay_window_label(label: &str) -> bool {
    label == INVITE_OVERLAY_WINDOW_LABEL || label.starts_with(INVITE_OVERLAY_LABEL_PREFIX)
}

struct InviteWindowEntry {
    invite_id: String,
    payload: serde_json::Value,
    drag_offset: Option<(i32, i32)>,
}

#[derive(Default)]
pub struct InviteOverlayState {
    lifecycle_lock: Mutex<()>,
    next_seq: AtomicU64,
    windows: Mutex<HashMap<String, InviteWindowEntry>>,
}

/// Computes centered screen coordinates for the invite hologram overlay window
/// inside the given monitor work area, with an optional cascade offset when
/// multiple invitation windows are open simultaneously.
#[cfg(test)]
pub fn compute_center_invite_position(
    monitor: MonitorBounds,
    width: u32,
    height: u32,
) -> (i32, i32) {
    compute_cascaded_invite_position(monitor, width, height, 0)
}

pub fn compute_cascaded_invite_position(
    monitor: MonitorBounds,
    width: u32,
    height: u32,
    cascade_index: usize,
) -> (i32, i32) {
    let min_x = i64::from(monitor.x);
    let max_x = (i64::from(monitor.x) + i64::from(monitor.width) - i64::from(width)).max(min_x);
    let min_y = i64::from(monitor.y);
    let max_y = (i64::from(monitor.y) + i64::from(monitor.height) - i64::from(height)).max(min_y);

    let step_idx = (cascade_index % INVITE_CASCADE_WRAP) as i64;
    let offset = step_idx * i64::from(INVITE_CASCADE_STEP_PX);

    let base_x = i64::from(monitor.x) + (i64::from(monitor.width) - i64::from(width)) / 2;
    let base_y = i64::from(monitor.y) + (i64::from(monitor.height) - i64::from(height)) / 2;

    let desired_x = base_x + offset;
    let desired_y = base_y + offset;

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

fn place_invite_overlay_window(
    invite_window: &WebviewWindow,
    ui_scale: f64,
    cascade_index: usize,
) {
    let Some((monitor, raw_scale)) = pick_target_monitor_and_scale(invite_window) else {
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

    let width = ((f64::from(INVITE_OVERLAY_WIDTH_LOGICAL) * scale).round() as u32)
        .max(1)
        .min(monitor.width.max(1));
    let height = ((f64::from(INVITE_OVERLAY_HEIGHT_LOGICAL) * scale).round() as u32)
        .max(1)
        .min(monitor.height.max(1));

    let (x, y) = compute_cascaded_invite_position(monitor, width, height, cascade_index);

    crate::overlay::apply_position_best_effort(
        invite_window,
        crate::overlay::OverlayPosition {
            x,
            y,
            width,
            height,
            target_area_logical: None,
        },
    );
}

fn create_invite_overlay_window(
    app: &AppHandle,
    label: &str,
    cascade_index: usize,
) -> Result<WebviewWindow, String> {
    let builder = WebviewWindowBuilder::new(
        app,
        label,
        WebviewUrl::App("index.html?window=invite-overlay".into()),
    )
    .title("Channel Invite Overlay")
    .inner_size(
        f64::from(INVITE_OVERLAY_WIDTH_LOGICAL),
        f64::from(INVITE_OVERLAY_HEIGHT_LOGICAL),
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
        .map_err(|err| format!("Failed to create invite overlay window '{label}': {err}"))?;

    crate::overlay::configure_webview_autoplay(&window);
    crate::memory::apply_auxiliary_webview_low_memory(&window);
    configure_overlay_no_focus_steal(&window);
    let _ = window.set_always_on_top(true);
    let _ = window.set_skip_taskbar(true);
    let ui_scale = crate::ui_scale::current_scale(app);
    let _ = window.set_zoom(ui_scale);
    place_invite_overlay_window(&window, ui_scale, cascade_index);

    Ok(window)
}

pub fn init_invite_overlay(app: &AppHandle) -> tauri::Result<()> {
    if let Some(invite_window) = app.get_webview_window(INVITE_OVERLAY_WINDOW_LABEL) {
        configure_overlay_no_focus_steal(&invite_window);
        let _ = invite_window.set_always_on_top(true);
        let _ = invite_window.set_skip_taskbar(true);
        let ui_scale = crate::ui_scale::current_scale(app);
        place_invite_overlay_window(&invite_window, ui_scale, 0);
    }
    Ok(())
}

#[allow(dead_code)]
pub(crate) fn apply_ui_scale_to_window(app: &AppHandle, ui_scale: f64) {
    let labels: Vec<String> = app
        .try_state::<InviteOverlayState>()
        .and_then(|state| {
            state
                .windows
                .lock()
                .ok()
                .map(|g| g.keys().cloned().collect())
        })
        .unwrap_or_default();

    for label in labels {
        if let Some(invite_window) = app.get_webview_window(&label) {
            let _ = invite_window.set_zoom(ui_scale);
        }
    }
}

pub fn get_invite_overlay_items(
    app: &AppHandle,
    window: &WebviewWindow,
) -> Vec<serde_json::Value> {
    let Some(state) = app.try_state::<InviteOverlayState>() else {
        return Vec::new();
    };
    let label = window.label();
    let item = state
        .windows
        .lock()
        .ok()
        .and_then(|g| g.get(label).map(|entry| entry.payload.clone()));

    if let Some(payload) = item {
        let _ = show_overlay_without_focus(window);
        vec![payload]
    } else {
        Vec::new()
    }
}

pub fn push_invite_overlay(app: &AppHandle, payload: serde_json::Value) -> Result<(), String> {
    let Some(state) = app.try_state::<InviteOverlayState>() else {
        return Err("Invite overlay state is not initialized".to_string());
    };
    let _guard = state
        .lifecycle_lock
        .lock()
        .unwrap_or_else(|e| e.into_inner());

    let invite_id = payload
        .get("inviteId")
        .and_then(|v| v.as_str())
        .unwrap_or_default()
        .to_string();

    // If a window already shows this exact inviteId, just refresh it in place.
    let existing_for_id = if !invite_id.is_empty() {
        state.windows.lock().ok().and_then(|g| {
            g.iter()
                .find(|(_, e)| e.invite_id == invite_id)
                .map(|(k, _)| k.clone())
        })
    } else {
        None
    };

    if let Some(existing_label) = existing_for_id {
        if let Some(win) = app.get_webview_window(&existing_label) {
            if let Ok(mut map) = state.windows.lock() {
                if let Some(entry) = map.get_mut(&existing_label) {
                    entry.payload = payload.clone();
                }
            }
            let _ = show_overlay_without_focus(&win);
            let _ = app.emit_to(&existing_label, INVITE_OVERLAY_PUSH_EVENT, &payload);
            return Ok(());
        } else if let Ok(mut map) = state.windows.lock() {
            map.remove(&existing_label);
        }
    }

    let cascade_index = state
        .windows
        .lock()
        .map(|g| g.len())
        .unwrap_or(0);
    let seq = state.next_seq.fetch_add(1, Ordering::Relaxed) + 1;
    let new_label = format!("{INVITE_OVERLAY_LABEL_PREFIX}{seq}");

    let invite_window = create_invite_overlay_window(app, &new_label, cascade_index)?;

    {
        let mut map = state.windows.lock().unwrap_or_else(|e| e.into_inner());
        map.insert(
            new_label.clone(),
            InviteWindowEntry {
                invite_id,
                payload: payload.clone(),
                drag_offset: None,
            },
        );
    }

    show_overlay_without_focus(&invite_window)?;
    let _ = app.emit_to(&new_label, INVITE_OVERLAY_PUSH_EVENT, &payload);

    Ok(())
}

pub fn respond_invite_overlay(
    app: &AppHandle,
    caller_label: &str,
    payload: serde_json::Value,
) -> Result<(), String> {
    if let Some(state) = app.try_state::<InviteOverlayState>() {
        if let Ok(mut map) = state.windows.lock() {
            map.remove(caller_label);
        }
    }

    let _ = app.emit_to(MAIN_WINDOW_LABEL, INVITE_OVERLAY_ACTION_EVENT, &payload);
    Ok(())
}

fn clamp_invite_position_to_monitors(
    monitors: &[MonitorBounds],
    raw_x: i32,
    raw_y: i32,
    width: u32,
    height: u32,
) -> (i32, i32) {
    if monitors.is_empty() {
        return (raw_x, raw_y);
    }
    let w = i64::from(width);
    let h = i64::from(height);
    let cx = i64::from(raw_x) + w / 2;
    let cy = i64::from(raw_y) + h / 2;
    let target = monitors
        .iter()
        .copied()
        .find(|m| {
            cx >= i64::from(m.x)
                && cx < i64::from(m.x) + i64::from(m.width)
                && cy >= i64::from(m.y)
                && cy < i64::from(m.y) + i64::from(m.height)
        })
        .or_else(|| monitors.iter().copied().find(|m| m.is_primary))
        .unwrap_or(monitors[0]);

    let min_x = i64::from(target.x);
    let max_x = (i64::from(target.x) + i64::from(target.width) - w).max(min_x);
    let min_y = i64::from(target.y);
    let max_y = (i64::from(target.y) + i64::from(target.height) - h).max(min_y);
    (
        i64::from(raw_x).clamp(min_x, max_x) as i32,
        i64::from(raw_y).clamp(min_y, max_y) as i32,
    )
}

pub fn start_invite_overlay_drag(app: &AppHandle, caller_label: &str) -> Result<(), String> {
    let Some(state) = app.try_state::<InviteOverlayState>() else {
        return Ok(());
    };
    let Some(window) = app.get_webview_window(caller_label) else {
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
    if let Ok(mut map) = state.windows.lock() {
        if let Some(entry) = map.get_mut(caller_label) {
            entry.drag_offset = Some(offset);
        }
    }
    Ok(())
}

pub fn update_invite_overlay_drag(app: &AppHandle, caller_label: &str) -> Result<(), String> {
    let Some(state) = app.try_state::<InviteOverlayState>() else {
        return Ok(());
    };
    let grab_offset = state
        .windows
        .lock()
        .ok()
        .and_then(|g| g.get(caller_label).and_then(|e| e.drag_offset));
    let Some(offset) = grab_offset else {
        return Ok(());
    };
    let Some(window) = app.get_webview_window(caller_label) else {
        return Ok(());
    };
    let Ok(cursor) = window.cursor_position() else {
        return Ok(());
    };
    let Ok(size) = window.outer_size() else {
        return Ok(());
    };

    let raw_x = (cursor.x.round() as i32).saturating_sub(offset.0);
    let raw_y = (cursor.y.round() as i32).saturating_sub(offset.1);
    let monitors = collect_monitors_from_webview(&window);
    let (final_x, final_y) =
        clamp_invite_position_to_monitors(&monitors, raw_x, raw_y, size.width, size.height);
    let _ = window.set_position(tauri::PhysicalPosition::new(final_x, final_y));
    Ok(())
}

pub fn end_invite_overlay_drag(app: &AppHandle, caller_label: &str) -> Result<(), String> {
    let Some(state) = app.try_state::<InviteOverlayState>() else {
        return Ok(());
    };
    if let Ok(mut map) = state.windows.lock() {
        if let Some(entry) = map.get_mut(caller_label) {
            entry.drag_offset = None;
        }
    }
    Ok(())
}

pub fn handle_invite_overlay_window_destroyed(app: &AppHandle, label: &str) {
    let Some(state) = app.try_state::<InviteOverlayState>() else {
        return;
    };
    if let Ok(mut map) = state.windows.lock() {
        map.remove(label);
    };
}

pub fn hide_invite_overlay(
    app: &AppHandle,
    caller_label: Option<&str>,
) -> Result<(), String> {
    let labels_to_destroy: Vec<String> = if let Some(state) = app.try_state::<InviteOverlayState>()
    {
        let _guard = state
            .lifecycle_lock
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        let mut map = state.windows.lock().unwrap_or_else(|e| e.into_inner());

        if let Some(caller) = caller_label {
            if is_invite_overlay_window_label(caller) {
                map.remove(caller);
                vec![caller.to_string()]
            } else {
                map.drain().map(|(k, _)| k).collect()
            }
        } else {
            map.drain().map(|(k, _)| k).collect()
        }
    } else {
        Vec::new()
    };

    for label in labels_to_destroy {
        let _ = app.emit_to(&label, INVITE_OVERLAY_CLEAR_EVENT, &serde_json::json!({}));
        if let Some(invite_window) = app.get_webview_window(&label) {
            let _ = hide_window_platform(&invite_window);
        }
        schedule_window_destroy(app.clone(), label);
    }

    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn centers_invite_overlay_on_primary_monitor() {
        let monitor = MonitorBounds {
            x: 0,
            y: 0,
            width: 1920,
            height: 1080,
            is_primary: true,
        };
        assert_eq!(
            compute_center_invite_position(
                monitor,
                INVITE_OVERLAY_WIDTH_LOGICAL,
                INVITE_OVERLAY_HEIGHT_LOGICAL,
            ),
            (726, 370)
        );
    }

    #[test]
    fn cascades_multiple_invite_overlay_windows_cleanly() {
        let monitor = MonitorBounds {
            x: 0,
            y: 0,
            width: 1920,
            height: 1080,
            is_primary: true,
        };
        let p0 = compute_cascaded_invite_position(
            monitor,
            INVITE_OVERLAY_WIDTH_LOGICAL,
            INVITE_OVERLAY_HEIGHT_LOGICAL,
            0,
        );
        let p1 = compute_cascaded_invite_position(
            monitor,
            INVITE_OVERLAY_WIDTH_LOGICAL,
            INVITE_OVERLAY_HEIGHT_LOGICAL,
            1,
        );
        assert_eq!(p0, (726, 370));
        assert_eq!(p1, (726 + INVITE_CASCADE_STEP_PX, 370 + INVITE_CASCADE_STEP_PX));
    }
}

//! Dedicated transparent click-through Walkie-Talkie chat overlay window lifecycle
//! and bottom-right monitor placement.
//!
//! Lazily creates the WebView window only when a chat packet arrives and destroys
//! it cleanly once idle so zero background WebViews run when nothing is displayed.

use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Mutex;
#[cfg(target_os = "windows")]
use std::time::Duration;

use tauri::{
    AppHandle, Emitter, Manager, WebviewUrl, WebviewWindow, WebviewWindowBuilder,
};

use crate::overlay::{
    self, collect_monitors_from_webview, configure_overlay_no_focus_steal, hide_window_platform,
    monitor_to_bounds, schedule_window_destroy, show_click_through_overlay_without_focus,
    MonitorBounds,
};

pub const CHAT_OVERLAY_WINDOW_LABEL: &str = "chat_overlay";
pub const CHAT_OVERLAY_LABEL_PREFIX: &str = "chat_overlay_";
pub const CHAT_OVERLAY_MESSAGE_EVENT: &str = "chat_overlay:message";
pub const CHAT_OVERLAY_CLEAR_EVENT: &str = "chat_overlay:clear";
pub const CHAT_OVERLAY_LIVE_VOICE_EVENT: &str = "chat_overlay:live_voice";
pub const CHAT_OVERLAY_DISMISSED_EVENT: &str = "chat_overlay:dismissed";

pub const CHAT_OVERLAY_WIDTH_LOGICAL: u32 = 960;
pub const CHAT_OVERLAY_HEIGHT_LOGICAL: u32 = 860;
pub const CHAT_OVERLAY_MARGIN_LOGICAL: i32 = 18;
const MAX_PENDING_CHAT_MESSAGES: usize = 24;

pub fn is_chat_overlay_window_label(label: &str) -> bool {
    label == CHAT_OVERLAY_WINDOW_LABEL || label.starts_with(CHAT_OVERLAY_LABEL_PREFIX)
}

#[derive(Debug, Clone, Copy, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(not(target_os = "windows"), allow(dead_code))]
pub struct ChatOverlayHitRect {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
    #[serde(default)]
    pub viewport_width: Option<f64>,
    #[serde(default)]
    pub viewport_height: Option<f64>,
}

#[derive(Default)]
pub struct ChatOverlayState {
    lifecycle_lock: Mutex<()>,
    active_label: Mutex<Option<String>>,
    next_seq: AtomicU64,
    pending_messages: Mutex<Vec<serde_json::Value>>,
    pending_live_voices: Mutex<Vec<serde_json::Value>>,
    hit_rects: Mutex<Vec<ChatOverlayHitRect>>,
    hit_rects_version: AtomicU64,
    #[cfg(target_os = "windows")]
    hit_test_running: AtomicBool,
    cursor_interactive: AtomicBool,
}

#[cfg_attr(not(target_os = "windows"), allow(dead_code))]
fn should_skip_hit_test(
    last_cursor: Option<(i32, i32)>,
    cursor: (i32, i32),
    last_rects_version: u64,
    rects_version: u64,
) -> bool {
    last_cursor == Some(cursor) && last_rects_version == rects_version
}

fn should_forward_live_voice_level(has_active_window: bool, has_matching_stream: bool) -> bool {
    has_active_window && has_matching_stream
}

fn clear_chat_overlay_transient_state(state: &ChatOverlayState) {
    if let Ok(mut pending) = state.pending_messages.lock() {
        pending.clear();
    }
    if let Ok(mut live) = state.pending_live_voices.lock() {
        live.clear();
    }
    if let Ok(mut rects) = state.hit_rects.lock() {
        rects.clear();
    }
    state.hit_rects_version.fetch_add(1, Ordering::Release);
    state.cursor_interactive.store(false, Ordering::Release);
}

fn set_chat_overlay_interactive(
    window: &WebviewWindow,
    state: &ChatOverlayState,
    interactive: bool,
) {
    state.cursor_interactive.store(interactive, Ordering::Release);
    let win = window.clone();
    let _ = window.run_on_main_thread(move || {
        #[cfg(target_os = "windows")]
        {
            use windows_sys::Win32::Foundation::HWND;
            use windows_sys::Win32::UI::WindowsAndMessaging::{
                GetWindowLongW, SetWindowLongW, GWL_EXSTYLE, WS_EX_LAYERED, WS_EX_NOACTIVATE,
                WS_EX_TOOLWINDOW, WS_EX_TRANSPARENT,
            };

            if let Ok(raw_hwnd) = win.hwnd() {
                let hwnd = raw_hwnd.0 as HWND;
                unsafe {
                    let ex_style = GetWindowLongW(hwnd, GWL_EXSTYLE);
                    let base = ex_style
                        | (WS_EX_LAYERED | WS_EX_NOACTIVATE | WS_EX_TOOLWINDOW) as i32;
                    let target = if interactive {
                        base & !(WS_EX_TRANSPARENT as i32)
                    } else {
                        base | (WS_EX_TRANSPARENT as i32)
                    };
                    if target != ex_style {
                        SetWindowLongW(hwnd, GWL_EXSTYLE, target);
                    }
                }
            }
        }
        #[cfg(not(target_os = "windows"))]
        {
            let _ = win.set_ignore_cursor_events(!interactive);
        }
    });
}

#[cfg(target_os = "windows")]
fn ensure_hit_test_worker(app: &AppHandle) {
    let Some(state) = app.try_state::<ChatOverlayState>() else {
        return;
    };
    if state
        .hit_test_running
        .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
        .is_err()
    {
        return;
    }

    let app_handle = app.clone();
    std::thread::spawn(move || {
        use windows_sys::Win32::Foundation::{HWND, POINT, RECT};
        use windows_sys::Win32::Graphics::Gdi::ClientToScreen;
        use windows_sys::Win32::UI::WindowsAndMessaging::{
            GetClientRect, GetCursorPos, GetWindowRect,
        };

        let mut rects_buf: Vec<ChatOverlayHitRect> = Vec::new();
        let mut sleep_ms: u64 = 32;
        let mut last_cursor: Option<(i32, i32)> = None;
        let mut last_rects_version: u64 = 0;
        let mut loaded_rects_version: Option<u64> = None;

        loop {
            std::thread::sleep(Duration::from_millis(sleep_ms));

            let Some(state) = app_handle.try_state::<ChatOverlayState>() else {
                break;
            };
            let active_label = state
                .active_label
                .lock()
                .ok()
                .and_then(|g| g.clone());
            let Some(label) = active_label else {
                state.cursor_interactive.store(false, Ordering::Release);
                state.hit_test_running.store(false, Ordering::Release);
                break;
            };
            let Some(win) = app_handle.get_webview_window(&label) else {
                state.cursor_interactive.store(false, Ordering::Release);
                state.hit_test_running.store(false, Ordering::Release);
                break;
            };

            let rects_version = state.hit_rects_version.load(Ordering::Acquire);
            if loaded_rects_version != Some(rects_version) {
                rects_buf.clear();
                if let Ok(guard) = state.hit_rects.lock() {
                    rects_buf.extend_from_slice(&guard);
                }
                loaded_rects_version = Some(rects_version);
            }
            sleep_ms = if rects_buf.is_empty() { 64 } else { 32 };

            let mut is_over_card = false;
            if !rects_buf.is_empty() {
                if let Ok(raw_hwnd) = win.hwnd() {
                    let hwnd = raw_hwnd.0 as HWND;
                    let mut pt = POINT { x: 0, y: 0 };
                    let got_cursor = unsafe { GetCursorPos(&mut pt) != 0 };
                    if got_cursor {
                        let cursor = (pt.x, pt.y);
                        if should_skip_hit_test(
                            last_cursor,
                            cursor,
                            last_rects_version,
                            rects_version,
                        ) {
                            continue;
                        }
                        let mut client_rc = RECT {
                            left: 0,
                            top: 0,
                            right: 0,
                            bottom: 0,
                        };
                        let mut origin = POINT { x: 0, y: 0 };
                        let (ok, left, top, phys_w, phys_h) = unsafe {
                            if GetClientRect(hwnd, &mut client_rc) != 0
                                && ClientToScreen(hwnd, &mut origin) != 0
                                && client_rc.right > client_rc.left
                                && client_rc.bottom > client_rc.top
                            {
                                (
                                    true,
                                    origin.x,
                                    origin.y,
                                    f64::from(client_rc.right - client_rc.left),
                                    f64::from(client_rc.bottom - client_rc.top),
                                )
                            } else {
                                let mut wr = RECT {
                                    left: 0,
                                    top: 0,
                                    right: 0,
                                    bottom: 0,
                                };
                                if GetWindowRect(hwnd, &mut wr) != 0 {
                                    (
                                        true,
                                        wr.left,
                                        wr.top,
                                        f64::from(wr.right - wr.left),
                                        f64::from(wr.bottom - wr.top),
                                    )
                                } else {
                                    (false, 0, 0, 0.0, 0.0)
                                }
                            }
                        };
                        if ok && phys_w > 0.0 && phys_h > 0.0 {
                            let raw_scale = win.scale_factor().unwrap_or(1.0);
                            let display_scale = if raw_scale.is_finite() && raw_scale > 0.25 {
                                raw_scale
                            } else {
                                1.0
                            };
                            let raw_ui = crate::ui_scale::current_scale(&app_handle);
                            let ui_scale = if raw_ui.is_finite() && raw_ui > 0.25 {
                                raw_ui
                            } else {
                                1.0
                            };
                            let fallback_scale = display_scale * ui_scale;
                            let dx = f64::from(pt.x - left);
                            let dy = f64::from(pt.y - top);
                            is_over_card = rects_buf.iter().any(|r| {
                                let (rel_x, rel_y) = match (r.viewport_width, r.viewport_height) {
                                    (Some(vw), Some(vh))
                                        if vw.is_finite()
                                            && vh.is_finite()
                                            && vw > 0.0
                                            && vh > 0.0 =>
                                    {
                                        ((dx / phys_w) * vw, (dy / phys_h) * vh)
                                    }
                                    _ => (dx / fallback_scale, dy / fallback_scale),
                                };
                                rel_x >= r.x
                                    && rel_x <= r.x + r.width
                                    && rel_y >= r.y
                                    && rel_y <= r.y + r.height
                            });
                            last_cursor = Some(cursor);
                            last_rects_version = rects_version;
                        } else {
                            last_cursor = None;
                        }
                    } else {
                        last_cursor = None;
                    }
                } else {
                    last_cursor = None;
                }
            } else {
                last_cursor = None;
            }

            if is_over_card != state.cursor_interactive.load(Ordering::Acquire) {
                set_chat_overlay_interactive(&win, &state, is_over_card);
            }
        }
    });
}

/// Updates the active clickable card hit-regions inside the chat overlay window.
/// Empty regions stay click-through while hovering a message card enables click-to-dismiss.
pub fn set_chat_overlay_hit_rects(app: &AppHandle, rects: Vec<ChatOverlayHitRect>) {
    let Some(state) = app.try_state::<ChatOverlayState>() else {
        return;
    };
    let is_empty = rects.is_empty();
    if let Ok(mut guard) = state.hit_rects.lock() {
        *guard = rects;
    }
    state.hit_rects_version.fetch_add(1, Ordering::Release);
    if is_empty {
        if let Some(label) = state.active_label.lock().ok().and_then(|g| g.clone()) {
            if let Some(win) = app.get_webview_window(&label) {
                set_chat_overlay_interactive(&win, &state, false);
            }
        } else {
            state.cursor_interactive.store(false, Ordering::Release);
        }
    } else {
        #[cfg(target_os = "windows")]
        ensure_hit_test_worker(app);
    }
}

/// Removes a dismissed message from the pending buffer so it cannot resurrect on re-hydration,
/// and notifies the main window so its exit-sound timer fires immediately instead of later.
pub fn dismiss_chat_overlay_message(app: &AppHandle, message_id: &str) {
    let Some(state) = app.try_state::<ChatOverlayState>() else {
        return;
    };
    if let Ok(mut pending) = state.pending_messages.lock() {
        pending.retain(|item| item.get("id").and_then(|v| v.as_str()) != Some(message_id));
    };
    let _ = app.emit_to(
        crate::overlay::MAIN_WINDOW_LABEL,
        CHAT_OVERLAY_DISMISSED_EVENT,
        serde_json::json!({ "messageId": message_id }),
    );
}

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

    let margin = (f64::from(CHAT_OVERLAY_MARGIN_LOGICAL) * scale).round() as i32;
    let max_width = (i64::from(monitor.width) - i64::from(margin) * 2).max(1) as u32;
    let width = ((f64::from(CHAT_OVERLAY_WIDTH_LOGICAL) * scale).round() as u32)
        .max(1)
        .min(max_width);
    let height = (i64::from(monitor.height) - i64::from(margin) * 2).max(1) as u32;
    let (x, y) = compute_bottom_right_chat_position(monitor, width, height, margin);

    overlay::apply_position_best_effort(
        chat_window,
        overlay::OverlayPosition {
            x,
            y,
            width,
            height,
            target_area_logical: None,
        },
    );
}

fn create_chat_overlay_window(app: &AppHandle, label: &str) -> Result<WebviewWindow, String> {
    let ui_scale = crate::ui_scale::current_scale(app);
    let initial_scale = if ui_scale.is_finite() && ui_scale > 0.25 {
        ui_scale
    } else {
        1.0
    };
    let builder = WebviewWindowBuilder::new(
        app,
        label,
        WebviewUrl::App("index.html?window=chat-overlay".into()),
    )
    .title("Walkie-Talkie Chat Overlay")
    .inner_size(
        f64::from(CHAT_OVERLAY_WIDTH_LOGICAL) * initial_scale,
        f64::from(CHAT_OVERLAY_HEIGHT_LOGICAL) * initial_scale,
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
        .map_err(|err| format!("Failed to create chat overlay window '{label}': {err}"))?;

    overlay::configure_webview_autoplay(&window);
    crate::memory::apply_auxiliary_webview_low_memory(&window);
    configure_overlay_no_focus_steal(&window);
    let _ = window.set_always_on_top(true);
    let _ = window.set_skip_taskbar(true);
    let ui_scale = crate::ui_scale::current_scale(app);
    let _ = window.set_zoom(ui_scale);
    place_chat_overlay_bottom_right(&window, ui_scale);

    Ok(window)
}

/// No-op startup hook kept for compatibility — chat overlay windows are now created lazily.
pub fn init_chat_overlay(app: &AppHandle) -> tauri::Result<()> {
    if let Some(chat_window) = app.get_webview_window(CHAT_OVERLAY_WINDOW_LABEL) {
        overlay::configure_webview_autoplay(&chat_window);
        configure_overlay_no_focus_steal(&chat_window);
        let _ = chat_window.set_always_on_top(true);
        let _ = chat_window.set_skip_taskbar(true);
        let ui_scale = crate::ui_scale::current_scale(app);
        place_chat_overlay_bottom_right(&chat_window, ui_scale);
    }
    Ok(())
}

/// Repositions/rescales the active chat overlay window (if any) after a global UI scale change.
pub(crate) fn apply_ui_scale_to_window(app: &AppHandle, ui_scale: f64) {
    let active_label = app
        .try_state::<ChatOverlayState>()
        .and_then(|state| state.active_label.lock().ok().and_then(|g| g.clone()));
    if let Some(label) = active_label {
        if let Some(chat_window) = app.get_webview_window(&label) {
            let _ = chat_window.set_zoom(ui_scale);
            place_chat_overlay_bottom_right(&chat_window, ui_scale);
        }
    }
}

/// Returns buffered messages for a freshly mounted chat overlay webview
/// and ensures the window is positioned and visible once WebView2 is ready.
pub fn get_chat_overlay_messages(
    app: &AppHandle,
    window: &WebviewWindow,
) -> Vec<serde_json::Value> {
    let Some(state) = app.try_state::<ChatOverlayState>() else {
        return Vec::new();
    };
    let items = state
        .pending_messages
        .lock()
        .map(|g| g.clone())
        .unwrap_or_default();
    if !items.is_empty() {
        state.cursor_interactive.store(false, Ordering::Release);
        let _ = show_click_through_overlay_without_focus(window);
    }
    items
}

/// Lazily creates or reuses the transparent click-through Walkie-Talkie chat overlay
/// without stealing focus, and delivers the incoming chat message to its webview.
/// MUST be invoked off the main UI thread (see `commands::push_chat_overlay_message`).
pub fn push_chat_overlay_message(
    app: &AppHandle,
    payload: serde_json::Value,
) -> Result<(), String> {
    let Some(state) = app.try_state::<ChatOverlayState>() else {
        return Err("Chat overlay state is not initialized".to_string());
    };
    let _guard = state
        .lifecycle_lock
        .lock()
        .unwrap_or_else(|e| e.into_inner());

    {
        let mut pending = state
            .pending_messages
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        let new_id = payload.get("id").and_then(|v| v.as_str());
        if let Some(id) = new_id {
            pending.retain(|item| item.get("id").and_then(|v| v.as_str()) != Some(id));
        }
        pending.push(payload.clone());
        if pending.len() > MAX_PENDING_CHAT_MESSAGES {
            let drain_count = pending.len() - MAX_PENDING_CHAT_MESSAGES;
            pending.drain(0..drain_count);
        }
    }

    let existing_label = state
        .active_label
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .clone();

    let (label, chat_window, was_newly_created) = if let Some(lbl) = existing_label {
        if let Some(win) = app.get_webview_window(&lbl) {
            (lbl, win, false)
        } else {
            let seq = state.next_seq.fetch_add(1, Ordering::Relaxed) + 1;
            let new_label = format!("{CHAT_OVERLAY_LABEL_PREFIX}{seq}");
            let win = create_chat_overlay_window(app, &new_label)?;
            *state.active_label.lock().unwrap_or_else(|e| e.into_inner()) =
                Some(new_label.clone());
            (new_label, win, true)
        }
    } else {
        let seq = state.next_seq.fetch_add(1, Ordering::Relaxed) + 1;
        let new_label = format!("{CHAT_OVERLAY_LABEL_PREFIX}{seq}");
        let win = create_chat_overlay_window(app, &new_label)?;
        *state.active_label.lock().unwrap_or_else(|e| e.into_inner()) = Some(new_label.clone());
        (new_label, win, true)
    };

    if !was_newly_created {
        let ui_scale = crate::ui_scale::current_scale(app);
        place_chat_overlay_bottom_right(&chat_window, ui_scale);
        let _ = chat_window.set_always_on_top(true);
        let _ = chat_window.set_skip_taskbar(true);
    }
    state.cursor_interactive.store(false, Ordering::Release);
    show_click_through_overlay_without_focus(&chat_window)?;

    let _ = app.emit_to(&label, CHAT_OVERLAY_MESSAGE_EVENT, &payload);

    Ok(())
}

fn clear_chat_overlay_if_active(state: &ChatOverlayState, label: &str) -> bool {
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
    clear_chat_overlay_transient_state(state);
    active.take();
    true
}

/// Cleans up chat overlay tracking when the OS/compositor destroys the window,
/// guarding against late `Destroyed` events from superseded windows.
pub fn handle_chat_overlay_window_destroyed(app: &AppHandle, label: &str) {
    let Some(state) = app.try_state::<ChatOverlayState>() else {
        return;
    };
    let _ = clear_chat_overlay_if_active(&state, label);
}

/// Clears active Walkie-Talkie overlay items, hides the chat overlay immediately,
/// and destroys the WebView cleanly so zero idle memory is retained.
pub fn hide_chat_overlay(
    app: &AppHandle,
    caller_label: Option<&str>,
) -> Result<(), String> {
    let label_to_destroy = if let Some(state) = app.try_state::<ChatOverlayState>() {
        let _guard = state
            .lifecycle_lock
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        let mut active = state
            .active_label
            .lock()
            .unwrap_or_else(|e| e.into_inner());

        if let Some(caller) = caller_label {
            if is_chat_overlay_window_label(caller) && active.as_deref() != Some(caller) {
                return Ok(());
            }
        }

        clear_chat_overlay_transient_state(&state);
        active.take()
    } else {
        None
    };

    if let Some(label) = label_to_destroy {
        let _ = app.emit_to(&label, CHAT_OVERLAY_CLEAR_EVENT, &serde_json::json!({}));
        if let Some(chat_window) = app.get_webview_window(&label) {
            let _ = hide_window_platform(&chat_window);
        }
        schedule_window_destroy(app.clone(), label);
    }

    Ok(())
}

/// Returns active live-voice HUD entries for a freshly mounted chat overlay webview.
pub fn get_chat_overlay_live_voices(
    app: &AppHandle,
    window: &WebviewWindow,
) -> Vec<serde_json::Value> {
    let Some(state) = app.try_state::<ChatOverlayState>() else {
        return Vec::new();
    };
    let items = state
        .pending_live_voices
        .lock()
        .map(|g| g.clone())
        .unwrap_or_default();
    if !items.is_empty() {
        state.cursor_interactive.store(false, Ordering::Release);
        let _ = show_click_through_overlay_without_focus(window);
    }
    items
}

/// Pushes a live-voice HUD event (`action`: "start" | "level" | "stop") to the
/// transparent click-through chat overlay window, lazily creating it on "start".
pub fn push_chat_overlay_live_voice(
    app: &AppHandle,
    payload: serde_json::Value,
) -> Result<(), String> {
    let Some(state) = app.try_state::<ChatOverlayState>() else {
        return Err("Chat overlay state is not initialized".to_string());
    };
    let action = payload
        .get("action")
        .and_then(|v| v.as_str())
        .unwrap_or("");
    let stream_id = payload
        .get("streamId")
        .and_then(|v| v.as_str())
        .unwrap_or("");

    let _guard = state
        .lifecycle_lock
        .lock()
        .unwrap_or_else(|e| e.into_inner());

    let existing_label = state
        .active_label
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .clone();
    let existing_window = existing_label
        .as_deref()
        .and_then(|lbl| app.get_webview_window(lbl));

    if action == "level" && existing_window.is_none() {
        return Ok(());
    }

    let matched_level = {
        let mut live = state
            .pending_live_voices
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        match action {
            "start" => {
                live.retain(|item| item.get("streamId").and_then(|v| v.as_str()) != Some(stream_id));
                live.push(payload.clone());
                true
            }
            "level" => {
                if let Some(existing) = live
                    .iter_mut()
                    .find(|item| item.get("streamId").and_then(|v| v.as_str()) == Some(stream_id))
                {
                    if let (Some(obj), Some(lvl)) = (existing.as_object_mut(), payload.get("micLevel")) {
                        obj.insert("micLevel".to_string(), lvl.clone());
                    }
                    true
                } else {
                    false
                }
            }
            "stop" => {
                live.retain(|item| item.get("streamId").and_then(|v| v.as_str()) != Some(stream_id));
                true
            }
            _ => true,
        }
    };

    if action == "level" && !should_forward_live_voice_level(existing_window.is_some(), matched_level)
    {
        return Ok(());
    }

    let (label, chat_window, was_newly_created) =
        if let (Some(lbl), Some(win)) = (existing_label, existing_window) {
            (lbl, win, false)
        } else if action == "start" {
            let seq = state.next_seq.fetch_add(1, Ordering::Relaxed) + 1;
            let new_label = format!("{CHAT_OVERLAY_LABEL_PREFIX}{seq}");
            let win = create_chat_overlay_window(app, &new_label)?;
            *state.active_label.lock().unwrap_or_else(|e| e.into_inner()) =
                Some(new_label.clone());
            (new_label, win, true)
        } else {
            return Ok(());
        };

    if action == "start" {
        if !was_newly_created {
            let ui_scale = crate::ui_scale::current_scale(app);
            place_chat_overlay_bottom_right(&chat_window, ui_scale);
            let _ = chat_window.set_always_on_top(true);
            let _ = chat_window.set_skip_taskbar(true);
        }
        state.cursor_interactive.store(false, Ordering::Release);
        show_click_through_overlay_without_focus(&chat_window)?;
    }

    let _ = app.emit_to(&label, CHAT_OVERLAY_LIVE_VOICE_EVENT, &payload);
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

    #[test]
    fn skips_hit_test_only_when_cursor_and_rects_version_match() {
        assert!(!should_skip_hit_test(None, (10, 20), 0, 0));
        assert!(should_skip_hit_test(Some((10, 20)), (10, 20), 3, 3));
        assert!(!should_skip_hit_test(Some((10, 20)), (11, 20), 3, 3));
        assert!(!should_skip_hit_test(Some((10, 20)), (10, 20), 3, 4));
    }

    #[test]
    fn clears_live_voices_messages_rects_and_bumps_version() {
        let state = ChatOverlayState::default();
        state
            .pending_messages
            .lock()
            .unwrap()
            .push(serde_json::json!({ "id": "m1" }));
        state
            .pending_live_voices
            .lock()
            .unwrap()
            .push(serde_json::json!({ "streamId": "s1" }));
        state.hit_rects.lock().unwrap().push(ChatOverlayHitRect {
            x: 0.0,
            y: 0.0,
            width: 100.0,
            height: 50.0,
            viewport_width: None,
            viewport_height: None,
        });
        state.cursor_interactive.store(true, Ordering::Release);
        let prev_version = state.hit_rects_version.load(Ordering::Acquire);

        clear_chat_overlay_transient_state(&state);

        assert!(state.pending_messages.lock().unwrap().is_empty());
        assert!(state.pending_live_voices.lock().unwrap().is_empty());
        assert!(state.hit_rects.lock().unwrap().is_empty());
        assert!(!state.cursor_interactive.load(Ordering::Acquire));
        assert_eq!(
            state.hit_rects_version.load(Ordering::Acquire),
            prev_version + 1
        );
    }

    #[test]
    fn destroyed_chat_cleanup_ignores_stale_labels() {
        let state = ChatOverlayState::default();
        *state.active_label.lock().unwrap() = Some("chat_overlay_2".to_string());
        state
            .pending_messages
            .lock()
            .unwrap()
            .push(serde_json::json!({ "id": "m2" }));
        state
            .pending_live_voices
            .lock()
            .unwrap()
            .push(serde_json::json!({ "streamId": "s2" }));
        let prev_version = state.hit_rects_version.load(Ordering::Acquire);

        assert!(!clear_chat_overlay_if_active(&state, "chat_overlay_1"));
        assert_eq!(
            state.active_label.lock().unwrap().as_deref(),
            Some("chat_overlay_2")
        );
        assert_eq!(state.pending_messages.lock().unwrap().len(), 1);
        assert_eq!(state.pending_live_voices.lock().unwrap().len(), 1);
        assert_eq!(
            state.hit_rects_version.load(Ordering::Acquire),
            prev_version
        );

        assert!(clear_chat_overlay_if_active(&state, "chat_overlay_2"));
        assert!(state.active_label.lock().unwrap().is_none());
        assert!(state.pending_messages.lock().unwrap().is_empty());
        assert!(state.pending_live_voices.lock().unwrap().is_empty());
        assert_eq!(
            state.hit_rects_version.load(Ordering::Acquire),
            prev_version + 1
        );
    }

    #[test]
    fn gates_live_voice_level_updates_on_active_window_and_stream() {
        assert!(!should_forward_live_voice_level(false, false));
        assert!(!should_forward_live_voice_level(false, true));
        assert!(!should_forward_live_voice_level(true, false));
        assert!(should_forward_live_voice_level(true, true));
    }
}

//! Dedicated docked Hologram Radio Map overlay window.
//!
//! Supported as a separate docked sibling window on Windows (owned via
//! `GWLP_HWNDPARENT` so Z-order, minimize, Alt+Tab, and Win+D stay locked to
//! `main` without ever forcing `HWND_TOPMOST`) and Linux X11 (transient for
//! `main`). On Linux Wayland — where regular `xdg_toplevel` windows cannot be
//! positioned next to another window and `layer_shell` disables keyboard input
//! while floating above unrelated apps — `is_docked_map_supported()` returns
//! `false` so the frontend renders the hologram cleanly inside `main`.

use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Mutex;

use tauri::{
    AppHandle, Emitter, Manager, PhysicalPosition, PhysicalSize, Position, Size, WebviewUrl,
    WebviewWindow, WebviewWindowBuilder,
};

use crate::overlay::{
    collect_monitors_from_webview, hide_window_platform, schedule_window_destroy, MonitorBounds,
    MAIN_WINDOW_LABEL,
};

pub const RADIO_MAP_WINDOW_LABEL: &str = "radio_map";
pub const RADIO_MAP_LABEL_PREFIX: &str = "radio_map_";
pub const RADIO_MAP_STATE_EVENT: &str = "radio_map:state";
pub const RADIO_MAP_ACTION_EVENT: &str = "radio_map:action";

pub const RADIO_MAP_WIDTH_LOGICAL: u32 = 680;
pub const RADIO_MAP_HEIGHT_LOGICAL: u32 = 900;
/// Slight negative gap so the hologram projector beam sits flush against the chassis edge.
pub const RADIO_MAP_GAP_LOGICAL: i32 = -4;
const WINDOWS_MINIMIZED_COORD_THRESHOLD: i32 = -30_000;

pub fn is_radio_map_window_label(label: &str) -> bool {
    label == RADIO_MAP_WINDOW_LABEL || label.starts_with(RADIO_MAP_LABEL_PREFIX)
}

/// Separate docked positioning works reliably on Windows and Linux X11.
/// Linux Wayland forbids programmatic top-level window positioning.
pub fn is_docked_map_supported() -> bool {
    #[cfg(target_os = "linux")]
    {
        !crate::overlay::is_wayland_session()
    }
    #[cfg(not(target_os = "linux"))]
    {
        true
    }
}

pub struct RadioMapOverlayState {
    /// Serializes `open_radio_map_overlay` / `close_radio_map_overlay` on
    /// `spawn_blocking` threads. Never acquired from `on_window_event` on the
    /// UI thread to prevent deadlocks during WebView creation.
    lifecycle_lock: Mutex<()>,
    active_label: Mutex<Option<String>>,
    next_seq: AtomicU64,
    /// Bumped on every explicit close so an in-flight `open` racing with
    /// `close` immediately discards its newly built window instead of showing
    /// an orphan hologram map.
    generation: AtomicU64,
    last_state: Mutex<Option<serde_json::Value>>,
    dock_side: Mutex<&'static str>,
    chassis_top_logical: Mutex<f64>,
    suspended_with_main: Mutex<bool>,
}

impl Default for RadioMapOverlayState {
    fn default() -> Self {
        Self {
            lifecycle_lock: Mutex::new(()),
            active_label: Mutex::new(None),
            next_seq: AtomicU64::new(0),
            generation: AtomicU64::new(0),
            last_state: Mutex::new(None),
            dock_side: Mutex::new("right"),
            chassis_top_logical: Mutex::new(58.0),
            suspended_with_main: Mutex::new(false),
        }
    }
}

pub fn set_chassis_top_inset(app: &AppHandle, top_logical: f64) {
    if !top_logical.is_finite() || top_logical < 0.0 {
        return;
    }
    if let Some(state) = app.try_state::<RadioMapOverlayState>() {
        if let Ok(mut guard) = state.chassis_top_logical.lock() {
            *guard = top_logical.clamp(0.0, 260.0);
        }
    }
}

fn update_chassis_top_from_payload(state: &RadioMapOverlayState, payload: &serde_json::Value) {
    if let Some(val) = payload
        .get("chassisTopOffsetLogical")
        .and_then(|v| v.as_f64())
    {
        if val.is_finite() && val >= 0.0 {
            if let Ok(mut guard) = state.chassis_top_logical.lock() {
                *guard = val.clamp(0.0, 260.0);
            }
        }
    }
}

/// Pure helper checking whether main window coordinates are valid (not Win32 iconic `-32000`).
pub fn is_valid_main_rect(x: i32, y: i32, width: u32, height: u32) -> bool {
    width >= 100
        && height >= 100
        && x > WINDOWS_MINIMIZED_COORD_THRESHOLD
        && y > WINDOWS_MINIMIZED_COORD_THRESHOLD
}

fn is_main_window_active(app: &AppHandle) -> bool {
    let Some(main_window) = app.get_webview_window(MAIN_WINDOW_LABEL) else {
        return false;
    };
    if !main_window.is_visible().unwrap_or(false) {
        return false;
    }
    if main_window.is_minimized().unwrap_or(false) {
        return false;
    }
    match (main_window.outer_position(), main_window.outer_size()) {
        (Ok(pos), Ok(size)) => is_valid_main_rect(pos.x, pos.y, size.width, size.height),
        _ => false,
    }
}

/// Computes docked physical `(x, y, side)` next to the main walkie-talkie window.
/// Prefers docking to the right side; auto-flips to the left when the right edge
/// would overflow the monitor and the left side fits better.
pub fn compute_docked_map_position(
    main_x: i32,
    main_y: i32,
    main_w: u32,
    _main_h: u32,
    map_w: u32,
    map_h: u32,
    gap_px: i32,
    top_inset_px: i32,
    monitor: MonitorBounds,
) -> (i32, i32, &'static str) {
    let mon_left = i64::from(monitor.x);
    let mon_right = mon_left + i64::from(monitor.width);
    let mon_top = i64::from(monitor.y);
    let mon_bottom = mon_top + i64::from(monitor.height);

    let right_x = i64::from(main_x) + i64::from(main_w) + i64::from(gap_px);
    let left_x = i64::from(main_x) - i64::from(map_w) - i64::from(gap_px);

    let right_fits = right_x + i64::from(map_w) <= mon_right;
    let left_fits = left_x >= mon_left;

    let (raw_x, side) = if right_fits {
        (right_x, "right")
    } else if left_fits {
        (left_x, "left")
    } else {
        let space_right = (mon_right - (i64::from(main_x) + i64::from(main_w))).max(0);
        let space_left = (i64::from(main_x) - mon_left).max(0);
        if space_left > space_right {
            (left_x, "left")
        } else {
            (right_x, "right")
        }
    };

    let max_x = (mon_right - i64::from(map_w)).max(mon_left);
    let clamped_x = raw_x.clamp(mon_left, max_x) as i32;

    // Align top edge with the walkie-talkie chassis (below antenna & top knobs).
    let desired_y = i64::from(main_y) + i64::from(top_inset_px.max(0));
    let max_y = (mon_bottom - i64::from(map_h)).max(mon_top);
    let clamped_y = desired_y.clamp(mon_top, max_y) as i32;

    (clamped_x, clamped_y, side)
}

fn find_monitor_for_window(window: &WebviewWindow) -> Option<(MonitorBounds, f64)> {
    let monitors = collect_monitors_from_webview(window);
    if monitors.is_empty() {
        return None;
    }
    let scale = window
        .scale_factor()
        .ok()
        .filter(|s| s.is_finite() && *s > 0.25)
        .unwrap_or(1.0);

    if let (Ok(pos), Ok(size)) = (window.outer_position(), window.outer_size()) {
        if is_valid_main_rect(pos.x, pos.y, size.width, size.height) {
            let cx = i64::from(pos.x) + i64::from(size.width) / 2;
            let cy = i64::from(pos.y) + i64::from(size.height) / 2;
            if let Some(matched) = monitors.iter().copied().find(|m| {
                let right = i64::from(m.x) + i64::from(m.width);
                let bottom = i64::from(m.y) + i64::from(m.height);
                cx >= i64::from(m.x) && cx < right && cy >= i64::from(m.y) && cy < bottom
            }) {
                return Some((matched, scale));
            }
        }
    }

    let primary = monitors
        .iter()
        .copied()
        .find(|m| m.is_primary)
        .or_else(|| monitors.first().copied())?;
    Some((primary, scale))
}

fn inject_dock_side(payload: &mut serde_json::Value, side: &str) {
    if let Some(obj) = payload.as_object_mut() {
        obj.insert(
            "dockSide".to_string(),
            serde_json::Value::String(side.to_string()),
        );
    }
}

/// Applies physical size & position directly (never delegates to Wayland
/// `layer_shell`, which would hijack the map into an always-on-top overlay
/// with keyboard input disabled).
fn apply_map_geometry(window: &WebviewWindow, x: i32, y: i32, width: u32, height: u32) {
    let _ = window.set_size(Size::Physical(PhysicalSize::new(width, height)));
    let _ = window.set_position(Position::Physical(PhysicalPosition::new(x, y)));
}

fn sync_geometry_to_main(
    app: &AppHandle,
    map_window: &WebviewWindow,
    ui_scale: f64,
) -> Option<&'static str> {
    let main_window = app.get_webview_window(MAIN_WINDOW_LABEL)?;
    let main_pos = main_window.outer_position().ok()?;
    let main_size = main_window.outer_size().ok()?;
    if !is_valid_main_rect(main_pos.x, main_pos.y, main_size.width, main_size.height) {
        return None;
    }
    let (monitor, raw_scale) = find_monitor_for_window(&main_window)?;

    let safe_ui_scale = if ui_scale.is_finite() && ui_scale > 0.25 {
        ui_scale
    } else {
        1.0
    };
    let scale = raw_scale * safe_ui_scale;
    let top_logical = app
        .try_state::<RadioMapOverlayState>()
        .and_then(|s| s.chassis_top_logical.lock().ok().map(|g| *g))
        .unwrap_or(58.0);
    let top_inset_px = (top_logical * scale).round().max(0.0) as i32;
    let desired_w = ((f64::from(RADIO_MAP_WIDTH_LOGICAL) * scale).round() as u32).max(480);
    let map_w = desired_w.min(monitor.width.max(480));
    // Match the height of the walkie-talkie chassis (excluding antenna & top knobs).
    let chassis_h = main_size.height.saturating_sub(top_inset_px.max(0) as u32);
    let map_h = chassis_h.min(monitor.height).max(400);
    let gap_px = (f64::from(RADIO_MAP_GAP_LOGICAL) * scale).round() as i32;

    let (x, y, side) = compute_docked_map_position(
        main_pos.x,
        main_pos.y,
        main_size.width,
        main_size.height,
        map_w,
        map_h,
        gap_px,
        top_inset_px,
        monitor,
    );

    apply_map_geometry(map_window, x, y, map_w, map_h);
    Some(side)
}

/// Binds the map window as owned/transient by `main` so Windows & X11 lock
/// their Z-order, minimize/restore, Alt+Tab, and Win+D lifecycles together
/// without ever needing `always_on_top` / `HWND_TOPMOST`.
fn bind_owner_to_main(app: &AppHandle, map_window: &WebviewWindow) {
    let Some(main_window) = app.get_webview_window(MAIN_WINDOW_LABEL) else {
        return;
    };

    #[cfg(target_os = "windows")]
    {
        use windows_sys::Win32::UI::WindowsAndMessaging::GWLP_HWNDPARENT;

        let map_win = map_window.clone();
        let main_win = main_window.clone();
        let _ = map_window.run_on_main_thread(move || {
            if let (Ok(raw_map), Ok(raw_main)) = (map_win.hwnd(), main_win.hwnd()) {
                let map_hwnd = raw_map.0 as windows_sys::Win32::Foundation::HWND;
                let main_hwnd = raw_main.0 as isize;
                // SAFETY: both handles belong to live Tauri windows on the UI thread.
                #[cfg(target_pointer_width = "64")]
                unsafe {
                    windows_sys::Win32::UI::WindowsAndMessaging::SetWindowLongPtrW(
                        map_hwnd,
                        GWLP_HWNDPARENT,
                        main_hwnd,
                    );
                }
                #[cfg(target_pointer_width = "32")]
                unsafe {
                    windows_sys::Win32::UI::WindowsAndMessaging::SetWindowLongW(
                        map_hwnd,
                        GWLP_HWNDPARENT,
                        main_hwnd as i32,
                    );
                }
            }
        });
    }

    #[cfg(target_os = "linux")]
    {
        use gtk::prelude::GtkWindowExt;

        let map_win = map_window.clone();
        let main_win = main_window.clone();
        let _ = map_window.run_on_main_thread(move || {
            if let (Ok(map_gtk), Ok(main_gtk)) = (map_win.gtk_window(), main_win.gtk_window()) {
                map_gtk.set_transient_for(Some(&main_gtk));
                map_gtk.set_skip_taskbar_hint(true);
                map_gtk.set_keep_above(false);
                map_gtk.set_destroy_with_parent(true);
            }
        });
    }

    #[cfg(not(any(target_os = "windows", target_os = "linux")))]
    {
        let _ = (map_window, main_window);
    }
}

/// Shows the docked map window cleanly paired with `main` (never `HWND_TOPMOST`).
fn show_map_window_owned(app: &AppHandle, map_window: &WebviewWindow, focus: bool) {
    if !is_main_window_active(app) {
        let _ = hide_window_platform(map_window);
        if let Some(state) = app.try_state::<RadioMapOverlayState>() {
            if let Ok(mut flag) = state.suspended_with_main.lock() {
                *flag = true;
            }
        }
        return;
    }

    bind_owner_to_main(app, map_window);

    #[cfg(target_os = "windows")]
    {
        use windows_sys::Win32::Foundation::HWND;
        use windows_sys::Win32::UI::WindowsAndMessaging::{
            SetWindowPos, ShowWindow, HWND_NOTOPMOST, SWP_NOACTIVATE, SWP_NOMOVE, SWP_NOSIZE,
            SWP_SHOWWINDOW, SW_SHOW, SW_SHOWNOACTIVATE,
        };

        let win = map_window.clone();
        let _ = map_window.run_on_main_thread(move || {
            if let Ok(raw_hwnd) = win.hwnd() {
                let hwnd = raw_hwnd.0 as HWND;
                // SAFETY: executed on the owning Win32 UI thread.
                unsafe {
                    ShowWindow(hwnd, if focus { SW_SHOW } else { SW_SHOWNOACTIVATE });
                    SetWindowPos(
                        hwnd,
                        HWND_NOTOPMOST,
                        0,
                        0,
                        0,
                        0,
                        SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE | SWP_SHOWWINDOW,
                    );
                }
            }
            let _ = win.show();
            let _ = win.set_skip_taskbar(true);
            if focus {
                let _ = win.set_focus();
            }
        });
        return;
    }

    #[cfg(not(target_os = "windows"))]
    {
        let _ = map_window.set_always_on_top(false);
        let _ = map_window.set_skip_taskbar(true);
        let _ = map_window.show();
        if focus {
            let _ = map_window.set_focus();
        }
    }
}

/// Ensures at most one `radio_map_*` window exists so orphan duplicates can never remain.
fn destroy_other_map_windows(app: &AppHandle, keep_label: Option<&str>) {
    for (lbl, win) in app.webview_windows() {
        if is_radio_map_window_label(&lbl) && keep_label != Some(lbl.as_str()) {
            let _ = hide_window_platform(&win);
            schedule_window_destroy(app.clone(), lbl);
        }
    }
}

fn create_radio_map_window(app: &AppHandle, label: &str) -> Result<WebviewWindow, String> {
    let builder = WebviewWindowBuilder::new(
        app,
        label,
        WebviewUrl::App("index.html?window=radio-map".into()),
    )
    .title("RADIO-MAPA")
    .inner_size(
        f64::from(RADIO_MAP_WIDTH_LOGICAL),
        f64::from(RADIO_MAP_HEIGHT_LOGICAL),
    )
    .resizable(false)
    .visible(false)
    .focused(false)
    .always_on_top(false)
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
        .map_err(|err| format!("Failed to create radio map window '{label}': {err}"))?;

    crate::memory::apply_auxiliary_webview_low_memory(&window);
    bind_owner_to_main(app, &window);
    let _ = window.set_skip_taskbar(true);
    let ui_scale = crate::ui_scale::current_scale(app);
    let _ = window.set_zoom(ui_scale);
    Ok(window)
}

pub(crate) fn apply_ui_scale_to_window(app: &AppHandle, ui_scale: f64) {
    if !is_docked_map_supported() {
        return;
    }
    let active_label = app
        .try_state::<RadioMapOverlayState>()
        .and_then(|state| state.active_label.lock().ok().and_then(|g| g.clone()));
    if let Some(label) = active_label {
        if let Some(window) = app.get_webview_window(&label) {
            let _ = window.set_zoom(ui_scale);
            if let Some(side) = sync_geometry_to_main(app, &window, ui_scale) {
                if let Some(state) = app.try_state::<RadioMapOverlayState>() {
                    if let Ok(mut guard) = state.dock_side.lock() {
                        *guard = side;
                    }
                    if let Ok(mut last) = state.last_state.lock() {
                        if let Some(payload) = last.as_mut() {
                            inject_dock_side(payload, side);
                            let _ = app.emit_to(&label, RADIO_MAP_STATE_EVENT, payload.clone());
                        }
                    }
                }
            }
        }
    }
}

pub fn get_radio_map_overlay_state(app: &AppHandle) -> Option<serde_json::Value> {
    let state = app.try_state::<RadioMapOverlayState>()?;
    let mut payload = state.last_state.lock().ok().and_then(|g| g.clone())?;
    let side = state.dock_side.lock().ok().map(|g| *g).unwrap_or("right");
    inject_dock_side(&mut payload, side);
    Some(payload)
}

pub fn open_radio_map_overlay(
    app: &AppHandle,
    mut payload: serde_json::Value,
) -> Result<(), String> {
    if !is_docked_map_supported() {
        return Ok(());
    }
    let Some(state) = app.try_state::<RadioMapOverlayState>() else {
        return Err("Radio map overlay state is not initialized".to_string());
    };
    let _guard = state
        .lifecycle_lock
        .lock()
        .unwrap_or_else(|e| e.into_inner());

    let my_gen = state.generation.load(Ordering::SeqCst);
    update_chassis_top_from_payload(&state, &payload);

    let existing_label = state
        .active_label
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .clone();

    let (label, map_window, was_created) = if let Some(lbl) = existing_label {
        if let Some(win) = app.get_webview_window(&lbl) {
            (lbl, win, false)
        } else {
            let seq = state.next_seq.fetch_add(1, Ordering::Relaxed) + 1;
            let new_label = format!("{RADIO_MAP_LABEL_PREFIX}{seq}");
            let win = create_radio_map_window(app, &new_label)?;
            (new_label, win, true)
        }
    } else {
        let seq = state.next_seq.fetch_add(1, Ordering::Relaxed) + 1;
        let new_label = format!("{RADIO_MAP_LABEL_PREFIX}{seq}");
        let win = create_radio_map_window(app, &new_label)?;
        (new_label, win, true)
    };

    // If `close_radio_map_overlay` ran while we were building the WebView,
    // discard it immediately so no orphan window can ever appear.
    if state.generation.load(Ordering::SeqCst) != my_gen {
        let _ = hide_window_platform(&map_window);
        schedule_window_destroy(app.clone(), label);
        return Ok(());
    }

    *state.active_label.lock().unwrap_or_else(|e| e.into_inner()) = Some(label.clone());
    destroy_other_map_windows(app, Some(&label));

    let ui_scale = crate::ui_scale::current_scale(app);
    let side = sync_geometry_to_main(app, &map_window, ui_scale).unwrap_or("right");
    if let Ok(mut guard) = state.dock_side.lock() {
        *guard = side;
    }
    inject_dock_side(&mut payload, side);
    if let Ok(mut last) = state.last_state.lock() {
        *last = Some(payload.clone());
    }

    if is_main_window_active(app) {
        if let Ok(mut suspended) = state.suspended_with_main.lock() {
            *suspended = false;
        }
        if was_created || !map_window.is_visible().unwrap_or(false) {
            show_map_window_owned(app, &map_window, false);
        }
    } else {
        // Main window is minimized/hidden to tray right now — keep map hidden
        // and restore it automatically when main comes back.
        let _ = hide_window_platform(&map_window);
        if let Ok(mut suspended) = state.suspended_with_main.lock() {
            *suspended = true;
        }
    }

    let _ = app.emit_to(&label, RADIO_MAP_STATE_EVENT, &payload);
    Ok(())
}

pub fn sync_radio_map_overlay(
    app: &AppHandle,
    mut payload: serde_json::Value,
) -> Result<(), String> {
    if !is_docked_map_supported() {
        return Ok(());
    }
    let Some(state) = app.try_state::<RadioMapOverlayState>() else {
        return Ok(());
    };
    update_chassis_top_from_payload(&state, &payload);
    let active_label = state.active_label.lock().ok().and_then(|g| g.clone());
    let side = state.dock_side.lock().ok().map(|g| *g).unwrap_or("right");
    inject_dock_side(&mut payload, side);
    if let Ok(mut last) = state.last_state.lock() {
        *last = Some(payload.clone());
    }
    if let Some(label) = active_label {
        let _ = app.emit_to(&label, RADIO_MAP_STATE_EVENT, &payload);
    }
    Ok(())
}

pub fn close_radio_map_overlay(app: &AppHandle) -> Result<(), String> {
    if let Some(state) = app.try_state::<RadioMapOverlayState>() {
        // Bump generation immediately (even before acquiring lifecycle_lock) so
        // any concurrent `open_radio_map_overlay` knows it was cancelled.
        state.generation.fetch_add(1, Ordering::SeqCst);
        let _guard = state
            .lifecycle_lock
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        if let Ok(mut suspended) = state.suspended_with_main.lock() {
            *suspended = false;
        }
        let mut active = state
            .active_label
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        active.take();
    }

    destroy_other_map_windows(app, None);
    Ok(())
}

/// Temporarily hides the docked map when the main walkie-talkie window is
/// minimized or hidden to tray, and restores it (preserving zoom/pan/state)
/// when the main window comes back.
pub fn set_main_window_suspended(app: &AppHandle, suspended: bool) {
    if !is_docked_map_supported() {
        return;
    }
    let Some(state) = app.try_state::<RadioMapOverlayState>() else {
        return;
    };
    let active_label = state.active_label.lock().ok().and_then(|g| g.clone());
    let Some(label) = active_label else {
        if let Ok(mut flag) = state.suspended_with_main.lock() {
            *flag = false;
        }
        if suspended {
            destroy_other_map_windows(app, None);
        }
        return;
    };
    let Some(map_window) = app.get_webview_window(&label) else {
        return;
    };

    if suspended {
        let mut flag = state
            .suspended_with_main
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        if !*flag {
            *flag = true;
            let _ = hide_window_platform(&map_window);
        }
        return;
    }

    if !is_main_window_active(app) {
        return;
    }

    let was_suspended = {
        let mut flag = state
            .suspended_with_main
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        let prev = *flag;
        *flag = false;
        prev
    };
    if was_suspended {
        let ui_scale = crate::ui_scale::current_scale(app);
        if let Some(side) = sync_geometry_to_main(app, &map_window, ui_scale) {
            let prev_side = {
                let mut guard = state.dock_side.lock().unwrap_or_else(|e| e.into_inner());
                let prev = *guard;
                *guard = side;
                prev
            };
            if prev_side != side {
                if let Ok(mut last) = state.last_state.lock() {
                    if let Some(payload) = last.as_mut() {
                        inject_dock_side(payload, side);
                        let _ = app.emit_to(&label, RADIO_MAP_STATE_EVENT, payload.clone());
                    }
                }
            }
        }
        show_map_window_owned(app, &map_window, false);
    }
}

pub fn emit_radio_map_action(app: &AppHandle, action: serde_json::Value) -> Result<(), String> {
    let _ = app.emit_to(MAIN_WINDOW_LABEL, RADIO_MAP_ACTION_EVENT, &action);
    Ok(())
}

pub fn handle_main_window_moved_or_resized(app: &AppHandle) {
    if !is_docked_map_supported() {
        return;
    }
    let Some(state) = app.try_state::<RadioMapOverlayState>() else {
        return;
    };
    if *state
        .suspended_with_main
        .lock()
        .unwrap_or_else(|e| e.into_inner())
    {
        return;
    }
    if !is_main_window_active(app) {
        return;
    }
    let active_label = state.active_label.lock().ok().and_then(|g| g.clone());
    let Some(label) = active_label else {
        return;
    };
    let Some(map_window) = app.get_webview_window(&label) else {
        return;
    };
    let ui_scale = crate::ui_scale::current_scale(app);
    if let Some(side) = sync_geometry_to_main(app, &map_window, ui_scale) {
        let prev_side = {
            let mut guard = state.dock_side.lock().unwrap_or_else(|e| e.into_inner());
            let prev = *guard;
            *guard = side;
            prev
        };
        if prev_side != side {
            if let Ok(mut last) = state.last_state.lock() {
                if let Some(payload) = last.as_mut() {
                    inject_dock_side(payload, side);
                    let _ = app.emit_to(&label, RADIO_MAP_STATE_EVENT, payload.clone());
                }
            }
        }
    }
}

pub fn handle_radio_map_window_destroyed(app: &AppHandle, label: &str) {
    let mut was_active = false;
    if let Some(state) = app.try_state::<RadioMapOverlayState>() {
        let mut active = state
            .active_label
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        if active.as_deref() == Some(label) {
            active.take();
            was_active = true;
        }
        if was_active {
            if let Ok(mut suspended) = state.suspended_with_main.lock() {
                *suspended = false;
            }
        }
    }
    if was_active {
        let _ = app.emit_to(
            MAIN_WINDOW_LABEL,
            RADIO_MAP_ACTION_EVENT,
            serde_json::json!({ "type": "close" }),
        );
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn monitor_1080p() -> MonitorBounds {
        MonitorBounds {
            x: 0,
            y: 0,
            width: 1920,
            height: 1080,
            is_primary: true,
        }
    }

    #[test]
    fn rejects_iconic_minimized_coordinates() {
        assert!(is_valid_main_rect(100, 100, 500, 900));
        assert!(!is_valid_main_rect(-32000, -32000, 500, 900));
        assert!(!is_valid_main_rect(100, 100, 0, 0));
    }

    #[test]
    fn docks_to_right_when_space_available() {
        let (x, y, side) = compute_docked_map_position(
            200,
            100,
            500,
            900,
            680,
            842,
            -4,
            58,
            monitor_1080p(),
        );
        assert_eq!(side, "right");
        assert_eq!(x, 696);
        assert_eq!(y, 158);
    }

    #[test]
    fn auto_flips_to_left_near_right_edge() {
        let (x, y, side) = compute_docked_map_position(
            1400,
            100,
            500,
            900,
            680,
            842,
            -4,
            58,
            monitor_1080p(),
        );
        assert_eq!(side, "left");
        assert_eq!(x, 724);
        assert_eq!(y, 158);
    }

    #[test]
    fn clamps_vertically_inside_monitor_bounds() {
        let (_, y_top, _) = compute_docked_map_position(
            200,
            -300,
            500,
            600,
            680,
            542,
            0,
            58,
            monitor_1080p(),
        );
        assert_eq!(y_top, 0);

        let (_, y_bot, _) = compute_docked_map_position(
            200,
            900,
            500,
            600,
            680,
            542,
            0,
            58,
            monitor_1080p(),
        );
        assert_eq!(y_bot, 538);
    }
}

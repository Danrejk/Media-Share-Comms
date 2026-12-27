//! Tauri IPC commands invoked by `apps/client/src/services/nativeBridge.ts`.

#[cfg(not(any(target_os = "android", target_os = "ios")))]
use std::sync::atomic::{AtomicU64, Ordering};
#[cfg(not(any(target_os = "android", target_os = "ios")))]
use std::sync::Arc;

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, LogicalSize, Manager, Size};
#[cfg(not(target_os = "windows"))]
use tauri::{PhysicalPosition, PhysicalSize, Position};
#[cfg(not(any(target_os = "android", target_os = "ios")))]
use tauri_plugin_updater::UpdaterExt;

use crate::chat_overlay;
use crate::invite_overlay;
use crate::radio_map_overlay;
use crate::radio_overlay;
use crate::subscribe_overlay;
use crate::toast_overlay;
use crate::overlay::{self, OverlayCommandEvent, OverlayPosition, OverlayWindowInitState};
use crate::tray::{self, PresenceStatus};
use crate::ui_scale;

pub const UPDATER_PROGRESS_EVENT: &str = "updater:progress";
pub const OVERLAY_VOTE_SKIP_EVENT: &str = "overlay:vote_skip";

/// Minimum walkie-talkie body height excluding the collapsible antenna top zone
/// (`820px` original minHeight - `208px` default top zone = `612px`).
pub const MAIN_WINDOW_BODY_MIN_HEIGHT_LOGICAL: f64 = 612.0;

/// Pure calculation for resizing the main window height as the antenna top zone
/// expands/collapses while keeping the bottom edge strictly anchored in place.
/// Returns `Some((new_x, new_y, new_w, new_h, min_h_logical, applied_delta))`.
pub fn compute_main_window_antenna_resize(
    current_x: i32,
    current_y: i32,
    current_w: u32,
    current_h: u32,
    delta_logical_px: f64,
    target_top_zone_px: f64,
    effective_scale: f64,
) -> Option<(i32, i32, u32, u32, f64, i64)> {
    if !delta_logical_px.is_finite() {
        return None;
    }
    let scale = if effective_scale.is_finite() && effective_scale > 0.25 {
        effective_scale
    } else {
        1.0
    };
    let delta_phys = (delta_logical_px * scale).round() as i32;
    if delta_phys == 0 {
        return None;
    }

    let clamped_top = if target_top_zone_px.is_finite() && target_top_zone_px > 0.0 {
        target_top_zone_px.clamp(48.0, 420.0)
    } else {
        58.0
    };
    let min_logical_h =
        (MAIN_WINDOW_BODY_MIN_HEIGHT_LOGICAL + clamped_top).max(ui_scale::MAIN_WINDOW_MIN_HEIGHT_LOGICAL);
    let min_h_phys = (min_logical_h * scale).round().max(1.0) as u32;

    let new_h = (i64::from(current_h) + i64::from(delta_phys))
        .max(i64::from(min_h_phys))
        .min(i64::from(u32::MAX)) as u32;
    let applied_delta = i64::from(new_h) - i64::from(current_h);
    let new_y = (i64::from(current_y) - applied_delta)
        .clamp(i64::from(i32::MIN), i64::from(i32::MAX)) as i32;

    Some((current_x, new_y, current_w, new_h, min_logical_h, applied_delta))
}

/// Result returned by `check_update` matching `UpdateCheckResult` in `nativeBridge.ts`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct UpdateCheckResult {
    pub available: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub version: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub notes: Option<String>,
}

/// Progress event emitted on `updater:progress` while downloading & installing an update.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdaterProgressEvent {
    pub stage: String,
    pub chunk_length: usize,
    pub downloaded_bytes: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub content_length: Option<u64>,
}

/// Translates raw Tauri updater errors into clear, actionable Polish diagnostic messages.
pub fn classify_updater_error(raw: &str) -> String {
    let lower = raw.to_ascii_lowercase();

    if raw.contains("REPLACE_WITH_")
        || lower.contains("invalid public key")
        || lower.contains("pubkey")
        || lower.contains("base64")
    {
        return "Auto-updater nie jest skonfigurowany (brak poprawnego klucza podpisu Ed25519 w tauri.conf.json)."
            .to_string();
    }

    if lower.contains("404")
        || lower.contains("could not fetch a valid release json")
        || lower.contains("status code 404")
    {
        return "Brak opublikowanych wydań klienta na GitHub Releases (404). Uruchom workflow 'Release Desktop Client', aby opublikować pierwszą wersję."
            .to_string();
    }

    if lower.contains("signature") || lower.contains("verify") {
        return "Nieprawidłowy podpis kryptograficzny pakietu aktualizacji.".to_string();
    }

    if lower.contains("dns")
        || lower.contains("connect")
        || lower.contains("timed out")
        || lower.contains("network")
        || lower.contains("error sending request")
    {
        return "Brak połączenia z GitHub Releases (sprawdź dostęp do internetu).".to_string();
    }

    format!("Błąd sprawdzania aktualizacji: {raw}")
}

#[tauri::command]
pub fn get_app_version() -> String {
    option_env!("APP_DISPLAY_VERSION")
        .unwrap_or(concat!("v", env!("CARGO_PKG_VERSION")))
        .to_string()
}

#[tauri::command]
pub fn quit_app(app: AppHandle) {
    let _ = radio_map_overlay::close_radio_map_overlay(&app);
    app.exit(0);
}

#[tauri::command]
pub async fn sync_radio_overlay(
    app: AppHandle,
    payload: serde_json::Value,
) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        radio_overlay::sync_radio_overlay(&app, payload)
    })
    .await
    .map_err(|err| format!("Failed to sync radio overlay: {err}"))?
}

#[tauri::command]
pub async fn hide_radio_overlay(app: AppHandle) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || radio_overlay::hide_radio_overlay(&app))
        .await
        .map_err(|err| format!("Failed to hide radio overlay: {err}"))?
}

#[tauri::command]
pub fn get_radio_overlay_state(app: AppHandle) -> Option<serde_json::Value> {
    radio_overlay::get_radio_overlay_state(&app)
}

#[tauri::command]
pub fn emit_radio_overlay_action(
    app: AppHandle,
    action: serde_json::Value,
) -> Result<(), String> {
    radio_overlay::emit_radio_overlay_action(&app, action)
}

#[tauri::command]
pub fn start_radio_overlay_drag(app: AppHandle) -> Result<(), String> {
    radio_overlay::start_radio_overlay_drag(&app)
}

#[tauri::command]
pub fn update_radio_overlay_drag(app: AppHandle) -> Result<(), String> {
    radio_overlay::update_radio_overlay_drag(&app)
}

#[tauri::command]
pub fn end_radio_overlay_drag(app: AppHandle) -> Result<(), String> {
    radio_overlay::end_radio_overlay_drag(&app)
}

#[tauri::command]
pub fn move_radio_overlay_by(
    app: AppHandle,
    delta_x: f64,
    delta_y: f64,
) -> Result<(), String> {
    radio_overlay::move_radio_overlay_by(&app, delta_x, delta_y)
}

#[tauri::command]
pub fn set_radio_state_in_tray(
    app: AppHandle,
    active: bool,
    hud_visible: bool,
    muted: bool,
) -> Result<(), String> {
    tray::set_radio_state_in_tray(&app, active, hud_visible, muted)
}

#[tauri::command]
pub async fn open_radio_map_overlay(
    app: AppHandle,
    payload: serde_json::Value,
) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        radio_map_overlay::open_radio_map_overlay(&app, payload)
    })
    .await
    .map_err(|err| format!("Failed to open radio map overlay: {err}"))?
}

#[tauri::command]
pub async fn sync_radio_map_overlay(
    app: AppHandle,
    payload: serde_json::Value,
) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        radio_map_overlay::sync_radio_map_overlay(&app, payload)
    })
    .await
    .map_err(|err| format!("Failed to sync radio map overlay: {err}"))?
}

#[tauri::command]
pub async fn close_radio_map_overlay(app: AppHandle) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        radio_map_overlay::close_radio_map_overlay(&app)
    })
    .await
    .map_err(|err| format!("Failed to close radio map overlay: {err}"))?
}

#[tauri::command]
pub fn get_radio_map_overlay_state(app: AppHandle) -> Option<serde_json::Value> {
    radio_map_overlay::get_radio_map_overlay_state(&app)
}

#[tauri::command]
pub fn emit_radio_map_action(
    app: AppHandle,
    action: serde_json::Value,
) -> Result<(), String> {
    radio_map_overlay::emit_radio_map_action(&app, action)
}

#[tauri::command]
pub fn is_docked_radio_map_supported() -> bool {
    radio_map_overlay::is_docked_map_supported()
}

#[tauri::command]
pub fn get_ui_scale(app: AppHandle) -> f64 {
    ui_scale::get_ui_scale(&app)
}

#[tauri::command]
pub fn set_ui_scale(app: AppHandle, scale: f64) -> Result<(), String> {
    ui_scale::set_ui_scale(&app, scale)
}

#[tauri::command]
pub fn set_main_window_antenna_height(
    app: AppHandle,
    delta_logical_px: f64,
    target_top_zone_px: f64,
) -> Result<(), String> {
    if overlay::is_wayland_session() {
        return Ok(());
    }
    let Some(main_window) = app.get_webview_window(overlay::MAIN_WINDOW_LABEL) else {
        return Ok(());
    };
    let Ok(pos) = main_window.outer_position() else {
        return Ok(());
    };
    let Ok(size) = main_window.outer_size() else {
        return Ok(());
    };
    let ui_scale_val = ui_scale::current_scale(&app);
    let os_scale = main_window.scale_factor().unwrap_or(1.0);
    let effective_scale = os_scale * ui_scale_val;

    let Some((new_x, new_y, new_w, new_h, min_logical_h, applied_delta)) =
        compute_main_window_antenna_resize(
            pos.x,
            pos.y,
            size.width,
            size.height,
            delta_logical_px,
            target_top_zone_px,
            effective_scale,
        )
    else {
        return Ok(());
    };

    let min_size = Some(Size::Logical(LogicalSize::new(
        ui_scale::MAIN_WINDOW_MIN_WIDTH_LOGICAL * ui_scale_val,
        min_logical_h * ui_scale_val,
    )));

    if applied_delta == 0 {
        let _ = main_window.set_min_size(min_size);
        return Ok(());
    }

    if applied_delta < 0 {
        let _ = main_window.set_min_size(min_size);
    }

    let app_for_map = app.clone();
    #[cfg(target_os = "windows")]
    {
        use windows_sys::Win32::Foundation::HWND;
        use windows_sys::Win32::UI::WindowsAndMessaging::{
            SetWindowPos, SWP_NOACTIVATE, SWP_NOOWNERZORDER, SWP_NOZORDER,
        };
        let win = main_window.clone();
        let _ = main_window.run_on_main_thread(move || {
            if let Ok(raw_hwnd) = win.hwnd() {
                let hwnd = raw_hwnd.0 as HWND;
                // SAFETY: `hwnd` is a valid top-level window handle owned by this Tauri window,
                // executed on the owning Win32 UI thread via `run_on_main_thread`.
                unsafe {
                    SetWindowPos(
                        hwnd,
                        std::ptr::null_mut(),
                        new_x,
                        new_y,
                        new_w as i32,
                        new_h as i32,
                        SWP_NOZORDER | SWP_NOACTIVATE | SWP_NOOWNERZORDER,
                    );
                }
                if applied_delta > 0 {
                    let _ = win.set_min_size(min_size);
                }
                radio_map_overlay::set_chassis_top_inset(&app_for_map, target_top_zone_px);
                radio_map_overlay::handle_main_window_moved_or_resized(&app_for_map);
            }
        });
        return Ok(());
    }

    #[cfg(not(target_os = "windows"))]
    {
        let _ = main_window.set_position(Position::Physical(PhysicalPosition::new(new_x, new_y)));
        let _ = main_window.set_size(Size::Physical(PhysicalSize::new(new_w, new_h)));
        if applied_delta > 0 {
            let _ = main_window.set_min_size(min_size);
        }
        radio_map_overlay::set_chassis_top_inset(&app_for_map, target_top_zone_px);
        radio_map_overlay::handle_main_window_moved_or_resized(&app_for_map);
        Ok(())
    }
}

#[tauri::command]
pub async fn show_overlay(app: AppHandle, payload: serde_json::Value) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || overlay::show_overlay(&app, payload))
        .await
        .map_err(|err| format!("Overlay task join error: {err}"))?
}

#[tauri::command]
pub fn hide_overlay(
    app: AppHandle,
    expected_queue_entry_id: Option<String>,
) -> Result<(), String> {
    overlay::hide_overlay(&app, expected_queue_entry_id)
}

#[tauri::command]
pub fn get_overlay_position(app: AppHandle) -> Option<OverlayPosition> {
    overlay::get_overlay_position(&app)
}

#[tauri::command]
pub fn save_overlay_position(
    app: AppHandle,
    pos: OverlayPosition,
) -> Result<OverlayPosition, String> {
    overlay::save_overlay_position(&app, pos)
}

#[tauri::command]
pub fn resize_overlay_for_aspect(
    app: AppHandle,
    window: tauri::WebviewWindow,
    width: u32,
    height: u32,
) -> Result<(), String> {
    overlay::resize_overlay_for_aspect(&app, &window, width, height)
}

#[tauri::command]
pub fn set_overlay_mini_mode(
    app: AppHandle,
    window: tauri::WebviewWindow,
    enabled: bool,
    width: Option<u32>,
    height: Option<u32>,
) -> Result<(), String> {
    overlay::set_overlay_mini_mode(&app, &window, enabled, width, height)
}

#[tauri::command]
pub fn set_overlay_extra_height(
    app: AppHandle,
    window: tauri::WebviewWindow,
    extra_logical_px: u32,
) -> Result<(), String> {
    overlay::set_overlay_extra_height(&app, &window, extra_logical_px)
}

#[tauri::command]
pub fn notify_overlay_vote_skip(app: AppHandle, queue_entry_id: String) -> Result<(), String> {
    if queue_entry_id.is_empty() {
        return Ok(());
    }
    let _ = app.emit_to(
        overlay::MAIN_WINDOW_LABEL,
        OVERLAY_VOTE_SKIP_EVENT,
        &queue_entry_id,
    );
    Ok(())
}

#[tauri::command]
pub fn move_overlay_window_by(
    app: AppHandle,
    window: tauri::WebviewWindow,
    delta_x: f64,
    delta_y: f64,
) -> Result<(), String> {
    overlay::move_overlay_window_by(&app, &window, delta_x, delta_y)
}

#[tauri::command]
pub fn is_layer_shell_active() -> bool {
    overlay::is_layer_shell_active()
}

#[tauri::command]
pub fn send_overlay_command(
    app: AppHandle,
    command: OverlayCommandEvent,
) -> Result<(), String> {
    overlay::send_overlay_command(&app, command)
}

#[tauri::command]
pub fn get_overlay_window_state(
    app: AppHandle,
    window: tauri::WebviewWindow,
) -> OverlayWindowInitState {
    overlay::get_overlay_window_state(&app, &window)
}

#[tauri::command]
pub async fn push_chat_overlay_message(
    app: AppHandle,
    payload: serde_json::Value,
) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        chat_overlay::push_chat_overlay_message(&app, payload)
    })
    .await
    .map_err(|err| format!("Chat overlay task join error: {err}"))?
}

#[tauri::command]
pub fn hide_chat_overlay(
    app: AppHandle,
    window: tauri::WebviewWindow,
) -> Result<(), String> {
    chat_overlay::hide_chat_overlay(&app, Some(window.label()))
}

#[tauri::command]
pub fn set_chat_overlay_hit_rects(
    app: AppHandle,
    rects: Vec<chat_overlay::ChatOverlayHitRect>,
) {
    chat_overlay::set_chat_overlay_hit_rects(&app, rects);
}

#[tauri::command]
pub fn dismiss_chat_overlay_message(app: AppHandle, message_id: String) {
    chat_overlay::dismiss_chat_overlay_message(&app, &message_id);
}

#[tauri::command]
pub fn get_chat_overlay_messages(
    app: AppHandle,
    window: tauri::WebviewWindow,
) -> Vec<serde_json::Value> {
    chat_overlay::get_chat_overlay_messages(&app, &window)
}

#[tauri::command]
pub async fn push_chat_overlay_live_voice(
    app: AppHandle,
    payload: serde_json::Value,
) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        chat_overlay::push_chat_overlay_live_voice(&app, payload)
    })
    .await
    .map_err(|err| format!("Chat overlay live voice task join error: {err}"))?
}

#[tauri::command]
pub fn get_chat_overlay_live_voices(
    app: AppHandle,
    window: tauri::WebviewWindow,
) -> Vec<serde_json::Value> {
    chat_overlay::get_chat_overlay_live_voices(&app, &window)
}

#[tauri::command]
pub async fn push_toast_overlay(
    app: AppHandle,
    payload: serde_json::Value,
) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || toast_overlay::push_toast_overlay(&app, payload))
        .await
        .map_err(|err| format!("Toast overlay task join error: {err}"))?
}

#[tauri::command]
pub fn hide_toast_overlay(
    app: AppHandle,
    window: tauri::WebviewWindow,
) -> Result<(), String> {
    toast_overlay::hide_toast_overlay(&app, Some(window.label()))
}

#[tauri::command]
pub fn get_toast_overlay_items(
    app: AppHandle,
    window: tauri::WebviewWindow,
) -> Vec<serde_json::Value> {
    toast_overlay::get_toast_overlay_items(&app, &window)
}

#[tauri::command]
pub async fn push_invite_overlay(
    app: AppHandle,
    payload: serde_json::Value,
) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        invite_overlay::push_invite_overlay(&app, payload)
    })
    .await
    .map_err(|err| format!("Invite overlay task join error: {err}"))?
}

#[tauri::command]
pub fn hide_invite_overlay(
    app: AppHandle,
    window: tauri::WebviewWindow,
) -> Result<(), String> {
    invite_overlay::hide_invite_overlay(&app, Some(window.label()))
}

#[tauri::command]
pub fn get_invite_overlay_items(
    app: AppHandle,
    window: tauri::WebviewWindow,
) -> Vec<serde_json::Value> {
    invite_overlay::get_invite_overlay_items(&app, &window)
}

#[tauri::command]
pub fn respond_invite_overlay(
    app: AppHandle,
    window: tauri::WebviewWindow,
    payload: serde_json::Value,
) -> Result<(), String> {
    invite_overlay::respond_invite_overlay(&app, window.label(), payload)
}

#[tauri::command]
pub fn start_invite_overlay_drag(
    app: AppHandle,
    window: tauri::WebviewWindow,
) -> Result<(), String> {
    invite_overlay::start_invite_overlay_drag(&app, window.label())
}

#[tauri::command]
pub fn update_invite_overlay_drag(
    app: AppHandle,
    window: tauri::WebviewWindow,
) -> Result<(), String> {
    invite_overlay::update_invite_overlay_drag(&app, window.label())
}

#[tauri::command]
pub fn end_invite_overlay_drag(
    app: AppHandle,
    window: tauri::WebviewWindow,
) -> Result<(), String> {
    invite_overlay::end_invite_overlay_drag(&app, window.label())
}

#[tauri::command]
pub async fn push_subscribe_overlay(
    app: AppHandle,
    payload: serde_json::Value,
) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        subscribe_overlay::push_subscribe_overlay(&app, payload)
    })
    .await
    .map_err(|err| format!("Subscribe overlay task join error: {err}"))?
}

#[tauri::command]
pub fn hide_subscribe_overlay(
    app: AppHandle,
    window: tauri::WebviewWindow,
) -> Result<(), String> {
    subscribe_overlay::hide_subscribe_overlay(&app, Some(window.label()))
}

#[tauri::command]
pub fn get_subscribe_overlay_trigger(
    app: AppHandle,
    window: tauri::WebviewWindow,
) -> Option<serde_json::Value> {
    subscribe_overlay::get_subscribe_overlay_trigger(&app, &window)
}

#[tauri::command]
pub fn set_presence_in_tray(app: AppHandle, status: PresenceStatus) -> Result<(), String> {
    tray::set_presence_in_tray(&app, status)
}

#[tauri::command]
pub fn set_volume_in_tray(app: AppHandle, volume: f64, muted: bool) -> Result<(), String> {
    tray::set_volume_in_tray(&app, volume, muted)
}

#[tauri::command]
pub async fn check_update(app: AppHandle) -> Result<UpdateCheckResult, String> {
    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    {
        let updater = app
            .updater()
            .map_err(|err| classify_updater_error(&err.to_string()))?;

        match updater
            .check()
            .await
            .map_err(|err| classify_updater_error(&err.to_string()))?
        {
            Some(update) => Ok(UpdateCheckResult {
                available: true,
                version: Some(update.version),
                notes: update.body,
            }),
            None => Ok(UpdateCheckResult {
                available: false,
                version: None,
                notes: None,
            }),
        }
    }

    #[cfg(any(target_os = "android", target_os = "ios"))]
    {
        let _ = app;
        Ok(UpdateCheckResult {
            available: false,
            version: None,
            notes: None,
        })
    }
}

#[tauri::command]
pub async fn install_update(app: AppHandle) -> Result<(), String> {
    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    {
        let updater = app
            .updater()
            .map_err(|err| classify_updater_error(&err.to_string()))?;

        let Some(update) = updater
            .check()
            .await
            .map_err(|err| classify_updater_error(&err.to_string()))?
        else {
            return Err("Brak dostępnej aktualizacji do zainstalowania.".to_string());
        };

        let downloaded = Arc::new(AtomicU64::new(0));
        let downloaded_chunk = Arc::clone(&downloaded);
        let downloaded_finish = Arc::clone(&downloaded);
        let app_chunk = app.clone();
        let app_finish = app.clone();

        update
            .download_and_install(
                move |chunk_length, content_length| {
                    let total = downloaded_chunk
                        .fetch_add(chunk_length as u64, Ordering::Relaxed)
                        .saturating_add(chunk_length as u64);
                    let progress = UpdaterProgressEvent {
                        stage: "downloading".to_string(),
                        chunk_length,
                        downloaded_bytes: total,
                        content_length,
                    };
                    let _ = app_chunk.emit_to(
                        overlay::MAIN_WINDOW_LABEL,
                        UPDATER_PROGRESS_EVENT,
                        &progress,
                    );
                },
                move || {
                    let total = downloaded_finish.load(Ordering::Relaxed);
                    let progress = UpdaterProgressEvent {
                        stage: "installing".to_string(),
                        chunk_length: 0,
                        downloaded_bytes: total,
                        content_length: Some(total),
                    };
                    let _ = app_finish.emit_to(
                        overlay::MAIN_WINDOW_LABEL,
                        UPDATER_PROGRESS_EVENT,
                        &progress,
                    );
                },
            )
            .await
            .map_err(|err| classify_updater_error(&err.to_string()))?;

        let total = downloaded.load(Ordering::Relaxed);
        let restarting = UpdaterProgressEvent {
            stage: "restarting".to_string(),
            chunk_length: 0,
            downloaded_bytes: total,
            content_length: Some(total),
        };
        let _ = app.emit_to(
            overlay::MAIN_WINDOW_LABEL,
            UPDATER_PROGRESS_EVENT,
            &restarting,
        );
        app.restart();
    }

    #[cfg(any(target_os = "android", target_os = "ios"))]
    {
        let _ = app;
        Err("Auto-updater jest obsługiwany wyłącznie na platformach desktopowych.".to_string())
    }
}

#[tauri::command]
pub fn sync_quick_send_session(
    app: tauri::AppHandle,
    session: crate::quick_send::QuickSendSession,
) -> Result<(), String> {
    crate::quick_send::sync_quick_send_session(&app, session)
}

#[tauri::command]
pub fn clear_quick_send_session(app: tauri::AppHandle) -> Result<(), String> {
    crate::quick_send::clear_quick_send_session(&app)
}

#[tauri::command]
pub fn get_context_menu_status() -> crate::context_menu::ContextMenuStatus {
    crate::context_menu::get_context_menu_status()
}

#[tauri::command]
pub fn set_context_menu_enabled(
    app: tauri::AppHandle,
    enabled: bool,
) -> Result<crate::context_menu::ContextMenuStatus, String> {
    crate::context_menu::set_context_menu_enabled(&app, enabled)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn classifies_updater_errors_into_polish_diagnostics() {
        assert_eq!(
            classify_updater_error("Invalid base64 pubkey REPLACE_WITH_ED25519_PUBLIC_KEY"),
            "Auto-updater nie jest skonfigurowany (brak poprawnego klucza podpisu Ed25519 w tauri.conf.json)."
        );
        assert_eq!(
            classify_updater_error("invalid public key encoding"),
            "Auto-updater nie jest skonfigurowany (brak poprawnego klucza podpisu Ed25519 w tauri.conf.json)."
        );
        assert_eq!(
            classify_updater_error("Could not fetch a valid release JSON from the remote"),
            "Brak opublikowanych wydań klienta na GitHub Releases (404). Uruchom workflow 'Release Desktop Client', aby opublikować pierwszą wersję."
        );
        assert_eq!(
            classify_updater_error("HTTP response status code 404 Not Found"),
            "Brak opublikowanych wydań klienta na GitHub Releases (404). Uruchom workflow 'Release Desktop Client', aby opublikować pierwszą wersję."
        );
        assert_eq!(
            classify_updater_error("Signature verification failed"),
            "Nieprawidłowy podpis kryptograficzny pakietu aktualizacji."
        );
        assert_eq!(
            classify_updater_error("error sending request for url: dns error"),
            "Brak połączenia z GitHub Releases (sprawdź dostęp do internetu)."
        );
        assert_eq!(
            classify_updater_error("unexpected JSON payload"),
            "Błąd sprawdzania aktualizacji: unexpected JSON payload"
        );
    }

    #[test]
    fn update_check_result_serde_matches_ts_contract() {
        let none_available = UpdateCheckResult {
            available: false,
            version: None,
            notes: None,
        };
        let none_json = serde_json::to_value(&none_available).expect("serialize unavailable");
        assert_eq!(none_json, serde_json::json!({ "available": false }));
        assert_eq!(
            serde_json::from_value::<UpdateCheckResult>(none_json).expect("roundtrip unavailable"),
            none_available
        );

        let available = UpdateCheckResult {
            available: true,
            version: Some("0.2.0".to_string()),
            notes: Some("Bug fixes and transceiver UI polish".to_string()),
        };
        let available_json = serde_json::to_value(&available).expect("serialize available");
        assert_eq!(
            available_json,
            serde_json::json!({
                "available": true,
                "version": "0.2.0",
                "notes": "Bug fixes and transceiver UI polish"
            })
        );
        assert_eq!(
            serde_json::from_value::<UpdateCheckResult>(available_json)
                .expect("roundtrip available"),
            available
        );
    }

    #[test]
    fn updater_progress_event_uses_camel_case_wire_keys() {
        let progress = UpdaterProgressEvent {
            stage: "downloading".to_string(),
            chunk_length: 4096,
            downloaded_bytes: 8192,
            content_length: Some(65536),
        };
        let val = serde_json::to_value(&progress).expect("serialize progress");
        assert_eq!(
            val,
            serde_json::json!({
                "stage": "downloading",
                "chunkLength": 4096,
                "downloadedBytes": 8192,
                "contentLength": 65536
            })
        );
    }

    #[test]
    fn main_window_antenna_resize_anchors_bottom_edge_and_clamps() {
        // Collapse top zone from 208 -> 58 (delta = -150) at scale 1.0.
        let (x, y, w, h, min_h, applied) =
            compute_main_window_antenna_resize(100, 50, 500, 1000, -150.0, 58.0, 1.0)
                .expect("should resize");
        assert_eq!(x, 100);
        assert_eq!(w, 500);
        assert_eq!(h, 850);
        assert_eq!(y, 200);
        assert_eq!(applied, -150);
        assert_eq!(y + h as i32, 50 + 1000);
        assert_eq!(min_h, 670.0);

        // Extend top zone back up 58 -> 208 (delta = +150) at scale 1.0.
        let (_, y2, _, h2, min_h2, applied2) =
            compute_main_window_antenna_resize(100, y, 500, h, 150.0, 208.0, 1.0)
                .expect("should resize back");
        assert_eq!(h2, 1000);
        assert_eq!(y2, 50);
        assert_eq!(applied2, 150);
        assert_eq!(min_h2, 820.0);

        // Clamping when shrinking below minimum body + top zone still anchors bottom edge.
        let (_, yc, _, hc, _, applied_c) =
            compute_main_window_antenna_resize(100, 200, 500, 720, -150.0, 58.0, 1.0)
                .expect("should clamp");
        assert_eq!(hc, 670);
        assert_eq!(applied_c, -50);
        assert_eq!(yc, 250);
        assert_eq!(yc + hc as i32, 200 + 720);

        // Zero delta or NaN returns None.
        assert!(compute_main_window_antenna_resize(0, 0, 500, 1000, 0.0, 208.0, 1.0).is_none());
        assert!(compute_main_window_antenna_resize(0, 0, 500, 1000, f64::NAN, 208.0, 1.0).is_none());

        // Scales delta and minimum height correctly on HiDPI (1.5x).
        let (_, ys, _, hs, _, applied_s) =
            compute_main_window_antenna_resize(0, 100, 750, 1500, -100.0, 58.0, 1.5)
                .expect("hidpi resize");
        assert_eq!(applied_s, -150);
        assert_eq!(hs, 1350);
        assert_eq!(ys, 250);
        assert_eq!(ys + hs as i32, 1600);
    }
}

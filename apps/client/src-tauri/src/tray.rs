//! System tray icon, Polish context menu, and two-way state sync with the main window.

use std::sync::Mutex;

use serde::{Deserialize, Serialize};
use tauri::image::Image;
use tauri::menu::{CheckMenuItem, Menu, MenuItem, PredefinedMenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Emitter, Manager, Wry};

use crate::overlay::MAIN_WINDOW_LABEL;

pub const TRAY_ID: &str = "media-share-comms-tray";
pub const TRAY_ACTION_EVENT: &str = "tray:action";

pub const MENU_ID_TOGGLE_WINDOW: &str = "tray_toggle_window";
pub const MENU_ID_REPLAY_LAST: &str = "tray_replay_last";
pub const MENU_ID_TOGGLE_MUTE: &str = "tray_toggle_mute";
pub const MENU_ID_TOGGLE_AFK: &str = "tray_toggle_afk";
pub const MENU_ID_TOGGLE_RADIO_HUD: &str = "tray_toggle_radio_hud";
pub const MENU_ID_TOGGLE_RADIO_MUTE: &str = "tray_toggle_radio_mute";
pub const MENU_ID_CHECK_UPDATES: &str = "tray_check_updates";
pub const MENU_ID_QUIT: &str = "tray_quit";

/// Active user presence status matching `ActivePresenceStatus` in `@media-share/shared`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum PresenceStatus {
    Online,
    Afk,
}

/// Native tray -> main window actions matching `TrayActionEvent` in `nativeBridge.ts`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum TrayActionEvent {
    ToggleMute,
    SetPresence { status: PresenceStatus },
    ReplayLast,
    CheckUpdates,
    FocusMain,
    RequestQuit,
    ToggleRadioHud,
    ToggleRadioMute,
}

#[derive(Debug, Clone, Copy)]
struct TraySyncData {
    presence: PresenceStatus,
    volume: f64,
    muted: bool,
    radio_active: bool,
    radio_hud_visible: bool,
    radio_muted: bool,
}

impl Default for TraySyncData {
    fn default() -> Self {
        Self {
            presence: PresenceStatus::Online,
            volume: 1.0,
            muted: false,
            radio_active: false,
            radio_hud_visible: false,
            radio_muted: false,
        }
    }
}

struct TrayHandles {
    mute_item: CheckMenuItem<Wry>,
    afk_item: CheckMenuItem<Wry>,
    radio_hud_item: CheckMenuItem<Wry>,
    radio_mute_item: CheckMenuItem<Wry>,
}

/// Managed Tauri state holding references to tray check items and synced UI state.
/// Registered before windows are created so early frontend IPC calls never race `init_tray`.
pub struct TrayState {
    handles: Mutex<Option<TrayHandles>>,
    data: Mutex<TraySyncData>,
}

impl Default for TrayState {
    fn default() -> Self {
        Self {
            handles: Mutex::new(None),
            data: Mutex::new(TraySyncData::default()),
        }
    }
}

/// Normalizes a volume value (`0.0..=1.0` fraction or `0..=100` percentage) to `0..=100`.
pub fn normalize_volume_percent(volume: f64) -> u32 {
    if !volume.is_finite() || volume <= 0.0 {
        return 0;
    }
    if volume <= 1.0 {
        (volume * 100.0).round().clamp(0.0, 100.0) as u32
    } else {
        volume.round().clamp(0.0, 100.0) as u32
    }
}

/// Formats the localized system tray tooltip reflecting presence and audio state.
pub fn format_tray_tooltip(presence: PresenceStatus, volume: f64, muted: bool) -> String {
    let presence_label = match presence {
        PresenceStatus::Online => "Dostępny",
        PresenceStatus::Afk => "Nie przeszkadzać (AFK)",
    };
    let audio_label = if muted {
        "Wyciszony".to_string()
    } else {
        format!("Głośność: {}%", normalize_volume_percent(volume))
    };
    format!("Media Share Comms — {presence_label} | {audio_label}")
}

pub(crate) fn focus_main_window(app: &AppHandle) {
    if let Some(main_window) = app.get_webview_window(MAIN_WINDOW_LABEL) {
        let _ = main_window.unminimize();
        let _ = main_window.show();
        let _ = main_window.set_focus();
    }
    crate::radio_map_overlay::set_main_window_suspended(app, false);
    crate::memory::set_main_window_hidden(app, false);
    let _ = app.emit_to(
        MAIN_WINDOW_LABEL,
        TRAY_ACTION_EVENT,
        &TrayActionEvent::FocusMain,
    );
}

fn toggle_main_window(app: &AppHandle) {
    if let Some(main_window) = app.get_webview_window(MAIN_WINDOW_LABEL) {
        let visible = main_window.is_visible().unwrap_or(false);
        let minimized = main_window.is_minimized().unwrap_or(false);
        if visible && !minimized {
            crate::radio_map_overlay::set_main_window_suspended(app, true);
            let _ = main_window.hide();
            crate::memory::set_main_window_hidden(app, true);
            return;
        }
    }
    focus_main_window(app);
}

fn refresh_tray_tooltip(app: &AppHandle, data: TraySyncData) {
    if let Some(tray) = app.tray_by_id(TRAY_ID) {
        let tooltip = format_tray_tooltip(data.presence, data.volume, data.muted);
        let _ = tray.set_tooltip(Some(tooltip));
    }
}

fn load_tray_icon(app: &AppHandle) -> tauri::Result<Image<'static>> {
    if let Some(icon) = app.default_window_icon() {
        return Ok(icon.clone().to_owned());
    }
    Image::from_bytes(include_bytes!("../icons/32x32.png"))
}

/// Builds and registers the desktop system tray icon and Polish menu.
pub fn init_tray(app: &AppHandle) -> tauri::Result<()> {
    if app.try_state::<TrayState>().is_none() {
        app.manage(TrayState::default());
    }
    let initial = {
        let state = app.state::<TrayState>();
        let guard = state.data.lock().unwrap_or_else(|e| e.into_inner());
        *guard
    };

    let toggle_window_item = MenuItem::with_id(
        app,
        MENU_ID_TOGGLE_WINDOW,
        "Pokaż / Ukryj okno",
        true,
        None::<&str>,
    )?;
    let replay_last_item = MenuItem::with_id(
        app,
        MENU_ID_REPLAY_LAST,
        "Powtórz ostatni klip (Repeat)",
        true,
        None::<&str>,
    )?;
    let mute_item = CheckMenuItem::with_id(
        app,
        MENU_ID_TOGGLE_MUTE,
        "Wycisz / Odcisz (Mute)",
        true,
        initial.muted,
        None::<&str>,
    )?;
    let afk_item = CheckMenuItem::with_id(
        app,
        MENU_ID_TOGGLE_AFK,
        "Nie przeszkadzać (AFK)",
        true,
        initial.presence == PresenceStatus::Afk,
        None::<&str>,
    )?;
    let radio_hud_item = CheckMenuItem::with_id(
        app,
        MENU_ID_TOGGLE_RADIO_HUD,
        "Pokaż widget radia",
        initial.radio_active,
        initial.radio_hud_visible,
        None::<&str>,
    )?;
    let radio_mute_item = CheckMenuItem::with_id(
        app,
        MENU_ID_TOGGLE_RADIO_MUTE,
        "Wycisz radio",
        initial.radio_active,
        initial.radio_muted,
        None::<&str>,
    )?;
    let check_updates_item = MenuItem::with_id(
        app,
        MENU_ID_CHECK_UPDATES,
        "Sprawdź aktualizacje",
        true,
        None::<&str>,
    )?;
    let separator = PredefinedMenuItem::separator(app)?;
    let quit_item = MenuItem::with_id(app, MENU_ID_QUIT, "Wyjdź", true, None::<&str>)?;

    let menu = Menu::with_items(
        app,
        &[
            &toggle_window_item,
            &replay_last_item,
            &mute_item,
            &afk_item,
            &radio_hud_item,
            &radio_mute_item,
            &check_updates_item,
            &separator,
            &quit_item,
        ],
    )?;

    {
        let state = app.state::<TrayState>();
        let mut handles = state.handles.lock().unwrap_or_else(|e| e.into_inner());
        *handles = Some(TrayHandles {
            mute_item: mute_item.clone(),
            afk_item: afk_item.clone(),
            radio_hud_item: radio_hud_item.clone(),
            radio_mute_item: radio_mute_item.clone(),
        });
    }

    let icon = load_tray_icon(app)?;
    let initial_tooltip = format_tray_tooltip(initial.presence, initial.volume, initial.muted);

    TrayIconBuilder::with_id(TRAY_ID)
        .icon(icon)
        .menu(&menu)
        .tooltip(initial_tooltip)
        .show_menu_on_left_click(false)
        .on_menu_event(|app, event| match event.id().as_ref() {
            MENU_ID_TOGGLE_WINDOW => {
                toggle_main_window(app);
            }
            MENU_ID_REPLAY_LAST => {
                let _ = app.emit_to(
                    MAIN_WINDOW_LABEL,
                    TRAY_ACTION_EVENT,
                    &TrayActionEvent::ReplayLast,
                );
            }
            MENU_ID_TOGGLE_MUTE => {
                let Some(state) = app.try_state::<TrayState>() else {
                    return;
                };
                let updated = {
                    let mut guard = state.data.lock().unwrap_or_else(|e| e.into_inner());
                    guard.muted = !guard.muted;
                    *guard
                };
                let mute_item = {
                    let guard = state.handles.lock().unwrap_or_else(|e| e.into_inner());
                    guard.as_ref().map(|h| h.mute_item.clone())
                };
                if let Some(item) = mute_item {
                    let _ = item.set_checked(updated.muted);
                }
                refresh_tray_tooltip(app, updated);
                let _ = app.emit_to(
                    MAIN_WINDOW_LABEL,
                    TRAY_ACTION_EVENT,
                    &TrayActionEvent::ToggleMute,
                );
            }
            MENU_ID_TOGGLE_AFK => {
                let Some(state) = app.try_state::<TrayState>() else {
                    return;
                };
                let updated = {
                    let mut guard = state.data.lock().unwrap_or_else(|e| e.into_inner());
                    guard.presence = match guard.presence {
                        PresenceStatus::Online => PresenceStatus::Afk,
                        PresenceStatus::Afk => PresenceStatus::Online,
                    };
                    *guard
                };
                let afk_item = {
                    let guard = state.handles.lock().unwrap_or_else(|e| e.into_inner());
                    guard.as_ref().map(|h| h.afk_item.clone())
                };
                if let Some(item) = afk_item {
                    let _ = item.set_checked(updated.presence == PresenceStatus::Afk);
                }
                refresh_tray_tooltip(app, updated);
                let _ = app.emit_to(
                    MAIN_WINDOW_LABEL,
                    TRAY_ACTION_EVENT,
                    &TrayActionEvent::SetPresence {
                        status: updated.presence,
                    },
                );
            }
            MENU_ID_TOGGLE_RADIO_HUD => {
                let _ = app.emit_to(
                    MAIN_WINDOW_LABEL,
                    TRAY_ACTION_EVENT,
                    &TrayActionEvent::ToggleRadioHud,
                );
            }
            MENU_ID_TOGGLE_RADIO_MUTE => {
                let _ = app.emit_to(
                    MAIN_WINDOW_LABEL,
                    TRAY_ACTION_EVENT,
                    &TrayActionEvent::ToggleRadioMute,
                );
            }
            MENU_ID_CHECK_UPDATES => {
                if let Some(main_window) = app.get_webview_window(MAIN_WINDOW_LABEL) {
                    let _ = main_window.unminimize();
                    let _ = main_window.show();
                    let _ = main_window.set_focus();
                }
                let _ = app.emit_to(
                    MAIN_WINDOW_LABEL,
                    TRAY_ACTION_EVENT,
                    &TrayActionEvent::CheckUpdates,
                );
            }
            MENU_ID_QUIT => {
                if app.get_webview_window(MAIN_WINDOW_LABEL).is_some() {
                    let _ = app.emit_to(
                        MAIN_WINDOW_LABEL,
                        TRAY_ACTION_EVENT,
                        &TrayActionEvent::RequestQuit,
                    );
                    let app_handle = app.clone();
                    std::thread::spawn(move || {
                        std::thread::sleep(std::time::Duration::from_millis(2800));
                        app_handle.exit(0);
                    });
                } else {
                    app.exit(0);
                }
            }
            _ => {}
        })
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            } = event
            {
                focus_main_window(tray.app_handle());
            }
        })
        .build(app)?;

    Ok(())
}

fn should_update_presence(prev: PresenceStatus, next: PresenceStatus) -> bool {
    prev != next
}

fn should_update_volume(
    prev_volume: f64,
    prev_muted: bool,
    next_volume: f64,
    next_muted: bool,
) -> (bool, bool) {
    let muted_changed = prev_muted != next_muted;
    let percent_changed =
        normalize_volume_percent(prev_volume) != normalize_volume_percent(next_volume);
    let tooltip_changed = muted_changed || (!next_muted && percent_changed);
    (muted_changed, tooltip_changed)
}

/// Syncs presence status from the main UI into the system tray without emitting `tray:action`.
pub fn set_presence_in_tray(app: &AppHandle, status: PresenceStatus) -> Result<(), String> {
    let Some(state) = app.try_state::<TrayState>() else {
        return Ok(());
    };
    let updated = {
        let mut guard = state.data.lock().unwrap_or_else(|e| e.into_inner());
        if !should_update_presence(guard.presence, status) {
            return Ok(());
        }
        guard.presence = status;
        *guard
    };
    let afk_item = {
        let guard = state.handles.lock().unwrap_or_else(|e| e.into_inner());
        guard.as_ref().map(|h| h.afk_item.clone())
    };
    if let Some(item) = afk_item {
        item.set_checked(updated.presence == PresenceStatus::Afk)
            .map_err(|err| format!("Failed to update tray AFK item: {err}"))?;
    }
    refresh_tray_tooltip(app, updated);
    Ok(())
}

/// Syncs volume and mute state from the main UI into the system tray without emitting `tray:action`.
pub fn set_volume_in_tray(app: &AppHandle, volume: f64, muted: bool) -> Result<(), String> {
    let Some(state) = app.try_state::<TrayState>() else {
        return Ok(());
    };
    let (muted_changed, tooltip_changed, updated) = {
        let mut guard = state.data.lock().unwrap_or_else(|e| e.into_inner());
        let (muted_changed, tooltip_changed) =
            should_update_volume(guard.volume, guard.muted, volume, muted);
        guard.volume = volume;
        guard.muted = muted;
        (muted_changed, tooltip_changed, *guard)
    };
    if !muted_changed && !tooltip_changed {
        return Ok(());
    }
    if muted_changed {
        let mute_item = {
            let guard = state.handles.lock().unwrap_or_else(|e| e.into_inner());
            guard.as_ref().map(|h| h.mute_item.clone())
        };
        if let Some(item) = mute_item {
            item.set_checked(updated.muted)
                .map_err(|err| format!("Failed to update tray mute item: {err}"))?;
        }
    }
    if tooltip_changed {
        refresh_tray_tooltip(app, updated);
    }
    Ok(())
}

/// Syncs radio channel status from the main UI into the system tray without emitting `tray:action`.
pub fn set_radio_state_in_tray(
    app: &AppHandle,
    active: bool,
    hud_visible: bool,
    muted: bool,
) -> Result<(), String> {
    let Some(state) = app.try_state::<TrayState>() else {
        return Ok(());
    };
    {
        let mut guard = state.data.lock().unwrap_or_else(|e| e.into_inner());
        if guard.radio_active == active
            && guard.radio_hud_visible == hud_visible
            && guard.radio_muted == muted
        {
            return Ok(());
        }
        guard.radio_active = active;
        guard.radio_hud_visible = hud_visible;
        guard.radio_muted = muted;
    }
    let (hud_item, mute_item) = {
        let guard = state.handles.lock().unwrap_or_else(|e| e.into_inner());
        match guard.as_ref() {
            Some(h) => (Some(h.radio_hud_item.clone()), Some(h.radio_mute_item.clone())),
            None => (None, None),
        }
    };
    if let Some(item) = hud_item {
        let _ = item.set_enabled(active);
        let _ = item.set_checked(active && hud_visible);
    }
    if let Some(item) = mute_item {
        let _ = item.set_enabled(active);
        let _ = item.set_checked(active && muted);
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tray_action_event_serde_matches_ts_contract() {
        let cases = [
            (
                TrayActionEvent::ToggleMute,
                serde_json::json!({ "type": "toggle_mute" }),
            ),
            (
                TrayActionEvent::SetPresence {
                    status: PresenceStatus::Afk,
                },
                serde_json::json!({ "type": "set_presence", "status": "afk" }),
            ),
            (
                TrayActionEvent::SetPresence {
                    status: PresenceStatus::Online,
                },
                serde_json::json!({ "type": "set_presence", "status": "online" }),
            ),
            (
                TrayActionEvent::ReplayLast,
                serde_json::json!({ "type": "replay_last" }),
            ),
            (
                TrayActionEvent::CheckUpdates,
                serde_json::json!({ "type": "check_updates" }),
            ),
            (
                TrayActionEvent::FocusMain,
                serde_json::json!({ "type": "focus_main" }),
            ),
        ];

        for (event, expected_json) in cases {
            let serialized = serde_json::to_value(&event).expect("serialize TrayActionEvent");
            assert_eq!(serialized, expected_json);
            let roundtrip: TrayActionEvent =
                serde_json::from_value(serialized).expect("deserialize TrayActionEvent");
            assert_eq!(roundtrip, event);
        }
    }

    #[test]
    fn formats_polish_tray_tooltip_for_presence_and_audio_states() {
        assert_eq!(
            format_tray_tooltip(PresenceStatus::Online, 0.85, false),
            "Media Share Comms — Dostępny | Głośność: 85%"
        );
        assert_eq!(
            format_tray_tooltip(PresenceStatus::Afk, 65.0, false),
            "Media Share Comms — Nie przeszkadzać (AFK) | Głośność: 65%"
        );
        assert_eq!(
            format_tray_tooltip(PresenceStatus::Online, 0.5, true),
            "Media Share Comms — Dostępny | Wyciszony"
        );
    }

    #[test]
    fn normalizes_volume_scales_safely() {
        assert_eq!(normalize_volume_percent(0.0), 0);
        assert_eq!(normalize_volume_percent(0.5), 50);
        assert_eq!(normalize_volume_percent(1.0), 100);
        assert_eq!(normalize_volume_percent(42.0), 42);
        assert_eq!(normalize_volume_percent(150.0), 100);
        assert_eq!(normalize_volume_percent(-10.0), 0);
        assert_eq!(normalize_volume_percent(f64::NAN), 0);
    }

    #[test]
    fn deduplicates_tray_presence_and_volume_updates() {
        assert!(!should_update_presence(
            PresenceStatus::Online,
            PresenceStatus::Online
        ));
        assert!(should_update_presence(
            PresenceStatus::Online,
            PresenceStatus::Afk
        ));

        // Unchanged rounded percentage and mute state -> skip both IPCs.
        assert_eq!(should_update_volume(0.851, false, 0.854, false), (false, false));
        // Rounded percentage changed while unmuted -> refresh tooltip only.
        assert_eq!(should_update_volume(0.85, false, 0.86, false), (false, true));
        // Volume changed while muted -> tooltip stays "Wyciszony", skip both IPCs.
        assert_eq!(should_update_volume(0.85, true, 0.20, true), (false, false));
        // Mute toggled -> update check item and tooltip.
        assert_eq!(should_update_volume(0.20, true, 0.20, false), (true, true));
        assert_eq!(should_update_volume(0.50, false, 0.50, true), (true, true));
    }
}
mod chat_overlay;
mod commands;
mod context_menu;
mod invite_overlay;
#[cfg(target_os = "linux")]
mod layer_shell;
mod memory;
mod overlay;
mod quick_send;
mod radio_map_overlay;
mod radio_overlay;
mod subscribe_overlay;
mod toast_overlay;
mod tray;
mod ui_scale;

use tauri::webview::{PermissionKind, PermissionResponse};
use tauri::{Manager, WindowEvent};

pub const MINIMIZED_STARTUP_ARG: &str = "--minimized";
#[allow(dead_code)]
const AUTOSTART_PREFS_FILE: &str = "autostart-prefs.json";

#[allow(dead_code)]
#[derive(Debug, Clone, Default, serde::Serialize, serde::Deserialize, PartialEq, Eq)]
struct AutostartPrefs {
    initialized: bool,
}

#[allow(dead_code)]
fn should_enable_autostart_by_default(prefs_path: &std::path::Path) -> bool {
    let Ok(raw) = std::fs::read_to_string(prefs_path) else {
        return true;
    };
    !serde_json::from_str::<AutostartPrefs>(&raw)
        .map(|prefs| prefs.initialized)
        .unwrap_or(false)
}

#[cfg(all(
    not(debug_assertions),
    not(any(target_os = "android", target_os = "ios"))
))]
fn init_autostart_default(app: &tauri::AppHandle) {
    use tauri_plugin_autostart::ManagerExt;
    let Some(config_dir) = quick_send::resolve_app_config_dir() else {
        return;
    };
    let prefs_path = config_dir.join(AUTOSTART_PREFS_FILE);
    if !should_enable_autostart_by_default(&prefs_path) {
        return;
    }
    if let Err(err) = app.autolaunch().enable() {
        eprintln!("[autostart] Default autostart enable warning: {err}");
        return;
    }
    let _ = std::fs::create_dir_all(&config_dir);
    if let Ok(json) = serde_json::to_string_pretty(&AutostartPrefs { initialized: true }) {
        let _ = std::fs::write(&prefs_path, json);
    }
}

fn should_start_minimized<I, S>(args: I) -> bool
where
    I: IntoIterator<Item = S>,
    S: AsRef<str>,
{
    args.into_iter()
        .skip(1)
        .any(|arg| arg.as_ref() == MINIMIZED_STARTUP_ARG)
}

/// Grants microphone/camera capture to the main application window so
/// getUserMedia()/MediaRecorder voice and video recording works in WebKitGTK
/// (where an unhandled permission-request signal is denied by default) and
/// WebView2 alike. Overlay windows never receive capture permissions.
fn respond_to_permission_request(label: &str, kind: PermissionKind) -> PermissionResponse {
    if label != overlay::MAIN_WINDOW_LABEL {
        return PermissionResponse::Default;
    }
    match kind {
        PermissionKind::Microphone | PermissionKind::Camera => PermissionResponse::Allow,
        _ => PermissionResponse::Default,
    }
}

fn install_panic_hook() {
    let default_hook = std::panic::take_hook();
    std::panic::set_hook(Box::new(move |info| {
        if let Some(config_dir) = quick_send::resolve_app_config_dir() {
            let _ = std::fs::create_dir_all(&config_dir);
            let log_path = config_dir.join("crash.log");
            if let Ok(mut file) = std::fs::OpenOptions::new()
                .create(true)
                .append(true)
                .open(log_path)
            {
                use std::io::Write;
                let ts = std::time::SystemTime::now()
                    .duration_since(std::time::UNIX_EPOCH)
                    .map(|d| d.as_secs())
                    .unwrap_or(0);
                let bt = std::backtrace::Backtrace::force_capture();
                let _ = writeln!(file, "=== PANIC (unix={ts}) ===\n{info}\n{bt}\n");
            }
        }
        default_hook(info);
    }));
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    install_panic_hook();

    if let Some(exit_code) = quick_send::try_handle_cli_before_gui() {
        std::process::exit(exit_code);
    }

    let builder = tauri::Builder::default().on_permission_request(|webview, kind| {
        respond_to_permission_request(webview.label(), kind)
    });

    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    let builder = builder
        .plugin(tauri_plugin_single_instance::init(|app, args, _cwd| {
            if !should_start_minimized(&args) {
                tray::focus_main_window(app);
            }
        }))
        .plugin(tauri_plugin_autostart::init(
            tauri_plugin_autostart::MacosLauncher::LaunchAgent,
            Some(vec![MINIMIZED_STARTUP_ARG]),
        ))
        .plugin(tauri_plugin_updater::Builder::new().build());

    let mut builder = builder
        .manage(tray::TrayState::default())
        .manage(ui_scale::create_initial_ui_scale_state())
        .manage(chat_overlay::ChatOverlayState::default())
        .manage(toast_overlay::ToastOverlayState::default())
        .manage(invite_overlay::InviteOverlayState::default())
        .manage(radio_overlay::RadioOverlayState::default())
        .manage(radio_map_overlay::RadioMapOverlayState::default())
        .manage(subscribe_overlay::SubscribeOverlayState::default());
    if let Some(overlay_state) = overlay::create_initial_overlay_state() {
        builder = builder.manage(overlay_state);
    }

    builder
        .setup(|app| {
            let scale = ui_scale::current_scale(app.handle());
            overlay::init_linux_layer_shell();
            overlay::init_overlay(app.handle())?;
            chat_overlay::init_chat_overlay(app.handle())?;
            toast_overlay::init_toast_overlay(app.handle())?;
            invite_overlay::init_invite_overlay(app.handle())?;
            radio_overlay::init_radio_overlay(app.handle())?;
            subscribe_overlay::init_subscribe_overlay(app.handle())?;
            ui_scale::apply_ui_scale(app.handle(), scale)?;
            tray::init_tray(app.handle())?;
            context_menu::init_context_menu(app.handle());
            #[cfg(all(
                not(debug_assertions),
                not(any(target_os = "android", target_os = "ios"))
            ))]
            init_autostart_default(app.handle());

            let start_minimized = should_start_minimized(std::env::args());
            if let Some(main_window) = app.get_webview_window(overlay::MAIN_WINDOW_LABEL) {
                if start_minimized {
                    let _ = main_window.hide();
                    memory::set_main_window_hidden(app.handle(), true);
                } else {
                    let _ = main_window.unminimize();
                    let _ = main_window.show();
                    let _ = main_window.set_focus();
                    memory::set_main_window_hidden(app.handle(), false);
                }
            }

            Ok(())
        })
        .on_window_event(|window, event| match window.label() {
            overlay::MAIN_WINDOW_LABEL => {
                // Closing the main window hides it to the system tray; only Tray -> "Wyjdź" exits.
                match event {
                    WindowEvent::CloseRequested { api, .. } => {
                        api.prevent_close();
                        radio_map_overlay::set_main_window_suspended(window.app_handle(), true);
                        let _ = window.hide();
                        memory::set_main_window_hidden(window.app_handle(), true);
                    }
                    WindowEvent::Moved(_) => {
                        radio_map_overlay::handle_main_window_moved_or_resized(window.app_handle());
                    }
                    WindowEvent::Resized(_) => {
                        if window.is_minimized().unwrap_or(false) {
                            radio_map_overlay::set_main_window_suspended(window.app_handle(), true);
                            memory::set_main_window_hidden(window.app_handle(), true);
                        } else if window.is_visible().unwrap_or(false) {
                            radio_map_overlay::set_main_window_suspended(window.app_handle(), false);
                            radio_map_overlay::handle_main_window_moved_or_resized(window.app_handle());
                            memory::set_main_window_hidden(window.app_handle(), false);
                        }
                    }
                    WindowEvent::Focused(focused) => {
                        if *focused
                            && !window.is_minimized().unwrap_or(false)
                            && window.is_visible().unwrap_or(false)
                        {
                            radio_map_overlay::set_main_window_suspended(window.app_handle(), false);
                            memory::set_main_window_hidden(window.app_handle(), false);
                        }
                    }
                    _ => {}
                }
            }
            label if overlay::is_overlay_window_label(label) => match event {
                // Core product invariant: media overlay windows can be moved/resized,
                // never closed by the user.
                WindowEvent::CloseRequested { api, .. } => {
                    api.prevent_close();
                }
                WindowEvent::Moved(_) | WindowEvent::Resized(_) => {
                    overlay::handle_overlay_window_moved_or_resized(window);
                }
                WindowEvent::Destroyed => {
                    overlay::handle_overlay_window_destroyed(window.app_handle(), label);
                }
                _ => {}
            },
            label if chat_overlay::is_chat_overlay_window_label(label) => match event {
                WindowEvent::CloseRequested { api, .. } => {
                    api.prevent_close();
                }
                WindowEvent::Destroyed => {
                    chat_overlay::handle_chat_overlay_window_destroyed(window.app_handle(), label);
                }
                _ => {}
            },
            label if toast_overlay::is_toast_overlay_window_label(label) => match event {
                WindowEvent::CloseRequested { api, .. } => {
                    api.prevent_close();
                }
                WindowEvent::Destroyed => {
                    toast_overlay::handle_toast_overlay_window_destroyed(window.app_handle(), label);
                }
                _ => {}
            },
            label if invite_overlay::is_invite_overlay_window_label(label) => match event {
                WindowEvent::CloseRequested { api, .. } => {
                    api.prevent_close();
                }
                WindowEvent::Destroyed => {
                    invite_overlay::handle_invite_overlay_window_destroyed(
                        window.app_handle(),
                        label,
                    );
                }
                _ => {}
            },
            label if radio_overlay::is_radio_overlay_window_label(label) => match event {
                WindowEvent::CloseRequested { api, .. } => {
                    api.prevent_close();
                }
                WindowEvent::Destroyed => {
                    radio_overlay::handle_radio_overlay_window_destroyed(
                        window.app_handle(),
                        label,
                    );
                }
                _ => {}
            },
            label if radio_map_overlay::is_radio_map_window_label(label) => match event {
                WindowEvent::CloseRequested { api, .. } => {
                    api.prevent_close();
                }
                WindowEvent::Destroyed => {
                    radio_map_overlay::handle_radio_map_window_destroyed(
                        window.app_handle(),
                        label,
                    );
                }
                _ => {}
            },
            label if subscribe_overlay::is_subscribe_overlay_window_label(label) => match event {
                WindowEvent::CloseRequested { api, .. } => {
                    api.prevent_close();
                }
                WindowEvent::Destroyed => {
                    subscribe_overlay::handle_subscribe_overlay_window_destroyed(
                        window.app_handle(),
                        label,
                    );
                }
                _ => {}
            },
            _ => {}
        })
        .invoke_handler(tauri::generate_handler![
            commands::get_app_version,
            commands::quit_app,
            commands::get_ui_scale,
            commands::set_ui_scale,
            commands::set_main_window_antenna_height,
            commands::show_overlay,
            commands::hide_overlay,
            commands::get_overlay_position,
            commands::save_overlay_position,
            commands::resize_overlay_for_aspect,
            commands::set_overlay_mini_mode,
            commands::set_overlay_extra_height,
            commands::move_overlay_window_by,
            commands::is_layer_shell_active,
            commands::send_overlay_command,
            commands::get_overlay_window_state,
            commands::notify_overlay_vote_skip,
            commands::push_chat_overlay_message,
            commands::hide_chat_overlay,
            commands::set_chat_overlay_hit_rects,
            commands::dismiss_chat_overlay_message,
            commands::get_chat_overlay_messages,
            commands::push_chat_overlay_live_voice,
            commands::get_chat_overlay_live_voices,
            commands::push_toast_overlay,
            commands::hide_toast_overlay,
            commands::get_toast_overlay_items,
            commands::push_invite_overlay,
            commands::hide_invite_overlay,
            commands::get_invite_overlay_items,
            commands::respond_invite_overlay,
            commands::start_invite_overlay_drag,
            commands::update_invite_overlay_drag,
            commands::end_invite_overlay_drag,
            commands::push_subscribe_overlay,
            commands::hide_subscribe_overlay,
            commands::get_subscribe_overlay_trigger,
            commands::set_presence_in_tray,
            commands::set_volume_in_tray,
            commands::sync_radio_overlay,
            commands::hide_radio_overlay,
            commands::get_radio_overlay_state,
            commands::emit_radio_overlay_action,
            commands::start_radio_overlay_drag,
            commands::update_radio_overlay_drag,
            commands::end_radio_overlay_drag,
            commands::move_radio_overlay_by,
            commands::set_radio_state_in_tray,
            commands::open_radio_map_overlay,
            commands::sync_radio_map_overlay,
            commands::close_radio_map_overlay,
            commands::get_radio_map_overlay_state,
            commands::emit_radio_map_action,
            commands::is_docked_radio_map_supported,
            commands::check_update,
            commands::install_update,
            commands::sync_quick_send_session,
            commands::clear_quick_send_session,
            commands::get_context_menu_status,
            commands::set_context_menu_enabled,
        ])
        .run(tauri::generate_context!())
        .expect("error while running Media Share Comms desktop application");
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn main_window_can_record_but_overlays_cannot() {
        use tauri::webview::{PermissionKind, PermissionResponse};
        assert_eq!(
            respond_to_permission_request("main", PermissionKind::Microphone),
            PermissionResponse::Allow
        );
        assert_eq!(
            respond_to_permission_request("main", PermissionKind::Camera),
            PermissionResponse::Allow
        );
        assert_eq!(
            respond_to_permission_request("main", PermissionKind::Geolocation),
            PermissionResponse::Default
        );
        assert_eq!(
            respond_to_permission_request("overlay_s0_1", PermissionKind::Microphone),
            PermissionResponse::Default
        );
    }

    #[test]
    fn detects_minimized_startup_flag() {
        assert!(should_start_minimized(["media-share-comms", "--minimized"]));
        assert!(should_start_minimized([
            "media-share-comms",
            "--foo",
            "--minimized"
        ]));
        assert!(!should_start_minimized(["media-share-comms"]));
        assert!(!should_start_minimized(["--minimized"]));
    }

    #[test]
    fn enables_autostart_default_only_before_initialized() {
        let tmp = std::env::temp_dir().join(format!(
            "msc_autostart_prefs_test_{}.json",
            std::process::id()
        ));
        let _ = std::fs::remove_file(&tmp);
        assert!(should_enable_autostart_by_default(&tmp));

        std::fs::write(&tmp, r#"{"initialized":false}"#).unwrap();
        assert!(should_enable_autostart_by_default(&tmp));

        std::fs::write(&tmp, r#"{"initialized":true}"#).unwrap();
        assert!(!should_enable_autostart_by_default(&tmp));
        let _ = std::fs::remove_file(&tmp);
    }
}

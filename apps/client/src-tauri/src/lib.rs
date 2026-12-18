mod chat_overlay;
mod commands;
mod context_menu;
mod overlay;
mod quick_send;
mod toast_overlay;
mod tray;
mod ui_scale;

use tauri::{Manager, WindowEvent};

pub const MINIMIZED_STARTUP_ARG: &str = "--minimized";

fn should_start_minimized<I, S>(args: I) -> bool
where
    I: IntoIterator<Item = S>,
    S: AsRef<str>,
{
    args.into_iter()
        .skip(1)
        .any(|arg| arg.as_ref() == MINIMIZED_STARTUP_ARG)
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

    let builder = tauri::Builder::default();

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
        .manage(ui_scale::create_initial_ui_scale_state());
    if let Some(overlay_state) = overlay::create_initial_overlay_state() {
        builder = builder.manage(overlay_state);
    }

    builder
        .setup(|app| {
            let scale = ui_scale::current_scale(app.handle());
            overlay::init_overlay(app.handle())?;
            chat_overlay::init_chat_overlay(app.handle())?;
            toast_overlay::init_toast_overlay(app.handle())?;
            ui_scale::apply_ui_scale(app.handle(), scale)?;
            tray::init_tray(app.handle())?;
            context_menu::init_context_menu(app.handle());

            let start_minimized = should_start_minimized(std::env::args());
            if let Some(main_window) = app.get_webview_window(overlay::MAIN_WINDOW_LABEL) {
                if start_minimized {
                    let _ = main_window.hide();
                } else {
                    let _ = main_window.unminimize();
                    let _ = main_window.show();
                    let _ = main_window.set_focus();
                }
            }

            Ok(())
        })
        .on_window_event(|window, event| match window.label() {
            overlay::MAIN_WINDOW_LABEL => {
                // Closing the main window hides it to the system tray; only Tray -> "Wyjdź" exits.
                if let WindowEvent::CloseRequested { api, .. } = event {
                    api.prevent_close();
                    let _ = window.hide();
                }
            }
            overlay::OVERLAY_WINDOW_LABEL => match event {
                // Core product invariant: the media overlay window can be moved/resized,
                // never closed by the user.
                WindowEvent::CloseRequested { api, .. } => {
                    api.prevent_close();
                }
                WindowEvent::Moved(_) | WindowEvent::Resized(_) => {
                    overlay::handle_overlay_window_moved_or_resized(window);
                }
                _ => {}
            },
            chat_overlay::CHAT_OVERLAY_WINDOW_LABEL => {
                if let WindowEvent::CloseRequested { api, .. } = event {
                    api.prevent_close();
                }
            }
            toast_overlay::TOAST_OVERLAY_WINDOW_LABEL => {
                if let WindowEvent::CloseRequested { api, .. } = event {
                    api.prevent_close();
                }
            }
            _ => {}
        })
        .invoke_handler(tauri::generate_handler![
            commands::get_app_version,
            commands::get_ui_scale,
            commands::set_ui_scale,
            commands::show_overlay,
            commands::hide_overlay,
            commands::get_overlay_position,
            commands::save_overlay_position,
            commands::resize_overlay_for_aspect,
            commands::send_overlay_command,
            commands::push_chat_overlay_message,
            commands::hide_chat_overlay,
            commands::push_toast_overlay,
            commands::hide_toast_overlay,
            commands::set_presence_in_tray,
            commands::set_volume_in_tray,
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
}

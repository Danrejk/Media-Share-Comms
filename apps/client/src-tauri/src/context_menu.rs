use std::fs;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use tauri::AppHandle;

use crate::quick_send::{resolve_app_config_dir, SEND_FILE_ARG};
#[cfg(target_os = "windows")]
use crate::quick_send::APP_IDENTIFIER;

const MENU_LABEL_PL: &str = "Wyślij do Media Share Comms";
const CONTEXT_MENU_PREFS_FILE: &str = "context-menu-prefs.json";
#[cfg(any(target_os = "linux", test))]
const THUNAR_ACTION_UNIQUE_ID: &str = "com.danrejk.mediasharecomms.send";

pub const SUPPORTED_EXTENSIONS: [&str; 9] = [
    "mp4", "webm", "mov", "mkv", "jpg", "jpeg", "png", "webp", "gif",
];

#[cfg(any(target_os = "linux", target_os = "windows", test))]
const ICON_128_PNG: &[u8] = include_bytes!("../icons/128x128.png");
#[cfg(any(target_os = "linux", test))]
const ICON_32_PNG: &[u8] = include_bytes!("../icons/32x32.png");

#[cfg(target_os = "windows")]
const WINDOWS_SHELL_KEY_NAME: &str = "MediaShareCommsSend";
#[cfg(target_os = "windows")]
const WINDOWS_NOTIFICATION_ICON_FILE: &str = "notification-icon.png";

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ContextMenuStatus {
    pub supported: bool,
    pub enabled: bool,
    pub targets: Vec<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
struct ContextMenuPrefs {
    user_disabled: bool,
}

fn prefs_path() -> Option<PathBuf> {
    resolve_app_config_dir().map(|dir| dir.join(CONTEXT_MENU_PREFS_FILE))
}

fn read_prefs() -> ContextMenuPrefs {
    let Some(path) = prefs_path() else {
        return ContextMenuPrefs::default();
    };
    let Ok(raw) = fs::read_to_string(&path) else {
        return ContextMenuPrefs::default();
    };
    serde_json::from_str::<ContextMenuPrefs>(&raw).unwrap_or_default()
}

fn write_prefs(prefs: &ContextMenuPrefs) -> Result<(), String> {
    let path = prefs_path()
        .ok_or_else(|| "Nie udało się ustalić katalogu konfiguracji dla Menu PPM.".to_string())?;
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)
            .map_err(|err| format!("Nie udało się utworzyć katalogu konfiguracji: {err}"))?;
    }
    let json = serde_json::to_string_pretty(prefs)
        .map_err(|err| format!("Błąd serializacji ustawień Menu PPM: {err}"))?;
    fs::write(&path, json)
        .map_err(|err| format!("Nie udało się zapisać ustawień Menu PPM: {err}"))?;
    Ok(())
}

/// Resolves the stable executable path to embed inside OS context menu entries.
/// On Linux AppImage, `APPIMAGE` points to the persistent `.AppImage` file on disk
/// instead of the temporary `/tmp/.mount_*` FUSE directory returned by `current_exe()`.
pub fn resolve_context_menu_executable_path() -> Result<PathBuf, String> {
    #[cfg(target_os = "linux")]
    if let Some(appimage_raw) = std::env::var_os("APPIMAGE") {
        let appimage_path = PathBuf::from(appimage_raw);
        if !appimage_path.as_os_str().is_empty() && appimage_path.exists() {
            return Ok(appimage_path);
        }
    }

    let current = std::env::current_exe()
        .map_err(|err| format!("Nie udało się ustalić ścieżki pliku wykonywalnego: {err}"))?;
    Ok(normalize_exe_path(current))
}

fn normalize_exe_path(path: PathBuf) -> PathBuf {
    #[cfg(target_os = "windows")]
    {
        let raw = path.to_string_lossy();
        if let Some(stripped) = raw.strip_prefix(r"\\?\") {
            return PathBuf::from(stripped);
        }
    }
    path
}

/// Escapes an argument for Freedesktop `.desktop` `Exec=` lines (GLib/KIO compatible).
#[cfg(any(target_os = "linux", test))]
pub fn escape_desktop_exec_arg(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len() + 8);
    let needs_quotes = raw.is_empty()
        || raw.chars().any(|ch| {
            matches!(
                ch,
                ' ' | '\t' | '\n' | '"' | '\'' | '\\' | '>' | '<' | '~' | '|' | '&' | ';' | '$' | '*' | '?' | '#' | '(' | ')' | '`' | '%'
            )
        });

    if !needs_quotes {
        return raw.to_string();
    }

    out.push('"');
    for ch in raw.chars() {
        match ch {
            '"' | '\\' | '$' | '`' => {
                out.push('\\');
                out.push(ch);
            }
            '%' => out.push_str("%%"),
            _ => out.push(ch),
        }
    }
    out.push('"');
    out
}

/// Escapes a string as a single-quoted POSIX `/bin/sh` token.
#[cfg(any(target_os = "linux", test))]
pub fn escape_posix_single_quoted(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len() + 4);
    out.push('\'');
    for ch in raw.chars() {
        if ch == '\'' {
            out.push_str("'\"'\"'");
        } else {
            out.push(ch);
        }
    }
    out.push('\'');
    out
}

/// Escapes plain text for safe inclusion inside XML element bodies.
#[cfg(any(target_os = "linux", test))]
pub fn escape_xml_text(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len() + 8);
    for ch in raw.chars() {
        match ch {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            '\'' => out.push_str("&apos;"),
            _ => out.push(ch),
        }
    }
    out
}

#[cfg(any(target_os = "linux", test))]
fn escape_python_string_literal(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len() + 4);
    out.push('"');
    for ch in raw.chars() {
        match ch {
            '\\' => out.push_str("\\\\"),
            '"' => out.push_str("\\\""),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            _ => out.push(ch),
        }
    }
    out.push('"');
    out
}

/// Formats the Windows Explorer shell registry command string cleanly with exact `%1` placeholder.
#[cfg(any(target_os = "windows", test))]
pub fn format_windows_shell_command(exe_path: &str) -> String {
    format!("\"{}\" {} \"%1\"", exe_path, SEND_FILE_ARG)
}

#[cfg(any(target_os = "linux", test))]
fn linux_mime_types_semicolon() -> &'static str {
    "video/mp4;video/webm;video/quicktime;video/x-matroska;image/jpeg;image/png;image/webp;image/gif;"
}

#[cfg(any(target_os = "linux", test))]
fn render_kde_servicemenu_desktop(exe_path: &Path) -> String {
    let exec_bin = escape_desktop_exec_arg(&exe_path.to_string_lossy());
    let mimes = linux_mime_types_semicolon();
    format!(
        "[Desktop Entry]\n\
Type=Service\n\
ServiceTypes=KonqPopupMenu/Plugin\n\
MimeType={mimes}\n\
Actions=sendToMediaShareComms;\n\
X-KDE-Priority=TopLevel\n\
X-KDE-StartupNotify=false\n\
X-KDE-Protocols=file\n\
\n\
[Desktop Action sendToMediaShareComms]\n\
Name={MENU_LABEL_PL}\n\
Name[en]=Send to Media Share Comms\n\
Icon=media-share-comms\n\
Exec={exec_bin} {SEND_FILE_ARG} %F\n"
    )
}

#[cfg(any(target_os = "linux", test))]
fn render_nemo_action(exe_path: &Path) -> String {
    // Nemo supports unquoted `%F` + `Quote=double` (must NOT combine with `EscapeSpaces=true`).
    let exec_bin = escape_desktop_exec_arg(&exe_path.to_string_lossy());
    let extensions = SUPPORTED_EXTENSIONS.join(";");
    format!(
        "[Nemo Action]\n\
Name={MENU_LABEL_PL}\n\
Comment=Wyślij wybrane pliki bezpośrednio do pokoju Media Share Comms\n\
Exec={exec_bin} {SEND_FILE_ARG} %F\n\
Icon-Name=media-share-comms\n\
Selection=any\n\
Extensions={extensions};\n\
Quote=double\n\
Terminal=false\n"
    )
}

#[cfg(any(target_os = "linux", test))]
fn render_pcmanfm_action_desktop(exe_path: &Path) -> String {
    let exec_bin = escape_desktop_exec_arg(&exe_path.to_string_lossy());
    let mimes = linux_mime_types_semicolon();
    format!(
        "[Desktop Entry]\n\
Type=Action\n\
Name={MENU_LABEL_PL}\n\
Tooltip=Wyślij wybrane pliki bezpośrednio do pokoju Media Share Comms\n\
Icon=media-share-comms\n\
Profiles=profile-media;\n\
\n\
[X-Action-Profile profile-media]\n\
MimeTypes={mimes}\n\
SelectionCount=>0\n\
Exec={exec_bin} {SEND_FILE_ARG} %F\n"
    )
}

#[cfg(any(target_os = "linux", test))]
fn render_xdg_application_desktop(exe_path: &Path) -> String {
    let exec_bin = escape_desktop_exec_arg(&exe_path.to_string_lossy());
    let mimes = linux_mime_types_semicolon();
    format!(
        "[Desktop Entry]\n\
Type=Application\n\
Name={MENU_LABEL_PL}\n\
Comment=Wyślij plik bezpośrednio do pokoju Media Share Comms\n\
Icon=media-share-comms\n\
Exec={exec_bin} {SEND_FILE_ARG} %F\n\
Terminal=false\n\
NoDisplay=true\n\
StartupNotify=false\n\
MimeType={mimes}\n\
Categories=AudioVideo;Network;\n"
    )
}

#[cfg(any(target_os = "linux", test))]
fn render_posix_file_manager_script(exe_path: &Path) -> String {
    let app_bin = escape_posix_single_quoted(&exe_path.to_string_lossy());
    format!(
        r#"#!/bin/sh
set -euf

APP_BIN={app_bin}

if [ -n "${{NAUTILUS_SCRIPT_SELECTED_URIS:-}}" ]; then
  set --
  OLD_IFS="$IFS"
  IFS='
'
  for uri in $NAUTILUS_SCRIPT_SELECTED_URIS; do
    if [ -n "$uri" ]; then
      set -- "$@" "$uri"
    fi
  done
  IFS="$OLD_IFS"
  if [ "$#" -gt 0 ]; then
    exec "$APP_BIN" {SEND_FILE_ARG} "$@"
  fi
fi

if [ -n "${{CAJA_SCRIPT_SELECTED_URIS:-}}" ]; then
  set --
  OLD_IFS="$IFS"
  IFS='
'
  for uri in $CAJA_SCRIPT_SELECTED_URIS; do
    if [ -n "$uri" ]; then
      set -- "$@" "$uri"
    fi
  done
  IFS="$OLD_IFS"
  if [ "$#" -gt 0 ]; then
    exec "$APP_BIN" {SEND_FILE_ARG} "$@"
  fi
fi

if [ "$#" -gt 0 ]; then
  exec "$APP_BIN" {SEND_FILE_ARG} "$@"
fi

exit 0
"#
    )
}

#[cfg(any(target_os = "linux", test))]
fn render_nautilus_python_extension(exe_path: &Path) -> String {
    let app_bin_lit = escape_python_string_literal(&exe_path.to_string_lossy());
    let send_flag_lit = escape_python_string_literal(SEND_FILE_ARG);
    let label_lit = escape_python_string_literal(MENU_LABEL_PL);
    format!(
        r#"import os
import subprocess
import gi

for _ver in ("4.0", "3.0"):
    try:
        gi.require_version("Nautilus", _ver)
        break
    except (ValueError, AttributeError):
        pass

from gi.repository import GObject, Nautilus

APP_BIN = {app_bin_lit}
SEND_FLAG = {send_flag_lit}
ALLOWED_EXTS = {{".mp4", ".webm", ".mov", ".mkv", ".jpg", ".jpeg", ".png", ".webp", ".gif"}}


class MediaShareCommsMenuProvider(GObject.GObject, Nautilus.MenuProvider):
    def _activate(self, _menu, paths):
        if not paths:
            return
        try:
            subprocess.Popen(
                [APP_BIN, SEND_FLAG, *paths],
                stdin=subprocess.DEVNULL,
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
                start_new_session=True,
            )
        except OSError:
            pass

    def get_file_items(self, *args):
        # Nautilus 4.0 calls get_file_items(self, files); 3.0 calls get_file_items(self, window, files)
        files = args[-1] if args else []
        paths = []
        for item in files:
            uri = item.get_uri()
            if not uri or not uri.startswith("file://"):
                continue
            if item.is_directory():
                continue
            name = item.get_name() or ""
            _, ext = os.path.splitext(name.lower())
            if ext in ALLOWED_EXTS:
                paths.append(uri)
        if not paths:
            return []
        menu_item = Nautilus.MenuItem(
            name="MediaShareComms::SendToRoom",
            label={label_lit},
            tip="Wyślij wybrane pliki bezpośrednio do pokoju Media Share Comms",
        )
        menu_item.connect("activate", self._activate, paths)
        return [menu_item]
"#
    )
}

#[cfg(any(target_os = "linux", test))]
fn render_thunar_action_block(exe_path: &Path) -> String {
    let sh_cmd = format!(
        "{} {SEND_FILE_ARG} %F",
        escape_posix_single_quoted(&exe_path.to_string_lossy())
    );
    let escaped_cmd = escape_xml_text(&sh_cmd);
    let escaped_label = escape_xml_text(MENU_LABEL_PL);
    let escaped_id = escape_xml_text(THUNAR_ACTION_UNIQUE_ID);
    let patterns = SUPPORTED_EXTENSIONS
        .iter()
        .map(|ext| format!("*.{ext}"))
        .chain(
            SUPPORTED_EXTENSIONS
                .iter()
                .map(|ext| format!("*.{}", ext.to_ascii_uppercase())),
        )
        .collect::<Vec<_>>()
        .join(";");

    format!(
        r#"  <action>
    <icon>media-share-comms</icon>
    <name>{escaped_label}</name>
    <submenu></submenu>
    <unique-id>{escaped_id}</unique-id>
    <command>{escaped_cmd}</command>
    <description>Wyślij wybrane pliki bezpośrednio do pokoju Media Share Comms</description>
    <range>*</range>
    <patterns>{patterns}</patterns>
    <video-files/>
    <image-files/>
  </action>
"#
    )
}

/// Removes any `<action>...</action>` block belonging to `THUNAR_ACTION_UNIQUE_ID`,
/// keeping every other user or system Thunar action completely untouched.
#[cfg(any(target_os = "linux", test))]
pub fn remove_from_thunar_uca_xml(existing_xml: &str) -> String {
    let unique_marker = format!("<unique-id>{THUNAR_ACTION_UNIQUE_ID}</unique-id>");
    let mut result = String::with_capacity(existing_xml.len());
    let mut cursor = 0;

    while let Some(rel_start) = existing_xml[cursor..].find("<action>") {
        let abs_start = cursor + rel_start;
        // Include leading horizontal whitespace on the same line if present so removal is tidy.
        let line_start = existing_xml[cursor..abs_start]
            .rfind('\n')
            .map(|idx| cursor + idx + 1)
            .unwrap_or(cursor);
        let leading_ws = &existing_xml[line_start..abs_start];
        let trim_leading = leading_ws.chars().all(|c| c == ' ' || c == '\t');
        let slice_start = if trim_leading { line_start } else { abs_start };

        let Some(rel_end) = existing_xml[abs_start..].find("</action>") else {
            break;
        };
        let mut abs_end = abs_start + rel_end + "</action>".len();
        if existing_xml[abs_end..].starts_with('\r') {
            abs_end += 1;
        }
        if existing_xml[abs_end..].starts_with('\n') {
            abs_end += 1;
        }

        let block = &existing_xml[abs_start..abs_start + rel_end + "</action>".len()];
        if block.contains(&unique_marker) {
            result.push_str(&existing_xml[cursor..slice_start]);
            cursor = abs_end;
        } else {
            result.push_str(&existing_xml[cursor..abs_end]);
            cursor = abs_end;
        }
    }

    result.push_str(&existing_xml[cursor..]);
    result
}

/// Inserts or updates the Media Share Comms `<action>` block inside Thunar `uca.xml`.
#[cfg(any(target_os = "linux", test))]
pub fn upsert_thunar_uca_xml(existing_xml: &str, exe_path: &Path) -> String {
    let base = if existing_xml.trim().is_empty() {
        "<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n<actions>\n</actions>\n".to_string()
    } else {
        remove_from_thunar_uca_xml(existing_xml)
    };
    let action_block = render_thunar_action_block(exe_path);

    if let Some(close_pos) = base.rfind("</actions>") {
        let mut out = String::with_capacity(base.len() + action_block.len() + 2);
        out.push_str(&base[..close_pos]);
        if !out.ends_with('\n') {
            out.push('\n');
        }
        out.push_str(&action_block);
        out.push_str(&base[close_pos..]);
        out
    } else {
        format!("<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n<actions>\n{action_block}</actions>\n")
    }
}

#[cfg(any(target_os = "linux", test))]
#[derive(Debug, Clone, PartialEq, Eq)]
struct LinuxMenuPaths {
    icon_128: PathBuf,
    icon_32: PathBuf,
    kde_plasma6: PathBuf,
    kde_plasma5: PathBuf,
    nemo: PathBuf,
    pcmanfm: PathBuf,
    xdg_app: PathBuf,
    nautilus_script: PathBuf,
    caja_script: PathBuf,
    nautilus_python: PathBuf,
    thunar_uca: PathBuf,
}

#[cfg(any(target_os = "linux", test))]
impl LinuxMenuPaths {
    fn from_xdg(data_home: &Path, config_home: &Path) -> Self {
        Self {
            icon_128: data_home
                .join("icons")
                .join("hicolor")
                .join("128x128")
                .join("apps")
                .join("media-share-comms.png"),
            icon_32: data_home
                .join("icons")
                .join("hicolor")
                .join("32x32")
                .join("apps")
                .join("media-share-comms.png"),
            kde_plasma6: data_home
                .join("kio")
                .join("servicemenus")
                .join("media-share-comms-send.desktop"),
            kde_plasma5: data_home
                .join("kservices5")
                .join("ServiceMenus")
                .join("media-share-comms-send.desktop"),
            nemo: data_home
                .join("nemo")
                .join("actions")
                .join("media-share-comms-send.nemo_action"),
            pcmanfm: data_home
                .join("file-manager")
                .join("actions")
                .join("media-share-comms-send.desktop"),
            xdg_app: data_home
                .join("applications")
                .join("media-share-comms-send.desktop"),
            nautilus_script: data_home.join("nautilus").join("scripts").join(MENU_LABEL_PL),
            caja_script: data_home.join("caja").join("scripts").join(MENU_LABEL_PL),
            nautilus_python: data_home
                .join("nautilus-python")
                .join("extensions")
                .join("media_share_comms_send.py"),
            thunar_uca: config_home.join("Thunar").join("uca.xml"),
        }
    }
}

#[cfg(any(target_os = "linux", test))]
fn write_file_with_mode(path: &Path, contents: &[u8], executable: bool) -> Result<bool, String> {
    let content_matches = fs::read(path).ok().as_deref() == Some(contents);

    #[cfg(unix)]
    let mode_matches = {
        use std::os::unix::fs::PermissionsExt;
        let expected_mode = if executable { 0o755 } else { 0o644 };
        fs::metadata(path)
            .ok()
            .is_some_and(|meta| (meta.permissions().mode() & 0o777) == expected_mode)
    };
    #[cfg(not(unix))]
    let mode_matches = {
        let _ = executable;
        true
    };

    if content_matches && mode_matches {
        return Ok(false);
    }

    if !content_matches {
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent).map_err(|err| {
                format!(
                    "Nie udało się utworzyć katalogu {}: {err}",
                    parent.display()
                )
            })?;
        }
        fs::write(path, contents)
            .map_err(|err| format!("Nie udało się zapisać pliku {}: {err}", path.display()))?;
    }

    #[cfg(unix)]
    if !mode_matches || !content_matches {
        use std::os::unix::fs::PermissionsExt;
        let mode = if executable { 0o755 } else { 0o644 };
        let perms = fs::Permissions::from_mode(mode);
        fs::set_permissions(path, perms).map_err(|err| {
            format!(
                "Nie udało się ustawić uprawnień dla {}: {err}",
                path.display()
            )
        })?;
    }

    Ok(true)
}

#[cfg(any(target_os = "linux", test))]
fn register_linux_into_dirs(
    data_home: &Path,
    config_home: &Path,
    exe_path: &Path,
    manage_thunar: bool,
    system_thunar_uca_seed: Option<&Path>,
) -> Result<bool, String> {
    let paths = LinuxMenuPaths::from_xdg(data_home, config_home);
    let mut changed = false;

    changed |= write_file_with_mode(&paths.icon_128, ICON_128_PNG, false)?;
    changed |= write_file_with_mode(&paths.icon_32, ICON_32_PNG, false)?;

    // KDE Plasma 6 requires `chmod +x` on `kio/servicemenus/*.desktop`
    let kde_content = render_kde_servicemenu_desktop(exe_path);
    changed |= write_file_with_mode(&paths.kde_plasma6, kde_content.as_bytes(), true)?;
    changed |= write_file_with_mode(&paths.kde_plasma5, kde_content.as_bytes(), true)?;

    let nemo_content = render_nemo_action(exe_path);
    changed |= write_file_with_mode(&paths.nemo, nemo_content.as_bytes(), false)?;

    let pcmanfm_content = render_pcmanfm_action_desktop(exe_path);
    changed |= write_file_with_mode(&paths.pcmanfm, pcmanfm_content.as_bytes(), false)?;

    let xdg_app_content = render_xdg_application_desktop(exe_path);
    changed |= write_file_with_mode(&paths.xdg_app, xdg_app_content.as_bytes(), false)?;

    let script_content = render_posix_file_manager_script(exe_path);
    changed |= write_file_with_mode(&paths.nautilus_script, script_content.as_bytes(), true)?;
    changed |= write_file_with_mode(&paths.caja_script, script_content.as_bytes(), true)?;

    let nautilus_py_content = render_nautilus_python_extension(exe_path);
    changed |= write_file_with_mode(&paths.nautilus_python, nautilus_py_content.as_bytes(), false)?;

    if paths.thunar_uca.exists() || manage_thunar {
        let existing = if paths.thunar_uca.exists() {
            fs::read_to_string(&paths.thunar_uca).unwrap_or_default()
        } else if let Some(seed_path) = system_thunar_uca_seed.filter(|p| p.exists()) {
            fs::read_to_string(seed_path).unwrap_or_default()
        } else {
            String::new()
        };
        let updated = upsert_thunar_uca_xml(&existing, exe_path);
        changed |= write_file_with_mode(&paths.thunar_uca, updated.as_bytes(), false)?;
    }

    Ok(changed)
}

#[cfg(any(target_os = "linux", test))]
fn unregister_linux_from_dirs(data_home: &Path, config_home: &Path) -> Result<(), String> {
    let paths = LinuxMenuPaths::from_xdg(data_home, config_home);
    let files_to_remove = [
        &paths.icon_128,
        &paths.icon_32,
        &paths.kde_plasma6,
        &paths.kde_plasma5,
        &paths.nemo,
        &paths.pcmanfm,
        &paths.xdg_app,
        &paths.nautilus_script,
        &paths.caja_script,
        &paths.nautilus_python,
    ];

    for file_path in files_to_remove {
        match fs::remove_file(file_path) {
            Ok(()) => {}
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => {}
            Err(err) => {
                return Err(format!(
                    "Nie udało się usunąć wpisu {}: {err}",
                    file_path.display()
                ));
            }
        }
    }

    if paths.thunar_uca.exists() {
        let existing = fs::read_to_string(&paths.thunar_uca).map_err(|err| {
            format!(
                "Nie udało się odczytać konfiguracji Thunar {}: {err}",
                paths.thunar_uca.display()
            )
        })?;
        let cleaned = remove_from_thunar_uca_xml(&existing);
        if cleaned != existing {
            fs::write(&paths.thunar_uca, cleaned).map_err(|err| {
                format!(
                    "Nie udało się zapisać konfiguracji Thunar {}: {err}",
                    paths.thunar_uca.display()
                )
            })?;
        }
    }

    Ok(())
}

#[cfg(any(target_os = "linux", test))]
fn status_linux_from_dirs(data_home: &Path, config_home: &Path) -> ContextMenuStatus {
    let paths = LinuxMenuPaths::from_xdg(data_home, config_home);
    let mut targets: Vec<String> = Vec::new();

    if paths.kde_plasma6.exists() || paths.kde_plasma5.exists() {
        targets.push("Dolphin (KDE Plasma 5/6)".to_string());
    }
    if paths.nautilus_script.exists() || paths.nautilus_python.exists() {
        targets.push("GNOME Files (Nautilus)".to_string());
    }
    if paths.nemo.exists() {
        targets.push("Nemo (Cinnamon)".to_string());
    }
    if paths.thunar_uca.exists() {
        if let Ok(xml) = fs::read_to_string(&paths.thunar_uca) {
            if xml.contains(THUNAR_ACTION_UNIQUE_ID) {
                targets.push("Thunar (XFCE)".to_string());
            }
        }
    }
    if paths.caja_script.exists() {
        targets.push("Caja (MATE)".to_string());
    }
    if paths.pcmanfm.exists() {
        targets.push("PCManFM / PCManFM-Qt".to_string());
    }
    if paths.xdg_app.exists() {
        targets.push("XDG (Otwórz za pomocą)".to_string());
    }

    let enabled = paths.kde_plasma6.exists()
        && paths.nemo.exists()
        && paths.nautilus_script.exists()
        && paths.xdg_app.exists();

    ContextMenuStatus {
        supported: true,
        enabled,
        targets,
    }
}

#[cfg(target_os = "linux")]
fn resolve_xdg_dirs() -> Result<(PathBuf, PathBuf), String> {
    let data_home = dirs::data_dir()
        .or_else(|| dirs::home_dir().map(|h| h.join(".local/share")))
        .ok_or_else(|| "Nie udało się ustalić katalogu XDG_DATA_HOME.".to_string())?;
    let config_home = dirs::config_dir()
        .or_else(|| dirs::home_dir().map(|h| h.join(".config")))
        .ok_or_else(|| "Nie udało się ustalić katalogu XDG_CONFIG_HOME.".to_string())?;
    Ok((data_home, config_home))
}

#[cfg(target_os = "linux")]
fn is_binary_on_path(binary_name: &str) -> bool {
    let Some(path_var) = std::env::var_os("PATH") else {
        return false;
    };
    std::env::split_paths(&path_var).any(|dir| dir.join(binary_name).is_file())
}

#[cfg(target_os = "linux")]
fn refresh_linux_desktop_caches(data_home: &Path) {
    use std::process::{Command, Stdio};

    let apps_dir = data_home.join("applications");
    let _ = Command::new("update-desktop-database")
        .arg(&apps_dir)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn();

    let hicolor_dir = data_home.join("icons").join("hicolor");
    let _ = Command::new("gtk-update-icon-cache")
        .arg("-f")
        .arg("-t")
        .arg(&hicolor_dir)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn();

    for sycoca in ["kbuildsycoca6", "kbuildsycoca5"] {
        if is_binary_on_path(sycoca) {
            let _ = Command::new(sycoca)
                .arg("--noincremental")
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .spawn();
        }
    }
}

#[cfg(target_os = "windows")]
fn register_windows_registry(exe_path: &Path) -> Result<(), String> {
    use winreg::enums::HKEY_CURRENT_USER;
    use winreg::RegKey;

    let hkcu = RegKey::predef(HKEY_CURRENT_USER);
    let exe_str = exe_path.to_string_lossy().into_owned();
    let command_value = format_windows_shell_command(&exe_str);
    let icon_value = format!("{exe_str},0");

    for ext in SUPPORTED_EXTENSIONS {
        let shell_subkey = format!(
            "Software\\Classes\\SystemFileAssociations\\.{ext}\\shell\\{WINDOWS_SHELL_KEY_NAME}"
        );
        let (shell_key, _) = hkcu
            .create_subkey(&shell_subkey)
            .map_err(|err| format!("Nie udało się zapisać klucza rejestru .{ext}: {err}"))?;
        let _ = shell_key.set_value("MUIVerb", &MENU_LABEL_PL);
        let _ = shell_key.set_value("", &MENU_LABEL_PL);
        let _ = shell_key.set_value("Icon", &icon_value);

        let (cmd_key, _) = shell_key
            .create_subkey("command")
            .map_err(|err| format!("Nie udało się zapisać polecenia rejestru .{ext}: {err}"))?;
        cmd_key
            .set_value("", &command_value)
            .map_err(|err| format!("Nie udało się ustawić komendy dla .{ext}: {err}"))?;
    }

    // Register AppUserModelId so headless `tauri_winrt_notification` toasts show cleanly
    let aumid_subkey = format!("Software\\Classes\\AppUserModelId\\{APP_IDENTIFIER}");
    if let Ok((aumid_key, _)) = hkcu.create_subkey(&aumid_subkey) {
        let _ = aumid_key.set_value("DisplayName", &"Media Share Comms");
        if let Some(config_dir) = resolve_app_config_dir() {
            if fs::create_dir_all(&config_dir).is_ok() {
                let icon_path = config_dir.join(WINDOWS_NOTIFICATION_ICON_FILE);
                if fs::write(&icon_path, ICON_128_PNG).is_ok() {
                    let icon_uri = icon_path.to_string_lossy().into_owned();
                    let _ = aumid_key.set_value("IconUri", &icon_uri);
                }
            }
        }
    }

    Ok(())
}

#[cfg(target_os = "windows")]
fn unregister_windows_registry() -> Result<(), String> {
    use winreg::enums::HKEY_CURRENT_USER;
    use winreg::RegKey;

    let hkcu = RegKey::predef(HKEY_CURRENT_USER);
    for ext in SUPPORTED_EXTENSIONS {
        let shell_subkey = format!(
            "Software\\Classes\\SystemFileAssociations\\.{ext}\\shell\\{WINDOWS_SHELL_KEY_NAME}"
        );
        match hkcu.delete_subkey_all(&shell_subkey) {
            Ok(()) => {}
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => {}
            Err(err) => {
                return Err(format!(
                    "Nie udało się usunąć klucza rejestru .{ext}: {err}"
                ));
            }
        }
    }

    let aumid_subkey = format!("Software\\Classes\\AppUserModelId\\{APP_IDENTIFIER}");
    let _ = hkcu.delete_subkey_all(&aumid_subkey);

    if let Some(config_dir) = resolve_app_config_dir() {
        let _ = fs::remove_file(config_dir.join(WINDOWS_NOTIFICATION_ICON_FILE));
    }

    Ok(())
}

#[cfg(target_os = "windows")]
fn windows_status() -> ContextMenuStatus {
    use winreg::enums::{HKEY_CURRENT_USER, KEY_READ};
    use winreg::RegKey;

    let hkcu = RegKey::predef(HKEY_CURRENT_USER);
    let enabled = SUPPORTED_EXTENSIONS.iter().all(|ext| {
        let cmd_subkey = format!(
            "Software\\Classes\\SystemFileAssociations\\.{ext}\\shell\\{WINDOWS_SHELL_KEY_NAME}\\command"
        );
        hkcu.open_subkey_with_flags(&cmd_subkey, KEY_READ)
            .and_then(|key| key.get_value::<String, _>(""))
            .map(|val| !val.trim().is_empty())
            .unwrap_or(false)
    });

    let targets = if enabled {
        vec!["Eksplorator Windows 10/11".to_string()]
    } else {
        Vec::new()
    };

    ContextMenuStatus {
        supported: true,
        enabled,
        targets,
    }
}

fn register_context_menu_internal() -> Result<(), String> {
    let exe_path = resolve_context_menu_executable_path()?;

    #[cfg(target_os = "linux")]
    {
        let (data_home, config_home) = resolve_xdg_dirs()?;
        let manage_thunar = is_binary_on_path("thunar");
        let system_seed = Path::new("/etc/xdg/Thunar/uca.xml");
        register_linux_into_dirs(
            &data_home,
            &config_home,
            &exe_path,
            manage_thunar,
            Some(system_seed),
        )?;
        refresh_linux_desktop_caches(&data_home);
        return Ok(());
    }

    #[cfg(target_os = "windows")]
    {
        register_windows_registry(&exe_path)?;
        return Ok(());
    }

    #[cfg(not(any(target_os = "linux", target_os = "windows")))]
    {
        let _ = exe_path;
        Ok(())
    }
}

fn unregister_context_menu_internal() -> Result<(), String> {
    #[cfg(target_os = "linux")]
    {
        let (data_home, config_home) = resolve_xdg_dirs()?;
        unregister_linux_from_dirs(&data_home, &config_home)?;
        refresh_linux_desktop_caches(&data_home);
        return Ok(());
    }

    #[cfg(target_os = "windows")]
    {
        unregister_windows_registry()?;
        return Ok(());
    }

    #[cfg(not(any(target_os = "linux", target_os = "windows")))]
    {
        Ok(())
    }
}

pub fn register_context_menu_standalone() -> Result<(), String> {
    write_prefs(&ContextMenuPrefs {
        user_disabled: false,
    })?;
    register_context_menu_internal()
}

pub fn unregister_context_menu_standalone() -> Result<(), String> {
    write_prefs(&ContextMenuPrefs {
        user_disabled: true,
    })?;
    unregister_context_menu_internal()
}

pub fn init_context_menu(_app: &AppHandle) {
    let prefs = read_prefs();
    if prefs.user_disabled {
        return;
    }
    if let Err(err) = register_context_menu_internal() {
        eprintln!("[context-menu] Automatic context-menu registration warning: {err}");
    }
}

pub fn get_context_menu_status() -> ContextMenuStatus {
    #[cfg(target_os = "linux")]
    {
        if let Ok((data_home, config_home)) = resolve_xdg_dirs() {
            return status_linux_from_dirs(&data_home, &config_home);
        }
        return ContextMenuStatus {
            supported: true,
            enabled: false,
            targets: Vec::new(),
        };
    }

    #[cfg(target_os = "windows")]
    {
        return windows_status();
    }

    #[cfg(not(any(target_os = "linux", target_os = "windows")))]
    {
        ContextMenuStatus {
            supported: false,
            enabled: false,
            targets: Vec::new(),
        }
    }
}

pub fn set_context_menu_enabled(_app: &AppHandle, enabled: bool) -> Result<ContextMenuStatus, String> {
    if enabled {
        register_context_menu_standalone()?;
    } else {
        unregister_context_menu_standalone()?;
    }
    Ok(get_context_menu_status())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn make_temp_dir(name: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!(
            "msc_context_menu_test_{name}_{}_{nanos}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).expect("create temp test dir");
        dir
    }

    #[test]
    fn escapes_desktop_exec_arguments_with_spaces_quotes_and_percent() {
        assert_eq!(escape_desktop_exec_arg("/usr/bin/media-share"), "/usr/bin/media-share");
        assert_eq!(
            escape_desktop_exec_arg(r#"/opt/Media Share/bin "v1" $HOME 100%"#),
            r#""/opt/Media Share/bin \"v1\" \$HOME 100%%""#
        );
    }

    #[test]
    fn escapes_posix_single_quoted_strings_with_apostrophes() {
        assert_eq!(
            escape_posix_single_quoted("/home/O'Connor/App Images/MSC.AppImage"),
            "'/home/O'\"'\"'Connor/App Images/MSC.AppImage'"
        );
    }

    #[test]
    fn escapes_xml_and_formats_windows_shell_command() {
        assert_eq!(
            escape_xml_text(r#"<cmd & "arg" '1'>"#),
            "&lt;cmd &amp; &quot;arg&quot; &apos;1&apos;&gt;"
        );
        assert_eq!(
            format_windows_shell_command(r"C:\Program Files\Media Share Comms\media-share-comms.exe"),
            r#""C:\Program Files\Media Share Comms\media-share-comms.exe" --send-file "%1""#
        );
    }

    #[test]
    fn nemo_action_uses_quote_double_without_escape_spaces() {
        let rendered = render_nemo_action(Path::new("/home/user/Apps/MSC.AppImage"));
        assert!(rendered.contains("Quote=double"));
        assert!(rendered.contains("Exec=/home/user/Apps/MSC.AppImage --send-file %F"));
        assert!(!rendered.contains("EscapeSpaces=true"));
    }

    #[test]
    fn thunar_uca_upsert_preserves_existing_actions_and_updates_idempotently() {
        let existing = r#"<?xml version="1.0" encoding="UTF-8"?>
<actions>
  <action>
    <icon>utilities-terminal</icon>
    <name>Open Terminal Here</name>
    <unique-id>1700000000-1</unique-id>
    <command>exo-open --working-directory %f --launch TerminalEmulator</command>
    <patterns>*</patterns>
    <directories/>
  </action>
</actions>
"#;
        let first = upsert_thunar_uca_xml(existing, Path::new("/opt/MSC/client.AppImage"));
        assert!(first.contains("<unique-id>1700000000-1</unique-id>"));
        assert!(first.contains("Open Terminal Here"));
        assert!(first.contains(THUNAR_ACTION_UNIQUE_ID));
        assert!(first.contains("&apos;/opt/MSC/client.AppImage&apos; --send-file %F"));
        assert!(!first.contains("<startup-notify/>"));

        let second = upsert_thunar_uca_xml(&first, Path::new("/home/u/New Path/MSC"));
        assert_eq!(second.matches(THUNAR_ACTION_UNIQUE_ID).count(), 1);
        assert!(second.contains("&apos;/home/u/New Path/MSC&apos; --send-file %F"));
        assert!(second.contains("<unique-id>1700000000-1</unique-id>"));

        let removed = remove_from_thunar_uca_xml(&second);
        assert!(!removed.contains(THUNAR_ACTION_UNIQUE_ID));
        assert!(removed.contains("<unique-id>1700000000-1</unique-id>"));
        assert!(removed.contains("Open Terminal Here"));
    }

    #[test]
    fn linux_registration_creates_all_targets_with_exec_permissions_and_cleans_up() {
        let root = make_temp_dir("linux_all");
        let data_home = root.join("share");
        let config_home = root.join("config");
        let exe_path = Path::new("/home/arch/Apps/Media Share Comms.AppImage");

        register_linux_into_dirs(&data_home, &config_home, exe_path, true, None)
            .expect("register linux menus");

        let paths = LinuxMenuPaths::from_xdg(&data_home, &config_home);
        assert!(paths.icon_128.is_file());
        assert!(paths.icon_32.is_file());
        assert!(paths.kde_plasma6.is_file());
        assert!(paths.kde_plasma5.is_file());
        assert!(paths.nemo.is_file());
        assert!(paths.pcmanfm.is_file());
        assert!(paths.xdg_app.is_file());
        assert!(paths.nautilus_script.is_file());
        assert!(paths.caja_script.is_file());
        assert!(paths.nautilus_python.is_file());
        assert!(paths.thunar_uca.is_file());

        let script_contents = fs::read_to_string(&paths.nautilus_script).unwrap();
        assert!(script_contents.contains("set -euf"));

        let python_contents = fs::read_to_string(&paths.nautilus_python).unwrap();
        assert!(python_contents.contains("    def get_file_items(self, *args):"));

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            for exec_file in [
                &paths.kde_plasma6,
                &paths.kde_plasma5,
                &paths.nautilus_script,
                &paths.caja_script,
            ] {
                let mode = fs::metadata(exec_file).unwrap().permissions().mode() & 0o777;
                assert_eq!(mode, 0o755, "{} should be 0o755", exec_file.display());
            }

            // Validate generated POSIX shell script and Python extension using host tools
            let sh_status = std::process::Command::new("sh")
                .arg("-n")
                .arg(&paths.nautilus_script)
                .status()
                .expect("run sh -n");
            assert!(sh_status.success(), "generated shell script must pass sh -n");

            if let Ok(py_status) = std::process::Command::new("python3")
                .arg("-m")
                .arg("py_compile")
                .arg(&paths.nautilus_python)
                .status()
            {
                assert!(
                    py_status.success(),
                    "generated nautilus-python script must compile cleanly"
                );
            }
        }

        let kde_contents = fs::read_to_string(&paths.kde_plasma6).unwrap();
        assert!(kde_contents.contains("X-KDE-Priority=TopLevel"));
        assert!(kde_contents.contains("X-KDE-StartupNotify=false"));
        assert!(kde_contents.contains(r#""/home/arch/Apps/Media Share Comms.AppImage" --send-file %F"#));

        let status = status_linux_from_dirs(&data_home, &config_home);
        assert!(status.supported);
        assert!(status.enabled);
        assert_eq!(status.targets.len(), 7);

        unregister_linux_from_dirs(&data_home, &config_home).expect("unregister linux menus");

        assert!(!paths.kde_plasma6.exists());
        assert!(!paths.kde_plasma5.exists());
        assert!(!paths.nemo.exists());
        assert!(!paths.pcmanfm.exists());
        assert!(!paths.xdg_app.exists());
        assert!(!paths.nautilus_script.exists());
        assert!(!paths.caja_script.exists());
        assert!(!paths.nautilus_python.exists());
        let thunar_after = fs::read_to_string(&paths.thunar_uca).unwrap();
        assert!(!thunar_after.contains(THUNAR_ACTION_UNIQUE_ID));

        let status_after = status_linux_from_dirs(&data_home, &config_home);
        assert!(!status_after.enabled);
        assert!(status_after.targets.is_empty());

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn context_menu_status_serializes_camel_case_keys() {
        let status = ContextMenuStatus {
            supported: true,
            enabled: true,
            targets: vec!["Dolphin (KDE Plasma 5/6)".to_string()],
        };
        let json = serde_json::to_value(&status).unwrap();
        assert_eq!(
            json,
            serde_json::json!({
                "supported": true,
                "enabled": true,
                "targets": ["Dolphin (KDE Plasma 5/6)"]
            })
        );
    }
}

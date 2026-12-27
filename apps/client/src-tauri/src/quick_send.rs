//! Headless CLI uploader (`--send-file`) and active session persistence for
//! instant file-manager context-menu uploads without opening any app window.

use std::fs::{self, File};
use std::io::{self, Write};
use std::path::{Path, PathBuf};
use std::time::Duration;

use reqwest::blocking::{multipart, Client};
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager};

pub const APP_IDENTIFIER: &str = "com.danrejk.mediasharecomms";
pub const QUICK_SEND_SESSION_FILE: &str = "quick_send_session.json";

pub const SEND_FILE_ARG: &str = "--send-file";
pub const REGISTER_CONTEXT_MENU_ARG: &str = "--register-context-menu";
pub const UNREGISTER_CONTEXT_MENU_ARG: &str = "--unregister-context-menu";

pub const MAX_QUICK_SEND_FILE_BYTES: u64 = 50 * 1024 * 1024;
pub const MAX_FILES_PER_INVOCATION: usize = 3;
const UPLOAD_TIMEOUT_SECS: u64 = 120;

/// Active authenticated room session synced from the main frontend window
/// so background `--send-file` invocations can upload without opening any GUI.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QuickSendSession {
    pub server_url: String,
    pub token: String,
    pub room_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub room_name: Option<String>,
}

/// Parsed headless CLI action evaluated before Tauri creates any GUI window.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CliAction {
    None,
    SendFiles(Vec<PathBuf>),
    RegisterContextMenu,
    UnregisterContextMenu,
}

#[derive(Debug, Deserialize)]
struct ApiErrorEnvelope {
    error: Option<ApiErrorBody>,
}

#[derive(Debug, Deserialize)]
struct ApiErrorBody {
    message: Option<String>,
}

/// Resolves the per-user configuration directory matching Tauri's `app_config_dir()`
/// without needing a running `AppHandle`.
pub fn resolve_app_config_dir() -> Option<PathBuf> {
    dirs::config_dir().map(|base| base.join(APP_IDENTIFIER))
}

fn app_config_dir_for_handle(app: &AppHandle) -> Option<PathBuf> {
    app.path()
        .app_config_dir()
        .ok()
        .or_else(resolve_app_config_dir)
}

/// Normalizes CLI file paths, converting `file://` URIs (sometimes passed by
/// desktop file managers or portals) into local filesystem paths.
pub fn normalize_input_path(raw: &str) -> PathBuf {
    let trimmed = raw.trim();
    if trimmed.len() >= 7 && trimmed[..7].eq_ignore_ascii_case("file://") {
        if let Ok(parsed) = url::Url::parse(trimmed) {
            if let Ok(path) = parsed.to_file_path() {
                return path;
            }
        }
    }
    PathBuf::from(trimmed)
}

/// Parses command-line arguments (skipping `argv[0]`) into a headless CLI action.
pub fn parse_cli_action<I, S>(args: I) -> CliAction
where
    I: IntoIterator<Item = S>,
    S: AsRef<str>,
{
    let mut files: Vec<PathBuf> = Vec::new();
    let mut collecting_files = false;
    let mut wants_register = false;
    let mut wants_unregister = false;

    for raw in args.into_iter().skip(1) {
        let arg = raw.as_ref();
        if arg == SEND_FILE_ARG {
            collecting_files = true;
            continue;
        }
        if let Some(inline_path) = arg.strip_prefix("--send-file=") {
            collecting_files = true;
            if !inline_path.trim().is_empty() {
                files.push(normalize_input_path(inline_path));
            }
            continue;
        }
        if arg == REGISTER_CONTEXT_MENU_ARG {
            collecting_files = false;
            wants_register = true;
            continue;
        }
        if arg == UNREGISTER_CONTEXT_MENU_ARG {
            collecting_files = false;
            wants_unregister = true;
            continue;
        }
        if arg == "--minimized" {
            collecting_files = false;
            continue;
        }
        if collecting_files {
            if arg.starts_with("--") {
                collecting_files = false;
            } else if !arg.trim().is_empty() {
                files.push(normalize_input_path(arg));
            }
        }
    }

    if !files.is_empty() {
        return CliAction::SendFiles(files);
    }
    if wants_register {
        return CliAction::RegisterContextMenu;
    }
    if wants_unregister {
        return CliAction::UnregisterContextMenu;
    }
    CliAction::None
}

/// Returns the MIME type for supported video/image extensions, matching the server upload contract.
pub fn mime_type_for_path(path: &Path) -> Option<&'static str> {
    let ext = path.extension()?.to_str()?.to_ascii_lowercase();
    match ext.as_str() {
        "mp4" => Some("video/mp4"),
        "webm" => Some("video/webm"),
        "mov" => Some("video/quicktime"),
        "mkv" => Some("video/x-matroska"),
        "jpg" | "jpeg" => Some("image/jpeg"),
        "png" => Some("image/png"),
        "webp" => Some("image/webp"),
        "gif" => Some("image/gif"),
        _ => None,
    }
}

fn create_private_temp_file(path: &Path) -> io::Result<File> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        fs::OpenOptions::new()
            .write(true)
            .create(true)
            .truncate(true)
            .mode(0o600)
            .open(path)
    }

    #[cfg(not(unix))]
    {
        fs::OpenOptions::new()
            .write(true)
            .create(true)
            .truncate(true)
            .open(path)
    }
}

/// Atomically writes the quick-send session JSON to disk (with `0o600` permissions on Unix).
pub fn write_session_to_path(path: &Path, session: &QuickSendSession) -> io::Result<()> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)?;
    }
    let serialized = serde_json::to_string_pretty(session)
        .map_err(|err| io::Error::new(io::ErrorKind::InvalidData, err))?;

    let tmp_path = path.with_extension("json.tmp");
    {
        let mut file = create_private_temp_file(&tmp_path)?;
        file.write_all(serialized.as_bytes())?;
        file.flush()?;
    }

    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(&tmp_path, fs::Permissions::from_mode(0o600));
    }

    if fs::rename(&tmp_path, path).is_ok() {
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = fs::set_permissions(path, fs::Permissions::from_mode(0o600));
        }
        return Ok(());
    }

    let _ = fs::remove_file(&tmp_path);
    let mut fallback = create_private_temp_file(path)?;
    fallback.write_all(serialized.as_bytes())?;
    fallback.flush()?;
    Ok(())
}

pub fn read_session_from_path(path: &Path) -> Option<QuickSendSession> {
    let contents = fs::read_to_string(path).ok()?;
    let parsed = serde_json::from_str::<QuickSendSession>(&contents).ok()?;
    if parsed.server_url.trim().is_empty()
        || parsed.token.trim().is_empty()
        || parsed.room_id.trim().is_empty()
    {
        return None;
    }
    Some(parsed)
}

pub fn clear_session_at_path(path: &Path) -> io::Result<()> {
    match fs::remove_file(path) {
        Ok(()) => Ok(()),
        Err(err) if err.kind() == io::ErrorKind::NotFound => Ok(()),
        Err(err) => Err(err),
    }
}

/// Persists the active session from the main UI so `--send-file` works at any time.
pub fn sync_quick_send_session(app: &AppHandle, session: QuickSendSession) -> Result<(), String> {
    if session.server_url.trim().is_empty()
        || session.token.trim().is_empty()
        || session.room_id.trim().is_empty()
    {
        return Err("Dane sesji szybkiego wysyłania są niekompletne".to_string());
    }
    let config_dir = app_config_dir_for_handle(app)
        .ok_or_else(|| "Nie udało się ustalić katalogu konfiguracji aplikacji".to_string())?;
    let session_path = config_dir.join(QUICK_SEND_SESSION_FILE);
    write_session_to_path(&session_path, &session)
        .map_err(|err| format!("Nie udało się zapisać sesji szybkiego wysyłania: {err}"))
}

/// Removes the persisted quick-send session when the user logs out.
pub fn clear_quick_send_session(app: &AppHandle) -> Result<(), String> {
    let Some(config_dir) = app_config_dir_for_handle(app) else {
        return Ok(());
    };
    let session_path = config_dir.join(QUICK_SEND_SESSION_FILE);
    clear_session_at_path(&session_path)
        .map_err(|err| format!("Nie udało się wyczyścić sesji szybkiego wysyłania: {err}"))
}

fn truncate_chars(input: &str, max_chars: usize) -> String {
    let trimmed = input.trim();
    if trimmed.chars().count() <= max_chars {
        return trimmed.to_string();
    }
    trimmed.chars().take(max_chars).collect()
}

fn extract_server_error_message(body: &str) -> Option<String> {
    let parsed = serde_json::from_str::<ApiErrorEnvelope>(body).ok()?;
    let msg = parsed.error?.message?;
    let trimmed = msg.trim();
    if trimmed.is_empty() {
        None
    } else {
        Some(trimmed.to_string())
    }
}

fn map_upload_http_error(status: u16, body: &str) -> String {
    let server_msg = extract_server_error_message(body);
    match status {
        401 => "Sesja wygasła lub jest nieprawidłowa — otwórz Media Share Comms i zaloguj się ponownie.".to_string(),
        403 => server_msg.unwrap_or_else(|| "Brak dostępu do wybranego pokoju (lub ban w pokoju).".to_string()),
        413 => "Plik przekracza maksymalny rozmiar 50 MB.".to_string(),
        415 => "Serwer odrzucił format pliku (dozwolone: MP4, WebM, MOV, MKV, JPG, PNG, WebP, GIF).".to_string(),
        429 => server_msg.unwrap_or_else(|| "Zbyt wiele żądań — spróbuj ponownie za chwilę.".to_string()),
        _ => server_msg.unwrap_or_else(|| format!("Błąd serwera podczas wysyłania (HTTP {status}).")),
    }
}

const MAX_ERROR_BODY_BYTES: u64 = 16 * 1024;

struct ValidatedQuickSendFile {
    base_url: String,
    display_name: String,
    mime_type: &'static str,
    title: String,
}

fn validate_quick_send_file(
    session: &QuickSendSession,
    file_path: &Path,
) -> Result<ValidatedQuickSendFile, String> {
    let base_url = session.server_url.trim().trim_end_matches('/').to_string();
    if base_url.is_empty() || session.token.trim().is_empty() || session.room_id.trim().is_empty() {
        return Err("Brak aktywnej sesji — otwórz Media Share Comms i zaloguj się.".to_string());
    }

    let display_name = file_path
        .file_name()
        .and_then(|n| n.to_str())
        .map(ToString::to_string)
        .unwrap_or_else(|| file_path.display().to_string());

    let metadata = fs::metadata(file_path).map_err(|err| {
        if err.kind() == io::ErrorKind::NotFound {
            format!("Nie znaleziono pliku: {display_name}")
        } else {
            format!("Nie można odczytać pliku {display_name}: {err}")
        }
    })?;

    if !metadata.is_file() {
        return Err(format!("Wybrana ścieżka nie jest plikiem: {display_name}"));
    }

    let size_bytes = metadata.len();
    if size_bytes == 0 {
        return Err(format!("Plik jest pusty: {display_name}"));
    }
    if size_bytes > MAX_QUICK_SEND_FILE_BYTES {
        return Err(format!("Plik przekracza limit 50 MB: {display_name}"));
    }

    let mime_type = mime_type_for_path(file_path).ok_or_else(|| {
        format!(
            "Nieobsługiwany format pliku ({display_name}). Dozwolone: MP4, WebM, MOV, MKV, JPG, PNG, WebP, GIF."
        )
    })?;

    let title = file_path
        .file_stem()
        .and_then(|s| s.to_str())
        .map(|s| truncate_chars(s, 255))
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| truncate_chars(&display_name, 255));

    Ok(ValidatedQuickSendFile {
        base_url,
        display_name,
        mime_type,
        title,
    })
}

fn build_upload_client() -> Result<Client, String> {
    Client::builder()
        .timeout(Duration::from_secs(UPLOAD_TIMEOUT_SECS))
        .build()
        .map_err(|err| format!("Nie udało się zainicjować klienta HTTP: {err}"))
}

fn read_capped_error_body<R: io::Read>(reader: R, max_bytes: u64) -> String {
    let mut buf = Vec::new();
    let mut limited = io::Read::take(reader, max_bytes);
    let _ = io::Read::read_to_end(&mut limited, &mut buf);
    String::from_utf8_lossy(&buf).into_owned()
}

fn upload_validated_file(
    client: &Client,
    session: &QuickSendSession,
    file_path: &Path,
    validated: ValidatedQuickSendFile,
) -> Result<String, String> {
    // Append metadata fields before the file stream so streaming multipart servers
    // always read `roomId` and `title` ahead of the binary payload.
    let mut form = multipart::Form::new().text("roomId", session.room_id.clone());
    if !validated.title.is_empty() {
        form = form.text("title", validated.title.clone());
    }

    let file_part = multipart::Part::file(file_path)
        .map_err(|err| format!("Nie udało się otwzyć pliku {}: {err}", validated.display_name))?
        .file_name(validated.display_name.clone())
        .mime_str(validated.mime_type)
        .map_err(|err| format!("Nieprawidłowy typ MIME dla {}: {err}", validated.display_name))?;
    form = form.part("file", file_part);

    let endpoint = format!("{}/api/media/upload", validated.base_url);
    let response = client
        .post(&endpoint)
        .bearer_auth(session.token.trim())
        .header(reqwest::header::ACCEPT, "application/json")
        .multipart(form)
        .send()
        .map_err(|err| format!("Błąd połączenia z serwerem ({}): {err}", validated.base_url))?;

    let status = response.status().as_u16();
    if (200..300).contains(&status) {
        return Ok(if validated.title.is_empty() {
            validated.display_name
        } else {
            validated.title
        });
    }

    let body = read_capped_error_body(response, MAX_ERROR_BODY_BYTES);
    Err(map_upload_http_error(status, &body))
}

/// Validates and streams a local media file using a caller-provided HTTP client
/// so multi-file batches reuse one TLS configuration and connection pool.
pub fn upload_file_with_client(
    client: &Client,
    session: &QuickSendSession,
    file_path: &Path,
) -> Result<String, String> {
    let validated = validate_quick_send_file(session, file_path)?;
    upload_validated_file(client, session, file_path, validated)
}

/// Validates and streams a local media file directly to `POST /api/media/upload`
/// using the persisted session, returning the submitted clip title on success.
pub fn upload_file_with_session(
    session: &QuickSendSession,
    file_path: &Path,
) -> Result<String, String> {
    let validated = validate_quick_send_file(session, file_path)?;
    let client = build_upload_client()?;
    upload_validated_file(&client, session, file_path, validated)
}

/// Sends a silent, non-focus-stealing native desktop notification in headless CLI mode.
pub fn show_headless_notification(title: &str, body: &str, is_error: bool) {
    #[cfg(target_os = "linux")]
    {
        use std::process::{Command, Stdio};

        let mut cmd = Command::new("notify-send");
        cmd.arg("--app-name=Media Share Comms")
            .arg("--icon=media-share-comms")
            .arg("--expire-time=3500");
        if is_error {
            cmd.arg("--urgency=critical");
        }
        cmd.arg(title)
            .arg(body)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null());

        if let Ok(mut child) = cmd.spawn() {
            let _ = child.wait();
            return;
        }

        // KDE fallback when libnotify `notify-send` is not installed.
        if let Ok(mut child) = Command::new("kdialog")
            .arg("--title")
            .arg(title)
            .arg("--passivepopup")
            .arg(body)
            .arg("4")
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
        {
            let _ = child.wait();
            return;
        }

        eprintln!("[quick-send] {title}: {body}");
    }

    #[cfg(target_os = "windows")]
    {
        let _ = is_error;
        let _ = tauri_winrt_notification::Toast::new(APP_IDENTIFIER)
            .title(title)
            .text1(body)
            .duration(tauri_winrt_notification::Duration::Short)
            .show();
    }

    #[cfg(not(any(target_os = "linux", target_os = "windows")))]
    {
        let _ = is_error;
        eprintln!("[quick-send] {title}: {body}");
    }
}

fn handle_send_files(paths: &[PathBuf]) -> i32 {
    let Some(config_dir) = resolve_app_config_dir() else {
        let msg = "Nie udało się ustalić katalogu konfiguracji aplikacji.";
        show_headless_notification("Media Share Comms — Błąd", msg, true);
        eprintln!("[quick-send] {msg}");
        return 1;
    };

    let session_path = config_dir.join(QUICK_SEND_SESSION_FILE);
    let Some(session) = read_session_from_path(&session_path) else {
        let msg = "Brak aktywnej sesji — otwórz Media Share Comms i zaloguj się do pokoju.";
        show_headless_notification("Media Share Comms — Zaloguj się", msg, true);
        eprintln!("[quick-send] {msg}");
        return 1;
    };

    let room_label = session
        .room_name
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("pokoju");

    let skipped_extra = paths.len().saturating_sub(MAX_FILES_PER_INVOCATION);
    let batch = &paths[..paths.len().min(MAX_FILES_PER_INVOCATION)];

    let mut uploaded: Vec<String> = Vec::new();
    let mut errors: Vec<String> = Vec::new();
    let mut shared_client: Option<Client> = None;

    for path in batch {
        let validated = match validate_quick_send_file(&session, path) {
            Ok(v) => v,
            Err(err) => {
                eprintln!("[quick-send] Upload failed for {}: {err}", path.display());
                errors.push(err);
                continue;
            }
        };
        let client = match &shared_client {
            Some(existing) => existing,
            None => match build_upload_client() {
                Ok(created) => shared_client.insert(created),
                Err(err) => {
                    eprintln!("[quick-send] Upload failed for {}: {err}", path.display());
                    errors.push(err);
                    continue;
                }
            },
        };
        match upload_validated_file(client, &session, path, validated) {
            Ok(name) => uploaded.push(name),
            Err(err) => {
                eprintln!("[quick-send] Upload failed for {}: {err}", path.display());
                errors.push(err);
            }
        }
    }

    if errors.is_empty() {
        let mut message = if uploaded.len() == 1 {
            format!("Wysłano „{}” do {}", uploaded[0], room_label)
        } else {
            format!("Wysłano {} plików do {}", uploaded.len(), room_label)
        };
        if skipped_extra > 0 {
            message.push_str(&format!(" (pominięto {skipped_extra} ponad limit kolejki)"));
        }
        show_headless_notification("Media Share Comms", &message, false);
        0
    } else if !uploaded.is_empty() {
        let summary = format!(
            "Wysłano {} plik(i) do {}, błędy: {}",
            uploaded.len(),
            room_label,
            errors[0]
        );
        show_headless_notification("Media Share Comms — Częściowy błąd", &summary, true);
        1
    } else {
        show_headless_notification("Media Share Comms — Błąd wysyłania", &errors[0], true);
        1
    }
}

/// Evaluates headless CLI invocations (`--send-file`, `--register-context-menu`,
/// `--unregister-context-menu`) BEFORE Tauri initializes any desktop window.
/// Returns `Some(exit_code)` when the process should exit immediately without GUI.
pub fn try_handle_cli_before_gui() -> Option<i32> {
    match parse_cli_action(std::env::args()) {
        CliAction::None => None,
        CliAction::SendFiles(paths) => Some(handle_send_files(&paths)),
        CliAction::RegisterContextMenu => {
            match crate::context_menu::register_context_menu_standalone() {
                Ok(()) => Some(0),
                Err(err) => {
                    eprintln!("[context-menu] {err}");
                    Some(1)
                }
            }
        }
        CliAction::UnregisterContextMenu => {
            match crate::context_menu::unregister_context_menu_standalone() {
                Ok(()) => Some(0),
                Err(err) => {
                    eprintln!("[context-menu] {err}");
                    Some(1)
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{BufRead, BufReader, Read};
    use std::net::TcpListener;
    use std::thread;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn unique_temp_dir(prefix: &str) -> PathBuf {
        let nonce = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("clock")
            .as_nanos();
        std::env::temp_dir().join(format!("{prefix}_{nonce}"))
    }

    #[test]
    fn parses_cli_actions_and_decodes_file_uris() {
        assert_eq!(parse_cli_action(["msc"]), CliAction::None);
        assert_eq!(parse_cli_action(["msc", "--minimized"]), CliAction::None);
        assert_eq!(
            parse_cli_action(["msc", "--register-context-menu"]),
            CliAction::RegisterContextMenu
        );
        assert_eq!(
            parse_cli_action(["msc", "--unregister-context-menu"]),
            CliAction::UnregisterContextMenu
        );

        #[cfg(unix)]
        let uri_input = "file:///tmp/za%C5%BC%C3%B3%C5%82%C4%87%20clip.png";
        #[cfg(unix)]
        let expected_uri_path = PathBuf::from("/tmp/zażółć clip.png");

        #[cfg(windows)]
        let uri_input = "file:///C:/tmp/za%C5%BC%C3%B3%C5%82%C4%87%20clip.png";
        #[cfg(windows)]
        let expected_uri_path = PathBuf::from(r"C:\tmp\zażółć clip.png");

        let action = parse_cli_action(["msc", "--send-file", "/tmp/hello world.mp4", uri_input]);
        assert_eq!(
            action,
            CliAction::SendFiles(vec![
                PathBuf::from("/tmp/hello world.mp4"),
                expected_uri_path,
            ])
        );

        assert_eq!(
            parse_cli_action(["msc", "--send-file=/tmp/one.gif", "--send-file=/tmp/two.webp"]),
            CliAction::SendFiles(vec![
                PathBuf::from("/tmp/one.gif"),
                PathBuf::from("/tmp/two.webp"),
            ])
        );
    }

    #[test]
    fn detects_supported_media_mime_types() {
        assert_eq!(mime_type_for_path(Path::new("clip.MP4")), Some("video/mp4"));
        assert_eq!(mime_type_for_path(Path::new("clip.webm")), Some("video/webm"));
        assert_eq!(
            mime_type_for_path(Path::new("clip.mov")),
            Some("video/quicktime")
        );
        assert_eq!(
            mime_type_for_path(Path::new("clip.mkv")),
            Some("video/x-matroska")
        );
        assert_eq!(mime_type_for_path(Path::new("pic.JPG")), Some("image/jpeg"));
        assert_eq!(mime_type_for_path(Path::new("pic.jpeg")), Some("image/jpeg"));
        assert_eq!(mime_type_for_path(Path::new("pic.png")), Some("image/png"));
        assert_eq!(mime_type_for_path(Path::new("pic.webp")), Some("image/webp"));
        assert_eq!(mime_type_for_path(Path::new("anim.gif")), Some("image/gif"));
        assert_eq!(mime_type_for_path(Path::new("notes.txt")), None);
        assert_eq!(mime_type_for_path(Path::new("noext")), None);
    }

    #[test]
    fn session_roundtrip_writes_private_permissions_and_clears_cleanly() {
        let dir = unique_temp_dir("msc_quick_send_session");
        let path = dir.join(QUICK_SEND_SESSION_FILE);
        let session = QuickSendSession {
            server_url: "https://share.example.com".to_string(),
            token: "secret-bearer-token-123456".to_string(),
            room_id: "11111111-1111-4111-8111-111111111111".to_string(),
            room_name: Some("Główny".to_string()),
        };

        write_session_to_path(&path, &session).expect("write session");
        assert_eq!(read_session_from_path(&path), Some(session));

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = fs::metadata(&path).expect("metadata").permissions().mode() & 0o777;
            assert_eq!(mode, 0o600);
        }

        clear_session_at_path(&path).expect("clear session");
        assert_eq!(read_session_from_path(&path), None);
        clear_session_at_path(&path).expect("idempotent clear");

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn rejects_missing_empty_and_unsupported_files_before_http() {
        let dir = unique_temp_dir("msc_quick_send_validation");
        fs::create_dir_all(&dir).expect("create dir");
        let session = QuickSendSession {
            server_url: "http://127.0.0.1:9".to_string(),
            token: "token-1234567890123456".to_string(),
            room_id: "11111111-1111-4111-8111-111111111111".to_string(),
            room_name: None,
        };

        let missing = dir.join("missing.mp4");
        assert!(upload_file_with_session(&session, &missing)
            .expect_err("missing file")
            .contains("Nie znaleziono pliku"));

        let empty = dir.join("empty.mp4");
        fs::write(&empty, b"").expect("write empty");
        assert!(upload_file_with_session(&session, &empty)
            .expect_err("empty file")
            .contains("Plik jest pusty"));

        let unsupported = dir.join("readme.txt");
        fs::write(&unsupported, b"hello").expect("write txt");
        assert!(upload_file_with_session(&session, &unsupported)
            .expect_err("unsupported file")
            .contains("Nieobsługiwany format pliku"));

        let _ = fs::remove_dir_all(&dir);
    }

    fn spawn_single_http_server(
        status_line: &'static str,
        response_body: &'static str,
    ) -> (std::net::SocketAddr, thread::JoinHandle<(String, Vec<u8>)>) {
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind mock server");
        let addr = listener.local_addr().expect("local addr");
        let handle = thread::spawn(move || {
            let (mut stream, _) = listener.accept().expect("accept client");
            let mut reader = BufReader::new(stream.try_clone().expect("clone stream"));
            let mut head = String::new();
            let mut content_length = 0usize;

            loop {
                let mut line = String::new();
                let n = reader.read_line(&mut line).expect("read header line");
                if n == 0 || line == "\r\n" || line == "\n" {
                    break;
                }
                if let Some((name, val)) = line.split_once(':') {
                    if name.trim().eq_ignore_ascii_case("content-length") {
                        content_length = val.trim().parse::<usize>().unwrap_or(0);
                    }
                }
                head.push_str(&line);
            }

            let mut body = vec![0u8; content_length];
            if content_length > 0 {
                reader.read_exact(&mut body).expect("read multipart body");
            }

            let reply = format!(
                "{status_line}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{response_body}",
                response_body.len()
            );
            stream.write_all(reply.as_bytes()).expect("write response");
            stream.flush().expect("flush response");

            (head, body)
        });
        (addr, handle)
    }

    #[test]
    fn streams_multipart_upload_with_auth_and_maps_http_errors() {
        let dir = unique_temp_dir("msc_quick_send_http");
        fs::create_dir_all(&dir).expect("create dir");
        let png_bytes: &[u8] = b"\x89PNG\r\n\x1a\nFAKE_PNG_PAYLOAD";
        let file_path = dir.join("fajny mem.png");
        fs::write(&file_path, png_bytes).expect("write png");

        let (addr, handle) = spawn_single_http_server("HTTP/1.1 201 Created", r#"{"ok":true}"#);
        let session = QuickSendSession {
            server_url: format!("http://{addr}"),
            token: "test-token-abcdef123456".to_string(),
            room_id: "11111111-1111-4111-8111-111111111111".to_string(),
            room_name: Some("Główny".to_string()),
        };

        let title = upload_file_with_session(&session, &file_path).expect("upload succeeds");
        assert_eq!(title, "fajny mem");

        let (head, body) = handle.join().expect("join server");
        let head_lower = head.to_ascii_lowercase();
        assert!(head.starts_with("POST /api/media/upload HTTP/1.1"));
        assert!(head_lower.contains("authorization: bearer test-token-abcdef123456"));
        assert!(head_lower.contains("multipart/form-data"));

        let body_lossy = String::from_utf8_lossy(&body);
        assert!(body_lossy.contains("name=\"roomId\""));
        assert!(body_lossy.contains("11111111-1111-4111-8111-111111111111"));
        assert!(body_lossy.contains("name=\"title\""));
        assert!(body_lossy.contains("fajny mem"));
        assert!(body_lossy.contains("filename=\"fajny mem.png\""));
        assert!(body
            .windows(png_bytes.len())
            .any(|window| window == png_bytes));

        // Verify 401 and 429 error mapping
        let (addr_401, handle_401) =
            spawn_single_http_server("HTTP/1.1 401 Unauthorized", r#"{"error":{"code":"UNAUTHORIZED"}}"#);
        let session_401 = QuickSendSession {
            server_url: format!("http://{addr_401}"),
            ..session.clone()
        };
        let err_401 = upload_file_with_session(&session_401, &file_path).expect_err("401");
        assert!(err_401.contains("Sesja wygasła"));
        let _ = handle_401.join();

        let (addr_429, handle_429) = spawn_single_http_server(
            "HTTP/1.1 429 Too Many Requests",
            r#"{"error":{"code":"RATE_LIMITED","message":"Zwolnij tempo"}}"#,
        );
        let session_429 = QuickSendSession {
            server_url: format!("http://{addr_429}"),
            ..session
        };
        let err_429 = upload_file_with_session(&session_429, &file_path).expect_err("429");
        assert_eq!(err_429, "Zwolnij tempo");
        let _ = handle_429.join();

        let _ = fs::remove_dir_all(&dir);
    }
}

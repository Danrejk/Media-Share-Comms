//! Overlay window lifecycle, screen-bounds clamping, position persistence,
//! and non-closable enforcement.

use std::fs;
use std::io;
use std::path::{Path, PathBuf};
use std::sync::mpsc::{self, RecvTimeoutError};
use std::sync::Mutex;
use std::thread;
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use tauri::{
    AppHandle, Emitter, Manager, Monitor, PhysicalPosition, PhysicalSize, Position, Size,
    WebviewWindow, Window,
};

pub const MAIN_WINDOW_LABEL: &str = "main";
pub const OVERLAY_WINDOW_LABEL: &str = "overlay";
pub const OVERLAY_COMMAND_EVENT: &str = "overlay:command";
pub const OVERLAY_POSITION_FILE: &str = "overlay_position.json";

pub const DEFAULT_OVERLAY_WIDTH: u32 = 420;
pub const DEFAULT_OVERLAY_HEIGHT: u32 = 260;
pub const MIN_OVERLAY_WIDTH: u32 = 240;
pub const MIN_OVERLAY_HEIGHT: u32 = 160;
pub const OVERLAY_MARGIN_PX: i32 = 24;

pub const DEFAULT_OVERLAY_AREA_LOGICAL: f64 = 100_000.0;
pub const MIN_OVERLAY_AREA_LOGICAL: f64 = 36_000.0;
pub const MAX_OVERLAY_AREA_LOGICAL: f64 = 900_000.0;
pub const OVERLAY_CHROME_HEIGHT_LOGICAL: f64 = 34.0;
pub const MIN_OVERLAY_ASPECT_RATIO: f64 = 0.35;
pub const MAX_OVERLAY_ASPECT_RATIO: f64 = 3.0;
pub const MIN_STAGE_WIDTH_LOGICAL: f64 = 200.0;
pub const MIN_STAGE_HEIGHT_LOGICAL: f64 = 120.0;
pub const MAX_MONITOR_FRACTION: f64 = 0.78;

const PERSIST_DEBOUNCE_MS: u64 = 250;
const WINDOWS_MINIMIZED_COORD_THRESHOLD: i32 = -30_000;
const PROGRAMMATIC_RESIZE_GRACE_MS: u64 = 750;
const PROGRAMMATIC_RESIZE_TOLERANCE_PX: u32 = 6;

/// Persistent overlay window rectangle in physical screen coordinates.
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
pub struct OverlayPosition {
    pub x: i32,
    pub y: i32,
    pub width: u32,
    pub height: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target_area_logical: Option<f64>,
}

/// Physical bounds of an attached display used for pure screen-clamping math.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct MonitorBounds {
    pub x: i32,
    pub y: i32,
    pub width: u32,
    pub height: u32,
    pub is_primary: bool,
}

/// Commands emitted from the main window or Rust shell to the overlay webview.
/// Wire representation matches `OverlayCommandEvent` in `nativeBridge.ts`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum OverlayCommandEvent {
    Prepare {
        payload: serde_json::Value,
    },
    Start {
        payload: serde_json::Value,
        #[serde(rename = "clockOffsetMs")]
        clock_offset_ms: f64,
    },
    Stop,
    SetAudio {
        volume: f64,
        muted: bool,
    },
}

/// Managed Tauri state for cached overlay position, debounced disk persistence,
/// active entry race protection, and programmatic aspect resize tracking.
pub struct OverlayState {
    position_path: PathBuf,
    cached: Mutex<Option<OverlayPosition>>,
    debounce_tx: Mutex<mpsc::Sender<OverlayPosition>>,
    active_entry_id: Mutex<Option<String>>,
    last_programmatic_resize: Mutex<Option<(u32, u32, Instant)>>,
}

impl OverlayState {
    pub fn new(position_path: PathBuf, initial: Option<OverlayPosition>) -> Self {
        let (tx, rx) = mpsc::channel::<OverlayPosition>();
        let writer_path = position_path.clone();

        let _ = thread::Builder::new()
            .name("overlay-position-writer".to_string())
            .spawn(move || {
                let debounce = Duration::from_millis(PERSIST_DEBOUNCE_MS);
                while let Ok(mut latest) = rx.recv() {
                    loop {
                        match rx.recv_timeout(debounce) {
                            Ok(next) => latest = next,
                            Err(RecvTimeoutError::Timeout) => {
                                let _ = write_position_to_path(&writer_path, latest);
                                break;
                            }
                            Err(RecvTimeoutError::Disconnected) => {
                                let _ = write_position_to_path(&writer_path, latest);
                                return;
                            }
                        }
                    }
                }
            });

        Self {
            position_path,
            cached: Mutex::new(initial),
            debounce_tx: Mutex::new(tx),
            active_entry_id: Mutex::new(None),
            last_programmatic_resize: Mutex::new(None),
        }
    }

    fn cached_position(&self) -> Option<OverlayPosition> {
        if let Ok(guard) = self.cached.lock() {
            if let Some(pos) = *guard {
                return Some(pos);
            }
        }
        read_position_from_path(&self.position_path)
    }

    fn set_cached(&self, pos: OverlayPosition) {
        if let Ok(mut guard) = self.cached.lock() {
            *guard = Some(pos);
        }
    }

    fn schedule_persist(&self, pos: OverlayPosition) {
        if let Ok(tx) = self.debounce_tx.lock() {
            let _ = tx.send(pos);
        }
    }

    fn persist_now(&self, pos: OverlayPosition) -> io::Result<()> {
        self.set_cached(pos);
        write_position_to_path(&self.position_path, pos)
    }
}

fn clamp_dimension(desired: u32, min_dim: u32, max_dim: u32) -> u32 {
    if max_dim == 0 {
        return desired.max(min_dim);
    }
    if max_dim <= min_dim {
        max_dim
    } else {
        desired.clamp(min_dim, max_dim)
    }
}

fn sanitize_dimensions(width: u32, height: u32) -> (u32, u32) {
    let w = if width == 0 {
        DEFAULT_OVERLAY_WIDTH
    } else {
        width.max(MIN_OVERLAY_WIDTH)
    };
    let h = if height == 0 {
        DEFAULT_OVERLAY_HEIGHT
    } else {
        height.max(MIN_OVERLAY_HEIGHT)
    };
    (w, h)
}

fn overlap_area(pos: OverlayPosition, monitor: MonitorBounds) -> i64 {
    let left = i64::from(pos.x).max(i64::from(monitor.x));
    let top = i64::from(pos.y).max(i64::from(monitor.y));
    let right = (i64::from(pos.x) + i64::from(pos.width))
        .min(i64::from(monitor.x) + i64::from(monitor.width));
    let bottom = (i64::from(pos.y) + i64::from(pos.height))
        .min(i64::from(monitor.y) + i64::from(monitor.height));
    let w = (right - left).max(0);
    let h = (bottom - top).max(0);
    w * h
}

fn top_right_with_size(
    monitor: MonitorBounds,
    width: u32,
    height: u32,
    target_area_logical: Option<f64>,
) -> OverlayPosition {
    let width = clamp_dimension(width, MIN_OVERLAY_WIDTH, monitor.width);
    let height = clamp_dimension(height, MIN_OVERLAY_HEIGHT, monitor.height);

    let min_x = i64::from(monitor.x);
    let max_x = (i64::from(monitor.x) + i64::from(monitor.width) - i64::from(width)).max(min_x);
    let desired_x = i64::from(monitor.x) + i64::from(monitor.width)
        - i64::from(width)
        - i64::from(OVERLAY_MARGIN_PX);
    let x = desired_x.clamp(min_x, max_x) as i32;

    let min_y = i64::from(monitor.y);
    let max_y = (i64::from(monitor.y) + i64::from(monitor.height) - i64::from(height)).max(min_y);
    let desired_y = i64::from(monitor.y) + i64::from(OVERLAY_MARGIN_PX);
    let y = desired_y.clamp(min_y, max_y) as i32;

    OverlayPosition {
        x,
        y,
        width,
        height,
        target_area_logical,
    }
}

fn clamp_into_monitor(pos: OverlayPosition, monitor: MonitorBounds) -> OverlayPosition {
    let width = clamp_dimension(pos.width, MIN_OVERLAY_WIDTH, monitor.width);
    let height = clamp_dimension(pos.height, MIN_OVERLAY_HEIGHT, monitor.height);

    let min_x = i64::from(monitor.x);
    let max_x = (i64::from(monitor.x) + i64::from(monitor.width) - i64::from(width)).max(min_x);
    let min_y = i64::from(monitor.y);
    let max_y = (i64::from(monitor.y) + i64::from(monitor.height) - i64::from(height)).max(min_y);

    OverlayPosition {
        x: i64::from(pos.x).clamp(min_x, max_x) as i32,
        y: i64::from(pos.y).clamp(min_y, max_y) as i32,
        width,
        height,
        target_area_logical: pos.target_area_logical,
    }
}

fn pick_monitor_for_rect(pos: OverlayPosition, monitors: &[MonitorBounds]) -> MonitorBounds {
    monitors
        .iter()
        .copied()
        .map(|monitor| (monitor, overlap_area(pos, monitor)))
        .filter(|(_, area)| *area > 0)
        .max_by_key(|(monitor, area)| (*area, monitor.is_primary))
        .map(|(monitor, _)| monitor)
        .or_else(|| monitors.iter().copied().find(|m| m.is_primary))
        .or_else(|| monitors.first().copied())
        .unwrap_or(MonitorBounds {
            x: 0,
            y: 0,
            width: 1920,
            height: 1080,
            is_primary: true,
        })
}

/// Computes the default top-right overlay placement on the primary monitor
/// with a 24px inset margin.
pub fn default_overlay_position(primary: MonitorBounds) -> OverlayPosition {
    top_right_with_size(primary, DEFAULT_OVERLAY_WIDTH, DEFAULT_OVERLAY_HEIGHT, None)
}

/// Computes a new overlay rectangle preserving the user's logical media stage
/// area (`target_area_logical`, defaulting to `DEFAULT_OVERLAY_AREA_LOGICAL`)
/// for a given media `aspect_ratio`, while pinning the nearest monitor corner
/// anchor and clamping to `MAX_MONITOR_FRACTION` of the display work area.
pub fn compute_constant_area_overlay_rect(
    current: OverlayPosition,
    monitor: MonitorBounds,
    aspect_ratio: f64,
    scale_factor: f64,
) -> OverlayPosition {
    let scale = if scale_factor.is_finite() && scale_factor > 0.25 {
        scale_factor
    } else {
        1.0
    };

    let raw_area = current
        .target_area_logical
        .filter(|a| a.is_finite())
        .unwrap_or(DEFAULT_OVERLAY_AREA_LOGICAL);
    let area = raw_area.clamp(MIN_OVERLAY_AREA_LOGICAL, MAX_OVERLAY_AREA_LOGICAL);

    let r = if aspect_ratio.is_finite() && aspect_ratio > 0.0 {
        aspect_ratio
    } else {
        16.0 / 9.0
    }
    .clamp(MIN_OVERLAY_ASPECT_RATIO, MAX_OVERLAY_ASPECT_RATIO);

    let mut stage_w = (area * r).sqrt();
    let mut stage_h = (area / r).sqrt();

    if stage_w < MIN_STAGE_WIDTH_LOGICAL {
        stage_w = MIN_STAGE_WIDTH_LOGICAL;
        stage_h = (stage_w / r).max(MIN_STAGE_HEIGHT_LOGICAL);
    }
    if stage_h < MIN_STAGE_HEIGHT_LOGICAL {
        stage_h = MIN_STAGE_HEIGHT_LOGICAL;
        stage_w = (stage_h * r).max(MIN_STAGE_WIDTH_LOGICAL);
    }

    let chrome_phys = (OVERLAY_CHROME_HEIGHT_LOGICAL * scale).round();
    let mut stage_w_phys = stage_w * scale;
    let mut stage_h_phys = stage_h * scale;

    let max_w_phys =
        (f64::from(monitor.width) * MAX_MONITOR_FRACTION).max(f64::from(MIN_OVERLAY_WIDTH));
    let max_stage_h_phys = ((f64::from(monitor.height) * MAX_MONITOR_FRACTION) - chrome_phys)
        .max(f64::from(MIN_OVERLAY_HEIGHT));
    let downscale = (max_w_phys / stage_w_phys)
        .min(max_stage_h_phys / stage_h_phys)
        .min(1.0);
    stage_w_phys *= downscale;
    stage_h_phys *= downscale;

    let new_w = (stage_w_phys.round() as u32)
        .clamp(MIN_OVERLAY_WIDTH, monitor.width.max(MIN_OVERLAY_WIDTH));
    let new_h = ((stage_h_phys + chrome_phys).round() as u32)
        .clamp(MIN_OVERLAY_HEIGHT, monitor.height.max(MIN_OVERLAY_HEIGHT));

    let anchor_right = i64::from(current.x) * 2 + i64::from(current.width)
        >= i64::from(monitor.x) * 2 + i64::from(monitor.width);
    let anchor_bottom = i64::from(current.y) * 2 + i64::from(current.height)
        >= i64::from(monitor.y) * 2 + i64::from(monitor.height);

    let desired_x = if anchor_right {
        i64::from(current.x) + i64::from(current.width) - i64::from(new_w)
    } else {
        i64::from(current.x)
    };
    let desired_y = if anchor_bottom {
        i64::from(current.y) + i64::from(current.height) - i64::from(new_h)
    } else {
        i64::from(current.y)
    };

    let min_x = i64::from(monitor.x);
    let max_x = (i64::from(monitor.x) + i64::from(monitor.width) - i64::from(new_w)).max(min_x);
    let min_y = i64::from(monitor.y);
    let max_y = (i64::from(monitor.y) + i64::from(monitor.height) - i64::from(new_h)).max(min_y);

    let x = desired_x.clamp(min_x, max_x) as i32;
    let y = desired_y.clamp(min_y, max_y) as i32;

    OverlayPosition {
        x,
        y,
        width: new_w,
        height: new_h,
        target_area_logical: Some(area),
    }
}

/// Clamps an optional saved overlay rectangle onto currently attached monitors.
///
/// - When `saved` is `None`, places the overlay in the top-right corner of the primary monitor.
/// - When `saved` overlaps at least one attached monitor, clamps its size and coordinates
///   cleanly within the monitor with the largest overlap area.
/// - When `saved` falls completely outside all attached monitors (for example, an unplugged
///   secondary display or off-screen negative coordinates), resets placement to the top-right
///   corner of the primary monitor while preserving the clamped user dimensions.
pub fn clamp_overlay_to_monitors(
    saved: Option<OverlayPosition>,
    monitors: &[MonitorBounds],
) -> OverlayPosition {
    let primary = monitors
        .iter()
        .copied()
        .find(|m| m.is_primary)
        .or_else(|| monitors.first().copied());

    let Some(primary) = primary else {
        return match saved {
            Some(pos) => {
                let (width, height) = sanitize_dimensions(pos.width, pos.height);
                OverlayPosition {
                    x: pos.x,
                    y: pos.y,
                    width,
                    height,
                    target_area_logical: pos.target_area_logical,
                }
            }
            None => OverlayPosition {
                x: OVERLAY_MARGIN_PX,
                y: OVERLAY_MARGIN_PX,
                width: DEFAULT_OVERLAY_WIDTH,
                height: DEFAULT_OVERLAY_HEIGHT,
                target_area_logical: None,
            },
        };
    };

    let Some(raw) = saved else {
        return default_overlay_position(primary);
    };

    let (width, height) = sanitize_dimensions(raw.width, raw.height);
    let sanitized = OverlayPosition {
        x: raw.x,
        y: raw.y,
        width,
        height,
        target_area_logical: raw.target_area_logical,
    };

    let best_monitor = monitors
        .iter()
        .copied()
        .map(|monitor| (monitor, overlap_area(sanitized, monitor)))
        .filter(|(_, area)| *area > 0)
        .max_by_key(|(monitor, area)| (*area, monitor.is_primary));

    match best_monitor {
        Some((target, _)) => clamp_into_monitor(sanitized, target),
        None => top_right_with_size(
            primary,
            sanitized.width,
            sanitized.height,
            sanitized.target_area_logical,
        ),
    }
}

/// Filters out invalid OS sentinel window geometries (such as Windows' -32000 minimized coords
/// or zero-sized intermediate frames).
pub fn is_valid_window_geometry(x: i32, y: i32, width: u32, height: u32) -> bool {
    width > 0
        && height > 0
        && !(x <= WINDOWS_MINIMIZED_COORD_THRESHOLD && y <= WINDOWS_MINIMIZED_COORD_THRESHOLD)
}

pub fn read_position_from_path(path: &Path) -> Option<OverlayPosition> {
    let contents = fs::read_to_string(path).ok()?;
    serde_json::from_str::<OverlayPosition>(&contents).ok()
}

pub fn write_position_to_path(path: &Path, pos: OverlayPosition) -> io::Result<()> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)?;
    }
    let serialized = serde_json::to_string_pretty(&pos)
        .map_err(|err| io::Error::new(io::ErrorKind::InvalidData, err))?;

    let tmp_path = path.with_extension("json.tmp");
    if fs::write(&tmp_path, &serialized).is_ok() && fs::rename(&tmp_path, path).is_ok() {
        return Ok(());
    }
    let _ = fs::remove_file(&tmp_path);
    fs::write(path, serialized)
}

pub(crate) fn monitor_to_bounds(monitor: &Monitor, primary: Option<&Monitor>) -> MonitorBounds {
    let work_area = monitor.work_area();
    let (x, y, width, height) = if work_area.size.width > 0 && work_area.size.height > 0 {
        (
            work_area.position.x,
            work_area.position.y,
            work_area.size.width,
            work_area.size.height,
        )
    } else {
        (
            monitor.position().x,
            monitor.position().y,
            monitor.size().width,
            monitor.size().height,
        )
    };

    let is_primary = primary.is_some_and(|p| {
        p.position() == monitor.position() && p.size() == monitor.size()
    });

    MonitorBounds {
        x,
        y,
        width,
        height,
        is_primary,
    }
}

pub(crate) fn collect_monitors_from_webview(window: &WebviewWindow) -> Vec<MonitorBounds> {
    let primary = window.primary_monitor().ok().flatten();
    let available = window.available_monitors().unwrap_or_default();

    if available.is_empty() {
        return primary
            .as_ref()
            .map(|p| vec![monitor_to_bounds(p, Some(p))])
            .unwrap_or_default();
    }

    available
        .iter()
        .map(|monitor| monitor_to_bounds(monitor, primary.as_ref()))
        .collect()
}

/// Returns true when the current Linux desktop session is running under Wayland.
pub fn is_wayland_session() -> bool {
    is_wayland_from_env(
        std::env::var("XDG_SESSION_TYPE").ok().as_deref(),
        std::env::var("WAYLAND_DISPLAY").ok().as_deref(),
    )
}

pub fn is_wayland_from_env(xdg_session_type: Option<&str>, wayland_display: Option<&str>) -> bool {
    if let Some(session) = xdg_session_type {
        if session.eq_ignore_ascii_case("wayland") {
            return true;
        }
    }
    wayland_display.is_some_and(|display| !display.trim().is_empty())
}

/// Merges a window move/resize update safely across X11, Windows, and Wayland.
///
/// On Wayland compositors (such as KDE Plasma Wayland), `outer_position()` may
/// return `Err` or synthetic `(0, 0)` coordinates even when `outer_size()` is
/// accurate. In that case we still persist the resized dimensions while keeping
/// the previously known `(x, y)` coordinates instead of failing or clobbering them.
pub fn merge_overlay_geometry_update(
    previous: Option<OverlayPosition>,
    reported_pos: Option<(i32, i32)>,
    reported_size: (u32, u32),
    wayland: bool,
) -> Option<OverlayPosition> {
    let (width, height) = reported_size;
    if width == 0 || height == 0 {
        return None;
    }

    let (x, y) = match reported_pos {
        Some((rx, ry)) => {
            if !is_valid_window_geometry(rx, ry, width, height) {
                return None;
            }
            if wayland && rx == 0 && ry == 0 {
                previous.map_or((rx, ry), |prev| (prev.x, prev.y))
            } else {
                (rx, ry)
            }
        }
        None => {
            let prev = previous?;
            (prev.x, prev.y)
        }
    };

    Some(OverlayPosition {
        x,
        y,
        width,
        height,
        target_area_logical: previous.and_then(|prev| prev.target_area_logical),
    })
}

/// Disables media autoplay user-gesture blocking in Linux WebKitGTK WebViews
/// (Windows WebView2 is configured via `additionalBrowserArgs` in `tauri.conf.json`).
pub fn configure_webview_autoplay(window: &WebviewWindow) {
    #[cfg(target_os = "linux")]
    {
        use webkit2gtk::{SettingsExt, WebViewExt};

        let _ = window.with_webview(|webview| {
            let inner = webview.inner();
            if let Some(settings) = inner.settings() {
                settings.set_media_playback_requires_user_gesture(false);
                settings.set_enable_webaudio(true);
            }
        });
    }

    #[cfg(not(target_os = "linux"))]
    {
        let _ = window;
    }
}

/// Configures platform-specific window hints so mapping/showing the overlay
/// never steals keyboard focus from games, voice chats, or editors, while
/// still allowing the user to grab, drag, resize, or click the overlay at will.
pub(crate) fn configure_overlay_no_focus_steal(window: &WebviewWindow) {
    #[cfg(target_os = "linux")]
    {
        use gtk::prelude::GtkWindowExt;

        if let Ok(gtk_win) = window.gtk_window() {
            // Do not steal focus when the overlay maps onto the screen (KDE Wayland / X11),
            // while keeping `accept_focus = true` so dragging, resizing, and fallback click
            // buttons remain interactive when the user explicitly interacts with it.
            gtk_win.set_focus_on_map(false);
        }
    }

    #[cfg(not(target_os = "linux"))]
    {
        let _ = window;
    }
}

/// Applies overlay size and position best-effort so Wayland compositors (which
/// may reject or ignore `set_position`) never block displaying the overlay.
pub(crate) fn apply_position_best_effort(window: &WebviewWindow, pos: OverlayPosition) {
    if let Err(err) = window.set_size(Size::Physical(PhysicalSize::new(pos.width, pos.height))) {
        eprintln!("[overlay] Ignoring non-fatal set_size failure: {err}");
    }
    if let Err(err) = window.set_position(Position::Physical(PhysicalPosition::new(pos.x, pos.y))) {
        eprintln!("[overlay] Ignoring non-fatal set_position failure (expected on Wayland): {err}");
    }
}

/// Shows the overlay window without activating/stealing focus from the currently
/// active desktop application, keeping it always-on-top and user-draggable.
pub(crate) fn show_overlay_without_focus(window: &WebviewWindow) -> Result<(), String> {
    configure_overlay_no_focus_steal(window);

    #[cfg(target_os = "windows")]
    {
        use windows_sys::Win32::Foundation::HWND;
        use windows_sys::Win32::UI::WindowsAndMessaging::{
            SetWindowPos, ShowWindow, HWND_TOPMOST, SWP_NOACTIVATE, SWP_NOMOVE, SWP_NOSIZE,
            SWP_SHOWWINDOW, SW_SHOWNOACTIVATE,
        };

        if let Ok(raw_hwnd) = window.hwnd() {
            let hwnd = raw_hwnd.0 as HWND;
            // SAFETY: `hwnd` is a valid top-level window handle owned by this Tauri window.
            // `SW_SHOWNOACTIVATE` + `SWP_NOACTIVATE` reveal the topmost overlay without
            // stealing focus from active games/editors while preserving normal drag/resize.
            unsafe {
                ShowWindow(hwnd, SW_SHOWNOACTIVATE);
                SetWindowPos(
                    hwnd,
                    HWND_TOPMOST,
                    0,
                    0,
                    0,
                    0,
                    SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE | SWP_SHOWWINDOW,
                );
            }
            return Ok(());
        }
    }

    // Never call `set_focus()` on the overlay window.
    window
        .show()
        .map_err(|err| format!("Failed to show overlay window: {err}"))
}

/// Hides a window cleanly across platforms, forcing Win32 `SW_HIDE` on Windows
/// because `show_overlay_without_focus` displays the window via Win32 without
/// flipping tao's internal `WindowFlags::VISIBLE` state.
pub(crate) fn hide_window_platform(window: &WebviewWindow) -> Result<(), String> {
    #[cfg(target_os = "windows")]
    {
        use windows_sys::Win32::Foundation::HWND;
        use windows_sys::Win32::UI::WindowsAndMessaging::{ShowWindow, SW_HIDE};

        if let Ok(raw_hwnd) = window.hwnd() {
            let hwnd = raw_hwnd.0 as HWND;
            // SAFETY: `hwnd` is a valid top-level window handle owned by this Tauri window.
            unsafe {
                ShowWindow(hwnd, SW_HIDE);
            }
            let _ = window.hide();
            return Ok(());
        }
    }

    window
        .hide()
        .map_err(|err| format!("Failed to hide overlay window: {err}"))
}

/// Checks real native window visibility across platforms (`IsWindowVisible` on Windows
/// since Win32 `SW_SHOWNOACTIVATE` does not update tao's cached `VISIBLE` flag).
pub(crate) fn is_window_visible_platform(window: &Window) -> bool {
    #[cfg(target_os = "windows")]
    {
        use windows_sys::Win32::Foundation::HWND;
        use windows_sys::Win32::UI::WindowsAndMessaging::IsWindowVisible;

        if let Ok(raw_hwnd) = window.hwnd() {
            let hwnd = raw_hwnd.0 as HWND;
            // SAFETY: `hwnd` is a valid top-level window handle owned by this Tauri window.
            return unsafe { IsWindowVisible(hwnd) != 0 };
        }
    }

    window.is_visible().unwrap_or(false)
}

/// Creates `OverlayState` early (before windows are created) using the resolved
/// per-user config directory so early IPC or window events never race `init_overlay`.
pub fn create_initial_overlay_state() -> Option<OverlayState> {
    let config_dir = crate::quick_send::resolve_app_config_dir()?;
    let position_path = config_dir.join(OVERLAY_POSITION_FILE);
    let initial = read_position_from_path(&position_path);
    Some(OverlayState::new(position_path, initial))
}

/// Initializes managed overlay state, loads persisted coordinates, configures
/// WebView autoplay policies, and applies non-focus-stealing overlay hints.
pub fn init_overlay(app: &AppHandle) -> tauri::Result<()> {
    let initial = if let Some(state) = app.try_state::<OverlayState>() {
        state.cached_position()
    } else {
        let config_dir = app.path().app_config_dir()?;
        let position_path = config_dir.join(OVERLAY_POSITION_FILE);
        let initial = read_position_from_path(&position_path);
        app.manage(OverlayState::new(position_path, initial));
        initial
    };

    if let Some(main_window) = app.get_webview_window(MAIN_WINDOW_LABEL) {
        configure_webview_autoplay(&main_window);
    }

    if let Some(overlay_window) = app.get_webview_window(OVERLAY_WINDOW_LABEL) {
        configure_webview_autoplay(&overlay_window);
        configure_overlay_no_focus_steal(&overlay_window);
        let _ = overlay_window.set_always_on_top(true);
        let _ = overlay_window.set_skip_taskbar(true);
        let monitors = collect_monitors_from_webview(&overlay_window);
        let mut clamped = clamp_overlay_to_monitors(initial, &monitors);
        if initial.is_none() {
            let ui_scale = crate::ui_scale::current_scale(app);
            clamped = crate::ui_scale::rescale_overlay_for_ui_scale(
                clamped,
                1.0,
                ui_scale,
                &monitors,
            );
        }
        apply_position_best_effort(&overlay_window, clamped);
        if let Some(state) = app.try_state::<OverlayState>() {
            state.set_cached(clamped);
        }
    }

    Ok(())
}

/// Rescales the persisted media overlay rectangle when the global UI scale
/// changes. Called by the UI scale module after updating the scale state.
pub(crate) fn apply_ui_scale_transition(app: &AppHandle, old_scale: f64, new_scale: f64) {
    let Some(overlay_window) = app.get_webview_window(OVERLAY_WINDOW_LABEL) else {
        return;
    };
    let Some(state) = app.try_state::<OverlayState>() else {
        return;
    };
    let monitors = collect_monitors_from_webview(&overlay_window);
    let current = clamp_overlay_to_monitors(state.cached_position(), &monitors);
    let next = crate::ui_scale::rescale_overlay_for_ui_scale(
        current,
        old_scale,
        new_scale,
        &monitors,
    );
    apply_position_best_effort(&overlay_window, next);
    state.set_cached(next);
    let _ = state.persist_now(next);
}

/// Handles `WindowEvent::Moved` and `WindowEvent::Resized` for the overlay window,
/// scheduling debounced persistence whenever the visible overlay changes geometry.
pub fn handle_overlay_window_moved_or_resized(window: &Window) {
    if !is_window_visible_platform(window) {
        return;
    }

    let Ok(size) = window.outer_size() else {
        return;
    };
    let reported_pos = window.outer_position().ok().map(|p| (p.x, p.y));

    let Some(state) = window.app_handle().try_state::<OverlayState>() else {
        return;
    };
    let previous = state.cached_position();

    let Some(mut next) = merge_overlay_geometry_update(
        previous,
        reported_pos,
        (size.width, size.height),
        is_wayland_session(),
    ) else {
        return;
    };

    let size_changed = previous.map_or(true, |prev| {
        prev.width != next.width || prev.height != next.height
    });

    if size_changed {
        let is_recent_programmatic = {
            let mut guard = state
                .last_programmatic_resize
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            if let Some((pw, ph, at)) = *guard {
                if at.elapsed() <= Duration::from_millis(PROGRAMMATIC_RESIZE_GRACE_MS)
                    && pw.abs_diff(next.width) <= PROGRAMMATIC_RESIZE_TOLERANCE_PX
                    && ph.abs_diff(next.height) <= PROGRAMMATIC_RESIZE_TOLERANCE_PX
                {
                    true
                } else {
                    if at.elapsed() > Duration::from_millis(PROGRAMMATIC_RESIZE_GRACE_MS) {
                        *guard = None;
                    }
                    false
                }
            } else {
                false
            }
        };

        if is_recent_programmatic {
            next.target_area_logical = previous.and_then(|p| p.target_area_logical);
        } else {
            let raw_scale = window.scale_factor().unwrap_or(1.0)
                * crate::ui_scale::current_scale(&window.app_handle());
            let scale = if raw_scale.is_finite() && raw_scale > 0.25 {
                raw_scale
            } else {
                1.0
            };
            let chrome_phys = (OVERLAY_CHROME_HEIGHT_LOGICAL * scale).round();
            let stage_w_logical = f64::from(next.width) / scale;
            let stage_h_logical = (f64::from(next.height) - chrome_phys)
                .max(MIN_STAGE_HEIGHT_LOGICAL * scale)
                / scale;
            let new_area = (stage_w_logical * stage_h_logical)
                .clamp(MIN_OVERLAY_AREA_LOGICAL, MAX_OVERLAY_AREA_LOGICAL);
            next.target_area_logical = Some(new_area);
        }
    } else {
        next.target_area_logical = previous.and_then(|p| p.target_area_logical);
    }

    if previous == Some(next) {
        return;
    }

    state.set_cached(next);
    state.schedule_persist(next);
}

/// Returns the persisted overlay position (clamped to currently attached monitors),
/// or `None` if no position has been saved yet.
pub fn get_overlay_position(app: &AppHandle) -> Option<OverlayPosition> {
    let state = app.try_state::<OverlayState>()?;
    let saved = state.cached_position()?;

    if let Some(overlay_window) = app.get_webview_window(OVERLAY_WINDOW_LABEL) {
        let monitors = collect_monitors_from_webview(&overlay_window);
        if !monitors.is_empty() {
            return Some(clamp_overlay_to_monitors(Some(saved), &monitors));
        }
    }

    Some(saved)
}

/// Clamps, applies, and persists an explicit overlay position.
pub fn save_overlay_position(
    app: &AppHandle,
    pos: OverlayPosition,
) -> Result<OverlayPosition, String> {
    let Some(state) = app.try_state::<OverlayState>() else {
        return Err("Overlay state is not initialized yet".to_string());
    };
    let mut clamped = if let Some(overlay_window) = app.get_webview_window(OVERLAY_WINDOW_LABEL) {
        let monitors = collect_monitors_from_webview(&overlay_window);
        let clamped = clamp_overlay_to_monitors(Some(pos), &monitors);
        apply_position_best_effort(&overlay_window, clamped);
        clamped
    } else {
        clamp_overlay_to_monitors(Some(pos), &[])
    };

    if clamped.target_area_logical.is_none() {
        if let Some(prev) = state.cached_position() {
            if prev.width == clamped.width && prev.height == clamped.height {
                clamped.target_area_logical = prev.target_area_logical;
            }
        }
    }

    state
        .persist_now(clamped)
        .map_err(|err| format!("Failed to persist overlay position: {err}"))?;

    Ok(clamped)
}

/// Resizes the overlay window to match the given media aspect ratio while
/// maintaining constant logical stage area and preserving the nearest monitor corner anchor.
pub fn resize_overlay_for_aspect(
    app: &AppHandle,
    media_width: u32,
    media_height: u32,
) -> Result<(), String> {
    if media_width == 0 || media_height == 0 {
        return Err("Media dimensions must be greater than zero".to_string());
    }

    let overlay_window = app
        .get_webview_window(OVERLAY_WINDOW_LABEL)
        .ok_or_else(|| "Overlay window is not available".to_string())?;

    let Some(state) = app.try_state::<OverlayState>() else {
        return Err("Overlay state is not initialized yet".to_string());
    };
    let monitors = collect_monitors_from_webview(&overlay_window);

    let current = if let Some(cached) = state.cached_position() {
        clamp_overlay_to_monitors(Some(cached), &monitors)
    } else if let (Ok(pos), Ok(size)) = (overlay_window.outer_position(), overlay_window.outer_size()) {
        if is_valid_window_geometry(pos.x, pos.y, size.width, size.height) {
            clamp_overlay_to_monitors(
                Some(OverlayPosition {
                    x: pos.x,
                    y: pos.y,
                    width: size.width,
                    height: size.height,
                    target_area_logical: None,
                }),
                &monitors,
            )
        } else {
            clamp_overlay_to_monitors(None, &monitors)
        }
    } else {
        clamp_overlay_to_monitors(None, &monitors)
    };

    let monitor = pick_monitor_for_rect(current, &monitors);
    let scale_factor = overlay_window.scale_factor().unwrap_or(1.0)
        * crate::ui_scale::current_scale(app);
    let aspect_ratio = f64::from(media_width) / f64::from(media_height);

    let next = compute_constant_area_overlay_rect(current, monitor, aspect_ratio, scale_factor);

    if let Ok(mut guard) = state.last_programmatic_resize.lock() {
        *guard = Some((next.width, next.height, Instant::now()));
    }

    apply_position_best_effort(&overlay_window, next);
    state.set_cached(next);
    state.schedule_persist(next);

    Ok(())
}

/// Positions the overlay using clamped saved/default top-right coordinates (best-effort
/// on Wayland), shows it without stealing focus, and emits `overlay:command` `{ type: "prepare", payload }`.
pub fn show_overlay(app: &AppHandle, payload: serde_json::Value) -> Result<(), String> {
    let overlay_window = app
        .get_webview_window(OVERLAY_WINDOW_LABEL)
        .ok_or_else(|| "Overlay window is not available".to_string())?;

    let Some(state) = app.try_state::<OverlayState>() else {
        return Err("Overlay state is not initialized yet".to_string());
    };
    let entry_id = payload
        .get("queueEntryId")
        .and_then(|v| v.as_str())
        .map(ToString::to_string);
    if let Ok(mut guard) = state.active_entry_id.lock() {
        *guard = entry_id;
    }

    let saved = state.cached_position();
    let monitors = collect_monitors_from_webview(&overlay_window);
    let clamped = clamp_overlay_to_monitors(saved, &monitors);

    // Best-effort placement: never abort showing the overlay if Wayland rejects set_position.
    apply_position_best_effort(&overlay_window, clamped);
    let _ = overlay_window.set_always_on_top(true);
    let _ = overlay_window.set_skip_taskbar(true);

    if saved != Some(clamped) {
        state.set_cached(clamped);
        state.schedule_persist(clamped);
    }

    show_overlay_without_focus(&overlay_window)?;

    let prepare_event = OverlayCommandEvent::Prepare { payload };
    app.emit_to(OVERLAY_WINDOW_LABEL, OVERLAY_COMMAND_EVENT, &prepare_event)
        .map_err(|err| format!("Failed to emit overlay prepare command: {err}"))?;

    Ok(())
}

/// Emits `overlay:command` `{ type: "stop" }` to the overlay window and hides it,
/// unless `expected_entry_id` identifies an older clip that has already been superseded.
pub fn hide_overlay(app: &AppHandle, expected_entry_id: Option<String>) -> Result<(), String> {
    let Some(state) = app.try_state::<OverlayState>() else {
        return Ok(());
    };
    {
        let mut guard = state
            .active_entry_id
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        if let (Some(expected), Some(current)) = (expected_entry_id.as_deref(), guard.as_deref()) {
            if current != expected {
                return Ok(());
            }
        }
        *guard = None;
    }

    let _ = app.emit_to(
        OVERLAY_WINDOW_LABEL,
        OVERLAY_COMMAND_EVENT,
        &OverlayCommandEvent::Stop,
    );

    if let Some(overlay_window) = app.get_webview_window(OVERLAY_WINDOW_LABEL) {
        hide_window_platform(&overlay_window)?;
    }

    Ok(())
}

/// Emits an `OverlayCommandEvent` specifically to the `overlay` window.
pub fn send_overlay_command(
    app: &AppHandle,
    command: OverlayCommandEvent,
) -> Result<(), String> {
    app.emit_to(OVERLAY_WINDOW_LABEL, OVERLAY_COMMAND_EVENT, &command)
        .map_err(|err| format!("Failed to emit overlay command: {err}"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn primary_1080p() -> MonitorBounds {
        MonitorBounds {
            x: 0,
            y: 0,
            width: 1920,
            height: 1080,
            is_primary: true,
        }
    }

    #[test]
    fn default_position_places_overlay_in_top_right_with_margin() {
        let pos = default_overlay_position(primary_1080p());
        assert_eq!(
            pos,
            OverlayPosition {
                x: 1920 - DEFAULT_OVERLAY_WIDTH as i32 - OVERLAY_MARGIN_PX,
                y: OVERLAY_MARGIN_PX,
                width: DEFAULT_OVERLAY_WIDTH,
                height: DEFAULT_OVERLAY_HEIGHT,
                target_area_logical: None,
            }
        );
    }

    #[test]
    fn default_position_respects_non_zero_work_area_origin() {
        let monitor = MonitorBounds {
            x: 64,
            y: 40,
            width: 1856,
            height: 1040,
            is_primary: true,
        };
        let pos = clamp_overlay_to_monitors(None, &[monitor]);
        assert_eq!(
            pos,
            OverlayPosition {
                x: 64 + 1856 - DEFAULT_OVERLAY_WIDTH as i32 - OVERLAY_MARGIN_PX,
                y: 40 + OVERLAY_MARGIN_PX,
                width: DEFAULT_OVERLAY_WIDTH,
                height: DEFAULT_OVERLAY_HEIGHT,
                target_area_logical: None,
            }
        );
    }

    #[test]
    fn resets_to_primary_top_right_when_secondary_monitor_unplugged() {
        let saved_on_unplugged_right = OverlayPosition {
            x: 2450,
            y: 120,
            width: 500,
            height: 300,
            target_area_logical: Some(133_000.0),
        };
        let clamped = clamp_overlay_to_monitors(Some(saved_on_unplugged_right), &[primary_1080p()]);
        assert_eq!(
            clamped,
            OverlayPosition {
                x: 1920 - 500 - OVERLAY_MARGIN_PX,
                y: OVERLAY_MARGIN_PX,
                width: 500,
                height: 300,
                target_area_logical: Some(133_000.0),
            }
        );
    }

    #[test]
    fn resets_completely_negative_offscreen_coords_to_primary_top_right() {
        let offscreen = OverlayPosition {
            x: -1200,
            y: -900,
            width: 420,
            height: 260,
            target_area_logical: None,
        };
        let clamped = clamp_overlay_to_monitors(Some(offscreen), &[primary_1080p()]);
        assert_eq!(clamped, default_overlay_position(primary_1080p()));
    }

    #[test]
    fn clamps_partially_offscreen_negative_and_bottom_right_coords() {
        let partially_top_left = OverlayPosition {
            x: -100,
            y: -50,
            width: 420,
            height: 260,
            target_area_logical: None,
        };
        assert_eq!(
            clamp_overlay_to_monitors(Some(partially_top_left), &[primary_1080p()]),
            OverlayPosition {
                x: 0,
                y: 0,
                width: 420,
                height: 260,
                target_area_logical: None,
            }
        );

        let partially_bottom_right = OverlayPosition {
            x: 1750,
            y: 950,
            width: 420,
            height: 260,
            target_area_logical: None,
        };
        assert_eq!(
            clamp_overlay_to_monitors(Some(partially_bottom_right), &[primary_1080p()]),
            OverlayPosition {
                x: 1920 - 420,
                y: 1080 - 260,
                width: 420,
                height: 260,
                target_area_logical: None,
            }
        );
    }

    #[test]
    fn clamps_oversized_window_to_monitor_dimensions() {
        let oversized = OverlayPosition {
            x: 100,
            y: 100,
            width: 3000,
            height: 2000,
            target_area_logical: None,
        };
        assert_eq!(
            clamp_overlay_to_monitors(Some(oversized), &[primary_1080p()]),
            OverlayPosition {
                x: 0,
                y: 0,
                width: 1920,
                height: 1080,
                target_area_logical: None,
            }
        );
    }

    #[test]
    fn preserves_valid_position_on_attached_secondary_monitor() {
        let left_secondary = MonitorBounds {
            x: -1920,
            y: 0,
            width: 1920,
            height: 1080,
            is_primary: false,
        };
        let saved = OverlayPosition {
            x: -600,
            y: 180,
            width: 480,
            height: 280,
            target_area_logical: None,
        };
        let clamped = clamp_overlay_to_monitors(Some(saved), &[left_secondary, primary_1080p()]);
        assert_eq!(clamped, saved);
    }

    #[test]
    fn sanitizes_zero_or_undersized_dimensions() {
        let tiny = OverlayPosition {
            x: 200,
            y: 200,
            width: 0,
            height: 50,
            target_area_logical: None,
        };
        let clamped = clamp_overlay_to_monitors(Some(tiny), &[primary_1080p()]);
        assert_eq!(
            clamped,
            OverlayPosition {
                x: 200,
                y: 200,
                width: DEFAULT_OVERLAY_WIDTH,
                height: MIN_OVERLAY_HEIGHT,
                target_area_logical: None,
            }
        );
    }

    #[test]
    fn handles_empty_monitor_list_gracefully() {
        assert_eq!(
            clamp_overlay_to_monitors(None, &[]),
            OverlayPosition {
                x: OVERLAY_MARGIN_PX,
                y: OVERLAY_MARGIN_PX,
                width: DEFAULT_OVERLAY_WIDTH,
                height: DEFAULT_OVERLAY_HEIGHT,
                target_area_logical: None,
            }
        );
    }

    #[test]
    fn rejects_windows_minimized_sentinel_geometry() {
        assert!(!is_valid_window_geometry(-32000, -32000, 420, 260));
        assert!(!is_valid_window_geometry(100, 100, 0, 260));
        assert!(is_valid_window_geometry(-600, 180, 420, 260));
    }

    #[test]
    fn overlay_position_json_and_disk_roundtrip() {
        let pos = OverlayPosition {
            x: 1476,
            y: 24,
            width: 420,
            height: 260,
            target_area_logical: Some(100_000.0),
        };
        let json = serde_json::to_string(&pos).expect("serialize OverlayPosition");
        let parsed: OverlayPosition =
            serde_json::from_str(&json).expect("deserialize OverlayPosition");
        assert_eq!(parsed, pos);

        let nonce = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("clock")
            .as_nanos();
        let temp_dir = std::env::temp_dir().join(format!("msc_overlay_test_{nonce}"));
        let file_path = temp_dir.join(OVERLAY_POSITION_FILE);

        write_position_to_path(&file_path, pos).expect("write overlay position");
        assert_eq!(read_position_from_path(&file_path), Some(pos));

        let _ = fs::remove_dir_all(&temp_dir);
    }

    #[test]
    fn deserializes_legacy_overlay_position_without_target_area_logical() {
        let legacy_json = r#"{"x":1476,"y":24,"width":420,"height":260}"#;
        let parsed: OverlayPosition =
            serde_json::from_str(legacy_json).expect("deserialize legacy OverlayPosition");
        assert_eq!(
            parsed,
            OverlayPosition {
                x: 1476,
                y: 24,
                width: 420,
                height: 260,
                target_area_logical: None,
            }
        );

        let reserialized = serde_json::to_string(&parsed).expect("reserialize legacy position");
        assert!(!reserialized.contains("target_area_logical"));
    }

    #[test]
    fn constant_area_overlay_rect_keeps_equal_stage_area_across_aspects() {
        let monitor = primary_1080p();
        let current = default_overlay_position(monitor);

        for (ratio, label) in [
            (16.0 / 9.0, "16:9"),
            (9.0 / 16.0, "9:16"),
            (1.0, "1:1"),
        ] {
            let rect = compute_constant_area_overlay_rect(current, monitor, ratio, 1.0);
            let stage_h = f64::from(rect.height) - OVERLAY_CHROME_HEIGHT_LOGICAL;
            let stage_area = f64::from(rect.width) * stage_h;
            let rel_err = (stage_area - DEFAULT_OVERLAY_AREA_LOGICAL).abs()
                / DEFAULT_OVERLAY_AREA_LOGICAL;
            assert!(
                rel_err <= 0.02,
                "{label} stage area {stage_area} drifted by {rel_err:.4} (rect: {rect:?})"
            );
            assert_eq!(rect.target_area_logical, Some(DEFAULT_OVERLAY_AREA_LOGICAL));
        }

        // Also verify HiDPI (1.5x) maintains logical area accurately.
        let hidpi_monitor = MonitorBounds {
            x: 0,
            y: 0,
            width: 3840,
            height: 2160,
            is_primary: true,
        };
        let hidpi_rect =
            compute_constant_area_overlay_rect(current, hidpi_monitor, 9.0 / 16.0, 1.5);
        let logical_w = f64::from(hidpi_rect.width) / 1.5;
        let logical_stage_h =
            (f64::from(hidpi_rect.height) - (OVERLAY_CHROME_HEIGHT_LOGICAL * 1.5).round()) / 1.5;
        let logical_area = logical_w * logical_stage_h;
        let hidpi_err = (logical_area - DEFAULT_OVERLAY_AREA_LOGICAL).abs()
            / DEFAULT_OVERLAY_AREA_LOGICAL;
        assert!(hidpi_err <= 0.02, "HiDPI logical area {logical_area} drifted");
    }

    #[test]
    fn constant_area_overlay_rect_pins_top_right_corner_anchor() {
        let monitor = primary_1080p();
        let initial = default_overlay_position(monitor);
        let initial_right_edge = initial.x + initial.width as i32;

        let landscape = compute_constant_area_overlay_rect(initial, monitor, 16.0 / 9.0, 1.0);
        assert_eq!(landscape.x + landscape.width as i32, initial_right_edge);
        assert_eq!(landscape.y, initial.y);

        let portrait = compute_constant_area_overlay_rect(landscape, monitor, 9.0 / 16.0, 1.0);
        assert_eq!(portrait.x + portrait.width as i32, initial_right_edge);
        assert_eq!(portrait.y, initial.y);

        // Bottom-left anchor preservation check
        let bottom_left = OverlayPosition {
            x: 24,
            y: 1080 - 24 - 260,
            width: 420,
            height: 260,
            target_area_logical: Some(120_000.0),
        };
        let bottom_left_bottom_edge = bottom_left.y + bottom_left.height as i32;
        let resized_bl =
            compute_constant_area_overlay_rect(bottom_left, monitor, 9.0 / 16.0, 1.0);
        assert_eq!(resized_bl.x, 24);
        assert_eq!(
            resized_bl.y + resized_bl.height as i32,
            bottom_left_bottom_edge
        );
    }

    #[test]
    fn constant_area_overlay_rect_clamps_small_monitors_and_extreme_ratios() {
        let small_monitor = MonitorBounds {
            x: 0,
            y: 0,
            width: 640,
            height: 480,
            is_primary: true,
        };
        let large_pref = OverlayPosition {
            x: 100,
            y: 40,
            width: 500,
            height: 400,
            target_area_logical: Some(900_000.0),
        };

        let clamped_wide = compute_constant_area_overlay_rect(large_pref, small_monitor, 12.0, 1.0);
        assert!(clamped_wide.width <= (640.0 * MAX_MONITOR_FRACTION).round() as u32 + 1);
        assert!(clamped_wide.height <= (480.0 * MAX_MONITOR_FRACTION).round() as u32 + 1);
        assert!(clamped_wide.x >= small_monitor.x);
        assert!(clamped_wide.y >= small_monitor.y);
        assert!(clamped_wide.x + clamped_wide.width as i32 <= small_monitor.width as i32);
        assert!(clamped_wide.y + clamped_wide.height as i32 <= small_monitor.height as i32);

        let clamped_tall = compute_constant_area_overlay_rect(large_pref, small_monitor, 0.05, 1.0);
        assert!(clamped_tall.width >= MIN_OVERLAY_WIDTH);
        assert!(clamped_tall.height >= MIN_OVERLAY_HEIGHT);
        assert!(clamped_tall.width <= small_monitor.width);
        assert!(clamped_tall.height <= small_monitor.height);

        // Non-finite aspect ratios fall back cleanly to 16:9 without NaN panic
        let nan_aspect = compute_constant_area_overlay_rect(large_pref, primary_1080p(), f64::NAN, 1.0);
        assert!(nan_aspect.width >= MIN_OVERLAY_WIDTH);
        assert!(nan_aspect.height >= MIN_OVERLAY_HEIGHT);
    }

    #[test]
    fn overlay_command_event_serde_matches_ts_contract() {
        let payload = serde_json::json!({
            "roomId": "11111111-1111-4111-8111-111111111111",
            "clipId": "22222222-2222-4222-8222-222222222222",
            "mediaType": "video"
        });

        let prepare = OverlayCommandEvent::Prepare {
            payload: payload.clone(),
        };
        let prepare_val = serde_json::to_value(&prepare).expect("serialize prepare");
        assert_eq!(prepare_val["type"], "prepare");
        assert_eq!(prepare_val["payload"], payload);
        assert_eq!(
            serde_json::from_value::<OverlayCommandEvent>(prepare_val).expect("roundtrip prepare"),
            prepare
        );

        let start = OverlayCommandEvent::Start {
            payload: payload.clone(),
            clock_offset_ms: -42.5,
        };
        let start_val = serde_json::to_value(&start).expect("serialize start");
        assert_eq!(start_val["type"], "start");
        assert_eq!(start_val["clockOffsetMs"], -42.5);
        assert_eq!(
            serde_json::from_value::<OverlayCommandEvent>(start_val).expect("roundtrip start"),
            start
        );

        let stop = OverlayCommandEvent::Stop;
        let stop_val = serde_json::to_value(&stop).expect("serialize stop");
        assert_eq!(stop_val, serde_json::json!({ "type": "stop" }));
        assert_eq!(
            serde_json::from_value::<OverlayCommandEvent>(stop_val).expect("roundtrip stop"),
            stop
        );

        let set_audio = OverlayCommandEvent::SetAudio {
            volume: 0.75,
            muted: true,
        };
        let audio_val = serde_json::to_value(&set_audio).expect("serialize set_audio");
        assert_eq!(
            audio_val,
            serde_json::json!({ "type": "set_audio", "volume": 0.75, "muted": true })
        );
        assert_eq!(
            serde_json::from_value::<OverlayCommandEvent>(audio_val).expect("roundtrip set_audio"),
            set_audio
        );
    }

    #[test]
    fn detects_wayland_session_from_env() {
        assert!(is_wayland_from_env(Some("wayland"), None));
        assert!(is_wayland_from_env(Some("Wayland"), None));
        assert!(is_wayland_from_env(Some("x11"), Some("wayland-0")));
        assert!(!is_wayland_from_env(Some("x11"), None));
        assert!(!is_wayland_from_env(None, Some("   ")));
    }

    #[test]
    fn wayland_geometry_update_preserves_coords_when_outer_position_unavailable_or_zero() {
        let prev = OverlayPosition {
            x: 1476,
            y: 24,
            width: 420,
            height: 260,
            target_area_logical: Some(100_000.0),
        };

        // Wayland returns Err for outer_position, but outer_size succeeds after resize
        assert_eq!(
            merge_overlay_geometry_update(Some(prev), None, (560, 340), true),
            Some(OverlayPosition {
                x: 1476,
                y: 24,
                width: 560,
                height: 340,
                target_area_logical: Some(100_000.0),
            })
        );

        // Wayland reports synthetic (0, 0) on resize — keep saved (x, y)
        assert_eq!(
            merge_overlay_geometry_update(Some(prev), Some((0, 0)), (500, 300), true),
            Some(OverlayPosition {
                x: 1476,
                y: 24,
                width: 500,
                height: 300,
                target_area_logical: Some(100_000.0),
            })
        );

        // Non-Wayland (X11/Windows) legitimately moving to (0, 0) updates coordinates
        assert_eq!(
            merge_overlay_geometry_update(Some(prev), Some((0, 0)), (500, 300), false),
            Some(OverlayPosition {
                x: 0,
                y: 0,
                width: 500,
                height: 300,
                target_area_logical: Some(100_000.0),
            })
        );

        // Zero-sized resize frame is ignored cleanly without panic
        assert_eq!(merge_overlay_geometry_update(Some(prev), None, (0, 300), true), None);
    }
}
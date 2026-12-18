//! Persistent global UI scale for the main window and all desktop overlays.

use std::fs;
use std::io;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, LogicalSize, Manager, Size};

use crate::chat_overlay;
use crate::overlay::{self, MAIN_WINDOW_LABEL, OVERLAY_WINDOW_LABEL};
use crate::quick_send::resolve_app_config_dir;
use crate::toast_overlay;

pub const UI_SCALE_FILE: &str = "ui_scale.json";
pub const DEFAULT_UI_SCALE: f64 = 1.0;
pub const MIN_UI_SCALE: f64 = 0.6;
pub const MAX_UI_SCALE: f64 = 1.2;

pub const MAIN_WINDOW_WIDTH_LOGICAL: f64 = 500.0;
pub const MAIN_WINDOW_HEIGHT_LOGICAL: f64 = 960.0;
pub const MAIN_WINDOW_MIN_WIDTH_LOGICAL: f64 = 460.0;
pub const MAIN_WINDOW_MIN_HEIGHT_LOGICAL: f64 = 780.0;

#[derive(Debug, Clone, Serialize, Deserialize)]
struct UiScaleFile {
    scale: f64,
}

pub struct UiScaleState {
    scale: Mutex<f64>,
    path: Option<PathBuf>,
}

impl UiScaleState {
    fn new(scale: f64, path: Option<PathBuf>) -> Self {
        Self {
            scale: Mutex::new(clamp_ui_scale(scale)),
            path,
        }
    }

    pub fn get(&self) -> f64 {
        *self.scale.lock().unwrap_or_else(|e| e.into_inner())
    }

    fn set(&self, scale: f64) {
        *self.scale.lock().unwrap_or_else(|e| e.into_inner()) = clamp_ui_scale(scale);
    }

    fn persist(&self, scale: f64) -> io::Result<()> {
        if let Some(path) = &self.path {
            write_scale_to_path(path, scale)
        } else {
            Ok(())
        }
    }
}

pub fn clamp_ui_scale(scale: f64) -> f64 {
    if !scale.is_finite() {
        return DEFAULT_UI_SCALE;
    }
    scale.clamp(MIN_UI_SCALE, MAX_UI_SCALE)
}

fn sanitize_scale_for_math(scale: f64) -> f64 {
    if scale.is_finite() && scale > 0.25 {
        scale
    } else {
        DEFAULT_UI_SCALE
    }
}

fn read_scale_from_path(path: &Path) -> Option<f64> {
    let contents = fs::read_to_string(path).ok()?;
    let parsed = serde_json::from_str::<UiScaleFile>(&contents).ok()?;
    parsed
        .scale
        .is_finite()
        .then(|| clamp_ui_scale(parsed.scale))
}

fn write_scale_to_path(path: &Path, scale: f64) -> io::Result<()> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)?;
    }
    let serialized = serde_json::to_string_pretty(&UiScaleFile { scale })
        .map_err(|err| io::Error::new(io::ErrorKind::InvalidData, err))?;

    let tmp_path = path.with_extension("json.tmp");
    if fs::write(&tmp_path, &serialized).is_ok() && fs::rename(&tmp_path, path).is_ok() {
        return Ok(());
    }
    let _ = fs::remove_file(&tmp_path);
    fs::write(path, serialized)
}

/// Creates the managed UI scale state before Tauri windows are initialized,
/// loading the persisted scale from the per-user config directory.
pub fn create_initial_ui_scale_state() -> UiScaleState {
    let path = resolve_app_config_dir().map(|dir| dir.join(UI_SCALE_FILE));
    let scale = path
        .as_deref()
        .and_then(read_scale_from_path)
        .unwrap_or(DEFAULT_UI_SCALE);
    UiScaleState::new(scale, path)
}

pub fn current_scale(app: &AppHandle) -> f64 {
    app.try_state::<UiScaleState>()
        .map(|state| state.get())
        .unwrap_or(DEFAULT_UI_SCALE)
}

pub fn get_ui_scale(app: &AppHandle) -> f64 {
    current_scale(app)
}

fn apply_zoom_to_window(app: &AppHandle, label: &str, scale: f64) -> Result<(), String> {
    if let Some(window) = app.get_webview_window(label) {
        window
            .set_zoom(scale)
            .map_err(|err| format!("Failed to apply UI scale to '{label}' window: {err}"))?;
    }
    Ok(())
}

/// Applies the given UI scale to WebView zoom and window sizes/placements.
/// The media overlay position is deliberately not rescaled here; transitions
/// are handled by `set_ui_scale` using the previous scale.
pub fn apply_ui_scale(app: &AppHandle, scale: f64) -> Result<(), String> {
    let scale = clamp_ui_scale(scale);

    if let Some(main_window) = app.get_webview_window(MAIN_WINDOW_LABEL) {
        main_window
            .set_zoom(scale)
            .map_err(|err| format!("Failed to apply UI scale to main window: {err}"))?;
        main_window
            .set_min_size(Some(Size::Logical(LogicalSize::new(
                MAIN_WINDOW_MIN_WIDTH_LOGICAL * scale,
                MAIN_WINDOW_MIN_HEIGHT_LOGICAL * scale,
            ))))
            .map_err(|err| format!("Failed to apply scaled minimum window size: {err}"))?;
        main_window
            .set_size(Size::Logical(LogicalSize::new(
                MAIN_WINDOW_WIDTH_LOGICAL * scale,
                MAIN_WINDOW_HEIGHT_LOGICAL * scale,
            )))
            .map_err(|err| format!("Failed to apply scaled main window size: {err}"))?;
    }

    apply_zoom_to_window(app, OVERLAY_WINDOW_LABEL, scale)?;
    apply_zoom_to_window(app, chat_overlay::CHAT_OVERLAY_WINDOW_LABEL, scale)?;
    apply_zoom_to_window(app, toast_overlay::TOAST_OVERLAY_WINDOW_LABEL, scale)?;

    chat_overlay::apply_ui_scale_to_window(app, scale);
    toast_overlay::apply_ui_scale_to_window(app, scale);

    Ok(())
}

/// Persists and applies a new UI scale, scaling the media overlay geometry
/// proportionally when transitioning from the previous scale.
pub fn set_ui_scale(app: &AppHandle, scale: f64) -> Result<(), String> {
    if !scale.is_finite() {
        return Err("UI scale must be a finite number".to_string());
    }
    let Some(state) = app.try_state::<UiScaleState>() else {
        return Err("UI scale state is not initialized".to_string());
    };
    let old_scale = state.get();
    let next_scale = clamp_ui_scale(scale);
    state.set(next_scale);

    if let Err(err) = apply_ui_scale(app, next_scale) {
        state.set(old_scale);
        let _ = apply_ui_scale(app, old_scale);
        return Err(err);
    }

    if let Err(err) = state.persist(next_scale) {
        return Err(format!("Failed to persist UI scale: {err}"));
    }

    if (next_scale - old_scale).abs() > 1e-6 {
        overlay::apply_ui_scale_transition(app, old_scale, next_scale);
    }

    Ok(())
}

/// Rescales the media overlay rectangle around its monitor corner when the
/// global UI scale changes. Pure helper kept public for unit tests.
pub fn rescale_overlay_for_ui_scale(
    pos: overlay::OverlayPosition,
    old_ui_scale: f64,
    new_ui_scale: f64,
    monitors: &[overlay::MonitorBounds],
) -> overlay::OverlayPosition {
    let old = sanitize_scale_for_math(old_ui_scale);
    let new = sanitize_scale_for_math(new_ui_scale);
    if (new - old).abs() <= 1e-6 {
        return overlay::clamp_overlay_to_monitors(Some(pos), monitors);
    }

    let ratio = new / old;
    let scaled_w = ((f64::from(pos.width) * ratio).round().max(1.0)) as u32;
    let scaled_h = ((f64::from(pos.height) * ratio).round().max(1.0)) as u32;

    let target_monitor = monitors
        .iter()
        .copied()
        .map(|monitor| (monitor, overlay_overlap_area(pos, monitor)))
        .filter(|(_, area)| *area > 0)
        .max_by_key(|(monitor, area)| (*area, monitor.is_primary))
        .map(|(monitor, _)| monitor)
        .or_else(|| monitors.iter().copied().find(|m| m.is_primary))
        .or_else(|| monitors.first().copied());

    let Some(monitor) = target_monitor else {
        return overlay::OverlayPosition {
            x: pos.x,
            y: pos.y,
            width: scaled_w,
            height: scaled_h,
            target_area_logical: pos.target_area_logical,
        };
    };

    let width = scaled_w
        .max(overlay::MIN_OVERLAY_WIDTH)
        .min(monitor.width.max(overlay::MIN_OVERLAY_WIDTH));
    let height = scaled_h
        .max(overlay::MIN_OVERLAY_HEIGHT)
        .min(monitor.height.max(overlay::MIN_OVERLAY_HEIGHT));

    let anchor_right = i64::from(pos.x) * 2 + i64::from(pos.width)
        >= i64::from(monitor.x) * 2 + i64::from(monitor.width);
    let anchor_bottom = i64::from(pos.y) * 2 + i64::from(pos.height)
        >= i64::from(monitor.y) * 2 + i64::from(monitor.height);

    let desired_x = if anchor_right {
        i64::from(pos.x) + i64::from(pos.width) - i64::from(width)
    } else {
        i64::from(pos.x)
    };
    let desired_y = if anchor_bottom {
        i64::from(pos.y) + i64::from(pos.height) - i64::from(height)
    } else {
        i64::from(pos.y)
    };

    let min_x = i64::from(monitor.x);
    let max_x = (i64::from(monitor.x) + i64::from(monitor.width) - i64::from(width)).max(min_x);
    let min_y = i64::from(monitor.y);
    let max_y = (i64::from(monitor.y) + i64::from(monitor.height) - i64::from(height)).max(min_y);

    overlay::OverlayPosition {
        x: desired_x.clamp(min_x, max_x) as i32,
        y: desired_y.clamp(min_y, max_y) as i32,
        width,
        height,
        target_area_logical: pos.target_area_logical,
    }
}

fn overlay_overlap_area(pos: overlay::OverlayPosition, monitor: overlay::MonitorBounds) -> i64 {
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

#[cfg(test)]
mod tests {
    use super::*;

    fn primary_1080p() -> overlay::MonitorBounds {
        overlay::MonitorBounds {
            x: 0,
            y: 0,
            width: 1920,
            height: 1080,
            is_primary: true,
        }
    }

    #[test]
    fn clamps_ui_scale_to_supported_range() {
        assert_eq!(clamp_ui_scale(f64::NAN), 1.0);
        assert_eq!(clamp_ui_scale(0.1), MIN_UI_SCALE);
        assert_eq!(clamp_ui_scale(5.0), MAX_UI_SCALE);
        assert_eq!(clamp_ui_scale(0.85), 0.85);
    }

    #[test]
    fn rescales_overlay_rectangle_preserving_top_right_anchor() {
        let monitor = primary_1080p();
        let original = overlay::OverlayPosition {
            x: 1920 - 420 - 24,
            y: 24,
            width: 420,
            height: 260,
            target_area_logical: Some(100_000.0),
        };
        let scaled = rescale_overlay_for_ui_scale(original, 1.0, 0.8, &[monitor]);
        assert_eq!(scaled.width, 336);
        assert_eq!(scaled.height, 208);
        assert_eq!(
            scaled.x + scaled.width as i32,
            original.x + original.width as i32
        );
        assert_eq!(scaled.y, 24);
        assert_eq!(scaled.target_area_logical, Some(100_000.0));
    }

    #[test]
    fn rescaling_back_restores_original_dimensions() {
        let monitor = primary_1080p();
        let original = overlay::OverlayPosition {
            x: 1920 - 420 - 24,
            y: 24,
            width: 420,
            height: 260,
            target_area_logical: Some(100_000.0),
        };
        let smaller = rescale_overlay_for_ui_scale(original, 1.0, 0.75, &[monitor]);
        let restored = rescale_overlay_for_ui_scale(smaller, 0.75, 1.0, &[monitor]);
        assert_eq!(restored.width, original.width);
        assert_eq!(restored.height, original.height);
        assert_eq!(restored.x, original.x);
        assert_eq!(restored.y, original.y);
    }

    #[test]
    fn rescaling_large_overlay_clamps_to_small_monitor() {
        let tiny = overlay::MonitorBounds {
            x: 0,
            y: 0,
            width: 800,
            height: 600,
            is_primary: true,
        };
        let original = overlay::OverlayPosition {
            x: 0,
            y: 0,
            width: 700,
            height: 500,
            target_area_logical: None,
        };
        let scaled = rescale_overlay_for_ui_scale(original, 1.0, 1.2, &[tiny]);
        assert!(scaled.width <= tiny.width);
        assert!(scaled.height <= tiny.height);
    }
}

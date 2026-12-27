//! Dedicated transparent click-through "SUBSCRIBE" effect window.
//!
//! Created lazily on demand, positioned at a random point on the monitor that
//! does not overlap the main walkie-talkie window, shown always-on-top without
//! stealing focus, and destroyed once the effect finishes so zero idle WebViews
//! are retained.

use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Mutex;
use std::time::{SystemTime, UNIX_EPOCH};

use tauri::{
    AppHandle, Emitter, Manager, WebviewUrl, WebviewWindow, WebviewWindowBuilder,
};

use crate::overlay::{
    collect_monitors_from_webview, configure_overlay_no_focus_steal,
    configure_webview_autoplay, hide_window_platform, monitor_to_bounds, schedule_window_destroy,
    show_click_through_overlay_without_focus, MonitorBounds, OverlayPosition,
    MAIN_WINDOW_LABEL,
};

pub const SUBSCRIBE_OVERLAY_WINDOW_LABEL: &str = "subscribe_overlay";
pub const SUBSCRIBE_OVERLAY_LABEL_PREFIX: &str = "subscribe_overlay_";
pub const SUBSCRIBE_OVERLAY_TRIGGER_EVENT: &str = "subscribe_overlay:trigger";
pub const SUBSCRIBE_OVERLAY_CLEAR_EVENT: &str = "subscribe_overlay:clear";

pub const SUBSCRIBE_OVERLAY_WIDTH_LOGICAL: u32 = 520;
pub const SUBSCRIBE_OVERLAY_HEIGHT_LOGICAL: u32 = 292;
pub const SUBSCRIBE_OVERLAY_MARGIN_LOGICAL: i32 = 16;
pub const MAX_CONCURRENT_SUBSCRIBE_WINDOWS: usize = 6;
pub const SUBSCRIBE_RATE_LIMIT_MAX_SENDS: usize = 6;
pub const SUBSCRIBE_RATE_LIMIT_WINDOW_MS: u64 = 60_000;

pub fn is_subscribe_overlay_window_label(label: &str) -> bool {
    label == SUBSCRIBE_OVERLAY_WINDOW_LABEL
        || label.starts_with(SUBSCRIBE_OVERLAY_LABEL_PREFIX)
}

#[derive(Clone)]
struct ActiveSubscribeWindow {
    trigger: serde_json::Value,
    rect: Rect,
}

#[derive(Default)]
pub struct SubscribeOverlayState {
    lifecycle_lock: Mutex<()>,
    active: Mutex<HashMap<String, ActiveSubscribeWindow>>,
    next_seq: AtomicU64,
    recent_sends: Mutex<Vec<u64>>,
}

#[derive(Clone, Copy, Debug)]
pub(crate) struct Rect {
    x: i32,
    y: i32,
    width: u32,
    height: u32,
}

impl Rect {
    fn right(&self) -> i64 {
        i64::from(self.x) + i64::from(self.width)
    }

    fn bottom(&self) -> i64 {
        i64::from(self.y) + i64::from(self.height)
    }

    fn overlaps(&self, other: &Rect) -> bool {
        let self_left = i64::from(self.x);
        let self_top = i64::from(self.y);
        let other_left = i64::from(other.x);
        let other_top = i64::from(other.y);
        self_left < other.right()
            && self.right() > other_left
            && self_top < other.bottom()
            && self.bottom() > other_top
    }
}

fn next_rand(state: &mut u64) -> u64 {
    // Deterministic xorshift64* — used so placement can be unit-tested with a seed.
    let mut x = *state;
    if x == 0 {
        x = 0x9e37_79b9_7f4a_7c15;
    }
    x ^= x >> 12;
    x ^= x << 25;
    x ^= x >> 27;
    *state = x;
    x.wrapping_mul(0x2545_F491_4F6C_DD1D)
}

pub fn has_concurrent_subscribe_capacity(active_count: usize) -> bool {
    active_count < MAX_CONCURRENT_SUBSCRIBE_WINDOWS
}

/// Enforces max 6 SUBSCRIBE sends in a rolling 60-second window.
/// Returns `Err(retry_ms)` with the remaining wait time when blocked.
pub fn evaluate_subscribe_rate_limit(
    recent_sends: &mut Vec<u64>,
    now_ms: u64,
) -> Result<(), u64> {
    recent_sends.retain(|ts| now_ms.saturating_sub(*ts) < SUBSCRIBE_RATE_LIMIT_WINDOW_MS);
    recent_sends.sort_unstable();
    if recent_sends.len() >= SUBSCRIBE_RATE_LIMIT_MAX_SENDS {
        let oldest = recent_sends[0];
        let elapsed = now_ms.saturating_sub(oldest);
        let retry_ms = SUBSCRIBE_RATE_LIMIT_WINDOW_MS
            .saturating_sub(elapsed)
            .max(1);
        return Err(retry_ms);
    }
    Ok(())
}

fn current_time_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

/// Picks a random on-screen position inside the monitor work area, trying to
/// keep the effect window completely outside the main walkie-talkie window.
pub fn compute_random_subscribe_position(
    monitor: MonitorBounds,
    width: u32,
    height: u32,
    margin_px: i32,
    main_rect: Option<Rect>,
    occupied: &[Rect],
    seed: u64,
) -> (i32, i32) {
    let margin = i64::from(margin_px.max(0));
    let min_x = i64::from(monitor.x);
    let min_y = i64::from(monitor.y);
    let max_x = (i64::from(monitor.x) + i64::from(monitor.width) - i64::from(width)).max(min_x);
    let max_y = (i64::from(monitor.y) + i64::from(monitor.height) - i64::from(height)).max(min_y);

    let left = (min_x + margin).min(max_x);
    let top = (min_y + margin).min(max_y);
    let right = (max_x - margin).max(left);
    let bottom = (max_y - margin).max(top);
    let span_x = (right - left + 1).max(1) as u64;
    let span_y = (bottom - top + 1).max(1) as u64;

    let mut rng = seed;
    let mut fallback = (left as i32, top as i32);
    for attempt in 0..200u32 {
        let x = left + (next_rand(&mut rng) % span_x) as i64;
        let y = top + (next_rand(&mut rng) % span_y) as i64;
        let candidate = Rect {
            x: x as i32,
            y: y as i32,
            width,
            height,
        };
        let overlaps_main = main_rect
            .as_ref()
            .map(|main| candidate.overlaps(main))
            .unwrap_or(false);
        let overlaps_occupied = occupied.iter().any(|rect| candidate.overlaps(rect));
        if !overlaps_main && !overlaps_occupied {
            return (candidate.x, candidate.y);
        }
        if attempt == 0 {
            fallback = (candidate.x, candidate.y);
        }
    }

    // Random rejection can miss tight free pockets when several effects are
    // already on screen; scan rectangle-aligned candidate slots as a fallback.
    let gap = 10i64;
    let mut candidate_xs: Vec<i64> = vec![left, right, (left + right) / 2];
    let mut candidate_ys: Vec<i64> = vec![top, bottom, (top + bottom) / 2];
    let mut blocked: Vec<Rect> = occupied.to_vec();
    if let Some(main) = main_rect {
        blocked.push(main);
    }
    for rect in &blocked {
        candidate_xs.push((i64::from(rect.right()) + gap).clamp(left, right));
        candidate_xs.push((i64::from(rect.x) - i64::from(width) - gap).clamp(left, right));
        candidate_ys.push((rect.bottom() + gap).clamp(top, bottom));
        candidate_ys.push((i64::from(rect.y) - i64::from(height) - gap).clamp(top, bottom));
    }
    candidate_xs.sort_unstable();
    candidate_xs.dedup();
    candidate_ys.sort_unstable();
    candidate_ys.dedup();
    let mut valid_slots: Vec<(i32, i32)> = Vec::new();
    for &x in &candidate_xs {
        for &y in &candidate_ys {
            let candidate = Rect {
                x: x as i32,
                y: y as i32,
                width,
                height,
            };
            if !blocked.iter().any(|rect| candidate.overlaps(rect)) {
                valid_slots.push((candidate.x, candidate.y));
            }
        }
    }
    if !valid_slots.is_empty() {
        let pick = (next_rand(&mut rng) as usize) % valid_slots.len();
        return valid_slots[pick];
    }

    // Main window occupies nearly the whole monitor — fall back to a clamped
    // corner farthest from blocked rects so the effect stays visible.
    if let Some(main) = main_rect.or_else(|| occupied.first().copied()) {
        let center_x = i64::from(main.x) + i64::from(main.width) / 2;
        let center_y = i64::from(main.y) + i64::from(main.height) / 2;
        let mut best = fallback;
        let mut best_distance = i64::MIN;
        for (cx, cy) in [(left, top), (right, top), (left, bottom), (right, bottom)] {
            let distance = (cx - center_x).abs() + (cy - center_y).abs();
            if distance > best_distance {
                best_distance = distance;
                best = (cx as i32, cy as i32);
            }
        }
        return best;
    }

    fallback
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

fn centered_main_rect(monitor: MonitorBounds, width: u32, height: u32) -> Rect {
    Rect {
        x: monitor.x + (monitor.width.saturating_sub(width) / 2) as i32,
        y: monitor.y + (monitor.height.saturating_sub(height) / 2) as i32,
        width,
        height,
    }
}

fn main_window_rect(app: &AppHandle, monitor: MonitorBounds) -> Option<Rect> {
    let main = app.get_webview_window(MAIN_WINDOW_LABEL)?;
    if !main.is_visible().unwrap_or(false) {
        return None;
    }
    let size = main.outer_size().ok()?;
    let monitor_rect = Rect {
        x: monitor.x,
        y: monitor.y,
        width: monitor.width,
        height: monitor.height,
    };
    if let Ok(pos) = main.outer_position() {
        let measured = Rect {
            x: pos.x,
            y: pos.y,
            width: size.width,
            height: size.height,
        };
        // On Wayland clients often cannot read their global position and get
        // (0, 0) or an error; fall back to the compositor's typical centered
        // placement so the effect still spawns outside the walkie-talkie.
        let intersects_monitor = measured.right() > i64::from(monitor.x)
            && i64::from(measured.x) < monitor_rect.right()
            && measured.bottom() > i64::from(monitor.y)
            && i64::from(measured.y) < monitor_rect.bottom()
            && (measured.x != 0 || measured.y != 0 || (monitor.x == 0 && monitor.y == 0));
        if intersects_monitor {
            return Some(measured);
        }
    }
    Some(centered_main_rect(monitor, size.width, size.height))
}

fn random_seed(seq: u64) -> u64 {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos() as u64)
        .unwrap_or(0);
    let mut seed = nanos ^ seq.wrapping_mul(0x9e37_79b9_7f4a_7c15);
    if seed == 0 {
        seed = 0x2545_f491_4f6c_dd1d;
    }
    seed
}

fn place_subscribe_overlay(
    window: &WebviewWindow,
    app: &AppHandle,
    seq: u64,
    occupied: &[Rect],
) -> Rect {
    let ui_scale = crate::ui_scale::current_scale(app);
    let ui_scale = if ui_scale.is_finite() && ui_scale > 0.25 {
        ui_scale
    } else {
        1.0
    };

    let (monitor, raw_scale) = match pick_target_monitor_and_scale(window) {
        Some(pair) => pair,
        None => {
            let width = ((f64::from(SUBSCRIBE_OVERLAY_WIDTH_LOGICAL) * ui_scale).round() as u32)
                .max(1);
            let height = ((f64::from(SUBSCRIBE_OVERLAY_HEIGHT_LOGICAL) * ui_scale).round() as u32)
                .max(1);
            return Rect {
                x: 0,
                y: 0,
                width,
                height,
            };
        }
    };

    let display_scale = if raw_scale.is_finite() && raw_scale > 0.25 {
        raw_scale
    } else {
        1.0
    };
    let scale = display_scale * ui_scale;

    let width = ((f64::from(SUBSCRIBE_OVERLAY_WIDTH_LOGICAL) * scale).ceil() as u32).max(1);
    let height = ((f64::from(SUBSCRIBE_OVERLAY_HEIGHT_LOGICAL) * scale).ceil() as u32).max(1);
    let margin = (f64::from(SUBSCRIBE_OVERLAY_MARGIN_LOGICAL) * scale).round() as i32;
    let main_rect = main_window_rect(app, monitor);
    let (x, y) = compute_random_subscribe_position(
        monitor,
        width,
        height,
        margin,
        main_rect,
        occupied,
        random_seed(seq),
    );

    let rect = Rect {
        x,
        y,
        width,
        height,
    };
    crate::overlay::apply_position_best_effort(
        window,
        OverlayPosition {
            x,
            y,
            width,
            height,
            target_area_logical: None,
        },
    );
    rect
}

fn create_subscribe_overlay_window(app: &AppHandle, label: &str) -> Result<WebviewWindow, String> {
    let builder = WebviewWindowBuilder::new(
        app,
        label,
        WebviewUrl::App("index.html?window=subscribe-overlay".into()),
    )
    .title("Subscribe Effect Overlay")
    .inner_size(
        f64::from(SUBSCRIBE_OVERLAY_WIDTH_LOGICAL),
        f64::from(SUBSCRIBE_OVERLAY_HEIGHT_LOGICAL),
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
        .map_err(|err| format!("Failed to create subscribe overlay window '{label}': {err}"))?;

    configure_webview_autoplay(&window);
    crate::memory::apply_auxiliary_webview_low_memory(&window);
    configure_overlay_no_focus_steal(&window);
    let _ = window.set_always_on_top(true);
    let _ = window.set_skip_taskbar(true);
    let ui_scale = crate::ui_scale::current_scale(app);
    let _ = window.set_zoom(ui_scale);

    Ok(window)
}

/// No-op startup hook kept for compatibility — the subscribe effect window is
/// created lazily on demand.
pub fn init_subscribe_overlay(_app: &AppHandle) -> tauri::Result<()> {
    Ok(())
}

/// Returns the most recent trigger payload so a freshly mounted subscribe
/// webview never misses the event that spawned it.
pub fn get_subscribe_overlay_trigger(
    app: &AppHandle,
    window: &WebviewWindow,
) -> Option<serde_json::Value> {
    let label = window.label();
    app.try_state::<SubscribeOverlayState>().and_then(|state| {
        state
            .active
            .lock()
            .ok()
            .and_then(|active| active.get(label).map(|slot| slot.trigger.clone()))
    })
}

/// Lazily creates/reuses the separate always-on-top subscribe effect window,
/// repositions it randomly outside the main window, and triggers the effect.
/// MUST be invoked off the main UI thread (see `commands::push_subscribe_overlay`).
pub fn push_subscribe_overlay(
    app: &AppHandle,
    payload: serde_json::Value,
) -> Result<(), String> {
    let Some(state) = app.try_state::<SubscribeOverlayState>() else {
        return Err("Subscribe overlay state is not initialized".to_string());
    };
    let _guard = state
        .lifecycle_lock
        .lock()
        .unwrap_or_else(|e| e.into_inner());

    let now_ms = current_time_ms();
    {
        let mut active = state.active.lock().unwrap_or_else(|e| e.into_inner());
        let stale: Vec<String> = active
            .keys()
            .filter(|label| app.get_webview_window(label).is_none())
            .cloned()
            .collect();
        for label in stale {
            active.remove(&label);
        }
        if !has_concurrent_subscribe_capacity(active.len()) {
            return Err("SUBSCRIBE_LIMIT_ACTIVE".to_string());
        }
    }
    {
        let mut recent = state
            .recent_sends
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        if let Err(retry_ms) = evaluate_subscribe_rate_limit(&mut recent, now_ms) {
            let retry_sec = ((retry_ms + 999) / 1000).max(1);
            return Err(format!("SUBSCRIBE_RATE_LIMIT:{retry_sec}"));
        }
    }

    let seq = state.next_seq.fetch_add(1, Ordering::Relaxed) + 1;
    let label = format!("{SUBSCRIBE_OVERLAY_LABEL_PREFIX}{seq}");
    let occupied: Vec<Rect> = state
        .active
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .values()
        .map(|slot| slot.rect)
        .collect();

    let effect_window = create_subscribe_overlay_window(app, &label)?;
    let rect = place_subscribe_overlay(&effect_window, app, seq, &occupied);
    state.active.lock().unwrap_or_else(|e| e.into_inner()).insert(
        label.clone(),
        ActiveSubscribeWindow {
            trigger: payload.clone(),
            rect,
        },
    );

    if let Err(err) = show_click_through_overlay_without_focus(&effect_window) {
        state.active.lock().unwrap_or_else(|e| e.into_inner()).remove(&label);
        schedule_window_destroy(app.clone(), label);
        return Err(err);
    }
    let _ = app.emit_to(&label, SUBSCRIBE_OVERLAY_TRIGGER_EVENT, &payload);
    if let Ok(mut recent) = state.recent_sends.lock() {
        recent.push(now_ms);
        recent.sort_unstable();
    }

    Ok(())
}

fn remove_active_subscribe_window(state: &SubscribeOverlayState, label: &str) -> bool {
    let _guard = state
        .lifecycle_lock
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    let mut active = state.active.lock().unwrap_or_else(|e| e.into_inner());
    active.remove(label).is_some()
}

/// Removes a destroyed subscribe effect window from `active` immediately so it
/// never keeps occupying a slot against `MAX_CONCURRENT_SUBSCRIBE_WINDOWS`.
pub fn handle_subscribe_overlay_window_destroyed(app: &AppHandle, label: &str) {
    let Some(state) = app.try_state::<SubscribeOverlayState>() else {
        return;
    };
    let _ = remove_active_subscribe_window(&state, label);
}

/// Hides and destroys the active subscribe effect window and clears pending
/// trigger state so zero idle WebViews remain.
pub fn hide_subscribe_overlay(
    app: &AppHandle,
    caller_label: Option<&str>,
) -> Result<(), String> {
    let labels_to_destroy: Vec<String> = if let Some(state) = app.try_state::<SubscribeOverlayState>() {
        let _guard = state
            .lifecycle_lock
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        let mut active = state.active.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(caller) = caller_label {
            if !is_subscribe_overlay_window_label(caller) {
                return Ok(());
            }
            if active.remove(caller).is_some() {
                vec![caller.to_string()]
            } else {
                Vec::new()
            }
        } else {
            active.drain().map(|(label, _)| label).collect()
        }
    } else {
        Vec::new()
    };

    for label in labels_to_destroy {
        let _ = app.emit_to(&label, SUBSCRIBE_OVERLAY_CLEAR_EVENT, &serde_json::json!({}));
        if let Some(effect_window) = app.get_webview_window(&label) {
            let _ = hide_window_platform(&effect_window);
        }
        schedule_window_destroy(app.clone(), label);
    }

    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn monitor() -> MonitorBounds {
        MonitorBounds {
            x: 0,
            y: 0,
            width: 1920,
            height: 1080,
            is_primary: true,
        }
    }

    #[test]
    fn random_position_stays_within_monitor_bounds() {
        for seed in 1..200u64 {
            let (x, y) = compute_random_subscribe_position(
                monitor(),
                SUBSCRIBE_OVERLAY_WIDTH_LOGICAL,
                SUBSCRIBE_OVERLAY_HEIGHT_LOGICAL,
                SUBSCRIBE_OVERLAY_MARGIN_LOGICAL,
                None,
                &[],
                seed,
            );
            assert!(x >= SUBSCRIBE_OVERLAY_MARGIN_LOGICAL);
            assert!(y >= SUBSCRIBE_OVERLAY_MARGIN_LOGICAL);
            assert!(x + SUBSCRIBE_OVERLAY_WIDTH_LOGICAL as i32 <= 1920 - SUBSCRIBE_OVERLAY_MARGIN_LOGICAL);
            assert!(y + SUBSCRIBE_OVERLAY_HEIGHT_LOGICAL as i32 <= 1080 - SUBSCRIBE_OVERLAY_MARGIN_LOGICAL);
        }
    }

    #[test]
    fn random_position_avoids_main_window_when_space_exists() {
        let main = Rect {
            x: 400,
            y: 100,
            width: 540,
            height: 800,
        };
        let mut positions = std::collections::HashSet::new();
        for seed in 1..100u64 {
            let (x, y) = compute_random_subscribe_position(
                monitor(),
                SUBSCRIBE_OVERLAY_WIDTH_LOGICAL,
                SUBSCRIBE_OVERLAY_HEIGHT_LOGICAL,
                SUBSCRIBE_OVERLAY_MARGIN_LOGICAL,
                Some(main),
                &[],
                seed,
            );
            let candidate = Rect {
                x,
                y,
                width: SUBSCRIBE_OVERLAY_WIDTH_LOGICAL,
                height: SUBSCRIBE_OVERLAY_HEIGHT_LOGICAL,
            };
            assert!(!candidate.overlaps(&main), "seed {seed} overlapped main window");
            positions.insert((x, y));
        }
        assert!(positions.len() > 1, "positions should vary between clicks");
    }

    #[test]
    fn multiple_subscribe_windows_avoid_each_other() {
        let main = Rect {
            x: 860,
            y: 440,
            width: 200,
            height: 200,
        };
        let mut occupied: Vec<Rect> = Vec::new();
        let mut seen_positions = std::collections::HashSet::new();
        for seq in 1..=4u64 {
            let (x, y) = compute_random_subscribe_position(
                monitor(),
                SUBSCRIBE_OVERLAY_WIDTH_LOGICAL,
                SUBSCRIBE_OVERLAY_HEIGHT_LOGICAL,
                SUBSCRIBE_OVERLAY_MARGIN_LOGICAL,
                Some(main),
                &occupied,
                100 + seq,
            );
            let rect = Rect {
                x,
                y,
                width: SUBSCRIBE_OVERLAY_WIDTH_LOGICAL,
                height: SUBSCRIBE_OVERLAY_HEIGHT_LOGICAL,
            };
            assert!(!rect.overlaps(&main));
            for existing in &occupied {
                assert!(
                    !rect.overlaps(existing),
                    "seq {seq} rect {:?} overlapped existing {:?}; occupied={:?}",
                    rect,
                    existing,
                    occupied
                );
            }
            assert!(seen_positions.insert((x, y)));
            occupied.push(rect);
        }
    }

    #[test]
    fn rate_limit_allows_six_sends_per_minute_and_blocks_seventh() {
        let mut sends: Vec<u64> = Vec::new();
        for i in 0..6u64 {
            assert!(evaluate_subscribe_rate_limit(&mut sends, 10_000 + i * 100).is_ok());
            sends.push(10_000 + i * 100);
        }
        let err = evaluate_subscribe_rate_limit(&mut sends, 10_600).unwrap_err();
        assert!(err > 0 && err <= SUBSCRIBE_RATE_LIMIT_WINDOW_MS);
        // Still blocked inside the rolling window.
        assert!(evaluate_subscribe_rate_limit(&mut sends.clone(), 40_000).is_err());
        // After the oldest send leaves the 60s window, a new send is allowed.
        assert!(evaluate_subscribe_rate_limit(&mut sends, 10_000 + SUBSCRIBE_RATE_LIMIT_WINDOW_MS).is_ok());
    }

    #[test]
    fn concurrent_limit_blocks_seventh_window_without_evicting() {
        assert!(has_concurrent_subscribe_capacity(0));
        assert!(has_concurrent_subscribe_capacity(MAX_CONCURRENT_SUBSCRIBE_WINDOWS - 1));
        assert!(!has_concurrent_subscribe_capacity(MAX_CONCURRENT_SUBSCRIBE_WINDOWS));
        assert_eq!(MAX_CONCURRENT_SUBSCRIBE_WINDOWS, 6);
        assert_eq!(SUBSCRIBE_RATE_LIMIT_MAX_SENDS, 6);
    }

    #[test]
    fn random_position_falls_back_to_farthest_corner_when_main_covers_screen() {
        let fullscreen_main = Rect {
            x: 0,
            y: 0,
            width: 1920,
            height: 1080,
        };
        let (x, y) = compute_random_subscribe_position(
            monitor(),
            SUBSCRIBE_OVERLAY_WIDTH_LOGICAL,
            SUBSCRIBE_OVERLAY_HEIGHT_LOGICAL,
            SUBSCRIBE_OVERLAY_MARGIN_LOGICAL,
            Some(fullscreen_main),
            &[],
            42,
        );
        // Still clamped to a valid monitor corner.
        assert!(x == SUBSCRIBE_OVERLAY_MARGIN_LOGICAL || x + SUBSCRIBE_OVERLAY_WIDTH_LOGICAL as i32 <= 1920);
        assert!(y == SUBSCRIBE_OVERLAY_MARGIN_LOGICAL || y + SUBSCRIBE_OVERLAY_HEIGHT_LOGICAL as i32 <= 1080);
    }

    #[test]
    fn destroyed_subscribe_cleanup_removes_only_matching_label() {
        let state = SubscribeOverlayState::default();
        let rect = Rect {
            x: 10,
            y: 20,
            width: SUBSCRIBE_OVERLAY_WIDTH_LOGICAL,
            height: SUBSCRIBE_OVERLAY_HEIGHT_LOGICAL,
        };
        {
            let mut active = state.active.lock().unwrap();
            active.insert(
                "subscribe_overlay_1".to_string(),
                ActiveSubscribeWindow {
                    trigger: serde_json::json!({ "id": 1 }),
                    rect,
                },
            );
            active.insert(
                "subscribe_overlay_2".to_string(),
                ActiveSubscribeWindow {
                    trigger: serde_json::json!({ "id": 2 }),
                    rect,
                },
            );
        }

        assert!(remove_active_subscribe_window(&state, "subscribe_overlay_1"));
        assert!(!remove_active_subscribe_window(&state, "subscribe_overlay_1"));
        assert_eq!(state.active.lock().unwrap().len(), 1);
        assert!(state.active.lock().unwrap().contains_key("subscribe_overlay_2"));
    }
}

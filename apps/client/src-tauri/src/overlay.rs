//! Overlay window lifecycle, lazy creation + idle teardown (zero idle WebViews),
//! 5-slot persistent position/size memory, half-size overflow slots (6th+ window),
//! non-colliding spawn/resize placement, and non-closable enforcement across
//! Windows and Linux (X11 & Wayland).

use std::collections::HashMap;
use std::fs;
use std::io;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::mpsc::{self, RecvTimeoutError};
use std::sync::Mutex;
use std::thread;
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use tauri::{
    AppHandle, Emitter, Manager, Monitor, PhysicalPosition, PhysicalSize, Position, Size,
    WebviewUrl, WebviewWindow, WebviewWindowBuilder, Window,
};

pub const MAIN_WINDOW_LABEL: &str = "main";
pub const OVERLAY_WINDOW_LABEL: &str = "overlay";
pub const OVERLAY_DYNAMIC_LABEL_PREFIX: &str = "overlay_";
pub const OVERLAY_COMMAND_EVENT: &str = "overlay:command";
pub const OVERLAY_POSITION_FILE: &str = "overlay_position.json";
pub const OVERLAY_SLOTS_FILE: &str = "overlay_slots.json";

/// First 5 concurrent slots (indices 0..=4) persist their own user-configured
/// position and size. Slot 0 uses `overlay_position.json` for backwards compatibility;
/// slots 1..=4 use `overlay_slots.json`. Slots 5+ are half-size overflow windows.
pub const MAX_REMEMBERED_SLOTS: usize = 5;
pub const OVERFLOW_AREA_FACTOR: f64 = 0.5;

pub const DEFAULT_OVERLAY_WIDTH: u32 = 420;
pub const DEFAULT_OVERLAY_HEIGHT: u32 = 260;
pub const MIN_OVERLAY_WIDTH: u32 = 240;
pub const MIN_OVERLAY_HEIGHT: u32 = 160;
pub const MIN_OVERFLOW_WIDTH: u32 = 170;
pub const MIN_OVERFLOW_HEIGHT: u32 = 130;
#[cfg(test)]
pub const DEFAULT_MINI_OVERLAY_WIDTH_LOGICAL: u32 = 200;
#[cfg(test)]
pub const DEFAULT_MINI_OVERLAY_HEIGHT_LOGICAL: u32 = 126;
pub const MAX_OVERLAY_EXTRA_HEIGHT_LOGICAL: u32 = 160;
pub const OVERLAY_MARGIN_PX: i32 = 24;
pub const OVERLAY_GAP_PX: i32 = 16;

pub const DEFAULT_OVERLAY_AREA_LOGICAL: f64 = 100_000.0;
pub const MIN_OVERLAY_AREA_LOGICAL: f64 = 36_000.0;
pub const MIN_OVERFLOW_AREA_LOGICAL: f64 = 18_000.0;
pub const MAX_OVERLAY_AREA_LOGICAL: f64 = 900_000.0;
pub const OVERLAY_CHROME_HEIGHT_LOGICAL: f64 = 34.0;
pub const MIN_OVERLAY_ASPECT_RATIO: f64 = 0.35;
pub const MAX_OVERLAY_ASPECT_RATIO: f64 = 3.0;
pub const MIN_STAGE_WIDTH_LOGICAL: f64 = 200.0;
pub const MIN_STAGE_HEIGHT_LOGICAL: f64 = 120.0;
pub const MIN_OVERFLOW_STAGE_WIDTH_LOGICAL: f64 = 140.0;
pub const MIN_OVERFLOW_STAGE_HEIGHT_LOGICAL: f64 = 90.0;
pub const MAX_MONITOR_FRACTION: f64 = 0.78;

const PERSIST_DEBOUNCE_MS: u64 = 250;
const WINDOW_DESTROY_DELAY_MS: u64 = 250;
const WINDOWS_MINIMIZED_COORD_THRESHOLD: i32 = -30_000;
const PROGRAMMATIC_CHANGE_GRACE_MS: u64 = 800;
const PROGRAMMATIC_CHANGE_TOLERANCE_PX: u32 = 10;
const GRID_SCAN_STEP_PX: i64 = 64;

/// Returns true for `"overlay"` and any lazily-created media overlay window (`"overlay_*"`).
pub fn is_overlay_window_label(label: &str) -> bool {
    label == OVERLAY_WINDOW_LABEL
        || label
            .strip_prefix(OVERLAY_DYNAMIC_LABEL_PREFIX)
            .is_some_and(|suffix| !suffix.is_empty())
}

struct DestroyRequest {
    app: AppHandle,
    label: String,
    deadline: Instant,
}

fn drain_due_destroys(pending: &mut Vec<DestroyRequest>, now: Instant) -> Vec<(AppHandle, String)> {
    let mut due = Vec::new();
    let mut i = 0;
    while i < pending.len() {
        if pending[i].deadline <= now {
            let req = pending.swap_remove(i);
            due.push((req.app, req.label));
        } else {
            i += 1;
        }
    }
    due
}

fn next_destroy_timeout(pending: &[DestroyRequest], now: Instant) -> Option<Duration> {
    pending
        .iter()
        .map(|r| r.deadline.saturating_duration_since(now))
        .min()
}

fn destroy_worker_sender() -> Option<&'static Mutex<mpsc::Sender<DestroyRequest>>> {
    static DESTROY_TX: std::sync::OnceLock<Option<Mutex<mpsc::Sender<DestroyRequest>>>> =
        std::sync::OnceLock::new();
    DESTROY_TX
        .get_or_init(|| {
            let (tx, rx) = mpsc::channel::<DestroyRequest>();
            let spawned = thread::Builder::new()
                .name("overlay-destroyer".to_string())
                .spawn(move || {
                    let mut pending: Vec<DestroyRequest> = Vec::new();
                    loop {
                        let msg = if let Some(timeout) =
                            next_destroy_timeout(&pending, Instant::now())
                        {
                            match rx.recv_timeout(timeout) {
                                Ok(req) => Some(req),
                                Err(RecvTimeoutError::Timeout) => None,
                                Err(RecvTimeoutError::Disconnected) => break,
                            }
                        } else {
                            match rx.recv() {
                                Ok(req) => Some(req),
                                Err(_) => break,
                            }
                        };

                        if let Some(req) = msg {
                            if let Some(existing) =
                                pending.iter_mut().find(|r| r.label == req.label)
                            {
                                existing.app = req.app;
                                if req.deadline < existing.deadline {
                                    existing.deadline = req.deadline;
                                }
                            } else {
                                pending.push(req);
                            }
                        }

                        let due = drain_due_destroys(&mut pending, Instant::now());
                        if !due.is_empty() {
                            let mut destroyed_any = false;
                            for (app, label) in due {
                                if let Some(win) = app.get_webview_window(&label) {
                                    let _ = win.destroy();
                                    destroyed_any = true;
                                }
                            }
                            if destroyed_any {
                                crate::memory::trim_process_heap();
                            }
                        }
                    }
                });
            spawned.ok().map(|_| Mutex::new(tx))
        })
        .as_ref()
}

/// Schedules destruction of a hidden overlay WebView on a single lazy background
/// deadline-queue thread so WebView2 / WebKitGTK tears down renderer processes
/// without thread-spawn churn or deadlocking the UI event loop, coalescing
/// glibc `malloc_trim(0)` once per drained batch.
pub(crate) fn schedule_window_destroy(app: AppHandle, label: String) {
    let req = DestroyRequest {
        app,
        label,
        deadline: Instant::now() + Duration::from_millis(WINDOW_DESTROY_DELAY_MS),
    };
    if let Some(tx) = destroy_worker_sender() {
        if let Ok(guard) = tx.lock() {
            let _ = guard.send(req);
        }
    }
}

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

/// Physical bounds of an attached display used for pure screen-clamping and collision math.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct MonitorBounds {
    pub x: i32,
    pub y: i32,
    pub width: u32,
    pub height: u32,
    pub is_primary: bool,
}

/// Commands emitted from the main window or Rust shell to an overlay webview.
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
        #[serde(default, rename = "videoVolume", skip_serializing_if = "Option::is_none")]
        video_volume: Option<f64>,
        #[serde(default, rename = "mutedClipIds", skip_serializing_if = "Option::is_none")]
        muted_clip_ids: Option<Vec<String>>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        tone: Option<f64>,
        #[serde(
            default,
            rename = "personalMaxVideoDurationSec"
        )]
        personal_max_video_duration_sec: Option<f64>,
    },
    VoteSkipState {
        #[serde(rename = "voteSkip")]
        vote_skip: Option<serde_json::Value>,
    },
    LiveChunk {
        #[serde(rename = "streamId")]
        stream_id: String,
        seq: u32,
        data: String,
    },
    LiveStop {
        #[serde(rename = "streamId")]
        stream_id: String,
    },
}

/// Initial/replay state pulled by an overlay webview right after subscribing to
/// events so freshly created windows never miss `prepare`/`start`/`set_audio`.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OverlayWindowInitState {
    pub window_label: String,
    pub is_primary: bool,
    pub prepare_payload: Option<serde_json::Value>,
    pub start_payload: Option<serde_json::Value>,
    pub clock_offset_ms: Option<f64>,
    pub volume: Option<f64>,
    pub muted: Option<bool>,
    pub video_volume: Option<f64>,
    pub muted_clip_ids: Option<Vec<String>>,
    pub tone: Option<f64>,
    pub personal_max_video_duration_sec: Option<f64>,
}

enum PersistMessage {
    Primary(OverlayPosition),
    ExtraSlots(HashMap<usize, OverlayPosition>),
}

#[derive(Debug, Clone)]
struct ActiveOverlaySlot {
    window_label: String,
    slot_index: usize,
    queue_entry_id: String,
    rect: OverlayPosition,
    last_programmatic_rect: Option<(OverlayPosition, Instant)>,
    pending_prepare: Option<serde_json::Value>,
    pending_start: Option<(serde_json::Value, f64)>,
    mini_mode: bool,
    pre_mini_rect: Option<OverlayPosition>,
    extra_height_logical: u32,
    aspect_ratio: Option<f64>,
}

/// Managed Tauri state for 5-slot persistent overlay geometry, debounced disk
/// persistence, live concurrent active slots, and audio broadcast caching.
pub struct OverlayState {
    position_path: PathBuf,
    slots_path: PathBuf,
    /// Saved slot 0 (`overlay_position.json`) + slots 1..=4 (`overlay_slots.json`).
    saved_slots: Mutex<HashMap<usize, OverlayPosition>>,
    debounce_tx: Mutex<mpsc::Sender<PersistMessage>>,
    /// Currently displaying overlay windows, keyed by unique `window_label`.
    active_slots: Mutex<HashMap<String, ActiveOverlaySlot>>,
    next_window_seq: AtomicU64,
    /// Last broadcast audio state so newly spawned overlay windows inherit volume/mute immediately.
    last_audio: Mutex<Option<LastAudioState>>,
}

#[derive(Debug, Clone)]
struct LastAudioState {
    volume: f64,
    muted: bool,
    video_volume: Option<f64>,
    muted_clip_ids: Option<Vec<String>>,
    tone: Option<f64>,
    personal_max_video_duration_sec: Option<f64>,
}

impl OverlayState {
    pub fn new(
        position_path: PathBuf,
        slots_path: PathBuf,
        initial_primary: Option<OverlayPosition>,
        initial_extra: HashMap<usize, OverlayPosition>,
    ) -> Self {
        let (tx, rx) = mpsc::channel::<PersistMessage>();
        let primary_writer_path = position_path.clone();
        let slots_writer_path = slots_path.clone();

        let _ = thread::Builder::new()
            .name("overlay-position-writer".to_string())
            .spawn(move || {
                let debounce = Duration::from_millis(PERSIST_DEBOUNCE_MS);
                let mut pending_primary: Option<OverlayPosition> = None;
                let mut pending_extra: Option<HashMap<usize, OverlayPosition>> = None;

                while let Ok(msg) = rx.recv() {
                    match msg {
                        PersistMessage::Primary(pos) => pending_primary = Some(pos),
                        PersistMessage::ExtraSlots(map) => pending_extra = Some(map),
                    }
                    loop {
                        match rx.recv_timeout(debounce) {
                            Ok(PersistMessage::Primary(pos)) => pending_primary = Some(pos),
                            Ok(PersistMessage::ExtraSlots(map)) => pending_extra = Some(map),
                            Err(RecvTimeoutError::Timeout) => {
                                if let Some(pos) = pending_primary.take() {
                                    let _ = write_position_to_path(&primary_writer_path, pos);
                                }
                                if let Some(map) = pending_extra.take() {
                                    let _ = write_extra_slots_to_path(&slots_writer_path, &map);
                                }
                                break;
                            }
                            Err(RecvTimeoutError::Disconnected) => {
                                if let Some(pos) = pending_primary.take() {
                                    let _ = write_position_to_path(&primary_writer_path, pos);
                                }
                                if let Some(map) = pending_extra.take() {
                                    let _ = write_extra_slots_to_path(&slots_writer_path, &map);
                                }
                                return;
                            }
                        }
                    }
                }
            });

        let mut map = HashMap::new();
        if let Some(primary) = initial_primary {
            map.insert(0, primary);
        }
        for (idx, pos) in initial_extra {
            if idx >= 1 && idx < MAX_REMEMBERED_SLOTS {
                map.insert(idx, pos);
            }
        }

        Self {
            position_path,
            slots_path,
            saved_slots: Mutex::new(map),
            debounce_tx: Mutex::new(tx),
            active_slots: Mutex::new(HashMap::new()),
            next_window_seq: AtomicU64::new(0),
            last_audio: Mutex::new(None),
        }
    }

    fn saved_slot(&self, slot_index: usize) -> Option<OverlayPosition> {
        if slot_index >= MAX_REMEMBERED_SLOTS {
            return None;
        }
        if let Ok(guard) = self.saved_slots.lock() {
            if let Some(pos) = guard.get(&slot_index) {
                return Some(*pos);
            }
        }
        if slot_index == 0 {
            read_position_from_path(&self.position_path)
        } else {
            read_extra_slots_from_path(&self.slots_path)
                .get(&slot_index)
                .copied()
        }
    }

    fn set_saved_slot(&self, slot_index: usize, pos: OverlayPosition, schedule_disk: bool) {
        if slot_index >= MAX_REMEMBERED_SLOTS {
            return;
        }
        let extra_snapshot = {
            let mut guard = self
                .saved_slots
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            guard.insert(slot_index, pos);
            if schedule_disk && slot_index > 0 {
                let map: HashMap<usize, OverlayPosition> = guard
                    .iter()
                    .filter(|(k, _)| **k >= 1 && **k < MAX_REMEMBERED_SLOTS)
                    .map(|(k, v)| (*k, *v))
                    .collect();
                Some(map)
            } else {
                None
            }
        };

        if schedule_disk {
            if let Ok(tx) = self.debounce_tx.lock() {
                if slot_index == 0 {
                    let _ = tx.send(PersistMessage::Primary(pos));
                } else if let Some(map) = extra_snapshot {
                    let _ = tx.send(PersistMessage::ExtraSlots(map));
                }
            }
        }
    }

    fn persist_primary_now(&self, pos: OverlayPosition) -> io::Result<()> {
        self.set_saved_slot(0, pos, false);
        write_position_to_path(&self.position_path, pos)
    }

    fn persist_extra_slots_now(&self) -> io::Result<()> {
        let map: HashMap<usize, OverlayPosition> = {
            let guard = self
                .saved_slots
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            guard
                .iter()
                .filter(|(k, _)| **k >= 1 && **k < MAX_REMEMBERED_SLOTS)
                .map(|(k, v)| (*k, *v))
                .collect()
        };
        if map.is_empty() {
            return Ok(());
        }
        write_extra_slots_to_path(&self.slots_path, &map)
    }

    fn active_window_labels(&self) -> Vec<String> {
        self.active_slots
            .lock()
            .map(|g| g.keys().cloned().collect())
            .unwrap_or_default()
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

fn sanitize_dimensions(width: u32, height: u32, min_w: u32, min_h: u32) -> (u32, u32) {
    let w = if width == 0 {
        DEFAULT_OVERLAY_WIDTH.max(min_w)
    } else {
        width.max(min_w)
    };
    let h = if height == 0 {
        DEFAULT_OVERLAY_HEIGHT.max(min_h)
    } else {
        height.max(min_h)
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

fn rect_overlap_area(ax: i64, ay: i64, aw: i64, ah: i64, b: OverlayPosition) -> i64 {
    let left = ax.max(i64::from(b.x));
    let top = ay.max(i64::from(b.y));
    let right = (ax + aw).min(i64::from(b.x) + i64::from(b.width));
    let bottom = (ay + ah).min(i64::from(b.y) + i64::from(b.height));
    (right - left).max(0) * (bottom - top).max(0)
}

fn collides_with_any(
    x: i64,
    y: i64,
    w: i64,
    h: i64,
    occupied: &[OverlayPosition],
    gap: i64,
) -> bool {
    for o in occupied {
        let ol = i64::from(o.x) - gap;
        let ot = i64::from(o.y) - gap;
        let or = i64::from(o.x) + i64::from(o.width) + gap;
        let ob = i64::from(o.y) + i64::from(o.height) + gap;
        if x < or && x + w > ol && y < ob && y + h > ot {
            return true;
        }
    }
    false
}

fn build_axis_candidates(
    min_coord: i64,
    max_coord: i64,
    size: i64,
    anchor_coord: i64,
    occupied_edges: impl Iterator<Item = (i64, i64)>,
    gap: i64,
) -> Vec<i64> {
    let mut coords = Vec::with_capacity(64);
    coords.push(min_coord);
    coords.push(max_coord);
    coords.push(anchor_coord.clamp(min_coord, max_coord));

    for (start, len) in occupied_edges {
        for candidate in [
            start - size - gap,
            start + len + gap,
            start,
            start + len - size,
        ] {
            if candidate >= min_coord && candidate <= max_coord {
                coords.push(candidate);
            }
        }
    }

    if max_coord > min_coord {
        let mut cursor = min_coord;
        while cursor < max_coord {
            coords.push(cursor);
            cursor = cursor.saturating_add(GRID_SCAN_STEP_PX);
        }
    }

    coords.sort_unstable();
    coords.dedup();
    coords
}

/// Computes a screen-clamped position on `monitor` for an overlay window of size
/// `(desired_width, desired_height)` that does not collide with monitor edges or
/// any rectangle in `occupied`, preferring placements closest to `anchor`.
pub fn find_non_colliding_position_with_min(
    monitor: MonitorBounds,
    anchor: OverlayPosition,
    occupied: &[OverlayPosition],
    desired_width: u32,
    desired_height: u32,
    min_w: u32,
    min_h: u32,
    target_area_logical: Option<f64>,
) -> OverlayPosition {
    let width = clamp_dimension(desired_width, min_w, monitor.width);
    let height = clamp_dimension(desired_height, min_h, monitor.height);
    let w = i64::from(width);
    let h = i64::from(height);

    let mon_left = i64::from(monitor.x);
    let mon_top = i64::from(monitor.y);
    let mon_right = mon_left + i64::from(monitor.width);
    let mon_bottom = mon_top + i64::from(monitor.height);
    let full_max_x = (mon_right - w).max(mon_left);
    let full_max_y = (mon_bottom - h).max(mon_top);

    let anchor_x = i64::from(anchor.x);
    let anchor_y = i64::from(anchor.y);

    let passes: [(i64, i64); 3] = [
        (i64::from(OVERLAY_MARGIN_PX), i64::from(OVERLAY_GAP_PX)),
        (0, i64::from(OVERLAY_GAP_PX)),
        (0, 0),
    ];

    for (margin, gap) in passes {
        let min_x = (mon_left + margin).min(full_max_x);
        let max_x = (mon_right - w - margin).max(min_x);
        let min_y = (mon_top + margin).min(full_max_y);
        let max_y = (mon_bottom - h - margin).max(min_y);

        let xs = build_axis_candidates(
            min_x,
            max_x,
            w,
            anchor_x,
            occupied.iter().map(|o| (i64::from(o.x), i64::from(o.width))),
            gap,
        );
        let ys = build_axis_candidates(
            min_y,
            max_y,
            h,
            anchor_y,
            occupied
                .iter()
                .map(|o| (i64::from(o.y), i64::from(o.height))),
            gap,
        );

        let mut best: Option<(i128, i64, i64)> = None;
        for &cy in &ys {
            for &cx in &xs {
                if collides_with_any(cx, cy, w, h, occupied, gap) {
                    continue;
                }
                let dx = i128::from(cx - anchor_x);
                let dy = i128::from(cy - anchor_y);
                let dist_sq = dx * dx + dy * dy;
                match best {
                    None => best = Some((dist_sq, cx, cy)),
                    Some((best_dist, best_x, best_y)) => {
                        if (dist_sq, cy, cx) < (best_dist, best_y, best_x) {
                            best = Some((dist_sq, cx, cy));
                        }
                    }
                }
            }
        }

        if let Some((_, x, y)) = best {
            return OverlayPosition {
                x: x as i32,
                y: y as i32,
                width,
                height,
                target_area_logical,
            };
        }
    }

    let xs = build_axis_candidates(
        mon_left,
        full_max_x,
        w,
        anchor_x,
        occupied.iter().map(|o| (i64::from(o.x), i64::from(o.width))),
        0,
    );
    let ys = build_axis_candidates(
        mon_top,
        full_max_y,
        h,
        anchor_y,
        occupied
            .iter()
            .map(|o| (i64::from(o.y), i64::from(o.height))),
        0,
    );

    let mut fallback: Option<(i128, i128, i64, i64)> = None;
    for &cy in &ys {
        for &cx in &xs {
            let total_overlap: i128 = occupied
                .iter()
                .map(|o| i128::from(rect_overlap_area(cx, cy, w, h, *o)))
                .sum();
            let min_origin_dist_sq: i128 = occupied
                .iter()
                .map(|o| {
                    let dx = i128::from(cx - i64::from(o.x));
                    let dy = i128::from(cy - i64::from(o.y));
                    dx * dx + dy * dy
                })
                .min()
                .unwrap_or(i128::MAX);
            let neg_sep = -min_origin_dist_sq;
            match fallback {
                None => fallback = Some((total_overlap, neg_sep, cx, cy)),
                Some((bo, bs, bx, by)) => {
                    if (total_overlap, neg_sep, cy, cx) < (bo, bs, by, bx) {
                        fallback = Some((total_overlap, neg_sep, cx, cy));
                    }
                }
            }
        }
    }

    let (x, y) = fallback
        .map(|(_, _, x, y)| (x, y))
        .unwrap_or((mon_left, mon_top));

    OverlayPosition {
        x: x as i32,
        y: y as i32,
        width,
        height,
        target_area_logical,
    }
}

#[cfg(test)]
pub fn find_non_colliding_position(
    monitor: MonitorBounds,
    anchor: OverlayPosition,
    occupied: &[OverlayPosition],
    desired_width: u32,
    desired_height: u32,
    target_area_logical: Option<f64>,
) -> OverlayPosition {
    find_non_colliding_position_with_min(
        monitor,
        anchor,
        occupied,
        desired_width,
        desired_height,
        MIN_OVERLAY_WIDTH,
        MIN_OVERLAY_HEIGHT,
        target_area_logical,
    )
}

/// Computes compact (~half-area) dimensions for overflow slots (6th+ simultaneous window)
/// based on the primary slot's geometry and logical stage area.
pub fn compute_overflow_dimensions(primary: OverlayPosition) -> (u32, u32, f64) {
    let linear_scale = OVERFLOW_AREA_FACTOR.sqrt();
    let base_area = primary
        .target_area_logical
        .filter(|a| a.is_finite())
        .unwrap_or(DEFAULT_OVERLAY_AREA_LOGICAL);
    let overflow_area =
        (base_area * OVERFLOW_AREA_FACTOR).clamp(MIN_OVERFLOW_AREA_LOGICAL, MAX_OVERLAY_AREA_LOGICAL);
    let w = ((f64::from(primary.width) * linear_scale).round() as u32).max(MIN_OVERFLOW_WIDTH);
    let h = ((f64::from(primary.height) * linear_scale).round() as u32).max(MIN_OVERFLOW_HEIGHT);
    (w, h, overflow_area)
}

/// Resolves the spawn rectangle for `slot_index` given the user's optional saved
/// geometry for that slot, the primary anchor rect, currently occupied live rects,
/// and attached monitors.
///
/// Guarantees:
/// - Slots `0..=4` with a saved rect spawn right at their saved position/size whenever
///   it does not collide with any currently displayed window.
/// - If a saved slot collides with a currently displayed window (e.g. user previously
///   placed slot 0 and slot 1 on top of each other), it shifts cleanly to the nearest
///   non-colliding spot on the same monitor without altering the saved preference.
/// - Slots `5+` (overflow) are ~half-area and placed non-colliding on the same monitor.
pub fn resolve_spawn_rect_for_slot(
    slot_index: usize,
    saved_for_slot: Option<OverlayPosition>,
    primary_anchor: OverlayPosition,
    occupied: &[OverlayPosition],
    monitors: &[MonitorBounds],
) -> OverlayPosition {
    let is_overflow = slot_index >= MAX_REMEMBERED_SLOTS;
    let (min_w, min_h) = if is_overflow {
        (MIN_OVERFLOW_WIDTH, MIN_OVERFLOW_HEIGHT)
    } else {
        (MIN_OVERLAY_WIDTH, MIN_OVERLAY_HEIGHT)
    };

    if !is_overflow {
        if let Some(saved) = saved_for_slot {
            let preferred = clamp_overlay_to_monitors(Some(saved), monitors);
            if !collides_with_any(
                i64::from(preferred.x),
                i64::from(preferred.y),
                i64::from(preferred.width),
                i64::from(preferred.height),
                occupied,
                0,
            ) {
                return preferred;
            }
            let monitor = pick_monitor_for_rect(preferred, monitors);
            return find_non_colliding_position_with_min(
                monitor,
                preferred,
                occupied,
                preferred.width,
                preferred.height,
                min_w,
                min_h,
                preferred.target_area_logical,
            );
        }

        // Slot 0 with no saved file -> default top-right on primary monitor.
        if slot_index == 0 {
            let default_rect = clamp_overlay_to_monitors(None, monitors);
            if !collides_with_any(
                i64::from(default_rect.x),
                i64::from(default_rect.y),
                i64::from(default_rect.width),
                i64::from(default_rect.height),
                occupied,
                0,
            ) {
                return default_rect;
            }
            let monitor = pick_monitor_for_rect(default_rect, monitors);
            return find_non_colliding_position_with_min(
                monitor,
                default_rect,
                occupied,
                default_rect.width,
                default_rect.height,
                min_w,
                min_h,
                default_rect.target_area_logical,
            );
        }

        // Unsaved remembered slot (1..=4): start at primary's size on the same monitor,
        // placed non-colliding near primary until the user drags/resizes it.
        let monitor = pick_monitor_for_rect(primary_anchor, monitors);
        return find_non_colliding_position_with_min(
            monitor,
            primary_anchor,
            occupied,
            primary_anchor.width,
            primary_anchor.height,
            min_w,
            min_h,
            primary_anchor.target_area_logical,
        );
    }

    // Overflow slot (5+): half-area compact window placed non-colliding on the same monitor.
    let (ov_w, ov_h, ov_area) = compute_overflow_dimensions(primary_anchor);
    let monitor = pick_monitor_for_rect(primary_anchor, monitors);
    find_non_colliding_position_with_min(
        monitor,
        primary_anchor,
        occupied,
        ov_w,
        ov_h,
        min_w,
        min_h,
        Some(ov_area),
    )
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

/// Computes a new overlay rectangle preserving logical media stage area for a
/// given `aspect_ratio`, pinning the nearest monitor corner anchor.
pub fn compute_constant_area_overlay_rect_with_bounds(
    current: OverlayPosition,
    monitor: MonitorBounds,
    aspect_ratio: f64,
    scale_factor: f64,
    is_overflow: bool,
) -> OverlayPosition {
    let scale = if scale_factor.is_finite() && scale_factor > 0.25 {
        scale_factor
    } else {
        1.0
    };

    let (min_area, min_stage_w, min_stage_h, min_win_w, min_win_h) = if is_overflow {
        (
            MIN_OVERFLOW_AREA_LOGICAL,
            MIN_OVERFLOW_STAGE_WIDTH_LOGICAL,
            MIN_OVERFLOW_STAGE_HEIGHT_LOGICAL,
            MIN_OVERFLOW_WIDTH,
            MIN_OVERFLOW_HEIGHT,
        )
    } else {
        (
            MIN_OVERLAY_AREA_LOGICAL,
            MIN_STAGE_WIDTH_LOGICAL,
            MIN_STAGE_HEIGHT_LOGICAL,
            MIN_OVERLAY_WIDTH,
            MIN_OVERLAY_HEIGHT,
        )
    };

    let default_area = if is_overflow {
        DEFAULT_OVERLAY_AREA_LOGICAL * OVERFLOW_AREA_FACTOR
    } else {
        DEFAULT_OVERLAY_AREA_LOGICAL
    };

    let raw_area = current
        .target_area_logical
        .filter(|a| a.is_finite())
        .unwrap_or(default_area);
    let area = raw_area.clamp(min_area, MAX_OVERLAY_AREA_LOGICAL);

    let r = if aspect_ratio.is_finite() && aspect_ratio > 0.0 {
        aspect_ratio
    } else {
        16.0 / 9.0
    }
    .clamp(MIN_OVERLAY_ASPECT_RATIO, MAX_OVERLAY_ASPECT_RATIO);

    let mut stage_w = (area * r).sqrt();
    let mut stage_h = (area / r).sqrt();

    if stage_w < min_stage_w {
        stage_w = min_stage_w;
        stage_h = (stage_w / r).max(min_stage_h);
    }
    if stage_h < min_stage_h {
        stage_h = min_stage_h;
        stage_w = (stage_h * r).max(min_stage_w);
    }

    let chrome_phys = (OVERLAY_CHROME_HEIGHT_LOGICAL * scale).round();
    let mut stage_w_phys = stage_w * scale;
    let mut stage_h_phys = stage_h * scale;

    let max_w_phys =
        (f64::from(monitor.width) * MAX_MONITOR_FRACTION).max(f64::from(min_win_w));
    let max_stage_h_phys = ((f64::from(monitor.height) * MAX_MONITOR_FRACTION) - chrome_phys)
        .max(f64::from(min_win_h));
    let downscale = (max_w_phys / stage_w_phys)
        .min(max_stage_h_phys / stage_h_phys)
        .min(1.0);
    stage_w_phys *= downscale;
    stage_h_phys *= downscale;

    let new_w = (stage_w_phys.round() as u32).clamp(min_win_w, monitor.width.max(min_win_w));
    let new_h = ((stage_h_phys + chrome_phys).round() as u32)
        .clamp(min_win_h, monitor.height.max(min_win_h));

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
                let (width, height) =
                    sanitize_dimensions(pos.width, pos.height, MIN_OVERLAY_WIDTH, MIN_OVERLAY_HEIGHT);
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

    let (width, height) =
        sanitize_dimensions(raw.width, raw.height, MIN_OVERLAY_WIDTH, MIN_OVERLAY_HEIGHT);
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

pub fn read_extra_slots_from_path(path: &Path) -> HashMap<usize, OverlayPosition> {
    let Ok(contents) = fs::read_to_string(path) else {
        return HashMap::new();
    };
    let Ok(parsed) = serde_json::from_str::<HashMap<String, OverlayPosition>>(&contents) else {
        return HashMap::new();
    };
    parsed
        .into_iter()
        .filter_map(|(k, v)| {
            let idx = k.parse::<usize>().ok()?;
            (idx >= 1 && idx < MAX_REMEMBERED_SLOTS).then_some((idx, v))
        })
        .collect()
}

pub fn write_extra_slots_to_path(
    path: &Path,
    slots: &HashMap<usize, OverlayPosition>,
) -> io::Result<()> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)?;
    }
    let string_keyed: HashMap<String, OverlayPosition> = slots
        .iter()
        .filter(|(k, _)| **k >= 1 && **k < MAX_REMEMBERED_SLOTS)
        .map(|(k, v)| (k.to_string(), *v))
        .collect();
    let serialized = serde_json::to_string_pretty(&string_keyed)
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

pub(crate) fn collect_monitors_from_app(app: &AppHandle) -> Vec<MonitorBounds> {
    if let Some(main_window) = app.get_webview_window(MAIN_WINDOW_LABEL) {
        return collect_monitors_from_webview(&main_window);
    }
    if let Some(any_win) = app.webview_windows().into_values().next() {
        return collect_monitors_from_webview(&any_win);
    }
    Vec::new()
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
/// (Windows WebView2 is configured via `additionalBrowserArgs`).
pub fn configure_webview_autoplay(window: &WebviewWindow) {
    #[cfg(target_os = "linux")]
    {
        use webkit2gtk::{CacheModel, SettingsExt, WebContextExt, WebViewExt};

        let is_main = window.label() == MAIN_WINDOW_LABEL;
        let _ = window.with_webview(move |webview| {
            let inner = webview.inner();
            if let Some(ctx) = inner.context() {
                ctx.set_cache_model(CacheModel::DocumentViewer);
            }
            if let Some(settings) = inner.settings() {
                settings.set_media_playback_requires_user_gesture(false);
                settings.set_enable_webaudio(true);
                settings.set_enable_mediasource(true);
                settings.set_enable_page_cache(false);
                settings.set_enable_html5_database(false);
                settings.set_enable_back_forward_navigation_gestures(false);
                settings.set_enable_media_stream(is_main);
                settings.set_enable_webrtc(is_main);
            }
        });
    }

    #[cfg(not(target_os = "linux"))]
    {
        let _ = window;
    }
}

/// Configures platform-specific window hints so mapping/showing the overlay
/// never steals keyboard focus from games, voice chats, or editors.
pub(crate) fn configure_overlay_no_focus_steal(window: &WebviewWindow) {
    #[cfg(target_os = "linux")]
    {
        use gtk::prelude::GtkWindowExt;

        let win = window.clone();
        let _ = window.run_on_main_thread(move || {
            if let Ok(gtk_win) = win.gtk_window() {
                gtk_win.set_focus_on_map(false);
            }
        });
    }

    #[cfg(not(target_os = "linux"))]
    {
        let _ = window;
    }
}

/// Applies overlay size and position best-effort so Wayland compositors (which
/// may reject or ignore `set_position`) never block displaying the overlay.
pub(crate) fn apply_position_best_effort(window: &WebviewWindow, pos: OverlayPosition) {
    #[cfg(target_os = "linux")]
    {
        let monitors = collect_monitors_from_webview(window);
        let monitor = pick_monitor_for_rect(pos, &monitors);
        if crate::layer_shell::configure_overlay(
            window,
            pos,
            Some(monitor),
            "media-share-overlay",
        ) {
            return;
        }
    }
    if let Err(err) = window.set_size(Size::Physical(PhysicalSize::new(pos.width, pos.height))) {
        eprintln!("[overlay] Ignoring non-fatal set_size failure: {err}");
    }
    if let Err(err) = window.set_position(Position::Physical(PhysicalPosition::new(pos.x, pos.y))) {
        eprintln!("[overlay] Ignoring non-fatal set_position failure (expected on Wayland): {err}");
    }
}

/// Returns true when overlay windows are mapped as Wayland layer-shell surfaces
/// (always on top without X11). Windows/X11 always return false.
pub fn is_layer_shell_active() -> bool {
    #[cfg(target_os = "linux")]
    {
        crate::layer_shell::is_active()
    }
    #[cfg(not(target_os = "linux"))]
    {
        false
    }
}

/// Probes layer-shell support once during app setup (GTK main thread).
pub fn init_linux_layer_shell() {
    #[cfg(target_os = "linux")]
    {
        if is_wayland_session() {
            let supported = crate::layer_shell::probe_support();
            if supported {
                eprintln!("[overlay] Wayland layer-shell supported - overlays will stay above other windows");
            } else {
                eprintln!("[overlay] Wayland layer-shell not supported by compositor - using regular windows");
            }
        }
    }
}

/// Shows the overlay window without activating/stealing focus from the currently
/// active desktop application, keeping it always-on-top and user-draggable.
pub(crate) fn show_overlay_without_focus(window: &WebviewWindow) -> Result<(), String> {
    show_overlay_without_focus_ex(window, false)
}

/// Shows a click-through overlay window without stealing focus and enables
/// cursor pass-through on the UI thread strictly after the window is shown.
pub(crate) fn show_click_through_overlay_without_focus(
    window: &WebviewWindow,
) -> Result<(), String> {
    show_overlay_without_focus_ex(window, true)
}

fn show_overlay_without_focus_ex(
    window: &WebviewWindow,
    ignore_cursor_events: bool,
) -> Result<(), String> {
    configure_overlay_no_focus_steal(window);

    #[cfg(target_os = "windows")]
    {
        use windows_sys::Win32::Foundation::HWND;
        use windows_sys::Win32::UI::WindowsAndMessaging::{
            GetForegroundWindow, GetWindowLongW, SetForegroundWindow, SetWindowLongW, SetWindowPos,
            ShowWindow, GWL_EXSTYLE, HWND_TOPMOST, SWP_FRAMECHANGED, SWP_NOACTIVATE, SWP_NOMOVE,
            SWP_NOSIZE, SWP_SHOWWINDOW, SW_SHOWNOACTIVATE, WS_EX_NOACTIVATE, WS_EX_TOOLWINDOW,
        };

        let win = window.clone();
        window
            .run_on_main_thread(move || {
                if let Ok(raw_hwnd) = win.hwnd() {
                    let hwnd = raw_hwnd.0 as HWND;
                    let prev_foreground = unsafe { GetForegroundWindow() };
                    if ignore_cursor_events {
                        unsafe {
                            let ex_style = GetWindowLongW(hwnd, GWL_EXSTYLE);
                            let target_style =
                                ex_style | (WS_EX_NOACTIVATE | WS_EX_TOOLWINDOW) as i32;
                            if target_style != ex_style {
                                SetWindowLongW(hwnd, GWL_EXSTYLE, target_style);
                            }
                            ShowWindow(hwnd, SW_SHOWNOACTIVATE);
                        }
                        let webview: &tauri::Webview = win.as_ref();
                        let _ = webview.show();
                        let _ = win.set_ignore_cursor_events(true);
                        unsafe {
                            SetWindowPos(
                                hwnd,
                                HWND_TOPMOST,
                                0,
                                0,
                                0,
                                0,
                                SWP_NOMOVE
                                    | SWP_NOSIZE
                                    | SWP_NOACTIVATE
                                    | SWP_SHOWWINDOW
                                    | SWP_FRAMECHANGED,
                            );
                            if !prev_foreground.is_null()
                                && prev_foreground != hwnd
                                && GetForegroundWindow() == hwnd
                            {
                                SetForegroundWindow(prev_foreground);
                            }
                        }
                    } else {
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
                        let webview: &tauri::Webview = win.as_ref();
                        let _ = webview.show();
                    }
                } else {
                    let _ = win.show();
                    if ignore_cursor_events {
                        let _ = win.set_ignore_cursor_events(true);
                    }
                }
            })
            .map_err(|err| format!("Failed to schedule overlay show on main thread: {err}"))?;
        return Ok(());
    }

    #[cfg(not(target_os = "windows"))]
    {
        window
            .show()
            .map_err(|err| format!("Failed to show overlay window: {err}"))?;
        if ignore_cursor_events {
            let _ = window.set_ignore_cursor_events(true);
        }
        Ok(())
    }
}

/// Hides a window cleanly across platforms, forcing Win32 `SW_HIDE` on the UI thread on Windows.
pub(crate) fn hide_window_platform(window: &WebviewWindow) -> Result<(), String> {
    #[cfg(target_os = "windows")]
    {
        use windows_sys::Win32::Foundation::HWND;
        use windows_sys::Win32::UI::WindowsAndMessaging::{ShowWindow, SW_HIDE};

        let win = window.clone();
        window
            .run_on_main_thread(move || {
                if let Ok(raw_hwnd) = win.hwnd() {
                    let hwnd = raw_hwnd.0 as HWND;
                    // SAFETY: `hwnd` is a valid top-level window handle owned by this Tauri window,
                    // executed on the owning Win32 UI thread via `run_on_main_thread`.
                    unsafe {
                        ShowWindow(hwnd, SW_HIDE);
                    }
                }
                let _ = win.hide();
            })
            .map_err(|err| format!("Failed to schedule overlay hide on main thread: {err}"))?;
        return Ok(());
    }

    #[cfg(not(target_os = "windows"))]
    {
        window
            .hide()
            .map_err(|err| format!("Failed to hide overlay window: {err}"))
    }
}

/// Checks real native window visibility across platforms.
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

fn read_live_rect_or_fallback(
    app: &AppHandle,
    label: &str,
    fallback: OverlayPosition,
) -> OverlayPosition {
    let Some(win) = app.get_webview_window(label) else {
        return fallback;
    };
    let Ok(size) = win.outer_size() else {
        return fallback;
    };
    let reported_pos = win.outer_position().ok().map(|p| (p.x, p.y));
    merge_overlay_geometry_update(
        Some(fallback),
        reported_pos,
        (size.width, size.height),
        is_wayland_session(),
    )
    .unwrap_or(fallback)
}

fn create_overlay_window(
    app: &AppHandle,
    label: &str,
    rect: OverlayPosition,
    is_overflow: bool,
) -> Result<WebviewWindow, String> {
    let (min_w, min_h) = if is_overflow {
        (MIN_OVERFLOW_WIDTH, MIN_OVERFLOW_HEIGHT)
    } else {
        (MIN_OVERLAY_WIDTH, MIN_OVERLAY_HEIGHT)
    };

    let builder = WebviewWindowBuilder::new(
        app,
        label,
        WebviewUrl::App("index.html?window=overlay".into()),
    )
    .title("Media Share Overlay")
    .inner_size(f64::from(rect.width), f64::from(rect.height))
    .min_inner_size(f64::from(min_w), f64::from(min_h))
    .resizable(true)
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
        .map_err(|err| format!("Failed to create overlay window '{label}': {err}"))?;

    configure_webview_autoplay(&window);
    configure_overlay_no_focus_steal(&window);
    let _ = window.set_always_on_top(true);
    let _ = window.set_skip_taskbar(true);
    let ui_scale = crate::ui_scale::current_scale(app);
    let _ = window.set_zoom(ui_scale);
    apply_position_best_effort(&window, rect);

    Ok(window)
}

/// Creates `OverlayState` early (before windows are created), loading persisted
/// geometries for slot 0 and slots 1..=4.
pub fn create_initial_overlay_state() -> Option<OverlayState> {
    let config_dir = crate::quick_send::resolve_app_config_dir()?;
    let position_path = config_dir.join(OVERLAY_POSITION_FILE);
    let slots_path = config_dir.join(OVERLAY_SLOTS_FILE);
    let initial_primary = read_position_from_path(&position_path);
    let initial_extra = read_extra_slots_from_path(&slots_path);
    Some(OverlayState::new(
        position_path,
        slots_path,
        initial_primary,
        initial_extra,
    ))
}

/// Initializes managed overlay state and configures WebView autoplay on `main`.
/// Media overlay windows themselves are created lazily on demand to keep idle RAM minimal.
pub fn init_overlay(app: &AppHandle) -> tauri::Result<()> {
    let initial_primary = if let Some(state) = app.try_state::<OverlayState>() {
        state.saved_slot(0)
    } else {
        let config_dir = app.path().app_config_dir()?;
        let position_path = config_dir.join(OVERLAY_POSITION_FILE);
        let slots_path = config_dir.join(OVERLAY_SLOTS_FILE);
        let initial_primary = read_position_from_path(&position_path);
        let initial_extra = read_extra_slots_from_path(&slots_path);
        app.manage(OverlayState::new(
            position_path,
            slots_path,
            initial_primary,
            initial_extra,
        ));
        initial_primary
    };

    if let Some(main_window) = app.get_webview_window(MAIN_WINDOW_LABEL) {
        configure_webview_autoplay(&main_window);
    }

    if initial_primary.is_none() {
        let monitors = collect_monitors_from_app(app);
        let mut clamped = clamp_overlay_to_monitors(None, &monitors);
        let ui_scale = crate::ui_scale::current_scale(app);
        clamped =
            crate::ui_scale::rescale_overlay_for_ui_scale(clamped, 1.0, ui_scale, &monitors);
        if let Some(state) = app.try_state::<OverlayState>() {
            state.set_saved_slot(0, clamped, false);
        }
    }

    Ok(())
}

/// Applies the given WebView zoom to all currently open media overlay windows.
pub(crate) fn apply_zoom_to_all_overlays(app: &AppHandle, scale: f64) -> Result<(), String> {
    let labels = app
        .try_state::<OverlayState>()
        .map(|s| s.active_window_labels())
        .unwrap_or_default();

    for label in labels {
        if let Some(window) = app.get_webview_window(&label) {
            window
                .set_zoom(scale)
                .map_err(|err| format!("Failed to apply UI scale to '{label}' window: {err}"))?;
        }
    }
    Ok(())
}

/// Rescales all remembered overlay slot rectangles (`0..=4`) and any currently
/// open overlay windows when the global UI scale changes.
pub(crate) fn apply_ui_scale_transition(app: &AppHandle, old_scale: f64, new_scale: f64) {
    let Some(state) = app.try_state::<OverlayState>() else {
        return;
    };
    let monitors = collect_monitors_from_app(app);

    for slot_idx in 0..MAX_REMEMBERED_SLOTS {
        if let Some(saved) = state.saved_slot(slot_idx) {
            let clamped = clamp_overlay_to_monitors(Some(saved), &monitors);
            let next = crate::ui_scale::rescale_overlay_for_ui_scale(
                clamped, old_scale, new_scale, &monitors,
            );
            state.set_saved_slot(slot_idx, next, false);
        }
    }
    if let Some(primary) = state.saved_slot(0) {
        let _ = state.persist_primary_now(primary);
    }
    let _ = state.persist_extra_slots_now();

    let live_updates: Vec<(String, OverlayPosition)> = {
        let mut slots = state
            .active_slots
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        let mut updates = Vec::new();
        for (label, slot) in slots.iter_mut() {
            if let Some(pre) = slot.pre_mini_rect {
                slot.pre_mini_rect = Some(crate::ui_scale::rescale_overlay_for_ui_scale(
                    pre, old_scale, new_scale, &monitors,
                ));
            }
            if slot.mini_mode {
                let mini_w = ((f64::from(slot.rect.width) * (new_scale / old_scale)).round().max(1.0)) as u32;
                let mini_h = ((f64::from(slot.rect.height) * (new_scale / old_scale)).round().max(1.0)) as u32;
                let next = OverlayPosition {
                    x: slot.rect.x,
                    y: slot.rect.y,
                    width: mini_w,
                    height: mini_h,
                    target_area_logical: slot.rect.target_area_logical,
                };
                slot.rect = next;
                slot.last_programmatic_rect = Some((next, Instant::now()));
                updates.push((label.clone(), next));
            } else {
                let next = crate::ui_scale::rescale_overlay_for_ui_scale(
                    slot.rect, old_scale, new_scale, &monitors,
                );
                slot.rect = next;
                slot.last_programmatic_rect = Some((next, Instant::now()));
                updates.push((label.clone(), next));
            }
        }
        updates
    };

    for (label, rect) in live_updates {
        if let Some(win) = app.get_webview_window(&label) {
            apply_position_best_effort(&win, rect);
        }
    }
}

/// Pure guard ensuring mini-mode and overflow (6th+) overlay geometries are never
/// persisted to disk (`overlay_position.json` / `overlay_slots.json`).
pub fn should_persist_slot_geometry(slot_index: usize, mini_mode: bool) -> bool {
    !mini_mode && slot_index < MAX_REMEMBERED_SLOTS
}

/// Computes compact mini-mode logical dimensions `(width, height)` preserving
/// the clip's aspect ratio (landscape, square, portrait) with a constant stage area.
pub fn compute_mini_dimensions_for_aspect(aspect_ratio: f64) -> (u32, u32) {
    const MINI_TARGET_STAGE_AREA: f64 = 20_000.0;
    const MINI_CHROME_HEIGHT_LOGICAL: f64 = 26.0;
    let r = if aspect_ratio.is_finite() && aspect_ratio > 0.0 {
        aspect_ratio
    } else {
        16.0 / 9.0
    }
    .clamp(MIN_OVERLAY_ASPECT_RATIO, MAX_OVERLAY_ASPECT_RATIO);

    let mut stage_w = (MINI_TARGET_STAGE_AREA * r).sqrt().clamp(110.0, 260.0);
    let stage_h = (stage_w / r).clamp(80.0, 260.0);
    stage_w = (stage_h * r).clamp(110.0, 260.0);
    let total_h = stage_h + MINI_CHROME_HEIGHT_LOGICAL;
    (stage_w.round() as u32, total_h.round() as u32)
}

/// Locks a manual resize rectangle `next` to preserve `aspect_ratio` for the
/// media stage (excluding chrome and optional Vote Skip extra height).
#[allow(clippy::too_many_arguments)]
pub fn lock_resize_to_aspect(
    previous: OverlayPosition,
    next: OverlayPosition,
    aspect_ratio: f64,
    chrome_phys: f64,
    extra_phys: f64,
    min_w: u32,
    min_h: u32,
    monitor: Option<MonitorBounds>,
) -> OverlayPosition {
    let r = if aspect_ratio.is_finite() && aspect_ratio > 0.0 {
        aspect_ratio
    } else {
        16.0 / 9.0
    }
    .clamp(MIN_OVERLAY_ASPECT_RATIO, MAX_OVERLAY_ASPECT_RATIO);
    let overhead = chrome_phys + extra_phys;
    let dw = next.width.abs_diff(previous.width);
    let dh = next.height.abs_diff(previous.height);

    let (mut locked_w, mut locked_h) = if dw >= dh {
        let w = f64::from(next.width.max(min_w));
        let h = (w / r + overhead).round().max(f64::from(min_h));
        (w, h)
    } else {
        let h = f64::from(next.height.max(min_h));
        let stage_h = (h - overhead).max(1.0);
        let w = (stage_h * r).round().max(f64::from(min_w));
        (w, h)
    };

    if let Some(mon) = monitor {
        let max_w = f64::from(mon.width.max(min_w));
        let max_h = f64::from(mon.height.max(min_h));
        if locked_w > max_w {
            locked_w = max_w;
            locked_h = (locked_w / r + overhead).round().max(f64::from(min_h));
        }
        if locked_h > max_h {
            locked_h = max_h;
            let stage_h = (locked_h - overhead).max(1.0);
            locked_w = (stage_h * r).round().clamp(f64::from(min_w), max_w);
        }
    }

    let final_w = locked_w.round().max(1.0) as u32;
    let final_h = locked_h.round().max(1.0) as u32;

    let mut x = if next.x != previous.x {
        let prev_right = i64::from(previous.x) + i64::from(previous.width);
        (prev_right - i64::from(final_w)) as i32
    } else {
        next.x
    };
    let mut y = if next.y != previous.y {
        let prev_bottom = i64::from(previous.y) + i64::from(previous.height);
        (prev_bottom - i64::from(final_h)) as i32
    } else {
        next.y
    };

    if let Some(mon) = monitor {
        let min_x = i64::from(mon.x);
        let max_x = (i64::from(mon.x) + i64::from(mon.width) - i64::from(final_w)).max(min_x);
        let min_y = i64::from(mon.y);
        let max_y = (i64::from(mon.y) + i64::from(mon.height) - i64::from(final_h)).max(min_y);
        x = i64::from(x).clamp(min_x, max_x) as i32;
        y = i64::from(y).clamp(min_y, max_y) as i32;
    }

    OverlayPosition {
        x,
        y,
        width: final_w,
        height: final_h,
        target_area_logical: next.target_area_logical,
    }
}

/// Computes the compact mini-mode overlay rectangle in physical pixels while
/// keeping the top-right corner anchored inside `monitor`.
pub fn compute_mini_overlay_rect(
    current: OverlayPosition,
    monitor: MonitorBounds,
    mini_width_logical: u32,
    mini_height_logical: u32,
    scale_factor: f64,
) -> OverlayPosition {
    let scale = if scale_factor.is_finite() && scale_factor > 0.25 {
        scale_factor
    } else {
        1.0
    };
    let w_logical = mini_width_logical.max(80);
    let h_logical = mini_height_logical.max(60);
    let width = ((f64::from(w_logical) * scale).round() as u32)
        .max(1)
        .min(monitor.width.max(1));
    let height = ((f64::from(h_logical) * scale).round() as u32)
        .max(1)
        .min(monitor.height.max(1));

    let right = i64::from(current.x) + i64::from(current.width);
    let top = i64::from(current.y);
    let min_x = i64::from(monitor.x);
    let max_x = (i64::from(monitor.x) + i64::from(monitor.width) - i64::from(width)).max(min_x);
    let min_y = i64::from(monitor.y);
    let max_y = (i64::from(monitor.y) + i64::from(monitor.height) - i64::from(height)).max(min_y);

    OverlayPosition {
        x: (right - i64::from(width)).clamp(min_x, max_x) as i32,
        y: top.clamp(min_y, max_y) as i32,
        width,
        height,
        target_area_logical: current.target_area_logical,
    }
}

/// Returns a copy of `rect` with the transient bottom dock height subtracted so
/// persisted geometry and `pre_mini_rect` never include temporary Vote Skip dock height.
pub fn strip_extra_height_from_rect(
    rect: OverlayPosition,
    extra_height_logical: u32,
    effective_scale: f64,
) -> OverlayPosition {
    let clamped_extra = extra_height_logical.min(MAX_OVERLAY_EXTRA_HEIGHT_LOGICAL);
    if clamped_extra == 0 {
        return rect;
    }
    let scale = if effective_scale.is_finite() && effective_scale > 0.25 {
        effective_scale
    } else {
        1.0
    };
    let extra_phys = (f64::from(clamped_extra) * scale).round() as u32;
    OverlayPosition {
        x: rect.x,
        y: rect.y,
        width: rect.width,
        height: rect.height.saturating_sub(extra_phys).max(1),
        target_area_logical: rect.target_area_logical,
    }
}

/// Computes the new overlay rectangle when changing the transient bottom dock
/// extra height from `prev_extra_logical` to `next_extra_logical`. Keeps `x`, `y`,
/// and `width` unchanged except shifting `y` upward if needed so the dock stays
/// above the monitor work area's bottom edge.
pub fn compute_extra_height_rect(
    current: OverlayPosition,
    monitor: MonitorBounds,
    prev_extra_logical: u32,
    next_extra_logical: u32,
    effective_scale: f64,
) -> Option<OverlayPosition> {
    let prev_clamped = prev_extra_logical.min(MAX_OVERLAY_EXTRA_HEIGHT_LOGICAL);
    let next_clamped = next_extra_logical.min(MAX_OVERLAY_EXTRA_HEIGHT_LOGICAL);
    let delta_logical = i64::from(next_clamped) - i64::from(prev_clamped);
    if delta_logical == 0 {
        return None;
    }
    let scale = if effective_scale.is_finite() && effective_scale > 0.25 {
        effective_scale
    } else {
        1.0
    };
    let delta_phys = (delta_logical as f64 * scale).round() as i64;
    if delta_phys == 0 {
        return None;
    }
    let new_h = (i64::from(current.height) + delta_phys)
        .max(1)
        .min(i64::from(monitor.height.max(1))) as u32;
    let mon_top = i64::from(monitor.y);
    let mon_bottom = mon_top + i64::from(monitor.height);
    let max_y = (mon_bottom - i64::from(new_h)).max(mon_top);
    let new_y = i64::from(current.y).clamp(mon_top, max_y) as i32;

    Some(OverlayPosition {
        x: current.x,
        y: new_y,
        width: current.width,
        height: new_h,
        target_area_logical: current.target_area_logical,
    })
}

fn remove_active_slot_from_state(state: &OverlayState, label: &str) -> bool {
    if let Ok(mut slots) = state.active_slots.lock() {
        if let Some(mut slot) = slots.remove(label) {
            slot.mini_mode = false;
            slot.pre_mini_rect = None;
            slot.extra_height_logical = 0;
            return true;
        }
    }
    false
}

/// Clears mini-mode state and removes any closed/destroyed overlay window from
/// `active_slots` so the next clip starts at the normal saved geometry.
pub fn handle_overlay_window_destroyed(app: &AppHandle, label: &str) {
    let Some(state) = app.try_state::<OverlayState>() else {
        return;
    };
    let _ = remove_active_slot_from_state(&state, label);
}

/// Adjusts the calling overlay window's transient extra bottom height (used by
/// the attached Vote Skip dock) without persisting the extra height to disk.
pub fn set_overlay_extra_height(
    app: &AppHandle,
    calling_window: &WebviewWindow,
    extra_logical_px: u32,
) -> Result<(), String> {
    let Some(state) = app.try_state::<OverlayState>() else {
        return Err("Overlay state is not initialized yet".to_string());
    };

    let label = calling_window.label().to_string();
    let monitors = collect_monitors_from_webview(calling_window);
    let raw_scale = calling_window.scale_factor().unwrap_or(1.0)
        * crate::ui_scale::current_scale(app);
    let scale = if raw_scale.is_finite() && raw_scale > 0.25 {
        raw_scale
    } else {
        1.0
    };

    let clamped_req = extra_logical_px.min(MAX_OVERLAY_EXTRA_HEIGHT_LOGICAL);
    let target_rect = {
        let mut slots = state
            .active_slots
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        let Some(slot) = slots.get_mut(&label) else {
            return Ok(());
        };
        let prev_extra = slot.extra_height_logical;
        if slot.mini_mode {
            slot.extra_height_logical = 0;
            return Ok(());
        }
        let next_extra = clamped_req;
        if next_extra == prev_extra {
            return Ok(());
        }
        let monitor = pick_monitor_for_rect(slot.rect, &monitors);
        let Some(next_rect) =
            compute_extra_height_rect(slot.rect, monitor, prev_extra, next_extra, scale)
        else {
            slot.extra_height_logical = next_extra;
            return Ok(());
        };
        slot.extra_height_logical = next_extra;
        slot.rect = next_rect;
        slot.last_programmatic_rect = Some((next_rect, Instant::now()));
        next_rect
    };

    apply_position_best_effort(calling_window, target_rect);
    Ok(())
}

/// Toggles transient mini mode on the calling overlay window without ever
/// overwriting the user's persisted geometry (`overlay_position.json` / `overlay_slots.json`).
pub fn set_overlay_mini_mode(
    app: &AppHandle,
    calling_window: &WebviewWindow,
    enabled: bool,
    width: Option<u32>,
    height: Option<u32>,
) -> Result<(), String> {
    let Some(state) = app.try_state::<OverlayState>() else {
        return Err("Overlay state is not initialized yet".to_string());
    };

    let label = calling_window.label().to_string();
    let monitors = collect_monitors_from_webview(calling_window);
    let raw_scale = calling_window.scale_factor().unwrap_or(1.0)
        * crate::ui_scale::current_scale(app);
    let scale = if raw_scale.is_finite() && raw_scale > 0.25 {
        raw_scale
    } else {
        1.0
    };

    let (target_rect, is_overflow) = {
        let mut slots = state
            .active_slots
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        let Some(slot) = slots.get_mut(&label) else {
            return Ok(());
        };
        let is_overflow = slot.slot_index >= MAX_REMEMBERED_SLOTS;

        if enabled {
            let live_current = if slot.mini_mode {
                slot.rect
            } else {
                let base_rect =
                    strip_extra_height_from_rect(slot.rect, slot.extra_height_logical, scale);
                slot.pre_mini_rect = Some(base_rect);
                slot.extra_height_logical = 0;
                base_rect
            };
            slot.mini_mode = true;
            let (mini_w, mini_h) = match (width, height) {
                (Some(w), Some(h)) => (w, h),
                _ => {
                    let chrome_phys = (OVERLAY_CHROME_HEIGHT_LOGICAL * scale).round();
                    let stage_h = (f64::from(live_current.height) - chrome_phys).max(1.0);
                    let fallback_aspect = f64::from(live_current.width) / stage_h;
                    let effective_aspect = slot.aspect_ratio.unwrap_or(fallback_aspect);
                    let (auto_w, auto_h) = compute_mini_dimensions_for_aspect(effective_aspect);
                    (width.unwrap_or(auto_w), height.unwrap_or(auto_h))
                }
            };
            let monitor = pick_monitor_for_rect(live_current, &monitors);
            let mini_rect = compute_mini_overlay_rect(live_current, monitor, mini_w, mini_h, scale);
            slot.rect = mini_rect;
            slot.last_programmatic_rect = Some((mini_rect, Instant::now()));
            (Some(mini_rect), is_overflow)
        } else {
            slot.mini_mode = false;
            let restore = slot.pre_mini_rect.take();
            if let Some(rect) = restore {
                slot.rect = rect;
                slot.last_programmatic_rect = Some((rect, Instant::now()));
            }
            (restore, is_overflow)
        }
    };

    if let Some(rect) = target_rect {
        if enabled {
            let _ = calling_window.set_min_size(Some(Size::Physical(PhysicalSize::new(
                rect.width,
                rect.height,
            ))));
            apply_position_best_effort(calling_window, rect);
        } else {
            apply_position_best_effort(calling_window, rect);
            let (min_w, min_h) = if is_overflow {
                (MIN_OVERFLOW_WIDTH, MIN_OVERFLOW_HEIGHT)
            } else {
                (MIN_OVERLAY_WIDTH, MIN_OVERLAY_HEIGHT)
            };
            let _ = calling_window.set_min_size(Some(Size::Logical(tauri::LogicalSize::new(
                f64::from(min_w),
                f64::from(min_h),
            ))));
        }
    } else if !enabled {
        let (min_w, min_h) = if is_overflow {
            (MIN_OVERFLOW_WIDTH, MIN_OVERFLOW_HEIGHT)
        } else {
            (MIN_OVERLAY_WIDTH, MIN_OVERLAY_HEIGHT)
        };
        let _ = calling_window.set_min_size(Some(Size::Logical(tauri::LogicalSize::new(
            f64::from(min_w),
            f64::from(min_h),
        ))));
    }

    Ok(())
}

/// Handles `WindowEvent::Moved` and `WindowEvent::Resized` for overlay windows.
///
/// - Ignores OS echoes of our own programmatic spawn / aspect-ratio placement so
///   collision-avoidance shifts never overwrite the user's saved slot coordinates.
/// - For manual user drags/resizes on slots `0..=4`: updates live rect AND persists
///   the new position & size for that slot (`overlay_position.json` / `overlay_slots.json`),
///   allowing the user to drag windows freely anywhere while displayed.
/// - For slots `5+` (overflow): updates live in-memory rect only (never persisted).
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

    let label = window.label().to_string();
    let wayland = is_wayland_session();

    let monitors = collect_monitors_from_app(&window.app_handle());
    let mut apply_locked_rect: Option<OverlayPosition> = None;

    let persist_update: Option<(usize, OverlayPosition)> = {
        let mut slots = state
            .active_slots
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        let Some(slot) = slots.get_mut(&label) else {
            return;
        };

        let previous = slot.rect;
        let Some(mut next) = merge_overlay_geometry_update(
            Some(previous),
            reported_pos,
            (size.width, size.height),
            wayland,
        ) else {
            return;
        };

        let is_programmatic_echo = slot.last_programmatic_rect.is_some_and(|(prog, at)| {
            at.elapsed() <= Duration::from_millis(PROGRAMMATIC_CHANGE_GRACE_MS)
                && prog.width.abs_diff(next.width) <= PROGRAMMATIC_CHANGE_TOLERANCE_PX
                && prog.height.abs_diff(next.height) <= PROGRAMMATIC_CHANGE_TOLERANCE_PX
                && (wayland
                    || (prog.x.abs_diff(next.x) <= PROGRAMMATIC_CHANGE_TOLERANCE_PX
                        && prog.y.abs_diff(next.y) <= PROGRAMMATIC_CHANGE_TOLERANCE_PX))
        });

        if is_programmatic_echo {
            slot.rect = next;
            return;
        }

        // Genuine user move or resize -> clear programmatic grace marker.
        slot.last_programmatic_rect = None;

        let raw_scale = window.scale_factor().unwrap_or(1.0)
            * crate::ui_scale::current_scale(&window.app_handle());
        let scale = if raw_scale.is_finite() && raw_scale > 0.25 {
            raw_scale
        } else {
            1.0
        };
        let extra_logical = slot.extra_height_logical;

        let size_changed = previous.width != next.width || previous.height != next.height;
        if size_changed && !slot.mini_mode {
            let chrome_phys = (OVERLAY_CHROME_HEIGHT_LOGICAL * scale).round();
            let extra_phys = (f64::from(extra_logical) * scale).round();
            let is_overflow = slot.slot_index >= MAX_REMEMBERED_SLOTS;
            let (min_w_log, min_h_log) = if is_overflow {
                (MIN_OVERFLOW_WIDTH, MIN_OVERFLOW_HEIGHT)
            } else {
                (MIN_OVERLAY_WIDTH, MIN_OVERLAY_HEIGHT)
            };
            let min_w_phys = (f64::from(min_w_log) * scale).round().max(1.0) as u32;
            let min_h_phys = (f64::from(min_h_log) * scale).round().max(1.0) as u32;
            let fallback_stage_h = (f64::from(previous.height) - chrome_phys - extra_phys).max(1.0);
            let aspect = slot
                .aspect_ratio
                .unwrap_or_else(|| f64::from(previous.width) / fallback_stage_h);
            let monitor = if monitors.is_empty() {
                None
            } else {
                Some(pick_monitor_for_rect(next, &monitors))
            };
            let locked = lock_resize_to_aspect(
                previous,
                next,
                aspect,
                chrome_phys,
                extra_phys,
                min_w_phys,
                min_h_phys,
                monitor,
            );
            if locked.width.abs_diff(next.width) > 1 || locked.height.abs_diff(next.height) > 1 {
                next = locked;
                slot.last_programmatic_rect = Some((next, Instant::now()));
                apply_locked_rect = Some(next);
            }

            let min_stage_h = if is_overflow {
                MIN_OVERFLOW_STAGE_HEIGHT_LOGICAL
            } else {
                MIN_STAGE_HEIGHT_LOGICAL
            };
            let min_area = if is_overflow {
                MIN_OVERFLOW_AREA_LOGICAL
            } else {
                MIN_OVERLAY_AREA_LOGICAL
            };
            let stage_w_logical = f64::from(next.width) / scale;
            let stage_h_logical =
                (f64::from(next.height) - chrome_phys - extra_phys).max(min_stage_h * scale) / scale;
            let new_area =
                (stage_w_logical * stage_h_logical).clamp(min_area, MAX_OVERLAY_AREA_LOGICAL);
            next.target_area_logical = Some(new_area);
        }

        if previous == next {
            return;
        }

        slot.rect = next;
        if should_persist_slot_geometry(slot.slot_index, slot.mini_mode) {
            let persisted = strip_extra_height_from_rect(next, extra_logical, scale);
            Some((slot.slot_index, persisted))
        } else {
            None
        }
    };

    if let Some(locked_rect) = apply_locked_rect {
        if let Some(wv) = window.app_handle().get_webview_window(&label) {
            apply_position_best_effort(&wv, locked_rect);
        }
    }

    if let Some((slot_index, next)) = persist_update {
        state.set_saved_slot(slot_index, next, true);
    }
}

/// Returns the persisted slot-0 overlay position (clamped to currently attached monitors).
pub fn get_overlay_position(app: &AppHandle) -> Option<OverlayPosition> {
    let state = app.try_state::<OverlayState>()?;
    let saved = state.saved_slot(0)?;

    let monitors = collect_monitors_from_app(app);
    if !monitors.is_empty() {
        return Some(clamp_overlay_to_monitors(Some(saved), &monitors));
    }

    Some(saved)
}

/// Moves an overlay window by a CSS-pixel delta (used by the custom pointer
/// drag handler on Wayland layer-shell where compositor-driven window moves do
/// not exist). Updates the live slot, persists remembered slots and pushes the
/// new margins to the layer surface.
pub fn move_overlay_window_by(
    app: &AppHandle,
    window: &WebviewWindow,
    delta_x_css: f64,
    delta_y_css: f64,
) -> Result<(), String> {
    if !delta_x_css.is_finite() || !delta_y_css.is_finite() {
        return Ok(());
    }
    let Some(state) = app.try_state::<OverlayState>() else {
        return Err("Overlay state is not initialized yet".to_string());
    };
    let raw_scale = window.scale_factor().unwrap_or(1.0)
        * crate::ui_scale::current_scale(app);
    let scale = if raw_scale.is_finite() && raw_scale > 0.25 {
        raw_scale
    } else {
        1.0
    };
    let dx = (delta_x_css * scale).round() as i32;
    let dy = (delta_y_css * scale).round() as i32;
    if dx == 0 && dy == 0 {
        return Ok(());
    }

    let monitors = collect_monitors_from_webview(window);
    let label = window.label().to_string();
    let (moved_rect, saved_slot) = {
        let mut slots = state
            .active_slots
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        let Some(slot) = slots.get_mut(&label) else {
            return Ok(());
        };
        let candidate = OverlayPosition {
            x: slot.rect.x.saturating_add(dx),
            y: slot.rect.y.saturating_add(dy),
            width: slot.rect.width,
            height: slot.rect.height,
            target_area_logical: slot.rect.target_area_logical,
        };
        let clamped = if monitors.is_empty() {
            candidate
        } else {
            clamp_overlay_to_monitors(Some(candidate), &monitors)
        };
        if clamped == slot.rect {
            return Ok(());
        }
        slot.rect = clamped;
        // Suppress the echoed Configure/Moved event generated by the margin
        // update so it is not mistaken for a compositor-driven move.
        slot.last_programmatic_rect = Some((clamped, Instant::now()));
        let saved = if should_persist_slot_geometry(slot.slot_index, slot.mini_mode) {
            let persisted = strip_extra_height_from_rect(clamped, slot.extra_height_logical, scale);
            Some((slot.slot_index, persisted))
        } else {
            None
        };
        (clamped, saved)
    };

    if let Some((slot_index, rect)) = saved_slot {
        state.set_saved_slot(slot_index, rect, true);
    }
    if let Some(win) = app.get_webview_window(&label) {
        apply_position_best_effort(&win, moved_rect);
    }
    Ok(())
}

/// Clamps, applies, and persists an explicit slot-0 overlay position.
pub fn save_overlay_position(
    app: &AppHandle,
    pos: OverlayPosition,
) -> Result<OverlayPosition, String> {
    let Some(state) = app.try_state::<OverlayState>() else {
        return Err("Overlay state is not initialized yet".to_string());
    };
    let slot0_is_mini = state
        .active_slots
        .lock()
        .ok()
        .is_some_and(|slots| slots.values().any(|s| s.slot_index == 0 && s.mini_mode));
    if slot0_is_mini {
        return Ok(state.saved_slot(0).unwrap_or(pos));
    }
    let monitors = collect_monitors_from_app(app);
    let mut clamped = clamp_overlay_to_monitors(Some(pos), &monitors);

    if clamped.target_area_logical.is_none() {
        if let Some(prev) = state.saved_slot(0) {
            if prev.width == clamped.width && prev.height == clamped.height {
                clamped.target_area_logical = prev.target_area_logical;
            }
        }
    }

    let live_slot0 = {
        let mut slots = state
            .active_slots
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        slots
            .values_mut()
            .find(|s| s.slot_index == 0)
            .map(|slot| {
                let extra_logical = slot.extra_height_logical;
                slot.last_programmatic_rect = Some((clamped, Instant::now()));
                (slot.window_label.clone(), extra_logical)
            })
    };

    if let Some((label, extra_logical)) = live_slot0 {
        if let Some(win) = app.get_webview_window(&label) {
            let live_rect = if extra_logical > 0 {
                let raw_scale = win.scale_factor().unwrap_or(1.0)
                    * crate::ui_scale::current_scale(app);
                let scale = if raw_scale.is_finite() && raw_scale > 0.25 {
                    raw_scale
                } else {
                    1.0
                };
                let monitor = pick_monitor_for_rect(clamped, &monitors);
                compute_extra_height_rect(clamped, monitor, 0, extra_logical, scale)
                    .unwrap_or(clamped)
            } else {
                clamped
            };
            if let Ok(mut slots) = state.active_slots.lock() {
                if let Some(slot) = slots.get_mut(&label) {
                    slot.rect = live_rect;
                    slot.last_programmatic_rect = Some((live_rect, Instant::now()));
                }
            }
            apply_position_best_effort(&win, live_rect);
        }
    }

    state
        .persist_primary_now(clamped)
        .map_err(|err| format!("Failed to persist overlay position: {err}"))?;

    Ok(clamped)
}

/// Resizes the calling overlay window to match the given media aspect ratio while
/// maintaining constant logical stage area, avoiding collisions with all other active
/// overlays on the same monitor, and never overwriting user-saved coordinates on collision shifts.
pub fn resize_overlay_for_aspect(
    app: &AppHandle,
    calling_window: &WebviewWindow,
    media_width: u32,
    media_height: u32,
) -> Result<(), String> {
    if media_width == 0 || media_height == 0 {
        return Err("Media dimensions must be greater than zero".to_string());
    }

    let Some(state) = app.try_state::<OverlayState>() else {
        return Err("Overlay state is not initialized yet".to_string());
    };

    let label = calling_window.label().to_string();
    let (slot_index, current_rect, extra_height_logical, other_rects) = {
        let slots = state
            .active_slots
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        let Some(slot) = slots.get(&label) else {
            return Ok(());
        };
        if slot.mini_mode {
            return Ok(());
        }
        let others: Vec<(String, OverlayPosition)> = slots
            .iter()
            .filter(|(k, _)| k.as_str() != label.as_str())
            .map(|(k, s)| (k.clone(), s.rect))
            .collect();
        (slot.slot_index, slot.rect, slot.extra_height_logical, others)
    };

    let is_overflow = slot_index >= MAX_REMEMBERED_SLOTS;
    let monitors = collect_monitors_from_webview(calling_window);
    let raw_scale = calling_window.scale_factor().unwrap_or(1.0)
        * crate::ui_scale::current_scale(app);
    let scale_factor = if raw_scale.is_finite() && raw_scale > 0.25 {
        raw_scale
    } else {
        1.0
    };
    let aspect_ratio = f64::from(media_width) / f64::from(media_height);

    let live_current = read_live_rect_or_fallback(app, &label, current_rect);
    let video_current = strip_extra_height_from_rect(live_current, extra_height_logical, scale_factor);
    let live_others: Vec<OverlayPosition> = other_rects
        .into_iter()
        .map(|(other_label, fallback)| read_live_rect_or_fallback(app, &other_label, fallback))
        .collect();

    let monitor = pick_monitor_for_rect(video_current, &monitors);
    let mut next = compute_constant_area_overlay_rect_with_bounds(
        video_current,
        monitor,
        aspect_ratio,
        scale_factor,
        is_overflow,
    );

    if extra_height_logical > 0 {
        let extra_phys = (f64::from(extra_height_logical.min(MAX_OVERLAY_EXTRA_HEIGHT_LOGICAL))
            * scale_factor)
            .round() as u32;
        next.height = next
            .height
            .saturating_add(extra_phys)
            .min(monitor.height.max(1));
        let mon_top = i64::from(monitor.y);
        let mon_bottom = mon_top + i64::from(monitor.height);
        let max_y = (mon_bottom - i64::from(next.height)).max(mon_top);
        next.y = i64::from(next.y).clamp(mon_top, max_y) as i32;
    }

    if collides_with_any(
        i64::from(next.x),
        i64::from(next.y),
        i64::from(next.width),
        i64::from(next.height),
        &live_others,
        0,
    ) {
        let (min_w, min_h) = if is_overflow {
            (MIN_OVERFLOW_WIDTH, MIN_OVERFLOW_HEIGHT)
        } else {
            (MIN_OVERLAY_WIDTH, MIN_OVERLAY_HEIGHT)
        };
        next = find_non_colliding_position_with_min(
            monitor,
            live_current,
            &live_others,
            next.width,
            next.height,
            min_w,
            min_h,
            next.target_area_logical,
        );
    }

    if let Ok(mut slots) = state.active_slots.lock() {
        if let Some(slot) = slots.get_mut(&label) {
            slot.rect = next;
            slot.aspect_ratio =
                Some(aspect_ratio.clamp(MIN_OVERLAY_ASPECT_RATIO, MAX_OVERLAY_ASPECT_RATIO));
            slot.last_programmatic_rect = Some((next, Instant::now()));
        }
    }

    apply_position_best_effort(calling_window, next);
    Ok(())
}

/// Returns the current/pending playback and audio state for the calling overlay
/// window. Called by `OverlayWindow.tsx` strictly after `listen()` is ready.
pub fn get_overlay_window_state(
    app: &AppHandle,
    calling_window: &WebviewWindow,
) -> OverlayWindowInitState {
    let label = calling_window.label().to_string();

    let Some(state) = app.try_state::<OverlayState>() else {
        return OverlayWindowInitState {
            window_label: label,
            is_primary: true,
            prepare_payload: None,
            start_payload: None,
            clock_offset_ms: None,
            volume: None,
            muted: None,
            video_volume: None,
            muted_clip_ids: None,
            tone: None,
            personal_max_video_duration_sec: None,
        };
    };

    let (is_primary, prepare_payload, start_payload, clock_offset_ms) = {
        let slots = state
            .active_slots
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        if let Some(slot) = slots.get(&label) {
            (
                slot.slot_index == 0,
                slot.pending_prepare.clone(),
                slot.pending_start.as_ref().map(|(p, _)| p.clone()),
                slot.pending_start.as_ref().map(|(_, offset)| *offset),
            )
        } else {
            (false, None, None, None)
        }
    };

    let last_audio = state
        .last_audio
        .lock()
        .ok()
        .and_then(|g| g.clone());

    OverlayWindowInitState {
        window_label: label,
        is_primary,
        prepare_payload,
        start_payload,
        clock_offset_ms,
        volume: last_audio.as_ref().map(|a| a.volume),
        muted: last_audio.as_ref().map(|a| a.muted),
        video_volume: last_audio.as_ref().and_then(|a| a.video_volume),
        muted_clip_ids: last_audio.as_ref().and_then(|a| a.muted_clip_ids.clone()),
        tone: last_audio.as_ref().and_then(|a| a.tone),
        personal_max_video_duration_sec: last_audio
            .as_ref()
            .and_then(|a| a.personal_max_video_duration_sec),
    }
}

/// Lazily spawns an overlay window in the lowest available slot index (`0, 1, 2, ...`)
/// immediately alongside any already-playing clips.
///
/// MUST be invoked off the main UI thread (see `commands::show_overlay`) because
/// `WebviewWindowBuilder::build()` deadlocks on Windows if called on the UI thread.
pub fn show_overlay(app: &AppHandle, payload: serde_json::Value) -> Result<(), String> {
    let Some(state) = app.try_state::<OverlayState>() else {
        return Err("Overlay state is not initialized yet".to_string());
    };

    let entry_id = payload
        .get("queueEntryId")
        .and_then(|v| v.as_str())
        .map(ToString::to_string)
        .unwrap_or_else(|| "default".to_string());

    let monitors = collect_monitors_from_app(app);
    let saved_primary = state.saved_slot(0);
    let clamped_primary = clamp_overlay_to_monitors(saved_primary, &monitors);

    enum TargetSelection {
        ReuseExisting {
            label: String,
            rect: OverlayPosition,
        },
        SpawnNew {
            label: String,
            slot_index: usize,
            existing_slots: Vec<(String, usize, OverlayPosition)>,
        },
    }

    let selection = {
        let mut slots = state
            .active_slots
            .lock()
            .unwrap_or_else(|e| e.into_inner());

        if let Some(existing) = slots.values_mut().find(|s| s.queue_entry_id == entry_id) {
            existing.pending_prepare = Some(payload.clone());
            TargetSelection::ReuseExisting {
                label: existing.window_label.clone(),
                rect: existing.rect,
            }
        } else {
            // Find lowest free slot index (0, 1, 2, ...).
            let mut slot_index = 0usize;
            while slots.values().any(|s| s.slot_index == slot_index) {
                slot_index += 1;
            }

            let seq = state.next_window_seq.fetch_add(1, Ordering::Relaxed) + 1;
            let label = format!("{OVERLAY_DYNAMIC_LABEL_PREFIX}s{slot_index}_{seq}");

            let existing_slots: Vec<(String, usize, OverlayPosition)> = slots
                .iter()
                .map(|(k, s)| (k.clone(), s.slot_index, s.rect))
                .collect();

            // Reserve slot immediately so concurrent show_overlay calls never pick the same slot.
            slots.insert(
                label.clone(),
                ActiveOverlaySlot {
                    window_label: label.clone(),
                    slot_index,
                    queue_entry_id: entry_id.clone(),
                    rect: clamped_primary,
                    last_programmatic_rect: Some((clamped_primary, Instant::now())),
                    pending_prepare: Some(payload.clone()),
                    pending_start: None,
                    mini_mode: false,
                    pre_mini_rect: None,
                    extra_height_logical: 0,
                    aspect_ratio: None,
                },
            );

            TargetSelection::SpawnNew {
                label,
                slot_index,
                existing_slots,
            }
        }
    };

    let (target_label, target_window, final_rect, was_newly_created) = match selection {
        TargetSelection::ReuseExisting { label, rect } => {
            let win = app
                .get_webview_window(&label)
                .ok_or_else(|| format!("Overlay window '{label}' is not available"))?;
            (label, win, rect, false)
        }
        TargetSelection::SpawnNew {
            label,
            slot_index,
            existing_slots,
        } => {
            let mut live_primary = clamped_primary;
            let mut occupied_rects = Vec::with_capacity(existing_slots.len());
            for (other_label, other_idx, fallback) in existing_slots {
                let live = read_live_rect_or_fallback(app, &other_label, fallback);
                if other_idx == 0 {
                    live_primary = live;
                }
                occupied_rects.push(live);
            }

            let saved_for_slot = state.saved_slot(slot_index);
            let placed = resolve_spawn_rect_for_slot(
                slot_index,
                saved_for_slot,
                live_primary,
                &occupied_rects,
                &monitors,
            );

            if let Ok(mut slots) = state.active_slots.lock() {
                if let Some(slot) = slots.get_mut(&label) {
                    slot.rect = placed;
                    slot.last_programmatic_rect = Some((placed, Instant::now()));
                }
            }

            let is_overflow = slot_index >= MAX_REMEMBERED_SLOTS;
            match create_overlay_window(app, &label, placed, is_overflow) {
                Ok(win) => (label, win, placed, true),
                Err(err) => {
                    if let Ok(mut slots) = state.active_slots.lock() {
                        slots.remove(&label);
                    }
                    return Err(err);
                }
            }
        }
    };

    if let Ok(mut slots) = state.active_slots.lock() {
        if let Some(slot) = slots.get_mut(&target_label) {
            slot.last_programmatic_rect = Some((final_rect, Instant::now()));
        }
    }

    if !was_newly_created {
        apply_position_best_effort(&target_window, final_rect);
        let _ = target_window.set_always_on_top(true);
        let _ = target_window.set_skip_taskbar(true);
    }

    show_overlay_without_focus(&target_window)?;

    if let Some(last) = state.last_audio.lock().ok().and_then(|g| g.clone()) {
        let _ = app.emit_to(
            &target_label,
            OVERLAY_COMMAND_EVENT,
            &OverlayCommandEvent::SetAudio {
                volume: last.volume,
                muted: last.muted,
                video_volume: last.video_volume,
                muted_clip_ids: last.muted_clip_ids,
                tone: last.tone,
                personal_max_video_duration_sec: last.personal_max_video_duration_sec,
            },
        );
    }

    let prepare_event = OverlayCommandEvent::Prepare { payload };
    let _ = app.emit_to(&target_label, OVERLAY_COMMAND_EVENT, &prepare_event);

    Ok(())
}

/// Stops, immediately hides, and destroys either the specific overlay window
/// playing `expected_entry_id`, or ALL active overlay windows when `None`.
pub fn hide_overlay(app: &AppHandle, expected_entry_id: Option<String>) -> Result<(), String> {
    let Some(state) = app.try_state::<OverlayState>() else {
        return Ok(());
    };

    let labels_to_destroy: Vec<String> = match expected_entry_id {
        Some(expected) => {
            let mut slots = state
                .active_slots
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            let matched: Vec<String> = slots
                .iter()
                .filter(|(_, s)| s.queue_entry_id == expected)
                .map(|(k, _)| k.clone())
                .collect();
            for label in &matched {
                if let Some(mut removed) = slots.remove(label) {
                    removed.mini_mode = false;
                    removed.pre_mini_rect = None;
                    removed.extra_height_logical = 0;
                }
            }
            matched
        }
        None => {
            let mut slots = state
                .active_slots
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            let all: Vec<String> = slots.keys().cloned().collect();
            for slot in slots.values_mut() {
                slot.mini_mode = false;
                slot.pre_mini_rect = None;
                slot.extra_height_logical = 0;
            }
            slots.clear();
            all
        }
    };

    for label in labels_to_destroy {
        let _ = app.emit_to(&label, OVERLAY_COMMAND_EVENT, &OverlayCommandEvent::Stop);
        if let Some(win) = app.get_webview_window(&label) {
            let _ = hide_window_platform(&win);
        }
        schedule_window_destroy(app.clone(), label);
    }

    Ok(())
}

/// Routes an `OverlayCommandEvent` to the matching live overlay window(s).
pub fn send_overlay_command(
    app: &AppHandle,
    command: OverlayCommandEvent,
) -> Result<(), String> {
    let Some(state) = app.try_state::<OverlayState>() else {
        return Ok(());
    };

    match &command {
        OverlayCommandEvent::SetAudio {
            volume,
            muted,
            video_volume,
            muted_clip_ids,
            tone,
            personal_max_video_duration_sec,
        } => {
            if let Ok(mut guard) = state.last_audio.lock() {
                *guard = Some(LastAudioState {
                    volume: *volume,
                    muted: *muted,
                    video_volume: *video_volume,
                    muted_clip_ids: muted_clip_ids.clone(),
                    tone: *tone,
                    personal_max_video_duration_sec: *personal_max_video_duration_sec,
                });
            }
            for label in state.active_window_labels() {
                let _ = app.emit_to(&label, OVERLAY_COMMAND_EVENT, &command);
            }
            Ok(())
        }
        OverlayCommandEvent::VoteSkipState { .. } => {
            for label in state.active_window_labels() {
                let _ = app.emit_to(&label, OVERLAY_COMMAND_EVENT, &command);
            }
            Ok(())
        }
        OverlayCommandEvent::Start {
            payload,
            clock_offset_ms,
        } => {
            let entry_id = payload.get("queueEntryId").and_then(|v| v.as_str());
            let target_label = {
                let mut slots = state
                    .active_slots
                    .lock()
                    .unwrap_or_else(|e| e.into_inner());
                if let Some(id) = entry_id {
                    slots
                        .values_mut()
                        .find(|s| s.queue_entry_id == id)
                        .map(|slot| {
                            slot.pending_start = Some((payload.clone(), *clock_offset_ms));
                            slot.window_label.clone()
                        })
                } else {
                    slots
                        .values_mut()
                        .find(|s| s.slot_index == 0)
                        .map(|slot| {
                            slot.pending_start = Some((payload.clone(), *clock_offset_ms));
                            slot.window_label.clone()
                        })
                }
            };

            if let Some(label) = target_label {
                let _ = app.emit_to(&label, OVERLAY_COMMAND_EVENT, &command);
            }
            Ok(())
        }
        OverlayCommandEvent::Prepare { payload } => {
            let entry_id = payload.get("queueEntryId").and_then(|v| v.as_str());
            let target_label = {
                let mut slots = state
                    .active_slots
                    .lock()
                    .unwrap_or_else(|e| e.into_inner());
                entry_id.and_then(|id| {
                    slots
                        .values_mut()
                        .find(|s| s.queue_entry_id == id)
                        .map(|slot| {
                            slot.pending_prepare = Some(payload.clone());
                            slot.window_label.clone()
                        })
                })
            };

            if let Some(label) = target_label {
                let _ = app.emit_to(&label, OVERLAY_COMMAND_EVENT, &command);
            }
            Ok(())
        }
        OverlayCommandEvent::Stop => {
            for label in state.active_window_labels() {
                let _ = app.emit_to(&label, OVERLAY_COMMAND_EVENT, &command);
            }
            Ok(())
        }
        OverlayCommandEvent::LiveChunk { stream_id, .. }
        | OverlayCommandEvent::LiveStop { stream_id } => {
            let target_label = {
                let slots = state
                    .active_slots
                    .lock()
                    .unwrap_or_else(|e| e.into_inner());
                slots
                    .values()
                    .find(|s| s.queue_entry_id == *stream_id)
                    .map(|slot| slot.window_label.clone())
            };
            if let Some(label) = target_label {
                let _ = app.emit_to(&label, OVERLAY_COMMAND_EVENT, &command);
            }
            Ok(())
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn primary_1080p() -> MonitorBounds {
        MonitorBounds {
            x: 0,
            y: 0,
            width: 1920,
            height: 1080,
            is_primary: true,
        }
    }

    fn is_inside_monitor(rect: OverlayPosition, monitor: MonitorBounds) -> bool {
        let rx = i64::from(rect.x);
        let ry = i64::from(rect.y);
        let mx = i64::from(monitor.x);
        let my = i64::from(monitor.y);
        rx >= mx
            && ry >= my
            && rx + i64::from(rect.width) <= mx + i64::from(monitor.width)
            && ry + i64::from(rect.height) <= my + i64::from(monitor.height)
    }

    #[test]
    fn recognizes_dynamic_overlay_labels() {
        assert!(is_overlay_window_label("overlay"));
        assert!(is_overlay_window_label("overlay_s0_1"));
        assert!(is_overlay_window_label("overlay_s4_99"));
        assert!(!is_overlay_window_label("main"));
        assert!(!is_overlay_window_label("chat_overlay_1"));
        assert!(!is_overlay_window_label("toast_overlay_1"));
        assert!(!is_overlay_window_label("overlay_"));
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
    fn remembered_slot_uses_saved_position_when_free() {
        let monitor = primary_1080p();
        let slot0 = default_overlay_position(monitor);
        let saved_slot1 = OverlayPosition {
            x: 40,
            y: 600,
            width: 360,
            height: 240,
            target_area_logical: Some(80_000.0),
        };
        let spawned = resolve_spawn_rect_for_slot(1, Some(saved_slot1), slot0, &[slot0], &[monitor]);
        assert_eq!(spawned, saved_slot1);
    }

    #[test]
    fn remembered_slot_saved_on_top_of_active_window_shifts_without_colliding() {
        let monitor = primary_1080p();
        let slot0 = OverlayPosition {
            x: 200,
            y: 200,
            width: 420,
            height: 260,
            target_area_logical: Some(100_000.0),
        };
        // User saved slot 1 at the exact same spot as slot 0.
        let saved_slot1 = slot0;
        let spawned = resolve_spawn_rect_for_slot(1, Some(saved_slot1), slot0, &[slot0], &[monitor]);

        assert!(is_inside_monitor(spawned, monitor));
        assert!(!collides_with_any(
            i64::from(spawned.x),
            i64::from(spawned.y),
            i64::from(spawned.width),
            i64::from(spawned.height),
            &[slot0],
            0
        ));
        assert_eq!(spawned.width, saved_slot1.width);
        assert_eq!(spawned.height, saved_slot1.height);
    }

    #[test]
    fn sixth_window_overflow_is_half_area_and_non_colliding() {
        let monitor = primary_1080p();
        let slot0 = OverlayPosition {
            x: 1920 - 420 - 24,
            y: 24,
            width: 420,
            height: 260,
            target_area_logical: Some(100_000.0),
        };
        let mut occupied = vec![slot0];
        for slot_idx in 1..MAX_REMEMBERED_SLOTS {
            let next = resolve_spawn_rect_for_slot(slot_idx, None, slot0, &occupied, &[monitor]);
            assert!(is_inside_monitor(next, monitor));
            occupied.push(next);
        }

        let overflow = resolve_spawn_rect_for_slot(5, None, slot0, &occupied, &[monitor]);
        assert!(is_inside_monitor(overflow, monitor));
        assert!(!collides_with_any(
            i64::from(overflow.x),
            i64::from(overflow.y),
            i64::from(overflow.width),
            i64::from(overflow.height),
            &occupied,
            0
        ));
        assert_eq!(overflow.target_area_logical, Some(50_000.0));
        assert!(overflow.width < slot0.width);
        assert!(overflow.height < slot0.height);
    }

    #[test]
    fn additional_windows_stay_on_same_secondary_monitor_with_negative_coords() {
        let left_monitor = MonitorBounds {
            x: -1920,
            y: 0,
            width: 1920,
            height: 1080,
            is_primary: false,
        };
        let first = OverlayPosition {
            x: -1920 + 1920 - 420 - 24,
            y: 24,
            width: 420,
            height: 260,
            target_area_logical: None,
        };
        let second =
            resolve_spawn_rect_for_slot(1, None, first, &[first], &[left_monitor, primary_1080p()]);
        assert!(is_inside_monitor(second, left_monitor));
        assert!(!collides_with_any(
            i64::from(second.x),
            i64::from(second.y),
            i64::from(second.width),
            i64::from(second.height),
            &[first],
            0
        ));
    }

    #[test]
    fn full_monitor_fallback_stays_within_bounds() {
        let small = MonitorBounds {
            x: 0,
            y: 0,
            width: 500,
            height: 300,
            is_primary: true,
        };
        let first = default_overlay_position(small);
        let second = find_non_colliding_position(small, first, &[first], 420, 260, None);
        assert!(is_inside_monitor(second, small));
    }

    #[test]
    fn mini_mode_never_persists_slot_geometry() {
        assert!(should_persist_slot_geometry(0, false));
        assert!(should_persist_slot_geometry(4, false));
        assert!(!should_persist_slot_geometry(5, false));
        for slot_idx in 0..=6 {
            assert!(!should_persist_slot_geometry(slot_idx, true));
        }
    }

    #[test]
    fn mini_overlay_rect_anchors_top_right_and_respects_scale() {
        let monitor = primary_1080p();
        let current = OverlayPosition {
            x: 1920 - 420 - 24,
            y: 24,
            width: 420,
            height: 260,
            target_area_logical: Some(100_000.0),
        };
        let mini = compute_mini_overlay_rect(
            current,
            monitor,
            DEFAULT_MINI_OVERLAY_WIDTH_LOGICAL,
            DEFAULT_MINI_OVERLAY_HEIGHT_LOGICAL,
            1.0,
        );
        assert_eq!(mini.width, 200);
        assert_eq!(mini.height, 126);
        assert_eq!(mini.x + mini.width as i32, current.x + current.width as i32);
        assert_eq!(mini.y, current.y);
        assert_eq!(mini.target_area_logical, Some(100_000.0));

        let mini_hidpi = compute_mini_overlay_rect(
            current,
            monitor,
            DEFAULT_MINI_OVERLAY_WIDTH_LOGICAL,
            DEFAULT_MINI_OVERLAY_HEIGHT_LOGICAL,
            1.5,
        );
        assert_eq!(mini_hidpi.width, 300);
        assert_eq!(mini_hidpi.height, 189);
        assert!(is_inside_monitor(mini_hidpi, monitor));
    }

    #[test]
    fn overlay_command_event_serde_supports_vote_skip_and_personal_duration() {
        let vote_json = serde_json::json!({
            "type": "vote_skip_state",
            "voteSkip": {
                "queueEntryId": "entry-1",
                "votes": 1,
                "required": 2
            }
        });
        let parsed: OverlayCommandEvent =
            serde_json::from_value(vote_json).expect("deserialize vote_skip_state");
        assert!(matches!(
            parsed,
            OverlayCommandEvent::VoteSkipState { vote_skip: Some(_) }
        ));
        let reencoded = serde_json::to_value(&parsed).expect("serialize vote_skip_state");
        assert_eq!(reencoded["type"], "vote_skip_state");
        assert_eq!(reencoded["voteSkip"]["queueEntryId"], "entry-1");

        let audio_json = serde_json::json!({
            "type": "set_audio",
            "volume": 0.7,
            "muted": false,
            "personalMaxVideoDurationSec": 30
        });
        let parsed_audio: OverlayCommandEvent =
            serde_json::from_value(audio_json).expect("deserialize set_audio");
        match parsed_audio {
            OverlayCommandEvent::SetAudio {
                personal_max_video_duration_sec,
                ..
            } => assert_eq!(personal_max_video_duration_sec, Some(30.0)),
            other => panic!("unexpected variant: {other:?}"),
        }

        let audio_clear_json = serde_json::json!({
            "type": "set_audio",
            "volume": 0.7,
            "muted": false,
            "personalMaxVideoDurationSec": null
        });
        let parsed_clear: OverlayCommandEvent =
            serde_json::from_value(audio_clear_json).expect("deserialize set_audio null");
        let reencoded_clear =
            serde_json::to_value(&parsed_clear).expect("serialize set_audio null");
        assert!(reencoded_clear.get("personalMaxVideoDurationSec").is_some());
        assert!(reencoded_clear["personalMaxVideoDurationSec"].is_null());
    }

    #[test]
    fn extra_height_grows_downward_clamps_to_monitor_and_strips_for_persistence() {
        let monitor = primary_1080p();
        let current = OverlayPosition {
            x: 100,
            y: 200,
            width: 420,
            height: 260,
            target_area_logical: Some(100_000.0),
        };

        // Grow by 40 logical px at 1.0x scale -> keeps x, y, width unchanged.
        let grown = compute_extra_height_rect(current, monitor, 0, 40, 1.0).expect("should grow");
        assert_eq!(grown.x, 100);
        assert_eq!(grown.y, 200);
        assert_eq!(grown.width, 420);
        assert_eq!(grown.height, 300);

        // Shrink back to 0 -> restores exact original height.
        let shrunk = compute_extra_height_rect(grown, monitor, 40, 0, 1.0).expect("should shrink");
        assert_eq!(shrunk, current);

        // No-op when unchanged.
        assert!(compute_extra_height_rect(current, monitor, 40, 40, 1.0).is_none());

        // Clamps extra_logical_px to 0..=160.
        let capped =
            compute_extra_height_rect(current, monitor, 0, 999, 1.0).expect("should clamp");
        assert_eq!(capped.height, current.height + MAX_OVERLAY_EXTRA_HEIGHT_LOGICAL);

        // Shifts y upward only when bottom would clip past monitor work area.
        let near_bottom = OverlayPosition {
            x: 100,
            y: 800,
            width: 420,
            height: 260,
            target_area_logical: None,
        };
        let clamped_bottom =
            compute_extra_height_rect(near_bottom, monitor, 0, 40, 1.0).expect("should shift y");
        assert_eq!(clamped_bottom.height, 300);
        assert_eq!(clamped_bottom.y, 780);
        assert_eq!(clamped_bottom.y + clamped_bottom.height as i32, 1080);

        // HiDPI 1.5x scaling and stripping extra height before persistence.
        let grown_hidpi =
            compute_extra_height_rect(current, monitor, 0, 40, 1.5).expect("hidpi grow");
        assert_eq!(grown_hidpi.height, 320);
        let stripped = strip_extra_height_from_rect(grown_hidpi, 40, 1.5);
        assert_eq!(stripped, current);
    }

    #[test]
    fn remove_active_slot_clears_slot_and_is_idempotent() {
        let tmp_dir = std::env::temp_dir().join(format!(
            "msc_overlay_destroy_test_{}",
            std::process::id()
        ));
        let state = OverlayState::new(
            tmp_dir.join("overlay_position.json"),
            tmp_dir.join("overlay_slots.json"),
            None,
            HashMap::new(),
        );
        let rect = OverlayPosition {
            x: 100,
            y: 100,
            width: 420,
            height: 260,
            target_area_logical: Some(100_000.0),
        };
        state.active_slots.lock().unwrap().insert(
            "overlay_s0_1".to_string(),
            ActiveOverlaySlot {
                window_label: "overlay_s0_1".to_string(),
                slot_index: 0,
                queue_entry_id: "entry-1".to_string(),
                rect,
                last_programmatic_rect: None,
                pending_prepare: None,
                pending_start: None,
                mini_mode: true,
                pre_mini_rect: Some(rect),
                extra_height_logical: 40,
                aspect_ratio: None,
            },
        );
        assert!(remove_active_slot_from_state(&state, "overlay_s0_1"));
        assert!(state.active_slots.lock().unwrap().is_empty());
        assert!(!remove_active_slot_from_state(&state, "overlay_s0_1"));
    }

    #[test]
    fn compute_mini_dimensions_preserves_video_aspect_ratio() {
        let (lw, lh) = compute_mini_dimensions_for_aspect(16.0 / 9.0);
        let (sw, sh) = compute_mini_dimensions_for_aspect(1.0);
        let (pw, ph) = compute_mini_dimensions_for_aspect(9.0 / 16.0);
        assert!(lw > lh.saturating_sub(26));
        assert_eq!(sw, sh.saturating_sub(26));
        assert!(pw < ph.saturating_sub(26));
    }

    #[test]
    fn lock_resize_to_aspect_tracks_dominant_axis() {
        let monitor = MonitorBounds {
            x: 0,
            y: 0,
            width: 1920,
            height: 1080,
            is_primary: true,
        };
        let prev = OverlayPosition {
            x: 100,
            y: 100,
            width: 320,
            height: 214,
            target_area_logical: None,
        };
        // Width-driven resize on 16:9
        let dragged_w = OverlayPosition {
            x: 100,
            y: 100,
            width: 640,
            height: 214,
            target_area_logical: None,
        };
        let locked_w =
            lock_resize_to_aspect(prev, dragged_w, 16.0 / 9.0, 34.0, 0.0, 200, 154, Some(monitor));
        assert_eq!(locked_w.width, 640);
        assert_eq!(locked_w.height, 394); // 360 + 34

        // Height-driven resize on 16:9
        let dragged_h = OverlayPosition {
            x: 100,
            y: 100,
            width: 320,
            height: 394,
            target_area_logical: None,
        };
        let locked_h =
            lock_resize_to_aspect(prev, dragged_h, 16.0 / 9.0, 34.0, 0.0, 200, 154, Some(monitor));
        assert_eq!(locked_h.height, 394);
        assert_eq!(locked_h.width, 640);
    }
}

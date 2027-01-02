use std::fs;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use tauri::{LogicalPosition, LogicalSize, Monitor, Position, Size, WebviewWindow};

use crate::config::{ensure_private_config_dir, rename_with_windows_retry};
use crate::security::{hydra_home_dir, is_reparse_or_symlink};

pub const WINDOW_STATE_FILE_NAME: &str = "window-state.json";
pub const MAX_WINDOW_STATE_BYTES: u64 = 16 * 1024;

pub const DEFAULT_WINDOW_WIDTH: f64 = 1280.0;
pub const DEFAULT_WINDOW_HEIGHT: f64 = 840.0;
pub const MIN_WINDOW_WIDTH: f64 = 900.0;
pub const MIN_WINDOW_HEIGHT: f64 = 600.0;
pub const MAX_WINDOW_WIDTH: f64 = 7680.0;
pub const MAX_WINDOW_HEIGHT: f64 = 4320.0;

const MAX_ABS_COORD: f64 = 100_000.0;
const MIN_VISIBLE_WIDTH: f64 = 200.0;
const MIN_VISIBLE_HEIGHT: f64 = 120.0;
const TITLEBAR_BAND_HEIGHT: f64 = 48.0;
const TITLEBAR_TOP_TOLERANCE: f64 = 8.0;
const MIN_RECORDABLE_LOGICAL_DIM: f64 = 100.0;
const WIN32_MINIMIZED_COORD_THRESHOLD: i32 = -30_000;
const DEBOUNCE_SAVE_DELAY: Duration = Duration::from_millis(300);
const RESTORE_SETTLE_WINDOW: Duration = Duration::from_millis(400);

#[cfg(target_os = "macos")]
pub(crate) const UNIX_O_NOFOLLOW: i32 = 0x0100;
#[cfg(all(target_os = "linux", any(target_arch = "x86_64", target_arch = "x86")))]
pub(crate) const UNIX_O_NOFOLLOW: i32 = 0o400000;
#[cfg(all(target_os = "linux", any(target_arch = "aarch64", target_arch = "arm")))]
pub(crate) const UNIX_O_NOFOLLOW: i32 = 0o100000;
#[cfg(all(
    unix,
    not(target_os = "macos"),
    not(all(
        target_os = "linux",
        any(
            target_arch = "x86_64",
            target_arch = "x86",
            target_arch = "aarch64",
            target_arch = "arm"
        )
    ))
))]
pub(crate) const UNIX_O_NOFOLLOW: i32 = 0;

static TMP_SEQ: AtomicU64 = AtomicU64::new(0);

/// Persisted non-sensitive main window geometry stored at `~/.hydra/desktop/window-state.json`.
/// All coordinates and dimensions are stored in scale-independent logical pixels so repeated
/// launches on Retina/HiDPI displays never drift in size or position.
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq)]
pub struct WindowState {
    pub width: f64,
    pub height: f64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub x: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub y: Option<f64>,
    #[serde(default)]
    pub maximized: bool,
}

impl Default for WindowState {
    fn default() -> Self {
        Self {
            width: DEFAULT_WINDOW_WIDTH,
            height: DEFAULT_WINDOW_HEIGHT,
            x: None,
            y: None,
            maximized: false,
        }
    }
}

/// Logical-coordinate representation of a display's usable work area.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct LogicalMonitorRect {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
}

/// Computed restore plan applied to the main window at startup.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct RestorePlan {
    pub width: f64,
    pub height: f64,
    pub x: Option<f64>,
    pub y: Option<f64>,
    pub center: bool,
    pub maximized: bool,
}

pub fn window_state_path(hydra_dir: &Path) -> PathBuf {
    hydra_dir.join("desktop").join(WINDOW_STATE_FILE_NAME)
}

pub fn physical_size_to_logical(width_px: u32, height_px: u32, scale_factor: f64) -> Option<(f64, f64)> {
    let scale = sanitize_scale_factor(scale_factor)?;
    if width_px == 0 || height_px == 0 {
        return None;
    }
    let w = (f64::from(width_px) / scale).round();
    let h = (f64::from(height_px) / scale).round();
    if !w.is_finite() || !h.is_finite() || w < MIN_RECORDABLE_LOGICAL_DIM || h < MIN_RECORDABLE_LOGICAL_DIM {
        return None;
    }
    Some((w, h))
}

pub fn physical_position_to_logical(x_px: i32, y_px: i32, scale_factor: f64) -> Option<(f64, f64)> {
    let scale = sanitize_scale_factor(scale_factor)?;
    let x = (f64::from(x_px) / scale).round();
    let y = (f64::from(y_px) / scale).round();
    if !x.is_finite() || !y.is_finite() || x.abs() > MAX_ABS_COORD || y.abs() > MAX_ABS_COORD {
        return None;
    }
    Some((x, y))
}

fn sanitize_scale_factor(scale_factor: f64) -> Option<f64> {
    if scale_factor.is_finite() && scale_factor > 0.1 && scale_factor <= 16.0 {
        Some(scale_factor)
    } else {
        None
    }
}

pub fn monitor_to_logical_rect(monitor: &Monitor) -> Option<LogicalMonitorRect> {
    let scale = sanitize_scale_factor(monitor.scale_factor())?;
    let wa = monitor.work_area();
    let width = (f64::from(wa.size.width) / scale).round();
    let height = (f64::from(wa.size.height) / scale).round();
    if !width.is_finite() || !height.is_finite() || width <= 0.0 || height <= 0.0 {
        return None;
    }
    let x = (f64::from(wa.position.x) / scale).round();
    let y = (f64::from(wa.position.y) / scale).round();
    if !x.is_finite() || !y.is_finite() {
        return None;
    }
    Some(LogicalMonitorRect {
        x,
        y,
        width,
        height,
    })
}

/// Validates and clamps a raw `WindowState`. Returns `None` if core dimensions are
/// corrupt/non-finite/non-positive so callers safely fall back to defaults.
pub fn normalize_window_state(raw: WindowState) -> Option<WindowState> {
    if !raw.width.is_finite() || !raw.height.is_finite() || raw.width <= 0.0 || raw.height <= 0.0 {
        return None;
    }
    let width = raw.width.round().clamp(MIN_WINDOW_WIDTH, MAX_WINDOW_WIDTH);
    let height = raw.height.round().clamp(MIN_WINDOW_HEIGHT, MAX_WINDOW_HEIGHT);
    let (x, y) = match (raw.x, raw.y) {
        (Some(xv), Some(yv))
            if xv.is_finite()
                && yv.is_finite()
                && xv.abs() <= MAX_ABS_COORD
                && yv.abs() <= MAX_ABS_COORD =>
        {
            (Some(xv.round()), Some(yv.round()))
        }
        _ => (None, None),
    };
    Some(WindowState {
        width,
        height,
        x,
        y,
        maximized: raw.maximized,
    })
}

fn overlap_span(a_start: f64, a_len: f64, b_start: f64, b_len: f64) -> f64 {
    let start = a_start.max(b_start);
    let end = (a_start + a_len).min(b_start + b_len);
    (end - start).max(0.0)
}

/// Returns the best matching monitor work area if the window's titlebar and sufficient
/// visible body (`>= 200x120`) lie inside at least one connected monitor.
pub fn find_visible_monitor(
    x: f64,
    y: f64,
    width: f64,
    height: f64,
    monitors: &[LogicalMonitorRect],
) -> Option<LogicalMonitorRect> {
    let mut best: Option<(f64, LogicalMonitorRect)> = None;
    for &mon in monitors {
        if mon.width <= 0.0 || mon.height <= 0.0 {
            continue;
        }
        let vis_w = overlap_span(x, width, mon.x, mon.width);
        let vis_h = overlap_span(y, height, mon.y, mon.height);
        let titlebar_vis_h = overlap_span(y, TITLEBAR_BAND_HEIGHT, mon.y, mon.height);
        let top_reachable = y >= mon.y - TITLEBAR_TOP_TOLERANCE
            && y <= mon.y + mon.height - MIN_VISIBLE_HEIGHT.min(mon.height);

        let min_req_w = MIN_VISIBLE_WIDTH.min(mon.width);
        let min_req_h = MIN_VISIBLE_HEIGHT.min(mon.height);
        if top_reachable && titlebar_vis_h >= 16.0 && vis_w >= min_req_w && vis_h >= min_req_h {
            let area = vis_w * vis_h;
            let is_better = match best {
                None => true,
                Some((best_area, _)) => area > best_area,
            };
            if is_better {
                best = Some((area, mon));
            }
        }
    }
    best.map(|(_, mon)| mon)
}

fn clamp_dimensions_to_monitor(width: f64, height: f64, monitor: Option<LogicalMonitorRect>) -> (f64, f64) {
    let Some(mon) = monitor else {
        return (width, height);
    };
    let max_w = mon.width.max(MIN_WINDOW_WIDTH);
    let max_h = mon.height.max(MIN_WINDOW_HEIGHT);
    (
        width.clamp(MIN_WINDOW_WIDTH, max_w),
        height.clamp(MIN_WINDOW_HEIGHT, max_h),
    )
}

/// Computes a safe restore plan against the currently attached displays.
/// When saved coordinates are off-screen (e.g. disconnected external display),
/// preserves validated dimensions and centers the window on the primary display.
pub fn compute_restore_plan(
    saved: WindowState,
    monitors: &[LogicalMonitorRect],
    primary_monitor: Option<LogicalMonitorRect>,
) -> Option<RestorePlan> {
    let norm = normalize_window_state(saved)?;
    if let (Some(x), Some(y)) = (norm.x, norm.y) {
        if let Some(matched) = find_visible_monitor(x, y, norm.width, norm.height, monitors) {
            let (w, h) = clamp_dimensions_to_monitor(norm.width, norm.height, Some(matched));
            return Some(RestorePlan {
                width: w,
                height: h,
                x: Some(x),
                y: Some(y),
                center: false,
                maximized: norm.maximized,
            });
        }
    }
    let fallback_mon = primary_monitor.or_else(|| monitors.first().copied());
    let (w, h) = clamp_dimensions_to_monitor(norm.width, norm.height, fallback_mon);
    Some(RestorePlan {
        width: w,
        height: h,
        x: None,
        y: None,
        center: true,
        maximized: norm.maximized,
    })
}

/// Safely reads and validates `window-state.json`. Missing, symlinked, or malformed files
/// degrade cleanly to `None` so startup never crashes.
pub fn read_window_state(path: &Path) -> Option<WindowState> {
    if let Some(parent) = path.parent() {
        let pmeta = fs::symlink_metadata(parent).ok()?;
        if is_reparse_or_symlink(&pmeta) || !pmeta.is_dir() {
            return None;
        }
    }
    let meta = fs::symlink_metadata(path).ok()?;
    if is_reparse_or_symlink(&meta) || !meta.is_file() || meta.len() > MAX_WINDOW_STATE_BYTES {
        return None;
    }

    #[cfg(unix)]
    let file = {
        use std::os::unix::fs::OpenOptionsExt;
        let mut opts = fs::OpenOptions::new();
        opts.read(true);
        if UNIX_O_NOFOLLOW != 0 {
            opts.custom_flags(UNIX_O_NOFOLLOW);
        }
        opts.open(path).ok()?
    };
    #[cfg(not(unix))]
    let file = fs::OpenOptions::new().read(true).open(path).ok()?;

    let fmeta = file.metadata().ok()?;
    if !fmeta.is_file() || fmeta.len() > MAX_WINDOW_STATE_BYTES {
        return None;
    }

    let mut raw_bytes = Vec::new();
    file.take(MAX_WINDOW_STATE_BYTES + 1)
        .read_to_end(&mut raw_bytes)
        .ok()?;
    if raw_bytes.len() as u64 > MAX_WINDOW_STATE_BYTES {
        return None;
    }
    let raw = String::from_utf8(raw_bytes).ok()?;
    let parsed: WindowState = serde_json::from_str(&raw).ok()?;
    normalize_window_state(parsed)
}

/// Atomically persists validated `WindowState` with `0700` private parent dirs and `0600`
/// file permissions (refusing symlinks/reparse points).
pub fn write_window_state(path: &Path, state: WindowState) -> Result<(), String> {
    let normalized =
        normalize_window_state(state).ok_or_else(|| "Invalid window state geometry".to_string())?;
    let parent = path
        .parent()
        .ok_or_else(|| "Window state path missing parent directory".to_string())?;
    if let Some(grandparent) = parent.parent() {
        ensure_private_config_dir(grandparent)?;
    }
    ensure_private_config_dir(parent)?;

    if let Ok(meta) = fs::symlink_metadata(path) {
        if is_reparse_or_symlink(&meta) {
            return Err(format!(
                "Refusing to overwrite symlink or reparse window state file '{}'",
                path.display()
            ));
        }
    }

    let serialized = serde_json::to_string_pretty(&normalized)
        .map_err(|e| format!("Serialize window state: {e}"))?;

    let stamp = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let seq = TMP_SEQ.fetch_add(1, Ordering::Relaxed);
    let tmp_path = parent.join(format!(
        ".window-state.json.tmp.{}.{seq}.{stamp}",
        std::process::id()
    ));

    #[cfg(unix)]
    let mut file = {
        use std::os::unix::fs::OpenOptionsExt;
        fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(0o600)
            .open(&tmp_path)
            .map_err(|e| format!("Create temp window state file '{}': {e}", tmp_path.display()))?
    };
    #[cfg(windows)]
    let mut file = {
        let f = crate::win_api::open_private_create_new_file(&tmp_path)
            .map_err(|e| format!("Create temp window state file '{}': {e}", tmp_path.display()))?;
        if let Err(e) = crate::win_api::apply_protected_dacl_to_file(&f) {
            drop(f);
            let _ = fs::remove_file(&tmp_path);
            return Err(e);
        }
        f
    };

    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        if let Err(e) = file.set_permissions(fs::Permissions::from_mode(0o600)) {
            drop(file);
            let _ = fs::remove_file(&tmp_path);
            return Err(format!("Set 0600 permissions on temp window state file: {e}"));
        }
    }

    if let Err(e) = file
        .write_all(serialized.as_bytes())
        .and_then(|()| file.write_all(b"\n"))
        .and_then(|()| file.sync_all())
    {
        drop(file);
        let _ = fs::remove_file(&tmp_path);
        return Err(format!("Write temp window state file: {e}"));
    }
    drop(file);

    if let Ok(meta) = fs::symlink_metadata(path) {
        if is_reparse_or_symlink(&meta) {
            let _ = fs::remove_file(&tmp_path);
            return Err(format!(
                "Refusing to replace symlink or reparse window state file '{}'",
                path.display()
            ));
        }
    }

    rename_with_windows_retry(&tmp_path, path).map_err(|e| {
        let _ = fs::remove_file(&tmp_path);
        format!("Atomically replace '{}': {e}", path.display())
    })?;

    Ok(())
}

#[derive(Debug)]
struct TrackerInner {
    state: WindowState,
    dirty: bool,
    generation: u64,
    persisted_generation: u64,
    debounce_running: bool,
    tracking_enabled: bool,
    suppress_until: Option<Instant>,
    closed: bool,
}

/// Manages debounced persistence of main window geometry with explicit flush on close/exit.
pub struct WindowStateTracker {
    path: Option<PathBuf>,
    debounce_delay: Duration,
    io_mu: Mutex<()>,
    inner: Mutex<TrackerInner>,
}

impl WindowStateTracker {
    pub fn new_default() -> Arc<Self> {
        let path = hydra_home_dir().ok().map(|dir| window_state_path(&dir));
        Self::new_with_path(path, DEBOUNCE_SAVE_DELAY)
    }

    pub fn new_with_path(path: Option<PathBuf>, debounce_delay: Duration) -> Arc<Self> {
        let initial = path
            .as_deref()
            .and_then(read_window_state)
            .unwrap_or_default();
        Arc::new(Self {
            path,
            debounce_delay,
            io_mu: Mutex::new(()),
            inner: Mutex::new(TrackerInner {
                state: initial,
                dirty: false,
                generation: 0,
                persisted_generation: 0,
                debounce_running: false,
                tracking_enabled: false,
                suppress_until: None,
                closed: false,
            }),
        })
    }

    /// Restores the saved window geometry onto `window` and then enables event tracking.
    pub fn restore_and_arm(self: &Arc<Self>, window: &WebviewWindow) {
        let saved = self.path.as_deref().and_then(read_window_state);
        if let Some(state) = saved {
            let monitors: Vec<LogicalMonitorRect> = window
                .available_monitors()
                .unwrap_or_default()
                .iter()
                .filter_map(monitor_to_logical_rect)
                .collect();
            let primary = window
                .primary_monitor()
                .ok()
                .flatten()
                .and_then(|m| monitor_to_logical_rect(&m));

            if let Some(plan) = compute_restore_plan(state, &monitors, primary) {
                let _ = window.set_size(Size::Logical(LogicalSize::new(plan.width, plan.height)));
                if plan.center {
                    let _ = window.center();
                } else if let (Some(x), Some(y)) = (plan.x, plan.y) {
                    let _ = window.set_position(Position::Logical(LogicalPosition::new(x, y)));
                }
                if plan.maximized {
                    let _ = window.maximize();
                }
                let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
                guard.state = WindowState {
                    width: plan.width,
                    height: plan.height,
                    x: plan.x,
                    y: plan.y,
                    maximized: plan.maximized,
                };
                guard.suppress_until = Some(Instant::now() + RESTORE_SETTLE_WINDOW);
            }
        }
        let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        guard.tracking_enabled = true;
    }

    fn is_tracking_ready(guard: &TrackerInner) -> bool {
        if !guard.tracking_enabled || guard.closed {
            return false;
        }
        if let Some(until) = guard.suppress_until {
            if Instant::now() < until {
                return false;
            }
        }
        true
    }

    /// Records a resize event (ignoring minimized/fullscreen/zero sizes and preserving
    /// non-maximized restore geometry when maximized).
    pub fn on_resized(
        self: &Arc<Self>,
        phys_w: u32,
        phys_h: u32,
        scale_factor: f64,
        is_maximized: bool,
        is_minimized: bool,
        is_fullscreen: bool,
    ) {
        if is_minimized || is_fullscreen {
            return;
        }
        let mut should_spawn = false;
        {
            let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
            if !Self::is_tracking_ready(&guard) {
                return;
            }
            if is_maximized {
                if !guard.state.maximized {
                    guard.state.maximized = true;
                    guard.dirty = true;
                    guard.generation = guard.generation.wrapping_add(1);
                    if !guard.debounce_running {
                        guard.debounce_running = true;
                        should_spawn = true;
                    }
                }
            } else {
                let Some((w, h)) = physical_size_to_logical(phys_w, phys_h, scale_factor) else {
                    return;
                };
                let next_w = w.clamp(MIN_WINDOW_WIDTH, MAX_WINDOW_WIDTH);
                let next_h = h.clamp(MIN_WINDOW_HEIGHT, MAX_WINDOW_HEIGHT);
                if guard.state.maximized
                    || (guard.state.width - next_w).abs() >= 1.0
                    || (guard.state.height - next_h).abs() >= 1.0
                {
                    guard.state.width = next_w;
                    guard.state.height = next_h;
                    guard.state.maximized = false;
                    guard.dirty = true;
                    guard.generation = guard.generation.wrapping_add(1);
                    if !guard.debounce_running {
                        guard.debounce_running = true;
                        should_spawn = true;
                    }
                }
            }
        }
        if should_spawn {
            self.spawn_debounce_writer();
        }
    }

    /// Records a move event (ignoring minimized/maximized/fullscreen events so restore
    /// position is preserved).
    pub fn on_moved(
        self: &Arc<Self>,
        phys_x: i32,
        phys_y: i32,
        scale_factor: f64,
        is_maximized: bool,
        is_minimized: bool,
        is_fullscreen: bool,
    ) {
        if is_minimized
            || is_maximized
            || is_fullscreen
            || phys_x <= WIN32_MINIMIZED_COORD_THRESHOLD
            || phys_y <= WIN32_MINIMIZED_COORD_THRESHOLD
        {
            return;
        }
        let Some((x, y)) = physical_position_to_logical(phys_x, phys_y, scale_factor) else {
            return;
        };
        let mut should_spawn = false;
        {
            let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
            if !Self::is_tracking_ready(&guard) {
                return;
            }
            if guard.state.x != Some(x) || guard.state.y != Some(y) {
                guard.state.x = Some(x);
                guard.state.y = Some(y);
                guard.dirty = true;
                guard.generation = guard.generation.wrapping_add(1);
                if !guard.debounce_running {
                    guard.debounce_running = true;
                    should_spawn = true;
                }
            }
        }
        if should_spawn {
            self.spawn_debounce_writer();
        }
    }

    fn persist_snapshot(&self, path: &Path, gen: u64, state: WindowState) {
        let _io_guard = self.io_mu.lock().unwrap_or_else(|e| e.into_inner());
        {
            let guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
            if gen < guard.persisted_generation
                || (gen == guard.persisted_generation && guard.persisted_generation > 0)
            {
                return;
            }
        }
        if write_window_state(path, state).is_ok() {
            let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
            if gen > guard.persisted_generation {
                guard.persisted_generation = gen;
            }
        }
    }

    /// Synchronously flushes any pending window geometry to disk (safe on window close or app exit).
    pub fn flush_now(&self) {
        let Some(ref path) = self.path else {
            return;
        };
        let to_write = {
            let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
            if !guard.dirty {
                return;
            }
            guard.dirty = false;
            (guard.generation, guard.state)
        };
        self.persist_snapshot(path, to_write.0, to_write.1);
    }

    /// Flushes and prevents further debounced writes during process shutdown.
    pub fn shutdown_and_flush(&self) {
        {
            let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
            guard.closed = true;
        }
        self.flush_now();
    }

    fn spawn_debounce_writer(self: &Arc<Self>) {
        let tracker = Arc::clone(self);
        let spawn_res = thread::Builder::new()
            .name("hydra-window-state-save".to_string())
            .spawn(move || loop {
                let start_gen = {
                    let guard = tracker.inner.lock().unwrap_or_else(|e| e.into_inner());
                    guard.generation
                };
                thread::sleep(tracker.debounce_delay);
                let next_write = {
                    let mut guard = tracker.inner.lock().unwrap_or_else(|e| e.into_inner());
                    if guard.closed {
                        guard.debounce_running = false;
                        return;
                    }
                    if guard.generation != start_gen {
                        // Another resize/move arrived during the debounce window; keep waiting.
                        continue;
                    }
                    guard.debounce_running = false;
                    if !guard.dirty {
                        return;
                    }
                    guard.dirty = false;
                    (guard.generation, guard.state)
                };
                if let Some(ref path) = tracker.path {
                    tracker.persist_snapshot(path, next_write.0, next_write.1);
                }
                return;
            });
        if spawn_res.is_err() {
            let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
            guard.debounce_running = false;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    struct TestTempDir(PathBuf);

    impl TestTempDir {
        fn new(label: &str) -> Self {
            let base = std::env::temp_dir();
            let seq = TMP_SEQ.fetch_add(1, Ordering::Relaxed);
            let stamp = SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .map(|d| d.as_nanos())
                .unwrap_or(0);
            let dir = base.join(format!(
                "hydra-winstate-test-{label}-{}-{seq}-{stamp}",
                std::process::id()
            ));
            fs::create_dir_all(&dir).expect("create test temp dir");
            Self(dir)
        }

        fn path(&self) -> &Path {
            &self.0
        }
    }

    impl Drop for TestTempDir {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn test_window_state_serde_roundtrip_and_corrupt_json_fallback() {
        let dir = TestTempDir::new("serde");
        let path = window_state_path(dir.path());
        assert_eq!(read_window_state(&path), None);

        let st = WindowState {
            width: 1440.0,
            height: 920.0,
            x: Some(120.0),
            y: Some(80.0),
            maximized: true,
        };
        write_window_state(&path, st).expect("write_window_state");
        assert_eq!(read_window_state(&path), Some(st));

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = fs::metadata(&path).unwrap().permissions().mode() & 0o777;
            assert_eq!(mode, 0o600, "window-state.json must be 0600");
        }

        // Corrupt JSON degrades safely to None.
        fs::write(&path, "{not valid json").unwrap();
        assert_eq!(read_window_state(&path), None);

        // Zero / negative / NaN-equivalent JSON degrades safely to None.
        fs::write(&path, r#"{"width":0,"height":800,"maximized":false}"#).unwrap();
        assert_eq!(read_window_state(&path), None);
        fs::write(&path, r#"{"width":-500,"height":800,"maximized":false}"#).unwrap();
        assert_eq!(read_window_state(&path), None);
    }

    #[test]
    fn test_window_state_refuses_symlinks_on_read_and_write() {
        #[cfg(unix)]
        {
            let dir = TestTempDir::new("symlink");
            let desktop_dir = dir.path().join("desktop");
            fs::create_dir_all(&desktop_dir).unwrap();
            let target = dir.path().join("outside.json");
            fs::write(&target, r#"{"width":1400,"height":900,"maximized":false}"#).unwrap();
            let link = desktop_dir.join(WINDOW_STATE_FILE_NAME);
            std::os::unix::fs::symlink(&target, &link).unwrap();

            assert_eq!(read_window_state(&link), None);
            assert!(write_window_state(&link, WindowState::default()).is_err());
        }
    }

    #[test]
    fn test_normalize_clamps_min_and_max_dimensions_and_drops_extreme_coords() {
        let tiny = normalize_window_state(WindowState {
            width: 320.0,
            height: 200.0,
            x: Some(40.0),
            y: Some(50.0),
            maximized: false,
        })
        .unwrap();
        assert_eq!(tiny.width, MIN_WINDOW_WIDTH);
        assert_eq!(tiny.height, MIN_WINDOW_HEIGHT);
        assert_eq!(tiny.x, Some(40.0));
        assert_eq!(tiny.y, Some(50.0));

        let huge = normalize_window_state(WindowState {
            width: 99999.0,
            height: 99999.0,
            x: Some(500_000.0),
            y: Some(10.0),
            maximized: false,
        })
        .unwrap();
        assert_eq!(huge.width, MAX_WINDOW_WIDTH);
        assert_eq!(huge.height, MAX_WINDOW_HEIGHT);
        assert_eq!(huge.x, None);
        assert_eq!(huge.y, None);

        assert_eq!(
            normalize_window_state(WindowState {
                width: f64::NAN,
                height: 800.0,
                x: None,
                y: None,
                maximized: false,
            }),
            None
        );
    }

    #[test]
    fn test_multi_monitor_restore_centers_when_external_display_unplugged() {
        let laptop = LogicalMonitorRect {
            x: 0.0,
            y: 25.0,
            width: 1512.0,
            height: 957.0,
        };
        let external = LogicalMonitorRect {
            x: 1512.0,
            y: 0.0,
            width: 2560.0,
            height: 1440.0,
        };

        // Saved on external monitor while attached -> restores exact coordinates.
        let saved_ext = WindowState {
            width: 1800.0,
            height: 1100.0,
            x: Some(1700.0),
            y: Some(100.0),
            maximized: false,
        };
        let plan_attached = compute_restore_plan(saved_ext, &[laptop, external], Some(laptop)).unwrap();
        assert!(!plan_attached.center);
        assert_eq!(plan_attached.x, Some(1700.0));
        assert_eq!(plan_attached.y, Some(100.0));
        assert_eq!(plan_attached.width, 1800.0);
        assert_eq!(plan_attached.height, 1100.0);

        // External display unplugged -> centers on laptop and clamps to laptop work area!
        let plan_unplugged = compute_restore_plan(saved_ext, &[laptop], Some(laptop)).unwrap();
        assert!(plan_unplugged.center);
        assert_eq!(plan_unplugged.x, None);
        assert_eq!(plan_unplugged.y, None);
        assert_eq!(plan_unplugged.width, 1512.0);
        assert_eq!(plan_unplugged.height, 957.0);

        // Window dragged above menu bar (titlebar unreachable) -> centers safely.
        let off_top = WindowState {
            width: 1100.0,
            height: 700.0,
            x: Some(100.0),
            y: Some(-200.0),
            maximized: false,
        };
        let plan_top = compute_restore_plan(off_top, &[laptop], Some(laptop)).unwrap();
        assert!(plan_top.center);
        assert_eq!(plan_top.width, 1100.0);
        assert_eq!(plan_top.height, 700.0);
    }

    #[test]
    fn test_retina_hidpi_conversion_stays_stable_without_drift() {
        // 2x macOS Retina: 1400x900 logical == 2800x1800 physical.
        let (lw, lh) = physical_size_to_logical(2800, 1800, 2.0).unwrap();
        assert_eq!((lw, lh), (1400.0, 900.0));
        let (lx, ly) = physical_position_to_logical(240, 160, 2.0).unwrap();
        assert_eq!((lx, ly), (120.0, 80.0));

        // 1.5x Windows HiDPI: 1280x840 logical == 1920x1260 physical.
        let (ww, wh) = physical_size_to_logical(1920, 1260, 1.5).unwrap();
        assert_eq!((ww, wh), (1280.0, 840.0));

        // Zero / minimized / invalid scale rejected.
        assert_eq!(physical_size_to_logical(0, 0, 2.0), None);
        assert_eq!(physical_size_to_logical(2000, 1000, 0.0), None);
        assert_eq!(physical_size_to_logical(2000, 1000, f64::NAN), None);
    }

    #[test]
    fn test_tracker_preserves_restore_size_on_maximize_ignores_minimize_and_flushes() {
        let dir = TestTempDir::new("maximize");
        let path = window_state_path(dir.path());
        let tracker = WindowStateTracker::new_with_path(Some(path.clone()), Duration::from_millis(50));
        {
            let mut guard = tracker.inner.lock().unwrap();
            guard.tracking_enabled = true;
        }

        // Normal resize & move on 2x Retina display.
        tracker.on_resized(2880, 1840, 2.0, false, false, false);
        tracker.on_moved(200, 160, 2.0, false, false, false);

        // Maximizing sets maximized=true WITHOUT overwriting 1440x920 or (100, 80)!
        tracker.on_resized(3024, 1914, 2.0, true, false, false);
        tracker.on_moved(0, 50, 2.0, true, false, false);

        // Minimizing on Windows emits 0x0 and (-32000, -32000) — must be completely ignored!
        tracker.on_resized(0, 0, 1.0, false, true, false);
        tracker.on_moved(-32000, -32000, 1.0, false, true, false);

        // Synchronous flush persists immediately without waiting for debounce timer.
        tracker.shutdown_and_flush();
        let loaded = read_window_state(&path).expect("flushed window state");
        assert_eq!(
            loaded,
            WindowState {
                width: 1440.0,
                height: 920.0,
                x: Some(100.0),
                y: Some(80.0),
                maximized: true,
            }
        );

        // Restore plan preserves 1440x920 + (100, 80) AND maximized=true!
        let mon = LogicalMonitorRect {
            x: 0.0,
            y: 25.0,
            width: 1680.0,
            height: 1025.0,
        };
        let plan = compute_restore_plan(loaded, &[mon], Some(mon)).unwrap();
        assert_eq!(
            plan,
            RestorePlan {
                width: 1440.0,
                height: 920.0,
                x: Some(100.0),
                y: Some(80.0),
                center: false,
                maximized: true,
            }
        );
    }

    #[test]
    fn test_tracker_debounced_save_persists_latest_state() {
        let dir = TestTempDir::new("debounce");
        let path = window_state_path(dir.path());
        let tracker = WindowStateTracker::new_with_path(Some(path.clone()), Duration::from_millis(40));
        {
            let mut guard = tracker.inner.lock().unwrap();
            guard.tracking_enabled = true;
        }

        tracker.on_resized(1100, 700, 1.0, false, false, false);
        tracker.on_resized(1320, 860, 1.0, false, false, false);
        tracker.on_moved(90, 70, 1.0, false, false, false);

        let deadline = std::time::Instant::now() + Duration::from_secs(2);
        let mut loaded = None;
        while std::time::Instant::now() < deadline {
            if let Some(st) = read_window_state(&path) {
                loaded = Some(st);
                break;
            }
            thread::sleep(Duration::from_millis(15));
        }
        assert_eq!(
            loaded,
            Some(WindowState {
                width: 1320.0,
                height: 860.0,
                x: Some(90.0),
                y: Some(70.0),
                maximized: false,
            })
        );
    }

    #[test]
    fn test_tracker_suppresses_synthetic_events_during_restore_settle_window() {
        let dir = TestTempDir::new("settle");
        let path = window_state_path(dir.path());
        let saved = WindowState {
            width: 1400.0,
            height: 900.0,
            x: Some(120.0),
            y: Some(80.0),
            maximized: true,
        };
        write_window_state(&path, saved).unwrap();

        let tracker = WindowStateTracker::new_with_path(Some(path.clone()), Duration::from_millis(30));
        {
            let mut guard = tracker.inner.lock().unwrap();
            guard.tracking_enabled = true;
            guard.suppress_until = Some(Instant::now() + Duration::from_millis(80));
        }

        // Synthetic OS layout event immediately after restore must NOT clobber maximized=true.
        tracker.on_resized(1400, 900, 1.0, false, false, false);
        tracker.on_moved(0, 0, 1.0, false, false, false);
        {
            let guard = tracker.inner.lock().unwrap();
            assert!(!guard.dirty);
            assert_eq!(guard.state, saved);
        }

        // Once the settle window elapses, real user resizes are recorded cleanly.
        thread::sleep(Duration::from_millis(100));
        tracker.on_resized(1350, 880, 1.0, false, false, false);
        tracker.shutdown_and_flush();
        let loaded = read_window_state(&path).unwrap();
        assert_eq!(loaded.width, 1350.0);
        assert_eq!(loaded.height, 880.0);
        assert!(!loaded.maximized);
    }

    #[test]
    fn test_on_moved_unconditionally_drops_win32_minimized_sentinel_even_when_is_minimized_false() {
        let dir = TestTempDir::new("win32-sentinel");
        let path = window_state_path(dir.path());
        let tracker = WindowStateTracker::new_with_path(Some(path.clone()), Duration::from_millis(50));
        {
            let mut guard = tracker.inner.lock().unwrap();
            guard.tracking_enabled = true;
        }

        tracker.on_resized(1400, 900, 1.0, false, false, false);
        tracker.on_moved(120, 80, 1.0, false, false, false);
        // Win32 can deliver (-32000, -32000) before is_minimized() flips to true.
        tracker.on_moved(-32000, -32000, 1.0, false, false, false);
        tracker.on_moved(-30001, 50, 1.0, false, false, false);
        tracker.on_moved(50, -30001, 1.0, false, false, false);

        tracker.shutdown_and_flush();
        let loaded = read_window_state(&path).expect("flushed state");
        assert_eq!(loaded.x, Some(120.0));
        assert_eq!(loaded.y, Some(80.0));
    }

    #[test]
    fn test_persist_snapshot_rejects_stale_generation_and_read_rejects_symlink_parent() {
        let dir = TestTempDir::new("gen-order");
        let path = window_state_path(dir.path());
        let tracker = WindowStateTracker::new_with_path(Some(path.clone()), Duration::from_millis(50));

        let newer = WindowState {
            width: 1600.0,
            height: 1000.0,
            x: Some(200.0),
            y: Some(120.0),
            maximized: false,
        };
        let older = WindowState {
            width: 1000.0,
            height: 700.0,
            x: Some(10.0),
            y: Some(10.0),
            maximized: false,
        };

        // Newer flush commits generation 5 first; a lagging debounce thread with generation 3 must NOT overwrite it.
        tracker.persist_snapshot(&path, 5, newer);
        tracker.persist_snapshot(&path, 3, older);
        assert_eq!(read_window_state(&path), Some(newer));

        #[cfg(unix)]
        {
            let real_dir = dir.path().join("real-desktop");
            fs::create_dir_all(&real_dir).unwrap();
            let real_file = real_dir.join(WINDOW_STATE_FILE_NAME);
            fs::write(&real_file, r#"{"width":1400,"height":900,"maximized":false}"#).unwrap();
            let link_parent = dir.path().join("symlink-desktop");
            std::os::unix::fs::symlink(&real_dir, &link_parent).unwrap();
            assert_eq!(read_window_state(&link_parent.join(WINDOW_STATE_FILE_NAME)), None);
        }
    }
}

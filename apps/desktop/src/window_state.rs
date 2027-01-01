//! Main-window bounds persistence (physical pixels for mixed-DPI accuracy, screen-aware default + restore)
//! and startup appearance lookup so the window opens on the right monitor without flashing the wrong theme color.

use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Condvar, Mutex, OnceLock};
use std::time::{Duration, Instant};

use tauri::window::Color;
use tauri::{AppHandle, PhysicalPosition, PhysicalSize, Theme, WebviewWindow};

const DEFAULT_WIDTH_LOGICAL: f64 = 1280.0;
const DEFAULT_HEIGHT_LOGICAL: f64 = 820.0;
const MIN_WIDTH_LOGICAL: f64 = 720.0;
const MIN_HEIGHT_LOGICAL: f64 = 480.0;
const SAVE_DEBOUNCE: Duration = Duration::from_millis(300);

struct PendingSave {
    bounds: Option<WindowBounds>,
    deadline: Option<Instant>,
    worker_started: bool,
}

/// Serializes all bounds file writes across `save_worker`, `flush_pending_bounds`, and immediate saves.
/// Never acquired by `schedule_save` on the UI thread.
static SAVE_IO: Mutex<()> = Mutex::new(());

fn pending_save() -> &'static (Mutex<PendingSave>, Condvar) {
    static STATE: OnceLock<(Mutex<PendingSave>, Condvar)> = OnceLock::new();
    STATE.get_or_init(|| {
        (
            Mutex::new(PendingSave {
                bounds: None,
                deadline: None,
                worker_started: false,
            }),
            Condvar::new(),
        )
    })
}

fn schedule_save(bounds: WindowBounds) {
    let (lock, notify) = pending_save();
    let mut state = lock.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    state.bounds = Some(bounds);
    state.deadline = Some(Instant::now() + SAVE_DEBOUNCE);
    if !state.worker_started {
        state.worker_started = true;
        std::thread::spawn(save_worker);
    }
    notify.notify_one();
}

fn save_worker() {
    let (lock, notify) = pending_save();
    let mut state = lock.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    loop {
        let Some(deadline) = state.deadline else {
            state = notify.wait(state).unwrap_or_else(|poisoned| poisoned.into_inner());
            continue;
        };
        let now = Instant::now();
        if now < deadline {
            let (next, _) = notify
                .wait_timeout(state, deadline.saturating_duration_since(now))
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            state = next;
            continue;
        }
        drop(state);
        let _io = SAVE_IO.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        let bounds = {
            let mut state = lock.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
            if state.deadline.is_some_and(|deadline| Instant::now() >= deadline) {
                state.deadline = None;
                state.bounds.take()
            } else {
                None
            }
        };
        if let (Some(bounds), Some(path)) = (bounds, bounds_path()) {
            save_bounds_to(&path, &bounds);
        }
        drop(_io);
        state = lock.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    }
}

/// Flushes any pending debounced bounds write to disk synchronously.
pub fn flush_pending_bounds() {
    let _io = SAVE_IO.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    let (lock, _) = pending_save();
    let pending = {
        let mut state = lock.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        state.deadline = None;
        state.bounds.take()
    };
    if let (Some(bounds), Some(path)) = (pending, bounds_path()) {
        save_bounds_to(&path, &bounds);
    }
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct WorkArea {
    /// Physical desktop coordinates from `monitor.work_area()`.
    pub x: i32,
    pub y: i32,
    pub width: u32,
    pub height: u32,
    pub scale: f64,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct WindowBounds {
    /// Physical desktop coordinates so mixed-DPI Windows monitors always restore to the exact display.
    pub x: i32,
    pub y: i32,
    pub width: u32,
    pub height: u32,
    pub maximized: bool,
}

/// The person's own folder: `HOME`, or `USERPROFILE` on Windows (avoiding POSIX-style Git Bash `HOME` like `/c/Users/...`).
pub fn user_home() -> Option<PathBuf> {
    let home = std::env::var_os("HOME").filter(|value| !value.is_empty());
    #[cfg(windows)]
    if let Some(ref candidate) = home {
        if candidate.to_string_lossy().starts_with('/') {
            if let Some(profile) = std::env::var_os("USERPROFILE").filter(|value| !value.is_empty()) {
                return Some(PathBuf::from(profile));
            }
        }
    }
    home.or_else(|| std::env::var_os("USERPROFILE")).filter(|value| !value.is_empty()).map(PathBuf::from)
}

/// Default engine data directory (`~/.ohmygame`).
pub fn default_home() -> Option<PathBuf> {
    Some(user_home()?.join(".ohmygame"))
}

/// Engine data directory (`OMG_HOME` or `~/.ohmygame`), where lightweight desktop window state lives alongside `ui.json`.
pub fn omg_home() -> Option<PathBuf> {
    if let Some(custom) = std::env::var_os("OMG_HOME").filter(|value| !value.is_empty()) {
        return Some(PathBuf::from(custom));
    }
    default_home()
}

fn bounds_path() -> Option<PathBuf> {
    Some(omg_home()?.join("desktop-window.json"))
}

/// Computes a screen-aware centered default size in physical pixels: `min(1280, 90%) × min(820, 88%)` logical, clamped to the work area.
pub fn default_bounds(area: WorkArea) -> WindowBounds {
    let scale = area.scale.max(0.5);
    let max_w = (DEFAULT_WIDTH_LOGICAL * scale).round() as u32;
    let max_h = (DEFAULT_HEIGHT_LOGICAL * scale).round() as u32;
    let min_w = ((MIN_WIDTH_LOGICAL * scale).round() as u32).min(area.width);
    let min_h = ((MIN_HEIGHT_LOGICAL * scale).round() as u32).min(area.height);
    let width = ((area.width.saturating_mul(90)) / 100).min(max_w).max(min_w);
    let height = ((area.height.saturating_mul(88)) / 100).min(max_h).max(min_h);
    let x = area.x + ((area.width.saturating_sub(width)) / 2) as i32;
    let y = area.y + ((area.height.saturating_sub(height)) / 2) as i32;
    WindowBounds { x, y, width, height, maximized: false }
}

/// Whether physical `bounds` is large enough and leaves a draggable portion of its top edge inside one connected monitor.
pub fn fits_any_monitor(bounds: &WindowBounds, areas: &[WorkArea]) -> bool {
    let right = i64::from(bounds.x) + i64::from(bounds.width);
    let bottom = i64::from(bounds.y) + i64::from(bounds.height);
    areas.iter().any(|area| {
        let scale = area.scale.max(0.5);
        let min_w = (MIN_WIDTH_LOGICAL * scale).round() as u32;
        let min_h = (MIN_HEIGHT_LOGICAL * scale).round() as u32;
        if bounds.width < min_w || bounds.height < min_h {
            return false;
        }
        let area_right = i64::from(area.x) + i64::from(area.width);
        let area_bottom = i64::from(area.y) + i64::from(area.height);
        let overlap_w = right.min(area_right) - i64::from(bounds.x).max(i64::from(area.x));
        let overlap_h = bottom.min(area_bottom) - i64::from(bounds.y).max(i64::from(area.y));
        let margin_top = (24.0 * scale).round() as i64;
        let margin_bottom = (48.0 * scale).round() as i64;
        let min_overlap_w = (120.0 * scale).round() as i64;
        let min_overlap_h = (80.0 * scale).round() as i64;
        let top_visible = i64::from(bounds.y) >= i64::from(area.y) - margin_top && i64::from(bounds.y) <= area_bottom - margin_bottom;
        overlap_w >= min_overlap_w && overlap_h >= min_overlap_h && top_visible
    })
}

fn monitor_work_areas(app: &AppHandle) -> (Option<WorkArea>, Vec<WorkArea>) {
    let to_area = |monitor: tauri::Monitor| -> WorkArea {
        let scale = monitor.scale_factor().max(0.5);
        let area = monitor.work_area();
        WorkArea {
            x: area.position.x,
            y: area.position.y,
            width: area.size.width.max(1),
            height: area.size.height.max(1),
            scale,
        }
    };
    let primary = app.primary_monitor().ok().flatten().map(to_area);
    let all = app.available_monitors().map(|list| list.into_iter().map(to_area).collect()).unwrap_or_default();
    (primary, all)
}

pub fn load_bounds_from(path: &Path) -> Option<WindowBounds> {
    let raw = fs::read_to_string(path).ok()?;
    let value: serde_json::Value = serde_json::from_str(&raw).ok()?;
    if value["version"].as_u64() != Some(2) {
        return None;
    }
    Some(WindowBounds {
        x: value["x"].as_i64()?.try_into().ok()?,
        y: value["y"].as_i64()?.try_into().ok()?,
        width: value["width"].as_u64()?.try_into().ok()?,
        height: value["height"].as_u64()?.try_into().ok()?,
        maximized: value["maximized"].as_bool().unwrap_or(false),
    })
}

/// Atomically writes `bounds` to `path`. Callers writing the shared desktop-window file must hold `SAVE_IO`.
pub fn save_bounds_to(path: &Path, bounds: &WindowBounds) {
    if let Some(parent) = path.parent() {
        let _ = fs::create_dir_all(parent);
    }
    let payload = serde_json::json!({
        "version": 2,
        "x": bounds.x,
        "y": bounds.y,
        "width": bounds.width,
        "height": bounds.height,
        "maximized": bounds.maximized,
    });
    let tmp = path.with_extension(format!("json.{}.tmp", std::process::id()));
    if fs::write(&tmp, format!("{payload}\n")).is_ok() && fs::rename(&tmp, path).is_err() {
        let _ = fs::remove_file(&tmp);
    }
}

/// Offset in logical pixels when cascading an additional desktop window from the active one.
const CASCADE_STEP_LOGICAL: f64 = 28.0;

/// True when `bounds` fits completely inside `area` (used for cascading new windows so edges and titlebar controls never clip off-screen).
fn contained_in_area(bounds: &WindowBounds, area: WorkArea) -> bool {
    let x = i64::from(bounds.x);
    let y = i64::from(bounds.y);
    let right = x + i64::from(bounds.width);
    let bottom = y + i64::from(bounds.height);
    let area_right = i64::from(area.x) + i64::from(area.width);
    let area_bottom = i64::from(area.y) + i64::from(area.height);
    x >= i64::from(area.x) && y >= i64::from(area.y) && right <= area_right && bottom <= area_bottom
}

/// Computes cascaded bounds for an additional window relative to `anchor`, keeping it completely inside an available monitor's work area.
pub fn cascade_from(anchor: WindowBounds, scale: f64, areas: &[WorkArea]) -> WindowBounds {
    let step = (CASCADE_STEP_LOGICAL * scale.max(0.5)).round() as i32;
    let candidate = WindowBounds {
        x: anchor.x.saturating_add(step),
        y: anchor.y.saturating_add(step),
        width: anchor.width,
        height: anchor.height,
        maximized: false,
    };
    if areas.is_empty() || areas.iter().any(|area| contained_in_area(&candidate, *area)) {
        return candidate;
    }
    let anchor_area = areas
        .iter()
        .find(|area| {
            let right = i64::from(area.x) + i64::from(area.width);
            let bottom = i64::from(area.y) + i64::from(area.height);
            i64::from(anchor.x) >= i64::from(area.x) && i64::from(anchor.x) < right && i64::from(anchor.y) >= i64::from(area.y) && i64::from(anchor.y) < bottom
        })
        .copied()
        .or_else(|| areas.first().copied());
    if let Some(area) = anchor_area {
        let step_u = step.max(0) as u32;
        let max_w = area.width.saturating_sub(step_u);
        let max_h = area.height.saturating_sub(step_u);
        let min_w = (MIN_WIDTH_LOGICAL * area.scale.max(0.5)).round() as u32;
        let min_h = (MIN_HEIGHT_LOGICAL * area.scale.max(0.5)).round() as u32;
        if max_w >= min_w && max_h >= min_h {
            let wrapped = WindowBounds {
                x: area.x.saturating_add(step),
                y: area.y.saturating_add(step),
                width: anchor.width.min(max_w),
                height: anchor.height.min(max_h),
                maximized: false,
            };
            if contained_in_area(&wrapped, area) {
                return wrapped;
            }
        }
        return default_bounds(area);
    }
    candidate
}

/// Resolves cascaded bounds for an additional page window opened from `anchor`, falling back to initial bounds.
pub fn resolve_cascaded_bounds(app: &AppHandle, anchor: Option<&tauri::Window>, smoke: bool) -> WindowBounds {
    let (_, all) = monitor_work_areas(app);
    if let Some(window) = anchor {
        if window.is_maximized().unwrap_or(false) || window.is_fullscreen().unwrap_or(false) {
            if let Ok(Some(monitor)) = window.current_monitor() {
                let area = monitor.work_area();
                return default_bounds(WorkArea {
                    x: area.position.x,
                    y: area.position.y,
                    width: area.size.width,
                    height: area.size.height,
                    scale: monitor.scale_factor().max(0.5),
                });
            }
            return resolve_initial_bounds(app, smoke);
        }
        if let (Ok(pos), Ok(size)) = (window.outer_position(), window.inner_size()) {
            let scale = window.scale_factor().unwrap_or(1.0).max(0.5);
            let min_w = (MIN_WIDTH_LOGICAL * scale).round() as u32;
            let min_h = (MIN_HEIGHT_LOGICAL * scale).round() as u32;
            if size.width >= min_w && size.height >= min_h {
                return cascade_from(
                    WindowBounds { x: pos.x, y: pos.y, width: size.width, height: size.height, maximized: false },
                    scale,
                    &all,
                );
            }
        }
    }
    resolve_initial_bounds(app, smoke)
}

/// Resolves the initial physical bounds for the main window: restored from disk if still on screen, else centered on the primary display.
pub fn resolve_initial_bounds(app: &AppHandle, smoke: bool) -> WindowBounds {
    let (primary, all) = monitor_work_areas(app);
    if !smoke {
        if let Some(saved) = bounds_path().and_then(|path| load_bounds_from(&path)) {
            if !all.is_empty() && fits_any_monitor(&saved, &all) {
                return saved;
            }
        }
    }
    primary.map(default_bounds).unwrap_or(WindowBounds {
        x: 80,
        y: 60,
        width: DEFAULT_WIDTH_LOGICAL as u32,
        height: DEFAULT_HEIGHT_LOGICAL as u32,
        maximized: false,
    })
}

/// Applies physical position & size (and maximized state) directly to `window` before showing it.
pub fn apply_bounds(window: &WebviewWindow, bounds: &WindowBounds) {
    let _ = window.set_position(PhysicalPosition::new(bounds.x, bounds.y));
    let _ = window.set_size(PhysicalSize::new(bounds.width, bounds.height));
    if bounds.maximized {
        let _ = window.maximize();
    }
}

fn next_window_bounds(window: &WebviewWindow, last: Option<WindowBounds>) -> Option<WindowBounds> {
    if window.is_fullscreen().unwrap_or(false) || window.is_minimized().unwrap_or(false) {
        return None;
    }
    if window.is_maximized().unwrap_or(false) {
        // Keep the last normal size/position so unmaximizing after restart restores cleanly.
        let mut kept = last?;
        kept.maximized = true;
        return Some(kept);
    }
    let scale = window.scale_factor().unwrap_or(1.0).max(0.5);
    let (Ok(pos), Ok(size)) = (window.outer_position(), window.inner_size()) else {
        return None;
    };
    let min_w = (MIN_WIDTH_LOGICAL * scale).round() as u32;
    let min_h = (MIN_HEIGHT_LOGICAL * scale).round() as u32;
    if size.width < min_w || size.height < min_h {
        return None;
    }
    Some(WindowBounds {
        x: pos.x,
        y: pos.y,
        width: size.width,
        height: size.height,
        maximized: false,
    })
}

/// Records the main window's current physical normal bounds and maximized state (skipped in fullscreen/minimized/smoke runs).
/// Pass `immediate = false` on high-frequency `Moved`/`Resized` events to debounce disk writes, and `immediate = true` on close.
pub fn record_window_bounds(window: &WebviewWindow, last: &mut Option<WindowBounds>, smoke: bool, immediate: bool) {
    if smoke {
        return;
    }
    let Some(next) = next_window_bounds(window, *last).filter(|next| *last != Some(*next)) else {
        if immediate {
            flush_pending_bounds();
        }
        return;
    };
    *last = Some(next);
    if immediate {
        let _io = SAVE_IO.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        {
            let (lock, _) = pending_save();
            let mut state = lock.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
            state.deadline = None;
            state.bounds = None;
        }
        if let Some(path) = bounds_path() {
            save_bounds_to(&path, &next);
        }
    } else {
        schedule_save(next);
    }
}

/// Reads the saved `omg.appearance` choice from `<home>/ui.json`, if any.
pub fn parse_saved_appearance(raw: &str) -> Option<Theme> {
    let value: serde_json::Value = serde_json::from_str(raw).ok()?;
    match value["values"]["omg.appearance"].as_str() {
        Some("light") => Some(Theme::Light),
        Some("dark") => Some(Theme::Dark),
        _ => None,
    }
}

/// Reads the saved `omg.appIcon` choice from `<home>/ui.json` (`1` for `"blue"`, `0` for classic `"black"`).
pub fn parse_saved_app_icon(raw: &str) -> u8 {
    let Ok(value) = serde_json::from_str::<serde_json::Value>(raw) else {
        return 0;
    };
    if value["values"]["omg.appIcon"].as_str() == Some("blue") { 1 } else { 0 }
}

/// Reads the saved `omg.language` choice from `<home>/ui.json` (`Some(true)` for Chinese, `Some(false)` for English, `None` for system).
pub fn parse_saved_chinese(raw: &str) -> Option<bool> {
    let value: serde_json::Value = serde_json::from_str(raw).ok()?;
    match value["values"]["omg.language"].as_str() {
        Some("zh-CN") => Some(true),
        Some("en") => Some(false),
        _ => None,
    }
}

/// Saved UI language override from `<home>/ui.json`, if the user chose one instead of following the system.
pub fn saved_chinese() -> Option<bool> {
    omg_home()
        .and_then(|home| fs::read_to_string(home.join("ui.json")).ok())
        .and_then(|raw| parse_saved_chinese(&raw))
}

/// Startup app icon kind (`0` = black, `1` = blue) from `<home>/ui.json`.
pub fn initial_app_icon() -> u8 {
    omg_home()
        .and_then(|home| fs::read_to_string(home.join("ui.json")).ok())
        .map_or(0, |raw| parse_saved_app_icon(&raw))
}

fn system_prefers_dark() -> bool {
    #[cfg(target_os = "macos")]
    {
        use objc2::rc::autoreleasepool;
        use objc2::runtime::AnyObject;
        use objc2::{class, msg_send};
        use std::ffi::{c_char, CStr};
        autoreleasepool(|_| unsafe {
            let defaults: *mut AnyObject = msg_send![class!(NSUserDefaults), standardUserDefaults];
            if defaults.is_null() {
                return false;
            }
            let key: *mut AnyObject = msg_send![class!(NSString), stringWithUTF8String: c"AppleInterfaceStyle".as_ptr()];
            let value: *mut AnyObject = msg_send![defaults, stringForKey: key];
            if value.is_null() {
                return false;
            }
            let utf8: *const c_char = msg_send![value, UTF8String];
            !utf8.is_null() && CStr::from_ptr(utf8).to_str().is_ok_and(|style| style.eq_ignore_ascii_case("dark"))
        })
    }
    #[cfg(windows)]
    {
        use std::os::windows::ffi::OsStrExt;
        #[link(name = "advapi32")]
        extern "system" {
            fn RegGetValueW(
                hkey: isize,
                sub_key: *const u16,
                value: *const u16,
                flags: u32,
                out_type: *mut u32,
                data: *mut u32,
                data_len: *mut u32,
            ) -> i32;
        }
        const HKEY_CURRENT_USER: isize = 0x8000_0001_u32 as i32 as isize;
        const RRF_RT_REG_DWORD: u32 = 0x0000_0010;
        let wide = |text: &str| std::ffi::OsStr::new(text).encode_wide().chain(std::iter::once(0)).collect::<Vec<u16>>();
        let sub_key = wide(r"Software\Microsoft\Windows\CurrentVersion\Themes\Personalize");
        let value = wide("AppsUseLightTheme");
        let mut dword: u32 = 1;
        let mut size = std::mem::size_of::<u32>() as u32;
        // SAFETY: `sub_key` and `value` are NUL-terminated UTF-16 buffers valid for the call, and `dword`/`size` match RRF_RT_REG_DWORD.
        let status = unsafe {
            RegGetValueW(HKEY_CURRENT_USER, sub_key.as_ptr(), value.as_ptr(), RRF_RT_REG_DWORD, std::ptr::null_mut(), &mut dword, &mut size)
        };
        status == 0 && dword == 0
    }
    #[cfg(not(any(target_os = "macos", windows)))]
    {
        true
    }
}

/// Returns `(explicit_window_theme, background_color)` matching `--gray-0` (`#141414` dark, `#f2f2f2` light)
/// so the window never flashes the wrong background color before the web UI paints.
pub fn initial_appearance() -> (Option<Theme>, Color) {
    let explicit = omg_home()
        .and_then(|home| fs::read_to_string(home.join("ui.json")).ok())
        .and_then(|raw| parse_saved_appearance(&raw));
    let dark = match explicit {
        Some(Theme::Dark) => true,
        Some(Theme::Light) => false,
        _ => system_prefers_dark(),
    };
    let color = if dark { Color(0x14, 0x14, 0x14, 0xff) } else { Color(0xf2, 0xf2, 0xf2, 0xff) };
    (explicit, color)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn default_bounds_clamps_to_small_laptop_work_area() {
        // 13" Retina laptop work area: 1280x740 logical @ 2x = 2560x1480 physical
        let bounds = default_bounds(WorkArea { x: 0, y: 50, width: 2560, height: 1480, scale: 2.0 });
        assert_eq!(bounds.width, 2304); // 90% of 2560 (1152 logical)
        assert_eq!(bounds.height, 1302); // 88% of 1480 (651 logical)
        assert_eq!(bounds.x, 128);
        assert_eq!(bounds.y, 50 + 89);
        assert!(!bounds.maximized);
    }

    #[test]
    fn default_bounds_caps_at_1280x820_logical_on_large_display() {
        let bounds = default_bounds(WorkArea { x: 0, y: 0, width: 2560, height: 1440, scale: 1.0 });
        assert_eq!(bounds.width, 1280);
        assert_eq!(bounds.height, 820);
        assert_eq!(bounds.x, 640);
        assert_eq!(bounds.y, 310);
    }

    #[test]
    fn validates_mixed_dpi_and_disconnected_monitors_in_physical_pixels() {
        let monitors = [
            WorkArea { x: 0, y: 0, width: 1920, height: 1080, scale: 1.0 },
            WorkArea { x: 1920, y: 0, width: 3840, height: 2160, scale: 2.0 },
        ];
        // Saved on primary @ 100%: physical (1100, 100) stays unambiguously on primary.
        let on_primary = WindowBounds { x: 1100, y: 100, width: 1200, height: 800, maximized: false };
        assert!(fits_any_monitor(&on_primary, &monitors));

        // Disconnected third monitor far to the right is rejected.
        let disconnected = WindowBounds { x: 6000, y: 100, width: 1200, height: 800, maximized: false };
        assert!(!fits_any_monitor(&disconnected, &monitors));
    }

    #[test]
    fn round_trips_bounds_json_and_appearance() {
        let path = std::env::temp_dir().join(format!("omg-bounds-test-{}.json", std::process::id()));
        let saved = WindowBounds { x: 120, y: 80, width: 1100, height: 760, maximized: true };
        save_bounds_to(&path, &saved);
        assert_eq!(load_bounds_from(&path), Some(saved));
        let _ = fs::remove_file(&path);

        assert_eq!(parse_saved_appearance(r#"{"version":1,"values":{"omg.appearance":"light"}}"#), Some(Theme::Light));
        assert_eq!(parse_saved_appearance(r#"{"version":1,"values":{"omg.appearance":"dark"}}"#), Some(Theme::Dark));
        assert_eq!(parse_saved_appearance(r#"{"version":1,"values":{}}"#), None);

        assert_eq!(parse_saved_app_icon(r#"{"version":1,"values":{"omg.appIcon":"blue"}}"#), 1);
        assert_eq!(parse_saved_app_icon(r#"{"version":1,"values":{"omg.appIcon":"black"}}"#), 0);
        assert_eq!(parse_saved_app_icon(r#"{"version":1,"values":{}}"#), 0);
        assert_eq!(parse_saved_app_icon("not json"), 0);

        assert_eq!(parse_saved_chinese(r#"{"version":1,"values":{"omg.language":"zh-CN"}}"#), Some(true));
        assert_eq!(parse_saved_chinese(r#"{"version":1,"values":{"omg.language":"en"}}"#), Some(false));
        assert_eq!(parse_saved_chinese(r#"{"version":1,"values":{"omg.language":"system"}}"#), None);
        assert_eq!(parse_saved_chinese(r#"{"version":1,"values":{}}"#), None);
        assert_eq!(parse_saved_chinese("not json"), None);
    }

    #[test]
    fn cascades_additional_windows_within_monitor_work_area() {
        let monitors = [WorkArea { x: 0, y: 25, width: 1440, height: 875, scale: 1.0 }];
        let first = WindowBounds { x: 100, y: 60, width: 1000, height: 700, maximized: false };
        let second = cascade_from(first, 1.0, &monitors);
        assert_eq!(second, WindowBounds { x: 128, y: 88, width: 1000, height: 700, maximized: false });
        assert!(contained_in_area(&second, monitors[0]));

        // Near the bottom or right edge (including a full-area anchor), cascading wraps cleanly inside the work area
        // without pushing right-edge window controls off-screen.
        let near_bottom = WindowBounds { x: 200, y: 860, width: 1000, height: 700, maximized: false };
        let wrapped = cascade_from(near_bottom, 1.0, &monitors);
        assert!(contained_in_area(&wrapped, monitors[0]));
        assert_eq!(wrapped.x, 28);
        assert_eq!(wrapped.y, 53);

        let full_area = WindowBounds { x: 0, y: 25, width: 1440, height: 875, maximized: false };
        let clamped = cascade_from(full_area, 1.0, &monitors);
        assert!(contained_in_area(&clamped, monitors[0]));
        assert_eq!(clamped.x, 28);
        assert_eq!(clamped.y, 53);
        assert_eq!(clamped.width, 1412);
        assert_eq!(clamped.height, 847);
    }
}

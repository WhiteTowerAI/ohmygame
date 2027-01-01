//! OhMyGame's desktop shell (H8): starts the engine through `omg` and shows the engine's web UI in a window.
//! Everything else belongs to the engine; the shell holds only what the OS gives.
//!
//! `omg` is found from `OMG_BIN`, the package this app sits in, `~/.local/bin` (where install.sh links it; apps
//! started from Finder don't get the shell's PATH) or `%LOCALAPPDATA%\omg\bin` (install.ps1's), or the PATH. With `OMG_DESKTOP_SMOKE=1` the shell prints the
//! first page it finishes loading and quits (`OMG_DESKTOP_SMOKE_HOLD` milliseconds later): `bun run check:desktop` uses it. `OMG_DESKTOP_DEV_URL` opens the web UI's
//! dev server instead of the engine's page (see `sign_in_address`).

#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod clipboard;
mod game_view;
#[cfg(target_os = "macos")]
mod mac_install;
#[cfg(target_os = "macos")]
mod mac_notify;
#[cfg(windows)]
mod shortcuts;
mod webkit;
mod window_state;

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::atomic::{AtomicBool, AtomicU8, AtomicU32, AtomicUsize, Ordering};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

#[cfg(not(target_os = "macos"))]
use tauri::image::Image;
use tauri::menu::{Menu, MenuItem, PredefinedMenuItem, Submenu};
use tauri::webview::{NewWindowResponse, PageLoadEvent, PermissionKind, PermissionResponse};
use tauri::{AppHandle, Manager, Theme, Url, UserAttentionType, WebviewEvent, WebviewUrl, WebviewWindowBuilder, WindowEvent};

const MAIN: &str = "main";
static APP_HANDLE: OnceLock<AppHandle> = OnceLock::new();
static WINDOWS: AtomicUsize = AtomicUsize::new(0);
static ENGINE_ORIGIN: Mutex<Option<Url>> = Mutex::new(None);
static PENDING_NAVIGATE: Mutex<Option<(Option<String>, String)>> = Mutex::new(None);
static LOADED_PAGES: Mutex<Option<HashSet<String>>> = Mutex::new(None);
static WINDOW_ROUTES: Mutex<Option<HashMap<String, String>>> = Mutex::new(None);
static WINDOW_TITLES: Mutex<Option<HashMap<String, String>>> = Mutex::new(None);
static LAST_FOCUSED_PAGE: Mutex<Option<String>> = Mutex::new(None);
static SHOWING_MAIN: AtomicBool = AtomicBool::new(false);
static ENGINE_WAKE_LOCK: Mutex<()> = Mutex::new(());
static LAST_HEALTH_OK: Mutex<Option<Instant>> = Mutex::new(None);
const FOCUS_HEALTH_COOLDOWN: Duration = Duration::from_secs(5);

fn set_page_loaded(label: &str, loaded: bool) {
    let mut guard = LOADED_PAGES.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    let set = guard.get_or_insert_with(HashSet::new);
    if loaded {
        set.insert(label.to_owned());
    } else {
        set.remove(label);
    }
}

fn is_page_loaded(label: &str) -> bool {
    LOADED_PAGES.lock().ok().and_then(|guard| guard.as_ref().map(|set| set.contains(label))).unwrap_or(false)
}

fn any_page_loaded(app: &AppHandle) -> bool {
    app.windows().keys().any(|label| is_page_label(label) && is_page_loaded(label))
}

fn set_window_route(label: &str, route: Option<String>) {
    let mut guard = WINDOW_ROUTES.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    let map = guard.get_or_insert_with(HashMap::new);
    match route {
        Some(value) if valid_app_route(&value) => {
            map.insert(label.to_owned(), value);
        }
        _ => {
            map.remove(label);
        }
    }
}

fn window_route(label: &str) -> Option<String> {
    WINDOW_ROUTES.lock().ok().and_then(|guard| guard.as_ref().and_then(|map| map.get(label).cloned()))
}

fn set_last_focused_page(label: Option<&str>) {
    if let Ok(mut guard) = LAST_FOCUSED_PAGE.lock() {
        match label {
            Some(next) => *guard = Some(next.to_owned()),
            None => *guard = None,
        }
    }
}

fn clear_last_focused_if(label: &str) {
    if let Ok(mut guard) = LAST_FOCUSED_PAGE.lock() {
        if guard.as_deref() == Some(label) {
            *guard = None;
        }
    }
}

fn last_focused_page() -> Option<String> {
    LAST_FOCUSED_PAGE.lock().ok().and_then(|guard| guard.clone())
}

fn page_window_count(app: &AppHandle) -> usize {
    app.windows().keys().filter(|label| is_page_label(label)).count()
}

/// Extracts the canonical `/p/<name>` workspace key (without query, hash, or trailing slash) when `route` targets a project.
fn project_route_key(route: &str) -> Option<&str> {
    let path = route.split(['?', '#']).next().unwrap_or(route).trim_end_matches('/');
    let rest = path.strip_prefix("/p/")?;
    (!rest.is_empty() && !rest.contains('/')).then_some(path)
}

/// Sanitizes an incoming window title from the web UI to a single bounded line.
fn sanitize_window_title(raw: &str) -> String {
    let collapsed: String = raw
        .chars()
        .map(|ch| if ch.is_control() { ' ' } else { ch })
        .collect::<String>()
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ");
    let trimmed: String = collapsed.chars().take(200).collect();
    if trimmed.is_empty() { "OhMyGame".to_owned() } else { trimmed }
}

/// Finds an existing open page window currently displaying the same `/p/<name>` workspace as `route`.
fn find_window_for_project(app: &AppHandle, route: &str) -> Option<String> {
    let wanted = project_route_key(route)?;
    let windows = app.windows();
    let mut labels: Vec<String> = windows.keys().filter(|label| is_page_label(label)).cloned().collect();
    let preferred = last_focused_page();
    labels.sort_by(|a, b| {
        let a_pref = preferred.as_deref() == Some(a.as_str());
        let b_pref = preferred.as_deref() == Some(b.as_str());
        b_pref.cmp(&a_pref).then_with(|| (a != MAIN).cmp(&(b != MAIN))).then_with(|| a.cmp(b))
    });
    for label in labels {
        if let Some(current) = window_route(&label) {
            if project_route_key(&current) == Some(wanted) {
                return Some(label);
            }
        }
        if let Some(page) = app.get_webview(&label) {
            if let Ok(url) = page.url() {
                if project_route_key(url.path()) == Some(wanted) {
                    return Some(label);
                }
            }
        }
    }
    None
}

/// Picks the best existing page window to target: focused, else last-focused visible, else any visible, else any hidden page window.
fn pick_page_window(app: &AppHandle, require_loaded: bool) -> Option<tauri::Window> {
    let windows = app.windows();
    let eligible = |label: &str, _window: &tauri::Window| -> bool {
        is_page_label(label) && (!require_loaded || is_page_loaded(label))
    };
    if let Some((_, window)) = windows.iter().find(|(label, window)| eligible(label, window) && window.is_focused().unwrap_or(false)) {
        return Some(window.clone());
    }
    if let Some(last) = last_focused_page() {
        if let Some(window) = windows.get(&last).filter(|window| eligible(&last, window) && window.is_visible().unwrap_or(false)) {
            return Some(window.clone());
        }
    }
    if let Some((_, window)) = windows.iter().find(|(label, window)| eligible(label, window) && window.is_visible().unwrap_or(false)) {
        return Some(window.clone());
    }
    if let Some(last) = last_focused_page() {
        if let Some(window) = windows.get(&last).filter(|window| eligible(&last, window)) {
            return Some(window.clone());
        }
    }
    if let Some(window) = windows.get(MAIN).filter(|window| eligible(MAIN, window)) {
        return Some(window.clone());
    }
    windows.iter().find(|(label, window)| eligible(label, window)).map(|(_, window)| window.clone())
}

/// Maximum automatic reloads for a WebView within `CRASH_WINDOW` before stopping the crash-reload loop.
#[cfg_attr(not(any(target_os = "macos", windows, test)), allow(dead_code))]
const CRASH_RELOAD_LIMIT: usize = 3;
#[cfg_attr(not(any(target_os = "macos", windows, test)), allow(dead_code))]
const CRASH_WINDOW: Duration = Duration::from_secs(30);

#[cfg_attr(not(any(target_os = "macos", windows, test)), allow(dead_code))]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum CrashAction {
    Reload,
    StopLoop,
}

/// Tracks recent content-process terminations per WebView label so isolated OOMs/crashes recover
/// automatically while repeated immediate crashes stop looping and surface a calm recovery option.
#[cfg_attr(not(any(target_os = "macos", windows, test)), allow(dead_code))]
struct CrashTracker {
    crashes: HashMap<String, Vec<Instant>>,
    limit: usize,
    window: Duration,
}

#[cfg_attr(not(any(target_os = "macos", windows, test)), allow(dead_code))]
impl CrashTracker {
    fn new(limit: usize, window: Duration) -> Self {
        Self { crashes: HashMap::new(), limit, window }
    }

    fn record_at(&mut self, label: &str, now: Instant) -> CrashAction {
        let entries = self.crashes.entry(label.to_owned()).or_default();
        entries.retain(|at| now.saturating_duration_since(*at) <= self.window);
        entries.push(now);
        if entries.len() <= self.limit { CrashAction::Reload } else { CrashAction::StopLoop }
    }

    fn clear(&mut self, label: &str) {
        self.crashes.remove(label);
    }
}

static CRASH_TRACKER: Mutex<Option<CrashTracker>> = Mutex::new(None);
#[cfg_attr(not(any(target_os = "macos", windows)), allow(dead_code))]
static RECOVERY_PROMPTS: Mutex<Option<HashSet<String>>> = Mutex::new(None);

#[cfg_attr(not(any(target_os = "macos", windows)), allow(dead_code))]
pub(crate) fn record_webview_crash(label: &str) -> CrashAction {
    let mut guard = CRASH_TRACKER.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    guard.get_or_insert_with(|| CrashTracker::new(CRASH_RELOAD_LIMIT, CRASH_WINDOW)).record_at(label, Instant::now())
}

#[cfg(target_os = "macos")]
pub(crate) fn app_handle() -> Option<&'static AppHandle> {
    APP_HANDLE.get()
}

pub(crate) fn clear_crash_history(label: &str) {
    let mut guard = CRASH_TRACKER.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    if let Some(tracker) = guard.as_mut() {
        tracker.clear(label);
    }
}

#[cfg_attr(not(any(target_os = "macos", windows, test)), allow(dead_code))]
fn recovery_prompt_copy(zh: bool, reason: &str) -> (&'static str, String, &'static str, &'static str) {
    if zh {
        (
            "OhMyGame 意外停止",
            format!("由于页面内容进程反复停止（{reason}），窗口已停止自动重新加载。你可以尝试重新加载，或关闭窗口。"),
            "重新加载",
            "关闭",
        )
    } else {
        (
            "OhMyGame stopped unexpectedly",
            format!(
                "The window stopped reloading automatically after its web content process terminated repeatedly ({reason}). Reload to try again, or close the window."
            ),
            "Reload",
            "Close",
        )
    }
}

#[cfg(windows)]
fn confirm_windows_recovery(owner: Option<isize>, title: &str, message: &str) -> bool {
    use std::os::windows::ffi::OsStrExt;
    #[link(name = "user32")]
    extern "system" {
        fn MessageBoxW(hwnd: isize, text: *const u16, caption: *const u16, kind: u32) -> i32;
    }
    const MB_RETRYCANCEL: u32 = 0x0000_0005;
    const MB_ICONERROR: u32 = 0x0000_0010;
    const IDRETRY: i32 = 4;
    let wide = |text: &str| std::ffi::OsStr::new(text).encode_wide().chain(std::iter::once(0)).collect::<Vec<u16>>();
    let text = wide(message);
    let caption = wide(title);
    // SAFETY: `text` and `caption` are NUL-terminated UTF-16 buffers valid for the duration of the call.
    unsafe { MessageBoxW(owner.unwrap_or(0), text.as_ptr(), caption.as_ptr(), MB_RETRYCANCEL | MB_ICONERROR) == IDRETRY }
}

#[cfg_attr(not(any(target_os = "macos", windows)), allow(dead_code))]
fn recover_webview(app: &AppHandle, label: &str, browser_exited: bool) {
    if browser_exited && is_page_label(label) {
        if page_window_count(app) <= 1 || label == MAIN {
            retry_main(app, false);
        } else {
            let route = window_route(label).unwrap_or_else(|| "/?home=1".to_owned());
            if let Some(window) = app.get_window(label) {
                let _ = window.destroy();
            }
            let _ = open_page_window(app, None, &route, true);
        }
        return;
    }
    if is_page_label(label) {
        if app.get_webview(label).is_some() {
            ensure_engine_then_reload(app.clone(), label.to_owned(), false);
        } else if page_window_count(app) == 0 {
            retry_main(app, false);
        }
        return;
    }
    if let Some(view) = app.get_webview(label) {
        let _ = view.reload();
    }
}

#[cfg_attr(not(any(target_os = "macos", windows)), allow(dead_code))]
fn finish_crash_recovery_prompt(app: &AppHandle, label: &str, reload: bool, browser_exited: bool) {
    if let Ok(mut guard) = RECOVERY_PROMPTS.lock() {
        if let Some(set) = guard.as_mut() {
            set.remove(label);
        }
    }
    if reload {
        clear_crash_history(label);
        recover_webview(app, label, browser_exited);
    } else if let Some(window) = app.get_window(label) {
        let _ = window.destroy();
    }
}

#[cfg_attr(not(any(target_os = "macos", windows)), allow(dead_code))]
fn show_crash_recovery_prompt(app: AppHandle, label: String, reason: String, browser_exited: bool) {
    {
        let mut guard = RECOVERY_PROMPTS.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        let open = guard.get_or_insert_with(HashSet::new);
        if !open.insert(label.clone()) {
            return;
        }
    }
    let (title, message, reload_label, close_label) = recovery_prompt_copy(preferred_chinese(), &reason);
    #[cfg(target_os = "macos")]
    {
        let reload = webkit::confirm_recovery(title, &message, reload_label, close_label);
        finish_crash_recovery_prompt(&app, &label, reload, browser_exited);
    }
    #[cfg(windows)]
    {
        let _ = (reload_label, close_label);
        let owner = app.get_webview(&label).and_then(|view| window_hwnd(&view));
        let title = title.to_owned();
        std::thread::spawn(move || {
            let reload = confirm_windows_recovery(owner, &title, &message);
            let handle = app.clone();
            let _ = app.run_on_main_thread(move || finish_crash_recovery_prompt(&handle, &label, reload, browser_exited));
        });
    }
    #[cfg(not(any(target_os = "macos", windows)))]
    {
        let _ = (app, title, message, reload_label, close_label, browser_exited);
        if let Ok(mut guard) = RECOVERY_PROMPTS.lock() {
            if let Some(set) = guard.as_mut() {
                set.remove(&label);
            }
        }
    }
}

#[cfg_attr(not(any(target_os = "macos", windows)), allow(dead_code))]
fn handle_webview_crash(app: &AppHandle, label: &str, expected_generation: Option<u64>, reason: &str, browser_exited: bool) {
    eprintln!("WebView '{label}' content process terminated ({reason}).");

    if label.starts_with(game_view::GAME) {
        game_view::handle_process_terminated(app, label, expected_generation, browser_exited, reason);
        return;
    }

    let action = record_webview_crash(label);
    let is_page = is_page_label(label);
    #[cfg(target_os = "macos")]
    if let Some(view) = app.get_webview(label) {
        let _ = view.with_webview(|platform| webkit::clear_pointer_lock(platform.inner() as usize));
    }
    if is_page {
        // The page is gone, so any native game overlay sitting over it has nothing left to anchor to.
        let game_label = format!("{}{label}", game_view::GAME);
        game_view::remove(app, &game_label);
        clear_crash_history(&game_label);
        set_page_loaded(label, false);
        set_drag_active(label, false);
        update_webview_badge(app, label, None);
    }

    match action {
        CrashAction::Reload => {
            eprintln!("Reloading WebView '{label}' after content process termination ({reason}).");
            recover_webview(app, label, browser_exited);
        }
        CrashAction::StopLoop => {
            eprintln!("WebView '{label}' content process terminated repeatedly ({reason}); stopping automatic reload.");
            if is_page && !smoke() {
                show_crash_recovery_prompt(app.clone(), label.to_owned(), reason.to_owned(), browser_exited);
            }
        }
    }
}

/// Queues WebView crash recovery on the main thread after native WebKit/WebView2 delegate callbacks return.
#[cfg_attr(not(any(target_os = "macos", windows)), allow(dead_code))]
fn schedule_webview_recovery(app: AppHandle, label: String, expected_generation: Option<u64>, reason: &'static str, browser_exited: bool) {
    tauri::async_runtime::spawn(async move {
        let handle = app.clone();
        let _ = app.run_on_main_thread(move || handle_webview_crash(&handle, &label, expected_generation, reason, browser_exited));
    });
}

/// Registers WebView2's `ProcessFailed` handler so Windows recovers cleanly from browser/renderer crashes and hangs.
#[cfg(windows)]
fn install_windows_process_failed(view: tauri::Webview) {
    use webview2_com::{
        Microsoft::Web::WebView2::Win32::{
            COREWEBVIEW2_PROCESS_FAILED_KIND, COREWEBVIEW2_PROCESS_FAILED_KIND_BROWSER_PROCESS_EXITED, COREWEBVIEW2_PROCESS_FAILED_KIND_FRAME_RENDER_PROCESS_EXITED,
            COREWEBVIEW2_PROCESS_FAILED_KIND_GPU_PROCESS_EXITED, COREWEBVIEW2_PROCESS_FAILED_KIND_RENDER_PROCESS_EXITED, COREWEBVIEW2_PROCESS_FAILED_KIND_RENDER_PROCESS_UNRESPONSIVE,
        },
        ProcessFailedEventHandler,
    };

    let app = view.app_handle().clone();
    let label = view.label().to_owned();
    let view_label = label.clone();
    // SAFETY: CoreWebView2 and event args are used only on the UI thread inside the callback.
    // The WebView releases the handler on close. Do not capture `view` itself.
    let result = view.with_webview(move |platform| unsafe {
        let Ok(core) = platform.controller().CoreWebView2() else {
            return;
        };
        let handler_label = view_label.clone();
        let handler = ProcessFailedEventHandler::create(Box::new(move |_, args| {
            let Some(args) = args else { return Ok(()) };
            let mut kind = COREWEBVIEW2_PROCESS_FAILED_KIND::default();
            args.ProcessFailedKind(&mut kind)?;
            let (reason, browser_exited, should_recover) = match kind {
                COREWEBVIEW2_PROCESS_FAILED_KIND_BROWSER_PROCESS_EXITED => ("browser-process-exited", true, true),
                COREWEBVIEW2_PROCESS_FAILED_KIND_RENDER_PROCESS_EXITED => ("render-process-exited", false, true),
                COREWEBVIEW2_PROCESS_FAILED_KIND_RENDER_PROCESS_UNRESPONSIVE => ("render-process-unresponsive", false, true),
                COREWEBVIEW2_PROCESS_FAILED_KIND_FRAME_RENDER_PROCESS_EXITED => ("frame-render-process-exited", false, false),
                COREWEBVIEW2_PROCESS_FAILED_KIND_GPU_PROCESS_EXITED => ("gpu-process-exited", false, false),
                other => {
                    eprintln!("WebView '{handler_label}' reported process failure kind {}.", other.0);
                    return Ok(());
                }
            };
            if kind == COREWEBVIEW2_PROCESS_FAILED_KIND_FRAME_RENDER_PROCESS_EXITED {
                eprintln!("WebView '{handler_label}' reported iframe render process exit ({reason}).");
                if is_page_label(&handler_label) {
                    let handle = app.clone();
                    let target = handler_label.clone();
                    let _ = app.run_on_main_thread(move || {
                        if let Some(page) = handle.get_webview(&target) {
                            let detail = serde_json::json!({ "reason": reason });
                            let _ = page.eval(format!("dispatchEvent(new CustomEvent('omg-frame-crashed', {{ detail: {detail} }}))"));
                        }
                    });
                }
                return Ok(());
            }
            if !should_recover {
                eprintln!("WebView '{handler_label}' reported non-fatal process failure ({reason}).");
                return Ok(());
            }
            let expected_generation = handler_label.starts_with(game_view::GAME).then(|| game_view::current_generation(&handler_label)).flatten();
            schedule_webview_recovery(app.clone(), handler_label.clone(), expected_generation, reason, browser_exited);
            Ok(())
        }));
        let mut token = 0;
        if let Err(error) = core.add_ProcessFailed(&handler, &mut token) {
            eprintln!("Could not register WebView2 ProcessFailed handler for '{view_label}': {error}");
        }
    });
    if let Err(error) = result {
        eprintln!("Could not access WebView2 for crash recovery on '{label}': {error}");
    }
}

struct ClearFlag(&'static AtomicBool);
impl Drop for ClearFlag {
    fn drop(&mut self) {
        self.0.store(false, Ordering::Release);
    }
}

fn is_page_label(label: &str) -> bool {
    label == MAIN || label.starts_with("page-")
}

pub(crate) fn current_engine_origin() -> Option<Url> {
    ENGINE_ORIGIN.lock().ok().and_then(|guard| guard.clone())
}

fn set_engine_origin(url: Option<Url>) {
    if let Ok(mut guard) = ENGINE_ORIGIN.lock() {
        *guard = url;
    }
}

fn mark_engine_healthy() {
    if let Ok(mut guard) = LAST_HEALTH_OK.lock() {
        *guard = Some(Instant::now());
    }
}

fn recently_healthy() -> bool {
    LAST_HEALTH_OK.lock().ok().and_then(|guard| *guard).is_some_and(|at| at.elapsed() < FOCUS_HEALTH_COOLDOWN)
}

pub(crate) fn require_page(webview: &tauri::Webview) -> Result<(), String> {
    if !is_page_label(webview.label()) {
        return Err("Only OhMyGame's page may use this.".to_owned());
    }
    let current = webview.url().map_err(|cause| cause.to_string())?;
    if let Some(engine) = current_engine_origin() {
        if !same_origin(&current, &engine) {
            return Err("Only OhMyGame's page may use this.".to_owned());
        }
    }
    Ok(())
}

fn smoke() -> bool {
    std::env::var("OMG_DESKTOP_SMOKE").is_ok_and(|value| value == "1")
}

#[cfg(windows)]
static QUIT_BY_INSTALLER: AtomicBool = AtomicBool::new(false);

fn resolve_omg_in(
    folder: Option<&Path>,
    env_bin: Option<&std::ffi::OsStr>,
    installed: Option<PathBuf>,
    windows: bool,
    macos: bool,
) -> PathBuf {
    if let Some(path) = env_bin.filter(|value| !value.is_empty()) {
        return PathBuf::from(path);
    }
    let name = if windows { "omg.exe" } else { "omg" };
    if let Some(folder) = folder {
        // Keep packaged desktop shells bound to their own bundled CLI so a missing/updating CLI never escapes to
        // another installation or PATH.
        if macos && folder.ends_with("Contents/MacOS") {
            return folder.join(name);
        }
        if windows && (folder.join("uninstall.exe").is_file() || folder.join("lib").join("omg").exists()) {
            return folder.join("bin").join(name);
        }
    }
    // Beside this binary first (bin/omg.exe), then Windows NSIS (<dir>/bin/omg.exe), then legacy layout.
    let beside = folder.into_iter().flat_map(|folder| [folder.join(name), folder.join("bin").join(name), folder.join("../../../bin/omg")]);
    beside.chain(installed).find(|path| path.is_file()).unwrap_or_else(|| PathBuf::from("omg"))
}

/// The `omg` to run: `OMG_BIN` first (dev/test override), then beside this executable (including `Contents/MacOS/omg`
/// inside a self-contained macOS `.app`), then the legacy package/install folder, else on `PATH`.
fn omg() -> PathBuf {
    let env_bin = std::env::var_os("OMG_BIN");
    let folder = std::env::current_exe().ok().and_then(|exe| std::fs::canonicalize(exe).ok()).and_then(|exe| exe.parent().map(Path::to_path_buf));
    let installed = if cfg!(windows) {
        std::env::var_os("LOCALAPPDATA").map(|data| Path::new(&data).join("omg").join("bin").join("omg.exe"))
    } else {
        std::env::var_os("HOME").map(|home| Path::new(&home).join(".local/bin/omg"))
    };
    resolve_omg_in(folder.as_deref(), env_bin.as_deref(), installed, cfg!(windows), cfg!(target_os = "macos"))
}

/// A command-line program, run without a console window flashing up on Windows.
pub(crate) fn quiet(program: impl AsRef<std::ffi::OsStr>) -> Command {
    #[allow(unused_mut)]
    let mut command = Command::new(program);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        command.creation_flags(CREATE_NO_WINDOW);
    }
    command
}

fn run_omg_raw(args: &[&str]) -> Result<(Option<i32>, Result<serde_json::Value, String>), String> {
    let program = omg();
    let output = quiet(&program).args(args).arg("--json").output().map_err(|cause| format!("Could not run {}: {cause}", program.display()))?;
    let parsed = match serde_json::from_slice::<serde_json::Value>(&output.stdout) {
        Ok(value) if value["ok"].as_bool() == Some(true) => Ok(value["result"]["data"].clone()),
        Ok(value) => Err(value["error"]["message"].as_str().unwrap_or("The engine refused.").to_owned()),
        Err(_) => Err(String::from_utf8_lossy(&output.stderr).trim().to_owned()),
    };
    Ok((output.status.code(), parsed))
}

fn run_omg(args: &[&str]) -> Result<serde_json::Value, String> {
    run_omg_raw(args)?.1
}

/// Stops a conflicting or mismatched engine without triggering exit auto-update (falling back only when an older
/// engine rejects `--maintenance` with usage exit code 2).
pub(crate) fn stop_engine_for_maintenance() -> bool {
    match run_omg_raw(&["stop", "--no-start", "--maintenance"]) {
        Ok((_, Ok(_))) => true,
        Ok((Some(2), Err(_))) => run_omg(&["stop", "--no-start"]).is_ok(),
        _ => false,
    }
}

/// Asks an idle engine to stop and apply a staged auto-update when the desktop shell exits cleanly.
fn stop_engine_if_update_ready() {
    if smoke() || current_engine_origin().is_none() {
        return;
    }
    if std::env::var_os("OMG_DESKTOP_DEV_URL").is_some_and(|value| !value.is_empty())
        || std::env::var_os("OMG_BIN").is_some_and(|value| !value.is_empty())
    {
        return;
    }
    let mut command = quiet(omg());
    command
        .args(["stop", "--no-start", "--if-update-ready"])
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null());
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        command.process_group(0);
    }
    let _ = command.spawn();
}

#[derive(Debug)]
pub(crate) struct StartupError {
    pub message: String,
    pub can_stop_other: bool,
}

impl StartupError {
    pub fn other(message: impl Into<String>) -> Self {
        Self { message: message.into(), can_stop_other: false }
    }

    #[cfg_attr(not(target_os = "macos"), allow(dead_code))]
    pub fn engine_conflict(message: impl Into<String>) -> Self {
        Self { message: message.into(), can_stop_other: true }
    }
}

/// A one-time address that signs a window in to the engine; `omg` starts the engine first if it isn't running.
/// For working on the page, `OMG_DESKTOP_DEV_URL` (the web UI's `bun run dev`, which passes /v1 to the engine) takes
/// the engine's place, so the window reloads as the page's files change; a path on it (`/p/<project>`) opens that page.
fn sign_in_address() -> Result<Url, StartupError> {
    #[cfg(target_os = "macos")]
    mac_install::check_engine()?;
    sign_in_address_unchecked()
}

/// Fetches a one-time sign-in URL without re-running bundle conflict checks (used for additional windows once checked).
fn sign_in_address_unchecked() -> Result<Url, StartupError> {
    let data = run_omg(&["open", "--no-browser"]).map_err(StartupError::other)?;
    let mut url: Url = data["url"].as_str().and_then(|url| url.parse().ok()).ok_or_else(|| StartupError::other("The engine gave no address."))?;
    if let Some(dev) = std::env::var("OMG_DESKTOP_DEV_URL").ok().filter(|value| !value.is_empty()) {
        let dev: Url = dev.parse().map_err(|_| StartupError::other(format!("OMG_DESKTOP_DEV_URL isn't an address: {dev}")))?;
        url.set_scheme(dev.scheme()).ok();
        url.set_host(dev.host_str()).map_err(|cause| StartupError::other(cause.to_string()))?;
        url.set_port(dev.port()).ok();
        // A path on it is where the page goes once signed in, for trying one page in the window.
        if dev.path() != "/" {
            url.query_pairs_mut().append_pair("then", dev.path());
        }
    }
    Ok(url)
}

/// External schemes allowed to be handed off to the OS default handler.
fn is_allowed_external_url(url: &Url) -> bool {
    matches!(url.scheme(), "http" | "https" | "mailto")
}

#[cfg(any(windows, test))]
fn windows_shell_execute_result(code: isize) -> Result<(), String> {
    if code > 32 {
        return Ok(());
    }
    let reason = match code {
        2 | 3 => "No browser application was found.",
        5 => "Access was denied when opening the link.",
        27 | 31 => "No application is associated with this link.",
        _ => "Windows could not open the link.",
    };
    Err(format!("{reason} (code {code})"))
}

#[cfg(not(windows))]
fn format_opener_exit_error(opener: &str, code: Option<i32>, stderr: &str) -> String {
    let detail = stderr.trim();
    if !detail.is_empty() {
        return format!("{opener} failed: {detail}");
    }
    match code {
        Some(status) => format!("{opener} exited with status {status}."),
        None => format!("{opener} terminated unexpectedly."),
    }
}

/// Opens an external `http`/`https`/`mailto` URL in the OS default handler, returning an informative error on failure.
fn launch_browser(url: &Url) -> Result<(), String> {
    if !is_allowed_external_url(url) {
        return Err(format!("Unsupported external URL scheme: {}", url.scheme()));
    }
    #[cfg(windows)]
    {
        use std::ffi::c_void;
        use std::os::windows::ffi::OsStrExt;
        #[link(name = "ole32")]
        extern "system" {
            fn CoInitializeEx(reserved: *mut c_void, coinit: u32) -> i32;
            fn CoUninitialize();
        }
        #[link(name = "shell32")]
        extern "system" {
            fn ShellExecuteW(
                hwnd: isize,
                operation: *const u16,
                file: *const u16,
                parameters: *const u16,
                directory: *const u16,
                show_cmd: i32,
            ) -> isize;
        }
        const COINIT_APARTMENTTHREADED: u32 = 0x2;
        const COINIT_DISABLE_OLE1DDE: u32 = 0x4;
        const SW_SHOWNORMAL: i32 = 1;
        let wide = |text: &str| std::ffi::OsStr::new(text).encode_wide().chain(std::iter::once(0)).collect::<Vec<u16>>();
        let op = wide("open");
        let target = wide(url.as_str());
        // SAFETY: `op` and `target` are NUL-terminated UTF-16 buffers valid for the call;
        // COM is uninitialized iff `CoInitializeEx` returned S_OK (0) or S_FALSE (1).
        // `ShellExecuteW` preserves `&` query parameters (unlike `explorer`) and reports SE_ERR_NOASSOC cleanly.
        let code = unsafe {
            let hr = CoInitializeEx(std::ptr::null_mut(), COINIT_APARTMENTTHREADED | COINIT_DISABLE_OLE1DDE);
            let result = ShellExecuteW(0, op.as_ptr(), target.as_ptr(), std::ptr::null(), std::ptr::null(), SW_SHOWNORMAL);
            if hr == 0 || hr == 1 {
                CoUninitialize();
            }
            result
        };
        windows_shell_execute_result(code)
    }
    #[cfg(not(windows))]
    {
        use std::io::Read;
        use std::process::Stdio;
        let opener = if cfg!(target_os = "macos") { "open" } else { "xdg-open" };
        let mut child = Command::new(opener)
            .arg(url.as_str())
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::piped())
            .spawn()
            .map_err(|cause| format!("Could not launch {opener}: {cause}"))?;
        // Wait briefly for immediate launcher failures without blocking if a Linux desktop opener stays open with the browser.
        let deadline = Instant::now() + Duration::from_secs(2);
        loop {
            match child.try_wait() {
                Ok(Some(status)) => {
                    if status.success() {
                        return Ok(());
                    }
                    let mut stderr = String::new();
                    if let Some(mut pipe) = child.stderr.take() {
                        let _ = pipe.read_to_string(&mut stderr);
                    }
                    return Err(format_opener_exit_error(opener, status.code(), &stderr));
                }
                Ok(None) => {
                    if Instant::now() >= deadline {
                        std::thread::spawn(move || {
                            let _ = child.wait_with_output();
                        });
                        return Ok(());
                    }
                    std::thread::sleep(Duration::from_millis(40));
                }
                Err(cause) => {
                    return Err(format!("Could not check {opener} status: {cause}"));
                }
            }
        }
    }
}

fn notify_open_external_failed(app: &AppHandle, target: Option<&str>, url: &Url, error: &str) {
    let detail = serde_json::json!({ "url": url.as_str(), "error": error });
    let script = format!("dispatchEvent(new CustomEvent('omg-open-external-failed', {{ detail: {detail} }}))");
    let handle = app.clone();
    let target = target.map(str::to_owned);
    let _ = app.run_on_main_thread(move || {
        let page = target
            .as_deref()
            .and_then(|label| handle.get_webview(label))
            .or_else(|| {
                handle
                    .windows()
                    .values()
                    .find(|window| is_page_label(window.label()) && window.is_focused().unwrap_or(false))
                    .and_then(|window| handle.get_webview(window.label()))
            })
            .or_else(|| pick_page_window(&handle, false).and_then(|window| handle.get_webview(window.label())));
        if let Some(page) = page {
            let _ = page.eval(script);
        }
    });
}

fn open_in_browser_for(app: Option<AppHandle>, target: Option<String>, url: Url) {
    if !is_allowed_external_url(&url) {
        return;
    }
    std::thread::spawn(move || {
        if let Err(error) = launch_browser(&url) {
            eprintln!("Could not open {} in the browser: {error}", url.as_str());
            if let Some(app) = app {
                notify_open_external_failed(&app, target.as_deref(), &url, &error);
            }
        }
    });
}

pub(crate) fn open_in_browser(url: &Url) {
    open_in_browser_for(APP_HANDLE.get().cloned(), None, url.clone());
}

/// Checks whether a raw HTTP response is a 200 OK OhMyGame engine `/v1/health` JSON payload.
/// Accepts plain and chunked bodies (direct engine and Vite dev proxy) while rejecting unrelated local servers.
fn is_healthy_http_response(response: &str) -> bool {
    let Some(first_line) = response.lines().next() else {
        return false;
    };
    if !(first_line.starts_with("HTTP/1.1 200") || first_line.starts_with("HTTP/1.0 200")) {
        return false;
    }
    let body = response
        .split_once("\r\n\r\n")
        .or_else(|| response.split_once("\n\n"))
        .map_or("", |(_, body)| body);
    let (Some(start), Some(end)) = (body.find('{'), body.rfind('}')) else {
        return false;
    };
    if end < start {
        return false;
    }
    serde_json::from_str::<serde_json::Value>(&body[start..=end])
        .ok()
        .is_some_and(|value| value["ok"].as_bool() == Some(true) && value["protocolVersion"].is_u64())
}

/// Probes `GET /v1/health` on the engine's loopback origin without external HTTP crates.
fn endpoint_healthy(origin: &Url) -> bool {
    if origin.scheme() != "http" {
        return false;
    }
    let Some(host) = origin.host_str() else {
        return false;
    };
    let Some(port) = origin.port_or_known_default() else {
        return false;
    };
    let addr = match host {
        "127.0.0.1" | "localhost" => std::net::SocketAddr::from(([127, 0, 0, 1], port)),
        "[::1]" | "::1" => std::net::SocketAddr::from(([0, 0, 0, 0, 0, 0, 0, 1], port)),
        _ => return false,
    };
    let timeout = Duration::from_millis(800);
    let Ok(mut stream) = std::net::TcpStream::connect_timeout(&addr, timeout) else {
        return false;
    };
    let _ = stream.set_read_timeout(Some(timeout));
    let _ = stream.set_write_timeout(Some(timeout));
    let host_header = match origin.port() {
        Some(p) => format!("{host}:{p}"),
        None => host.to_owned(),
    };
    let request = format!("GET /v1/health HTTP/1.1\r\nHost: {host_header}\r\nConnection: close\r\n\r\n");
    if std::io::Write::write_all(&mut stream, request.as_bytes()).is_err() {
        return false;
    }
    let mut buf = [0u8; 2048];
    let mut total = 0;
    while total < buf.len() {
        match std::io::Read::read(&mut stream, &mut buf[total..]) {
            Ok(0) => break,
            Ok(n) => total += n,
            Err(_) => break,
        }
    }
    is_healthy_http_response(&String::from_utf8_lossy(&buf[..total]))
}

/// Preserves the page's current in-app route as `?then=<route>` when navigating to a fresh `/login#<code>` URL.
fn sign_in_with_route(mut url: Url, current: Option<&Url>, previous_origin: Option<&Url>) -> Url {
    if url.path() != "/login" || url.query_pairs().any(|(key, _)| key == "then") {
        return url;
    }
    if let (Some(current), Some(prev)) = (current, previous_origin) {
        if same_origin(current, prev) && current.path() != "/login" && current.path() != "/pair" {
            let route = match current.query() {
                Some(query) if !query.is_empty() => format!("{}?{query}", current.path()),
                _ => current.path().to_owned(),
            };
            if valid_app_route(&route) && route != "/" {
                url.query_pairs_mut().append_pair("then", &route);
            }
        }
    }
    url
}

fn reload_page_webview(webview: &tauri::Webview, force: bool) {
    if force {
        force_reload(webview);
    } else {
        let _ = webview.reload();
    }
}

/// Verifies the local engine is still alive and restarts it via `omg open --no-browser` when idle shutdown
/// or an external stop took it down. Keeps the open page in place when the engine returns on the same origin
/// (waking its SSE stream via `omg-engine-ready`), and migrates windows if the port changed.
fn ensure_engine_locked(app: &AppHandle, stop_first: bool, reload: Option<(String, bool)>) -> serde_json::Value {
    if SHOWING_MAIN.load(Ordering::Acquire) {
        return serde_json::json!({ "status": "busy" });
    }
    let Some(previous) = current_engine_origin() else {
        return serde_json::json!({ "status": "unavailable" });
    };
    if !stop_first && endpoint_healthy(&previous) {
        mark_engine_healthy();
        if let Some((label, force)) = reload {
            let handle = app.clone();
            let _ = app.run_on_main_thread(move || {
                if let Some(page) = handle.get_webview(&label) {
                    reload_page_webview(&page, force);
                }
            });
        }
        return serde_json::json!({ "status": "healthy" });
    }
    if stop_first {
        let _ = stop_engine_for_maintenance();
    }
    match sign_in_address() {
        Ok(new_url) => {
            mark_engine_healthy();
            if same_origin(&new_url, &previous) {
                let mut unloaded: Vec<String> = app
                    .webviews()
                    .keys()
                    .filter(|label| is_page_label(label) && !is_page_loaded(label))
                    .cloned()
                    .collect();
                unloaded.sort_by(|a, b| (a != MAIN).cmp(&(b != MAIN)).then_with(|| a.cmp(b)));
                let mut reload_urls: HashMap<String, Url> = HashMap::with_capacity(unloaded.len());
                for (index, label) in unloaded.into_iter().enumerate() {
                    let target = if index == 0 {
                        new_url.clone()
                    } else if let Ok(extra) = sign_in_address_unchecked() {
                        extra
                    } else {
                        new_url.clone()
                    };
                    reload_urls.insert(label, target);
                }
                let handle = app.clone();
                let _ = app.run_on_main_thread(move || {
                    for (label, page) in handle.webviews() {
                        if !is_page_label(&label) {
                            continue;
                        }
                        if !is_page_loaded(&label) {
                            let target = reload_urls.get(&label).cloned().unwrap_or_else(|| new_url.clone());
                            let dest = sign_in_with_route(target, page.url().ok().as_ref(), Some(&previous));
                            let _ = page.navigate(dest);
                        } else if let Some((_, force)) = reload.as_ref().filter(|(target, _)| target == &label) {
                            reload_page_webview(&page, *force);
                        } else {
                            let _ = page.eval("dispatchEvent(new Event('omg-engine-ready'))");
                        }
                    }
                });
                serde_json::json!({ "status": "restarted" })
            } else {
                set_engine_origin(Some(new_url.clone()));
                let mut labels: Vec<String> = app.webviews().keys().filter(|label| is_page_label(label)).cloned().collect();
                labels.sort_by(|a, b| (a != MAIN).cmp(&(b != MAIN)).then_with(|| a.cmp(b)));
                let mut targets: Vec<(String, Url)> = Vec::with_capacity(labels.len());
                for (index, label) in labels.into_iter().enumerate() {
                    let target = if index == 0 {
                        new_url.clone()
                    } else if let Ok(extra) = sign_in_address_unchecked() {
                        extra
                    } else {
                        new_url.clone()
                    };
                    targets.push((label, target));
                }
                let handle = app.clone();
                let _ = app.run_on_main_thread(move || {
                    for (label, target) in targets {
                        if let Some(page) = handle.get_webview(&label) {
                            let dest = sign_in_with_route(target, page.url().ok().as_ref(), Some(&previous));
                            let _ = page.navigate(dest);
                        }
                    }
                });
                serde_json::json!({ "status": "navigating" })
            }
        }
        Err(error) => {
            let message = error.message.clone();
            let can_stop_other = error.can_stop_other;
            if !any_page_loaded(app)
                && page_window_count(app) > 0
                && SHOWING_MAIN.compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire).is_ok()
            {
                let guard = ClearFlag(&SHOWING_MAIN);
                let handle = app.clone();
                let _ = app.run_on_main_thread(move || {
                    let _guard = guard;
                    for (label, window) in handle.windows() {
                        if is_page_label(&label) {
                            let _ = window.destroy();
                        }
                    }
                    if let Err(cause) = make_main(&handle, Err(error)) {
                        eprintln!("Could not open the window: {cause}");
                    }
                });
            }
            serde_json::json!({ "status": "failed", "message": message, "canStopOther": can_stop_other })
        }
    }
}

fn ensure_engine_background(app: AppHandle) {
    if smoke() || SHOWING_MAIN.load(Ordering::Acquire) || current_engine_origin().is_none() {
        return;
    }
    std::thread::spawn(move || {
        let Ok(_guard) = ENGINE_WAKE_LOCK.try_lock() else {
            return;
        };
        let _ = ensure_engine_locked(&app, false, None);
    });
}

fn ensure_engine_on_focus(app: &AppHandle) {
    if recently_healthy() {
        return;
    }
    ensure_engine_background(app.clone());
}

fn ensure_engine_then_reload(app: AppHandle, label: String, force: bool) {
    if SHOWING_MAIN.load(Ordering::Acquire) || current_engine_origin().is_none() {
        let handle = app.clone();
        let _ = app.run_on_main_thread(move || {
            if let Some(page) = handle.get_webview(&label) {
                reload_page_webview(&page, force);
            }
        });
        return;
    }
    std::thread::spawn(move || {
        let _guard = ENGINE_WAKE_LOCK.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        let _ = ensure_engine_locked(&app, false, Some((label, force)));
    });
}

/// Checks whether the engine is reachable and restarts it on demand when the web UI reports a lost connection.
#[tauri::command]
async fn ensure_engine(app: AppHandle, webview: tauri::Webview, stop_first: Option<bool>) -> Result<serde_json::Value, String> {
    require_page(&webview)?;
    let stop = stop_first == Some(true);
    tauri::async_runtime::spawn_blocking(move || {
        let _guard = ENGINE_WAKE_LOCK.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        ensure_engine_locked(&app, stop, None)
    })
    .await
    .map_err(|cause| cause.to_string())
}

/// Relaunches this macOS `.app` bundle after the engine has replaced it in place.
#[tauri::command]
fn relaunch_desktop(_app: AppHandle, webview: tauri::Webview) -> Result<(), String> {
    require_page(&webview)?;
    #[cfg(target_os = "macos")]
    return mac_install::schedule_relaunch(&_app);
    #[cfg(not(target_os = "macos"))]
    Err("Desktop relaunch is only used on macOS.".to_owned())
}

/// Links the bundled macOS `omg` / `ohmygame` CLI into `/usr/local/bin` (elevating via macOS authorization only if needed).
#[tauri::command]
async fn install_cli(_app: AppHandle, webview: tauri::Webview) -> Result<serde_json::Value, String> {
    require_page(&webview)?;
    #[cfg(target_os = "macos")]
    {
        let app = _app.clone();
        tauri::async_runtime::spawn_blocking(move || mac_install::install_cli_command(&app))
            .await
            .map_err(|cause| cause.to_string())?
    }
    #[cfg(not(target_os = "macos"))]
    Err("CLI installation from the desktop shell is only used on macOS.".to_owned())
}

/// Whether `command` is a plain single command safe to run in a terminal: words of letters (in any script, as a
/// Windows user folder may be named), digits and `-._/:@=`, so nothing is chained or expanded. Windows also takes `\`
/// and `'`, and a program path in double quotes at the start, for a folder with spaces or parentheses
/// (`"C:\Program Files (x86)\…\claude.exe" auth login`); macOS takes neither, as AppleScript reads them in its quotes.
fn is_plain_terminal_command(command: &str, windows: bool) -> bool {
    let plain = |text: &str, more: &str| text.chars().all(|each| each.is_alphanumeric() || " -._/:@=".contains(each) || more.contains(each));
    if command.trim().is_empty() || command.chars().count() > 300 {
        return false;
    }
    if !windows {
        return plain(command, "");
    }
    match command.trim().strip_prefix('"').and_then(|rest| rest.split_once('"')) {
        Some((program, rest)) => plain(program, "\\'()") && plain(rest, "\\'"),
        None => plain(command, "\\'"),
    }
}

/// Builds the raw `cmd.exe` argument string for opening a new interactive terminal window on Windows.
/// Using `/s /k "<command>"` makes the inner `cmd` unconditionally strip only the outer quote pair,
/// preserving quoted executable paths (`"C:\Program Files (x86)\..."`).
#[cfg(any(windows, test))]
fn windows_terminal_cmd_args(command: &str) -> String {
    format!(r#"/c start "" cmd /s /k "{}""#, command.trim())
}

/// Validates and normalizes a folder path passed to `open_terminal`: non-empty, no control characters,
/// absolute, and normalized to backslashes on Windows without adding a `\\?\` verbatim prefix that `cmd.exe` rejects.
fn normalize_terminal_dir(raw: &str, windows: bool) -> Result<PathBuf, String> {
    if raw.trim().is_empty() || raw.chars().any(|ch| ch == '\0' || ch == '\r' || ch == '\n') {
        return Err("Only an existing folder opens in a terminal.".to_owned());
    }
    let normalized = if windows { raw.replace('/', "\\") } else { raw.to_owned() };
    let absolute = if windows {
        let bytes = normalized.as_bytes();
        bytes.len() >= 3 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':' && bytes[2] == b'\\'
    } else {
        normalized.starts_with('/')
    };
    if !absolute {
        return Err("Only an existing folder opens in a terminal.".to_owned());
    }
    Ok(PathBuf::from(normalized))
}

fn resolve_terminal_dir(raw: &str) -> Result<PathBuf, String> {
    let dir = normalize_terminal_dir(raw, cfg!(windows))?;
    if !dir.is_dir() {
        return Err("Only an existing folder opens in a terminal.".to_owned());
    }
    Ok(dir)
}

/// Opens a terminal window either running one plain `command` (such as `claude auth login`) or in an existing folder `cwd`.
/// Only a plain command passes `is_plain_terminal_command`, and `cwd` is passed natively without shell interpolation. macOS and Windows.
#[tauri::command]
fn open_terminal(webview: tauri::Webview, command: Option<String>, cwd: Option<String>) -> Result<(), String> {
    require_page(&webview)?;
    #[cfg(not(any(target_os = "macos", windows)))]
    {
        let _ = (command, cwd);
        return Err("No terminal to open here.".to_owned());
    }
    #[cfg(any(target_os = "macos", windows))]
    {
        let started = match (command, cwd) {
            (Some(command), None) => {
                if !is_plain_terminal_command(&command, cfg!(windows)) {
                    return Err("Only a plain command opens in a terminal.".to_owned());
                }
                #[cfg(target_os = "macos")]
                {
                    Command::new("osascript")
                        .args(["-e", &format!("tell application \"Terminal\" to do script \"{}\"", command.trim()), "-e", "tell application \"Terminal\" to activate"])
                        .spawn()
                }
                #[cfg(windows)]
                {
                    use std::os::windows::process::CommandExt;
                    quiet("cmd").raw_arg(windows_terminal_cmd_args(&command)).spawn()
                }
            }
            (None, Some(cwd)) => {
                let dir = resolve_terminal_dir(&cwd)?;
                #[cfg(target_os = "macos")]
                {
                    Command::new("open").args(["-a", "Terminal"]).arg(&dir).spawn()
                }
                #[cfg(windows)]
                {
                    use std::os::windows::process::CommandExt;
                    quiet("cmd").current_dir(&dir).raw_arg(r#"/c start "" cmd"#).spawn()
                }
            }
            _ => return Err("Pass either a command or a folder to open in a terminal.".to_owned()),
        };
        started.map(|_| ()).map_err(|cause| cause.to_string())
    }
}

fn strip_outer_quotes(value: &str) -> &str {
    let trimmed = value.trim();
    if trimmed.len() >= 2
        && ((trimmed.starts_with('"') && trimmed.ends_with('"')) || (trimmed.starts_with('\'') && trimmed.ends_with('\'')))
    {
        trimmed[1..trimmed.len() - 1].trim()
    } else {
        trimmed
    }
}

fn expand_initial_dir(initial: Option<String>) -> Option<PathBuf> {
    initial.and_then(|raw| {
        let trimmed = strip_outer_quotes(&raw);
        let expanded = if let Some(rest) = trimmed.strip_prefix('~').filter(|rest| rest.is_empty() || rest.starts_with(['/', '\\'])) {
            window_state::user_home().map(|home| home.join(rest.trim_start_matches(['/', '\\'])))
        } else if !trimmed.is_empty() {
            Some(PathBuf::from(trimmed))
        } else {
            None
        };
        // The Windows picker can't start in a folder written with `/` or a bare drive letter like `E:`.
        let mut candidate = if cfg!(windows) {
            expanded.map(|path| {
                let mut text = path.to_string_lossy().replace('/', "\\");
                if text.len() == 2 && text.as_bytes()[0].is_ascii_alphabetic() && text.as_bytes()[1] == b':' {
                    text.push('\\');
                }
                PathBuf::from(text)
            })
        } else {
            expanded
        }?;
        // Walk up to the nearest existing directory so an uncreated default (`~/Games`) or a file path opens its parent.
        loop {
            if candidate.is_dir() {
                return Some(candidate);
            }
            match candidate.parent() {
                Some(parent) if !parent.as_os_str().is_empty() && parent != candidate => {
                    candidate = parent.to_path_buf();
                }
                _ => return None,
            }
        }
    })
}

fn parse_picked_paths(raw: &str, delimiter: char, trim_trailing_slash: bool) -> Vec<String> {
    let cleaned = raw.strip_prefix('\u{feff}').unwrap_or(raw);
    let stripped = cleaned.strip_suffix("\r\n").or_else(|| cleaned.strip_suffix('\n')).unwrap_or(cleaned);
    stripped
        .split(delimiter)
        .filter(|entry| !entry.is_empty())
        .map(|entry| {
            if trim_trailing_slash && entry.len() > 1 {
                let trimmed = entry.trim_end_matches('/');
                if trimmed.is_empty() { "/".to_owned() } else { trimmed.to_owned() }
            } else {
                entry.to_owned()
            }
        })
        .collect()
}

#[cfg(windows)]
fn window_hwnd(webview: &tauri::Webview) -> Option<isize> {
    webview.window().hwnd().ok().map(|hwnd| hwnd.0 as isize).filter(|hwnd| *hwnd != 0)
}

#[cfg(not(windows))]
fn window_hwnd(_webview: &tauri::Webview) -> Option<isize> {
    None
}

/// Opens the system folder picker and returns the chosen path, or None if cancelled.
/// Runs on a blocking thread so the window stays responsive; `initial` is passed out-of-band (never interpolated).
#[tauri::command]
async fn pick_folder(webview: tauri::Webview, initial: Option<String>) -> Result<Option<String>, String> {
    require_page(&webview)?;
    let start = expand_initial_dir(initial);
    let owner = window_hwnd(&webview);
    tauri::async_runtime::spawn_blocking(move || pick_folders_blocking(start.as_deref(), false, owner).map(|mut paths| paths.pop()))
        .await
        .map_err(|cause| cause.to_string())?
}

/// Opens the system folder picker with multi-selection enabled and returns all chosen paths (empty if cancelled).
#[tauri::command]
async fn pick_folders(webview: tauri::Webview, initial: Option<String>) -> Result<Vec<String>, String> {
    require_page(&webview)?;
    let start = expand_initial_dir(initial);
    let owner = window_hwnd(&webview);
    tauri::async_runtime::spawn_blocking(move || pick_folders_blocking(start.as_deref(), true, owner))
        .await
        .map_err(|cause| cause.to_string())?
}

#[cfg(windows)]
const WIN_FOLDER_PICKER_CS: &str = r#"
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;

public static class OmgFolderPicker {
    [ComImport, Guid("DC1C5A9C-E88A-4dde-A5A1-60F82A20AEF7")]
    private class DialogClass {}

    [ComImport, Guid("d57c7288-d4ad-4768-be02-9d969532d960"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface IOpenDialog {
        [PreserveSig] int Show(IntPtr owner);
        void SetFileTypes(uint count, IntPtr specs);
        void SetFileTypeIndex(uint index);
        void GetFileTypeIndex(out uint index);
        void Advise(IntPtr events, out uint cookie);
        void Unadvise(uint cookie);
        void SetOptions(uint options);
        void GetOptions(out uint options);
        void SetDefaultFolder(IItem folder);
        void SetFolder(IItem folder);
        void GetFolder(out IItem folder);
        void GetCurrentSelection(out IItem item);
        void SetFileName([MarshalAs(UnmanagedType.LPWStr)] string name);
        void GetFileName([MarshalAs(UnmanagedType.LPWStr)] out string name);
        void SetTitle([MarshalAs(UnmanagedType.LPWStr)] string title);
        void SetOkButtonLabel([MarshalAs(UnmanagedType.LPWStr)] string label);
        void SetFileNameLabel([MarshalAs(UnmanagedType.LPWStr)] string label);
        void GetResult(out IItem item);
        void AddPlace(IItem item, int position);
        void SetDefaultExtension([MarshalAs(UnmanagedType.LPWStr)] string ext);
        void Close(int hr);
        void SetClientGuid(ref Guid guid);
        void ClearClientData();
        void SetFilter(IntPtr filter);
        void GetResults(out IItemArray items);
        void GetSelectedItems(out IItemArray items);
    }

    [ComImport, Guid("43826d1e-e718-42ee-bc55-a1e261c37bfe"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface IItem {
        void BindToHandler(IntPtr bc, ref Guid bhid, ref Guid riid, out IntPtr result);
        void GetParent(out IItem parent);
        [PreserveSig] int GetDisplayName(uint sigdn, [MarshalAs(UnmanagedType.LPWStr)] out string name);
        void GetAttributes(uint mask, out uint attrs);
        void Compare(IItem other, uint hint, out int order);
    }

    [ComImport, Guid("b63ea76d-1f85-456f-a19c-48159efa858b"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface IItemArray {
        void BindToHandler(IntPtr bc, ref Guid bhid, ref Guid riid, out IntPtr result);
        void GetPropertyStore(int flags, ref Guid riid, out IntPtr store);
        void GetPropertyDescriptionList(IntPtr key, ref Guid riid, out IntPtr list);
        void GetAttributes(int flags, uint mask, out uint attrs);
        void GetCount(out uint count);
        void GetItemAt(uint index, out IItem item);
        void EnumItems(out IntPtr items);
    }

    [DllImport("shell32.dll", CharSet = CharSet.Unicode, PreserveSig = true)]
    private static extern int SHCreateItemFromParsingName(string path, IntPtr bc, ref Guid riid, out IItem item);

    private static string ReadPath(IItem item, string message) {
        try {
            string path;
            if (item.GetDisplayName(0x80058000u, out path) != 0 || string.IsNullOrEmpty(path)) {
                throw new InvalidOperationException(message);
            }
            return path;
        } finally {
            Marshal.ReleaseComObject(item);
        }
    }

    public static string[] Pick(string initial, bool multiple, long owner) {
        var dialog = (IOpenDialog)new DialogClass();
        try {
            uint options;
            dialog.GetOptions(out options);
            options |= 0x20u | 0x40u; // FOS_PICKFOLDERS | FOS_FORCEFILESYSTEM
            if (multiple) options |= 0x200u; // FOS_ALLOWMULTISELECT
            dialog.SetOptions(options);
            if (!string.IsNullOrEmpty(initial)) {
                var iid = new Guid("43826d1e-e718-42ee-bc55-a1e261c37bfe");
                IItem start;
                if (SHCreateItemFromParsingName(initial, IntPtr.Zero, ref iid, out start) == 0 && start != null) {
                    dialog.SetFolder(start);
                    Marshal.ReleaseComObject(start);
                }
            }
            const int ERROR_CANCELLED = unchecked((int)0x800704C7);
            int hr = dialog.Show(new IntPtr(owner));
            if (hr != 0 && hr != ERROR_CANCELLED && owner != 0) {
                hr = dialog.Show(IntPtr.Zero);
            }
            if (hr == ERROR_CANCELLED) return new string[0];
            if (hr != 0) Marshal.ThrowExceptionForHR(hr);
            var found = new List<string>();
            if (!multiple) {
                IItem item;
                dialog.GetResult(out item);
                found.Add(ReadPath(item, "Choose a regular folder on disk."));
            } else {
                IItemArray results;
                dialog.GetResults(out results);
                try {
                    uint count;
                    results.GetCount(out count);
                    for (uint i = 0; i < count; i++) {
                        IItem item;
                        results.GetItemAt(i, out item);
                        found.Add(ReadPath(item, "Choose regular folders on disk."));
                    }
                } finally {
                    Marshal.ReleaseComObject(results);
                }
            }
            if (found.Count == 0) throw new InvalidOperationException("Choose a regular folder on disk.");
            return found.ToArray();
        } finally {
            Marshal.ReleaseComObject(dialog);
        }
    }
}
"#;

#[cfg_attr(not(windows), allow(unused_variables))]
fn pick_folders_blocking(initial: Option<&Path>, multiple: bool, owner: Option<isize>) -> Result<Vec<String>, String> {
    #[cfg(target_os = "macos")]
    {
        let script = if multiple {
            "on run argv\n\
                if (count of argv) > 0 then\n\
                    set chosen to choose folder default location (POSIX file (item 1 of argv)) with multiple selections allowed\n\
                else\n\
                    set chosen to choose folder with multiple selections allowed\n\
                end if\n\
                set out to \"\"\n\
                repeat with each in chosen\n\
                    set out to out & (POSIX path of each) & (character id 0)\n\
                end repeat\n\
                return out\n\
            end run"
        } else {
            "on run argv\n\
                if (count of argv) > 0 then\n\
                    set chosen to choose folder default location (POSIX file (item 1 of argv))\n\
                else\n\
                    set chosen to choose folder\n\
                end if\n\
                return POSIX path of chosen\n\
            end run"
        };
        let run = |dir: Option<&Path>| -> Result<Vec<String>, String> {
            let mut command = Command::new("osascript");
            command.args(["-e", script, "--"]);
            if let Some(dir) = dir {
                command.arg(dir);
            }
            let output = command.output().map_err(|cause| cause.to_string())?;
            if !output.status.success() {
                let stderr = String::from_utf8_lossy(&output.stderr);
                if stderr.contains("-128") || stderr.to_lowercase().contains("cancel") {
                    return Ok(Vec::new());
                }
                return Err(stderr.trim().to_owned());
            }
            Ok(parse_picked_paths(&String::from_utf8_lossy(&output.stdout), '\0', true))
        };
        match run(initial) {
            Err(_) if initial.is_some() => run(None),
            other => other,
        }
    }
    #[cfg(windows)]
    {
        // Write UTF-8 (without BOM) straight to redirected stdout so GUI builds without a console handle never fail
        // `[Console]::OutputEncoding` or fall back to an OEM codepage that corrupts non-ASCII paths.
        let script = "$ErrorActionPreference = 'Stop'; \
            Add-Type -TypeDefinition $env:OMG_PICK_CS; \
            $multi = $env:OMG_PICK_MULTI -eq '1'; \
            $init = if ($env:OMG_PICK_INITIAL -and (Test-Path -LiteralPath $env:OMG_PICK_INITIAL)) { $env:OMG_PICK_INITIAL } else { '' }; \
            $out = [System.IO.StreamWriter]::new([Console]::OpenStandardOutput(), [System.Text.UTF8Encoding]::new($false)); \
            foreach ($p in [OmgFolderPicker]::Pick($init, $multi, [Int64]$env:OMG_PICK_OWNER)) { $out.Write($p); $out.Write([char]0) }; \
            $out.Flush()";
        let powershell = std::env::var_os("SystemRoot")
            .map(|root| PathBuf::from(root).join("System32\\WindowsPowerShell\\v1.0\\powershell.exe"))
            .filter(|candidate| candidate.is_file())
            .unwrap_or_else(|| PathBuf::from("powershell.exe"));
        let mut command = quiet(powershell);
        command.args(["-NoProfile", "-NonInteractive", "-STA", "-Command", script]);
        command.env("OMG_PICK_CS", WIN_FOLDER_PICKER_CS);
        command.env("OMG_PICK_MULTI", if multiple { "1" } else { "0" });
        if let Some(dir) = initial {
            command.env("OMG_PICK_INITIAL", dir);
        } else {
            command.env_remove("OMG_PICK_INITIAL");
        }
        // Owned by the window, so the picker stays in front of it.
        command.env("OMG_PICK_OWNER", owner.unwrap_or(0).to_string());
        let output = command.output().map_err(|cause| cause.to_string())?;
        if !output.status.success() {
            return Err(String::from_utf8_lossy(&output.stderr).trim().to_owned());
        }
        Ok(parse_picked_paths(&String::from_utf8_lossy(&output.stdout), '\0', false))
    }
    #[cfg(not(any(target_os = "macos", windows)))]
    {
        let mut command = Command::new("zenity");
        command.args(["--file-selection", "--directory"]);
        if multiple {
            command.args(["--multiple", "--separator=\x1f"]);
        }
        if let Some(dir) = initial {
            let text = dir.display().to_string();
            command.arg(if text.ends_with('/') { format!("--filename={text}") } else { format!("--filename={text}/") });
        }
        let output = command.output().map_err(|cause| cause.to_string())?;
        if !output.status.success() {
            if output.status.code() == Some(1) {
                return Ok(Vec::new());
            }
            let stderr = String::from_utf8_lossy(&output.stderr).trim().to_owned();
            return Err(if stderr.is_empty() { "Folder picker failed.".to_owned() } else { stderr });
        }
        Ok(parse_picked_paths(&String::from_utf8_lossy(&output.stdout), '\x1f', true))
    }
}

/// Applies `percent` (snapped to the nearest allowed zoom step) to every engine page webview and notifies it.
/// Uses `app.webviews()` rather than `webview_windows()` because a window hosting a native game child webview
/// is absent from `webview_windows()`. Only menu-initiated changes (`persist: true`) ask the page to persist
/// the zoom choice so startup restoration cannot overwrite a saved zoom.
fn apply_zoom(app: &AppHandle, percent: u32, persist: bool) -> u32 {
    let step = ZOOMS.into_iter().min_by_key(|each| each.abs_diff(percent)).unwrap_or(100);
    ZOOM.store(step, Ordering::Relaxed);
    for (label, each) in app.webviews() {
        if !is_page_label(&label) {
            continue;
        }
        let _ = each.set_zoom(f64::from(step) / 100.0);
        // The page repositions native game views (native-game.tsx) and persists menu-initiated zoom changes.
        let _ = each.eval(format!("dispatchEvent(new CustomEvent('omg-zoom', {{ detail: {{ percent: {step}, persist: {persist} }} }}))"));
    }
    step
}

const APPEARANCE_UNSET: u8 = 0;
const APPEARANCE_SYSTEM: u8 = 1;
const APPEARANCE_LIGHT: u8 = 2;
const APPEARANCE_DARK: u8 = 3;
static LAST_APPEARANCE: AtomicU8 = AtomicU8::new(APPEARANCE_UNSET);

/// Follows the page's appearance without starting a WebView navigation (idempotent across sibling windows).
#[tauri::command]
fn set_appearance(webview: tauri::Webview, app: AppHandle, appearance: &str) -> Result<(), String> {
    require_page(&webview)?;
    let (code, theme) = match appearance {
        "system" => (APPEARANCE_SYSTEM, None),
        "light" => (APPEARANCE_LIGHT, Some(Theme::Light)),
        "dark" => (APPEARANCE_DARK, Some(Theme::Dark)),
        _ => return Err("Unknown appearance.".to_owned()),
    };
    if LAST_APPEARANCE.swap(code, Ordering::AcqRel) != code {
        app.set_theme(theme);
    }
    if smoke() {
        println!("appearance {appearance}");
    }
    Ok(())
}

const ICON_BLACK: &[u8] = include_bytes!("../icons/icon.png");
const ICON_BLUE: &[u8] = include_bytes!("../icons/icon-blue.png");
static APP_ICON: AtomicU8 = AtomicU8::new(0);

fn icon_bytes(kind: u8) -> &'static [u8] {
    if kind == 1 { ICON_BLUE } else { ICON_BLACK }
}

#[cfg(not(target_os = "macos"))]
fn current_icon() -> Option<Image<'static>> {
    Image::from_bytes(icon_bytes(APP_ICON.load(Ordering::Relaxed))).ok()
}

#[cfg(target_os = "macos")]
fn set_macos_dock_icon(bytes: &'static [u8]) {
    use objc2::msg_send;
    use objc2::runtime::{AnyClass, AnyObject};
    unsafe {
        let Some(app_cls) = AnyClass::get(c"NSApplication") else { return };
        let Some(data_cls) = AnyClass::get(c"NSData") else { return };
        let Some(img_cls) = AnyClass::get(c"NSImage") else { return };
        let app: *mut AnyObject = msg_send![app_cls, sharedApplication];
        let data: *mut AnyObject = msg_send![data_cls, dataWithBytes: bytes.as_ptr().cast::<std::ffi::c_void>(), length: bytes.len()];
        if app.is_null() || data.is_null() {
            return;
        }
        let alloc: *mut AnyObject = msg_send![img_cls, alloc];
        let image: *mut AnyObject = msg_send![alloc, initWithData: data];
        if image.is_null() {
            return;
        }
        let _: () = msg_send![app, setApplicationIconImage: image];
        let _: () = msg_send![image, release];
    }
}

/// Switches the desktop app icon between the default classic black and blue variants (idempotent across sibling windows).
#[tauri::command]
fn set_app_icon(webview: tauri::Webview, app: AppHandle, icon: &str) -> Result<(), String> {
    require_page(&webview)?;
    let kind: u8 = match icon {
        "black" => 0,
        "blue" => 1,
        _ => return Err("Unknown app icon.".to_owned()),
    };
    if APP_ICON.swap(kind, Ordering::AcqRel) == kind {
        return Ok(());
    }
    #[cfg(target_os = "macos")]
    {
        let bytes = icon_bytes(kind);
        let _ = app.run_on_main_thread(move || set_macos_dock_icon(bytes));
    }
    #[cfg(not(target_os = "macos"))]
    {
        if let Some(image) = current_icon() {
            for window in app.windows().into_values() {
                let _ = window.set_icon(image.clone());
            }
        }
    }
    Ok(())
}

/// Sets the desktop zoom from Settings › Appearance or startup restore (avoiding redundant broadcasts when unchanged).
#[tauri::command]
fn set_zoom(webview: tauri::Webview, app: AppHandle, percent: u32) -> Result<u32, String> {
    require_page(&webview)?;
    let step = ZOOMS.into_iter().min_by_key(|each| each.abs_diff(percent)).unwrap_or(100);
    if ZOOM.load(Ordering::Relaxed) == step {
        let _ = webview.set_zoom(f64::from(step) / 100.0);
        return Ok(step);
    }
    Ok(apply_zoom(&app, step, false))
}

fn reveal_window(window: &tauri::Window) {
    let _ = window.show();
    let _ = window.unminimize();
    game_view::sync_window_views(window);
    let _ = window.set_focus();
}

/// Shows, unminimizes, and focuses the window (used when clicking a notification while the window is hidden or minimized).
#[tauri::command]
fn focus_window(webview: tauri::Webview) -> Result<(), String> {
    require_page(&webview)?;
    reveal_window(&webview.window());
    Ok(())
}

#[cfg(windows)]
const WINDOWS_APP_ID: &str = "ai.ohmygame.desktop";

#[cfg(windows)]
static ACTIVE_TOASTS: Mutex<Vec<(String, windows::UI::Notifications::ToastNotification)>> = Mutex::new(Vec::new());

#[cfg(any(windows, test))]
fn escape_xml(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    for ch in text.chars() {
        if ch < '\u{20}' && !matches!(ch, '\t' | '\n' | '\r') {
            continue;
        }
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

#[cfg(any(windows, test))]
fn toast_xml(title: &str, body: &str) -> String {
    // Silent audio: the web page owns the user's sound toggle (`runSound`), avoiding double chimes.
    format!(
        "<toast><visual><binding template=\"ToastGeneric\"><text>{}</text><text>{}</text></binding></visual><audio silent=\"true\"/></toast>",
        escape_xml(title),
        escape_xml(body),
    )
}

#[cfg(any(windows, test))]
fn toast_tag(raw: &str) -> String {
    // WinRT ToastNotification.Tag is limited to 16 chars on older Windows 10 builds; hash longer or non-ASCII tags.
    if raw.is_empty() {
        return String::new();
    }
    if raw.len() <= 16 && raw.is_ascii() {
        return raw.to_owned();
    }
    format!("{:016x}", fnv1a64(raw))
}

#[cfg(windows)]
fn retain_toast(key: String, toast: windows::UI::Notifications::ToastNotification) {
    let mut toasts = ACTIVE_TOASTS.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    if !key.is_empty() {
        toasts.retain(|(existing, _)| existing != &key);
    }
    toasts.push((key, toast));
    while toasts.len() > 32 {
        toasts.remove(0);
    }
}

#[cfg(windows)]
fn show_windows_toast(app: AppHandle, label: String, title: &str, body: &str, route: &str, tag: &str) -> windows::core::Result<bool> {
    use windows::{
        core::{HSTRING, IInspectable},
        Data::Xml::Dom::XmlDocument,
        Foundation::TypedEventHandler,
        UI::Notifications::{NotificationSetting, ToastNotification, ToastNotificationManager},
    };
    let notifier = ToastNotificationManager::CreateToastNotifierWithId(&HSTRING::from(WINDOWS_APP_ID))?;
    if matches!(notifier.Setting(), Ok(NotificationSetting::DisabledByManifest)) {
        return Ok(false);
    }
    let doc = XmlDocument::new()?;
    doc.LoadXml(&HSTRING::from(toast_xml(title, body)))?;
    let toast = ToastNotification::CreateToastNotification(&doc)?;
    let normalized_tag = toast_tag(tag);
    if !normalized_tag.is_empty() {
        let _ = toast.SetTag(&HSTRING::from(&normalized_tag));
        let _ = toast.SetGroup(&HSTRING::from("chat"));
    }
    let safe_route = if valid_app_route(route) { route.to_owned() } else { String::new() };
    let app_click = app.clone();
    let handler = TypedEventHandler::<ToastNotification, IInspectable>::new(move |_, _| {
        let app_ui = app_click.clone();
        let label_ui = label.clone();
        let route_ui = safe_route.clone();
        let _ = app_click.run_on_main_thread(move || {
            if !route_ui.is_empty() {
                navigate_or_queue(&app_ui, &route_ui);
            } else if let Some(window) = app_ui.get_window(&label_ui).or_else(|| pick_page_window(&app_ui, false)) {
                reveal_window(&window);
            }
        });
        Ok(())
    });
    let _ = toast.Activated(&handler);
    notifier.Show(&toast)?;
    retain_toast(normalized_tag, toast);
    Ok(true)
}

pub(crate) fn valid_app_route(route: &str) -> bool {
    route.starts_with('/') && !route.starts_with("//")
}

/// Sends a native OS notification on Windows (WinRT Toast) or macOS (`UNUserNotificationCenter`).
/// Returns `true` when handled natively, `false` when the web page should fall back to Web Notifications.
#[tauri::command]
async fn notify_run(
    webview: tauri::Webview,
    #[allow(unused_variables)] app: AppHandle,
    #[allow(unused_variables)] title: String,
    #[allow(unused_variables)] body: String,
    #[allow(unused_variables)] route: String,
    #[allow(unused_variables)] tag: String,
) -> Result<bool, String> {
    require_page(&webview)?;
    #[cfg(windows)]
    {
        Ok(show_windows_toast(app, webview.label().to_owned(), &title, &body, &route, &tag).unwrap_or(false))
    }
    #[cfg(target_os = "macos")]
    {
        Ok(mac_notify::send(&title, &body, Some(&tag), Some(&route)).await.is_ok())
    }
    #[cfg(not(any(windows, target_os = "macos")))]
    {
        Ok(false)
    }
}

/// Returns native OS notification permission on macOS (`granted`, `denied`, `default`, or `unsupported`).
/// When `prompt` is true, requests macOS authorization first if not yet decided.
#[tauri::command]
async fn notification_permission(webview: tauri::Webview, prompt: Option<bool>) -> Result<String, String> {
    require_page(&webview)?;
    #[cfg(target_os = "macos")]
    {
        if prompt == Some(true) {
            Ok(mac_notify::request_permission().await)
        } else {
            Ok(mac_notify::permission().await)
        }
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = prompt;
        Ok("unsupported".to_owned())
    }
}

/// Opens macOS System Settings › Notifications so the user can re-enable blocked app notifications.
#[tauri::command]
fn open_notification_settings(webview: tauri::Webview) -> Result<(), String> {
    require_page(&webview)?;
    #[cfg(target_os = "macos")]
    {
        mac_notify::open_settings()
    }
    #[cfg(not(target_os = "macos"))]
    {
        Ok(())
    }
}

/// Per-webview badge counts so closing or unmounting one window never clears another window's active badge.
static BADGES: Mutex<Option<HashMap<String, u32>>> = Mutex::new(None);

fn publish_badge(app: &AppHandle, count: u32) {
    #[cfg(target_os = "macos")]
    {
        if let Some(window) = app.get_window(MAIN).or_else(|| app.windows().into_values().next()) {
            let _ = window.set_badge_label(if count == 0 { None } else { Some(count.to_string()) });
        }
    }
    #[cfg(windows)]
    {
        let dot = if count == 0 { None } else { Some(windows_badge_dot()) };
        for window in app.windows().into_values() {
            let _ = window.set_overlay_icon(dot.clone());
        }
    }
    #[cfg(not(any(target_os = "macos", windows)))]
    {
        if let Some(window) = app.get_window(MAIN) {
            let _ = window.set_badge_count(if count == 0 { None } else { Some(i64::from(count)) });
        }
    }
}

#[cfg(any(windows, test))]
fn render_windows_badge_dot() -> (Vec<u8>, u32) {
    // 32x32 SDF-antialiased OhMyGame blue dot (#2563eb) with a crisp white rim, sized smaller and
    // tucked slightly toward the lower-right corner so Windows taskbar overlays don't obscure the icon.
    const SIZE: usize = 32;
    const CENTER: f32 = 18.5;
    const INNER_R: f32 = 7.0;
    const OUTER_R: f32 = 9.5;
    const AA: f32 = 0.75;

    let smoothstep = |edge: f32, dist: f32| -> f32 {
        let t = ((edge + AA - dist) / (2.0 * AA)).clamp(0.0, 1.0);
        t * t * (3.0 - 2.0 * t)
    };

    let mut rgba = vec![0u8; SIZE * SIZE * 4];
    for y in 0..SIZE {
        for x in 0..SIZE {
            let dist = ((x as f32 - CENTER).powi(2) + (y as f32 - CENTER).powi(2)).sqrt();
            let alpha = smoothstep(OUTER_R, dist);
            if alpha <= 0.0 {
                continue;
            }
            let fill = smoothstep(INNER_R, dist);
            let blend = |rim: f32, dot: f32| -> u8 { (rim + (dot - rim) * fill).round() as u8 };
            let offset = (y * SIZE + x) * 4;
            rgba[offset..offset + 4].copy_from_slice(&[
                blend(255.0, 0x25 as f32),
                blend(255.0, 0x63 as f32),
                blend(255.0, 0xeb as f32),
                (alpha * 255.0).round() as u8,
            ]);
        }
    }
    (rgba, SIZE as u32)
}

#[cfg(windows)]
fn windows_badge_dot() -> Image<'static> {
    let (rgba, size) = render_windows_badge_dot();
    Image::new_owned(rgba, size, size)
}

fn update_webview_badge(app: &AppHandle, label: &str, count: Option<u32>) {
    let total = {
        let mut lock = BADGES.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        let map = lock.get_or_insert_with(HashMap::new);
        match count {
            Some(value) if value > 0 => {
                map.insert(label.to_owned(), value);
            }
            _ => {
                map.remove(label);
            }
        }
        map.values().copied().max().unwrap_or(0)
    };
    publish_badge(app, total);
}

/// Updates the app-wide Dock badge (macOS) or taskbar overlay dot (Windows).
#[tauri::command]
fn set_badge(webview: tauri::Webview, app: AppHandle, count: u32) -> Result<(), String> {
    require_page(&webview)?;
    update_webview_badge(&app, webview.label(), Some(count));
    Ok(())
}

/// Asks the OS for informational attention once (macOS Dock bounce / Windows taskbar flash).
#[tauri::command]
fn request_attention(webview: tauri::Webview) -> Result<(), String> {
    require_page(&webview)?;
    let _ = webview.window().request_user_attention(Some(UserAttentionType::Informational));
    Ok(())
}

/// `name` in `folder`, or with " 2", " 3"… before its extension when that is taken.
fn free_path(folder: &Path, name: &str) -> PathBuf {
    let (stem, extension) = match name.rfind('.') {
        Some(at) if at > 0 => (&name[..at], &name[at..]),
        _ => (name, ""),
    };
    (1..)
        .map(|number| folder.join(if number == 1 { name.to_owned() } else { format!("{stem} {number}{extension}") }))
        .find(|path| !path.exists())
        .expect("a free name")
}

fn reveal(path: &Path) {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        // Explorer reads the path from the same argument, quoted inside it.
        let _ = Command::new("explorer").raw_arg(format!("/select,\"{}\"", path.display())).spawn();
    }
    #[cfg(target_os = "macos")]
    let _ = Command::new("open").arg("-R").arg(path).spawn();
    #[cfg(not(any(windows, target_os = "macos")))]
    if let Some(folder) = path.parent() {
        let _ = Command::new("xdg-open").arg(folder).spawn();
    }
}

/// On this computer: the game's preview and other local pages the engine serves.
fn loopback(url: &Url) -> bool {
    matches!(url.scheme(), "http" | "https") && matches!(url.host_str(), Some("127.0.0.1" | "localhost" | "[::1]"))
}

/// A game in OhMyGame's community, which its page plays in a frame (`/community/<id>`).
fn community_game(url: &Url) -> bool {
    url.scheme() == "https" && url.host_str().is_some_and(|host| host.ends_with(".ohmygame.zone"))
}

/// A game allowed in a game view or standalone Play window: a community game (`https://*.ohmygame.zone`) or a local
/// project preview on loopback (`http://localhost:<port>` / `http://127.0.0.1:<port>`, never the engine's or page's own origin).
pub(crate) fn playable_game(url: &Url, engine_origin: Option<&Url>, page_origin: Option<&Url>) -> bool {
    community_game(url)
        || (url.scheme() == "http"
            && loopback(url)
            && url.port().is_some()
            && engine_origin.is_none_or(|engine| !same_origin(url, engine))
            && page_origin.is_none_or(|page| !same_origin(url, page)))
}

/// Decides native WebView permission requests by view role: only the engine's own page receives automatic
/// Notifications; sign-in popups (`popup-*`) are denied sensitive device/privacy permissions; game views and
/// user-opted-in previews fall through to the platform prompt (`Default`).
fn decide_permission(label: &str, on_engine_page: bool, kind: PermissionKind) -> PermissionResponse {
    match kind {
        PermissionKind::Notifications if on_engine_page => PermissionResponse::Allow,
        PermissionKind::Notifications => PermissionResponse::Deny,
        PermissionKind::Camera
        | PermissionKind::Microphone
        | PermissionKind::DisplayCapture
        | PermissionKind::Geolocation
        | PermissionKind::ClipboardRead
        | PermissionKind::Midi
        | PermissionKind::FileSystemAccess
            if label.starts_with("popup-") =>
        {
            PermissionResponse::Deny
        }
        _ => PermissionResponse::Default,
    }
}

fn game_window_label(url: &Url) -> String {
    if community_game(url) {
        let host = url.host_str().unwrap_or_default();
        let slug: String = host.split('.').next().unwrap_or_default().chars().filter(|each| each.is_ascii_alphanumeric() || *each == '-').collect();
        format!("play-{slug}")
    } else {
        format!("play-local-{}", url.port().unwrap_or_default())
    }
}

/// Latest URL shown by each standalone game window (`play-*`), so navigating to another subpage updates the close event.
static GAME_WINDOW_URLS: Mutex<Option<HashMap<String, String>>> = Mutex::new(None);

fn game_window_urls<T>(change: impl FnOnce(&mut HashMap<String, String>) -> T) -> T {
    let mut lock = GAME_WINDOW_URLS.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    change(lock.get_or_insert_with(HashMap::new))
}

/// A community game or local project preview in a window of its own: one window per game, which comes forward when asked
/// again (navigating if pointed at another subpage on the same preview server); `close` closes it and `reload` reloads
/// it in place without stealing focus. When it closes, the page that opened it hears so (`omg-game-window` with the
/// window's current address) and resumes playing inline. Its page navigates and opens popups as the game's view's
/// (`game_view::navigates`, `game_view::new_window`). Async: on Windows a window made from a synchronous command
/// deadlocks (Tauri's docs).
#[tauri::command]
async fn game_window(webview: tauri::Webview, url: String, title: String, close: bool, reload: Option<bool>, width: Option<f64>, height: Option<f64>) -> Result<(), String> {
    require_page(&webview)?;
    let address = Url::parse(&url).map_err(|cause| cause.to_string())?;
    let engine_origin = current_engine_origin();
    let page_origin = webview.url().ok();
    if !playable_game(&address, engine_origin.as_ref(), page_origin.as_ref()) {
        return Err("Only a game preview or community game opens in a window of its own.".to_owned());
    }
    let label = game_window_label(&address);
    let app = webview.app_handle().clone();
    if let Some(window) = app.get_webview_window(&label) {
        if close {
            return window.close().map_err(|cause| cause.to_string());
        }
        let changed = game_window_urls(|map| map.get(&label).map(String::as_str) != Some(address.as_str()));
        if changed {
            let _ = window.set_title(&title);
            window.navigate(address.clone()).map_err(|cause| cause.to_string())?;
            game_window_urls(|map| map.insert(label.clone(), address.to_string()));
        } else if reload == Some(true) {
            window.eval("location.reload()").map_err(|cause| cause.to_string())?;
        }
        if reload == Some(true) {
            return Ok(());
        }
        let _ = window.unminimize();
        return window.set_focus().map_err(|cause| cause.to_string());
    }
    if close || reload == Some(true) {
        return Ok(());
    }
    let inner_width = width.filter(|value| value.is_finite()).map_or(1280.0, |value| value.clamp(240.0, 3840.0));
    let inner_height = height.filter(|value| value.is_finite()).map_or(760.0, |value| value.clamp(240.0, 2160.0));
    let builder = WebviewWindowBuilder::new(&app, &label, WebviewUrl::External(address.clone()))
        .title(title)
        .inner_size(inner_width, inner_height)
        .disable_drag_drop_handler()
        .on_navigation({
            let home = address.clone();
            move |url| game_view::navigates(url, Some(&home))
        })
        .on_new_window({
            let app = app.clone();
            move |url, features| game_view::new_window(&app, url, features)
        });
    #[cfg(not(target_os = "macos"))]
    let builder = match webview_data() {
        Some(folder) => builder.data_directory(folder),
        None => builder,
    };
    let window = builder.build().map_err(|cause| cause.to_string())?;
    #[cfg(not(target_os = "macos"))]
    if let Some(image) = current_icon() {
        let _ = window.set_icon(image);
    }
    game_view::configure_window(&window);
    game_window_urls(|map| map.insert(label.clone(), address.to_string()));
    broadcast_game_window(&app, address.as_str(), true);
    let closed_label = label.clone();
    window.on_window_event(move |event| {
        if matches!(event, WindowEvent::Destroyed) {
            clear_crash_history(&closed_label);
            let latest_url = game_window_urls(|map| map.remove(&closed_label)).unwrap_or_else(|| url.clone());
            broadcast_game_window(&app, &latest_url, false);
        }
    });
    Ok(())
}

fn broadcast_game_window(app: &AppHandle, url: &str, open: bool) {
    let detail = serde_json::json!({ "url": url, "open": open });
    let script = format!("dispatchEvent(new CustomEvent('omg-game-window', {{ detail: {detail} }}))");
    for (label, page) in app.webviews() {
        if is_page_label(&label) {
            let _ = page.eval(&script);
        }
    }
}

/// Updates the calling page window's native OS title and registers its current route for smart focus & notifications.
#[tauri::command]
fn set_window_info(webview: tauri::Webview, title: String, route: String) -> Result<(), String> {
    require_page(&webview)?;
    let label = webview.label().to_owned();
    let clean = sanitize_window_title(&title);
    let title_changed = {
        let mut guard = WINDOW_TITLES.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        let map = guard.get_or_insert_with(HashMap::new);
        if map.get(&label).map(String::as_str) == Some(clean.as_str()) {
            false
        } else {
            map.insert(label.clone(), clean.clone());
            true
        }
    };
    if title_changed {
        let _ = webview.window().set_title(&clean);
    }
    if valid_app_route(&route) {
        set_window_route(&label, Some(route));
    }
    Ok(())
}

/// Opens an internal app route in a peer desktop window (reusing and focusing an existing window already on the same
/// `/p/<name>` project unless `force_new` is true). Async: on Windows building a window synchronously deadlocks.
#[tauri::command]
async fn open_window(webview: tauri::Webview, app: AppHandle, path: String, force_new: Option<bool>) -> Result<(), String> {
    require_page(&webview)?;
    if !valid_app_route(&path) {
        return Err("Only an internal OhMyGame page opens in a desktop window.".to_owned());
    }
    let anchor = webview.window();
    open_page_window(&app, Some(&anchor), &path, force_new == Some(true))
}

/// Focuses an existing peer window already showing `route`'s project, forwarding any `?chat=...` query.
fn focus_existing_project_window(app: &AppHandle, route: &str) -> bool {
    let Some(existing_label) = find_window_for_project(app, route) else {
        return false;
    };
    let Some(window) = app.get_window(&existing_label) else {
        return false;
    };
    reveal_window(&window);
    if route.contains('?') {
        if let Some(page) = app.get_webview(&existing_label) {
            navigate_page(&page, route);
        }
    }
    true
}

/// Applies bounds, frameless chrome, route tracking, lifecycle hooks, and current zoom to a newly built peer window.
fn configure_peer_page_window(window: &tauri::WebviewWindow, label: &str, route: String, bounds: window_state::WindowBounds) {
    window_state::apply_bounds(window, &bounds);
    frameless(window);
    set_window_route(label, Some(route));
    attach_page_window_events(window, Some(bounds));
    let zoom = ZOOM.load(Ordering::Relaxed);
    if zoom != 100 {
        let _ = window.set_zoom(f64::from(zoom) / 100.0);
    }
}

fn open_page_window(app: &AppHandle, anchor: Option<&tauri::Window>, route: &str, force_new: bool) -> Result<(), String> {
    if !valid_app_route(route) {
        return Err("Only an internal OhMyGame page opens in a desktop window.".to_owned());
    }
    if !force_new && focus_existing_project_window(app, route) {
        return Ok(());
    }
    let Some(engine) = current_engine_origin() else {
        queue_pending_navigate(route.to_owned());
        show(app);
        return Ok(());
    };
    let target = engine.join(route).map_err(|cause| cause.to_string())?;
    if !same_origin(&target, &engine) {
        return Err("Only an internal OhMyGame page opens in a desktop window.".to_owned());
    }
    let label = format!("page-{}", WINDOWS.fetch_add(1, Ordering::Relaxed));
    let bounds = window_state::resolve_cascaded_bounds(app, anchor, smoke());
    let (theme, bg) = window_state::initial_appearance();
    let mut builder = page_window(app, &label, WebviewUrl::External(target), true)
        .title("OhMyGame")
        .visible(false)
        .min_inner_size(720.0, 480.0)
        .background_color(bg);
    if let Some(theme) = theme {
        builder = builder.theme(Some(theme));
    }
    let window = builder.build().map_err(|cause| cause.to_string())?;
    configure_peer_page_window(&window, &label, route.to_owned(), bounds);
    let _ = window.show();
    let _ = window.set_focus();
    Ok(())
}

fn same_origin(a: &Url, b: &Url) -> bool {
    a.scheme() == b.scheme() && a.host_str() == b.host_str() && a.port_or_known_default() == b.port_or_known_default()
}

/// Whether a navigation inside a page window stays in-place: the main frame is locked to the engine's own origin
/// (plus internal `about`/`blob`/`data` documents), while subframes may also load loopback previews and community games.
fn page_navigation_stays(url: &Url, engine: &Url, main_frame: bool) -> bool {
    same_origin(url, engine)
        || matches!(url.scheme(), "about" | "blob" | "data")
        || (!main_frame && (loopback(url) || community_game(url)))
}

fn take_pending_navigate_for(label: &str) -> Option<String> {
    let mut guard = PENDING_NAVIGATE.lock().ok()?;
    let matches = guard.as_ref().is_some_and(|(target, _)| target.as_deref().is_none_or(|wanted| wanted == label));
    if matches { guard.take().map(|(_, route)| route) } else { None }
}

fn clear_pending_navigate_for(label: &str) {
    if let Ok(mut guard) = PENDING_NAVIGATE.lock() {
        if guard.as_ref().is_some_and(|(target, _)| target.as_deref() == Some(label)) {
            *guard = None;
        }
    }
}

fn queue_pending_navigate(route: String) {
    if let Ok(mut guard) = PENDING_NAVIGATE.lock() {
        *guard = Some((None, route));
    }
}

fn queue_pending_navigate_for(label: String, route: String) {
    if let Ok(mut guard) = PENDING_NAVIGATE.lock() {
        *guard = Some((Some(label), route));
    }
}

fn navigate_page(page: &tauri::Webview, route: &str) {
    let quoted = serde_json::to_string(route).unwrap_or_else(|_| "\"/\"".to_owned());
    let _ = page.eval(format!(
        "(() => {{ const to = {quoted}; if (location.pathname === '/login') {{ const u = new URL(location.href); u.searchParams.set('then', to); history.replaceState(null, '', u.pathname + u.search + u.hash); }} else {{ dispatchEvent(new CustomEvent('omg-navigate', {{ detail: to }})); }} }})()"
    ));
}

fn navigate_or_queue(app: &AppHandle, route: &str) {
    // Prefer an existing window already displaying the target project so notifications never hijack unrelated work.
    if let Some(existing_label) = find_window_for_project(app, route) {
        if let Some(window) = app.get_window(&existing_label) {
            reveal_window(&window);
            if is_page_loaded(&existing_label) {
                if let Some(page) = app.get_webview(&existing_label) {
                    navigate_page(&page, route);
                    return;
                }
            } else {
                queue_pending_navigate_for(existing_label, route.to_owned());
                return;
            }
        }
    }
    if let Some(window) = pick_page_window(app, true) {
        if let Some(page) = app.get_webview(window.label()) {
            reveal_window(&window);
            navigate_page(&page, route);
            return;
        }
    }
    queue_pending_navigate(route.to_owned());
    show(app);
}

/// Shows an existing page window (preferring visible/last-focused, else revealing a hidden Dock window),
/// or opens the initial window and starts the engine when none exist.
fn show(app: &AppHandle) {
    // A window with a game child is no longer a WebviewWindow in Tauri's lookup.
    if let Some(window) = pick_page_window(app, false) {
        reveal_window(&window);
        ensure_engine_background(app.clone());
        return;
    }
    if SHOWING_MAIN.compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire).is_err() {
        return;
    }
    spawn_main(app.clone(), false);
}

/// Retries engine startup from the startup error page: holds `SHOWING_MAIN` across the error window's
/// destruction so `ExitRequested` keeps the app alive until the replacement page window opens.
/// When `stop_first` is true, explicitly stops the conflicting engine before launching this app's engine.
fn retry_main(app: &AppHandle, stop_first: bool) {
    if SHOWING_MAIN.compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire).is_err() {
        return;
    }
    for (label, window) in app.windows() {
        if is_page_label(&label) {
            let _ = window.destroy();
        }
    }
    spawn_main(app.clone(), stop_first);
}

fn spawn_main(app: AppHandle, stop_first: bool) {
    // Starting (or stopping) the engine can take a moment: not on the main thread.
    std::thread::spawn(move || {
        let guard = ClearFlag(&SHOWING_MAIN);
        if stop_first {
            let _ = stop_engine_for_maintenance();
        }
        let address = sign_in_address();
        let handle = app.clone();
        let _ = app.run_on_main_thread(move || {
            let _guard = guard;
            if let Err(cause) = make_main(&handle, address) {
                eprintln!("Could not open the window: {cause}");
            }
        });
    });
}

fn attach_page_window_events(window: &tauri::WebviewWindow, initial_bounds: Option<window_state::WindowBounds>) {
    let tracked = window.clone();
    let last_bounds = Mutex::new(initial_bounds);
    window.on_window_event(move |event| match event {
        WindowEvent::CloseRequested {
            #[cfg(target_os = "macos")]
            api,
            ..
        } => {
            if let Ok(mut guard) = last_bounds.lock() {
                window_state::record_window_bounds(&tracked, &mut guard, smoke(), true);
            } else {
                window_state::flush_pending_bounds();
            }
            // On macOS only the last remaining page window hides to the Dock; closing any peer window destroys it cleanly.
            #[cfg(target_os = "macos")]
            if page_window_count(tracked.app_handle()) <= 1 {
                api.prevent_close();
                let _ = tracked.hide();
                game_view::sync_window_views(&tracked.as_ref().window());
            }
        }
        WindowEvent::Moved(_) | WindowEvent::Resized(_) => {
            if let Ok(mut guard) = last_bounds.lock() {
                window_state::record_window_bounds(&tracked, &mut guard, smoke(), false);
            }
        }
        WindowEvent::Focused(true) => {
            set_last_focused_page(Some(tracked.label()));
            game_view::sync_window_views(&tracked.as_ref().window());
            ensure_engine_on_focus(tracked.app_handle());
            if let Some(page) = tracked.app_handle().get_webview(tracked.label()) {
                let _ = page.eval("dispatchEvent(new Event('omg-window-focus'))");
            }
        }
        WindowEvent::Destroyed => {
            let label = tracked.label();
            set_page_loaded(label, false);
            set_window_route(label, None);
            if let Ok(mut guard) = WINDOW_TITLES.lock() {
                if let Some(map) = guard.as_mut() {
                    map.remove(label);
                }
            }
            clear_pending_navigate_for(label);
            clear_last_focused_if(label);
            if !SHOWING_MAIN.load(Ordering::Acquire) {
                clear_crash_history(label);
            }
            set_drag_active(label, false);
            update_webview_badge(tracked.app_handle(), label, None);
        }
        _ => {}
    });
}

fn make_main(app: &AppHandle, address: Result<Url, StartupError>) -> tauri::Result<()> {
    if let Some(window) = pick_page_window(app, false) {
        reveal_window(&window);
        return Ok(());
    }
    set_page_loaded(MAIN, false);
    let (url, engine) = match address {
        Ok(mut url) => {
            if url.path() == "/login" && !url.query_pairs().any(|(key, _)| key == "then") {
                if let Some(route) = take_pending_navigate_for(MAIN) {
                    url.query_pairs_mut().append_pair("then", &route);
                }
            }
            (WebviewUrl::External(url.clone()), Some(url))
        }
        Err(error) => {
            let mut page = Url::parse("tauri://localhost/index.html").expect("a URL");
            page.query_pairs_mut().append_pair("error", &error.message);
            page.query_pairs_mut().append_pair("lang", if preferred_chinese() { "zh" } else { "en" });
            if error.can_stop_other {
                page.query_pairs_mut().append_pair("stop", "1");
            }
            (WebviewUrl::App(format!("index.html?{}", page.query().unwrap_or_default()).into()), None)
        }
    };
    set_engine_origin(engine.clone());
    if engine.is_some() {
        mark_engine_healthy();
    }
    let bounds = window_state::resolve_initial_bounds(app, smoke());
    let (theme, bg) = window_state::initial_appearance();
    let mut builder = page_window(app, MAIN, url, engine.is_some())
        .title("OhMyGame")
        .visible(false)
        .min_inner_size(720.0, 480.0)
        .background_color(bg);
    if let Some(theme) = theme {
        builder = builder.theme(Some(theme));
    }
    let window = builder.build()?;
    window_state::apply_bounds(&window, &bounds);
    frameless(&window);
    attach_page_window_events(&window, Some(bounds));
    let _ = window.show();
    Ok(())
}

static ACTIVE_DRAGS: Mutex<Option<HashSet<String>>> = Mutex::new(None);

fn set_drag_active(label: &str, active: bool) -> bool {
    let mut guard = ACTIVE_DRAGS.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    let set = guard.get_or_insert_with(HashSet::new);
    if active {
        set.insert(label.to_owned())
    } else {
        set.remove(label)
    }
}

fn is_drag_active(label: &str) -> bool {
    let guard = ACTIVE_DRAGS.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    guard.as_ref().is_some_and(|set| set.contains(label))
}

/// Converts a Tauri `DragDropEvent` position into CSS viewport coordinates (`document.elementFromPoint`).
/// wry's macOS WKWebView reports AppKit logical points (already divided by scale_factor), while Windows WebView2
/// reports physical pixels from `ScreenToClient`; both need dividing by the page's zoom factor.
fn drop_css_point(_webview: &tauri::Webview, position: tauri::PhysicalPosition<f64>) -> (f64, f64) {
    #[cfg(target_os = "macos")]
    let scale = 1.0;
    #[cfg(not(target_os = "macos"))]
    let scale = _webview.window().scale_factor().unwrap_or(1.0);
    let zoom = f64::from(ZOOM.load(Ordering::Relaxed)).max(50.0) / 100.0;
    let factor = scale * zoom;
    (position.x / factor, position.y / factor)
}

fn dispatch_file_drop(webview: &tauri::Webview, detail: &serde_json::Value) {
    if let Ok(json) = serde_json::to_string(detail) {
        let _ = webview.eval(format!("dispatchEvent(new CustomEvent('omg-file-drop', {{ detail: {json} }}))"));
    }
}

/// Forwards native OS file drags (`WebviewEvent::DragDrop`, used because Tauri's `unstable` multi-webview mode
/// routes drags as webview events rather than window events) to the engine's page as `omg-file-drop` CustomEvents,
/// carrying real disk paths (folders stay un-zipped, files stay un-uploaded on macOS and Windows alike).
fn forward_file_drop(webview: &tauri::Webview, event: &tauri::DragDropEvent) {
    if require_page(webview).is_err() {
        return;
    }
    let label = webview.label();
    match event {
        tauri::DragDropEvent::Enter { paths, position } => {
            if paths.is_empty() {
                set_drag_active(label, false);
                return;
            }
            set_drag_active(label, true);
            let (x, y) = drop_css_point(webview, *position);
            dispatch_file_drop(webview, &serde_json::json!({ "kind": "enter", "x": x, "y": y, "count": paths.len() }));
        }
        tauri::DragDropEvent::Over { position } => {
            if !is_drag_active(label) {
                return;
            }
            let (x, y) = drop_css_point(webview, *position);
            dispatch_file_drop(webview, &serde_json::json!({ "kind": "over", "x": x, "y": y }));
        }
        tauri::DragDropEvent::Leave => {
            if !set_drag_active(label, false) {
                return;
            }
            dispatch_file_drop(webview, &serde_json::json!({ "kind": "leave" }));
        }
        tauri::DragDropEvent::Drop { paths, position } => {
            set_drag_active(label, false);
            if paths.is_empty() {
                dispatch_file_drop(webview, &serde_json::json!({ "kind": "leave" }));
                return;
            }
            let (x, y) = drop_css_point(webview, *position);
            let target = webview.clone();
            let dropped = paths.clone();
            tauri::async_runtime::spawn(async move {
                let entries = tauri::async_runtime::spawn_blocking(move || clipboard::collect_dropped_entries(&dropped)).await.unwrap_or_default();
                if entries.is_empty() {
                    dispatch_file_drop(&target, &serde_json::json!({ "kind": "leave" }));
                    return;
                }
                dispatch_file_drop(&target, &serde_json::json!({ "kind": "drop", "x": x, "y": y, "entries": entries }));
            });
        }
        _ => {}
    }
}

/// A window on the engine. Its own pages and files open in more windows like it, signed in; anything else
/// (a game's preview, a shared link) goes to the browser.
fn page_window<'a>(app: &'a AppHandle, label: &str, url: WebviewUrl, has_engine: bool) -> WebviewWindowBuilder<'a, tauri::Wry, AppHandle> {
    let retry = app.clone();
    let nav_label = label.to_owned();
    let opener = app.clone();
    let new_window_label = label.to_owned();
    // Native OS file drags come through Tauri's `WebviewEvent::DragDrop` (with real disk paths on macOS and Windows);
    // in-page drags (panel tabs, sidebar order, asset tiles) use Pointer Events so they never conflict.
    let builder = new_window(app, label, url)
        .on_navigation(move |url| {
            if !has_engine {
                if url.scheme() == "retry" {
                    retry_main(&retry, false);
                    return false;
                }
                if url.scheme() == "stop-and-retry" {
                    retry_main(&retry, true);
                    return false;
                }
                return true;
            }
            // Every frame's navigations come here, not only the window's: the main frame stays locked to the engine's
            // own origin, while subframes may load loopback previews, srcdoc plugin panels, and community games.
            // Reads the live engine origin so restarting the engine on a new port stays inside the window.
            match current_engine_origin() {
                Some(engine) if !page_navigation_stays(url, &engine, webkit::main_frame()) => {
                    open_in_browser_for(Some(retry.clone()), Some(nav_label.clone()), url.clone());
                    false
                }
                _ => true,
            }
        })
        .on_download(|_, event| {
            // A download (Export ZIP, Export web build) goes to Downloads under a name not taken yet, and the
            // finished file shows in Finder, as a browser does; WebKit saves nowhere without being told where.
            static SAVED: std::sync::Mutex<Vec<(Url, PathBuf)>> = std::sync::Mutex::new(Vec::new());
            match event {
                tauri::webview::DownloadEvent::Requested { url, destination } => {
                    let name = destination.file_name().map(|name| name.to_string_lossy().into_owned()).filter(|name| !name.is_empty()).unwrap_or_else(|| "download".to_owned());
                    // WebView2's own choice keeps a Downloads folder the person moved; else ~/Downloads.
                    let chosen = destination.parent().filter(|folder| cfg!(windows) && !folder.as_os_str().is_empty()).map(Path::to_path_buf);
                    let Some(folder) = chosen.or_else(|| window_state::user_home().map(|home| home.join("Downloads"))) else {
                        return false;
                    };
                    let _ = std::fs::create_dir_all(&folder);
                    *destination = free_path(&folder, &name);
                    if let Ok(mut saved) = SAVED.lock() {
                        saved.push((url, destination.clone()));
                    }
                    true
                }
                tauri::webview::DownloadEvent::Finished { url, success, .. } => {
                    let path = SAVED.lock().ok().and_then(|mut saved| saved.iter().position(|(each, _)| *each == url).map(|at| saved.remove(at).1));
                    if let (true, Some(path)) = (success, path) {
                        reveal(&path);
                    }
                    true
                }
                _ => true,
            }
        })
        .on_new_window(move |url, features| match current_engine_origin() {
            Some(engine) if has_engine && same_origin(&url, &engine) => {
                let route = format!(
                    "{}{}",
                    url.path(),
                    url.query().map(|q| format!("?{q}")).unwrap_or_default()
                );
                if focus_existing_project_window(&opener, &route) {
                    return NewWindowResponse::Deny;
                }
                let label = format!("page-{}", WINDOWS.fetch_add(1, Ordering::Relaxed));
                // Made blank: WebKit and WebView2 load the address into it themselves (WebView2 refuses one already loading).
                let blank = Url::parse("about:blank").expect("about:blank is an address");
                let anchor = opener.get_window(&new_window_label);
                let bounds = window_state::resolve_cascaded_bounds(&opener, anchor.as_ref(), smoke());
                let (theme, bg) = window_state::initial_appearance();
                let mut builder = page_window(&opener, &label, WebviewUrl::External(blank), true)
                    .window_features(features)
                    .title("OhMyGame")
                    .min_inner_size(720.0, 480.0)
                    .background_color(bg);
                if let Some(theme) = theme {
                    builder = builder.theme(Some(theme));
                }
                match builder.build() {
                    Ok(window) => {
                        configure_peer_page_window(&window, &label, route, bounds);
                        NewWindowResponse::Create { window }
                    }
                    Err(_) => NewWindowResponse::Deny,
                }
            }
            _ => {
                open_in_browser_for(Some(opener.clone()), Some(new_window_label.clone()), url);
                NewWindowResponse::Deny
            }
        })
        .on_page_load(move |window, payload| {
            // A page loading anew starts without a game: the one the last page placed goes.
            if matches!(payload.event(), PageLoadEvent::Started) {
                set_page_loaded(window.label(), false);
                game_view::remove(window.app_handle(), &format!("{}{}", game_view::GAME, window.label()));
                update_webview_badge(window.app_handle(), window.label(), None);
            }
            if matches!(payload.event(), PageLoadEvent::Finished) {
                set_page_loaded(window.label(), true);
                let zoom = ZOOM.load(Ordering::Relaxed);
                if zoom != 100 {
                    let _ = window.set_zoom(f64::from(zoom) / 100.0);
                }
                if let Some(route) = take_pending_navigate_for(window.label()) {
                    navigate_page(window.as_ref(), &route);
                }
            }
            if smoke() && matches!(payload.event(), PageLoadEvent::Finished) {
                println!("loaded {}", payload.url());
                let app = window.app_handle().clone();
                std::thread::spawn(move || {
                    // OMG_DESKTOP_SMOKE_HOLD: milliseconds more on screen, for a screenshot.
                    let hold = std::env::var("OMG_DESKTOP_SMOKE_HOLD").ok().and_then(|ms| ms.parse().ok()).unwrap_or(500);
                    std::thread::sleep(Duration::from_millis(hold));
                    app.exit(0);
                });
            }
        });
    title_bar(builder, label).initialization_script(include_str!("context-menu.js"))
}

/// On macOS, as OhMyGame's window: no title bar of its own; the page's top row (42px) is it, with the window's controls
/// over its left end, centred on the row as the sidebar toggle is. Electron's `trafficLightPosition: { x: 13, y: 13 }`
/// puts the buttons' top at 13; tao's y makes the buttons' strip y taller than a button and leaves each 6px up from its
/// foot (AppKit's 16px button at y 6), so its 19 puts their middle at 21, where Electron's 13 does. The position goes on
/// the window (tao keeps it there through redraws), not the builder's `traffic_light_position`: that one goes to the
/// page's view, which with the game's view beside it (`unstable`, game_view.rs) is a child and ignores it.
#[cfg(target_os = "macos")]
fn new_window<'a>(app: &'a AppHandle, label: &str, url: WebviewUrl) -> WebviewWindowBuilder<'a, tauri::Wry, AppHandle> {
    use tauri::utils::config::{LogicalPosition, WindowConfig};
    let config = WindowConfig {
        label: label.to_owned(),
        url: url.clone(),
        title_bar_style: tauri::TitleBarStyle::Overlay,
        hidden_title: true,
        traffic_light_position: Some(LogicalPosition { x: 13.0, y: 19.0 }),
        ..WindowConfig::default()
    };
    // Only a parent window that is not there fails it; there is none.
    WebviewWindowBuilder::from_config(app, &config).unwrap_or_else(|_| WebviewWindowBuilder::new(app, label, url))
}

/// On Windows every engine page window (`main`, `page-*`) uses OhMyGame's frameless chrome with custom top-right
/// window controls (`WindowControls` in shell.tsx) and hidden menu bar (`frameless`).
#[cfg(not(target_os = "macos"))]
fn new_window<'a>(app: &'a AppHandle, label: &str, url: WebviewUrl) -> WebviewWindowBuilder<'a, tauri::Wry, AppHandle> {
    let make = || {
        let builder = WebviewWindowBuilder::new(app, label, url.clone()).decorations(!(cfg!(windows) && is_page_label(label)));
        match webview_data() {
            Some(folder) => builder.data_directory(folder),
            None => builder,
        }
    };
    current_icon().and_then(|image| make().icon(image).ok()).unwrap_or_else(make)
}

/// Where WebView2 keeps the pages' data on Windows: %LOCALAPPDATA%\ai.ohmygame.desktop, the folder Tauri picks, said
/// outright. When Tauri can't resolve it, WebView2 falls back to a folder beside the program, inside the install
/// that `omg update` replaces (and the package's own folder when it is tried). Other systems leave it to Tauri.
#[cfg(not(target_os = "macos"))]
pub(crate) fn webview_data() -> Option<PathBuf> {
    if cfg!(windows) {
        std::env::var_os("LOCALAPPDATA").map(|data| PathBuf::from(data).join("ai.ohmygame.desktop"))
    } else {
        None
    }
}

/// The page knows it is in the shell's window with no title bar before it draws (desktop-macos, desktop-windows), and
/// marks where it drags the window (data-tauri-drag-region, which capabilities/main.json lets the engine's page ask
/// for); on Windows it also draws the window's controls.
fn title_bar<'a>(builder: WebviewWindowBuilder<'a, tauri::Wry, AppHandle>, label: &str) -> WebviewWindowBuilder<'a, tauri::Wry, AppHandle> {
    let mark = if cfg!(target_os = "macos") {
        "desktop-macos"
    } else if cfg!(windows) && is_page_label(label) {
        "desktop-windows"
    } else {
        return builder;
    };
    builder.initialization_script(format!(
        "(function mark() {{ if (document.documentElement) document.documentElement.classList.add('{mark}'); else document.addEventListener('readystatechange', mark, {{ once: true }}); }})();"
    ))
}

/// The frameless window has no room for a Windows menu bar. WebView2 handles its shortcuts (shortcuts.rs).
fn frameless(window: &tauri::WebviewWindow) {
    if cfg!(windows) {
        let _ = window.hide_menu();
    }
}

/// The page zoom the View menu and Settings › Appearance set, in percent, as OhMyGame's (Electron's) steps.
static ZOOM: AtomicU32 = AtomicU32::new(100);
const ZOOMS: [u32; 13] = [50, 67, 75, 80, 90, 100, 110, 125, 150, 175, 200, 250, 300];

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum MenuLanguage {
    System,
    English,
    Chinese,
}

const MENU_LANG_UNSET: u8 = 0;
const MENU_LANG_SYSTEM: u8 = 1;
const MENU_LANG_EN: u8 = 2;
const MENU_LANG_ZH: u8 = 3;
static MENU_LANGUAGE: AtomicU8 = AtomicU8::new(MENU_LANG_UNSET);
static MENU_BUILT_CHINESE: AtomicU8 = AtomicU8::new(0);

fn normalize_menu_language(raw: &str) -> Result<MenuLanguage, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.eq_ignore_ascii_case("system") {
        return Ok(MenuLanguage::System);
    }
    let lower = trimmed.to_ascii_lowercase();
    if lower == "en" || lower.starts_with("en-") || lower.starts_with("en_") {
        return Ok(MenuLanguage::English);
    }
    if lower == "zh" || lower.starts_with("zh-") || lower.starts_with("zh_") {
        return Ok(MenuLanguage::Chinese);
    }
    Err(format!("Unknown menu language: {trimmed}"))
}

fn resolve_menu_chinese(override_lang: Option<MenuLanguage>, saved_zh: Option<bool>, system_zh: bool) -> bool {
    match override_lang {
        Some(MenuLanguage::Chinese) => true,
        Some(MenuLanguage::English) => false,
        Some(MenuLanguage::System) => system_zh,
        None => saved_zh.unwrap_or(system_zh),
    }
}

fn stored_menu_language() -> Option<MenuLanguage> {
    match MENU_LANGUAGE.load(Ordering::Acquire) {
        MENU_LANG_SYSTEM => Some(MenuLanguage::System),
        MENU_LANG_EN => Some(MenuLanguage::English),
        MENU_LANG_ZH => Some(MenuLanguage::Chinese),
        _ => None,
    }
}

#[cfg(any(target_os = "macos", all(not(windows), test)))]
fn parse_apple_languages_first(stdout: &str) -> Option<&str> {
    let body = stdout.split_once('(').map_or(stdout, |(_, rest)| rest);
    body.split([',', ')']).map(|entry| entry.trim().trim_matches('"')).find(|entry| !entry.is_empty())
}

#[cfg(any(not(any(target_os = "macos", windows)), test))]
fn parse_posix_locale_chinese(value: &str) -> Option<bool> {
    let trimmed = value.trim();
    if trimmed.is_empty() {
        return None;
    }
    let lower = trimmed.to_ascii_lowercase();
    if lower == "c" || lower == "posix" || lower.starts_with("c.") {
        return Some(false);
    }
    Some(lower == "zh" || lower.starts_with("zh_") || lower.starts_with("zh-"))
}

/// Chinese when the system's first language is: used as the default when no explicit `omg.language` is chosen.
fn detect_chinese() -> bool {
    #[cfg(windows)]
    {
        #[link(name = "kernel32")]
        extern "system" {
            fn GetUserDefaultUILanguage() -> u16;
        }
        const LANG_CHINESE: u16 = 0x04;
        // SAFETY: takes nothing and only reads the user's setting.
        (unsafe { GetUserDefaultUILanguage() } & 0x3ff) == LANG_CHINESE
    }
    #[cfg(target_os = "macos")]
    {
        Command::new("defaults")
            .args(["read", "-g", "AppleLanguages"])
            .output()
            .is_ok_and(|output| parse_apple_languages_first(&String::from_utf8_lossy(&output.stdout)).is_some_and(|first| first.starts_with("zh")))
    }
    #[cfg(not(any(target_os = "macos", windows)))]
    {
        ["LC_ALL", "LC_MESSAGES", "LANG"]
            .into_iter()
            .find_map(|key| std::env::var(key).ok().and_then(|value| parse_posix_locale_chinese(&value)))
            .unwrap_or(false)
    }
}

fn chinese() -> bool {
    static CHINESE: OnceLock<bool> = OnceLock::new();
    *CHINESE.get_or_init(detect_chinese)
}

/// Preferred UI language for menus, crash recovery prompts, and startup error pages:
/// runtime `set_menu_language` override first, then saved `omg.language` from `ui.json`, then OS language.
fn preferred_chinese() -> bool {
    if let Some(override_lang) = stored_menu_language() {
        return resolve_menu_chinese(Some(override_lang), None, chinese());
    }
    resolve_menu_chinese(None, window_state::saved_chinese(), chinese())
}

/// OhMyGame's application menu: the usual App, File, Edit and Window, and View with Reload (⌘R), the developer
/// tools, zoom and full screen. On Windows, in the window: File with Settings, Close Window and Quit, and View; the page edits text as it is.
fn build_menu(app: &AppHandle, zh: bool) -> tauri::Result<Menu<tauri::Wry>> {
    let say = |en: &'static str, cn: &'static str| if zh { cn } else { en };
    let item = |id: &str, en: &'static str, cn: &'static str, keys: &str| MenuItem::with_id(app, id, say(en, cn), true, Some(keys));
    let separator = || PredefinedMenuItem::separator(app);
    if !cfg!(target_os = "macos") {
        let file = Submenu::with_items(
            app,
            say("&File", "文件(&F)"),
            true,
            &[
                &item("new-window", "New Window", "新建窗口", "Ctrl+Shift+N")?,
                &item("settings", "Settings…", "设置…", "Ctrl+,")?,
                &separator()?,
                &item("close-window", "Close Window", "关闭窗口", "Ctrl+W")?,
                &item("quit", "Quit OhMyGame", "退出 OhMyGame", "Ctrl+Q")?,
            ],
        )?;
        let view = Submenu::with_items(
            app,
            say("&View", "显示(&V)"),
            true,
            &[
                &item("reload", "Reload", "重新加载", "Ctrl+R")?,
                &item("force-reload", "Force Reload", "强制重新加载", "Ctrl+Shift+R")?,
                &item("devtools", "Toggle Developer Tools", "切换开发者工具", "Ctrl+Shift+I")?,
                &separator()?,
                &item("zoom-reset", "Actual Size", "实际大小", "Ctrl+0")?,
                &item("zoom-in", "Zoom In", "放大", "Ctrl+=")?,
                &item("zoom-out", "Zoom Out", "缩小", "Ctrl+-")?,
                &separator()?,
                &item("fullscreen", "Toggle Full Screen", "切换全屏幕", "F11")?,
            ],
        )?;
        return Menu::with_items(app, &[&file, &view]);
    }
    let application = Submenu::with_items(
        app,
        "OhMyGame",
        true,
        &[
            &PredefinedMenuItem::about(app, Some(say("About OhMyGame", "关于 OhMyGame")), None)?,
            #[cfg(target_os = "macos")]
            &MenuItem::with_id(app, "check-updates", say("Check for Updates…", "检查更新…"), true, None::<&str>)?,
            #[cfg(target_os = "macos")]
            &MenuItem::with_id(app, "whats-new", say("What's New…", "更新日志…"), true, None::<&str>)?,
            #[cfg(target_os = "macos")]
            &MenuItem::with_id(app, "install-cli", say("Install omg Command…", "安装 omg 命令…"), mac_install::bundled_cli().is_some(), None::<&str>)?,
            &separator()?,
            &item("settings", "Settings…", "设置…", "CmdOrCtrl+,")?,
            &separator()?,
            &PredefinedMenuItem::services(app, Some(say("Services", "服务")))?,
            &separator()?,
            &PredefinedMenuItem::hide(app, Some(say("Hide OhMyGame", "隐藏 OhMyGame")))?,
            &PredefinedMenuItem::hide_others(app, Some(say("Hide Others", "隐藏其他")))?,
            &PredefinedMenuItem::show_all(app, Some(say("Show All", "全部显示")))?,
            &separator()?,
            &PredefinedMenuItem::quit(app, Some(say("Quit OhMyGame", "退出 OhMyGame")))?,
        ],
    )?;
    let file = Submenu::with_items(
        app,
        say("File", "文件"),
        true,
        &[
            &item("new-window", "New Window", "新建窗口", "Shift+CmdOrCtrl+N")?,
            &separator()?,
            &PredefinedMenuItem::close_window(app, Some(say("Close Window", "关闭窗口")))?,
        ],
    )?;
    let edit = Submenu::with_items(
        app,
        say("Edit", "编辑"),
        true,
        &[
            // The page's own undo first (the canvas's), then the text field's: the predefined items' native undo
            // took the keys before the page saw them.
            &item("undo", "Undo", "撤销", "CmdOrCtrl+Z")?,
            &item("redo", "Redo", "重做", "Shift+CmdOrCtrl+Z")?,
            &separator()?,
            &PredefinedMenuItem::cut(app, Some(say("Cut", "剪切")))?,
            &PredefinedMenuItem::copy(app, Some(say("Copy", "拷贝")))?,
            &PredefinedMenuItem::paste(app, Some(say("Paste", "粘贴")))?,
            &PredefinedMenuItem::select_all(app, Some(say("Select All", "全选")))?,
        ],
    )?;
    let view = Submenu::with_items(
        app,
        say("View", "显示"),
        true,
        &[
            &item("reload", "Reload", "重新加载", "CmdOrCtrl+R")?,
            &item("force-reload", "Force Reload", "强制重新加载", "Shift+CmdOrCtrl+R")?,
            &item("devtools", "Toggle Developer Tools", "切换开发者工具", "Alt+CmdOrCtrl+I")?,
            &separator()?,
            &item("zoom-reset", "Actual Size", "实际大小", "CmdOrCtrl+0")?,
            &item("zoom-in", "Zoom In", "放大", "CmdOrCtrl+=")?,
            &item("zoom-out", "Zoom Out", "缩小", "CmdOrCtrl+-")?,
            &separator()?,
            &PredefinedMenuItem::fullscreen(app, Some(say("Toggle Full Screen", "切换全屏幕")))?,
        ],
    )?;
    let window = Submenu::with_items(
        app,
        say("Window", "窗口"),
        true,
        &[
            &PredefinedMenuItem::minimize(app, Some(say("Minimize", "最小化")))?,
            &PredefinedMenuItem::maximize(app, Some(say("Zoom", "缩放")))?,
        ],
    )?;
    #[cfg(target_os = "macos")]
    let _ = window.set_as_windows_menu_for_nsapp();
    Menu::with_items(app, &[&application, &file, &edit, &view, &window])
}

fn app_menu(app: &AppHandle) -> tauri::Result<Menu<tauri::Wry>> {
    let zh = preferred_chinese();
    let menu = build_menu(app, zh)?;
    MENU_BUILT_CHINESE.store(if zh { 2 } else { 1 }, Ordering::Relaxed);
    Ok(menu)
}

/// Updates the desktop shell's menu language preference (`"en"`, `"zh-CN"`, or `"system"`) and rebuilds the native menu when needed.
#[tauri::command]
async fn set_menu_language(app: AppHandle, webview: tauri::Webview, language: String) -> Result<(), String> {
    require_page(&webview)?;
    let normalized = normalize_menu_language(&language)?;
    let stored = match normalized {
        MenuLanguage::System => MENU_LANG_SYSTEM,
        MenuLanguage::English => MENU_LANG_EN,
        MenuLanguage::Chinese => MENU_LANG_ZH,
    };
    MENU_LANGUAGE.store(stored, Ordering::Release);
    let handle = app.clone();
    let (tx, rx) = std::sync::mpsc::channel();
    app.run_on_main_thread(move || {
        let result = (|| -> Result<(), String> {
            let zh = preferred_chinese();
            let target = if zh { 2 } else { 1 };
            if MENU_BUILT_CHINESE.load(Ordering::Relaxed) == target {
                return Ok(());
            }
            let menu = build_menu(&handle, zh).map_err(|cause| cause.to_string())?;
            handle.set_menu(menu).map_err(|cause| cause.to_string())?;
            // Keep all Windows frameless page windows' menu bars hidden after replacing the app menu.
            if cfg!(windows) {
                for (label, window) in handle.windows() {
                    if is_page_label(&label) {
                        let _ = window.hide_menu();
                    }
                }
            }
            MENU_BUILT_CHINESE.store(target, Ordering::Relaxed);
            Ok(())
        })();
        let _ = tx.send(result);
    })
    .map_err(|cause| cause.to_string())?;
    tauri::async_runtime::spawn_blocking(move || rx.recv().map_err(|cause| cause.to_string())?)
        .await
        .map_err(|cause| cause.to_string())?
}

/// Reloads the webview bypassing HTTP caches where the platform supports it (`reloadFromOrigin` on macOS WKWebView).
fn force_reload(webview: &tauri::Webview) {
    #[cfg(target_os = "macos")]
    {
        use objc2::msg_send;
        use objc2::runtime::AnyObject;
        let _ = webview.with_webview(|platform| unsafe {
            let view: *mut AnyObject = platform.inner().cast();
            let _: *mut AnyObject = msg_send![view, reloadFromOrigin];
        });
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = webview.reload();
    }
}

/// Native menu clicks use the front window. A WebView2 shortcut belongs to the window that received it,
/// even if focus changed before dispatch. Never redirect a closing game's Ctrl+W to the main window.
fn menu_action(app: &AppHandle, command: &str, source: Option<&str>) {
    match command {
        #[cfg(target_os = "macos")]
        "install-cli" => return mac_install::install_cli(app),
        "new-window" => {
            let anchor = source
                .and_then(|label| app.get_window(label))
                .or_else(|| pick_page_window(app, false));
            let _ = open_page_window(app, anchor.as_ref(), "/?home=1", true);
            return;
        }
        "settings" => return navigate_or_queue(app, "/settings"),
        "check-updates" => return navigate_or_queue(app, "/settings/about?check=1"),
        "whats-new" => return navigate_or_queue(app, "/settings/about?notes=1"),
        "quit" => return app.exit(0),
        _ => {}
    }
    let windows = app.windows();
    let window = match source {
        Some(label) => windows.get(label).cloned(),
        None => windows
            .values()
            .find(|window| window.is_focused().unwrap_or(false))
            .cloned()
            .or_else(|| pick_page_window(app, false)),
    };
    let Some(window) = window else { return };
    let page = app.get_webview(window.label());
    let now = ZOOM.load(Ordering::Relaxed);
    match command {
        "close-window" => {
            let _ = window.close();
        }
        "reload" | "force-reload" => {
            let force = command == "force-reload";
            clear_crash_history(window.label());
            if is_page_label(window.label()) {
                ensure_engine_then_reload(app.clone(), window.label().to_owned(), force);
            } else if let Some(page) = page {
                reload_page_webview(&page, force);
            }
        }
        "devtools" => {
            if let Some(page) = page {
                if page.is_devtools_open() {
                    page.close_devtools();
                } else {
                    page.open_devtools();
                }
            }
        }
        // `omg-edit` lets the page undo its own changes; one it doesn't take is the focused text field's.
        "undo" | "redo" => {
            if let Some(page) = page {
                let _ = page.eval(format!("(() => {{ if (dispatchEvent(new CustomEvent('omg-edit', {{ cancelable: true, detail: '{command}' }}))) document.execCommand('{command}'); }})()"));
            }
        }
        "fullscreen" => {
            let _ = window.set_fullscreen(!window.is_fullscreen().unwrap_or(false));
        }
        "zoom-reset" => {
            apply_zoom(app, 100, true);
        }
        "zoom-in" => {
            apply_zoom(app, ZOOMS.into_iter().find(|step| *step > now).unwrap_or(now), true);
        }
        "zoom-out" => {
            apply_zoom(app, ZOOMS.into_iter().rev().find(|step| *step < now).unwrap_or(now), true);
        }
        _ => {}
    }
}

/// Resolves the existing part of a home before its first engine launch creates the rest.
fn resolved_home(path: &Path) -> PathBuf {
    if let Ok(real) = path.canonicalize() {
        return real;
    }
    let absolute = std::path::absolute(path).unwrap_or_else(|_| path.to_path_buf());
    for parent in absolute.ancestors().skip(1) {
        if let Ok(real) = parent.canonicalize() {
            if let Ok(tail) = absolute.strip_prefix(parent) {
                return real.join(tail);
            }
        }
    }
    absolute
}

/// Normalizes a path string for stable per-home single-instance hashing (preserving UNC shares, unifying separators).
fn spell_home_text(text: &str, windows: bool) -> String {
    let plain = if let Some(rest) = text.strip_prefix(r"\\?\UNC\") {
        format!(r"\\{rest}")
    } else if let Some(rest) = text.strip_prefix(r"\\?\") {
        rest.to_owned()
    } else {
        text.to_owned()
    };
    let unified = if windows { plain.replace('/', r"\") } else { plain };
    let trimmed = unified.trim_end_matches(['/', '\\']);
    if windows { trimmed.to_lowercase() } else { trimmed.to_owned() }
}

fn spell_home(path: &Path) -> String {
    let resolved = resolved_home(path);
    spell_home_text(&resolved.to_string_lossy(), cfg!(windows))
}

/// The engine home this shell runs on, when it isn't ~/.ohmygame: `OMG_HOME`, spelled one way however it was given.
fn own_home() -> Option<String> {
    let home = std::env::var_os("OMG_HOME").filter(|home| !home.is_empty()).map(PathBuf::from)?;
    let spelled = spell_home(&home);
    (window_state::default_home().map(|default| spell_home(&default)) != Some(spelled.clone())).then_some(spelled)
}

fn fnv1a64(text: &str) -> u64 {
    text.bytes().fold(0xcbf2_9ce4_8422_2325u64, |hash, byte| (hash ^ u64::from(byte)).wrapping_mul(0x0100_0000_01b3))
}

/// One shell per home, told apart by the app's id: `<identifier>.home<FNV-1a of the home>`, a name D-Bus takes too.
fn instance_id(identifier: &str, home: &str) -> String {
    format!("{identifier}.home{:016x}", fnv1a64(home))
}

/// Listens for a session-local quit event (`Local\OhMyGameDesktopQuit_<pid>`) so the NSIS installer can ask a
/// running desktop shell to exit cleanly (flushing window state) without a force kill.
#[cfg(windows)]
fn watch_quit_event(app: AppHandle) {
    use std::ffi::c_void;
    use std::os::windows::ffi::OsStrExt;

    #[link(name = "kernel32")]
    extern "system" {
        fn CreateEventW(attrs: *const c_void, manual_reset: i32, initial_state: i32, name: *const u16) -> *mut c_void;
        fn WaitForSingleObject(handle: *mut c_void, millis: u32) -> u32;
        fn CloseHandle(handle: *mut c_void) -> i32;
    }
    const INFINITE: u32 = 0xffff_ffff;
    const WAIT_OBJECT_0: u32 = 0;

    let name: Vec<u16> = std::ffi::OsStr::new(&format!("Local\\OhMyGameDesktopQuit_{}", std::process::id()))
        .encode_wide()
        .chain(std::iter::once(0))
        .collect();
    // SAFETY: `name` is NUL-terminated UTF-16; handle is checked for null and closed before exiting the thread.
    let handle = unsafe { CreateEventW(std::ptr::null(), 1, 0, name.as_ptr()) };
    if handle.is_null() {
        return;
    }
    let raw = handle as usize;
    std::thread::spawn(move || {
        let handle = raw as *mut c_void;
        // SAFETY: `handle` is owned by this thread until `CloseHandle` below.
        let waited = unsafe { WaitForSingleObject(handle, INFINITE) };
        unsafe { CloseHandle(handle) };
        if waited == WAIT_OBJECT_0 {
            QUIT_BY_INSTALLER.store(true, Ordering::Release);
            app.exit(0);
        }
    });
}

// compat: since 0.0.0-beta.6, remove from 0.1.0 and 2027-06-01. Clear loopback notification denials WebView2 cached before the shell granted PermissionKind::Notifications.
#[cfg(windows)]
fn clear_denied_loopback_notifications() {
    let Some(data) = webview_data() else {
        return;
    };
    let path = data.join("EBWebView").join("Default").join("Preferences");
    let Ok(text) = std::fs::read_to_string(&path) else {
        return;
    };
    let Ok(mut root) = serde_json::from_str::<serde_json::Value>(&text) else {
        return;
    };
    let Some(entries) = root
        .get_mut("profile")
        .and_then(|v| v.get_mut("content_settings"))
        .and_then(|v| v.get_mut("exceptions"))
        .and_then(|v| v.get_mut("notifications"))
        .and_then(|v| v.as_object_mut())
    else {
        return;
    };
    let before = entries.len();
    entries.retain(|origin, value| {
        let loopback_origin = origin.starts_with("http://127.0.0.1:") || origin.starts_with("http://localhost:") || origin.starts_with("http://[::1]:");
        let denied = value.get("setting").and_then(|v| v.as_i64()) == Some(2);
        !(loopback_origin && denied)
    });
    if entries.len() != before {
        if let Ok(updated) = serde_json::to_string(&root) {
            let tmp = path.with_extension("omg.tmp");
            if std::fs::write(&tmp, updated).is_ok() && std::fs::rename(&tmp, &path).is_err() {
                let _ = std::fs::remove_file(&tmp);
            }
        }
    }
}

fn main() {
    let mut context = tauri::generate_context!();
    // Opening it again brings back the shell already running on the same home, not a second window,
    // however close together the two starts. One on another OMG_HOME (`bun run dev`, the smoke
    // check) is another instance and runs beside it.
    if let Some(home) = own_home() {
        let id = instance_id(&context.config().identifier, &home);
        context.config_mut().identifier = id;
    }
    let builder = tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, _, _| show(app)))
        .plugin(webkit::plugin())
        .menu(app_menu)
        .on_menu_event(|app, event| menu_action(app, event.id().as_ref(), None))
        .on_window_event(game_view::window_event)
        .on_webview_event(|webview, event| {
            if let WebviewEvent::DragDrop(drop) = event {
                forward_file_drop(webview, drop);
            }
        })
        .on_permission_request(|webview, kind| decide_permission(webview.label(), require_page(&webview).is_ok(), kind));
    #[cfg(target_os = "macos")]
    let builder = builder.on_web_content_process_terminate(|webview| {
        let label = webview.label().to_owned();
        let expected_generation = label.starts_with(game_view::GAME).then(|| game_view::current_generation(&label)).flatten();
        schedule_webview_recovery(
            webview.app_handle().clone(),
            label,
            expected_generation,
            "web-content-process-terminated",
            false,
        );
    });
    let app = builder
        .invoke_handler(tauri::generate_handler![
            game_view::game_place,
            game_view::game_remove,
            game_view::game_post,
            game_view::game_tell,
            game_view::game_capture,
            game_view::game_fullscreen,
            game_window,
            open_window,
            set_window_info,
            open_terminal,
            pick_folder,
            pick_folders,
            set_appearance,
            set_app_icon,
            set_menu_language,
            set_zoom,
            focus_window,
            notify_run,
            notification_permission,
            open_notification_settings,
            set_badge,
            request_attention,
            clipboard::read_clipboard_files,
            relaunch_desktop,
            install_cli,
            ensure_engine,
        ])
        .setup(|app| {
            let _ = APP_HANDLE.set(app.handle().clone());
            #[cfg(windows)]
            {
                app.handle().plugin(
                    tauri::plugin::Builder::<_>::new("shortcuts")
                        .on_webview_ready(|view| {
                            shortcuts::install(view.clone());
                            install_windows_process_failed(view);
                        })
                        .build(),
                )?;
                clear_denied_loopback_notifications();
                watch_quit_event(app.handle().clone());
            }
            let icon = window_state::initial_app_icon();
            APP_ICON.store(icon, Ordering::Relaxed);
            #[cfg(target_os = "macos")]
            {
                if icon == 1 {
                    set_macos_dock_icon(icon_bytes(icon));
                }
                mac_notify::install(app.handle().clone());
                mac_install::auto_link_cli(app.handle());
            }
            game_view::keep_pointer();
            game_view::watch_escape(app.handle().clone());
            show(app.handle());
            Ok(())
        })
        .build(context)
        .expect("the desktop shell could not start");
    app.run(|_app, event| {
        if let tauri::RunEvent::ExitRequested { ref api, code, .. } = event {
            if code.is_none() && SHOWING_MAIN.load(Ordering::Acquire) {
                api.prevent_exit();
                return;
            }
        }
        #[cfg(target_os = "macos")]
        if let tauri::RunEvent::Reopen { .. } = event {
            show(_app);
            return;
        }
        if let tauri::RunEvent::Exit = event {
            window_state::flush_pending_bounds();
            #[cfg(target_os = "macos")]
            let relaunching = mac_install::restart_on_exit(_app);
            #[cfg(not(target_os = "macos"))]
            let relaunching = false;
            #[cfg(windows)]
            let installer_quit = QUIT_BY_INSTALLER.load(Ordering::Acquire);
            #[cfg(not(windows))]
            let installer_quit = false;
            if !relaunching && !installer_quit {
                stop_engine_if_update_ready();
            }
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn spell_home_text_normalizes_verbatim_unc_separators_and_case() {
        assert_eq!(spell_home_text(r"\\?\C:\Users\Pat\.ohmygame\", true), r"c:\users\pat\.ohmygame");
        assert_eq!(spell_home_text("C:/Users/Pat/.ohmygame/", true), r"c:\users\pat\.ohmygame");
        assert_eq!(spell_home_text(r"\\?\UNC\server\share\home\", true), r"\\server\share\home");
        assert_eq!(spell_home_text("/tmp/omg-home/", false), "/tmp/omg-home");
    }

    #[test]
    fn instance_id_is_deterministic_and_dbus_safe() {
        let a = instance_id("ai.ohmygame.desktop", "/tmp/home-a");
        let b = instance_id("ai.ohmygame.desktop", "/tmp/home-b");
        assert_eq!(a, instance_id("ai.ohmygame.desktop", "/tmp/home-a"));
        assert_ne!(a, b);
        assert!(a.starts_with("ai.ohmygame.desktop.home"));
        assert_eq!(a.len(), "ai.ohmygame.desktop.home".len() + 16);
    }

    #[test]
    fn windows_toast_xml_and_tags_are_safe() {
        let xml = toast_xml("Cats & <Dogs>\u{0007}", "It's \"ready\" > now");
        assert!(xml.contains("<text>Cats &amp; &lt;Dogs&gt;</text>"));
        assert!(xml.contains("<text>It&apos;s &quot;ready&quot; &gt; now</text>"));
        assert!(xml.contains("<audio silent=\"true\"/>"));
        assert_eq!(toast_tag(""), "");
        assert_eq!(toast_tag("6c6396a3"), "6c6396a3");
        let long = toast_tag("a-very-long-chat-identifier-over-sixteen");
        assert_eq!(long.len(), 16);
        assert!(long.chars().all(|c| c.is_ascii_hexdigit()));
        assert_eq!(long, toast_tag("a-very-long-chat-identifier-over-sixteen"));
        let unicode = toast_tag("项目通知");
        assert_eq!(unicode.len(), 16);
        assert!(unicode.chars().all(|c| c.is_ascii_hexdigit()));
    }

    #[test]
    fn parse_picked_paths_handles_single_multiple_spaces_and_root() {
        assert_eq!(parse_picked_paths("/Users/pat/Games/my game/\n", '\0', true), vec!["/Users/pat/Games/my game"]);
        assert_eq!(
            parse_picked_paths("/Users/pat/Games/a/\0/Users/pat/Games/b /\0\n", '\0', true),
            vec!["/Users/pat/Games/a", "/Users/pat/Games/b "]
        );
        assert_eq!(parse_picked_paths("/\n", '\0', true), vec!["/"]);
        assert_eq!(parse_picked_paths("", '\0', true), Vec::<String>::new());
        assert_eq!(
            parse_picked_paths("C:\\Games\\a\0C:\\Games\\b\0", '\0', false),
            vec!["C:\\Games\\a", "C:\\Games\\b"]
        );
    }

    #[cfg(windows)]
    #[test]
    fn windows_folder_picker_cs_compiles() {
        let output = quiet("powershell.exe")
            .args(["-NoProfile", "-NonInteractive", "-Command", "Add-Type -TypeDefinition $env:OMG_PICK_CS"])
            .env("OMG_PICK_CS", WIN_FOLDER_PICKER_CS)
            .output()
            .expect("powershell.exe should run");
        assert!(output.status.success(), "Add-Type failed: {}", String::from_utf8_lossy(&output.stderr));
    }

    #[test]
    fn allowed_external_url_only_permits_http_https_and_mailto() {
        for allowed in ["http://example.com", "https://ohmygame.ai/docs?a=1&b=2", "mailto:support@ohmygame.ai"] {
            assert!(is_allowed_external_url(&Url::parse(allowed).unwrap()), "expected allowed: {allowed}");
        }
        for blocked in ["file:///etc/passwd", "smb://host/share", "ms-msdt:/id", "javascript:alert(1)", "about:blank", "data:text/html,hi"] {
            assert!(!is_allowed_external_url(&Url::parse(blocked).unwrap()), "expected blocked: {blocked}");
        }
    }

    #[test]
    fn page_navigation_locks_main_frame_to_engine_origin_while_allowing_subframe_previews() {
        let engine = Url::parse("http://127.0.0.1:4399/").unwrap();
        let engine_page = Url::parse("http://127.0.0.1:4399/settings").unwrap();
        let preview = Url::parse("http://127.0.0.1:51234/").unwrap();
        let community = Url::parse("https://demo.ohmygame.zone/index.html").unwrap();
        let external = Url::parse("https://example.com/").unwrap();

        assert!(page_navigation_stays(&engine_page, &engine, true));
        assert!(!page_navigation_stays(&preview, &engine, true));
        assert!(!page_navigation_stays(&community, &engine, true));
        assert!(!page_navigation_stays(&external, &engine, true));

        assert!(page_navigation_stays(&preview, &engine, false));
        assert!(page_navigation_stays(&community, &engine, false));
        assert!(!page_navigation_stays(&external, &engine, false));
    }

    #[test]
    fn clear_flag_resets_show_guard_on_drop() {
        static TEST_FLAG: AtomicBool = AtomicBool::new(false);
        assert!(TEST_FLAG.compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire).is_ok());
        assert!(TEST_FLAG.compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire).is_err());
        {
            let _guard = ClearFlag(&TEST_FLAG);
            assert!(TEST_FLAG.load(Ordering::Acquire));
        }
        assert!(!TEST_FLAG.load(Ordering::Acquire));
    }

    #[test]
    fn plain_terminal_command_allows_windows_paths_and_blocks_shell_metacharacters() {
        assert!(is_plain_terminal_command("claude auth login", false));
        assert!(is_plain_terminal_command("/usr/local/bin/claude auth login", false));
        assert!(!is_plain_terminal_command(r"C:\Users\dev\claude.cmd auth login", false));
        assert!(!is_plain_terminal_command("'/Applications/My App/claude' auth login", false));
        assert!(is_plain_terminal_command(r"C:\Users\张三\AppData\Roaming\npm\claude.cmd auth login", true));
        assert!(is_plain_terminal_command(r#""C:\Program Files (x86)\Claude\claude.exe" auth login"#, true));
        for unsafe_cmd in ["", "   ", "claude && rm -rf /", "claude; whoami", "claude | cat", r#"claude "hi""#, "claude & calc", "(calc)", "claude %COMSPEC%", "claude ^& calc", "claude\nwhoami"] {
            assert!(!is_plain_terminal_command(unsafe_cmd, false), "should reject on macOS: {unsafe_cmd:?}");
            assert!(!is_plain_terminal_command(unsafe_cmd, true), "should reject on Windows: {unsafe_cmd:?}");
        }
        assert_eq!(windows_terminal_cmd_args(r#""C:\Program Files (x86)\Claude\claude.exe" auth login"#), r#"/c start "" cmd /s /k ""C:\Program Files (x86)\Claude\claude.exe" auth login""#);
    }

    #[test]
    fn terminal_dir_validation_requires_absolute_clean_paths_and_existing_folders() {
        assert_eq!(normalize_terminal_dir("/Users/pat/Games/my game's $(dir)", false).unwrap(), PathBuf::from("/Users/pat/Games/my game's $(dir)"));
        assert_eq!(normalize_terminal_dir("C:/Users/张三/Games/my game", true).unwrap(), PathBuf::from(r"C:\Users\张三\Games\my game"));
        for bad_posix in ["", "   ", "relative/path", "./local", "/tmp/a\nb", "/tmp/a\0b"] {
            assert!(normalize_terminal_dir(bad_posix, false).is_err(), "should reject POSIX dir: {bad_posix:?}");
        }
        for bad_win in ["", "   ", r"relative\path", "C:relative", r"\\server\share", r"\\?\C:\Games", "C:\\a\nb", "C:\\a\0b"] {
            assert!(normalize_terminal_dir(bad_win, true).is_err(), "should reject Windows dir: {bad_win:?}");
        }

        let dir = std::env::temp_dir();
        assert!(resolve_terminal_dir(&dir.to_string_lossy()).is_ok());
        let missing = dir.join(format!("ohmygame-missing-terminal-dir-{}", std::process::id()));
        assert!(resolve_terminal_dir(&missing.to_string_lossy()).is_err());
    }

    #[test]
    fn playable_game_allows_community_and_local_previews_but_never_engine_or_external_hosts() {
        let engine = Url::parse("http://127.0.0.1:4399/").unwrap();
        let page = Url::parse("http://127.0.0.1:5173/p/demo").unwrap();

        assert!(playable_game(&Url::parse("https://demo.ohmygame.zone/").unwrap(), Some(&engine), Some(&page)));
        assert!(playable_game(&Url::parse("http://localhost:54321/").unwrap(), Some(&engine), Some(&page)));
        assert!(playable_game(&Url::parse("http://127.0.0.1:54321/index.html").unwrap(), Some(&engine), Some(&page)));

        assert!(!playable_game(&Url::parse("http://127.0.0.1:4399/v1/health").unwrap(), Some(&engine), Some(&page)));
        assert!(!playable_game(&Url::parse("http://127.0.0.1:5173/settings").unwrap(), Some(&engine), Some(&page)));
        assert!(!playable_game(&Url::parse("https://example.com/").unwrap(), Some(&engine), Some(&page)));
        assert!(!playable_game(&Url::parse("https://localhost:54321/").unwrap(), Some(&engine), Some(&page)));
        assert!(!playable_game(&Url::parse("http://localhost/").unwrap(), Some(&engine), Some(&page)));

        assert_eq!(game_window_label(&Url::parse("https://meteor-run.ohmygame.zone/").unwrap()), "play-meteor-run");
        assert_eq!(game_window_label(&Url::parse("http://localhost:54321/").unwrap()), "play-local-54321");
    }

    #[test]
    fn windows_badge_dot_is_compact_antialiased_and_clear_at_edges() {
        let (rgba, size) = render_windows_badge_dot();
        assert_eq!(size, 32);
        assert_eq!(rgba.len(), 32 * 32 * 4);
        let pixel = |x: usize, y: usize| -> [u8; 4] {
            let i = (y * 32 + x) * 4;
            [rgba[i], rgba[i + 1], rgba[i + 2], rgba[i + 3]]
        };
        // Center of the dot is opaque OhMyGame blue; rim is opaque white; corners stay transparent.
        assert_eq!(pixel(18, 18), [0x25, 0x63, 0xeb, 0xff]);
        assert_eq!(pixel(18, 10), [0xff, 0xff, 0xff, 0xff]);
        for (x, y) in [(0, 0), (31, 0), (0, 31), (31, 31), (4, 4)] {
            assert_eq!(pixel(x, y)[3], 0, "expected transparent pixel at ({x}, {y})");
        }
        // Anti-aliased outer edge has partial-alpha pixels rather than hard binary staircases.
        assert!(rgba.chunks_exact(4).any(|px| px[3] > 0 && px[3] < 255));
    }

    #[cfg(not(windows))]
    #[test]
    fn apple_languages_parser_handles_quoted_and_unquoted_entries() {
        assert_eq!(parse_apple_languages_first("(\n    \"zh-Hans-CN\",\n    \"en-US\"\n)\n"), Some("zh-Hans-CN"));
        assert_eq!(parse_apple_languages_first("(\n    en,\n    \"zh-Hans-CN\"\n)\n"), Some("en"));
        assert_eq!(parse_apple_languages_first("(\n    zh\n)\n"), Some("zh"));
        assert_eq!(parse_apple_languages_first("(\n)\n"), None);
    }

    #[test]
    fn healthy_http_response_accepts_engine_health_and_rejects_foreign_servers() {
        let direct = "HTTP/1.1 200 OK\r\ncontent-type: application/json\r\n\r\n{\"ok\":true,\"protocolVersion\":1,\"engineVersion\":\"0.1.0\"}";
        let chunked = "HTTP/1.1 200 OK\r\ntransfer-encoding: chunked\r\n\r\n2a\r\n{\"ok\":true,\"protocolVersion\":1}\r\n0\r\n\r\n";
        let foreign = "HTTP/1.1 200 OK\r\ncontent-type: application/json\r\n\r\n{\"ok\":true,\"service\":\"other\"}";
        let not_found = "HTTP/1.1 404 Not Found\r\n\r\n{\"ok\":true,\"protocolVersion\":1}";
        assert!(is_healthy_http_response(direct));
        assert!(is_healthy_http_response(chunked));
        assert!(!is_healthy_http_response(foreign));
        assert!(!is_healthy_http_response(not_found));
        assert!(!is_healthy_http_response(""));
    }

    #[test]
    fn endpoint_healthy_probes_real_loopback_listener() {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").expect("bind loopback");
        let port = listener.local_addr().unwrap().port();
        let server = std::thread::spawn(move || {
            if let Ok((mut stream, _)) = listener.accept() {
                let mut req = [0u8; 512];
                let _ = std::io::Read::read(&mut stream, &mut req);
                let response = "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nConnection: close\r\n\r\n{\"ok\":true,\"protocolVersion\":1}";
                let _ = std::io::Write::write_all(&mut stream, response.as_bytes());
            }
        });
        let origin = Url::parse(&format!("http://127.0.0.1:{port}/")).unwrap();
        assert!(endpoint_healthy(&origin));
        server.join().unwrap();
        // Once the listener closes, the probe immediately reports unhealthy.
        assert!(!endpoint_healthy(&origin));
    }

    #[test]
    fn sign_in_with_route_preserves_same_origin_app_path_and_query() {
        let previous = Url::parse("http://127.0.0.1:4399/").unwrap();
        let fresh = Url::parse("http://127.0.0.1:4400/login#abc").unwrap();
        let current = Url::parse("http://127.0.0.1:4399/p/demo?tab=chat").unwrap();
        let preserved = sign_in_with_route(fresh.clone(), Some(&current), Some(&previous));
        assert_eq!(preserved.as_str(), "http://127.0.0.1:4400/login?then=%2Fp%2Fdemo%3Ftab%3Dchat#abc");

        let root = Url::parse("http://127.0.0.1:4399/").unwrap();
        assert_eq!(sign_in_with_route(fresh.clone(), Some(&root), Some(&previous)).as_str(), "http://127.0.0.1:4400/login#abc");

        let login = Url::parse("http://127.0.0.1:4399/login#old").unwrap();
        assert_eq!(sign_in_with_route(fresh.clone(), Some(&login), Some(&previous)).as_str(), "http://127.0.0.1:4400/login#abc");

        let foreign = Url::parse("http://127.0.0.1:9999/p/demo").unwrap();
        assert_eq!(sign_in_with_route(fresh, Some(&foreign), Some(&previous)).as_str(), "http://127.0.0.1:4400/login#abc");
    }

    #[test]
    fn crash_tracker_bounds_reloads_per_webview_and_resets_after_window() {
        let mut tracker = CrashTracker::new(CRASH_RELOAD_LIMIT, CRASH_WINDOW);
        let t0 = Instant::now();

        assert_eq!(tracker.record_at(MAIN, t0), CrashAction::Reload);
        assert_eq!(tracker.record_at(MAIN, t0 + Duration::from_secs(5)), CrashAction::Reload);
        assert_eq!(tracker.record_at(MAIN, t0 + Duration::from_secs(10)), CrashAction::Reload);
        assert_eq!(tracker.record_at(MAIN, t0 + Duration::from_secs(15)), CrashAction::StopLoop);

        // Other WebView labels have independent crash budgets.
        assert_eq!(tracker.record_at("game-main", t0 + Duration::from_secs(15)), CrashAction::Reload);

        // Once previous crashes age out past CRASH_WINDOW, automatic reload resumes cleanly.
        assert_eq!(tracker.record_at(MAIN, t0 + Duration::from_secs(50)), CrashAction::Reload);

        // Explicit reset restores the full reload budget immediately.
        assert_eq!(tracker.record_at(MAIN, t0 + Duration::from_secs(51)), CrashAction::Reload);
        assert_eq!(tracker.record_at(MAIN, t0 + Duration::from_secs(52)), CrashAction::Reload);
        assert_eq!(tracker.record_at(MAIN, t0 + Duration::from_secs(53)), CrashAction::StopLoop);
        tracker.clear(MAIN);
        assert_eq!(tracker.record_at(MAIN, t0 + Duration::from_secs(54)), CrashAction::Reload);
    }

    #[test]
    fn recovery_prompt_copy_matches_language() {
        let (title_en, msg_en, reload_en, close_en) = recovery_prompt_copy(false, "render-process-exited");
        assert!(title_en.contains("OhMyGame"));
        assert!(msg_en.contains("render-process-exited"));
        assert_eq!(reload_en, "Reload");
        assert_eq!(close_en, "Close");

        let (title_zh, msg_zh, reload_zh, close_zh) = recovery_prompt_copy(true, "web-content-process-terminated");
        assert!(title_zh.contains("OhMyGame"));
        assert!(msg_zh.contains("web-content-process-terminated"));
        assert_eq!(reload_zh, "重新加载");
        assert_eq!(close_zh, "关闭");
    }

    #[test]
    fn menu_language_normalization_and_fallback_work_across_variants() {
        assert_eq!(normalize_menu_language("zh-CN").unwrap(), MenuLanguage::Chinese);
        assert_eq!(normalize_menu_language("zh").unwrap(), MenuLanguage::Chinese);
        assert_eq!(normalize_menu_language("ZH_hans").unwrap(), MenuLanguage::Chinese);
        assert_eq!(normalize_menu_language("en").unwrap(), MenuLanguage::English);
        assert_eq!(normalize_menu_language("en-US").unwrap(), MenuLanguage::English);
        assert_eq!(normalize_menu_language("EN_GB").unwrap(), MenuLanguage::English);
        assert_eq!(normalize_menu_language("system").unwrap(), MenuLanguage::System);
        assert_eq!(normalize_menu_language("SYSTEM").unwrap(), MenuLanguage::System);
        assert_eq!(normalize_menu_language("  ").unwrap(), MenuLanguage::System);
        assert!(normalize_menu_language("fr-FR").is_err());

        // Runtime override wins over saved and OS defaults.
        assert!(resolve_menu_chinese(Some(MenuLanguage::Chinese), Some(false), false));
        assert!(!resolve_menu_chinese(Some(MenuLanguage::English), Some(true), true));
        // Explicit "system" follows OS even if ui.json still holds an older saved choice.
        assert!(resolve_menu_chinese(Some(MenuLanguage::System), Some(false), true));
        assert!(!resolve_menu_chinese(Some(MenuLanguage::System), Some(true), false));
        // Unset runtime choice reads saved ui.json first, then OS fallback.
        assert!(resolve_menu_chinese(None, Some(true), false));
        assert!(!resolve_menu_chinese(None, Some(false), true));
        assert!(resolve_menu_chinese(None, None, true));
        assert!(!resolve_menu_chinese(None, None, false));
    }

    #[test]
    fn posix_locale_parser_detects_chinese_english_and_c_locale() {
        assert_eq!(parse_posix_locale_chinese("zh_CN.UTF-8"), Some(true));
        assert_eq!(parse_posix_locale_chinese("zh-Hans"), Some(true));
        assert_eq!(parse_posix_locale_chinese("en_US.UTF-8"), Some(false));
        assert_eq!(parse_posix_locale_chinese("C.UTF-8"), Some(false));
        assert_eq!(parse_posix_locale_chinese("POSIX"), Some(false));
        assert_eq!(parse_posix_locale_chinese(""), None);
    }

    #[test]
    fn external_browser_launch_reports_scheme_and_os_errors() {
        let bad = Url::parse("file:///etc/passwd").unwrap();
        let err = launch_browser(&bad).unwrap_err();
        assert!(err.contains("file"), "expected scheme error, got: {err}");

        assert!(windows_shell_execute_result(33).is_ok());
        let no_assoc = windows_shell_execute_result(31).unwrap_err();
        assert!(no_assoc.contains("associated"), "expected association error, got: {no_assoc}");
        let missing = windows_shell_execute_result(2).unwrap_err();
        assert!(missing.contains("code 2"), "expected error code, got: {missing}");

        #[cfg(not(windows))]
        {
            assert_eq!(format_opener_exit_error("xdg-open", Some(4), ""), "xdg-open exited with status 4.");
            assert_eq!(
                format_opener_exit_error("open", Some(1), "No application knows how to open URL\n"),
                "open failed: No application knows how to open URL"
            );
            assert_eq!(format_opener_exit_error("open", None, ""), "open terminated unexpectedly.");
        }
    }

    #[test]
    fn permission_policy_scopes_notifications_and_denies_sensitive_popup_requests() {
        assert!(matches!(decide_permission(MAIN, true, PermissionKind::Notifications), PermissionResponse::Allow));
        assert!(matches!(decide_permission("game-main", false, PermissionKind::Notifications), PermissionResponse::Deny));
        assert!(matches!(decide_permission("popup-1", false, PermissionKind::Notifications), PermissionResponse::Deny));

        for kind in [
            PermissionKind::Camera,
            PermissionKind::Microphone,
            PermissionKind::DisplayCapture,
            PermissionKind::Geolocation,
            PermissionKind::ClipboardRead,
            PermissionKind::Midi,
            PermissionKind::FileSystemAccess,
        ] {
            assert!(matches!(decide_permission("popup-1", false, kind), PermissionResponse::Deny));
            assert!(matches!(decide_permission("game-main", false, kind), PermissionResponse::Default));
            assert!(matches!(decide_permission("play-abcd1234", false, kind), PermissionResponse::Default));
        }
    }

    #[test]
    fn resolve_omg_keeps_packaged_shells_bound_to_bundled_cli() {
        let stamp = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos();
        let root = std::env::temp_dir().join(format!("omg-desktop-cli-resolve-{stamp}"));
        let fallback = root.join("fallback/omg.exe");
        std::fs::create_dir_all(fallback.parent().unwrap()).unwrap();
        std::fs::write(&fallback, "").unwrap();

        // Windows NSIS folder (has uninstall.exe) stays pinned to <dir>/bin/omg.exe even if bin/omg.exe is temporarily absent.
        let win_app = root.join("OhMyGame");
        std::fs::create_dir_all(&win_app).unwrap();
        std::fs::write(win_app.join("uninstall.exe"), "").unwrap();
        assert_eq!(
            resolve_omg_in(Some(&win_app), None, Some(fallback.clone()), true, false),
            win_app.join("bin/omg.exe")
        );

        // macOS self-contained bundle stays pinned to Contents/MacOS/omg even if missing.
        let mac_bin = root.join("OhMyGame.app/Contents/MacOS");
        std::fs::create_dir_all(&mac_bin).unwrap();
        assert_eq!(
            resolve_omg_in(Some(&mac_bin), None, Some(fallback.clone()), false, true),
            mac_bin.join("omg")
        );

        // Unpackaged dev folder falls back to installed copy, and OMG_BIN always wins.
        let dev_dir = root.join("target/debug");
        std::fs::create_dir_all(&dev_dir).unwrap();
        assert_eq!(resolve_omg_in(Some(&dev_dir), None, Some(fallback.clone()), true, false), fallback);
        assert_eq!(
            resolve_omg_in(Some(&win_app), Some(std::ffi::OsStr::new("/custom/omg")), Some(fallback), true, false),
            PathBuf::from("/custom/omg")
        );

        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn project_route_key_and_window_title_sanitization_handle_edge_cases() {
        assert_eq!(project_route_key("/p/coin-pusher"), Some("/p/coin-pusher"));
        assert_eq!(project_route_key("/p/coin-pusher/?chat=abc#top"), Some("/p/coin-pusher"));
        assert_eq!(project_route_key("/p/%E6%8B%9B%E8%B4%A2%E7%8C%AB?new=1"), Some("/p/%E6%8B%9B%E8%B4%A2%E7%8C%AB"));
        assert_eq!(project_route_key("/p/"), None);
        assert_eq!(project_route_key("/p/a/b"), None);
        assert_eq!(project_route_key("/skills?tab=mine"), None);
        assert_eq!(project_route_key("/"), None);

        assert_eq!(sanitize_window_title("  招财猫\n· 推币铺 — OhMyGame  "), "招财猫 · 推币铺 — OhMyGame");
        assert_eq!(sanitize_window_title("   \t\n  "), "OhMyGame");
        assert_eq!(sanitize_window_title(&"a".repeat(250)).chars().count(), 200);
    }

    #[test]
    fn parse_picked_paths_strips_bom_and_preserves_root() {
        assert_eq!(parse_picked_paths("\u{feff}E:\\MyGame\\foo\0E:\\MyGame\\bar\0", '\0', false), vec!["E:\\MyGame\\foo", "E:\\MyGame\\bar"]);
        assert_eq!(parse_picked_paths("//\n", '\0', true), vec!["/"]);
    }

    #[test]
    fn expand_initial_dir_strips_quotes_and_falls_back_to_nearest_parent() {
        let stamp = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos();
        let root = std::env::temp_dir().join(format!("omg-expand-init-{stamp}"));
        std::fs::create_dir_all(&root).unwrap();
        let file = root.join("archive.zip");
        std::fs::write(&file, b"zip").unwrap();
        let missing_child = root.join("not-yet-created").join("nested");

        assert_eq!(expand_initial_dir(Some(format!("\"{}\"", root.display()))), Some(root.clone()));
        assert_eq!(expand_initial_dir(Some(file.display().to_string())), Some(root.clone()));
        assert_eq!(expand_initial_dir(Some(missing_child.display().to_string())), Some(root.clone()));
        assert_eq!(expand_initial_dir(Some("   ".to_owned())), None);

        let _ = std::fs::remove_dir_all(&root);
    }
}

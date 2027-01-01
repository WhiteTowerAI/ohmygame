//! The game's own view, as OhMyGame's (its WebContentsView, src/desktop/web-game-player.ts): in the desktop shell the
//! game panel is a native WebView the shell places over the panel, not a frame in the page. WebKit holds a frame from
//! another origin (the preview is another port) to 30 frames a second until it is clicked or keyed, and again after
//! every reload, and runs it on the page's thread, so the game stutters whenever the page is busy (a reply streaming
//! in). A view of its own is a page on its own: its own process, the screen's frame rate.
//!
//! The page (apps/web/src/native-game.ts) places it (`game_place`, in its own pixels, clipped and hidden under its
//! menus), takes it away (`game_remove`), and talks to the game's bridge (`game_post`); the bridge answers through
//! `__omgHost` (`game_tell`). Under a menu the page shows a still of the game (`game_capture`) where the view was.
//! One view per window, labelled `game-<window>`; only the window's page may place it and only the view may tell, the
//! one command a game's view has (capabilities/game.json). Its frames go anywhere on the web while the page itself
//! stays on its game's site (another site opens in the browser), and a window it opens with a size (`window.open`, as
//! a sign-in's popup) opens beside it (`new_window`). A view shows
//! once its page has loaded, and the page hears so (`omg-game-loaded`), so the page's loading screen stands until then;
//! on macOS it is see-through meanwhile, not hidden, since WebKit doesn't draw a hidden view and the game would start
//! only once shown, a black pause after its own loading screen. For full screen
//! the window goes full screen and the page fills it with the game's box (`game_fullscreen`); Escape, the window's own
//! control or the View menu end it, and the page hears so (`omg-game-fullscreen`).

use std::collections::HashMap;
use std::sync::atomic::{AtomicU32, AtomicU64, Ordering};
use std::sync::Mutex;

use tauri::ipc::Response;
use tauri::webview::{NewWindowFeatures, NewWindowResponse, PageLoadEvent, WebviewBuilder};
use tauri::{AppHandle, LogicalPosition, LogicalSize, Manager, Runtime, Url, Webview, WebviewUrl, WebviewWindowBuilder};

pub const GAME: &str = "game-";

static NEXT_GENERATION: AtomicU64 = AtomicU64::new(1);

/// What a view shows: its generation (to drop stale callbacks from replaced views), address, reload count,
/// requested visibility, load state, and whether a URL/reload change arrived while hidden and must flush on show.
#[derive(Debug, Clone, PartialEq, Eq)]
struct Shown {
    generation: u64,
    url: String,
    reload: u32,
    visible: bool,
    loaded: bool,
    pending_reload: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum PlacePlan {
    HideOnly,
    ShowOnly,
    Load { force_navigate: bool },
}

/// Pure state transition for updating an existing game view's `Shown` record on `game_place`.
fn plan_existing_place(shown: &mut Shown, url: &str, reload: u32, visible: bool, can_present: bool) -> PlacePlan {
    let url_changed = shown.url != url;
    let reload_changed = shown.reload != reload;
    let needs_load = url_changed || reload_changed || shown.pending_reload;
    let was_loaded = shown.loaded;
    shown.url = url.to_owned();
    shown.reload = reload;
    shown.visible = visible;
    if !can_present {
        if needs_load {
            shown.pending_reload = true;
        }
        if url_changed {
            shown.loaded = false;
        }
        return PlacePlan::HideOnly;
    }
    shown.pending_reload = false;
    if url_changed {
        shown.loaded = false;
    }
    if needs_load {
        PlacePlan::Load { force_navigate: url_changed || !was_loaded }
    } else {
        PlacePlan::ShowOnly
    }
}

/// Each view's, by its label.
static SHOWING: Mutex<Option<HashMap<String, Shown>>> = Mutex::new(None);

/// The bridge's way to the page (packages/engine/src/preview/bridge.ts): a recording's piece goes as base64,
/// serialized in order so `record-stopped` never overtakes an in-flight `record-data` chunk.
const HOST: &str = r#"(() => {
  const send = (message) => window.__TAURI_INTERNALS__.invoke("game_tell", { message }).catch(() => {});
  let queue = Promise.resolve();
  window.__omgHost = {
    post(message) {
      if (message && message.data instanceof Blob) {
        const blob = message.data;
        queue = queue
          .then(() => blob.arrayBuffer())
          .then((buffer) => {
            const bytes = new Uint8Array(buffer);
            let text = "";
            for (let at = 0; at < bytes.length; at += 32768) text += String.fromCharCode(...bytes.subarray(at, at + 32768));
            return send({ ...message, data: { base64: btoa(text), type: blob.type } });
          })
          .catch(() => {});
        return;
      }
      if (message && (message.ohmygame === "record-stopped" || message.ohmygame === "record-failed")) {
        queue = queue.then(() => send(message)).catch(() => {});
        return;
      }
      send(message);
    },
  };
})();"#;

fn showing<T>(change: impl FnOnce(&mut HashMap<String, Shown>) -> T) -> T {
    let mut lock = SHOWING.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    change(lock.get_or_insert_with(HashMap::new))
}

/// The game view label for the window hosting `webview`.
fn label_for(webview: &Webview) -> String {
    format!("{GAME}{}", webview.window().label())
}

fn zoom() -> f64 {
    f64::from(crate::ZOOM.load(std::sync::atomic::Ordering::Relaxed)) / 100.0
}

pub fn current_generation(label: &str) -> Option<u64> {
    showing(|map| map.get(label).map(|shown| shown.generation))
}

fn navigate_or_reload(view: &Webview, address: Url, force_navigate: bool) -> tauri::Result<()> {
    if force_navigate {
        return view.navigate(address);
    }
    #[cfg(target_os = "macos")]
    {
        mac::reload_or_navigate(view, address.as_str())
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = address;
        view.reload()
    }
}

fn load_view(view: &Webview, address: Url, force_navigate: bool) -> tauri::Result<()> {
    crate::clear_crash_history(view.label());
    // Ensure the native view is shown (transparent when unloaded) before navigating so macOS WebKit
    // composites the incoming document immediately.
    let _ = sync_view_visibility(view);
    navigate_or_reload(view, address, force_navigate)?;
    sync_view_visibility(view)
}

/// Places the window's game view at the page's `x`, `y`, `width`, `height` (CSS pixels), showing `url`; makes it the
/// first time it is shown. A different `reload` reloads it. Hidden placements preserve the view's last valid size
/// and defer URL/reload updates until the view and its window are visible at valid bounds.
#[allow(clippy::too_many_arguments)]
#[tauri::command]
pub fn game_place(webview: Webview, url: String, reload: u32, x: f64, y: f64, width: f64, height: f64, visible: bool) -> Result<(), String> {
    crate::require_page(&webview)?;
    let label = label_for(&webview);
    let address: Url = url.parse().map_err(|_| format!("Not an address: {url}"))?;
    let engine_origin = crate::current_engine_origin();
    let page_origin = webview.url().ok();
    if !crate::playable_game(&address, engine_origin.as_ref(), page_origin.as_ref()) {
        return Err(format!("Not a playable game address: {url}"));
    }
    let window_visible = webview.window().is_visible().unwrap_or(false);
    let has_bounds = width.is_finite() && height.is_finite() && width >= 1.0 && height >= 1.0;
    let can_present = visible && window_visible && has_bounds;
    let scale = zoom();
    let position = LogicalPosition::new(x * scale, y * scale);
    let size = LogicalSize::new(width.max(1.0) * scale, height.max(1.0) * scale);
    match webview.app_handle().get_webview(&label) {
        Some(view) => {
            let plan = showing(|map| {
                let entry = map.entry(label.clone()).or_insert_with(|| Shown {
                    generation: NEXT_GENERATION.fetch_add(1, Ordering::Relaxed),
                    url: url.clone(),
                    reload,
                    visible,
                    loaded: false,
                    pending_reload: false,
                });
                plan_existing_place(entry, &url, reload, visible, can_present)
            });
            match plan {
                PlacePlan::HideOnly => sync_view_visibility(&view),
                PlacePlan::ShowOnly => {
                    view.set_position(position).map_err(|cause| cause.to_string())?;
                    view.set_size(size).map_err(|cause| cause.to_string())?;
                    sync_view_visibility(&view)
                }
                PlacePlan::Load { force_navigate } => {
                    view.set_position(position).map_err(|cause| cause.to_string())?;
                    view.set_size(size).map_err(|cause| cause.to_string())?;
                    load_view(&view, address, force_navigate)
                }
            }
        }
        None if !can_present => Ok(()),
        None => {
            let generation = NEXT_GENERATION.fetch_add(1, Ordering::Relaxed);
            crate::clear_crash_history(&label);
            showing(|map| {
                map.insert(
                    label.clone(),
                    Shown {
                        generation,
                        url,
                        reload,
                        visible: true,
                        loaded: false,
                        pending_reload: false,
                    },
                )
            });
            let view = webview
                .window()
                .add_child(builder(webview.app_handle(), &label, generation, address), position, size)
                .map_err(|cause| cause.to_string())?;
            #[cfg(target_os = "macos")]
            mac::remember(&view, generation);
            // Read current `loaded` under `SHOWING` so a fast `PageLoadEvent::Finished` cannot be overwritten back to transparent.
            sync_view_visibility(&view)
        }
    }
    .map_err(|cause| cause.to_string())
}

/// A view's page has loaded: it shows if the page wants it, and the page hears so.
fn loaded(view: &Webview, generation: u64) {
    let label = view.label().to_owned();
    let Some(url) = showing(|map| {
        let shown = map.get_mut(&label)?;
        if shown.generation != generation {
            return None;
        }
        shown.loaded = true;
        Some(shown.url.clone())
    }) else {
        return;
    };
    let _ = sync_view_visibility(view);
    if let Some(page) = label.strip_prefix(GAME).and_then(|page| view.app_handle().get_webview(page)) {
        let detail = serde_json::json!({ "url": url, "generation": generation });
        let _ = page.eval(format!("dispatchEvent(new CustomEvent('omg-game-loaded', {{ detail: {detail} }}))"));
    }
}

/// Shows the view if the page wants it and its window is showing (WebView2 keeps rendering when the native window
/// hides unless its view is hidden as well). Until its page has loaded, the page's loading screen shows where it goes:
/// on macOS through it, elsewhere it stays hidden.
fn set_visible(view: &Webview, wanted: bool, loaded: bool) -> tauri::Result<()> {
    #[cfg(target_os = "macos")]
    mac::see_through(view, !loaded);
    #[cfg(not(target_os = "macos"))]
    let wanted = wanted && loaded;
    if wanted && view.window().is_visible()? { view.show() } else { view.hide() }
}

fn sync_view_visibility(view: &Webview) -> tauri::Result<()> {
    let (wanted, loaded) = if view.label().starts_with(GAME) {
        showing(|map| map.get(view.label()).map_or((false, false), |each| (each.visible, each.loaded)))
    } else {
        (true, true)
    };
    set_visible(view, wanted, loaded)
}

pub fn sync_window_views(window: &tauri::Window) {
    let window_visible = window.is_visible().unwrap_or(false);
    for view in window.webviews() {
        if window_visible && view.label().starts_with(GAME) {
            let pending = showing(|map| {
                let shown = map.get_mut(view.label())?;
                if !shown.visible || !shown.pending_reload {
                    return None;
                }
                shown.pending_reload = false;
                let force_navigate = !shown.loaded;
                Some((shown.url.clone(), force_navigate))
            });
            if let Some((url, force_navigate)) = pending {
                if let Ok(address) = url.parse::<Url>() {
                    let _ = load_view(&view, address, force_navigate);
                    continue;
                }
            }
        }
        let _ = sync_view_visibility(&view);
    }
}

fn is_loopback_or_unspecified(url: &Url) -> bool {
    if crate::loopback(url) {
        return true;
    }
    let Some(host) = url.host_str() else {
        return true;
    };
    let bare = host.trim_matches(['[', ']']);
    if bare.eq_ignore_ascii_case("localhost") || bare.to_ascii_lowercase().ends_with(".localhost") {
        return true;
    }
    bare.parse::<std::net::IpAddr>().is_ok_and(|ip| ip.is_loopback() || ip.is_unspecified())
}

fn is_engine_origin(url: &Url) -> bool {
    crate::current_engine_origin().is_some_and(|engine| crate::same_origin(url, &engine))
}

/// Only non-loopback HTTPS URLs (never the engine's own origin) may stay inside an in-app sign-in popup.
fn allow_in_app_popup(url: &Url) -> bool {
    url.scheme() == "https" && !is_loopback_or_unspecified(url) && !is_engine_origin(url)
}

/// Blank-then-navigate sign-in popups (`window.open("", ...)` -> `popup.location = "https://..."`) may open on
/// `about:blank`; any subsequent `http`/`https` navigation is still checked by `navigates(url, None)`.
fn allow_new_window_popup(url: &Url) -> bool {
    url.as_str() == "about:blank" || allow_in_app_popup(url)
}

/// Where a game's page may go: its frames anywhere on the web (except the engine's own origin), as in a browser's tab;
/// the page itself stays on its game's site (`home`), and another site opens in the browser, as in OhMyGame's Electron
/// app. A popup (no `home`) stays on non-loopback HTTPS sign-in sites only. Another kind of address (`mailto:`, an app's
/// link) is the system's.
pub fn navigates(url: &Url, home: Option<&Url>) -> bool {
    let stays = match url.scheme() {
        "about" | "blob" | "data" => true,
        "http" | "https" => match home {
            Some(home) => crate::same_origin(url, home) || (!crate::webkit::main_frame() && !is_engine_origin(url)),
            None => allow_in_app_popup(url),
        },
        _ => false,
    };
    if !stays && !is_engine_origin(url) {
        crate::open_in_browser(url);
    }
    stays
}

/// The address the page has `label`'s view show.
fn home(label: &str) -> Option<Url> {
    showing(|map| map.get(label).and_then(|shown| shown.url.parse().ok()))
}

static POPUPS: AtomicU32 = AtomicU32::new(0);

/// A window a game's page opens: one it gives a size (`window.open(url, name, "width=…")`, as a sign-in's popup)
/// opens in the shell only for non-loopback HTTPS sign-in URLs (never the engine origin), keeps its opener (the popup
/// posts back to the game), closes when its page asks, and cannot spawn nested popups; any other external link opens in
/// the browser. The popup can do no more than its opener (capabilities/game.json).
pub fn new_window<R: Runtime>(app: &AppHandle<R>, url: Url, features: NewWindowFeatures) -> NewWindowResponse<R> {
    if features.size().is_none() || !allow_new_window_popup(&url) {
        if !is_engine_origin(&url) {
            crate::open_in_browser(&url);
        }
        return NewWindowResponse::Deny;
    }
    let label = format!("popup-{}", POPUPS.fetch_add(1, Ordering::Relaxed));
    // Made blank: WebKit and WebView2 load the address into it themselves (WebView2 refuses one already loading).
    let blank = Url::parse("about:blank").expect("about:blank is an address");
    let builder = WebviewWindowBuilder::new(app, label, WebviewUrl::External(blank))
        .window_features(features)
        .title("OhMyGame")
        .on_navigation(|url| navigates(url, None))
        .on_new_window(|url, _features| {
            if !is_engine_origin(&url) {
                crate::open_in_browser(&url);
            }
            NewWindowResponse::Deny
        });
    #[cfg(not(target_os = "macos"))]
    let builder = match crate::webview_data() {
        Some(folder) => builder.data_directory(folder),
        None => builder,
    };
    let built = builder.build();
    match built {
        Ok(window) => {
            crate::webkit::popup(&window);
            NewWindowResponse::Create { window }
        }
        Err(_) => NewWindowResponse::Deny,
    }
}

fn builder(app: &AppHandle, label: &str, generation: u64, url: Url) -> WebviewBuilder<tauri::Wry> {
    // The bridge is the project's game's; a community game has none, and its calls would be refused anyway.
    let host = crate::loopback(&url);
    let opener = app.clone();
    let view = label.to_owned();
    let (_, bg) = crate::window_state::initial_appearance();
    let builder = WebviewBuilder::new(label, WebviewUrl::External(url)).background_color(bg);
    let builder = if host { builder.initialization_script(HOST) } else { builder };
    let builder = builder
        // A game's drags are its own, as the window's (page_window).
        .disable_drag_drop_handler()
        .on_page_load(move |view, payload| {
            if matches!(payload.event(), PageLoadEvent::Finished) {
                loaded(&view, generation);
            }
        })
        .on_navigation(move |url| navigates(url, home(&view).as_ref()))
        .on_new_window(move |url, features| new_window(&opener, url, features));
    #[cfg(target_os = "macos")]
    let builder = match mac::configuration() {
        Some(configuration) => builder.with_webview_configuration(configuration),
        None => builder,
    };
    #[cfg(not(target_os = "macos"))]
    let builder = match crate::webview_data() {
        Some(folder) => builder.data_directory(folder),
        None => builder,
    };
    builder
}

/// Takes the window's game view away (the page left the project, or its game panel went).
#[tauri::command]
pub fn game_remove(webview: Webview) -> Result<(), String> {
    crate::require_page(&webview)?;
    let label = label_for(&webview);
    remove(webview.app_handle(), &label);
    crate::clear_crash_history(&label);
    Ok(())
}

/// Takes `label`'s view away, if there is one.
pub fn remove(app: &tauri::AppHandle, label: &str) {
    showing(|map| map.remove(label));
    #[cfg(target_os = "macos")]
    mac::forget_label(label);
    if let Some(view) = app.get_webview(label) {
        let _ = view.close();
    }
}

/// Handles a `game-*` child WebView whose content process terminated.
/// Ignores stale callbacks whose `expected_generation` no longer matches the current child view.
/// When the view or its window is hidden, removes the dead child without burning the foreground crash budget
/// and notifies the page (`deferred: true`) so returning to the panel creates a fresh view at real bounds.
/// When actively visible, navigates cleanly (within the crash budget) or removes the view and notifies the page.
#[cfg_attr(not(any(target_os = "macos", windows)), allow(dead_code))]
pub fn handle_process_terminated(app: &AppHandle, label: &str, expected_generation: Option<u64>, browser_exited: bool, reason: &str) {
    let snapshot = showing(|map| {
        let shown = map.get(label)?;
        if expected_generation.is_some_and(|expected| shown.generation != expected) {
            return None;
        }
        Some((shown.generation, shown.url.clone(), shown.visible))
    });
    let Some((generation, url, visible)) = snapshot else {
        return;
    };

    #[cfg(target_os = "macos")]
    mac::clear_pointer_lock_for_label(label);

    let notify = |reloading: bool, deferred: bool| {
        if let Some(page) = label.strip_prefix(GAME).and_then(|page| app.get_webview(page)) {
            let detail = serde_json::json!({
                "url": url,
                "generation": generation,
                "reloading": reloading,
                "deferred": deferred,
                "reason": reason,
            });
            let _ = page.eval(format!("dispatchEvent(new CustomEvent('omg-game-crashed', {{ detail: {detail} }}))"));
        }
    };

    let view = app.get_webview(label);
    let window_visible = view.as_ref().and_then(|v| v.window().is_visible().ok()).unwrap_or(false);
    if !visible || !window_visible {
        remove(app, label);
        notify(false, true);
        return;
    }

    let action = crate::record_webview_crash(label);
    let should_reload = matches!(action, crate::CrashAction::Reload) && !browser_exited;
    if should_reload {
        if let Some(view) = view {
            showing(|map| {
                if let Some(shown) = map.get_mut(label).filter(|each| each.generation == generation) {
                    shown.loaded = false;
                    shown.pending_reload = false;
                }
            });
            let _ = sync_view_visibility(&view);
            let started = match url.parse::<Url>() {
                Ok(address) => view.navigate(address).is_ok(),
                Err(_) => view.reload().is_ok(),
            };
            if started {
                notify(true, false);
                return;
            }
        }
    } else {
        eprintln!("Game WebView '{label}' stopping automatic reload ({reason}); removing view.");
    }

    remove(app, label);
    notify(false, false);
}

/// Handles a macOS `WKNavigationDelegate` main-frame navigation failure for a `game-*` view:
/// hides the view so any inline Retry UI underneath is clickable and notifies the owning page.
#[cfg(target_os = "macos")]
pub fn handle_mac_navigation_failed(ptr: usize, error: &str) {
    let Some((label, generation)) = mac::lookup_ptr(ptr) else {
        return;
    };
    let Some(app) = crate::app_handle() else {
        return;
    };
    let Some(url) = showing(|map| {
        let shown = map.get_mut(&label)?;
        if shown.generation != generation {
            return None;
        }
        shown.loaded = false;
        shown.pending_reload = false;
        shown.visible = false;
        Some(shown.url.clone())
    }) else {
        return;
    };
    if let Some(view) = app.get_webview(&label) {
        let _ = view.hide();
    }
    if let Some(page) = label.strip_prefix(GAME).and_then(|page| app.get_webview(page)) {
        let detail = serde_json::json!({
            "url": url,
            "generation": generation,
            "error": error,
        });
        let _ = page.eval(format!("dispatchEvent(new CustomEvent('omg-game-failed', {{ detail: {detail} }}))"));
    }
}

/// Fullscreen state for a page window whose game fills it: whether the window was already full screen
/// (it stays so afterwards), and whether it has been observed full screen since (a resize before that is entering, not leaving).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct Filling {
    was: bool,
    entered: bool,
}

static FILLING: Mutex<Option<HashMap<String, Filling>>> = Mutex::new(None);

fn filling<T>(change: impl FnOnce(&mut HashMap<String, Filling>) -> T) -> T {
    let mut guard = FILLING.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    change(guard.get_or_insert_with(HashMap::new))
}

/// The page fills its window with its game (`on`), which goes full screen, or stops (it left the page).
#[tauri::command]
pub fn game_fullscreen(webview: Webview, on: bool) -> Result<(), String> {
    crate::require_page(&webview)?;
    let window = webview.window();
    let label = window.label().to_owned();
    if on {
        let was = window.is_fullscreen().map_err(|cause| cause.to_string())?;
        filling(|map| {
            map.insert(label, Filling { was, entered: was });
        });
        if !was {
            window.set_fullscreen(true).map_err(|cause| cause.to_string())?;
        }
    } else if let Some(each) = filling(|map| map.remove(&label)) {
        if !each.was {
            window.set_fullscreen(false).map_err(|cause| cause.to_string())?;
        }
    }
    Ok(())
}

/// Full screen ended another way than the page's: the window leaves it (unless it was full screen before) and the
/// page stops filling it.
fn left(app: &tauri::AppHandle, window_label: &str, each: Filling, leave: bool) {
    if leave && !each.was {
        if let Some(window) = app.get_window(window_label) {
            let _ = window.set_fullscreen(false);
        }
    }
    if let Some(page) = app.get_webview(window_label) {
        let _ = page.eval("dispatchEvent(new CustomEvent('omg-game-fullscreen', { detail: { on: false } }))");
    }
}

/// Tracks fullscreen exit and cleans up view/fullscreen state when a window is destroyed.
pub fn window_event(window: &tauri::Window, event: &tauri::WindowEvent) {
    match event {
        tauri::WindowEvent::Destroyed => {
            let label = format!("{GAME}{}", window.label());
            showing(|map| map.remove(&label));
            crate::clear_crash_history(&label);
            #[cfg(target_os = "macos")]
            mac::forget_label(&label);
            filling(|map| {
                map.remove(window.label());
            });
            return;
        }
        tauri::WindowEvent::Resized(_) => {}
        _ => return,
    }
    let fullscreen = window.is_fullscreen().unwrap_or(false);
    let label = window.label();
    let ended = filling(|map| {
        let entry = map.get_mut(label)?;
        entry.entered |= fullscreen;
        if entry.entered && !fullscreen { map.remove(label) } else { None }
    });
    if let Some(each) = ended {
        left(window.app_handle(), label, each, false);
    }
}

/// Escape ends the game's full screen before the game sees the key, as in a browser; `false` when there is none,
/// when Escape belongs to another window, or while Pointer Lock is active (so Escape releases Pointer Lock first).
#[cfg(target_os = "macos")]
fn escape(app: &tauri::AppHandle, event_window: *mut std::ffi::c_void) -> bool {
    let candidates: Vec<String> = filling(|map| map.keys().cloned().collect());
    if candidates.is_empty() {
        return false;
    }
    let target_label = if event_window.is_null() {
        candidates.into_iter().find(|label| app.get_window(label).is_some_and(|w| w.is_focused().unwrap_or(false)))
    } else {
        candidates.into_iter().find(|label| {
            app.get_window(label)
                .and_then(|window| window.ns_window().ok())
                .is_some_and(|ns_window| ns_window == event_window)
        })
    };
    let Some(window_label) = target_label else {
        return false;
    };
    if mac::pointer_locked(&window_label) {
        return false;
    }
    let Some(each) = filling(|map| map.remove(&window_label)) else {
        return false;
    };
    left(app, &window_label, each, true);
    true
}

/// Listens for Escape (see `escape`).
pub fn watch_escape(_app: tauri::AppHandle) {
    #[cfg(target_os = "macos")]
    mac::watch_escape(_app);
}

/// A message from the page to the game's bridge.
#[tauri::command]
pub fn game_post(webview: Webview, message: serde_json::Value) -> Result<(), String> {
    crate::require_page(&webview)?;
    let label = label_for(&webview);
    let Some(view) = webview.app_handle().get_webview(&label) else { return Ok(()) };
    view.eval(format!("dispatchEvent(new CustomEvent('omg-host', {{ detail: {message} }}))")).map_err(|cause| cause.to_string())
}

/// A message from the game's bridge to its window's page.
#[tauri::command]
pub fn game_tell(webview: Webview, message: serde_json::Value) -> Result<(), String> {
    let Some(page) = webview.label().strip_prefix(GAME) else {
        return Err("Only a game's view tells its page.".to_owned());
    };
    let Some(page) = webview.app_handle().get_webview(page) else { return Ok(()) };
    page.eval(format!("dispatchEvent(new CustomEvent('omg-game', {{ detail: {message} }}))")).map_err(|cause| cause.to_string())
}

/// The game's view as it looks now, a JPEG, for the page to show while a menu covers it.
#[tauri::command]
pub async fn game_capture(webview: Webview) -> Result<Response, String> {
    crate::require_page(&webview)?;
    let label = label_for(&webview);
    let Some(view) = webview.app_handle().get_webview(&label) else {
        return Err("No game is showing.".to_owned());
    };
    #[cfg(target_os = "macos")]
    {
        let (send, receive) = std::sync::mpsc::channel();
        view.with_webview(move |platform| mac::snapshot(platform.inner(), send)).map_err(|cause| cause.to_string())?;
        // Receive the retained CGImageRef and perform JPEG encoding off the main UI thread inside an autorelease pool.
        let jpeg = tauri::async_runtime::spawn_blocking(move || {
            let image = receive.recv_timeout(std::time::Duration::from_secs(2)).ok()??;
            mac::encode_jpeg(image)
        })
        .await
        .map_err(|cause| cause.to_string())?;
        jpeg.map(Response::new).ok_or_else(|| "The game's view gave no picture.".to_owned())
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = view;
        Err("Not on this system.".to_owned())
    }
}

#[cfg(target_os = "macos")]
mod mac {
    use std::collections::HashMap;
    use std::ffi::{c_char, c_void};
    use std::sync::mpsc::Sender;
    use std::sync::Mutex;

    use block2::RcBlock;
    use objc2::rc::{autoreleasepool, Retained};
    use objc2::runtime::{AnyClass, AnyObject, Bool, Sel};
    use objc2::{class, msg_send, sel, MainThreadMarker};
    use objc2_web_kit::WKWebViewConfiguration;

    #[link(name = "CoreGraphics", kind = "framework")]
    extern "C" {
        fn CGImageRetain(image: *mut c_void) -> *mut c_void;
        fn CGImageRelease(image: *mut c_void);
    }

    /// Retained immutable `CGImageRef` safely transferable to a blocking worker thread for JPEG encoding.
    pub struct OwnedCgImage(*mut c_void);

    // SAFETY: `CGImageRef` is immutable and thread-safe across CoreGraphics / AppKit bitmap encoding.
    unsafe impl Send for OwnedCgImage {}

    impl Drop for OwnedCgImage {
        fn drop(&mut self) {
            if !self.0.is_null() {
                unsafe { CGImageRelease(self.0) };
            }
        }
    }

    /// Every key pressed in the app passes here first; Escape, while a game fills the window (and is not holding
    /// Pointer Lock), ends fullscreen instead.
    pub fn watch_escape(app: tauri::AppHandle) {
        const ESCAPE: u16 = 53;
        // NSEventMaskKeyDown
        const KEY_DOWN: u64 = 1 << 10;
        // NSEventModifierFlagControl | NSEventModifierFlagOption | NSEventModifierFlagCommand
        const MODIFIERS: usize = (1 << 18) | (1 << 19) | (1 << 20);
        let handler = RcBlock::new(move |event: *mut AnyObject| -> *mut AnyObject {
            let key: u16 = unsafe { msg_send![event, keyCode] };
            let flags: usize = unsafe { msg_send![event, modifierFlags] };
            if key == ESCAPE && (flags & MODIFIERS) == 0 {
                let event_window: *mut AnyObject = unsafe { msg_send![event, window] };
                if super::escape(&app, event_window.cast()) {
                    return std::ptr::null_mut();
                }
            }
            event
        });
        unsafe {
            let _: *mut AnyObject = msg_send![class!(NSEvent), addLocalMonitorForEventsMatchingMask: KEY_DOWN, handler: &*handler];
        }
    }

    /// The game views' WKWebViews keyed by label `(ptr, generation)`, for pointer handling, Pointer Lock tracking,
    /// and mapping `WKNavigationDelegate` failure callbacks back to the exact child generation.
    static VIEWS: Mutex<Option<HashMap<String, (usize, u64)>>> = Mutex::new(None);

    pub fn remember(view: &tauri::Webview, generation: u64) {
        let label = view.label().to_owned();
        let _ = view.with_webview(move |platform| {
            VIEWS
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner())
                .get_or_insert_with(HashMap::new)
                .insert(label, (platform.inner() as usize, generation));
        });
    }

    pub fn lookup_ptr(ptr: usize) -> Option<(String, u64)> {
        VIEWS
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .as_ref()
            .and_then(|views| views.iter().find_map(|(label, &(stored, generation))| (stored == ptr).then(|| (label.clone(), generation))))
    }

    pub fn forget_label(label: &str) {
        let removed = VIEWS
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .as_mut()
            .and_then(|views| views.remove(label));
        if let Some((ptr, _)) = removed {
            crate::webkit::clear_pointer_lock(ptr);
        }
    }

    pub fn clear_pointer_lock_for_label(label: &str) {
        let ptr = VIEWS
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .as_ref()
            .and_then(|views| views.get(label).map(|&(ptr, _)| ptr));
        if let Some(ptr) = ptr {
            crate::webkit::clear_pointer_lock(ptr);
        }
    }

    pub fn pointer_locked(window_label: &str) -> bool {
        let label = format!("{}{window_label}", super::GAME);
        let ptr = VIEWS
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .as_ref()
            .and_then(|views| views.get(&label).map(|&(ptr, _)| ptr));
        ptr.is_some_and(crate::webkit::is_pointer_locked)
    }

    /// Calls `[WKWebView reload]` on the main thread; if WebKit returns `nil` (no current navigation item, e.g.
    /// after a failed provisional load or process termination), falls back to loading `fallback_url` directly.
    pub fn reload_or_navigate(view: &tauri::Webview, fallback_url: &str) -> tauri::Result<()> {
        let fallback = std::ffi::CString::new(fallback_url).unwrap_or_default();
        view.with_webview(move |platform| unsafe {
            let webview = platform.inner().cast::<AnyObject>();
            let nav: *mut AnyObject = msg_send![webview, reload];
            if nav.is_null() {
                let ns_str: *mut AnyObject = msg_send![class!(NSString), stringWithUTF8String: fallback.as_ptr()];
                let ns_url: *mut AnyObject = msg_send![class!(NSURL), URLWithString: ns_str];
                if !ns_url.is_null() {
                    let req: *mut AnyObject = msg_send![class!(NSURLRequest), requestWithURL: ns_url];
                    if !req.is_null() {
                        let _: *mut AnyObject = msg_send![webview, loadRequest: req];
                    }
                }
            }
        })
    }

    /// Makes the view see-through, or not, keeping it drawn (WebKit stops drawing a hidden view).
    pub fn see_through(view: &tauri::Webview, clear: bool) {
        let _ = view.with_webview(move |platform| unsafe {
            let _: () = msg_send![platform.inner().cast::<AnyObject>(), setAlphaValue: if clear { 0.0f64 } else { 1.0f64 }];
        });
    }

    /// Game WebKit features: embedded WKWebView caps rendering at 60 fps on 120 Hz displays and leaves WebGPU and
    /// `requestIdleCallback` off even though Safari ships them. `CanvasFiltersEnabled` stays off: it is still Preview
    /// in WebKit and caused visual corruption and frame drops when tested against community games.
    fn apply_features(preferences: *mut AnyObject) {
        unsafe {
            let features: *mut AnyObject = msg_send![class!(WKPreferences), _features];
            if features.is_null() {
                return;
            }
            let count: usize = msg_send![features, count];
            for index in 0..count {
                let feature: *mut AnyObject = msg_send![features, objectAtIndex: index];
                let key: *mut AnyObject = msg_send![feature, key];
                let utf8: *const c_char = if key.is_null() { std::ptr::null() } else { msg_send![key, UTF8String] };
                if utf8.is_null() {
                    continue;
                }
                let enabled = match std::ffi::CStr::from_ptr(utf8).to_bytes() {
                    b"PreferPageRenderingUpdatesNear60FPSEnabled" => Bool::NO,
                    b"WebGPUEnabled" | b"RequestIdleCallbackEnabled" => Bool::YES,
                    _ => continue,
                };
                let _: () = msg_send![preferences, _setEnabled: enabled, forFeature: feature];
            }
        }
    }

    pub fn configuration() -> Option<Retained<WKWebViewConfiguration>> {
        let marker = MainThreadMarker::new()?;
        let configuration = unsafe { WKWebViewConfiguration::new(marker) };
        let preferences = unsafe { configuration.preferences() };
        apply_features(Retained::as_ptr(&preferences).cast::<AnyObject>().cast_mut());
        Some(configuration)
    }

    pub fn configure_window(window: &tauri::WebviewWindow) {
        let _ = window.with_webview(|platform| unsafe {
            let view = platform.inner().cast::<AnyObject>();
            let configuration: *mut AnyObject = msg_send![view, configuration];
            if !configuration.is_null() {
                let preferences: *mut AnyObject = msg_send![configuration, preferences];
                if !preferences.is_null() {
                    apply_features(preferences);
                }
            }
        });
    }

    /// Captures a retained `CGImageRef` of the WKWebView on the main thread so JPEG compression runs off-thread without TIFF round-trips.
    pub fn snapshot(view: *mut c_void, send: Sender<Option<OwnedCgImage>>) {
        let send = Mutex::new(Some(send));
        let done = RcBlock::new(move |image: *mut AnyObject, _error: *mut AnyObject| {
            let owned = unsafe { retain_cg_image(image) };
            if let Some(send) = send.lock().ok().and_then(|mut send| send.take()) {
                let _ = send.send(owned);
            }
        });
        unsafe {
            let view = view.cast::<AnyObject>();
            let _: () = msg_send![view, takeSnapshotWithConfiguration: std::ptr::null_mut::<AnyObject>(), completionHandler: &*done];
        }
    }

    unsafe fn retain_cg_image(image: *mut AnyObject) -> Option<OwnedCgImage> {
        if image.is_null() {
            return None;
        }
        let cg: *mut c_void = msg_send![
            image,
            CGImageForProposedRect: std::ptr::null_mut::<c_void>(),
            context: std::ptr::null_mut::<c_void>(),
            hints: std::ptr::null_mut::<c_void>()
        ];
        if cg.is_null() {
            return None;
        }
        let retained = CGImageRetain(cg);
        (!retained.is_null()).then_some(OwnedCgImage(retained))
    }

    /// Encodes a retained `CGImageRef` to JPEG inside a dedicated autorelease pool on a background thread.
    pub fn encode_jpeg(cg: OwnedCgImage) -> Option<Vec<u8>> {
        autoreleasepool(|_| unsafe {
            let alloc: *mut AnyObject = msg_send![class!(NSBitmapImageRep), alloc];
            if alloc.is_null() {
                return None;
            }
            let representation: *mut AnyObject = msg_send![alloc, initWithCGImage: cg.0];
            if representation.is_null() {
                return None;
            }
            let quality: *mut AnyObject = msg_send![class!(NSNumber), numberWithDouble: 0.85f64];
            let key: *mut AnyObject = msg_send![class!(NSString), stringWithUTF8String: c"NSImageCompressionFactor".as_ptr()];
            let properties: *mut AnyObject = msg_send![class!(NSDictionary), dictionaryWithObject: quality, forKey: key];
            // NSBitmapImageFileTypeJPEG
            let data: *mut AnyObject = msg_send![representation, representationUsingType: 3usize, properties: properties];
            let result = if data.is_null() {
                None
            } else {
                let length: usize = msg_send![data, length];
                let bytes: *const u8 = msg_send![data, bytes];
                (!bytes.is_null()).then(|| std::slice::from_raw_parts(bytes, length).to_vec())
            };
            let _: () = msg_send![representation, release];
            result
        })
    }

    extern "C" {
        fn object_getClass(object: *const c_void) -> *mut c_void;
        fn class_getMethodImplementation(class: *mut c_void, selector: Sel) -> *mut c_void;
        fn class_replaceMethod(class: *mut c_void, selector: Sel, implementation: *mut c_void, types: *const c_char) -> *mut c_void;
    }

    static ORIGINAL: std::sync::OnceLock<usize> = std::sync::OnceLock::new();

    /// WebKit hides the pointer until the mouse moves whenever a page takes a key (preventDefault), as games do with
    /// every key, so the pointer blinks out while the person plays; Chrome and OhMyGame's Electron keep it. While a
    /// game's view has the keys the pointer stays; typing in the page's own fields still hides it, as everywhere on a Mac.
    pub fn keep_pointer() {
        unsafe {
            let cursor: &AnyClass = class!(NSCursor);
            let meta = object_getClass((cursor as *const AnyClass).cast());
            let selector = sel!(setHiddenUntilMouseMoves:);
            let original = class_getMethodImplementation(meta, selector);
            if original.is_null() || ORIGINAL.set(original as usize).is_err() {
                return;
            }
            class_replaceMethod(meta, selector, hidden_until_mouse_moves as *mut c_void, c"v@:B".as_ptr());
        }
    }

    extern "C" fn hidden_until_mouse_moves(this: *mut AnyObject, selector: Sel, hide: Bool) {
        if hide.as_bool() && game_has_keys() {
            return;
        }
        if let Some(original) = ORIGINAL.get() {
            let original: extern "C" fn(*mut AnyObject, Sel, Bool) = unsafe { std::mem::transmute(*original) };
            original(this, selector, hide);
        }
    }

    fn game_has_keys() -> bool {
        let views = VIEWS.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        let Some(views) = views.as_ref().filter(|views| !views.is_empty()) else { return false };
        unsafe {
            let app: *mut AnyObject = msg_send![class!(NSApplication), sharedApplication];
            let window: *mut AnyObject = msg_send![app, keyWindow];
            if window.is_null() {
                return false;
            }
            let mut responder: *mut AnyObject = msg_send![window, firstResponder];
            let view_class = class!(NSView);
            while !responder.is_null() {
                if views.values().any(|&(ptr, _)| ptr == responder as usize) {
                    return true;
                }
                let is_view: bool = msg_send![responder, isKindOfClass: view_class];
                if !is_view {
                    return false;
                }
                responder = msg_send![responder, superview];
            }
            false
        }
    }
}

/// See `mac::keep_pointer`.
pub fn keep_pointer() {
    #[cfg(target_os = "macos")]
    mac::keep_pointer();
}

/// Applies the game view's WebKit feature flags to a standalone community game window.
pub fn configure_window(_window: &tauri::WebviewWindow) {
    #[cfg(target_os = "macos")]
    mac::configure_window(_window);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn popup_boundary_allows_only_non_loopback_https() {
        let mut guard = crate::ENGINE_ORIGIN.lock().unwrap_or_else(|p| p.into_inner());
        let previous = guard.replace(Url::parse("http://127.0.0.1:41234/").unwrap());
        drop(guard);

        assert!(allow_in_app_popup(&Url::parse("https://accounts.example.com/authorize").unwrap()));
        assert!(!allow_in_app_popup(&Url::parse("http://accounts.example.com/authorize").unwrap()));
        assert!(!allow_in_app_popup(&Url::parse("https://localhost:8443/sign-in").unwrap()));
        assert!(!allow_in_app_popup(&Url::parse("https://127.0.0.1:8443/sign-in").unwrap()));
        assert!(!allow_in_app_popup(&Url::parse("https://[::1]:8443/sign-in").unwrap()));
        assert!(!allow_in_app_popup(&Url::parse("https://0.0.0.0:8443/sign-in").unwrap()));
        assert!(!allow_in_app_popup(&Url::parse("http://127.0.0.1:41234/v1/health").unwrap()));
        assert!(!allow_in_app_popup(&Url::parse("about:blank").unwrap()));
        assert!(allow_new_window_popup(&Url::parse("about:blank").unwrap()));
        assert!(!allow_new_window_popup(&Url::parse("about:srcdoc").unwrap()));
        assert!(!allow_new_window_popup(&Url::parse("http://127.0.0.1:41234/v1/health").unwrap()));
        assert!(is_engine_origin(&Url::parse("http://127.0.0.1:41234/p/demo").unwrap()));
        assert!(!is_engine_origin(&Url::parse("http://localhost:41234/").unwrap()));

        let mut guard = crate::ENGINE_ORIGIN.lock().unwrap_or_else(|p| p.into_inner());
        *guard = previous;
    }

    #[test]
    fn hidden_placement_defers_reloads_and_preserves_load_state_until_presentable() {
        let mut shown = Shown {
            generation: 1,
            url: "http://localhost:5000/".to_owned(),
            reload: 1,
            visible: true,
            loaded: true,
            pending_reload: false,
        };

        // Switching tabs hides the view without triggering a reload or dropping `loaded`.
        assert_eq!(plan_existing_place(&mut shown, "http://localhost:5000/", 1, false, false), PlacePlan::HideOnly);
        assert!(!shown.visible);
        assert!(shown.loaded);
        assert!(!shown.pending_reload);

        // Agent edits increment `reload` while hidden: recorded as pending instead of reloading off-screen at 1x1.
        assert_eq!(plan_existing_place(&mut shown, "http://localhost:5000/", 2, false, false), PlacePlan::HideOnly);
        assert!(shown.pending_reload);
        assert!(shown.loaded);

        // Returning to the panel at valid bounds flushes the single deferred reload.
        assert_eq!(
            plan_existing_place(&mut shown, "http://localhost:5000/", 2, true, true),
            PlacePlan::Load { force_navigate: false }
        );
        assert!(shown.visible);
        assert!(!shown.pending_reload);

        // Subsequent steady placement only repositions/shows without reloading.
        assert_eq!(plan_existing_place(&mut shown, "http://localhost:5000/", 2, true, true), PlacePlan::ShowOnly);

        // A URL change while hidden marks both `pending_reload` and `loaded = false`, forcing `navigate` on return.
        assert_eq!(plan_existing_place(&mut shown, "http://localhost:6000/", 2, false, false), PlacePlan::HideOnly);
        assert!(shown.pending_reload);
        assert!(!shown.loaded);
        assert_eq!(
            plan_existing_place(&mut shown, "http://localhost:6000/", 2, true, true),
            PlacePlan::Load { force_navigate: true }
        );
        assert!(!shown.pending_reload);
        assert!(!shown.loaded);
    }
}

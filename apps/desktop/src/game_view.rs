//! The game's own view, as OhMyGame's (its WebContentsView, src/desktop/web-game-player.ts): in the desktop shell the
//! game panel is a native WebView the shell places over the panel, not a frame in the page. WebKit holds a frame from
//! another origin (the preview is another port) to 30 frames a second until it is clicked or keyed, and again after
//! every reload, and runs it on the page's thread, so the game stutters whenever the page is busy (a reply streaming
//! in). A view of its own is a page on its own: its own process, the screen's frame rate.
//!
//! The page (apps/web/src/native-game.ts) places it (`game_place`, in its own pixels, clipped and hidden under its
//! menus), takes it away (`game_remove`), and talks to the game's bridge (`game_post`); the bridge answers through
//! `__omgHost` (`game_tell`). Under a menu the page shows a still of the game (`game_capture`) where the view was.
//! One view per window, labelled `game-<window>`; only the window's page may place it and only the view may tell.

use std::collections::HashMap;
use std::sync::Mutex;

use tauri::ipc::Response;
use tauri::webview::{NewWindowResponse, WebviewBuilder};
use tauri::{LogicalPosition, LogicalSize, Manager, Url, Webview, WebviewUrl};

pub const GAME: &str = "game-";

/// What a view shows: its address, the page's reload count (a new count reloads it), and whether the page shows it.
struct Shown {
    url: String,
    reload: u32,
    visible: bool,
}

/// Each view's, by its label.
static SHOWING: Mutex<Option<HashMap<String, Shown>>> = Mutex::new(None);

/// The bridge's way to the page (packages/engine/src/preview/bridge.ts): a recording's piece goes as base64.
const HOST: &str = r#"(() => {
  const send = (message) => window.__TAURI_INTERNALS__.invoke("game_tell", { message }).catch(() => {});
  window.__omgHost = {
    post(message) {
      if (!(message && message.data instanceof Blob)) return send(message);
      const blob = message.data;
      blob.arrayBuffer().then((buffer) => {
        const bytes = new Uint8Array(buffer);
        let text = "";
        for (let at = 0; at < bytes.length; at += 32768) text += String.fromCharCode(...bytes.subarray(at, at + 32768));
        send({ ...message, data: { base64: btoa(text), type: blob.type } });
      });
    },
  };
})();"#;

fn showing<T>(change: impl FnOnce(&mut HashMap<String, Shown>) -> T) -> T {
    let mut lock = SHOWING.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    change(lock.get_or_insert_with(HashMap::new))
}

/// The view of the window `webview` (a page) is in; an error when a game's view asks.
fn label_for(webview: &Webview) -> Result<String, String> {
    if webview.label().starts_with(GAME) {
        return Err("A game can't place its own view.".to_owned());
    }
    Ok(format!("{GAME}{}", webview.window().label()))
}

fn zoom() -> f64 {
    f64::from(crate::ZOOM.load(std::sync::atomic::Ordering::Relaxed)) / 100.0
}

/// Places the window's game view at the page's `x`, `y`, `width`, `height` (CSS pixels), showing `url`; makes it the
/// first time it is shown. A different `reload` reloads it.
#[allow(clippy::too_many_arguments)]
#[tauri::command]
pub fn game_place(webview: Webview, url: String, reload: u32, x: f64, y: f64, width: f64, height: f64, visible: bool) -> Result<(), String> {
    let label = label_for(&webview)?;
    let address: Url = url.parse().map_err(|_| format!("Not an address: {url}"))?;
    if !crate::loopback(&address) {
        return Err("The game's view shows this computer's pages only.".to_owned());
    }
    let scale = zoom();
    let position = LogicalPosition::new(x * scale, y * scale);
    let size = LogicalSize::new(width.max(1.0) * scale, height.max(1.0) * scale);
    let view = match webview.app_handle().get_webview(&label) {
        Some(view) => {
            let before = showing(|map| map.insert(label.clone(), Shown { url: url.clone(), reload, visible }));
            match before {
                Some(shown) if shown.url != url => view.navigate(address).map_err(|cause| cause.to_string())?,
                Some(shown) if shown.reload != reload => view.reload().map_err(|cause| cause.to_string())?,
                _ => {}
            }
            view.set_position(position).map_err(|cause| cause.to_string())?;
            view.set_size(size).map_err(|cause| cause.to_string())?;
            view
        }
        None if !visible => return Ok(()),
        None => {
            let view = webview.window().add_child(builder(&label, address), position, size).map_err(|cause| cause.to_string())?;
            showing(|map| map.insert(label.clone(), Shown { url, reload, visible }));
            #[cfg(target_os = "macos")]
            mac::remember(&view);
            view
        }
    };
    set_visible(&view, visible).map_err(|cause| cause.to_string())
}

/// WebView2 keeps rendering when the native window hides unless its view is hidden as well.
fn set_visible(view: &Webview, wanted: bool) -> tauri::Result<()> {
    if wanted && view.window().is_visible()? { view.show() } else { view.hide() }
}

pub fn sync_window_views(window: &tauri::Window) {
    for view in window.webviews() {
        let wanted = !view.label().starts_with(GAME) || showing(|map| map.get(view.label()).is_some_and(|each| each.visible));
        let _ = set_visible(&view, wanted);
    }
}

/// The Windows desktop smoke check exercises the controller the game uses for rendering, off the UI thread.
#[cfg(windows)]
pub fn smoke_tray(page: Webview, address: Url) -> Result<(), String> {
    let url = address.join("/v1/health").map_err(|cause| cause.to_string())?.to_string();
    let place = || game_place(page.clone(), url.clone(), 0, 0., 0., 1., 1., true);
    let error = |cause: tauri::Error| cause.to_string();
    place()?;
    let view = page.app_handle().get_webview(&label_for(&page)?).ok_or("The shell did not create a game view.")?;
    let check = |phase, expected| {
        let (send, receive) = std::sync::mpsc::channel();
        view.with_webview(move |platform| {
            let mut visible = Default::default();
            let answer = unsafe { platform.controller().IsVisible(&mut visible) }.map(|()| visible.as_bool());
            let _ = send.send(answer.map_err(|cause| cause.to_string()));
        }).map_err(error)?;
        let visible = receive.recv_timeout(std::time::Duration::from_secs(5)).map_err(|cause| cause.to_string())??;
        if visible != expected { return Err(format!("The game view had the wrong visibility {phase}.")); }
        Ok(())
    };
    check("before closing", true)?;
    page.window().close().map_err(error)?;
    // A late placement from the page must not show the view while the window is in the tray.
    place()?;
    check("in the tray", false)?;
    crate::show(page.app_handle());
    check("after restoring", true)?;
    game_remove(page)
}

fn builder(label: &str, url: Url) -> WebviewBuilder<tauri::Wry> {
    let builder = WebviewBuilder::new(label, WebviewUrl::External(url))
        .initialization_script(HOST)
        // A game's drags are its own, as the window's (page_window).
        .disable_drag_drop_handler()
        // As the window's frames: this computer's pages stay, anything else opens in the browser.
        .on_navigation(|url| {
            let stays = crate::loopback(url) || matches!(url.scheme(), "about" | "blob" | "data");
            if !stays {
                crate::open_in_browser(url.as_str());
            }
            stays
        })
        .on_new_window(|url, _| {
            crate::open_in_browser(url.as_str());
            NewWindowResponse::Deny
        });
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
    let label = label_for(&webview)?;
    remove(webview.app_handle(), &label);
    Ok(())
}

/// Takes `label`'s view away, if there is one.
pub fn remove(app: &tauri::AppHandle, label: &str) {
    showing(|map| map.remove(label));
    if let Some(view) = app.get_webview(label) {
        #[cfg(target_os = "macos")]
        mac::forget(&view);
        let _ = view.close();
    }
}

/// A message from the page to the game's bridge.
#[tauri::command]
pub fn game_post(webview: Webview, message: serde_json::Value) -> Result<(), String> {
    let label = label_for(&webview)?;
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
    let label = label_for(&webview)?;
    let Some(view) = webview.app_handle().get_webview(&label) else {
        return Err("No game is showing.".to_owned());
    };
    #[cfg(target_os = "macos")]
    {
        let (send, receive) = std::sync::mpsc::channel();
        view.with_webview(move |platform| mac::snapshot(platform.inner(), send)).map_err(|cause| cause.to_string())?;
        let jpeg = tauri::async_runtime::spawn_blocking(move || receive.recv_timeout(std::time::Duration::from_secs(2)))
            .await
            .map_err(|cause| cause.to_string())?
            .map_err(|_| "The game's view gave no picture.".to_owned())?;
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
    use std::collections::HashSet;
    use std::ffi::{c_char, c_void};
    use std::sync::mpsc::Sender;
    use std::sync::Mutex;

    use block2::RcBlock;
    use objc2::rc::Retained;
    use objc2::runtime::{AnyClass, AnyObject, Bool, Sel};
    use objc2::{class, msg_send, sel, MainThreadMarker};
    use objc2_web_kit::WKWebViewConfiguration;

    /// The game views' WKWebViews, for the pointer (`keep_pointer`).
    static VIEWS: Mutex<Option<HashSet<usize>>> = Mutex::new(None);

    pub fn remember(view: &tauri::Webview) {
        let _ = view.with_webview(|platform| {
            VIEWS.lock().unwrap_or_else(|poisoned| poisoned.into_inner()).get_or_insert_with(HashSet::new).insert(platform.inner() as usize);
        });
    }

    pub fn forget(view: &tauri::Webview) {
        let _ = view.with_webview(|platform| {
            if let Some(views) = VIEWS.lock().unwrap_or_else(|poisoned| poisoned.into_inner()).as_mut() {
                views.remove(&(platform.inner() as usize));
            }
        });
    }

    /// The game view's configuration: on a 120 Hz screen WebKit draws a page at 60 frames a second unless told not
    /// to (the private PreferPageRenderingUpdatesNear60FPSEnabled, on by default); a game wants the screen's rate.
    pub fn configuration() -> Option<Retained<WKWebViewConfiguration>> {
        let marker = MainThreadMarker::new()?;
        unsafe {
            let configuration = WKWebViewConfiguration::new(marker);
            let preferences = configuration.preferences();
            let features: *mut AnyObject = msg_send![class!(WKPreferences), _features];
            if !features.is_null() {
                let count: usize = msg_send![features, count];
                for index in 0..count {
                    let feature: *mut AnyObject = msg_send![features, objectAtIndex: index];
                    let key: *mut AnyObject = msg_send![feature, key];
                    let utf8: *const c_char = if key.is_null() { std::ptr::null() } else { msg_send![key, UTF8String] };
                    if !utf8.is_null() && std::ffi::CStr::from_ptr(utf8).to_bytes() == b"PreferPageRenderingUpdatesNear60FPSEnabled" {
                        let _: () = msg_send![&*preferences, _setEnabled: Bool::NO, forFeature: feature];
                    }
                }
            }
            Some(configuration)
        }
    }

    /// A JPEG of the WKWebView at `view`, sent once WebKit has drawn it (`None` when it couldn't).
    pub fn snapshot(view: *mut c_void, send: Sender<Option<Vec<u8>>>) {
        let send = Mutex::new(Some(send));
        let done = RcBlock::new(move |image: *mut AnyObject, _error: *mut AnyObject| {
            let jpeg = unsafe { jpeg(image) };
            if let Some(send) = send.lock().ok().and_then(|mut send| send.take()) {
                let _ = send.send(jpeg);
            }
        });
        unsafe {
            let view = view.cast::<AnyObject>();
            let _: () = msg_send![view, takeSnapshotWithConfiguration: std::ptr::null_mut::<AnyObject>(), completionHandler: &*done];
        }
    }

    unsafe fn jpeg(image: *mut AnyObject) -> Option<Vec<u8>> {
        if image.is_null() {
            return None;
        }
        let tiff: *mut AnyObject = msg_send![image, TIFFRepresentation];
        if tiff.is_null() {
            return None;
        }
        let representation: *mut AnyObject = msg_send![class!(NSBitmapImageRep), imageRepWithData: tiff];
        if representation.is_null() {
            return None;
        }
        let quality: *mut AnyObject = msg_send![class!(NSNumber), numberWithDouble: 0.85f64];
        let key: *mut AnyObject = msg_send![class!(NSString), stringWithUTF8String: c"NSImageCompressionFactor".as_ptr()];
        let properties: *mut AnyObject = msg_send![class!(NSDictionary), dictionaryWithObject: quality, forKey: key];
        // NSBitmapImageFileTypeJPEG
        let data: *mut AnyObject = msg_send![representation, representationUsingType: 3usize, properties: properties];
        if data.is_null() {
            return None;
        }
        let length: usize = msg_send![data, length];
        let bytes: *const u8 = msg_send![data, bytes];
        (!bytes.is_null()).then(|| std::slice::from_raw_parts(bytes, length).to_vec())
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
                if views.contains(&(responder as usize)) {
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

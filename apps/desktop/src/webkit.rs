//! What WebKit leaves to the app and wry's WKUIDelegate doesn't do: a page's pointer lock, which WebKit refuses unless
//! the delegate allows it (so a game can't capture the mouse to turn its camera), coalesced mouse deltas (`movementX`
//! and `movementY`), which WebKit's `WebPageProxy` forgets to sum when throttling `mousemove` to one per frame (so
//! pointer-lock cameras lose most mouse motion), and `alert`, `confirm` and `prompt`, which it drops without a delegate
//! to show them (`confirm` answers false at once). Chrome does all three itself, so WebView2 on Windows and OhMyGame's
//! Electron app need nothing. Every view gets them as it is made: the window's page, the game's own view and a
//! community game's window. A game's popup (its sign-in) also closes when its page asks (`window.close()`), which only
//! a popup may: a game's own view would close the app's window. And a navigation's handler (`on_navigation`) can tell
//! whether the page itself or one of its frames goes (`main_frame`): wry gives it only the address. WebKitGTK says so
//! only once an answer arrives, so on Linux the page itself is held to its site then (`linux`).

/// The plugin that gives each new view what it lacks.
pub fn plugin<R: tauri::Runtime>() -> tauri::plugin::TauriPlugin<R> {
    let builder = tauri::plugin::Builder::new("webkit").on_webview_ready(|_webview| {
        #[cfg(target_os = "macos")]
        let _ = _webview.with_webview(|platform| unsafe { mac::adopt(platform.inner().cast()) });
        #[cfg(target_os = "linux")]
        {
            let label = _webview.label().to_owned();
            let _ = _webview.with_webview(move |platform| linux::hold_main_frame(&platform.inner(), label));
        }
    });
    #[cfg(target_os = "macos")]
    let builder = builder.js_init_script_on_all_frames(include_str!("webkit-movement.js"));
    builder.build()
}

/// Whether the navigation being decided is the page's own, not one of its frames' (WebView2 asks only for the page's).
/// WebKitGTK asks for both and doesn't say which, so on Linux it counts as a frame's here, and `linux::hold_main_frame`
/// stops the page's own when its answer arrives, before anything of it shows.
pub fn main_frame() -> bool {
    #[cfg(target_os = "macos")]
    return mac::MAIN_FRAME.with(std::cell::Cell::get);
    #[cfg(not(target_os = "macos"))]
    !cfg!(target_os = "linux")
}

/// A game's popup, which closes when its page asks.
pub fn popup<R: tauri::Runtime>(_window: &tauri::WebviewWindow<R>) {
    #[cfg(target_os = "macos")]
    let _ = _window.with_webview(|platform| mac::popup(platform.inner().cast()));
}

/// Shows a native informational alert on macOS (reuses AppKit's `NSAlert`, no extra crate needed).
#[cfg(target_os = "macos")]
pub fn alert_message(title: &str, message: &str) {
    mac::alert_message(title, message);
}

/// Shows a native macOS `NSAlert` asking whether to reload a crashed WebView or close its window.
/// Returns `true` when the primary `reload_label` button was chosen.
#[cfg(target_os = "macos")]
pub fn confirm_recovery(title: &str, message: &str, reload_label: &str, close_label: &str) -> bool {
    mac::confirm_recovery(title, message, reload_label, close_label)
}

/// Whether the WKWebView at `view` currently holds Pointer Lock.
#[cfg(target_os = "macos")]
pub fn is_pointer_locked(view: usize) -> bool {
    mac::is_pointer_locked(view)
}

/// Clears any tracked Pointer Lock state for a WKWebView being removed, crashed, or destroyed.
#[cfg(target_os = "macos")]
pub fn clear_pointer_lock(view: usize) {
    mac::clear_pointer_lock(view);
}

#[cfg(target_os = "linux")]
mod linux {
    use std::cell::RefCell;

    use tauri::Url;
    use webkit2gtk::glib::prelude::Cast;
    use webkit2gtk::{PolicyDecisionExt, PolicyDecisionType, ResponsePolicyDecision, ResponsePolicyDecisionExt, URIRequestExt, WebView, WebViewExt};

    /// Keeps the view's page on its site: a page window's on the engine, a game window's on its game. Elsewhere opens in
    /// the browser, as `on_navigation` has it where it is told which frame goes. A popup may move between sign-in sites.
    pub fn hold_main_frame(view: &WebView, label: String) {
        let page = crate::is_page_label(&label);
        if !page && !label.starts_with("play-") {
            return;
        }
        let game: RefCell<Option<Url>> = RefCell::new(None);
        view.connect_decide_policy(move |_, decision, kind| {
            if kind != PolicyDecisionType::Response {
                return false;
            }
            let Some(answer) = decision.downcast_ref::<ResponsePolicyDecision>() else { return false };
            if !answer.is_main_frame_main_resource() {
                return false;
            }
            let Some(url) = answer.request().and_then(|request| request.uri()).and_then(|uri| Url::parse(&uri).ok()) else { return false };
            // A game window's first page is its game's.
            let home = if page { crate::current_engine_origin() } else { Some(game.borrow_mut().get_or_insert_with(|| url.clone()).clone()) };
            // The shell's own page (its startup error) isn't on the web.
            if !matches!(url.scheme(), "http" | "https") || home.is_none_or(|home| crate::same_origin(&url, &home)) {
                return false;
            }
            decision.ignore();
            crate::open_in_browser(&url);
            true
        });
    }
}

#[cfg(target_os = "macos")]
mod mac {
    use std::collections::HashSet;
    use std::ffi::{c_char, c_void};
    use std::sync::{Mutex, OnceLock};

    use block2::Block;
    use objc2::encode::{Encode, Encoding};
    use objc2::runtime::{AnyObject, Bool, Sel};
    use objc2::{class, msg_send, sel};

    extern "C" {
        fn object_getClass(object: *const c_void) -> *mut c_void;
        fn class_addMethod(class: *mut c_void, selector: Sel, implementation: *const c_void, types: *const c_char) -> Bool;
        fn class_replaceMethod(class: *mut c_void, selector: Sel, implementation: *mut c_void, types: *const c_char) -> *mut c_void;
        fn objc_setAssociatedObject(object: *mut AnyObject, key: *const c_void, value: *mut AnyObject, policy: usize);
        fn objc_getAssociatedObject(object: *mut AnyObject, key: *const c_void) -> *mut AnyObject;
    }

    #[repr(C)]
    struct Size {
        width: f64,
        height: f64,
    }

    unsafe impl Encode for Size {
        const ENCODING: Encoding = Encoding::Struct("CGSize", &[f64::ENCODING, f64::ENCODING]);
    }

    /// The mark a popup's view carries (it goes with the view, so a later view at the same address has none).
    static POPUP: u8 = 0;

    pub fn popup(view: *mut AnyObject) {
        unsafe {
            let yes: *mut AnyObject = msg_send![class!(NSNumber), numberWithBool: Bool::YES];
            // OBJC_ASSOCIATION_RETAIN_NONATOMIC
            objc_setAssociatedObject(view, (&raw const POPUP).cast(), yes, 1);
        }
    }

    /// NSAlertFirstButtonReturn: the first button (OK) was pressed.
    const FIRST_BUTTON: isize = 1000;

    /// Adds the methods to the class of `view`'s UI delegate (once; adding again does nothing) and sets the delegate
    /// again, since WebKit reads which methods a delegate has only when it is set.
    pub unsafe fn adopt(view: *mut AnyObject) {
        let delegate: *mut AnyObject = msg_send![view, UIDelegate];
        if delegate.is_null() {
            return;
        }
        let class = object_getClass(delegate.cast());
        class_addMethod(class, sel!(_webViewDidRequestPointerLock:completionHandler:), pointer_lock as *const c_void, c"v@:@@?".as_ptr());
        class_addMethod(class, sel!(_webViewDidLosePointerLock:), pointer_lock_lost as *const c_void, c"v@:@".as_ptr());
        class_addMethod(class, sel!(webView:runJavaScriptAlertPanelWithMessage:initiatedByFrame:completionHandler:), alert as *const c_void, c"v@:@@@@?".as_ptr());
        class_addMethod(class, sel!(webView:runJavaScriptConfirmPanelWithMessage:initiatedByFrame:completionHandler:), confirm as *const c_void, c"v@:@@@@?".as_ptr());
        class_addMethod(class, sel!(webView:runJavaScriptTextInputPanelWithPrompt:defaultText:initiatedByFrame:completionHandler:), prompt as *const c_void, c"v@:@@@@@?".as_ptr());
        class_addMethod(class, sel!(webViewDidClose:), close as *const c_void, c"v@:@".as_ptr());
        let _: () = msg_send![view, setUIDelegate: delegate];
        let navigation: *mut AnyObject = msg_send![view, navigationDelegate];
        if !navigation.is_null() {
            DECIDE.get_or_init(|| {
                let nav_class = object_getClass(navigation.cast());
                class_replaceMethod(nav_class, sel!(webView:decidePolicyForNavigationAction:decisionHandler:), decide as *mut c_void, c"v@:@@@?".as_ptr()) as usize
            });
        }
    }

    thread_local! {
        /// See `super::main_frame`.
        pub static MAIN_FRAME: std::cell::Cell<bool> = const { std::cell::Cell::new(true) };
    }

    /// wry's own way to decide a navigation, which `decide` calls.
    static DECIDE: OnceLock<usize> = OnceLock::new();

    /// Notes whether the page itself goes (no target frame is a new window's) while wry decides.
    extern "C" fn decide(this: *mut AnyObject, selector: Sel, view: *mut AnyObject, action: *mut AnyObject, handler: *mut c_void) {
        let main = unsafe {
            let frame: *mut AnyObject = msg_send![action, targetFrame];
            frame.is_null() || msg_send![frame, isMainFrame]
        };
        match DECIDE.get().copied().filter(|original| *original != 0) {
            Some(original) => {
                let original: extern "C" fn(*mut AnyObject, Sel, *mut AnyObject, *mut AnyObject, *mut c_void) = unsafe { std::mem::transmute(original) };
                MAIN_FRAME.with(|each| each.set(main));
                original(this, selector, view, action, handler);
                MAIN_FRAME.with(|each| each.set(true));
            }
            // WKNavigationActionPolicyAllow
            None => unsafe { (*handler.cast::<Block<dyn Fn(isize)>>()).call((1,)) },
        }
    }

    static POINTER_LOCKED: Mutex<Option<HashSet<usize>>> = Mutex::new(None);

    pub fn is_pointer_locked(view: usize) -> bool {
        POINTER_LOCKED
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .as_ref()
            .is_some_and(|views| views.contains(&view))
    }

    pub fn clear_pointer_lock(view: usize) {
        if let Some(views) = POINTER_LOCKED.lock().unwrap_or_else(|poisoned| poisoned.into_inner()).as_mut() {
            views.remove(&view);
        }
    }

    /// As a browser: the page asked from a click or a key, which WebKit has checked; Escape gives the pointer back.
    extern "C" fn pointer_lock(_this: *mut AnyObject, _: Sel, view: *mut AnyObject, done: &Block<dyn Fn(Bool)>) {
        if !view.is_null() {
            POINTER_LOCKED
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner())
                .get_or_insert_with(HashSet::new)
                .insert(view as usize);
        }
        done.call((Bool::YES,));
    }

    /// WebKit ended pointer lock (Escape, `document.exitPointerLock()`, or focus loss).
    extern "C" fn pointer_lock_lost(_this: *mut AnyObject, _: Sel, view: *mut AnyObject) {
        if !view.is_null() {
            clear_pointer_lock(view as usize);
        }
    }

    /// The page asked to close its window: a popup's closes; any other page's request does nothing.
    extern "C" fn close(_this: *mut AnyObject, _: Sel, view: *mut AnyObject) {
        if view.is_null() {
            return;
        }
        clear_pointer_lock(view as usize);
        unsafe {
            if !objc_getAssociatedObject(view, (&raw const POPUP).cast()).is_null() {
                let window: *mut AnyObject = msg_send![view, window];
                if !window.is_null() {
                    let _: () = msg_send![window, close];
                }
            }
        }
    }

    /// Formats a `WKFrameInfo`'s security origin so native alert/confirm/prompt dialogs clearly identify which site asked.
    unsafe fn frame_origin(frame: *mut AnyObject) -> Option<String> {
        if frame.is_null() {
            return None;
        }
        let origin: *mut AnyObject = msg_send![frame, securityOrigin];
        if origin.is_null() {
            return None;
        }
        let host_obj: *mut AnyObject = msg_send![origin, host];
        let host_ptr: *const c_char = if host_obj.is_null() { std::ptr::null() } else { msg_send![host_obj, UTF8String] };
        if host_ptr.is_null() {
            return None;
        }
        let host = std::ffi::CStr::from_ptr(host_ptr).to_string_lossy();
        if host.is_empty() {
            return None;
        }
        let port: isize = msg_send![origin, port];
        Some(if port > 0 { format!("{host}:{port}") } else { host.into_owned() })
    }

    unsafe fn dialog_panel(frame: *mut AnyObject, message: *mut AnyObject) -> *mut AnyObject {
        match frame_origin(frame) {
            Some(origin) => {
                let heading = if crate::chinese() { format!("{origin} 提示") } else { format!("{origin} says") };
                let alert = panel(text(&heading));
                let _: () = msg_send![alert, setInformativeText: if message.is_null() { text("") } else { message }];
                alert
            }
            None => panel(message),
        }
    }

    extern "C" fn alert(_this: *mut AnyObject, _: Sel, _view: *mut AnyObject, message: *mut AnyObject, frame: *mut AnyObject, done: &Block<dyn Fn()>) {
        unsafe {
            let panel = dialog_panel(frame, message);
            let _: isize = msg_send![panel, runModal];
        }
        done.call(());
    }

    extern "C" fn confirm(_this: *mut AnyObject, _: Sel, _view: *mut AnyObject, message: *mut AnyObject, frame: *mut AnyObject, done: &Block<dyn Fn(Bool)>) {
        let ok = unsafe {
            let panel = dialog_panel(frame, message);
            let _: *mut AnyObject = msg_send![panel, addButtonWithTitle: text(say("OK", "好"))];
            let _: *mut AnyObject = msg_send![panel, addButtonWithTitle: text(say("Cancel", "取消"))];
            let answer: isize = msg_send![panel, runModal];
            answer == FIRST_BUTTON
        };
        done.call((Bool::new(ok),));
    }

    extern "C" fn prompt(
        _this: *mut AnyObject,
        _: Sel,
        _view: *mut AnyObject,
        message: *mut AnyObject,
        default_text: *mut AnyObject,
        frame: *mut AnyObject,
        done: &Block<dyn Fn(*mut AnyObject)>,
    ) {
        let answer = unsafe {
            let panel = dialog_panel(frame, message);
            let _: *mut AnyObject = msg_send![panel, addButtonWithTitle: text(say("OK", "好"))];
            let _: *mut AnyObject = msg_send![panel, addButtonWithTitle: text(say("Cancel", "取消"))];
            let empty = text("");
            let field: *mut AnyObject = msg_send![class!(NSTextField), textFieldWithString: if default_text.is_null() { empty } else { default_text }];
            let _: () = msg_send![field, setFrameSize: Size { width: 260.0, height: 24.0 }];
            let _: () = msg_send![panel, setAccessoryView: field];
            let window: *mut AnyObject = msg_send![panel, window];
            let _: () = msg_send![window, setInitialFirstResponder: field];
            let answer: isize = msg_send![panel, runModal];
            if answer == FIRST_BUTTON {
                msg_send![field, stringValue]
            } else {
                std::ptr::null_mut()
            }
        };
        done.call((answer,));
    }

    /// Shows a simple informational NSAlert with one OK button.
    pub fn alert_message(title: &str, message: &str) {
        unsafe {
            let panel = panel(text(title));
            let _: () = msg_send![panel, setInformativeText: text(message)];
            let _: *mut AnyObject = msg_send![panel, addButtonWithTitle: text(say("OK", "好"))];
            let _: isize = msg_send![panel, runModal];
        }
    }

    /// Shows a native NSAlert for repeated WebContent process termination with primary Reload and secondary Close buttons.
    pub fn confirm_recovery(title: &str, message: &str, reload_label: &str, close_label: &str) -> bool {
        unsafe {
            let panel = panel(text(title));
            let _: () = msg_send![panel, setInformativeText: text(message)];
            let _: *mut AnyObject = msg_send![panel, addButtonWithTitle: text(reload_label)];
            let _: *mut AnyObject = msg_send![panel, addButtonWithTitle: text(close_label)];
            let answer: isize = msg_send![panel, runModal];
            answer == FIRST_BUTTON
        }
    }

    /// An alert saying `message`, the page's words.
    unsafe fn panel(message: *mut AnyObject) -> *mut AnyObject {
        let panel: *mut AnyObject = msg_send![class!(NSAlert), new];
        let _: *mut AnyObject = msg_send![panel, autorelease];
        let _: () = msg_send![panel, setMessageText: if message.is_null() { text("") } else { message }];
        panel
    }

    unsafe fn text(words: &str) -> *mut AnyObject {
        let words = std::ffi::CString::new(words).unwrap_or_default();
        msg_send![class!(NSString), stringWithUTF8String: words.as_ptr()]
    }

    fn say(en: &'static str, cn: &'static str) -> &'static str {
        if crate::chinese() {
            cn
        } else {
            en
        }
    }
}

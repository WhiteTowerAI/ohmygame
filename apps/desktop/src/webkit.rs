//! What WebKit leaves to the app and wry's WKUIDelegate doesn't do: a page's pointer lock, which WebKit refuses unless
//! the delegate allows it (so a game can't capture the mouse to turn its camera), and `alert`, `confirm` and `prompt`,
//! which it drops without a delegate to show them (`confirm` answers false at once). Chrome does both itself, so
//! WebView2 on Windows and OhMyGame's Electron app need nothing. Every view gets them as it is made: the window's
//! page, the game's own view and a community game's window.

/// The plugin that gives each new view what it lacks.
pub fn plugin<R: tauri::Runtime>() -> tauri::plugin::TauriPlugin<R> {
    tauri::plugin::Builder::new("webkit")
        .on_webview_ready(|_webview| {
            #[cfg(target_os = "macos")]
            let _ = _webview.with_webview(|platform| unsafe { mac::adopt(platform.inner().cast()) });
        })
        .build()
}

#[cfg(target_os = "macos")]
mod mac {
    use std::ffi::{c_char, c_void};
    use std::sync::OnceLock;

    use block2::Block;
    use objc2::encode::{Encode, Encoding};
    use objc2::runtime::{AnyObject, Bool, Sel};
    use objc2::{class, msg_send, sel};

    extern "C" {
        fn object_getClass(object: *const c_void) -> *mut c_void;
        fn class_addMethod(class: *mut c_void, selector: Sel, implementation: *const c_void, types: *const c_char) -> Bool;
    }

    #[repr(C)]
    struct Size {
        width: f64,
        height: f64,
    }

    unsafe impl Encode for Size {
        const ENCODING: Encoding = Encoding::Struct("CGSize", &[f64::ENCODING, f64::ENCODING]);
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
        class_addMethod(class, sel!(webView:runJavaScriptAlertPanelWithMessage:initiatedByFrame:completionHandler:), alert as *const c_void, c"v@:@@@@?".as_ptr());
        class_addMethod(class, sel!(webView:runJavaScriptConfirmPanelWithMessage:initiatedByFrame:completionHandler:), confirm as *const c_void, c"v@:@@@@?".as_ptr());
        class_addMethod(class, sel!(webView:runJavaScriptTextInputPanelWithPrompt:defaultText:initiatedByFrame:completionHandler:), prompt as *const c_void, c"v@:@@@@@?".as_ptr());
        let _: () = msg_send![view, setUIDelegate: delegate];
    }

    /// As a browser: the page asked from a click or a key, which WebKit has checked; Escape gives the pointer back.
    extern "C" fn pointer_lock(_this: *mut AnyObject, _: Sel, _view: *mut AnyObject, done: &Block<dyn Fn(Bool)>) {
        done.call((Bool::YES,));
    }

    extern "C" fn alert(_this: *mut AnyObject, _: Sel, _view: *mut AnyObject, message: *mut AnyObject, _frame: *mut AnyObject, done: &Block<dyn Fn()>) {
        unsafe {
            let panel = panel(message);
            let _: isize = msg_send![panel, runModal];
        }
        done.call(());
    }

    extern "C" fn confirm(_this: *mut AnyObject, _: Sel, _view: *mut AnyObject, message: *mut AnyObject, _frame: *mut AnyObject, done: &Block<dyn Fn(Bool)>) {
        let ok = unsafe {
            let panel = panel(message);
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
        _frame: *mut AnyObject,
        done: &Block<dyn Fn(*mut AnyObject)>,
    ) {
        let answer = unsafe {
            let panel = panel(message);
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
        static CHINESE: OnceLock<bool> = OnceLock::new();
        if *CHINESE.get_or_init(crate::chinese) {
            cn
        } else {
            en
        }
    }
}

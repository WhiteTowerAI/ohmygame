//! Native macOS notifications through `UNUserNotificationCenter` (macOS 11+):
//! WKWebView exposes `window.Notification` on loopback origins, but has no public notification permission delegate,
//! so `Notification.requestPermission()` always resolves to `"denied"`. In a bundled `.app`, the shell bridges run
//! alerts directly to `UNUserNotificationCenter`, presents banners even while the app is foreground (so switching to
//! another project still alerts), and activates the window and navigates to the project's route when clicked.
//! Unbundled dev binaries (`target/debug/ohmygame-desktop`) have no app bundle proxy and would raise an Objective-C
//! exception on `[UNUserNotificationCenter currentNotificationCenter]`, so they report `"unsupported"` instead.

use std::ffi::{c_char, c_void, CStr};
use std::path::Path;
use std::process::Command;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Mutex, OnceLock};

use block2::{Block, RcBlock};
use objc2::rc::autoreleasepool;
use objc2::runtime::{AnyClass, AnyObject, Bool, ClassBuilder, Sel};
use objc2::{class, msg_send, sel};
use tauri::async_runtime::Sender;
use tauri::AppHandle;

#[link(name = "UserNotifications", kind = "framework")]
extern "C" {
    static UNNotificationDefaultActionIdentifier: *mut AnyObject;
}

/// UNAuthorizationOptionAlert: banners and Notification Center entries (sound stays controlled by the page's chime).
const AUTH_OPTION_ALERT: usize = 1 << 2;
/// UNNotificationPresentationOptionList (1 << 3) | UNNotificationPresentationOptionBanner (1 << 4) (macOS 11+).
const PRESENT_LIST_AND_BANNER: usize = (1 << 3) | (1 << 4);
/// NSUTF8StringEncoding.
const NS_UTF8_STRING_ENCODING: usize = 4;

static APP: OnceLock<AppHandle> = OnceLock::new();
/// Strong reference to the Objective-C delegate instance (`UNUserNotificationCenter.delegate` is weak).
static DELEGATE: OnceLock<usize> = OnceLock::new();
static BUNDLE_ID: OnceLock<Option<String>> = OnceLock::new();
static NEXT_ID: AtomicU64 = AtomicU64::new(1);

/// Returns the app's bundle identifier only when running from a `.app` bundle, where `UNUserNotificationCenter` is safe to use.
fn bundle_id() -> Option<&'static str> {
    BUNDLE_ID
        .get_or_init(|| {
            let exe = std::fs::canonicalize(std::env::current_exe().ok()?).ok()?;
            if !is_app_bundle_exe(&exe) {
                return None;
            }
            autoreleasepool(|_| unsafe {
                let bundle: *mut AnyObject = msg_send![class!(NSBundle), mainBundle];
                if bundle.is_null() {
                    return None;
                }
                let id: *mut AnyObject = msg_send![bundle, bundleIdentifier];
                ns_string_to_rust(id).filter(|value| !value.is_empty())
            })
        })
        .as_deref()
}

fn is_app_bundle_exe(exe: &Path) -> bool {
    let Some(macos) = exe.parent() else {
        return false;
    };
    if !macos.ends_with("Contents/MacOS") {
        return false;
    }
    let Some(app_dir) = macos.parent().and_then(Path::parent) else {
        return false;
    };
    app_dir.extension().is_some_and(|ext| ext == "app")
}

/// Installs the `UNUserNotificationCenterDelegate` once during desktop startup (no-op outside a `.app` bundle).
pub fn install(app: AppHandle) {
    let _ = APP.set(app);
    if bundle_id().is_none() {
        return;
    }
    DELEGATE.get_or_init(|| {
        autoreleasepool(|_| unsafe {
            let class = delegate_class();
            let delegate: *mut AnyObject = msg_send![class, new];
            if delegate.is_null() {
                return 0;
            }
            let center: *mut AnyObject = msg_send![class!(UNUserNotificationCenter), currentNotificationCenter];
            if !center.is_null() {
                let _: () = msg_send![center, setDelegate: delegate];
            }
            delegate as usize
        })
    });
}

fn delegate_class() -> &'static AnyClass {
    const NAME: &CStr = c"OmgNotificationDelegate";
    if let Some(existing) = AnyClass::get(NAME) {
        return existing;
    }
    let mut builder = ClassBuilder::new(NAME, class!(NSObject)).expect("register OmgNotificationDelegate");
    unsafe {
        builder.add_method(
            sel!(userNotificationCenter:willPresentNotification:withCompletionHandler:),
            will_present as unsafe extern "C-unwind" fn(_, _, _, _, _),
        );
        builder.add_method(
            sel!(userNotificationCenter:didReceiveNotificationResponse:withCompletionHandler:),
            did_receive as unsafe extern "C-unwind" fn(_, _, _, _, _),
        );
    }
    builder.register()
}

unsafe extern "C-unwind" fn will_present(_this: &AnyObject, _sel: Sel, _center: *mut AnyObject, _notification: *mut AnyObject, done: *const Block<dyn Fn(usize)>) {
    if !done.is_null() {
        (*done).call((PRESENT_LIST_AND_BANNER,));
    }
}

unsafe extern "C-unwind" fn did_receive(_this: &AnyObject, _sel: Sel, _center: *mut AnyObject, response: *mut AnyObject, done: *const Block<dyn Fn()>) {
    let clicked = autoreleasepool(|_| {
        if response.is_null() {
            return None;
        }
        let action: *mut AnyObject = msg_send![response, actionIdentifier];
        let is_default: Bool = if action.is_null() {
            Bool::NO
        } else {
            msg_send![action, isEqualToString: UNNotificationDefaultActionIdentifier]
        };
        if !is_default.as_bool() {
            return None;
        }
        Some(extract_route(response))
    });
    if let Some(route) = clicked {
        if let Some(app) = APP.get() {
            let handle = app.clone();
            let _ = app.run_on_main_thread(move || {
                activate_app();
                if let Some(route) = route {
                    crate::navigate_or_queue(&handle, &route);
                } else {
                    crate::show(&handle);
                }
            });
        }
    }
    if !done.is_null() {
        (*done).call(());
    }
}

unsafe fn extract_route(response: *mut AnyObject) -> Option<String> {
    let notification: *mut AnyObject = msg_send![response, notification];
    if notification.is_null() {
        return None;
    }
    let request: *mut AnyObject = msg_send![notification, request];
    if request.is_null() {
        return None;
    }
    let content: *mut AnyObject = msg_send![request, content];
    if content.is_null() {
        return None;
    }
    let info: *mut AnyObject = msg_send![content, userInfo];
    if info.is_null() {
        return None;
    }
    let key = ns_string("route");
    let value: *mut AnyObject = msg_send![info, objectForKey: key];
    ns_string_to_rust(value).filter(|route| crate::valid_app_route(route))
}

fn activate_app() {
    unsafe {
        let app: *mut AnyObject = msg_send![class!(NSApplication), sharedApplication];
        if !app.is_null() {
            let _: () = msg_send![app, activateIgnoringOtherApps: Bool::YES];
        }
    }
}

fn send_once<T>(slot: &Mutex<Option<Sender<T>>>, value: T) {
    if let Some(tx) = slot.lock().ok().and_then(|mut guard| guard.take()) {
        let _ = tx.try_send(value);
    }
}

fn map_status(status: isize) -> &'static str {
    match status {
        0 => "default",         // UNAuthorizationStatusNotDetermined
        1 => "denied",          // UNAuthorizationStatusDenied
        2..=4 => "granted",     // Authorized | Provisional | Ephemeral
        _ => "denied",
    }
}

/// Queries the current macOS notification authorization status (`granted`, `denied`, `default`, or `unsupported`).
pub async fn permission() -> String {
    if bundle_id().is_none() {
        return "unsupported".to_owned();
    }
    let (tx, mut rx) = tauri::async_runtime::channel::<&'static str>(1);
    autoreleasepool(|_| unsafe {
        let slot = Mutex::new(Some(tx));
        let done = RcBlock::new(move |settings: *mut AnyObject| {
            let status = if settings.is_null() {
                "denied"
            } else {
                let raw: isize = msg_send![settings, authorizationStatus];
                map_status(raw)
            };
            send_once(&slot, status);
        });
        let center: *mut AnyObject = msg_send![class!(UNUserNotificationCenter), currentNotificationCenter];
        if !center.is_null() {
            let _: () = msg_send![center, getNotificationSettingsWithCompletionHandler: &*done];
        }
    });
    rx.recv().await.unwrap_or("denied").to_owned()
}

/// Prompts macOS for notification authorization (if not yet decided) and returns the resulting status.
pub async fn request_permission() -> String {
    if bundle_id().is_none() {
        return "unsupported".to_owned();
    }
    let (tx, mut rx) = tauri::async_runtime::channel::<bool>(1);
    autoreleasepool(|_| unsafe {
        let slot = Mutex::new(Some(tx));
        let done = RcBlock::new(move |granted: Bool, _error: *mut AnyObject| {
            send_once(&slot, granted.as_bool());
        });
        let center: *mut AnyObject = msg_send![class!(UNUserNotificationCenter), currentNotificationCenter];
        if !center.is_null() {
            let _: () = msg_send![center, requestAuthorizationWithOptions: AUTH_OPTION_ALERT, completionHandler: &*done];
        }
    });
    if rx.recv().await == Some(true) {
        return "granted".to_owned();
    }
    permission().await
}

/// Delivers a native macOS notification; `tag` deduplicates notifications for the same chat, and `route` is opened on click.
pub async fn send(title: &str, body: &str, tag: Option<&str>, route: Option<&str>) -> Result<(), String> {
    if bundle_id().is_none() {
        return Err("macOS notifications require a bundled app.".to_owned());
    }
    let id = tag
        .filter(|value| !value.is_empty())
        .map(str::to_owned)
        .unwrap_or_else(|| format!("omg-{}", NEXT_ID.fetch_add(1, Ordering::Relaxed)));
    let (tx, mut rx) = tauri::async_runtime::channel::<Result<(), String>>(1);
    autoreleasepool(|_| unsafe {
        let slot = Mutex::new(Some(tx));
        let done = RcBlock::new(move |error: *mut AnyObject| {
            let result = if error.is_null() {
                Ok(())
            } else {
                let message = autoreleasepool(|_| {
                    let desc: *mut AnyObject = msg_send![error, localizedDescription];
                    ns_string_to_rust(desc)
                })
                .unwrap_or_else(|| "Could not deliver notification.".to_owned());
                Err(message)
            };
            send_once(&slot, result);
        });
        let center: *mut AnyObject = msg_send![class!(UNUserNotificationCenter), currentNotificationCenter];
        if center.is_null() {
            return;
        }
        let alloc: *mut AnyObject = msg_send![class!(UNMutableNotificationContent), alloc];
        let content: *mut AnyObject = msg_send![alloc, init];
        if content.is_null() {
            return;
        }
        let _: () = msg_send![content, setTitle: ns_string(title)];
        let _: () = msg_send![content, setBody: ns_string(body)];
        if let Some(route) = route.filter(|value| crate::valid_app_route(value)) {
            let key = ns_string("route");
            let value = ns_string(route);
            let info: *mut AnyObject = msg_send![class!(NSDictionary), dictionaryWithObject: value, forKey: key];
            if !info.is_null() {
                let _: () = msg_send![content, setUserInfo: info];
            }
        }
        let request: *mut AnyObject = msg_send![
            class!(UNNotificationRequest),
            requestWithIdentifier: ns_string(&id),
            content: content,
            trigger: std::ptr::null_mut::<AnyObject>()
        ];
        let _: () = msg_send![content, release];
        if !request.is_null() {
            let _: () = msg_send![center, addNotificationRequest: request, withCompletionHandler: &*done];
        }
    });
    rx.recv().await.unwrap_or_else(|| Err("Could not deliver notification.".to_owned()))
}

/// Opens macOS System Settings › Notifications (deep-linking to OhMyGame when bundled).
pub fn open_settings() -> Result<(), String> {
    let url = match bundle_id() {
        Some(id) => format!("x-apple.systempreferences:com.apple.preference.notifications?id={id}"),
        None => "x-apple.systempreferences:com.apple.preference.notifications".to_owned(),
    };
    Command::new("open").arg(url).spawn().map_err(|cause| cause.to_string())?;
    Ok(())
}

/// Creates an autoreleased `NSString` from arbitrary UTF-8 (must be called inside an `autoreleasepool`).
unsafe fn ns_string(text: &str) -> *mut AnyObject {
    let alloc: *mut AnyObject = msg_send![class!(NSString), alloc];
    let object: *mut AnyObject = msg_send![
        alloc,
        initWithBytes: text.as_ptr().cast::<c_void>(),
        length: text.len(),
        encoding: NS_UTF8_STRING_ENCODING
    ];
    msg_send![object, autorelease]
}

unsafe fn ns_string_to_rust(object: *mut AnyObject) -> Option<String> {
    if object.is_null() {
        return None;
    }
    let utf8: *const c_char = msg_send![object, UTF8String];
    if utf8.is_null() {
        return None;
    }
    Some(CStr::from_ptr(utf8).to_string_lossy().into_owned())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn recognizes_app_bundle_executable() {
        assert!(is_app_bundle_exe(Path::new("/Applications/OhMyGame.app/Contents/MacOS/ohmygame-desktop")));
        assert!(is_app_bundle_exe(Path::new("/Volumes/Work/OhMyGame.app/Contents/MacOS/ohmygame-desktop")));
        assert!(!is_app_bundle_exe(Path::new("/Users/dev/ohmygame/apps/desktop/target/debug/ohmygame-desktop")));
        assert!(!is_app_bundle_exe(Path::new("/tmp/OhMyGame/Contents/MacOS/ohmygame-desktop")));
    }

    #[test]
    fn maps_authorization_status() {
        assert_eq!(map_status(0), "default");
        assert_eq!(map_status(1), "denied");
        assert_eq!(map_status(2), "granted");
        assert_eq!(map_status(3), "granted");
        assert_eq!(map_status(4), "granted");
        assert_eq!(map_status(99), "denied");
    }

    #[test]
    fn validates_internal_routes_only() {
        assert!(crate::valid_app_route("/p/meteor-run"));
        assert!(crate::valid_app_route("/settings"));
        assert!(!crate::valid_app_route(""));
        assert!(!crate::valid_app_route("https://example.com"));
        assert!(!crate::valid_app_route("//evil.example/p/x"));
    }

    #[test]
    fn unbundled_binary_reports_unsupported_without_crashing() {
        assert_eq!(bundle_id(), None);
        assert_eq!(tauri::async_runtime::block_on(permission()), "unsupported");
        assert_eq!(tauri::async_runtime::block_on(request_permission()), "unsupported");
        assert!(tauri::async_runtime::block_on(send("Title", "Body", Some("chat-1"), Some("/p/demo"))).is_err());
    }
}

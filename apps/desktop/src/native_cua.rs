//! Built-in native OS window helper (`ohmygame-desktop --cua-helper`) for live AI playtesting of native
//! game windows (Godot, Unity, TapTap Maker, standalone builds).
//!
//! Speaks newline-delimited JSON on stdio so the engine can list windows, check OS permissions, capture
//! frames, measure `input_gap` (human activity detection), and dispatch mouse/keyboard/relative-mouse input
//! with zero extra crates or external Swift/.NET toolchains.

use serde_json::{json, Value};
use std::io::{self, BufRead, Write};

/// Logical screen rectangle for off-edge parking and restoring native OS game windows.
#[cfg(target_os = "macos")]
#[derive(Debug, Clone, Copy, PartialEq)]
struct WindowRect {
    x: f64,
    y: f64,
    width: f64,
    height: f64,
}

/// Runs the blocking JSON-lines stdio RPC loop when invoked with `--cua-helper`.
pub fn run_stdio_helper() {
    let stdin = io::stdin();
    let stdout = io::stdout();
    let mut out = io::BufWriter::new(stdout.lock());

    for line in stdin.lock().lines() {
        let Ok(raw) = line else { break };
        let trimmed = raw.trim();
        if trimmed.is_empty() {
            continue;
        }
        let reply = handle_request_line(trimmed);
        if writeln!(out, "{reply}").is_err() || out.flush().is_err() {
            break;
        }
    }
    platform::cleanup_offscreen();
}

fn handle_request_line(line: &str) -> String {
    let parsed: Value = match serde_json::from_str(line) {
        Ok(v) => v,
        Err(cause) => return json!({ "ok": false, "error": format!("Invalid JSON: {cause}") }).to_string(),
    };
    let id = parsed.get("id").cloned().unwrap_or(Value::Null);
    let cmd = parsed.get("cmd").and_then(Value::as_str).unwrap_or("");
    let result = match cmd {
        "permissions" => Ok(platform::permissions()),
        "list_windows" => platform::list_windows().map(|windows| json!({ "windows": windows })),
        "window_info" => {
            let wid = parsed.get("windowId").and_then(Value::as_str).unwrap_or("");
            platform::window_info(wid).map(|window| json!({ "window": window }))
        }
        "capture" => {
            let wid = parsed.get("windowId").and_then(Value::as_str).unwrap_or("");
            let quality = parsed.get("quality").and_then(Value::as_u64).unwrap_or(75).clamp(20, 95) as u8;
            let max_long_edge = parsed.get("maxLongEdge").and_then(Value::as_u64).map(|v| v.clamp(320, 3840) as usize);
            let max_bytes = parsed.get("maxBytes").and_then(Value::as_u64).map(|v| v.clamp(16_000, 4_000_000) as usize);
            let since_seq = parsed.get("sinceSeq").and_then(Value::as_u64);
            platform::capture_window(wid, quality, max_long_edge, max_bytes, since_seq)
        }
        "input_gap" => {
            let scope = parsed.get("scope").and_then(Value::as_str).unwrap_or("all");
            Ok(json!({ "idleMs": platform::input_idle_ms(scope) }))
        }
        "act" => {
            let wid = parsed.get("windowId").and_then(Value::as_str).unwrap_or("");
            let op = parsed.get("op").unwrap_or(&Value::Null);
            platform::perform_act(wid, op)
        }
        "stage_offscreen" => {
            let wid = parsed.get("windowId").and_then(Value::as_str).unwrap_or("");
            platform::stage_offscreen(wid)
        }
        "unstage_offscreen" => {
            let wid = parsed.get("windowId").and_then(Value::as_str).unwrap_or("");
            platform::unstage_offscreen(wid)
        }
        "watch_and_stage" => {
            let pattern = parsed.get("appPattern").and_then(Value::as_str).unwrap_or("");
            let timeout_ms = parsed.get("timeoutMs").and_then(Value::as_u64).unwrap_or(15_000).clamp(500, 30_000);
            platform::watch_and_stage(pattern, timeout_ms)
        }
        other => Err(format!("Unknown native helper command: {other}")),
    };
    match result {
        Ok(data) => json!({ "id": id, "ok": true, "data": data }).to_string(),
        Err(error) => json!({ "id": id, "ok": false, "error": error }).to_string(),
    }
}

/// Dependency-free standard base64 encoder for JPEG frame payloads.
#[cfg_attr(not(any(target_os = "macos", test)), allow(dead_code))]
fn encode_base64(bytes: &[u8]) -> String {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(bytes.len().div_ceil(3) * 4);
    for chunk in bytes.chunks(3) {
        let b0 = u32::from(chunk[0]);
        let b1 = if chunk.len() > 1 { u32::from(chunk[1]) } else { 0 };
        let b2 = if chunk.len() > 2 { u32::from(chunk[2]) } else { 0 };
        let triple = (b0 << 16) | (b1 << 8) | b2;
        out.push(TABLE[((triple >> 18) & 0x3f) as usize] as char);
        out.push(TABLE[((triple >> 12) & 0x3f) as usize] as char);
        if chunk.len() > 1 {
            out.push(TABLE[((triple >> 6) & 0x3f) as usize] as char);
        } else {
            out.push('=');
        }
        if chunk.len() > 2 {
            out.push(TABLE[(triple & 0x3f) as usize] as char);
        } else {
            out.push('=');
        }
    }
    out
}

/// Parses a prefixed window ID like `"mac:1234"` into its integer handle.
#[cfg_attr(not(any(target_os = "macos", test)), allow(dead_code))]
fn parse_window_id(raw: &str, prefix: &str) -> Option<u64> {
    let trimmed = raw.trim();
    let rest = trimmed.strip_prefix(prefix).unwrap_or(trimmed);
    rest.parse::<u64>().ok()
}

/// Maps web/Playwright key names to macOS virtual key codes (`CGKeyCode`).
#[cfg(any(target_os = "macos", test))]
fn macos_keycode(key: &str) -> Option<u16> {
    let normalized = key.trim();
    match normalized {
        "a" | "A" | "KeyA" => Some(0x00),
        "s" | "S" | "KeyS" => Some(0x01),
        "d" | "D" | "KeyD" => Some(0x02),
        "f" | "F" | "KeyF" => Some(0x03),
        "h" | "H" | "KeyH" => Some(0x04),
        "g" | "G" | "KeyG" => Some(0x05),
        "z" | "Z" | "KeyZ" => Some(0x06),
        "x" | "X" | "KeyX" => Some(0x07),
        "c" | "C" | "KeyC" => Some(0x08),
        "v" | "V" | "KeyV" => Some(0x09),
        "b" | "B" | "KeyB" => Some(0x0B),
        "q" | "Q" | "KeyQ" => Some(0x0C),
        "w" | "W" | "KeyW" => Some(0x0D),
        "e" | "E" | "KeyE" => Some(0x0E),
        "r" | "R" | "KeyR" => Some(0x0F),
        "y" | "Y" | "KeyY" => Some(0x10),
        "t" | "T" | "KeyT" => Some(0x11),
        "1" | "Digit1" => Some(0x12),
        "2" | "Digit2" => Some(0x13),
        "3" | "Digit3" => Some(0x14),
        "4" | "Digit4" => Some(0x15),
        "6" | "Digit6" => Some(0x16),
        "5" | "Digit5" => Some(0x17),
        "=" | "Equal" => Some(0x18),
        "9" | "Digit9" => Some(0x19),
        "7" | "Digit7" => Some(0x1A),
        "-" | "Minus" => Some(0x1B),
        "8" | "Digit8" => Some(0x1C),
        "0" | "Digit0" => Some(0x1D),
        "]" | "BracketRight" => Some(0x1E),
        "o" | "O" | "KeyO" => Some(0x1F),
        "u" | "U" | "KeyU" => Some(0x20),
        "[" | "BracketLeft" => Some(0x21),
        "i" | "I" | "KeyI" => Some(0x22),
        "p" | "P" | "KeyP" => Some(0x23),
        "Enter" | "Return" => Some(0x24),
        "l" | "L" | "KeyL" => Some(0x25),
        "j" | "J" | "KeyJ" => Some(0x26),
        "'" | "Quote" => Some(0x27),
        "k" | "K" | "KeyK" => Some(0x28),
        ";" | "Semicolon" => Some(0x29),
        "\\" | "Backslash" => Some(0x2A),
        "," | "Comma" => Some(0x2B),
        "/" | "Slash" => Some(0x2C),
        "n" | "N" | "KeyN" => Some(0x2D),
        "m" | "M" | "KeyM" => Some(0x2E),
        "." | "Period" => Some(0x2F),
        "Tab" => Some(0x30),
        " " | "Space" => Some(0x31),
        "`" | "Backquote" => Some(0x32),
        "Backspace" => Some(0x33),
        "Escape" | "Esc" => Some(0x35),
        "Meta" | "Command" | "Super" | "MetaLeft" | "MetaRight" => Some(0x37),
        "Shift" | "ShiftLeft" => Some(0x38),
        "ShiftRight" => Some(0x3C),
        "Alt" | "Option" | "AltLeft" => Some(0x3A),
        "AltRight" => Some(0x3D),
        "Control" | "Ctrl" | "ControlLeft" => Some(0x3B),
        "ControlRight" => Some(0x3E),
        "NumpadEnter" => Some(0x4C),
        "F1" => Some(0x7A),
        "F2" => Some(0x78),
        "F3" => Some(0x63),
        "F4" => Some(0x76),
        "F5" => Some(0x60),
        "F6" => Some(0x61),
        "F7" => Some(0x62),
        "F8" => Some(0x64),
        "F9" => Some(0x65),
        "F10" => Some(0x6D),
        "F11" => Some(0x67),
        "F12" => Some(0x6F),
        "Delete" => Some(0x75),
        "Home" => Some(0x73),
        "End" => Some(0x77),
        "PageUp" => Some(0x74),
        "PageDown" => Some(0x79),
        "ArrowLeft" | "Left" => Some(0x7B),
        "ArrowRight" | "Right" => Some(0x7C),
        "ArrowDown" | "Down" => Some(0x7D),
        "ArrowUp" | "Up" => Some(0x7E),
        _ => None,
    }
}

#[cfg(target_os = "macos")]
mod platform {
    use super::{encode_base64, macos_keycode, parse_window_id, WindowRect};
    use block2::RcBlock;
    use objc2::rc::autoreleasepool;
    use objc2::runtime::{AnyClass, AnyObject, Bool, ClassBuilder, Sel};
    use objc2::{class, msg_send, sel, Encode, Encoding};
    use serde_json::{json, Value};
    use std::collections::HashMap;
    use std::ffi::{c_char, c_void, CStr};
    use std::ptr;
    use std::sync::atomic::{AtomicU32, AtomicU64, Ordering};
    use std::sync::{mpsc, Arc, Mutex};
    use std::time::{Duration, Instant};

    type CFTypeRef = *const c_void;
    type CFArrayRef = *const c_void;
    type CFDictionaryRef = *const c_void;
    type CFStringRef = *const c_void;
    type CFNumberRef = *const c_void;
    type CFDataRef = *const c_void;
    type CFMutableDataRef = *mut c_void;
    type CGImageRef = *const c_void;
    type CGImageDestinationRef = *mut c_void;
    type CGEventRef = *mut c_void;
    type CGEventSourceRef = *const c_void;

    #[repr(C)]
    #[derive(Clone, Copy, Default)]
    struct CGPoint {
        x: f64,
        y: f64,
    }

    #[repr(C)]
    #[derive(Clone, Copy, Default)]
    struct CGSize {
        width: f64,
        height: f64,
    }

    #[repr(C)]
    #[derive(Clone, Copy, Default)]
    struct CGRect {
        origin: CGPoint,
        size: CGSize,
    }

    #[repr(C)]
    #[derive(Clone, Copy)]
    struct CMTime {
        value: i64,
        timescale: i32,
        flags: u32,
        epoch: i64,
    }

    // SAFETY: `CMTime` matches CoreMedia's `{ int64_t value; int32_t timescale; uint32_t flags; int64_t epoch; }`.
    unsafe impl Encode for CMTime {
        const ENCODING: Encoding = Encoding::Struct("CMTime", &[i64::ENCODING, i32::ENCODING, u32::ENCODING, i64::ENCODING]);
    }

    const K_CF_STRING_ENCODING_UTF8: u32 = 0x0800_0100;
    const K_CF_NUMBER_SINT64_TYPE: i64 = 4;
    const K_CF_NUMBER_FLOAT64_TYPE: i64 = 6;
    const K_CG_WINDOW_LIST_OPTION_ON_SCREEN_ONLY: u32 = 1 << 0;
    const K_CG_WINDOW_LIST_OPTION_INCLUDING_WINDOW: u32 = 1 << 3;
    const K_CG_WINDOW_LIST_EXCLUDE_DESKTOP_ELEMENTS: u32 = 1 << 4;
    const K_CG_WINDOW_IMAGE_BOUNDS_IGNORE_FRAMING: u32 = 1 << 0;
    const K_CG_WINDOW_IMAGE_NOMINAL_RESOLUTION: u32 = 1 << 4;
    // CombinedSessionState (0) matches dsh's `CGEventSource.agentInput()` for PID-routed events.
    const K_CG_EVENT_SOURCE_COMBINED_SESSION: i32 = 0;
    // HIDSystemState (1) measures ONLY physical hardware input, ignoring synthetic events.
    const K_CG_EVENT_SOURCE_HID_SYSTEM: u32 = 1;
    const K_CG_ANY_INPUT_EVENT_TYPE: u32 = u32::MAX;
    const K_CG_EVENT_KEY_DOWN: u32 = 10;
    const K_CG_EVENT_KEY_UP: u32 = 11;
    const K_CG_EVENT_FLAGS_CHANGED: u32 = 12;
    const CLOCK_UPTIME_RAW: i32 = 8;
    const RTLD_LAZY: i32 = 0x1;
    const RTLD_LOCAL: i32 = 0x4;
    const RTLD_DEFAULT: *mut c_void = -2isize as *mut c_void;

    // CGEventType values
    const K_CG_EVENT_LEFT_MOUSE_DOWN: u32 = 1;
    const K_CG_EVENT_LEFT_MOUSE_UP: u32 = 2;
    const K_CG_EVENT_RIGHT_MOUSE_DOWN: u32 = 3;
    const K_CG_EVENT_RIGHT_MOUSE_UP: u32 = 4;
    const K_CG_EVENT_MOUSE_MOVED: u32 = 5;
    const K_CG_EVENT_LEFT_MOUSE_DRAGGED: u32 = 6;
    const K_CG_EVENT_OTHER_MOUSE_DOWN: u32 = 25;
    const K_CG_EVENT_OTHER_MOUSE_UP: u32 = 26;

    // CGMouseButton values
    const K_CG_MOUSE_BUTTON_LEFT: u32 = 0;
    const K_CG_MOUSE_BUTTON_RIGHT: u32 = 1;
    const K_CG_MOUSE_BUTTON_CENTER: u32 = 2;

    // CGEventField values (matching dsh PIDEventPoster / WindowPointerInput)
    const K_CG_MOUSE_EVENT_NUMBER: u32 = 0;
    const K_CG_MOUSE_EVENT_CLICK_STATE: u32 = 1;
    const K_CG_MOUSE_EVENT_DELTA_X: u32 = 4;
    const K_CG_MOUSE_EVENT_DELTA_Y: u32 = 5;
    const K_CG_EVENT_TARGET_UNIX_PROCESS_ID: u32 = 41;
    const SL_FIELD_CLICK_STATE: u32 = 1;
    const SL_FIELD_BUTTON_NUMBER: u32 = 3;
    const SL_FIELD_SUBTYPE: u32 = 7;
    const SL_FIELD_TARGET_PID: u32 = 40;
    const SL_FIELD_WINDOW_UNDER_POINTER: u32 = 51;
    const SL_FIELD_WINDOW_UNDER_POINTER_CAN_HANDLE: u32 = 91;
    const SL_FIELD_WINDOW_ID_EXTRA: u32 = 92;

    // CGEventFlags modifier masks
    const K_CG_EVENT_FLAG_MASK_SHIFT: u64 = 0x0002_0000;
    const K_CG_EVENT_FLAG_MASK_CONTROL: u64 = 0x0004_0000;
    const K_CG_EVENT_FLAG_MASK_ALTERNATE: u64 = 0x0008_0000;
    const K_CG_EVENT_FLAG_MASK_COMMAND: u64 = 0x0010_0000;

    #[link(name = "System")]
    extern "C" {
        fn dispatch_queue_create(label: *const c_char, attr: *const c_void) -> *mut c_void;
        fn dispatch_release(object: *mut c_void);
        fn clock_gettime_nsec_np(clock_id: i32) -> u64;
        fn dlopen(path: *const c_char, mode: i32) -> *mut c_void;
        fn dlsym(handle: *mut c_void, symbol: *const c_char) -> *mut c_void;
    }

    #[link(name = "CoreFoundation", kind = "framework")]
    extern "C" {
        static kCFBooleanTrue: CFTypeRef;
        static kCFBooleanFalse: CFTypeRef;
        static kCFTypeDictionaryKeyCallBacks: c_void;
        static kCFTypeDictionaryValueCallBacks: c_void;
        fn CFRetain(cf: CFTypeRef) -> CFTypeRef;
        fn CFRelease(cf: CFTypeRef);
        fn CFArrayGetCount(array: CFArrayRef) -> isize;
        fn CFArrayGetValueAtIndex(array: CFArrayRef, idx: isize) -> *const c_void;
        fn CFDictionaryGetValue(dict: CFDictionaryRef, key: *const c_void) -> *const c_void;
        fn CFDictionaryCreate(
            allocator: *const c_void,
            keys: *const *const c_void,
            values: *const *const c_void,
            num_values: isize,
            key_callbacks: *const c_void,
            value_callbacks: *const c_void,
        ) -> CFDictionaryRef;
        fn CFStringCreateWithCString(allocator: *const c_void, c_str: *const c_char, encoding: u32) -> CFStringRef;
        fn CFStringGetCString(the_string: CFStringRef, buffer: *mut c_char, buffer_size: isize, encoding: u32) -> bool;
        fn CFNumberGetValue(number: CFNumberRef, the_type: i64, value_ptr: *mut c_void) -> bool;
        fn CFNumberCreate(allocator: *const c_void, the_type: i64, value_ptr: *const c_void) -> CFNumberRef;
        fn CFDataCreateMutable(allocator: *const c_void, capacity: isize) -> CFMutableDataRef;
        fn CFDataGetLength(data: CFDataRef) -> isize;
        fn CFDataGetBytePtr(data: CFDataRef) -> *const u8;
    }

    #[link(name = "CoreGraphics", kind = "framework")]
    extern "C" {
        static CGRectNull: CGRect;
        fn CGMainDisplayID() -> u32;
        fn CGGetOnlineDisplayList(max_displays: u32, online_displays: *mut u32, display_count: *mut u32) -> i32;
        fn CGDisplayBounds(display: u32) -> CGRect;
        fn CGPreflightScreenCaptureAccess() -> bool;
        fn CGWindowListCopyWindowInfo(option: u32, relative_to: u32) -> CFArrayRef;
        fn CGRectMakeWithDictionaryRepresentation(dict: CFDictionaryRef, rect: *mut CGRect) -> bool;
        fn CGWindowListCreateImage(screen_bounds: CGRect, list_option: u32, window_id: u32, image_option: u32) -> CGImageRef;
        fn CGImageGetWidth(image: CGImageRef) -> usize;
        fn CGImageGetHeight(image: CGImageRef) -> usize;
        fn CGColorSpaceCreateDeviceRGB() -> CFTypeRef;
        fn CGDataProviderCreateWithData(
            info: *mut c_void,
            data: *const c_void,
            size: usize,
            release_data: *const c_void,
        ) -> CFTypeRef;
        fn CGImageCreate(
            width: usize,
            height: usize,
            bits_per_component: usize,
            bits_per_pixel: usize,
            bytes_per_row: usize,
            space: CFTypeRef,
            bitmap_info: u32,
            provider: CFTypeRef,
            decode: *const f64,
            should_interpolate: bool,
            intent: i32,
        ) -> CGImageRef;
        fn CGEventSourceCreate(state_id: i32) -> CGEventSourceRef;
        fn CGEventSourceSecondsSinceLastEventType(source_state_id: u32, event_type: u32) -> f64;
        fn CGEventCreateMouseEvent(
            source: CGEventSourceRef,
            mouse_type: u32,
            mouse_cursor_position: CGPoint,
            mouse_button: u32,
        ) -> CGEventRef;
        fn CGEventCreateKeyboardEvent(source: CGEventSourceRef, virtual_key: u16, key_down: bool) -> CGEventRef;
        fn CGEventCreateScrollWheelEvent(source: CGEventSourceRef, units: u32, wheel_count: u32, wheel1: i32) -> CGEventRef;
        fn CGEventSetLocation(event: CGEventRef, location: CGPoint);
        fn CGEventSetTimestamp(event: CGEventRef, timestamp: u64);
        fn CGEventSetFlags(event: CGEventRef, flags: u64);
        fn CGEventSetIntegerValueField(event: CGEventRef, field: u32, value: i64);
        fn CGEventKeyboardSetUnicodeString(event: CGEventRef, string_length: usize, unicode_string: *const u16);
        fn CGEventPostToPid(pid: i32, event: CGEventRef);
    }

    type AXUIElementRef = *const c_void;
    const K_AX_VALUE_CG_POINT_TYPE: u32 = 1;
    const K_AX_VALUE_CG_SIZE_TYPE: u32 = 2;

    #[link(name = "ApplicationServices", kind = "framework")]
    extern "C" {
        fn AXIsProcessTrusted() -> bool;
        fn AXUIElementCreateApplication(pid: i32) -> AXUIElementRef;
        fn AXUIElementSetAttributeValue(element: AXUIElementRef, attribute: CFStringRef, value: CFTypeRef) -> i32;
        fn AXUIElementCopyAttributeValue(element: AXUIElementRef, attribute: CFStringRef, value: *mut CFTypeRef) -> i32;
        fn AXUIElementPerformAction(element: AXUIElementRef, action: CFStringRef) -> i32;
        fn AXValueCreate(the_type: u32, value_ptr: *const c_void) -> CFTypeRef;
    }

    #[link(name = "CoreMedia", kind = "framework")]
    extern "C" {
        fn CMSampleBufferGetImageBuffer(sbuf: *const c_void) -> *mut c_void;
    }

    #[link(name = "CoreVideo", kind = "framework")]
    extern "C" {
        fn CVPixelBufferLockBaseAddress(pixel_buffer: *mut c_void, lock_flags: u64) -> i32;
        fn CVPixelBufferUnlockBaseAddress(pixel_buffer: *mut c_void, lock_flags: u64) -> i32;
        fn CVPixelBufferGetWidth(pixel_buffer: *mut c_void) -> usize;
        fn CVPixelBufferGetHeight(pixel_buffer: *mut c_void) -> usize;
        fn CVPixelBufferGetBytesPerRow(pixel_buffer: *mut c_void) -> usize;
        fn CVPixelBufferGetBaseAddress(pixel_buffer: *mut c_void) -> *const u8;
    }

    #[link(name = "ImageIO", kind = "framework")]
    extern "C" {
        static kCGImageDestinationLossyCompressionQuality: CFStringRef;
        static kCGImageDestinationImageMaxPixelSize: CFStringRef;
        fn CGImageDestinationCreateWithData(
            data: CFMutableDataRef,
            type_id: CFStringRef,
            count: usize,
            options: CFDictionaryRef,
        ) -> CGImageDestinationRef;
        fn CGImageDestinationAddImage(dest: CGImageDestinationRef, image: CGImageRef, properties: CFDictionaryRef);
        fn CGImageDestinationFinalize(dest: CGImageDestinationRef) -> bool;
    }

    struct CfOwned(CFTypeRef);
    impl Drop for CfOwned {
        fn drop(&mut self) {
            if !self.0.is_null() {
                // SAFETY: `self.0` is an owned CoreFoundation object created or retained by the caller.
                unsafe { CFRelease(self.0) };
            }
        }
    }

    fn cf_str(text: &str) -> CfOwned {
        let mut bytes = text.as_bytes().to_vec();
        bytes.push(0);
        // SAFETY: `bytes` is NUL-terminated UTF-8.
        CfOwned(unsafe { CFStringCreateWithCString(ptr::null(), bytes.as_ptr().cast(), K_CF_STRING_ENCODING_UTF8) })
    }

    fn dict_string(dict: CFDictionaryRef, key: &str) -> Option<String> {
        let k = cf_str(key);
        // SAFETY: `dict` and `k.0` are valid CF objects.
        let val = unsafe { CFDictionaryGetValue(dict, k.0) };
        if val.is_null() {
            return None;
        }
        let mut buf = [0u8; 512];
        // SAFETY: `val` is expected to be a CFStringRef from CGWindowListCopyWindowInfo.
        let ok = unsafe { CFStringGetCString(val, buf.as_mut_ptr().cast(), buf.len() as isize, K_CF_STRING_ENCODING_UTF8) };
        if !ok {
            return None;
        }
        let cstr = CStr::from_bytes_until_nul(&buf).ok()?;
        Some(cstr.to_string_lossy().into_owned())
    }

    fn dict_i64(dict: CFDictionaryRef, key: &str) -> Option<i64> {
        let k = cf_str(key);
        // SAFETY: `dict` and `k.0` are valid CF objects.
        let val = unsafe { CFDictionaryGetValue(dict, k.0) };
        if val.is_null() {
            return None;
        }
        let mut out = 0i64;
        // SAFETY: `val` is a CFNumberRef from CGWindowListCopyWindowInfo.
        let ok = unsafe { CFNumberGetValue(val, K_CF_NUMBER_SINT64_TYPE, (&mut out as *mut i64).cast()) };
        ok.then_some(out)
    }

    fn dict_f64(dict: CFDictionaryRef, key: &str) -> Option<f64> {
        let k = cf_str(key);
        // SAFETY: `dict` and `k.0` are valid CF objects.
        let val = unsafe { CFDictionaryGetValue(dict, k.0) };
        if val.is_null() {
            return None;
        }
        let mut out = 0f64;
        // SAFETY: `val` is a CFNumberRef from CGWindowListCopyWindowInfo.
        let ok = unsafe { CFNumberGetValue(val, K_CF_NUMBER_FLOAT64_TYPE, (&mut out as *mut f64).cast()) };
        ok.then_some(out)
    }

    fn dict_bounds(dict: CFDictionaryRef) -> Option<CGRect> {
        let k = cf_str("kCGWindowBounds");
        // SAFETY: `dict` and `k.0` are valid CF objects.
        let val = unsafe { CFDictionaryGetValue(dict, k.0) };
        if val.is_null() {
            return None;
        }
        let mut rect = CGRect::default();
        // SAFETY: `val` is the bounds CFDictionaryRef from CGWindowListCopyWindowInfo.
        let ok = unsafe { CGRectMakeWithDictionaryRepresentation(val, &mut rect) };
        ok.then_some(rect)
    }

    fn nsstring_to_rust(obj: *mut AnyObject) -> Option<String> {
        if obj.is_null() {
            return None;
        }
        // SAFETY: `obj` is a non-null NSString instance inside an autoreleasepool.
        let utf8: *const c_char = unsafe { msg_send![obj, UTF8String] };
        if utf8.is_null() {
            return None;
        }
        // SAFETY: `UTF8String` returns a valid NUL-terminated UTF-8 C string.
        Some(unsafe { CStr::from_ptr(utf8) }.to_string_lossy().into_owned())
    }

    fn running_app_identity(pid: i32) -> (Option<String>, Option<String>) {
        autoreleasepool(|_| {
            let cls: &AnyClass = class!(NSRunningApplication);
            // SAFETY: Cocoa class method returning an autoreleased NSRunningApplication or nil.
            let app: *mut AnyObject = unsafe { msg_send![cls, runningApplicationWithProcessIdentifier: pid] };
            if app.is_null() {
                return (None, None);
            }
            // SAFETY: `app` is a valid NSRunningApplication.
            let bundle_obj: *mut AnyObject = unsafe { msg_send![app, bundleIdentifier] };
            let exe_url: *mut AnyObject = unsafe { msg_send![app, executableURL] };
            let exe_path = if !exe_url.is_null() {
                // SAFETY: `exe_url` is a valid NSURL.
                let path_obj: *mut AnyObject = unsafe { msg_send![exe_url, path] };
                nsstring_to_rust(path_obj)
            } else {
                None
            };
            (nsstring_to_rust(bundle_obj), exe_path)
        })
    }

    /// Reads WindowServer's real-time foreground PID via SkyLight `_SLPSGetFrontProcess` + `GetProcessPID`
    /// (aligned with dsh's `WindowSpaces.frontPID()`), avoiding `NSWorkspace`'s stale cache in headless helpers.
    fn frontmost_pid() -> i32 {
        if let Some(pid) = pid_poster().front_pid() {
            return pid;
        }
        autoreleasepool(|_| {
            let ws_cls: &AnyClass = class!(NSWorkspace);
            // SAFETY: Cocoa class method returning the shared NSWorkspace singleton.
            let ws: *mut AnyObject = unsafe { msg_send![ws_cls, sharedWorkspace] };
            if ws.is_null() {
                return -1;
            }
            // SAFETY: `ws` is a valid NSWorkspace instance.
            let app: *mut AnyObject = unsafe { msg_send![ws, frontmostApplication] };
            if app.is_null() {
                return -1;
            }
            // SAFETY: `app` is a valid NSRunningApplication instance.
            unsafe { msg_send![app, processIdentifier] }
        })
    }

    /// Resolves the matching `AXUIElementRef` window for `(pid, title)` (falling back to the first window)
    /// and invokes `f` while the owning `AXWindows` array stays alive.
    fn with_ax_window<R>(pid: i32, title: &str, f: impl FnOnce(AXUIElementRef) -> R) -> Option<R> {
        let ax_app = CfOwned(unsafe { AXUIElementCreateApplication(pid) });
        if ax_app.0.is_null() {
            return None;
        }
        let wins_key = cf_str("AXWindows");
        let mut wins_raw: CFTypeRef = ptr::null();
        if unsafe { AXUIElementCopyAttributeValue(ax_app.0, wins_key.0, &mut wins_raw) } != 0 || wins_raw.is_null() {
            return None;
        }
        let wins = CfOwned(wins_raw);
        let count = unsafe { CFArrayGetCount(wins.0) };
        if count <= 0 {
            return None;
        }
        let title_key = cf_str("AXTitle");
        let mut matched: Option<AXUIElementRef> = None;
        for idx in 0..count {
            let ax_win = unsafe { CFArrayGetValueAtIndex(wins.0, idx) };
            if ax_win.is_null() {
                continue;
            }
            if title.is_empty() || count == 1 {
                matched = Some(ax_win);
                break;
            }
            let mut t_raw: CFTypeRef = ptr::null();
            if unsafe { AXUIElementCopyAttributeValue(ax_win, title_key.0, &mut t_raw) } == 0 && !t_raw.is_null() {
                let t_owned = CfOwned(t_raw);
                let mut buf = [0u8; 512];
                if unsafe { CFStringGetCString(t_owned.0, buf.as_mut_ptr().cast(), buf.len() as isize, K_CF_STRING_ENCODING_UTF8) } {
                    if let Ok(cstr) = CStr::from_bytes_until_nul(&buf) {
                        if cstr.to_string_lossy() == title {
                            matched = Some(ax_win);
                            break;
                        }
                    }
                }
            }
        }
        let target = matched.or_else(|| {
            let first = unsafe { CFArrayGetValueAtIndex(wins.0, 0) };
            (!first.is_null()).then_some(first)
        })?;
        Some(f(target))
    }

    /// Raises and activates `pid` reliably on macOS 14+ (including unbundled game runtimes such as UrhoXRuntime/Godot)
    /// using Accessibility `AXFrontmost` + `AXRaise` alongside `NSRunningApplication`. Waits briefly only when focus changed.
    fn activate_pid(pid: i32, target_title: &str) {
        let already_front = frontmost_pid() == pid;
        autoreleasepool(|_| {
            let cls: &AnyClass = class!(NSRunningApplication);
            // SAFETY: Cocoa class method returning an autoreleased NSRunningApplication or nil.
            let app: *mut AnyObject = unsafe { msg_send![cls, runningApplicationWithProcessIdentifier: pid] };
            if !app.is_null() {
                // NSApplicationActivateIgnoringOtherApps = 1 << 1
                // SAFETY: `app` is a valid NSRunningApplication.
                let _: bool = unsafe { msg_send![app, activateWithOptions: 2usize] };
            }
        });
        let ax_app = CfOwned(unsafe { AXUIElementCreateApplication(pid) });
        if !ax_app.0.is_null() {
            let front_key = cf_str("AXFrontmost");
            unsafe {
                AXUIElementSetAttributeValue(ax_app.0, front_key.0, kCFBooleanTrue);
            }
        }
        let raise_action = cf_str("AXRaise");
        let _ = with_ax_window(pid, target_title, |ax_win| unsafe {
            AXUIElementPerformAction(ax_win, raise_action.0);
        });
        if !already_front {
            // Give macOS WindowServer a brief moment to complete z-order focus transfer before posting mouse/key events.
            std::thread::sleep(Duration::from_millis(90));
        }
    }

    struct WindowRow {
        wid: u32,
        pid: i32,
        app_name: String,
        title: String,
        bundle_id: Option<String>,
        executable_path: Option<String>,
        bounds: CGRect,
    }

    fn enumerate_windows() -> Vec<WindowRow> {
        enumerate_windows_opts(true, false)
    }

    fn enumerate_windows_opts(on_screen_only: bool, include_host: bool) -> Vec<WindowRow> {
        let own_pid = std::process::id() as i64;
        let opts = if on_screen_only {
            K_CG_WINDOW_LIST_OPTION_ON_SCREEN_ONLY | K_CG_WINDOW_LIST_EXCLUDE_DESKTOP_ELEMENTS
        } else {
            K_CG_WINDOW_LIST_EXCLUDE_DESKTOP_ELEMENTS
        };
        // SAFETY: CoreGraphics window list snapshot returns an owned CFArrayRef or null.
        let list = CfOwned(unsafe { CGWindowListCopyWindowInfo(opts, 0) });
        if list.0.is_null() {
            return Vec::new();
        }
        // SAFETY: `list.0` is a valid CFArrayRef.
        let count = unsafe { CFArrayGetCount(list.0) };
        let mut rows = Vec::new();
        for idx in 0..count {
            // SAFETY: `idx` is within bounds of `list.0`.
            let dict = unsafe { CFArrayGetValueAtIndex(list.0, idx) };
            if dict.is_null() {
                continue;
            }
            let layer = dict_i64(dict, "kCGWindowLayer").unwrap_or(-1);
            if layer != 0 {
                continue;
            }
            let alpha = dict_f64(dict, "kCGWindowAlpha").unwrap_or(1.0);
            if alpha < 0.1 {
                continue;
            }
            let pid = dict_i64(dict, "kCGWindowOwnerPID").unwrap_or(0);
            if pid <= 0 || pid == own_pid {
                continue;
            }
            let Some(wid) = dict_i64(dict, "kCGWindowNumber").and_then(|v| u32::try_from(v).ok()) else {
                continue;
            };
            let Some(bounds) = dict_bounds(dict) else { continue };
            if bounds.size.width < 120.0 || bounds.size.height < 90.0 {
                continue;
            }
            let app_name = dict_string(dict, "kCGWindowOwnerName").unwrap_or_default();
            let title = dict_string(dict, "kCGWindowName").unwrap_or_default();
            let is_host = app_name == "ohmygame-desktop" || app_name == "OhMyGame";
            if (!include_host && is_host)
                || app_name == "Window Server"
                || app_name == "Dock"
                || app_name == "Control Center"
                || app_name == "Problem Reporter"
                || app_name == "问题报告程序"
            {
                continue;
            }
            let (bundle_id, executable_path) = running_app_identity(pid as i32);
            if bundle_id
                .as_deref()
                .is_some_and(|id| (!include_host && id.starts_with("ai.ohmygame.desktop")) || id == "com.apple.ProblemReporter")
            {
                continue;
            }
            rows.push(WindowRow {
                wid,
                pid: pid as i32,
                app_name: if app_name.is_empty() { format!("PID {pid}") } else { app_name },
                title,
                bundle_id,
                executable_path,
                bounds,
            });
        }
        rows
    }

    fn bounds_json(r: CGRect) -> Value {
        json!({
            "x": r.origin.x.round(),
            "y": r.origin.y.round(),
            "width": r.size.width.round(),
            "height": r.size.height.round(),
        })
    }

    fn row_to_json(row: &WindowRow) -> Value {
        let app_id = if let Some(ref bundle) = row.bundle_id {
            format!("bundle:{bundle}")
        } else if let Some(ref exe) = row.executable_path {
            format!("exe:{}", exe.to_lowercase())
        } else {
            format!("pid:{}", row.pid)
        };
        json!({
            "windowId": format!("mac:{}", row.wid),
            "appId": app_id,
            "appName": row.app_name,
            "title": if row.title.is_empty() { row.app_name.clone() } else { row.title.clone() },
            "pid": row.pid,
            "bundleId": row.bundle_id,
            "executablePath": row.executable_path,
            "bounds": bounds_json(row.bounds),
            "scale": 1,
        })
    }

    pub fn permissions() -> Value {
        // SAFETY: CoreGraphics & ApplicationServices permission queries have no preconditions.
        let screen_recording = unsafe { CGPreflightScreenCaptureAccess() };
        let accessibility = unsafe { AXIsProcessTrusted() };
        json!({
            "platform": "darwin",
            "available": true,
            "screenRecording": screen_recording,
            "accessibility": accessibility,
        })
    }

    pub fn list_windows() -> Result<Vec<Value>, String> {
        Ok(enumerate_windows().iter().map(row_to_json).collect())
    }

    /// O(1) lookup of a single macOS window via `kCGWindowListOptionIncludingWindow`, avoiding full-desktop
    /// window enumeration and per-process `NSRunningApplication` IPC on every 24fps frame or input event.
    fn single_window_snapshot(wid: u32, require_on_screen: bool, with_identity: bool) -> Option<WindowRow> {
        // SAFETY: Queries WindowServer for one specific window ID.
        let list = CfOwned(unsafe { CGWindowListCopyWindowInfo(K_CG_WINDOW_LIST_OPTION_INCLUDING_WINDOW, wid) });
        if list.0.is_null() {
            return None;
        }
        let count = unsafe { CFArrayGetCount(list.0) };
        if count <= 0 {
            return None;
        }
        let dict = unsafe { CFArrayGetValueAtIndex(list.0, 0) };
        if dict.is_null() {
            return None;
        }
        if require_on_screen {
            let k_on = cf_str("kCGWindowIsOnscreen");
            let on_val = unsafe { CFDictionaryGetValue(dict, k_on.0) };
            if on_val != unsafe { kCFBooleanTrue } {
                return None;
            }
        }
        let alpha = dict_f64(dict, "kCGWindowAlpha").unwrap_or(1.0);
        if alpha < 0.1 {
            return None;
        }
        let pid = dict_i64(dict, "kCGWindowOwnerPID").unwrap_or(0);
        if pid <= 0 {
            return None;
        }
        let bounds = dict_bounds(dict)?;
        if bounds.size.width < 1.0 || bounds.size.height < 1.0 {
            return None;
        }
        let app_name = dict_string(dict, "kCGWindowOwnerName").unwrap_or_default();
        let title = dict_string(dict, "kCGWindowName").unwrap_or_default();
        let (bundle_id, executable_path) = if with_identity {
            running_app_identity(pid as i32)
        } else {
            (None, None)
        };
        Some(WindowRow {
            wid,
            pid: pid as i32,
            app_name: if app_name.is_empty() { format!("PID {pid}") } else { app_name },
            title,
            bundle_id,
            executable_path,
            bounds,
        })
    }

    fn window_bounds(window_id: &str) -> Option<WindowRect> {
        let wid = parse_window_id(window_id, "mac:").and_then(|v| u32::try_from(v).ok())?;
        let row = single_window_snapshot(wid, true, false)?;
        Some(WindowRect {
            x: row.bounds.origin.x.round(),
            y: row.bounds.origin.y.round(),
            width: row.bounds.size.width.round(),
            height: row.bounds.size.height.round(),
        })
    }

    static STAGED_OFFSCREEN: Mutex<Option<HashMap<String, WindowRect>>> = Mutex::new(None);

    #[derive(Clone, Copy)]
    struct HostWindow {
        pid: i32,
        wid: u32,
        bounds: WindowRect,
    }

    fn rect_of(r: CGRect) -> WindowRect {
        WindowRect {
            x: r.origin.x.round(),
            y: r.origin.y.round(),
            width: r.size.width.round(),
            height: r.size.height.round(),
        }
    }

    /// Finds the host window (preferring OhMyGame Desktop, falling back to the current frontmost non-target window)
    /// so native game windows can be tucked cleanly behind it with ZERO virtual display creation (never triggering
    /// `CGDisplayReconfiguration`, Dock relocation, or remote-desktop breakage).
    fn find_host_window(exclude_pid: Option<i32>) -> Option<HostWindow> {
        let all = enumerate_windows_opts(true, true);
        let is_omg = |r: &WindowRow| {
            r.app_name == "ohmygame-desktop"
                || r.app_name == "OhMyGame"
                || r.bundle_id.as_deref().is_some_and(|id| id.starts_with("ai.ohmygame.desktop"))
        };
        if let Some(omg) = all
            .iter()
            .filter(|r| is_omg(r) && exclude_pid != Some(r.pid))
            .max_by(|a, b| {
                let area_a = a.bounds.size.width * a.bounds.size.height;
                let area_b = b.bounds.size.width * b.bounds.size.height;
                area_a.total_cmp(&area_b)
            })
        {
            return Some(HostWindow { pid: omg.pid, wid: omg.wid, bounds: rect_of(omg.bounds) });
        }
        let fp = frontmost_pid();
        if fp > 0 && exclude_pid != Some(fp) {
            if let Some(front) = all.iter().find(|r| r.pid == fp) {
                return Some(HostWindow { pid: front.pid, wid: front.wid, bounds: rect_of(front.bounds) });
            }
        }
        all.iter()
            .find(|r| exclude_pid != Some(r.pid) && r.bounds.size.width >= 400.0 && r.bounds.size.height >= 300.0)
            .or_else(|| all.iter().find(|r| exclude_pid != Some(r.pid)))
            .map(|r| HostWindow { pid: r.pid, wid: r.wid, bounds: rect_of(r.bounds) })
    }

    /// Returns true when `target_wid` sits strictly behind `host_wid` in WindowServer's front-to-back z-order.
    fn is_window_behind(target_wid: u32, host_wid: u32) -> bool {
        let all = enumerate_windows_opts(true, true);
        let target_z = all.iter().position(|r| r.wid == target_wid);
        let host_z = all.iter().position(|r| r.wid == host_wid);
        matches!((host_z, target_z), (Some(hz), Some(tz)) if tz > hz)
    }

    /// Brings the host window above the staged game window without touching display configuration.
    fn raise_host_above(host: HostWindow) {
        let _ = pid_poster().bring_all_windows_front(host.pid, host.wid);
        let ax_app = CfOwned(unsafe { AXUIElementCreateApplication(host.pid) });
        if !ax_app.0.is_null() {
            let front_key = cf_str("AXFrontmost");
            unsafe {
                AXUIElementSetAttributeValue(ax_app.0, front_key.0, kCFBooleanTrue);
            }
        }
        let main_key = cf_str("AXMain");
        let raise_action = cf_str("AXRaise");
        let _ = with_ax_window(host.pid, "", |w0| unsafe {
            AXUIElementSetAttributeValue(w0, main_key.0, kCFBooleanTrue);
            AXUIElementPerformAction(w0, raise_action.0);
        });
    }

    /// Returns the rightmost-bottommost physical display corner `(max_right - 1, max_bottom - 1)` using read-only
    /// CoreGraphics display geometry (ZERO virtual display creation, ZERO `CGDisplayReconfiguration`).
    /// Parking a game window there via `AXPosition` pushes 99.9% of it off all monitors while `SCStream`
    /// (`ignoreGlobalClipSingleWindow = YES`) still captures 100% unclipped 24fps GPU frames and `SLEventPostToPid`
    /// delivers clicks/drags with zero cursor movement and zero visual flash over OhMyGame.
    fn offscreen_park_anchor() -> (f64, f64) {
        let mut ids = [0u32; 16];
        let mut count = 0u32;
        let rc = unsafe { CGGetOnlineDisplayList(ids.len() as u32, ids.as_mut_ptr(), &mut count) };
        let mut best = unsafe { CGDisplayBounds(CGMainDisplayID()) };
        if rc == 0 && count > 0 {
            let n = (count as usize).min(ids.len());
            for &id in &ids[..n] {
                let b = unsafe { CGDisplayBounds(id) };
                let best_right = best.origin.x + best.size.width;
                let cur_right = b.origin.x + b.size.width;
                let best_bottom = best.origin.y + best.size.height;
                let cur_bottom = b.origin.y + b.size.height;
                if cur_right > best_right + 1.0 || ((cur_right - best_right).abs() <= 1.0 && cur_bottom > best_bottom) {
                    best = b;
                }
            }
        }
        (
            (best.origin.x + best.size.width - 1.0).round(),
            (best.origin.y + best.size.height - 1.0).round(),
        )
    }

    fn is_parked_off_edge(bounds: WindowRect, park_x: f64) -> bool {
        bounds.x >= park_x - 80.0
    }

    /// Parks `window_id` off the rightmost display edge (leaving at most 1px at the far bezel so `mouseDown`
    /// never flashes the game over OhMyGame), falling back to behind-host z-order if an app refuses edge moves.
    fn park_window_offscreen(window_id: &str, wid: u32, host: Option<HostWindow>) -> bool {
        let (park_x, park_y) = offscreen_park_anchor();
        let _ = move_and_optionally_resize_ax(window_id, park_x, park_y, None);
        // AXPosition commits on the target app's next RunLoop tick (~5-20ms); poll briefly before falling back.
        for _ in 0..5 {
            if let Some(cur) = window_bounds(window_id) {
                if is_parked_off_edge(cur, park_x) {
                    if let Some(h) = host {
                        raise_host_above(h);
                    }
                    return true;
                }
            }
            std::thread::sleep(Duration::from_millis(10));
        }
        host.is_some_and(|h| tuck_window_behind_host(window_id, wid, h))
    }

    /// Aligns the target game window neatly centered behind `host` (shrinking via AXSize if resizable and oversized)
    /// and raises `host` above it as a fallback if an app refuses off-edge `AXPosition`.
    fn tuck_window_behind_host(window_id: &str, wid: u32, host: HostWindow) -> bool {
        let Some(row) = single_window_snapshot(wid, true, false) else {
            return false;
        };
        let mut cur = rect_of(row.bounds);
        let avail_w = (host.bounds.width - 32.0).max(240.0);
        let avail_h = (host.bounds.height - 64.0).max(180.0);
        if cur.width > avail_w || cur.height > avail_h {
            let scale = (avail_w / cur.width.max(1.0)).min(avail_h / cur.height.max(1.0)).min(1.0);
            let fit_w = (cur.width * scale).floor().max(240.0);
            let fit_h = (cur.height * scale).floor().max(180.0);
            let target_x = (host.bounds.x + (host.bounds.width - fit_w) / 2.0).max(0.0).round();
            let target_y = (host.bounds.y + 36.0 + ((host.bounds.height - 48.0 - fit_h) / 2.0).max(0.0)).max(28.0).round();
            let _ = move_and_optionally_resize_ax(window_id, target_x, target_y, Some((fit_w, fit_h)));
            if let Some(updated) = window_bounds(window_id) {
                cur = updated;
            }
        }
        let target_x = (host.bounds.x + (host.bounds.width - cur.width) / 2.0).max(0.0).round();
        let target_y = (host.bounds.y + 36.0 + ((host.bounds.height - 48.0 - cur.height) / 2.0).max(0.0)).max(28.0).round();
        if (cur.x - target_x).abs() > 8.0 || (cur.y - target_y).abs() > 8.0 {
            let _ = move_and_optionally_resize_ax(window_id, target_x, target_y, None);
        }
        raise_host_above(host);
        is_window_behind(wid, host.wid)
    }

    fn move_and_optionally_resize_ax(window_id: &str, x: f64, y: f64, size: Option<(f64, f64)>) -> Result<(), String> {
        let Some(wid) = parse_window_id(window_id, "mac:").and_then(|v| u32::try_from(v).ok()) else {
            return Err(format!("Invalid macOS window id: {window_id}"));
        };
        let row = single_window_snapshot(wid, true, false)
            .ok_or_else(|| "Target native window is no longer visible.".to_owned())?;
        let _ = with_ax_window(row.pid, &row.title, |ax_win| {
            if let Some((w, h)) = size {
                let sz = CGSize { width: w.max(120.0), height: h.max(90.0) };
                let size_key = cf_str("AXSize");
                let size_val = CfOwned(unsafe { AXValueCreate(K_AX_VALUE_CG_SIZE_TYPE, (&sz as *const CGSize).cast()) });
                if !size_val.0.is_null() {
                    unsafe { AXUIElementSetAttributeValue(ax_win, size_key.0, size_val.0) };
                }
            }
            let pt = CGPoint { x, y };
            let pos_key = cf_str("AXPosition");
            let pos_val = CfOwned(unsafe { AXValueCreate(K_AX_VALUE_CG_POINT_TYPE, (&pt as *const CGPoint).cast()) });
            if !pos_val.0.is_null() {
                unsafe { AXUIElementSetAttributeValue(ax_win, pos_key.0, pos_val.0) };
            }
        });
        Ok(())
    }

    fn set_ax_minimized(pid: i32, title: &str, minimized: bool) {
        let min_key = cf_str("AXMinimized");
        let min_val = unsafe { if minimized { kCFBooleanTrue } else { kCFBooleanFalse } };
        let _ = with_ax_window(pid, title, |ax_win| unsafe {
            AXUIElementSetAttributeValue(ax_win, min_key.0, min_val);
        });
    }

    /// Hides the staged game app/window when playtest stops so it disappears cleanly instead of popping over the workspace.
    fn hide_offscreen_window(window_id: &str) {
        let Some(wid) = parse_window_id(window_id, "mac:").and_then(|v| u32::try_from(v).ok()) else {
            return;
        };
        let Some(row) = single_window_snapshot(wid, false, false) else {
            return;
        };
        let hidden = autoreleasepool(|_| unsafe {
            let app_cls = class!(NSRunningApplication);
            let app: *mut AnyObject = msg_send![app_cls, runningApplicationWithProcessIdentifier: row.pid];
            if app.is_null() {
                false
            } else {
                let ok: Bool = msg_send![app, hide];
                ok.as_bool()
            }
        });
        if !hidden {
            set_ax_minimized(row.pid, &row.title, true);
        }
        std::thread::sleep(Duration::from_millis(50));
    }

    fn unhide_window_for_staging(pid: i32, title: &str) {
        autoreleasepool(|_| unsafe {
            let app_cls = class!(NSRunningApplication);
            let app: *mut AnyObject = msg_send![app_cls, runningApplicationWithProcessIdentifier: pid];
            if !app.is_null() {
                let is_hidden: Bool = msg_send![app, isHidden];
                if is_hidden.as_bool() {
                    let _: Bool = msg_send![app, unhide];
                }
            }
        });
        set_ax_minimized(pid, title, false);
    }

    /// Isolates `window_id` off the rightmost display edge (with behind-host fallback) without creating any
    /// virtual display, keeping remote desktop tools and the macOS Dock completely untouched.
    pub fn stage_offscreen(window_id: &str) -> Result<Value, String> {
        let Some(wid_u32) = parse_window_id(window_id, "mac:").and_then(|v| u32::try_from(v).ok()) else {
            return Err(format!("Invalid macOS window id: {window_id}"));
        };
        // If this window was previously hidden by OhMyGame at the end of a playtest, unhide it before staging.
        if window_bounds(window_id).is_none() {
            if let Some(hidden_row) = enumerate_windows_opts(false, false).into_iter().find(|r| r.wid == wid_u32) {
                unhide_window_for_staging(hidden_row.pid, &hidden_row.title);
                std::thread::sleep(Duration::from_millis(40));
            }
        }
        let Some(row) = enumerate_windows().into_iter().find(|r| r.wid == wid_u32) else {
            return Err("Target native window is no longer visible.".to_owned());
        };
        let orig = rect_of(row.bounds);
        let host = find_host_window(Some(row.pid));
        {
            let mut map = STAGED_OFFSCREEN.lock().unwrap_or_else(|p| p.into_inner());
            map.get_or_insert_with(HashMap::new).entry(window_id.to_owned()).or_insert(orig);
        }
        let mut staged = park_window_offscreen(window_id, wid_u32, host);
        if !staged {
            std::thread::sleep(Duration::from_millis(50));
            staged = park_window_offscreen(window_id, wid_u32, host);
        }
        let actual = window_bounds(window_id).unwrap_or(orig);
        if !staged {
            let _ = unstage_offscreen_inner(window_id, false);
        }
        Ok(json!({
            "staged": staged,
            "bounds": {
                "x": actual.x,
                "y": actual.y,
                "width": actual.width,
                "height": actual.height,
            }
        }))
    }

    pub fn unstage_offscreen(window_id: &str) -> Result<Value, String> {
        unstage_offscreen_inner(window_id, true)
    }

    fn unstage_offscreen_inner(window_id: &str, hide: bool) -> Result<Value, String> {
        let (was_staged, empty) = {
            let mut guard = STAGED_OFFSCREEN.lock().unwrap_or_else(|p| p.into_inner());
            let map = guard.get_or_insert_with(HashMap::new);
            let orig = map.remove(window_id);
            (orig.is_some(), map.is_empty())
        };
        if let Some(wid_u32) = parse_window_id(window_id, "mac:").and_then(|v| u32::try_from(v).ok()) {
            if ACTIVE_STREAM_WID.load(Ordering::Acquire) == wid_u32 {
                stop_live_stream();
            }
        }
        // Keep the finished game window hidden instead of leaving it behind or popping it onto the main display.
        if hide && was_staged {
            hide_offscreen_window(window_id);
        }
        if empty {
            stop_live_stream();
        }
        Ok(json!({ "ok": true }))
    }

    pub fn cleanup_offscreen() {
        stop_live_stream();
        let entries: Vec<(String, WindowRect)> = {
            let mut guard = STAGED_OFFSCREEN.lock().unwrap_or_else(|p| p.into_inner());
            guard.as_mut().map(|m| m.drain().collect()).unwrap_or_default()
        };
        for (wid, _rect) in entries {
            hide_offscreen_window(&wid);
        }
    }

    /// Polls at 8ms in native Rust to catch a launching game window on its very first frame, immediately tucks it
    /// behind the host window (OhMyGame) via z-order without touching display configuration, and guards briefly
    /// against engines (SDL2/Urho3D/Godot) raising themselves during first-frame init.
    pub fn watch_and_stage(app_pattern: &str, timeout_ms: u64) -> Result<Value, String> {
        let needle = app_pattern.trim().to_ascii_lowercase();
        if needle.is_empty() {
            return Err("appPattern cannot be empty".to_owned());
        }
        let initial_host = find_host_window(None);
        let matches_needle = |r: &WindowRow| {
            r.app_name.to_ascii_lowercase().contains(&needle)
                || r.executable_path
                    .as_deref()
                    .is_some_and(|p| p.to_ascii_lowercase().contains(&needle))
        };
        // If a previous playtest hid the matching game app, unhide it right away before tucking it behind host.
        if !enumerate_windows().iter().any(matches_needle) {
            if let Some(hidden) = enumerate_windows_opts(false, false).into_iter().find(matches_needle) {
                unhide_window_for_staging(hidden.pid, &hidden.title);
            }
        }
        let start = std::time::Instant::now();
        let timeout = Duration::from_millis(timeout_ms);
        let found = loop {
            if let Some(row) = enumerate_windows().into_iter().find(matches_needle) {
                break Some(row);
            }
            if start.elapsed() >= timeout {
                break None;
            }
            std::thread::sleep(Duration::from_millis(8));
        };
        let Some(row) = found else {
            return Ok(json!({ "window": Value::Null, "staged": false }));
        };
        let wid_str = format!("mac:{}", row.wid);
        let orig = rect_of(row.bounds);
        let host = initial_host
            .filter(|h| h.pid != row.pid)
            .or_else(|| find_host_window(Some(row.pid)));
        let (park_x, _) = offscreen_park_anchor();
        {
            let mut map = STAGED_OFFSCREEN.lock().unwrap_or_else(|p| p.into_inner());
            map.get_or_insert_with(HashMap::new).entry(wid_str.clone()).or_insert(orig);
        }
        let mut staged = false;
        let deadline = std::time::Instant::now() + Duration::from_millis(360);
        while std::time::Instant::now() < deadline {
            if park_window_offscreen(&wid_str, row.wid, host) {
                staged = true;
                break;
            }
            std::thread::sleep(Duration::from_millis(10));
        }
        // Brief guard against SDL2/Urho3D/Godot re-centering or raising themselves during first-frame init.
        if staged {
            let guard_deadline = std::time::Instant::now() + Duration::from_millis(220);
            while std::time::Instant::now() < guard_deadline {
                std::thread::sleep(Duration::from_millis(20));
                let still_off_edge = window_bounds(&wid_str).is_some_and(|b| is_parked_off_edge(b, park_x));
                let still_behind = host.is_some_and(|h| is_window_behind(row.wid, h.wid));
                if !still_off_edge && !still_behind {
                    let _ = park_window_offscreen(&wid_str, row.wid, host);
                }
            }
        } else {
            let _ = unstage_offscreen_inner(&wid_str, false);
        }
        let updated = enumerate_windows()
            .into_iter()
            .find(|r| r.wid == row.wid)
            .map_or_else(|| row_to_json(&row), |r| row_to_json(&r));
        Ok(json!({ "window": updated, "staged": staged }))
    }

    pub fn window_info(window_id: &str) -> Result<Value, String> {
        let Some(wid) = parse_window_id(window_id, "mac:").and_then(|v| u32::try_from(v).ok()) else {
            return Ok(Value::Null);
        };
        Ok(single_window_snapshot(wid, true, true).map_or(Value::Null, |row| row_to_json(&row)))
    }

    fn ensure_screencapturekit_loaded() -> bool {
        static LOADED: std::sync::OnceLock<bool> = std::sync::OnceLock::new();
        *LOADED.get_or_init(|| unsafe {
            // Initialize CoreGraphics WindowServer connection before SCContentFilter touches SkyLight.
            let _ = CGMainDisplayID();
            let lib = dlopen(
                c"/System/Library/Frameworks/ScreenCaptureKit.framework/ScreenCaptureKit".as_ptr(),
                RTLD_LAZY | RTLD_LOCAL,
            );
            !lib.is_null()
                && AnyClass::get(c"SCShareableContent").is_some()
                && AnyClass::get(c"SCScreenshotManager").is_some()
        })
    }

    unsafe fn configure_sc_window(cfg: *mut AnyObject, width: usize, height: usize) {
        let _: () = msg_send![cfg, setWidth: width.max(1)];
        let _: () = msg_send![cfg, setHeight: height.max(1)];
        let _: () = msg_send![cfg, setShowsCursor: Bool::NO];
        let _: () = msg_send![cfg, setScalesToFit: Bool::YES];
        let has_shadows: Bool = msg_send![cfg, respondsToSelector: sel!(setIgnoreShadowsSingleWindow:)];
        if has_shadows.as_bool() {
            let _: () = msg_send![cfg, setIgnoreShadowsSingleWindow: Bool::YES];
        }
        let has_clip: Bool = msg_send![cfg, respondsToSelector: sel!(setIgnoreGlobalClipSingleWindow:)];
        if has_clip.as_bool() {
            let _: () = msg_send![cfg, setIgnoreGlobalClipSingleWindow: Bool::YES];
        }
        let has_children: Bool = msg_send![cfg, respondsToSelector: sel!(setIncludeChildWindows:)];
        if has_children.as_bool() {
            let _: () = msg_send![cfg, setIncludeChildWindows: Bool::NO];
        }
    }

    /// Captures a single window via macOS 14+ ScreenCaptureKit (aligned with dsh's `WindowCapture.swift`),
    /// avoiding macOS 15's deprecated `CGWindowListCreateImage` 30-second Metal/occluded stalls.
    fn capture_via_screencapturekit(wid: u32, target_w: usize, target_h: usize) -> Result<CfOwned, String> {
        if !ensure_screencapturekit_loaded() {
            return Err("ScreenCaptureKit unavailable".to_owned());
        }
        let shareable_cls = AnyClass::get(c"SCShareableContent").ok_or_else(|| "SCShareableContent missing".to_owned())?;
        let (tx, rx) = mpsc::channel::<Result<usize, String>>();
        let tx_outer = Mutex::new(Some(tx));
        let done_shareable = RcBlock::new(move |content: *mut AnyObject, _err: *mut AnyObject| {
            let Some(tx) = tx_outer.lock().ok().and_then(|mut g| g.take()) else {
                return;
            };
            if content.is_null() {
                let _ = tx.send(Err("ScreenCaptureKit could not list windows (check Screen Recording permission).".to_owned()));
                return;
            }
            autoreleasepool(|_| unsafe {
                let windows: *mut AnyObject = msg_send![content, windows];
                let count: usize = if windows.is_null() { 0 } else { msg_send![windows, count] };
                let mut matched: *mut AnyObject = ptr::null_mut();
                for idx in 0..count {
                    let w: *mut AnyObject = msg_send![windows, objectAtIndex: idx];
                    if !w.is_null() {
                        let w_id: u32 = msg_send![w, windowID];
                        if w_id == wid {
                            matched = w;
                            break;
                        }
                    }
                }
                if matched.is_null() {
                    let _ = tx.send(Err("Selected window is not available for ScreenCaptureKit capture.".to_owned()));
                    return;
                }
                let Some(filter_cls) = AnyClass::get(c"SCContentFilter") else {
                    let _ = tx.send(Err("SCContentFilter class unavailable.".to_owned()));
                    return;
                };
                let Some(cfg_cls) = AnyClass::get(c"SCStreamConfiguration") else {
                    let _ = tx.send(Err("SCStreamConfiguration class unavailable.".to_owned()));
                    return;
                };
                let Some(mgr_cls) = AnyClass::get(c"SCScreenshotManager") else {
                    let _ = tx.send(Err("SCScreenshotManager class unavailable.".to_owned()));
                    return;
                };
                let filter_alloc: *mut AnyObject = msg_send![filter_cls, alloc];
                let filter: *mut AnyObject = msg_send![filter_alloc, initWithDesktopIndependentWindow: matched];
                if filter.is_null() {
                    let _ = tx.send(Err("Could not construct SCContentFilter for target window.".to_owned()));
                    return;
                }
                let cfg: *mut AnyObject = msg_send![cfg_cls, new];
                if cfg.is_null() {
                    let _: () = msg_send![filter, release];
                    let _ = tx.send(Err("Could not allocate SCStreamConfiguration.".to_owned()));
                    return;
                }
                configure_sc_window(cfg, target_w, target_h);
                let tx_img = Mutex::new(Some(tx));
                let done_img = RcBlock::new(move |img: CGImageRef, _cap_err: *mut AnyObject| {
                    let Some(tx) = tx_img.lock().ok().and_then(|mut g| g.take()) else {
                        return;
                    };
                    if img.is_null() {
                        let _ = tx.send(Err("ScreenCaptureKit returned no image.".to_owned()));
                    } else {
                        // Retain CGImage across thread handoff; receiver wraps it in CfOwned.
                        let retained = CFRetain(img);
                        let _ = tx.send(Ok(retained as usize));
                    }
                });
                let _: () = msg_send![
                    mgr_cls,
                    captureImageWithFilter: filter,
                    configuration: cfg,
                    completionHandler: &*done_img
                ];
                let _: () = msg_send![cfg, release];
                let _: () = msg_send![filter, release];
            });
        });
        // SAFETY: Async ScreenCaptureKit API invokes `done_shareable` on an internal XPC queue without blocking main thread.
        unsafe {
            let _: () = msg_send![
                shareable_cls,
                getShareableContentExcludingDesktopWindows: Bool::NO,
                onScreenWindowsOnly: Bool::NO,
                completionHandler: &*done_shareable
            ];
        }
        match rx.recv_timeout(Duration::from_secs(4)) {
            Ok(Ok(ptr_val)) => Ok(CfOwned(ptr_val as CGImageRef)),
            Ok(Err(msg)) => Err(msg),
            Err(_) => Err("ScreenCaptureKit capture timed out after 4s.".to_owned()),
        }
    }

    fn encode_cgimage_jpeg(image: CGImageRef, quality: u8, max_pixel_size: Option<usize>) -> Result<Vec<u8>, String> {
        // SAFETY: CoreFoundation mutable data + ImageIO destination are owned and released via CfOwned.
        let data = CfOwned(unsafe { CFDataCreateMutable(ptr::null(), 0).cast() });
        let uti = cf_str("public.jpeg");
        let dest = CfOwned(unsafe { CGImageDestinationCreateWithData(data.0 as CFMutableDataRef, uti.0, 1, ptr::null()).cast() });
        if dest.0.is_null() {
            return Err("Could not create JPEG encoder destination.".to_owned());
        }
        let q_val = f64::from(quality) / 100.0;
        let q_num = CfOwned(unsafe { CFNumberCreate(ptr::null(), K_CF_NUMBER_FLOAT64_TYPE, (&q_val as *const f64).cast()) });
        let mut keys_vec = vec![unsafe { kCGImageDestinationLossyCompressionQuality }];
        let mut vals_vec = vec![q_num.0];
        let mut _max_px_num: Option<CfOwned> = None;
        if let Some(max_dim) = max_pixel_size {
            let dim_f = max_dim as f64;
            let v = CfOwned(unsafe { CFNumberCreate(ptr::null(), K_CF_NUMBER_FLOAT64_TYPE, (&dim_f as *const f64).cast()) });
            keys_vec.push(unsafe { kCGImageDestinationImageMaxPixelSize });
            vals_vec.push(v.0);
            _max_px_num = Some(v);
        }
        let opts = CfOwned(unsafe {
            CFDictionaryCreate(
                ptr::null(),
                keys_vec.as_ptr(),
                vals_vec.as_ptr(),
                keys_vec.len() as isize,
                ptr::addr_of!(kCFTypeDictionaryKeyCallBacks),
                ptr::addr_of!(kCFTypeDictionaryValueCallBacks),
            )
        });
        let finalized = unsafe {
            CGImageDestinationAddImage(dest.0 as CGImageDestinationRef, image, opts.0);
            CGImageDestinationFinalize(dest.0 as CGImageDestinationRef)
        };
        if !finalized {
            return Err("Failed to encode window screenshot as JPEG.".to_owned());
        }
        let len = unsafe { CFDataGetLength(data.0) };
        let ptr = unsafe { CFDataGetBytePtr(data.0) };
        if len <= 0 || ptr.is_null() {
            return Err("Encoded JPEG buffer is empty.".to_owned());
        }
        Ok(unsafe { std::slice::from_raw_parts(ptr, len as usize) }.to_vec())
    }

    struct LatestScFrame {
        wid: u32,
        seq: u64,
        width: usize,
        height: usize,
        bytes_per_row: usize,
        bgra: Vec<u8>,
    }

    struct LiveScStream {
        wid: u32,
        width: usize,
        height: usize,
        stream: *mut AnyObject,
        output: *mut AnyObject,
        queue: *mut c_void,
    }
    // SAFETY: Guarded exclusively by `ACTIVE_STREAM` mutex on the stdio helper thread.
    unsafe impl Send for LiveScStream {}

    static ACTIVE_STREAM: Mutex<Option<LiveScStream>> = Mutex::new(None);
    static ACTIVE_STREAM_WID: AtomicU32 = AtomicU32::new(0);
    static LATEST_SC_SEQ: AtomicU64 = AtomicU64::new(0);
    static LATEST_SC_FRAME: Mutex<Option<Arc<LatestScFrame>>> = Mutex::new(None);

    fn sc_stream_output_class() -> &'static AnyClass {
        const NAME: &CStr = c"OmgScStreamOutput";
        if let Some(existing) = AnyClass::get(NAME) {
            return existing;
        }
        let mut builder = ClassBuilder::new(NAME, class!(NSObject)).expect("register OmgScStreamOutput");
        // SAFETY: Method signature matches `SCStreamOutput`'s `-stream:didOutputSampleBuffer:ofType:`.
        unsafe {
            builder.add_method(
                sel!(stream:didOutputSampleBuffer:ofType:),
                on_sc_sample_buffer as unsafe extern "C-unwind" fn(_, _, _, _, _),
            );
        }
        builder.register()
    }

    unsafe extern "C-unwind" fn on_sc_sample_buffer(
        _this: &AnyObject,
        _sel: Sel,
        _stream: *mut AnyObject,
        sample_buffer: *const c_void,
        output_type: isize,
    ) {
        // SCStreamOutputTypeScreen == 0
        if output_type != 0 || sample_buffer.is_null() {
            return;
        }
        let wid = ACTIVE_STREAM_WID.load(Ordering::Acquire);
        if wid == 0 {
            return;
        }
        let img_buf = CMSampleBufferGetImageBuffer(sample_buffer);
        if img_buf.is_null() {
            return;
        }
        const K_CV_PIXEL_BUFFER_LOCK_READ_ONLY: u64 = 1;
        if CVPixelBufferLockBaseAddress(img_buf, K_CV_PIXEL_BUFFER_LOCK_READ_ONLY) != 0 {
            return;
        }
        let w = CVPixelBufferGetWidth(img_buf);
        let h = CVPixelBufferGetHeight(img_buf);
        let bpr = CVPixelBufferGetBytesPerRow(img_buf);
        let base = CVPixelBufferGetBaseAddress(img_buf);
        if w > 0 && h > 0 && bpr >= w * 4 && !base.is_null() {
            let total = bpr.saturating_mul(h);
            let slice = std::slice::from_raw_parts(base, total);
            let seq = LATEST_SC_SEQ.fetch_add(1, Ordering::AcqRel).wrapping_add(1);
            if let Ok(mut guard) = LATEST_SC_FRAME.lock() {
                // Reuse the BGRA buffer in-place whenever the encoder isn't holding a reference (zero allocation);
                // otherwise swap in a fresh Arc so JPEG encoding never blocks the ScreenCaptureKit GCD callback.
                let reused = guard.as_mut().and_then(Arc::get_mut).is_some_and(|existing| {
                    if existing.wid == wid && existing.bgra.len() == total {
                        existing.seq = seq;
                        existing.width = w;
                        existing.height = h;
                        existing.bytes_per_row = bpr;
                        existing.bgra.copy_from_slice(slice);
                        true
                    } else {
                        false
                    }
                });
                if !reused {
                    *guard = Some(Arc::new(LatestScFrame { wid, seq, width: w, height: h, bytes_per_row: bpr, bgra: slice.to_vec() }));
                }
            }
        }
        let _ = CVPixelBufferUnlockBaseAddress(img_buf, K_CV_PIXEL_BUFFER_LOCK_READ_ONLY);
    }

    fn stop_live_stream() {
        ACTIVE_STREAM_WID.store(0, Ordering::Release);
        if let Ok(mut f) = LATEST_SC_FRAME.lock() {
            *f = None;
        }
        let old = ACTIVE_STREAM.lock().ok().and_then(|mut g| g.take());
        let Some(live) = old else { return };
        autoreleasepool(|_| unsafe {
            let (tx, rx) = mpsc::channel::<()>();
            let tx_box = Mutex::new(Some(tx));
            let done = RcBlock::new(move |_err: *mut AnyObject| {
                if let Some(tx) = tx_box.lock().ok().and_then(|mut g| g.take()) {
                    let _ = tx.send(());
                }
            });
            let _: () = msg_send![live.stream, stopCaptureWithCompletionHandler: &*done];
            let _ = rx.recv_timeout(Duration::from_millis(350));
            let _: () = msg_send![live.stream, release];
            let _: () = msg_send![live.output, release];
            if !live.queue.is_null() {
                dispatch_release(live.queue);
            }
        });
    }

    /// Starts or reuses a persistent 24fps ScreenCaptureKit `SCStream` for `wid` (aligned with dsh's
    /// `app-cast/native/macos/CaptureSession.swift`), eliminating per-frame `SCShareableContent` XPC stalls.
    fn ensure_live_stream(wid: u32, stream_w: usize, stream_h: usize) -> bool {
        if !ensure_screencapturekit_loaded() {
            return false;
        }
        {
            if let Ok(guard) = ACTIVE_STREAM.lock() {
                if let Some(ref live) = *guard {
                    if live.wid == wid
                        && live.width.abs_diff(stream_w) <= 4
                        && live.height.abs_diff(stream_h) <= 4
                    {
                        return true;
                    }
                }
            }
        }
        stop_live_stream();
        let Some(shareable_cls) = AnyClass::get(c"SCShareableContent") else {
            return false;
        };
        let (tx, rx) = mpsc::channel::<Option<(usize, usize, usize)>>();
        let tx_outer = Mutex::new(Some(tx));
        let done_shareable = RcBlock::new(move |content: *mut AnyObject, _err: *mut AnyObject| {
            let Some(tx) = tx_outer.lock().ok().and_then(|mut g| g.take()) else {
                return;
            };
            if content.is_null() {
                let _ = tx.send(None);
                return;
            }
            autoreleasepool(|_| unsafe {
                let windows: *mut AnyObject = msg_send![content, windows];
                let count: usize = if windows.is_null() { 0 } else { msg_send![windows, count] };
                let mut matched: *mut AnyObject = ptr::null_mut();
                for idx in 0..count {
                    let w: *mut AnyObject = msg_send![windows, objectAtIndex: idx];
                    if !w.is_null() {
                        let w_id: u32 = msg_send![w, windowID];
                        if w_id == wid {
                            matched = w;
                            break;
                        }
                    }
                }
                if matched.is_null() {
                    let _ = tx.send(None);
                    return;
                }
                let (Some(filter_cls), Some(cfg_cls), Some(stream_cls)) = (
                    AnyClass::get(c"SCContentFilter"),
                    AnyClass::get(c"SCStreamConfiguration"),
                    AnyClass::get(c"SCStream"),
                ) else {
                    let _ = tx.send(None);
                    return;
                };
                let filter_alloc: *mut AnyObject = msg_send![filter_cls, alloc];
                let filter: *mut AnyObject = msg_send![filter_alloc, initWithDesktopIndependentWindow: matched];
                if filter.is_null() {
                    let _ = tx.send(None);
                    return;
                }
                let cfg: *mut AnyObject = msg_send![cfg_cls, new];
                if cfg.is_null() {
                    let _: () = msg_send![filter, release];
                    let _ = tx.send(None);
                    return;
                }
                const K_CV_PIXEL_FORMAT_32BGRA: u32 = 0x4247_5241;
                configure_sc_window(cfg, stream_w, stream_h);
                let _: () = msg_send![cfg, setPixelFormat: K_CV_PIXEL_FORMAT_32BGRA];
                let _: () = msg_send![cfg, setQueueDepth: 3isize];
                let _: () = msg_send![cfg, setCapturesAudio: Bool::NO];
                let interval = CMTime { value: 1, timescale: 24, flags: 1, epoch: 0 };
                let _: () = msg_send![cfg, setMinimumFrameInterval: interval];
                let stream_alloc: *mut AnyObject = msg_send![stream_cls, alloc];
                let stream: *mut AnyObject = msg_send![stream_alloc, initWithFilter: filter, configuration: cfg, delegate: ptr::null_mut::<AnyObject>()];
                let _: () = msg_send![cfg, release];
                let _: () = msg_send![filter, release];
                if stream.is_null() {
                    let _ = tx.send(None);
                    return;
                }
                let out_cls = sc_stream_output_class();
                let output: *mut AnyObject = msg_send![out_cls, new];
                let queue = dispatch_queue_create(c"ai.ohmygame.playtest.scstream".as_ptr(), ptr::null());
                let mut add_err: *mut AnyObject = ptr::null_mut();
                let added: Bool = msg_send![
                    stream,
                    addStreamOutput: output,
                    type: 0isize,
                    sampleHandlerQueue: queue,
                    error: &mut add_err
                ];
                if !added.as_bool() {
                    let _: () = msg_send![stream, release];
                    let _: () = msg_send![output, release];
                    if !queue.is_null() {
                        dispatch_release(queue);
                    }
                    let _ = tx.send(None);
                    return;
                }
                ACTIVE_STREAM_WID.store(wid, Ordering::Release);
                let stream_ptr = stream as usize;
                let output_ptr = output as usize;
                let queue_ptr = queue as usize;
                let tx_start = Mutex::new(Some(tx));
                let done_start = RcBlock::new(move |start_err: *mut AnyObject| {
                    let Some(tx) = tx_start.lock().ok().and_then(|mut g| g.take()) else {
                        return;
                    };
                    if start_err.is_null() {
                        let _ = tx.send(Some((stream_ptr, output_ptr, queue_ptr)));
                    } else {
                        ACTIVE_STREAM_WID.store(0, Ordering::Release);
                        let _ = tx.send(None);
                    }
                });
                let _: () = msg_send![stream, startCaptureWithCompletionHandler: &*done_start];
            });
        });
        unsafe {
            let _: () = msg_send![
                shareable_cls,
                getShareableContentExcludingDesktopWindows: Bool::NO,
                onScreenWindowsOnly: Bool::NO,
                completionHandler: &*done_shareable
            ];
        }
        let Ok(Some((stream_ptr, output_ptr, queue_ptr))) = rx.recv_timeout(Duration::from_secs(3)) else {
            ACTIVE_STREAM_WID.store(0, Ordering::Release);
            return false;
        };
        if let Ok(mut guard) = ACTIVE_STREAM.lock() {
            *guard = Some(LiveScStream {
                wid,
                width: stream_w,
                height: stream_h,
                stream: stream_ptr as *mut AnyObject,
                output: output_ptr as *mut AnyObject,
                queue: queue_ptr as *mut c_void,
            });
        }
        // Wait briefly (up to 250ms) for the very first GPU frame to land in `LATEST_SC_FRAME`.
        let wait_until = Instant::now() + Duration::from_millis(250);
        while Instant::now() < wait_until {
            if LATEST_SC_FRAME.lock().ok().is_some_and(|g| g.as_ref().is_some_and(|f| f.wid == wid)) {
                break;
            }
            std::thread::sleep(Duration::from_millis(12));
        }
        true
    }

    fn encode_cgimage_jpeg_budgeted(
        image: CGImageRef,
        quality: u8,
        max_pixel_size: Option<usize>,
        max_bytes: Option<usize>,
    ) -> Result<Vec<u8>, String> {
        let mut bytes = encode_cgimage_jpeg(image, quality, max_pixel_size)?;
        if let Some(budget) = max_bytes {
            for q in [52u8, 38u8, 28u8] {
                if bytes.len() <= budget {
                    break;
                }
                if q < quality {
                    bytes = encode_cgimage_jpeg(image, q, max_pixel_size)?;
                }
            }
        }
        Ok(bytes)
    }

    fn encode_bgra_frame_jpeg(
        frame: &LatestScFrame,
        quality: u8,
        max_pixel_size: Option<usize>,
        max_bytes: Option<usize>,
    ) -> Result<Vec<u8>, String> {
        const K_CG_BITMAP_BGRA32: u32 = 0x2002; // kCGBitmapByteOrder32Little | kCGImageAlphaPremultipliedFirst
        // SAFETY: `frame.bgra` stays alive and immutable across `CGImageCreate` + `encode_cgimage_jpeg`.
        let color_space = CfOwned(unsafe { CGColorSpaceCreateDeviceRGB() });
        let provider = CfOwned(unsafe {
            CGDataProviderCreateWithData(
                ptr::null_mut(),
                frame.bgra.as_ptr().cast(),
                frame.bgra.len(),
                ptr::null(),
            )
        });
        if color_space.0.is_null() || provider.0.is_null() {
            return Err("Could not construct CGImage data provider from SCStream frame.".to_owned());
        }
        let cg_img = CfOwned(unsafe {
            CGImageCreate(
                frame.width,
                frame.height,
                8,
                32,
                frame.bytes_per_row,
                color_space.0,
                K_CG_BITMAP_BGRA32,
                provider.0,
                ptr::null(),
                true,
                0,
            )
        });
        if cg_img.0.is_null() {
            return Err("CGImageCreate failed for SCStream frame.".to_owned());
        }
        encode_cgimage_jpeg_budgeted(cg_img.0, quality, max_pixel_size, max_bytes)
    }

    pub fn capture_window(
        window_id: &str,
        quality: u8,
        max_long_edge: Option<usize>,
        max_bytes: Option<usize>,
        since_seq: Option<u64>,
    ) -> Result<Value, String> {
        let Some(wid) = parse_window_id(window_id, "mac:").and_then(|v| u32::try_from(v).ok()) else {
            return Err(format!("Invalid macOS window id: {window_id}"));
        };
        let row = single_window_snapshot(wid, true, false);
        let (logical_w, logical_h) = row.as_ref().map_or((1280usize, 720usize), |r| {
            (
                (r.bounds.size.width.round() as usize).max(1),
                (r.bounds.size.height.round() as usize).max(1),
            )
        });
        let scale_to = |limit: usize| -> (usize, usize) {
            let long_edge = logical_w.max(logical_h);
            if long_edge > limit {
                let s = limit as f64 / long_edge as f64;
                (((logical_w as f64 * s).round() as usize).max(1), ((logical_h as f64 * s).round() as usize).max(1))
            } else {
                (logical_w, logical_h)
            }
        };
        let (target_w, target_h) = max_long_edge.map_or((logical_w, logical_h), scale_to);
        let (stream_w, stream_h) = scale_to(1280);

        // Fast path: read the latest GPU frame from the persistent 24fps SCStream without holding the mutex
        // during JPEG encoding, and skip encoding/IPC completely when the frame seq hasn't changed.
        if ensure_live_stream(wid, stream_w, stream_h) {
            let snapshot = LATEST_SC_FRAME
                .lock()
                .ok()
                .and_then(|g| g.as_ref().filter(|f| f.wid == wid).cloned());
            if let Some(frame) = snapshot {
                if since_seq == Some(frame.seq) {
                    let mut out = json!({ "unchanged": true, "seq": frame.seq });
                    if let Some(row) = row {
                        out["bounds"] = bounds_json(row.bounds);
                    }
                    return Ok(out);
                }
                let downscale = (frame.width > target_w + 4 || frame.height > target_h + 4).then(|| target_w.max(target_h));
                let reported_width = if downscale.is_some() { target_w } else { frame.width };
                let reported_height = if downscale.is_some() { target_h } else { frame.height };
                if let Ok(bytes) = encode_bgra_frame_jpeg(&frame, quality, downscale, max_bytes) {
                    let mut out = json!({
                        "jpegBase64": encode_base64(&bytes),
                        "width": reported_width,
                        "height": reported_height,
                        "seq": frame.seq,
                    });
                    if let Some(row) = row {
                        out["bounds"] = bounds_json(row.bounds);
                    }
                    return Ok(out);
                }
            }
        }

        // One-shot ScreenCaptureKit fallback (e.g. static window before first stream sample), then macOS < 14 CG fallback.
        let (image, used_sck) = match capture_via_screencapturekit(wid, target_w, target_h) {
            Ok(img) => (img, true),
            Err(sck_err) => {
                if ensure_screencapturekit_loaded() {
                    return Err(sck_err);
                }
                let fallback = CfOwned(unsafe {
                    CGWindowListCreateImage(
                        CGRectNull,
                        K_CG_WINDOW_LIST_OPTION_INCLUDING_WINDOW,
                        wid,
                        K_CG_WINDOW_IMAGE_BOUNDS_IGNORE_FRAMING | K_CG_WINDOW_IMAGE_NOMINAL_RESOLUTION,
                    )
                });
                if fallback.0.is_null() {
                    return Err("Could not capture window image (grant Screen Recording permission in macOS System Settings and ensure the window is not minimized).".to_owned());
                }
                (fallback, false)
            }
        };
        let width = unsafe { CGImageGetWidth(image.0) };
        let height = unsafe { CGImageGetHeight(image.0) };
        if width == 0 || height == 0 {
            return Err("Captured window image is empty.".to_owned());
        }
        let max_px_opt = (!used_sck && (width > target_w + 4 || height > target_h + 4)).then(|| target_w.max(target_h));
        let reported_width = if max_px_opt.is_some() { target_w } else { width };
        let reported_height = if max_px_opt.is_some() { target_h } else { height };

        // Adaptively step quality down if the caller specified a `maxBytes` budget (keeps MCP image blocks inline).
        let bytes = encode_cgimage_jpeg_budgeted(image.0, quality, max_px_opt, max_bytes)?;
        let mut out = json!({
            "jpegBase64": encode_base64(&bytes),
            "width": reported_width,
            "height": reported_height,
        });
        if let Some(row) = row {
            out["bounds"] = bounds_json(row.bounds);
        }
        Ok(out)
    }

    pub fn input_idle_ms(scope: &str) -> u64 {
        // SAFETY: Queries time since last physical HID hardware event (ignores synthetic CGEvent posts).
        let secs = if scope == "keyboard" {
            let mut best = f64::INFINITY;
            for ev_type in [K_CG_EVENT_KEY_DOWN, K_CG_EVENT_KEY_UP, K_CG_EVENT_FLAGS_CHANGED] {
                let s = unsafe { CGEventSourceSecondsSinceLastEventType(K_CG_EVENT_SOURCE_HID_SYSTEM, ev_type) };
                if s.is_finite() && s >= 0.0 && s < best {
                    best = s;
                }
            }
            if best.is_finite() { best } else { 10.0 }
        } else {
            unsafe { CGEventSourceSecondsSinceLastEventType(K_CG_EVENT_SOURCE_HID_SYSTEM, K_CG_ANY_INPUT_EVENT_TYPE) }
        };
        if !secs.is_finite() || secs < 0.0 {
            return 0;
        }
        (secs * 1000.0).round() as u64
    }

    type PostToPidFn = unsafe extern "C" fn(i32, CGEventRef);
    type SetWindowLocationFn = unsafe extern "C" fn(CGEventRef, f64, f64);
    type SetIntegerFieldFn = unsafe extern "C" fn(CGEventRef, u32, i64);
    type ConnectionIdFn = unsafe extern "C" fn() -> u32;
    type WindowOwnerFn = unsafe extern "C" fn(u32, u32, *mut u32) -> i32;
    type ConnectionPsnFn = unsafe extern "C" fn(u32, *mut u8) -> i32;
    type SetFrontProcessFn = unsafe extern "C" fn(*const u8, u32, u32) -> i32;
    type PostEventRecordFn = unsafe extern "C" fn(*const u8, *const u8) -> i32;
    type ProcessForPidFn = unsafe extern "C" fn(i32, *mut u8) -> i32;
    type GetFrontProcessFn = unsafe extern "C" fn(*mut u8) -> i32;
    type ProcessPidFn = unsafe extern "C" fn(*const u8, *mut i32) -> i32;

    /// Process- and window-directed macOS event poster + exact window key-focus helper aligned with dsh's
    /// `PIDEventPoster.swift`, `WindowPointerInput.swift`, `WindowSpaces.swift`, and `ExactWindowFocus.swift`:
    /// delivers mouse, scroll, and keyboard events directly to the target PID/window via SkyLight without ever
    /// calling `CGWarpMouseCursorPosition` or `CGEventPost(kCGHIDEventTap)`, so the user's physical mouse never freezes.
    struct PidEventPoster {
        post_to_pid: Option<PostToPidFn>,
        set_window_location: Option<SetWindowLocationFn>,
        set_integer_field: Option<SetIntegerFieldFn>,
        connection_id: Option<ConnectionIdFn>,
        window_owner: Option<WindowOwnerFn>,
        connection_psn: Option<ConnectionPsnFn>,
        set_front_process: Option<SetFrontProcessFn>,
        post_event_record: Option<PostEventRecordFn>,
        process_for_pid: Option<ProcessForPidFn>,
        get_front_process: Option<GetFrontProcessFn>,
        process_pid: Option<ProcessPidFn>,
    }

    // SAFETY: Function pointers resolved once from SkyLight / CoreGraphics are immutable process-wide.
    unsafe impl Sync for PidEventPoster {}
    unsafe impl Send for PidEventPoster {}

    static SAVED_FOCUS_PID: Mutex<Option<i32>> = Mutex::new(None);

    fn pid_poster() -> &'static PidEventPoster {
        static POSTER: std::sync::OnceLock<PidEventPoster> = std::sync::OnceLock::new();
        POSTER.get_or_init(|| unsafe {
            let lib = dlopen(c"/System/Library/PrivateFrameworks/SkyLight.framework/SkyLight".as_ptr(), RTLD_LAZY | RTLD_LOCAL);
            let resolve = |name: &CStr| -> *mut c_void {
                if !lib.is_null() {
                    let sym = dlsym(lib, name.as_ptr());
                    if !sym.is_null() {
                        return sym;
                    }
                }
                dlsym(RTLD_DEFAULT, name.as_ptr())
            };
            let resolve_any = |names: &[&CStr]| -> *mut c_void {
                for name in names {
                    let sym = resolve(name);
                    if !sym.is_null() {
                        return sym;
                    }
                }
                ptr::null_mut()
            };
            let p_post = resolve(c"SLEventPostToPid");
            let p_loc = resolve(c"CGEventSetWindowLocation");
            let p_field = resolve(c"SLEventSetIntegerValueField");
            let p_cid = resolve(c"CGSMainConnectionID");
            let p_owner = resolve(c"SLSGetWindowOwner");
            let p_cpsn = resolve(c"SLSGetConnectionPSN");
            let p_front = resolve_any(&[c"SLPSSetFrontProcessWithOptions", c"_SLPSSetFrontProcessWithOptions"]);
            let p_rec = resolve(c"SLPSPostEventRecordTo");
            let p_pid = resolve(c"GetProcessForPID");
            let p_get_front = resolve_any(&[c"_SLPSGetFrontProcess", c"SLPSGetFrontProcess"]);
            let p_proc_pid = resolve(c"GetProcessPID");
            PidEventPoster {
                post_to_pid: (!p_post.is_null()).then(|| std::mem::transmute::<*mut c_void, PostToPidFn>(p_post)),
                set_window_location: (!p_loc.is_null()).then(|| std::mem::transmute::<*mut c_void, SetWindowLocationFn>(p_loc)),
                set_integer_field: (!p_field.is_null()).then(|| std::mem::transmute::<*mut c_void, SetIntegerFieldFn>(p_field)),
                connection_id: (!p_cid.is_null()).then(|| std::mem::transmute::<*mut c_void, ConnectionIdFn>(p_cid)),
                window_owner: (!p_owner.is_null()).then(|| std::mem::transmute::<*mut c_void, WindowOwnerFn>(p_owner)),
                connection_psn: (!p_cpsn.is_null()).then(|| std::mem::transmute::<*mut c_void, ConnectionPsnFn>(p_cpsn)),
                set_front_process: (!p_front.is_null()).then(|| std::mem::transmute::<*mut c_void, SetFrontProcessFn>(p_front)),
                post_event_record: (!p_rec.is_null()).then(|| std::mem::transmute::<*mut c_void, PostEventRecordFn>(p_rec)),
                process_for_pid: (!p_pid.is_null()).then(|| std::mem::transmute::<*mut c_void, ProcessForPidFn>(p_pid)),
                get_front_process: (!p_get_front.is_null()).then(|| std::mem::transmute::<*mut c_void, GetFrontProcessFn>(p_get_front)),
                process_pid: (!p_proc_pid.is_null()).then(|| std::mem::transmute::<*mut c_void, ProcessPidFn>(p_proc_pid)),
            }
        })
    }

    impl PidEventPoster {
        /// Queries WindowServer's real-time front PID without NSWorkspace's runloop-cached activation state.
        fn front_pid(&self) -> Option<i32> {
            let (Some(get_front), Some(proc_pid)) = (self.get_front_process, self.process_pid) else {
                return None;
            };
            let mut psn = [0u8; 8];
            let mut pid = 0i32;
            unsafe {
                if get_front(psn.as_mut_ptr()) == 0 && proc_pid(psn.as_ptr(), &mut pid) == 0 && pid > 0 {
                    Some(pid)
                } else {
                    None
                }
            }
        }
        fn key_window_record(wid: u32, kind: u8) -> [u8; 0xF8] {
            let mut rec = [0u8; 0xF8];
            rec[0x04] = 0xF8;
            rec[0x08] = kind;
            rec[0x3A] = 0x10;
            rec[0x3C..0x40].copy_from_slice(&wid.to_le_bytes());
            rec[0x20..0x30].fill(0xFF);
            rec
        }

        fn resolve_psn(&self, pid: i32, wid: u32) -> Option<[u8; 8]> {
            let mut psn = [0u8; 8];
            let mut resolved = false;
            unsafe {
                if let (Some(cid_fn), Some(owner_fn), Some(cpsn_fn)) = (self.connection_id, self.window_owner, self.connection_psn) {
                    let mut owner: u32 = 0;
                    if owner_fn(cid_fn(), wid, &mut owner) == 0 && owner != 0 {
                        resolved = cpsn_fn(owner, psn.as_mut_ptr()) == 0;
                    }
                }
                if !resolved {
                    if let Some(pid_fn) = self.process_for_pid {
                        resolved = pid_fn(pid, psn.as_mut_ptr()) == 0;
                    }
                }
            }
            resolved.then_some(psn)
        }

        /// Brings all windows of `pid` above other normal windows via SkyLight `kCPSAllWindows` (0x100).
        fn bring_all_windows_front(&self, pid: i32, wid: u32) -> bool {
            const K_CPS_ALL_WINDOWS: u32 = 0x100;
            let Some(set_front) = self.set_front_process else {
                return false;
            };
            let Some(psn) = self.resolve_psn(pid, wid) else {
                return false;
            };
            unsafe { set_front(psn.as_ptr(), 0, K_CPS_ALL_WINDOWS) == 0 }
        }

        /// Makes `wid` the exact key/main window of `pid` via SkyLight SPI (dsh `ExactWindowFocus.swift`)
        /// without raising it above OhMyGame, switching Spaces, or touching the cursor.
        fn exact_focus(&self, pid: i32, wid: u32) -> bool {
            const K_CPS_USER_GENERATED: u32 = 0x200;
            let (Some(set_front), Some(post_rec)) = (self.set_front_process, self.post_event_record) else {
                return false;
            };
            let Some(psn) = self.resolve_psn(pid, wid) else {
                return false;
            };
            unsafe {
                if set_front(psn.as_ptr(), wid, K_CPS_USER_GENERATED) != 0 {
                    return false;
                }
                let rec_key = Self::key_window_record(wid, 0x01);
                let rec_main = Self::key_window_record(wid, 0x02);
                post_rec(psn.as_ptr(), rec_key.as_ptr()) == 0 && post_rec(psn.as_ptr(), rec_main.as_ptr()) == 0
            }
        }

        fn stamp_window(&self, ev: CGEventRef, pid: i32, wid: u32, local_x: f64, local_y: f64) {
            // SAFETY: Stamps window-local coordinates and SkyLight target PID/window ID fields (40, 51, 91, 92).
            unsafe {
                if let Some(set_loc) = self.set_window_location {
                    set_loc(ev, local_x, local_y);
                }
                if let Some(set_field) = self.set_integer_field {
                    set_field(ev, SL_FIELD_TARGET_PID, i64::from(pid));
                    set_field(ev, SL_FIELD_WINDOW_UNDER_POINTER, i64::from(wid));
                    set_field(ev, SL_FIELD_WINDOW_UNDER_POINTER_CAN_HANDLE, i64::from(wid));
                    set_field(ev, SL_FIELD_WINDOW_ID_EXTRA, i64::from(wid));
                }
            }
        }

        fn stamp_field(&self, ev: CGEventRef, field: u32, value: i64) {
            unsafe {
                if let Some(set_field) = self.set_integer_field {
                    set_field(ev, field, value);
                } else {
                    CGEventSetIntegerValueField(ev, field, value);
                }
            }
        }

        fn post(&self, ev: CGEventRef, pid: i32) {
            // SAFETY: Sets monotonic uptime timestamp and target PID, then delivers directly to `pid` without touching HID state.
            unsafe {
                CGEventSetTimestamp(ev, clock_gettime_nsec_np(CLOCK_UPTIME_RAW));
                CGEventSetIntegerValueField(ev, K_CG_EVENT_TARGET_UNIX_PROCESS_ID, i64::from(pid));
                if let Some(post_fn) = self.post_to_pid {
                    post_fn(pid, ev);
                } else {
                    CGEventPostToPid(pid, ev);
                }
            }
        }
    }

    fn restore_frontmost_pid(prev_pid: i32, expected_current_pid: i32) {
        // Respect user focus switches (dsh `userSwitched()` guard): only restore if our target is still frontmost.
        if frontmost_pid() != expected_current_pid {
            return;
        }
        let poster = pid_poster();
        if let Some(prev_win) = enumerate_windows_opts(true, true).into_iter().find(|r| r.pid == prev_pid) {
            let _ = poster.exact_focus(prev_pid, prev_win.wid);
        }
        // Also nudge AppKit so host apps (e.g. Tauri WKWebView) immediately receive DidBecomeActive and accept the next 1st click.
        autoreleasepool(|_| unsafe {
            let app_cls = class!(NSRunningApplication);
            let app: *mut AnyObject = msg_send![app_cls, runningApplicationWithProcessIdentifier: prev_pid];
            if !app.is_null() {
                let _: bool = msg_send![app, activateWithOptions: 2usize];
            }
        });
    }

    fn ensure_target_key_window(pid: i32, wid: u32) -> Option<i32> {
        let cur = frontmost_pid();
        if cur == pid {
            return None;
        }
        let poster = pid_poster();
        if !poster.exact_focus(pid, wid) {
            // Never call activateWithOptions on a behind-host staged window (it would raise the game in front of OhMyGame).
            let is_staged = STAGED_OFFSCREEN
                .lock()
                .ok()
                .and_then(|g| g.as_ref().map(|m| m.contains_key(&format!("mac:{wid}"))))
                .unwrap_or(false);
            if !is_staged {
                autoreleasepool(|_| unsafe {
                    let app_cls = class!(NSRunningApplication);
                    let app: *mut AnyObject = msg_send![app_cls, runningApplicationWithProcessIdentifier: pid];
                    if !app.is_null() {
                        let _: bool = msg_send![app, activateWithOptions: 2usize];
                    }
                });
            }
        }
        // Brief settle so AppKit / SDL2 registers `windowDidBecomeKey:` before the first mouseDown arrives.
        std::thread::sleep(Duration::from_millis(40));
        (cur > 0).then_some(cur)
    }

    fn agent_event_source() -> CfOwned {
        // SAFETY: CombinedSessionState (0) matches dsh's `CGEventSource.agentInput()` for PID-routed events.
        CfOwned(unsafe { CGEventSourceCreate(K_CG_EVENT_SOURCE_COMBINED_SESSION) })
    }

    #[allow(clippy::too_many_arguments)]
    fn post_window_mouse(
        pid: i32,
        wid: u32,
        event_type: u32,
        screen_pt: CGPoint,
        local_x: f64,
        local_y: f64,
        button: u32,
        click_state: i64,
        subtype: i64,
        event_number: Option<i64>,
        delta: Option<(i64, i64)>,
    ) {
        let src = agent_event_source();
        let poster = pid_poster();
        // SAFETY: Creates a window-stamped CGEvent and posts it directly to `pid` (zero cursor warp, zero HID tap).
        unsafe {
            let ev = CGEventCreateMouseEvent(src.0, event_type, screen_pt, button);
            if !ev.is_null() {
                poster.stamp_window(ev, pid, wid, local_x, local_y);
                poster.stamp_field(ev, SL_FIELD_CLICK_STATE, click_state);
                poster.stamp_field(ev, SL_FIELD_BUTTON_NUMBER, i64::from(button));
                poster.stamp_field(ev, SL_FIELD_SUBTYPE, subtype);
                CGEventSetIntegerValueField(ev, K_CG_MOUSE_EVENT_CLICK_STATE, click_state);
                if let Some(num) = event_number {
                    CGEventSetIntegerValueField(ev, K_CG_MOUSE_EVENT_NUMBER, num);
                }
                if let Some((dx, dy)) = delta {
                    CGEventSetIntegerValueField(ev, K_CG_MOUSE_EVENT_DELTA_X, dx);
                    CGEventSetIntegerValueField(ev, K_CG_MOUSE_EVENT_DELTA_Y, dy);
                }
                poster.post(ev, pid);
                CFRelease(ev.cast());
            }
        }
    }

    fn post_pid_key(pid: i32, keycode: u16, down: bool, flags: u64) {
        let src = agent_event_source();
        let poster = pid_poster();
        // SAFETY: Creates a private keyboard CGEvent and delivers it directly to `pid` without stealing focus.
        unsafe {
            let ev = CGEventCreateKeyboardEvent(src.0, keycode, down);
            if !ev.is_null() {
                CGEventSetFlags(ev, flags);
                poster.post(ev, pid);
                CFRelease(ev.cast());
            }
        }
    }

    fn modifier_flag(key: &str) -> u64 {
        match key {
            "Shift" | "ShiftLeft" | "ShiftRight" => K_CG_EVENT_FLAG_MASK_SHIFT,
            "Control" | "Ctrl" | "ControlLeft" | "ControlRight" => K_CG_EVENT_FLAG_MASK_CONTROL,
            "Alt" | "Option" | "AltLeft" | "AltRight" => K_CG_EVENT_FLAG_MASK_ALTERNATE,
            "Meta" | "Command" | "Super" | "MetaLeft" | "MetaRight" => K_CG_EVENT_FLAG_MASK_COMMAND,
            _ => 0,
        }
    }

    pub fn perform_act(window_id: &str, op: &Value) -> Result<Value, String> {
        let Some(wid) = parse_window_id(window_id, "mac:").and_then(|v| u32::try_from(v).ok()) else {
            return Err(format!("Invalid macOS window id: {window_id}"));
        };
        let row = single_window_snapshot(wid, true, false)
            .ok_or_else(|| "WINDOW_CHANGED: target window is no longer visible".to_owned())?;
        let kind = op.get("kind").and_then(Value::as_str).unwrap_or("");
        let clamp_local = |x: f64, y: f64| -> (f64, f64, CGPoint) {
            let lx = x.clamp(0.0, (row.bounds.size.width - 1.0).max(0.0));
            let ly = y.clamp(0.0, (row.bounds.size.height - 1.0).max(0.0));
            (lx, ly, CGPoint { x: row.bounds.origin.x + lx, y: row.bounds.origin.y + ly })
        };
        let button_code = match op.get("button").and_then(Value::as_str).unwrap_or("left") {
            "right" => (K_CG_EVENT_RIGHT_MOUSE_DOWN, K_CG_EVENT_RIGHT_MOUSE_UP, K_CG_MOUSE_BUTTON_RIGHT),
            "middle" => (K_CG_EVENT_OTHER_MOUSE_DOWN, K_CG_EVENT_OTHER_MOUSE_UP, K_CG_MOUSE_BUTTON_CENTER),
            _ => (K_CG_EVENT_LEFT_MOUSE_DOWN, K_CG_EVENT_LEFT_MOUSE_UP, K_CG_MOUSE_BUTTON_LEFT),
        };

        // All mouse/scroll/keyboard delivery uses dsh's SkyLight PIDEventPoster + ExactWindowFocus (zero cursor warp, zero HID tap).
        let keep_focus = op.get("keepFocus").and_then(Value::as_bool).unwrap_or(false);
        let restore_focus_flag = op.get("restoreFocus").and_then(Value::as_bool).unwrap_or(false);
        let needs_key = matches!(kind, "click" | "mousedown" | "drag" | "press" | "type");
        let batch_has_saved = SAVED_FOCUS_PID.lock().ok().and_then(|g| *g).is_some();
        let transient_prev = if needs_key {
            let prev = ensure_target_key_window(row.pid, wid);
            if keep_focus && !batch_has_saved {
                if let (Some(p), Ok(mut g)) = (prev, SAVED_FOCUS_PID.lock()) {
                    *g = Some(p);
                }
                None
            } else if batch_has_saved {
                None
            } else {
                prev
            }
        } else {
            None
        };

        match kind {
            "focus" => {
                activate_pid(row.pid, &row.title);
            }
            "focus_begin" => {
                if let Some(prev) = ensure_target_key_window(row.pid, wid) {
                    if let Ok(mut g) = SAVED_FOCUS_PID.lock() {
                        if g.is_none() {
                            *g = Some(prev);
                        }
                    }
                }
            }
            "focus_end" => {
                let prev = SAVED_FOCUS_PID.lock().ok().and_then(|mut g| g.take());
                if let Some(prev_pid) = prev {
                    restore_frontmost_pid(prev_pid, row.pid);
                }
            }
            "click" => {
                let (lx, ly, pt) = clamp_local(
                    op.get("x").and_then(Value::as_f64).unwrap_or(row.bounds.size.width / 2.0),
                    op.get("y").and_then(Value::as_f64).unwrap_or(row.bounds.size.height / 2.0),
                );
                let num_move = (button_code.2 == K_CG_MOUSE_BUTTON_LEFT).then_some(2);
                let num_click = (button_code.2 == K_CG_MOUSE_BUTTON_LEFT).then_some(3);
                // Give 60fps/30fps game engine UIs 2+ frames to process hover hit-testing and 3 frames for press/release.
                post_window_mouse(row.pid, wid, K_CG_EVENT_MOUSE_MOVED, pt, lx, ly, K_CG_MOUSE_BUTTON_LEFT, 0, 3, num_move, None);
                std::thread::sleep(Duration::from_millis(35));
                post_window_mouse(row.pid, wid, button_code.0, pt, lx, ly, button_code.2, 1, 3, num_click, None);
                std::thread::sleep(Duration::from_millis(50));
                post_window_mouse(row.pid, wid, button_code.1, pt, lx, ly, button_code.2, 1, 3, num_click, None);
            }
            "mousemove" => {
                let (lx, ly, pt) = clamp_local(
                    op.get("x").and_then(Value::as_f64).unwrap_or(0.0),
                    op.get("y").and_then(Value::as_f64).unwrap_or(0.0),
                );
                let dragging = op.get("dragging").and_then(Value::as_bool).unwrap_or(false);
                let ev_type = if dragging { K_CG_EVENT_LEFT_MOUSE_DRAGGED } else { K_CG_EVENT_MOUSE_MOVED };
                post_window_mouse(row.pid, wid, ev_type, pt, lx, ly, K_CG_MOUSE_BUTTON_LEFT, i64::from(dragging), 3, None, None);
            }
            "mousedown" => {
                let (lx, ly, pt) = clamp_local(
                    op.get("x").and_then(Value::as_f64).unwrap_or(row.bounds.size.width / 2.0),
                    op.get("y").and_then(Value::as_f64).unwrap_or(row.bounds.size.height / 2.0),
                );
                post_window_mouse(row.pid, wid, K_CG_EVENT_MOUSE_MOVED, pt, lx, ly, K_CG_MOUSE_BUTTON_LEFT, 0, 3, Some(2), None);
                std::thread::sleep(Duration::from_millis(25));
                post_window_mouse(row.pid, wid, button_code.0, pt, lx, ly, button_code.2, 1, 3, Some(3), None);
            }
            "mouseup" => {
                let (lx, ly, pt) = clamp_local(
                    op.get("x").and_then(Value::as_f64).unwrap_or(row.bounds.size.width / 2.0),
                    op.get("y").and_then(Value::as_f64).unwrap_or(row.bounds.size.height / 2.0),
                );
                post_window_mouse(row.pid, wid, button_code.1, pt, lx, ly, button_code.2, 1, 3, Some(3), None);
                if restore_focus_flag {
                    if let Some(prev_pid) = SAVED_FOCUS_PID.lock().ok().and_then(|mut g| g.take()) {
                        restore_frontmost_pid(prev_pid, row.pid);
                    }
                }
            }
            "wheel" => {
                let (lx, ly, pt) = clamp_local(
                    op.get("x").and_then(Value::as_f64).unwrap_or(row.bounds.size.width / 2.0),
                    op.get("y").and_then(Value::as_f64).unwrap_or(row.bounds.size.height / 2.0),
                );
                post_window_mouse(row.pid, wid, K_CG_EVENT_MOUSE_MOVED, pt, lx, ly, K_CG_MOUSE_BUTTON_LEFT, 0, 3, None, None);
                let raw_delta = -(op.get("deltaY").and_then(Value::as_f64).unwrap_or(0.0));
                let lines = (raw_delta / 24.0).round().clamp(-10.0, 10.0) as i32;
                let lines = if lines == 0 && raw_delta.abs() > 0.1 {
                    if raw_delta > 0.0 { 1 } else { -1 }
                } else {
                    lines
                };
                let src = agent_event_source();
                let poster = pid_poster();
                // SAFETY: Stamps window-local scroll event and posts directly to `row.pid`.
                unsafe {
                    let ev = CGEventCreateScrollWheelEvent(src.0, 1, 1, lines);
                    if !ev.is_null() {
                        CGEventSetLocation(ev, pt);
                        CGEventSetFlags(ev, 0);
                        poster.stamp_window(ev, row.pid, wid, lx, ly);
                        poster.post(ev, row.pid);
                        CFRelease(ev.cast());
                    }
                }
            }
            "drag" => {
                let x1 = op.get("x1").and_then(Value::as_f64).unwrap_or(0.0);
                let y1 = op.get("y1").and_then(Value::as_f64).unwrap_or(0.0);
                let x2 = op.get("x2").and_then(Value::as_f64).unwrap_or(x1);
                let y2 = op.get("y2").and_then(Value::as_f64).unwrap_or(y1);
                let (lx1, ly1, start) = clamp_local(x1, y1);
                // Match dsh's `WindowPointerInput.drag` window-directed route: subtype=0, 16 steps across smooth path.
                post_window_mouse(row.pid, wid, K_CG_EVENT_LEFT_MOUSE_DOWN, start, lx1, ly1, K_CG_MOUSE_BUTTON_LEFT, 1, 0, None, None);
                std::thread::sleep(Duration::from_millis(16));
                let steps = 16;
                let mut prev = start;
                for i in 1..=steps {
                    let t = f64::from(i) / f64::from(steps);
                    let (lx, ly, pt) = clamp_local(x1 + (x2 - x1) * t, y1 + (y2 - y1) * t);
                    let ddx = (pt.x - prev.x).round() as i64;
                    let ddy = (pt.y - prev.y).round() as i64;
                    prev = pt;
                    post_window_mouse(row.pid, wid, K_CG_EVENT_LEFT_MOUSE_DRAGGED, pt, lx, ly, K_CG_MOUSE_BUTTON_LEFT, 1, 0, None, Some((ddx, ddy)));
                    std::thread::sleep(Duration::from_millis(16));
                }
                let (lx2, ly2, end) = clamp_local(x2, y2);
                std::thread::sleep(Duration::from_millis(40));
                post_window_mouse(row.pid, wid, K_CG_EVENT_LEFT_MOUSE_UP, end, lx2, ly2, K_CG_MOUSE_BUTTON_LEFT, 1, 0, None, None);
            }
            "move_rel" => {
                let dx = op.get("dx").and_then(Value::as_f64).unwrap_or(0.0);
                let dy = op.get("dy").and_then(Value::as_f64).unwrap_or(0.0);
                let steps = op.get("steps").and_then(Value::as_u64).unwrap_or(6).clamp(1, 30);
                let (cx, cy, center) = clamp_local(row.bounds.size.width / 2.0, row.bounds.size.height / 2.0);
                let step_dx = (dx / steps as f64).round() as i64;
                let step_dy = (dy / steps as f64).round() as i64;
                for _ in 0..steps {
                    post_window_mouse(row.pid, wid, K_CG_EVENT_MOUSE_MOVED, center, cx, cy, K_CG_MOUSE_BUTTON_LEFT, 0, 0, None, Some((step_dx, step_dy)));
                    std::thread::sleep(Duration::from_millis(12));
                }
            }
            "press" => {
                let keys: Vec<&str> = op
                    .get("keys")
                    .and_then(Value::as_array)
                    .map(|arr| arr.iter().filter_map(Value::as_str).collect())
                    .unwrap_or_default();
                let mut flags = 0u64;
                for k in &keys {
                    flags |= modifier_flag(k);
                }
                for k in &keys {
                    if let Some(code) = macos_keycode(k) {
                        post_pid_key(row.pid, code, true, flags);
                    }
                }
                std::thread::sleep(Duration::from_millis(36));
                for k in keys.iter().rev() {
                    if let Some(code) = macos_keycode(k) {
                        post_pid_key(row.pid, code, false, 0);
                    }
                }
            }
            "keydown" => {
                if let Some(k) = op.get("key").and_then(Value::as_str) {
                    if let Some(code) = macos_keycode(k) {
                        post_pid_key(row.pid, code, true, modifier_flag(k));
                    }
                }
            }
            "keyup" => {
                if let Some(k) = op.get("key").and_then(Value::as_str) {
                    if let Some(code) = macos_keycode(k) {
                        post_pid_key(row.pid, code, false, 0);
                    }
                }
            }
            "type" => {
                let src = agent_event_source();
                let poster = pid_poster();
                if let Some(text) = op.get("text").and_then(Value::as_str) {
                    for ch in text.chars() {
                        let mut utf16 = [0u16; 2];
                        let encoded = ch.encode_utf16(&mut utf16);
                        // SAFETY: Posts unicode keydown/keyup directly to `row.pid` via private CGEventSource.
                        unsafe {
                            let down = CGEventCreateKeyboardEvent(src.0, 0, true);
                            if !down.is_null() {
                                CGEventKeyboardSetUnicodeString(down, encoded.len(), encoded.as_ptr());
                                poster.post(down, row.pid);
                                CFRelease(down.cast());
                            }
                            let up = CGEventCreateKeyboardEvent(src.0, 0, false);
                            if !up.is_null() {
                                CGEventKeyboardSetUnicodeString(up, encoded.len(), encoded.as_ptr());
                                poster.post(up, row.pid);
                                CFRelease(up.cast());
                            }
                        }
                        std::thread::sleep(Duration::from_millis(8));
                    }
                }
            }
            other => return Err(format!("Unsupported native action: {other}")),
        }

        if let Some(prev_pid) = transient_prev {
            std::thread::sleep(Duration::from_millis(15));
            restore_frontmost_pid(prev_pid, row.pid);
        }

        Ok(json!({
            "ok": true,
            "bounds": {
                "x": row.bounds.origin.x.round(),
                "y": row.bounds.origin.y.round(),
                "width": row.bounds.size.width.round(),
                "height": row.bounds.size.height.round(),
            }
        }))
    }

    #[cfg(test)]
    pub fn verify_imageio_options_dict() -> bool {
        let q_val = 0.75f64;
        let max_px = 640.0f64;
        // SAFETY: Creates a CFDictionary using real ImageIO CFString keys and CFType callbacks, then queries it by a fresh CFString copy.
        unsafe {
            let q_num = CfOwned(CFNumberCreate(ptr::null(), K_CF_NUMBER_FLOAT64_TYPE, (&q_val as *const f64).cast()));
            let max_num = CfOwned(CFNumberCreate(ptr::null(), K_CF_NUMBER_FLOAT64_TYPE, (&max_px as *const f64).cast()));
            let keys = [kCGImageDestinationLossyCompressionQuality, kCGImageDestinationImageMaxPixelSize];
            let vals = [q_num.0, max_num.0];
            let dict = CfOwned(CFDictionaryCreate(
                ptr::null(),
                keys.as_ptr(),
                vals.as_ptr(),
                keys.len() as isize,
                ptr::addr_of!(kCFTypeDictionaryKeyCallBacks),
                ptr::addr_of!(kCFTypeDictionaryValueCallBacks),
            ));
            if dict.0.is_null() {
                return false;
            }
            let lookup_q = cf_str("kCGImageDestinationLossyCompressionQuality");
            let lookup_max = cf_str("kCGImageDestinationImageMaxPixelSize");
            !CFDictionaryGetValue(dict.0, lookup_q.0).is_null() && !CFDictionaryGetValue(dict.0, lookup_max.0).is_null()
        }
    }
}

#[cfg(not(target_os = "macos"))]
mod platform {
    use serde_json::{json, Value};

    pub fn permissions() -> Value {
        json!({
            "platform": std::env::consts::OS,
            "available": false,
            "screenRecording": false,
            "accessibility": false,
            "detail": "Native window playtesting is currently supported on macOS.",
        })
    }

    pub fn list_windows() -> Result<Vec<Value>, String> {
        Ok(Vec::new())
    }

    pub fn stage_offscreen(_window_id: &str) -> Result<Value, String> {
        Ok(json!({ "staged": false }))
    }

    pub fn unstage_offscreen(_window_id: &str) -> Result<Value, String> {
        Ok(json!({ "ok": true }))
    }

    pub fn cleanup_offscreen() {}

    pub fn watch_and_stage(_app_pattern: &str, _timeout_ms: u64) -> Result<Value, String> {
        Ok(json!({ "window": Value::Null, "staged": false }))
    }

    pub fn window_info(_window_id: &str) -> Result<Value, String> {
        Ok(Value::Null)
    }

    pub fn capture_window(
        _window_id: &str,
        _quality: u8,
        _max_long_edge: Option<usize>,
        _max_bytes: Option<usize>,
        _since_seq: Option<u64>,
    ) -> Result<Value, String> {
        Err("Native window playtesting is not supported on this platform.".to_owned())
    }

    pub fn input_idle_ms(_scope: &str) -> u64 {
        10_000
    }

    pub fn perform_act(_window_id: &str, _op: &Value) -> Result<Value, String> {
        Err("Native window playtesting is not supported on this platform.".to_owned())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn base64_encoder_matches_standard_vectors() {
        assert_eq!(encode_base64(b""), "");
        assert_eq!(encode_base64(b"f"), "Zg==");
        assert_eq!(encode_base64(b"fo"), "Zm8=");
        assert_eq!(encode_base64(b"foo"), "Zm9v");
        assert_eq!(encode_base64(b"foobar"), "Zm9vYmFy");
    }

    #[test]
    fn window_id_parser_handles_prefixed_and_bare_ids() {
        assert_eq!(parse_window_id("mac:4242", "mac:"), Some(4242));
        assert_eq!(parse_window_id("4242", "mac:"), Some(4242));
        assert_eq!(parse_window_id("win:65536", "win:"), Some(65536));
        assert_eq!(parse_window_id("mac:abc", "mac:"), None);
    }

    #[test]
    fn macos_keycode_maps_game_controls() {
        assert_eq!(macos_keycode("Space"), Some(0x31));
        assert_eq!(macos_keycode("ArrowLeft"), Some(0x7B));
        assert_eq!(macos_keycode("ArrowRight"), Some(0x7C));
        assert_eq!(macos_keycode("Enter"), Some(0x24));
        assert_eq!(macos_keycode("w"), Some(0x0D));
        assert_eq!(macos_keycode("Escape"), Some(0x35));
        assert_eq!(macos_keycode("UnknownGameKey"), None);
    }

    #[test]
    fn stdio_protocol_handles_permissions_and_unknown_commands() {
        let reply: Value = serde_json::from_str(&handle_request_line(r#"{"id":7,"cmd":"permissions"}"#)).unwrap();
        assert_eq!(reply["id"], 7);
        assert_eq!(reply["ok"], true);
        assert!(reply["data"]["platform"].is_string());

        let unknown: Value = serde_json::from_str(&handle_request_line(r#"{"id":9,"cmd":"nope"}"#)).unwrap();
        assert_eq!(unknown["id"], 9);
        assert_eq!(unknown["ok"], false);
        assert!(unknown["error"].as_str().unwrap().contains("Unknown"));
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn macos_imageio_options_dictionary_matches_keys_by_cf_equality() {
        assert!(platform::verify_imageio_options_dict());
    }
}

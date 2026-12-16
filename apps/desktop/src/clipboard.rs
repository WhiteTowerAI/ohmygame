//! Native file clipboard reader (macOS `NSFilenamesPboardType`, Windows `CF_HDROP`).
//! WebViews do not expose arbitrary files copied from Finder / Explorer in `clipboardData.files`;
//! the shell reads regular copied files directly from an active, focused window and enforces strict
//! count and streaming byte limits while reading from validated file handles.
//! The same pasteboard read on macOS's drag pasteboard tells the page where a folder it was just dropped is.

use std::collections::HashSet;
use std::fs::{self, File};
use std::io::Read;
use std::path::{Path, PathBuf};
use std::time::UNIX_EPOCH;
#[cfg(target_os = "macos")]
use tauri::Manager;

const MAX_FILES: usize = 50;
const MAX_FILE_BYTES: u64 = 20 * 1024 * 1024;
const MAX_TOTAL_BYTES: u64 = 50 * 1024 * 1024;

/// Reads individual regular files copied in Finder / File Explorer into JSON payloads (`name`, `lastModified`, `base64`).
/// Requires the caller's window to be visible and focused (a hidden window cannot silently inspect copied disk files).
/// Returns an empty array when the clipboard holds text, an image, directories only, or nothing mapping to disk files.
#[tauri::command]
pub async fn read_clipboard_files(webview: tauri::Webview) -> Result<serde_json::Value, String> {
    crate::require_page(&webview)?;
    let window = webview.window();
    if !window.is_visible().unwrap_or(false) || !window.is_focused().unwrap_or(false) {
        return Ok(serde_json::Value::Array(Vec::new()));
    }
    #[cfg(target_os = "macos")]
    let app = webview.app_handle().clone();
    tauri::async_runtime::spawn_blocking(move || {
        #[cfg(target_os = "macos")]
        let paths = {
            let (tx, rx) = std::sync::mpsc::sync_channel(1);
            app.run_on_main_thread(move || {
                let _ = tx.send(native_clipboard_paths(false));
            })
            .map_err(|cause| cause.to_string())?;
            rx.recv().unwrap_or_default()
        };
        #[cfg(not(target_os = "macos"))]
        let paths = native_clipboard_paths(false);
        if paths.is_empty() {
            return Ok(serde_json::Value::Array(Vec::new()));
        }
        collect_clipboard_files(&paths)
    })
    .await
    .map_err(|cause| cause.to_string())?
}

/// The folders in the drag that was just dropped on the page, by their paths: WebKit gives a page a dropped folder's
/// name and files but not where it is, and a folder sent to an agent stays where it is. macOS only (its drag
/// pasteboard); empty elsewhere or in a hidden window, and the page then packs the folder itself.
#[tauri::command]
pub async fn dropped_folders(webview: tauri::Webview) -> Result<Vec<String>, String> {
    crate::require_page(&webview)?;
    if !webview.window().is_visible().unwrap_or(false) {
        return Ok(Vec::new());
    }
    #[cfg(target_os = "macos")]
    {
        let (tx, rx) = std::sync::mpsc::sync_channel(1);
        webview
            .app_handle()
            .run_on_main_thread(move || {
                let _ = tx.send(native_clipboard_paths(true));
            })
            .map_err(|cause| cause.to_string())?;
        let paths = tauri::async_runtime::spawn_blocking(move || rx.recv().unwrap_or_default()).await.map_err(|cause| cause.to_string())?;
        Ok(paths.into_iter().filter(|path| path.is_dir()).filter_map(|path| path.to_str().map(str::to_owned)).collect())
    }
    #[cfg(not(target_os = "macos"))]
    Ok(Vec::new())
}

fn read_regular_file_bounded(path: &Path, remaining_total: u64) -> Result<Option<(Vec<u8>, u64)>, String> {
    let link_meta = fs::symlink_metadata(path).map_err(|cause| cause.to_string())?;
    if link_meta.file_type().is_symlink() || !link_meta.is_file() {
        return Ok(None);
    }
    let file = open_no_follow(path).map_err(|cause| cause.to_string())?;
    let meta = file.metadata().map_err(|cause| cause.to_string())?;
    if !meta.is_file() {
        return Ok(None);
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        if meta.dev() != link_meta.dev() || meta.ino() != link_meta.ino() {
            return Err("A copied file changed while reading. Copy it again.".to_owned());
        }
    }
    if meta.len() > MAX_FILE_BYTES {
        return Err("A pasted file cannot exceed 20 MB.".to_owned());
    }
    let limit = MAX_FILE_BYTES.min(remaining_total);
    let mut bytes = Vec::new();
    file.take(limit.saturating_add(1))
        .read_to_end(&mut bytes)
        .map_err(|cause| cause.to_string())?;
    if bytes.len() as u64 > MAX_FILE_BYTES {
        return Err("A pasted file cannot exceed 20 MB.".to_owned());
    }
    if bytes.len() as u64 > remaining_total {
        return Err("Pasted files cannot exceed 50 MB in total.".to_owned());
    }
    let last_modified = meta
        .modified()
        .ok()
        .and_then(|time| time.duration_since(UNIX_EPOCH).ok())
        .map_or(0, |duration| duration.as_millis() as u64);
    Ok(Some((bytes, last_modified)))
}

fn open_no_follow(path: &Path) -> std::io::Result<File> {
    #[cfg(target_os = "macos")]
    {
        use std::os::unix::fs::OpenOptionsExt;
        const O_NOFOLLOW: i32 = 0x0100;
        fs::OpenOptions::new().read(true).custom_flags(O_NOFOLLOW).open(path)
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        File::open(path)
    }
    #[cfg(not(unix))]
    {
        File::open(path)
    }
}

fn collect_clipboard_files(paths: &[PathBuf]) -> Result<serde_json::Value, String> {
    let mut seen = HashSet::new();
    let mut total_bytes: u64 = 0;
    let mut out = Vec::new();

    for raw in paths {
        if !raw.is_absolute() || !seen.insert(raw.clone()) {
            continue;
        }
        let Some(name) = raw.file_name().and_then(|each| each.to_str()) else {
            continue;
        };
        if out.len() >= MAX_FILES {
            return Err("Paste at most 50 files at a time.".to_owned());
        }
        let remaining = MAX_TOTAL_BYTES.saturating_sub(total_bytes);
        let Some((bytes, last_modified)) = read_regular_file_bounded(raw, remaining)? else {
            continue;
        };
        total_bytes = total_bytes.saturating_add(bytes.len() as u64);
        out.push(serde_json::json!({
            "name": name,
            "lastModified": last_modified,
            "base64": encode_base64(&bytes),
        }));
    }
    Ok(serde_json::Value::Array(out))
}

fn encode_base64(input: &[u8]) -> String {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(input.len().div_ceil(3) * 4);
    for chunk in input.chunks(3) {
        let b0 = u32::from(chunk[0]);
        let b1 = if chunk.len() > 1 { u32::from(chunk[1]) } else { 0 };
        let b2 = if chunk.len() > 2 { u32::from(chunk[2]) } else { 0 };
        let triple = (b0 << 16) | (b1 << 8) | b2;
        out.push(TABLE[((triple >> 18) & 0x3f) as usize] as char);
        out.push(TABLE[((triple >> 12) & 0x3f) as usize] as char);
        out.push(if chunk.len() > 1 { TABLE[((triple >> 6) & 0x3f) as usize] as char } else { '=' });
        out.push(if chunk.len() > 2 { TABLE[(triple & 0x3f) as usize] as char } else { '=' });
    }
    out
}

/// The paths on the general pasteboard, or with `drag` on the one the last drag carried (`NSPasteboardNameDrag`).
#[cfg(target_os = "macos")]
fn native_clipboard_paths(drag: bool) -> Vec<PathBuf> {
    use std::ffi::{CStr, CString};
    use objc2::runtime::AnyObject;
    use objc2::{class, msg_send};

    unsafe {
        let pasteboard: *mut AnyObject = if drag {
            let name = CString::new("Apple CFPasteboard drag").expect("static string");
            let ns_name: *mut AnyObject = msg_send![class!(NSString), stringWithUTF8String: name.as_ptr()];
            msg_send![class!(NSPasteboard), pasteboardWithName: ns_name]
        } else {
            msg_send![class!(NSPasteboard), generalPasteboard]
        };
        if pasteboard.is_null() {
            return Vec::new();
        }
        let kind = CString::new("NSFilenamesPboardType").expect("static string");
        let ns_type: *mut AnyObject = msg_send![class!(NSString), stringWithUTF8String: kind.as_ptr()];
        let list: *mut AnyObject = msg_send![pasteboard, propertyListForType: ns_type];
        if list.is_null() {
            return Vec::new();
        }
        let is_array: bool = msg_send![list, isKindOfClass: class!(NSArray)];
        if !is_array {
            return Vec::new();
        }
        let count: usize = msg_send![list, count];
        let mut paths = Vec::with_capacity(count.min(MAX_FILES + 1));
        for index in 0..count.min(MAX_FILES + 1) {
            let item: *mut AnyObject = msg_send![list, objectAtIndex: index];
            if item.is_null() {
                continue;
            }
            let is_string: bool = msg_send![item, isKindOfClass: class!(NSString)];
            if !is_string {
                continue;
            }
            let raw: *const std::ffi::c_char = msg_send![item, UTF8String];
            if raw.is_null() {
                continue;
            }
            if let Ok(text) = CStr::from_ptr(raw).to_str() {
                let path = PathBuf::from(text);
                if path.is_absolute() {
                    paths.push(path);
                }
            }
        }
        paths
    }
}

#[cfg(windows)]
fn native_clipboard_paths(_drag: bool) -> Vec<PathBuf> {
    use std::ffi::OsString;
    use std::os::windows::ffi::OsStringExt;

    const CF_HDROP: u32 = 15;
    const QUERY_COUNT: u32 = 0xFFFF_FFFF;

    #[link(name = "user32")]
    extern "system" {
        fn OpenClipboard(hwnd: isize) -> i32;
        fn CloseClipboard() -> i32;
        fn GetClipboardData(format: u32) -> isize;
    }

    #[link(name = "shell32")]
    extern "system" {
        fn DragQueryFileW(hdrop: isize, index: u32, file: *mut u16, size: u32) -> u32;
    }

    // SAFETY: Win32 clipboard API is always paired with CloseClipboard when OpenClipboard succeeds.
    unsafe {
        if OpenClipboard(0) == 0 {
            return Vec::new();
        }
        let mut paths = Vec::new();
        let hdrop = GetClipboardData(CF_HDROP);
        if hdrop != 0 {
            let count = DragQueryFileW(hdrop, QUERY_COUNT, std::ptr::null_mut(), 0).min((MAX_FILES + 1) as u32);
            for index in 0..count {
                let len = DragQueryFileW(hdrop, index, std::ptr::null_mut(), 0);
                if len == 0 {
                    continue;
                }
                let mut buffer = vec![0u16; len as usize + 1];
                let written = DragQueryFileW(hdrop, index, buffer.as_mut_ptr(), buffer.len() as u32);
                if written > 0 {
                    let path = PathBuf::from(OsString::from_wide(&buffer[..written as usize]));
                    if path.is_absolute() {
                        paths.push(path);
                    }
                }
            }
        }
        let _ = CloseClipboard();
        paths
    }
}

#[cfg(not(any(target_os = "macos", windows)))]
fn native_clipboard_paths(_drag: bool) -> Vec<PathBuf> {
    Vec::new()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn base64_matches_rfc4648() {
        assert_eq!(encode_base64(b""), "");
        assert_eq!(encode_base64(b"f"), "Zg==");
        assert_eq!(encode_base64(b"fo"), "Zm8=");
        assert_eq!(encode_base64(b"foo"), "Zm9v");
        assert_eq!(encode_base64(b"OhMyGame"), "T2hNeUdhbWU=");
    }

    #[test]
    fn collects_regular_files_and_skips_symlinks_and_directories() {
        let root = std::env::temp_dir().join(format!("omg-clip-test-{}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        fs::create_dir_all(root.join("folder")).unwrap();
        fs::write(root.join("hero.png"), b"png-bytes").unwrap();
        fs::write(root.join("jump.wav"), b"RIFF").unwrap();
        let mut paths = vec![root.join("hero.png"), root.join("jump.wav"), root.join("folder")];
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(root.join("hero.png"), root.join("link.png")).unwrap();
            paths.push(root.join("link.png"));
        }

        let value = collect_clipboard_files(&paths).unwrap();
        let list = value.as_array().unwrap();
        assert_eq!(list.len(), 2);
        assert_eq!(list[0]["name"], "hero.png");
        assert_eq!(list[0]["base64"], encode_base64(b"png-bytes"));
        assert_eq!(list[1]["name"], "jump.wav");

        let _ = fs::remove_dir_all(&root);
    }
}

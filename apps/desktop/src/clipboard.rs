//! Native file clipboard and drop helpers (macOS `NSURL` / `NSFilenamesPboardType`, Windows `CF_HDROP`).
//! WebViews do not expose arbitrary files copied from Finder / Explorer in `clipboardData.files`;
//! the shell reads regular copied files directly from an active, focused window and enforces strict
//! count and streaming byte limits while reading from validated file handles.
//! For OS file drops delivered via Tauri's native `DragDropEvent`, `collect_dropped_entries` classifies
//! each path (folder vs file) and attaches bounded data-URL previews for small dropped images.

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
const MAX_DROP_PREVIEWS: usize = 4;
const MAX_PREVIEW_BYTES: u64 = 5 * 1024 * 1024;
const MAX_DIR_SCAN_FILES: usize = 1001;
const MAX_DIR_SCAN_BYTES: u64 = 200 * 1024 * 1024 + 1;
const SKIP_IN_FOLDERS: &[&str] = &["node_modules", ".git", ".DS_Store", "__MACOSX", "Thumbs.db"];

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
                let _ = tx.send(native_clipboard_paths());
            })
            .map_err(|cause| cause.to_string())?;
            rx.recv().unwrap_or_default()
        };
        #[cfg(not(target_os = "macos"))]
        let paths = native_clipboard_paths();
        if paths.is_empty() {
            return Ok(serde_json::Value::Array(Vec::new()));
        }
        collect_clipboard_files(&paths)
    })
    .await
    .map_err(|cause| cause.to_string())?
}

fn preview_mime(path: &Path) -> Option<&'static str> {
    match path.extension()?.to_str()?.to_ascii_lowercase().as_str() {
        "png" => Some("image/png"),
        "jpg" | "jpeg" => Some("image/jpeg"),
        "webp" => Some("image/webp"),
        "gif" => Some("image/gif"),
        _ => None,
    }
}

/// Iteratively counts regular files and sums their byte sizes inside `root` without following symlinks,
/// skipping non-imported metadata/dependency entries and stopping early once scan caps are reached.
fn summarize_dir_bounded(root: &Path) -> (usize, u64) {
    let mut stack = vec![root.to_path_buf()];
    let mut count: usize = 0;
    let mut bytes: u64 = 0;

    while let Some(dir) = stack.pop() {
        let Ok(entries) = fs::read_dir(&dir) else {
            continue;
        };
        for entry in entries.flatten() {
            if entry
                .file_name()
                .to_str()
                .is_some_and(|name| SKIP_IN_FOLDERS.contains(&name))
            {
                continue;
            }
            let Ok(file_type) = entry.file_type() else {
                continue;
            };
            if file_type.is_symlink() {
                continue;
            }
            let path = entry.path();
            if file_type.is_dir() {
                stack.push(path);
            } else if file_type.is_file() {
                let Ok(meta) = fs::symlink_metadata(&path) else {
                    continue;
                };
                if meta.file_type().is_symlink() || !meta.is_file() {
                    continue;
                }
                count += 1;
                bytes = bytes.saturating_add(meta.len());
                if count >= MAX_DIR_SCAN_FILES || bytes >= MAX_DIR_SCAN_BYTES {
                    return (count, bytes);
                }
            }
        }
    }
    (count, bytes)
}

/// Classifies paths from a native OS drop (`DragDropEvent::Drop`): folders receive a bounded metadata-only
/// file count and byte summary while files stay on disk; up to 4 small regular image files also include a `data:` URL preview.
pub(crate) fn collect_dropped_entries(paths: &[PathBuf]) -> Vec<serde_json::Value> {
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    let mut previews = 0usize;

    for raw in paths {
        if out.len() >= MAX_FILES {
            break;
        }
        if !raw.is_absolute() || !seen.insert(raw.clone()) {
            continue;
        }
        let Some(path_str) = raw.to_str() else {
            continue;
        };
        let name = raw
            .file_name()
            .and_then(|each| each.to_str())
            .filter(|each| !each.is_empty())
            .unwrap_or(path_str);
        let meta = fs::metadata(raw);
        let dir = meta
            .as_ref()
            .map_or_else(|err| err.kind() == std::io::ErrorKind::PermissionDenied, |info| info.is_dir());
        let (size, count) = if dir {
            let (dir_count, dir_bytes) = summarize_dir_bounded(raw);
            (dir_bytes, Some(dir_count))
        } else {
            (meta.as_ref().map_or(0, |info| info.len()), None)
        };
        let mut preview = None;
        if !dir && previews < MAX_DROP_PREVIEWS && size > 0 && size <= MAX_PREVIEW_BYTES {
            if let Some(mime) = preview_mime(raw) {
                if let Ok(Some((bytes, _))) = read_regular_file_bounded(raw, MAX_PREVIEW_BYTES) {
                    preview = Some(format!("data:{mime};base64,{}", encode_base64(&bytes)));
                    previews += 1;
                }
            }
        }
        let mut entry = serde_json::json!({
            "path": path_str,
            "name": name,
            "dir": dir,
            "size": size,
        });
        if let Some(file_count) = count {
            entry["count"] = serde_json::json!(file_count);
        }
        if let Some(url) = preview {
            entry["preview"] = serde_json::Value::String(url);
        }
        out.push(entry);
    }
    out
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

/// Reads absolute file paths from a macOS `NSPasteboard`.
/// Uses `readObjectsForClasses:options:` with `NSURL` first so per-item `public.file-url` payloads
/// (including Finder's `file:///.file/id=...` file-reference URLs) resolve cleanly, then falls back
/// to legacy `NSFilenamesPboardType`.
#[cfg(target_os = "macos")]
unsafe fn pasteboard_paths(pasteboard: *mut objc2::runtime::AnyObject) -> Vec<PathBuf> {
    use std::ffi::{CStr, CString};
    use objc2::runtime::{AnyObject, Bool};
    use objc2::{class, msg_send};

    if pasteboard.is_null() {
        return Vec::new();
    }

    let url_class = class!(NSURL);
    let classes: *mut AnyObject = msg_send![class!(NSArray), arrayWithObject: url_class];
    if !classes.is_null() {
        let options: *mut AnyObject = std::ptr::null_mut();
        let items: *mut AnyObject = msg_send![pasteboard, readObjectsForClasses: classes, options: options];
        if !items.is_null() {
            let count: usize = msg_send![items, count];
            let mut paths = Vec::with_capacity(count.min(MAX_FILES + 1));
            for index in 0..count.min(MAX_FILES + 1) {
                let item: *mut AnyObject = msg_send![items, objectAtIndex: index];
                if item.is_null() {
                    continue;
                }
                let is_url: Bool = msg_send![item, isKindOfClass: url_class];
                if !is_url.as_bool() {
                    continue;
                }
                let is_file: Bool = msg_send![item, isFileURL];
                if !is_file.as_bool() {
                    continue;
                }
                let file_url: *mut AnyObject = msg_send![item, filePathURL];
                let resolved = if file_url.is_null() { item } else { file_url };
                let ns_path: *mut AnyObject = msg_send![resolved, path];
                if ns_path.is_null() {
                    continue;
                }
                let raw: *const std::ffi::c_char = msg_send![ns_path, UTF8String];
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
            if !paths.is_empty() {
                return paths;
            }
        }
    }

    let kind = CString::new("NSFilenamesPboardType").expect("static string");
    let ns_type: *mut AnyObject = msg_send![class!(NSString), stringWithUTF8String: kind.as_ptr()];
    let list: *mut AnyObject = msg_send![pasteboard, propertyListForType: ns_type];
    if list.is_null() {
        return Vec::new();
    }
    let is_array: Bool = msg_send![list, isKindOfClass: class!(NSArray)];
    if !is_array.as_bool() {
        return Vec::new();
    }
    let count: usize = msg_send![list, count];
    let mut paths = Vec::with_capacity(count.min(MAX_FILES + 1));
    for index in 0..count.min(MAX_FILES + 1) {
        let item: *mut AnyObject = msg_send![list, objectAtIndex: index];
        if item.is_null() {
            continue;
        }
        let is_string: Bool = msg_send![item, isKindOfClass: class!(NSString)];
        if !is_string.as_bool() {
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

/// The paths on the general pasteboard.
#[cfg(target_os = "macos")]
fn native_clipboard_paths() -> Vec<PathBuf> {
    use objc2::runtime::AnyObject;
    use objc2::{class, msg_send};

    unsafe {
        let pasteboard: *mut AnyObject = msg_send![class!(NSPasteboard), generalPasteboard];
        pasteboard_paths(pasteboard)
    }
}

#[cfg(windows)]
fn native_clipboard_paths() -> Vec<PathBuf> {
    use std::ffi::OsString;
    use std::os::windows::ffi::OsStringExt;
    use std::time::Duration;

    const CF_HDROP: u32 = 15;
    const QUERY_COUNT: u32 = 0xFFFF_FFFF;
    const OPEN_ATTEMPTS: usize = 10;
    const OPEN_RETRY_DELAY: Duration = Duration::from_millis(10);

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
        let mut opened = false;
        for attempt in 0..OPEN_ATTEMPTS {
            if OpenClipboard(0) != 0 {
                opened = true;
                break;
            }
            if attempt + 1 < OPEN_ATTEMPTS {
                std::thread::sleep(OPEN_RETRY_DELAY);
            }
        }
        if !opened {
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
fn native_clipboard_paths() -> Vec<PathBuf> {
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

    #[test]
    fn collect_dropped_entries_classifies_folders_files_and_image_previews() {
        let root = std::env::temp_dir().join(format!("omg-drop-entries-{}", std::process::id()));
        let folder = root.join("机关纪元-web");
        let _ = fs::remove_dir_all(&root);
        fs::create_dir_all(&folder).unwrap();
        let png = root.join("hero.png");
        let txt = root.join("notes.txt");
        fs::write(&png, b"\x89PNG\r\n\x1a\n").unwrap();
        fs::write(&txt, b"hello").unwrap();

        let entries = collect_dropped_entries(&[folder.clone(), folder.clone(), png.clone(), txt.clone()]);
        assert_eq!(entries.len(), 3);
        assert_eq!(entries[0]["name"], "机关纪元-web");
        assert_eq!(entries[0]["dir"], true);
        assert_eq!(entries[0]["count"], 0);
        assert_eq!(entries[0]["size"], 0);
        assert!(entries[0].get("preview").is_none());
        assert_eq!(entries[1]["name"], "hero.png");
        assert_eq!(entries[1]["dir"], false);
        assert!(entries[1].get("count").is_none());
        assert!(entries[1]["preview"].as_str().unwrap().starts_with("data:image/png;base64,"));
        assert_eq!(entries[2]["name"], "notes.txt");
        assert_eq!(entries[2]["dir"], false);
        assert_eq!(entries[2]["size"], 5);
        assert!(entries[2].get("count").is_none());
        assert!(entries[2].get("preview").is_none());

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn collect_dropped_entries_summarizes_nested_folder_and_skips_symlinks() {
        let root = std::env::temp_dir().join(format!("omg-drop-folder-sum-{}", std::process::id()));
        let folder = root.join("pack");
        let nested = folder.join("sprites").join("hero");
        let _ = fs::remove_dir_all(&root);
        fs::create_dir_all(&nested).unwrap();
        fs::write(folder.join("readme.txt"), b"hello").unwrap(); // 5 bytes
        fs::write(nested.join("idle.bin"), b"0123456789ab").unwrap(); // 12 bytes
        fs::write(folder.join(".DS_Store"), b"ignored-metadata").unwrap();
        let outside = root.join("external.bin");
        fs::write(&outside, b"should-not-be-counted").unwrap();
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(&outside, folder.join("link.bin")).unwrap();
            std::os::unix::fs::symlink(&folder, nested.join("loop-back")).unwrap();
        }

        let entries = collect_dropped_entries(std::slice::from_ref(&folder));
        assert_eq!(entries.len(), 1);
        assert_eq!(entries[0]["dir"], true);
        assert_eq!(entries[0]["count"], 2);
        assert_eq!(entries[0]["size"], 17);

        let _ = fs::remove_dir_all(&root);
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn pasteboard_paths_resolves_file_reference_urls_for_folders() {
        use std::ffi::CString;
        use objc2::runtime::{AnyObject, Bool};
        use objc2::{class, msg_send};

        let root = std::env::temp_dir().join(format!("omg-pb-test-{}", std::process::id()));
        let folder = root.join("机关纪元-web");
        let _ = fs::remove_dir_all(&root);
        fs::create_dir_all(&folder).unwrap();
        let canonical = fs::canonicalize(&folder).unwrap();

        let paths = unsafe {
            let pb: *mut AnyObject = msg_send![class!(NSPasteboard), pasteboardWithUniqueName];
            assert!(!pb.is_null());
            let _: isize = msg_send![pb, clearContents];
            let c_path = CString::new(folder.to_str().unwrap()).unwrap();
            let ns_path: *mut AnyObject = msg_send![class!(NSString), stringWithUTF8String: c_path.as_ptr()];
            let file_url: *mut AnyObject = msg_send![class!(NSURL), fileURLWithPath: ns_path];
            let ref_url: *mut AnyObject = msg_send![file_url, fileReferenceURL];
            assert!(!ref_url.is_null());
            let objects: *mut AnyObject = msg_send![class!(NSArray), arrayWithObject: ref_url];
            let ok: Bool = msg_send![pb, writeObjects: objects];
            assert!(ok.as_bool());
            let found = pasteboard_paths(pb);
            let _: () = msg_send![pb, releaseGlobally];
            found
        };

        assert_eq!(paths, vec![canonical]);
        let _ = fs::remove_dir_all(&root);
    }
}

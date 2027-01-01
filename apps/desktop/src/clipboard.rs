//! Native file clipboard and drop helpers (macOS `NSURL` / `NSFilenamesPboardType`, Windows `CF_HDROP`).
//! WebViews do not expose arbitrary files or folders copied from Finder / Explorer in `clipboardData.files`;
//! both OS file drops (`DragDropEvent::Drop`) and clipboard pastes (`read_clipboard_files`, gated on a visible,
//! focused window) classify real local disk paths via `collect_dropped_entries`, leaving videos, large files and
//! folders on disk with zero bytes read and attaching bounded data-URL previews only for small regular images.

use std::collections::HashSet;
use std::fs::{self, File};
use std::io::Read;
use std::path::{Path, PathBuf};
#[cfg(target_os = "macos")]
use tauri::Manager;

const MAX_DROP_PREVIEWS: usize = 4;
/// Cap past the 1,000-attachment UI limit plus up to `MAX_DROP_PREVIEWS` picture previews so callers detect overflow.
const MAX_FILES: usize = 1000 + MAX_DROP_PREVIEWS + 1;
const MAX_PREVIEW_BYTES: u64 = 5 * 1024 * 1024;
const MAX_DIR_SCAN_FILES: usize = 1001;
const MAX_DIR_SCAN_BYTES: u64 = 200 * 1024 * 1024 + 1;
const SKIP_IN_FOLDERS: &[&str] = &["node_modules", ".git", ".DS_Store", "__MACOSX", "Thumbs.db"];

/// Classifies files and folders copied in Finder / File Explorer into local disk entries (`path`, `name`, `dir`,
/// `size`, and optional bounded `preview` data URL for up to 4 small regular images).
/// Requires the caller's window to be visible and focused (a hidden window cannot silently inspect copied disk files).
/// Returns an empty array when the clipboard holds text, an in-memory image, or nothing mapping to disk paths.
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
        Ok(serde_json::Value::Array(collect_dropped_entries(&paths)))
    })
    .await
    .map_err(|cause| cause.to_string())?
}

fn extension_mime(path: &Path) -> Option<&'static str> {
    match path.extension()?.to_str()?.to_ascii_lowercase().as_str() {
        "png" => Some("image/png"),
        "jpg" | "jpeg" => Some("image/jpeg"),
        "webp" => Some("image/webp"),
        "gif" => Some("image/gif"),
        _ => None,
    }
}

fn sniff_image_mime(bytes: &[u8]) -> Option<&'static str> {
    if bytes.starts_with(&[0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]) {
        return Some("image/png");
    }
    if bytes.starts_with(&[0xff, 0xd8, 0xff]) {
        return Some("image/jpeg");
    }
    if bytes.len() >= 12 && &bytes[..4] == b"RIFF" && &bytes[8..12] == b"WEBP" {
        return Some("image/webp");
    }
    if bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a") {
        return Some("image/gif");
    }
    None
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

/// Classifies paths from a native OS drop (`DragDropEvent::Drop`) or file clipboard paste (`read_clipboard_files`):
/// folders receive a bounded metadata-only file count and byte summary while videos and large files stay on disk
/// with zero bytes read; up to 4 small regular image files also include a `data:` URL preview for thumbnails.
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
        let meta = match fs::metadata(raw) {
            Ok(info) => Some(info),
            Err(err) if err.kind() == std::io::ErrorKind::PermissionDenied => fs::symlink_metadata(raw).ok(),
            Err(_) => continue,
        };
        let name = raw
            .file_name()
            .and_then(|each| each.to_str())
            .filter(|each| !each.is_empty())
            .unwrap_or(path_str);
        // Never treat an unreadable entry whose metadata is unavailable as a directory.
        let dir = meta.as_ref().is_some_and(|info| info.is_dir());
        let (size, count) = if dir {
            let (dir_count, dir_bytes) = summarize_dir_bounded(raw);
            (dir_bytes, Some(dir_count))
        } else {
            (meta.as_ref().map_or(0, |info| info.len()), None)
        };
        let mut preview = None;
        if !dir && previews < MAX_DROP_PREVIEWS && size > 0 && size <= MAX_PREVIEW_BYTES {
            if let Some(fallback) = extension_mime(raw) {
                if let Some(bytes) = read_preview_bytes(raw) {
                    let mime = sniff_image_mime(&bytes).unwrap_or(fallback);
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

fn read_preview_bytes(path: &Path) -> Option<Vec<u8>> {
    let link_meta = fs::symlink_metadata(path).ok()?;
    if link_meta.file_type().is_symlink() || !link_meta.is_file() {
        return None;
    }
    let file = open_no_follow(path).ok()?;
    let meta = file.metadata().ok()?;
    if !meta.is_file() || meta.len() > MAX_PREVIEW_BYTES {
        return None;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        if meta.dev() != link_meta.dev() || meta.ino() != link_meta.ino() {
            return None;
        }
    }
    let mut bytes = Vec::new();
    file.take(MAX_PREVIEW_BYTES.saturating_add(1))
        .read_to_end(&mut bytes)
        .ok()?;
    if bytes.len() as u64 > MAX_PREVIEW_BYTES {
        return None;
    }
    Some(bytes)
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
            let mut paths = Vec::with_capacity(count.min(MAX_FILES));
            for index in 0..count.min(MAX_FILES) {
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
    let mut paths = Vec::with_capacity(count.min(MAX_FILES));
    for index in 0..count.min(MAX_FILES) {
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
            let count = DragQueryFileW(hdrop, QUERY_COUNT, std::ptr::null_mut(), 0).min(MAX_FILES as u32);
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
    fn collect_dropped_entries_classifies_folders_large_files_symlinks_and_image_previews() {
        let root = std::env::temp_dir().join(format!("omg-drop-entries-{}", std::process::id()));
        let folder = root.join("机关纪元-web");
        let _ = fs::remove_dir_all(&root);
        fs::create_dir_all(&folder).unwrap();
        let png = root.join("hero.png");
        let misnamed_jpeg = root.join("wrong-ext.png");
        let txt = root.join("notes.txt");
        let video = root.join("gameplay.mp4");
        let missing = root.join("gone.mp4");
        fs::write(&png, b"\x89PNG\r\n\x1a\n").unwrap();
        fs::write(&misnamed_jpeg, b"\xff\xd8\xff\xe0\x00\x10JFIF").unwrap();
        fs::write(&txt, b"hello").unwrap();
        // Sparse 25 MB video: exceeds the old 20 MB base64 cap and must pass through as a disk path with zero reads.
        let video_file = File::create(&video).unwrap();
        video_file.set_len(25 * 1024 * 1024).unwrap();
        let mut paths = vec![folder.clone(), folder.clone(), png.clone(), misnamed_jpeg.clone(), txt.clone(), video.clone(), missing];
        #[cfg(unix)]
        {
            let link = root.join("link.png");
            std::os::unix::fs::symlink(&png, &link).unwrap();
            paths.push(link);
        }

        let entries = collect_dropped_entries(&paths);
        #[cfg(unix)]
        assert_eq!(entries.len(), 6);
        #[cfg(not(unix))]
        assert_eq!(entries.len(), 5);
        assert_eq!(entries[0]["name"], "机关纪元-web");
        assert_eq!(entries[0]["dir"], true);
        assert_eq!(entries[0]["count"], 0);
        assert_eq!(entries[0]["size"], 0);
        assert!(entries[0].get("preview").is_none());
        assert_eq!(entries[1]["name"], "hero.png");
        assert_eq!(entries[1]["dir"], false);
        assert!(entries[1].get("count").is_none());
        assert!(entries[1]["preview"].as_str().unwrap().starts_with("data:image/png;base64,"));
        assert_eq!(entries[2]["name"], "wrong-ext.png");
        assert!(entries[2]["preview"].as_str().unwrap().starts_with("data:image/jpeg;base64,"));
        assert_eq!(entries[3]["name"], "notes.txt");
        assert_eq!(entries[3]["dir"], false);
        assert_eq!(entries[3]["size"], 5);
        assert!(entries[3].get("count").is_none());
        assert!(entries[3].get("preview").is_none());
        assert_eq!(entries[4]["name"], "gameplay.mp4");
        assert_eq!(entries[4]["dir"], false);
        assert_eq!(entries[4]["size"], 25 * 1024 * 1024);
        assert!(entries[4].get("preview").is_none());
        #[cfg(unix)]
        {
            assert_eq!(entries[5]["name"], "link.png");
            assert!(entries[5].get("preview").is_none());
        }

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

    #[cfg(unix)]
    #[test]
    fn collect_dropped_entries_does_not_misclassify_unreadable_file_as_dir() {
        use std::os::unix::fs::PermissionsExt;

        let root = std::env::temp_dir().join(format!("omg-drop-perm-{}", std::process::id()));
        let locked_dir = root.join("locked");
        let file = locked_dir.join("secret.zip");
        let _ = fs::remove_dir_all(&root);
        fs::create_dir_all(&locked_dir).unwrap();
        fs::write(&file, b"zip").unwrap();
        fs::set_permissions(&locked_dir, fs::Permissions::from_mode(0o000)).unwrap();

        let meta_err = fs::metadata(&file).err().map(|err| err.kind());
        let entries = collect_dropped_entries(std::slice::from_ref(&file));
        fs::set_permissions(&locked_dir, fs::Permissions::from_mode(0o755)).unwrap();
        let _ = fs::remove_dir_all(&root);

        if std::env::var_os("USER").is_some_and(|u| u != "root") {
            assert_eq!(meta_err, Some(std::io::ErrorKind::PermissionDenied));
        }
        assert_eq!(entries.len(), 1);
        assert_eq!(entries[0]["dir"], false);
    }
}

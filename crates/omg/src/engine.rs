//! Finding the engine, and starting it when it is not running.

use crate::output::{CliError, Exit};
use crate::protocol::{Endpoint, ENDPOINT_FILE, LOCK_FILE, PROTOCOL_VERSION};
use std::ffi::OsStr;
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::time::{Duration, Instant};
use std::{env, fs};

const START_TIMEOUT: Duration = Duration::from_secs(15);
#[cfg(windows)]
const INSTALL_WAIT_TIMEOUT: Duration = Duration::from_secs(60);
#[cfg(windows)]
const WINDOWS_INSTALL_MUTEX: &str = r"Local\OhMyGameInstall";
const MAX_LOCK_RESPAWNS: u32 = 3;
/// An engine the CLI started stops itself after this many idle minutes.
const AUTOSTART_IDLE_MINUTES: &str = "30";
const MAX_LOG_READ_BYTES: u64 = 8 * 1024;
const MAX_LOG_TAIL_LINES: usize = 10;
const MAX_LOG_TAIL_BYTES: usize = 1024;

fn log_file_len(path: &Path) -> u64 {
    fs::metadata(path).map(|meta| meta.len()).unwrap_or(0)
}

fn is_token_byte(byte: u8) -> bool {
    byte.is_ascii_alphanumeric() || matches!(byte, b'.' | b'_' | b'~' | b'+' | b'/' | b'=' | b'-')
}

fn is_sk_byte(byte: u8) -> bool {
    byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-')
}

/// Redacts common credential patterns (Bearer tokens, `sk-...` keys, URL passwords) from a startup log line.
fn redact_log_line(line: &str) -> String {
    let bytes = line.as_bytes();
    let mut out = String::with_capacity(line.len());
    let mut i = 0;
    while i < bytes.len() {
        // Case-insensitive `Bearer <token>` (at word boundary, >= 12 token chars).
        let at_word = i == 0 || !bytes[i - 1].is_ascii_alphanumeric();
        if at_word && i + 7 <= bytes.len() && bytes[i..i + 6].eq_ignore_ascii_case(b"bearer") && bytes[i + 6].is_ascii_whitespace() {
            let mut ws = i + 6;
            while ws < bytes.len() && bytes[ws].is_ascii_whitespace() {
                ws += 1;
            }
            let mut end = ws;
            while end < bytes.len() && is_token_byte(bytes[end]) {
                end += 1;
            }
            if end - ws >= 12 {
                out.push_str(&line[i..ws]);
                out.push_str("[redacted]");
                i = end;
                continue;
            }
        }
        // `sk-<16+ chars>` API keys.
        if at_word && i + 3 <= bytes.len() && &bytes[i..i + 3] == b"sk-" {
            let mut end = i + 3;
            while end < bytes.len() && is_sk_byte(bytes[end]) {
                end += 1;
            }
            if end - (i + 3) >= 16 {
                out.push_str("[redacted]");
                i = end;
                continue;
            }
        }
        // Embedded URL password: `://user:pass@host`.
        if i + 3 <= bytes.len() && &bytes[i..i + 3] == b"://" {
            let rest = &line[i + 3..];
            let authority_end = rest.find(['/', '?', '#', ' ', '\t', '"', '\'', ')']).unwrap_or(rest.len());
            let authority = &rest[..authority_end];
            if let Some(at_pos) = authority.rfind('@') {
                let userinfo = &authority[..at_pos];
                if let Some(colon) = userinfo.find(':') {
                    out.push_str("://");
                    out.push_str(&userinfo[..=colon]);
                    out.push_str("***@");
                    i += 3 + at_pos + 1;
                    continue;
                }
            }
        }
        let ch = line[i..].chars().next().unwrap();
        out.push(ch);
        i += ch.len_utf8();
    }
    out
}

/// Reads the newly appended tail (up to 10 lines / 1 KB, redacted) written to `engine.log` since `offset`.
/// Handles log rotation/truncation transparently when the current file is shorter than `offset`.
fn read_new_log_tail(path: &Path, offset: u64) -> Option<String> {
    let mut file = fs::File::open(path).ok()?;
    let file_len = file.metadata().ok()?.len();
    if file_len == 0 {
        return None;
    }
    let base = if offset <= file_len { offset } else { 0 };
    if base >= file_len {
        return None;
    }
    let start = base.max(file_len.saturating_sub(MAX_LOG_READ_BYTES));
    file.seek(SeekFrom::Start(start)).ok()?;
    let mut buf = Vec::new();
    file.read_to_end(&mut buf).ok()?;
    let decoded = String::from_utf8_lossy(&buf);
    let body = if start > base {
        decoded.split_once('\n').map_or(decoded.as_ref(), |(_, rest)| rest)
    } else {
        decoded.as_ref()
    };
    let lines: Vec<String> = body
        .lines()
        .map(str::trim_end)
        .filter(|line| !line.trim().is_empty())
        .map(redact_log_line)
        .collect();
    if lines.is_empty() {
        return None;
    }
    let keep = lines.len().saturating_sub(MAX_LOG_TAIL_LINES);
    let joined = lines[keep..].join("\n");
    if joined.len() <= MAX_LOG_TAIL_BYTES {
        return Some(joined);
    }
    let ellipsis = "…";
    let mut cut = joined.len().saturating_sub(MAX_LOG_TAIL_BYTES - ellipsis.len());
    while cut < joined.len() && !joined.is_char_boundary(cut) {
        cut += 1;
    }
    Some(format!("{ellipsis}{}", &joined[cut..]))
}

fn format_startup_failure(detail: &str, log_path: &Path, log_offset: u64) -> String {
    let mut message = format!("{detail} See {}.", log_path.display());
    if let Some(tail) = read_new_log_tail(log_path, log_offset) {
        message.push_str("\n\n");
        message.push_str(&tail);
    }
    message
}

/// Waits (a while at most) for the engine that was asked to stop to let go of its lock, its last step.
pub fn wait_stopped(home: &Path) {
    let deadline = Instant::now() + START_TIMEOUT;
    while home.join(LOCK_FILE).exists() && Instant::now() < deadline {
        std::thread::sleep(Duration::from_millis(25));
    }
}

/// `OMG_HOME`, or `~/.ohmygame`.
pub fn home() -> PathBuf {
    if let Some(home) = env::var_os("OMG_HOME").filter(|value| !value.is_empty()) {
        return PathBuf::from(home);
    }
    user_dir().unwrap_or_default().join(".ohmygame")
}

/// The person's own folder: `HOME`, or `USERPROFILE` on Windows (avoiding POSIX-style Git Bash `HOME` like `/c/Users/...`).
pub fn user_dir() -> Option<PathBuf> {
    let home = env::var_os("HOME").filter(|value| !value.is_empty());
    #[cfg(windows)]
    if let Some(ref candidate) = home {
        if candidate.to_string_lossy().starts_with('/') {
            if let Some(profile) = env::var_os("USERPROFILE").filter(|value| !value.is_empty()) {
                return Some(PathBuf::from(profile));
            }
        }
    }
    home.or_else(|| env::var_os("USERPROFILE")).filter(|value| !value.is_empty()).map(PathBuf::from)
}

/// Writes `text` to `temporary`, then renames it over `file`, on Windows waiting out a program that holds `file` open
/// (access denied, sharing or lock violation). `temporary` goes when either step fails.
pub fn write_replacing(temporary: &Path, file: &Path, text: &str) -> std::io::Result<()> {
    if let Err(cause) = fs::write(temporary, text) {
        let _ = fs::remove_file(temporary);
        return Err(cause);
    }
    let mut tries = 0;
    loop {
        match fs::rename(temporary, file) {
            Ok(()) => return Ok(()),
            Err(cause) if cfg!(windows) && tries < 20 && matches!(cause.raw_os_error(), Some(5 | 32 | 33)) => {
                tries += 1;
                std::thread::sleep(Duration::from_millis(25));
            }
            Err(cause) => {
                let _ = fs::remove_file(temporary);
                return Err(cause);
            }
        }
    }
}

#[cfg(windows)]
fn engine_working_dir(home: &Path) -> Option<PathBuf> {
    let real_home = real_path(home).ok()?;
    let cmp_home = home.canonicalize().ok()?;
    user_dir()
        .into_iter()
        .chain(env::var_os("USERPROFILE").map(PathBuf::from))
        .chain([env::temp_dir()])
        .chain(real_home.ancestors().last().map(Path::to_path_buf))
        .filter(|dir| dir.is_absolute() && dir.is_dir())
        .find(|dir| dir.canonicalize().is_ok_and(|real| !real.starts_with(&cmp_home)))
}

fn read_endpoint(home: &Path) -> Option<Endpoint> {
    let text = fs::read_to_string(home.join(ENDPOINT_FILE)).ok()?;
    serde_json::from_str::<Endpoint>(&text).ok().filter(|endpoint| endpoint.protocol_version == PROTOCOL_VERSION)
}

pub fn healthy(endpoint: &Endpoint) -> bool {
    let agent = ureq::AgentBuilder::new().timeout(Duration::from_millis(800)).build();
    agent.get(&format!("{}/v1/health", endpoint.url)).call().map(|response| response.status() == 200).unwrap_or(false)
}

/// The running engine's endpoint, starting the engine first when `start` is set.
pub fn connect(home: &Path, start: bool) -> Result<Endpoint, CliError> {
    connect_with(home, start, START_TIMEOUT, acquire_install_lock, || spawn(home))
}

fn connect_with(
    home: &Path,
    start: bool,
    timeout: Duration,
    mut lock_install: impl FnMut() -> Result<InstallLock, CliError>,
    mut start_engine: impl FnMut() -> Result<Child, CliError>,
) -> Result<Endpoint, CliError> {
    if let Some(endpoint) = read_endpoint(home) {
        if healthy(&endpoint) {
            return Ok(endpoint);
        }
    }
    if !start {
        return Err(CliError::new(Exit::Unavailable, "The engine is not running.").next("omg status"));
    }
    // In a chat the engine that runs it is up: not reaching it means the agent's sandbox blocks it, and an engine
    // started in there would be a stray one.
    if env::var_os("OMG_CHAT").is_some_and(|chat| !chat.is_empty()) {
        return Err(CliError::new(Exit::Unavailable, "OhMyGame can't be reached from this sandbox.").next("the ohmygame MCP tools in this chat"));
    }
    let log_path = home.join("run/engine.log");
    let mut log_offset;
    // Coordinate with any in-flight Windows packaged install before starting the engine or its startup clock,
    // holding ownership across spawn so an installer cannot delete lib\omg mid-launch.
    let mut child = {
        let lock = lock_install()?;
        if lock.waited {
            if let Some(endpoint) = read_endpoint(home) {
                if healthy(&endpoint) {
                    return Ok(endpoint);
                }
            }
        }
        log_offset = log_file_len(&log_path);
        Some(start_engine()?)
    };
    let mut respawns = 0u32;
    let mut deadline = Instant::now() + timeout;
    while Instant::now() < deadline {
        if let Some(endpoint) = read_endpoint(home) {
            if healthy(&endpoint) {
                return Ok(endpoint);
            }
        }
        if let Some(active) = child.as_mut() {
            if let Ok(Some(status)) = active.try_wait() {
                if let Some(endpoint) = read_endpoint(home) {
                    if healthy(&endpoint) {
                        return Ok(endpoint);
                    }
                }
                // Exit code 3 = EngineRunningError: either a peer starter won the lock, or a previous engine is still
                // finishing shutdown. Wait for an endpoint or for the lock to clear before respawning.
                if status.code() == Some(3) {
                    child = None;
                    continue;
                }
                let detail = match status.code() {
                    Some(code) => format!("The engine exited before starting (code {code})."),
                    None => "The engine stopped before starting.".to_owned(),
                };
                return Err(CliError::new(Exit::Unavailable, format_startup_failure(&detail, &log_path, log_offset)));
            }
        } else if !home.join(LOCK_FILE).exists() && respawns < MAX_LOCK_RESPAWNS {
            respawns += 1;
            let lock = lock_install()?;
            if lock.waited {
                if let Some(endpoint) = read_endpoint(home) {
                    if healthy(&endpoint) {
                        return Ok(endpoint);
                    }
                }
                deadline = Instant::now() + timeout;
            }
            log_offset = log_file_len(&log_path);
            child = Some(start_engine()?);
            continue;
        }
        std::thread::sleep(Duration::from_millis(40));
    }
    let detail = format!("The engine did not start within {} seconds.", timeout.as_secs());
    Err(CliError::new(Exit::Unavailable, format_startup_failure(&detail, &log_path, log_offset)))
}

/// Re-reads the endpoint after the engine refused our token (it restarted).
pub fn reconnect(home: &Path, start: bool) -> Result<Endpoint, CliError> {
    connect(home, start)
}

/// `path` with links resolved, as people write it: on Windows without the `\\?\` that `canonicalize` puts first.
pub fn real_path(path: &Path) -> std::io::Result<PathBuf> {
    let real = fs::canonicalize(path)?;
    #[cfg(windows)]
    if let Some(plain) = real.to_str().and_then(|text| text.strip_prefix(r"\\?\")).filter(|rest| !rest.starts_with("UNC")) {
        return Ok(PathBuf::from(plain));
    }
    Ok(real)
}

/// The program file `path` names: itself, or on Windows also `path` with .exe, .cmd, .bat or .com (as PATHEXT finds it).
pub fn program_file(path: &Path) -> Option<PathBuf> {
    if path.is_file() {
        return Some(path.to_path_buf());
    }
    if !cfg!(windows) || path.extension().is_some() {
        return None;
    }
    ["exe", "cmd", "bat", "com"].iter().map(|extension| path.with_extension(extension)).find(|file| file.is_file())
}

/// Compares strings with numeric runs ordered by value (`"2.1.10" > "2.1.2"`), matching JS `localeCompare(..., { numeric: true })`.
#[cfg(any(target_os = "macos", windows, test))]
fn natural_cmp(a: &str, b: &str) -> std::cmp::Ordering {
    let (mut ai, mut bi) = (a.as_bytes(), b.as_bytes());
    while !ai.is_empty() && !bi.is_empty() {
        if ai[0].is_ascii_digit() && bi[0].is_ascii_digit() {
            let an = ai.iter().take_while(|byte| byte.is_ascii_digit()).count();
            let bn = bi.iter().take_while(|byte| byte.is_ascii_digit()).count();
            let a_num = &ai[..an];
            let b_num = &bi[..bn];
            let a_trim = &a_num[a_num.iter().take_while(|&&byte| byte == b'0').count()..];
            let b_trim = &b_num[b_num.iter().take_while(|&&byte| byte == b'0').count()..];
            let ord = a_trim.len().cmp(&b_trim.len()).then_with(|| a_trim.cmp(b_trim));
            if ord != std::cmp::Ordering::Equal {
                return ord;
            }
            ai = &ai[an..];
            bi = &bi[bn..];
        } else {
            let ord = ai[0].to_ascii_lowercase().cmp(&bi[0].to_ascii_lowercase());
            if ord != std::cmp::Ordering::Equal {
                return ord;
            }
            ai = &ai[1..];
            bi = &bi[1..];
        }
    }
    ai.len().cmp(&bi.len())
}

/// Subdirectories of `parent`, newest version name first; empty when absent or unreadable.
#[cfg(any(target_os = "macos", windows, test))]
fn versioned_subdirs(parent: &Path) -> Vec<PathBuf> {
    let Ok(entries) = fs::read_dir(parent) else {
        return Vec::new();
    };
    let mut names: Vec<String> = entries
        .flatten()
        .filter_map(|entry| {
            let name = entry.file_name().into_string().ok()?;
            if name.starts_with('.') {
                return None;
            }
            let path = entry.path();
            path.is_dir().then_some(name)
        })
        .collect();
    names.sort_by(|a, b| natural_cmp(b, a));
    names.into_iter().map(|name| parent.join(name)).collect()
}

/// Parses full registry key paths whose leaf name starts with `prefix` (case-insensitive) from `reg.exe query /k`, newest first.
#[cfg(any(windows, test))]
fn parse_reg_subkeys(output: &str, prefix: &str) -> Vec<String> {
    let lower_prefix = prefix.to_ascii_lowercase();
    let mut keys: Vec<String> = Vec::new();
    for raw in output.lines() {
        let line = raw.trim();
        let Some((_, leaf)) = line.rsplit_once('\\') else {
            continue;
        };
        if !leaf.to_ascii_lowercase().starts_with(&lower_prefix) {
            continue;
        }
        if !keys.iter().any(|existing| existing.eq_ignore_ascii_case(line)) {
            keys.push(line.to_owned());
        }
    }
    keys.sort_by(|a, b| {
        let leaf_a = a.rsplit_once('\\').map_or(a.as_str(), |(_, leaf)| leaf);
        let leaf_b = b.rsplit_once('\\').map_or(b.as_str(), |(_, leaf)| leaf);
        natural_cmp(leaf_b, leaf_a)
    });
    keys
}

/// Parses a `REG_SZ` / `REG_EXPAND_SZ` value named `name` from `reg.exe query /v` output.
#[cfg(any(windows, test))]
fn parse_reg_value(output: &str, name: &str) -> Option<String> {
    for raw in output.lines() {
        let trimmed = raw.trim();
        let Some(rest) = trimmed.get(..name.len()).filter(|prefix| prefix.eq_ignore_ascii_case(name)).map(|_| &trimmed[name.len()..]) else {
            continue;
        };
        if !rest.starts_with(char::is_whitespace) {
            continue;
        }
        let after_name = rest.trim_start();
        let Some((kind, value)) = after_name.split_once(char::is_whitespace) else {
            continue;
        };
        if kind.eq_ignore_ascii_case("REG_SZ") || kind.eq_ignore_ascii_case("REG_EXPAND_SZ") {
            let value = value.trim();
            if !value.is_empty() {
                return Some(value.to_owned());
            }
        }
    }
    None
}

#[cfg(windows)]
pub(crate) const CREATE_NO_WINDOW: u32 = 0x0800_0000;
#[cfg(windows)]
const CREATE_NEW_PROCESS_GROUP: u32 = 0x0000_0200;
/// Hidden headless console + own process group: detaches the background engine from the caller's terminal
/// (closing it or Ctrl-C leaves the engine running) while giving inheriting console children (such as
/// Playwright's `chrome-headless-shell.exe`) a hidden console instead of allocating a visible window.
#[cfg(windows)]
const WINDOWS_ENGINE_CREATION_FLAGS: u32 = CREATE_NO_WINDOW | CREATE_NEW_PROCESS_GROUP;

/// Whether this process is attached to a Windows console (visible, ConPTY, or hidden `CREATE_NO_WINDOW`).
#[cfg(windows)]
pub(crate) fn has_console() -> bool {
    #[link(name = "kernel32")]
    extern "system" {
        fn GetConsoleProcessList(process_list: *mut u32, count: u32) -> u32;
    }
    let mut pid = 0u32;
    // SAFETY: `pid` is a valid 1-element buffer matching `count = 1`; Win32 returns the total attached
    // process count (>= 1) without writing past `count`, or 0 when no console is attached.
    unsafe { GetConsoleProcessList(&mut pid, 1) > 0 }
}

/// Applies the Windows creation flags for the autostarted background engine.
#[cfg(windows)]
fn configure_engine_console(command: &mut Command) {
    use std::os::windows::process::CommandExt;
    command.creation_flags(WINDOWS_ENGINE_CREATION_FLAGS);
}

#[cfg(all(test, windows))]
pub(crate) fn console_state() -> (Vec<u32>, bool) {
    use std::ffi::c_void;
    #[link(name = "kernel32")]
    extern "system" {
        fn GetConsoleProcessList(process_list: *mut u32, count: u32) -> u32;
        fn GetConsoleWindow() -> *mut c_void;
    }
    let mut pids = vec![0u32; 64];
    // SAFETY: `pids` provides `pids.len()` writable DWORDs.
    let count = unsafe { GetConsoleProcessList(pids.as_mut_ptr(), u32::try_from(pids.len()).unwrap_or(u32::MAX)) } as usize;
    if count > pids.len() {
        pids.resize(count, 0);
        // SAFETY: `pids` was resized to hold `count` writable DWORDs.
        let reread = unsafe { GetConsoleProcessList(pids.as_mut_ptr(), u32::try_from(pids.len()).unwrap_or(u32::MAX)) } as usize;
        pids.truncate(reread.min(pids.len()));
    } else {
        pids.truncate(count);
    }
    // SAFETY: `GetConsoleWindow` takes no arguments and returns an HWND or null.
    let has_window = !unsafe { GetConsoleWindow() }.is_null();
    (pids, has_window)
}

#[cfg(windows)]
fn codex_store_dirs() -> Vec<PathBuf> {
    use std::os::windows::process::CommandExt;
    const PACKAGES_KEY: &str = r"HKCU\Software\Classes\Local Settings\Software\Microsoft\Windows\CurrentVersion\AppModel\Repository\Packages";
    let reg = env::var_os("SystemRoot").map(PathBuf::from).unwrap_or_else(|| PathBuf::from(r"C:\Windows")).join(r"System32\reg.exe");
    let Ok(output) = Command::new(&reg).args(["query", PACKAGES_KEY, "/f", "OpenAI.Codex_", "/k"]).creation_flags(CREATE_NO_WINDOW).output() else {
        return Vec::new();
    };
    if !output.status.success() {
        return Vec::new();
    }
    let stdout = String::from_utf8_lossy(&output.stdout);
    let mut dirs = Vec::new();
    for key in parse_reg_subkeys(&stdout, "OpenAI.Codex_") {
        let Ok(value) = Command::new(&reg).args(["query", &key, "/v", "PackageRootFolder"]).creation_flags(CREATE_NO_WINDOW).output() else {
            continue;
        };
        if value.status.success() {
            let text = String::from_utf8_lossy(&value.stdout);
            if let Some(root) = parse_reg_value(&text, "PackageRootFolder") {
                dirs.push(PathBuf::from(root).join("app").join("resources"));
            }
        }
    }
    dirs
}

/// An agent's saved path from Settings (`<OMG_HOME>/programs.json`), when present and version 1.
fn saved_agent_program(omg_home: &Path, id: &str) -> Option<PathBuf> {
    let text = fs::read_to_string(omg_home.join("programs.json")).ok()?;
    let map: serde_json::Value = serde_json::from_str(&text).ok()?;
    if map.get("version").and_then(serde_json::Value::as_u64) != Some(1) {
        return None;
    }
    let path = map.get(id).and_then(serde_json::Value::as_str)?.trim();
    (!path.is_empty()).then(|| PathBuf::from(path))
}

/// Where an agent's program is (`findProgram` in the engine's chat/driver.ts):
/// its `OMG_` setting, Settings (`programs.json`), the PATH, common installers, then bundled desktop apps.
pub fn find_agent(agent: &str, user_home: &Path) -> Option<PathBuf> {
    let (id, setting, name) = match agent {
        "claude" => ("claude", "OMG_CLAUDE", "claude"),
        "codex" => ("codex", "OMG_CODEX", "codex"),
        "antigravity" | "agy" => ("antigravity", "OMG_ANTIGRAVITY", "agy"),
        "opencode" => ("opencode", "OMG_OPENCODE", "opencode"),
        _ => return None,
    };
    if let Some(chosen) = env::var_os(setting).filter(|value| !value.is_empty()) {
        return program_file(Path::new(&chosen));
    }
    if let Some(saved) = saved_agent_program(&home(), id) {
        return program_file(&saved);
    }
    let mut folders: Vec<PathBuf> = env::var_os("PATH").map(|path| env::split_paths(&path).collect()).unwrap_or_default();
    folders.extend([
        user_home.join(".local/bin"),
        user_home.join(".opencode/bin"),
        user_home.join(".bun/bin"),
        user_home.join(".volta/bin"),
        user_home.join(".cargo/bin"),
    ]);
    #[cfg(windows)]
    {
        if let Some(local) = env::var_os("LOCALAPPDATA").filter(|value| !value.is_empty()) {
            let local = PathBuf::from(local);
            folders.push(local.join(name).join("bin"));
            folders.push(local.join("pnpm"));
            folders.push(local.join("Microsoft/WinGet/Links"));
        }
        if let Some(roaming) = env::var_os("APPDATA").filter(|value| !value.is_empty()) {
            folders.push(PathBuf::from(roaming).join("npm"));
        }
        folders.push(user_home.join("scoop/shims"));
    }
    #[cfg(not(windows))]
    {
        folders.extend([user_home.join(".local/share/pnpm"), PathBuf::from("/opt/homebrew/bin"), PathBuf::from("/usr/local/bin")]);
    }
    if let Some(found) = folders.into_iter().find_map(|folder| program_file(&folder.join(name))) {
        return Some(found);
    }
    let mut bundled = Vec::new();
    if id == "claude" {
        bundled.push(user_home.join(".claude/local"));
        #[cfg(target_os = "macos")]
        bundled.extend(versioned_subdirs(&user_home.join("Library/Application Support/Claude/claude-code")));
        #[cfg(windows)]
        if let Some(roaming) = env::var_os("APPDATA").filter(|value| !value.is_empty()) {
            bundled.extend(versioned_subdirs(&PathBuf::from(roaming).join("Claude/claude-code")));
        }
    }
    #[cfg(any(target_os = "macos", windows))]
    if id == "codex" {
        #[cfg(target_os = "macos")]
        bundled.extend([PathBuf::from("/Applications/Codex.app/Contents/Resources"), user_home.join("Applications/Codex.app/Contents/Resources")]);
        #[cfg(windows)]
        bundled.extend(codex_store_dirs());
    }
    bundled.into_iter().find_map(|folder| program_file(&folder.join(name)))
}

/// Locates the bundled runtime directory (`lib/omg` or macOS `Contents/Resources/omg`) when `exe` lives inside
/// a packaged installation, even if `lib/omg` is currently absent mid-update on Windows.
fn detect_install_runtime(exe: &Path, windows: bool, macos: bool) -> Option<PathBuf> {
    let bin = exe.parent()?;
    let base = bin.parent()?;
    // OhMyGame.app keeps its runtime under Contents/Resources/omg beside Contents/MacOS/omg.
    if macos && bin.ends_with("MacOS") && base.ends_with("Contents") {
        return Some(base.join("Resources/omg"));
    }
    if bin.file_name().is_some_and(|name| name.eq_ignore_ascii_case("bin")) {
        let runtime = base.join("lib/omg");
        let packaged = runtime.exists()
            || (windows
                && (base.join("uninstall.exe").is_file()
                    || base.join("ohmygame-desktop.exe").is_file()
                    || bin.join("omg-desktop.exe").is_file()));
        if packaged {
            return Some(runtime);
        }
    }
    None
}

fn current_install_runtime() -> Option<PathBuf> {
    let exe = env::current_exe().ok()?;
    let exe = real_path(&exe).unwrap_or(exe);
    detect_install_runtime(&exe, cfg!(windows), cfg!(target_os = "macos"))
}

#[derive(Debug, PartialEq, Eq)]
struct EngineLaunch {
    node: String,
    entry: PathBuf,
    bundled_node: bool,
}

/// Resolves the Node binary and engine entry together so a packaged installation never silently falls back to a
/// system `node` on `PATH` (or a repository checkout) while its bundled runtime is missing or mid-update.
fn resolve_launch(
    install_runtime: Option<&Path>,
    env_engine: Option<&OsStr>,
    env_node: Option<&OsStr>,
    source_entry: Option<&Path>,
    windows: bool,
) -> Result<EngineLaunch, CliError> {
    let node_name = if windows { "node.exe" } else { "node" };
    let explicit_node = env_node.filter(|value| !value.is_empty()).map(|value| value.to_string_lossy().into_owned());
    if let Some(engine) = env_engine.filter(|value| !value.is_empty()) {
        let (node, bundled_node) = match explicit_node {
            Some(node) => (node, false),
            None => match install_runtime.map(|dir| dir.join(node_name)).filter(|path| path.is_file()) {
                Some(bundled) => (bundled.to_string_lossy().into_owned(), true),
                None => ("node".to_owned(), false),
            },
        };
        return Ok(EngineLaunch { node, entry: PathBuf::from(engine), bundled_node });
    }
    if let Some(runtime) = install_runtime {
        let entry = runtime.join("engine/main.mjs");
        if !entry.is_file() {
            return Err(CliError::new(Exit::Unavailable, "OhMyGame's installation is incomplete or still updating.")
                .next("Wait a moment and try again, or reinstall OhMyGame"));
        }
        let (node, bundled_node) = match explicit_node {
            Some(node) => (node, false),
            None => {
                let bundled = runtime.join(node_name);
                if bundled.is_file() {
                    (bundled.to_string_lossy().into_owned(), true)
                } else {
                    return Err(CliError::new(Exit::Unavailable, "OhMyGame's bundled runtime is missing or still updating.")
                        .next("Wait a moment and try again, or reinstall OhMyGame"));
                }
            }
        };
        return Ok(EngineLaunch { node, entry, bundled_node });
    }
    let entry = source_entry
        .filter(|path| path.is_file())
        .map(Path::to_path_buf)
        .ok_or_else(|| CliError::new(Exit::Unavailable, "Could not find the engine. Set OMG_ENGINE to its main file."))?;
    let node = explicit_node.unwrap_or_else(|| "node".to_owned());
    Ok(EngineLaunch { node, entry, bundled_node: false })
}

#[cfg(windows)]
mod win_mutex {
    use std::ffi::c_void;
    #[link(name = "kernel32")]
    extern "system" {
        pub fn CreateMutexW(attrs: *const c_void, initial_owner: i32, name: *const u16) -> *mut c_void;
        pub fn WaitForSingleObject(handle: *mut c_void, millis: u32) -> u32;
        pub fn ReleaseMutex(handle: *mut c_void) -> i32;
        pub fn CloseHandle(handle: *mut c_void) -> i32;
        pub fn GetLastError() -> u32;
    }
}

/// Holds the Windows session-local install mutex (`Local\OhMyGameInstall`) across packaged engine resolution and
/// process creation so an NSIS upgrade cannot delete `lib\omg` mid-launch, releasing it immediately after spawn.
#[derive(Debug)]
pub struct InstallLock {
    #[cfg(windows)]
    handle: *mut std::ffi::c_void,
    waited: bool,
}

impl InstallLock {
    fn none() -> Self {
        Self {
            #[cfg(windows)]
            handle: std::ptr::null_mut(),
            waited: false,
        }
    }

    #[cfg(test)]
    fn stub(waited: bool) -> Self {
        Self {
            #[cfg(windows)]
            handle: std::ptr::null_mut(),
            waited,
        }
    }
}

#[cfg(windows)]
impl Drop for InstallLock {
    fn drop(&mut self) {
        if !self.handle.is_null() {
            // SAFETY: `self.handle` is an owned Win32 mutex handle acquired on this thread by `acquire_install_mutex_named`.
            unsafe {
                win_mutex::ReleaseMutex(self.handle);
                win_mutex::CloseHandle(self.handle);
            }
        }
    }
}

#[cfg(windows)]
fn acquire_install_mutex_named(name: &str, timeout: Duration) -> Result<InstallLock, CliError> {
    use std::os::windows::ffi::OsStrExt;
    const WAIT_OBJECT_0: u32 = 0x0000_0000;
    const WAIT_ABANDONED: u32 = 0x0000_0080;
    const WAIT_TIMEOUT: u32 = 0x0000_0102;
    const ERROR_ACCESS_DENIED: u32 = 5;

    let wide: Vec<u16> = OsStr::new(name).encode_wide().chain(std::iter::once(0)).collect();
    let deadline = Instant::now() + timeout;
    let mut waited = false;
    loop {
        // SAFETY: `wide` is NUL-terminated UTF-16 valid for the call; returned handle is null-checked and closed.
        let handle = unsafe { win_mutex::CreateMutexW(std::ptr::null(), 0, wide.as_ptr()) };
        if handle.is_null() {
            let err = unsafe { win_mutex::GetLastError() };
            if err == ERROR_ACCESS_DENIED {
                // An elevated installer in this session may own the mutex with a stricter DACL; poll until it exits.
                if Instant::now() >= deadline {
                    return Err(CliError::new(Exit::Unavailable, "OhMyGame is currently updating. Wait a moment and try again."));
                }
                waited = true;
                std::thread::sleep(Duration::from_millis(100));
                continue;
            }
            return Err(CliError::new(Exit::Unavailable, format!("Could not coordinate with the OhMyGame installer (Windows error {err}).")));
        }
        // SAFETY: `handle` is non-null; ownership is released via `InstallLock::drop` on success or closed on error.
        let immediate = unsafe { win_mutex::WaitForSingleObject(handle, 0) };
        if immediate == WAIT_OBJECT_0 || immediate == WAIT_ABANDONED {
            return Ok(InstallLock { handle, waited });
        }
        if immediate != WAIT_TIMEOUT {
            let err = unsafe { win_mutex::GetLastError() };
            unsafe { win_mutex::CloseHandle(handle) };
            return Err(CliError::new(
                Exit::Unavailable,
                format!("Could not wait for the OhMyGame installer (wait {immediate}, Windows error {err})."),
            ));
        }
        let remaining = deadline.saturating_duration_since(Instant::now());
        let wait_ms = remaining.as_millis().min(u128::from(u32::MAX - 1)) as u32;
        // SAFETY: `handle` is non-null; owned handle is transferred to `InstallLock` on `WAIT_OBJECT_0` / `WAIT_ABANDONED`.
        let result = unsafe { win_mutex::WaitForSingleObject(handle, wait_ms) };
        if result == WAIT_OBJECT_0 || result == WAIT_ABANDONED {
            return Ok(InstallLock { handle, waited: true });
        }
        let err = unsafe { win_mutex::GetLastError() };
        unsafe { win_mutex::CloseHandle(handle) };
        if result == WAIT_TIMEOUT {
            return Err(CliError::new(Exit::Unavailable, "OhMyGame is currently updating. Wait a moment and try again."));
        }
        return Err(CliError::new(
            Exit::Unavailable,
            format!("Could not wait for the OhMyGame installer (wait {result}, Windows error {err})."),
        ));
    }
}

/// Acquires the Windows NSIS install mutex for packaged starts so the CLI waits for an active update and holds
/// ownership across engine launch. Never called on `--no-start` commands (such as installer maintenance stops).
pub fn acquire_install_lock() -> Result<InstallLock, CliError> {
    #[cfg(windows)]
    {
        if env::var_os("OMG_ENGINE").is_none_or(|value| value.is_empty()) && current_install_runtime().is_some() {
            return acquire_install_mutex_named(WINDOWS_INSTALL_MUTEX, INSTALL_WAIT_TIMEOUT);
        }
    }
    Ok(InstallLock::none())
}

pub struct EngineCommand {
    pub command: Command,
    bundled_node: bool,
}

impl EngineCommand {
    pub fn spawn_error(&self, verb: &str, cause: std::io::Error) -> CliError {
        let next = if self.bundled_node {
            "Wait a moment and try again, or reinstall OhMyGame"
        } else {
            "Install Node.js 22 or later, or set OMG_NODE"
        };
        let node = self.command.get_program().to_string_lossy();
        CliError::new(Exit::Unavailable, format!("Could not {verb} the engine with {node}: {cause}")).next(next)
    }
}

pub fn engine_command(home: &Path) -> Result<EngineCommand, CliError> {
    let install_runtime = current_install_runtime();
    let env_engine = env::var_os("OMG_ENGINE");
    let env_node = env::var_os("OMG_NODE");
    let source = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../packages/engine/src/main.ts");
    let launch = resolve_launch(install_runtime.as_deref(), env_engine.as_deref(), env_node.as_deref(), Some(&source), cfg!(windows))?;
    let mut command = Command::new(&launch.node);
    // node:sqlite (the game service's rooms) says it is experimental at every start; that's for developers, not players.
    command.arg("--disable-warning=ExperimentalWarning").arg(&launch.entry).arg("serve").arg("--home").arg(home);
    // Agents the engine runs in chats call this same omg, whatever their PATH says.
    if let Ok(exe) = env::current_exe().and_then(|exe| real_path(&exe)) {
        command.env("OMG_CLI", exe);
    }
    Ok(EngineCommand { command, bundled_node: launch.bundled_node })
}

/// Windows gives a new process every handle this one may pass on, not only the three it is told to: the engine would
/// hold the pipes of whatever ran `omg` (a script waiting for its output) until it stops. This process's own standard
/// handles stay with it.
#[cfg(windows)]
fn keep_own_handles() {
    use std::ffi::c_void;
    extern "system" {
        fn GetStdHandle(which: u32) -> *mut c_void;
        fn SetHandleInformation(handle: *mut c_void, mask: u32, flags: u32) -> i32;
    }
    const HANDLE_FLAG_INHERIT: u32 = 1;
    // STD_INPUT_HANDLE, STD_OUTPUT_HANDLE, STD_ERROR_HANDLE: -10, -11, -12.
    for which in [-10i32, -11, -12] {
        // SAFETY: both calls only read and set flags on this process's own handles; a bad one fails harmlessly.
        unsafe {
            let handle = GetStdHandle(which as u32);
            if !handle.is_null() && handle as isize != -1 {
                SetHandleInformation(handle, HANDLE_FLAG_INHERIT, 0);
            }
        }
    }
}

#[cfg(not(windows))]
fn keep_own_handles() {}

fn spawn(home: &Path) -> Result<Child, CliError> {
    fs::create_dir_all(home.join("run")).map_err(|cause| CliError::new(Exit::Unavailable, format!("Could not create {}: {cause}", home.display())))?;
    let log_path = home.join("run/engine.log");
    let rotate_lock = home.join("run/engine.log.lock");
    if let Ok(meta) = fs::metadata(&rotate_lock) {
        if meta.modified().ok().and_then(|at| at.elapsed().ok()).is_some_and(|age| age > Duration::from_secs(30)) {
            let _ = fs::remove_file(&rotate_lock);
        }
    }
    if let Ok(lock) = fs::OpenOptions::new().create_new(true).write(true).open(&rotate_lock) {
        drop(lock);
        if let Ok(meta) = fs::metadata(&log_path) {
            if meta.len() > 5 * 1024 * 1024 {
                let _ = fs::rename(&log_path, home.join("run/engine.log.1"));
            }
        }
        let _ = fs::remove_file(&rotate_lock);
    }
    let log = fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(&log_path)
        .map_err(|cause| CliError::new(Exit::Unavailable, format!("Could not open the engine log: {cause}")))?;
    #[cfg(windows)]
    let absolute_home = std::path::absolute(home).map_err(|cause| CliError::new(Exit::Unavailable, format!("Could not resolve {}: {cause}", home.display())))?;
    #[cfg(windows)]
    let home = absolute_home.as_path();
    let mut launch = engine_command(home)?;
    keep_own_handles();
    launch.command.arg("--idle-timeout").arg(AUTOSTART_IDLE_MINUTES).stdin(Stdio::null()).stdout(Stdio::null()).stderr(log);
    // Not in the folder this command ran in, nor in the home: Windows won't rename or delete a folder a program works
    // in, and keeps the home busy a moment after the engine has exited, so `omg stop` then deleting it would fail.
    // Every call says its own folder. On Windows resolve even relative homes before choosing a working directory.
    #[cfg(windows)]
    {
        let cwd = engine_working_dir(home).ok_or_else(|| CliError::new(Exit::Unavailable, format!("Could not find a working directory outside {}.", home.display())))?;
        launch.command.current_dir(cwd);
    }
    #[cfg(not(windows))]
    if home.is_absolute() {
        launch.command.current_dir(user_dir().filter(|dir| dir.is_absolute() && dir.is_dir()).unwrap_or_else(|| home.to_path_buf()));
    }
    #[cfg(unix)]
    {
        // Its own process group, so Ctrl-C in this terminal leaves the engine running.
        use std::os::unix::process::CommandExt;
        launch.command.process_group(0);
    }
    #[cfg(windows)]
    configure_engine_console(&mut launch.command);
    launch.command.spawn().map_err(|cause| launch.spawn_error("start", cause))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{Read, Write};
    use std::net::TcpListener;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn temp_home(tag: &str) -> PathBuf {
        let stamp = SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos();
        let dir = env::temp_dir().join(format!("omg-cli-engine-{tag}-{stamp}"));
        fs::create_dir_all(dir.join("run")).unwrap();
        dir
    }

    fn exit_child(code: i32) -> Child {
        #[cfg(unix)]
        let child = Command::new("/bin/sh").args(["-c", &format!("exit {code}")]).spawn().unwrap();
        #[cfg(windows)]
        let child = Command::new("cmd").args(["/C", &format!("exit /b {code}")]).spawn().unwrap();
        child
    }

    fn stay_alive_child() -> Child {
        #[cfg(unix)]
        let child = Command::new("/bin/sh").args(["-c", "sleep 5"]).spawn().unwrap();
        #[cfg(windows)]
        let child = Command::new("cmd").args(["/C", "ping -n 6 127.0.0.1 >nul"]).spawn().unwrap();
        child
    }

    #[test]
    fn connect_detects_immediate_boot_failure_without_stalling() {
        let home = temp_home("fail-fast");
        let started = Instant::now();
        let result = connect_with(&home, true, Duration::from_secs(10), || Ok(InstallLock::none()), || Ok(exit_child(1)));
        let err = result.unwrap_err();
        assert!(started.elapsed() < Duration::from_secs(2), "stalled for {:?}", started.elapsed());
        assert!(err.message.contains("exited before starting (code 1)"), "unexpected error: {}", err.message);
        let _ = fs::remove_dir_all(&home);
    }

    #[test]
    fn connect_respawns_after_exit_code_3_once_shutting_down_lock_clears() {
        let home = temp_home("exit3-race");
        let lock_path = home.join(LOCK_FILE);
        fs::write(&lock_path, "999999\n").unwrap();

        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let server = std::thread::spawn(move || {
            if let Ok((mut stream, _)) = listener.accept() {
                let mut buf = [0u8; 512];
                let _ = stream.read(&mut buf);
                let _ = stream.write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok");
            }
        });

        let lock_to_clear = lock_path.clone();
        let cleaner = std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(120));
            let _ = fs::remove_file(lock_to_clear);
        });

        let mut locks = 0u32;
        let mut attempts = 0u32;
        let endpoint_file = home.join(ENDPOINT_FILE);
        let result = connect_with(
            &home,
            true,
            Duration::from_secs(5),
            || {
                locks += 1;
                Ok(InstallLock::none())
            },
            || {
                attempts += 1;
                if attempts == 1 {
                    Ok(exit_child(3))
                } else {
                    let endpoint = format!(r#"{{"protocolVersion":{PROTOCOL_VERSION},"url":"http://127.0.0.1:{port}","token":"tok","pid":1,"startedAt":"2026-01-01T00:00:00Z"}}"#);
                    fs::write(&endpoint_file, endpoint).unwrap();
                    Ok(stay_alive_child())
                }
            },
        );
        let endpoint = result.expect("expected connect_with to respawn and connect");
        assert_eq!(locks, 2, "both initial spawn and exit-3 respawn must acquire the install lock");
        assert_eq!(attempts, 2);
        assert_eq!(endpoint.url, format!("http://127.0.0.1:{port}"));
        let _ = cleaner.join();
        let _ = server.join();
        let _ = fs::remove_dir_all(&home);
    }

    #[test]
    fn parses_msix_registry_keys_and_values_newest_first() {
        let keys_output = "\
HKEY_CURRENT_USER\\Software\\Classes\\Local Settings\\Software\\Microsoft\\Windows\\CurrentVersion\\AppModel\\Repository\\Packages\\OpenAI.Codex_26.1209.2770.0_x64__2p2nqsd0c76g0
HKEY_CURRENT_USER\\Software\\Classes\\Local Settings\\Software\\Microsoft\\Windows\\CurrentVersion\\AppModel\\Repository\\Packages\\OpenAI.Codex_26.1210.100.0_x64__2p2nqsd0c76g0
HKEY_CURRENT_USER\\Software\\Classes\\Local Settings\\Software\\Microsoft\\Windows\\CurrentVersion\\AppModel\\Repository\\Packages\\openai.codex_26.1209.2770.0_x64__2p2nqsd0c76g0

End of search: 3 match(es) found.
";
        let keys = parse_reg_subkeys(keys_output, "OpenAI.Codex_");
        assert_eq!(
            keys,
            vec![
                r"HKEY_CURRENT_USER\Software\Classes\Local Settings\Software\Microsoft\Windows\CurrentVersion\AppModel\Repository\Packages\OpenAI.Codex_26.1210.100.0_x64__2p2nqsd0c76g0",
                r"HKEY_CURRENT_USER\Software\Classes\Local Settings\Software\Microsoft\Windows\CurrentVersion\AppModel\Repository\Packages\OpenAI.Codex_26.1209.2770.0_x64__2p2nqsd0c76g0",
            ]
        );

        let value_output = "\
HKEY_CURRENT_USER\\...\\OpenAI.Codex_26.1210.100.0_x64__2p2nqsd0c76g0
    PackageRootFolder    REG_SZ    C:\\Program Files\\WindowsApps\\OpenAI.Codex_26.1210.100.0_x64__2p2nqsd0c76g0
";
        assert_eq!(
            parse_reg_value(value_output, "PackageRootFolder").as_deref(),
            Some(r"C:\Program Files\WindowsApps\OpenAI.Codex_26.1210.100.0_x64__2p2nqsd0c76g0")
        );
    }

    #[test]
    fn versioned_subdirs_and_saved_agent_program() {
        let dir = temp_home("agent-discovery");
        let root = dir.join("claude-code");
        fs::create_dir_all(root.join("2.1.2")).unwrap();
        fs::create_dir_all(root.join("2.1.10")).unwrap();
        fs::create_dir_all(root.join(".hidden")).unwrap();
        let ordered: Vec<String> = versioned_subdirs(&root).into_iter().map(|path| path.file_name().unwrap().to_string_lossy().into_owned()).collect();
        assert_eq!(ordered, vec!["2.1.10", "2.1.2"]);

        fs::write(dir.join("programs.json"), r#"{"version":1,"codex":"/custom/codex","claude":"  "}"#).unwrap();
        assert_eq!(saved_agent_program(&dir, "codex"), Some(PathBuf::from("/custom/codex")));
        assert_eq!(saved_agent_program(&dir, "claude"), None);
        assert_eq!(saved_agent_program(&dir, "opencode"), None);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn read_new_log_tail_captures_new_lines_handles_rotation_and_redacts_secrets() {
        let dir = temp_home("log-tail");
        let log_path = dir.join("run/engine.log");
        fs::write(&log_path, "old line 1\nold line 2\n").unwrap();
        let offset = log_file_len(&log_path);
        // Nothing new yet -> None.
        assert_eq!(read_new_log_tail(&log_path, offset), None);

        // Append 12 new lines including secrets: keeps last 10 lines only, drops old lines, redacts secrets.
        let mut appended = String::new();
        for i in 1..=11 {
            appended.push_str(&format!("boot step {i}\n"));
        }
        appended.push_str("Error: auth Bearer supersecrettoken12345 failed with sk-abcdefgh1234567890 via http://pat:hunter2@127.0.0.1:7890\n");
        let mut file = fs::OpenOptions::new().append(true).open(&log_path).unwrap();
        file.write_all(appended.as_bytes()).unwrap();
        drop(file);

        let tail = read_new_log_tail(&log_path, offset).expect("expected new tail");
        assert!(!tail.contains("old line"));
        assert!(!tail.contains("boot step 1\n"));
        assert!(!tail.contains("boot step 2\n"));
        assert!(tail.contains("boot step 3"));
        assert!(tail.contains("Bearer [redacted]"));
        assert!(!tail.contains("supersecrettoken12345"));
        assert!(!tail.contains("sk-abcdefgh1234567890"));
        assert!(tail.contains("http://pat:***@127.0.0.1:7890"));
        assert!(!tail.contains("hunter2"));
        assert_eq!(tail.lines().count(), MAX_LOG_TAIL_LINES);

        // Log rotation: file becomes shorter than prior offset -> reads from start of rotated file.
        let before_rotate = log_file_len(&log_path);
        fs::write(&log_path, "EADDRINUSE: port busy\n").unwrap();
        assert_eq!(read_new_log_tail(&log_path, before_rotate).as_deref(), Some("EADDRINUSE: port busy"));

        // Large single line exceeding MAX_LOG_TAIL_BYTES is truncated cleanly on a char boundary keeping the tail.
        let huge_offset = log_file_len(&log_path);
        let huge = format!("{}{}\n", "x".repeat(2000), "ROOT_CAUSE_END");
        let mut file = fs::OpenOptions::new().append(true).open(&log_path).unwrap();
        file.write_all(huge.as_bytes()).unwrap();
        drop(file);
        let capped = read_new_log_tail(&log_path, huge_offset).expect("expected capped tail");
        assert!(capped.len() <= MAX_LOG_TAIL_BYTES);
        assert!(capped.starts_with('…'));
        assert!(capped.ends_with("ROOT_CAUSE_END"));

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn connect_includes_new_engine_log_tail_on_early_exit() {
        let home = temp_home("fail-log-tail");
        let log_path = home.join("run/engine.log");
        fs::write(&log_path, "previous session line\n").unwrap();
        let err = connect_with(&home, true, Duration::from_secs(5), || Ok(InstallLock::none()), || {
            let mut file = fs::OpenOptions::new().append(true).open(&log_path).unwrap();
            writeln!(file, "SyntaxError: broken engine boot").unwrap();
            Ok(exit_child(1))
        })
        .unwrap_err();
        assert!(err.message.contains("exited before starting (code 1)"), "unexpected error: {}", err.message);
        assert!(err.message.contains("SyntaxError: broken engine boot"), "missing log tail: {}", err.message);
        assert!(!err.message.contains("previous session line"), "leaked old log: {}", err.message);
        let _ = fs::remove_dir_all(&home);
    }

    #[test]
    fn connect_waits_for_install_only_when_starting_and_reuses_ready_endpoint() {
        let home = temp_home("install-wait");
        let mut waited = 0u32;
        let err = connect_with(
            &home,
            false,
            Duration::from_secs(2),
            || {
                waited += 1;
                Ok(InstallLock::none())
            },
            || unreachable!("--no-start must never spawn"),
        )
        .unwrap_err();
        assert_eq!(err.exit, Exit::Unavailable);
        assert_eq!(waited, 0, "--no-start must skip install mutex wait");

        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let server = std::thread::spawn(move || {
            if let Ok((mut stream, _)) = listener.accept() {
                let mut buf = [0u8; 512];
                let _ = stream.read(&mut buf);
                let _ = stream.write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok");
            }
        });
        let endpoint_file = home.join(ENDPOINT_FILE);
        let mut spawned = 0u32;
        let endpoint = connect_with(
            &home,
            true,
            Duration::from_secs(2),
            || {
                waited += 1;
                let text = format!(r#"{{"protocolVersion":{PROTOCOL_VERSION},"url":"http://127.0.0.1:{port}","token":"tok","pid":1,"startedAt":"2026-01-01T00:00:00Z"}}"#);
                fs::write(&endpoint_file, text).unwrap();
                Ok(InstallLock::stub(true))
            },
            || {
                spawned += 1;
                Ok(stay_alive_child())
            },
        )
        .expect("should reuse endpoint that became healthy while waiting for install");
        assert_eq!(waited, 1);
        assert_eq!(spawned, 0);
        assert_eq!(endpoint.url, format!("http://127.0.0.1:{port}"));
        let _ = server.join();
        let _ = fs::remove_dir_all(&home);
    }

    #[test]
    fn resolve_launch_refuses_path_node_for_incomplete_packaged_installs() {
        let dir = temp_home("packaged-launch");
        let source = dir.join("repo/packages/engine/src/main.ts");
        fs::create_dir_all(source.parent().unwrap()).unwrap();
        fs::write(&source, "// source").unwrap();

        // Windows NSIS install detected via uninstall.exe even while lib/omg is absent mid-update.
        let win_root = dir.join("win-nsis");
        fs::create_dir_all(win_root.join("bin")).unwrap();
        fs::write(win_root.join("uninstall.exe"), "").unwrap();
        let win_runtime = detect_install_runtime(&win_root.join("bin/omg.exe"), true, false).expect("NSIS install should be detected");
        assert_eq!(win_runtime, win_root.join("lib/omg"));

        // Missing main.mjs fails closed instead of falling back to repository source.
        let missing_entry = resolve_launch(Some(&win_runtime), None, None, Some(&source), true).unwrap_err();
        assert_eq!(missing_entry.exit, Exit::Unavailable);
        assert!(missing_entry.message.contains("incomplete or still updating"));

        // Present main.mjs without bundled node.exe fails closed instead of falling back to system PATH `node`.
        fs::create_dir_all(win_runtime.join("engine")).unwrap();
        fs::write(win_runtime.join("engine/main.mjs"), "// bundle").unwrap();
        let missing_node = resolve_launch(Some(&win_runtime), None, None, Some(&source), true).unwrap_err();
        assert_eq!(missing_node.exit, Exit::Unavailable);
        assert!(missing_node.message.contains("bundled runtime is missing"));

        // Explicit OMG_NODE override still works (and keeps Node/OMG_NODE recovery hints), while complete packaged layout uses bundled node.exe.
        let explicit = resolve_launch(Some(&win_runtime), None, Some(OsStr::new("C:\\custom\\node.exe")), Some(&source), true).unwrap();
        assert_eq!(explicit.node, "C:\\custom\\node.exe");
        assert!(!explicit.bundled_node);
        let override_cmd = EngineCommand { command: Command::new(&explicit.node), bundled_node: explicit.bundled_node };
        assert!(override_cmd.spawn_error("start", std::io::Error::other("missing")).next.unwrap().contains("OMG_NODE"));

        fs::write(win_runtime.join("node.exe"), "").unwrap();
        let complete = resolve_launch(Some(&win_runtime), None, None, Some(&source), true).unwrap();
        assert_eq!(complete.node, win_runtime.join("node.exe").to_string_lossy());
        assert_eq!(complete.entry, win_runtime.join("engine/main.mjs"));
        assert!(complete.bundled_node);
        let bundled_cmd = EngineCommand { command: Command::new(&complete.node), bundled_node: complete.bundled_node };
        assert!(bundled_cmd.spawn_error("start", std::io::Error::other("missing")).next.unwrap().contains("reinstall OhMyGame"));

        // macOS .app bundle always resolves Contents/Resources/omg and refuses PATH fallback when node is absent.
        let mac_cli = dir.join("OhMyGame.app/Contents/MacOS/omg");
        fs::create_dir_all(mac_cli.parent().unwrap()).unwrap();
        let mac_runtime = detect_install_runtime(&mac_cli, false, true).expect("macOS bundle should be detected");
        assert_eq!(mac_runtime, dir.join("OhMyGame.app/Contents/Resources/omg"));
        fs::create_dir_all(mac_runtime.join("engine")).unwrap();
        fs::write(mac_runtime.join("engine/main.mjs"), "// bundle").unwrap();
        assert!(resolve_launch(Some(&mac_runtime), None, None, Some(&source), false).is_err());

        // Source checkout (not under bin/ or Contents/MacOS) retains source entry + PATH node.
        let dev_cli = dir.join("crates/omg/target/debug/omg");
        assert_eq!(detect_install_runtime(&dev_cli, false, true), None);
        let dev = resolve_launch(None, None, None, Some(&source), false).unwrap();
        assert_eq!(dev, EngineLaunch { node: "node".to_owned(), entry: source.clone(), bundled_node: false });

        // Explicit OMG_ENGINE override bypasses packaged guard.
        let override_launch = resolve_launch(Some(&mac_runtime), Some(source.as_os_str()), None, None, false).unwrap();
        assert_eq!(override_launch, EngineLaunch { node: "node".to_owned(), entry: source, bundled_node: false });

        let _ = fs::remove_dir_all(&dir);
    }

    #[cfg(windows)]
    #[test]
    fn windows_install_mutex_waits_for_release_handles_abandoned_and_times_out() {
        use std::ffi::c_void;
        use std::os::windows::ffi::OsStrExt;
        let stamp = SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos();
        let name = format!(r"Local\OhMyGameInstallTest_{stamp}");
        let wide: Vec<u16> = OsStr::new(&name).encode_wide().chain(std::iter::once(0)).collect();

        // Uncontested mutex acquires immediately without waiting and releases on drop.
        {
            let lock = acquire_install_mutex_named(&name, Duration::from_secs(1)).expect("uncontested acquire");
            assert!(!lock.waited);
        }

        // Held mutex times out when held past timeout, and blocks waiter until released.
        let (held_tx, held_rx) = std::sync::mpsc::channel();
        let (release_tx, release_rx) = std::sync::mpsc::channel();
        let holder_wide = wide.clone();
        let holder = std::thread::spawn(move || {
            let handle = unsafe { win_mutex::CreateMutexW(std::ptr::null(), 1, holder_wide.as_ptr()) };
            assert!(!handle.is_null());
            held_tx.send(()).unwrap();
            let _ = release_rx.recv();
            unsafe {
                win_mutex::ReleaseMutex(handle);
                win_mutex::CloseHandle(handle);
            }
        });
        held_rx.recv().unwrap();
        let timed_out = acquire_install_mutex_named(&name, Duration::from_millis(80)).unwrap_err();
        assert_eq!(timed_out.exit, Exit::Unavailable);
        assert!(timed_out.message.contains("currently updating"));

        let (started_tx, started_rx) = std::sync::mpsc::channel();
        let waiter_name = name.clone();
        let waiter = std::thread::spawn(move || {
            let started = Instant::now();
            started_tx.send(()).unwrap();
            let lock = acquire_install_mutex_named(&waiter_name, Duration::from_secs(5))?;
            let waited = lock.waited;
            drop(lock);
            Ok::<(bool, Duration), CliError>((waited, started.elapsed()))
        });
        started_rx.recv().unwrap();
        std::thread::sleep(Duration::from_millis(120));
        release_tx.send(()).unwrap();
        let (waited, elapsed) = waiter.join().unwrap().expect("waiter should acquire after release");
        assert!(waited, "waiter should observe held mutex before acquiring");
        assert!(elapsed >= Duration::from_millis(50), "waiter returned too early: {elapsed:?}");
        holder.join().unwrap();

        // Abandoned mutex (holder thread exits without releasing while handle stays open) acquires cleanly.
        let (handle_tx, handle_rx) = std::sync::mpsc::channel();
        let abandoned_wide = wide;
        let crashed = std::thread::spawn(move || {
            let handle = unsafe { win_mutex::CreateMutexW(std::ptr::null(), 1, abandoned_wide.as_ptr()) };
            assert!(!handle.is_null());
            handle_tx.send(handle as usize).unwrap();
            // Exit thread without calling ReleaseMutex to simulate installer crash/abort.
        });
        let leaked_handle = handle_rx.recv().unwrap();
        crashed.join().unwrap();
        let abandoned = acquire_install_mutex_named(&name, Duration::from_secs(5)).expect("abandoned mutex should be acquired");
        drop(abandoned);
        unsafe { win_mutex::CloseHandle(leaked_handle as *mut c_void) };
    }

    #[cfg(windows)]
    #[test]
    fn windows_console_probe() {
        let Ok(role) = env::var("OMG_TEST_ENGINE_CONSOLE_PROBE") else {
            return;
        };
        let out = PathBuf::from(env::var_os("OMG_TEST_CONSOLE_OUT").expect("probe output path"));
        if role == "parent" {
            let exe = env::current_exe().expect("test binary path");
            let status = Command::new(exe)
                .args(["--exact", "engine::tests::windows_console_probe", "--nocapture"])
                .env("OMG_TEST_ENGINE_CONSOLE_PROBE", "child")
                .env("OMG_TEST_CONSOLE_PARENT_PID", std::process::id().to_string())
                .env("OMG_TEST_CONSOLE_OUT", &out)
                .status()
                .expect("unhidden grandchild should run");
            assert!(status.success(), "grandchild failed: {status}");
            return;
        }
        if role == "child" {
            let parent: u32 = env::var("OMG_TEST_CONSOLE_PARENT_PID").expect("parent pid").parse().expect("u32 pid");
            let (pids, has_window) = console_state();
            let payload = serde_json::json!({
                "parent": parent,
                "self": std::process::id(),
                "hasConsole": has_console(),
                "hasWindow": has_window,
                "pids": pids,
            });
            fs::write(&out, payload.to_string()).expect("write probe output");
        }
    }

    #[cfg(windows)]
    #[test]
    fn windows_engine_spawn_gives_unhidden_children_a_shared_hidden_console() {
        const DETACHED_PROCESS: u32 = 0x0000_0008;
        assert_eq!(WINDOWS_ENGINE_CREATION_FLAGS & CREATE_NEW_PROCESS_GROUP, CREATE_NEW_PROCESS_GROUP);
        assert_eq!(WINDOWS_ENGINE_CREATION_FLAGS & DETACHED_PROCESS, 0);

        let stamp = SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos();
        let out = env::temp_dir().join(format!("omg-engine-console-probe-{}-{stamp}.json", std::process::id()));
        let exe = env::current_exe().expect("test binary path");
        let mut cmd = Command::new(exe);
        cmd.args(["--exact", "engine::tests::windows_console_probe", "--nocapture"])
            .env("OMG_TEST_ENGINE_CONSOLE_PROBE", "parent")
            .env("OMG_TEST_CONSOLE_OUT", &out);
        configure_engine_console(&mut cmd);
        let output = cmd.output().expect("engine-configured parent should run");
        let body = fs::read_to_string(&out);
        let _ = fs::remove_file(&out);
        assert!(
            output.status.success(),
            "parent failed ({}): stdout={} stderr={}",
            output.status,
            String::from_utf8_lossy(&output.stdout),
            String::from_utf8_lossy(&output.stderr),
        );
        let report: serde_json::Value = serde_json::from_str(&body.expect("probe output missing")).expect("valid probe json");
        let parent_pid = report["parent"].as_u64().expect("parent pid");
        let self_pid = report["self"].as_u64().expect("self pid");
        let pids: Vec<u64> = report["pids"].as_array().expect("pids array").iter().filter_map(serde_json::Value::as_u64).collect();
        assert_eq!(report["hasConsole"].as_bool(), Some(true), "grandchild must be attached to a console: {report}");
        assert_eq!(report["hasWindow"].as_bool(), Some(false), "grandchild must not have a visible console window: {report}");
        assert!(pids.contains(&self_pid), "grandchild PID missing from its own console list: {report}");
        assert!(pids.contains(&parent_pid), "grandchild should inherit the parent's hidden console: {report}");
    }
}

//! Finding the engine, and starting it when it is not running.

use crate::output::{CliError, Exit};
use crate::protocol::{Endpoint, ENDPOINT_FILE, LOCK_FILE, PROTOCOL_VERSION};
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::time::{Duration, Instant};
use std::{env, fs};

const START_TIMEOUT: Duration = Duration::from_secs(15);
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

/// The person's own folder: `HOME`, or `USERPROFILE` on Windows.
pub fn user_dir() -> Option<PathBuf> {
    env::var_os("HOME").or_else(|| env::var_os("USERPROFILE")).filter(|value| !value.is_empty()).map(PathBuf::from)
}

/// Writes `bytes` to `temporary`, then renames it over `file`, on Windows waiting out a program that holds `file` open
/// (access denied, sharing or lock violation). `temporary` goes when either step fails.
pub fn write_replacing_bytes(temporary: &Path, file: &Path, bytes: &[u8]) -> std::io::Result<()> {
    if let Err(cause) = fs::write(temporary, bytes) {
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

/// Writes `text` to `temporary`, then renames it over `file` (see `write_replacing_bytes`).
pub fn write_replacing(temporary: &Path, file: &Path, text: &str) -> std::io::Result<()> {
    write_replacing_bytes(temporary, file, text.as_bytes())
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

/// Reads the engine endpoint file without probing `/v1/health`, for optimistic warm-path calls that fall back to `connect`/`reconnect` on failure.
pub fn cached_endpoint(home: &Path) -> Option<Endpoint> {
    let text = fs::read_to_string(home.join(ENDPOINT_FILE)).ok()?;
    serde_json::from_str::<Endpoint>(&text).ok().filter(|endpoint| endpoint.protocol_version == PROTOCOL_VERSION)
}

fn health_agent() -> ureq::Agent {
    ureq::AgentBuilder::new().timeout(Duration::from_millis(800)).build()
}

fn healthy_with(agent: &ureq::Agent, endpoint: &Endpoint) -> bool {
    agent.get(&format!("{}/v1/health", endpoint.url)).call().map(|response| response.status() == 200).unwrap_or(false)
}

pub fn healthy(endpoint: &Endpoint) -> bool {
    healthy_with(&health_agent(), endpoint)
}

/// The running engine's endpoint, starting the engine first when `start` is set.
pub fn connect(home: &Path, start: bool) -> Result<Endpoint, CliError> {
    connect_with(home, start, START_TIMEOUT, || spawn(home))
}

fn connect_with(home: &Path, start: bool, timeout: Duration, mut start_engine: impl FnMut() -> Result<Child, CliError>) -> Result<Endpoint, CliError> {
    let agent = health_agent();
    let mut dead_endpoint: Option<(String, String)> = None;
    if let Some(endpoint) = cached_endpoint(home) {
        if healthy_with(&agent, &endpoint) {
            return Ok(endpoint);
        }
        dead_endpoint = Some((endpoint.url, endpoint.token));
    }
    if !start {
        return Err(CliError::new(Exit::Unavailable, "The engine is not running.").next("omg status"));
    }
    // In a chat the engine that runs it is up: not reaching it means the agent's sandbox blocks it, and an engine
    // started in there would be a stray one.
    if env::var_os("OMG_CHAT").is_some_and(|chat| !chat.is_empty()) {
        return Err(CliError::new(Exit::Unavailable, "OhMyGame can't be reached from this sandbox.").next("the ohmygame MCP tools in this chat"));
    }
    let is_fresh = |endpoint: &Endpoint, dead: &Option<(String, String)>| {
        dead.as_ref().is_none_or(|(url, token)| endpoint.url != *url || endpoint.token != *token)
    };
    let log_path = home.join("run/engine.log");
    let mut log_offset = log_file_len(&log_path);
    let mut child = Some(start_engine()?);
    let mut respawns = 0u32;
    let deadline = Instant::now() + timeout;
    while Instant::now() < deadline {
        if let Some(endpoint) = cached_endpoint(home) {
            if is_fresh(&endpoint, &dead_endpoint) && healthy_with(&agent, &endpoint) {
                return Ok(endpoint);
            }
        }
        if let Some(active) = child.as_mut() {
            if let Ok(Some(status)) = active.try_wait() {
                if let Some(endpoint) = cached_endpoint(home) {
                    if is_fresh(&endpoint, &dead_endpoint) && healthy_with(&agent, &endpoint) {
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
fn codex_store_dirs() -> Vec<PathBuf> {
    use std::os::windows::process::CommandExt;
    const CREATE_NO_WINDOW: u32 = 0x08000000;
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

/// A file of the installed package (`bin/omg` + `lib/omg/...`, or a self-contained macOS `.app` bundle), found from
/// this binary's real location (`bin/omg` or `~/.local/bin/omg` may be a symlink).
fn installed(relative: &str) -> Option<PathBuf> {
    let exe = env::current_exe().ok()?;
    let exe = real_path(&exe).unwrap_or(exe);
    let bin = exe.parent()?;
    let base = bin.parent()?;
    // OhMyGame.app keeps lib/omg as Contents/Resources/omg.
    let path = if cfg!(target_os = "macos") && bin.ends_with("MacOS") && base.ends_with("Contents") {
        base.join("Resources/omg").join(relative.strip_prefix("lib/omg/")?)
    } else {
        base.join(relative)
    };
    path.exists().then_some(path)
}

/// The engine program: `OMG_ENGINE`, the copy installed next to this binary, or the repository's source.
pub fn engine_entry() -> Option<PathBuf> {
    if let Some(path) = env::var_os("OMG_ENGINE").filter(|value| !value.is_empty()) {
        return Some(PathBuf::from(path));
    }
    if let Some(path) = installed("lib/omg/engine/main.mjs") {
        return Some(path);
    }
    let source = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../packages/engine/src/main.ts");
    source.exists().then_some(source)
}

/// The Node that runs the engine: `OMG_NODE`, the one installed next to this binary, or `node` on the PATH.
pub fn node() -> String {
    if let Some(node) = env::var("OMG_NODE").ok().filter(|value| !value.is_empty()) {
        return node;
    }
    let name = if cfg!(windows) { "lib/omg/node.exe" } else { "lib/omg/node" };
    installed(name).map(|path| path.to_string_lossy().into_owned()).unwrap_or_else(|| "node".to_owned())
}

pub fn engine_command(home: &Path) -> Result<Command, CliError> {
    let entry = engine_entry().ok_or_else(|| {
        CliError::new(Exit::Unavailable, "Could not find the engine. Set OMG_ENGINE to its main file.")
    })?;
    let mut command = Command::new(node());
    // node:sqlite (the game service's rooms) says it is experimental at every start; that's for developers, not players.
    command.arg("--disable-warning=ExperimentalWarning").arg(entry).arg("serve").arg("--home").arg(home);
    // Agents the engine runs in chats call this same omg, whatever their PATH says.
    if let Ok(exe) = env::current_exe().and_then(|exe| real_path(&exe)) {
        command.env("OMG_CLI", exe);
    }
    Ok(command)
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
    let mut command = engine_command(home)?;
    keep_own_handles();
    command.arg("--idle-timeout").arg(AUTOSTART_IDLE_MINUTES).stdin(Stdio::null()).stdout(Stdio::null()).stderr(log);
    // Not in the folder this command ran in, nor in the home: Windows won't rename or delete a folder a program works
    // in, and keeps the home busy a moment after the engine has exited, so `omg stop` then deleting it would fail.
    // Every call says its own folder. On Windows resolve even relative homes before choosing a working directory.
    #[cfg(windows)]
    {
        let cwd = engine_working_dir(home).ok_or_else(|| CliError::new(Exit::Unavailable, format!("Could not find a working directory outside {}.", home.display())))?;
        command.current_dir(cwd);
    }
    #[cfg(not(windows))]
    if home.is_absolute() {
        command.current_dir(user_dir().filter(|dir| dir.is_absolute() && dir.is_dir()).unwrap_or_else(|| home.to_path_buf()));
    }
    #[cfg(unix)]
    {
        // Its own process group, so Ctrl-C in this terminal leaves the engine running.
        use std::os::unix::process::CommandExt;
        command.process_group(0);
    }
    #[cfg(windows)]
    {
        // No console and its own process group, so closing this terminal or Ctrl-C leaves the engine running.
        use std::os::windows::process::CommandExt;
        const DETACHED_PROCESS: u32 = 0x0000_0008;
        const CREATE_NEW_PROCESS_GROUP: u32 = 0x0000_0200;
        command.creation_flags(DETACHED_PROCESS | CREATE_NEW_PROCESS_GROUP);
    }
    command.spawn().map_err(|cause| {
        CliError::new(Exit::Unavailable, format!("Could not start the engine with {}: {cause}", node())).next("Install Node.js 22 or later, or set OMG_NODE")
    })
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
        let result = connect_with(&home, true, Duration::from_secs(10), || Ok(exit_child(1)));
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

        let mut attempts = 0u32;
        let endpoint_file = home.join(ENDPOINT_FILE);
        let result = connect_with(&home, true, Duration::from_secs(5), || {
            attempts += 1;
            if attempts == 1 {
                Ok(exit_child(3))
            } else {
                let endpoint = format!(r#"{{"protocolVersion":{PROTOCOL_VERSION},"url":"http://127.0.0.1:{port}","token":"tok","pid":1,"startedAt":"2026-01-01T00:00:00Z"}}"#);
                fs::write(&endpoint_file, endpoint).unwrap();
                Ok(stay_alive_child())
            }
        });
        let endpoint = result.expect("expected connect_with to respawn and connect");
        assert_eq!(attempts, 2);
        assert_eq!(endpoint.url, format!("http://127.0.0.1:{port}"));
        let _ = cleaner.join();
        let _ = server.join();
        let _ = fs::remove_dir_all(&home);
    }

    #[test]
    fn connect_skips_stale_dead_endpoint_until_fresh_endpoint_is_written() {
        let home = temp_home("dead-endpoint-skip");
        // Bind and immediately drop a listener to guarantee a closed loopback port for the stale endpoint.
        let dead_port = TcpListener::bind("127.0.0.1:0").unwrap().local_addr().unwrap().port();
        let endpoint_file = home.join(ENDPOINT_FILE);
        let stale = format!(r#"{{"protocolVersion":{PROTOCOL_VERSION},"url":"http://127.0.0.1:{dead_port}","token":"stale","pid":1,"startedAt":"2026-01-01T00:00:00Z"}}"#);
        fs::write(&endpoint_file, stale).unwrap();

        let live_listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let live_port = live_listener.local_addr().unwrap().port();
        let server = std::thread::spawn(move || {
            if let Ok((mut stream, _)) = live_listener.accept() {
                let mut buf = [0u8; 512];
                let _ = stream.read(&mut buf);
                let _ = stream.write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok");
            }
        });

        let writer_file = endpoint_file.clone();
        let writer = std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(100));
            let fresh = format!(r#"{{"protocolVersion":{PROTOCOL_VERSION},"url":"http://127.0.0.1:{live_port}","token":"fresh","pid":2,"startedAt":"2026-01-01T00:00:01Z"}}"#);
            fs::write(&writer_file, fresh).unwrap();
        });

        let endpoint = connect_with(&home, true, Duration::from_secs(5), || Ok(stay_alive_child())).expect("should connect to fresh endpoint");
        assert_eq!(endpoint.url, format!("http://127.0.0.1:{live_port}"));
        assert_eq!(endpoint.token, "fresh");
        let _ = writer.join();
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
        let err = connect_with(&home, true, Duration::from_secs(5), || {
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
}

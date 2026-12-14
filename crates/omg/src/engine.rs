//! Finding the engine, and starting it when it is not running.

use crate::output::{CliError, Exit};
use crate::protocol::{Endpoint, ENDPOINT_FILE, LOCK_FILE, PROTOCOL_VERSION};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::time::{Duration, Instant};
use std::{env, fs};

const START_TIMEOUT: Duration = Duration::from_secs(15);
const MAX_LOCK_RESPAWNS: u32 = 3;
/// An engine the CLI started stops itself after this many idle minutes.
const AUTOSTART_IDLE_MINUTES: &str = "30";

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
    connect_with(home, start, START_TIMEOUT, || spawn(home))
}

fn connect_with(home: &Path, start: bool, timeout: Duration, mut start_engine: impl FnMut() -> Result<Child, CliError>) -> Result<Endpoint, CliError> {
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
    let mut child = Some(start_engine()?);
    let mut respawns = 0u32;
    let deadline = Instant::now() + timeout;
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
                return Err(CliError::new(
                    Exit::Unavailable,
                    format!("{detail} See {}.", home.join("run/engine.log").display()),
                ));
            }
        } else if !home.join(LOCK_FILE).exists() && respawns < MAX_LOCK_RESPAWNS {
            respawns += 1;
            child = Some(start_engine()?);
            continue;
        }
        std::thread::sleep(Duration::from_millis(40));
    }
    Err(CliError::new(
        Exit::Unavailable,
        format!("The engine did not start within {} seconds. See {}.", timeout.as_secs(), home.join("run/engine.log").display()),
    ))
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

/// Where an agent's program is (`findProgram` in the engine's chat/driver.ts):
/// its `OMG_` setting, the PATH, then the folders installers use.
pub fn find_agent(agent: &str, home: &Path) -> Option<PathBuf> {
    let (setting, name) = match agent {
        "claude" => ("OMG_CLAUDE", "claude"),
        "codex" => ("OMG_CODEX", "codex"),
        "antigravity" | "agy" => ("OMG_ANTIGRAVITY", "agy"),
        "opencode" => ("OMG_OPENCODE", "opencode"),
        _ => return None,
    };
    if let Some(chosen) = env::var_os(setting).filter(|value| !value.is_empty()) {
        return program_file(Path::new(&chosen));
    }
    let mut folders: Vec<PathBuf> = env::var_os("PATH").map(|path| env::split_paths(&path).collect()).unwrap_or_default();
    folders.push(home.join(".local/bin"));
    if agent == "claude" {
        folders.push(home.join(".claude/local"));
    }
    folders.push(home.join(".opencode/bin"));
    #[cfg(windows)]
    {
        if let Some(local) = env::var_os("LOCALAPPDATA").filter(|value| !value.is_empty()) {
            folders.push(PathBuf::from(local).join(name).join("bin"));
        }
        if let Some(roaming) = env::var_os("APPDATA").filter(|value| !value.is_empty()) {
            folders.push(PathBuf::from(roaming).join("npm"));
        }
    }
    #[cfg(not(windows))]
    {
        folders.extend([home.join(".bun/bin"), home.join(".volta/bin"), home.join(".cargo/bin"), PathBuf::from("/opt/homebrew/bin"), PathBuf::from("/usr/local/bin")]);
    }
    folders.into_iter().find_map(|folder| program_file(&folder.join(name)))
}

/// A file of the installed package (`bin/omg` + `lib/omg/...`, or a self-contained macOS `.app` bundle), found from
/// this binary's real location (`bin/omg` or `~/.local/bin/omg` may be a symlink).
fn installed(relative: &str) -> Option<PathBuf> {
    let exe = env::current_exe().ok()?;
    let exe = real_path(&exe).unwrap_or(exe);
    let bin = exe.parent()?;
    let base = bin.parent()?;
    let path = if cfg!(target_os = "macos") && bin.ends_with("MacOS") && base.ends_with("Contents") {
        match relative {
            "lib/omg/node" => bin.join("node"),
            "lib/omg/engine/main.mjs" => base.join("Resources/omg/engine/main.mjs"),
            _ => return None,
        }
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
}

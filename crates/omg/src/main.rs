//! `omg`: the OhMyGame command line. A thin client of the engine's
//! catalog: commands, flags, help and completion all come from it.

mod args;
mod client;
mod complete;
mod engine;
mod help;
mod launch;
mod mcp;
mod output;
mod protocol;
mod setup;

use client::{Client, Reply};
use output::{CliError, Exit, Output};
use protocol::{Catalog, Entry, CATALOG_FILE, PROTOCOL_VERSION};
use serde_json::Value;
use std::path::Path;
use std::time::{Duration, Instant};
use std::{env, fs};

const VERSION: &str = env!("CARGO_PKG_VERSION");
const DEFAULT_WAIT: Duration = Duration::from_secs(45);
/// The longest a call waits, from `--wait` or `OMG_WAIT`.
const MAX_WAIT: f64 = 3600.0;

/// How long calls wait before they hand back a job id: `OMG_WAIT` seconds when set (a chat sets it
/// to what its agent allows a command or tool), else `fallback`.
pub(crate) fn env_wait(fallback: Duration) -> Duration {
    env::var("OMG_WAIT")
        .ok()
        .and_then(|value| value.parse::<f64>().ok())
        .filter(|value| value.is_finite() && *value > 0.0)
        .map_or(fallback, |value| Duration::from_secs_f64(value.min(MAX_WAIT)))
}

struct Globals {
    json: bool,
    yes: bool,
    wait: Duration,
    no_start: bool,
    help: bool,
    version: bool,
}

fn main() {
    let args: Vec<String> = env::args().skip(1).collect();
    std::process::exit(run(args) as i32);
}

fn run(args: Vec<String>) -> Exit {
    if args.first().map(String::as_str) == Some("__complete") {
        let catalog = load_cached(&engine::home());
        for candidate in complete::candidates(catalog.as_ref(), &args[1..]) {
            println!("{candidate}");
        }
        return Exit::Ok;
    }
    // Everything after `omg claude` or `omg codex` is the agent's, `--help` and `--json` too.
    if let Some(agent @ ("claude" | "codex")) = args.first().map(String::as_str) {
        return match launch::run(agent, &args[1..]) {
            Ok(code) => std::process::exit(code),
            Err(error) => Output::new(false).error(&error),
        };
    }
    let json = args.iter().take_while(|arg| *arg != "--").any(|arg| arg == "--json");
    let out = Output::new(json);
    match split_globals(args).and_then(|(globals, rest)| dispatch(&out, &globals, rest)) {
        Ok(exit) => exit,
        Err(error) => out.error(&error),
    }
}

/// Takes the flags every command shares out of the arguments, wherever they are.
fn split_globals(args: Vec<String>) -> Result<(Globals, Vec<String>), CliError> {
    let mut globals = Globals { json: false, yes: false, wait: env_wait(DEFAULT_WAIT), no_start: false, help: false, version: false };
    let mut rest = Vec::new();
    let mut iter = args.into_iter();
    while let Some(arg) = iter.next() {
        match arg.as_str() {
            "--" => {
                rest.push(arg);
                rest.extend(iter.by_ref());
            }
            "--json" => globals.json = true,
            "--yes" | "-y" => globals.yes = true,
            "--no-start" => globals.no_start = true,
            "--help" | "-h" => globals.help = true,
            "--version" | "-V" => globals.version = true,
            "--wait" => globals.wait = seconds(iter.next().as_deref())?,
            _ if arg.starts_with("--wait=") => globals.wait = seconds(Some(&arg[7..]))?,
            _ => rest.push(arg),
        }
    }
    Ok((globals, rest))
}

fn seconds(value: Option<&str>) -> Result<Duration, CliError> {
    value
        .and_then(|value| value.parse::<f64>().ok())
        .filter(|value| value.is_finite() && *value >= 0.0)
        .map(|value| Duration::from_secs_f64(value.min(MAX_WAIT)))
        .ok_or_else(|| CliError::usage("--wait needs a number of seconds (0 to 3600)"))
}

fn dispatch(out: &Output, globals: &Globals, rest: Vec<String>) -> Result<Exit, CliError> {
    if globals.version {
        out.data(&format!("omg {VERSION} (protocol {PROTOCOL_VERSION})"));
        return Ok(Exit::Ok);
    }
    let home = engine::home();
    let Some(first) = rest.first().map(String::as_str) else {
        out.data(&help::overview(load_cached(&home).as_ref()));
        return Ok(Exit::Ok);
    };
    if globals.help && (first != "call" || rest.len() == 1) {
        if let Some(text) = help::builtin(first) {
            out.data(text);
            return Ok(Exit::Ok);
        }
    }
    match first {
        "help" => {
            if rest.len() == 1 {
                out.data(&help::overview(load_cached(&home).as_ref()));
                return Ok(Exit::Ok);
            }
            let help_globals = Globals { help: true, ..*globals };
            run_command(out, &help_globals, &home, &rest[1..])
        }
        "completion" => {
            let shell = rest.get(1).map(String::as_str).unwrap_or("");
            let script = complete::script(shell).ok_or_else(|| CliError::usage("Usage: omg completion zsh|bash|fish"))?;
            print!("{script}");
            Ok(Exit::Ok)
        }
        "serve" => serve(&home, &rest[1..]),
        "setup" => setup::run(out, &rest[1..]),
        "mcp" => match rest.get(1).map(String::as_str) {
            None => Ok(if mcp::serve(&home, false) == 0 { Exit::Ok } else { Exit::Failed }),
            Some("--all") => Ok(if mcp::serve(&home, true) == 0 { Exit::Ok } else { Exit::Failed }),
            Some(other) => Err(CliError::usage(format!("Unknown option {other}")).next("omg mcp [--all]")),
        },
        "schema" => schema(out, globals, &home, &rest[1..]),
        "call" => {
            let name = rest.get(1).ok_or_else(|| CliError::usage("Usage: omg call <entry> [flags]"))?;
            let catalog = catalog_for(!globals.no_start, &home, true, |catalog| catalog.entries.iter().any(|entry| &entry.name == name))?;
            let entry = catalog.entries.iter().find(|entry| &entry.name == name).ok_or_else(|| CliError::usage(format!("No entry {name}")).next("omg help"))?;
            run_entry(out, globals, &home, entry, &rest[2..])
        }
        "job" => job(out, globals, &home, &rest[1..]),
        _ => run_command(out, globals, &home, &rest),
    }
}

/// Fetches the live catalog JSON from the engine. The engine is the sole authoritative writer of `catalog.json`.
fn fetch_catalog(start: bool, home: &Path, project_scope: bool) -> Result<Value, CliError> {
    let endpoint = engine::connect(home, start)?;
    // The first run may still be loading commands, e.g. plugins'.
    let settle = Duration::from_secs(90);
    Client::new(endpoint, settle).catalog_scoped(settle, project_scope)
}

/// The catalog, refreshed from the engine when the cached one lacks what we need.
fn catalog_for(start: bool, home: &Path, project_scope: bool, has: impl Fn(&Catalog) -> bool) -> Result<Catalog, CliError> {
    if let Some(cached) = load_cached(home) {
        if has(&cached) {
            return Ok(cached);
        }
    }
    let value = fetch_catalog(start, home, project_scope)?;
    serde_json::from_value(value).map_err(|cause| CliError::new(Exit::Unavailable, format!("Unreadable catalog: {cause}")))
}

fn load_cached(home: &Path) -> Option<Catalog> {
    let text = fs::read_to_string(home.join(CATALOG_FILE)).ok()?;
    serde_json::from_str::<Catalog>(&text).ok().filter(|catalog| catalog.protocol_version == PROTOCOL_VERSION && catalog.engine_version == VERSION)
}

enum Match<'a> {
    Entry(&'a Entry, usize),
    Group(Vec<&'a Entry>, usize),
    None,
}

fn resolve<'a>(catalog: &'a Catalog, words: &[String]) -> Match<'a> {
    let commands = catalog.commands();
    if let Some(entry) = commands.iter().copied().find(|entry| entry.command.len() <= words.len() && entry.command.iter().zip(words).all(|(a, b)| a == b)) {
        return Match::Entry(entry, entry.command.len());
    }
    let typed: Vec<&String> = words.iter().take_while(|word| !word.starts_with('-')).collect();
    for depth in (1..=typed.len()).rev() {
        let entries: Vec<&Entry> = commands
            .iter()
            .copied()
            .filter(|entry| entry.command.len() > depth && entry.command.iter().zip(&typed[..depth]).all(|(a, b)| a == *b))
            .collect();
        if !entries.is_empty() {
            return Match::Group(entries, depth);
        }
    }
    Match::None
}

fn run_command(out: &Output, globals: &Globals, home: &Path, words: &[String]) -> Result<Exit, CliError> {
    // Allow exact group help (e.g. `omg plugin --help`) to use a valid cached catalog without an HTTP settle,
    // while unknown subcommands under a known prefix still refresh from the live engine.
    let catalog = match catalog_for(!globals.no_start, home, true, |catalog| match resolve(catalog, words) {
        Match::Entry(..) => true,
        Match::Group(_, depth) => words.len() == depth,
        Match::None => false,
    }) {
        Ok(catalog) => catalog,
        // An unreachable engine with a usable cache still gives group help and suggestions.
        Err(error) => match load_cached(home) {
            Some(catalog) => catalog,
            None => return Err(error),
        },
    };
    match resolve(&catalog, words) {
        Match::Entry(entry, used) => {
            if globals.help {
                out.data(&help::entry(entry));
                return Ok(Exit::Ok);
            }
            run_entry(out, globals, home, entry, &words[used..])
        }
        Match::Group(entries, depth) => {
            if globals.help {
                out.data(&help::group(&words[..depth], &entries));
                return Ok(Exit::Ok);
            }
            let prefix = words[..depth].join(" ");
            if words.len() == depth {
                if out.json {
                    return Err(CliError::usage(format!("Missing subcommand for omg {prefix}")).next(format!("omg {prefix} --help")));
                }
                out.data(&help::group(&words[..depth], &entries));
                return Ok(Exit::Usage);
            }
            if !out.json {
                out.data(&help::group(&words[..depth], &entries));
            }
            let unknown = words.iter().take_while(|word| !word.starts_with('-')).cloned().collect::<Vec<_>>().join(" ");
            Err(CliError::usage(format!("Unknown command omg {unknown}")).next(format!("omg {prefix} --help")))
        }
        Match::None => {
            let words_known = catalog.commands().into_iter().map(|entry| entry.command[0].as_str()).chain(["call", "schema", "job", "serve", "mcp", "setup", "claude", "codex", "completion", "help"]);
            let error = CliError::usage(format!("Unknown command {}", words[0]));
            Err(match args::closest(&words[0], words_known) {
                Some(suggestion) => error.next(format!("did you mean `omg {suggestion}`?")),
                None => error.next("omg help"),
            })
        }
    }
}

/// Returns false for read-risk entries whose arguments trigger side effects (interactive `plugin_shot --step` or `plugin_logs` write/clear).
pub(crate) fn is_idempotent_read(entry_name: &str, input: &Value) -> bool {
    if entry_name == "plugin_shot" && input.get("step").and_then(Value::as_array).is_some_and(|steps| !steps.is_empty()) {
        return false;
    }
    if entry_name == "plugin_logs"
        && (input.get("clear").and_then(Value::as_bool).unwrap_or(false) || input.get("message").and_then(Value::as_str).is_some())
    {
        return false;
    }
    true
}

fn run_entry(out: &Output, globals: &Globals, home: &Path, entry: &Entry, rest: &[String]) -> Result<Exit, CliError> {
    if globals.help {
        out.data(&help::entry(entry));
        return Ok(Exit::Ok);
    }
    let input = args::parse(entry, rest, &args::RealSource)?;
    let endpoint = engine::connect(home, !globals.no_start)?;
    let mut client = Client::new(endpoint, globals.wait);
    // Windows won't rename a folder a program works in, this one included; the call still names it to the engine.
    if cfg!(windows) && entry.name == "project_rename" {
        let _ = std::env::set_current_dir(home);
    }
    let idempotent = entry.risk == "read" && is_idempotent_read(&entry.name, &input);
    let mut note = |message: &str| out.note(message);
    let mut reply = client.call(&entry.name, &input, globals.yes, globals.wait, (!out.json).then_some(&mut note as &mut dyn FnMut(&str)));
    // One retry where it is safe: the engine restarted, or the call never left.
    let retry = match &reply {
        Reply::Answer(401, body) => body["error"]["code"] == "unauthorized",
        Reply::NotSent(_) => true,
        Reply::TooLarge(_) => false,
        Reply::Lost(_) => idempotent,
        Reply::Answer(..) => false,
    };
    if retry {
        client.set_endpoint(engine::reconnect(home, !globals.no_start)?);
        reply = client.call(&entry.name, &input, globals.yes, globals.wait, (!out.json).then_some(&mut note as &mut dyn FnMut(&str)));
    }
    let stopped_engine = match &reply {
        Reply::Answer(_, body) => body["result"]["data"]["stopped"].as_bool().unwrap_or(true),
        _ => false,
    };
    // `--wait 0` asks to start the work and go on: a job still running is what was asked for.
    let exit = answer(out, reply, idempotent)?;
    // `omg stop` returns once the engine is gone, so what comes next (deleting its home, replacing the install) finds
    // nothing of it still open. `--if-update-ready` leaves the engine running (`stopped: false`) when not eligible.
    if entry.name == "engine_stop" && exit == Exit::Ok && stopped_engine {
        engine::wait_stopped(home);
    }
    Ok(if exit == Exit::Running && globals.wait.is_zero() { Exit::Ok } else { exit })
}

fn answer(out: &Output, reply: Reply, idempotent: bool) -> Result<Exit, CliError> {
    match reply {
        Reply::Answer(_, body) => Ok(if body["ok"] == true && body.get("result").is_some() {
            out.result(&body);
            Exit::Ok
        } else if body["ok"] == true && body.get("job").is_some() {
            out.running(&body)
        } else if body.get("confirm").is_some() {
            out.confirm(&body)
        } else {
            out.engine_error(&body, &args::flag_for_path)
        }),
        Reply::NotSent(message) => Err(CliError::new(Exit::Unavailable, format!("Could not reach the engine: {message}"))),
        Reply::TooLarge(message) if idempotent => Err(CliError::new(Exit::Failed, format!("The engine's answer was too large ({message})."))),
        Reply::TooLarge(message) => Err(CliError::new(
            Exit::UnknownOutcome,
            format!("The engine's answer was too large ({message}). It may or may not have done it; this was not retried."),
        )
        .next("check with `omg jobs` before running it again")),
        Reply::Lost(message) if idempotent => Err(CliError::new(Exit::Unavailable, format!("Lost the engine's answer: {message}"))),
        Reply::Lost(message) => Err(CliError::new(
            Exit::UnknownOutcome,
            format!("Lost the engine's answer ({message}). It may or may not have done it; this was not retried."),
        )
        .next("check with `omg jobs` before running it again")),
    }
}

fn job(out: &Output, globals: &Globals, home: &Path, rest: &[String]) -> Result<Exit, CliError> {
    let usage = || CliError::usage("Usage: omg job wait|get|cancel <id>...");
    let (action, ids) = match rest {
        [action, ids @ ..] if !ids.is_empty() && ["wait", "get", "cancel"].contains(&action.as_str()) => (action.as_str(), ids),
        _ => return Err(usage()),
    };
    let endpoint = engine::connect(home, false).map_err(|error| CliError { message: format!("{} Jobs end when the engine stops.", error.message), ..error })?;
    let client = Client::new(endpoint, globals.wait);
    // Several jobs share one wait: they run side by side, so waiting for each in turn costs the longest.
    let deadline = Instant::now() + globals.wait;
    let mut exits = Vec::new();
    let mut note = |message: &str| out.note(message);
    for id in ids {
        let reply = match action {
            "wait" => client.job(id, deadline.saturating_duration_since(Instant::now()), (!out.json).then_some(&mut note as &mut dyn FnMut(&str))),
            "get" => client.job(id, Duration::ZERO, None),
            _ => client.cancel(id),
        };
        exits.push(answer(out, reply, true)?);
    }
    // A failure says the most, then a job still running.
    Ok(exits.iter().copied().find(|exit| !matches!(exit, Exit::Ok | Exit::Running)).or_else(|| exits.iter().copied().find(|exit| *exit == Exit::Running)).unwrap_or(Exit::Ok))
}

fn find_schema_entry(catalog: &Value, words: &[String]) -> Option<Value> {
    if catalog["protocolVersion"].as_u64() != Some(PROTOCOL_VERSION) {
        return None;
    }
    catalog["entries"]
        .as_array()
        .into_iter()
        .flatten()
        .find(|entry| {
            entry["name"].as_str() == Some(words[0].as_str())
                || entry["command"].as_array().is_some_and(|command| command.iter().map(|word| word.as_str().unwrap_or("")).eq(words.iter().map(String::as_str)))
        })
        .cloned()
}

fn resolve_schema(cached: Option<Value>, fetch: impl FnOnce() -> Result<Value, CliError>, words: &[String]) -> Result<Value, CliError> {
    if let Some(found) = cached.as_ref().and_then(|value| find_schema_entry(value, words)) {
        return Ok(found);
    }
    // Use the live engine's catalog directly even if its engineVersion differs from this CLI binary.
    let live = fetch()?;
    find_schema_entry(&live, words).ok_or_else(|| CliError::usage(format!("No command or entry {}", words.join(" "))).next("omg help"))
}

fn schema(out: &Output, globals: &Globals, home: &Path, words: &[String]) -> Result<Exit, CliError> {
    if words.is_empty() {
        return Err(CliError::usage("Usage: omg schema <command or entry name>"));
    }
    let cached = fs::read_to_string(home.join(CATALOG_FILE))
        .ok()
        .and_then(|text| serde_json::from_str::<Value>(&text).ok())
        .filter(|value| value["protocolVersion"].as_u64() == Some(PROTOCOL_VERSION) && value["engineVersion"].as_str() == Some(VERSION));
    let entry = resolve_schema(cached, || fetch_catalog(!globals.no_start, home, true), words)?;
    out.data(&serde_json::to_string_pretty(&entry).unwrap_or_default());
    Ok(Exit::Ok)
}

/// When `omg serve` is launched without an attached console on Windows (e.g. `detached: true` archive-update
/// relaunch), gives the engine a hidden console so it and inheriting console children do not pop up a visible
/// window. Preserves any existing console (interactive terminal, ConPTY, or already-hidden `CREATE_NO_WINDOW`).
#[cfg(windows)]
fn configure_serve_console(command: &mut std::process::Command) {
    if !engine::has_console() {
        use std::os::windows::process::CommandExt;
        command.creation_flags(engine::CREATE_NO_WINDOW);
    }
}

fn serve(home: &Path, rest: &[String]) -> Result<Exit, CliError> {
    #[cfg(windows)]
    let lock = engine::acquire_install_lock()?;
    let mut launch = engine::engine_command(home)?;
    launch.command.args(rest);
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        let error = launch.command.exec();
        Err(launch.spawn_error("run", error))
    }
    #[cfg(not(unix))]
    {
        #[cfg(windows)]
        configure_serve_console(&mut launch.command);
        let mut child = launch.command.spawn().map_err(|error| launch.spawn_error("run", error))?;
        #[cfg(windows)]
        drop(lock);
        let status = child.wait().map_err(|error| launch.spawn_error("run", error))?;
        Ok(if status.success() { Exit::Ok } else { Exit::Failed })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn builtin_help_exits_ok_without_running_side_effects() {
        for builtin in ["setup", "mcp", "serve", "completion", "job", "schema", "call"] {
            assert_eq!(run(vec![builtin.into(), "--help".into()]), Exit::Ok, "expected Exit::Ok for `omg {builtin} --help`");
        }
    }

    #[test]
    fn load_cached_rejects_mismatched_engine_version() {
        let dir = env::temp_dir().join(format!("omg-catalog-test-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        let file = dir.join(CATALOG_FILE);
        fs::write(&file, format!(r#"{{"protocolVersion":{PROTOCOL_VERSION},"engineVersion":"0.0.0-old","entries":[]}}"#)).unwrap();
        assert!(load_cached(&dir).is_none());
        fs::write(&file, format!(r#"{{"protocolVersion":{PROTOCOL_VERSION},"engineVersion":"{VERSION}","entries":[]}}"#)).unwrap();
        assert!(load_cached(&dir).is_some());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn resolve_schema_uses_live_catalog_when_engine_version_differs_from_cli() {
        let live: Value = serde_json::json!({
            "protocolVersion": PROTOCOL_VERSION,
            "engineVersion": "9.9.9-other",
            "entries": [{ "name": "status", "command": ["status"], "summary": "Show status" }]
        });
        let words = vec!["status".to_owned()];
        let entry = resolve_schema(None, || Ok(live.clone()), &words).expect("live schema should succeed");
        assert_eq!(entry["name"], "status");
    }

    #[cfg(windows)]
    #[test]
    fn windows_serve_console_probe() {
        let Ok(role) = env::var("OMG_TEST_SERVE_CONSOLE_PROBE") else {
            return;
        };
        let out = std::path::PathBuf::from(env::var_os("OMG_TEST_CONSOLE_OUT").expect("probe output path"));
        if role == "parent" {
            let parent_has_console = engine::has_console();
            let exe = env::current_exe().expect("test binary path");
            let mut cmd = std::process::Command::new(exe);
            cmd.args(["--exact", "tests::windows_serve_console_probe", "--nocapture"])
                .env("OMG_TEST_SERVE_CONSOLE_PROBE", "child")
                .env("OMG_TEST_CONSOLE_PARENT_PID", std::process::id().to_string())
                .env("OMG_TEST_CONSOLE_PARENT_HAS", if parent_has_console { "1" } else { "0" })
                .env("OMG_TEST_CONSOLE_OUT", &out);
            configure_serve_console(&mut cmd);
            let status = cmd.status().expect("serve child probe should run");
            assert!(status.success(), "serve child probe failed: {status}");
            return;
        }
        if role == "child" {
            let parent: u32 = env::var("OMG_TEST_CONSOLE_PARENT_PID").expect("parent pid").parse().expect("u32 pid");
            let parent_has_console = env::var("OMG_TEST_CONSOLE_PARENT_HAS").as_deref() == Ok("1");
            let (pids, has_window) = engine::console_state();
            let payload = serde_json::json!({
                "parent": parent,
                "parentHasConsole": parent_has_console,
                "self": std::process::id(),
                "hasConsole": engine::has_console(),
                "hasWindow": has_window,
                "pids": pids,
            });
            fs::write(&out, payload.to_string()).expect("write serve probe output");
        }
    }

    #[cfg(windows)]
    #[test]
    fn windows_serve_adds_hidden_console_only_when_detached() {
        use std::os::windows::process::CommandExt;
        const DETACHED_PROCESS: u32 = 0x0000_0008;
        const CREATE_NEW_PROCESS_GROUP: u32 = 0x0000_0200;

        let run_case = |label: &str, flags: u32| -> Value {
            let stamp = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos();
            let out = env::temp_dir().join(format!("omg-serve-console-{label}-{}-{stamp}.json", std::process::id()));
            let exe = env::current_exe().expect("test binary path");
            let output = std::process::Command::new(exe)
                .args(["--exact", "tests::windows_serve_console_probe", "--nocapture"])
                .env("OMG_TEST_SERVE_CONSOLE_PROBE", "parent")
                .env("OMG_TEST_CONSOLE_OUT", &out)
                .creation_flags(flags)
                .output()
                .expect("serve parent probe should run");
            let body = fs::read_to_string(&out);
            let _ = fs::remove_file(&out);
            assert!(
                output.status.success(),
                "{label} parent failed ({}): stdout={} stderr={}",
                output.status,
                String::from_utf8_lossy(&output.stdout),
                String::from_utf8_lossy(&output.stderr),
            );
            serde_json::from_str(&body.expect("serve probe output missing")).expect("valid serve probe json")
        };

        // Case 1: Detached relaunch (`DETACHED_PROCESS`, no console) -> `configure_serve_console` creates a hidden console.
        let detached = run_case("detached", DETACHED_PROCESS | CREATE_NEW_PROCESS_GROUP);
        let detached_parent = detached["parent"].as_u64().expect("parent pid");
        let detached_self = detached["self"].as_u64().expect("self pid");
        let detached_pids: Vec<u64> = detached["pids"].as_array().expect("pids").iter().filter_map(Value::as_u64).collect();
        assert_eq!(detached["parentHasConsole"].as_bool(), Some(false), "detached parent must have no console: {detached}");
        assert_eq!(detached["hasConsole"].as_bool(), Some(true), "serve child must receive a console: {detached}");
        assert_eq!(detached["hasWindow"].as_bool(), Some(false), "serve child console must be windowless: {detached}");
        assert!(detached_pids.contains(&detached_self), "child PID missing from console list: {detached}");
        assert!(!detached_pids.contains(&detached_parent), "detached parent should not be in child console: {detached}");

        // Case 2: Already attached to a windowless console (`CREATE_NO_WINDOW`) -> `configure_serve_console` inherits it
        // instead of allocating a redundant second hidden console (catches `GetConsoleWindow() != NULL` false positives).
        let hidden = run_case("hidden", engine::CREATE_NO_WINDOW);
        let hidden_parent = hidden["parent"].as_u64().expect("parent pid");
        let hidden_self = hidden["self"].as_u64().expect("self pid");
        let hidden_pids: Vec<u64> = hidden["pids"].as_array().expect("pids").iter().filter_map(Value::as_u64).collect();
        assert_eq!(hidden["parentHasConsole"].as_bool(), Some(true), "CREATE_NO_WINDOW parent already has a console: {hidden}");
        assert_eq!(hidden["hasConsole"].as_bool(), Some(true), "serve child must stay attached to console: {hidden}");
        assert_eq!(hidden["hasWindow"].as_bool(), Some(false), "inherited hidden console must stay windowless: {hidden}");
        assert!(hidden_pids.contains(&hidden_self), "child PID missing from inherited console: {hidden}");
        assert!(hidden_pids.contains(&hidden_parent), "serve child should inherit parent's existing hidden console: {hidden}");
    }
}

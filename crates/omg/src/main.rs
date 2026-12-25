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
            let catalog = catalog_for(!globals.no_start, &home, |catalog| catalog.entries.iter().any(|entry| &entry.name == name))?;
            let entry = catalog.entries.iter().find(|entry| &entry.name == name).ok_or_else(|| CliError::usage(format!("No entry {name}")).next("omg help"))?;
            run_entry(out, globals, &home, entry, &rest[2..])
        }
        "job" => job(out, globals, &home, &rest[1..]),
        _ => run_command(out, globals, &home, &rest),
    }
}

/// Fetches the live catalog raw JSON bytes from the engine and updates the on-disk cache without re-serializing.
fn fetch_catalog_bytes(start: bool, home: &Path) -> Result<Vec<u8>, CliError> {
    // The first run may still be loading commands, e.g. plugins'.
    let settle = Duration::from_secs(90);
    let mut optimistic = false;
    let endpoint = match engine::cached_endpoint(home) {
        Some(endpoint) => {
            optimistic = true;
            endpoint
        }
        None => engine::connect(home, start)?,
    };
    let mut client = Client::new(endpoint, settle);
    let mut reply = client.catalog_raw(settle);
    let should_retry = optimistic
        && match &reply {
            Err(Reply::NotSent(_)) => true,
            Ok((401, bytes)) => serde_json::from_slice::<Value>(bytes).ok().is_some_and(|body| body["error"]["code"] == "unauthorized"),
            _ => false,
        };
    if should_retry {
        client.set_endpoint(engine::reconnect(home, start)?);
        reply = client.catalog_raw(settle);
    }
    match reply {
        Ok((200, bytes)) => {
            let _ = write_cache_bytes(home, &bytes);
            Ok(bytes)
        }
        other => Err(Client::catalog_error(other)),
    }
}

/// The catalog, refreshed from the engine when the cached one lacks what we need.
fn catalog_for(start: bool, home: &Path, has: impl Fn(&Catalog) -> bool) -> Result<Catalog, CliError> {
    if let Some(cached) = load_cached(home) {
        if has(&cached) {
            return Ok(cached);
        }
    }
    let bytes = fetch_catalog_bytes(start, home)?;
    serde_json::from_slice(&bytes).map_err(|cause| CliError::new(Exit::Unavailable, format!("Unreadable catalog: {cause}")))
}

fn load_cached(home: &Path) -> Option<Catalog> {
    let text = fs::read_to_string(home.join(CATALOG_FILE)).ok()?;
    serde_json::from_str::<Catalog>(&text).ok().filter(|catalog| catalog.protocol_version == PROTOCOL_VERSION && catalog.engine_version == VERSION)
}

fn write_cache_bytes(home: &Path, bytes: &[u8]) -> std::io::Result<()> {
    let file = home.join(CATALOG_FILE);
    let temporary = home.join(format!("{CATALOG_FILE}.{}.tmp", std::process::id()));
    engine::write_replacing_bytes(&temporary, &file, bytes)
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
    let catalog = match catalog_for(!globals.no_start, home, |catalog| matches!(resolve(catalog, words), Match::Entry(..))) {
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

fn run_entry(out: &Output, globals: &Globals, home: &Path, entry: &Entry, rest: &[String]) -> Result<Exit, CliError> {
    if globals.help {
        out.data(&help::entry(entry));
        return Ok(Exit::Ok);
    }
    let input = args::parse(entry, rest, &args::RealSource)?;
    // Optimistically call the cached endpoint directly (skipping a pre-flight GET /v1/health round-trip on the warm path)
    // and fall back to engine::reconnect (which probes/starts the engine) if the connection is refused or unauthorized.
    let endpoint = match engine::cached_endpoint(home) {
        Some(endpoint) => endpoint,
        None => engine::connect(home, !globals.no_start)?,
    };
    let mut client = Client::new(endpoint, globals.wait);
    // Windows won't rename a folder a program works in, this one included; the call still names it to the engine.
    if cfg!(windows) && entry.name == "project_rename" {
        let _ = std::env::set_current_dir(home);
    }
    let mut reply = client.call(&entry.name, &input, globals.yes, globals.wait);
    // One retry where it is safe: the engine restarted, or the call never left.
    let retry = match &reply {
        Reply::Answer(401, body) => body["error"]["code"] == "unauthorized",
        Reply::NotSent(_) => true,
        Reply::TooLarge(_) => false,
        Reply::Lost(_) => entry.risk == "read",
        Reply::Answer(..) => false,
    };
    if retry {
        client.set_endpoint(engine::reconnect(home, !globals.no_start)?);
        reply = client.call(&entry.name, &input, globals.yes, globals.wait);
    }
    let stopped_engine = match &reply {
        Reply::Answer(_, body) => body["result"]["data"]["stopped"].as_bool().unwrap_or(true),
        _ => false,
    };
    // `--wait 0` asks to start the work and go on: a job still running is what was asked for.
    let exit = answer(out, reply, &entry.risk)?;
    // `omg stop` returns once the engine is gone, so what comes next (deleting its home, replacing the install) finds
    // nothing of it still open. `--if-update-ready` leaves the engine running (`stopped: false`) when not eligible.
    if entry.name == "engine_stop" && exit == Exit::Ok && stopped_engine {
        engine::wait_stopped(home);
    }
    Ok(if exit == Exit::Running && globals.wait.is_zero() { Exit::Ok } else { exit })
}

fn answer(out: &Output, reply: Reply, risk: &str) -> Result<Exit, CliError> {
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
        Reply::TooLarge(message) if risk == "read" => Err(CliError::new(Exit::Failed, format!("The engine's answer was too large ({message})."))),
        Reply::TooLarge(message) => Err(CliError::new(
            Exit::UnknownOutcome,
            format!("The engine's answer was too large ({message}). It may or may not have done it; this was not retried."),
        )
        .next("check with `omg jobs` before running it again")),
        Reply::Lost(message) if risk == "read" => Err(CliError::new(Exit::Unavailable, format!("Lost the engine's answer: {message}"))),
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
    let unavailable = |error: CliError| CliError { message: format!("{} Jobs end when the engine stops.", error.message), ..error };
    let mut optimistic = false;
    let endpoint = match engine::cached_endpoint(home) {
        Some(endpoint) => {
            optimistic = true;
            endpoint
        }
        None => engine::connect(home, false).map_err(unavailable)?,
    };
    let mut client = Client::new(endpoint, globals.wait);
    // Several jobs share one wait: they run side by side, so waiting for each in turn costs the longest.
    let deadline = Instant::now() + globals.wait;
    let mut exits = Vec::new();
    for id in ids {
        let send_job = |client: &Client| match action {
            "wait" => client.job(id, deadline.saturating_duration_since(Instant::now())),
            "get" => client.job(id, Duration::ZERO),
            _ => client.cancel(id),
        };
        let mut reply = send_job(&client);
        let should_retry = optimistic
            && match &reply {
                Reply::NotSent(_) => true,
                Reply::Answer(401, body) => body["error"]["code"] == "unauthorized",
                _ => false,
            };
        if should_retry {
            client.set_endpoint(engine::connect(home, false).map_err(unavailable)?);
            reply = send_job(&client);
        }
        optimistic = false;
        exits.push(answer(out, reply, "read")?);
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
    let entry = resolve_schema(
        cached,
        || {
            let bytes = fetch_catalog_bytes(!globals.no_start, home)?;
            serde_json::from_slice(&bytes).map_err(|cause| CliError::new(Exit::Unavailable, format!("Unreadable catalog: {cause}")))
        },
        words,
    )?;
    out.data(&serde_json::to_string_pretty(&entry).unwrap_or_default());
    Ok(Exit::Ok)
}

fn serve(home: &Path, rest: &[String]) -> Result<Exit, CliError> {
    let mut command = engine::engine_command(home)?;
    command.args(rest);
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        let error = command.exec();
        Err(CliError::new(Exit::Unavailable, format!("Could not run the engine with {}: {error}", engine::node())))
    }
    #[cfg(not(unix))]
    {
        let status = command.status().map_err(|error| CliError::new(Exit::Unavailable, format!("Could not run the engine: {error}")))?;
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
}

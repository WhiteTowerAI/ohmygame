//! `omg claude` and `omg codex`: runs Claude Code or Codex in this terminal on OhMyGame's models, paid from the
//! OhMyGame account, through the engine's gateway. The engine's address changes each time it starts, so nothing is
//! written to the agents' own settings: this sets the environment (Claude Code) or `-c` overrides (Codex) for this
//! run only, and keeps the engine awake while the agent runs.

use crate::client::{Client, Reply};
use crate::engine;
use crate::output::{CliError, Exit};
use serde_json::{json, Value};
use std::env;
use std::path::PathBuf;
use std::process::Command;
use std::sync::mpsc;
use std::time::Duration;

const PREFIX: &str = "ohmygame/";
/// An engine the CLI started stops after idle minutes; any request keeps it up.
const KEEP_AWAKE: Duration = Duration::from_secs(240);

pub fn run(agent: &str, args: &[String]) -> Result<i32, CliError> {
    let title = if agent == "claude" { "Claude Code" } else { "Codex" };
    let usage = || CliError::usage(format!("Usage: omg {agent} [--refresh] [--model <OhMyGame model>] [{title}'s own arguments]"));
    let mut chosen: Option<String> = None;
    let mut refresh = false;
    let mut index = 0;
    while index < args.len() {
        let arg = &args[index];
        if arg == "--refresh" {
            refresh = true;
            index += 1;
        } else if arg == "--model" {
            let Some(model) = args.get(index + 1) else {
                return Err(usage());
            };
            chosen = Some(model.trim_start_matches(PREFIX).to_owned());
            index += 2;
        } else if let Some(model) = arg.strip_prefix("--model=") {
            if model.is_empty() {
                return Err(usage());
            }
            chosen = Some(model.trim_start_matches(PREFIX).to_owned());
            index += 1;
        } else {
            break;
        }
    }
    let rest = &args[index..];
    let home = engine::home();
    let endpoint = engine::connect(&home, true)?;
    let client = Client::new(endpoint.clone(), Duration::from_secs(60));
    let status = match client.call("gateway_status", &json!({ "ensureFresh": true, "refresh": refresh }), false, Duration::from_secs(60), None) {
        Reply::Answer(_, body) if body["ok"] == true => body["result"]["data"].clone(),
        Reply::Answer(_, body) => {
            let error = CliError::new(Exit::Failed, body["error"]["message"].as_str().unwrap_or("The engine's gateway didn't answer.").to_owned());
            return Err(match body["error"]["next"].as_str() {
                Some(next) => error.next(next),
                None => error,
            });
        }
        Reply::NotSent(message) | Reply::TooLarge(message) | Reply::Lost(message) => return Err(CliError::new(Exit::Unavailable, format!("Could not reach the engine: {message}"))),
    };
    // Read strictly from the endpoint-typed `agents` projection (Claude Code -> `anthropic`, Codex -> `openai-response`).
    let agent_key = if agent == "claude" { "claude" } else { "codex" };
    let models: Vec<String> = status["agents"][agent_key]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
        .map(str::to_owned)
        .collect();
    let model = match chosen {
        Some(model) if models.contains(&model) => model,
        Some(model) => {
            let available = if models.is_empty() { "none".to_owned() } else { models.join(", ") };
            return Err(CliError::usage(format!(
                "{model} isn't one of OhMyGame's models for {title}: {available}. Run `omg gateway --refresh` or check `omg account plans`."
            ))
            .next("omg gateway --refresh"));
        }
        None => models.first().cloned().ok_or_else(|| {
            CliError::new(
                Exit::Failed,
                format!("Your OhMyGame account has no entitled models for {title}. Subscribe or check plans with `omg account plans`, or refresh with `omg gateway --refresh`."),
            )
            .next("omg account plans")
        })?,
    };
    let gateway = format!("{}/gateway", endpoint.url);
    let mut command = Command::new(program(agent));
    if agent == "claude" {
        // Its own key would win over the gateway's; every tier it picks by itself is the same model (the relay may have no other).
        command.env_remove("ANTHROPIC_API_KEY");
        command.env("ANTHROPIC_BASE_URL", &gateway).env("ANTHROPIC_AUTH_TOKEN", &endpoint.token);
        for name in ["ANTHROPIC_MODEL", "ANTHROPIC_DEFAULT_OPUS_MODEL", "ANTHROPIC_DEFAULT_SONNET_MODEL", "ANTHROPIC_DEFAULT_HAIKU_MODEL", "ANTHROPIC_SMALL_FAST_MODEL"] {
            command.env(name, &model);
        }
    } else {
        // `-c` before anything else applies to every Codex command; config.toml is untouched.
        let provider = format!("model_providers.ohmygame={{ name = \"OhMyGame\", base_url = {}, env_key = \"OMG_GATEWAY_KEY\", wire_api = \"responses\" }}", json!(format!("{gateway}/v1")));
        command.args(["-c", &provider, "-c", "model_provider=\"ohmygame\"", "-c", &format!("model={}", json!(model))]);
        // Not a Codex desktop terminal's marker of its own process: this Codex's Windows sandbox would refuse commands (#1806).
        command.env("OMG_GATEWAY_KEY", &endpoint.token).env_remove("CODEX_WINDOWS_REGISTERED_CORE");
    }
    command.args(rest);
    eprintln!("{title} on OhMyGame's {model}, paid from your OhMyGame account.");
    let mut child = command.spawn().map_err(|cause| {
        CliError::new(Exit::Unavailable, format!("Could not run {title} ({}): {cause}", program(agent).display())).next(if agent == "claude" { "omg setup claude" } else { "omg setup codex" })
    })?;
    // Ignore Ctrl-C in this wrapper after spawn so interactive `claude`/`codex` handles it instead of killing `omg`.
    let _ignore_interrupt = IgnoreInterrupt::new();
    let (done, stop) = mpsc::channel::<()>();
    let awake_endpoint = endpoint.clone();
    let awake = std::thread::spawn(move || {
        while let Err(mpsc::RecvTimeoutError::Timeout) = stop.recv_timeout(KEEP_AWAKE) {
            let _ = engine::healthy(&awake_endpoint);
        }
    });
    let status = child.wait().map_err(|cause| CliError::new(Exit::Failed, format!("{title} stopped: {cause}")))?;
    drop(_ignore_interrupt);
    let _ = done.send(());
    let _ = awake.join();
    Ok(status.code().unwrap_or(1))
}

struct IgnoreInterrupt {
    #[cfg(unix)]
    previous: Option<usize>,
    #[cfg(windows)]
    active: bool,
}

impl IgnoreInterrupt {
    fn new() -> Self {
        #[cfg(unix)]
        {
            const SIGINT: i32 = 2;
            const SIG_IGN: usize = 1;
            const SIG_ERR: usize = usize::MAX;
            extern "C" {
                fn signal(sig: i32, handler: usize) -> usize;
            }
            // SAFETY: Setting SIGINT to SIG_IGN and saving the previous disposition is standard POSIX libc usage.
            let prev = unsafe { signal(SIGINT, SIG_IGN) };
            Self { previous: (prev != SIG_ERR).then_some(prev) }
        }
        #[cfg(windows)]
        {
            #[link(name = "kernel32")]
            extern "system" {
                fn SetConsoleCtrlHandler(handler: *const std::ffi::c_void, add: i32) -> i32;
            }
            // SAFETY: NULL handler with TRUE ignores CTRL_C_EVENT in this process until restored.
            let ok = unsafe { SetConsoleCtrlHandler(std::ptr::null(), 1) } != 0;
            Self { active: ok }
        }
        #[cfg(not(any(unix, windows)))]
        {
            Self {}
        }
    }
}

impl Drop for IgnoreInterrupt {
    fn drop(&mut self) {
        #[cfg(unix)]
        if let Some(prev) = self.previous {
            const SIGINT: i32 = 2;
            extern "C" {
                fn signal(sig: i32, handler: usize) -> usize;
            }
            // SAFETY: Restores the exact disposition previously returned by `signal(SIGINT, ...)`.
            unsafe {
                signal(SIGINT, prev);
            }
        }
        #[cfg(windows)]
        if self.active {
            #[link(name = "kernel32")]
            extern "system" {
                fn SetConsoleCtrlHandler(handler: *const std::ffi::c_void, add: i32) -> i32;
            }
            // SAFETY: Re-enables default CTRL_C_EVENT handling for this process.
            unsafe {
                SetConsoleCtrlHandler(std::ptr::null(), 0);
            }
        }
    }
}

/// `OMG_CLAUDE` / `OMG_CODEX`, else where `engine::find_agent` finds it on PATH or installer folders.
fn program(agent: &str) -> PathBuf {
    let setting = if agent == "claude" { "OMG_CLAUDE" } else { "OMG_CODEX" };
    if let Some(path) = env::var_os(setting).filter(|value| !value.is_empty()) {
        let path = PathBuf::from(path);
        return engine::program_file(&path).unwrap_or(path);
    }
    engine::user_dir().and_then(|home| engine::find_agent(agent, &home)).unwrap_or_else(|| PathBuf::from(agent))
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;

    #[test]
    fn ignore_interrupt_absorbs_sigint_while_active() {
        extern "C" {
            fn raise(sig: i32) -> i32;
        }
        const SIGINT: i32 = 2;
        let guard = IgnoreInterrupt::new();
        assert!(guard.previous.is_some());
        // Process must survive SIGINT while the guard is active.
        assert_eq!(unsafe { raise(SIGINT) }, 0);
        drop(guard);
    }
}

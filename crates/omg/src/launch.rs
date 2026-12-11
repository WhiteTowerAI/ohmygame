//! `omg claude` and `omg codex`: runs Claude Code or Codex in this terminal on OhMyGame's models, paid from the
//! OhMyGame account, through the engine's gateway. The engine's address changes each time it starts, so nothing is
//! written to the agents' own settings: this sets the environment (Claude Code) or `-c` overrides (Codex) for this
//! run only, and keeps the engine awake while the agent runs.

use crate::client::{Client, Reply};
use crate::engine;
use crate::output::{CliError, Exit};
use serde_json::{json, Value};
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::mpsc;
use std::time::Duration;
use std::{env, fs};

const PREFIX: &str = "ohmygame/";
/// An engine the CLI started stops after idle minutes; any request keeps it up.
const KEEP_AWAKE: Duration = Duration::from_secs(240);

pub fn run(agent: &str, args: &[String]) -> Result<i32, CliError> {
    let title = if agent == "claude" { "Claude Code" } else { "Codex" };
    let usage = || CliError::usage(format!("Usage: omg {agent} [--model <OhMyGame model>] [{title}'s own arguments]"));
    let (chosen, rest) = match args {
        [flag, model, rest @ ..] if flag == "--model" => (Some(model.trim_start_matches(PREFIX).to_owned()), rest),
        [flag, rest @ ..] if flag.starts_with("--model=") => (Some(flag["--model=".len()..].trim_start_matches(PREFIX).to_owned()), rest),
        [flag] if flag == "--model" => return Err(usage()),
        _ => (None, args),
    };
    let home = engine::home();
    let endpoint = engine::connect(&home, true)?;
    let client = Client::new(endpoint.clone(), Duration::from_secs(60));
    let status = match client.call("gateway_status", &json!({}), false, Duration::from_secs(60)) {
        Reply::Answer(_, body) if body["ok"] == true => body["result"]["data"].clone(),
        Reply::Answer(_, body) => {
            let error = CliError::new(Exit::Failed, body["error"]["message"].as_str().unwrap_or("The engine's gateway didn't answer.").to_owned());
            return Err(match body["error"]["next"].as_str() {
                Some(next) => error.next(next),
                None => error,
            });
        }
        Reply::NotSent(message) | Reply::Lost(message) => return Err(CliError::new(Exit::Unavailable, format!("Could not reach the engine: {message}"))),
    };
    // Claude Code speaks Anthropic's Messages API, Codex OpenAI's Responses: prefer endpoint-typed lists when present.
    let typed_key = if agent == "claude" { "anthropic" } else { "openai" };
    let models: Vec<String> = if let Some(list) = status[typed_key].as_array() {
        list.iter().filter_map(Value::as_str).map(str::to_owned).collect()
    } else {
        status["chat"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(Value::as_str)
            .filter(|id| id.to_ascii_lowercase().starts_with("claude") == (agent == "claude"))
            .map(str::to_owned)
            .collect()
    };
    let model = match chosen {
        Some(model) if models.contains(&model) => model,
        Some(model) => return Err(CliError::usage(format!("{model} isn't one of OhMyGame's models for {title}: {}", if models.is_empty() { "none".to_owned() } else { models.join(", ") })).next("omg gateway")),
        None => models.first().cloned().ok_or_else(|| CliError::new(Exit::Failed, format!("Your OhMyGame account has no models for {title}.")).next("omg gateway"))?,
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
        command.env("OMG_GATEWAY_KEY", &endpoint.token);
    }
    command.args(rest);
    eprintln!("{title} on OhMyGame's {model}, paid from your OhMyGame account.");
    let mut child = command.spawn().map_err(|cause| {
        CliError::new(Exit::Unavailable, format!("Could not run {title} ({}): {cause}", program(agent).display())).next(if agent == "claude" { "omg setup claude" } else { "omg setup codex" })
    })?;
    let (done, stop) = mpsc::channel::<()>();
    let awake = std::thread::spawn(move || {
        while let Err(mpsc::RecvTimeoutError::Timeout) = stop.recv_timeout(KEEP_AWAKE) {
            let _ = client.call("gateway_status", &json!({}), false, Duration::ZERO);
        }
    });
    let status = child.wait().map_err(|cause| CliError::new(Exit::Failed, format!("{title} stopped: {cause}")))?;
    let _ = done.send(());
    let _ = awake.join();
    Ok(status.code().unwrap_or(1))
}

/// `OMG_CLAUDE` / `OMG_CODEX`, else the program on the PATH, else where Claude Code's installer puts it.
fn program(agent: &str) -> PathBuf {
    let setting = if agent == "claude" { "OMG_CLAUDE" } else { "OMG_CODEX" };
    if let Some(path) = env::var_os(setting).filter(|value| !value.is_empty()) {
        let path = PathBuf::from(path);
        return crate::engine::program_file(&path).unwrap_or(path);
    }
    let local = home_dir().join(".claude/local/claude");
    if agent == "claude" && !on_path("claude") && fs::metadata(&local).is_ok() {
        return local;
    }
    PathBuf::from(agent)
}

fn home_dir() -> PathBuf {
    PathBuf::from(env::var_os("HOME").or_else(|| env::var_os("USERPROFILE")).unwrap_or_default())
}

fn on_path(name: &str) -> bool {
    env::var_os("PATH").map(|paths| env::split_paths(&paths).any(|dir| crate::engine::program_file(&Path::new(&dir).join(name)).is_some())).unwrap_or(false)
}

//! The engine protocol as the CLI sees it. Mirrors `packages/protocol`; the
//! end-to-end tests in `test/cli.test.ts` keep the two in step.

use serde::Deserialize;
use serde_json::{Map, Value};

pub const PROTOCOL_VERSION: u64 = 1;
pub const ENDPOINT_FILE: &str = "run/endpoint.json";
/// Held by the running engine; it goes last, once the engine has let go of everything else.
pub const LOCK_FILE: &str = "run/engine.lock";
pub const CATALOG_FILE: &str = "catalog.json";
pub const CWD_HEADER: &str = "x-omg-cwd";
/// Names the engine chat an agent runs in (from `OMG_CHAT`): execution of paid, public and previewed calls follows the chat's approval rules.
pub const CHAT_HEADER: &str = "x-omg-chat";
/// Names the outside MCP client `omg mcp` serves, percent-encoded: Settings › MCP Server lists them.
pub const MCP_CLIENT_HEADER: &str = "x-omg-mcp-client";
/// Set to `"1"` when the caller set `OMG_NO_BROWSER=1` so an already-running engine skips launching the host browser.
pub const NO_BROWSER_HEADER: &str = "x-omg-no-browser";

#[derive(Deserialize, Clone, Debug)]
pub struct Endpoint {
    #[serde(rename = "protocolVersion")]
    pub protocol_version: u64,
    pub url: String,
    pub token: String,
}

#[derive(Deserialize, Clone, Debug)]
pub struct Catalog {
    #[serde(rename = "protocolVersion")]
    pub protocol_version: u64,
    #[serde(rename = "engineVersion", default)]
    pub engine_version: String,
    pub entries: Vec<Entry>,
}

#[derive(Deserialize, Clone, Debug)]
pub struct Entry {
    pub name: String,
    pub command: Vec<String>,
    pub summary: String,
    pub description: Option<String>,
    pub risk: String,
    #[allow(dead_code)]
    pub scope: String,
    #[serde(default)]
    pub positional: Vec<String>,
    pub input: Value,
    #[serde(default)]
    pub experimental: bool,
    /// False for what only a person does (signing in, pairing a phone): agents don't get it as an MCP tool.
    #[serde(default = "yes")]
    pub agents: bool,
    /// Set on a model, which `omg gen` reaches: not a command of its own.
    pub provides: Option<String>,
    /// Previews what it would do unless confirmed (`yes: true` / `--yes`), for public and guarded write entries.
    #[serde(default)]
    pub preview: bool,
}

fn yes() -> bool {
    true
}

impl Catalog {
    /// The entries that are commands: all but models, which `omg call` still reaches by name.
    pub fn commands(&self) -> Vec<&Entry> {
        self.entries.iter().filter(|entry| entry.provides.is_none()).collect()
    }
}

impl Entry {
    /// Whether agents get it as an MCP tool: not what only a person does, a key to set, or a model.
    pub fn for_agents(&self) -> bool {
        self.agents && self.risk != "secret" && self.provides.is_none()
    }

    /// Whether the entry previews before acting unless confirmed with `yes` (`--yes`).
    pub fn previews(&self) -> bool {
        self.preview || self.risk == "public"
    }

    pub fn path(&self) -> String {
        self.command.join(" ")
    }

    pub fn properties(&self) -> Map<String, Value> {
        self.input.get("properties").and_then(Value::as_object).cloned().unwrap_or_default()
    }

    pub fn required(&self) -> Vec<String> {
        self.input
            .get("required")
            .and_then(Value::as_array)
            .map(|items| items.iter().filter_map(|item| item.as_str().map(str::to_owned)).collect())
            .unwrap_or_default()
    }
}

/// What a risk class means, for help and confirmation text.
pub fn risk_note(risk: &str) -> &'static str {
    match risk {
        "read" => "read: only looks",
        "write" => "write: changes files, settings, or browser state",
        "paid" => "paid: spends provider or account credits",
        "public" => "public: visible to other people; previews unless --yes",
        "secret" => "secret: handles credentials; never echoed",
        _ => "unknown risk",
    }
}

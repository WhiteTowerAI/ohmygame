//! Help text, generated from the catalog.

use crate::args::{flag_name, must_give, Kind};
use crate::protocol::{risk_note, Catalog, Entry};
use std::collections::BTreeMap;

pub const GLOBAL_FLAGS: &str = "Flags for every command:
  --json           Print the engine's answer as one line of JSON
  --yes, -y        Confirm previewed actions instead of only previewing them
  --wait <seconds> How long to wait for a result before returning a job (default 45, or OMG_WAIT)
  --no-start       Fail instead of starting the engine
  --help, -h       Show help
  --version, -V    Show the version";

const BUILTINS: &str = "Built in:
  call <entry> [flags]   Call an entry by name
  schema <command>       Print an entry's descriptor and input schema
  job wait|get|cancel <id>...  Wait for, show or cancel jobs (one shared wait)
  serve                  Run the engine in this terminal
  setup [claude|codex|agy|opencode|pi]  Teach an agent to use omg (installs a Skill; Codex also gets MCP)
  claude|codex [--model <id>] [args]  Run the agent here on OhMyGame's models, paid from your account
  mcp [--all]            Serve the commands agents use as MCP tools over stdio (for Codex); --all: every one
  completion zsh|bash|fish
  help [command]";

/// Help text for a built-in subcommand (`omg <builtin> --help`).
pub fn builtin(name: &str) -> Option<&'static str> {
    Some(match name {
        "completion" => "Usage: omg completion zsh|bash|fish\n\nPrints the shell completion script for omg and ohmygame.",
        "serve" => "Usage: omg serve [--home <dir>] [--port <n>] [--idle-timeout <minutes>]\n\nRuns the engine in this terminal.",
        "setup" => "Usage: omg setup [claude|codex|agy|opencode|pi] [--project]\n\nTeaches an agent to use omg (installs the ohmygame Skill; Codex also gets `omg mcp`).",
        "mcp" => "Usage: omg mcp [--all]\n\nServes the commands agents use as MCP tools over stdio (--all serves every command).",
        "schema" => "Usage: omg schema <command or entry name>\n\nPrints an entry's descriptor and JSON input schema.",
        "call" => "Usage: omg call <entry> [flags]\n\nCalls any catalog entry by name.",
        "job" => "Usage: omg job wait|get|cancel <id>...\n\nWaits for, shows, or cancels running jobs (one shared --wait).",
        _ => return None,
    })
}

pub fn overview(catalog: Option<&Catalog>) -> String {
    let mut text = String::from("omg: OhMyGame\n\nUsage: omg <command> [arguments] [flags]\n\n");
    match catalog {
        Some(catalog) => {
            // One line a word: a command with its summary, or a group with its commands (`omg <word>` lists them).
            let mut groups: BTreeMap<&str, Vec<&Entry>> = BTreeMap::new();
            for entry in catalog.commands() {
                groups.entry(entry.command[0].as_str()).or_default().push(entry);
            }
            let lines: Vec<(String, String)> = groups
                .iter()
                .map(|(word, entries)| {
                    let bare = entries.iter().find(|entry| entry.command.len() == 1);
                    let mut subs: Vec<&str> = Vec::new();
                    for entry in entries.iter().filter(|entry| entry.command.len() > 1) {
                        if !subs.contains(&entry.command[1].as_str()) {
                            subs.push(entry.command[1].as_str());
                        }
                    }
                    // The catalog keeps a command from being the start of another: a word is one or a group.
                    match bare {
                        Some(entry) => (word.to_string(), entry.summary.clone()),
                        None => (format!("{word} <command>"), subs.join(", ")),
                    }
                })
                .collect();
            let width = lines.iter().map(|(name, _)| name.chars().count()).max().unwrap_or(10).min(24);
            text.push_str("Commands:\n");
            for (name, about) in lines {
                let about = if about.chars().count() > 72 { format!("{}…", about.chars().take(71).collect::<String>().trim_end_matches([',', ' '])) } else { about };
                if name.chars().count() > width {
                    text.push_str(&format!("  {name}\n  {:width$}  {about}\n", ""));
                } else {
                    text.push_str(&format!("  {name:<width$}  {about}\n"));
                }
            }
        }
        None => text.push_str("The engine has not been run yet, so its commands are not known. Run `omg status` to start it.\n"),
    }
    text.push('\n');
    text.push_str(BUILTINS);
    text.push_str("\n\n");
    text.push_str(GLOBAL_FLAGS);
    text.push_str("\n\nRun `omg <group>` for the commands in a group, `omg <command> --help` for a command's arguments.");
    text
}

/// Help for a group of commands, e.g. `omg test`.
pub fn group(prefix: &[String], entries: &[&Entry]) -> String {
    let width = entries.iter().map(|entry| entry.path().len()).max().unwrap_or(10);
    let mut text = format!("Commands under `omg {}`:\n", prefix.join(" "));
    for entry in entries {
        text.push_str(&format!("  {:<width$}  {}\n", entry.path(), entry.summary));
    }
    text.push_str(&format!("\nRun `omg {} <command> --help` for details.", prefix.join(" ")));
    text
}

pub fn entry(entry: &Entry) -> String {
    let properties = entry.properties();
    let needed = must_give(entry);
    let mut usage = format!("omg {}", entry.path());
    for name in &entry.positional {
        let flag = flag_name(name);
        usage.push_str(&if needed.contains(name) { format!(" <{flag}>") } else { format!(" [{flag}]") });
    }
    let has_flags = properties.keys().any(|name| !entry.positional.contains(name));
    if has_flags {
        usage.push_str(" [flags]");
    }
    let mut text = format!("{}\n\nUsage: {usage}\n", entry.description.as_deref().unwrap_or(&entry.summary));
    text.push_str(&format!("Risk: {}\n", risk_note(&entry.risk)));
    if entry.experimental {
        text.push_str("Experimental: may change or go away.\n");
    }
    if !properties.is_empty() {
        text.push_str("\nArguments:\n");
        let rows: Vec<(String, String)> = properties
            .iter()
            .map(|(name, schema)| {
                let kind = Kind::of(schema);
                let flag = if entry.positional.contains(name) {
                    format!("<{}>, --{} {}", flag_name(name), flag_name(name), kind.placeholder())
                } else {
                    format!("--{} {}", flag_name(name), kind.placeholder())
                };
                let mut notes = Vec::new();
                if let Some(description) = schema.get("description").and_then(|value| value.as_str()) {
                    notes.push(description.trim_end_matches('.').to_owned());
                }
                if needed.contains(name) {
                    notes.push("required".into());
                }
                if let Some(default) = schema.get("default") {
                    notes.push(format!("default {default}"));
                }
                match (schema.get("minimum"), schema.get("maximum")) {
                    (Some(min), Some(max)) => notes.push(format!("{min} to {max}")),
                    (Some(min), None) => notes.push(format!("at least {min}")),
                    (None, Some(max)) => notes.push(format!("at most {max}")),
                    _ => {}
                }
                if kind == Kind::Boolean {
                    notes.push(format!("--no-{} to turn off", flag_name(name)));
                }
                if kind == Kind::Complex {
                    notes.push("JSON".into());
                }
                (flag.trim_end().to_owned(), notes.join("; "))
            })
            .chain([("--input <json|file|->".to_owned(), "Give the input as a JSON object".to_owned())])
            .collect();
        let width = rows.iter().map(|(flag, _)| flag.len()).max().unwrap_or(0).min(40);
        for (flag, notes) in rows {
            text.push_str(&format!("  {flag:<width$}  {notes}\n"));
        }
    }
    text.push_str(&format!("\nEntry: {}  ·  `omg schema {}` prints its schema", entry.name, entry.path()));
    text
}

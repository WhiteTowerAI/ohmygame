//! Shell completion. Scripts call `omg __complete <words>`, which answers from
//! the cached catalog, so plugin commands complete like built-in ones.

use crate::args::{flag_name, scalar_text, Kind};
use crate::protocol::Catalog;

const BUILTINS: [&str; 10] = ["call", "schema", "job", "serve", "mcp", "setup", "claude", "codex", "completion", "help"];
const GLOBAL: [&str; 6] = ["--json", "--yes", "--wait", "--no-start", "--help", "--version"];

/// Candidates for the last word, given the words before it.
pub fn candidates(catalog: Option<&Catalog>, words: &[String]) -> Vec<String> {
    let (current, before) = match words.split_last() {
        Some((current, before)) => (current.as_str(), before),
        None => ("", &[][..]),
    };
    let entries = catalog.map(Catalog::commands).unwrap_or_default();
    let typed: Vec<&String> = before.iter().filter(|word| !word.starts_with('-')).collect();

    // A full command: complete its flags, or the values of an enum flag.
    if let Some(entry) = entries.iter().find(|entry| entry.command.len() <= typed.len() && entry.command.iter().zip(&typed).all(|(a, b)| a == *b)) {
        let properties = entry.properties();
        if let Some(previous) = before.last().and_then(|word| word.strip_prefix("--")) {
            if let Some((_, schema)) = properties.iter().find(|(name, _)| flag_name(name) == previous) {
                if let Kind::Enum(values) = Kind::of(schema) {
                    return values.iter().filter_map(scalar_text).filter(|value| value.starts_with(current)).collect();
                }
            }
        }
        if current.starts_with('-') {
            return properties
                .keys()
                .map(|name| format!("--{}", flag_name(name)))
                .chain(GLOBAL.iter().map(|flag| flag.to_string()))
                .filter(|flag| flag.starts_with(current))
                .collect();
        }
        return Vec::new();
    }

    // Part of a command path: the next words.
    let mut next: Vec<String> = entries
        .iter()
        .filter(|entry| entry.command.len() > typed.len() && entry.command.iter().zip(&typed).all(|(a, b)| a == *b))
        .map(|entry| entry.command[typed.len()].clone())
        .chain(if typed.is_empty() { BUILTINS.iter().map(|word| word.to_string()).collect() } else { Vec::new() })
        .filter(|word| word.starts_with(current))
        .collect();
    next.sort();
    next.dedup();
    next
}

pub fn script(shell: &str) -> Option<String> {
    let script = match shell {
        "zsh" => "#compdef omg ohmygame\n_omg() {\n  local -a items\n  items=(\"${(@f)$(omg __complete \"${words[@]:1:$((CURRENT-1))}\" 2>/dev/null)}\")\n  compadd -- $items\n}\ncompdef _omg omg ohmygame\n",
        "bash" => "_omg() {\n  local IFS=$'\\n'\n  COMPREPLY=($(omg __complete \"${COMP_WORDS[@]:1:$COMP_CWORD}\" 2>/dev/null))\n}\ncomplete -F _omg omg ohmygame\n",
        "fish" => "complete -c omg -f -a '(omg __complete (commandline -opc)[2..-1] (commandline -ct) 2>/dev/null)'\ncomplete -c ohmygame -f -a '(omg __complete (commandline -opc)[2..-1] (commandline -ct) 2>/dev/null)'\n",
        _ => return None,
    };
    Some(script.to_owned())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn catalog() -> Catalog {
        serde_json::from_value(json!({
            "protocolVersion": 1, "engineVersion": "x",
            "entries": [
                { "name": "test_echo", "command": ["test", "echo"], "summary": "", "risk": "read", "scope": "global",
                  "input": { "type": "object", "properties": {
                    "tone": { "anyOf": [{ "const": "calm" }, { "const": "happy" }] },
                    "scale": { "enum": [1, 4, 8] },
                    "times": { "type": "integer" } } } },
                { "name": "test_slow", "command": ["test", "slow"], "summary": "", "risk": "paid", "scope": "global", "input": { "type": "object" } },
                { "name": "status", "command": ["status"], "summary": "", "risk": "read", "scope": "global", "input": { "type": "object" } }
            ]
        }))
        .unwrap()
    }

    fn words(text: &str) -> Vec<String> {
        text.split(' ').map(str::to_owned).collect()
    }

    #[test]
    fn completes_paths_flags_and_values() {
        let catalog = catalog();
        assert!(candidates(Some(&catalog), &words("st")).contains(&"status".to_owned()));
        assert_eq!(candidates(Some(&catalog), &words("test ")), vec!["echo", "slow"]);
        assert!(candidates(Some(&catalog), &words("test echo --t")).contains(&"--tone".to_owned()));
        assert_eq!(candidates(Some(&catalog), &words("test echo --tone h")), vec!["happy"]);
        assert_eq!(candidates(Some(&catalog), &words("test echo --scale ")), vec!["1", "4", "8"]);
        assert_eq!(candidates(Some(&catalog), &words("test echo --scale 4")), vec!["4"]);
    }
}

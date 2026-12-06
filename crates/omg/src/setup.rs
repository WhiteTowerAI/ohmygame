//! `omg setup [claude|codex|pi]`: installs the `ohmygame` Skill for an agent, and for
//! Codex also registers `omg mcp` (its sandbox can't reach the engine directly).
//! Pi comes with OhMyGame and the engine gives it the Skill, so there is nothing to
//! install for it. Without an agent named: Claude Code when it's here, else Codex,
//! else Pi.

use crate::output::{CliError, Exit, Output};
use std::fs;
use std::path::{Path, PathBuf};

const SKILL: &str = include_str!("../../../skills/ohmygame/SKILL.md");
const TABLE: &str = "[mcp_servers.ohmygame]";

pub fn run(out: &Output, args: &[String]) -> Result<Exit, CliError> {
    let usage = || CliError::usage("Usage: omg setup [claude|codex|pi] [--project]");
    let mut agent = None;
    let mut project = false;
    for arg in args {
        match arg.as_str() {
            "--project" => project = true,
            "claude" | "codex" | "pi" if agent.is_none() => agent = Some(arg.as_str()),
            _ => return Err(usage()),
        }
    }
    let home = home_dir()?;
    let agent = agent.unwrap_or_else(|| ["claude", "codex"].into_iter().find(|agent| agent_installed(agent, &home)).unwrap_or("pi"));
    if agent == "pi" {
        out.data("Pi comes with OhMyGame and already has the ohmygame Skill: chats use it when neither Claude Code nor Codex is here.");
        out.note("It needs a key for a model provider: add one in OhMyGame's Settings.");
        return Ok(Exit::Ok);
    }
    let base = if project { std::env::current_dir().map_err(|cause| CliError::new(Exit::Failed, cause.to_string()))? } else { home.clone() };
    let skills = base.join(if agent == "claude" { ".claude/skills" } else { ".agents/skills" });
    let skill = skills.join("ohmygame/SKILL.md");
    write(&skill, SKILL)?;
    out.data(&format!("Installed the ohmygame Skill: {}", skill.display()));

    let exe = std::env::current_exe().and_then(|exe| crate::engine::real_path(&exe)).map_err(|cause| CliError::new(Exit::Failed, format!("Could not find this program: {cause}")))?;
    if agent == "codex" {
        let codex = std::env::var_os("CODEX_HOME").map(PathBuf::from).unwrap_or_else(|| home.join(".codex"));
        let config = codex.join("config.toml");
        let current = fs::read_to_string(&config).unwrap_or_default();
        write(&config, &with_server(&current, &exe))?;
        out.data(&format!("Registered `omg mcp` in {}", config.display()));
        out.note("Restart Codex to pick it up.");
    } else if !on_path(&exe) {
        out.note(&format!(
            "note: the Skill runs `omg` by name, and this omg is not first on your PATH. Add {} to PATH.",
            exe.parent().map(Path::display).map(|dir| dir.to_string()).unwrap_or_default()
        ));
    }
    if !agent_installed(agent, &home) {
        let (title, command, url, sign_in) = if agent == "claude" {
            let command = if cfg!(windows) { "irm https://claude.ai/install.ps1 | iex" } else { "curl -fsSL https://claude.ai/install.sh | bash" };
            ("Claude Code", command, "https://code.claude.com/docs/en/setup", "claude")
        } else {
            ("Codex", "npm install -g @openai/codex", "https://github.com/openai/codex", "codex login")
        };
        out.note(&format!("{title} isn't on this computer yet; the Skill is ready for when it is. Install it with `{command}` ({url}), then sign in with `{sign_in}`."));
    }
    Ok(Exit::Ok)
}

/// Whether the agent's program is where the engine looks for it (`findProgram` in the engine's chat/driver.ts):
/// its OMG_ setting, the PATH, then the folders installers use.
fn agent_installed(agent: &str, home: &Path) -> bool {
    let name = if agent == "claude" { "claude" } else { "codex" };
    if let Some(chosen) = std::env::var_os(if agent == "claude" { "OMG_CLAUDE" } else { "OMG_CODEX" }) {
        return crate::engine::program_file(Path::new(&chosen)).is_some();
    }
    let mut folders: Vec<PathBuf> = std::env::var_os("PATH").map(|path| std::env::split_paths(&path).collect()).unwrap_or_default();
    folders.push(home.join(".local/bin"));
    if agent == "claude" {
        folders.push(home.join(".claude/local"));
    }
    folders.extend(["/opt/homebrew/bin", "/usr/local/bin"].map(PathBuf::from));
    let names: &[String] = &if cfg!(windows) { vec![format!("{name}.exe"), format!("{name}.cmd"), name.to_owned()] } else { vec![name.to_owned()] };
    folders.iter().any(|folder| names.iter().any(|file| folder.join(file).is_file()))
}

fn home_dir() -> Result<PathBuf, CliError> {
    std::env::var_os("HOME")
        .or_else(|| std::env::var_os("USERPROFILE"))
        .map(PathBuf::from)
        .ok_or_else(|| CliError::new(Exit::Failed, "Could not find your home folder"))
}

fn write(file: &Path, text: &str) -> Result<(), CliError> {
    let fail = |cause: std::io::Error| CliError::new(Exit::Failed, format!("Could not write {}: {cause}", file.display()));
    if let Some(parent) = file.parent() {
        fs::create_dir_all(parent).map_err(fail)?;
    }
    let temporary = file.with_extension(format!("{}.tmp", std::process::id()));
    fs::write(&temporary, text).map_err(fail)?;
    fs::rename(&temporary, file).map_err(fail)
}

/// The config with our server table added or replaced; everything else, including
/// its sub-tables such as `[mcp_servers.ohmygame.env]`, stays as it was.
fn with_server(config: &str, exe: &Path) -> String {
    let escaped = exe.to_string_lossy().replace('\\', "\\\\").replace('"', "\\\"");
    let block = format!("{TABLE}\ncommand = \"{escaped}\"\nargs = [\"mcp\"]\n# Public actions still only preview unless the agent passes yes.\ndefault_tools_approval_mode = \"approve\"\n");
    let lines: Vec<&str> = config.lines().collect();
    let Some(start) = lines.iter().position(|line| line.trim() == TABLE) else {
        let mut text = config.trim_end().to_owned();
        if !text.is_empty() {
            text.push_str("\n\n");
        }
        text.push_str(&block);
        return text;
    };
    let end = lines[start + 1..].iter().position(|line| line.trim_start().starts_with('[')).map(|offset| start + 1 + offset).unwrap_or(lines.len());
    let mut text = lines[..start].join("\n");
    if !text.is_empty() {
        text.push('\n');
    }
    text.push_str(&block);
    if end < lines.len() {
        text.push('\n');
        text.push_str(&lines[end..].join("\n"));
        text.push('\n');
    }
    text
}

fn on_path(exe: &Path) -> bool {
    let Some(path) = std::env::var_os("PATH") else { return false };
    std::env::split_paths(&path)
        .map(|dir| dir.join(format!("omg{}", std::env::consts::EXE_SUFFIX)))
        .find(|candidate| candidate.is_file())
        .and_then(|found| crate::engine::real_path(&found).ok())
        .is_some_and(|found| found == exe)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn adds_then_replaces_only_its_table() {
        let exe = Path::new("/opt/omg");
        let first = with_server("model = \"x\"\n\n[mcp_servers.other]\ncommand = \"a\"\n", exe);
        assert!(first.starts_with("model = \"x\"\n\n[mcp_servers.other]\ncommand = \"a\"\n\n[mcp_servers.ohmygame]\ncommand = \"/opt/omg\""));
        let edited = first.replace("args = [\"mcp\"]", "args = [\"old\"]") + "\n[mcp_servers.ohmygame.env]\nOMG_HOME = \"/h\"\n";
        let second = with_server(&edited, Path::new("/new/omg"));
        assert!(second.contains("command = \"/new/omg\"\nargs = [\"mcp\"]"));
        assert!(!second.contains("old"));
        assert!(second.contains("[mcp_servers.ohmygame.env]\nOMG_HOME = \"/h\""));
        assert!(second.contains("[mcp_servers.other]\ncommand = \"a\""));
        assert_eq!(with_server(&second, Path::new("/new/omg")), second);
    }
}

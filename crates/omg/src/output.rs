//! Exit codes, errors and printing. Data goes to stdout; messages to stderr.

use serde_json::{json, Value};
use std::io::{IsTerminal, Write};

/// Fixed exit codes; their meaning never changes between versions.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Exit {
    Ok = 0,
    Failed = 1,
    Usage = 2,
    Unavailable = 3,
    AuthRequired = 4,
    Running = 5,
    UnknownOutcome = 6,
    ConfirmRequired = 7,
}

impl Exit {
    /// The protocol error code an exit stands for in `--json` output.
    fn code(self) -> &'static str {
        match self {
            Exit::Ok => "ok",
            Exit::Failed => "failed",
            Exit::Usage => "usage",
            Exit::Unavailable => "unavailable",
            Exit::AuthRequired => "auth_required",
            Exit::Running => "running",
            Exit::UnknownOutcome => "unknown_outcome",
            Exit::ConfirmRequired => "confirm_required",
        }
    }

    pub fn from_error_code(code: &str) -> Exit {
        match code {
            "invalid_input" => Exit::Usage,
            "auth_required" => Exit::AuthRequired,
            "unavailable" | "unauthorized" => Exit::Unavailable,
            _ => Exit::Failed,
        }
    }
}

/// An error raised by the CLI itself, before or around a call.
#[derive(Debug)]
pub struct CliError {
    pub exit: Exit,
    pub message: String,
    pub next: Option<String>,
}

impl CliError {
    pub fn new(exit: Exit, message: impl Into<String>) -> Self {
        CliError { exit, message: message.into(), next: None }
    }

    pub fn usage(message: impl Into<String>) -> Self {
        CliError::new(Exit::Usage, message)
    }

    pub fn next(mut self, next: impl Into<String>) -> Self {
        self.next = Some(next.into());
        self
    }
}

pub struct Output {
    pub json: bool,
    color: bool,
}

impl Output {
    pub fn new(json: bool) -> Self {
        let color = std::env::var_os("NO_COLOR").is_none()
            && std::env::var("TERM").map(|term| term != "dumb").unwrap_or(true)
            && std::io::stderr().is_terminal();
        Output { json, color }
    }

    fn paint(&self, code: &str, text: &str) -> String {
        if self.color {
            format!("\x1b[{code}m{text}\x1b[0m")
        } else {
            text.to_owned()
        }
    }

    pub fn data(&self, text: &str) {
        let mut stdout = std::io::stdout().lock();
        let _ = writeln!(stdout, "{}", text.trim_end_matches('\n'));
    }

    pub fn note(&self, text: &str) {
        let _ = writeln!(std::io::stderr().lock(), "{text}");
    }

    pub fn json_line(&self, value: &Value) {
        self.data(&value.to_string());
    }

    /// Prints a CLI error and returns its exit code.
    pub fn error(&self, error: &CliError) -> Exit {
        if self.json {
            let mut body = json!({ "code": error.exit.code(), "message": error.message, "retryable": false });
            if let Some(next) = &error.next {
                body["next"] = json!(next);
            }
            self.json_line(&json!({ "ok": false, "error": body }));
        } else {
            self.note(&format!("{} {}", self.paint("1;31", "error:"), error.message));
            if let Some(next) = &error.next {
                self.note(&format!("{} {}", self.paint("2", "next:"), next));
            }
        }
        error.exit
    }

    /// Prints an engine error body (with issues mapped to flags) and returns its exit code.
    pub fn engine_error(&self, envelope: &Value, flag_for: &dyn Fn(&str) -> String) -> Exit {
        let error = &envelope["error"];
        let code = error["code"].as_str().unwrap_or("failed");
        let exit = Exit::from_error_code(code);
        if self.json {
            self.json_line(envelope);
            return exit;
        }
        let issues = error["issues"].as_array().cloned().unwrap_or_default();
        if issues.is_empty() {
            self.note(&format!("{} {}", self.paint("1;31", "error:"), error_message(error)));
        } else {
            self.note(&format!("{} invalid input", self.paint("1;31", "error:")));
            for issue in issues {
                let path = issue["path"].as_str().unwrap_or("/");
                self.note(&format!("  {} {}", flag_for(path), issue["message"].as_str().unwrap_or("")));
            }
        }
        if let Some(next) = error["next"].as_str() {
            self.note(&format!("{} {}", self.paint("2", "next:"), next));
        }
        exit
    }

    pub fn result(&self, envelope: &Value) {
        if self.json {
            return self.json_line(envelope);
        }
        let result = &envelope["result"];
        let text = result["text"].as_str().unwrap_or("");
        if !text.is_empty() {
            self.data(text);
        }
        // A file or link the text already gives isn't printed twice.
        for file in result["files"].as_array().into_iter().flatten().filter_map(Value::as_str).filter(|file| !text.contains(file)) {
            let shown = display_path(file);
            if !text.contains(&shown) {
                self.data(&shown);
            }
        }
        for link in result["links"].as_array().into_iter().flatten().filter_map(Value::as_str).filter(|link| !text.contains(link)) {
            self.data(link);
        }
    }

    pub fn confirm(&self, envelope: &Value) -> Exit {
        if self.json {
            self.json_line(envelope);
        } else {
            self.data(envelope["confirm"]["text"].as_str().unwrap_or("This needs confirmation."));
            let hint = if crate::client::chat_id().is_some() {
                "run the same command with --yes when ready (this chat's approval rules still apply)"
            } else {
                "run the same command with --yes to do it"
            };
            self.note(&format!("{} {hint}", self.paint("2", "next:")));
        }
        Exit::ConfirmRequired
    }

    pub fn running(&self, envelope: &Value) -> Exit {
        let job = &envelope["job"];
        let id = job["id"].as_str().unwrap_or("?");
        if self.json {
            let mut value = envelope.clone();
            value["next"] = json!(format!("omg job wait {id}"));
            self.json_line(&value);
        } else {
            let progress = job["progress"]["message"].as_str().map(|message| format!(" ({message})")).unwrap_or_default();
            self.data(&format!("Running as job {id}{progress}"));
            self.note(&format!("{} omg job wait {id}", self.paint("2", "next:")));
        }
        Exit::Running
    }
}

/// Shell and MCP agents can return only text. Keep the job reference separate in JSON.
pub fn error_message(error: &Value) -> String {
    let message = error["message"].as_str().unwrap_or("Failed");
    match error["jobId"].as_str() {
        Some(id) => format!("{message} [job {id}]"),
        None => message.to_owned(),
    }
}

/// Paths under the working folder print relative to it.
pub fn display_path(file: &str) -> String {
    let Ok(cwd) = std::env::current_dir() else { return file.to_owned() };
    std::path::Path::new(file)
        .strip_prefix(&cwd)
        // With `/` on Windows too, as the engine writes a project's paths (no file name there has a `\`).
        .map(|relative| if cfg!(windows) { relative.display().to_string().replace('\\', "/") } else { relative.display().to_string() })
        .unwrap_or_else(|_| file.to_owned())
}

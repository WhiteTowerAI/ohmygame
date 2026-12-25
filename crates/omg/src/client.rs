//! HTTP calls to the engine.

use crate::output::{CliError, Exit};
use crate::protocol::{Endpoint, CHAT_HEADER, CWD_HEADER, MCP_CLIENT_HEADER, NO_BROWSER_HEADER};
use serde_json::Value;
use std::io::{BufRead, BufReader, Read};
use std::time::Duration;

/// Maximum JSON response accepted from the local engine (64 MiB), replacing ureq's 10 MiB `into_string` cap.
const MAX_RESPONSE_BYTES: u64 = 64 * 1024 * 1024;

/// Valid `OMG_CHAT` identifier when invoked from inside an OhMyGame chat.
pub fn chat_id() -> Option<String> {
    std::env::var("OMG_CHAT").ok().filter(|chat| !chat.is_empty() && chat.bytes().all(|byte| byte.is_ascii_alphanumeric()))
}

pub struct Client {
    endpoint: Endpoint,
    agent: ureq::Agent,
    /// The outside MCP client `omg mcp` calls for, named to the engine.
    mcp_client: Option<String>,
    /// The folder this command ran in, as calls name it to the engine (it may step out of it: `leave_folder`).
    cwd: Option<std::path::PathBuf>,
}

/// What became of a request.
pub enum Reply {
    /// The engine answered; HTTP status and envelope.
    Answer(u16, Value),
    /// The connection failed before the request reached the engine.
    NotSent(String),
    /// The engine answered, but the body exceeded the client's response limit (do not retry).
    TooLarge(String),
    /// The request may have reached the engine; its outcome is unknown.
    Lost(String),
}

impl Client {
    pub fn new(endpoint: Endpoint, wait: Duration) -> Self {
        let agent = ureq::AgentBuilder::new()
            .timeout_connect(Duration::from_secs(3))
            // The engine holds a call for up to `wait`; leave room for the answer.
            .timeout_read(wait + Duration::from_secs(30))
            .build();
        Client { endpoint, agent, mcp_client: None, cwd: std::env::current_dir().ok() }
    }

    pub fn for_mcp_client(mut self, name: Option<String>) -> Self {
        self.mcp_client = name;
        self
    }

    pub fn set_endpoint(&mut self, endpoint: Endpoint) {
        self.endpoint = endpoint;
    }

    fn request(&self, method: &str, path: &str) -> ureq::Request {
        let request = self
            .agent
            .request(method, &format!("{}{}", self.endpoint.url, path))
            .set("authorization", &format!("Bearer {}", self.endpoint.token))
            .set("content-type", "application/json");
        let request = match &self.mcp_client {
            Some(name) => request.set(MCP_CLIENT_HEADER, &percent_encode(name)),
            None => request,
        };
        let request = match chat_id() {
            Some(chat) => request.set(CHAT_HEADER, &chat),
            None => request,
        };
        let request = if std::env::var("OMG_NO_BROWSER").as_deref() == Ok("1") { request.set(NO_BROWSER_HEADER, "1") } else { request };
        match &self.cwd {
            Some(cwd) => request.set(CWD_HEADER, &percent_encode(&cwd.to_string_lossy())),
            None => request,
        }
    }

    fn send(&self, mut request: ureq::Request, body: Option<&str>, on_prompt: Option<&mut dyn FnMut(&str)>) -> Reply {
        if on_prompt.is_some() {
            request = request.set("accept", "text/event-stream, application/json");
        }
        let result = match body {
            Some(body) => request.send_string(body),
            None => request.call(),
        };
        let response = match result {
            Ok(response) => response,
            Err(ureq::Error::Status(_, response)) => response,
            Err(ureq::Error::Transport(transport)) => {
                let message = transport.to_string();
                return match transport.kind() {
                    ureq::ErrorKind::ConnectionFailed | ureq::ErrorKind::Dns | ureq::ErrorKind::InvalidUrl => Reply::NotSent(message),
                    _ => Reply::Lost(message),
                };
            }
        };
        if let Some(on_prompt) = on_prompt {
            if response.content_type().eq_ignore_ascii_case("text/event-stream") {
                return read_event_stream(BufReader::new(response.into_reader()), on_prompt);
            }
        }
        let status = response.status();
        if let Some(length) = response.header("content-length").and_then(|value| value.parse::<u64>().ok()) {
            if length > MAX_RESPONSE_BYTES {
                return Reply::TooLarge(format!("engine response was {length} bytes (limit {} MiB)", MAX_RESPONSE_BYTES / (1024 * 1024)));
            }
        }
        let mut bytes = Vec::new();
        match response.into_reader().take(MAX_RESPONSE_BYTES + 1).read_to_end(&mut bytes) {
            Ok(_) if (bytes.len() as u64) > MAX_RESPONSE_BYTES => {
                Reply::TooLarge(format!("engine response exceeded {} MiB", MAX_RESPONSE_BYTES / (1024 * 1024)))
            }
            Ok(_) => match serde_json::from_slice::<Value>(&bytes) {
                Ok(value) => Reply::Answer(status, value),
                Err(cause) => Reply::Lost(format!("unreadable answer: {cause}")),
            },
            Err(cause) => Reply::Lost(cause.to_string()),
        }
    }

    pub fn call(&self, entry: &str, input: &Value, yes: bool, wait: Duration) -> Reply {
        let path = format!("/v1/call/{entry}?wait={}{}", wait.as_millis(), if yes { "&yes=1" } else { "" });
        self.send(self.request("POST", &path), Some(&input.to_string()), None)
    }

    pub fn call_stream(&self, entry: &str, input: &Value, yes: bool, wait: Duration, on_prompt: &mut dyn FnMut(&str)) -> Reply {
        let path = format!("/v1/call/{entry}?wait={}{}", wait.as_millis(), if yes { "&yes=1" } else { "" });
        self.send(self.request("POST", &path), Some(&input.to_string()), Some(on_prompt))
    }

    pub fn job(&self, id: &str, wait: Duration) -> Reply {
        self.send(
            self.request("GET", &format!("/v1/jobs/{}?wait={}", percent_encode(id), wait.as_millis()))
                .timeout(wait + Duration::from_secs(5)),
            None,
            None,
        )
    }

    pub fn job_stream(&self, id: &str, wait: Duration, on_prompt: &mut dyn FnMut(&str)) -> Reply {
        self.send(
            self.request("GET", &format!("/v1/jobs/{}?wait={}", percent_encode(id), wait.as_millis()))
                .timeout(wait + Duration::from_secs(5)),
            None,
            Some(on_prompt),
        )
    }

    pub fn cancel(&self, id: &str) -> Reply {
        self.send(self.request("POST", &format!("/v1/jobs/{}/cancel", percent_encode(id))), Some("{}"), None)
    }

    /// The catalog; with `settle`, after the engine finishes loading entries (at most that long).
    pub fn catalog(&self, settle: Duration) -> Result<Value, CliError> {
        match self.send(self.request("GET", &format!("/v1/catalog?settle={}", settle.as_millis())), None, None) {
            Reply::Answer(200, value) => Ok(value),
            Reply::Answer(_, value) => Err(CliError::new(Exit::Unavailable, value["error"]["message"].as_str().unwrap_or("Could not read the catalog").to_owned())),
            Reply::NotSent(message) | Reply::TooLarge(message) | Reply::Lost(message) => Err(CliError::new(Exit::Unavailable, format!("Could not reach the engine: {message}"))),
        }
    }
}

/// Percent-encodes everything but unreserved characters, so non-ASCII paths fit in a header.
pub fn percent_encode(text: &str) -> String {
    let mut encoded = String::with_capacity(text.len());
    for byte in text.bytes() {
        match byte {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' | b'/' => encoded.push(byte as char),
            _ => encoded.push_str(&format!("%{byte:02X}")),
        }
    }
    encoded
}

fn dispatch_sse_event(event: &str, data: &str, on_prompt: &mut dyn FnMut(&str)) -> Option<Reply> {
    if data.is_empty() {
        return None;
    }
    match event {
        "progress" => {
            if let Ok(value) = serde_json::from_str::<Value>(data) {
                if let Some(message) = value["message"].as_str() {
                    on_prompt(message);
                }
            }
            None
        }
        "done" => Some(match serde_json::from_str::<Value>(data) {
            Ok(mut value) => match value["status"].as_u64().and_then(|code| u16::try_from(code).ok()) {
                Some(status) if value.get("body").is_some() => Reply::Answer(status, value["body"].take()),
                _ => Reply::Lost("unreadable done event".to_owned()),
            },
            Err(cause) => Reply::Lost(format!("unreadable done event: {cause}")),
        }),
        _ => None,
    }
}

fn read_event_stream(reader: impl BufRead, on_prompt: &mut dyn FnMut(&str)) -> Reply {
    read_event_stream_bounded(reader, MAX_RESPONSE_BYTES, on_prompt)
}

fn read_event_stream_bounded(mut reader: impl BufRead, limit: u64, on_prompt: &mut dyn FnMut(&str)) -> Reply {
    let mut total: u64 = 0;
    let mut line = String::new();
    let mut event = String::new();
    let mut data = String::new();
    loop {
        line.clear();
        match reader.read_line(&mut line) {
            Ok(0) => {
                if let Some(reply) = dispatch_sse_event(&event, &data, on_prompt) {
                    return reply;
                }
                return Reply::Lost("engine stream ended before completing".to_owned());
            }
            Ok(bytes) => {
                total = total.saturating_add(bytes as u64);
                if total > limit {
                    return Reply::TooLarge(format!("engine response exceeded {} MiB", MAX_RESPONSE_BYTES / (1024 * 1024)));
                }
            }
            Err(cause) => return Reply::Lost(cause.to_string()),
        }
        let trimmed = line.trim_end_matches(['\r', '\n']);
        if trimmed.is_empty() {
            if let Some(reply) = dispatch_sse_event(&event, &data, on_prompt) {
                return reply;
            }
            event.clear();
            data.clear();
        } else if let Some(rest) = trimmed.strip_prefix("event:") {
            event = rest.trim().to_owned();
        } else if let Some(rest) = trimmed.strip_prefix("data:") {
            if !data.is_empty() {
                data.push('\n');
            }
            data.push_str(rest.strip_prefix(' ').unwrap_or(rest));
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Cursor;

    #[test]
    fn encodes_non_ascii_and_spaces() {
        assert_eq!(super::percent_encode("/tmp/项目 one"), "/tmp/%E9%A1%B9%E7%9B%AE%20one");
    }

    #[test]
    fn streams_multiple_prompts_and_done_reply() {
        let payload = concat!(
            "event: progress\ndata: {\"message\":\"Step 1\"}\n\n",
            "event: progress\ndata: {\"message\":\"Enter ABCD at https://example.test\"}\n\n",
            "event: done\ndata: {\"status\":200,\"body\":{\"ok\":true,\"result\":{\"text\":\"Signed in.\"}}}\n\n",
        );
        let mut notes = Vec::new();
        let reply = read_event_stream(Cursor::new(payload), &mut |msg| notes.push(msg.to_owned()));
        assert_eq!(notes, vec!["Step 1", "Enter ABCD at https://example.test"]);
        match reply {
            Reply::Answer(200, body) => assert_eq!(body["result"]["text"], "Signed in."),
            _ => panic!("expected Answer(200, ...)"),
        }
    }

    #[test]
    fn flags_truncated_and_oversized_event_streams() {
        let mut notes = Vec::new();
        let truncated = read_event_stream(Cursor::new("event: progress\ndata: {\"message\":\"Hi\"}\n\n"), &mut |msg| notes.push(msg.to_owned()));
        assert_eq!(notes, vec!["Hi"]);
        assert!(matches!(truncated, Reply::Lost(_)));

        let oversized = read_event_stream_bounded(Cursor::new("event: progress\ndata: {\"message\":\"Too big\"}\n\n"), 8, &mut |_| {});
        assert!(matches!(oversized, Reply::TooLarge(_)));
    }
}

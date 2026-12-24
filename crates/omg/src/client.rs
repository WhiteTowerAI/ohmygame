//! HTTP calls to the engine.

use crate::output::{CliError, Exit};
use crate::protocol::{Endpoint, CHAT_HEADER, CWD_HEADER, MCP_CLIENT_HEADER, NO_BROWSER_HEADER};
use serde_json::Value;
use std::io::Read;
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

    fn send(&self, request: ureq::Request, body: Option<&str>) -> Reply {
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
        self.send(self.request("POST", &path), Some(&input.to_string()))
    }

    pub fn job(&self, id: &str, wait: Duration) -> Reply {
        self.send(
            self.request("GET", &format!("/v1/jobs/{}?wait={}", percent_encode(id), wait.as_millis()))
                .timeout(wait + Duration::from_secs(5)),
            None,
        )
    }

    pub fn cancel(&self, id: &str) -> Reply {
        self.send(self.request("POST", &format!("/v1/jobs/{}/cancel", percent_encode(id))), Some("{}"))
    }

    /// The catalog; with `settle`, after the engine finishes loading entries (at most that long).
    pub fn catalog(&self, settle: Duration) -> Result<Value, CliError> {
        match self.send(self.request("GET", &format!("/v1/catalog?settle={}", settle.as_millis())), None) {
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

#[cfg(test)]
mod tests {
    #[test]
    fn encodes_non_ascii_and_spaces() {
        assert_eq!(super::percent_encode("/tmp/项目 one"), "/tmp/%E9%A1%B9%E7%9B%AE%20one");
    }
}

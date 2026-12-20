//! `omg mcp`: the catalog as an MCP server over stdio, for agents that can't
//! reach the engine themselves (Codex's sandbox blocks localhost). Each tool
//! call is one engine call; slow ones come back as jobs, waited on with
//! `job_wait`, like `omg job wait`.

use crate::client::{Client, Reply};
use crate::engine;
use crate::output::display_path;
use crate::protocol::{risk_note, Catalog, Entry};
use serde_json::{json, Value};
use std::io::{BufRead, Write};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

/// Below Codex's 60 s tool timeout. A client with a longer one (the chat sets Codex's) says so in
/// `OMG_WAIT`, in seconds: a generation then answers in one call, without the agent asking again.
const WAIT: Duration = Duration::from_secs(45);
const PROTOCOL: &str = "2025-06-18";
/// Maximum inline MCP image size (2 MB) so vision tool responses stay bounded.
const MAX_INLINE_IMAGE_BYTES: u64 = 2 * 1024 * 1024;
/// Maximum inline images returned together from a single batched `job_wait`.
const MAX_BATCH_INLINE_IMAGES: usize = 4;

fn instructions(wait: Duration, in_chat: bool) -> String {
    let preview = if in_chat {
        "Public or previewed actions only preview unless you pass yes: true (never running or prompting). Pass yes: true when you actually want to run one; this chat's approval rules still apply."
    } else {
        "Public or previewed actions only preview unless you pass yes: true; show the preview to the person first."
    };
    format!(
        "OhMyGame tools for making games: generate images, video, 3D and audio with the person's configured models, and manage the project in the working folder.
Run project tools in a project folder; if one says the folder is not a project, call `init` first.
Use `browser_open`, `browser_look`, and `browser_act` for real websites, visual references, signed-in pages, or showing a page to the person (`show: true`): the Browser panel shares the same tab, so ask the person to sign in there when needed and resume after they confirm. Pass `screenshot: true` or `saveAs` directly (with `snapshot: \"none\"` when only visuals are needed). Use `play` for repeatable project QA and `search` for public web research.
A tool that takes longer than {} seconds returns a job id; call `job_wait` with `job_id` (or `job_ids` for several running together) until done, and never start the same generation again.
Tools marked as costing money spend the person's credits: make each call count.
{preview}",
        wait.as_secs()
    )
}

struct State {
    home: PathBuf,
    /// `omg mcp --all`: every command as a tool, also what only a person does.
    all: bool,
    /// Whether this MCP server runs for an agent inside an OhMyGame chat (`OMG_CHAT`).
    in_chat: bool,
    wait: Duration,
    /// The name the client gave in `initialize`, sent with each call so Settings › MCP Server can list it.
    client: Mutex<Option<String>>,
    catalog: Mutex<Option<Catalog>>,
    /// The tool names last sent in `tools/list`, so `job_wait` can tell if a slow plugin install changed them.
    last_tools: Mutex<Option<Vec<String>>>,
    out: Mutex<std::io::Stdout>,
}

pub fn serve(home: &Path, all: bool) -> i32 {
    let wait = crate::env_wait(WAIT);
    let in_chat = crate::client::chat_id().is_some();
    let state = Arc::new(State { home: home.to_owned(), all, in_chat, wait, client: Mutex::new(None), catalog: Mutex::new(None), last_tools: Mutex::new(None), out: Mutex::new(std::io::stdout()) });
    let stdin = std::io::stdin();
    let mut workers = Vec::new();
    for line in stdin.lock().lines() {
        let Ok(line) = line else { break };
        if line.trim().is_empty() {
            continue;
        }
        let message: Value = match serde_json::from_str(&line) {
            Ok(message) => message,
            Err(cause) => {
                send(&state, &json!({ "jsonrpc": "2.0", "id": null, "error": { "code": -32700, "message": format!("Parse error: {cause}") } }));
                continue;
            }
        };
        // Tool calls can take 45 s; answer everything else meanwhile.
        if message["method"] == "tools/call" {
            let state = Arc::clone(&state);
            workers.push(std::thread::spawn(move || handle(&state, &message)));
        } else {
            handle(&state, &message);
        }
        workers.retain(|worker| !worker.is_finished());
    }
    for worker in workers {
        let _ = worker.join();
    }
    0
}

fn send(state: &State, message: &Value) {
    let mut out = state.out.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    let _ = writeln!(out, "{message}");
    let _ = out.flush();
}

fn handle(state: &State, message: &Value) {
    let Some(id) = message.get("id").cloned() else { return }; // A notification.
    let params = &message["params"];
    let mut tools_changed = false;
    let result = match message["method"].as_str().unwrap_or("") {
        "initialize" => Ok({
            let name = params["clientInfo"]["name"].as_str().map(str::trim).filter(|name| !name.is_empty()).unwrap_or("MCP client");
            *state.client.lock().unwrap_or_else(|poisoned| poisoned.into_inner()) = Some(name.chars().take(80).collect());
            json!({
            "protocolVersion": params["protocolVersion"].as_str().unwrap_or(PROTOCOL),
            "capabilities": { "tools": { "listChanged": true } },
            "serverInfo": { "name": "ohmygame", "version": env!("CARGO_PKG_VERSION") },
            "instructions": instructions(state.wait, state.in_chat),
            })
        }),
        "ping" => Ok(json!({})),
        "tools/list" => tools(state).map(|tools| json!({ "tools": tools })),
        "tools/call" => {
            let name = params["name"].as_str().unwrap_or("");
            let (value, succeeded) = call(state, name, params.get("arguments").cloned().unwrap_or(json!({})));
            if succeeded && matches!(name, "plugin_add" | "plugin_remove" | "plugin_update" | "plugin_dev" | "plugin_enable") {
                *state.catalog.lock().unwrap_or_else(|poisoned| poisoned.into_inner()) = None;
                tools_changed = true;
            } else if succeeded && name == "job_wait" {
                if let Ok(fresh) = catalog(state, true) {
                    let now = tool_names(&fresh, state.all);
                    let mut last = state.last_tools.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
                    if last.as_ref().is_some_and(|prev| prev != &now) {
                        *last = Some(now);
                        tools_changed = true;
                    }
                }
            }
            Ok(value)
        }
        "resources/list" => Ok(json!({ "resources": [] })),
        "prompts/list" => Ok(json!({ "prompts": [] })),
        method => Err((-32601, format!("Method not found: {method}"))),
    };
    if tools_changed {
        send(state, &json!({ "jsonrpc": "2.0", "method": "notifications/tools/list_changed" }));
    }
    send(
        state,
        &match result {
            Ok(result) => json!({ "jsonrpc": "2.0", "id": id, "result": result }),
            Err((code, message)) => json!({ "jsonrpc": "2.0", "id": id, "error": { "code": code, "message": message } }),
        },
    );
}

/// `gen image` is the tool `gen_image`.
fn tool_name(entry: &Entry) -> String {
    entry.command.join("_").replace('-', "_")
}

fn tool_names(catalog: &Catalog, all: bool) -> Vec<String> {
    catalog.commands().into_iter().filter(|entry| all || entry.for_agents()).map(tool_name).collect()
}

fn catalog(state: &State, refresh: bool) -> Result<Catalog, String> {
    if !refresh {
        if let Some(cached) = state.catalog.lock().unwrap_or_else(|poisoned| poisoned.into_inner()).clone() {
            return Ok(cached);
        }
    }
    // Fetch outside the mutex so slow engine startup/settle never blocks concurrent MCP requests or `ping`.
    let fresh = crate::catalog_for(true, &state.home, |_| false).map_err(|error| error.message)?;
    *state.catalog.lock().unwrap_or_else(|poisoned| poisoned.into_inner()) = Some(fresh.clone());
    Ok(fresh)
}

fn tools(state: &State) -> Result<Vec<Value>, (i64, String)> {
    let catalog = catalog(state, true).map_err(|message| (-32603, message))?;
    *state.last_tools.lock().unwrap_or_else(|poisoned| poisoned.into_inner()) = Some(tool_names(&catalog, state.all));
    let mut tools: Vec<Value> = catalog
        .commands()
        .into_iter()
        .filter(|entry| state.all || entry.for_agents())
        .map(|entry| {
            let mut schema = entry.input.clone();
            if entry.previews() {
                if let Some(properties) = schema.get_mut("properties").and_then(Value::as_object_mut) {
                    let yes_description = if state.in_chat {
                        "Request execution (this chat's approval rules still apply); omit or pass false to preview only"
                    } else {
                        "Do it; omit or pass false to preview only"
                    };
                    properties.insert("yes".into(), json!({ "type": "boolean", "description": yes_description }));
                }
            }
            let mut description = entry.description.clone().unwrap_or_else(|| entry.summary.clone());
            if entry.risk != "read" {
                let note = risk_note(&entry.risk);
                if entry.preview && entry.risk != "public" {
                    description.push_str(&format!(" [{note}; previews unless yes: true]"));
                } else {
                    description.push_str(&format!(" [{note}]"));
                }
            }
            let mut tool = json!({ "name": tool_name(entry), "description": description, "inputSchema": schema });
            if entry.risk == "read" {
                tool["annotations"] = json!({ "readOnlyHint": true });
            }
            tool
        })
        .collect();
    let job = |name: &str, description: &str| {
        json!({ "name": name, "description": description, "inputSchema": { "type": "object", "properties": { "job_id": { "type": "string", "description": "The job id a tool returned" } }, "required": ["job_id"], "additionalProperties": false } })
    };
    tools.push(json!({
        "name": "job_wait",
        "description": format!("Wait up to {} seconds for one or more jobs to finish and return their results; pass job_id for one job or job_ids for several parallel jobs in one call.", state.wait.as_secs()),
        "inputSchema": {
            "type": "object",
            "properties": {
                "job_id": { "type": "string", "minLength": 1, "description": "One job id a tool returned (mutually exclusive with job_ids)" },
                "job_ids": { "type": "array", "items": { "type": "string", "minLength": 1 }, "minItems": 1, "maxItems": 32, "description": "Several job ids to wait on together, sharing one wait (mutually exclusive with job_id)" }
            },
            "additionalProperties": false
        }
    }));
    tools.push(job("job_get", "Report a job's status, with its result once finished, without waiting."));
    tools.push(job("job_cancel", "Cancel a running job. A provider may still charge for work it already started."));
    Ok(tools)
}

fn parse_job_ids(action: &str, arguments: &Value) -> Result<(Vec<String>, bool), String> {
    if action == "wait" {
        let has_single = arguments.get("job_id").is_some();
        let has_many = arguments.get("job_ids").is_some();
        if has_single && has_many {
            return Err("pass either job_id or job_ids, not both".to_owned());
        }
        if let Some(single) = arguments.get("job_id") {
            let Some(id) = single.as_str().map(str::trim).filter(|id| !id.is_empty()) else {
                return Err("job_id must be a non-empty string".to_owned());
            };
            return Ok((vec![id.to_owned()], false));
        }
        if let Some(many) = arguments.get("job_ids") {
            let Some(list) = many.as_array() else {
                return Err("job_ids must be an array of job id strings".to_owned());
            };
            if list.is_empty() || list.len() > 32 {
                return Err("job_ids must contain 1 to 32 job ids".to_owned());
            }
            let mut ids = Vec::with_capacity(list.len());
            for item in list {
                let Some(id) = item.as_str().map(str::trim).filter(|id| !id.is_empty()) else {
                    return Err("every entry in job_ids must be a non-empty string".to_owned());
                };
                if !ids.iter().any(|existing| existing == id) {
                    ids.push(id.to_owned());
                }
            }
            return Ok((ids, true));
        }
        return Err("job_id or job_ids is required".to_owned());
    }
    let Some(id) = arguments["job_id"].as_str().map(str::trim).filter(|id| !id.is_empty()) else {
        return Err("job_id is required".to_owned());
    };
    Ok((vec![id.to_owned()], false))
}

fn call(state: &State, name: &str, mut arguments: Value) -> (Value, bool) {
    let named = || state.client.lock().unwrap_or_else(|poisoned| poisoned.into_inner()).clone();
    let connect = |start: bool| engine::connect(&state.home, start).map(|endpoint| Client::new(endpoint, state.wait).for_mcp_client(named())).map_err(|error| error.message);
    if let Some(action) = name.strip_prefix("job_") {
        if !matches!(action, "wait" | "get" | "cancel") {
            return (failure(&format!("Unknown tool {name}"), None), false);
        }
        let (ids, batch) = match parse_job_ids(action, &arguments) {
            Ok(parsed) => parsed,
            Err(message) => return (failure(&message, None), false),
        };
        let client = match connect(false) {
            Ok(client) => client,
            Err(message) => return (failure(&format!("{message} Jobs end when the engine stops."), None), false),
        };
        if !batch {
            let id = &ids[0];
            let reply = match action {
                "wait" => client.job(id, state.wait),
                "get" => client.job(id, Duration::ZERO),
                "cancel" => client.cancel(id),
                _ => unreachable!(),
            };
            let succeeded = matches!(&reply, Reply::Answer(_, body) if body.get("result").is_some());
            return (answer(reply, "read", state), succeeded);
        }
        // Several jobs share one wait deadline, matching `omg job wait <id> <id>...`.
        let deadline = Instant::now() + state.wait;
        let mut sections = Vec::with_capacity(ids.len());
        let mut structured = Vec::with_capacity(ids.len());
        let mut images = Vec::new();
        let mut retry_ids = Vec::new();
        let mut any_unconfirmed = false;
        let mut any_succeeded = false;
        let mut all_failed = true;
        for id in &ids {
            let reply = client.job(id, deadline.saturating_duration_since(Instant::now()));
            match reply {
                Reply::Answer(_, body) if body.get("job").is_some() => {
                    all_failed = false;
                    retry_ids.push(id.clone());
                    let progress = body["job"]["progress"]["message"].as_str().map(|message| format!(" ({message})")).unwrap_or_default();
                    let text = format!("Still running{progress}.");
                    sections.push(format!("{id}: {text}"));
                    structured.push(json!({ "id": id, "status": "running", "text": text }));
                }
                Reply::NotSent(_) | Reply::Lost(_) => {
                    any_unconfirmed = true;
                    retry_ids.push(id.clone());
                    let item = answer(reply, "read", state);
                    let text = item["content"][0]["text"].as_str().unwrap_or("").to_owned();
                    sections.push(format!("{id}: error: {text}"));
                    structured.push(json!({ "id": id, "status": "unknown", "error": text }));
                }
                reply => {
                    let item = answer(reply, "read", state);
                    let is_error = item["isError"].as_bool().unwrap_or(false);
                    let text = item["content"][0]["text"].as_str().unwrap_or("").to_owned();
                    if is_error {
                        sections.push(format!("{id}: error: {text}"));
                        structured.push(json!({ "id": id, "status": "error", "error": text }));
                    } else {
                        any_succeeded = true;
                        all_failed = false;
                        sections.push(format!("{id}: {text}"));
                        if let Some(parts) = item["content"].as_array() {
                            for part in parts.iter().skip(1) {
                                if part["type"] == "image" && images.len() < MAX_BATCH_INLINE_IMAGES {
                                    images.push(part.clone());
                                }
                            }
                        }
                        let mut entry = json!({ "id": id, "status": "done", "text": text });
                        if let Some(data) = item.get("structuredContent") {
                            entry["data"] = data.clone();
                        }
                        structured.push(entry);
                    }
                }
            }
        }
        if !retry_ids.is_empty() {
            let label = if any_unconfirmed { "Check again" } else { "Still running" };
            sections.push(format!("{label}: call job_wait with {{\"job_ids\":{}}}.", json!(retry_ids)));
        }
        let mut content = vec![json!({ "type": "text", "text": sections.join("\n\n") })];
        content.extend(images);
        let mut value = json!({
            "content": content,
            "structuredContent": { "jobs": structured },
        });
        if all_failed {
            value["isError"] = json!(true);
        }
        return (value, any_succeeded);
    }
    let find = |catalog: &Catalog| catalog.commands().into_iter().find(|entry| tool_name(entry) == name && (state.all || entry.for_agents())).cloned();
    let entry = match catalog(state, false).ok().and_then(|catalog| find(&catalog)).or_else(|| catalog(state, true).ok().and_then(|catalog| find(&catalog))) {
        Some(entry) => entry,
        None => return (failure(&format!("Unknown tool {name}"), None), false),
    };
    let yes = entry.previews() && arguments.get("yes").and_then(Value::as_bool).unwrap_or(false);
    if let Some(object) = arguments.as_object_mut() {
        if entry.previews() {
            object.remove("yes");
        }
    }
    let mut client = match connect(true) {
        Ok(client) => client,
        Err(message) => return (failure(&message, None), false),
    };
    let mut reply = client.call(&entry.name, &arguments, yes, state.wait);
    let retry = match &reply {
        Reply::Answer(401, body) => body["error"]["code"] == "unauthorized",
        Reply::NotSent(_) => true,
        Reply::TooLarge(_) => false,
        Reply::Lost(_) => entry.risk == "read",
        Reply::Answer(..) => false,
    };
    if retry {
        match engine::reconnect(&state.home, true) {
            Ok(endpoint) => client.set_endpoint(endpoint),
            Err(error) => return (failure(&error.message, None), false),
        }
        reply = client.call(&entry.name, &arguments, yes, state.wait);
    }
    let succeeded = matches!(&reply, Reply::Answer(_, body) if body.get("result").is_some());
    (answer(reply, &entry.risk, state), succeeded)
}

fn encode_base64(bytes: &[u8]) -> String {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(bytes.len().div_ceil(3) * 4);
    for chunk in bytes.chunks(3) {
        let b0 = chunk[0] as u32;
        let b1 = *chunk.get(1).unwrap_or(&0) as u32;
        let b2 = *chunk.get(2).unwrap_or(&0) as u32;
        let triple = (b0 << 16) | (b1 << 8) | b2;
        out.push(TABLE[((triple >> 18) & 0x3f) as usize] as char);
        out.push(TABLE[((triple >> 12) & 0x3f) as usize] as char);
        out.push(if chunk.len() > 1 { TABLE[((triple >> 6) & 0x3f) as usize] as char } else { '=' });
        out.push(if chunk.len() > 2 { TABLE[(triple & 0x3f) as usize] as char } else { '=' });
    }
    out
}

/// Reads an engine-produced capture preview image (verified against `result.files`) as a bounded MCP `image` block.
fn inline_capture_image(result: &Value) -> Option<Value> {
    let file = result["data"]["capture"]["previewFile"].as_str()?;
    let listed = result["files"].as_array()?.iter().filter_map(Value::as_str).any(|item| item == file);
    if !listed {
        return None;
    }
    let meta = std::fs::metadata(file).ok()?;
    if !meta.is_file() || meta.len() == 0 || meta.len() > MAX_INLINE_IMAGE_BYTES {
        return None;
    }
    let bytes = std::fs::read(file).ok()?;
    let mime = if bytes.starts_with(&[0xff, 0xd8, 0xff]) {
        "image/jpeg"
    } else if bytes.starts_with(&[0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]) {
        "image/png"
    } else {
        return None;
    };
    Some(json!({ "type": "image", "mimeType": mime, "data": encode_base64(&bytes) }))
}

fn answer(reply: Reply, risk: &str, state: &State) -> Value {
    match reply {
        Reply::Answer(_, body) => {
            if let Some(result) = body.get("result") {
                let text = result["text"].as_str().unwrap_or("");
                let mut lines: Vec<String> = if text.is_empty() { Vec::new() } else { vec![text.to_owned()] };
                // A file or link the text already gives isn't said twice.
                for key in ["files", "links"] {
                    lines.extend(result[key].as_array().into_iter().flatten().filter_map(Value::as_str).filter(|item| !text.contains(item) && !text.contains(&display_path(item))).map(str::to_owned));
                }
                let mut content = vec![json!({ "type": "text", "text": lines.join("\n") })];
                if let Some(image) = inline_capture_image(result) {
                    content.push(image);
                }
                let mut value = json!({ "content": content });
                if result["data"].is_object() {
                    value["structuredContent"] = result["data"].clone();
                }
                value
            } else if let Some(job) = body.get("job") {
                let id = job["id"].as_str().unwrap_or("?");
                let progress = job["progress"]["message"].as_str().map(|message| format!(" ({message})")).unwrap_or_default();
                json!({ "content": [{ "type": "text", "text": format!("Still running as job {id}{progress}. Call job_wait with {{\"job_id\":\"{id}\"}} for the result; do not start it again.") }] })
            } else if let Some(confirm) = body.get("confirm") {
                let text = confirm["text"].as_str().unwrap_or("This needs confirmation.");
                let next = if state.in_chat {
                    "Call again with yes: true when ready to execute (this chat's approval rules still apply)."
                } else {
                    "Show this to the person; call again with yes: true to do it."
                };
                let mut value = json!({ "content": [{ "type": "text", "text": format!("Preview only, nothing was done: {text}\n{next}") }] });
                if confirm["data"].is_object() {
                    value["structuredContent"] = confirm["data"].clone();
                }
                value
            } else {
                let error = &body["error"];
                let issues = error["issues"].as_array().filter(|list| !list.is_empty());
                let message = if let Some(issues) = issues {
                    let raw = crate::output::error_message(error);
                    let mut out = if issues.iter().all(|issue| {
                        let part = format!("{} {}", issue["path"].as_str().unwrap_or("/"), issue["message"].as_str().unwrap_or(""));
                        raw.contains(&part)
                    }) {
                        raw
                    } else {
                        let mut combined = raw;
                        for issue in issues {
                            combined.push_str(&format!("\n  {} {}", issue["path"].as_str().unwrap_or("/"), issue["message"].as_str().unwrap_or("")));
                        }
                        combined
                    };
                    if out.is_empty() {
                        out = "Invalid input".to_owned();
                    }
                    out
                } else {
                    crate::output::error_message(error)
                };
                failure(&message, error["next"].as_str().map(|next| next_step(next, state)))
            }
        }
        Reply::NotSent(message) => failure(&format!("Could not reach the engine: {message}"), None),
        Reply::TooLarge(message) if risk == "read" => failure(&format!("The engine's answer was too large ({message})."), None),
        Reply::TooLarge(message) => failure(
            &format!("The engine's answer was too large ({message}). It may have run; check with the jobs tool before calling it again."),
            None,
        ),
        Reply::Lost(message) if risk == "read" => failure(&format!("Lost the engine's answer: {message}"), None),
        Reply::Lost(message) => failure(
            &format!("Lost the engine's answer ({message}). It may have run; check with the jobs tool before calling it again."),
            None,
        ),
    }
}

/// An error's `next` is a command; in MCP, name the tool instead when there is one, or ask the person to run it.
fn next_step(next: &str, state: &State) -> String {
    let Some(command) = next.strip_prefix("omg ") else { return next.to_owned() };
    if command.ends_with("--help") {
        return "check the tool's input schema".to_owned();
    }
    let words: Vec<&str> = command.split_whitespace().take_while(|word| !word.starts_with('-') && !word.starts_with('<')).collect();
    let catalog = state.catalog.lock().unwrap_or_else(|poisoned| poisoned.into_inner()).clone();
    match catalog.and_then(|catalog| catalog.entries.into_iter().find(|entry| entry.command.iter().map(String::as_str).eq(words.iter().copied()))) {
        Some(entry) if state.all || entry.for_agents() => format!("call the {} tool", tool_name(&entry)),
        Some(_) => format!("ask the person to run `{next}`"),
        None => format!("run `{next}` in a terminal"),
    }
}

fn failure(message: &str, next: Option<String>) -> Value {
    let text = match next {
        Some(next) => format!("{message}\nNext: {next}"),
        None => message.to_owned(),
    };
    json!({ "content": [{ "type": "text", "text": text }], "isError": true })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_single_and_batch_job_ids() {
        assert_eq!(parse_job_ids("wait", &json!({ "job_id": "j-1" })).unwrap(), (vec!["j-1".to_owned()], false));
        assert_eq!(parse_job_ids("wait", &json!({ "job_ids": ["j-1"] })).unwrap(), (vec!["j-1".to_owned()], true));
        assert_eq!(parse_job_ids("wait", &json!({ "job_ids": ["j-1", "j-2", "j-1"] })).unwrap(), (vec!["j-1".to_owned(), "j-2".to_owned()], true));
        assert!(parse_job_ids("wait", &json!({ "job_id": "j-1", "job_ids": ["j-2"] })).is_err());
        assert!(parse_job_ids("wait", &json!({})).is_err());
        assert!(parse_job_ids("wait", &json!({ "job_ids": [] })).is_err());
        assert!(parse_job_ids("wait", &json!({ "job_ids": [""] })).is_err());
        assert_eq!(parse_job_ids("get", &json!({ "job_id": "j-9" })).unwrap(), (vec!["j-9".to_owned()], false));
        assert!(parse_job_ids("get", &json!({ "job_ids": ["j-9"] })).is_err());
    }

    #[test]
    fn confirm_answer_keeps_structured_content_and_chat_hint() {
        let state = |in_chat: bool| State {
            home: PathBuf::from("/tmp"),
            all: false,
            in_chat,
            wait: WAIT,
            client: Mutex::new(None),
            catalog: Mutex::new(None),
            last_tools: Mutex::new(None),
            out: Mutex::new(std::io::stdout()),
        };
        let reply = || Reply::Answer(428, json!({ "ok": false, "confirm": { "text": "Shares game.", "data": { "files": [{ "path": "index.html", "bytes": 12 }] } } }));

        let outside = answer(reply(), "public", &state(false));
        assert!(outside["content"][0]["text"].as_str().unwrap().contains("Show this to the person; call again with yes: true to do it."));
        assert_eq!(outside["structuredContent"], json!({ "files": [{ "path": "index.html", "bytes": 12 }] }));

        let inside = answer(reply(), "public", &state(true));
        assert!(inside["content"][0]["text"].as_str().unwrap().contains("Call again with yes: true when ready to execute"));
        assert_eq!(inside["structuredContent"], json!({ "files": [{ "path": "index.html", "bytes": 12 }] }));
    }

    #[test]
    fn validation_error_issues_are_not_duplicated_and_too_large_returns_clean_error() {
        let state = State {
            home: PathBuf::from("/tmp"),
            all: false,
            in_chat: true,
            wait: WAIT,
            client: Mutex::new(None),
            catalog: Mutex::new(None),
            last_tools: Mutex::new(None),
            out: Mutex::new(std::io::stdout()),
        };
        let reply = Reply::Answer(
            400,
            json!({
                "ok": false,
                "error": {
                    "code": "invalid_input",
                    "message": "Invalid input for play: /step must not have more than 100 items",
                    "issues": [{ "path": "/step", "message": "must not have more than 100 items" }],
                    "next": "omg play --help"
                }
            }),
        );
        let out = answer(reply, "write", &state);
        let text = out["content"][0]["text"].as_str().unwrap();
        assert_eq!(text.matches("/step must not have more than 100 items").count(), 1, "got: {text}");
        assert!(text.contains("Next: check the tool's input schema"));

        let oversized = answer(Reply::TooLarge("engine response exceeded 64 MiB".to_owned()), "read", &state);
        assert_eq!(oversized["isError"], true);
        assert!(oversized["content"][0]["text"].as_str().unwrap().contains("too large"));

        let oversized_paid = answer(Reply::TooLarge("response exceeded 64 MiB limit".into()), "paid", &state);
        assert_eq!(oversized_paid["isError"], true);
        assert!(oversized_paid["content"][0]["text"].as_str().unwrap().contains("check with the jobs tool before calling it again"));
    }

    #[test]
    fn inline_capture_image_encodes_verified_jpeg_and_rejects_unlisted_files() {
        assert_eq!(encode_base64(b"hi!"), "aGkh");
        assert_eq!(encode_base64(b"ok"), "b2s=");
        let dir = std::env::temp_dir().join(format!("omg-mcp-img-{}", std::process::id()));
        let _ = std::fs::create_dir_all(&dir);
        let jpg = dir.join("shot.jpg");
        let bytes = vec![0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0xff, 0xd9];
        std::fs::write(&jpg, &bytes).unwrap();
        let path_str = jpg.to_string_lossy().to_string();
        let valid = json!({
            "text": "Captured",
            "files": [&path_str],
            "data": { "capture": { "previewFile": &path_str } }
        });
        let block = inline_capture_image(&valid).expect("expected inline image");
        assert_eq!(block["type"], "image");
        assert_eq!(block["mimeType"], "image/jpeg");
        assert_eq!(block["data"], encode_base64(&bytes));

        let unlisted = json!({
            "text": "Captured",
            "files": [],
            "data": { "capture": { "previewFile": &path_str } }
        });
        assert!(inline_capture_image(&unlisted).is_none());
        let _ = std::fs::remove_dir_all(&dir);
    }
}

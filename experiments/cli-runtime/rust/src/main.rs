// Rust client: version, help (catalog.json), status (ureq).
use serde::Deserialize;
use std::{env, fs, path::PathBuf};

#[derive(Deserialize)]
struct Entry { command: Vec<String>, summary: String }
#[derive(Deserialize)]
struct Catalog { entries: Vec<Entry> }
#[derive(Deserialize)]
struct Endpoint { url: String, token: String }
#[derive(Deserialize)]
struct Status { result: StatusResult }
#[derive(Deserialize)]
struct StatusResult { text: String }

fn main() {
    let home = PathBuf::from(env::var("OMG_HOME").unwrap_or_default());
    match env::args().nth(1).as_deref() {
        Some("version") => println!("omg 0.0.0"),
        Some("help") => {
            let catalog: Catalog = serde_json::from_str(&fs::read_to_string(home.join("catalog.json")).unwrap()).unwrap();
            let mut lines: Vec<String> = catalog.entries.iter().map(|e| format!("  {:<24} {}", e.command.join(" "), e.summary)).collect();
            lines.sort();
            println!("Usage: omg <command>\n\n{}", lines.join("\n"));
        }
        Some("status") => {
            let endpoint: Endpoint = serde_json::from_str(&fs::read_to_string(home.join("endpoint.json")).unwrap()).unwrap();
            let body: Status = ureq::post(&format!("{}/v1/call/status", endpoint.url))
                .set("Authorization", &format!("Bearer {}", endpoint.token))
                .set("Content-Type", "application/json")
                .send_string("{}").unwrap().into_json().unwrap();
            println!("{}", body.result.text);
        }
        _ => std::process::exit(2),
    }
}

//! Turns command-line arguments into an entry's JSON input, using its schema.
//! Scalars and arrays of scalars are flags; objects come from `--input`,
//! `--input <file>` or `--input -` (stdin).

use crate::output::CliError;
use crate::protocol::Entry;
use serde_json::{Map, Number, Value};

#[derive(Clone, Debug, PartialEq)]
pub enum Kind {
    String,
    Integer,
    Number,
    Boolean,
    Enum(Vec<Value>),
    Array(Box<Kind>),
    /// Objects and anything else: only through `--input`.
    Complex,
}

pub fn scalar_text(value: &Value) -> Option<String> {
    match value {
        Value::String(text) => Some(text.clone()),
        Value::Number(number) => Some(number.to_string()),
        Value::Bool(flag) => Some(flag.to_string()),
        _ => None,
    }
}

impl Kind {
    pub fn of(schema: &Value) -> Kind {
        if let Some(options) = schema.get("anyOf").and_then(Value::as_array) {
            let values: Option<Vec<Value>> = options
                .iter()
                .map(|option| option.get("const").filter(|value| scalar_text(value).is_some()).cloned())
                .collect();
            return values.filter(|list| !list.is_empty()).map(Kind::Enum).unwrap_or(Kind::Complex);
        }
        if let Some(values) = schema.get("enum").and_then(Value::as_array) {
            let parsed: Option<Vec<Value>> = values.iter().map(|value| scalar_text(value).map(|_| value.clone())).collect();
            if let Some(list) = parsed.filter(|list| !list.is_empty()) {
                return Kind::Enum(list);
            }
        }
        match schema.get("type").and_then(Value::as_str) {
            Some("string") => Kind::String,
            Some("integer") => Kind::Integer,
            Some("number") => Kind::Number,
            Some("boolean") => Kind::Boolean,
            Some("array") => match Kind::of(schema.get("items").unwrap_or(&Value::Null)) {
                Kind::Array(_) | Kind::Complex => Kind::Complex,
                item => Kind::Array(Box::new(item)),
            },
            _ => Kind::Complex,
        }
    }

    /// How the value is written in help, e.g. `<integer>`.
    pub fn placeholder(&self) -> String {
        match self {
            Kind::String => "<text>".into(),
            Kind::Integer => "<integer>".into(),
            Kind::Number => "<number>".into(),
            Kind::Boolean => String::new(),
            Kind::Enum(values) => format!("<{}>", values.iter().filter_map(scalar_text).collect::<Vec<_>>().join("|")),
            Kind::Array(item) => format!("{}...", item.placeholder()),
            Kind::Complex => "<json>".into(),
        }
    }
}

/// `aspectRatio` → `aspect-ratio`.
pub fn flag_name(property: &str) -> String {
    let mut name = String::new();
    for (index, character) in property.chars().enumerate() {
        if character.is_ascii_uppercase() {
            if index > 0 {
                name.push('-');
            }
            name.push(character.to_ascii_lowercase());
        } else if character == '_' {
            name.push('-');
        } else {
            name.push(character);
        }
    }
    name
}

/// A JSON pointer from the engine (`/times`) as the flag a person typed.
pub fn flag_for_path(path: &str) -> String {
    match path.trim_start_matches('/').split('/').next() {
        Some(first) if !first.is_empty() => format!("--{}", flag_name(first)),
        _ => "input".into(),
    }
}

/// Properties a caller must give: required and without a default.
pub fn must_give(entry: &Entry) -> Vec<String> {
    let properties = entry.properties();
    entry
        .required()
        .into_iter()
        .filter(|name| properties.get(name).map(|schema| schema.get("default").is_none()).unwrap_or(true))
        .collect()
}

fn convert(kind: &Kind, flag: &str, raw: &str) -> Result<Value, CliError> {
    let invalid = |what: &str| CliError::usage(format!("--{flag} expects {what}, got {raw:?}"));
    match kind {
        Kind::String => Ok(Value::String(raw.to_owned())),
        Kind::Integer => raw.parse::<i64>().map(Value::from).map_err(|_| invalid("a whole number")),
        Kind::Number => raw
            .parse::<f64>()
            .ok()
            .and_then(Number::from_f64)
            .map(Value::Number)
            .ok_or_else(|| invalid("a number")),
        Kind::Boolean => match raw {
            "true" | "yes" | "1" => Ok(Value::Bool(true)),
            "false" | "no" | "0" => Ok(Value::Bool(false)),
            _ => Err(invalid("true or false")),
        },
        Kind::Enum(values) => {
            if let Some(found) = values.iter().find(|value| scalar_text(value).as_deref() == Some(raw)) {
                Ok(found.clone())
            } else {
                let choices = values.iter().filter_map(scalar_text).collect::<Vec<_>>().join(", ");
                Err(CliError::usage(format!("--{flag} must be one of {choices}, got {raw:?}")))
            }
        }
        Kind::Array(item) => convert(item, flag, raw),
        Kind::Complex => serde_json::from_str(raw).map_err(|_| invalid("JSON")),
    }
}

/// Where JSON input comes from, so tests can stand in for stdin and files.
pub trait Source {
    fn read(&self, path: &str) -> Result<String, CliError>;
}

pub struct RealSource;

impl Source for RealSource {
    fn read(&self, path: &str) -> Result<String, CliError> {
        if path == "-" {
            let mut text = String::new();
            std::io::Read::read_to_string(&mut std::io::stdin(), &mut text).map_err(|cause| CliError::usage(format!("Could not read stdin: {cause}")))?;
            Ok(text)
        } else {
            std::fs::read_to_string(path).map_err(|cause| CliError::usage(format!("Could not read {path}: {cause}")))
        }
    }
}

fn merge_json(input: &mut Map<String, Value>, text: &str, origin: &str) -> Result<(), CliError> {
    // Windows PowerShell 5.1 saves UTF-8 with a byte-order mark and puts one before what it pipes to a program.
    match serde_json::from_str::<Value>(text.strip_prefix('\u{feff}').unwrap_or(text)) {
        Ok(Value::Object(object)) => {
            input.extend(object);
            Ok(())
        }
        _ => Err(CliError::usage(format!("{origin} must be a JSON object"))),
    }
}

/// Parses `args` (everything after the command path) into the entry's input.
pub fn parse(entry: &Entry, args: &[String], source: &dyn Source) -> Result<Value, CliError> {
    let properties = entry.properties();
    let kinds: Vec<(String, String, Kind)> = properties.iter().map(|(name, schema)| (name.clone(), flag_name(name), Kind::of(schema))).collect();
    let find = |flag: &str| kinds.iter().find(|(_, candidate, _)| candidate == flag);
    let mut input = Map::new();
    let mut positionals = Vec::new();
    let mut index = 0;
    let mut flags_done = false;

    while index < args.len() {
        let arg = &args[index];
        index += 1;
        if arg == "--" && !flags_done {
            flags_done = true;
            continue;
        }
        if flags_done || !arg.starts_with("--") {
            positionals.push(arg.clone());
            continue;
        }
        let (flag, inline) = match arg[2..].split_once('=') {
            Some((flag, value)) => (flag.to_owned(), Some(value.to_owned())),
            None => (arg[2..].to_owned(), None),
        };
        let mut take_value = |what: &str| -> Result<String, CliError> {
            if let Some(value) = &inline {
                return Ok(value.clone());
            }
            match args.get(index) {
                Some(value) if !(value.starts_with("--") && value.len() > 2) => {
                    index += 1;
                    Ok(value.clone())
                }
                _ => Err(CliError::usage(format!("--{flag} needs {what}"))),
            }
        };
        if flag == "input" {
            let given = take_value("a JSON object, a file, or - for stdin")?;
            if given.trim_start().starts_with('{') {
                merge_json(&mut input, &given, "--input")?;
            } else {
                let text = source.read(&given)?;
                merge_json(&mut input, &text, &format!("--input {given}"))?;
            }
            continue;
        }
        if let Some(negated) = flag.strip_prefix("no-") {
            if let Some((name, _, Kind::Boolean)) = find(negated) {
                if inline.is_some() {
                    return Err(CliError::usage(format!("--{flag} takes no value")));
                }
                input.insert(name.clone(), Value::Bool(false));
                continue;
            }
        }
        let Some((name, _, kind)) = find(&flag) else {
            return Err(unknown_flag(entry, &flag, &kinds));
        };
        match kind {
            Kind::Boolean => {
                let value = match &inline {
                    Some(raw) => convert(kind, &flag, raw)?,
                    None => Value::Bool(true),
                };
                input.insert(name.clone(), value);
            }
            Kind::Array(_) => {
                let value = convert(kind, &flag, &take_value("a value")?)?;
                match input.entry(name.clone()).or_insert_with(|| Value::Array(Vec::new())) {
                    Value::Array(items) => items.push(value),
                    other => *other = Value::Array(vec![value]),
                }
            }
            Kind::Complex => {
                let value = convert(kind, &flag, &take_value("JSON")?)?;
                input.insert(name.clone(), value);
            }
            _ => {
                let value = convert(kind, &flag, &take_value("a value")?)?;
                input.insert(name.clone(), value);
            }
        }
    }

    let usage = format!("omg {} --help", entry.path());
    let open: Vec<&String> = entry.positional.iter().filter(|name| !input.contains_key(*name)).collect();
    let mut slots = open.into_iter().peekable();
    // A list that is the last positional takes every value left: `omg canvas gen a b c`.
    let mut rest: Option<&String> = None;
    for value in positionals {
        if let Some(name) = rest {
            let item = convert(&Kind::of(&properties[name]), &flag_name(name), &value)?;
            if let Some(Value::Array(list)) = input.get_mut(name) {
                list.push(item);
            }
            continue;
        }
        let Some(name) = slots.next() else {
            return Err(CliError::usage(format!("Unexpected argument {value:?}")).next(usage));
        };
        let kind = Kind::of(&properties[name]);
        let converted = match &kind {
            Kind::Array(_) => {
                if slots.peek().is_none() {
                    rest = Some(name);
                }
                Value::Array(vec![convert(&kind, &flag_name(name), &value)?])
            }
            _ => convert(&kind, &flag_name(name), &value)?,
        };
        input.insert(name.clone(), converted);
    }

    let missing: Vec<String> = must_give(entry)
        .into_iter()
        .filter(|name| !input.contains_key(name))
        .map(|name| if entry.positional.contains(&name) { format!("<{}>", flag_name(&name)) } else { format!("--{}", flag_name(&name)) })
        .collect();
    if !missing.is_empty() {
        return Err(CliError::usage(format!("Missing {}", missing.join(", "))).next(usage));
    }
    Ok(Value::Object(input))
}

fn unknown_flag(entry: &Entry, flag: &str, kinds: &[(String, String, Kind)]) -> CliError {
    let candidates = kinds.iter().map(|(_, name, _)| name.as_str()).chain(["input"]);
    let error = CliError::usage(format!("Unknown flag --{flag} for omg {}", entry.path()));
    match closest(flag, candidates) {
        Some(suggestion) => error.next(format!("did you mean --{suggestion}?")),
        None => error.next(format!("omg {} --help", entry.path())),
    }
}

/// The candidate within a small edit distance, if any.
pub fn closest<'a>(word: &str, candidates: impl Iterator<Item = &'a str>) -> Option<&'a str> {
    candidates
        .map(|candidate| (distance(word, candidate), candidate))
        .filter(|(score, candidate)| *score <= 2.max(candidate.len() / 3))
        .min_by_key(|(score, _)| *score)
        .map(|(_, candidate)| candidate)
}

fn distance(a: &str, b: &str) -> usize {
    let b: Vec<char> = b.chars().collect();
    let mut row: Vec<usize> = (0..=b.len()).collect();
    for (i, ca) in a.chars().enumerate() {
        let mut previous = row[0];
        row[0] = i + 1;
        for (j, cb) in b.iter().enumerate() {
            let current = row[j + 1];
            row[j + 1] = (previous + usize::from(ca != *cb)).min(row[j] + 1).min(row[j + 1] + 1);
            previous = current;
        }
    }
    row[b.len()]
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    struct Fake;
    impl Source for Fake {
        fn read(&self, path: &str) -> Result<String, CliError> {
            // Stdin as Windows PowerShell pipes it, after a byte-order mark.
            Ok(if path == "-" { "\u{feff}{\"tags\":[\"from-stdin\"]}".into() } else { r#"{"options":{"prefix":"> "}}"#.into() })
        }
    }

    fn echo() -> Entry {
        serde_json::from_value(json!({
            "name": "test_echo", "command": ["test", "echo"], "summary": "", "risk": "read", "scope": "global",
            "positional": ["message"],
            "input": {
                "type": "object", "required": ["message", "times"],
                "properties": {
                    "message": { "type": "string" },
                    "times": { "type": "integer", "default": 1 },
                    "ratio": { "type": "number" },
                    "loud": { "type": "boolean" },
                    "tone": { "anyOf": [{ "type": "string", "const": "calm" }, { "type": "string", "const": "happy" }] },
                    "scale": { "type": "integer", "enum": [1, 4, 8], "default": 1 },
                    "tags": { "type": "array", "items": { "type": "string" } },
                    "options": { "type": "object", "properties": { "prefix": { "type": "string" } } },
                    "aspectRatio": { "type": "string" }
                }
            }
        }))
        .unwrap()
    }

    fn run(args: &[&str]) -> Result<Value, CliError> {
        parse(&echo(), &args.iter().map(|arg| arg.to_string()).collect::<Vec<_>>(), &Fake)
    }

    #[test]
    fn positional_flags_and_types() {
        let input = run(&["hi", "--times", "3", "--ratio=0.5", "--loud", "--tone", "calm", "--scale", "4", "--tags", "a", "--tags=b", "--aspect-ratio", "16:9"]).unwrap();
        assert_eq!(input, json!({ "times": 3, "ratio": 0.5, "loud": true, "tone": "calm", "scale": 4, "tags": ["a", "b"], "aspectRatio": "16:9", "message": "hi" }));
        assert_eq!(Kind::of(&json!({ "type": "integer", "enum": [1, 4, 8] })).placeholder(), "<1|4|8>");
    }

    #[test]
    fn negated_boolean_and_double_dash() {
        assert_eq!(run(&["--no-loud", "--", "--not-a-flag"]).unwrap(), json!({ "loud": false, "message": "--not-a-flag" }));
    }

    #[test]
    fn objects_come_from_json_and_input() {
        assert_eq!(run(&["x", "--input", r#"{"options":{"prefix":"!"}}"#]).unwrap()["options"], json!({ "prefix": "!" }));
        assert_eq!(run(&["x", "--input", "file.json"]).unwrap()["options"], json!({ "prefix": "> " }));
        assert_eq!(run(&["x", "--input", "-"]).unwrap()["tags"], json!(["from-stdin"]));
        assert_eq!(run(&["x", "--options", r#"{"prefix":"?"}"#]).unwrap()["options"], json!({ "prefix": "?" }));
    }

    #[test]
    fn errors_name_the_problem() {
        assert!(run(&[]).unwrap_err().message.contains("Missing <message>"));
        assert!(run(&["x", "--times", "two"]).unwrap_err().message.contains("whole number"));
        assert!(run(&["x", "--tone", "angry"]).unwrap_err().message.contains("calm, happy"));
        assert!(run(&["x", "--scale", "2"]).unwrap_err().message.contains("1, 4, 8"));
        assert!(run(&["x", "y"]).unwrap_err().message.contains("Unexpected argument"));
        let unknown = run(&["x", "--tims", "2"]).unwrap_err();
        assert_eq!(unknown.next.as_deref(), Some("did you mean --times?"));
    }

    #[test]
    fn a_last_list_takes_the_rest() {
        let entry: Entry = serde_json::from_value(json!({
            "name": "canvas_gen", "command": ["canvas", "gen"], "summary": "", "risk": "paid", "scope": "project",
            "positional": ["nodes"],
            "input": { "type": "object", "required": ["nodes"], "properties": { "nodes": { "type": "array", "items": { "type": "string" } } } }
        }))
        .unwrap();
        let input = parse(&entry, &["a", "b", "c"].iter().map(|arg| arg.to_string()).collect::<Vec<_>>(), &Fake).unwrap();
        assert_eq!(input, json!({ "nodes": ["a", "b", "c"] }));
    }

    #[test]
    fn flag_names() {
        assert_eq!(flag_name("aspectRatio"), "aspect-ratio");
        assert_eq!(flag_name("board_id"), "board-id");
        assert_eq!(flag_for_path("/aspectRatio/0"), "--aspect-ratio");
    }
}

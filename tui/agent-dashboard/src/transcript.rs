use crate::{
    json::{string, text},
    time,
};
use serde_json::Value;
use std::{collections::HashMap, path::Path};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Role {
    User,
    Assistant,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Step {
    pub name: String,
    pub detail: Option<String>,
    pub result: Option<String>,
    pub done: bool,
    pub failed: bool,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Message {
    pub role: Role,
    pub text: String,
    pub steps: Vec<Step>,
    pub at: Option<u64>,
    pub serial: u64,
}

impl Message {
    fn shown(&self) -> bool {
        self.role == Role::User || !self.text.trim().is_empty() || !self.steps.is_empty()
    }
}

#[derive(Clone, Default)]
pub struct Parser {
    messages: Vec<Message>,
    steps: HashMap<String, (usize, usize)>,
    last_id: Option<String>,
    pub first: Option<String>,
    pub ended: Option<bool>,
    next_serial: u64,
}

impl Parser {
    pub fn after(next_serial: u64) -> Self {
        Self {
            next_serial,
            ..Self::default()
        }
    }

    pub fn last_serial(&self) -> u64 {
        self.next_serial
    }

    pub fn feed(&mut self, line: &str) {
        if !line.starts_with('{') {
            return;
        }
        let Ok(entry) = serde_json::from_str::<Value>(line) else {
            return;
        };
        if entry["isSidechain"] == true || entry["isMeta"] == true {
            return;
        }
        let message = &entry["message"];
        let content = &message["content"];
        let blocks = content.as_array().map_or(&[][..], Vec::as_slice);
        let at = time::iso(text(&entry["timestamp"]));
        match text(&entry["type"]) {
            "assistant" => {
                let id = string(&message["id"]);
                if id.is_none()
                    || self.last_id.as_deref() != id
                    || self
                        .messages
                        .last()
                        .is_none_or(|m| m.role != Role::Assistant)
                {
                    self.push(Role::Assistant, String::new(), at);
                }
                self.last_id = id.map(str::to_owned);
                let index = self.messages.len() - 1;
                let current = &mut self.messages[index];
                for block in blocks {
                    match text(&block["type"]) {
                        "text" if string(&block["text"]).is_some() => {
                            if !current.text.is_empty() {
                                current.text.push_str("\n\n");
                            }
                            current.text.push_str(text(&block["text"]));
                        }
                        "tool_use" => {
                            let name = text(&block["name"]);
                            if let Some(id) = block["id"].as_str() {
                                self.steps
                                    .insert(id.to_owned(), (index, current.steps.len()));
                            }
                            current.steps.push(Step {
                                name: tool_name(name),
                                detail: tool_detail(name, &block["input"], text(&entry["cwd"])),
                                result: None,
                                done: false,
                                failed: false,
                            });
                        }
                        _ => {}
                    }
                }
                self.ended = Some(matches!(
                    text(&message["stop_reason"]),
                    "end_turn" | "stop_sequence" | "max_tokens"
                ));
            }
            "user" => {
                let mut results = blocks
                    .iter()
                    .filter(|block| block["type"] == "tool_result")
                    .peekable();
                if results.peek().is_some() {
                    for block in results {
                        if let Some(&(message, step)) = self.steps.get(text(&block["tool_use_id"]))
                        {
                            let step = &mut self.messages[message].steps[step];
                            let failed = block["is_error"] == true;
                            step.result = result_summary(&step.name, &block["content"], failed);
                            step.done = true;
                            step.failed |= failed;
                        }
                    }
                    self.ended = Some(false);
                } else if let Some(words) = user_text(content) {
                    if words.starts_with("[Request interrupted by user") {
                        self.ended = Some(true);
                        return;
                    }
                    if self.first.is_none() {
                        self.first = Some(words.clone());
                    }
                    self.push(Role::User, words, at);
                    self.last_id = None;
                    self.ended = Some(false);
                }
            }
            _ => {}
        }
    }

    fn push(&mut self, role: Role, text: String, at: Option<u64>) {
        self.next_serial += 1;
        self.messages.push(Message {
            role,
            text,
            at,
            steps: Vec::new(),
            serial: self.next_serial,
        });
    }

    pub fn shown(&self) -> impl DoubleEndedIterator<Item = &Message> {
        self.messages.iter().filter(|message| message.shown())
    }

    pub fn retain_recent(&mut self, limit: usize) {
        let keep = self
            .messages
            .iter()
            .enumerate()
            .rev()
            .filter(|(_, m)| m.shown())
            .nth(limit - 1);
        let start = keep.map_or(0, |(index, _)| index);
        if start > 0 {
            self.messages.drain(..start);
            self.steps.retain(|_, (index, _)| {
                if *index < start {
                    return false;
                }
                *index -= start;
                true
            });
        }
    }
}

fn snippet(value: &str) -> Option<String> {
    let line = value.lines().map(str::trim).find(|line| !line.is_empty())?;
    let mut chars = line.chars();
    let mut short: String = chars.by_ref().take(100).collect();
    if chars.next().is_some() {
        short.pop();
        short.push('…');
    }
    Some(short)
}

fn tool_name(name: &str) -> String {
    match name
        .strip_prefix("mcp__")
        .and_then(|part| part.split_once("__"))
    {
        Some((server, tool)) if !server.is_empty() && !tool.is_empty() => {
            format!("{server}:{tool}")
        }
        _ => name.to_owned(),
    }
}

fn tool_detail(name: &str, input: &Value, cwd: &str) -> Option<String> {
    let pick = |keys: &[&str]| keys.iter().find_map(|key| string(&input[*key]));
    let detail = match name {
        "Bash" => pick(&["command"]),
        "Read" | "Write" | "Edit" | "MultiEdit" | "NotebookEdit" => {
            let path = pick(&["file_path", "notebook_path", "path"])?;
            let relative = Path::new(path)
                .strip_prefix(cwd)
                .ok()
                .and_then(Path::to_str);
            relative
                .filter(|inside| {
                    !cwd.is_empty()
                        && Path::new(path).is_absolute()
                        && !inside.is_empty()
                        && !inside.starts_with("..")
                })
                .or(Some(path))
        }
        "Grep" | "Glob" => pick(&["pattern"]),
        "WebFetch" => pick(&["url"]),
        "WebSearch" | "ToolSearch" => pick(&["query"]),
        "Agent" | "Task" => pick(&["description", "subagent_type"]),
        "Skill" => pick(&["skill"]),
        _ => input.as_object()?.values().find_map(string),
    };
    snippet(detail?)
}

fn content_text(content: &Value, omit_empty: bool) -> String {
    if let Some(value) = content.as_str() {
        return value.to_owned();
    }
    content
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|part| match text(&part["type"]) {
            "text" => Some(text(&part["text"])),
            "image" => Some("［画像］"),
            _ => None,
        })
        .filter(|part| !omit_empty || !part.is_empty())
        .collect::<Vec<_>>()
        .join("\n")
}

fn result_summary(name: &str, content: &Value, failed: bool) -> Option<String> {
    let output = content_text(content, false);
    if failed {
        return Some(snippet(&output).unwrap_or_else(|| "エラー".into()));
    }
    let count = output
        .lines()
        .filter(|line| !line.trim().is_empty())
        .count();
    let first = snippet(&output)?;
    match name {
        "Read" => Some(format!("{count} 行")),
        "Write" | "Edit" | "MultiEdit" | "NotebookEdit" | "TodoWrite" => None,
        _ if count > 1 => Some(format!("{first}（ほか {} 行）", count - 1)),
        _ => Some(first),
    }
}

fn user_text(content: &Value) -> Option<String> {
    let raw = content_text(content, true);
    let value = raw.trim();
    let tag = |name| {
        value
            .split_once(&format!("<{name}>"))?
            .1
            .split_once(&format!("</{name}>"))
            .map(|(text, _)| text.trim())
    };
    if value.starts_with("<bash-input>")
        && let Some(bash) = tag("bash-input")
    {
        return Some(format!("! {bash}"));
    }
    if let Some(command) = tag("command-name") {
        return Some(
            [Some(command), tag("command-args")]
                .into_iter()
                .flatten()
                .filter(|value| !value.is_empty())
                .collect::<Vec<_>>()
                .join(" "),
        );
    }
    (!value.is_empty() && !value.starts_with('<')).then(|| value.to_owned())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn merges_blocks_and_attaches_results_in_chronological_order() {
        let mut parser = Parser::default();
        for line in [
            json!({"type":"user","message":{"content":"Fix login"}}),
            json!({"type":"assistant","cwd":"/tmp/example","message":{"id":"a","content":[{"type":"tool_use","id":"r","name":"Read","input":{"file_path":"/tmp/example/login.rs"}}]}}),
            json!({"type":"assistant","message":{"id":"a","content":[{"type":"tool_use","id":"b","name":"Bash","input":{"command":"npm test\nignored"}}]}}),
            json!({"type":"user","message":{"content":[{"type":"tool_result","tool_use_id":"r","content":"a\nb"},{"type":"tool_result","tool_use_id":"b","is_error":true,"content":"failure\nmore"}]}}),
            json!({"type":"assistant","message":{"id":"c","stop_reason":"end_turn","content":[{"type":"text","text":"Done"}]}}),
        ] {
            parser.feed(&line.to_string());
        }
        let messages: Vec<_> = parser.shown().collect();
        assert_eq!(messages.len(), 3);
        assert_eq!(parser.first.as_deref(), Some("Fix login"));
        assert_eq!(messages[1].steps[0].detail.as_deref(), Some("login.rs"));
        assert_eq!(messages[1].steps[0].result.as_deref(), Some("2 行"));
        assert_eq!(messages[1].steps[1].detail.as_deref(), Some("npm test"));
        assert_eq!(messages[1].steps[1].result.as_deref(), Some("failure"));
        assert!(messages[1].steps[1].failed);
        assert_eq!(messages[2].text, "Done");
        assert_eq!(parser.ended, Some(true));
    }

    #[test]
    fn shows_user_commands_and_skips_injected_and_malformed_lines() {
        let mut parser = Parser::default();
        for input in [
            "<bash-input>git status</bash-input>",
            "<command-name>/review</command-name>\n<command-args>high</command-args>",
            "<bash-stdout>clean</bash-stdout>",
            "<local-command-stdout>done</local-command-stdout>",
        ] {
            parser.feed(&json!({"type":"user","message":{"content":input}}).to_string());
        }
        parser.feed(r#"{"type":"user","isMeta":true,"message":{"content":"reminder"}}"#);
        parser.feed(r#"{"type":"user","isSidechain":true,"message":{"content":"subagent"}}"#);
        parser.feed("{broken");
        let lines: Vec<_> = parser.shown().map(|m| m.text.as_str()).collect();
        assert_eq!(lines, ["! git status", "/review high"]);
        assert_eq!(parser.ended, Some(false));
    }

    #[test]
    fn handles_images_edits_mcp_thinking_and_interruptions() {
        assert_eq!(content_text(&json!([{"type":"image"}]), true), "［画像］");
        assert_eq!(tool_name("mcp__demo__search"), "demo:search");
        assert_eq!(
            tool_detail(
                "Unknown",
                &serde_json::from_str(r#"{"z":"first","a":"second"}"#).unwrap(),
                ""
            )
            .as_deref(),
            Some("first")
        );
        assert_eq!(result_summary("Edit", &json!("ok"), false), None);
        assert_eq!(
            result_summary("Bash", &json!("first\nsecond"), false).as_deref(),
            Some("first（ほか 1 行）")
        );
        let mut parser = Parser::default();
        parser.feed(r#"{"type":"assistant","message":{"id":"a","content":[{"type":"thinking"}]}}"#);
        assert_eq!(parser.shown().count(), 0);
        parser.feed(r#"{"type":"user","message":{"content":"[Request interrupted by user]"}}"#);
        assert_eq!(parser.ended, Some(true));
    }
}

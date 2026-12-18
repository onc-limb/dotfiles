use super::{files::read_optional, snapshot_store::STATE_DIR};
use crate::{
    Activity, ActivityItem, Conversation, ConversationItem, ConversationMessage,
    ConversationSource, Role, ToolStep, Wakeup,
    js::{entries, iso, js_number, normalize_path, trim, whitespace},
    sha256,
};
use serde_json::Value;
use std::fs::File;
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};

const FIRST_READ_BYTES: u64 = 512 * 1024;
const MAX_READ_BYTES: u64 = 16 * 1024 * 1024;
const DETAIL_LENGTH: usize = 100;
const LABEL_LENGTH: usize = 60;

pub fn transcript_link_path(home: &Path, pane_key: &str) -> PathBuf {
    home.join(STATE_DIR)
        .join("transcripts")
        .join(format!("{}.json", &sha256::hex(pane_key.as_bytes())[..32]))
}

pub fn read_transcript_link(home: &Path, pane_key: &str) -> std::io::Result<Option<PathBuf>> {
    let Some(link) = read_optional(&transcript_link_path(home, pane_key))?
        .and_then(|text| serde_json::from_str::<Value>(&text).ok())
    else {
        return Ok(None);
    };
    let Some(path) = link["transcriptPath"]
        .as_str()
        .filter(|path| path.starts_with('/') && path.ends_with(".jsonl"))
        .filter(|_| link["paneKey"] == pane_key)
    else {
        return Ok(None);
    };
    let normalized_home = normalize_path(&home.to_string_lossy());
    let normalized = normalize_path(path);
    let inside = Path::new(&normalized)
        .strip_prefix(normalized_home)
        .is_ok_and(|rest| !rest.as_os_str().is_empty());
    Ok(inside.then(|| PathBuf::from(path)))
}

fn text(value: &Value) -> &str {
    value.as_str().unwrap_or_default()
}

fn one_line(value: &str, length: usize) -> String {
    let line = value
        .split('\n')
        .map(trim)
        .find(|part| !part.is_empty())
        .unwrap_or_default();
    if line.encode_utf16().count() > length {
        let short: Vec<_> = line.encode_utf16().take(length - 1).collect();
        format!("{}…", String::from_utf16_lossy(&short))
    } else {
        line.into()
    }
}

fn shown_path(path: &str, cwd: &str) -> String {
    if cwd.is_empty() || !path.starts_with('/') {
        return path.into();
    }
    let normalized = normalize_path(path);
    let cwd = normalize_path(cwd);
    Path::new(&normalized)
        .strip_prefix(cwd)
        .ok()
        .and_then(Path::to_str)
        .filter(|inside| !inside.is_empty() && !inside.starts_with(".."))
        .unwrap_or(path)
        .into()
}

pub fn tool_detail(name: &str, input: &Value, cwd: &str) -> Option<String> {
    let pick = |keys: &[&str]| {
        keys.iter()
            .find_map(|key| input[*key].as_str().filter(|value| !trim(value).is_empty()))
    };
    let detail = match name {
        "Bash" => pick(&["command"]).map(str::to_owned),
        "Read" | "Write" | "Edit" | "MultiEdit" | "NotebookEdit" => {
            pick(&["file_path", "notebook_path", "path"]).map(|path| shown_path(path, cwd))
        }
        "Grep" | "Glob" => pick(&["pattern"]).map(str::to_owned),
        "WebFetch" => pick(&["url"]).map(str::to_owned),
        "WebSearch" | "ToolSearch" => pick(&["query"]).map(str::to_owned),
        "Agent" | "Task" => pick(&["description", "subagent_type"]).map(str::to_owned),
        "Skill" => pick(&["skill"]).map(str::to_owned),
        _ => input
            .as_object()
            .and_then(|input| {
                entries(input)
                    .into_iter()
                    .find_map(|(_, value)| value.as_str().filter(|value| !trim(value).is_empty()))
            })
            .map(str::to_owned),
    };
    detail
        .map(|detail| one_line(&detail, DETAIL_LENGTH))
        .filter(|detail| !detail.is_empty())
}

pub fn activity_label(name: &str, input: &Value, cwd: &str) -> String {
    let words = |key: &str| {
        input[key]
            .as_str()
            .map(|value| one_line(value, LABEL_LENGTH))
            .filter(|value| !value.is_empty())
    };
    match name {
        "Bash" | "Monitor" => words("description")
            .or_else(|| words("command"))
            .unwrap_or_else(|| name.into()),
        "Agent" | "Task" => {
            let task = words("description").or_else(|| words("prompt"));
            let kind = words("subagent_type");
            match (kind, task) {
                (Some(kind), Some(task)) => format!("{kind}「{task}」"),
                (a, b) => a.or(b).unwrap_or_else(|| "エージェント".into()),
            }
        }
        _ => tool_detail(name, input, cwd).map_or_else(
            || tool_name(name),
            |detail| format!("{} {}", tool_name(name), one_line(&detail, LABEL_LENGTH)),
        ),
    }
}

pub fn tool_name(name: &str) -> String {
    if let Some((server, tool)) = name.strip_prefix("mcp__").and_then(|name| {
        name.char_indices().skip(1).find_map(|(index, _)| {
            name[index..]
                .strip_prefix("__")
                .filter(|tool| !tool.is_empty())
                .map(|tool| (&name[..index], tool))
        })
    }) && !name.contains(['\n', '\r', '\u{2028}', '\u{2029}'])
    {
        return format!("{server}:{tool}");
    }
    name.into()
}

fn rendered_text(content: &Value, filter_empty: bool) -> String {
    if let Some(text) = content.as_str() {
        return text.into();
    }
    content
        .as_array()
        .into_iter()
        .flatten()
        .map(|block| match block["type"].as_str() {
            Some("text") => text(&block["text"]),
            Some("image") => "［画像］",
            _ => "",
        })
        .filter(|line| !filter_empty || !line.is_empty())
        .collect::<Vec<_>>()
        .join("\n")
}

pub fn result_summary(name: &str, content: &Value, failed: bool) -> Option<String> {
    let output = rendered_text(content, false);
    let lines: Vec<_> = output
        .split('\n')
        .filter(|line| !trim(line).is_empty())
        .collect();
    if failed {
        let line = one_line(&output, DETAIL_LENGTH);
        return Some(if line.is_empty() {
            "エラー".into()
        } else {
            line
        });
    }
    let line = one_line(lines.first()?, DETAIL_LENGTH);
    match name {
        "Read" => Some(format!("{} 行", lines.len())),
        "Write" | "Edit" | "MultiEdit" | "NotebookEdit" | "TodoWrite" => None,
        _ if lines.len() > 1 => Some(format!("{line}（ほか {} 行）", lines.len() - 1)),
        _ => Some(line),
    }
}

fn tag<'a>(body: &'a str, name: &str) -> Option<&'a str> {
    let (_, after) = body.split_once(&format!("<{name}>"))?;
    after
        .split_once(&format!("</{name}>"))
        .map(|(value, _)| trim(value))
}

fn user_text(content: &Value) -> Option<String> {
    let raw = rendered_text(content, true);
    let value = trim(&raw);
    if value.is_empty() {
        return None;
    }
    if value.starts_with("<bash-input>")
        && let Some(bash) = tag(value, "bash-input")
    {
        return Some(format!("! {bash}"));
    }
    if let Some(command) = tag(value, "command-name") {
        return Some(
            [Some(command), tag(value, "command-args")]
                .into_iter()
                .flatten()
                .filter(|part| !part.is_empty())
                .collect::<Vec<_>>()
                .join(" "),
        );
    }
    (!value.starts_with('<')).then(|| value.into())
}

struct Call {
    id: String,
    name: String,
    input: Value,
    label: String,
    since: Option<f64>,
}
struct Background {
    id: String,
    task_id: String,
    item: ActivityItem,
}

fn task_id(output: &str) -> Option<&str> {
    let first = output.split('\n').next()?;
    let id = if first.starts_with("Command ") {
        first.split_once("background")?.1.split_once("ID: ")?.1
    } else if first.starts_with("Async agent launched") {
        output
            .split('\n')
            .skip(1)
            .take(2)
            .find_map(|line| line.strip_prefix("agentId: "))?
    } else {
        first.strip_prefix("Monitor started (task ")?
    };
    let end = id
        .find(|ch: char| !ch.is_ascii_alphanumeric() && ch != '_' && ch != '-')
        .unwrap_or(id.len());
    (end > 0).then_some(&id[..end])
}

fn expiration(output: &str) -> Option<f64> {
    output
        .match_indices("expires in ")
        .find_map(|(index, prefix)| {
            let rest = &output[index + prefix.len()..];
            let digits = rest.trim_start_matches(|ch: char| ch.is_ascii_digit());
            let number: f64 = rest[..rest.len() - digits.len()].parse().ok()?;
            let unit = digits.trim_start_matches(whitespace);
            let (unit, rest) = unit.split_at_checked(1)?;
            if rest.starts_with(|ch: char| ch.is_ascii_alphanumeric() || ch == '_') {
                return None;
            }
            let scale = match unit {
                "s" => 1000.0,
                "m" => 60_000.0,
                "h" => 3_600_000.0,
                _ => return None,
            };
            Some(number * scale)
        })
}

fn last_time(lines: &[&str]) -> Option<f64> {
    lines.iter().rev().find_map(|line| {
        let (_, after) = line.split_once("\"timestamp\":\"")?;
        iso(after.split_once('"')?.0)
    })
}

pub fn parse_transcript(lines: &[&str]) -> (Vec<ConversationMessage>, Option<String>, Activity) {
    let mut messages: Vec<ConversationMessage> = Vec::new();
    let mut steps = std::collections::HashMap::<String, (usize, usize)>::new();
    let mut calls: Vec<Call> = Vec::new();
    let mut background: Vec<Background> = Vec::new();
    let mut wakeup: Option<Wakeup> = None;
    let mut last_id = None;
    let mut ended = None;
    let finish = |background: &mut Vec<Background>, id: Option<&str>, task: Option<&str>| {
        background.retain(|item| {
            Some(item.id.as_str()) != id
                && task.filter(|value| !value.is_empty()) != Some(item.task_id.as_str())
        });
    };
    for line in lines {
        if !line.starts_with('{') {
            continue;
        }
        let Ok(entry) = serde_json::from_str::<Value>(line) else {
            continue;
        };
        if entry["isSidechain"] == true {
            continue;
        }
        let message = &entry["message"];
        let content = &message["content"];
        let notices = match entry["type"].as_str() {
            Some("user") => content.as_str().map_or_else(
                || {
                    content
                        .as_array()
                        .into_iter()
                        .flatten()
                        .map(|part| text(&part["text"]))
                        .collect::<Vec<_>>()
                        .join("\n")
                },
                str::to_owned,
            ),
            Some("queue-operation") => text(&entry["content"]).into(),
            Some("attachment") => text(&entry["attachment"]["prompt"]).into(),
            _ => String::new(),
        };
        let mut remaining = notices.as_str();
        while let Some((_, after)) = remaining.split_once("<task-notification>") {
            let Some((body, rest)) = after.split_once("</task-notification>") else {
                break;
            };
            if tag(body, "status").is_some_and(|status| !status.is_empty()) {
                finish(
                    &mut background,
                    tag(body, "tool-use-id"),
                    tag(body, "task-id"),
                );
            }
            remaining = rest;
        }
        if entry["isMeta"] == true || !matches!(entry["type"].as_str(), Some("user" | "assistant"))
        {
            continue;
        }
        let at = entry["timestamp"].as_str().and_then(iso);
        let blocks = content.as_array().map(Vec::as_slice).unwrap_or_default();
        let make_message = |role, text| ConversationMessage {
            role,
            text,
            tools: None,
            steps: None,
            at,
        };
        if entry["type"] == "assistant" {
            let id = message["id"].as_str().filter(|id| !id.is_empty());
            if messages
                .last()
                .is_none_or(|message| message.role != Role::Assistant)
                || id.is_none()
                || id != last_id.as_deref()
            {
                messages.push(make_message(Role::Assistant, String::new()));
            }
            last_id = id.map(str::to_owned);
            let index = messages.len() - 1;
            let current = &mut messages[index];
            for block in blocks {
                let words = text(&block["text"]);
                if block["type"] == "text" && !trim(words).is_empty() {
                    if !current.text.is_empty() {
                        current.text.push_str("\n\n");
                    }
                    current.text.push_str(words);
                } else if block["type"] == "tool_use" {
                    let name = text(&block["name"]);
                    let input = &block["input"];
                    let cwd = text(&entry["cwd"]);
                    let step = ToolStep {
                        name: tool_name(name),
                        detail: tool_detail(name, input, cwd),
                        result: None,
                        done: None,
                        failed: None,
                    };
                    current
                        .tools
                        .get_or_insert_with(Vec::new)
                        .push(step.name.clone());
                    let current_steps = current.steps.get_or_insert_with(Vec::new);
                    let step_index = current_steps.len();
                    current_steps.push(step);
                    if let Some(id) = block["id"].as_str() {
                        steps.insert(id.into(), (index, step_index));
                        let call = Call {
                            id: id.into(),
                            name: name.into(),
                            input: input.clone(),
                            label: activity_label(name, input, cwd),
                            since: at,
                        };
                        if let Some(index) = calls.iter().position(|call| call.id == id) {
                            calls[index] = call;
                        } else {
                            calls.push(call);
                        }
                    }
                    if name == "ScheduleWakeup" {
                        let delay = input.get("delaySeconds").map_or(f64::NAN, js_number);
                        wakeup = at
                            .filter(|_| {
                                delay.is_finite()
                                    && input["stop"] != true
                                    && input["stop"] != "true"
                            })
                            .map(|at| Wakeup {
                                at: at + delay * 1000.0,
                                reason: input["reason"]
                                    .as_str()
                                    .filter(|reason| !trim(reason).is_empty())
                                    .map(|reason| one_line(reason, LABEL_LENGTH)),
                            });
                    }
                }
            }
            let done = matches!(
                message["stop_reason"].as_str(),
                Some("end_turn" | "stop_sequence" | "max_tokens")
            );
            ended = Some(done);
            if done {
                calls.clear();
            }
            continue;
        }
        let mut results = blocks
            .iter()
            .filter(|block| block["type"] == "tool_result")
            .peekable();
        if results.peek().is_some() {
            for block in results {
                let id = text(&block["tool_use_id"]);
                let Some(&(index, step_index)) = steps.get(id) else {
                    continue;
                };
                let step = &mut messages[index]
                    .steps
                    .as_mut()
                    .expect("known tool owns steps")[step_index];
                let failed = block["is_error"] == true;
                step.result = result_summary(&step.name, &block["content"], failed);
                step.done = Some(true);
                if failed {
                    step.failed = Some(true);
                }
                let call = calls
                    .iter()
                    .position(|call| call.id == id)
                    .map(|index| calls.remove(index));
                let Some(call) = call.filter(|_| !failed) else {
                    continue;
                };
                let output = rendered_text(&block["content"], false);
                let output = output.trim_start_matches(whitespace);
                if let Some(task_id) = task_id(output) {
                    let since = at.or(call.since);
                    let item = Background {
                        id: id.into(),
                        task_id: task_id.into(),
                        item: ActivityItem {
                            label: call.label,
                            since,
                            until: expiration(output)
                                .zip(since)
                                .map(|(delay, since)| since + delay),
                        },
                    };
                    if let Some(index) = background.iter().position(|item| item.id == id) {
                        background[index] = item;
                    } else {
                        background.push(item);
                    }
                }
                if call.name == "TaskStop" {
                    let task = ["task_id", "shell_id"].iter().find_map(|name| {
                        call.input[*name].as_str().filter(|value| !value.is_empty())
                    });
                    finish(&mut background, None, task);
                }
            }
            ended = Some(false);
            continue;
        }
        let Some(words) = user_text(content) else {
            continue;
        };
        calls.clear();
        if at
            .zip(wakeup.as_ref())
            .is_some_and(|(at, wakeup)| at >= wakeup.at)
        {
            wakeup = None;
        }
        if words.starts_with("[Request interrupted by user") {
            ended = Some(true);
            continue;
        }
        messages.push(make_message(Role::User, words));
        last_id = None;
        ended = Some(false);
    }
    messages.retain(|message| {
        message.role == Role::User || !trim(&message.text).is_empty() || message.steps.is_some()
    });
    let last = last_time(lines);
    let activity = Activity {
        running: calls
            .into_iter()
            .map(|call| ActivityItem {
                label: call.label,
                since: call.since,
                until: None,
            })
            .collect(),
        background: background
            .into_iter()
            .map(|item| item.item)
            .filter(|item| {
                item.until
                    .zip(last)
                    .is_none_or(|(until, last)| until > last)
            })
            .collect(),
        wakeup,
    };
    (
        messages,
        ended.map(|done| {
            if done {
                "done".into()
            } else {
                "working".into()
            }
        }),
        activity,
    )
}

pub fn read_transcript(path: &Path, limit: usize) -> std::io::Result<Option<Conversation>> {
    let Ok(mut file) = File::open(path) else {
        return Ok(None);
    };
    let size = file.metadata()?.len();
    let mut bytes = FIRST_READ_BYTES;
    loop {
        let start = size.saturating_sub(bytes);
        file.seek(SeekFrom::Start(start))?;
        let mut buffer = vec![0; (size - start) as usize];
        let _ = file.read(&mut buffer)?;
        let text = String::from_utf8_lossy(&buffer);
        let lines: Vec<_> = text.split('\n').skip(usize::from(start > 0)).collect();
        let (messages, state, activity) = parse_transcript(&lines);
        if messages.len() > limit || start == 0 || bytes >= MAX_READ_BYTES {
            let limited = messages.len() > limit || start > 0;
            let skip = if limit == 0 {
                0
            } else {
                messages.len().saturating_sub(limit)
            };
            let entries: Vec<_> = messages.into_iter().skip(skip).collect();
            let items = entries
                .iter()
                .cloned()
                .map(ConversationItem::Message)
                .collect();
            return Ok(Some(Conversation {
                entries,
                items,
                state,
                limited,
                source: Some(ConversationSource::Transcript),
                activity: Some(activity),
            }));
        }
        bytes *= 4;
    }
}

pub fn read_pane_transcript(
    home: &Path,
    pane_key: &str,
    limit: usize,
) -> std::io::Result<Option<Conversation>> {
    match read_transcript_link(home, pane_key)? {
        Some(path) => read_transcript(&path, limit),
        None => Ok(None),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_tool_detail_that_cuts_a_surrogate_pair_uses_a_replacement_character() {
        let prefix = "x".repeat(98);
        let input = serde_json::json!({"command": format!("{prefix}😀x")});
        assert_eq!(tool_detail("Bash", &input, ""), Some(format!("{prefix}�…")));
    }

    #[test]
    fn user_messages_skip_meta_and_background_notices() {
        let lines = [
            r#"{"type":"user","message":{"content":"<bash-input>ls -la</bash-input>"}}"#,
            r#"{"type":"user","message":{"content":"テストを流して"}}"#,
            r#"{"type":"user","message":{"content":"<local-command-stdout>ok</local-command-stdout>"}}"#,
            r#"{"type":"user","isMeta":true,"message":{"content":"ignore"}}"#,
            r#"{"type":"user","isSidechain":true,"message":{"content":"ignore"}}"#,
            r#"{"type":"assistant","message":{"content":[{"type":"tool_use","id":"t1","name":"Bash"},{"type":"tool_use","id":"t2","name":"Monitor"}]}}"#,
            r#"{"type":"user","message":{"content":[{"type":"tool_result","tool_use_id":"t1","content":"Command running in background ID: task-1"},{"type":"tool_result","tool_use_id":"t2","content":"Monitor started (task task-2)"}]}}"#,
            r#"{"type":"user","message":{"content":"<task-notification><status>completed</status><tool-use-id>t1</tool-use-id></task-notification>"}}"#,
        ];
        let (messages, _, activity) = parse_transcript(&lines);
        assert_eq!(
            messages
                .iter()
                .filter(|message| message.role == Role::User)
                .map(|message| message.text.as_str())
                .collect::<Vec<_>>(),
            ["! ls -la", "テストを流して"]
        );
        assert_eq!(activity.background.len(), 1);
        assert_eq!(activity.background[0].label, "Monitor");
    }
}

#[cfg(test)]
mod tail_tests {
    use super::*;
    use std::io::Write;

    #[test]
    fn grows_the_tail_window_to_find_the_earlier_message() {
        let directory = crate::adapters::files::private_temp_dir(&std::env::temp_dir()).unwrap();
        let path = directory.join("session.jsonl");
        let mut file = File::create(&path).unwrap();
        writeln!(file, r#"{{"type":"user","message":{{"content":"first"}}}}"#).unwrap();
        writeln!(file, "{}", " ".repeat(FIRST_READ_BYTES as usize + 1)).unwrap();
        writeln!(file, r#"{{"type":"assistant","message":{{"id":"a","content":[{{"type":"text","text":"last"}}],"stop_reason":"end_turn"}}}}"#).unwrap();
        drop(file);
        let conversation = read_transcript(&path, 2).unwrap().unwrap();
        assert_eq!(
            conversation
                .entries
                .iter()
                .map(|message| message.text.as_str())
                .collect::<Vec<_>>(),
            ["first", "last"]
        );
        assert!(!conversation.limited);
        assert_eq!(conversation.state.as_deref(), Some("done"));
        assert_eq!(conversation.source, Some(ConversationSource::Transcript));
        let latest = read_transcript(&path, 1).unwrap().unwrap();
        assert_eq!(latest.entries.len(), 1);
        assert_eq!(latest.entries[0].text, "last");
        assert!(latest.limited);
        std::fs::remove_dir_all(directory).unwrap();
    }
}

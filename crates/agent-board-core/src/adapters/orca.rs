use serde_json::Value;

use super::exec::{
    AdapterResult, COMMAND_TIMEOUT, CommandOptions, CommandRunner, array, optional_string,
    parse_json, record, string,
};
use crate::{
    Agent, AgentState, Channel, Conversation, ConversationEvent, ConversationItem,
    ConversationMessage, Role, Worktree, WorktreeKind, js::timestamp,
};

fn parse_agent(value: &Value) -> AdapterResult<Agent> {
    record(value)?;
    let pane_key = optional_string(&value["paneKey"])?.filter(|pane| !pane.is_empty());
    let orca_session_id = optional_string(&value["orcaSessionId"])?.filter(|id| !id.is_empty());
    let parent_pane_key = value
        .get("parentPaneKey")
        .map(optional_string)
        .transpose()?;
    let channel = pane_key.as_ref().map(|pane| {
        if pane.starts_with("structured-agent-session-") {
            Channel::Chat
        } else {
            Channel::Terminal
        }
    });
    let terminal_id = (channel == Some(Channel::Terminal))
        .then(|| value["address"].as_str())
        .flatten()
        .filter(|id| !id.is_empty())
        .map(str::to_owned);
    let state = match value["state"].as_str() {
        Some("working") => AgentState::Working,
        Some("waiting") => AgentState::Waiting,
        Some("blocked" | "permission") => AgentState::Permission,
        Some("done") => AgentState::Done,
        _ => AgentState::Unknown,
    };
    let assistant = optional_string(&value["lastAssistantMessage"])?;
    let message = match assistant {
        Some(message) => Some(message),
        None => optional_string(&value["prompt"])?,
    };
    Ok(Agent {
        agent: optional_string(&value["agentType"])?,
        state,
        title: optional_string(&value["conversationName"])?,
        message,
        updated_at: timestamp(&value["updatedAt"]),
        pane_key,
        orca_session_id,
        parent_pane_key,
        channel,
        terminal_id,
    })
}

pub fn list_worktrees(run: &dyn CommandRunner) -> AdapterResult<Vec<Worktree>> {
    let value = parse_json(
        &run.run(
            "orca",
            &["worktree", "ps", "--json"],
            &CommandOptions::timed(COMMAND_TIMEOUT),
        )?,
        "orca",
    )?;
    record(&value)?;
    record(&value["result"])?;
    array(&value["result"]["worktrees"])?
        .iter()
        .map(|tree| {
            record(tree)?;
            let kind = match tree["workspaceKind"].as_str() {
                Some("git") => WorktreeKind::Git,
                Some("folder-workspace") => WorktreeKind::Folder,
                _ => WorktreeKind::Unknown,
            };
            Ok(Worktree {
                repo: string(&tree["repo"])?.into(),
                display_name: string(&tree["displayName"])?.into(),
                path: string(&tree["path"])?.into(),
                kind,
                branch: optional_string(&tree["branch"])?.map(|branch| {
                    branch
                        .strip_prefix("refs/heads/")
                        .unwrap_or(&branch)
                        .to_owned()
                }),
                host_id: Some(optional_string(&tree["hostId"])?),
                last_activity_at: timestamp(&tree["lastActivityAt"]),
                agents: array(&tree["agents"])?
                    .iter()
                    .map(parse_agent)
                    .collect::<AdapterResult<_>>()?,
                is_main_worktree: Some(tree["isMainWorktree"] == true),
            })
        })
        .collect()
}

fn session_address(id: &str) -> String {
    format!("orca_session_id:{id}")
}

pub fn read_conversation(
    id: &str,
    limit: usize,
    run: &dyn CommandRunner,
) -> AdapterResult<Conversation> {
    let value = parse_json(
        &run.run(
            "orca",
            &[
                "agent",
                "read",
                &session_address(id),
                "--limit",
                &limit.to_string(),
                "--json",
            ],
            &CommandOptions::timed(COMMAND_TIMEOUT),
        )?,
        "orca agent read",
    )?;
    let result = &value["result"];
    record(&value)?;
    record(result)?;
    let mut entries = Vec::new();
    let mut items = Vec::new();
    for item in array(&result["entries"])? {
        record(item)?;
        let role = match item["role"].as_str() {
            Some("user") => Some(Role::User),
            Some("assistant") => Some(Role::Assistant),
            _ => None,
        };
        if item["kind"] == "message"
            && let Some(role) = role
        {
            let tools: Vec<_> = item["tools"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(|tool| tool["name"].as_str().map(str::to_owned))
                .collect();
            let message = ConversationMessage {
                role,
                text: string(&item["text"])?.into(),
                tools: (!tools.is_empty()).then_some(tools),
                steps: None,
                at: None,
            };
            entries.push(message.clone());
            items.push(ConversationItem::Message(message));
        } else {
            items.push(ConversationItem::Event(ConversationEvent {
                kind: string(&item["kind"])?.into(),
                name: optional_string(&item["name"])?,
            }));
        }
    }
    Ok(Conversation {
        entries,
        items,
        state: optional_string(&result["state"])?,
        limited: result["limited"] == true,
        source: None,
        activity: None,
    })
}

pub(crate) fn send_to_chat(
    run: &dyn CommandRunner,
    id: &str,
    text: &str,
    now: bool,
) -> AdapterResult<()> {
    let address = session_address(id);
    let argument = format!("--text={text}");
    let mut args = vec!["agent", "send", &address, &argument];
    if now {
        args.push("--now");
    }
    send_with_orca(run, args, text)
}

pub(crate) fn send_to_terminal(run: &dyn CommandRunner, id: &str, text: &str) -> AdapterResult<()> {
    send_with_orca(
        run,
        vec![
            "terminal",
            "send",
            "--terminal",
            id,
            &format!("--text={text}"),
            "--enter",
        ],
        text,
    )
}

pub(crate) fn send_terminal_keys(
    run: &dyn CommandRunner,
    id: &str,
    keys: &str,
) -> AdapterResult<()> {
    send_with_orca(
        run,
        vec![
            "terminal",
            "send",
            "--terminal",
            id,
            &format!("--text={keys}"),
        ],
        "",
    )
}

fn send_with_orca(run: &dyn CommandRunner, mut args: Vec<&str>, text: &str) -> AdapterResult<()> {
    use super::exec::AdapterError;
    args.push("--json");
    run.run("orca", &args, &CommandOptions::timed(COMMAND_TIMEOUT))
        .map(|_| ())
        .map_err(|error| {
            if matches!(error, AdapterError::Timeout(_)) {
                return AdapterError::SendOutcomeUnknown("応答が時間内に返らなかった".into());
            }
            let AdapterError::Command {
                stdout: Some(stdout),
                ..
            } = &error
            else {
                return error;
            };
            let Ok(response) = parse_json(stdout, "orca send") else {
                return error;
            };
            let failure = &response["error"];
            let Some(message) = failure["message"]
                .as_str()
                .filter(|message| !crate::js::trim(message).is_empty())
            else {
                return error;
            };
            let message = if text.is_empty() {
                message.to_owned()
            } else {
                message.replace(text, "［本文省略］")
            };
            match failure["code"].as_str() {
                Some("runtime_timeout" | "runtime_unavailable" | "operation_unknown") => {
                    AdapterError::SendOutcomeUnknown(message)
                }
                _ => AdapterError::OrcaSend(message),
            }
        })
}

pub(crate) fn read_terminal_screen(
    run: &dyn CommandRunner,
    id: &str,
) -> AdapterResult<Vec<String>> {
    let value = parse_json(
        &run.run(
            "orca",
            &["terminal", "read", "--terminal", id, "--screen", "--json"],
            &CommandOptions::timed(COMMAND_TIMEOUT),
        )?,
        "orca terminal read",
    )?;
    record(&value)?;
    record(&value["result"])?;
    record(&value["result"]["terminal"])?;
    array(&value["result"]["terminal"]["tail"])?
        .iter()
        .map(|line| string(line).map(str::to_owned))
        .collect()
}

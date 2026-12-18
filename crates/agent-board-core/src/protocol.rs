use serde::{Deserialize, Serialize};
use serde_json::Map;

macro_rules! object {
    ($name:ident { $($(#[$attr:meta])* $field:ident: $ty:ty),* $(,)? }) => {
        #[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
        #[serde(rename_all = "camelCase")]
        pub struct $name { $($(#[$attr])* pub $field: $ty,)* }
    };
}
macro_rules! choices {
    ($name:ident { $($item:ident),+ }) => {
        #[derive(Clone, Copy, Debug, Deserialize, Eq, Ord, PartialEq, PartialOrd, Serialize)]
        #[serde(rename_all = "lowercase")]
        pub enum $name { $($item),+ }
    };
}

choices!(RootKind { Work, Private });
choices!(AgentState {
    Permission,
    Waiting,
    Working,
    Done,
    Unknown
});
choices!(WorktreeKind {
    Git,
    Folder,
    Unknown
});
choices!(Channel { Chat, Terminal });
choices!(PullRequestState {
    Open,
    Merged,
    Closed
});
choices!(Checks {
    Failure,
    Pending,
    Success,
    None
});
choices!(Mark {
    Done,
    Current,
    Pending
});
choices!(Group {
    Attention,
    Active,
    Recent,
    Idle
});
choices!(BoardAppearance { App, Light, Dark });
choices!(SnapshotScope { Fast, Slow, All });
choices!(Role { User, Assistant });
choices!(ConversationSource { Transcript, Orca });
choices!(StepLogKind { Start, Complete });

fn present_nullable<'de, D: serde::Deserializer<'de>, T: Deserialize<'de>>(
    d: D,
) -> Result<Option<Option<T>>, D::Error> {
    Option::deserialize(d).map(Some)
}

object!(Root { name: String, kind: RootKind, path: String, #[serde(skip_serializing_if = "Option::is_none")] gh_config_dir: Option<String> });
object!(TaskLedger { pane_key: String, terminal_handle: String, root: String, project: String, slug: String, name: String,
    worktree_path: String, branch: Option<String>, agent: String, created_at: String, ended_at: Option<String> });
object!(TaktLauncher { pane_key: String, terminal_handle: Option<String>, project_path: String,
    #[serde(skip_serializing_if = "Option::is_none")] worktree_path: Option<String>, pid: f64, started_at: String, ended_at: Option<String> });
object!(Agent {
    agent: Option<String>, state: AgentState, title: Option<String>, message: Option<String>, updated_at: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")] orca_session_id: Option<String>,
    #[serde(default, deserialize_with = "present_nullable", skip_serializing_if = "Option::is_none")] parent_pane_key: Option<Option<String>>,
    #[serde(skip_serializing_if = "Option::is_none")] pane_key: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")] channel: Option<Channel>,
    #[serde(skip_serializing_if = "Option::is_none")] terminal_id: Option<String>
});
object!(ChildAgent {
    #[serde(flatten)]
    agent: Agent,
    row_key: String
});
object!(Worktree { repo: String, display_name: String, path: String, kind: WorktreeKind, branch: Option<String>,
    #[serde(default, deserialize_with = "present_nullable", skip_serializing_if = "Option::is_none")] host_id: Option<Option<String>>,
    last_activity_at: Option<f64>, agents: Vec<Agent>, #[serde(skip_serializing_if = "Option::is_none")] is_main_worktree: Option<bool> });
object!(WorkspaceStatus {
    state: String,
    #[serde(skip_serializing_if = "Option::is_none")] unread: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")] terminal_count: Option<f64>,
    last_activity_at: Option<f64>
});
object!(Workspace { id: String, path: String,
    #[serde(default, deserialize_with = "present_nullable", skip_serializing_if = "Option::is_none")] host_id: Option<Option<String>>,
    #[serde(skip_serializing_if = "Option::is_none")] status: Option<WorkspaceStatus> });
object!(Session {
    #[serde(default, deserialize_with = "present_nullable", skip_serializing_if = "Option::is_none")]
    session_id: Option<Option<String>>,
    #[serde(default, deserialize_with = "present_nullable", skip_serializing_if = "Option::is_none")]
    agent: Option<Option<String>>,
    #[serde(default, deserialize_with = "present_nullable", skip_serializing_if = "Option::is_none")]
    title: Option<Option<String>>,
    #[serde(default, deserialize_with = "present_nullable", skip_serializing_if = "Option::is_none")]
    workspace_id: Option<Option<String>>,
    #[serde(default, deserialize_with = "present_nullable", skip_serializing_if = "Option::is_none")]
    branch: Option<Option<String>>,
    #[serde(default, deserialize_with = "present_nullable", skip_serializing_if = "Option::is_none")]
    updated_at: Option<Option<f64>>,
    #[serde(default, deserialize_with = "present_nullable", skip_serializing_if = "Option::is_none")]
    running: Option<Option<bool>>,
});
object!(PullRequest { branch: String, url: String, state: PullRequestState, draft: bool, checks: Checks, changes_requested: bool, completed_at: Option<f64> });
object!(GitStatus { dirty: bool, unpushed: Option<f64> });
object!(Step {
    workflow: String,
    step: String
});
object!(StepExecution {
    #[serde(flatten)]
    step: Step,
    count: f64
});
#[derive(Clone, Debug, Deserialize, PartialEq)]
pub struct MainlineStep {
    #[serde(flatten)]
    pub execution: StepExecution,
    pub mark: Mark,
    pub children: Vec<StepExecution>,
}
impl Serialize for MainlineStep {
    fn serialize<S: serde::Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        use serde::ser::SerializeStruct;
        let mut step = serializer.serialize_struct("MainlineStep", 5)?;
        step.serialize_field("workflow", &self.execution.step.workflow)?;
        step.serialize_field("step", &self.execution.step.step)?;
        step.serialize_field("mark", &self.mark)?;
        step.serialize_field("count", &self.execution.count)?;
        step.serialize_field("children", &self.children)?;
        step.end()
    }
}
object!(RunProgress { mainline: Vec<MainlineStep>, current: Option<Step>, status: String, iteration: f64, elapsed_ms: f64 });
object!(InterventionCounts {
    pending: f64,
    delivered: f64,
    unconsumed: f64
});
object!(TaktTask {
    name: String, kind: String, branch: Option<String>, worktree_path: Option<String>, pr_url: Option<String>,
    started_at: Option<f64>, completed_at: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")] run_slug: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")] run_path: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")] progress: Option<RunProgress>,
    #[serde(skip_serializing_if = "Option::is_none")] instructions: Option<InterventionCounts>
});
object!(Pipeline { checkout_path: Option<String> });
object!(TaktProject { project_path: String, tasks: Vec<TaktTask>, #[serde(skip_serializing_if = "Option::is_none")] pipeline: Option<Pipeline> });
object!(TaktRun { #[serde(flatten)] task: TaktTask, key: String, sessions: Vec<Session>, pr: Option<PullRequest> });
object!(OlsExecution { eid: String, conclusion: Option<String> });
object!(OlsGoal { gid: String, title: String, status: String, executions: Vec<OlsExecution> });
object!(GoalExecution {
    #[serde(flatten)]
    execution: OlsExecution,
    run: TaktRun
});
object!(GoalEntry { gid: String, title: String, status: String, executions: Vec<GoalExecution> });
#[derive(Clone, Debug, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct TaskRow {
    pub key: String,
    pub path: String,
    pub name: String,
    pub kind: Option<RootKind>,
    pub is_root: bool,
    pub is_main_worktree: bool,
    pub branch: Option<String>,
    pub workspace_status: Option<WorkspaceStatus>,
    pub agents: Vec<Agent>,
    pub children: Vec<ChildAgent>,
    pub tile_root: Option<String>,
    pub cleanup_blocked: Option<bool>,
    pub sessions: Vec<Session>,
    pub takt_runs: Vec<TaktRun>,
    pub goals: Vec<GoalEntry>,
    pub pr: Option<PullRequest>,
    pub pr_known: bool,
    pub git: Option<GitStatus>,
    pub last_activity_at: Option<f64>,
    pub completed_at: Option<f64>,
    #[serde(skip)]
    pub(crate) from_ledger_or_tile: bool,
}
impl Serialize for TaskRow {
    fn serialize<S: serde::Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        use serde::ser::SerializeMap;
        let mut row = serializer.serialize_map(None)?;
        macro_rules! fields {
            ($($key:literal => $field:ident),+ $(,)?) => { $(row.serialize_entry($key, &self.$field)?;)+ };
        }
        fields!("key" => key, "path" => path);
        if self.from_ledger_or_tile || self.tile_root.is_some() {
            fields!("name" => name, "kind" => kind, "branch" => branch, "isRoot" => is_root,
                "isMainWorktree" => is_main_worktree, "workspaceStatus" => workspace_status);
        } else {
            fields!("branch" => branch, "workspaceStatus" => workspace_status, "isRoot" => is_root,
                "isMainWorktree" => is_main_worktree, "name" => name, "kind" => kind);
        }
        fields!("agents" => agents, "lastActivityAt" => last_activity_at, "sessions" => sessions,
            "taktRuns" => takt_runs, "goals" => goals, "children" => children, "tileRoot" => tile_root,
            "git" => git, "pr" => pr, "prKnown" => pr_known, "completedAt" => completed_at);
        if let Some(blocked) = self.cleanup_blocked {
            row.serialize_entry("cleanupBlocked", &blocked)?;
        }
        row.end()
    }
}
object!(RunSummary { name: String, kind: String, step: Option<String>, position: usize, total: usize });
object!(RowSummary { agent: Option<Agent>, goal_count: usize, run_count: usize, run: Option<RunSummary> });
object!(GroupedRow {
    row: TaskRow,
    group: Group,
    summary: RowSummary,
    cleanup_candidate: bool
});
object!(RowGroup { group: Group, rows: Vec<GroupedRow> });
object!(AdapterErrorEntry {
    source: String,
    message: String
});
object!(BoardSnapshot { tiles: Vec<GroupedRow>, pinned: Vec<GroupedRow>, groups: Vec<RowGroup>, roots: Vec<Root>,
    appearance: BoardAppearance, updated_at: f64, errors: Vec<AdapterErrorEntry> });
object!(WorkspaceRefresh {
    #[serde(skip_serializing_if = "Option::is_none")] workspace_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")] workspace_list_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")] path: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")] removed: Option<bool>
});
object!(ToolStep { name: String, detail: Option<String>, result: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")] done: Option<bool>, #[serde(skip_serializing_if = "Option::is_none")] failed: Option<bool> });
object!(ConversationMessage { role: Role, text: String,
    #[serde(skip_serializing_if = "Option::is_none")] at: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")] steps: Option<Vec<ToolStep>>,
    #[serde(skip_serializing_if = "Option::is_none")] tools: Option<Vec<String>>
});
object!(ConversationEvent { kind: String, name: Option<String> });
#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
#[serde(untagged)]
pub enum ConversationItem {
    Message(ConversationMessage),
    Event(ConversationEvent),
}
object!(ActivityItem { label: String, since: Option<f64>, #[serde(skip_serializing_if = "Option::is_none")] until: Option<f64> });
object!(Wakeup { at: f64, reason: Option<String> });
object!(Activity { running: Vec<ActivityItem>, background: Vec<ActivityItem>, wakeup: Option<Wakeup> });
object!(Conversation { entries: Vec<ConversationMessage>, items: Vec<ConversationItem>, state: Option<String>, limited: bool,
    #[serde(skip_serializing_if = "Option::is_none")] source: Option<ConversationSource>,
    #[serde(skip_serializing_if = "Option::is_none")] activity: Option<Activity> });
pub type TileNumberEntry = (String, u8, f64);
object!(TileName {
    name: String,
    saved_at: f64
});
object!(TileMemory { numbers: Map<String, serde_json::Value>, names: Map<String, serde_json::Value> });
object!(StepLogEntry { at: f64, step: String, kind: StepLogKind, status: Option<String> });
object!(TaktRunAddress {
    project_path: String,
    run_slug: String
});

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn workspace_distinguishes_absent_and_null_host() {
        for input in [
            json!({"id":"a","path":"/"}),
            json!({"id":"a","path":"/","hostId":null}),
        ] {
            let workspace: Workspace = serde_json::from_value(input.clone()).unwrap();
            assert_eq!(serde_json::to_value(workspace).unwrap(), input);
        }
    }
}

use crate::sync::recover;
use serde_json::{Map, Value, json};
use std::collections::{HashMap, HashSet};
use std::fmt;
use std::ops::{Deref, DerefMut};
use std::path::{Path, PathBuf};
use std::sync::{
    Arc, Condvar, Mutex, MutexGuard, RwLock,
    atomic::{AtomicBool, AtomicU64, Ordering},
};
use std::thread;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use crate::{
    adapters::{
        exec::{
            AdapterError, AdapterResult, CommandRunner, GITHUB_SOURCE_TIMEOUT, SOURCE_TIMEOUT,
            Source,
        },
        git::{read_git_status, read_github_repository},
        github::list_pull_requests,
        host::{Host, list_sessions, list_workspaces},
        ledger::list_ledgers,
        ols::list_goals,
        orca::{self, list_worktrees},
        snapshot_store::{last_snapshot_path, read_last_snapshot, write_last_snapshot},
        takt::{TaskListCache, read_pipeline_runs, read_step_log, read_takt_project, tell_run},
        takt_launchers::list_launchers,
        tile_memory::{
            clean_number_entries, clean_tile_name, empty_tile_memory, read_tile_memory,
            tile_memory_path, trim_tile_memory, write_tile_memory,
        },
        transcript::read_pane_transcript,
    },
    js::{non_blank, trim, wire},
    model::{
        LedgerActivity, TaskInputs, build_tasks, group_and_sort, observe_ledger_activity,
        parse_roots_setting, root_for_path,
    },
    open_target::{load_board_files, open_target},
    paths::path_key,
    protocol::*,
    requests::*,
    send::{self, SendInput, Target},
    terminal_dialog::{self, Answer},
};

const HISTORY_CONCURRENCY: usize = 2;
const ORCA: &str = "orca";
const WORKSPACE: &str = "workspace";
const OLS: &str = "ols";
const OLS_GOALS: &str = "ols goals";
const LEDGER: &str = "ledger";
const LAUNCHERS: &str = "takt launchers";
const LAST_SNAPSHOT_SOURCE: &str = "last snapshot";

#[derive(Debug)]
pub enum BoardError {
    InvalidParams(&'static str),
    UnknownMethod,
    Cancelled,
    Adapter(AdapterError),
}
impl BoardError {
    pub fn code(&self) -> &'static str {
        match self {
            Self::InvalidParams(_) => "invalid_params",
            Self::UnknownMethod => "unknown_method",
            Self::Cancelled => "cancelled",
            Self::Adapter(_) => "failed",
        }
    }
}
impl fmt::Display for BoardError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::InvalidParams(message) => f.write_str(message),
            Self::UnknownMethod => f.write_str("Unknown method"),
            Self::Cancelled => f.write_str("Request cancelled"),
            Self::Adapter(error) => error.fmt(f),
        }
    }
}
impl std::error::Error for BoardError {}
impl From<AdapterError> for BoardError {
    fn from(error: AdapterError) -> Self {
        Self::Adapter(error)
    }
}

pub struct BoardOptions {
    pub home: PathBuf,
    pub ledger_dir: Option<String>,
    pub launcher_dir: Option<String>,
    pub now: Arc<dyn Fn() -> f64 + Send + Sync>,
    pub source_timeout_ms: u64,
    pub mcp_timeout_ms: u64,
    pub github_timeout_ms: u64,
}
impl BoardOptions {
    pub fn new(home: PathBuf) -> Self {
        Self {
            home,
            ledger_dir: None,
            launcher_dir: None,
            now: Arc::new(|| {
                SystemTime::now().duration_since(UNIX_EPOCH).map_or_else(
                    |error| -(error.duration().as_millis() as f64),
                    |duration| duration.as_millis() as f64,
                )
            }),
            source_timeout_ms: SOURCE_TIMEOUT,
            mcp_timeout_ms: SOURCE_TIMEOUT,
            github_timeout_ms: GITHUB_SOURCE_TIMEOUT,
        }
    }
}

type Errors = Arc<Mutex<Map<String, Value>>>;
type Accounts = Arc<Mutex<HashMap<String, Option<String>>>>;

struct RefreshState {
    completed_refreshes: u64,
    initialized: bool,
    roots: Vec<Root>,
    appearance: BoardAppearance,
    cleanup_days: f64,
    worktrees: Vec<Worktree>,
    workspaces: Vec<Workspace>,
    sessions: Vec<Session>,
    history_failures: Map<String, Value>,
    projects: Vec<TaktProject>,
    goals: Vec<OlsGoal>,
    ledgers: Vec<TaskLedger>,
    launchers: Vec<TaktLauncher>,
    ledger_activity: HashMap<String, LedgerActivity>,
    git: HashMap<String, GitStatus>,
    prs: HashMap<String, Vec<PullRequest>>,
}
impl Default for RefreshState {
    fn default() -> Self {
        Self {
            completed_refreshes: 0,
            initialized: false,
            roots: Vec::new(),
            appearance: BoardAppearance::App,
            cleanup_days: 7.0,
            worktrees: Vec::new(),
            workspaces: Vec::new(),
            sessions: Vec::new(),
            history_failures: Map::new(),
            projects: Vec::new(),
            goals: Vec::new(),
            ledgers: Vec::new(),
            launchers: Vec::new(),
            ledger_activity: HashMap::new(),
            git: HashMap::new(),
            prs: HashMap::new(),
        }
    }
}

#[derive(Default)]
struct Published {
    worktrees: Vec<Worktree>,
    projects: Vec<TaktProject>,
    snapshot: Option<Value>,
}
#[derive(Default)]
struct SnapshotWrite {
    signature: Option<String>,
    pending: Option<Value>,
    writing: bool,
}

impl SnapshotWrite {
    fn offer(&mut self, snapshot: Value) -> bool {
        let mut signature = snapshot.clone();
        signature["updatedAt"] = 0.into();
        let signature = signature.to_string();
        if self.signature.as_ref() == Some(&signature) {
            return false;
        }
        self.signature = Some(signature);
        self.pending = Some(snapshot);
        !std::mem::replace(&mut self.writing, true)
    }
}

struct RefreshTurn<'a> {
    state: MutexGuard<'a, RefreshState>,
    ready: &'a Condvar,
}

impl Deref for RefreshTurn<'_> {
    type Target = RefreshState;

    fn deref(&self) -> &Self::Target {
        &self.state
    }
}

impl DerefMut for RefreshTurn<'_> {
    fn deref_mut(&mut self) -> &mut Self::Target {
        &mut self.state
    }
}

impl Drop for RefreshTurn<'_> {
    fn drop(&mut self) {
        self.state.completed_refreshes += 1;
        self.ready.notify_all();
    }
}

struct SnapshotWriter<'a> {
    write: &'a Mutex<SnapshotWrite>,
    finished: &'a Condvar,
    armed: bool,
}

impl Drop for SnapshotWriter<'_> {
    fn drop(&mut self) {
        if self.armed {
            let mut state = recover(self.write.lock());
            state.signature = None;
            state.writing = false;
            self.finished.notify_all();
        }
    }
}

pub struct Board {
    host: Arc<dyn Host>,
    runner: Arc<dyn CommandRunner>,
    options: BoardOptions,
    refreshing: Mutex<RefreshState>,
    refresh_sequence: AtomicU64,
    refresh_ready: Condvar,
    published: RwLock<Published>,
    stored: Mutex<Option<Option<Value>>>,
    errors: Errors,
    accounts: Accounts,
    task_lists: Arc<TaskListCache>,
    memory: Mutex<Option<TileMemory>>,
    writing: Arc<(Mutex<SnapshotWrite>, Condvar)>,
}

fn set_error(errors: &mut Map<String, Value>, source: &str, message: Option<String>) {
    if let Some(message) = message.filter(|message| !message.is_empty()) {
        errors.insert(source.into(), Value::String(message));
    } else {
        errors.shift_remove(source);
    }
}

fn combine(messages: impl IntoIterator<Item = String>) -> Option<String> {
    let mut set = HashSet::new();
    let joined = messages
        .into_iter()
        .filter(|message| set.insert(message.clone()))
        .collect::<Vec<_>>()
        .join(" / ");
    (!joined.is_empty()).then_some(joined)
}

fn with_key(key: &str, message: String) -> String {
    if message.contains(key) {
        message
    } else {
        format!("{key}: {message}")
    }
}

fn unique<T: Clone + Eq + std::hash::Hash>(values: impl IntoIterator<Item = T>) -> Vec<T> {
    let mut seen = HashSet::new();
    values
        .into_iter()
        .filter(|value| seen.insert(value.clone()))
        .collect()
}

fn workspace_for<'a>(
    workspaces: &'a [Workspace],
    target: &WorkspaceRefresh,
) -> Option<&'a Workspace> {
    let id = target
        .workspace_list_id
        .as_ref()
        .or(target.workspace_id.as_ref());
    workspaces.iter().find(|ws| Some(&ws.id) == id).or_else(|| {
        target
            .path
            .as_deref()
            .filter(|path| !path.is_empty())
            .and_then(|path| {
                workspaces
                    .iter()
                    .find(|ws| path_key(&ws.path) == path_key(path))
            })
    })
}

fn local_host(id: &Option<Option<String>>) -> &str {
    id.as_ref().and_then(Option::as_deref).unwrap_or("local")
}

fn skipped_message(prefix: &str, mut skipped: Vec<String>) -> Option<String> {
    skipped.sort();
    (!skipped.is_empty()).then(|| format!("{prefix}: {}", skipped.join(", ")))
}

fn find_run<'a>(project: &'a TaktProject, path: &str, slug: &str) -> Option<&'a TaktTask> {
    if project.project_path != path {
        return None;
    }
    project
        .tasks
        .iter()
        .find(|task| task.run_slug.as_deref() == Some(slug))
}

fn dialog_terminal<'a>(params: &Value, worktrees: &'a [Worktree]) -> Result<&'a str, BoardError> {
    let invalid = || BoardError::InvalidParams("ボードにない Claude Code のターミナルです");
    let id = non_blank(&params["orcaSessionId"]).ok_or_else(invalid)?;
    worktrees
        .iter()
        .flat_map(|tree| &tree.agents)
        .find_map(|agent| {
            let terminal = agent.terminal_id.as_deref()?;
            (agent.orca_session_id.as_deref() == Some(id)
                && agent.agent.as_deref() == Some("claude")
                && agent.channel == Some(Channel::Terminal)
                && !trim(terminal).is_empty())
            .then_some(terminal)
        })
        .ok_or_else(invalid)
}

impl Board {
    pub fn new(host: Arc<dyn Host>, runner: Arc<dyn CommandRunner>, options: BoardOptions) -> Self {
        Self {
            host,
            runner,
            options,
            refreshing: Mutex::default(),
            refresh_sequence: AtomicU64::default(),
            refresh_ready: Condvar::new(),
            published: RwLock::default(),
            stored: Mutex::default(),
            errors: Arc::default(),
            accounts: Arc::default(),
            task_lists: Arc::default(),
            memory: Mutex::default(),
            writing: Arc::default(),
        }
    }

    pub fn validate(method: &str, params: &Value) -> Result<(), BoardError> {
        match method {
            SNAPSHOT => Self::scope(params).map(|_| ()),
            REFRESH_WORKSPACE => Self::target(params).map(|_| ()),
            LAST_SNAPSHOT | CONVERSATION | TAKT_STEPS | TILE_MEMORY | SAVE_TILE_NUMBERS
            | RENAME_TILE | SEND | READ_DIALOG | ANSWER_DIALOG | CHECK_BOARD_FILES
            | OPEN_TARGET => Ok(()),
            _ => Err(BoardError::UnknownMethod),
        }
    }

    fn scope(params: &Value) -> Result<SnapshotScope, BoardError> {
        match params["scope"].as_str() {
            Some("all") => Ok(SnapshotScope::All),
            Some("fast") => Ok(SnapshotScope::Fast),
            Some("slow") => Ok(SnapshotScope::Slow),
            _ => Err(BoardError::InvalidParams(
                "Expected a snapshot scope of all, fast or slow",
            )),
        }
    }
    fn target(params: &Value) -> Result<Option<WorkspaceRefresh>, BoardError> {
        if params.is_null() {
            return Ok(None);
        }
        serde_json::from_value(params.clone())
            .map(Some)
            .map_err(|_| BoardError::InvalidParams("Invalid workspace refresh"))
    }

    pub fn handle(
        &self,
        method: &str,
        params: &Value,
        cancelled: &AtomicBool,
    ) -> Result<Value, BoardError> {
        match method {
            SNAPSHOT => Ok(self.refresh(Self::scope(params)?, None)),
            REFRESH_WORKSPACE => Ok(self.refresh(SnapshotScope::Fast, Self::target(params)?)),
            LAST_SNAPSHOT => Ok(self.last_snapshot()),
            CONVERSATION => self.conversation(params, cancelled, read_pane_transcript),
            TAKT_STEPS => self.steps(params),
            SEND => self.send(params, cancelled),
            READ_DIALOG => self.read_dialog(params, cancelled),
            ANSWER_DIALOG => self.answer_dialog(params, cancelled),
            CHECK_BOARD_FILES => self.check_board_files(),
            OPEN_TARGET => self.open_board_target(params),
            TILE_MEMORY => Ok(self.change_memory(None::<fn(TileMemory) -> TileMemory>)),
            SAVE_TILE_NUMBERS => self.save_numbers(params),
            RENAME_TILE => self.rename_tile(params),
            _ => Err(BoardError::UnknownMethod),
        }
    }

    fn check_board_files(&self) -> Result<Value, BoardError> {
        let settings = self.host.settings_for_request(CHECK_BOARD_FILES)?;
        match load_board_files(&settings, &self.options.home) {
            Ok(_) => Ok(Value::Null),
            Err(message) => Ok(json!({"message": message})),
        }
    }

    fn open_board_target(&self, params: &Value) -> Result<Value, BoardError> {
        let workspaces = params["workspaces"]
            .as_array()
            .ok_or(BoardError::InvalidParams("ワークスペースの指定が無効です"))?;
        let settings = self.host.settings_for_request(OPEN_TARGET)?;
        Ok(match load_board_files(&settings, &self.options.home) {
            Ok(files) => open_target(workspaces, params["workspaceId"].as_str(), files),
            Err(message) => json!({"message": message}),
        })
    }

    fn fresh_worktrees(&self) -> AdapterResult<Vec<Worktree>> {
        let runner = Arc::clone(&self.runner);
        self.source(ORCA, move || list_worktrees(&*runner)).finish()
    }

    fn send(&self, params: &Value, cancelled: &AtomicBool) -> Result<Value, BoardError> {
        let input = SendInput::parse(params)?;
        let (previous_agent, previous_run) = {
            let published = recover(self.published.read());
            match &input.target {
                Target::Takt { path, slug } => {
                    let project = published
                        .projects
                        .iter()
                        .find(|project| project.project_path == *path);
                    if project.is_some_and(|project| project.pipeline.is_some()) {
                        return Ok(send::result(
                            "failed",
                            "takt-wt で動かしている実行には、ボードから指示を送れません",
                        ));
                    }
                    let run = project
                        .and_then(|project| find_run(project, path, slug))
                        .ok_or(send::NOT_ON_BOARD)?;
                    (None, Some(run.name.clone()))
                }
                target => {
                    let previous = published
                        .worktrees
                        .iter()
                        .find_map(|tree| {
                            let agent = tree.agents.iter().find(|agent| target.matches(agent))?;
                            Some((
                                tree.path.clone(),
                                local_host(&tree.host_id).to_owned(),
                                agent.orca_session_id.clone(),
                            ))
                        })
                        .ok_or(send::NOT_ON_BOARD)?;
                    (Some(previous), None)
                }
            }
        };

        let mut sending = false;
        let outcome = (|| -> Result<Value, BoardError> {
            check_cancelled(cancelled)?;
            match &input.target {
                Target::Takt { path, slug } => {
                    let runner = Arc::clone(&self.runner);
                    let owned_path = PathBuf::from(path);
                    let now = (self.options.now)();
                    let project = self
                        .source("takt", move || {
                            read_takt_project(&owned_path, now, &*runner, None)
                        })
                        .finish()?;
                    let run = project
                        .as_ref()
                        .and_then(|project| find_run(project, path, slug));
                    let Some(run) = run.filter(|run| {
                        run.kind == "running" && Some(&run.name) == previous_run.as_ref()
                    }) else {
                        return Ok(send::result("gone", send::GONE));
                    };
                    if run.worktree_path.as_deref().is_none_or(str::is_empty) {
                        return Ok(send::result(
                            "failed",
                            "TAKT のワークツリークローンがありません",
                        ));
                    }
                    check_cancelled(cancelled)?;
                    sending = true;
                    tell_run(
                        &*self.runner,
                        Path::new(path),
                        slug,
                        input.text,
                        self.options.mcp_timeout_ms,
                    )?;
                }
                Target::Agent {
                    channel,
                    session,
                    terminal,
                    ..
                } => {
                    let (path, host, previous_session) =
                        previous_agent.expect("validated agent target");
                    let trees = self.fresh_worktrees()?;
                    let agent = trees
                        .iter()
                        .find(|tree| tree.path == path && local_host(&tree.host_id) == host)
                        .and_then(|tree| {
                            tree.agents.iter().find(|agent| {
                                input.target.matches(agent)
                                    && agent.orca_session_id == previous_session
                            })
                        });
                    let Some(agent) = agent else {
                        return Ok(send::result("gone", send::GONE));
                    };
                    check_cancelled(cancelled)?;
                    match channel {
                        Channel::Terminal => {
                            sending = true;
                            let terminal = agent
                                .terminal_id
                                .as_deref()
                                .or(*terminal)
                                .expect("validated terminal target");
                            orca::send_to_terminal(&*self.runner, terminal, input.text)?;
                        }
                        Channel::Chat => {
                            if input.now && agent.state != AgentState::Working {
                                return Ok(send::result(
                                    "failed",
                                    "送り先は作業中ではありません。並ぶを選んでください",
                                ));
                            }
                            sending = true;
                            orca::send_to_chat(
                                &*self.runner,
                                session.expect("validated chat target"),
                                input.text,
                                input.now,
                            )?;
                        }
                    }
                }
            }
            Ok(send::result("accepted", "送信を受け付けました"))
        })();
        Ok(outcome.unwrap_or_else(|error| {
            let status = if sending
                && matches!(
                    error,
                    BoardError::Adapter(
                        AdapterError::SendOutcomeUnknown(_) | AdapterError::Timeout(_)
                    )
                ) {
                "unknown"
            } else {
                "failed"
            };
            send::result(status, &error.to_string())
        }))
    }

    fn read_dialog(&self, params: &Value, cancelled: &AtomicBool) -> Result<Value, BoardError> {
        let terminal =
            dialog_terminal(params, &recover(self.published.read()).worktrees)?.to_owned();
        check_cancelled(cancelled)?;
        let screen = orca::read_terminal_screen(&*self.runner, &terminal)?;
        Ok(wire(terminal_dialog::parse(&screen)))
    }

    fn answer_dialog(&self, params: &Value, cancelled: &AtomicBool) -> Result<Value, BoardError> {
        let invalid = || BoardError::InvalidParams("答えが無効です");
        let id = non_blank(&params["id"]).ok_or_else(invalid)?;
        let answer = Answer::parse(&params["answer"]).ok_or_else(invalid)?;
        dialog_terminal(params, &recover(self.published.read()).worktrees)?;
        let outcome = (|| {
            let trees = self.fresh_worktrees()?;
            let Ok(terminal) = dialog_terminal(params, &trees) else {
                return Ok(json!({"status": "failed", "message": send::GONE, "dialog": null}));
            };
            check_cancelled(cancelled)?;
            let screen = orca::read_terminal_screen(&*self.runner, terminal)?;
            let dialog = terminal_dialog::parse(&screen);
            let Some(current) = dialog.as_ref().filter(|dialog| dialog.id == id) else {
                return Ok(json!({"status": "changed", "dialog": dialog}));
            };
            let keys = answer
                .keys(current)
                .ok_or(BoardError::InvalidParams("その選択肢はありません"))?;
            check_cancelled(cancelled)?;
            orca::send_terminal_keys(&*self.runner, terminal, &keys)?;
            thread::sleep(Duration::from_millis(400));
            let screen = orca::read_terminal_screen(&*self.runner, terminal).unwrap_or_default();
            Ok(json!({"status": "sent", "dialog": terminal_dialog::parse(&screen)}))
        })();
        match outcome {
            Ok(value) => Ok(value),
            Err(error @ BoardError::InvalidParams(_)) => Err(error),
            Err(error) => {
                Ok(json!({"status": "failed", "message": error.to_string(), "dialog": null}))
            }
        }
    }

    fn record_error(&self, source: &str, message: Option<String>) {
        let mut locked_errors = recover(self.errors.lock());
        set_error(&mut locked_errors, source, message);
    }

    fn source<T: Send + 'static>(
        &self,
        name: &'static str,
        read: impl FnOnce() -> AdapterResult<T> + Send + 'static,
    ) -> Source<T> {
        Source::start(name, self.options.source_timeout_ms, read)
    }

    fn observed_source<T: Send + 'static>(
        &self,
        name: &'static str,
        read: impl FnOnce() -> AdapterResult<T> + Send + 'static,
    ) -> Source<T> {
        let errors = Arc::clone(&self.errors);
        Source::start_recording(
            name,
            self.options.source_timeout_ms,
            read,
            move |result| {
                let message = result.as_ref().err().map(ToString::to_string);
                let mut locked_errors = recover(errors.lock());
                set_error(&mut locked_errors, name, message);
            },
            |_| {},
        )
    }

    fn path_source<T: Send + 'static>(
        &self,
        name: &'static str,
        timeout_ms: u64,
        read: impl FnOnce() -> (T, Option<String>) + Send + 'static,
    ) -> Source<(T, Option<String>)> {
        let errors = Arc::clone(&self.errors);
        Source::start_recording(
            name,
            timeout_ms,
            move || Ok(read()),
            move |result| {
                let mut errors = recover(errors.lock());
                let message = match result {
                    Ok((_, message)) => {
                        errors.shift_remove(name);
                        message.clone()
                    }
                    Err(error) => Some(error.to_string()),
                };
                set_error(&mut errors, name, message);
            },
            |_| {},
        )
    }

    fn settle<T: Send + 'static>(&self, source: &str, job: Source<T>) -> Option<T> {
        match job.finish() {
            Ok(value) => {
                self.record_error(source, None);
                Some(value)
            }
            Err(error) => {
                self.record_error(source, Some(error.to_string()));
                None
            }
        }
    }

    fn load_settings(&self, state: &mut RefreshState) -> bool {
        let host = Arc::clone(&self.host);
        let job = self.source("settings", move || host.settings());
        let Some(settings) = self.settle("settings", job).filter(crate::js::truthy) else {
            return false;
        };
        let (roots, invalid) = parse_roots_setting(
            settings["roots"].as_str().unwrap_or_default(),
            &self.options.home.to_string_lossy(),
        );
        self.record_error(
            "settings",
            (!invalid.is_empty()).then(|| {
                format!(
                    "ルートの形式を確認してください（{} 行目）",
                    invalid
                        .iter()
                        .map(usize::to_string)
                        .collect::<Vec<_>>()
                        .join(", ")
                )
            }),
        );
        let changed = roots != state.roots;
        state.roots = roots;
        state.appearance = match settings["appearance"].as_str() {
            Some("light") => BoardAppearance::Light,
            Some("dark") => BoardAppearance::Dark,
            _ => BoardAppearance::App,
        };
        state.cleanup_days = settings["cleanupDays"]
            .as_f64()
            .filter(|days| days.fract() == 0.0 && *days >= 0.0)
            .unwrap_or(7.0);
        changed
    }

    fn update_workspaces(
        &self,
        state: &mut RefreshState,
        target: Option<&WorkspaceRefresh>,
        trees: Option<Vec<Worktree>>,
        spaces: Option<Vec<Workspace>>,
    ) -> (Vec<String>, bool, Vec<String>) {
        let before = target
            .and_then(|target| workspace_for(&state.workspaces, target))
            .cloned();
        let after = target
            .filter(|target| target.removed != Some(true))
            .and_then(|target| {
                spaces
                    .as_ref()
                    .and_then(|spaces| workspace_for(spaces, target))
            })
            .cloned();
        let requested_id = target.and_then(|target| {
            target
                .workspace_list_id
                .as_ref()
                .or(target.workspace_id.as_ref())
        });
        let removed = target.is_some_and(|target| target.removed == Some(true))
            || (spaces.is_some() && after.is_none() && before.is_some());
        let id = if removed {
            requested_id.or(before.as_ref().map(|ws| &ws.id))
        } else {
            after
                .as_ref()
                .or(before.as_ref())
                .map(|ws| &ws.id)
                .or(requested_id)
        };
        let path = after
            .as_ref()
            .or(before.as_ref())
            .map(|ws| ws.path.as_str())
            .or_else(|| target.and_then(|target| target.path.as_deref()));
        let spaces_read = spaces.is_some();
        if !removed && (target.is_none() || path.is_none_or(str::is_empty)) {
            if let Some(trees) = trees {
                state.worktrees = trees;
            }
            if let Some(spaces) = spaces {
                state.workspaces = spaces;
            }
        } else {
            let host = after
                .as_ref()
                .and_then(|ws| ws.host_id.as_ref().and_then(Option::as_deref))
                .or_else(|| {
                    before
                        .as_ref()
                        .and_then(|ws| ws.host_id.as_ref().and_then(Option::as_deref))
                })
                .unwrap_or("local");
            let matches = |item_path: &str, item_host: &str| {
                path.is_some_and(|path| path_key(item_path) == path_key(path)) && item_host == host
            };
            if trees.is_some() || removed {
                state
                    .worktrees
                    .retain(|tree| !matches(&tree.path, local_host(&tree.host_id)));
                if !removed {
                    state.worktrees.extend(
                        trees
                            .into_iter()
                            .flatten()
                            .filter(|tree| matches(&tree.path, local_host(&tree.host_id))),
                    );
                }
            }
            if spaces_read || removed {
                state.workspaces.retain(|ws| {
                    Some(&ws.id) != id
                        && before.as_ref().is_none_or(|before| before.id != ws.id)
                        && !matches(&ws.path, local_host(&ws.host_id))
                });
                if let Some(after) = &after {
                    state.workspaces.push(after.clone());
                }
            }
        }
        recover(self.published.write()).worktrees = state.worktrees.clone();
        let ids = if removed {
            Vec::new()
        } else if let Some(id) = id.filter(|id| !id.is_empty()) {
            vec![id.clone()]
        } else {
            state.workspaces.iter().map(|ws| ws.id.clone()).collect()
        };
        let prune = !removed && id.is_none_or(String::is_empty) && spaces_read;
        let invalidated = if removed {
            id.into_iter()
                .chain(before.as_ref().map(|ws| &ws.id))
                .cloned()
                .collect()
        } else if let Some((before, after)) = before.as_ref().zip(after.as_ref())
            && before.id != after.id
        {
            vec![before.id.clone()]
        } else {
            Vec::new()
        };
        (ids, prune, invalidated)
    }

    fn refresh_history(
        &self,
        state: &mut RefreshState,
        ids: &[String],
        prune: bool,
        invalidated: Vec<String>,
    ) {
        if prune {
            let present: HashSet<_> = ids.iter().collect();
            state.sessions.retain(|session| {
                session
                    .workspace_id
                    .as_ref()
                    .is_some_and(|id| id.as_ref().is_some_and(|id| present.contains(id)))
            });
            state.history_failures.retain(|id, _| present.contains(id));
        }
        let mut updated: HashSet<_> = invalidated.into_iter().collect();
        for id in &updated {
            state.history_failures.shift_remove(id);
        }
        let mut fresh = Vec::new();
        for batch in ids.chunks(HISTORY_CONCURRENCY) {
            let jobs: Vec<_> = batch
                .iter()
                .map(|id| {
                    let host = Arc::clone(&self.host);
                    let id = id.clone();
                    self.source("history", move || list_sessions(&*host, &id))
                })
                .collect();
            for (id, result) in batch.iter().zip(jobs.into_iter().map(Source::finish)) {
                match result {
                    Ok((sessions, _)) => {
                        state.history_failures.shift_remove(id);
                        updated.insert(id.clone());
                        fresh.extend(sessions);
                    }
                    Err(error) => {
                        state
                            .history_failures
                            .insert(id.clone(), Value::String(error.to_string()));
                    }
                }
            }
        }
        state.sessions.retain(|session| {
            !updated.contains(
                session
                    .workspace_id
                    .as_ref()
                    .and_then(Option::as_deref)
                    .unwrap_or_default(),
            )
        });
        state.sessions.extend(fresh);
        self.record_error(
            "history",
            combine(
                state
                    .history_failures
                    .values()
                    .filter_map(Value::as_str)
                    .map(str::to_owned),
            ),
        );
    }

    fn refresh_fast(&self, state: &mut RefreshState, target: Option<&WorkspaceRefresh>) {
        let runner = Arc::clone(&self.runner);
        let trees = self.observed_source(ORCA, move || list_worktrees(&*runner));
        let host = Arc::clone(&self.host);
        let spaces = self.observed_source(WORKSPACE, move || list_workspaces(&*host));
        let goals = target.is_none().then(|| {
            let home = self.options.home.clone();
            let errors = Arc::clone(&self.errors);
            let late_errors = Arc::clone(&self.errors);
            Source::start_recording(
                OLS,
                self.options.source_timeout_ms,
                move || {
                    let mut skipped = Vec::new();
                    let goals = list_goals(&home, |gid, _| skipped.push(gid.into()))?;
                    Ok((goals, skipped_message("読めないゴールを省いた", skipped)))
                },
                move |result| {
                    let mut errors = recover(errors.lock());
                    if let Ok((_, skipped)) = result {
                        set_error(&mut errors, OLS_GOALS, skipped.clone());
                    }
                    set_error(
                        &mut errors,
                        OLS,
                        result.as_ref().err().map(ToString::to_string),
                    );
                },
                move |(_, skipped)| {
                    let mut locked_errors = recover(late_errors.lock());
                    set_error(&mut locked_errors, OLS_GOALS, skipped);
                },
            )
        });
        let home = self.options.home.clone();
        let override_dir = self.options.ledger_dir.clone();
        let ledgers = self.observed_source(LEDGER, move || {
            let mut skipped = Vec::new();
            let ledgers = list_ledgers(&home, override_dir.as_deref(), |file, _| {
                skipped.push(file.into())
            })?;
            Ok((ledgers, skipped))
        });
        let home = self.options.home.clone();
        let override_dir = self.options.launcher_dir.clone();
        let launchers = self.observed_source(LAUNCHERS, move || {
            let mut skipped = Vec::new();
            let launchers = list_launchers(&home, override_dir.as_deref(), |file, _| {
                skipped.push(file.into())
            })?;
            Ok((launchers, skipped))
        });
        let (ids, prune, invalidated) =
            self.update_workspaces(state, target, trees.finish().ok(), spaces.finish().ok());
        let (goals, ledgers, launchers) = thread::scope(|scope| {
            scope.spawn(|| self.refresh_history(state, &ids, prune, invalidated));
            (
                goals.and_then(|job| job.finish().ok()),
                ledgers.finish().ok(),
                launchers.finish().ok(),
            )
        });
        if let Some((goals, _)) = goals {
            state.goals = goals;
        }
        if let Some((ledgers, skipped)) = ledgers {
            state.ledgers = ledgers;
            self.record_error(LEDGER, skipped_message("読めない台帳を省いた", skipped));
        }
        if let Some((launchers, skipped)) = launchers {
            state.launchers = launchers;
            self.record_error(
                LAUNCHERS,
                skipped_message("読めない起動元の記録を省いた", skipped),
            );
        }
    }

    fn refresh(&self, mut scope: SnapshotScope, mut target: Option<WorkspaceRefresh>) -> Value {
        let sequence = self.refresh_sequence.fetch_add(1, Ordering::Relaxed);
        let state = recover(
            self.refresh_ready
                .wait_while(recover(self.refreshing.lock()), |state| {
                    state.completed_refreshes != sequence
                }),
        );
        let mut turn = RefreshTurn {
            state,
            ready: &self.refresh_ready,
        };
        let state = &mut *turn;
        if self.load_settings(state) || !state.initialized {
            scope = SnapshotScope::All;
            target = None;
        }
        let fast = scope != SnapshotScope::Slow;
        let slow = scope != SnapshotScope::Fast;
        if fast {
            self.refresh_fast(state, target.as_ref());
        }
        let local: Vec<_> = state
            .worktrees
            .iter()
            .filter(|tree| {
                !tree.repo.is_empty()
                    && matches!(local_host(&tree.host_id), "" | "local")
                    && root_for_path(&state.roots, &tree.path).is_some()
            })
            .collect();
        let ledger_path_order = unique(
            state
                .ledgers
                .iter()
                .map(|ledger| path_key(&ledger.worktree_path).to_owned()),
        );
        let ledger_paths = ledger_path_order.iter().cloned().collect();
        let worktree_paths = unique(
            local
                .iter()
                .filter(|tree| tree.kind == WorktreeKind::Git)
                .map(|tree| path_key(&tree.path).to_owned())
                .chain(
                    ledger_path_order
                        .into_iter()
                        .filter(|path| root_for_path(&state.roots, path).is_some()),
                ),
        );
        let now = (self.options.now)();
        let projects = (fast && target.is_none()).then(|| {
            let paths = unique(
                state
                    .roots
                    .iter()
                    .map(|root| path_key(&root.path).to_owned())
                    .chain(local.iter().map(|tree| path_key(&tree.path).to_owned())),
            );
            let runner = Arc::clone(&self.runner);
            let cache = Arc::clone(&self.task_lists);
            let previous = state
                .projects
                .iter()
                .map(|p| (path_key(&p.project_path).to_owned(), p.clone()))
                .collect::<HashMap<_, _>>();
            let read_paths = paths.clone();
            let job = self.path_source("takt", self.options.source_timeout_ms, move || {
                read_by_path(read_paths, move |path| {
                    let path = std::path::Path::new(path);
                    read_takt_project(path, now, &*runner, Some(&cache))?.map_or_else(
                        || read_pipeline_runs(path, now),
                        |project| Ok(Some(project)),
                    )
                })
            });
            (paths, previous, job)
        });
        let git = slow.then(|| {
            let runner = Arc::clone(&self.runner);
            let paths = worktree_paths.clone();
            self.path_source("git", self.options.source_timeout_ms, move || {
                read_by_path(paths, move |path| read_git_status(path.as_ref(), &*runner))
            })
        });
        let prs = slow.then(|| {
            let roots = state.roots.clone();
            let paths = worktree_paths.clone();
            let runner = Arc::clone(&self.runner);
            let accounts = Arc::clone(&self.accounts);
            self.path_source("github", self.options.github_timeout_ms, move || {
                read_github(paths, &roots, runner, accounts)
            })
        });
        if let Some((paths, previous, projects)) = projects {
            let (values, _) = projects.finish().unwrap_or_default();
            state.projects = paths
                .into_iter()
                .filter_map(|path| {
                    values
                        .get(&path)
                        .cloned()
                        .unwrap_or_else(|| previous.get(&path).cloned())
                })
                .collect();
        }
        if let Some(git) = git {
            let (values, _) = git.finish().unwrap_or_default();
            state.git = values;
        }
        if let Some(prs) = prs {
            state.prs.retain(|path, _| worktree_paths.contains(path));
            let (values, _) = prs.finish().unwrap_or_default();
            state.prs.extend(values);
        }
        state.initialized = true;
        let rows = build_tasks(&TaskInputs {
            roots: &state.roots,
            worktrees: &state.worktrees,
            workspaces: &state.workspaces,
            sessions: &state.sessions,
            takt_projects: &state.projects,
            goals: &state.goals,
            ledgers: &state.ledgers,
            launchers: &state.launchers,
            ledger_activity: &state.ledger_activity,
            prs_by_path: &state.prs,
            git_by_path: &state.git,
            now,
        });
        state.ledger_activity =
            observe_ledger_activity(&state.ledger_activity, &rows, &ledger_paths);
        let updated_at = (self.options.now)();
        let (tiles, pinned, groups) = group_and_sort(rows, updated_at, state.cleanup_days);
        let errors = recover(self.errors.lock())
            .iter()
            .map(|(source, message)| AdapterErrorEntry {
                source: source.clone(),
                message: message
                    .as_str()
                    .expect("adapter error has a message")
                    .into(),
            })
            .collect();
        let snapshot = wire(BoardSnapshot {
            tiles,
            pinned,
            groups,
            roots: state.roots.clone(),
            appearance: state.appearance,
            updated_at,
            errors,
        });
        {
            let mut published = recover(self.published.write());
            published.projects = state.projects.clone();
            published.snapshot = Some(snapshot.clone());
        }
        self.keep_snapshot(snapshot.clone());
        snapshot
    }

    fn last_snapshot(&self) -> Value {
        if let Some(snapshot) = &recover(self.published.read()).snapshot {
            return snapshot.clone();
        }
        let mut stored = recover(self.stored.lock());
        stored
            .get_or_insert_with(|| {
                read_last_snapshot(&last_snapshot_path(&self.options.home))
                    .ok()
                    .flatten()
            })
            .clone()
            .unwrap_or(Value::Null)
    }

    fn keep_snapshot(&self, snapshot: Value) {
        let (write, _) = &*self.writing;
        let mut state = recover(write.lock());
        if !state.offer(snapshot) {
            return;
        }
        drop(state);
        let writing = Arc::clone(&self.writing);
        let errors = Arc::clone(&self.errors);
        let path = last_snapshot_path(&self.options.home);
        thread::spawn(move || {
            let (write, finished) = &*writing;
            let mut writer = SnapshotWriter {
                write,
                finished,
                armed: true,
            };
            loop {
                let mut state = recover(write.lock());
                let Some(snapshot) = state.pending.take() else {
                    // Clear the flag while holding the lock so a new offer cannot be lost.
                    state.writing = false;
                    finished.notify_all();
                    writer.armed = false;
                    return;
                };
                drop(state);
                let result = write_last_snapshot(&path, &snapshot);
                if result.is_err() {
                    recover(write.lock()).signature = None;
                }
                let mut locked_errors = recover(errors.lock());
                set_error(
                    &mut locked_errors,
                    LAST_SNAPSHOT_SOURCE,
                    result
                        .err()
                        .map(|error| format!("前回の値をファイルに残せませんでした: {error}")),
                );
            }
        });
    }

    pub fn flush(&self) {
        let (write, finished) = &*self.writing;
        drop(recover(
            finished.wait_while(recover(write.lock()), |state| state.writing),
        ));
    }

    fn conversation(
        &self,
        params: &Value,
        cancelled: &AtomicBool,
        read_transcript: impl FnOnce(&Path, &str, usize) -> std::io::Result<Option<Conversation>>,
    ) -> Result<Value, BoardError> {
        let invalid = || BoardError::InvalidParams("会話の送り先または取得件数が無効です");
        let id = non_blank(&params["orcaSessionId"]).ok_or_else(invalid)?;
        let limit = params["limit"]
            .as_f64()
            .filter(|limit| {
                limit.fract() == 0.0 && (1.0..=MAX_CONVERSATION_MESSAGES as f64).contains(limit)
            })
            .ok_or_else(invalid)? as usize;
        let agent = recover(self.published.read())
            .worktrees
            .iter()
            .flat_map(|tree| &tree.agents)
            .find(|agent| agent.orca_session_id.as_deref() == Some(id))
            .cloned()
            .ok_or_else(invalid)?;
        check_cancelled(cancelled)?;
        if agent.agent.as_deref() == Some("claude")
            && let Some(pane) = agent.pane_key.as_deref().filter(|pane| !pane.is_empty())
        {
            let transcript = read_transcript(&self.options.home, pane, limit);
            check_cancelled(cancelled)?;
            if let Ok(Some(conversation)) = transcript {
                return Ok(wire(conversation));
            }
        }
        let mut conversation = orca::read_conversation(id, limit, &*self.runner)?;
        conversation.source = Some(ConversationSource::Orca);
        Ok(wire(conversation))
    }

    fn steps(&self, params: &Value) -> Result<Value, BoardError> {
        let invalid = || BoardError::InvalidParams("ボードにない TAKT の実行です");
        let path = non_blank(&params["projectPath"]).ok_or_else(invalid)?;
        let slug = non_blank(&params["runSlug"]).ok_or_else(invalid)?;
        let run = recover(self.published.read())
            .projects
            .iter()
            .find_map(|project| find_run(project, path, slug))
            .and_then(|task| task.run_path.clone())
            .filter(|path| !path.is_empty())
            .ok_or_else(invalid)?;
        Ok(wire(read_step_log(run.as_ref())?))
    }

    fn change_memory(&self, change: Option<impl FnOnce(TileMemory) -> TileMemory>) -> Value {
        let path = tile_memory_path(&self.options.home);
        let mut memory = recover(self.memory.lock());
        let current = memory
            .get_or_insert_with(|| read_tile_memory(&path).unwrap_or_else(|_| empty_tile_memory()));
        if let Some(change) = change {
            *current = change(std::mem::replace(current, empty_tile_memory()));
            if let Err(error) = write_tile_memory(&path, current) {
                eprintln!("tile memory: {error}");
            }
        }
        wire(current)
    }

    fn save_numbers(&self, params: &Value) -> Result<Value, BoardError> {
        let invalid = || BoardError::InvalidParams("タイルの番号が無効です");
        let view = params["view"]
            .as_str()
            .filter(|view| view.encode_utf16().count() <= 2000)
            .ok_or_else(invalid)?;
        let entries = clean_number_entries(&params["numbers"]).ok_or_else(invalid)?;
        self.change_memory(Some(|mut memory: TileMemory| {
            memory.numbers.insert(view.into(), wire(entries));
            trim_tile_memory(memory, Some(view))
        }));
        Ok(Value::Null)
    }

    fn rename_tile(&self, params: &Value) -> Result<Value, BoardError> {
        let invalid = || BoardError::InvalidParams("タイルの名前が無効です");
        let key = non_blank(&params["key"])
            .filter(|key| key.encode_utf16().count() <= 500)
            .ok_or_else(invalid)?;
        let name = params
            .get("name")
            .filter(|name| name.is_null() || name.is_string())
            .ok_or_else(invalid)?;
        let name = clean_tile_name(name);
        let changed = self.change_memory(Some(|mut memory: TileMemory| {
            if let Some(name) = name {
                memory.names.insert(
                    key.into(),
                    wire(TileName {
                        name,
                        saved_at: (self.options.now)(),
                    }),
                );
            } else {
                memory.names.shift_remove(key);
            }
            trim_tile_memory(memory, None)
        }));
        Ok(changed["names"][key]["name"].clone())
    }
}

fn check_cancelled(cancelled: &AtomicBool) -> Result<(), BoardError> {
    if cancelled.load(Ordering::Acquire) {
        Err(BoardError::Cancelled)
    } else {
        Ok(())
    }
}

fn read_by_path<T: Send + 'static>(
    paths: Vec<String>,
    read: impl Fn(&str) -> AdapterResult<T> + Send + Sync + 'static,
) -> (HashMap<String, T>, Option<String>) {
    let read = Arc::new(read);
    let jobs: Vec<_> = paths
        .into_iter()
        .map(|path| {
            let read = Arc::clone(&read);
            let key = path.clone();
            (path, thread::spawn(move || read(&key)))
        })
        .collect();
    let mut values = HashMap::new();
    let mut errors = Vec::new();
    for (path, job) in jobs {
        match job.join().expect("adapter read panicked") {
            Ok(value) => {
                values.insert(path, value);
            }
            Err(error) => errors.push(with_key(&path, error.to_string())),
        }
    }
    (values, combine(errors))
}

fn read_github(
    paths: Vec<String>,
    roots: &[Root],
    runner: Arc<dyn CommandRunner>,
    accounts: Accounts,
) -> (HashMap<String, Vec<PullRequest>>, Option<String>) {
    let jobs: Vec<_> = paths
        .into_iter()
        .map(|path| {
            let runner = Arc::clone(&runner);
            let key = path.clone();
            (
                path,
                thread::spawn(move || read_github_repository(key.as_ref(), &*runner)),
            )
        })
        .collect();
    let mut repo_paths = Vec::new();
    let mut folders = HashMap::<String, Vec<Option<String>>>::new();
    let mut repo_errors = Vec::new();
    let mut order = Vec::new();
    for (path, job) in jobs {
        match job.join().expect("git config panicked") {
            Ok(Some(repo)) => {
                if !folders.contains_key(&repo) {
                    order.push(repo.clone());
                }
                folders
                    .entry(repo.clone())
                    .or_default()
                    .push(root_for_path(roots, &path).and_then(|root| root.gh_config_dir.clone()));
                repo_paths.push((path, Some(repo)));
            }
            Ok(None) => repo_paths.push((path, None)),
            Err(error) => repo_errors.push(error.to_string()),
        }
    }
    let jobs: Vec<_> = order
        .into_iter()
        .map(|repo| {
            let runner = Arc::clone(&runner);
            let accounts = Arc::clone(&accounts);
            let previous = recover(accounts.lock()).get(&repo).cloned();
            let preferred = folders.remove(&repo).unwrap_or_default();
            let folders = unique(
                previous
                    .into_iter()
                    .chain(preferred)
                    .chain(std::iter::once(None))
                    .chain(
                        roots
                            .iter()
                            .filter_map(|root| root.gh_config_dir.clone().map(Some)),
                    ),
            );
            let key = repo.clone();
            (
                repo,
                thread::spawn(move || {
                    let mut first = None;
                    for folder in folders {
                        match list_pull_requests(&key, folder.as_deref(), &*runner) {
                            Ok(prs) => {
                                recover(accounts.lock()).insert(key, folder);
                                return Ok(prs);
                            }
                            Err(error) => {
                                let timeout = matches!(error, AdapterError::Timeout(_));
                                first.get_or_insert(error);
                                if timeout {
                                    break;
                                }
                            }
                        }
                    }
                    Err(format!(
                        "{key}: {}",
                        first.expect("default gh account is tried")
                    ))
                }),
            )
        })
        .collect();
    let mut prs = HashMap::new();
    let mut errors = Vec::new();
    for (repo, job) in jobs {
        match job.join().expect("GitHub read panicked") {
            Ok(values) => {
                prs.insert(repo, values);
            }
            Err(error) => errors.push(error),
        }
    }
    let by_path = repo_paths
        .into_iter()
        .filter_map(|(path, repo)| match repo {
            Some(repo) => prs.get(&repo).cloned().map(|prs| (path, prs)),
            None => Some((path, Vec::new())),
        })
        .collect();
    let error = [combine(repo_errors), combine(errors)]
        .into_iter()
        .flatten()
        .collect::<Vec<_>>()
        .join(" / ");
    (by_path, (!error.is_empty()).then_some(error))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::adapters::exec::{CommandCompletion, CommandOptions};
    use serde_json::json;
    use std::sync::mpsc;
    use std::time::{Duration, Instant};

    #[test]
    fn fast_refresh_and_snapshot_failure_follow_their_completion_order() {
        verify_snapshot_error_order(SnapshotScope::Fast, false);
        verify_snapshot_error_order(SnapshotScope::Fast, true);
    }

    #[test]
    fn slow_refresh_records_git_failure_before_an_overlapping_snapshot_failure() {
        verify_snapshot_error_order(SnapshotScope::Slow, false);
    }

    fn verify_snapshot_error_order(scope: SnapshotScope, save_first: bool) {
        const ROOTS: &str = "example | work | /example/project";
        const WAIT: Duration = Duration::from_secs(5);

        struct FailingWorkspace(Mutex<mpsc::Receiver<()>>);
        impl Host for FailingWorkspace {
            fn settings(&self) -> AdapterResult<Value> {
                Ok(json!({"roots": ROOTS}))
            }

            fn workspace_list(&self) -> AdapterResult<Value> {
                self.0.lock().unwrap().recv_timeout(WAIT).unwrap();
                Err(AdapterError::Host("workspace failed".into()))
            }

            fn list_sessions(&self, _: &str) -> AdapterResult<Value> {
                panic!("no workspaces to read")
            }
        }

        struct BlockedRunner {
            started: mpsc::Sender<()>,
            release: Mutex<mpsc::Receiver<()>>,
        }
        impl CommandRunner for BlockedRunner {
            fn start(
                &self,
                file: &str,
                args: &[&str],
                _: &CommandOptions,
                complete: CommandCompletion,
            ) {
                let result = match (file, args) {
                    ("git", ["--no-optional-locks", ..]) => {
                        Err(AdapterError::Host("git status failed".into()))
                    }
                    ("git", ["config", "--get", "remote.origin.url"]) => {
                        self.started.send(()).unwrap();
                        self.release.lock().unwrap().recv_timeout(WAIT).unwrap();
                        Ok("".into())
                    }
                    ("orca", ["worktree", "ps", "--json"]) => {
                        self.started.send(()).unwrap();
                        self.release.lock().unwrap().recv_timeout(WAIT).unwrap();
                        Ok(r#"{"result":{"worktrees":[]}}"#.into())
                    }
                    _ => panic!("unexpected command: {file} {args:?}"),
                };
                complete(result);
            }
        }

        let temp = crate::adapters::files::private_temp_dir(&std::env::temp_dir()).unwrap();
        // The writer cannot replace a directory with the snapshot file.
        std::fs::create_dir_all(last_snapshot_path(&temp)).unwrap();
        let (resume_workspace, workspace) = mpsc::channel();
        let (started, running) = mpsc::channel();
        let (release, blocked) = mpsc::channel();
        let board = Board::new(
            Arc::new(FailingWorkspace(Mutex::new(workspace))),
            Arc::new(BlockedRunner {
                started,
                release: Mutex::new(blocked),
            }),
            BoardOptions::new(temp.clone()),
        );
        let source = match scope {
            SnapshotScope::Slow => "git",
            _ => WORKSPACE,
        };
        {
            let mut state = board.refreshing.lock().unwrap();
            state.initialized = true;
            state.roots = parse_roots_setting(ROOTS, "").0;
            state.worktrees = serde_json::from_value(json!([{
                "repo": "project", "displayName": "project", "path": "/example/project",
                "kind": "git", "agents": []
            }]))
            .unwrap();
        }

        thread::scope(|threads| {
            let refresh = threads.spawn(|| board.refresh(scope, None));
            running.recv_timeout(WAIT).unwrap();
            let fail_save = || {
                board.keep_snapshot(json!({"updatedAt": 1, "tiles": []}));
                board.flush();
                assert!(
                    board
                        .errors
                        .lock()
                        .unwrap()
                        .contains_key(LAST_SNAPSHOT_SOURCE)
                );
            };
            if save_first {
                fail_save();
            }
            resume_workspace.send(()).unwrap();
            let deadline = Instant::now() + Duration::from_secs(2);
            loop {
                if board.errors.lock().unwrap().contains_key(source) {
                    break;
                }
                assert!(
                    Instant::now() < deadline,
                    "{source} was not recorded while the other source was blocked"
                );
                thread::sleep(Duration::from_millis(1));
            }
            if !save_first {
                fail_save();
            }
            release.send(()).unwrap();
            let snapshot = refresh.join().unwrap();
            let expected = if save_first {
                [LAST_SNAPSHOT_SOURCE, source]
            } else {
                [source, LAST_SNAPSHOT_SOURCE]
            };
            let sources: Vec<_> = snapshot["errors"]
                .as_array()
                .unwrap()
                .iter()
                .map(|error| error["source"].as_str().unwrap())
                .collect();
            assert_eq!(sources, expected);
        });
        board.flush();
        std::fs::remove_dir_all(temp).unwrap();
    }

    #[test]
    fn a_running_snapshot_write_keeps_only_the_latest_distinct_waiting_value() {
        let mut write = SnapshotWrite::default();
        assert!(write.offer(json!({"updatedAt":1,"tiles":["first"]})));
        assert_eq!(write.pending.take().unwrap()["tiles"], json!(["first"]));
        assert!(!write.offer(json!({"updatedAt":2,"tiles":["second"]})));
        assert!(!write.offer(json!({"updatedAt":3,"tiles":["third"]})));
        assert!(!write.offer(json!({"updatedAt":4,"tiles":["third"]})));
        let waiting = write.pending.take().unwrap();
        assert_eq!(waiting, json!({"updatedAt":3,"tiles":["third"]}));
        assert!(write.pending.is_none());
    }

    struct EmptyOrca;

    impl CommandRunner for EmptyOrca {
        fn start(
            &self,
            file: &str,
            args: &[&str],
            _: &CommandOptions,
            complete: CommandCompletion,
        ) {
            assert_eq!(
                (file, args),
                ("orca", ["worktree", "ps", "--json"].as_slice())
            );
            complete(Ok(r#"{"result":{"worktrees":[]}}"#.into()));
        }
    }

    struct GatedHistory {
        started: mpsc::Sender<String>,
        gates: Mutex<HashMap<String, mpsc::Receiver<()>>>,
    }

    impl Host for GatedHistory {
        fn settings(&self) -> AdapterResult<Value> {
            Ok(json!({}))
        }

        fn workspace_list(&self) -> AdapterResult<Value> {
            Ok(
                json!({"workspaces":[{"id":"one","path":"/one"},{"id":"two","path":"/two"},{"id":"three","path":"/three"}]}),
            )
        }

        fn list_sessions(&self, workspace_id: &str) -> AdapterResult<Value> {
            let gate = self.gates.lock().unwrap().remove(workspace_id).unwrap();
            self.started.send(workspace_id.into()).unwrap();
            gate.recv_timeout(Duration::from_secs(5)).unwrap();
            Ok(json!({"sessions":[]}))
        }
    }

    #[test]
    fn conversation_checks_cancellation_after_transcript_before_return_or_fallback() {
        struct AgentRead(Mutex<Vec<Vec<String>>>);
        impl CommandRunner for AgentRead {
            fn start(
                &self,
                file: &str,
                args: &[&str],
                _: &CommandOptions,
                complete: CommandCompletion,
            ) {
                assert_eq!(file, "orca");
                self.0
                    .lock()
                    .unwrap()
                    .push(args.iter().map(|arg| (*arg).to_owned()).collect());
                complete(Ok(r#"{"result":{"entries":[]}}"#.into()));
            }
        }

        let (started, _) = mpsc::channel();
        let runner = Arc::new(AgentRead(Mutex::default()));
        let board = Board::new(
            Arc::new(GatedHistory {
                started,
                gates: Mutex::default(),
            }),
            runner.clone(),
            BoardOptions::new(PathBuf::from("/example")),
        );
        board.published.write().unwrap().worktrees = serde_json::from_value(json!([{
            "repo":"project","displayName":"project","path":"/example/project","kind":"folder",
            "agents":[{"agent":"claude","state":"working","orcaSessionId":"session","paneKey":"pane"}]
        }]))
        .unwrap();
        let params = json!({"orcaSessionId":"session","limit":3});
        let cancelled = AtomicBool::new(true);
        assert!(matches!(
            board.handle(CONVERSATION, &params, &cancelled),
            Err(BoardError::Cancelled)
        ));
        assert!(matches!(
            board.conversation(&params, &cancelled, |_, _, _| panic!(
                "cancelled before read"
            )),
            Err(BoardError::Cancelled)
        ));
        let transcript = Conversation {
            entries: vec![],
            items: vec![],
            state: Some("working".into()),
            limited: false,
            source: Some(ConversationSource::Transcript),
            activity: None,
        };
        for result in [None, Some(transcript.clone())] {
            cancelled.store(false, Ordering::Release);
            assert!(matches!(
                board.conversation(&params, &cancelled, |_, pane, limit| {
                    assert_eq!((pane, limit), ("pane", 3));
                    cancelled.store(true, Ordering::Release);
                    Ok(result)
                }),
                Err(BoardError::Cancelled)
            ));
        }
        assert!(runner.0.lock().unwrap().is_empty());
        cancelled.store(false, Ordering::Release);
        let value = board
            .conversation(&params, &cancelled, |_, _, _| Ok(Some(transcript)))
            .unwrap();
        assert_eq!(value["source"], "transcript");
        assert_eq!(value["state"], "working");
        assert!(runner.0.lock().unwrap().is_empty());
        let value = board
            .conversation(&params, &cancelled, |_, _, _| Ok(None))
            .unwrap();
        assert_eq!(value["source"], "orca");
        assert_eq!(
            *runner.0.lock().unwrap(),
            [[
                "agent",
                "read",
                "orca_session_id:session",
                "--limit",
                "3",
                "--json"
            ]]
        );
    }

    #[test]
    fn refresh_waits_for_both_history_requests_before_scheduling_the_next_batch() {
        let home = crate::adapters::files::private_temp_dir(&std::env::temp_dir()).unwrap();
        let (started, seen) = mpsc::channel();
        let (release, gates): (Vec<_>, _) = ["one", "two", "three"]
            .into_iter()
            .map(|id| {
                let (send, receive) = mpsc::channel();
                (send, (id.to_owned(), receive))
            })
            .unzip();
        let board = Board::new(
            Arc::new(GatedHistory {
                started,
                gates: Mutex::new(gates),
            }),
            Arc::new(EmptyOrca),
            BoardOptions::new(home.clone()),
        );
        thread::scope(|scope| {
            let snapshot = scope.spawn(|| {
                board
                    .handle(SNAPSHOT, &json!({"scope":"all"}), &AtomicBool::new(false))
                    .unwrap()
            });
            let started = || seen.recv_timeout(Duration::from_secs(5)).unwrap();
            let batch = HashSet::from([started(), started()]);
            assert_eq!(batch, HashSet::from(["one".into(), "two".into()]));
            assert!(seen.recv_timeout(Duration::from_millis(30)).is_err());
            release[0].send(()).unwrap();
            assert!(seen.recv_timeout(Duration::from_millis(30)).is_err());
            release[1].send(()).unwrap();
            assert_eq!(started(), "three");
            release[2].send(()).unwrap();
            assert_eq!(snapshot.join().unwrap()["errors"], json!([]));
        });
        board.flush();
        std::fs::remove_dir_all(home).unwrap();
    }
}

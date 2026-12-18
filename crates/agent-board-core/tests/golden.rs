mod support;

use std::collections::{BTreeMap, HashMap, HashSet, VecDeque};
use std::fs;
use std::os::unix::fs::{PermissionsExt, symlink};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};

use agent_board_core::{
    Board, BoardOptions, Host, SystemRunner,
    adapters::{
        exec::{
            AdapterError, AdapterResult, CommandCompletion, CommandOptions, CommandRunner,
            ExitCode, PipedProcess,
        },
        git, github, host, ledger, ols, orca, snapshot_store, takt, takt_launchers, tile_memory,
        transcript,
    },
    model::{self, LedgerActivity, RunMeta, TaskInputs},
    protocol::*,
    row_state::classify_row,
};
use serde::Serialize;
use serde::de::DeserializeOwned;
use serde_json::{Map, Value, json};
use support::Temp;

const NOW: u64 = 1768435200000;

fn decode<T: DeserializeOwned>(value: &Value) -> T {
    serde_json::from_value(value.clone())
        .unwrap_or_else(|error| panic!("Invalid fixture data {value}: {error}"))
}

fn string(value: &Value) -> &str {
    value
        .as_str()
        .unwrap_or_else(|| panic!("Expected a fixture string, found {value}"))
}
fn number(value: &Value) -> f64 {
    value.as_f64().expect("fixture number")
}
fn slice(value: &Value) -> &[Value] {
    value.as_array().map(Vec::as_slice).unwrap_or_default()
}

fn result<T: Serialize>(value: T) -> AdapterResult<Value> {
    Ok(serde_json::to_value(value).unwrap())
}

fn error_value(error: AdapterError) -> Value {
    let mut value = json!({"name":error.name(),"message":error.to_string()});
    if let AdapterError::Command { code, stdout, .. } = error {
        value["code"] = match code {
            Some(ExitCode::Number(code)) => json!(code),
            Some(ExitCode::Name(code)) => json!(code),
            None => Value::Null,
        };
        if let Some(stdout) = stdout {
            value["stdout"] = if stdout.len() > 1024 {
                json!({"length":stdout.len()})
            } else {
                json!(stdout)
            };
        }
    }
    value
}

fn apply_files(base: &Path, files: &Value) {
    for (name, entry) in files.as_object().into_iter().flatten() {
        let destination = base.join(name);
        if entry.is_null() {
            if let Ok(metadata) = fs::symlink_metadata(&destination) {
                if metadata.is_dir() {
                    fs::remove_dir_all(destination).unwrap();
                } else {
                    fs::remove_file(destination).unwrap();
                }
            }
        } else if entry["directory"] == true {
            fs::create_dir_all(destination).unwrap();
        } else {
            fs::create_dir_all(destination.parent().unwrap()).unwrap();
            if let Some(target) = entry["link"].as_str() {
                symlink(target, destination).unwrap();
            } else {
                if entry.get("replaceText").is_some() {
                    fs::remove_dir_all(&destination).unwrap();
                }
                let contents = entry
                    .get("replaceText")
                    .unwrap_or(&entry["text"])
                    .as_str()
                    .map_or_else(|| entry["json"].to_string(), str::to_owned);
                fs::write(destination, contents).unwrap();
            }
        }
    }
}

#[derive(Default)]
struct Commands {
    rules: Vec<Value>,
    seen: HashMap<usize, usize>,
    calls: BTreeMap<String, Vec<Value>>,
}

struct FixtureRunner {
    board: bool,
    commands: Mutex<Commands>,
    process: Mutex<Value>,
    spawned: Arc<Mutex<Vec<Value>>>,
}
impl FixtureRunner {
    fn new(board: bool) -> Self {
        Self {
            board,
            commands: Mutex::default(),
            process: Mutex::default(),
            spawned: Arc::default(),
        }
    }
    fn reset(&self, rules: &Value) {
        *self.commands.lock().unwrap() = Commands {
            rules: slice(rules).to_vec(),
            ..Commands::default()
        };
    }
    fn calls(&self) -> Value {
        json!(self.commands.lock().unwrap().calls)
    }
}

impl CommandRunner for FixtureRunner {
    fn spawn_piped(
        &self,
        file: &str,
        args: &[&str],
        cwd: &Path,
    ) -> AdapterResult<Box<dyn PipedProcess>> {
        assert_eq!(file, "takt-mcp");
        let mut spawned = self.spawned.lock().unwrap();
        let index = spawned.len();
        spawned
            .push(json!({"file": file, "args": args, "cwd": cwd, "received": [], "killed": false}));
        Ok(Box::new(FixtureProcess {
            index,
            spawned: Arc::clone(&self.spawned),
            replies: self.process.lock().unwrap().clone(),
            output: VecDeque::new(),
        }))
    }

    fn start(
        &self,
        file: &str,
        args: &[&str],
        options: &CommandOptions,
        complete: CommandCompletion,
    ) {
        let mut delay = 0;
        let result = self.reply(file, args, options, &mut delay);
        if delay == 0 {
            complete(result);
        } else {
            thread::spawn(move || {
                thread::sleep(Duration::from_millis(delay));
                complete(result);
            });
        }
    }
}

struct FixtureProcess {
    index: usize,
    spawned: Arc<Mutex<Vec<Value>>>,
    replies: Value,
    output: VecDeque<Vec<u8>>,
}

impl PipedProcess for FixtureProcess {
    fn write(&mut self, line: String, _: Instant) -> AdapterResult<()> {
        let message: Value = serde_json::from_str(&line).unwrap();
        self.output.extend(
            slice(&self.replies["replies"][string(&message["method"])])
                .iter()
                .map(|reply| format!("{reply}\n").into_bytes()),
        );
        self.spawned.lock().unwrap()[self.index]["received"]
            .as_array_mut()
            .unwrap()
            .push(message);
        Ok(())
    }

    fn read(&mut self, deadline: Instant) -> AdapterResult<Vec<u8>> {
        if let Some(reply) = self.output.pop_front() {
            return Ok(reply);
        }
        thread::sleep(deadline.saturating_duration_since(Instant::now()));
        Err(AdapterError::Timeout("takt-mcp".into()))
    }
}

impl Drop for FixtureProcess {
    fn drop(&mut self) {
        self.spawned.lock().unwrap()[self.index]["killed"] = json!(true);
    }
}

impl FixtureRunner {
    fn reply(
        &self,
        file: &str,
        args: &[&str],
        options: &CommandOptions,
        delay: &mut u64,
    ) -> AdapterResult<String> {
        let mut commands = self.commands.lock().unwrap();
        let folder = options
            .env
            .get("GH_CONFIG_DIR")
            .map_or(Value::Null, |folder| json!(folder));
        let call = json!({"file":file,"args":args,"cwd":options.cwd,"timeoutMs":options.timeout_ms,
            "env":options.env,"stdoutToFile":options.stdout_to_file});
        let key = json!([file, args, options.cwd]).to_string();
        commands.calls.entry(key).or_default().push(call.clone());
        let rule = commands.rules.iter().position(|rule| {
            rule["file"] == file
                && rule.get("cwd").is_none_or(|cwd| *cwd == call["cwd"])
                && rule
                    .get("folder")
                    .is_none_or(|expected| *expected == folder)
                && slice(&rule["args"])
                    .iter()
                    .all(|arg| args.contains(&string(arg)))
        });
        if let Some(index) = rule {
            let seen = commands.seen.entry(index).or_default();
            let reply_index = *seen;
            *seen += 1;
            let rule = &commands.rules[index];
            let reply = slice(&rule["replies"]).get(reply_index).unwrap_or(rule);
            *delay = reply["delayMs"].as_u64().unwrap_or_default();
            if reply["error"]["timeout"] == true {
                return Err(AdapterError::Timeout(file.into()));
            }
            if reply.get("error").is_some() {
                let error = &reply["error"];
                let code = error["code"]
                    .as_i64()
                    .map(|code| ExitCode::Number(code as i32))
                    .or_else(|| {
                        error["code"]
                            .as_str()
                            .map(|code| ExitCode::Name(code.into()))
                    });
                return Err(AdapterError::Command {
                    file: file.into(),
                    code,
                    stdout: error["stdout"].as_str().map(str::to_owned),
                });
            }
            let output = &reply["stdout"];
            return Ok(output
                .as_str()
                .map_or_else(|| output.to_string(), str::to_owned));
        }
        if self.board {
            match (file, args.first().copied()) {
                ("orca", Some("worktree")) => return Ok(r#"{"result":{"worktrees":[]}}"#.into()),
                ("git", Some("--no-optional-locks")) => {
                    return Ok("# branch.upstream origin/main\n# branch.ab +0 -0\n".into());
                }
                ("git", Some("config")) if args.contains(&"remote.origin.url") => {
                    return Err(AdapterError::Command {
                        file: file.into(),
                        code: Some(ExitCode::Number(1)),
                        stdout: None,
                    });
                }
                ("takt", _) => return Ok(r#"{"tasks":[]}"#.into()),
                _ => {}
            }
        }
        Err(AdapterError::Host(format!(
            "Unexpected command: {file} {}",
            args.join(" ")
        )))
    }
}

#[derive(Default)]
struct HostState {
    input: Value,
    calls: Vec<Value>,
}
#[derive(Default)]
struct FixtureHost(Mutex<HostState>);

impl FixtureHost {
    fn new(input: &Value) -> Self {
        Self(Mutex::new(HostState {
            input: input.clone(),
            calls: Vec::new(),
        }))
    }
}

fn host_reply(value: Value) -> AdapterResult<Value> {
    if value["hang"] == true {
        thread::sleep(Duration::from_millis(400));
        return Ok(Value::Null);
    }
    if let Some(message) = value["error"]["message"].as_str() {
        if let Some(delay) = value["delayMs"].as_u64() {
            thread::sleep(Duration::from_millis(delay));
        }
        return Err(AdapterError::Host(message.into()));
    }
    Ok(value)
}

impl Host for FixtureHost {
    fn settings(&self) -> AdapterResult<Value> {
        let settings = self
            .0
            .lock()
            .unwrap()
            .input
            .get("settings")
            .cloned()
            .unwrap_or(json!({}));
        host_reply(settings)
    }

    fn workspace_list(&self) -> AdapterResult<Value> {
        let workspaces = {
            let mut host = self.0.lock().unwrap();
            host.calls
                .push(json!({"method":"workspace.list","params":{"includeStatus":true}}));
            host.input.get("workspaces").cloned().unwrap_or(json!([]))
        };
        Ok(json!({"workspaces":host_reply(workspaces)?,"truncated":false}))
    }

    fn list_sessions(&self, workspace_id: &str) -> AdapterResult<Value> {
        let sessions = {
            let mut host = self.0.lock().unwrap();
            host.calls.push(json!({"method":"agent.listSessions","params":{"workspaceId":workspace_id,"limit":host::SESSION_LIMIT}}));
            host.input["sessions"]
                .get(workspace_id)
                .cloned()
                .unwrap_or(json!({"sessions":[],"truncated":false}))
        };
        host_reply(sessions)
    }
}

fn read_board(input: &Value, base: &Path) -> Value {
    apply_files(base, &input["files"]);
    let runner = Arc::new(FixtureRunner::new(true));
    let host = Arc::new(FixtureHost::new(input));
    let now = Arc::new(AtomicU64::new(input["now"].as_u64().unwrap_or(NOW)));
    let mut options = BoardOptions::new(base.into());
    options.ledger_dir = input["ledgerDir"].as_str().map(str::to_owned);
    options.launcher_dir = input["launcherDir"].as_str().map(str::to_owned);
    if let Some(timeout) = input["sourceTimeoutMs"].as_u64() {
        options.source_timeout_ms = timeout;
    }
    if let Some(timeout) = input["githubTimeoutMs"].as_u64() {
        options.github_timeout_ms = timeout;
    }
    if let Some(timeout) = input["mcpTimeoutMs"].as_u64() {
        options.mcp_timeout_ms = timeout;
    }
    let clock = Arc::clone(&now);
    options.now = Arc::new(move || clock.load(Ordering::Relaxed) as f64);
    let board = Board::new(host.clone(), runner.clone(), options);
    let cancelled = std::sync::atomic::AtomicBool::new(false);
    let mut outputs = Vec::new();
    for step in slice(&input["steps"]) {
        {
            let mut host = host.0.lock().unwrap();
            host.calls.clear();
            host.input
                .as_object_mut()
                .unwrap()
                .extend(step.as_object().unwrap().clone());
        }
        if let Some(time) = step["now"].as_u64() {
            now.store(time, Ordering::Relaxed);
        }
        apply_files(base, &step["files"]);
        runner.reset(step.get("commands").unwrap_or(&input["commands"]));
        *runner.process.lock().unwrap() = step["process"].clone();
        runner.spawned.lock().unwrap().clear();
        let method = string(&step["method"]);
        let mut output = match board.handle(method, &step["params"], &cancelled) {
            Ok(value) => json!({"result":value}),
            Err(error) => json!({"error":{"code":error.code(),"message":error.to_string()}}),
        };
        board.flush();
        output["calls"] = runner.calls();
        let processes = runner.spawned.lock().unwrap();
        if !processes.is_empty() {
            output["processes"] = json!(*processes);
        }
        let mut calls = host.0.lock().unwrap().calls.clone();
        calls.sort_by_key(Value::to_string);
        output["hostCalls"] = json!(calls);
        if step["stored"] == true {
            output["snapshot"] = json!(
                snapshot_store::read_last_snapshot(&snapshot_store::last_snapshot_path(base))
                    .unwrap()
            );
            output["memory"] =
                json!(tile_memory::read_tile_memory(&tile_memory::tile_memory_path(base)).unwrap());
        }
        outputs.push(output);
    }
    json!(outputs)
}

fn map<T: DeserializeOwned>(value: &Value) -> HashMap<String, T> {
    slice(&value["$map"])
        .iter()
        .map(|entry| (string(&entry[0]).into(), decode(&entry[1])))
        .collect()
}

fn tasks(value: &Value) -> Vec<TaskRow> {
    let roots: Vec<Root> = decode(&value["roots"]);
    let worktrees: Vec<Worktree> = decode(&value["worktrees"]);
    let workspaces: Vec<Workspace> = decode(&value["workspaces"]);
    let sessions: Vec<Session> = decode(&value["sessions"]);
    let projects: Vec<TaktProject> = decode(&value["taktProjects"]);
    let goals: Vec<OlsGoal> = decode(&value["goals"]);
    let ledgers: Vec<_> = value.get("ledgers").map(decode).unwrap_or_default();
    let launchers: Vec<_> = value["launchers"]
        .get("records")
        .map(decode)
        .unwrap_or_default();
    let activities = activities(&value["ledgerActivity"]);
    let prs = map(&value["prsByPath"]);
    let git = map(&value["gitByPath"]);
    model::build_tasks(&TaskInputs {
        roots: &roots,
        worktrees: &worktrees,
        workspaces: &workspaces,
        sessions: &sessions,
        takt_projects: &projects,
        goals: &goals,
        ledgers: &ledgers,
        launchers: &launchers,
        ledger_activity: &activities,
        prs_by_path: &prs,
        git_by_path: &git,
        now: value["launchers"]["now"].as_f64().unwrap_or_default(),
    })
}

fn iso_for_test(value: &Value) -> f64 {
    // Fixture meta dates take the same parser as real run metadata, through the public log parser.
    model::parse_step_log_line(
        &json!({"type":"step_start","step":"meta","timestamp":value}).to_string(),
    )
    .unwrap()
    .at
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct ActivityRecord {
    last_activity_at: Option<f64>,
    completed_at: Option<f64>,
}
fn activities(value: &Value) -> HashMap<String, LedgerActivity> {
    map::<ActivityRecord>(value)
        .into_iter()
        .map(|(key, activity)| {
            (
                key,
                LedgerActivity {
                    last_activity_at: activity.last_activity_at,
                    completed_at: activity.completed_at,
                },
            )
        })
        .collect()
}
fn model_operation(name: &str, args: &[Value]) -> AdapterResult<Value> {
    match name {
        "buildTasks" => result(tasks(&args[0])),
        "buildRunProgress" => {
            let meta = &args[0];
            result(model::build_run_progress(
                RunMeta {
                    status: string(&meta["status"]).into(),
                    iteration: number(&meta["currentIteration"]),
                    start: iso_for_test(&meta["startTime"]),
                    updated: iso_for_test(&meta["updatedAt"]),
                    end: meta.get("endTime").map(iso_for_test),
                    records: decode(&meta["stepExecutions"]),
                    stack: meta["resume_point"]
                        .get("stack")
                        .map(decode)
                        .unwrap_or_default(),
                },
                number(&args[1]),
            ))
        }
        "groupAndSort" => {
            let (tiles, pinned, groups) =
                model::group_and_sort(decode(&args[0]), number(&args[1]), number(&args[2]));
            result(json!({"tiles":tiles,"pinned":pinned,"groups":groups}))
        }
        "isCleanupCandidate" => result(model::is_cleanup_candidate(
            &decode(&args[0]),
            decode(&args[1]),
            number(&args[2]),
            number(&args[3]),
        )),
        "classifyRow" => result(classify_row(&decode(&args[0]), number(&args[1]))),
        "countInterventions" => result(model::count_interventions(args[0].as_str())),
        "parseRootsSetting" => {
            let (roots, errors) = model::parse_roots_setting(string(&args[0]), string(&args[1]));
            result(
                json!({"roots":roots,"errors":errors.into_iter().map(|line| json!({"line":line})).collect::<Vec<_>>()}),
            )
        }
        "parseStepLog" => result(model::parse_step_log(string(&args[0]))),
        "observeLedgerActivity" => {
            let previous = activities(&args[0]);
            let paths: HashSet<String> = decode(&args[2]["$set"]);
            let rows: Vec<TaskRow> = decode(&args[1]);
            let observed: Map<String, Value> = model::observe_ledger_activity(&previous, &rows, &paths).into_iter()
                .map(|(key, value)| (key,json!({"lastActivityAt":value.last_activity_at,"completedAt":value.completed_at}))).collect();
            result(observed)
        }
        _ => panic!("Unknown model operation: {name}"),
    }
}

struct AdapterFixture<'a> {
    base: &'a Path,
    runner: Arc<FixtureRunner>,
    host: Arc<FixtureHost>,
    cache: takt::TaskListCache,
    skipped: Vec<String>,
}
impl AdapterFixture<'_> {
    fn operation(&mut self, name: &str, args: &[Value]) -> AdapterResult<Value> {
        let base = self.base;
        let run = &*self.runner;
        let str_arg = |index: usize| string(&args[index]);
        let path = |index| Path::new(str_arg(index));
        let limit = |index: usize| args[index].as_u64().unwrap() as usize;
        let opt = |index: usize| args.get(index).and_then(Value::as_str);
        match name {
            "listWorktrees" => result(orca::list_worktrees(run)?),
            "readConversation" => result(orca::read_conversation(str_arg(0), limit(1), run)?),
            "readGitStatus" => result(git::read_git_status(path(0), run)?),
            "readGitHubRepository" => result(git::read_github_repository(path(0), run)?),
            "listPullRequests" => result(github::list_pull_requests(str_arg(0), opt(1), run)?),
            "listTaktTasks" => result(takt::list_takt_tasks(path(0), run)?),
            "readTaktProject" => result(takt::read_takt_project(
                path(0),
                number(&args[1]),
                run,
                Some(&self.cache),
            )?),
            "readPipelineRuns" => result(takt::read_pipeline_runs(path(0), number(&args[1]))?),
            "readStepLog" => result(takt::read_step_log(path(0))?),
            "listGoals" => result(ols::list_goals(base, |gid, _| {
                self.skipped.push(gid.into())
            })?),
            "listLedgers" => result(ledger::list_ledgers(base, opt(0), |file, _| {
                self.skipped.push(file.into())
            })?),
            "parseLedger" => result(ledger::parse_ledger(str_arg(0))?),
            "ledgerDirectory" => result(ledger::ledger_directory(base, opt(0))),
            "listLaunchers" => result(takt_launchers::list_launchers(base, opt(0), |file, _| {
                self.skipped.push(file.into())
            })?),
            "parseLauncher" => result(takt_launchers::parse_launcher(str_arg(0))?),
            "launcherDirectory" => result(takt_launchers::launcher_directory(base, opt(0))),
            "listWorkspaces" => result(host::list_workspaces(&*self.host)?),
            "listSessions" => {
                let (sessions, truncated) = host::list_sessions(&*self.host, str_arg(0))?;
                result(json!({"sessions":sessions,"truncated":truncated}))
            }
            "readLastSnapshot" => result(snapshot_store::read_last_snapshot(path(0))?),
            "writeLastSnapshot" => {
                snapshot_store::write_last_snapshot(path(0), &args[1])?;
                result(())
            }
            "readTileMemory" => result(tile_memory::read_tile_memory(path(0))?),
            "writeTileMemory" => {
                tile_memory::write_tile_memory(path(0), &decode(&args[1]))?;
                result(())
            }
            "permissions" => result(fs::metadata(path(0))?.permissions().mode() & 0o777),
            "listDirectory" => {
                let mut names = fs::read_dir(path(0))?
                    .map(|entry| {
                        entry.map(|entry| entry.file_name().to_string_lossy().into_owned())
                    })
                    .collect::<std::io::Result<Vec<_>>>()?;
                names.sort();
                result(names)
            }
            "applyFiles" => {
                apply_files(base, &args[0]);
                result(())
            }
            "cleanNumberEntries" => result(tile_memory::clean_number_entries(&args[0])),
            "cleanTileName" => result(tile_memory::clean_tile_name(&args[0])),
            "trimTileMemory" => result(tile_memory::trim_tile_memory(decode(&args[0]), opt(1))),
            "parseTranscript" => {
                let lines: Vec<&str> = slice(&args[0]).iter().map(string).collect();
                let (messages, state, activity) = transcript::parse_transcript(&lines);
                result(json!({"messages":messages,"state":state,"activity":activity}))
            }
            "activityLabel" => result(transcript::activity_label(
                str_arg(0),
                &args[1],
                opt(2).unwrap_or_default(),
            )),
            "resultSummary" => result(transcript::result_summary(
                str_arg(0),
                &args[1],
                args[2] == true,
            )),
            "toolDetail" => result(transcript::tool_detail(
                str_arg(0),
                &args[1],
                opt(2).unwrap_or_default(),
            )),
            "toolName" => result(transcript::tool_name(str_arg(0))),
            "readPaneTranscript" => result(transcript::read_pane_transcript(
                path(0),
                str_arg(1),
                limit(2),
            )?),
            "readTranscript" => result(transcript::read_transcript(path(0), limit(1))?),
            "readTranscriptLink" => result(transcript::read_transcript_link(path(0), str_arg(1))?),
            "transcriptLinkPath" => result(transcript::transcript_link_path(path(0), str_arg(1))),
            "exec" => {
                let mut options = CommandOptions::in_dir(args[1].as_u64().unwrap(), base);
                options.stdout_to_file = args[2] == true;
                options.env = BTreeMap::from([
                    ("HOME".into(), base.to_string_lossy().into()),
                    ("PATH".into(), base.to_string_lossy().into()),
                ]);
                result(
                    SystemRunner
                        .run(opt(3).unwrap_or("/bin/sh"), &["-c", str_arg(0)], &options)?
                        .len(),
                )
            }
            _ => model_operation(name, args),
        }
    }
}

fn compare_json(actual: &Value, expected: &Value, path: &str) -> Result<(), String> {
    match (actual, expected) {
        (Value::Object(actual), Value::Object(expected)) => {
            for (key, value) in expected {
                let child = format!("{path}.{key}");
                let found = actual
                    .get(key)
                    .ok_or_else(|| format!("{child} is missing"))?;
                compare_json(found, value, &child)?;
            }
            if let Some(key) = actual.keys().find(|key| !expected.contains_key(*key)) {
                return Err(format!("{path}.{key} is unexpected: {}", actual[key]));
            }
            Ok(())
        }
        (Value::Array(actual), Value::Array(expected)) => {
            if actual.len() != expected.len() {
                return Err(format!(
                    "{path} array length {} != {}\nRust: {}\nTypeScript: {}",
                    actual.len(),
                    expected.len(),
                    json!(actual),
                    json!(expected)
                ));
            }
            for (index, (a, b)) in actual.iter().zip(expected).enumerate() {
                compare_json(a, b, &format!("{path}[{index}]"))?;
            }
            Ok(())
        }
        (Value::Number(actual), Value::Number(expected))
            if actual.as_f64() == expected.as_f64() =>
        {
            Ok(())
        }
        (actual, expected) if actual == expected => Ok(()),
        (actual, expected) => Err(format!("{path}: Rust {actual} != TypeScript {expected}")),
    }
}

fn golden_path(relative: &str) -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("tests/golden")
        .join(relative)
}

fn read_golden(relative: &str) -> Value {
    serde_json::from_str(&fs::read_to_string(golden_path(relative)).unwrap()).unwrap()
}

fn resolve_fixture_input(fixture: &Value, base: &Path) -> Value {
    serde_json::from_str(
        &fixture["input"]
            .to_string()
            .replace("{{base}}", &base.to_string_lossy()),
    )
    .unwrap()
}

fn verify(name: &str, relative: &str) {
    let fixture = read_golden(relative);
    if let Some(zone) = fixture["input"]["timeZone"].as_str()
        && std::env::var("AGENT_BOARD_GOLDEN_TZ").as_deref() != Ok(zone)
    {
        let output = std::process::Command::new(std::env::current_exe().unwrap())
            .args(["--exact", name])
            .env("TZ", zone)
            .env("AGENT_BOARD_GOLDEN_TZ", zone)
            .output()
            .unwrap();
        assert!(
            output.status.success(),
            "{}",
            String::from_utf8_lossy(&output.stdout)
        );
        return;
    }
    let description = string(&fixture["description"]);
    let temp = Temp::new();
    let base = temp.path().to_string_lossy();
    let input = resolve_fixture_input(&fixture, temp.path());
    let actual = if fixture["target"] == "board" {
        read_board(&input, temp.path())
    } else {
        let runner = Arc::new(FixtureRunner::new(false));
        runner.reset(&input["commands"]);
        let host = Arc::new(FixtureHost::new(&input));
        apply_files(temp.path(), &input["files"]);
        let mut adapter = AdapterFixture {
            base: temp.path(),
            runner,
            host,
            cache: takt::TaskListCache::default(),
            skipped: Vec::new(),
        };
        let results = slice(&input["calls"])
            .iter()
            .map(
                |call| match adapter.operation(string(&call[0]), slice(&call[1])) {
                    Ok(value) => json!({"result":value}),
                    Err(error) => json!({"error":error_value(error)}),
                },
            )
            .collect::<Vec<_>>();
        adapter.skipped.sort();
        json!({"results":results,"calls":adapter.runner.calls(),"skipped":adapter.skipped})
    };
    let actual_json = serde_json::to_string(&actual)
        .unwrap()
        .replace(base.as_ref(), "{{base}}");
    let actual_json = normalize_temporary_paths(&actual_json);
    if let Some(expected_json) = fixture.get("expectedJson") {
        assert!(
            fixture["knownDifference"]
                .as_str()
                .is_some_and(|reason| !reason.trim().is_empty()),
            "{relative}: missing knownDifference"
        );
        assert_eq!(
            actual_json,
            string(&fixture["rustExpectedJson"]),
            "{relative}"
        );
        assert_ne!(actual_json, string(expected_json), "{relative}");
        return;
    }
    let actual = serde_json::from_str(&actual_json).unwrap();
    let expected = fixture
        .get("expected")
        .expect("generate expected output with TypeScript");
    let expected = if let Some(rust_expected) = fixture.get("rustExpected") {
        assert!(
            fixture["knownDifference"]
                .as_str()
                .is_some_and(|reason| !reason.is_empty())
        );
        assert!(compare_json(rust_expected, expected, "$").is_err());
        rust_expected
    } else {
        expected
    };
    if let Err(error) = compare_json(&actual, expected, "$") {
        panic!("{relative} ({description}): {error}");
    }
}

macro_rules! golden_tests {
    ($($name:ident => $path:literal),+ $(,)?) => {
        $(#[test] fn $name() { verify(stringify!($name), $path); })+
        const REGISTERED: &[&str] = &[$($path),+];
    }
}

include!("support/golden_scenarios.rs");

fn run_board_variant(file: &str, change: impl FnOnce(&mut Value)) -> Value {
    let fixture = read_golden(file);
    assert_eq!(fixture["target"], "board");
    let temp = Temp::new();
    let mut input = resolve_fixture_input(&fixture, temp.path());
    change(&mut input);
    read_board(&input, temp.path())
}

fn fail_terminal_send(input: &mut Value, error: Value) {
    let command = input["steps"][1]["commands"]
        .as_array_mut()
        .unwrap()
        .iter_mut()
        .find(|rule| rule["file"] == "orca" && rule["args"] == json!(["terminal", "send"]))
        .expect("terminal send command");
    command["error"] = error;
}

#[test]
fn terminal_send_timeout_has_an_unknown_outcome() {
    let steps = run_board_variant("board/send-terminal-fresh-handle.json", |input| {
        fail_terminal_send(input, json!({"timeout": true}));
    });
    assert_eq!(
        steps[1]["result"],
        json!({"status": "unknown", "message": "応答が時間内に返らなかった"})
    );
}

fn append_slow_snapshot(input: &mut Value) {
    input["steps"]
        .as_array_mut()
        .unwrap()
        .push(json!({"method": "board.snapshot", "params": {"scope": "slow"}}));
}

fn assert_clean_snapshots(steps: &Value) {
    let steps = steps.as_array().unwrap();
    for snapshot in [&steps[0], steps.last().unwrap()] {
        assert_eq!(snapshot["result"]["errors"], json!([]), "{snapshot}");
    }
}

fn assert_send_failure_is_request_local(steps: &Value, message: &str) {
    assert_eq!(
        steps[1]["result"],
        json!({"status": "failed", "message": message}),
        "{}",
        steps[1]
    );
    assert_clean_snapshots(steps);
}

#[test]
fn chat_send_refusal_does_not_add_a_snapshot_error() {
    let steps = run_board_variant("board/send-not-found.json", append_slow_snapshot);
    assert_send_failure_is_request_local(&steps, "send failed: ［本文省略］");
}

#[test]
fn send_worktree_lookup_failure_does_not_add_a_snapshot_error() {
    let steps = run_board_variant("board/send-list-failure.json", append_slow_snapshot);
    assert_send_failure_is_request_local(&steps, "orca failed (1)");
    assert_eq!(steps[1]["calls"].as_object().unwrap().len(), 1);
    assert_eq!(
        steps[1]["calls"]
            .as_object()
            .unwrap()
            .values()
            .next()
            .unwrap()[0]["args"],
        json!(["worktree", "ps", "--json"])
    );
}

#[test]
fn terminal_send_refusal_does_not_add_a_snapshot_error() {
    let steps = run_board_variant("board/send-terminal-fresh-handle.json", |input| {
        let stdout = json!({"error": {"code": "not_found", "message": "terminal not found"}});
        fail_terminal_send(input, json!({"code": 1, "stdout": stdout.to_string()}));
        append_slow_snapshot(input);
    });
    assert_send_failure_is_request_local(&steps, "terminal not found");
}

#[test]
fn takt_tool_error_does_not_add_a_snapshot_error() {
    let steps = run_board_variant("board/send-takt-tool-error.json", append_slow_snapshot);
    assert_send_failure_is_request_local(&steps, "run is not running");
}

#[test]
fn conversation_read_failure_rejects_only_that_request() {
    let steps = run_board_variant("board/conversation.json", |input| {
        input["steps"].as_array_mut().unwrap().truncate(3);
        input["steps"][2]["commands"][0]["error"] = json!({"code": 1});
        append_slow_snapshot(input);
    });
    assert_eq!(steps[1]["result"]["source"], "transcript");
    assert_eq!(
        steps[2]["error"],
        json!({"code": "failed", "message": "orca failed (1)"})
    );
    assert!(steps[2].get("result").is_none());
    assert_clean_snapshots(&steps);
}

#[test]
fn a_takt_run_slug_from_an_unlisted_project_is_rejected_before_starting_commands() {
    let steps = run_board_variant("board/send-takt-accepted.json", |input| {
        input["steps"][1]["params"]["target"]["projectPath"] = json!("/home/example/unlisted");
    });
    let run = &steps[0]["result"]["pinned"][0]["row"]["taktRuns"][0];
    assert_eq!(run["runSlug"], "20260115-000000-ols-g001-e1-abc123");
    assert_eq!(
        steps[1]["error"],
        json!({"code": "invalid_params", "message": "ボードにない送り先です"})
    );
    assert_eq!(steps[1]["calls"], json!({}));
    assert!(steps[1].get("processes").is_none(), "{}", steps[1]);
}

fn registered_files(directory: &Path, root: &Path, paths: &mut HashSet<String>) {
    for entry in fs::read_dir(directory).unwrap() {
        let entry = entry.unwrap();
        let path = entry.path();
        if path.is_dir() {
            registered_files(&path, root, paths);
        } else if path.extension().is_some_and(|ext| ext == "json") {
            paths.insert(
                path.strip_prefix(root)
                    .unwrap()
                    .to_string_lossy()
                    .into_owned(),
            );
        }
    }
}

#[test]
fn every_golden_is_registered_and_each_layer_has_its_minimum() {
    let root = golden_path("");
    let mut paths = HashSet::new();
    registered_files(&root, &root, &mut paths);
    assert_eq!(
        paths,
        REGISTERED.iter().map(|file| (*file).to_owned()).collect()
    );
    assert!(
        paths
            .iter()
            .filter(|path| path.starts_with("board/"))
            .count()
            >= 8
    );
    for group in fs::read_dir(root.join("adapters")).unwrap() {
        let name = group.unwrap().file_name();
        let prefix = format!("adapters/{}/", name.to_string_lossy());
        assert!(
            paths
                .iter()
                .filter(|path| path.starts_with(&prefix))
                .count()
                >= 2,
            "{prefix}"
        );
    }
}

fn normalize_temporary_paths(text: &str) -> String {
    let mut out = String::new();
    let mut rest = text;
    while let Some((before, suffix)) = rest.split_once(".json.") {
        out.push_str(before);
        out.push_str(".json.");
        rest = suffix;
        if let Some((pid, tail)) = suffix.split_once('.')
            && !pid.is_empty()
            && pid.bytes().all(|byte| byte.is_ascii_digit())
            && let Some((seq, tail)) = tail.split_once(".tmp")
            && !seq.is_empty()
            && seq.bytes().all(|byte| byte.is_ascii_digit())
        {
            out.push_str("PID.SEQUENCE.tmp");
            rest = tail;
        }
    }
    out.push_str(rest);
    out
}

#[test]
fn screen_test_data_matches_the_core() {
    let directory =
        Path::new(env!("CARGO_MANIFEST_DIR")).join("../../orca/plugins/agent-board/src/test-data");
    for file in [
        "agent-tiles",
        "board-markup",
        "board-view",
        "tiles",
        "tile-numbers",
    ] {
        let data: Value = serde_json::from_str(
            &fs::read_to_string(directory.join(format!("{file}.json"))).unwrap(),
        )
        .unwrap();
        for (index, entry) in slice(&data).iter().enumerate() {
            let operation = string(&entry["operation"]);
            let actual = model_operation(operation, slice(&entry["args"])).unwrap();
            if let Err(error) = compare_json(&actual, &entry["output"], "$") {
                panic!("{file}, input {index} ({operation}): {error}");
            }
        }
    }
}

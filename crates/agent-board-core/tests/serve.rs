// Runs the agent-board-core executable and talks to it over stdin and stdout, one JSON value per line, the way the
// plugin's connector will. HOME and PATH point into a temporary folder, so the real home, orca, takt, git and gh are
// never touched.

mod support;

use serde_json::{Value, json};
use std::{
    fs,
    io::{BufRead, BufReader, Write},
    os::unix::fs::PermissionsExt,
    path::PathBuf,
    process::{Child, ChildStdin, Command, ExitStatus, Output, Stdio},
    sync::mpsc::{self, Receiver},
    thread,
    time::{Duration, Instant},
};
use support::Temp;

const WAIT: Duration = Duration::from_secs(15);
const QUIET: Duration = Duration::from_millis(700);

fn binary() -> &'static str {
    env!("CARGO_BIN_EXE_agent-board-core")
}

fn command(temp: &Temp) -> Command {
    let home = temp.path().join("home");
    let bin = temp.path().join("bin");
    fs::create_dir_all(&home).unwrap();
    fs::create_dir_all(&bin).unwrap();
    let mut command = Command::new(binary());
    command.env_clear().env("HOME", &home).env("PATH", &bin);
    command
}

fn run(args: &[&str], extra_env: &[(&str, &str)]) -> Output {
    let temp = Temp::new();
    let mut command = command(&temp);
    command.args(args).envs(extra_env.iter().copied());
    command.stdin(Stdio::null()).output().unwrap()
}

fn output_lines(output: &Output) -> Vec<String> {
    let text = format!(
        "{}{}",
        String::from_utf8_lossy(&output.stdout),
        String::from_utf8_lossy(&output.stderr)
    );
    text.lines()
        .filter(|line| !line.trim().is_empty())
        .map(str::to_owned)
        .collect()
}

/// The usual answers of the connector to the core's host.* queries.
fn usual_host(roots: &'static str) -> impl FnMut(&Value) -> Option<Value> {
    move |query| match query["method"].as_str() {
        Some("host.settings") => Some(json!({ "roots": roots })),
        Some("host.workspaceList") => Some(json!({ "workspaces": [] })),
        Some("host.listSessions") => Some(json!({ "sessions": [], "truncated": false })),
        other => panic!("unexpected host query {other:?}"),
    }
}

fn never_answer(_: &Value) -> Option<Value> {
    None
}

fn is_host_query(line: &Value) -> bool {
    line["method"]
        .as_str()
        .is_some_and(|method| method.starts_with("host."))
}

struct Serve {
    child: Child,
    stdin: Option<ChildStdin>,
    lines: Receiver<Value>,
    home: PathBuf,
    /// Lines read while waiting for something else: responses to other requests and unanswered host queries.
    seen: Vec<Value>,
    _temp: Temp,
}

impl Serve {
    fn start(extra_env: &[(&str, &str)]) -> Self {
        Self::start_in(Temp::new(), extra_env)
    }

    fn start_in(temp: Temp, extra_env: &[(&str, &str)]) -> Self {
        let mut command = command(&temp);
        command.arg("serve").envs(extra_env.iter().copied());
        let mut child = command
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .unwrap();
        let stdout = child.stdout.take().unwrap();
        let (sender, lines) = mpsc::channel();
        thread::spawn(move || {
            for line in BufReader::new(stdout).lines() {
                let Ok(line) = line else { break };
                let value: Value = serde_json::from_str(&line).unwrap_or_else(|error| {
                    panic!("serve wrote a line that is not JSON ({error}): {line}")
                });
                if sender.send(value).is_err() {
                    break;
                }
            }
        });
        Self {
            stdin: child.stdin.take(),
            child,
            lines,
            home: temp.path().join("home"),
            seen: Vec::new(),
            _temp: temp,
        }
    }

    fn send_raw(&mut self, line: &str) {
        let stdin = self.stdin.as_mut().expect("stdin is still open");
        stdin.write_all(line.as_bytes()).unwrap();
        stdin.write_all(b"\n").unwrap();
        stdin.flush().unwrap();
    }

    fn send(&mut self, value: Value) {
        self.send_raw(&value.to_string());
    }

    fn request(&mut self, id: Value, method: &str, params: Value) {
        self.send(json!({ "id": id, "method": method, "params": params }));
    }

    fn next_line(&mut self, timeout: Duration) -> Option<Value> {
        self.lines.recv_timeout(timeout).ok()
    }

    /// Waits for the first line that matches, answering host queries with `answer` (None leaves a query unanswered).
    fn wait_for(
        &mut self,
        what: &str,
        mut matches: impl FnMut(&Value) -> bool,
        answer: &mut dyn FnMut(&Value) -> Option<Value>,
    ) -> Value {
        let deadline = Instant::now() + WAIT;
        loop {
            let left = deadline.saturating_duration_since(Instant::now());
            let line = self.next_line(left).unwrap_or_else(|| {
                panic!("no {what} within {WAIT:?}; lines so far: {:?}", self.seen)
            });
            if matches(&line) {
                return line;
            }
            self.answer_or_keep(line, answer);
        }
    }

    /// Answers a host query with `answer`, or keeps the line in `seen` when it is anything else or left unanswered.
    fn answer_or_keep(&mut self, line: Value, answer: &mut dyn FnMut(&Value) -> Option<Value>) {
        if is_host_query(&line)
            && let Some(result) = answer(&line)
        {
            self.send(json!({ "id": line["id"].clone(), "result": result }));
            return;
        }
        self.seen.push(line);
    }

    fn response(&mut self, id: Value, answer: &mut dyn FnMut(&Value) -> Option<Value>) -> Value {
        let what = format!("response to {id}");
        self.wait_for(
            &what,
            |line| line["id"] == id && !is_host_query(line),
            answer,
        )
    }

    fn call(&mut self, id: Value, method: &str, params: Value) -> Value {
        self.request(id.clone(), method, params);
        self.response(id, &mut usual_host(""))
    }

    fn host_query(&mut self, method: &str) -> Value {
        let what = format!("{method} query");
        self.wait_for(&what, |line| line["method"] == method, &mut never_answer)
    }

    /// Reads every line that arrives until serve stays quiet, answering host queries with `answer`.
    fn drain(&mut self, answer: &mut dyn FnMut(&Value) -> Option<Value>) {
        while let Some(line) = self.next_line(QUIET) {
            self.answer_or_keep(line, answer);
        }
    }

    fn close_and_wait(&mut self) -> ExitStatus {
        drop(self.stdin.take());
        let deadline = Instant::now() + WAIT;
        let status = loop {
            if let Some(status) = self.child.try_wait().unwrap() {
                break status;
            }
            if Instant::now() > deadline {
                let _ = self.child.kill();
                panic!("serve did not end within {WAIT:?} after stdin closed");
            }
            thread::sleep(Duration::from_millis(20));
        };
        while let Ok(line) = self.lines.recv_timeout(Duration::from_millis(200)) {
            self.seen.push(line);
        }
        status
    }
}

impl Drop for Serve {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

fn error_code(response: &Value) -> &str {
    response["error"]["code"]
        .as_str()
        .unwrap_or_else(|| panic!("expected an error response, got {response}"))
}

fn assert_invalid_params(response: &Value, message: &str) {
    assert_eq!(error_code(response), "invalid_params", "{response}");
    assert_eq!(response["error"]["message"], message, "{response}");
    assert!(response.get("result").is_none(), "{response}");
}

fn responses_to<'a>(lines: &'a [Value], id: &Value) -> Vec<&'a Value> {
    lines
        .iter()
        .filter(|line| &line["id"] == id && !is_host_query(line))
        .collect()
}

// --- the command line ---------------------------------------------------------------------------------------------

#[test]
fn serve_ends_with_code_zero_when_stdin_is_closed_at_once() {
    let output = run(&["serve"], &[]);
    assert_eq!(output.status.code(), Some(0), "{output:?}");
    assert!(output.stdout.is_empty(), "{output:?}");
}

#[test]
fn no_arguments_print_one_usage_line_and_fail() {
    let output = run(&[], &[]);
    assert_ne!(output.status.code(), Some(0), "{output:?}");
    assert_eq!(output_lines(&output).len(), 1, "{output:?}");
}

#[test]
fn an_unknown_subcommand_prints_one_usage_line_and_fails() {
    let output = run(&["foo"], &[]);
    assert_ne!(output.status.code(), Some(0), "{output:?}");
    assert_eq!(output_lines(&output).len(), 1, "{output:?}");
}

#[test]
fn serve_with_an_extra_argument_prints_one_usage_line_and_fails() {
    let output = run(&["serve", "extra"], &[]);
    assert_ne!(output.status.code(), Some(0), "{output:?}");
    assert_eq!(output_lines(&output).len(), 1, "{output:?}");
}

#[test]
fn an_invalid_source_timeout_setting_fails_before_serving() {
    let output = run(&["serve"], &[("AGENT_BOARD_SOURCE_TIMEOUT_MS", "soon")]);
    assert_ne!(output.status.code(), Some(0), "{output:?}");
    assert!(output.stdout.is_empty(), "{output:?}");
}

// --- lines that are not requests ----------------------------------------------------------------------------------

#[test]
fn a_line_that_is_not_json_gets_an_error_and_serving_goes_on() {
    let mut serve = Serve::start(&[]);
    serve.send_raw("this is not json");
    let response = serve.wait_for(
        "error for the broken line",
        |line| line.get("error").is_some(),
        &mut never_answer,
    );
    assert_eq!(response["id"], Value::Null, "{response}");
    assert_eq!(error_code(&response), "invalid_json");
    assert!(response["error"]["message"].is_string(), "{response}");

    let memory = serve.call(json!(1), "board.tileMemory", json!({}));
    assert_eq!(
        memory,
        json!({ "id": 1, "result": { "numbers": {}, "names": {} } })
    );
    let status = serve.close_and_wait();
    assert_eq!(status.code(), Some(0));
}

#[test]
fn a_request_with_a_method_that_is_not_a_string_is_an_invalid_request() {
    let mut serve = Serve::start(&[]);
    serve.send(json!({ "id": 4, "method": 5, "params": {} }));
    let response = serve.response(json!(4), &mut never_answer);
    assert_eq!(error_code(&response), "invalid_request", "{response}");

    let memory = serve.call(json!(5), "board.tileMemory", json!({}));
    assert_eq!(memory["result"], json!({ "numbers": {}, "names": {} }));
}

#[test]
fn a_numeric_id_without_a_method_gets_an_error_and_serving_goes_on() {
    let mut serve = Serve::start(&[]);
    serve.send(json!({ "id": 1, "params": {} }));
    let response = serve.response(json!(1), &mut never_answer);
    assert_eq!(error_code(&response), "invalid_request", "{response}");
    let memory = serve.call(json!(2), "board.tileMemory", json!({}));
    assert_eq!(memory["result"], json!({ "numbers": {}, "names": {} }));
}

#[test]
fn an_unknown_method_gets_an_error_and_serving_goes_on() {
    let mut serve = Serve::start(&[]);
    serve.request(json!(1), "board.nope", json!({}));
    let response = serve.response(json!(1), &mut never_answer);
    assert_eq!(error_code(&response), "unknown_method", "{response}");

    let memory = serve.call(json!(2), "board.tileMemory", json!({}));
    assert_eq!(memory["result"], json!({ "numbers": {}, "names": {} }));
}

#[test]
fn send_and_the_dialog_requests_are_served_with_the_messages_of_worker_ts() {
    let mut serve = Serve::start(&[]);
    for (index, (method, message)) in [
        ("board.send", "送信先・本文・送信方法を確認してください"),
        (
            "board.readDialog",
            "ボードにない Claude Code のターミナルです",
        ),
        ("board.answerDialog", "答えが無効です"),
    ]
    .into_iter()
    .enumerate()
    {
        let id = json!(index + 1);
        serve.request(id.clone(), method, json!({}));
        let response = serve.response(id, &mut never_answer);
        assert_invalid_params(&response, message);
    }
}

// --- invalid params, with the messages of worker.ts ---------------------------------------------------------------

#[test]
fn a_snapshot_without_a_known_scope_is_invalid_params() {
    let mut serve = Serve::start(&[]);
    for (index, params) in [
        json!({}),
        json!({ "scope": "everything" }),
        json!(null),
        json!("all"),
    ]
    .into_iter()
    .enumerate()
    {
        let id = json!(index + 1);
        serve.request(id.clone(), "board.snapshot", params.clone());
        let response = serve.response(id, &mut never_answer);
        assert_invalid_params(&response, "Expected a snapshot scope of all, fast or slow");
    }
    serve.drain(&mut never_answer);
    assert!(
        !serve.seen.iter().any(is_host_query),
        "an invalid snapshot must not start a refresh: {:?}",
        serve.seen
    );
}

#[test]
fn a_conversation_with_an_agent_not_on_the_board_is_invalid_params() {
    let mut serve = Serve::start(&[]);
    let response = serve.call(
        json!(1),
        "board.conversation",
        json!({ "orcaSessionId": "session-1", "limit": 10 }),
    );
    assert_invalid_params(&response, "会話の送り先または取得件数が無効です");
}

#[test]
fn takt_steps_of_a_run_not_on_the_board_is_invalid_params() {
    let mut serve = Serve::start(&[]);
    let response = serve.call(
        json!(1),
        "board.taktSteps",
        json!({ "projectPath": "/home/example/src/example-root", "runSlug": "20260115-000000-example-abc123" }),
    );
    assert_invalid_params(&response, "ボードにない TAKT の実行です");
}

#[test]
fn malformed_tile_numbers_are_invalid_params() {
    let mut serve = Serve::start(&[]);
    let response = serve.call(
        json!(1),
        "board.saveTileNumbers",
        json!({ "view": "all", "numbers": [["tile", 0, 1]] }),
    );
    assert_invalid_params(&response, "タイルの番号が無効です");
    let response = serve.call(json!(2), "board.saveTileNumbers", json!({ "numbers": [] }));
    assert_invalid_params(&response, "タイルの番号が無効です");
}

#[test]
fn a_blank_tile_key_is_invalid_params() {
    let mut serve = Serve::start(&[]);
    let response = serve.call(
        json!(1),
        "board.renameTile",
        json!({ "key": "  ", "name": "x" }),
    );
    assert_invalid_params(&response, "タイルの名前が無効です");
    let response = serve.call(
        json!(2),
        "board.renameTile",
        json!({ "key": "tile", "name": 3 }),
    );
    assert_invalid_params(&response, "タイルの名前が無効です");
}

// --- the host.* queries ---------------------------------------------------------------------------------------------

#[test]
fn a_host_answer_is_tied_to_its_query_and_feeds_the_snapshot() {
    let mut serve = Serve::start(&[]);
    serve.request(json!(1), "board.snapshot", json!({ "scope": "all" }));
    let response = serve.response(
        json!(1),
        &mut usual_host("example | work | /home/example/src/example-root"),
    );
    let snapshot = &response["result"];
    assert_eq!(
        snapshot["roots"],
        json!([{ "name": "example", "kind": "work", "path": "/home/example/src/example-root" }]),
        "{response}"
    );
    assert_eq!(snapshot["appearance"], "app");
    assert!(snapshot["updatedAt"].is_number(), "{response}");
    for key in ["tiles", "pinned", "groups", "errors"] {
        assert!(snapshot[key].is_array(), "{key}: {response}");
    }
    let sources: Vec<&Value> = snapshot["errors"]
        .as_array()
        .unwrap()
        .iter()
        .map(|entry| &entry["source"])
        .collect();
    assert!(!sources.contains(&&json!("settings")), "{response}");
    assert!(!sources.contains(&&json!("workspace")), "{response}");
}

#[test]
fn host_queries_carry_the_parameters_orca_is_called_with() {
    let mut serve = Serve::start(&[]);
    serve.request(json!(1), "board.snapshot", json!({ "scope": "all" }));
    let mut queries = Vec::new();
    let mut host = |query: &Value| {
        queries.push(query.clone());
        match query["method"].as_str() {
            Some("host.settings") => Some(json!({ "roots": "" })),
            Some("host.workspaceList") => Some(json!({
                "workspaces": [{ "id": "ws-1", "path": "/home/example/src/example-root/app", "hostId": "local" }]
            })),
            Some("host.listSessions") => Some(json!({ "sessions": [], "truncated": false })),
            other => panic!("unexpected host query {other:?}"),
        }
    };
    serve.response(json!(1), &mut host);
    for query in &queries {
        assert!(
            query["id"].is_string() || query["id"].is_number(),
            "{query}"
        );
    }
    let workspace_queries: Vec<_> = queries
        .iter()
        .filter(|query| query["method"] == "host.workspaceList")
        .collect();
    assert_eq!(workspace_queries.len(), 1, "{queries:?}");
    assert_eq!(workspace_queries[0]["params"]["includeStatus"], true);
    let sessions: Vec<&Value> = queries
        .iter()
        .filter(|query| query["method"] == "host.listSessions")
        .collect();
    assert_eq!(sessions.len(), 1, "{queries:?}");
    assert_eq!(sessions[0]["params"]["workspaceId"], "ws-1", "{queries:?}");
    assert_eq!(sessions[0]["params"]["limit"], 200, "{queries:?}");
    let ids: std::collections::HashSet<String> = queries
        .iter()
        .map(|query| query["id"].to_string())
        .collect();
    assert_eq!(
        ids.len(),
        queries.len(),
        "every host query has its own id: {queries:?}"
    );
}

#[test]
fn a_connector_request_whose_id_equals_a_pending_host_query_is_served_as_a_request() {
    let mut serve = Serve::start(&[]);
    serve.request(json!(1), "board.snapshot", json!({ "scope": "all" }));
    let query = serve.host_query("host.settings");
    let host_id = query["id"].clone();

    // The connector's own request reuses the id of the core's pending query.
    serve.request(host_id.clone(), "board.tileMemory", json!({}));
    let memory = serve.response(host_id.clone(), &mut never_answer);
    assert_eq!(
        memory,
        json!({ "id": host_id.clone(), "result": { "numbers": {}, "names": {} } })
    );

    // The query is still waiting for its answer, and the answer still reaches it.
    serve.send(json!({ "id": host_id, "result": { "roots": "example | work | /home/example/src/example-root" } }));
    let response = serve.response(json!(1), &mut usual_host(""));
    assert_eq!(
        response["result"]["roots"],
        json!([{ "name": "example", "kind": "work", "path": "/home/example/src/example-root" }]),
        "{response}"
    );
}

#[test]
fn a_line_without_a_method_or_host_reply_fields_does_not_consume_a_pending_host_query() {
    let mut serve = Serve::start(&[("AGENT_BOARD_SOURCE_TIMEOUT_MS", "3000")]);
    serve.request(json!(1), "board.snapshot", json!({ "scope": "all" }));
    let query = serve.host_query("host.settings");
    let id = query["id"].clone();
    serve.send(json!({ "id": id, "params": {} }));
    let response = serve.response(id.clone(), &mut usual_host(""));
    assert_eq!(error_code(&response), "invalid_request", "{response}");

    serve.send(json!({ "id": id, "result": { "roots": "example | work | /example/root" } }));
    let snapshot = serve.response(json!(1), &mut usual_host(""));
    assert_eq!(
        snapshot["result"]["roots"],
        json!([{ "name": "example", "kind": "work", "path": "/example/root" }])
    );
    let memory = serve.call(json!(2), "board.tileMemory", json!({}));
    assert_eq!(memory["result"], json!({ "numbers": {}, "names": {} }));
}

#[test]
fn unanswered_host_queries_time_out_like_a_source_and_the_snapshot_still_comes() {
    let mut serve = Serve::start(&[("AGENT_BOARD_SOURCE_TIMEOUT_MS", "300")]);
    serve.request(json!(1), "board.snapshot", json!({ "scope": "all" }));
    let response = serve.response(json!(1), &mut never_answer);
    let snapshot = &response["result"];
    assert_eq!(snapshot["roots"], json!([]), "{response}");
    let errors = snapshot["errors"]
        .as_array()
        .unwrap_or_else(|| panic!("{response}"));
    assert_eq!(
        errors[0],
        json!({ "source": "settings", "message": "settings timed out" }),
        "{response}"
    );
    assert!(
        errors.contains(&json!({ "source": "workspace", "message": "workspace timed out" })),
        "{response}"
    );

    // Serving goes on after the timeout.
    let memory = serve.call(json!(2), "board.tileMemory", json!({}));
    assert_eq!(memory["result"], json!({ "numbers": {}, "names": {} }));
}

#[test]
fn only_the_history_query_times_out_when_settings_and_workspace_answer() {
    let mut serve = Serve::start(&[("AGENT_BOARD_SOURCE_TIMEOUT_MS", "300")]);
    serve.request(json!(1), "board.snapshot", json!({ "scope": "all" }));
    let snapshot = serve.response(json!(1), &mut |query| match query["method"].as_str() {
        Some("host.settings") => Some(json!({ "roots": "" })),
        Some("host.workspaceList") => {
            Some(json!({ "workspaces": [{ "id": "ws", "path": "/example/root" }] }))
        }
        Some("host.listSessions") => {
            assert_eq!(query["params"]["workspaceId"], "ws");
            None
        }
        other => panic!("unexpected host query {other:?}"),
    });
    let host_errors: Vec<_> = snapshot["result"]["errors"]
        .as_array()
        .unwrap_or_else(|| panic!("{snapshot}"))
        .iter()
        .filter(|error| {
            matches!(
                error["source"].as_str(),
                Some("settings" | "workspace" | "history")
            )
        })
        .cloned()
        .collect();
    assert_eq!(
        host_errors,
        [json!({ "source": "history", "message": "history timed out" })]
    );
    let memory = serve.call(json!(2), "board.tileMemory", json!({}));
    assert_eq!(memory["result"], json!({ "numbers": {}, "names": {} }));
}

fn ledger_and_launcher_fixture() -> Temp {
    let temp = Temp::new();
    let project = temp.path().join("home/project");
    temp.write("home/project/.takt/tasks.yaml", "tasks");
    let ledger = |name: &str, pane: &str, worktree: &str| {
        fs::create_dir_all(project.join(worktree)).unwrap();
        json!({
            "paneKey": pane, "terminalHandle": "terminal", "root": project, "project": "example",
            "name": name, "slug": worktree, "worktreePath": project.join(worktree),
            "branch": "ols/example", "agent": "claude", "createdAt": "2026-01-15T00:00:00.000Z"
        })
    };
    let launcher = |pane: &str, started: &str| {
        json!({"paneKey":pane,"terminalHandle":null,"projectPath":project,
            "pid":10,"startedAt":started,"endedAt":null})
    };
    temp.write(
        "ledgers/valid.json",
        &ledger("Configured task", "pane", "clone").to_string(),
    );
    temp.write(
        "launchers/valid.json",
        &launcher("pane", "2026-01-15T00:00:00.000Z").to_string(),
    );
    temp.write("ledgers/configured-ledger.json", "{");
    temp.write("launchers/configured-launcher.json", "{");
    temp.write(
        "home/.local/state/agent-board/tasks/valid.json",
        &ledger("Default task", "other-pane", "other-clone").to_string(),
    );
    temp.write(
        "home/.local/state/agent-board/takt-launchers/valid.json",
        &launcher("other-pane", "2026-01-15T00:00:01.000Z").to_string(),
    );
    temp.write(
        "home/.local/state/agent-board/tasks/default-ledger.json",
        "{",
    );
    temp.write(
        "home/.local/state/agent-board/takt-launchers/default-launcher.json",
        "{",
    );

    let worktrees = json!({ "result": { "worktrees": [{
        "repo": "example", "displayName": "example", "path": project,
        "workspaceKind": "folder-workspace", "branch": "main", "lastActivityAt": 10,
        "agents": [{"agentType":"claude","state":"working","paneKey":"pane","orcaSessionId":"session"}]
    }] } });
    let tasks = json!({ "tasks": [{
        "name":"ols-example","kind":"running","branch":"ols/example",
        "startedAt":"2026-01-15T00:00:02.000Z","data":{"task":"Configured task"}
    }] });
    for (file, value) in [("bin/orca", worktrees), ("bin/takt", tasks)] {
        let path = temp.write(file, &format!("#!/bin/sh\nprintf '%s\\n' '{}'\n", value));
        fs::set_permissions(path, fs::Permissions::from_mode(0o700)).unwrap();
    }
    temp
}

#[test]
fn serve_reads_ledger_and_launcher_records_from_the_configured_directories() {
    let temp = ledger_and_launcher_fixture();
    let ledger_dir = temp.path().join("ledgers");
    let launcher_dir = temp.path().join("launchers");
    let default_path = temp.path().join("home/project/other-clone");
    let mut serve = Serve::start_in(
        temp,
        &[
            ("AGENT_BOARD_LEDGER_DIR", ledger_dir.to_str().unwrap()),
            (
                "AGENT_BOARD_TAKT_LAUNCHER_DIR",
                launcher_dir.to_str().unwrap(),
            ),
        ],
    );
    serve.request(json!(1), "board.snapshot", json!({ "scope": "all" }));
    let response = serve.response(json!(1), &mut usual_host("example | work | ~/project"));
    let snapshot = &response["result"];
    let tiles = snapshot["tiles"]
        .as_array()
        .unwrap_or_else(|| panic!("{response}"));
    let configured = tiles
        .iter()
        .find(|tile| tile["row"]["name"] == "Configured task")
        .unwrap_or_else(|| panic!("{response}"));
    assert_eq!(
        configured["row"]["taktRuns"][0]["name"], "ols-example",
        "{response}"
    );
    for section in ["tiles", "pinned"] {
        for entry in snapshot[section].as_array().unwrap() {
            assert_no_default_ledger_row(&entry["row"], &default_path);
        }
    }
    for group in snapshot["groups"].as_array().unwrap() {
        for entry in group["rows"].as_array().unwrap() {
            assert_no_default_ledger_row(&entry["row"], &default_path);
        }
    }
    for (source, filename) in [
        ("ledger", "configured-ledger.json"),
        ("takt launchers", "configured-launcher.json"),
    ] {
        let errors: Vec<_> = snapshot["errors"]
            .as_array()
            .unwrap()
            .iter()
            .filter(|error| error["source"] == source)
            .collect();
        assert_eq!(errors.len(), 1, "{response}");
        let message = errors[0]["message"].as_str().unwrap();
        assert!(
            message.contains(filename) && !message.contains("default-"),
            "{response}"
        );
    }
}

fn assert_no_default_ledger_row(row: &Value, default_path: &std::path::Path) {
    assert_ne!(row["name"], "Default task", "{row}");
    assert_ne!(row["path"], default_path.to_str().unwrap(), "{row}");
}

#[test]
fn serve_shows_the_default_ledger_record_in_a_group_without_directory_overrides() {
    let temp = ledger_and_launcher_fixture();
    let default_path = temp.path().join("home/project/other-clone");
    let mut serve = Serve::start_in(temp, &[]);
    serve.request(json!(1), "board.snapshot", json!({ "scope": "all" }));
    let response = serve.response(json!(1), &mut usual_host("example | work | ~/project"));
    assert!(
        response["result"]["groups"]
            .as_array()
            .unwrap()
            .iter()
            .any(|group| {
                group["rows"].as_array().unwrap().iter().any(|entry| {
                    let row = &entry["row"];
                    row["name"] == "Default task" && row["path"] == default_path.to_str().unwrap()
                })
            }),
        "{response}"
    );
}

#[test]
fn a_host_error_answer_is_recorded_as_the_source_failure() {
    let mut serve = Serve::start(&[]);
    serve.request(json!(1), "board.snapshot", json!({ "scope": "all" }));
    let query = serve.host_query("host.settings");
    serve.send(json!({ "id": query["id"].clone(), "error": { "code": "failed", "message": "settings unavailable" } }));
    let response = serve.response(json!(1), &mut usual_host(""));
    let errors = response["result"]["errors"]
        .as_array()
        .unwrap_or_else(|| panic!("{response}"));
    assert_eq!(errors[0]["source"], "settings", "{response}");
    assert!(
        errors[0]["message"]
            .as_str()
            .is_some_and(|message| message.contains("settings unavailable")),
        "{response}"
    );
}

#[test]
fn stdin_closing_while_a_host_query_waits_still_ends_with_code_zero() {
    let mut serve = Serve::start(&[]);
    serve.request(json!(1), "board.snapshot", json!({ "scope": "all" }));
    serve.host_query("host.settings");
    let status = serve.close_and_wait();
    assert_eq!(status.code(), Some(0));
}

// --- cancel --------------------------------------------------------------------------------------------------------

#[test]
fn a_cancelled_request_gets_one_cancelled_error() {
    let mut serve = Serve::start(&[]);
    serve.request(json!(7), "board.snapshot", json!({ "scope": "all" }));
    let query = serve.host_query("host.settings");
    serve.send(json!({ "method": "cancel", "params": { "id": 7 } }));
    let response = serve.response(json!(7), &mut never_answer);
    assert_eq!(error_code(&response), "cancelled", "{response}");
    assert!(response.get("result").is_none(), "{response}");

    // A late answer to the query must not bring a second response for the cancelled request.
    serve.send(json!({ "id": query["id"].clone(), "result": { "roots": "" } }));
    serve.drain(&mut usual_host(""));
    let memory = serve.call(json!(8), "board.tileMemory", json!({}));
    assert_eq!(memory["result"], json!({ "numbers": {}, "names": {} }));
    serve.drain(&mut usual_host(""));
    assert!(
        responses_to(&serve.seen, &json!(7)).is_empty(),
        "{:?}",
        serve.seen
    );
}

#[test]
fn a_cancelled_refresh_still_in_the_queue_never_starts() {
    let mut serve = Serve::start(&[]);
    serve.request(json!(1), "board.snapshot", json!({ "scope": "all" }));
    let first = serve.host_query("host.settings");
    serve.request(json!(2), "board.snapshot", json!({ "scope": "all" }));
    serve.send(json!({ "method": "cancel", "params": { "id": 2 } }));
    let cancelled = serve.response(json!(2), &mut never_answer);
    assert_eq!(error_code(&cancelled), "cancelled", "{cancelled}");

    let mut settings_queries = 0;
    let mut host = |query: &Value| {
        if query["method"] == "host.settings" {
            settings_queries += 1;
        }
        usual_host("")(query)
    };
    serve.send(json!({ "id": first["id"].clone(), "result": { "roots": "" } }));
    let response = serve.response(json!(1), &mut host);
    assert!(response["result"]["roots"].is_array(), "{response}");
    serve.drain(&mut host);
    assert_eq!(
        settings_queries, 0,
        "the cancelled refresh read the settings again"
    );
    assert!(
        responses_to(&serve.seen, &json!(2)).is_empty(),
        "{:?}",
        serve.seen
    );
}

#[test]
fn refreshes_are_answered_in_the_order_they_arrived() {
    let mut serve = Serve::start(&[]);
    serve.request(json!(1), "board.snapshot", json!({ "scope": "all" }));
    let first = serve.host_query("host.settings");
    serve.request(json!(2), "board.snapshot", json!({ "scope": "fast" }));
    // The second refresh waits for the first: no second settings query while the first is unanswered.
    serve.drain(&mut never_answer);
    assert!(
        !serve
            .seen
            .iter()
            .any(|line| line["method"] == "host.settings"),
        "{:?}",
        serve.seen
    );
    serve.send(json!({ "id": first["id"].clone(), "result": { "roots": "" } }));
    let mut order = Vec::new();
    let mut host = usual_host("");
    while order.len() < 2 {
        let line = serve.wait_for(
            "snapshot responses",
            |line| !is_host_query(line) && (line["id"] == 1 || line["id"] == 2),
            &mut host,
        );
        order.push(line["id"].clone());
    }
    assert_eq!(order, vec![json!(1), json!(2)]);
}

#[test]
fn a_cancel_without_an_id_is_invalid_params() {
    let mut serve = Serve::start(&[]);
    serve.send(json!({ "method": "cancel", "params": {} }));
    let response = serve.wait_for(
        "error for the cancel",
        |line| line.get("error").is_some(),
        &mut never_answer,
    );
    assert_eq!(response["id"], Value::Null, "{response}");
    assert_eq!(error_code(&response), "invalid_params", "{response}");
}

#[test]
fn a_cancel_of_an_unknown_id_is_ignored() {
    let mut serve = Serve::start(&[]);
    serve.send(json!({ "method": "cancel", "params": { "id": 999 } }));
    serve.request(json!(3), "board.tileMemory", json!({}));
    let line = serve.next_line(WAIT).expect("a response");
    assert_eq!(
        line,
        json!({ "id": 3, "result": { "numbers": {}, "names": {} } })
    );
}

// --- the files in ~/.local/state/agent-board -------------------------------------------------------------------------

#[test]
fn tile_numbers_and_names_are_kept_and_written_in_format_one() {
    let mut serve = Serve::start(&[]);
    let saved = serve.call(
        json!(1),
        "board.saveTileNumbers",
        json!({ "view": "all", "numbers": [["tile-a", 1, 100]] }),
    );
    assert_eq!(saved, json!({ "id": 1, "result": null }));
    let renamed = serve.call(
        json!(2),
        "board.renameTile",
        json!({ "key": "tile-a", "name": "  first\n  tile  " }),
    );
    assert_eq!(renamed, json!({ "id": 2, "result": "first tile" }));
    let memory = serve.call(json!(3), "board.tileMemory", json!({}));
    let result = &memory["result"];
    assert_eq!(
        result["numbers"],
        json!({ "all": [["tile-a", 1, 100]] }),
        "{memory}"
    );
    assert_eq!(result["names"]["tile-a"]["name"], "first tile", "{memory}");
    assert!(result["names"]["tile-a"]["savedAt"].is_number(), "{memory}");

    let cleared = serve.call(
        json!(4),
        "board.renameTile",
        json!({ "key": "tile-a", "name": null }),
    );
    assert_eq!(cleared, json!({ "id": 4, "result": null }));

    let status = serve.close_and_wait();
    let home = serve.home.clone();
    assert_eq!(status.code(), Some(0));
    let file = home.join(".local/state/agent-board/tile-memory.json");
    let stored: Value = serde_json::from_str(&fs::read_to_string(&file).unwrap()).unwrap();
    assert_eq!(
        stored,
        json!({ "format": 1, "numbers": { "all": [["tile-a", 1, 100]] }, "names": {} })
    );
}

#[test]
fn tile_memory_is_read_from_the_file_left_by_an_earlier_board() {
    let temp = Temp::new();
    temp.write(
        "home/.local/state/agent-board/tile-memory.json",
        r#"{"format":1,"numbers":{"all":[["tile-a",2,50]],"broken":[["x",0,1]]},"names":{"tile-a":{"name":" kept ","savedAt":10},"bad":{"name":"x"}}}"#,
    );
    let mut serve = Serve::start_in(temp, &[]);
    let memory = serve.call(json!(1), "board.tileMemory", json!({}));
    assert_eq!(
        memory["result"],
        json!({ "numbers": { "all": [["tile-a", 2, 50]] }, "names": { "tile-a": { "name": "kept", "savedAt": 10 } } })
    );
}

#[test]
fn tile_memory_in_another_format_is_ignored() {
    let temp = Temp::new();
    temp.write(
        "home/.local/state/agent-board/tile-memory.json",
        r#"{"format":2,"numbers":{"all":[["tile-a",2,50]]},"names":{}}"#,
    );
    let mut serve = Serve::start_in(temp, &[]);
    let memory = serve.call(json!(1), "board.tileMemory", json!({}));
    assert_eq!(memory["result"], json!({ "numbers": {}, "names": {} }));
}

#[test]
fn the_last_snapshot_is_null_before_any_refresh_and_without_a_file() {
    let mut serve = Serve::start(&[]);
    let response = serve.call(json!(1), "board.lastSnapshot", json!({}));
    assert_eq!(response, json!({ "id": 1, "result": null }));
}

#[test]
fn the_last_snapshot_comes_from_the_file_of_an_earlier_board() {
    let temp = Temp::new();
    let snapshot = json!({
        "tiles": [], "roots": [], "pinned": [], "groups": [], "appearance": "dark", "updatedAt": 1768435200000_i64, "errors": []
    });
    temp.write(
        "home/.local/state/agent-board/last-snapshot.json",
        &json!({ "format": 3, "snapshot": snapshot }).to_string(),
    );
    let mut serve = Serve::start_in(temp, &[]);
    let response = serve.call(json!(1), "board.lastSnapshot", json!({}));
    assert_eq!(response["result"], snapshot);
}

#[test]
fn a_last_snapshot_file_in_another_format_is_ignored() {
    let temp = Temp::new();
    temp.write(
        "home/.local/state/agent-board/last-snapshot.json",
        r#"{"format":2,"snapshot":{"tiles":[],"roots":[],"pinned":[],"groups":[],"appearance":"app","updatedAt":1,"errors":[]}}"#,
    );
    let mut serve = Serve::start_in(temp, &[]);
    let response = serve.call(json!(1), "board.lastSnapshot", json!({}));
    assert_eq!(response, json!({ "id": 1, "result": null }));
}

#[test]
fn a_refreshed_snapshot_is_the_last_snapshot_and_is_written_in_format_three() {
    let mut serve = Serve::start(&[]);
    serve.request(json!(1), "board.snapshot", json!({ "scope": "all" }));
    let response = serve.response(
        json!(1),
        &mut usual_host("example | private | /home/example/src/example-root"),
    );
    let snapshot = response["result"].clone();
    let last = serve.call(json!(2), "board.lastSnapshot", json!({}));
    assert_eq!(last["result"], snapshot);

    let status = serve.close_and_wait();
    let home = serve.home.clone();
    assert_eq!(status.code(), Some(0));
    let file = home.join(".local/state/agent-board/last-snapshot.json");
    let stored: Value = serde_json::from_str(&fs::read_to_string(&file).unwrap()).unwrap();
    assert_eq!(stored, json!({ "format": 3, "snapshot": snapshot }));
}

#[test]
fn refresh_workspace_answers_with_a_snapshot() {
    let mut serve = Serve::start(&[]);
    serve.request(
        json!(1),
        "board.refreshWorkspace",
        json!({ "workspaceId": "ws-1" }),
    );
    let response = serve.response(json!(1), &mut usual_host(""));
    assert!(response["result"]["tiles"].is_array(), "{response}");
    assert!(response["result"]["errors"].is_array(), "{response}");
}

// --- stdin closing while requests wait ------------------------------------------------------------------------------

#[test]
fn closing_stdin_cancels_the_refreshes_not_started_and_waits_for_the_running_one() {
    let mut serve = Serve::start(&[("AGENT_BOARD_SOURCE_TIMEOUT_MS", "300")]);
    serve.request(json!(1), "board.snapshot", json!({ "scope": "all" }));
    serve.host_query("host.settings");
    serve.request(json!(2), "board.snapshot", json!({ "scope": "all" }));
    serve.request(json!(3), "board.snapshot", json!({ "scope": "fast" }));
    let status = serve.close_and_wait();
    assert_eq!(status.code(), Some(0), "{:?}", serve.seen);

    let running = responses_to(&serve.seen, &json!(1));
    assert_eq!(running.len(), 1, "{:?}", serve.seen);
    assert!(
        running[0]["result"]["tiles"].is_array(),
        "the running refresh still answers: {:?}",
        serve.seen
    );
    for id in [json!(2), json!(3)] {
        let waiting = responses_to(&serve.seen, &id);
        assert_eq!(waiting.len(), 1, "{id}: {:?}", serve.seen);
        assert_eq!(
            error_code(waiting[0]),
            "cancelled",
            "{id}: {:?}",
            serve.seen
        );
    }
    let settings_queries = serve
        .seen
        .iter()
        .filter(|line| line["method"] == "host.settings")
        .count();
    assert_eq!(
        settings_queries, 0,
        "a refresh that had not started read the settings: {:?}",
        serve.seen
    );
}

// --- a fake orca on PATH --------------------------------------------------------------------------------------------

/// An `orca` on PATH that answers from files in a state folder and records every call, one argument per line.
struct FakeOrca {
    state: PathBuf,
}

impl FakeOrca {
    fn install(temp: &Temp) -> Self {
        let state = temp.path().join("orca-state");
        fs::create_dir_all(&state).unwrap();
        let script = format!(
            r#"#!/bin/sh
state='{state}'
{{ for arg in "$@"; do printf 'arg %s\n' "$arg"; done; printf 'end\n'; }} >> "$state/calls.log"
case "$1 $2" in
  'worktree ps') /bin/cat "$state/worktrees.json" ;;
  'terminal read') /bin/cat "$state/screen.json" ;;
  'agent send'|'terminal send')
    if [ -f "$state/send-failure.json" ]; then /bin/cat "$state/send-failure.json"; exit 1; fi
    if [ "$1" = terminal ] && [ -f "$state/screen-after-send.json" ]; then /bin/cp "$state/screen-after-send.json" "$state/screen.json"; fi
    printf '{{"result":{{}}}}\n' ;;
  *) exit 2 ;;
esac
"#,
            state = state.display()
        );
        let path = temp.write("bin/orca", &script);
        fs::set_permissions(path, fs::Permissions::from_mode(0o700)).unwrap();
        let orca = Self { state };
        orca.worktrees(&[]);
        orca
    }

    fn write(&self, name: &str, value: &Value) {
        fs::write(self.state.join(name), format!("{value}\n")).unwrap();
    }

    /// `orca worktree ps --json` lists one folder workspace at `path` with these agents (no worktree when empty).
    fn worktrees_at(&self, path: &str, agents: &[Value]) {
        let worktrees: Vec<Value> = if agents.is_empty() {
            Vec::new()
        } else {
            vec![json!({
                "repo": "example", "displayName": "example", "path": path,
                "workspaceKind": "folder-workspace", "branch": "main", "lastActivityAt": 10, "agents": agents
            })]
        };
        self.write(
            "worktrees.json",
            &json!({ "result": { "worktrees": worktrees } }),
        );
    }

    fn worktrees(&self, agents: &[Value]) {
        self.worktrees_at("/home/example/src/example-root/app", agents);
    }

    fn screen(&self, name: &str, lines: &[&str]) {
        self.write(
            name,
            &json!({ "result": { "terminal": { "tail": lines } } }),
        );
    }

    fn calls(&self) -> Vec<Vec<String>> {
        let text = fs::read_to_string(self.state.join("calls.log")).unwrap_or_default();
        let mut calls = Vec::new();
        let mut current = Vec::new();
        for line in text.lines() {
            if line == "end" {
                calls.push(std::mem::take(&mut current));
            } else {
                current.push(line.strip_prefix("arg ").unwrap_or(line).to_owned());
            }
        }
        calls
    }

    fn calls_starting(&self, first: &str, second: &str) -> Vec<Vec<String>> {
        self.calls()
            .into_iter()
            .filter(|call| call.len() >= 2 && call[0] == first && call[1] == second)
            .collect()
    }

    fn forget_calls(&self) {
        let _ = fs::remove_file(self.state.join("calls.log"));
    }
}

fn args(list: &[&str]) -> Vec<String> {
    list.iter().map(|arg| (*arg).to_owned()).collect()
}

fn claude_terminal(session: &str, address: &str, state: &str) -> Value {
    json!({
        "agentType": "claude", "state": state, "paneKey": "tab-1:leaf-1",
        "orcaSessionId": session, "address": address
    })
}

fn chat_agent(session: &str, state: &str) -> Value {
    json!({
        "agentType": "codex", "state": state, "paneKey": "structured-agent-session-1", "orcaSessionId": session
    })
}

/// Starts serve with the fake orca and refreshes once, so the board knows the agents orca lists now.
fn serve_after_a_refresh(agents: &[Value]) -> (Serve, FakeOrca) {
    let temp = Temp::new();
    let orca = FakeOrca::install(&temp);
    orca.worktrees(agents);
    let mut serve = Serve::start_in(temp, &[("AGENT_BOARD_SOURCE_TIMEOUT_MS", "3000")]);
    serve.request(
        json!("refresh"),
        "board.snapshot",
        json!({ "scope": "fast" }),
    );
    let response = serve.response(json!("refresh"), &mut usual_host(""));
    assert!(response["result"]["tiles"].is_array(), "{response}");
    orca.forget_calls();
    (serve, orca)
}

/// Every object in `value` whose `key` is `wanted`.
fn objects_with<'a>(value: &'a Value, key: &str, wanted: &str) -> Vec<&'a Value> {
    let mut found = Vec::new();
    let mut stack = vec![value];
    while let Some(next) = stack.pop() {
        match next {
            Value::Object(map) => {
                if map.get(key).and_then(Value::as_str) == Some(wanted) {
                    found.push(next);
                }
                stack.extend(map.values());
            }
            Value::Array(items) => stack.extend(items),
            _ => {}
        }
    }
    found
}

// --- board.readDialog and board.answerDialog ------------------------------------------------------------------------

const DIALOG_RULE: &str = "────────────────────────────────────────";
const PERMISSION: &[&str] = &[
    "⏺ Running the tests",
    DIALOG_RULE,
    " Bash command",
    " npm test",
    " Do you want to proceed?",
    " ❯ 1. Yes",
    "   2. No",
    " esc to cancel",
];

#[test]
fn read_dialog_reads_the_dialog_drawn_above_the_footer() {
    let (mut serve, orca) =
        serve_after_a_refresh(&[claude_terminal("session-t", "term-1", "permission")]);
    orca.screen("screen.json", PERMISSION);
    let response = serve.call(
        json!(1),
        "board.readDialog",
        json!({ "orcaSessionId": "session-t" }),
    );
    let dialog = &response["result"];
    assert_eq!(dialog["kind"], "permission", "{response}");
    assert_eq!(dialog["title"], "Bash command", "{response}");
    assert_eq!(dialog["prompt"], "Do you want to proceed?", "{response}");
    assert_eq!(dialog["body"], json!(["npm test"]), "{response}");
    let numbers: Vec<&Value> = dialog["options"]
        .as_array()
        .unwrap_or_else(|| panic!("{response}"))
        .iter()
        .map(|option| &option["number"])
        .collect();
    assert_eq!(numbers, [&json!(1), &json!(2)], "{response}");
    assert_eq!(dialog["options"][0]["current"], true, "{response}");
    assert_eq!(dialog["multi"], false, "{response}");
    assert_eq!(dialog["canMove"], false, "{response}");
    let id = dialog["id"]
        .as_str()
        .unwrap_or_else(|| panic!("{response}"));
    assert!(
        id.len() == 16 && id.chars().all(|c| c.is_ascii_hexdigit()),
        "{response}"
    );
    assert_eq!(
        orca.calls_starting("terminal", "read"),
        [args(&[
            "terminal",
            "read",
            "--terminal",
            "term-1",
            "--screen",
            "--json"
        ])]
    );
}

#[test]
fn read_dialog_gives_null_when_the_footer_is_not_at_the_bottom_or_the_numbers_skip() {
    let (mut serve, orca) =
        serve_after_a_refresh(&[claude_terminal("session-t", "term-1", "permission")]);
    let mut scrolled: Vec<&str> = PERMISSION.to_vec();
    scrolled.extend(["later output"; 8]);
    orca.screen("screen.json", &scrolled);
    let response = serve.call(
        json!(1),
        "board.readDialog",
        json!({ "orcaSessionId": "session-t" }),
    );
    assert_eq!(response, json!({ "id": 1, "result": null }));

    orca.screen(
        "screen.json",
        &[DIALOG_RULE, "  ❯ 1. Yes", "    3. No", "  esc to cancel"],
    );
    let response = serve.call(
        json!(2),
        "board.readDialog",
        json!({ "orcaSessionId": "session-t" }),
    );
    assert_eq!(response, json!({ "id": 2, "result": null }));
}

#[test]
fn read_dialog_of_an_agent_that_is_not_a_claude_terminal_is_invalid_params() {
    let (mut serve, orca) = serve_after_a_refresh(&[chat_agent("session-c", "permission")]);
    for (index, session) in ["session-c", "session-missing"].into_iter().enumerate() {
        let id = json!(index + 1);
        let response = serve.call(id, "board.readDialog", json!({ "orcaSessionId": session }));
        assert_invalid_params(&response, "ボードにない Claude Code のターミナルです");
    }
    assert!(
        orca.calls_starting("terminal", "read").is_empty(),
        "{:?}",
        orca.calls()
    );
}

#[test]
fn answer_dialog_reads_the_screen_again_and_sends_no_key_when_the_dialog_changed() {
    let (mut serve, orca) =
        serve_after_a_refresh(&[claude_terminal("session-t", "term-1", "permission")]);
    orca.screen("screen.json", PERMISSION);
    let read = serve.call(
        json!(1),
        "board.readDialog",
        json!({ "orcaSessionId": "session-t" }),
    );
    let shown = read["result"].clone();
    assert!(shown["id"].is_string(), "{read}");

    // The person answered in the terminal meanwhile: the screen now holds another dialog.
    orca.screen(
        "screen.json",
        &[
            DIALOG_RULE,
            " Edit file",
            " Do you want to make this edit?",
            " ❯ 1. Yes",
            "   2. No",
            " esc to cancel",
        ],
    );
    let response = serve.call(
        json!(2),
        "board.answerDialog",
        json!({ "orcaSessionId": "session-t", "id": shown["id"], "answer": 1 }),
    );
    let result = &response["result"];
    assert_eq!(result["status"], "changed", "{response}");
    assert_eq!(result["dialog"]["title"], "Edit file", "{response}");
    assert_ne!(result["dialog"]["id"], shown["id"], "{response}");
    assert!(
        orca.calls_starting("terminal", "send").is_empty(),
        "no key may be typed into a changed dialog: {:?}",
        orca.calls()
    );
}

#[test]
fn answer_dialog_sends_no_key_when_the_dialog_disappears_from_the_same_terminal() {
    let (mut serve, orca) =
        serve_after_a_refresh(&[claude_terminal("session-t", "term-1", "permission")]);
    orca.screen("screen.json", PERMISSION);
    let shown = serve.call(
        json!(1),
        "board.readDialog",
        json!({ "orcaSessionId": "session-t" }),
    );
    assert!(shown["result"]["id"].is_string(), "{shown}");
    orca.forget_calls();
    orca.screen("screen.json", &["Ready"]);
    let response = serve.call(
        json!(2),
        "board.answerDialog",
        json!({ "orcaSessionId": "session-t", "id": shown["result"]["id"], "answer": 1 }),
    );
    assert_eq!(
        response["result"],
        json!({ "status": "changed", "dialog": null }),
        "{response}"
    );
    assert_eq!(
        orca.calls(),
        [
            args(&["worktree", "ps", "--json"]),
            args(&[
                "terminal",
                "read",
                "--terminal",
                "term-1",
                "--screen",
                "--json"
            ])
        ]
    );
}

#[test]
fn answer_dialog_types_the_key_into_the_terminal_orca_lists_now_and_reads_the_next_dialog() {
    let (mut serve, orca) =
        serve_after_a_refresh(&[claude_terminal("session-t", "term-1", "permission")]);
    orca.screen("screen.json", PERMISSION);
    let read = serve.call(
        json!(1),
        "board.readDialog",
        json!({ "orcaSessionId": "session-t" }),
    );
    let id = read["result"]["id"].clone();
    assert!(id.is_string(), "{read}");

    // Orca now lists another handle for the same agent; after the key the dialog is gone.
    orca.worktrees(&[claude_terminal("session-t", "term-2", "permission")]);
    orca.screen(
        "screen-after-send.json",
        &["⏺ Running the tests", "  ⎿  passed"],
    );
    orca.forget_calls();
    let started = Instant::now();
    let response = serve.call(
        json!(2),
        "board.answerDialog",
        json!({ "orcaSessionId": "session-t", "id": id, "answer": 1 }),
    );
    assert_eq!(
        response["result"],
        json!({ "status": "sent", "dialog": null }),
        "{response}"
    );
    assert!(
        started.elapsed() >= Duration::from_millis(400),
        "the dialog is read again only after it settles"
    );
    let calls = orca.calls();
    let reads_and_sends: Vec<&Vec<String>> = calls
        .iter()
        .filter(|call| call.first().map(String::as_str) == Some("terminal"))
        .collect();
    assert_eq!(
        reads_and_sends,
        [
            &args(&[
                "terminal",
                "read",
                "--terminal",
                "term-2",
                "--screen",
                "--json"
            ]),
            &args(&[
                "terminal",
                "send",
                "--terminal",
                "term-2",
                "--text=1",
                "--json"
            ]),
            &args(&[
                "terminal",
                "read",
                "--terminal",
                "term-2",
                "--screen",
                "--json"
            ]),
        ],
        "{calls:?}"
    );
}

#[test]
fn answer_dialog_with_a_choice_the_dialog_does_not_have_is_invalid_params() {
    let (mut serve, orca) =
        serve_after_a_refresh(&[claude_terminal("session-t", "term-1", "permission")]);
    orca.screen("screen.json", PERMISSION);
    let read = serve.call(
        json!(1),
        "board.readDialog",
        json!({ "orcaSessionId": "session-t" }),
    );
    let id = read["result"]["id"].clone();
    for (index, answer) in [json!(3), json!("next")].into_iter().enumerate() {
        let request = json!(index + 2);
        let response = serve.call(
            request,
            "board.answerDialog",
            json!({ "orcaSessionId": "session-t", "id": id, "answer": answer }),
        );
        assert_invalid_params(&response, "その選択肢はありません");
    }
    assert!(
        orca.calls_starting("terminal", "send").is_empty(),
        "{:?}",
        orca.calls()
    );
}

#[test]
fn answer_dialog_fails_without_a_key_when_orca_no_longer_lists_the_terminal() {
    let (mut serve, orca) =
        serve_after_a_refresh(&[claude_terminal("session-t", "term-1", "permission")]);
    orca.worktrees(&[]);
    let response = serve.call(
        json!(1),
        "board.answerDialog",
        json!({ "orcaSessionId": "session-t", "id": "0123456789abcdef", "answer": 1 }),
    );
    assert_eq!(
        response["result"],
        json!({ "status": "failed", "message": "送り先は現在利用できません", "dialog": null }),
        "{response}"
    );
    assert!(
        orca.calls_starting("terminal", "send").is_empty(),
        "{:?}",
        orca.calls()
    );
}

// --- board.send to chat and terminal agents --------------------------------------------------------------------------

fn send_params(target: Value, text: &str, mode: &str) -> Value {
    json!({ "target": target, "text": text, "mode": mode })
}

fn chat_target(session: &str) -> Value {
    json!({ "kind": "chat", "orcaSessionId": session, "paneKey": "structured-agent-session-1" })
}

#[test]
fn a_chat_send_lists_the_agents_again_and_passes_the_body_as_one_text_argument() {
    let (mut serve, orca) = serve_after_a_refresh(&[chat_agent("session-c", "working")]);
    for (index, (mode, now)) in [("queue", false), ("now", true)].into_iter().enumerate() {
        orca.forget_calls();
        let id = json!(index + 1);
        let response = serve.call(
            id,
            "board.send",
            send_params(chat_target("session-c"), "--hello", mode),
        );
        assert_eq!(
            response["result"],
            json!({ "status": "accepted", "message": "送信を受け付けました" }),
            "{response}"
        );
        let mut expected = args(&[
            "agent",
            "send",
            "orca_session_id:session-c",
            "--text=--hello",
        ]);
        if now {
            expected.push("--now".to_owned());
        }
        expected.push("--json".to_owned());
        let calls = orca.calls();
        assert_eq!(
            calls,
            [args(&["worktree", "ps", "--json"]), expected],
            "{mode}"
        );
    }
}

#[test]
fn a_chat_send_uses_the_requested_session_when_two_agents_share_a_worktree() {
    let first = chat_agent("session-a", "working");
    let mut second = chat_agent("session-b", "working");
    second["paneKey"] = json!("structured-agent-session-2");
    let (mut serve, orca) = serve_after_a_refresh(&[first, second]);
    let mut second_target = chat_target("session-b");
    second_target["paneKey"] = json!("structured-agent-session-2");
    let response = serve.call(
        json!(1),
        "board.send",
        send_params(second_target, "second agent", "queue"),
    );
    assert_eq!(response["result"]["status"], "accepted", "{response}");
    assert_eq!(
        orca.calls(),
        [
            args(&["worktree", "ps", "--json"]),
            args(&[
                "agent",
                "send",
                "orca_session_id:session-b",
                "--text=second agent",
                "--json"
            ])
        ]
    );
}

#[test]
fn a_chat_send_now_to_an_agent_that_is_not_working_fails_without_sending() {
    let (mut serve, orca) = serve_after_a_refresh(&[chat_agent("session-c", "waiting")]);
    let response = serve.call(
        json!(1),
        "board.send",
        send_params(chat_target("session-c"), "hello", "now"),
    );
    assert_eq!(
        response["result"],
        json!({ "status": "failed", "message": "送り先は作業中ではありません。並ぶを選んでください" }),
        "{response}"
    );
    assert!(
        orca.calls_starting("agent", "send").is_empty(),
        "{:?}",
        orca.calls()
    );
}

#[test]
fn a_send_to_an_agent_orca_no_longer_lists_is_gone() {
    let (mut serve, orca) = serve_after_a_refresh(&[chat_agent("session-c", "working")]);
    orca.worktrees(&[]);
    let response = serve.call(
        json!(1),
        "board.send",
        send_params(chat_target("session-c"), "hello", "queue"),
    );
    assert_eq!(
        response["result"],
        json!({ "status": "gone", "message": "送り先は現在利用できません" }),
        "{response}"
    );
    assert!(
        orca.calls_starting("agent", "send").is_empty(),
        "{:?}",
        orca.calls()
    );
}

#[test]
fn a_send_to_an_agent_not_on_the_board_is_invalid_params() {
    let (mut serve, orca) = serve_after_a_refresh(&[chat_agent("session-c", "working")]);
    let response = serve.call(
        json!(1),
        "board.send",
        send_params(chat_target("session-other"), "hello", "queue"),
    );
    assert_invalid_params(&response, "ボードにない送り先です");
    assert!(orca.calls().is_empty(), "{:?}", orca.calls());
}

#[test]
fn a_terminal_send_uses_the_handle_orca_lists_now_and_presses_enter() {
    let (mut serve, orca) =
        serve_after_a_refresh(&[claude_terminal("session-t", "term-1", "waiting")]);
    orca.worktrees(&[claude_terminal("session-t", "term-2", "waiting")]);
    let target = json!({ "kind": "terminal", "paneKey": "tab-1:leaf-1", "terminalId": "term-1", "orcaSessionId": "session-t" });
    let response = serve.call(
        json!(1),
        "board.send",
        send_params(target, "run it", "queue"),
    );
    assert_eq!(
        response["result"],
        json!({ "status": "accepted", "message": "送信を受け付けました" }),
        "{response}"
    );
    assert_eq!(
        orca.calls_starting("terminal", "send"),
        [args(&[
            "terminal",
            "send",
            "--terminal",
            "term-2",
            "--text=run it",
            "--enter",
            "--json"
        ])]
    );
}

#[test]
fn a_terminal_send_reports_not_found_with_the_structured_cli_message() {
    let (mut serve, orca) =
        serve_after_a_refresh(&[claude_terminal("session-t", "term-1", "waiting")]);
    orca.write(
        "send-failure.json",
        &json!({ "error": { "code": "not_found", "message": "terminal not found" } }),
    );
    let target = json!({ "kind": "terminal", "paneKey": "tab-1:leaf-1", "terminalId": "term-1", "orcaSessionId": "session-t" });
    let response = serve.call(
        json!(1),
        "board.send",
        send_params(target, "hello", "queue"),
    );
    assert_eq!(
        response["result"],
        json!({ "status": "failed", "message": "terminal not found" }),
        "{response}"
    );
    assert_eq!(
        orca.calls_starting("terminal", "send"),
        [args(&[
            "terminal",
            "send",
            "--terminal",
            "term-1",
            "--text=hello",
            "--enter",
            "--json"
        ])]
    );
}

#[test]
fn an_orca_answer_that_cannot_tell_whether_it_delivered_is_unknown_without_the_body() {
    let (mut serve, orca) = serve_after_a_refresh(&[chat_agent("session-c", "working")]);
    orca.write(
        "send-failure.json",
        &json!({ "error": { "code": "runtime_timeout", "message": "could not confirm secret body" } }),
    );
    let response = serve.call(
        json!(1),
        "board.send",
        send_params(chat_target("session-c"), "secret body", "queue"),
    );
    assert_eq!(
        response["result"],
        json!({ "status": "unknown", "message": "could not confirm ［本文省略］" }),
        "{response}"
    );
}

#[test]
fn an_orca_send_error_with_another_code_is_failed_without_the_body() {
    let (mut serve, orca) = serve_after_a_refresh(&[chat_agent("session-c", "working")]);
    orca.write(
        "send-failure.json",
        &json!({ "error": { "code": "not_found", "message": "no session for secret body" } }),
    );
    let response = serve.call(
        json!(1),
        "board.send",
        send_params(chat_target("session-c"), "secret body", "queue"),
    );
    assert_eq!(
        response["result"],
        json!({ "status": "failed", "message": "no session for ［本文省略］" }),
        "{response}"
    );
}

// --- times without an offset ----------------------------------------------------------------------------------------

#[test]
fn a_time_without_an_offset_is_read_in_the_local_time_zone() {
    let temp = Temp::new();
    let orca = FakeOrca::install(&temp);
    let path = temp.path().join("home/src/example-root/app");
    let agent = |session: &str, updated: &str| {
        json!({ "agentType": "claude", "state": "working", "paneKey": format!("tab-{session}:leaf-1"),
            "orcaSessionId": session, "updatedAt": updated })
    };
    orca.worktrees_at(
        path.to_str().unwrap(),
        &[
            agent("local-time", "2026-01-15T09:00:00"),
            agent("date-only", "2026-01-15"),
            agent("with-offset", "2026-01-15T09:00:00Z"),
        ],
    );
    let mut serve = Serve::start_in(
        temp,
        &[
            ("TZ", "Asia/Tokyo"),
            ("AGENT_BOARD_SOURCE_TIMEOUT_MS", "3000"),
        ],
    );
    serve.request(json!(1), "board.snapshot", json!({ "scope": "fast" }));
    let response = serve.response(
        json!(1),
        &mut usual_host("example | work | ~/src/example-root"),
    );
    for (session, expected) in [
        ("local-time", 1768435200000_i64),
        ("date-only", 1768435200000),
        ("with-offset", 1768467600000),
    ] {
        let agents = objects_with(&response["result"], "orcaSessionId", session);
        assert!(!agents.is_empty(), "{session}: {response}");
        for agent in agents {
            assert_eq!(agent["updatedAt"], json!(expected), "{session}: {agent}");
        }
    }
}

// --- sessions with null or missing fields ---------------------------------------------------------------------------

#[test]
fn a_session_with_a_null_title_and_no_update_time_keeps_the_history() {
    let temp = Temp::new();
    let orca = FakeOrca::install(&temp);
    let path = temp.path().join("home/src/example-root/app");
    let path = path.to_str().unwrap().to_owned();
    orca.worktrees_at(&path, &[claude_terminal("session-t", "term-1", "working")]);
    let mut serve = Serve::start_in(temp, &[("AGENT_BOARD_SOURCE_TIMEOUT_MS", "3000")]);
    serve.request(json!(1), "board.snapshot", json!({ "scope": "fast" }));
    let workspace_path = path.clone();
    let response = serve.response(json!(1), &mut |query: &Value| match query["method"].as_str() {
        Some("host.settings") => Some(json!({ "roots": "example | work | ~/src/example-root" })),
        Some("host.workspaceList") => Some(json!({ "workspaces": [{ "id": "ws-1", "path": workspace_path, "hostId": null }] })),
        Some("host.listSessions") => Some(json!({ "sessions": [
            { "sessionId": "history-1", "agent": "claude", "title": null, "workspaceId": "ws-1", "branch": null, "running": false },
            { "sessionId": "history-2", "agent": "claude", "title": "kept", "workspaceId": "ws-1", "branch": "main",
              "updatedAt": 1768435200000_i64, "running": true }
        ], "truncated": false })),
        other => panic!("unexpected host query {other:?}"),
    });
    let snapshot = &response["result"];
    let history_errors: Vec<_> = snapshot["errors"]
        .as_array()
        .unwrap_or_else(|| panic!("{response}"))
        .iter()
        .filter(|error| error["source"] == "history")
        .collect();
    assert!(history_errors.is_empty(), "{response}");

    let untitled = objects_with(snapshot, "sessionId", "history-1");
    assert!(!untitled.is_empty(), "{response}");
    for session in untitled {
        assert_eq!(session["title"], Value::Null, "{session}");
        assert!(
            session.get("updatedAt").is_none(),
            "a missing field stays missing: {session}"
        );
    }
    let kept = objects_with(snapshot, "sessionId", "history-2");
    assert!(!kept.is_empty(), "{response}");
    for session in kept {
        assert_eq!(session["title"], "kept", "{session}");
        assert_eq!(session["updatedAt"], json!(1768435200000_i64), "{session}");
    }
}

// --- board.openTarget -----------------------------------------------------------------------------------------------

const OPEN_ROOTS: &str = "private | private | ~/src/private-root\nwork | work | ~/src/work-root\nexample-root | work | ~/src/example-root";
const NO_BOARD_FILE_SETTING: &str = "プラグイン設定の「ボードのファイル」に、.agentboard ファイルのパスを 1 行に 1 つずつ入れてください";

/// A home with the board files of open-board.test.ts, and the workspaces Orca lists for it.
fn open_target_home() -> (Temp, Value) {
    let temp = Temp::new();
    for (file, text) in [
        ("home/src/private-root/data/board.agentboard", "private\n"),
        ("home/src/work-root/data/board.agentboard", "work\n"),
        ("home/src/private-root/all.agentboard", ""),
        (
            "home/src/work-root/data/example.agentboard",
            " Example-Root \r\nnotes",
        ),
        (
            "home/src/work-root/data/second-line.agentboard",
            "\nexample-root\n",
        ),
        (
            "home/src/private-root/projects/sample-app/app.agentboard",
            "",
        ),
        ("home/elsewhere/loose.agentboard", ""),
    ] {
        temp.write(file, text);
    }
    let home = temp.path().join("home");
    let at = |relative: &str| home.join(relative).to_str().unwrap().to_owned();
    let workspace = |id: &str, kind: &str, relative: &str| json!({ "id": id, "kind": kind, "name": id, "path": at(relative), "branch": null, "hostId": null });
    let workspaces = json!([
        workspace("ws-private", "folder", "src/private-root"),
        workspace(
            "ws-private-app",
            "worktree",
            "src/private-root/projects/sample-app"
        ),
        workspace("ws-work", "folder", "src/work-root"),
        workspace("ws-work-app", "worktree", "src/work-root/projects/work-app"),
        workspace("ws-other", "folder", "other"),
        workspace("ws-example", "folder", "src/example-root"),
        workspace(
            "ws-example-app",
            "worktree",
            "src/example-root/projects/example-project"
        ),
    ]);
    (temp, workspaces)
}

fn open_board_response(temp: Temp, board_file: &str, method: &str, params: Value) -> Value {
    let mut serve = Serve::start_in(temp, &[]);
    serve.request(json!(1), method, params);
    serve.response(
        json!(1),
        &mut |query: &Value| match query["method"].as_str() {
            Some("host.settings") => Some(json!({ "roots": OPEN_ROOTS, "boardFile": board_file })),
            other => panic!("{method} asks only for the settings, not {other:?}"),
        },
    )
}

fn open_target(board_file: &str, focused: Value) -> Value {
    let (temp, workspaces) = open_target_home();
    let response = open_board_response(
        temp,
        board_file,
        "board.openTarget",
        json!({ "workspaces": workspaces, "workspaceId": focused }),
    );
    assert!(response.get("error").is_none(), "{response}");
    response["result"].clone()
}

#[test]
fn check_board_files_returns_guidance_unless_a_configured_file_is_readable() {
    let no_file = json!({ "message": NO_BOARD_FILE_SETTING });
    for (setting, expected) in [
        ("", no_file.clone()),
        ("relative/board.agentboard", no_file),
        (
            "~/src/missing.agentboard\n~/src/also-missing.agentboard",
            json!({ "message": "ボードのファイルが見つかりません" }),
        ),
        (
            "~/src/missing.agentboard\n~/src/work-root/data/board.agentboard",
            Value::Null,
        ),
    ] {
        let (temp, _) = open_target_home();
        let response = open_board_response(temp, setting, "board.checkBoardFiles", json!({}));
        assert_eq!(response.get("result"), Some(&expected), "{response}");
    }
}

#[test]
fn open_target_rejects_a_null_workspace_list_even_without_board_settings() {
    let (temp, _) = open_target_home();
    let response = open_board_response(
        temp,
        "",
        "board.openTarget",
        json!({ "workspaces": null, "workspaceId": null }),
    );
    assert_invalid_params(&response, "ワークスペースの指定が無効です");
}

fn opens(workspace_id: &str, path: &str) -> Value {
    json!({ "workspaceId": workspace_id, "path": path })
}

#[test]
fn open_target_reads_current_settings_after_an_unfinished_open_command() {
    let (temp, workspaces) = open_target_home();
    let mut serve = Serve::start_in(temp, &[]);
    serve.request(json!(1), "board.checkBoardFiles", json!({}));
    let checked = serve.response(json!(1), &mut |query| {
        assert_eq!(query["method"], "host.settings");
        Some(json!({ "roots": OPEN_ROOTS, "boardFile": "~/src/work-root/data/board.agentboard" }))
    });
    assert_eq!(checked.get("result"), Some(&Value::Null), "{checked}");

    // If a workspace API fails, the connector sends no target request for that command.
    serve.request(
        json!(2),
        "board.openTarget",
        json!({ "workspaces": workspaces, "workspaceId": "ws-work-app" }),
    );
    let mut queries = Vec::new();
    let guidance = serve.response(json!(2), &mut |query| {
        assert_eq!(query["method"], "host.settings");
        queries.push(query["params"].clone());
        Some(json!({ "boardFile": "~/src/missing.agentboard" }))
    });
    assert_eq!(
        guidance["result"],
        json!({ "message": "ボードのファイルが見つかりません" }),
        "{guidance}"
    );
    assert_eq!(queries, [json!({"request": "board.openTarget"})]);
}

#[test]
fn cancelling_board_file_check_does_not_affect_later_open_target() {
    let (temp, workspaces) = open_target_home();
    let mut serve = Serve::start_in(temp, &[]);

    serve.request(json!(1), "board.checkBoardFiles", json!({}));
    let query = serve.host_query("host.settings");
    serve.send(json!({ "method": "cancel", "params": { "id": 1 } }));
    let cancelled = serve.response(json!(1), &mut never_answer);
    assert_eq!(error_code(&cancelled), "cancelled", "{cancelled}");
    serve.send(json!({
        "id": query["id"].clone(),
        "result": { "roots": OPEN_ROOTS, "boardFile": "~/src/work-root/data/board.agentboard" }
    }));
    serve.drain(&mut never_answer);

    serve.request(
        json!(2),
        "board.openTarget",
        json!({ "workspaces": workspaces, "workspaceId": "ws-work-app" }),
    );
    let mut queries = Vec::new();
    let standalone = serve.response(json!(2), &mut |query| {
        assert_eq!(query["method"], "host.settings");
        queries.push(query["params"].clone());
        Some(json!({}))
    });
    assert_eq!(
        standalone["result"],
        json!({"message": NO_BOARD_FILE_SETTING}),
        "{standalone}"
    );
    assert_eq!(query["params"], json!({"request": "board.checkBoardFiles"}));
    assert_eq!(queries, [json!({"request": "board.openTarget"})]);
    assert!(responses_to(&serve.seen, &json!(1)).is_empty());
    serve.request(json!(3), "board.snapshot", json!({"scope": "all"}));
    assert_eq!(serve.host_query("host.settings")["params"], json!({}));
}

#[test]
fn open_target_prefers_the_board_of_the_focused_root_before_the_board_of_its_kind() {
    let boards = "~/src/work-root/data/board.agentboard\n~/src/work-root/data/example.agentboard";
    for focused in ["ws-example", "ws-example-app"] {
        assert_eq!(
            open_target(boards, json!(focused)),
            opens("ws-work", "data/example.agentboard"),
            "{focused}"
        );
    }
}

#[test]
fn open_target_takes_the_board_of_the_kind_then_an_empty_board_for_a_root_without_its_own_board() {
    let boards = "~/src/work-root/data/example.agentboard\n~/src/work-root/data/board.agentboard";
    assert_eq!(
        open_target(boards, json!("ws-work")),
        opens("ws-work", "data/board.agentboard")
    );
    let with_all = "~/src/work-root/data/example.agentboard\n~/src/private-root/all.agentboard";
    assert_eq!(
        open_target(with_all, json!("ws-private")),
        opens("ws-private", "all.agentboard")
    );
}

#[test]
fn open_target_prefers_the_private_board_from_a_private_workspace() {
    let boards = "~/src/private-root/all.agentboard\n~/src/work-root/data/board.agentboard\n~/src/private-root/data/board.agentboard";
    assert_eq!(
        open_target(boards, json!("ws-private-app")),
        opens("ws-private", "data/board.agentboard")
    );
}

#[test]
fn open_target_opens_the_only_board_from_a_workspace_of_another_kind() {
    assert_eq!(
        open_target(
            "~/src/work-root/data/board.agentboard",
            json!("ws-private-app")
        ),
        opens("ws-work", "data/board.agentboard")
    );
}

#[test]
fn open_target_does_not_read_a_root_name_on_the_second_line() {
    let boards = "~/src/private-root/all.agentboard\n~/src/work-root/data/second-line.agentboard";
    assert_eq!(
        open_target(boards, json!("ws-example")),
        opens("ws-private", "all.agentboard")
    );
}

#[test]
fn open_target_outside_every_root_or_without_a_focused_workspace_takes_an_unscoped_board_then_the_first()
 {
    let both = "~/src/private-root/data/board.agentboard\n~/src/work-root/data/board.agentboard";
    let with_all = format!("{both}\n~/src/private-root/all.agentboard");
    assert_eq!(
        open_target(&with_all, json!("ws-other")),
        opens("ws-private", "all.agentboard")
    );
    assert_eq!(
        open_target(both, Value::Null),
        opens("ws-private", "data/board.agentboard")
    );
    assert_eq!(
        open_target(both, json!("ws-work-app")),
        opens("ws-work", "data/board.agentboard")
    );
}

#[test]
fn open_target_opens_the_board_in_the_deepest_workspace_that_holds_it() {
    let board = "~/src/private-root/projects/sample-app/app.agentboard";
    assert_eq!(
        open_target(board, json!("ws-work")),
        opens("ws-private-app", "app.agentboard")
    );
}

#[test]
fn open_target_without_a_usable_setting_or_with_missing_files_says_so() {
    let no_file = json!({ "message": "プラグイン設定の「ボードのファイル」に、.agentboard ファイルのパスを 1 行に 1 つずつ入れてください" });
    for setting in ["", "relative/board.agentboard\n~/src/private-root/notes.md"] {
        assert_eq!(
            open_target(setting, json!("ws-work")),
            no_file,
            "{setting:?}"
        );
    }
    assert_eq!(
        open_target("~/src/missing.agentboard", json!("ws-work")),
        json!({ "message": "ボードのファイルが見つかりません" })
    );
}

#[test]
fn open_target_reports_a_board_file_outside_every_workspace() {
    assert_eq!(
        open_target("~/elsewhere/loose.agentboard", json!("ws-work")),
        json!({ "message": "ボードのファイルを含むワークスペースが Orca にありません" })
    );
}

// --- ledgers created at the same time -------------------------------------------------------------------------------

#[test]
fn ledgers_created_at_the_same_time_are_numbered_in_locale_compare_order_of_their_pane_keys() {
    let temp = Temp::new();
    let orca = FakeOrca::install(&temp);
    let project = temp.path().join("home/project");
    let clone = project.join("clone");
    fs::create_dir_all(&clone).unwrap();
    let panes = ["tab-10:leaf-1", "tab-1:leaf-1", "tab-2:leaf-1"];
    for (index, pane) in panes.into_iter().enumerate() {
        temp.write(
            &format!("ledgers/ledger-{index}.json"),
            &json!({
                "paneKey": pane, "terminalHandle": "terminal", "root": project, "project": "example",
                "name": "Same task", "slug": "clone", "worktreePath": clone,
                "branch": "ols/example", "agent": "claude", "createdAt": "2026-01-15T00:00:00.000Z"
            })
            .to_string(),
        );
    }
    let agents: Vec<Value> = panes
        .iter()
        .enumerate()
        .map(|(index, pane)| {
            json!({ "agentType": "claude", "state": "working", "paneKey": pane, "orcaSessionId": format!("session-{index}") })
        })
        .collect();
    orca.worktrees_at(project.to_str().unwrap(), &agents);
    let ledger_dir = temp.path().join("ledgers");
    let mut serve = Serve::start_in(
        temp,
        &[
            ("AGENT_BOARD_LEDGER_DIR", ledger_dir.to_str().unwrap()),
            ("AGENT_BOARD_SOURCE_TIMEOUT_MS", "3000"),
        ],
    );
    serve.request(json!(1), "board.snapshot", json!({ "scope": "fast" }));
    let response = serve.response(json!(1), &mut usual_host("example | work | ~/project"));
    let names: std::collections::HashMap<String, String> = response["result"]["tiles"]
        .as_array()
        .unwrap_or_else(|| panic!("{response}"))
        .iter()
        .map(|tile| {
            (
                tile["row"]["key"].as_str().unwrap_or_default().to_owned(),
                tile["row"]["name"].as_str().unwrap_or_default().to_owned(),
            )
        })
        .collect();
    assert_eq!(
        names.get("tab-1:leaf-1").map(String::as_str),
        Some("Same task"),
        "{response}"
    );
    assert_eq!(
        names.get("tab-10:leaf-1").map(String::as_str),
        Some("Same task（2）"),
        "{response}"
    );
    assert_eq!(
        names.get("tab-2:leaf-1").map(String::as_str),
        Some("Same task（3）"),
        "{response}"
    );
}

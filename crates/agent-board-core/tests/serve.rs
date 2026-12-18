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
fn the_methods_left_for_a_later_goal_are_unknown() {
    let mut serve = Serve::start(&[]);
    for (index, method) in ["board.send", "board.readDialog", "board.answerDialog"]
        .into_iter()
        .enumerate()
    {
        let id = json!(index + 1);
        serve.request(id.clone(), method, json!({}));
        let response = serve.response(id, &mut never_answer);
        assert_eq!(
            error_code(&response),
            "unknown_method",
            "{method}: {response}"
        );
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

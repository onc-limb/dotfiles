use crate::sync::recover;
use serde_json::{Value, json};
use std::collections::HashMap;
use std::io::{self, BufRead, Write};
use std::panic::{AssertUnwindSafe, catch_unwind};
use std::sync::{
    Arc, Mutex,
    atomic::{AtomicBool, AtomicU64, Ordering},
    mpsc,
};
use std::thread;
use std::time::Duration;

use crate::{
    Board, BoardOptions, SystemRunner,
    adapters::{
        exec::{AdapterError, AdapterResult},
        host::{Host, SESSION_LIMIT},
    },
    requests::*,
};

type Output = Arc<Mutex<Box<dyn Write + Send>>>;
type Pending = HashMap<String, mpsc::Sender<AdapterResult<Value>>>;

fn emit(output: &Output, value: Value) -> io::Result<()> {
    let mut output = recover(output.lock());
    writeln!(output, "{value}")?;
    output.flush()
}

fn error(
    output: &Output,
    id: Value,
    code: &str,
    message: impl std::fmt::Display,
) -> io::Result<()> {
    emit(
        output,
        json!({"id": id, "error": {"code":code, "message":message.to_string()}}),
    )
}

struct BridgeHost {
    output: Output,
    pending: Mutex<Pending>,
    sequence: AtomicU64,
    closed: AtomicBool,
    timeout: Duration,
}
impl BridgeHost {
    fn ask(&self, method: &str, source: &str, params: Value) -> AdapterResult<Value> {
        let id = format!("host-{}", self.sequence.fetch_add(1, Ordering::Relaxed) + 1);
        let (send, receive) = mpsc::channel();
        {
            let mut pending = recover(self.pending.lock());
            if self.closed.load(Ordering::Acquire) {
                return Err(AdapterError::Host("Host connection closed".into()));
            }
            pending.insert(id.clone(), send);
        }
        let result = emit(
            &self.output,
            json!({"id":id, "method":method, "params":params}),
        )
        .map_err(AdapterError::from)
        .and_then(|()| {
            receive
                .recv_timeout(self.timeout)
                .map_err(|reason| match reason {
                    mpsc::RecvTimeoutError::Timeout => AdapterError::Timeout(source.into()),
                    mpsc::RecvTimeoutError::Disconnected => {
                        AdapterError::Host("Host connection closed".into())
                    }
                })?
        });
        recover(self.pending.lock()).remove(&id);
        result
    }

    fn answer(&self, value: Value) {
        let Some(id) = value["id"].as_str() else {
            return;
        };
        if let Some(send) = recover(self.pending.lock()).remove(id) {
            let result = if let Some(error) = value.get("error") {
                Err(AdapterError::Host(
                    error["message"]
                        .as_str()
                        .unwrap_or("Host request failed")
                        .into(),
                ))
            } else {
                value
                    .get("result")
                    .cloned()
                    .ok_or_else(|| AdapterError::Host("Invalid host response".into()))
            };
            let _ = send.send(result);
        }
    }

    fn close(&self) {
        self.closed.store(true, Ordering::Release);
        recover(self.pending.lock()).clear();
    }
}

impl Host for BridgeHost {
    fn settings(&self) -> AdapterResult<Value> {
        self.ask("host.settings", "settings", json!({}))
    }
    fn settings_for_request(&self, request: &str) -> AdapterResult<Value> {
        self.ask("host.settings", "settings", json!({"request": request}))
    }
    fn workspace_list(&self) -> AdapterResult<Value> {
        self.ask(
            "host.workspaceList",
            "workspace",
            json!({"includeStatus":true}),
        )
    }
    fn list_sessions(&self, workspace_id: &str) -> AdapterResult<Value> {
        self.ask(
            "host.listSessions",
            "history",
            json!({"workspaceId":workspace_id,"limit":SESSION_LIMIT}),
        )
    }
}

struct Request {
    id: Value,
    method: String,
    params: Value,
    token: Arc<AtomicBool>,
}
struct ActiveRequest {
    token: Arc<AtomicBool>,
    started: bool,
}

type Requests = Arc<Mutex<HashMap<Value, ActiveRequest>>>;

fn respond(output: &Output, active: &Requests, board: &Board, request: Request) -> io::Result<()> {
    {
        let mut active = recover(active.lock());
        let Some(entry) = active.get_mut(&request.id) else {
            return Ok(());
        };
        if !Arc::ptr_eq(&entry.token, &request.token) {
            return Ok(());
        }
        entry.started = true;
    }
    let result = catch_unwind(AssertUnwindSafe(|| {
        board.handle(&request.method, &request.params, &request.token)
    }));
    let mut active = recover(active.lock());
    if !active
        .get(&request.id)
        .is_some_and(|entry| Arc::ptr_eq(&entry.token, &request.token))
    {
        return Ok(());
    }
    active.remove(&request.id);
    match result {
        Ok(Ok(result)) => emit(output, json!({"id":request.id, "result":result})),
        Ok(Err(reason)) => error(output, request.id, reason.code(), reason),
        Err(_) => error(output, request.id, "failed", "Request handler panicked"),
    }
}

pub fn serve(
    input: impl BufRead,
    output: impl Write + Send + 'static,
    options: BoardOptions,
) -> io::Result<()> {
    serve_with_runner(input, output, options, Arc::new(SystemRunner))
}

fn serve_with_runner(
    input: impl BufRead,
    output: impl Write + Send + 'static,
    options: BoardOptions,
    runner: Arc<dyn crate::CommandRunner>,
) -> io::Result<()> {
    let output: Output = Arc::new(Mutex::new(Box::new(output)));
    let bridge = Arc::new(BridgeHost {
        output: Arc::clone(&output),
        pending: Mutex::default(),
        sequence: AtomicU64::new(0),
        closed: AtomicBool::new(false),
        timeout: Duration::from_millis(options.source_timeout_ms),
    });
    let board = Arc::new(Board::new(bridge.clone(), runner, options));
    let active: Requests = Arc::default();
    let (refresh, refresh_worker) = request_worker(&board, &active, &output);
    let (memory, memory_worker) = request_worker(&board, &active, &output);
    let mut readers: Vec<thread::JoinHandle<io::Result<()>>> = Vec::new();
    let reading = (|| {
        for line in input.split(b'\n') {
            let line = line?;
            let value = match serde_json::from_slice::<Value>(&line) {
                Ok(value) => value,
                Err(reason) => {
                    error(&output, Value::Null, "invalid_json", reason)?;
                    continue;
                }
            };
            if value.get("method").is_none()
                && value.get("id").is_some()
                && (value.get("result").is_some() || value.get("error").is_some())
            {
                bridge.answer(value);
                continue;
            }
            let id = crate::js::wire(&value["id"]);
            let Some(method) = value["method"].as_str() else {
                error(&output, id, "invalid_request", "Expected a method string")?;
                continue;
            };
            let params = &value["params"];
            if method == "cancel" {
                if let Some(id) = params.get("id").map(crate::js::wire) {
                    let mut active = recover(active.lock());
                    if let Some(request) = active.remove(&id) {
                        request.token.store(true, Ordering::Release);
                        error(&output, id.clone(), "cancelled", "Request cancelled")?;
                    }
                } else {
                    error(
                        &output,
                        Value::Null,
                        "invalid_params",
                        "Expected a request id to cancel",
                    )?;
                }
                continue;
            }
            if value.get("id").is_none() || !(id.is_string() || id.is_number() || id.is_null()) {
                error(
                    &output,
                    Value::Null,
                    "invalid_request",
                    "Expected a request id",
                )?;
                continue;
            }
            if let Err(reason) = Board::validate(method, params) {
                error(&output, id, reason.code(), reason)?;
                continue;
            }
            let mut index = 0;
            while index < readers.len() {
                if readers[index].is_finished() {
                    join_worker(readers.swap_remove(index))?;
                } else {
                    index += 1;
                }
            }
            let token = Arc::new(AtomicBool::new(false));
            {
                let mut active = recover(active.lock());
                if active.contains_key(&id) {
                    error(
                        &output,
                        id,
                        "invalid_request",
                        "Request id is already in use",
                    )?;
                    continue;
                }
                active.insert(
                    id.clone(),
                    ActiveRequest {
                        token: token.clone(),
                        started: false,
                    },
                );
            }
            let request = Request {
                id,
                method: method.into(),
                params: params.clone(),
                token,
            };
            match method {
                SNAPSHOT | REFRESH_WORKSPACE => refresh.send(request).map_err(io::Error::other)?,
                TILE_MEMORY | SAVE_TILE_NUMBERS | RENAME_TILE => {
                    memory.send(request).map_err(io::Error::other)?
                }
                _ => {
                    let (board, active, output) =
                        (Arc::clone(&board), Arc::clone(&active), Arc::clone(&output));
                    readers.push(thread::spawn(move || {
                        respond(&output, &active, &board, request)
                    }));
                }
            }
        }
        Ok(())
    })();
    let cancelled = {
        let mut active = recover(active.lock());
        let mut result = Ok(());
        active.retain(|id, request| {
            if request.started {
                return true;
            }
            let sent = error(&output, id.clone(), "cancelled", "Request cancelled");
            result = std::mem::replace(&mut result, Ok(())).and(sent);
            false
        });
        result
    };
    bridge.close();
    drop(refresh);
    drop(memory);
    let refreshes = join_worker(refresh_worker);
    let memory = join_worker(memory_worker);
    let mut reads = Ok(());
    for reader in readers {
        let result = join_worker(reader);
        reads = reads.and(result);
    }
    board.flush();
    reading.and(cancelled).and(refreshes).and(memory).and(reads)
}

fn request_worker(
    board: &Arc<Board>,
    active: &Requests,
    output: &Output,
) -> (mpsc::Sender<Request>, thread::JoinHandle<io::Result<()>>) {
    let (sender, receiver) = mpsc::channel();
    let (board, active, output) = (Arc::clone(board), Arc::clone(active), Arc::clone(output));
    let worker = thread::spawn(move || {
        for request in receiver {
            respond(&output, &active, &board, request)?;
        }
        Ok(())
    });
    (sender, worker)
}

fn join_worker(worker: thread::JoinHandle<io::Result<()>>) -> io::Result<()> {
    worker
        .join()
        .map_err(|_| io::Error::other("Request worker panicked"))?
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::adapters::exec::{CommandCompletion, CommandOptions};
    use std::io::BufReader;
    use std::os::unix::net::UnixStream;

    #[test]
    fn a_panicking_runner_fails_one_refresh_and_releases_its_turn() {
        struct PanicOnce(AtomicBool);
        impl crate::CommandRunner for PanicOnce {
            fn start(
                &self,
                file: &str,
                args: &[&str],
                _: &CommandOptions,
                complete: CommandCompletion,
            ) {
                assert_eq!(file, "orca");
                assert_eq!(args, ["worktree", "ps", "--json"]);
                assert!(self.0.swap(true, Ordering::Relaxed), "test runner panic");
                complete(Ok(json!({"result": {"worktrees": []}}).to_string()));
            }
        }
        let home = crate::adapters::files::private_temp_dir(&std::env::temp_dir()).unwrap();
        let (mut client, server) = UnixStream::pair().unwrap();
        client
            .set_read_timeout(Some(Duration::from_secs(3)))
            .unwrap();
        let mut answers = BufReader::new(client.try_clone().unwrap());
        let options = BoardOptions::new(home.clone());
        let output = server.try_clone().unwrap();
        let worker = thread::spawn(move || {
            serve_with_runner(
                BufReader::new(server),
                output,
                options,
                Arc::new(PanicOnce(AtomicBool::new(false))),
            )
        });

        for id in [1, 2] {
            writeln!(
                client,
                "{}",
                json!({"id": id, "method": SNAPSHOT, "params": {"scope": "fast"}})
            )
            .unwrap();
            loop {
                let mut line = String::new();
                assert_ne!(answers.read_line(&mut line).unwrap(), 0);
                let value: Value = serde_json::from_str(&line).unwrap();
                if let Some(method) = value["method"].as_str() {
                    let result = match method {
                        "host.settings" => json!({"roots": "example | work | ~/example"}),
                        "host.workspaceList" => json!({"workspaces": []}),
                        _ => panic!("unexpected host method: {method}"),
                    };
                    writeln!(client, "{}", json!({"id": value["id"], "result": result})).unwrap();
                } else {
                    assert_eq!(value["id"], id);
                    if id == 1 {
                        assert_eq!(value["error"]["code"], "failed");
                    } else {
                        assert!(value["result"]["tiles"].is_array(), "{value}");
                    }
                    break;
                }
            }
        }
        client.shutdown(std::net::Shutdown::Write).unwrap();
        worker.join().unwrap().unwrap();
        std::fs::remove_dir_all(home).unwrap();
    }
}

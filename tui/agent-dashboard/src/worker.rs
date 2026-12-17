use crate::{
    agent::Agent,
    backend::{Backend, Fallback},
    exec::{CommandRunner, Completion},
    gh::{Gh, Pr},
    git::Git,
    palette::{Loader, Palette},
    takt::{Job, Takt},
    tile_memory::TileMemory,
    tiles::Memory,
    time,
    transcript_reader::{Conversation, TranscriptCache},
};
use std::{
    collections::HashMap,
    path::PathBuf,
    sync::{
        Arc,
        mpsc::{self, Receiver, Sender, SyncSender, TrySendError},
    },
    thread,
    time::Duration,
};

#[derive(Clone, Default)]
pub struct Meta {
    pub branch: Option<String>,
    pub dirty: Option<usize>,
    pub pr: Option<Pr>,
}

#[derive(Default)]
pub struct Snapshot {
    pub agents: Vec<Agent>,
    pub chats: HashMap<String, Conversation>,
    pub warning: Option<String>,
    pub updated: Option<u64>,
    pub palette: Palette,
    pub scope: String,
}

#[derive(Default)]
pub struct Enrichment {
    pub jobs: Vec<Job>,
    pub metadata: HashMap<String, Meta>,
    pub zone: i64,
}

pub enum Update {
    Snapshot(Snapshot),
    Enrichment(Enrichment),
    Notice(Option<String>),
}

pub enum Request {
    Refresh,
    Focus(Box<Agent>),
}

type MemoryUpdate = (String, Memory);

pub struct Worker {
    pub request: SyncSender<Request>,
    pub updates: Receiver<Update>,
    pub memory: Sender<MemoryUpdate>,
    memory_thread: thread::JoinHandle<()>,
}

impl Worker {
    pub fn finish_memory(self) {
        drop(self.memory);
        let _ = self.memory_thread.join();
    }
}

pub fn start(
    backend: Box<dyn Backend>,
    label: &'static str,
    runner: Arc<dyn CommandRunner>,
    state: PathBuf,
    takt: Takt,
) -> Worker {
    let (request, commands) = mpsc::sync_channel(8);
    let (send, updates) = mpsc::channel();
    let (agents_tx, agents_rx) = mpsc::sync_channel(1);
    let (memory, memory_rx) = mpsc::channel::<MemoryUpdate>();
    let memory_storage = TileMemory::new(&state);
    let memory_updates = send.clone();
    let memory_thread = thread::spawn(move || {
        while let Ok((view, memory)) = memory_rx.recv() {
            if let Err(error) = memory_storage.save(&view, memory) {
                let _ = memory_updates.send(Update::Notice(Some(format!("タイル番号: {error}"))));
            }
        }
    });

    let details = send.clone();
    let details_runner = runner.clone();
    thread::spawn(move || enrich(details_runner, takt, agents_rx, details));
    thread::spawn(move || {
        let mut backend = Fallback::new(backend, label);
        let mut loader = Loader::default();
        let mut readers = HashMap::<PathBuf, TranscriptCache>::new();
        let mut updated = None;
        let mut pending_agents = None;
        loop {
            let deadline = std::time::Instant::now() + Duration::from_secs(1);
            let (agents, warning) = backend.refresh(runner.as_ref());
            if backend.is_fresh() {
                updated = Some(time::now());
            }
            let mut chats = HashMap::new();
            let mut active_paths = std::collections::HashSet::new();
            for agent in &agents {
                if let Some(path) = backend.backend().transcript_path(agent) {
                    active_paths.insert(path.to_path_buf());
                    let reader = readers.entry(path.to_path_buf()).or_default();
                    if let Ok(chat) = reader.refresh(path) {
                        chats.insert(agent.id.clone(), chat.clone());
                    }
                }
            }
            readers.retain(|path, _| active_paths.contains(path));
            if pending_agents.as_ref() != Some(&agents) {
                match agents_tx.try_send(agents.clone()) {
                    Ok(()) => pending_agents = Some(agents.clone()),
                    Err(TrySendError::Full(_)) => {}
                    Err(TrySendError::Disconnected(_)) => return,
                }
            }
            let snapshot = Snapshot {
                agents,
                chats,
                updated,
                warning,
                scope: backend.backend().scope(),
                palette: loader.refresh(&state.join("wezterm/palette.json")),
            };
            if send.send(Update::Snapshot(snapshot)).is_err() {
                return;
            }
            loop {
                match commands
                    .recv_timeout(deadline.saturating_duration_since(std::time::Instant::now()))
                {
                    Ok(Request::Focus(agent)) => {
                        let notice = match backend.backend().focus(runner.as_ref(), &agent) {
                            Ok(Completion::Finished) => None,
                            Ok(Completion::Running) => continue,
                            Err(error) => Some(format!("{label}: {error}")),
                        };
                        if send.send(Update::Notice(notice)).is_err() {
                            return;
                        }
                    }
                    Ok(Request::Refresh) | Err(mpsc::RecvTimeoutError::Timeout) => break,
                    Err(mpsc::RecvTimeoutError::Disconnected) => return,
                }
            }
        }
    });
    Worker {
        request,
        updates,
        memory,
        memory_thread,
    }
}

fn enrich(
    runner: Arc<dyn CommandRunner>,
    takt: Takt,
    agents: Receiver<Vec<Agent>>,
    send: Sender<Update>,
) {
    let mut git = Git::default();
    let mut gh = Gh::new(runner.clone());
    let mut known = Vec::new();
    let mut zone = 0;
    let mut zone_at = None::<std::time::Instant>;
    loop {
        match agents.recv_timeout(Duration::from_secs(1)) {
            Ok(latest) => known = latest,
            Err(mpsc::RecvTimeoutError::Timeout) => {}
            Err(mpsc::RecvTimeoutError::Disconnected) => break,
        }
        if zone_at.is_none_or(|at| at.elapsed() >= Duration::from_secs(60)) {
            zone_at = Some(std::time::Instant::now());
            if let Ok(out) = crate::exec::run(runner.as_ref(), "date", &["+%z"], 2)
                && let Some(offset) = time::offset(String::from_utf8_lossy(&out.bytes).trim())
            {
                zone = offset;
            }
        }
        let details = collect_details(
            runner.as_ref(),
            &takt,
            &mut git,
            &mut gh,
            &known,
            time::now(),
            zone,
        );
        if send.send(Update::Enrichment(details)).is_err() {
            break;
        }
    }
}

fn collect_details(
    runner: &dyn CommandRunner,
    takt: &Takt,
    git: &mut Git,
    gh: &mut Gh,
    agents: &[Agent],
    now: u64,
    zone: i64,
) -> Enrichment {
    let jobs = takt.jobs(runner, git, gh, now);
    let metadata = agents
        .iter()
        .map(|agent| {
            let branch = if agent.branch.is_empty() {
                git.branch(runner, &agent.cwd)
            } else {
                None
            };
            let dirty = git.worktree(runner, &agent.cwd).map(|state| state.dirty);
            let pr_url = agent
                .pr_url
                .as_deref()
                .or_else(|| jobs.pull_request(&agent.cwd));
            let pr = pr_url.and_then(|url| gh.poll(url));
            (agent.id.clone(), Meta { branch, dirty, pr })
        })
        .collect();
    Enrichment {
        jobs: jobs.visible,
        metadata,
        zone,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{
        backend::{Paths, wezterm::Wezterm},
        exec::{Error, Output, tests::Fake},
        test_support::Temp,
        tiles::Entry,
    };
    use std::{ffi::OsStr, fs::OpenOptions, io::Write};

    #[derive(Default)]
    struct Commands {
        wezterm: Fake,
    }

    impl CommandRunner for Commands {
        fn run(
            &self,
            program: &OsStr,
            args: &[&OsStr],
            timeout: Duration,
        ) -> Result<Output, Error> {
            match program.to_str() {
                Some("wezterm") => self.wezterm.run(program, args, timeout),
                Some("date") => Ok(Output {
                    bytes: b"+0900".to_vec(),
                    elapsed: Duration::ZERO,
                }),
                Some("git") => Err(Error::Exit(Some(1))),
                _ => panic!("unexpected command {program:?}"),
            }
        }

        fn start(
            &self,
            program: &OsStr,
            args: &[&OsStr],
            wait: Duration,
        ) -> Result<Completion, Error> {
            assert_eq!(
                std::path::Path::new(program).file_name(),
                Some(OsStr::new("agent-view"))
            );
            self.wezterm.start(program, args, wait)
        }
    }

    #[test]
    fn sends_current_transcript_and_keeps_agents_across_failed_refresh() {
        let home = Temp::new();
        let state = home.path().join(".local/state");
        let transcript = home.write(
            "example.jsonl",
            "{\"type\":\"user\",\"message\":{\"content\":\"Fix login\"}}\n",
        );
        home.write(
            ".local/state/agents/1.json",
            &serde_json::json!({
                "tool": "claude", "state": "working", "cwd": home.path(), "transcript": transcript,
            })
            .to_string(),
        );
        let backend = Wezterm::new(
            Some(1),
            home.path().into(),
            Paths {
                home: home.path().into(),
                state: state.clone(),
            },
        );
        let runner = Arc::new(Commands::default());
        let panes = r#"[{"pane_id":1,"workspace":"example"}]"#;
        runner.wezterm.push(Ok(panes));
        runner.wezterm.push(Err(Error::Timeout));
        runner.wezterm.push(Ok(panes));
        let worker = start(
            Box::new(backend),
            "WezTerm",
            runner,
            state.clone(),
            Takt::new(home.path().into(), Some(String::new()), Some(String::new())),
        );
        let snapshot = || loop {
            if let Update::Snapshot(snapshot) =
                worker.updates.recv_timeout(Duration::from_secs(2)).unwrap()
            {
                break snapshot;
            }
        };
        let first = snapshot();
        assert!(first.warning.is_none());
        assert_eq!(first.chats["1"].first.as_deref(), Some("Fix login"));
        OpenOptions::new().append(true).open(&transcript).unwrap()
            .write_all(b"{\"type\":\"assistant\",\"message\":{\"content\":[{\"type\":\"text\",\"text\":\"Fixed\"}],\"stop_reason\":\"end_turn\"}}\n").unwrap();
        worker.request.send(Request::Refresh).unwrap();
        let failed = snapshot();
        assert!(failed.warning.unwrap().contains("タイムアウト"));
        assert_eq!(failed.updated, first.updated);
        assert_eq!(failed.agents[0].id, "1");
        assert_eq!(failed.chats["1"].messages[1].text, "Fixed");
        worker.request.send(Request::Refresh).unwrap();
        assert!(snapshot().warning.is_none());
        let memory = Memory::from([(
            "1".into(),
            Entry {
                number: 1,
                seen_at: 10,
            },
        )]);
        worker
            .memory
            .send(("wezterm:example:all".into(), memory.clone()))
            .unwrap();
        worker.finish_memory();
        assert_eq!(TileMemory::new(&state).load("wezterm:example:all"), memory);
    }
    #[test]
    fn terminal_pr_states_survive_drawer_filtering_and_render_on_the_tile() {
        use crate::{app::App, view};
        use ratatui::{Terminal, backend::TestBackend};
        let home = Temp::new();
        let cwd = home
            .write("checkout/source.rs", "")
            .parent()
            .unwrap()
            .to_path_buf();
        home.write("example/.takt/tasks.yaml", &format!(concat!(
            "tasks:\n  - name: queued\n    status: completed\n    completed_at: 2025-01-01T00:00:00Z\n",
            "    worktree_path: {}\n    pr_url: https://example.invalid/project/pull/42\n"
        ), cwd.display()));
        let takt = Takt::new(
            home.path().into(),
            Some("~/example/.takt/tasks.yaml".into()),
            Some(String::new()),
        );
        let agent = Agent {
            id: "1".into(),
            cwd,
            branch: "main".into(),
            ..Agent::default()
        };
        let now = time::iso("2025-01-01T00:01:00Z").unwrap();
        let mut app = App::new(home.path());
        app.update(
            Update::Snapshot(Snapshot {
                scope: "example".into(),
                agents: vec![agent.clone()],
                ..Snapshot::default()
            }),
            now,
        );
        let mut terminal = Terminal::new(TestBackend::new(56, 10)).unwrap();

        for (reply, state) in [("MERGED", Pr::Merged), ("CLOSED", Pr::Closed)] {
            let git_runner = Fake::default();
            git_runner.push(Ok(""));
            git_runner.push(Ok("1735689600"));
            let gh_runner = Arc::new(Fake::default());
            gh_runner.push(Ok(reply));
            let mut gh = Gh::new(gh_runner.clone());
            let mut git = Git::default();
            let mut refresh = || {
                collect_details(
                    &git_runner,
                    &takt,
                    &mut git,
                    &mut gh,
                    std::slice::from_ref(&agent),
                    now,
                    0,
                )
            };
            let before = refresh();
            assert_eq!(before.jobs[0].name, "queued");
            let deadline = std::time::Instant::now() + Duration::from_secs(2);
            loop {
                let details = refresh();
                if details.metadata["1"].pr == Some(state) && details.jobs.is_empty() {
                    app.update(Update::Enrichment(details), now);
                    assert_eq!(app.rows.len(), 1);
                    assert!(matches!(
                        app.rows.row(0),
                        Some(crate::drawer::Row::Agent(_, _))
                    ));
                    break;
                }
                assert!(
                    std::time::Instant::now() < deadline,
                    "PR disappeared with its TAKT job"
                );
                thread::yield_now();
            }
            terminal
                .draw(|frame| {
                    view::draw(frame, &mut app, now);
                })
                .unwrap();
            assert!(view::screen(terminal.backend().buffer()).contains(&format!("PR {reply}")));
            assert_eq!(gh_runner.commands.lock().unwrap().len(), 1);
        }
    }
}

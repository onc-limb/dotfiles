use super::{Backend, Paths};
use crate::{
    agent::{Agent, Profile},
    detect::Kind,
    exec::{self, CommandRunner, Completion, Error},
    json::{file_json, string, text},
    state,
};
use serde::Deserialize;
use serde_json::Value;
use std::{
    collections::{BTreeMap, HashMap},
    ffi::OsStr,
    fs,
    path::PathBuf,
    time::Duration,
};

#[derive(Deserialize)]
struct Pane {
    pane_id: u64,
    workspace: String,
    #[serde(default)]
    cwd: String,
}

pub struct Wezterm {
    pub pane: Option<u64>,
    pub bin_dir: PathBuf,
    pub paths: Paths,
    workspace: Option<String>,
    slow: bool,
}

impl Wezterm {
    pub fn new(pane: Option<u64>, bin_dir: PathBuf, paths: Paths) -> Self {
        Self {
            pane,
            bin_dir,
            paths,
            workspace: None,
            slow: false,
        }
    }
}

impl Backend for Wezterm {
    fn list(&mut self, runner: &dyn CommandRunner) -> Result<Vec<Agent>, Error> {
        let output = exec::run(runner, "wezterm", &["cli", "list", "--format", "json"], 5)?;
        // A slow answer is still used (like the old dashboard); only a warning is shown.
        self.slow = output.elapsed >= Duration::from_secs(1);
        let panes: Vec<Pane> =
            serde_json::from_slice(&output.bytes).map_err(|_| Error::InvalidResponse)?;
        self.workspace = panes
            .iter()
            .find(|pane| Some(pane.pane_id) == self.pane)
            .map(|pane| pane.workspace.clone());
        let states = fs::read_dir(self.paths.state.join("agents"))
            .into_iter()
            .flatten()
            .flatten()
            .filter_map(|entry| {
                let name = entry.file_name();
                let id = name.to_str()?.strip_suffix(".json")?;
                if !id.bytes().all(|byte| byte.is_ascii_digit()) {
                    return None;
                }
                let state = file_json(&entry.path())?;
                state.as_object().filter(|map| !map.is_empty())?;
                Some((id.parse::<u64>().ok()?, state))
            })
            .collect();
        Ok(join(
            &panes,
            &states,
            self.workspace.as_deref(),
            &self.paths,
        ))
    }

    fn focus(&self, runner: &dyn CommandRunner, agent: &Agent) -> Result<Completion, Error> {
        runner.start(
            self.bin_dir.join("agent-view").as_os_str(),
            &[OsStr::new("show"), OsStr::new(&agent.id)],
            Duration::from_secs(5),
        )
    }

    fn take_warning(&mut self) -> Option<Error> {
        std::mem::take(&mut self.slow).then_some(Error::Slow)
    }

    fn scope(&self) -> String {
        format!("wezterm:{}", self.workspace.as_deref().unwrap_or("*"))
    }
}

fn join(
    panes: &[Pane],
    states: &BTreeMap<u64, Value>,
    workspace: Option<&str>,
    paths: &Paths,
) -> Vec<Agent> {
    let by_id: HashMap<_, _> = panes.iter().map(|p| (p.pane_id, p)).collect();
    states
        .iter()
        .filter_map(|(id, state)| {
            let pane = by_id.get(id)?;
            let owner = match state["home"].as_u64() {
                Some(id) if states.get(&id).is_none_or(|home| home["home"].is_null()) => {
                    by_id.get(&id)?
                }
                Some(_) => return None,
                None => pane,
            };
            if workspace
                .is_some_and(|workspace| !workspace.is_empty() && owner.workspace != workspace)
            {
                return None;
            }
            let cwd = string(&state["cwd"])
                .map(PathBuf::from)
                .unwrap_or_else(|| pane_path(&pane.cwd));
            let profile = Profile::for_agent(string(&state["profile"]), &cwd, &paths.home);
            let updated_at = state["updated_at"].as_u64().unwrap_or_default();
            Some(Agent {
                id: id.to_string(),
                tool: text(&state["tool"]).to_owned(),
                state: state::normalize(Kind::Wezterm, text(&state["state"])),
                cwd,
                branch: text(&state["branch"]).to_owned(),
                parent: state["parent"]
                    .as_u64()
                    .map(|p| p.to_string())
                    .or_else(|| string(&state["parent"]).map(str::to_owned)),
                task: text(&state["task"]).to_owned(),
                first_message: string(&state["first_message"]).map(str::to_owned),
                transcript: string(&state["transcript"]).map(PathBuf::from),
                updated_at,
                state_at: state["state_at"]
                    .as_f64()
                    .map_or(updated_at, |at| at as u64),
                profile,
                activity_at: state["turn_at"].as_f64().map_or(updated_at, |t| t as u64),
                pr_url: string(&state["pr_url"]).map(str::to_owned),
                address: None,
            })
        })
        .collect()
}

fn pane_path(url: &str) -> PathBuf {
    let Some(url) = url.strip_prefix("file://") else {
        return url.into();
    };
    let path = url.find('/').map_or("", |start| &url[start..]);
    let path = path.split(['?', '#']).next().unwrap_or_default();
    let mut result = Vec::new();
    let mut bytes = path.bytes();
    while let Some(byte) = bytes.next() {
        if byte == b'%' {
            let mut lookahead = bytes.clone();
            if let (Some(high), Some(low)) = (lookahead.next(), lookahead.next())
                && let (Some(high), Some(low)) =
                    ((high as char).to_digit(16), (low as char).to_digit(16))
            {
                bytes = lookahead;
                result.push((high * 16 + low) as u8);
                continue;
            }
        }
        result.push(byte);
    }
    PathBuf::from(String::from_utf8_lossy(&result).into_owned())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{backend::Fallback, exec::tests::Fake, test_support::Temp};

    const PANES: &str = r#"[{"pane_id":1,"workspace":"main"},{"pane_id":2,"workspace":"main"},
        {"pane_id":3,"workspace":"_agents","cwd":"file://host/home/example/work/example%20project"},
        {"pane_id":4,"workspace":"other"},{"pane_id":5,"workspace":"_agents"},
        {"pane_id":6,"workspace":"_agents"}]"#;

    #[test]
    fn joins_visible_home_panes_and_preserves_last_good_snapshot() {
        let home = Temp::new();
        home.write("agents/3.json", r#"{"home":2,"tool":"claude","state":"waiting","task":"test","transcript":"/tmp/example.jsonl","updated_at":12}"#);
        home.write("agents/4.json", r#"{"tool":"codex","state":"done"}"#);
        home.write("agents/5.json", r#"{"home":4,"tool":"claude"}"#);
        home.write("agents/6.json", r#"{"home":2,"parent":3,"tool":"claude"}"#);
        let paths = || Paths {
            home: "/home/example".into(),
            state: home.path().into(),
        };
        let mut backend = Fallback::new(
            Box::new(Wezterm::new(Some(1), "/tmp/bin".into(), paths())),
            "WezTerm",
        );
        let runner = Fake::default();
        runner.push(Ok(PANES));
        let (agents, warning) = backend.refresh(&runner);
        assert!(warning.is_none());
        assert_eq!(agents.len(), 2);
        assert_eq!(agents[1].parent.as_deref(), Some("3"));
        let agent = &agents[0];
        assert_eq!(
            (&*agent.id, &*agent.tool, &*agent.task),
            ("3", "claude", "test")
        );
        assert_eq!(agent.state, state::State::Waiting);
        assert_eq!(
            agent.cwd.to_str(),
            Some("/home/example/work/example project")
        );
        assert_eq!(agent.profile, Profile::Work);
        assert_eq!(agent.updated_at, 12);
        assert_eq!(
            agent.transcript.as_deref().unwrap().to_str(),
            Some("/tmp/example.jsonl")
        );
        assert!(agent.parent.is_none());
        assert!(agent.branch.is_empty());
        runner.push(Err(Error::Exit(Some(1))));
        let (agents, warning) = backend.refresh(&runner);
        assert_eq!(agents[0].id, "3");
        assert!(warning.unwrap().starts_with("WezTerm:"));
        assert!(!backend.is_fresh());
        runner.push_with_latency(Ok("[]"), Duration::from_secs(1));
        let (agents, warning) = backend.refresh(&runner);
        assert!(agents.is_empty(), "a slow answer is still used");
        assert_eq!(warning.as_deref(), Some("WezTerm: 応答が遅れています"));
        assert!(backend.is_fresh());
        runner.push(Ok("[]"));
        let (agents, warning) = backend.refresh(&runner);
        assert!(agents.is_empty() && warning.is_none());
        runner.push(Ok(PANES));
        let mut all = Wezterm::new(Some(99), "/tmp/bin".into(), paths());
        assert_eq!(
            all.list(&runner)
                .unwrap()
                .iter()
                .map(|agent| agent.id.as_str())
                .collect::<Vec<_>>(),
            ["3", "4", "5", "6"]
        );
        runner.push(Ok(""));
        backend.backend().focus(&runner, agent).unwrap();
        assert_eq!(
            runner.starts.lock().unwrap().last().unwrap(),
            &["/tmp/bin/agent-view", "show", "3"]
        );
    }
    #[test]
    fn drawer_uses_state_change_time_for_normal_and_watched_completions() {
        use crate::{
            app::App,
            drawer::{Group, Row},
            takt::DAY,
            worker::{Snapshot, Update},
        };
        let home = Temp::new();
        let runner = Fake::default();
        let mut backend = Wezterm::new(
            Some(1),
            "/tmp/bin".into(),
            Paths {
                home: home.path().into(),
                state: home.path().into(),
            },
        );
        let now = 100_000;
        let panes = r#"[{"pane_id":1,"workspace":"main"},{"pane_id":2,"workspace":"main"},
            {"pane_id":3,"workspace":"main"},{"pane_id":4,"workspace":"main"}]"#;
        let mut app = App::new(home.path());
        for age in [25 * 3_600, 3_600] {
            let complete = now - age;
            // Normal and watch-driven completion both serialize a JSON number.
            for (id, state_at) in [
                (2, serde_json::json!(complete)),
                (3, serde_json::json!(complete as f64 + 0.25)),
            ] {
                home.write(
                    &format!("agents/{id}.json"),
                    &serde_json::json!({
                        "state":"done", "state_at":state_at, "updated_at":now
                    })
                    .to_string(),
                );
            }
            home.write(
                "agents/4.json",
                &serde_json::json!({"state":"done","updated_at":now}).to_string(),
            );
            runner.push(Ok(panes));
            let agents = backend.list(&runner).unwrap();
            assert!(agents.iter().all(|agent| agent.updated_at == now));
            assert_eq!(agents[0].state_at, complete);
            assert_eq!(agents[1].state_at, complete);
            assert_eq!(agents[2].state_at, now);
            app.update(
                Update::Snapshot(Snapshot {
                    agents,
                    scope: backend.scope(),
                    ..Snapshot::default()
                }),
                now,
            );
            let recent: Vec<_> = app.rows.groups[Group::Recent as usize]
                .iter()
                .filter_map(|row| {
                    if let Row::Agent(id, _) = row {
                        Some(id.as_str())
                    } else {
                        None
                    }
                })
                .collect();
            assert_eq!(
                recent,
                if age > DAY {
                    vec!["4"]
                } else {
                    vec!["2", "3", "4"]
                }
            );
        }
    }

    #[test]
    fn focus_key_and_overflow_enter_use_the_same_non_killing_runner() {
        use crate::{
            app::{App, Effect, Geometry},
            keys::Action,
            worker::{Request, Snapshot, Update},
        };
        use std::time::Instant;
        let home = Temp::new();
        let mut app = App::new(home.path());
        app.update(
            Update::Snapshot(Snapshot {
                scope: "wezterm:main".into(),
                agents: (1..=8)
                    .map(|id| Agent {
                        id: id.to_string(),
                        ..Agent::default()
                    })
                    .collect(),
                ..Snapshot::default()
            }),
            20,
        );
        let geometry = Geometry::default();
        let at = Instant::now();
        let key = app.action(Action::Focus, &geometry, at, 20);
        app.action(Action::Drawer, &geometry, at, 20);
        for _ in 0..7 {
            app.action(Action::Scroll(1), &geometry, at, 20);
        }
        let enter = app.action(Action::Enter, &geometry, at, 20);
        let backend = Wezterm::new(
            Some(1),
            "/tmp/bin".into(),
            Paths {
                home: home.path().into(),
                state: home.path().into(),
            },
        );
        let runner = Fake::default();
        for request in [key, enter] {
            let Some(Effect::Request(Request::Focus(agent))) = request else {
                panic!("expected focus request");
            };
            runner.push_with_latency(Ok(""), Duration::from_secs(6));
            assert_eq!(backend.focus(&runner, &agent).unwrap(), Completion::Running);
        }
        assert!(runner.commands.lock().unwrap().is_empty());
        assert_eq!(
            *runner.starts.lock().unwrap(),
            [
                ["/tmp/bin/agent-view", "show", "1"],
                ["/tmp/bin/agent-view", "show", "8"],
            ]
        );
    }
}

use super::{Backend, Paths};
use crate::{
    agent::{Agent, Profile},
    detect::Kind,
    exec::{self, CommandRunner, Completion, Error},
    json::{file_json, string, text},
    sha256, state, time,
};
use serde_json::Value;
use std::{
    collections::HashSet,
    path::{Component, Path, PathBuf},
};

pub struct Orca {
    paths: Paths,
    root: PathBuf,
    worktree_id: Option<String>,
}

impl Orca {
    pub fn new(
        paths: Paths,
        explicit_root: Option<PathBuf>,
        worktree_id: Option<String>,
        cwd: PathBuf,
    ) -> Self {
        let root = explicit_root
            .clone()
            .or_else(|| {
                let (_, path) = worktree_id.as_deref()?.split_once("::")?;
                Path::new(path).is_absolute().then(|| PathBuf::from(path))
            })
            .unwrap_or_else(|| cwd.clone());
        let root = if root.is_relative() {
            cwd.join(root)
        } else {
            root
        };
        let root = root.canonicalize().unwrap_or(root);
        Self {
            paths,
            root,
            worktree_id: if explicit_root.is_none() {
                worktree_id
            } else {
                None
            },
        }
    }

    fn link(&self, pane: &str) -> Option<PathBuf> {
        let digest = sha256::hex(pane.as_bytes());
        let path = self
            .paths
            .state
            .join("agent-board/transcripts")
            .join(format!("{}.json", &digest[..32]));
        let link = file_json(&path)?;
        let path = Path::new(link["transcriptPath"].as_str()?);
        if link["paneKey"].as_str() != Some(pane)
            || !path.is_absolute()
            || path.extension()?.to_str()? != "jsonl"
        {
            return None;
        }
        let relative = path.strip_prefix(&self.paths.home).ok()?;
        if relative.as_os_str().is_empty()
            || relative
                .components()
                .any(|part| !matches!(part, Component::Normal(_)))
        {
            return None;
        }
        let home = self.paths.home.canonicalize().ok()?;
        let resolved = path.canonicalize().ok()?;
        (resolved != home && resolved.starts_with(home)).then_some(resolved)
    }
}

impl Backend for Orca {
    fn list(&mut self, runner: &dyn CommandRunner) -> Result<Vec<Agent>, Error> {
        let out = exec::run(runner, "orca", &["worktree", "ps", "--json"], 5)?;
        let response: Value =
            serde_json::from_slice(&out.bytes).map_err(|_| Error::InvalidResponse)?;
        let trees = response["result"]["worktrees"]
            .as_array()
            .ok_or(Error::InvalidResponse)?;
        let tree = trees
            .iter()
            .find(|tree| {
                self.worktree_id
                    .as_deref()
                    .is_some_and(|id| tree["worktreeId"].as_str() == Some(id))
            })
            .or_else(|| {
                trees.iter().find(|tree| {
                    string(&tree["path"]).is_some_and(|path| {
                        let path = Path::new(path);
                        path == self.root || path.canonicalize().is_ok_and(|path| path == self.root)
                    })
                })
            });
        let Some(tree) = tree else {
            return Ok(Vec::new());
        };
        let agents = tree["agents"].as_array().ok_or(Error::InvalidResponse)?;
        let cwd = string(&tree["path"])
            .map(PathBuf::from)
            .unwrap_or_else(|| self.root.clone());
        let branch = text(&tree["branch"]);
        let branch = branch.strip_prefix("refs/heads/").unwrap_or(branch);
        let mut seen = HashSet::new();
        Ok(agents
            .iter()
            .filter_map(|agent| {
                let key = string(&agent["paneKey"]);
                let id = match key {
                    Some(key) => pane_id(key),
                    None => format!("session:{}", string(&agent["orcaSessionId"])?),
                };
                if !seen.insert(id.clone()) {
                    return None;
                }
                let profile = Profile::for_agent(string(&agent["profile"]), &cwd, &self.paths.home);
                let updated_at = time::timestamp(&agent["updatedAt"]).unwrap_or_default();
                Some(Agent {
                    id,
                    tool: text(&agent["agentType"]).to_owned(),
                    state: state::normalize(Kind::Orca, text(&agent["state"])),
                    cwd: cwd.clone(),
                    branch: branch.to_owned(),
                    parent: string(&agent["parentPaneKey"]).map(pane_id),
                    task: string(&agent["taskTitle"]).unwrap_or_default().to_owned(),
                    first_message: string(&agent["prompt"]).map(str::to_owned),
                    transcript: key.and_then(|pane| self.link(pane)),
                    updated_at,
                    state_at: updated_at,
                    activity_at: updated_at,
                    profile,
                    pr_url: string(&agent["prUrl"])
                        .or_else(|| string(&tree["prUrl"]))
                        .map(str::to_owned),
                    address: string(&agent["address"]).map(str::to_owned),
                })
            })
            .collect())
    }

    fn focus(&self, runner: &dyn CommandRunner, agent: &Agent) -> Result<Completion, Error> {
        let address = agent.address.as_deref().ok_or(Error::MissingTarget)?;
        // ASSUMPTION: switch accepts the same --terminal address as read and send.
        exec::run(
            runner,
            "orca",
            &["terminal", "switch", "--terminal", address],
            5,
        )?;
        Ok(Completion::Finished)
    }

    fn scope(&self) -> String {
        format!("orca:{}", self.root.display())
    }
}

fn pane_id(key: &str) -> String {
    format!("pane:{key}")
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{backend::Fallback, exec::tests::Fake, test_support::Temp};
    use serde_json::json;
    use std::io;

    #[test]
    fn maps_selected_tree_and_keeps_snapshot_on_all_failures() {
        let home = Temp::new();
        let paths = || Paths {
            home: home.path().into(),
            state: home.path().into(),
        };
        let test_response = json!({"result":{"worktrees":[
            {"worktreeId":"r::/example/first","path":"/example/first","branch":"refs/heads/login-fix","agents":[
                {"paneKey":"parent","agentType":"claude","state":"blocked","prompt":"Fix login","address":"terminal-3","updatedAt":15042},
                {"paneKey":"child","parentPaneKey":"parent","state":"working","updatedAt":"1970-01-01T00:00:05Z"},
                {"paneKey":"parent","state":"unknown"},{"orcaSessionId":"parent"}]},
            {"worktreeId":"r::/example/second","path":"/example/second","agents":[{"paneKey":"other"}]}
        ]}}).to_string();
        let runner = Fake::default();
        let mut backend = Fallback::new(
            Box::new(Orca::new(
                paths(),
                None,
                Some("r::/example/first".into()),
                "/".into(),
            )),
            "Orca",
        );
        runner.push(Ok(&test_response));
        let (agents, warning) = backend.refresh(&runner);
        assert!(warning.is_none());
        assert_eq!(
            agents
                .iter()
                .map(|agent| agent.id.as_str())
                .collect::<Vec<_>>(),
            ["pane:parent", "pane:child", "session:parent"]
        );
        assert_eq!(agents[1].parent.as_deref(), Some("pane:parent"));
        assert_eq!(agents[1].updated_at, 5);
        assert_eq!(agents[0].branch, "login-fix");
        assert_eq!(
            agents[0].name(agents[0].first_message.as_deref()),
            "Fix login"
        );
        assert_eq!(agents[0].state, state::State::Permission);
        assert_eq!(agents[0].updated_at, 15);
        runner.push(Err(Error::Io(io::ErrorKind::NotFound.into())));
        runner.push(Err(Error::Exit(Some(3))));
        runner.push(Err(Error::Timeout));
        runner.push(Ok("{broken"));
        runner.push(Ok(r#"{"error":{"message":"missing"}}"#));
        for _ in 0..5 {
            let (agents, warning) = backend.refresh(&runner);
            assert_eq!(agents.len(), 3);
            assert!(warning.unwrap().starts_with("Orca:"));
        }
        runner.push(Ok(&test_response));
        assert!(backend.refresh(&runner).1.is_none());
        runner.push(Ok(&test_response));
        let mut other = Orca::new(
            paths(),
            Some("/example/second".into()),
            Some("r::/example/first".into()),
            "/".into(),
        );
        assert_eq!(other.list(&runner).unwrap()[0].id, "pane:other");
        assert!(matches!(
            other.focus(&runner, &Agent::default()),
            Err(Error::MissingTarget)
        ));
        runner.push(Ok(""));
        backend.backend().focus(&runner, &agents[0]).unwrap();
        assert_eq!(
            runner.commands.lock().unwrap().last().unwrap(),
            &["orca", "terminal", "switch", "--terminal", "terminal-3"]
        );
    }

    #[test]
    fn validates_link_pane_extension_path_and_symlinks() {
        let home = Temp::new();
        let outside = Temp::new();
        let good = home.write("example.jsonl", "");
        let target = outside.write("example.jsonl", "");
        let symlink = home.path().join("outside.jsonl");
        std::os::unix::fs::symlink(&target, &symlink).unwrap();
        let backend = Orca::new(
            Paths {
                home: home.path().into(),
                state: home.path().into(),
            },
            None,
            None,
            home.path().into(),
        );
        let link = "agent-board/transcripts/ba7816bf8f01cfea414140de5dae2223.json";
        for (key, path) in [
            ("abc", good.clone()),
            ("def", good.clone()),
            ("abc", "example.jsonl".into()),
            ("abc", home.write("example.txt", "")),
            ("abc", home.path().join("../example.jsonl")),
            ("abc", "/etc/example.jsonl".into()),
            ("abc", symlink),
        ] {
            home.write(
                link,
                &json!({"paneKey":key,"transcriptPath":path}).to_string(),
            );
            assert_eq!(
                backend.link("abc"),
                (key == "abc" && path == good).then(|| good.canonicalize().unwrap())
            );
        }
        home.write(
            link,
            &json!({"paneKey":"abc","transcriptPath":good}).to_string(),
        );
        let runner = Fake::default();
        runner.push(Ok(r#"{"result":{"worktrees":[{"worktreeId":"r::/example","agents":[{"paneKey":"abc"}]}]}}"#));
        let mut selected = Orca::new(
            backend.paths,
            None,
            Some("r::/example".into()),
            home.path().into(),
        );
        let agent = selected.list(&runner).unwrap().remove(0);
        assert_eq!(
            selected.transcript_path(&agent),
            Some(good.canonicalize().unwrap().as_path())
        );
    }
}

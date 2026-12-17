pub mod orca;
pub mod wezterm;

use crate::{
    agent::Agent,
    exec::{CommandRunner, Completion, Error},
};
use std::path::{Path, PathBuf};

pub trait Backend: Send {
    fn list(&mut self, runner: &dyn CommandRunner) -> Result<Vec<Agent>, Error>;
    fn transcript_path<'a>(&self, agent: &'a Agent) -> Option<&'a Path> {
        agent.transcript.as_deref()
    }
    fn focus(&self, runner: &dyn CommandRunner, agent: &Agent) -> Result<Completion, Error>;
    fn scope(&self) -> String;
    /// A problem with the last list that still returned agents (e.g. a slow answer), shown as a warning.
    fn take_warning(&mut self) -> Option<Error> {
        None
    }
}

pub struct Fallback {
    backend: Box<dyn Backend>,
    label: &'static str,
    agents: Vec<Agent>,
    fresh: bool,
}

impl Fallback {
    pub fn new(backend: Box<dyn Backend>, label: &'static str) -> Self {
        Self {
            backend,
            label,
            agents: Vec::new(),
            fresh: false,
        }
    }

    /// Whether the last refresh got a new list (possibly with a warning) rather than the previous one.
    pub fn is_fresh(&self) -> bool {
        self.fresh
    }

    pub fn refresh(&mut self, runner: &dyn CommandRunner) -> (Vec<Agent>, Option<String>) {
        match self.backend.list(runner) {
            Ok(agents) => {
                self.agents = agents;
                self.fresh = true;
                let warning = self
                    .backend
                    .take_warning()
                    .map(|error| format!("{}: {error}", self.label));
                (self.agents.clone(), warning)
            }
            Err(error) => {
                self.fresh = false;
                (
                    self.agents.clone(),
                    Some(format!("{}: {error}", self.label)),
                )
            }
        }
    }

    pub fn backend(&self) -> &dyn Backend {
        self.backend.as_ref()
    }
}

pub struct Paths {
    pub home: PathBuf,
    pub state: PathBuf,
}

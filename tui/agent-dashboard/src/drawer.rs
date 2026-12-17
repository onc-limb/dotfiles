use std::path::PathBuf;

use crate::{
    agent::Agent,
    state::State,
    takt::{DAY, Job, Kind},
};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Group {
    Attention,
    Active,
    Recent,
    Stopped,
}

impl Group {
    pub const ALL: [Self; 4] = [Self::Attention, Self::Active, Self::Recent, Self::Stopped];

    pub fn label(self) -> &'static str {
        match self {
            Self::Attention => "要対応",
            Self::Active => "進行中",
            Self::Recent => "最近終わった",
            Self::Stopped => "止まっている",
        }
    }
}

#[derive(Clone, Debug)]
pub enum Row {
    Agent(String, State),
    Takt(Job),
}

#[derive(PartialEq, Eq)]
enum RowKey {
    Agent(String),
    Takt {
        project: String,
        name: String,
        cwd: Option<PathBuf>,
    },
}

impl Row {
    fn key(&self) -> RowKey {
        match self {
            Self::Agent(id, _) => RowKey::Agent(id.clone()),
            Self::Takt(job) => RowKey::Takt {
                project: job.project.clone(),
                name: job.name.clone(),
                cwd: job.cwd.clone(),
            },
        }
    }
}

pub struct Selection {
    pub index: usize,
    key: Option<RowKey>,
}

impl Selection {
    pub fn at(drawer: &Drawer, index: usize) -> Self {
        let index = index.min(drawer.len().saturating_sub(1));
        Self {
            index,
            key: drawer.row(index).map(Row::key),
        }
    }

    pub fn restore(&self, drawer: &Drawer) -> Self {
        let index = self
            .key
            .as_ref()
            .and_then(|key| {
                drawer
                    .groups
                    .iter()
                    .flatten()
                    .position(|row| row.key() == *key)
            })
            .unwrap_or(self.index);
        Self::at(drawer, index)
    }
}

#[derive(Default)]
pub struct Drawer {
    pub groups: [Vec<Row>; 4],
}

impl Drawer {
    pub fn build(
        agents: impl IntoIterator<Item = Agent>,
        jobs: impl IntoIterator<Item = Job>,
        now: u64,
    ) -> Self {
        let mut rows: [Vec<(u64, Row)>; 4] = Default::default();
        for agent in agents {
            let group = match agent.state {
                State::Permission | State::Waiting => Group::Attention,
                State::Working => Group::Active,
                State::Done if now.saturating_sub(agent.state_at) <= DAY => Group::Recent,
                State::Done => continue,
                State::Unknown => Group::Stopped,
            };
            rows[group as usize].push((agent.updated_at, Row::Agent(agent.id, agent.state)));
        }
        for job in jobs {
            let group = match job.kind {
                Kind::Review => Group::Attention,
                Kind::Running | Kind::Pending | Kind::Idle => Group::Active,
                Kind::Done if now.saturating_sub(job.at) <= DAY => Group::Recent,
                Kind::Done => continue,
                Kind::Failed | Kind::Exceeded | Kind::Stale => Group::Stopped,
            };
            rows[group as usize].push((job.at, Row::Takt(job)));
        }
        Self {
            groups: rows.map(|mut group| {
                group.sort_by_key(|(at, _)| std::cmp::Reverse(*at));
                group.into_iter().map(|(_, row)| row).collect()
            }),
        }
    }

    pub fn len(&self) -> usize {
        self.groups.iter().map(Vec::len).sum()
    }

    pub fn row(&self, index: usize) -> Option<&Row> {
        self.groups.iter().flatten().nth(index)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn classifies_agent_and_takt_rows_and_excludes_old_completions() {
        let agents = [
            State::Permission,
            State::Waiting,
            State::Working,
            State::Done,
            State::Unknown,
        ]
        .into_iter()
        .enumerate()
        .map(|(i, state)| Agent {
            id: i.to_string(),
            state,
            updated_at: DAY,
            state_at: DAY,
            ..Agent::default()
        });
        let jobs = [
            Kind::Review,
            Kind::Pending,
            Kind::Running,
            Kind::Done,
            Kind::Failed,
            Kind::Stale,
        ]
        .into_iter()
        .map(|kind| Job {
            name: "login-fix".into(),
            project: "example".into(),
            kind,
            detail: String::new(),
            at: DAY,
            cwd: None,
        });
        let drawer = Drawer::build(
            agents.chain([Agent {
                id: "old".into(),
                state: State::Done,
                updated_at: 0,
                ..Agent::default()
            }]),
            jobs,
            DAY + 1,
        );
        assert_eq!(drawer.groups.each_ref().map(Vec::len), [3, 3, 2, 3]);
        assert!(matches!(drawer.row(0), Some(Row::Agent(id, State::Permission)) if id == "0"));
    }
    #[test]
    fn drawer_selection_distinguishes_takt_worktrees_with_the_same_project_and_name() {
        let job = |cwd: &str, at| Job {
            name: "login-fix".into(),
            project: "example".into(),
            kind: Kind::Running,
            detail: String::new(),
            at,
            cwd: Some(cwd.into()),
        };
        let a = "/example/first";
        let b = "/example/second";
        let initial = Drawer::build([], [job(a, 2), job(b, 1)], 3);
        let selection = Selection::at(&initial, 0);
        let updated = Drawer::build([], [job(a, 2), job(b, 3)], 3);
        let restored = selection.restore(&updated);
        assert_eq!(restored.index, 1);
        assert!(
            matches!(updated.row(restored.index), Some(Row::Takt(job)) if job.cwd.as_deref() == Some(std::path::Path::new(a)))
        );
    }
}

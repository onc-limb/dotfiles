use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};

use crate::{
    js::{compare, iso, trim},
    paths::path_key,
    protocol::*,
    row_state::{DAY, GROUPS, classify_row, latest_time, newest_row_first, row_summary},
    run_state::run_group,
};

pub fn parse_roots_setting(text: &str, home: &str) -> (Vec<Root>, Vec<usize>) {
    let mut roots = Vec::new();
    let mut errors = Vec::new();
    let expand = |value: &str| {
        if let Some(rest) = value.strip_prefix('~')
            && (rest.is_empty() || rest.starts_with('/'))
        {
            format!("{home}{rest}")
        } else {
            value.into()
        }
    };
    for (index, line) in text
        .split('\n')
        .enumerate()
        .filter(|(_, line)| !trim(line).is_empty())
    {
        let parts: Vec<_> = line.split('|').map(trim).collect();
        let (name, kind, path, folder) = match parts.as_slice() {
            [name, kind, path] => (*name, *kind, *path, ""),
            [name, kind, path, folder] => (*name, *kind, *path, *folder),
            _ => {
                errors.push(index + 1);
                continue;
            }
        };
        let path = expand(path);
        let folder = (!folder.is_empty()).then(|| expand(folder));
        let kind = match kind {
            "work" => Some(RootKind::Work),
            "private" => Some(RootKind::Private),
            _ => None,
        };
        if let Some(kind) = kind
            && !name.is_empty()
            && path.starts_with('/')
            && folder.as_ref().is_none_or(|folder| folder.starts_with('/'))
        {
            roots.push(Root {
                name: name.into(),
                kind,
                path,
                gh_config_dir: folder,
            });
        } else {
            errors.push(index + 1);
        }
    }
    (roots, errors)
}

pub fn root_for_path<'a>(roots: &'a [Root], path: &str) -> Option<&'a Root> {
    let key = path_key(path);
    roots
        .iter()
        .filter(|root| {
            let prefix = path_key(&root.path);
            key == prefix
                || (prefix == "/" && key.starts_with('/'))
                || key
                    .strip_prefix(prefix)
                    .is_some_and(|rest| rest.starts_with('/'))
        })
        .fold(None::<&Root>, |best, root| {
            if best.is_none_or(|best| {
                path_key(&root.path).encode_utf16().count()
                    > path_key(&best.path).encode_utf16().count()
            }) {
                Some(root)
            } else {
                best
            }
        })
}

#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct LedgerActivity {
    pub last_activity_at: Option<f64>,
    pub completed_at: Option<f64>,
}

fn agent_activity(agents: &[Agent]) -> LedgerActivity {
    LedgerActivity {
        last_activity_at: latest_time(agents.iter().map(|agent| agent.updated_at)),
        completed_at: latest_time(
            agents
                .iter()
                .filter(|agent| agent.state == AgentState::Done)
                .map(|agent| agent.updated_at),
        ),
    }
}

pub fn observe_ledger_activity(
    previous: &HashMap<String, LedgerActivity>,
    rows: &[TaskRow],
    ledger_paths: &HashSet<String>,
) -> HashMap<String, LedgerActivity> {
    let mut activity = previous.clone();
    activity.retain(|path, _| ledger_paths.contains(path));
    for row in rows {
        if row.is_root
            || (row.tile_root.is_none() && row.key != row.path)
            || !ledger_paths.contains(&row.path)
        {
            continue;
        }
        let before = activity.entry(row.path.clone()).or_default();
        let observed = agent_activity(&row.agents);
        before.last_activity_at = latest_time([before.last_activity_at, observed.last_activity_at]);
        before.completed_at = latest_time([before.completed_at, observed.completed_at]);
    }
    activity
}

pub struct TaskInputs<'a> {
    pub roots: &'a [Root],
    pub worktrees: &'a [Worktree],
    pub workspaces: &'a [Workspace],
    pub sessions: &'a [Session],
    pub takt_projects: &'a [TaktProject],
    pub goals: &'a [OlsGoal],
    pub ledgers: &'a [TaskLedger],
    pub launchers: &'a [TaktLauncher],
    pub ledger_activity: &'a HashMap<String, LedgerActivity>,
    pub prs_by_path: &'a HashMap<String, Vec<PullRequest>>,
    pub git_by_path: &'a HashMap<String, GitStatus>,
    pub now: f64,
}

fn row_key(path: &str, host: Option<&str>) -> String {
    host.filter(|host| !host.is_empty() && *host != "local")
        .map_or_else(|| path.into(), |host| json!([host, path]).to_string())
}

#[derive(Default)]
struct RowSource {
    key: String,
    path: String,
    name: String,
    kind: Option<RootKind>,
    is_root: bool,
    is_main_worktree: bool,
    branch: Option<String>,
    workspace_status: Option<WorkspaceStatus>,
    agents: Vec<Agent>,
    last_activity_at: Option<f64>,
}

fn initial_row(source: RowSource, input: &TaskInputs<'_>, lookup_path: Option<&str>) -> TaskRow {
    let lookup_path = lookup_path.unwrap_or(&source.key);
    let prs = input.prs_by_path.get(lookup_path);
    let git = input.git_by_path.get(lookup_path).cloned();
    let pr = prs
        .and_then(|prs| {
            prs.iter()
                .find(|pr| Some(&pr.branch) == source.branch.as_ref())
        })
        .cloned();
    let completed_at = latest_time([
        pr.as_ref().and_then(|pr| pr.completed_at),
        source
            .workspace_status
            .as_ref()
            .filter(|status| status.state == "done")
            .and_then(|status| status.last_activity_at),
    ]);
    TaskRow {
        key: source.key,
        path: source.path,
        name: source.name,
        kind: source.kind,
        is_root: source.is_root,
        is_main_worktree: source.is_main_worktree,
        branch: source.branch,
        workspace_status: source.workspace_status,
        agents: source.agents,
        children: Vec::new(),
        tile_root: None,
        cleanup_blocked: None,
        sessions: Vec::new(),
        takt_runs: Vec::new(),
        goals: Vec::new(),
        pr,
        pr_known: prs.is_some(),
        git,
        last_activity_at: source.last_activity_at,
        completed_at,
        from_ledger_or_tile: false,
    }
}

#[derive(Default)]
struct Rows {
    index: HashMap<String, usize>,
    items: Vec<TaskRow>,
}
impl Rows {
    fn get(&self, key: &str) -> Option<&TaskRow> {
        self.index.get(key).map(|index| &self.items[*index])
    }
    fn insert(&mut self, row: TaskRow) {
        if let Some(index) = self.index.get(&row.key) {
            self.items[*index] = row;
        } else {
            self.index.insert(row.key.clone(), self.items.len());
            self.items.push(row);
        }
    }
}

fn extract_tiles(rows: &mut Rows, input: &TaskInputs<'_>) -> (Rows, HashSet<String>) {
    let active: HashMap<_, _> = input
        .ledgers
        .iter()
        .filter(|ledger| ledger.ended_at.is_none())
        .map(|ledger| (ledger.pane_key.as_str(), ledger))
        .collect();
    let mut tiles = Rows::default();
    let mut tied = Vec::new();
    for index in 0..rows.items.len() {
        if !rows.items[index].is_root {
            continue;
        }
        let agents = std::mem::take(&mut rows.items[index].agents);
        for agent in agents {
            let Some(pane) = agent.pane_key.as_ref().filter(|pane| {
                !pane.is_empty()
                    && agent
                        .parent_pane_key
                        .as_ref()
                        .and_then(Option::as_ref)
                        .is_none_or(String::is_empty)
            }) else {
                rows.items[index].agents.push(agent);
                continue;
            };
            if tiles.index.contains_key(pane) {
                continue;
            }
            let root = &rows.items[index];
            let ledger = active.get(pane.as_str()).copied().filter(|ledger| {
                path_key(&ledger.root) == root.path
                    && rows
                        .get(path_key(&ledger.worktree_path))
                        .is_none_or(|row| !row.is_root)
            });
            let path = ledger.map_or(root.path.as_str(), |ledger| path_key(&ledger.worktree_path));
            let workspace = rows.get(path);
            let name = ledger.map_or_else(
                || {
                    agent
                        .title
                        .as_ref()
                        .filter(|title| !title.is_empty())
                        .cloned()
                        .unwrap_or_else(|| "エージェント".into())
                },
                |ledger| ledger.name.clone(),
            );
            let branch = ledger.map_or_else(
                || root.branch.clone(),
                |ledger| {
                    workspace.map_or_else(
                        || ledger.branch.clone(),
                        |workspace| workspace.branch.clone(),
                    )
                },
            );
            let mut tile = initial_row(
                RowSource {
                    key: pane.clone(),
                    path: path.into(),
                    name,
                    branch,
                    kind: root.kind,
                    is_main_worktree: workspace.is_some_and(|row| row.is_main_worktree),
                    last_activity_at: agent.updated_at,
                    agents: vec![agent],
                    ..RowSource::default()
                },
                input,
                Some(path),
            );
            tile.tile_root = Some(root.path.clone());
            if let Some(ledger) = ledger {
                tied.push((tiles.items.len(), iso(&ledger.created_at)));
            }
            tiles.insert(tile);
        }
    }
    // ASSUMPTION: Approximate localeCompare for ASCII pane keys, as planned.
    tied.sort_by(|(a, x), (b, y)| {
        compare(x.unwrap_or(f64::NAN), y.unwrap_or(f64::NAN)).then_with(|| {
            tiles.items[*a]
                .key
                .to_ascii_lowercase()
                .cmp(&tiles.items[*b].key.to_ascii_lowercase())
        })
    });
    let mut counts = HashMap::new();
    for (index, _) in tied {
        let tile = &mut tiles.items[index];
        let count = counts.entry(tile.path.clone()).or_insert(0);
        *count += 1;
        if *count > 1 {
            tile.name.push_str(&format!("（{count}）"));
        }
    }
    let mut attached: HashSet<_> = tiles.index.keys().cloned().collect();
    for row in &mut rows.items {
        for agent in std::mem::take(&mut row.agents) {
            let parent = agent
                .parent_pane_key
                .as_ref()
                .and_then(Option::as_ref)
                .and_then(|parent| tiles.index.get(parent));
            let Some(parent) = parent else {
                row.agents.push(agent);
                continue;
            };
            row.cleanup_blocked = Some(true);
            if let Some(pane) = agent.pane_key.as_ref().filter(|pane| !pane.is_empty())
                && !attached.insert(pane.clone())
            {
                continue;
            }
            row.last_activity_at = latest_time([row.last_activity_at, agent.updated_at]);
            if agent.state == AgentState::Done {
                row.completed_at = latest_time([row.completed_at, agent.updated_at]);
            }
            tiles.items[*parent].children.push(ChildAgent {
                agent,
                row_key: row.key.clone(),
            });
        }
    }
    (tiles, counts.into_keys().collect())
}

fn attach_ledgers(rows: &mut Rows, input: &TaskInputs<'_>, tied_paths: &HashSet<String>) {
    let mut order = Vec::new();
    let mut latest = HashMap::<&str, (&TaskLedger, Option<f64>, bool)>::new();
    for ledger in input.ledgers {
        let path = path_key(&ledger.worktree_path);
        let tied = tied_paths.contains(path);
        let prefer_ended = tied && ledger.ended_at.is_some();
        if path == path_key(&ledger.root)
            || rows.get(path).is_some_and(|row| row.is_root)
            || (tied && !prefer_ended && !rows.index.contains_key(path))
        {
            continue;
        }
        let created_at = iso(&ledger.created_at);
        if let Some((_, before, ended)) = latest.get(path) {
            if !(if prefer_ended == *ended {
                created_at.zip(*before).is_some_and(|(a, b)| a > b)
            } else {
                prefer_ended
            }) {
                continue;
            }
        } else {
            order.push(path);
        }
        latest.insert(path, (ledger, created_at, prefer_ended));
    }
    for path in order {
        let (ledger, created_at, _) = latest[path];
        let old = rows.get(path);
        let observed = input.ledger_activity.get(path).copied().unwrap_or_default();
        let mut row = initial_row(
            RowSource {
                key: path.into(),
                path: path.into(),
                name: ledger.name.clone(),
                kind: root_for_path(input.roots, &ledger.root).map(|root| root.kind),
                is_main_worktree: old.is_some_and(|row| row.is_main_worktree),
                branch: old.map_or_else(|| ledger.branch.clone(), |row| row.branch.clone()),
                workspace_status: old.and_then(|row| row.workspace_status.clone()),
                agents: old.map_or_else(Vec::new, |row| row.agents.clone()),
                last_activity_at: latest_time([
                    old.and_then(|row| row.last_activity_at),
                    created_at,
                    observed.last_activity_at,
                ]),
                ..RowSource::default()
            },
            input,
            None,
        );
        row.completed_at = latest_time([
            row.completed_at,
            old.and_then(|row| row.completed_at),
            observed.completed_at,
        ]);
        row.from_ledger_or_tile = true;
        row.cleanup_blocked = old.and_then(|row| row.cleanup_blocked);
        rows.insert(row);
    }
}

fn launcher_for<'a>(
    input: &'a TaskInputs<'_>,
    project: &TaktProject,
    start: Option<f64>,
    pipeline_worktrees: &HashSet<&str>,
) -> Option<&'a TaktLauncher> {
    let started_at = start?;
    let path = path_key(&project.project_path);
    input
        .launchers
        .iter()
        .filter_map(|record| {
            let linked = record
                .worktree_path
                .as_deref()
                .filter(|path| !path.is_empty())
                .map(path_key);
            let record_path = path_key(&record.project_path);
            let belongs = match &project.pipeline {
                Some(pipeline) => linked.map_or_else(
                    || {
                        pipeline
                            .checkout_path
                            .as_deref()
                            .filter(|path| !path.is_empty())
                            .map(path_key)
                            == Some(record_path)
                    },
                    |linked| linked == path,
                ),
                None => {
                    record_path == path
                        && linked.is_none_or(|linked| !pipeline_worktrees.contains(linked))
                }
            };
            let start = iso(&record.started_at)?;
            (belongs
                && start <= started_at
                && record
                    .ended_at
                    .as_deref()
                    .is_none_or(|end| iso(end).is_some_and(|end| started_at <= end)))
            .then_some((record, start))
        })
        .reduce(|best, current| if current.1 > best.1 { current } else { best })
        .map(|(record, _)| record)
}

fn keep_linked_run(run: &TaktRun, now: f64) -> bool {
    let group = run_group(run);
    if group == Group::Active {
        return true;
    }
    if let Some(pr) = &run.pr {
        return pr.state == PullRequestState::Open;
    }
    run.task.pr_url.as_ref().is_some_and(|url| !url.is_empty())
        || group == Group::Attention
        || run
            .task
            .completed_at
            .is_none_or(|completed| now - completed <= DAY)
}

#[derive(Clone, Copy)]
struct RunLocation {
    row: usize,
    run: usize,
    former: Option<usize>,
}

fn attach_takt_runs(
    rows: &mut Rows,
    workspace_index: &HashMap<String, usize>,
    input: &TaskInputs<'_>,
) -> (HashMap<String, Vec<RunLocation>>, HashSet<String>) {
    let mut runs = HashMap::<String, Vec<RunLocation>>::new();
    let mut hidden = HashSet::new();
    let pipeline_worktrees = input
        .takt_projects
        .iter()
        .filter(|project| project.pipeline.is_some())
        .map(|project| path_key(&project.project_path))
        .collect();
    for project in input.takt_projects {
        let path = path_key(&project.project_path);
        let project_row = workspace_index.get(path).copied();
        let prs = input.prs_by_path.get(path);
        for task in &project.tasks {
            let launcher = launcher_for(input, project, task.started_at, &pipeline_worktrees);
            let tile = launcher
                .and_then(|launcher| rows.index.get(&launcher.pane_key).copied())
                .filter(|index| *index >= workspace_index.len());
            let former = task
                .worktree_path
                .as_deref()
                .filter(|path| !path.is_empty())
                .and_then(|path| workspace_index.get(path_key(path)).copied())
                .or(project_row);
            let selected = tile.or(if launcher.is_some() {
                project_row
            } else {
                former
            });
            let pr = prs
                .and_then(|prs| {
                    prs.iter().find(|pr| {
                        task.pr_url
                            .as_ref()
                            .filter(|url| !url.is_empty())
                            .map_or_else(
                                || Some(&pr.branch) == task.branch.as_ref(),
                                |url| pr.url == *url,
                            )
                    })
                })
                .cloned();
            let run = TaktRun {
                task: task.clone(),
                key: json!([project.project_path, task.name]).to_string(),
                sessions: Vec::new(),
                pr,
            };
            let visible = launcher.is_none() || keep_linked_run(&run, input.now);
            if let Some(former) = former
                && (Some(former) != selected || !visible)
            {
                let row = &mut rows.items[former];
                if matches!(run_group(&run), Group::Active | Group::Attention)
                    || run
                        .pr
                        .as_ref()
                        .is_some_and(|pr| pr.state == PullRequestState::Open)
                {
                    row.cleanup_blocked = Some(true);
                }
                row.last_activity_at =
                    latest_time([row.last_activity_at, task.started_at, task.completed_at]);
                if task.kind == "completed" {
                    row.completed_at = latest_time([row.completed_at, task.completed_at]);
                }
            }
            if !visible {
                hidden.insert(task.name.clone());
                continue;
            }
            if let Some(row) = selected {
                let location = RunLocation {
                    row,
                    run: rows.items[row].takt_runs.len(),
                    former,
                };
                rows.items[row].takt_runs.push(run);
                runs.entry(task.name.clone()).or_default().push(location);
            }
        }
    }
    (runs, hidden)
}

pub fn build_tasks(input: &TaskInputs<'_>) -> Vec<TaskRow> {
    let by_path: HashMap<_, _> = input
        .workspaces
        .iter()
        .map(|ws| {
            (
                row_key(
                    path_key(&ws.path),
                    ws.host_id.as_ref().and_then(Option::as_deref),
                ),
                ws,
            )
        })
        .collect();
    let mut rows = Rows::default();
    let mut order = Vec::new();
    let mut roots = HashMap::new();
    for root in input.roots {
        let key = path_key(&root.path);
        if roots.insert(key, root).is_none() {
            order.push(key.into());
        }
    }
    let mut worktrees = HashMap::new();
    for tree in input.worktrees {
        let key = row_key(
            path_key(&tree.path),
            tree.host_id.as_ref().and_then(Option::as_deref),
        );
        if worktrees.insert(key.clone(), tree).is_none() && !roots.contains_key(key.as_str()) {
            order.push(key);
        }
    }
    for key in order {
        let root = roots.get(key.as_str()).copied();
        let tree = worktrees.get(&key).copied();
        let status = by_path.get(&key).and_then(|ws| ws.status.clone());
        let path = path_key(
            tree.map(|tree| tree.path.as_str())
                .or(root.map(|root| root.path.as_str()))
                .unwrap_or(&key),
        )
        .to_owned();
        let host = tree.and_then(|tree| tree.host_id.as_ref().and_then(Option::as_deref));
        let kind = root
            .or_else(|| {
                host.is_none_or(|host| host.is_empty() || host == "local")
                    .then(|| root_for_path(input.roots, &path))
                    .flatten()
            })
            .map(|root| root.kind);
        let name = root
            .map(|root| &root.name)
            .or(tree.map(|tree| &tree.display_name))
            .unwrap_or(&path)
            .clone();
        let last_activity_at = latest_time([
            tree.and_then(|tree| tree.last_activity_at),
            status.as_ref().and_then(|status| status.last_activity_at),
        ]);
        rows.insert(initial_row(
            RowSource {
                key,
                path,
                name,
                kind,
                is_root: root.is_some(),
                is_main_worktree: tree.is_some_and(|tree| tree.is_main_worktree == Some(true)),
                branch: tree.and_then(|tree| tree.branch.clone()),
                workspace_status: status,
                agents: tree.map_or_else(Vec::new, |tree| tree.agents.clone()),
                last_activity_at,
            },
            input,
            None,
        ));
    }
    let (tiles, tied_paths) = extract_tiles(&mut rows, input);
    attach_ledgers(&mut rows, input, &tied_paths);
    // A tile key and a workspace key are separate identities in the worker.
    let workspace_index = rows.index.clone();
    for tile in tiles.items {
        rows.index.insert(tile.key.clone(), rows.items.len());
        rows.items.push(tile);
    }
    let (runs, hidden) = attach_takt_runs(&mut rows, &workspace_index, input);
    let goals: HashMap<_, _> = input
        .goals
        .iter()
        .flat_map(|goal| {
            goal.executions
                .iter()
                .map(move |execution| (format!("ols-{}", execution.eid), (goal, execution)))
        })
        .collect();
    let workspace_rows: HashMap<_, _> = input
        .workspaces
        .iter()
        .map(|ws| {
            (
                ws.id.as_str(),
                workspace_index
                    .get(&row_key(
                        path_key(&ws.path),
                        ws.host_id.as_ref().and_then(Option::as_deref),
                    ))
                    .copied(),
            )
        })
        .collect();
    for session in input.sessions {
        let row = session
            .workspace_id
            .as_deref()
            .filter(|id| !id.is_empty())
            .and_then(|id| workspace_rows.get(id).copied().flatten());
        let task = session
            .branch
            .as_deref()
            .and_then(|branch| branch.strip_prefix("ols/"))
            .filter(|id| !id.is_empty() && !id.contains(['\r', '\n', '\u{2028}', '\u{2029}']))
            .map(|id| format!("ols-{id}"));
        let candidates = task
            .as_ref()
            .and_then(|task| runs.get(task))
            .map_or(&[][..], Vec::as_slice);
        let run = row
            .and_then(|row| candidates.iter().find(|run| run.former == Some(row)))
            .or_else(|| (candidates.len() == 1).then(|| &candidates[0]));
        if let Some(run) = run {
            rows.items[run.row].takt_runs[run.run]
                .sessions
                .push(session.clone());
        } else if let Some(row) = row
            && task.is_none_or(|task| !goals.contains_key(&task) && !hidden.contains(&task))
        {
            rows.items[row].sessions.push(session.clone());
        }
    }
    for row in &mut rows.items {
        for run in &row.takt_runs {
            if let Some((goal, execution)) = goals.get(&run.task.name) {
                let index = row
                    .goals
                    .iter()
                    .position(|entry| entry.gid == goal.gid)
                    .unwrap_or_else(|| {
                        row.goals.push(GoalEntry {
                            gid: goal.gid.clone(),
                            title: goal.title.clone(),
                            status: goal.status.clone(),
                            executions: Vec::new(),
                        });
                        row.goals.len() - 1
                    });
                row.goals[index].executions.push(GoalExecution {
                    execution: (*execution).clone(),
                    run: run.clone(),
                });
            }
        }
        let observed = agent_activity(&row.agents);
        row.completed_at = latest_time(
            [row.completed_at, observed.completed_at].into_iter().chain(
                row.takt_runs
                    .iter()
                    .filter(|run| run.task.kind == "completed")
                    .map(|run| run.task.completed_at),
            ),
        );
        row.last_activity_at = latest_time(
            [
                row.last_activity_at,
                row.completed_at,
                observed.last_activity_at,
            ]
            .into_iter()
            .chain(row.sessions.iter().map(|session| Some(session.updated_at)))
            .chain(
                row.takt_runs
                    .iter()
                    .flat_map(|run| [run.task.started_at, run.task.completed_at]),
            ),
        );
    }
    rows.items
}

pub fn is_cleanup_candidate(row: &TaskRow, group: Group, now: f64, cleanup_days: f64) -> bool {
    let open = |pr: &PullRequest| pr.state == PullRequestState::Open;
    group == Group::Idle
        && !row.is_root
        && !row.is_main_worktree
        && row.cleanup_blocked != Some(true)
        && row.pr_known
        && !row.pr.as_ref().is_some_and(open)
        && !row
            .takt_runs
            .iter()
            .any(|run| run.pr.as_ref().is_some_and(open))
        && row
            .git
            .as_ref()
            .is_some_and(|git| !git.dirty && git.unpushed == Some(0.0))
        && row.agents.is_empty()
        && row
            .last_activity_at
            .is_some_and(|last| now - last > cleanup_days * DAY)
}

pub fn group_and_sort(
    rows: Vec<TaskRow>,
    now: f64,
    cleanup_days: f64,
) -> (Vec<GroupedRow>, Vec<GroupedRow>, Vec<RowGroup>) {
    let mut tiles = Vec::new();
    let mut pinned = Vec::new();
    let mut groups = GROUPS.map(|group| RowGroup {
        group,
        rows: Vec::new(),
    });
    let tile_paths: HashSet<_> = rows
        .iter()
        .filter(|row| row.tile_root.is_some())
        .map(|row| row.path.clone())
        .collect();
    for row in rows {
        let group = classify_row(&row, now);
        let entry = GroupedRow {
            group,
            summary: row_summary(&row),
            cleanup_candidate: !tile_paths.contains(&row.path)
                && is_cleanup_candidate(&row, group, now, cleanup_days),
            row,
        };
        if entry.row.tile_root.is_some() {
            tiles.push(entry);
        } else if entry.row.is_root {
            pinned.push(entry);
        } else {
            groups[group as usize].rows.push(entry);
        }
    }
    for group in &mut groups {
        group.rows.sort_by(newest_row_first);
    }
    tiles.sort_by(|a, b| {
        (b.group == Group::Attention)
            .cmp(&(a.group == Group::Attention))
            .then_with(|| newest_row_first(a, b))
    });
    (tiles, pinned, groups.into())
}

const CORE: &str = "agora-development-core";
const MAINLINE: [&str; 5] = [
    "plan",
    "plan-review",
    "write_tests",
    "implement",
    "peer-review",
];

pub struct RunMeta {
    pub status: String,
    pub iteration: f64,
    pub start: f64,
    pub updated: f64,
    pub end: Option<f64>,
    pub records: Vec<StepExecution>,
    pub stack: Vec<Step>,
}

pub fn build_run_progress(meta: RunMeta, now: f64) -> RunProgress {
    let running = meta.status == "running";
    let active: Vec<_> = if !running {
        Vec::new()
    } else if meta.stack.is_empty() {
        meta.records
            .last()
            .map(|record| &record.step)
            .into_iter()
            .collect()
    } else {
        meta.stack.iter().collect()
    };
    let core = meta
        .records
        .iter()
        .any(|record| record.step.workflow == CORE)
        || meta.stack.iter().any(|step| step.workflow == CORE);
    let definitions: Vec<_> = if core {
        MAINLINE
            .iter()
            .map(|step| Step {
                workflow: CORE.into(),
                step: (*step).into(),
            })
            .collect()
    } else {
        meta.records
            .iter()
            .map(|record| record.step.clone())
            .collect()
    };
    let mut mainline: Vec<_> = definitions
        .into_iter()
        .map(|step| {
            let count = meta
                .records
                .iter()
                .find(|record| record.step == step)
                .map_or(0.0, |record| record.count);
            MainlineStep {
                execution: StepExecution { step, count },
                mark: if count > 0.0 {
                    Mark::Done
                } else {
                    Mark::Pending
                },
                children: Vec::new(),
            }
        })
        .collect();
    let core_parent = |step: &str, parent| {
        if matches!(step, "plan-revise" | "plan-review-2") {
            MAINLINE.iter().position(|step| *step == "plan-review")
        } else {
            parent
        }
    };
    let mut parent = None;
    let mut first_parents = HashMap::new();
    for record in &meta.records {
        if let Some(index) = mainline
            .iter()
            .position(|entry| entry.execution.step == record.step)
        {
            parent = Some(index);
        } else {
            let index = if record.step.workflow == CORE {
                core_parent(&record.step.step, parent)
            } else {
                *first_parents.entry(&record.step.workflow).or_insert(parent)
            };
            if let Some(index) = index {
                mainline[index].children.push(record.clone());
            }
        }
    }
    let unrecorded: HashSet<_> = active
        .iter()
        .filter(|step| {
            step.workflow == CORE
                && !mainline.iter().any(|entry| entry.execution.step == ***step)
                && !meta.records.iter().any(|record| record.step == ***step)
        })
        .filter_map(|step| core_parent(&step.step, parent))
        .collect();
    for (index, entry) in mainline.iter_mut().enumerate() {
        if unrecorded.contains(&index)
            || active.iter().any(|step| {
                entry.execution.step == **step
                    || (step.workflow == CORE
                        && entry.children.iter().any(|child| child.step == **step))
            })
        {
            entry.mark = Mark::Current;
        }
    }
    let end = if running {
        now
    } else {
        meta.end.unwrap_or(meta.updated)
    };
    RunProgress {
        mainline,
        current: active.last().map(|step| (*step).clone()),
        status: meta.status,
        iteration: meta.iteration,
        elapsed_ms: (end - meta.start).max(0.0),
    }
}

pub fn count_interventions(text: Option<&str>) -> InterventionCounts {
    let mut issued = Vec::new();
    let mut delivered = Vec::new();
    let mut unconsumed = Vec::new();
    let add = |values: &mut Vec<Value>, id: &Value| {
        if !values.contains(id) {
            values.push(id.clone());
        }
    };
    for line in text.unwrap_or_default().split('\n') {
        let Ok(entry) = serde_json::from_str::<Value>(line) else {
            continue;
        };
        match entry["type"].as_str() {
            Some("issued") => add(&mut issued, &entry["instructionId"]),
            Some("delivered") => entry["instructionIds"]
                .as_array()
                .into_iter()
                .flatten()
                .for_each(|id| add(&mut delivered, id)),
            Some("terminal") => entry["unconsumedInstructionIds"]
                .as_array()
                .into_iter()
                .flatten()
                .for_each(|id| add(&mut unconsumed, id)),
            _ => {}
        }
    }
    InterventionCounts {
        pending: issued
            .iter()
            .filter(|id| !delivered.contains(id) && !unconsumed.contains(id))
            .count() as f64,
        delivered: delivered.len() as f64,
        unconsumed: unconsumed.len() as f64,
    }
}

pub fn parse_step_log_line(line: &str) -> Option<StepLogEntry> {
    let entry: Value = serde_json::from_str(line).ok()?;
    let kind = match entry["type"].as_str()? {
        "step_start" => StepLogKind::Start,
        "step_complete" => StepLogKind::Complete,
        _ => return None,
    };
    let step = entry["step"]
        .as_str()
        .filter(|step| !step.is_empty())?
        .into();
    let at = iso(entry["timestamp"].as_str()?)?;
    let status = (kind == StepLogKind::Complete)
        .then(|| entry["status"].as_str())
        .flatten()
        .map(str::to_owned);
    Some(StepLogEntry {
        at,
        step,
        kind,
        status,
    })
}

pub fn parse_step_log(text: &str) -> Vec<StepLogEntry> {
    let mut steps: Vec<_> = text.split('\n').filter_map(parse_step_log_line).collect();
    steps.sort_by(|a, b| compare(a.at, b.at));
    steps
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn log_ignores_incomplete_lines_and_mentions_of_steps() {
        let text = concat!(
            "{\"type\":\"step_start\",\"step\":\"plan\",\"timestamp\":\"2026-01-15T00:00:00.000Z\"}\n",
            "{\"type\":\"message\",\"text\":\"\\\"type\\\":\\\"step_start\\\"\"}\n",
            "{\"type\":\"step_start\",\"step\":\"pl"
        );
        assert_eq!(
            parse_step_log(text),
            vec![StepLogEntry {
                at: 1768435200000.0,
                step: "plan".into(),
                kind: StepLogKind::Start,
                status: None
            }]
        );
    }

    #[test]
    fn longest_matching_root_respects_path_boundaries() {
        let (roots, invalid) = parse_roots_setting(
            "one | work | ~/a\ntwo | private | ~/a/b/\nbad | work | relative",
            "/home/example",
        );
        assert_eq!(invalid, [3]);
        assert_eq!(
            root_for_path(&roots, "/home/example/a/b/c").unwrap().name,
            "two"
        );
        assert_eq!(
            root_for_path(&roots, "/home/example/a/bc").unwrap().name,
            "one"
        );
        assert!(root_for_path(&roots, "/home/example/ab").is_none());
    }
}

use crate::{
    exec::{self, CommandRunner},
    gh::{Gh, Pr},
    git::Git,
    json::{file_json, string, text},
    time,
};
use serde_json::{Map, Value};
use std::{
    collections::{BTreeMap, HashSet},
    fs,
    path::{Path, PathBuf},
};

pub const DAY: u64 = 86400;
const REVIEW_AGE: u64 = 7 * DAY;
const TASK_GLOBS: &str = "~/Documents/*/projects/*/.takt/tasks.yaml:~/Documents/*/.takt/tasks.yaml:~/dotfiles/.takt/tasks.yaml:~/work/*/projects/*/.takt/tasks.yaml:~/work/*/.takt/tasks.yaml";
const RUN_GLOBS: &str = "~/Documents/*/worktrees/*/*/.takt/runs/*/meta.json:~/work/*/worktrees/*/*/.takt/runs/*/meta.json:~/Documents/*/projects/worktrees/*/*/.takt/runs/*/meta.json:~/work/*/projects/worktrees/*/*/.takt/runs/*/meta.json";

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Kind {
    Running,
    Pending,
    Idle,
    Review,
    Done,
    Failed,
    Stale,
    Exceeded,
}

impl Kind {
    pub fn label(self) -> &'static str {
        match self {
            Self::Running => "実行中",
            Self::Pending => "待ち",
            Self::Idle => "未起動",
            Self::Review => "確認待ち",
            Self::Done => "完了",
            Self::Failed => "失敗",
            Self::Stale => "止まった",
            Self::Exceeded => "上限",
        }
    }
}

#[derive(Clone, Debug)]
pub struct Job {
    pub name: String,
    pub project: String,
    pub kind: Kind,
    pub detail: String,
    pub at: u64,
    pub cwd: Option<PathBuf>,
}

pub struct Jobs {
    pub visible: Vec<Job>,
    pulls: BTreeMap<PathBuf, (u64, String)>,
}

impl Jobs {
    pub fn pull_request(&self, path: &Path) -> Option<&str> {
        self.pulls
            .get(&canonical_worktree(path))
            .map(|(_, url)| url.as_str())
    }
}

fn canonical_worktree(path: &Path) -> PathBuf {
    path.canonicalize().unwrap_or_else(|_| path.to_path_buf())
}

pub struct Takt {
    home: PathBuf,
    queue: String,
    runs: String,
}

impl Takt {
    pub fn new(home: PathBuf, queue: Option<String>, runs: Option<String>) -> Self {
        Self {
            home,
            queue: queue.unwrap_or_else(|| TASK_GLOBS.into()),
            runs: runs.unwrap_or_else(|| RUN_GLOBS.into()),
        }
    }

    pub fn jobs(&self, runner: &dyn CommandRunner, git: &mut Git, gh: &mut Gh, now: u64) -> Jobs {
        let mut pulls = BTreeMap::new();
        let mut queued_dirs = HashSet::new();
        let mut projects: BTreeMap<String, Vec<Job>> = BTreeMap::new();
        let mut seen = HashSet::new();
        for path in expand(&self.home, &self.queue) {
            let Ok(real) = path.canonicalize() else {
                continue;
            };
            if real.to_string_lossy().contains("takt-worktrees") || !seen.insert(real) {
                continue;
            }
            let Ok(data) = fs::read_to_string(&path) else {
                continue;
            };
            let Some(project) = path
                .parent()
                .and_then(Path::parent)
                .and_then(Path::file_name)
                .and_then(|name| name.to_str())
            else {
                continue;
            };
            let tasks = parse_tasks_yaml(&data);
            let running: HashSet<_> = tasks
                .iter()
                .filter(|task| task["status"] == "running")
                .filter_map(|task| {
                    let pid = task["owner_pid"].as_str()?.parse::<u32>().ok()?.to_string();
                    exec::run(runner, "ps", &["-p", &pid, "-o", "pid="], 2).ok()?;
                    Some(pid)
                })
                .collect();
            for task in tasks {
                let cwd = string(&task["worktree_path"]).map(PathBuf::from);
                if task["status"] == "running"
                    && let Some(path) = &cwd
                {
                    queued_dirs.insert(canonical_worktree(path));
                }
                let pull = string(&task["pr_url"]).and_then(|url| Some((url, pull_number(url)?)));
                if task["status"] == "completed"
                    && let (Some(path), Some(at), Some((url, _))) =
                        (cwd.as_deref(), read_time(&task, "completed_at"), pull)
                {
                    let entry = pulls
                        .entry(canonical_worktree(path))
                        .or_insert_with(|| (at, url.to_owned()));
                    if at > entry.0 {
                        *entry = (at, url.to_owned());
                    }
                }
                if let Some(job) = queue_job(&task, cwd, pull, &running, gh, now, project) {
                    projects.entry(project.to_owned()).or_default().push(job);
                }
            }
        }

        let mut latest: BTreeMap<PathBuf, Value> = BTreeMap::new();
        for path in expand(&self.home, &self.runs) {
            let Ok(real) = path.canonicalize() else {
                continue;
            };
            if !seen.insert(real.clone()) {
                continue;
            }
            let Some(wt) = real.ancestors().nth(4) else {
                continue;
            };
            if queued_dirs.contains(wt) || wt.join(".git").is_dir() {
                continue;
            }
            if let Some(meta) = file_json(&path).filter(Value::is_object)
                && latest
                    .get(wt)
                    .is_none_or(|old| read_time(old, "startTime") <= read_time(&meta, "startTime"))
            {
                latest.insert(wt.into(), meta);
            }
        }
        let live = if latest.values().any(|meta| meta["status"] == "running") {
            live_dirs(runner)
        } else {
            Some(HashSet::new())
        };
        for (wt, meta) in latest {
            let active = live.as_ref().is_none_or(|active| active.contains(&wt));
            if let Some(job) = run_job(runner, git, &wt, &meta, active, now) {
                projects.entry(job.project.clone()).or_default().push(job);
            }
        }
        let visible = projects
            .into_values()
            .flat_map(|mut jobs| {
                jobs.sort_by_key(|job| std::cmp::Reverse(job.at));
                let mut recent = 0;
                jobs.retain(|job| {
                    if matches!(job.kind, Kind::Done | Kind::Failed | Kind::Exceeded) {
                        recent += 1;
                        return recent <= 5;
                    }
                    true
                });
                jobs
            })
            .collect();
        Jobs { visible, pulls }
    }
}

fn parse_tasks_yaml(input: &str) -> Vec<Value> {
    let mut tasks = Vec::new();
    let mut nested: Option<String> = None;
    let mut block: Option<(Option<String>, String, usize)> = None;
    for raw in input.lines() {
        let mut line = raw.trim();
        if line.is_empty() || line.starts_with('#') {
            continue;
        }
        let mut indent = raw.len() - raw.trim_start_matches(' ').len();
        if let Some((parent, key, base)) = &block {
            if indent > *base {
                let task: &mut Value = tasks.last_mut().expect("block belongs to a task");
                let target = parent
                    .as_ref()
                    .map_or_else(|| key.clone(), |parent| parent.clone());
                let field = if parent.is_some() {
                    &mut task[target][key]
                } else {
                    &mut task[target]
                };
                let previous = text(field);
                *field = if previous.is_empty() {
                    line.to_owned()
                } else {
                    format!("{previous} {line}")
                }
                .into();
                continue;
            }
            block = None;
        }
        if indent == 2
            && let Some(item) = line.strip_prefix("- ")
        {
            tasks.push(Value::Object(Map::new()));
            line = item;
            indent = 4;
            nested = None;
        }
        let (Some(task), Some((key, value))) = (tasks.last_mut(), line.split_once(':')) else {
            continue;
        };
        let key = key.trim();
        let value = value.trim();
        if indent <= 4 {
            nested = None;
        } else if nested.is_none() {
            continue;
        }
        let target = if let Some(parent) = &nested {
            &mut task[parent]
        } else {
            task
        };
        if matches!(value, ">-" | ">" | "|" | "|-") {
            target[key] = "".into();
            block = Some((nested.clone(), key.to_owned(), indent));
        } else if value.is_empty() && nested.is_none() {
            target[key] = Value::Object(Map::new());
            nested = Some(key.to_owned());
        } else {
            let scalar = ['\'', '"']
                .into_iter()
                .find_map(|quote| value.strip_prefix(quote)?.strip_suffix(quote))
                .unwrap_or(value);
            target[key] = if matches!(scalar, "null" | "~" | "") {
                Value::Null
            } else {
                scalar.into()
            };
        }
    }
    tasks
}

fn read_time(value: &Value, key: &str) -> Option<u64> {
    time::iso(value[key].as_str()?)
}

fn failure(data: &Value) -> String {
    let error = text(&data["failure"]["error"]);
    let low = error.to_lowercase();
    let reason = if data["status"] == "exceeded" {
        "手順の上限"
    } else if low.contains("rate limit") {
        "利用枠切れ"
    } else if low.contains("no user input") {
        "入力待ちで停止"
    } else if low.contains("abort") || low.contains("interrupt") {
        "中断"
    } else if error.is_empty() {
        "失敗"
    } else {
        error
    };
    string(&data["failure"]["step"])
        .map_or_else(|| reason.into(), |step| format!("{reason}  ({step})"))
}

fn progress(meta: &Value) -> Option<String> {
    let step = string(&meta["currentStep"])?;
    let iteration = &meta["currentIteration"];
    let iteration = iteration
        .as_u64()
        .map(|n| n.to_string())
        .or_else(|| string(iteration).map(str::to_owned))
        .unwrap_or_else(|| "?".to_owned());
    Some(format!("{step}  #{iteration}"))
}

fn pull_number(url: &str) -> Option<&str> {
    let (_, rest) = url.rsplit_once("/pull/")?;
    let prefix = rest;
    let end = prefix
        .find(|c: char| !c.is_ascii_digit())
        .unwrap_or(prefix.len());
    (end > 0).then_some(&prefix[..end])
}

fn queue_job(
    task: &Value,
    cwd: Option<PathBuf>,
    pull: Option<(&str, &str)>,
    running: &HashSet<String>,
    gh: &mut Gh,
    now: u64,
    project: &str,
) -> Option<Job> {
    let status = text(&task["status"]);
    let (kind, detail, at) = match status {
        "running" => {
            let live = string(&task["owner_pid"])
                .and_then(|pid| pid.parse::<u32>().ok())
                .is_some_and(|pid| running.contains(&pid.to_string()));
            let meta = cwd
                .as_ref()
                .zip(string(&task["run_slug"]))
                .and_then(|(cwd, slug)| {
                    let slug = Path::new(slug);
                    if !matches!(
                        (slug.components().next(), slug.components().nth(1)),
                        (Some(std::path::Component::Normal(_)), None)
                    ) {
                        return None;
                    }
                    file_json(&cwd.join(".takt/runs").join(slug).join("meta.json"))
                });
            let detail = meta.as_ref().and_then(progress).unwrap_or_else(|| {
                if live {
                    String::new()
                } else {
                    "プロセスが無い".into()
                }
            });
            (
                if live { Kind::Running } else { Kind::Stale },
                detail,
                read_time(task, "started_at").unwrap_or_default(),
            )
        }
        "pending" => {
            let (kind, detail) = if running.is_empty() {
                (Kind::Idle, "takt run を待っている")
            } else {
                (Kind::Pending, "前のタスクの後")
            };
            (
                kind,
                detail.into(),
                read_time(task, "created_at").unwrap_or_default(),
            )
        }
        "completed" | "failed" | "exceeded" => {
            let at = read_time(task, "completed_at")?;
            let age = now.saturating_sub(at);
            if status == "completed" {
                let state = pull
                    .filter(|_| age <= REVIEW_AGE)
                    .and_then(|(url, _)| gh.poll(url));
                if matches!(state, Some(Pr::Merged | Pr::Closed)) {
                    return None;
                }
                if state == Some(Pr::Open) {
                    (Kind::Review, format!("PR #{} レビュー待ち", pull?.1), at)
                } else {
                    if age > DAY {
                        return None;
                    }
                    (
                        Kind::Done,
                        pull.map_or_else(
                            || "PR なし".into(),
                            |(_, number)| format!("PR #{number}"),
                        ),
                        at,
                    )
                }
            } else {
                if age > DAY {
                    return None;
                }
                (
                    if status == "exceeded" {
                        Kind::Exceeded
                    } else {
                        Kind::Failed
                    },
                    failure(task),
                    at,
                )
            }
        }
        _ => return None,
    };
    Some(Job {
        name: string(&task["name"]).unwrap_or("?").into(),
        project: project.into(),
        kind,
        detail,
        at,
        cwd,
    })
}

fn run_job(
    runner: &dyn CommandRunner,
    git: &mut Git,
    wt: &Path,
    meta: &Value,
    live: bool,
    now: u64,
) -> Option<Job> {
    let status = text(&meta["status"]);
    let (kind, detail, at) = if status == "running" {
        let mut detail = progress(meta).unwrap_or_default();
        if !live {
            if !detail.is_empty() {
                detail.push_str("  ");
            }
            detail.push_str("プロセスが無い");
        }
        (
            if live { Kind::Running } else { Kind::Stale },
            detail,
            read_time(meta, "startTime").unwrap_or_default(),
        )
    } else {
        let at = read_time(meta, "endTime").or_else(|| read_time(meta, "updatedAt"))?;
        let age = now.saturating_sub(at);
        match status {
            "completed" => {
                let state = (age <= REVIEW_AGE)
                    .then(|| git.worktree(runner, wt))
                    .flatten();
                if let Some(state) = state.filter(|state| state.dirty > 0) {
                    (
                        Kind::Review,
                        format!("takt-wt 未コミット {} 件", state.dirty),
                        at,
                    )
                } else {
                    if age > DAY || state.is_some_and(|state| state.committed_at >= at) {
                        return None;
                    }
                    (
                        Kind::Done,
                        if state.is_some() {
                            "takt-wt (変更なし)"
                        } else {
                            "takt-wt (差分のみ、PR なし)"
                        }
                        .into(),
                        at,
                    )
                }
            }
            "failed" | "exceeded" | "aborted" if age <= DAY => (
                if status == "exceeded" {
                    Kind::Exceeded
                } else {
                    Kind::Failed
                },
                failure(meta),
                at,
            ),
            _ => return None,
        }
    };
    Some(Job {
        name: wt.file_name()?.to_string_lossy().into_owned(),
        project: wt.parent()?.file_name()?.to_string_lossy().into_owned(),
        kind,
        detail,
        at,
        cwd: Some(wt.into()),
    })
}

fn live_dirs(runner: &dyn CommandRunner) -> Option<HashSet<PathBuf>> {
    let ps = exec::run(runner, "ps", &["-axo", "pid=,command="], 2).ok()?;
    let pids = String::from_utf8_lossy(&ps.bytes)
        .lines()
        .filter_map(|line| {
            let mut parts = line.split_whitespace();
            let pid = parts.next()?;
            (Path::new(parts.next()?).file_name()?.to_str()? == "node"
                && Path::new(parts.next()?).file_name()?.to_str()? == "takt")
                .then_some(pid)
        })
        .collect::<Vec<_>>()
        .join(",");
    if pids.is_empty() {
        return Some(HashSet::new());
    }
    let lsof = exec::run(runner, "lsof", &["-a", "-p", &pids, "-d", "cwd", "-Fn"], 2).ok()?;
    Some(
        String::from_utf8_lossy(&lsof.bytes)
            .lines()
            .filter_map(|line| line.strip_prefix('n'))
            .map(|name| {
                let path = PathBuf::from(name);
                path.canonicalize().unwrap_or(path)
            })
            .collect(),
    )
}

fn expand(home: &Path, globs: &str) -> Vec<PathBuf> {
    let mut result = Vec::new();
    for pattern in globs.split(':').filter(|part| !part.is_empty()) {
        let (base, pattern) = if let Some(pattern) = pattern.strip_prefix("~/") {
            (home, pattern)
        } else if let Some(pattern) = pattern.strip_prefix('/') {
            (Path::new("/"), pattern)
        } else {
            (Path::new("."), pattern)
        };
        let mut paths = vec![base.to_path_buf()];
        for part in pattern.split('/').filter(|part| !part.is_empty()) {
            if part.contains(['*', '?', '[']) {
                paths = paths
                    .iter()
                    .flat_map(|path| fs::read_dir(path).into_iter().flatten().flatten())
                    .filter_map(|entry| {
                        let name = entry.file_name();
                        let name = name.to_str()?;
                        ((!name.starts_with('.') || part.starts_with('.'))
                            && glob_matches(part, name))
                        .then(|| entry.path())
                    })
                    .collect();
            } else {
                paths.iter_mut().for_each(|path| path.push(part));
            }
        }
        paths.sort();
        result.extend(paths.into_iter().filter(|path| path.is_file()));
    }
    result
}

fn glob_matches(pattern: &str, name: &str) -> bool {
    fn matches(pattern: &[char], name: &[char]) -> bool {
        match pattern {
            [] => name.is_empty(),
            ['*', tail @ ..] => (0..=name.len()).any(|index| matches(tail, &name[index..])),
            ['?', tail @ ..] => !name.is_empty() && matches(tail, &name[1..]),
            ['[', rest @ ..] => {
                let Some(end) = rest.iter().position(|&c| c == ']') else {
                    return name
                        .strip_prefix(&['['])
                        .is_some_and(|name| matches(rest, name));
                };
                let (class, tail) = rest.split_at(end);
                let (inverse, class) = class
                    .strip_prefix(&['!'])
                    .map_or((false, class), |value| (true, value));
                let Some((&first, name)) = name.split_first() else {
                    return false;
                };
                let mut class = class.iter().peekable();
                let mut found = false;
                while let Some(&low) = class.next() {
                    if class.peek() == Some(&&'-') {
                        class.next();
                        if let Some(&high) = class.next() {
                            found |= low <= first && first <= high;
                        } else {
                            found |= first == low || first == '-';
                        }
                    } else {
                        found |= first == low;
                    }
                }
                found != inverse && matches(&tail[1..], name)
            }
            [prefix, tail @ ..] => name
                .split_first()
                .is_some_and(|(first, name)| first == prefix && matches(tail, name)),
        }
    }
    matches(
        &pattern.chars().collect::<Vec<_>>(),
        &name.chars().collect::<Vec<_>>(),
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{exec::tests::Fake, test_support::Temp};
    use std::sync::Arc;

    #[test]
    fn parses_takt_subset_and_ignores_comments_and_quoted_null() {
        let tasks = parse_tasks_yaml(
            "tasks:\n  - name: login-fix\n    status: failed\n    failure:\n      error: rate limit\n    summary: >-\n      a\n      # memo: x\n      b\n    pr_url: \"null\"",
        );
        assert_eq!(tasks[0]["name"], "login-fix");
        assert_eq!(tasks[0]["failure"]["error"], "rate limit");
        assert_eq!(tasks[0]["summary"], "a b");
        assert_eq!(tasks[0]["pr_url"], Value::Null);
        assert!(tasks[0].get("memo").is_none());
    }

    #[test]
    fn discovers_queue_and_latest_worktree_run_while_keeping_recent_failures() {
        let home = Temp::new();
        home.write("projects/example/.takt/tasks.yaml", "tasks:\n  - name: login-fix\n    status: failed\n    completed_at: 1970-01-02T00:00:00Z\n    failure:\n      error: rate limit\n  - name: pending\n    status: pending\n");
        home.write(
            "worktrees/example/session/.takt/runs/1/meta.json",
            r#"{"status":"running","startTime":"1970-01-01T00:10:00Z"}"#,
        );
        home.write("worktrees/example/session/.takt/runs/2/meta.json", r#"{"status":"running","startTime":"1970-01-02T00:00:00Z","currentStep":"verify","currentIteration":3}"#);
        let runner = Arc::new(Fake::default());
        let config = Takt::new(
            home.path().into(),
            Some("~/projects/[a-z]xample/.takt/tasks.yaml".into()),
            Some("~/worktrees/*/*/.takt/runs/?/meta.json".into()),
        );
        runner.push(Ok(""));
        let jobs = config.jobs(
            runner.as_ref(),
            &mut Git::default(),
            &mut Gh::new(runner.clone()),
            DAY,
        );
        let jobs = jobs.visible;
        assert_eq!(jobs.len(), 3);
        assert!(
            jobs.iter()
                .any(|job| job.kind == Kind::Stale && job.detail == "verify  #3  プロセスが無い")
        );
        assert!(
            jobs.iter()
                .any(|job| job.kind == Kind::Failed && job.detail == "利用枠切れ")
        );
        assert!(jobs.iter().any(|job| job.kind == Kind::Idle));
    }
    #[test]
    fn completed_task_with_open_pr_waits_for_review() {
        let home = Temp::new();
        home.write("example/.takt/tasks.yaml", concat!(
            "tasks:\n  - name: queued\n    status: completed\n    completed_at: 2025-01-01T00:00:00Z\n",
            "    pr_url: https://example.invalid/project/pull/42\n",
        ));
        let config = Takt::new(
            home.path().into(),
            Some("~/example/.takt/tasks.yaml".into()),
            Some(String::new()),
        );
        let runner = Arc::new(Fake::default());
        runner.push(Ok("OPEN"));
        let mut git = Git::default();
        let mut gh = Gh::new(runner.clone());
        let now = time::iso("2025-01-01T00:00:00Z").unwrap() + 10;
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(2);
        loop {
            let jobs = config.jobs(runner.as_ref(), &mut git, &mut gh, now);
            let job = &jobs.visible[0];
            assert_eq!(job.name, "queued");
            if job.kind == Kind::Review {
                assert_eq!(job.detail, "PR #42 レビュー待ち");
                break;
            }
            assert!(std::time::Instant::now() < deadline);
            std::thread::yield_now();
        }
    }

    #[test]
    fn completed_run_with_uncommitted_changes_waits_for_review() {
        let home = Temp::new();
        home.write("runs/project/checkout/.takt/runs/example/meta.json",
            r#"{"status":"completed","startTime":"2025-01-01T00:00:00Z","endTime":"2025-01-01T00:01:00Z"}"#);
        let config = Takt::new(
            home.path().into(),
            Some(String::new()),
            Some("~/runs/*/*/.takt/runs/*/meta.json".into()),
        );
        let runner = Arc::new(Fake::default());
        runner.push(Ok(" M source.rs\n"));
        runner.push(Ok("1735689600\n"));
        let now = time::iso("2025-01-01T00:02:00Z").unwrap();
        let jobs = config.jobs(
            runner.as_ref(),
            &mut Git::default(),
            &mut Gh::new(runner.clone()),
            now,
        );
        let job = &jobs.visible[0];
        assert_eq!(job.name, "checkout");
        assert_eq!(job.kind, Kind::Review);
        assert_eq!(job.detail, "takt-wt 未コミット 1 件");
    }
}

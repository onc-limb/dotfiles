use super::{
    exec::{
        AdapterError, AdapterResult, COMMAND_TIMEOUT, CommandOptions, CommandRunner, array,
        optional_string, parse_json, record, string,
    },
    files::{lstat_optional, read_directory, read_optional, stat_optional},
};
use crate::sync::recover;
use crate::{
    Pipeline, RunProgress, Step, StepExecution, StepLogEntry, TaktProject, TaktTask,
    js::{compare, iso, js_number, normalize_path, timestamp, trim, truthy},
    model::{RunMeta, build_run_progress, count_interventions, parse_step_log_line},
};
use serde_json::Value;
use std::collections::{HashMap, HashSet};
use std::fs::{File, Metadata};
use std::io::{BufRead, BufReader};
use std::os::unix::fs::MetadataExt;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

pub const PIPELINE_RUNS: usize = 5;
const TASK_LIST_MAX_AGE_MS: f64 = 60_000.0;

#[derive(Clone)]
struct TaskEntry {
    task: TaktTask,
    content: Option<String>,
}

#[derive(PartialEq)]
struct Stamp {
    inode: u64,
    size: u64,
    modified: (i64, i64),
    changed: (i64, i64),
}
impl From<Metadata> for Stamp {
    fn from(meta: Metadata) -> Self {
        Self {
            inode: meta.ino(),
            size: meta.size(),
            modified: (meta.mtime(), meta.mtime_nsec()),
            changed: (meta.ctime(), meta.ctime_nsec()),
        }
    }
}
struct CachedList {
    stamp: Stamp,
    at: f64,
    entries: Vec<TaskEntry>,
}
#[derive(Default)]
pub struct TaskListCache(Mutex<HashMap<PathBuf, CachedList>>);

fn read_task_entries(path: &Path, run: &dyn CommandRunner) -> AdapterResult<Vec<TaskEntry>> {
    let mut options = CommandOptions::in_dir(COMMAND_TIMEOUT, path);
    options.stdout_to_file = true;
    options.env.insert("TAKT_NO_ARCHIVE".into(), "1".into());
    let fetch = || {
        parse_json(
            &run.run(
                "takt",
                &["list", "--non-interactive", "--format", "json"],
                &options,
            )?,
            "takt",
        )
    };
    let value = match fetch() {
        Err(AdapterError::Json(_)) => fetch()?,
        result => result?,
    };
    record(&value)?;
    array(&value["tasks"])?
        .iter()
        .map(|entry| {
            record(entry)?;
            if !entry["data"].is_null() {
                record(&entry["data"])?;
            }
            Ok(TaskEntry {
                task: TaktTask {
                    name: string(&entry["name"])?.into(),
                    kind: string(&entry["kind"])?.into(),
                    branch: optional_string(&entry["branch"])?,
                    worktree_path: optional_string(&entry["worktreePath"])?,
                    pr_url: optional_string(&entry["prUrl"])?,
                    started_at: timestamp(&entry["startedAt"]),
                    completed_at: timestamp(&entry["completedAt"]),
                    run_slug: None,
                    run_path: None,
                    progress: None,
                    instructions: None,
                },
                content: optional_string(&entry["data"]["task"])?,
            })
        })
        .collect()
}

pub fn list_takt_tasks(path: &Path, run: &dyn CommandRunner) -> AdapterResult<Vec<TaktTask>> {
    Ok(read_task_entries(path, run)?
        .into_iter()
        .map(|entry| entry.task)
        .collect())
}

fn slugify(value: &str) -> String {
    let value =
        String::from_utf16_lossy(&value.encode_utf16().take(80).collect::<Vec<_>>()).to_lowercase();
    value
        .split(|ch: char| !ch.is_ascii_alphanumeric())
        .filter(|part| !part.is_empty())
        .collect::<Vec<_>>()
        .join("-")
        .chars()
        .take(30)
        .collect::<String>()
        .trim_end_matches('-')
        .into()
}

fn compact_time(ms: f64) -> Option<String> {
    if !ms.is_finite() || ms.abs() > 8_640_000_000_000_000.0 {
        return None;
    }
    let seconds = (ms.trunc() as i64).div_euclid(1000);
    let day = seconds.div_euclid(86400) + 719468;
    let era = day.div_euclid(146097);
    let doe = day.rem_euclid(146097);
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    let date = doy - (153 * mp + 2) / 5 + 1;
    let year = yoe + era * 400 + i64::from(month <= 2);
    let time = seconds.rem_euclid(86400);
    Some(format!(
        "{year:04}{month:02}{date:02}-{:02}{:02}{:02}",
        time / 3600,
        time / 60 % 60,
        time % 60
    ))
}

fn ordered_run_slugs(entry: &TaskEntry, names: impl IntoIterator<Item = String>) -> Vec<String> {
    let name_slug = slugify(&entry.task.name);
    let content_slug = slugify(entry.content.as_deref().unwrap_or_default());
    let content_slug = if content_slug.is_empty() {
        "task"
    } else {
        &content_slug
    };
    let start = entry.task.started_at.and_then(compact_time);
    let suffix = |text: &str| {
        let (first, number) = text
            .split_once('-')
            .map_or((text, None), |(first, number)| (first, Some(number)));
        first.len() == 6
            && first
                .bytes()
                .all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit())
            && number.is_none_or(|number| {
                !number.is_empty() && number.bytes().all(|byte| byte.is_ascii_digit())
            })
    };
    let prefixed = |text: &str, prefix: &str| {
        text.strip_prefix(prefix)
            .and_then(|rest| rest.strip_prefix('-'))
            .is_some_and(suffix)
    };
    let mut matches: Vec<_> = names
        .into_iter()
        .filter(|name| {
            let (Some(date), Some(rest)) = (
                name.get(..15),
                name.get(15..).and_then(|rest| rest.strip_prefix('-')),
            ) else {
                return false;
            };
            date.bytes().enumerate().all(|(index, byte)| {
                if index == 8 {
                    byte == b'-'
                } else {
                    byte.is_ascii_digit()
                }
            }) && start.as_ref().is_none_or(|start| date >= start.as_str())
                && (prefixed(rest, &name_slug)
                    || rest == content_slug
                    || prefixed(rest, content_slug))
        })
        .collect();
    matches.sort();
    matches.dedup();
    if entry.task.started_at.is_none() {
        matches.reverse();
    }
    matches
}

fn task_directory(task: &str) -> Option<(&str, &str)> {
    let (path, rest) = task
        .strip_prefix("Implement using only the files in `")?
        .split_once('`')?;
    (!path.is_empty() && !path.contains(['\r', '\n'])).then_some((path, rest))
}

fn basename(path: &str) -> &str {
    path.trim_end_matches('/')
        .rsplit('/')
        .next()
        .unwrap_or_default()
}

fn matches_task(content: Option<&str>, task: &Value) -> bool {
    let (Some(content), Some(task)) = (content, task.as_str()) else {
        return false;
    };
    if task == content {
        return true;
    }
    let Some((path, rest)) = task_directory(content) else {
        return false;
    };
    if !(rest == "." || rest.starts_with(".\n") || rest.starts_with(".\r\n")) {
        return false;
    }
    let mut lines = task.lines();
    lines.next().is_some_and(|line| line.starts_with("Task: "))
        && lines
            .next()
            .and_then(|line| line.strip_prefix("Task directory: "))
            == Some(basename(path))
        && lines.next() == Some("")
}

fn parse_step(value: &Value) -> AdapterResult<Step> {
    record(value)?;
    Ok(Step {
        workflow: string(&value["workflow"])?.into(),
        step: string(&value["step"])?.into(),
    })
}

fn parse_run_meta(meta: &Value, now: f64) -> AdapterResult<RunProgress> {
    let start = string(&meta["startTime"])?;
    let updated = string(&meta["updatedAt"])?;
    let end = optional_string(&meta["endTime"])?;
    let invalid = AdapterError::Invalid("Invalid TAKT run timestamp");
    let start = iso(start).ok_or(invalid.clone())?;
    let updated = iso(updated).ok_or(invalid.clone())?;
    let end = end
        .as_deref()
        .map(|end| iso(end).ok_or(invalid))
        .transpose()?;
    if !meta["resume_point"].is_null() {
        record(&meta["resume_point"])?;
    }
    let status = string(&meta["status"])?.to_owned();
    let records = if meta["stepExecutions"].is_null() {
        &[]
    } else {
        array(&meta["stepExecutions"])?
    };
    let records = records
        .iter()
        .map(|step| {
            Ok(StepExecution {
                step: parse_step(step)?,
                count: step.get("count").map_or(f64::NAN, js_number),
            })
        })
        .collect::<AdapterResult<_>>()?;
    let stack = &meta["resume_point"]["stack"];
    let stack = if truthy(stack) {
        array(stack)?
            .iter()
            .map(parse_step)
            .collect::<AdapterResult<_>>()?
    } else {
        Vec::new()
    };
    let iteration = ["currentIteration", "iterations"]
        .iter()
        .find_map(|key| meta.get(*key).filter(|value| !value.is_null()))
        .map_or(0.0, js_number);
    Ok(build_run_progress(
        RunMeta {
            status,
            iteration,
            start,
            updated,
            end,
            records,
            stack,
        },
        now,
    ))
}

fn reject_symlink(path: &Path) -> AdapterResult<()> {
    if lstat_optional(path)?.is_some_and(|meta| meta.is_symlink()) {
        return Err(AdapterError::UnsafeTaktPath(path.to_path_buf()));
    }
    Ok(())
}

fn run_slugs(path: &Path) -> AdapterResult<Vec<String>> {
    let mut names = Vec::new();
    for entry in read_directory(path)? {
        if entry.file_type()?.is_dir() {
            names.push(entry.file_name().to_string_lossy().into_owned());
        }
    }
    Ok(names)
}

fn takt_directory(path: &Path) -> PathBuf {
    PathBuf::from(normalize_path(&path.join(".takt").to_string_lossy()))
}

pub fn read_takt_project(
    path: &Path,
    now: f64,
    run: &dyn CommandRunner,
    cache: Option<&TaskListCache>,
) -> AdapterResult<Option<TaktProject>> {
    let directory = takt_directory(path);
    reject_symlink(&directory)?;
    reject_symlink(&directory.join(".gitignore"))?;
    let Some(tasks) = stat_optional(&directory.join("tasks.yaml"))?.filter(Metadata::is_file)
    else {
        return Ok(None);
    };
    let stamp = Stamp::from(tasks);
    let cached = cache.and_then(|cache| {
        recover(cache.0.lock())
            .get(path)
            .filter(|entry| entry.stamp == stamp && now - entry.at < TASK_LIST_MAX_AGE_MS)
            .map(|entry| entry.entries.clone())
    });
    let entries = match cached {
        Some(entries) => entries,
        None => {
            let entries = read_task_entries(path, run)?;
            if let Some(cache) = cache {
                recover(cache.0.lock()).insert(
                    path.into(),
                    CachedList {
                        stamp,
                        at: now,
                        entries: entries.clone(),
                    },
                );
            }
            entries
        }
    };
    let parent = directory.join("runs");
    let mut dirs = HashMap::<PathBuf, Vec<String>>::new();
    let mut tasks = Vec::new();
    for entry in entries {
        let clone = entry
            .task
            .worktree_path
            .as_deref()
            .filter(|path| !path.is_empty())
            .map_or_else(
                || parent.clone(),
                |path| takt_directory(Path::new(path)).join("runs"),
            );
        let mut names = Vec::new();
        let mut visited = HashSet::new();
        for location in [&clone, &parent]
            .into_iter()
            .filter(|location| visited.insert(*location))
        {
            if !dirs.contains_key(location) {
                dirs.insert(location.clone(), run_slugs(location)?);
            }
            names.extend(dirs[location].iter().cloned());
        }
        let slugs = ordered_run_slugs(&entry, names);
        let mut task = entry.task;
        for slug in slugs {
            let mut run_path = clone.join(&slug);
            let mut text = read_optional(&run_path.join("meta.json"))?;
            if text.is_none() && clone != parent {
                run_path = parent.join(&slug);
                text = read_optional(&run_path.join("meta.json"))?;
            }
            let Some(text) = text else { continue };
            let meta = parse_json(&text, "TAKT run metadata")?;
            record(&meta)?;
            if !matches_task(entry.content.as_deref(), &meta["task"]) {
                continue;
            }
            let mut instructions = read_optional(&parent.join(&slug).join("interventions.jsonl"))?;
            if instructions.is_none() && clone != parent {
                instructions = read_optional(&clone.join(&slug).join("interventions.jsonl"))?;
            }
            task.run_slug = Some(slug);
            task.run_path = Some(run_path.to_string_lossy().into_owned());
            task.progress = Some(parse_run_meta(&meta, now)?);
            task.instructions = Some(count_interventions(instructions.as_deref()));
            break;
        }
        task.instructions
            .get_or_insert_with(|| count_interventions(None));
        tasks.push(task);
    }
    Ok(Some(TaktProject {
        project_path: path.to_string_lossy().into_owned(),
        tasks,
        pipeline: None,
    }))
}

fn worktree_git(path: &Path) -> AdapterResult<(Option<String>, Option<String>)> {
    let link = read_optional(&path.join(".git"))?;
    let Some(link) = link
        .as_deref()
        .and_then(|text| {
            text.lines().find_map(|line| {
                line.strip_prefix("gitdir: ")
                    .filter(|line| !line.is_empty())
            })
        })
        .map(trim)
        .filter(|link| !link.is_empty())
    else {
        return Ok((None, None));
    };
    let git_dir = if Path::new(link).is_absolute() {
        PathBuf::from(link)
    } else {
        PathBuf::from(normalize_path(&path.join(link).to_string_lossy()))
    };
    let head = read_optional(&git_dir.join("HEAD"))?;
    let branch = head
        .as_deref()
        .and_then(|head| {
            head.lines().find_map(|line| {
                line.strip_prefix("ref: refs/heads/")
                    .filter(|line| !line.is_empty())
            })
        })
        .map(|line| trim(line).to_owned());
    let checkout = git_dir
        .parent()
        .filter(|dir| dir.file_name().is_some_and(|name| name == "worktrees"))
        .and_then(Path::parent)
        .filter(|dir| dir.file_name().is_some_and(|name| name == ".git"))
        .and_then(Path::parent)
        .map(|dir| dir.to_string_lossy().into_owned());
    Ok((branch, checkout))
}

pub fn read_pipeline_runs(path: &Path, now: f64) -> AdapterResult<Option<TaktProject>> {
    let directory = takt_directory(path);
    let runs = directory.join("runs");
    reject_symlink(&directory)?;
    reject_symlink(&runs)?;
    if stat_optional(&directory.join("tasks.yaml"))?.is_some_and(|meta| meta.is_file()) {
        return Ok(None);
    }
    let slugs = run_slugs(&runs)?;
    let mut tasks = Vec::new();
    let mut git = None;
    for slug in slugs.into_iter().rev() {
        if tasks.len() == PIPELINE_RUNS {
            break;
        }
        let run_path = runs.join(&slug);
        let Some(text) = read_optional(&run_path.join("meta.json"))? else {
            continue;
        };
        let Ok(meta) = parse_json(&text, "TAKT run metadata") else {
            continue;
        };
        let Ok(progress) = parse_run_meta(&meta, now) else {
            continue;
        };
        if git.is_none() {
            git = Some(worktree_git(path)?);
        }
        let name = meta["task"]
            .as_str()
            .and_then(task_directory)
            .map_or_else(|| slug.clone(), |(path, _)| basename(path).to_owned());
        tasks.push(TaktTask {
            name,
            kind: progress.status.clone(),
            branch: git.as_ref().and_then(|git| git.0.clone()),
            worktree_path: Some(path.to_string_lossy().into_owned()),
            pr_url: None,
            started_at: timestamp(&meta["startTime"]),
            completed_at: timestamp(&meta["endTime"]),
            run_slug: Some(slug),
            run_path: Some(run_path.to_string_lossy().into_owned()),
            progress: Some(progress),
            instructions: Some(count_interventions(
                read_optional(&run_path.join("interventions.jsonl"))?.as_deref(),
            )),
        });
    }
    Ok((!tasks.is_empty()).then(|| TaktProject {
        project_path: path.to_string_lossy().into_owned(),
        tasks,
        pipeline: Some(Pipeline {
            checkout_path: git.and_then(|git| git.1),
        }),
    }))
}

pub fn read_step_log(path: &Path) -> AdapterResult<Vec<StepLogEntry>> {
    let directory = path.join("logs");
    reject_symlink(&directory)?;
    let mut steps: Vec<StepLogEntry> = Vec::new();
    for entry in read_directory(&directory)? {
        if !entry.file_type()?.is_file() || !entry.file_name().to_string_lossy().ends_with(".jsonl")
        {
            continue;
        }
        let file = match File::open(entry.path()) {
            Ok(file) => file,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => continue,
            Err(error) => return Err(error.into()),
        };
        for chunk in BufReader::new(file).split(b'\n') {
            for line in String::from_utf8_lossy(&chunk?).split('\r') {
                let Some(step) = parse_step_log_line(line) else {
                    continue;
                };
                if steps.len() == 50 {
                    if step.at < steps[0].at {
                        continue;
                    }
                    steps.remove(0);
                }
                steps.push(step);
                steps.sort_by(|a, b| compare(a.at, b.at));
            }
        }
    }
    Ok(steps)
}

pub(crate) fn tell_run(
    run: &dyn CommandRunner,
    path: &Path,
    slug: &str,
    content: &str,
    timeout_ms: u64,
) -> AdapterResult<()> {
    let result = super::mcp::call_takt_tool(
        run,
        path,
        "takt_tell_run",
        serde_json::json!({"cwd": path, "runSlug": slug, "content": content}),
        timeout_ms,
    )?;
    let messages = super::exec::array(&result["content"])?;
    for item in messages {
        super::exec::record(item)?;
    }
    let text = messages.iter().find_map(|item| {
        (item["type"] == "text")
            .then(|| item["text"].as_str())
            .flatten()
    });
    if result["isError"] == true {
        return Err(AdapterError::TaktMcp(
            text.unwrap_or("takt_tell_run failed").into(),
        ));
    }
    let acknowledgement = text.and_then(|text| serde_json::from_str::<Value>(text).ok());
    if acknowledgement
        .is_some_and(|value| value["runSlug"] == slug && value["instructionId"].is_number())
    {
        Ok(())
    } else {
        Err(AdapterError::TaktMcp(
            "takt_tell_run returned an invalid acknowledgement".into(),
        ))
    }
}

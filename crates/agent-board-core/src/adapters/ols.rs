use super::{
    exec::{AdapterError, AdapterResult, optional_string, parse_json, record, string},
    files::{read_directory, read_optional},
};
use crate::{OlsExecution, OlsGoal};
use std::path::Path;

pub fn list_goals(
    home: &Path,
    mut on_skip: impl FnMut(&str, AdapterError),
) -> AdapterResult<Vec<OlsGoal>> {
    let mut goals = Vec::new();
    for dir in read_directory(&home.join(".ol-soldiers/goals"))? {
        if !dir.file_type()?.is_dir() {
            continue;
        }
        let gid = dir.file_name().to_string_lossy().into_owned();
        match read_goal(&dir.path(), &gid) {
            Ok(Some(goal)) => goals.push(goal),
            Ok(None) => {}
            Err(error) => on_skip(&gid, error),
        }
    }
    Ok(goals)
}

fn read_goal(path: &Path, gid: &str) -> AdapterResult<Option<OlsGoal>> {
    let goal = read_optional(&path.join("goal.json"))?;
    let state = read_optional(&path.join("state.json"))?;
    let Some(goal) = goal else { return Ok(None) };
    let directories = read_directory(&path.join("executions"))?;
    let goal = parse_json(&goal, "ols goal")?;
    record(&goal)?;
    let title = string(&goal["title"])?.into();
    let status = match state {
        Some(state) => {
            let state = parse_json(&state, "ols state")?;
            record(&state)?;
            string(&state["status"])?.into()
        }
        None => "unknown".into(),
    };
    let mut executions = Vec::new();
    for dir in directories {
        if !dir.file_type()?.is_dir() {
            continue;
        }
        let eid = dir.file_name().to_string_lossy().into_owned();
        let conclusion = match read_optional(&dir.path().join("evaluation/evaluation.json"))? {
            Some(text) => {
                let evaluation = parse_json(&text, "ols evaluation")?;
                record(&evaluation)?;
                optional_string(&evaluation["conclusion"])?
            }
            None => None,
        };
        executions.push(OlsExecution { eid, conclusion });
    }
    Ok(Some(OlsGoal {
        gid: gid.into(),
        title,
        status,
        executions,
    }))
}

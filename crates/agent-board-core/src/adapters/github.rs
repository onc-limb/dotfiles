use std::sync::mpsc;

use super::exec::{
    AdapterError, AdapterResult, CommandOptions, CommandRunner, GH_TIMEOUT, array, parse_json,
    record, string,
};
use crate::{
    Checks, PullRequest, PullRequestState,
    js::{compare, timestamp, truthy},
};
use serde_json::{Map, Value};

pub const PR_LIMIT: &str = "200";

pub fn list_pull_requests(
    repo: &str,
    folder: Option<&str>,
    run: &dyn CommandRunner,
) -> AdapterResult<Vec<PullRequest>> {
    let mut options = CommandOptions::timed(GH_TIMEOUT);
    options.env.insert("GH_PROMPT_DISABLED".into(), "1".into());
    if let Some(folder) = folder.filter(|folder| !folder.is_empty()) {
        options.env.insert("GH_CONFIG_DIR".into(), folder.into());
    }
    let (sender, receiver) = mpsc::channel();
    for (index, state, fields) in [
        (
            0,
            "open",
            "headRefName,url,state,isDraft,statusCheckRollup,reviewDecision",
        ),
        (1, "all", "headRefName,url,state,isDraft,closedAt,mergedAt"),
    ] {
        let sender = sender.clone();
        let repo = format!("github.com/{repo}");
        run.start(
            "gh",
            &[
                "pr", "list", "--repo", &repo, "--state", state, "--limit", PR_LIMIT, "--json",
                fields,
            ],
            &options,
            Box::new(move |result| {
                let _ = sender.send((index, result));
            }),
        );
    }
    drop(sender);
    let mut output = [String::new(), String::new()];
    for _ in 0..2 {
        let (index, result) = receiver
            .recv()
            .map_err(|_| AdapterError::Invalid("Command runner stopped unexpectedly"))?;
        output[index] = result?;
    }
    let mut by_url = Map::new();
    for text in output.iter().rev() {
        for value in array(&parse_json(text, "github")?)? {
            record(value)?;
            by_url.insert(string(&value["url"])?.into(), value.clone());
        }
    }
    let mut prs = by_url
        .values()
        .map(parse_pull_request)
        .collect::<AdapterResult<Vec<_>>>()?;
    prs.sort_by(|a, b| {
        (b.state == PullRequestState::Open)
            .cmp(&(a.state == PullRequestState::Open))
            .then_with(|| {
                compare(
                    b.completed_at.unwrap_or_default(),
                    a.completed_at.unwrap_or_default(),
                )
            })
    });
    Ok(prs)
}

fn parse_pull_request(pr: &Value) -> AdapterResult<PullRequest> {
    let state = match string(&pr["state"])?.to_ascii_lowercase().as_str() {
        "open" => PullRequestState::Open,
        "merged" => PullRequestState::Merged,
        "closed" => PullRequestState::Closed,
        _ => return Err(AdapterError::Invalid("Unknown PR state")),
    };
    let checks = if pr["statusCheckRollup"].is_null() {
        &[]
    } else {
        array(&pr["statusCheckRollup"])?
    };
    let statuses = checks
        .iter()
        .map(|check| {
            record(check)?;
            Ok(["conclusion", "state", "status"]
                .iter()
                .find_map(|key| truthy(&check[*key]).then_some(&check[*key]))
                .and_then(Value::as_str))
        })
        .collect::<AdapterResult<Vec<_>>>()?;
    let checks = if statuses.iter().flatten().any(|status| {
        matches!(
            *status,
            "FAILURE" | "ERROR" | "CANCELLED" | "TIMED_OUT" | "ACTION_REQUIRED" | "STARTUP_FAILURE"
        )
    }) {
        Checks::Failure
    } else if statuses.iter().flatten().any(|status| {
        matches!(
            *status,
            "PENDING" | "EXPECTED" | "QUEUED" | "IN_PROGRESS" | "WAITING" | "REQUESTED"
        )
    }) {
        Checks::Pending
    } else if statuses.is_empty() {
        Checks::None
    } else {
        Checks::Success
    };
    let completed_at = timestamp(
        pr.get("mergedAt")
            .filter(|value| !value.is_null())
            .unwrap_or(&pr["closedAt"]),
    );
    Ok(PullRequest {
        branch: string(&pr["headRefName"])?.into(),
        url: string(&pr["url"])?.into(),
        state,
        checks,
        draft: pr["isDraft"] == true,
        changes_requested: pr["reviewDecision"] == "CHANGES_REQUESTED",
        completed_at,
    })
}

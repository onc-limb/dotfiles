use crate::{Checks, Group, Mark, PullRequest, PullRequestState, RunSummary, TaktRun};

pub fn needs_review(pr: Option<&PullRequest>) -> bool {
    pr.is_some_and(|pr| {
        pr.state == PullRequestState::Open && (pr.checks == Checks::Failure || pr.changes_requested)
    })
}

pub fn run_group(run: &TaktRun) -> Group {
    if matches!(run.task.kind.as_str(), "failed" | "exceeded" | "pr_failed")
        || needs_review(run.pr.as_ref())
    {
        Group::Attention
    } else {
        match run.task.kind.as_str() {
            "running" | "pending" => Group::Active,
            "completed" => Group::Recent,
            _ => Group::Idle,
        }
    }
}

pub fn run_summary(run: &TaktRun) -> RunSummary {
    let mainline = run
        .task
        .progress
        .as_ref()
        .map_or(&[][..], |progress| progress.mainline.as_slice());
    let current = mainline
        .iter()
        .position(|entry| entry.mark == Mark::Current);
    RunSummary {
        name: run.task.name.clone(),
        kind: run.task.kind.clone(),
        step: current.map(|index| mainline[index].execution.step.step.clone()),
        position: current.map_or(0, |index| index + 1),
        total: mainline.len(),
    }
}

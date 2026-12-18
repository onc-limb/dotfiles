use crate::{
    AgentState, Group, GroupedRow, RowSummary, TaskRow,
    js::compare,
    run_state::{needs_review, run_group, run_summary},
};
use std::cmp::Ordering;

pub const DAY: f64 = 86_400_000.0;
pub const GROUPS: [Group; 4] = [Group::Attention, Group::Active, Group::Recent, Group::Idle];

pub fn latest_time(values: impl IntoIterator<Item = Option<f64>>) -> Option<f64> {
    values.into_iter().flatten().reduce(f64::max)
}

pub fn classify_row(row: &TaskRow, now: f64) -> Group {
    let states = || {
        row.agents
            .iter()
            .chain(row.children.iter().map(|child| &child.agent))
            .map(|agent| agent.state)
    };
    let runs = || row.takt_runs.iter().map(run_group);
    let status = row
        .workspace_status
        .as_ref()
        .map(|status| status.state.as_str());
    if states().any(|state| matches!(state, AgentState::Waiting | AgentState::Permission))
        || status == Some("permission")
        || runs().any(|group| group == Group::Attention)
        || needs_review(row.pr.as_ref())
    {
        Group::Attention
    } else if states().any(|state| state == AgentState::Working)
        || status == Some("working")
        || runs().any(|group| group == Group::Active)
    {
        Group::Active
    } else if row
        .completed_at
        .is_some_and(|completed| (0.0..=DAY).contains(&(now - completed)))
    {
        Group::Recent
    } else {
        Group::Idle
    }
}

pub fn row_summary(row: &TaskRow) -> RowSummary {
    let agent = row
        .agents
        .iter()
        .min_by(|a, b| {
            a.state.cmp(&b.state).then_with(|| {
                compare(
                    b.updated_at.unwrap_or_default(),
                    a.updated_at.unwrap_or_default(),
                )
            })
        })
        .cloned();
    let run = row
        .takt_runs
        .iter()
        .min_by(|a, b| {
            run_group(a).cmp(&run_group(b)).then_with(|| {
                compare(
                    latest_time([b.task.started_at, b.task.completed_at]).unwrap_or_default(),
                    latest_time([a.task.started_at, a.task.completed_at]).unwrap_or_default(),
                )
            })
        })
        .map(run_summary);
    RowSummary {
        agent,
        run_count: row.takt_runs.len(),
        goal_count: row.goals.len(),
        run,
    }
}

pub fn newest_row_first(a: &GroupedRow, b: &GroupedRow) -> Ordering {
    compare(
        b.row.last_activity_at.unwrap_or_default(),
        a.row.last_activity_at.unwrap_or_default(),
    )
}

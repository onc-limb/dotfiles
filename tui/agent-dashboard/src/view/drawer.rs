use super::{border, mark, overlay};
use crate::{
    app::App,
    drawer::{Group, Row},
    layout::sanitize,
    state::State,
};
use ratatui::{
    Frame,
    layout::Rect,
    style::{Modifier, Style},
    text::{Line, Span},
    widgets::Paragraph,
};

pub fn draw(frame: &mut Frame, body: Rect, app: &App, selected: usize, now: u64) {
    let width = (body.width / 2).max(40).min(body.width);
    let area = Rect::new(body.right() - width, body.y, width, body.height);
    let p = app.snapshot.palette;
    let inner = overlay(frame, area, border(p.accent).title(" タスク "));
    let mut lines = Vec::new();
    let mut index = 0;
    let mut selected_line = 0;
    if app.rows.len() == 0 {
        lines.push(Line::from(Span::styled(
            "表示するタスクなし",
            Style::default().fg(p.muted),
        )));
    } else {
        for group in Group::ALL {
            let rows = &app.rows.groups[group as usize];
            let state = match group {
                Group::Attention => State::Permission,
                Group::Active => State::Working,
                Group::Recent => State::Done,
                Group::Stopped => State::Unknown,
            };
            lines.push(Line::from(vec![
                mark(state, p, now),
                Span::styled(
                    format!(" {} · {}", group.label(), rows.len()),
                    Style::default().add_modifier(Modifier::BOLD),
                ),
            ]));
            for row in rows {
                let active = index == selected;
                let style = if active {
                    selected_line = lines.len();
                    Style::default().fg(p.fg).bg(p.selection)
                } else {
                    Style::default().fg(p.fg)
                };
                let indicator = if active { "› " } else { "  " };
                let (icon, description) = match row {
                    Row::Agent(id, state) => {
                        let name = app
                            .agent(id)
                            .map_or_else(|| id.clone(), |agent| app.name(agent));
                        (mark(*state, p, now), sanitize(&name))
                    }
                    Row::Takt(job) => (
                        Span::styled("▌", Style::default().fg(p.tab_accent)),
                        sanitize(&format!(
                            "{} / {} · {}  {}",
                            job.project,
                            job.name,
                            job.kind.label(),
                            job.detail
                        )),
                    ),
                };
                lines.push(
                    Line::from(vec![
                        Span::raw(indicator),
                        icon,
                        Span::raw(format!(" {description}")),
                    ])
                    .style(style),
                );
                index += 1;
            }
        }
    }
    let start = selected_line
        .saturating_add(1)
        .saturating_sub(usize::from(inner.height));
    frame.render_widget(
        Paragraph::new(lines.into_iter().skip(start).collect::<Vec<_>>()),
        inner,
    );
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{
        agent::Agent,
        test_support::Temp,
        worker::{Snapshot, Update},
    };
    use ratatui::{Terminal, backend::TestBackend};
    #[test]
    fn overlays_drawer_with_group_counts_and_empty_message() {
        let home = Temp::new();
        let mut app = App::new(home.path());
        let mut terminal = Terminal::new(TestBackend::new(100, 12)).unwrap();
        terminal
            .draw(|f| {
                draw(f, f.area(), &app, 0, 0);
            })
            .unwrap();
        assert!(super::super::screen(terminal.backend().buffer()).contains("表示するタスクなし"));
        app.update(
            Update::Snapshot(Snapshot {
                scope: "example".into(),
                agents: vec![Agent {
                    id: "1".into(),
                    task: "login-fix".into(),
                    state: State::Permission,
                    ..Agent::default()
                }],
                ..Snapshot::default()
            }),
            0,
        );
        terminal
            .draw(|f| {
                draw(f, f.area(), &app, 0, 0);
            })
            .unwrap();
        assert_eq!(terminal.backend().buffer()[(50, 0)].symbol(), "╭");
        let screen = super::super::screen(terminal.backend().buffer());
        for line in [
            "要対応 · 1",
            "進行中 · 0",
            "最近終わった · 0",
            "止まっている · 0",
            "login-fix",
        ] {
            assert!(screen.contains(line));
        }
    }
}

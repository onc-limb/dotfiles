use super::badge;
use crate::{
    agent::Profile,
    app::App,
    drawer::Group,
    layout::{clip, sanitize, width},
    time,
};
use ratatui::{
    Frame,
    layout::Rect,
    style::Style,
    text::{Line, Span},
    widgets::Paragraph,
};

pub fn status(app: &App) -> Option<String> {
    match (&app.snapshot.warning, &app.notice) {
        (Some(warning), Some(notice)) => Some(format!("{warning} · {notice}")),
        (Some(warning), None) | (None, Some(warning)) => Some(warning.clone()),
        (None, None) => None,
    }
}

pub fn draw(frame: &mut Frame, area: Rect, app: &App, status: Option<&str>) {
    let p = app.snapshot.palette;
    let mut spans = Vec::new();
    for profile in Profile::OPTIONS {
        let (fg, bg) = if app.profile == profile {
            (p.accent_fg, p.accent)
        } else {
            (p.fg, p.surface)
        };
        spans.extend(badge(profile.label(), fg, bg));
        spans.push(Span::raw(" "));
    }
    let left = Line::from(spans);
    let used = left.width().min(usize::from(area.width));
    frame.render_widget(
        Paragraph::new(left),
        Rect::new(area.x, area.y, used as u16, 1),
    );

    let mut right = Vec::new();
    if let Some(updated) = app.snapshot.updated {
        right.push(Span::styled(
            format!("{} ", time::clock(updated, app.details.zone)),
            Style::default().fg(p.muted),
        ));
    }
    right.extend(badge("b", p.fg, p.surface));
    let attention = app.rows.groups[Group::Attention as usize].len();
    if attention > 0 {
        right.extend(badge(attention.to_string(), p.accent_fg, p.warn));
    }
    let mut right = Line::from(right).right_aligned();
    let available = usize::from(area.width) - used;
    if let Some(warning) = status {
        let warning = sanitize(warning);
        if area.height > 1 {
            let text = clip(&format!("⚠ {warning}"), usize::from(area.width));
            frame.render_widget(
                Paragraph::new(text).style(Style::default().fg(p.warn)),
                Rect::new(area.x, area.y + 1, area.width, 1),
            );
        } else {
            let space = available.saturating_sub(right.width());
            if space > 0 {
                let text = clip(&format!("⚠ {warning}"), space.saturating_sub(1).max(1));
                if width(&text) > 0 {
                    right.spans.insert(
                        0,
                        Span::styled(format!("{text} "), Style::default().fg(p.warn)),
                    );
                }
            }
        }
    }
    frame.render_widget(
        Paragraph::new(right),
        Rect::new(area.x + used as u16, area.y, available as u16, 1),
    );
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{
        agent::Agent,
        state::State,
        test_support::Temp,
        worker::{Snapshot, Update},
    };
    use ratatui::{Terminal, backend::TestBackend};
    #[test]
    fn renders_status_time_filter_and_attention_without_scope() {
        let home = Temp::new();
        let mut app = App::new(home.path());
        let mut terminal = Terminal::new(TestBackend::new(100, 4)).unwrap();
        app.update(
            Update::Snapshot(Snapshot {
                scope: "wezterm:example-scope".into(),
                updated: Some(3661),
                agents: vec![Agent {
                    id: "1".into(),
                    state: State::Waiting,
                    ..Agent::default()
                }],
                warning: Some("WezTerm: タイムアウト".into()),
                ..Snapshot::default()
            }),
            4,
        );
        terminal
            .draw(|frame| {
                draw(
                    frame,
                    Rect::new(0, 0, 100, 1),
                    &app,
                    status(&app).as_deref(),
                )
            })
            .unwrap();
        let screen = super::super::screen(terminal.backend().buffer());
        for part in [
            "全部",
            "work",
            "private",
            "WezTerm: タイムアウト",
            "01:01:01",
            "b",
            "1",
        ] {
            assert!(screen.contains(part), "{screen}");
        }
        assert!(!screen.contains("example-scope"));
        app.update(Update::Snapshot(Snapshot::default()), 5);
        terminal
            .draw(|frame| {
                draw(
                    frame,
                    Rect::new(0, 0, 100, 1),
                    &app,
                    status(&app).as_deref(),
                )
            })
            .unwrap();
        let screen = super::super::screen(terminal.backend().buffer());
        assert!(!screen.contains("タイムアウト") && !screen.contains("1"));
    }
}

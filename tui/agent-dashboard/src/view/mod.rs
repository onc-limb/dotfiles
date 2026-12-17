mod drawer;
mod footer;
mod header;
mod tile;

use crate::{
    app::{App, Geometry},
    layout,
    palette::Palette,
    state::State,
};
use ratatui::{
    Frame,
    layout::Rect,
    style::{Color, Style},
    text::Span,
    widgets::{Block, BorderType, Borders, Clear, Paragraph},
};

pub fn draw(frame: &mut Frame, app: &mut App, now: u64) -> Geometry {
    let area = frame.area();
    let mut geo = Geometry::default();
    if area.height < 3 || area.width == 0 {
        return geo;
    }
    let status = header::status(app);
    let header_height = if status.is_some() && area.width < 65 && area.height > 4 {
        2
    } else {
        1
    };
    let header_area = Rect::new(area.x, area.y, area.width, header_height);
    let footer_area = Rect::new(area.x, area.bottom() - 1, area.width, 1);
    let body = Rect::new(
        area.x,
        area.y + header_height,
        area.width,
        area.height - header_height - 1,
    );
    header::draw(frame, header_area, app, status.as_deref());
    let strip = layout::strip(body, app.tiles.len(), app.selected_index(), app.left);
    if app.full {
        if let Some(id) = app.selected.as_deref() {
            let number = app.tiles[app.selected_index()].0;
            geo.tiles
                .push(tile::draw(frame, body, app, id, number, now));
        }
    } else {
        app.left = strip.left;
        for &(index, rect) in &strip.boxes {
            let (number, id) = &app.tiles[index];
            geo.tiles
                .push(tile::draw(frame, rect, app, id, *number, now));
        }
    }
    if app.tiles.is_empty() {
        frame.render_widget(
            Paragraph::new("表示するエージェントなし")
                .style(Style::default().fg(app.snapshot.palette.muted)),
            body,
        );
    }
    footer::draw(frame, footer_area, app, (strip.left, strip.right));
    if let Some(selected) = &app.drawer {
        drawer::draw(frame, body, app, selected.index, now);
    }
    if app.help {
        footer::help(frame, body, app.snapshot.palette);
    }
    geo
}

pub fn border(color: Color) -> Block<'static> {
    Block::default()
        .borders(Borders::ALL)
        .border_type(BorderType::Rounded)
        .border_style(Style::default().fg(color))
}

pub fn badge(text: impl Into<String>, fg: Color, bg: Color) -> Vec<Span<'static>> {
    vec![
        Span::styled("", Style::default().fg(bg)),
        Span::styled(text.into(), Style::default().fg(fg).bg(bg)),
        Span::styled("", Style::default().fg(bg)),
    ]
}

pub fn mark(state: State, palette: Palette, now: u64) -> Span<'static> {
    let (shape, color) = match state {
        State::Working => (if now.is_multiple_of(2) { "●" } else { "◉" }, palette.ink7),
        State::Permission => ("▲", palette.warn),
        State::Waiting => ("💬\u{fe0e}", palette.warn),
        State::Done => ("✓", palette.ok),
        State::Unknown => ("─", palette.muted),
    };
    Span::styled(shape, Style::default().fg(color))
}

pub fn overlay(frame: &mut Frame, area: Rect, block: Block<'static>) -> Rect {
    let inner = block.inner(area);
    frame.render_widget(Clear, area);
    frame.render_widget(block, area);
    inner
}

#[cfg(test)]
pub fn screen(buffer: &ratatui::buffer::Buffer) -> String {
    (0..buffer.area.height)
        .map(|y| {
            let mut line = String::new();
            let mut x = 0;
            while x < buffer.area.width {
                let symbol = buffer[(x, y)].symbol();
                line.push_str(symbol);
                x += layout::width(symbol).max(1) as u16;
            }
            line.trim_end().to_owned()
        })
        .collect::<Vec<_>>()
        .join("\n")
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
    fn draws_hidden_counts_drawer_overlay_and_narrow_warning() {
        let home = Temp::new();
        let mut app = App::new(home.path());
        let agents = (1..=5)
            .map(|id| Agent {
                id: id.to_string(),
                ..Agent::default()
            })
            .collect();
        app.update(
            Update::Snapshot(Snapshot {
                agents,
                scope: "example".into(),
                warning: Some("WezTerm: タイムアウト".into()),
                ..Snapshot::default()
            }),
            20,
        );
        app.selected = Some("3".into());
        let mut terminal = Terminal::new(TestBackend::new(100, 12)).unwrap();
        let mut geometry = Geometry::default();
        terminal
            .draw(|frame| geometry = draw(frame, &mut app, 20))
            .unwrap();
        let before: Vec<_> = geometry.tiles.iter().map(|tile| tile.area).collect();
        assert_eq!(
            before.iter().map(|rect| rect.width).collect::<Vec<_>>(),
            [50, 50]
        );
        let output = screen(terminal.backend().buffer());
        assert!(output.contains("◀ 1") && output.contains("2 ▶"));
        app.drawer = Some(crate::drawer::Selection::at(&app.rows, 0));
        terminal
            .draw(|frame| geometry = draw(frame, &mut app, 20))
            .unwrap();
        assert_eq!(
            geometry
                .tiles
                .iter()
                .map(|tile| tile.area)
                .collect::<Vec<_>>(),
            before
        );
        assert_eq!(terminal.backend().buffer()[(50, 1)].symbol(), "╭");

        app.drawer = None;
        let mut terminal = Terminal::new(TestBackend::new(35, 10)).unwrap();
        terminal
            .draw(|frame| geometry = draw(frame, &mut app, 20))
            .unwrap();
        assert_eq!(geometry.tiles.len(), 1);
        assert_eq!(geometry.tiles[0].id, "3");
        assert!(screen(terminal.backend().buffer()).contains("WezTerm: タイムアウト"));
    }
    fn console(terminal: &mut Terminal<TestBackend>, app: &mut App) -> (Geometry, String) {
        let mut geometry = Geometry::default();
        terminal
            .draw(|frame| geometry = draw(frame, app, 20))
            .unwrap();
        (geometry, screen(terminal.backend().buffer()))
    }

    #[test]
    fn follows_the_tail_and_preserves_the_visible_line_when_history_evicts_messages() {
        use crate::{keys::Action, transcript_reader::TranscriptCache};
        use std::{fs::OpenOptions, io::Write, time::Instant};
        let home = Temp::new();
        let path = home.write("history.jsonl", "");
        let mut file = OpenOptions::new().append(true).open(&path).unwrap();
        let mut append = |index| {
            let message = serde_json::json!({
                "type": "user", "message": {"content": format!("message {index:03} first\nmessage {index:03} second")}
            });
            writeln!(file, "{message}").unwrap();
        };
        let mut cache = TranscriptCache::default();
        let mut send_snapshot = |app: &mut App| {
            let conversation = cache.refresh(&path).unwrap().clone();
            let count = conversation.messages.len();
            app.update(
                Update::Snapshot(Snapshot {
                    scope: "example".into(),
                    agents: vec![Agent {
                        id: "1".into(),
                        transcript: Some(path.clone()),
                        ..Agent::default()
                    }],
                    chats: [("1".into(), conversation)].into(),
                    ..Snapshot::default()
                }),
                20,
            );
            count
        };
        let mut app = App::new(home.path());
        let mut terminal = Terminal::new(TestBackend::new(56, 13)).unwrap();
        for index in 1..=99 {
            append(index);
        }
        assert_eq!(send_snapshot(&mut app), 99);
        assert!(
            console(&mut terminal, &mut app)
                .1
                .contains("message 099 second")
        );
        append(100);
        assert_eq!(send_snapshot(&mut app), 100);
        let (geometry, output) = console(&mut terminal, &mut app);
        assert!(output.contains("message 100 second"));
        assert!(!output.contains("↓ 新しい発言"));

        let at = Instant::now();
        app.action(Action::Top, &geometry, at, 20);
        app.action(Action::Page(1), &geometry, at, 20);
        let (_, before) = console(&mut terminal, &mut app);
        let first_line = before.lines().nth(4).unwrap();
        assert!(first_line.contains("message 003 second"), "{before}");
        append(101);
        assert_eq!(send_snapshot(&mut app), 100);
        let (geometry, after) = console(&mut terminal, &mut app);
        assert_eq!(after.lines().nth(4), Some(first_line));
        assert!(after.contains("↓ 新しい発言"));
        assert!(!after.contains("message 101 second"));

        app.action(Action::Bottom, &geometry, at, 20);
        let (geometry, output) = console(&mut terminal, &mut app);
        assert!(output.contains("message 101 second"));
        assert!(!output.contains("↓ 新しい発言"));

        app.action(Action::Top, &geometry, at, 20);
        let (_, output) = console(&mut terminal, &mut app);
        assert!(output.lines().nth(4).unwrap().contains("message 002 first"));
        append(102);
        send_snapshot(&mut app);
        let (_, output) = console(&mut terminal, &mut app);
        assert!(output.lines().nth(4).unwrap().contains("message 003 first"));

        let replacement = home.write("replacement.jsonl", "");
        let mut file = OpenOptions::new().append(true).open(&replacement).unwrap();
        for index in 1..=20 {
            let message = serde_json::json!({
                "type": "user", "message": {"content": format!("replacement {index:03}")}
            });
            writeln!(file, "{message}").unwrap();
        }
        let conversation = TranscriptCache::default()
            .refresh(&replacement)
            .unwrap()
            .clone();
        app.update(
            Update::Snapshot(Snapshot {
                scope: "example".into(),
                agents: vec![Agent {
                    id: "1".into(),
                    transcript: Some(replacement),
                    ..Agent::default()
                }],
                chats: [("1".into(), conversation)].into(),
                ..Snapshot::default()
            }),
            20,
        );
        let (_, output) = console(&mut terminal, &mut app);
        assert!(output.lines().nth(4).unwrap().contains("replacement 001"));
    }

    #[test]
    fn profile_key_updates_tiles_drawer_and_header_together() {
        use crate::{agent::Profile, app::Effect, keys::Action};
        use std::time::Instant;
        let home = Temp::new();
        let mut app = App::new(home.path());
        app.update(
            Update::Snapshot(Snapshot {
                scope: "example".into(),
                agents: vec![
                    Agent {
                        id: "w".into(),
                        task: "work-session".into(),
                        profile: Profile::Work,
                        ..Agent::default()
                    },
                    Agent {
                        id: "p".into(),
                        task: "personal-session".into(),
                        profile: Profile::Private,
                        ..Agent::default()
                    },
                ],
                ..Snapshot::default()
            }),
            20,
        );
        let at = Instant::now();
        let mut terminal = Terminal::new(TestBackend::new(100, 13)).unwrap();
        let (mut geometry, _) = console(&mut terminal, &mut app);
        for (profile, visible, hidden, badge_text) in [
            (Profile::Work, "work-session", "personal-session", "w"),
            (Profile::Private, "personal-session", "work-session", "p"),
        ] {
            assert!(matches!(app.action(Action::Profile, &geometry, at, 20),
                Some(Effect::SaveMemory(view, _)) if view.ends_with(profile.label())));
            let (next, output) = console(&mut terminal, &mut app);
            assert!(output.contains(visible) && !output.contains(hidden));
            assert_eq!(next.tiles.len(), 1);
            assert_eq!(
                terminal.backend().buffer().content[..100]
                    .iter()
                    .find(|cell| cell.symbol() == badge_text)
                    .unwrap()
                    .bg,
                app.snapshot.palette.accent,
            );
            app.action(Action::Drawer, &next, at, 20);
            let (_, output) = console(&mut terminal, &mut app);
            assert!(
                output
                    .lines()
                    .any(|line| line.contains(&format!("─ {visible}")))
            );
            assert!(!output.contains(hidden));
            app.action(Action::Drawer, &next, at, 20);
            geometry = next;
        }
        app.action(Action::Profile, &geometry, at, 20);
        assert_eq!(app.profile, Profile::All);
        assert_eq!(app.rows.len(), 2);
        assert_eq!(console(&mut terminal, &mut app).0.tiles.len(), 2);
    }
}

use super::{border, mark};
use crate::{
    app::{App, TileGeometry},
    chat,
    layout::{clip, sanitize, width},
    state::State,
};
use ratatui::{
    Frame,
    layout::{Alignment, Rect},
    style::{Modifier, Style},
    text::{Line, Span},
    widgets::Paragraph,
};

pub fn draw(
    frame: &mut Frame,
    area: Rect,
    app: &App,
    id: &str,
    number: u8,
    now: u64,
) -> TileGeometry {
    let mut tile = TileGeometry {
        id: id.to_owned(),
        area,
        rows: Vec::new(),
        height: 0,
    };
    let p = app.snapshot.palette;
    let Some(agent) = app.agent(id) else {
        return tile;
    };
    let block = border(if app.selected.as_deref() == Some(id) {
        p.accent
    } else {
        p.muted
    });
    let inner = block.inner(area);
    frame.render_widget(block, area);
    if inner.is_empty() {
        return tile;
    }
    let chat = app.snapshot.chats.get(id);
    let codex_without_chat = agent.tool.eq_ignore_ascii_case("codex")
        && chat.is_none_or(|chat| chat.messages.is_empty());
    let state = mark(agent.state, p, now);
    let heading = Style::default().fg(p.fg).add_modifier(Modifier::BOLD);
    let prefix = format!(" {number} ");
    let tool = sanitize(&agent.tool);
    let name_width =
        usize::from(inner.width).saturating_sub(state.width() + width(&prefix) + 2 + width(&tool));
    let name = clip(&sanitize(&app.name(agent)), name_width);
    let mut headers = vec![Line::from(vec![
        state,
        Span::styled(prefix, heading),
        Span::styled(name, heading),
        Span::styled(format!("  {tool}"), heading),
    ])];
    if codex_without_chat {
        headers.push(Line::from(Span::styled(
            sanitize(&agent.task),
            Style::default().fg(p.muted),
        )));
    } else {
        let meta = app.details.metadata.get(id);
        let branch = if agent.branch.is_empty() {
            meta.and_then(|meta| meta.branch.as_deref())
                .unwrap_or_default()
        } else {
            &agent.branch
        };
        let mut git = Vec::new();
        if !branch.is_empty() {
            git.push(sanitize(branch));
        }
        if let Some(pr) = meta.and_then(|meta| meta.pr) {
            git.push(format!("PR {}", pr.label()));
        }
        if let Some(dirty) = meta.and_then(|meta| meta.dirty) {
            git.push(if dirty > 0 {
                format!("±{dirty}")
            } else {
                "変更なし".into()
            });
        }
        headers.push(Line::from(Span::styled(
            git.join(" · "),
            Style::default().fg(p.muted),
        )));
    }

    let children = app.children(id);
    if children.len() >= 3 {
        let count = |state| children.iter().filter(|child| child.state == state).count();
        let mut summary = format!("▸ 子 {} 件", children.len());
        for (state, label) in [
            (State::Working, "作業中"),
            (State::Permission, "許可待ち"),
            (State::Waiting, "返事待ち"),
        ] {
            let total = count(state);
            if total > 0 {
                summary.push_str(&format!(" · {label} {total}"));
            }
        }
        headers.push(Line::from(Span::styled(
            summary,
            Style::default().fg(p.muted),
        )));
    } else {
        for child in children {
            headers.push(Line::from(vec![
                Span::raw("  "),
                mark(child.state, p, now),
                Span::styled(
                    format!(" {}", sanitize(&app.name(child))),
                    Style::default().fg(p.muted),
                ),
            ]));
        }
    }
    let top = headers.len().min(usize::from(inner.height)) as u16;
    frame.render_widget(
        Paragraph::new(headers),
        Rect::new(inner.x, inner.y, inner.width, top),
    );
    let lines = chat::lines(agent, chat, p, usize::from(inner.width), now);
    let scroll = app.scroll.get(id);
    let new_messages = scroll.is_some_and(|scroll| scroll.new_messages);
    let height = inner.height.saturating_sub(top);
    let available = height.saturating_sub(u16::from(new_messages));
    tile.rows = lines.iter().map(|line| line.anchor).collect();
    tile.height = usize::from(available);
    let offset = scroll.map_or_else(
        || tile.rows.len().saturating_sub(tile.height),
        |scroll| scroll.visible_top(&tile.rows, tile.height),
    );
    let mut lines: Vec<_> = lines
        .into_iter()
        .skip(offset)
        .take(tile.height)
        .map(|line| line.content)
        .collect();
    for line in &mut lines {
        if line.alignment.is_none() {
            line.alignment = Some(Alignment::Left);
        }
    }
    frame.render_widget(
        Paragraph::new(lines),
        Rect::new(inner.x, inner.y + top, inner.width, available),
    );
    if new_messages && height > 0 {
        frame.render_widget(
            Paragraph::new("↓ 新しい発言").style(Style::default().fg(p.accent)),
            Rect::new(inner.x, inner.bottom() - 1, inner.width, 1),
        );
    }
    tile
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{
        agent::Agent,
        gh::Pr,
        test_support::Temp,
        transcript::{Message, Role, Step},
        transcript_reader::Conversation,
        worker::{Meta, Snapshot, Update},
    };
    use ratatui::{Terminal, backend::TestBackend};
    use std::collections::HashMap;

    #[test]
    fn draws_conversation_git_header_state_and_collapsed_children() {
        let home = Temp::new();
        let mut app = App::new(home.path());
        let mut agents = vec![Agent {
            id: "parent".into(),
            tool: "claude".into(),
            state: State::Working,
            activity_at: 8,
            ..Agent::default()
        }];
        for (i, state) in [
            State::Working,
            State::Working,
            State::Permission,
            State::Done,
        ]
        .into_iter()
        .enumerate()
        {
            agents.push(Agent {
                id: i.to_string(),
                parent: Some("parent".into()),
                state,
                ..Agent::default()
            });
        }
        let chat = Conversation {
            first: Some("ログインを直して".into()),
            pending: true,
            messages: vec![
                Message {
                    role: Role::User,
                    text: "ログインを直して".into(),
                    steps: Vec::new(),
                    at: Some(1),
                    serial: 1,
                },
                Message {
                    role: Role::Assistant,
                    text: String::new(),
                    steps: vec![Step {
                        name: "Bash".into(),
                        detail: Some("npm test".into()),
                        result: Some("1 passed".into()),
                        done: true,
                        failed: false,
                    }],
                    at: Some(2),
                    serial: 2,
                },
                Message {
                    role: Role::Assistant,
                    text: "**直しました** `npm test` を流した".into(),
                    steps: Vec::new(),
                    at: Some(3),
                    serial: 3,
                },
                Message {
                    role: Role::User,
                    text: "続けて確認して".into(),
                    steps: Vec::new(),
                    at: Some(8),
                    serial: 4,
                },
            ],
        };
        app.update(
            Update::Snapshot(Snapshot {
                agents,
                chats: HashMap::from([("parent".into(), chat)]),
                scope: "wezterm:example".into(),
                ..Snapshot::default()
            }),
            20,
        );
        app.details.metadata.insert(
            "parent".into(),
            Meta {
                branch: Some("login-fix".into()),
                pr: Some(Pr::Open),
                dirty: Some(2),
            },
        );
        let mut terminal = Terminal::new(TestBackend::new(48, 15)).unwrap();
        terminal
            .draw(|frame| {
                draw(frame, frame.area(), &app, "parent", 1, 20);
            })
            .unwrap();
        let buffer = terminal.backend().buffer();
        let canvas = super::super::screen(buffer);
        for text in [
            "╭",
            "● 1 ログインを直して  claude",
            "login-fix · PR OPEN · ±2",
            "▸ 子 4 件 · 作業中 2 · 許可待ち 1",
            "⏺ Bash(npm test)",
            "⎿ 1 passed",
            "直しました npm test を流した",
            "考え中…(12s)",
        ] {
            assert!(canvas.contains(text), "{canvas}");
        }
        assert_eq!(buffer[(0, 0)].fg, app.snapshot.palette.accent);
        assert!(
            buffer
                .content
                .iter()
                .any(|cell| cell.symbol() == "直" && cell.modifier.contains(Modifier::BOLD))
        );
        assert!(
            buffer
                .content
                .iter()
                .any(|cell| cell.symbol() == "ロ" && cell.bg == app.snapshot.palette.deco7)
        );
        println!("{canvas}");
    }

    #[test]
    fn draws_codex_state_and_task_without_unreadable_conversation() {
        let home = Temp::new();
        let mut app = App::new(home.path());
        app.snapshot.agents.push(Agent {
            id: "1".into(),
            tool: "codex".into(),
            state: State::Working,
            task: "login-fix".into(),
            ..Agent::default()
        });
        let mut terminal = Terminal::new(TestBackend::new(35, 8)).unwrap();
        terminal
            .draw(|frame| {
                draw(frame, frame.area(), &app, "1", 1, 20);
            })
            .unwrap();
        let canvas = super::super::screen(terminal.backend().buffer());
        assert!(canvas.contains("● 1 login-fix  codex") && canvas.contains("│login-fix"));
        assert!(!canvas.contains("考え中"));
    }
    #[test]
    fn keeps_the_tool_visible_with_a_twenty_character_wide_name() {
        let home = Temp::new();
        let mut app = App::new(home.path());
        app.snapshot.agents.push(Agent {
            id: "1".into(),
            tool: "claude".into(),
            task: "界".repeat(20),
            ..Agent::default()
        });
        let mut terminal = Terminal::new(TestBackend::new(40, 8)).unwrap();
        terminal
            .draw(|frame| {
                draw(frame, frame.area(), &app, "1", 1, 20);
            })
            .unwrap();
        let screen = super::super::screen(terminal.backend().buffer());
        let heading = screen.lines().nth(1).unwrap();
        assert!(
            heading.contains(&format!("{}  claude", "界".repeat(13))),
            "{heading}"
        );
        assert!(heading.ends_with("│"));
    }

    #[test]
    fn pending_tools_stay_blue_while_the_agent_waits() {
        let home = Temp::new();
        let mut app = App::new(home.path());
        app.snapshot.chats.insert(
            "1".into(),
            Conversation {
                pending: true,
                messages: vec![Message {
                    role: Role::Assistant,
                    serial: 1,
                    text: String::new(),
                    at: None,
                    steps: vec![Step {
                        name: "Bash".into(),
                        detail: None,
                        result: None,
                        done: false,
                        failed: false,
                    }],
                }],
                ..Conversation::default()
            },
        );
        for state in [State::Waiting, State::Permission, State::Working] {
            app.snapshot.agents = vec![Agent {
                id: "1".into(),
                state,
                ..Agent::default()
            }];
            let mut terminal = Terminal::new(TestBackend::new(40, 8)).unwrap();
            terminal
                .draw(|frame| {
                    draw(frame, frame.area(), &app, "1", 1, 20);
                })
                .unwrap();
            let buffer = terminal.backend().buffer();
            assert!(
                buffer
                    .content
                    .iter()
                    .any(|cell| cell.symbol() == "⏺" && cell.fg == app.snapshot.palette.ink7)
            );
            assert_eq!(
                super::super::screen(buffer).contains("考え中…"),
                state == State::Working
            );
        }
    }
}

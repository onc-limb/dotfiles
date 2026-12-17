use crate::{
    agent::Agent, layout::sanitize, markdown, palette::Palette, state::State, transcript::Role,
    transcript_reader::Conversation,
};
use ratatui::{
    style::Style,
    text::{Line, Span},
};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Anchor {
    pub serial: u64,
    pub line: usize,
}

pub struct ChatLine {
    pub anchor: Option<Anchor>,
    pub content: Line<'static>,
}

const MAX_WORK_LINES: usize = 12;

pub fn lines(
    agent: &Agent,
    chat: Option<&Conversation>,
    p: Palette,
    width: usize,
    now: u64,
) -> Vec<ChatLine> {
    let mut lines = Vec::new();
    let working = agent.state == State::Working;
    let pending = chat.is_none_or(|chat| chat.messages.is_empty() || chat.pending);
    if let Some(chat) = chat {
        let mut work = Vec::new();
        let last_user = chat
            .messages
            .iter()
            .rposition(|message| message.role == Role::User);
        for (index, message) in chat.messages.iter().enumerate() {
            let user = message.role == Role::User;
            let next = chat.messages.get(index + 1);
            let answer = !user
                && message.steps.is_empty()
                && !message.text.trim().is_empty()
                && next.map_or(!chat.pending, |next| next.role == Role::User);
            if user || answer {
                flush_work(&mut lines, &mut work, p);
                lines.extend(
                    bubble(&message.text, user, p, width)
                        .into_iter()
                        .enumerate()
                        .map(|(line, content)| ChatLine {
                            anchor: Some(Anchor {
                                serial: message.serial,
                                line,
                            }),
                            content,
                        }),
                );
                continue;
            }
            let mut next_line = 0;
            let mut anchored = |content| {
                let line = next_line;
                next_line += 1;
                ChatLine {
                    anchor: Some(Anchor {
                        serial: message.serial,
                        line,
                    }),
                    content,
                }
            };
            if !message.text.trim().is_empty() {
                work.push(vec![anchored(Line::from(Span::styled(
                    sanitize(message.text.trim()),
                    Style::default().fg(p.muted),
                )))]);
            }
            let active_turn = chat.pending && last_user.is_none_or(|last| index > last);
            for step in &message.steps {
                let color = if step.failed {
                    p.warn
                } else if step.done || !active_turn {
                    p.ok
                } else {
                    p.ink7
                };
                let name = sanitize(&step.name);
                let label = step.detail.as_ref().map_or_else(
                    || name.clone(),
                    |detail| format!("{name}({})", sanitize(detail)),
                );
                let mut item = vec![anchored(Line::from(vec![
                    Span::styled("⏺ ", Style::default().fg(color)),
                    Span::styled(label, Style::default().fg(p.fg)),
                ]))];
                if let Some(result) = &step.result {
                    item.push(anchored(Line::from(Span::styled(
                        format!("  ⎿ {}", sanitize(result)),
                        Style::default().fg(p.muted),
                    ))));
                }
                work.push(item);
            }
        }
        flush_work(&mut lines, &mut work, p);
    }
    if working
        && pending
        && (!agent.tool.eq_ignore_ascii_case("codex")
            || chat.is_some_and(|chat| !chat.messages.is_empty()))
    {
        let started = chat
            .and_then(|chat| {
                chat.messages
                    .iter()
                    .rev()
                    .find(|m| m.role == Role::User)
                    .and_then(|m| m.at)
            })
            .unwrap_or(agent.activity_at);
        let elapsed = if started == 0 {
            0
        } else {
            now.saturating_sub(started)
        };
        let elapsed = if elapsed >= 3600 {
            format!("{}h {}m", elapsed / 3600, elapsed / 60 % 60)
        } else if elapsed >= 60 {
            format!("{}m {}s", elapsed / 60, elapsed % 60)
        } else {
            format!("{elapsed}s")
        };
        lines.push(ChatLine {
            anchor: None,
            content: Line::from(Span::styled(
                format!("考え中…({elapsed})"),
                Style::default().fg(p.muted),
            )),
        });
    }
    lines
}

fn bubble(text: &str, user: bool, p: Palette, width: usize) -> Vec<Line<'static>> {
    let style = Style::default()
        .fg(if user { p.ink7 } else { p.fg })
        .bg(if user { p.deco7 } else { p.card });
    let incoming = if user {
        text.lines()
            .map(|line| Line::from(Span::styled(sanitize(line), style)))
            .collect()
    } else {
        markdown::render(text, p)
    };
    let bubble_width = width.saturating_sub((width / 8).max(2));
    let mut lines: Vec<_> = incoming
        .into_iter()
        .flat_map(|line| markdown::wrap(line, bubble_width.saturating_sub(2)))
        .collect();
    let content_width = lines.iter().map(Line::width).max().unwrap_or_default();
    for line in &mut lines {
        let padding = content_width.saturating_sub(line.width()) + 1;
        line.spans.insert(0, Span::styled(" ", style));
        line.spans.push(Span::styled(" ".repeat(padding), style));
        if user {
            line.alignment = Some(ratatui::layout::Alignment::Right);
        }
    }
    lines.push(Line::default());
    lines
}

fn flush_work(lines: &mut Vec<ChatLine>, work: &mut Vec<Vec<ChatLine>>, p: Palette) {
    let mut remaining = MAX_WORK_LINES;
    let kept = work
        .iter()
        .rev()
        .take_while(|item| {
            if item.len() > remaining {
                return false;
            }
            remaining -= item.len();
            true
        })
        .count();
    let hidden = work.len() - kept;
    if hidden > 0 {
        let anchor = work[hidden]
            .first()
            .and_then(|line| line.anchor)
            .map(|anchor| Anchor {
                line: usize::MAX,
                ..anchor
            });
        lines.push(ChatLine {
            anchor,
            content: Line::from(Span::styled(
                format!("… ほか {hidden} 件"),
                Style::default().fg(p.muted),
            )),
        });
    }
    lines.extend(work.drain(..).skip(hidden).flatten());
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::transcript::{Message, Step};
    #[test]
    fn caps_work_lines_and_colors_each_tool_status() {
        let p = Palette::default();
        let steps = (0..8)
            .map(|i| Step {
                name: "Bash".into(),
                detail: Some(format!("echo {i}")),
                result: Some("example".into()),
                done: i != 7,
                failed: i == 6,
            })
            .collect();
        let chat = Conversation {
            pending: true,
            messages: vec![Message {
                role: Role::Assistant,
                text: String::new(),
                steps,
                at: None,
                serial: 1,
            }],
            ..Conversation::default()
        };
        let agent = Agent {
            state: State::Working,
            activity_at: 8,
            ..Agent::default()
        };
        let lines: Vec<_> = lines(&agent, Some(&chat), p, 50, 20)
            .into_iter()
            .map(|line| line.content)
            .collect();
        assert_eq!(lines[0].to_string(), "… ほか 2 件");
        assert!(lines[1].to_string().contains("Bash(echo 2)"));
        assert_eq!(lines[1].spans[0].style.fg, Some(p.ok));
        assert!(lines.iter().any(|line| {
            line.spans
                .first()
                .is_some_and(|span| span.content == "⏺ " && span.style.fg == Some(p.warn))
        }));
        assert!(lines.iter().any(|line| {
            line.spans
                .first()
                .is_some_and(|span| span.content == "⏺ " && span.style.fg == Some(p.ink7))
        }));
        assert_eq!(lines.last().unwrap().to_string(), "考え中…(12s)");
    }
    #[test]
    fn keeps_each_tool_result_with_its_call_at_the_line_limit() {
        let chat = Conversation {
            pending: true,
            messages: vec![Message {
                role: Role::Assistant,
                text: String::new(),
                at: None,
                serial: 1,
                steps: (0..7)
                    .map(|i| Step {
                        name: format!("Bash {i}"),
                        detail: None,
                        result: (i < 6).then(|| format!("result {i}")),
                        done: i < 6,
                        failed: false,
                    })
                    .collect(),
            }],
            ..Conversation::default()
        };
        let agent = Agent {
            state: State::Waiting,
            ..Agent::default()
        };
        let lines: Vec<_> = lines(&agent, Some(&chat), Palette::default(), 50, 20)
            .into_iter()
            .map(|line| line.content.to_string())
            .collect();
        assert_eq!(lines.first().unwrap(), "… ほか 1 件");
        assert_eq!(lines.len(), 12);
        for (i, pair) in (1..6).zip(lines[1..11].chunks_exact(2)) {
            assert_eq!(pair, [format!("⏺ Bash {i}"), format!("  ⎿ result {i}")]);
        }
        assert_eq!(lines.last().unwrap(), "⏺ Bash 6");
    }
}

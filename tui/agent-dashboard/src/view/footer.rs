use super::{badge, border, overlay};
use crate::{app::App, palette::Palette};
use ratatui::{
    Frame,
    layout::Rect,
    style::Style,
    text::{Line, Span},
    widgets::Paragraph,
};

const HELP: &[(&str, &str)] = &[
    ("h/l/←/→", "タイルを選ぶ"),
    ("1–7", "番号で選ぶ"),
    ("j/k/↑/↓", "3 行スクロール"),
    ("J/K/PgUp/PgDn", "1 画面スクロール"),
    ("g/G", "先頭・末尾"),
    ("Enter/Esc", "全画面・戻る"),
    ("b", "引き出し"),
    ("o", "エージェントへ移動"),
    ("s", "profile を切り替える"),
    ("r", "今すぐ読み直す"),
    ("?", "キー一覧"),
    ("Ctrl+C", "終了"),
];

pub fn draw(frame: &mut Frame, area: Rect, app: &App, hidden: (usize, usize)) {
    let p = app.snapshot.palette;
    let mut keys = Vec::new();
    if hidden.0 > 0 && app.drawer.is_none() && !app.full {
        keys.push(Span::styled(
            format!("◀ {}  ", hidden.0),
            Style::default().fg(p.accent),
        ));
    }
    let shortlist: &[&str] = if app.help {
        &["?", "Esc", "Ctrl+C"]
    } else if app.drawer.is_some() {
        &["j/k", "Enter", "Esc", "b", "r", "?", "Ctrl+C"]
    } else if app.tiles.is_empty() {
        &["b", "s", "r", "?", "Ctrl+C"]
    } else {
        &[
            "h/l", "1–7", "j/k", "J/K", "g/G", "Enter", "Esc", "b", "o", "s", "r", "?", "Ctrl+C",
        ]
    };
    let right = if hidden.1 > 0 && app.drawer.is_none() && !app.full {
        format!("{} ▶", hidden.1)
    } else {
        String::new()
    };
    let available = usize::from(area.width).saturating_sub(crate::layout::width(&right));
    for key in shortlist {
        if keys.iter().map(Span::width).sum::<usize>() + crate::layout::width(key) + 3 > available {
            break;
        }
        keys.extend(badge(*key, p.fg, p.surface));
        keys.push(Span::raw(" "));
    }
    frame.render_widget(
        Paragraph::new(Line::from(keys)),
        Rect::new(area.x, area.y, available as u16, 1),
    );
    if !right.is_empty() {
        frame.render_widget(
            Paragraph::new(right).style(Style::default().fg(p.accent)),
            Rect::new(
                area.x + available as u16,
                area.y,
                area.width - available as u16,
                1,
            ),
        );
    }
}

pub fn help(frame: &mut Frame, body: Rect, palette: Palette) {
    let width = body.width.min(54);
    let height = body.height.min(HELP.len() as u16 + 2);
    let area = Rect::new(
        body.x + (body.width - width) / 2,
        body.y + (body.height - height) / 2,
        width,
        height,
    );
    let inner = overlay(frame, area, border(palette.accent).title(" キー一覧 "));
    let lines = HELP
        .iter()
        .map(|(key, description)| {
            let mut spans = badge(*key, palette.fg, palette.surface);
            spans.push(Span::raw(format!(" {description}")));
            Line::from(spans)
        })
        .collect::<Vec<_>>();
    frame.render_widget(
        Paragraph::new(lines).style(Style::default().fg(palette.fg)),
        inner,
    );
}

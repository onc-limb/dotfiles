use crate::palette::Palette;
use ratatui::{
    style::{Modifier, Style},
    text::{Line, Span},
};
use unicode_width::{UnicodeWidthChar, UnicodeWidthStr};

pub fn render(text: &str, palette: Palette) -> Vec<Line<'static>> {
    let normal = Style::default().fg(palette.fg).bg(palette.card);
    let code = normal.bg(palette.surface);
    let mut fence: Option<(char, usize)> = None;
    let mut lines = Vec::new();
    for line in text.lines() {
        let clean = line.trim_start();
        if let Some((symbol, count)) = fence {
            let run = clean.chars().take_while(|&c| c == symbol).count();
            if run >= count && clean[run..].trim().is_empty() {
                fence = None;
            } else {
                lines.push(Line::from(Span::styled(clean_controls(line), code)));
            }
            continue;
        }
        if let Some(symbol @ ('`' | '~')) = clean.chars().next() {
            let run = clean.chars().take_while(|&c| c == symbol).count();
            if run >= 3 {
                fence = Some((symbol, run));
                continue;
            }
        }
        let heading = clean.chars().take_while(|&c| c == '#').count();
        let (line, style) = if (1..=6).contains(&heading)
            && let Some(content) = clean[heading..].strip_prefix(' ')
        {
            (
                content.to_owned(),
                normal.fg(palette.accent).add_modifier(Modifier::BOLD),
            )
        } else if let Some(quoted) = clean.strip_prefix('>') {
            (
                format!("│ {}", quoted.trim_start()),
                normal.fg(palette.muted),
            )
        } else if let Some(item) = clean
            .strip_prefix("- ")
            .or_else(|| clean.strip_prefix("* "))
            .or_else(|| clean.strip_prefix("+ "))
        {
            (
                format!("{}• {item}", &line[..line.len() - clean.len()]),
                normal,
            )
        } else {
            (line.to_owned(), normal)
        };
        lines.push(Line::from(inline(&clean_controls(&line), style, code)));
    }
    lines
}

fn clean_controls(line: &str) -> String {
    line.chars()
        .map(|c| if c.is_control() { ' ' } else { c })
        .collect()
}

fn inline(mut input: &str, style: Style, code: Style) -> Vec<Span<'static>> {
    let mut spans = Vec::new();
    while let Some(start) = input.find(['*', '_', '`']) {
        let rest = &input[start..];
        let (marker, marked) = if rest.starts_with("`") {
            let length = rest.bytes().take_while(|&c| c == b'`').count();
            (&rest[..length], code)
        } else if rest.starts_with("**") || rest.starts_with("__") {
            (&rest[..2], style.add_modifier(Modifier::BOLD))
        } else {
            (&rest[..1], style)
        };
        let content = &rest[marker.len()..];
        if (marker.starts_with('`') || marker.len() == 2)
            && let Some(end) = content.find(marker).filter(|&end| end > 0)
        {
            if start > 0 {
                spans.push(Span::styled(input[..start].to_owned(), style));
            }
            if marker.starts_with('`') {
                spans.push(Span::styled(content[..end].to_owned(), marked));
            } else {
                spans.extend(inline(&content[..end], marked, code));
            }
            input = &content[end + marker.len()..];
        } else {
            let end = start + marker.len();
            spans.push(Span::styled(input[..end].to_owned(), style));
            input = &input[end..];
        }
    }
    if !input.is_empty() {
        spans.push(Span::styled(input.to_owned(), style));
    }
    spans
}

pub fn wrap(line: Line<'static>, max: usize) -> Vec<Line<'static>> {
    if max == 0 {
        return Vec::new();
    }
    let mut lines = vec![Line::default()];
    let mut used = 0;
    for span in line.spans {
        let style = span.style;
        let mut part = String::new();
        for token in span.content.split_inclusive(' ') {
            let token_width = token.width();
            if used > 0 && token_width <= max && used + token_width > max {
                if !part.is_empty() {
                    lines
                        .last_mut()
                        .unwrap()
                        .spans
                        .push(Span::styled(std::mem::take(&mut part), style));
                }
                lines.push(Line::default());
                used = 0;
            }
            for c in token.chars() {
                let width = c.width().unwrap_or(0);
                if width > max {
                    continue;
                }
                if used + width > max {
                    if !part.is_empty() {
                        lines
                            .last_mut()
                            .unwrap()
                            .spans
                            .push(Span::styled(std::mem::take(&mut part), style));
                    }
                    lines.push(Line::default());
                    used = 0;
                }
                used += width;
                part.push(c);
            }
        }
        if !part.is_empty() {
            lines
                .last_mut()
                .unwrap()
                .spans
                .push(Span::styled(part, style));
        }
    }
    lines
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn styles_bold_inline_code_and_preserves_fenced_content() {
        let palette = Palette::default();
        let lines = render(
            "**直しました** `npm test` を流した\n```sh\n**x** # y\n```\n~~~\n- z",
            palette,
        );
        assert_eq!(lines.len(), 3);
        assert_eq!(&*lines[0].spans[0].content, "直しました");
        assert!(
            lines[0].spans[0]
                .style
                .add_modifier
                .contains(Modifier::BOLD)
        );
        assert!(
            lines[0]
                .spans
                .iter()
                .any(|span| span.content == "npm test" && span.style.bg == Some(palette.surface))
        );
        assert_eq!(&*lines[1].spans[0].content, "**x** # y");
        assert_eq!(&*lines[2].spans[0].content, "- z");
        assert_eq!(lines[2].spans[0].style.bg, Some(palette.surface));
        assert_eq!(
            wrap(Line::from("全角ab"), 3)
                .iter()
                .map(Line::width)
                .collect::<Vec<_>>(),
            [2, 3, 1]
        );
    }
    #[test]
    fn interprets_bold_in_headings_but_preserves_code() {
        let palette = Palette::default();
        let lines = render("## **結果**", palette);
        assert_eq!(lines[0].to_string(), "結果");
        assert!(
            lines[0].spans[0]
                .style
                .add_modifier
                .contains(Modifier::BOLD)
        );

        let lines = render(
            "## `**x**`

```
**y**
```",
            palette,
        );
        assert_eq!(lines[0].to_string(), "**x**");
        assert_eq!(lines[2].to_string(), "**y**");
        assert_eq!(lines[0].spans[0].style.bg, Some(palette.surface));
        assert_eq!(lines[2].spans[0].style.bg, Some(palette.surface));
    }
}

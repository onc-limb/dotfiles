use serde::Serialize;
use serde_json::{Value, json};

use crate::{
    js::{trim, whitespace},
    sha256,
};

#[derive(Serialize)]
struct OptionRow<'a> {
    number: usize,
    label: &'a str,
    description: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    checked: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    current: Option<bool>,
}

#[derive(Serialize)]
struct Tab<'a> {
    label: &'a str,
    done: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Dialog<'a> {
    pub(crate) id: String,
    kind: &'static str,
    title: Option<&'a str>,
    prompt: Option<&'a str>,
    body: Vec<&'a str>,
    options: Vec<OptionRow<'a>>,
    multi: bool,
    tabs: Vec<Tab<'a>>,
    can_move: bool,
}

fn rule(line: &str, ch: char) -> bool {
    let line = trim(line);
    line.chars().count() >= 20 && line.chars().all(|value| value == ch)
}

fn option(line: &str) -> Option<OptionRow<'_>> {
    let (current, content) = line.strip_prefix('❯').map_or((None, line), |tail| {
        (Some(true), tail.trim_start_matches(whitespace))
    });
    let (number, tail) = content.split_once('.')?;
    if !(1..=2).contains(&number.len())
        || !number.bytes().all(|value| value.is_ascii_digit())
        || !tail.starts_with(whitespace)
    {
        return None;
    }
    let mut label = tail.trim_start_matches(whitespace);
    let checked = label.strip_prefix('[').and_then(|tail| {
        let mut chars = tail.chars();
        let mark = chars.next()?;
        if chars.next()? != ']'
            || !chars.as_str().starts_with(whitespace)
            || matches!(mark, '\n' | '\r' | '\u{2028}' | '\u{2029}')
        {
            return None;
        }
        label = chars.as_str().trim_start_matches(whitespace);
        Some(mark == '✔')
    });
    Some(OptionRow {
        number: number.parse().ok()?,
        label: trim(label),
        description: None,
        checked,
        current,
    })
}

fn tabs<'a>(text: &'a str) -> Vec<Tab<'a>> {
    let mut start = 0;
    let mut spaces = 0;
    let mut output = Vec::new();
    let mut push = |part: &'a str| {
        if !part.is_empty() {
            let done = part.ends_with('✔');
            output.push(Tab {
                label: if done {
                    part[..part.len() - '✔'.len_utf8()].trim_end_matches(whitespace)
                } else {
                    part
                },
                done,
            });
        }
    };
    for (index, ch) in text.char_indices() {
        if whitespace(ch) {
            spaces += ch.len_utf8();
        } else {
            if spaces > 0 && text[index - spaces..index].chars().count() >= 2 {
                push(&text[start..index - spaces]);
                start = index;
            }
            spaces = 0;
        }
    }
    push(&text[start..]);
    output
}

pub(crate) fn parse(screen: &[String]) -> Option<Dialog<'_>> {
    let footer = screen
        .iter()
        .enumerate()
        .rev()
        .take(6)
        .find_map(|(index, line)| {
            ["enter to select", "space to toggle", "esc to cancel"]
                .iter()
                .any(|hint| line.contains(hint))
                .then_some(index)
        })?;
    let start = screen[..footer]
        .iter()
        .rposition(|line| rule(line, '─'))
        .map_or(0, |index| index + 1);
    let mut options: Vec<OptionRow<'_>> = Vec::new();
    let mut before = Vec::new();
    for line in &screen[start..footer] {
        if rule(line, '╌') {
            continue;
        }
        let line = trim(trim(line).strip_prefix('│').unwrap_or(line));
        if let Some(option) = option(line) {
            if option.number != options.len() + 1 {
                return None;
            }
            options.push(option);
        } else if !line.is_empty() {
            if let Some(last) = options.last_mut() {
                if line != "Next" {
                    match &mut last.description {
                        Some(description) => {
                            description.push(' ');
                            description.push_str(line);
                        }
                        None => last.description = Some(line.to_owned()),
                    }
                }
            } else {
                before.push(line);
            }
        }
    }
    if options.is_empty() {
        return None;
    }

    let head = before.first().copied().unwrap_or_default();
    let question = head
        .strip_prefix("Ask")
        .filter(|rest| rest.is_empty() || rest.starts_with(whitespace));
    let (kind, title, tabs) = if let Some(rest) = question {
        before.remove(0);
        let rest = trim(rest);
        if let Some(label) = rest.strip_prefix('·') {
            (
                "question",
                Some(trim(label)).filter(|label| !label.is_empty()),
                Vec::new(),
            )
        } else {
            ("question", None, tabs(rest))
        }
    } else {
        (
            "permission",
            (!before.is_empty()).then(|| before.remove(0)),
            Vec::new(),
        )
    };
    let prompt = before.pop();
    let multi = screen[footer].contains("space to toggle");
    let choices: Vec<_> = options
        .iter()
        .map(|option| (option.label, option.checked))
        .collect();
    let identity = json!([kind, title, prompt, before, tabs, choices]).to_string();
    let id = sha256::hex(identity.as_bytes())[..16].to_owned();
    let can_move = multi || !tabs.is_empty();
    Some(Dialog {
        id,
        kind,
        title,
        prompt,
        body: before,
        options,
        multi,
        tabs,
        can_move,
    })
}

pub(crate) enum Answer {
    Next,
    Cancel,
    Number(f64),
}

impl Answer {
    pub(crate) fn parse(value: &Value) -> Option<Self> {
        match value.as_str() {
            Some("next") => Some(Self::Next),
            Some("cancel") => Some(Self::Cancel),
            _ => value
                .as_f64()
                .filter(|number| number.fract() == 0.0)
                .map(Self::Number),
        }
    }

    pub(crate) fn keys(&self, dialog: &Dialog<'_>) -> Option<String> {
        match *self {
            Self::Next => dialog.can_move.then(|| "\x1b[C".into()),
            Self::Cancel => Some("\x1b".into()),
            Self::Number(number) => (number <= 9.0
                && dialog.options.iter().any(|row| row.number as f64 == number))
            .then(|| number.to_string()),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_ten_option_dialog_still_accepts_only_single_digit_keys() {
        let mut screen: Vec<_> = (1..=10).map(|number| format!("{number}. Choice")).collect();
        screen.push("esc to cancel".into());
        let dialog = parse(&screen).expect("consecutive choices");
        assert_eq!(
            Answer::parse(&json!(9)).unwrap().keys(&dialog).as_deref(),
            Some("9")
        );
        assert_eq!(Answer::parse(&json!(10)).unwrap().keys(&dialog), None);
        assert!(Answer::parse(&json!(9.5)).is_none());
        assert_eq!(Answer::Cancel.keys(&dialog).as_deref(), Some("\x1b"));
    }
}

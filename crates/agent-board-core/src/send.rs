use serde_json::{Value, json};

use crate::{Agent, Channel, board::BoardError, js::non_blank};

pub(crate) const GONE: &str = "送り先は現在利用できません";
pub(crate) const NOT_ON_BOARD: BoardError = BoardError::InvalidParams("ボードにない送り先です");

pub(crate) enum Target<'a> {
    Agent {
        channel: Channel,
        pane: &'a str,
        session: Option<&'a str>,
        terminal: Option<&'a str>,
    },
    Takt {
        path: &'a str,
        slug: &'a str,
    },
}

impl Target<'_> {
    pub(crate) fn matches(&self, agent: &Agent) -> bool {
        if let Self::Agent {
            channel,
            pane,
            session,
            ..
        } = self
        {
            agent.channel == Some(*channel)
                && agent.pane_key.as_deref() == Some(*pane)
                && session.is_none_or(|id| agent.orca_session_id.as_deref() == Some(id))
        } else {
            false
        }
    }
}

pub(crate) struct SendInput<'a> {
    pub(crate) target: Target<'a>,
    pub(crate) text: &'a str,
    pub(crate) now: bool,
}

impl<'a> SendInput<'a> {
    pub(crate) fn parse(input: &'a Value) -> Result<Self, BoardError> {
        let invalid = || BoardError::InvalidParams("送信先・本文・送信方法を確認してください");
        let text = non_blank(&input["text"]).ok_or_else(invalid)?;
        let mode = input["mode"].as_str();
        let raw = &input["target"];
        let target = match (raw["kind"].as_str(), mode) {
            (Some("chat"), Some("queue" | "now")) => Target::Agent {
                channel: Channel::Chat,
                pane: non_blank(&raw["paneKey"]).ok_or_else(invalid)?,
                session: Some(non_blank(&raw["orcaSessionId"]).ok_or_else(invalid)?),
                terminal: None,
            },
            (Some("terminal"), Some("queue")) => Target::Agent {
                channel: Channel::Terminal,
                pane: non_blank(&raw["paneKey"]).ok_or_else(invalid)?,
                session: raw
                    .get("orcaSessionId")
                    .map(|value| non_blank(value).ok_or_else(invalid))
                    .transpose()?,
                terminal: Some(non_blank(&raw["terminalId"]).ok_or_else(invalid)?),
            },
            (Some("takt"), Some("queue")) => Target::Takt {
                path: non_blank(&raw["projectPath"]).ok_or_else(invalid)?,
                slug: non_blank(&raw["runSlug"]).ok_or_else(invalid)?,
            },
            _ => return Err(invalid()),
        };
        Ok(Self {
            target,
            text,
            now: mode == Some("now"),
        })
    }
}

pub(crate) fn result(status: &str, message: &str) -> Value {
    json!({"status": status, "message": message})
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn terminal_without_a_session_is_valid_but_explicit_null_is_invalid() {
        let mut input = json!({
            "target": {"kind": "terminal", "paneKey": "tab-1:leaf-1", "terminalId": "term"},
            "mode": "queue",
            "text": "  keep surrounding whitespace  "
        });
        let parsed = SendInput::parse(&input).unwrap();
        assert_eq!(parsed.text, "  keep surrounding whitespace  ");
        assert!(matches!(parsed.target, Target::Agent { session: None, .. }));
        input["target"]["orcaSessionId"] = Value::Null;
        assert!(matches!(
            SendInput::parse(&input),
            Err(BoardError::InvalidParams(_))
        ));
    }

    #[test]
    fn chat_rejects_later_as_an_invalid_mode() {
        let mut input = json!({
            "target": {"kind": "chat", "paneKey": "tab-1:leaf-1", "orcaSessionId": "session-1"},
            "mode": "queue",
            "text": "hello"
        });
        assert!(SendInput::parse(&input).is_ok());
        input["mode"] = json!("later");
        assert!(matches!(
            SendInput::parse(&input),
            Err(BoardError::InvalidParams(_))
        ));
    }

    #[test]
    fn takt_rejects_interrupts_and_unknown_modes() {
        let mut input = json!({
            "target": {"kind": "takt", "projectPath": "/home/example/project", "runSlug": "run"},
            "mode": "queue",
            "text": "hello"
        });
        assert!(matches!(
            SendInput::parse(&input).unwrap().target,
            Target::Takt { slug: "run", .. }
        ));
        for mode in ["now", "later"] {
            input["mode"] = json!(mode);
            assert!(SendInput::parse(&input).is_err(), "{mode}");
        }
    }
}

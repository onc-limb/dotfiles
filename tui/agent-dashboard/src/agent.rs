use crate::state::State;
use std::path::{Path, PathBuf};

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Agent {
    pub id: String,
    pub tool: String,
    pub state: State,
    pub cwd: PathBuf,
    pub branch: String,
    pub parent: Option<String>,
    pub task: String,
    pub first_message: Option<String>,
    pub transcript: Option<PathBuf>,
    pub updated_at: u64,
    pub state_at: u64,
    pub profile: Profile,
    pub activity_at: u64,
    pub pr_url: Option<String>,
    pub address: Option<String>,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum Profile {
    #[default]
    All,
    Work,
    Private,
}

impl Profile {
    pub const OPTIONS: [Self; 3] = [Self::All, Self::Work, Self::Private];

    pub fn label(self) -> &'static str {
        match self {
            Self::All => "全部",
            Self::Work => "work",
            Self::Private => "private",
        }
    }

    pub fn for_agent(value: Option<&str>, cwd: &Path, home: &Path) -> Self {
        let work = home.join("work");
        match value {
            Some("work") => Self::Work,
            Some("private") => Self::Private,
            _ if cwd != work && cwd.starts_with(work) => Self::Work,
            _ => Self::Private,
        }
    }
}

impl Agent {
    pub fn name(&self, first: Option<&str>) -> String {
        let first = first.and_then(|input| {
            let input = input.trim();
            let end = input
                .char_indices()
                .find_map(|(index, c)| {
                    (matches!(c, '。' | '．' | '！' | '？' | '!' | '?' | '\n')
                        || c == '.' && input[index + 1..].starts_with(char::is_whitespace))
                    .then_some(if c == '\n' {
                        index
                    } else {
                        index + c.len_utf8()
                    })
                })
                .unwrap_or(input.len());
            let sentence = input[..end].trim();
            (!sentence.is_empty()).then_some(sentence)
        });
        let name = first
            .or_else(|| (!self.task.trim().is_empty()).then_some(self.task.trim()))
            .or_else(|| self.cwd.file_name().and_then(|name| name.to_str()))
            .unwrap_or(&self.id);
        name.chars().take(20).collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn title_and_profile_follow_their_sources() {
        let agent = Agent {
            first_message: Some("First sentence. Second.".into()),
            task: "fallback".into(),
            ..Agent::default()
        };
        assert_eq!(
            agent.name(agent.first_message.as_deref()),
            "First sentence."
        );
        assert_eq!(agent.name(Some("修正．テスト")), "修正．");
        assert_eq!(agent.name(Some("v1.2を確認")), "v1.2を確認");
        assert_eq!(agent.name(None), "fallback");
        assert_eq!(
            Agent {
                cwd: "/home/example/project".into(),
                ..Agent::default()
            }
            .name(None),
            "project"
        );
        assert_eq!(agent.name(Some("これが最初。次はこれ。")), "これが最初。");
        assert_eq!(
            Profile::for_agent(
                None,
                Path::new("/home/example/work/project"),
                Path::new("/home/example")
            ),
            Profile::Work
        );
        assert_eq!(
            Profile::for_agent(
                Some("private"),
                Path::new("/home/example/work/project"),
                Path::new("/home/example")
            ),
            Profile::Private
        );
    }
}

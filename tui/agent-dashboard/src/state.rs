use crate::detect::Kind;

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum State {
    Working,
    Permission,
    Waiting,
    Done,
    #[default]
    Unknown,
}

pub fn normalize(kind: Kind, raw: &str) -> State {
    match (kind, raw) {
        (_, "working") | (Kind::Wezterm, "watching") => State::Working,
        (Kind::Orca, "permission" | "blocked") => State::Permission,
        (_, "waiting") => State::Waiting,
        (_, "done") => State::Done,
        _ => State::Unknown,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn normalizes_both_backends() {
        use State::*;
        for (raw, wezterm, orca) in [
            ("working", Working, Working),
            ("watching", Working, Unknown),
            ("waiting", Waiting, Waiting),
            ("permission", Unknown, Permission),
            ("blocked", Unknown, Permission),
            ("done", Done, Done),
            ("idle", Unknown, Unknown),
            ("unknown", Unknown, Unknown),
            ("other", Unknown, Unknown),
        ] {
            assert_eq!(normalize(Kind::Wezterm, raw), wezterm, "{raw}");
            assert_eq!(normalize(Kind::Orca, raw), orca, "{raw}");
        }
    }
}

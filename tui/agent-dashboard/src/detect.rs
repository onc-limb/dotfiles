#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Kind {
    Wezterm,
    Orca,
}

pub fn detect(
    explicit: Option<Kind>,
    wezterm: bool,
    orca_pane: bool,
    orca_tree: bool,
) -> Option<Kind> {
    explicit.or(if wezterm {
        Some(Kind::Wezterm)
    } else if orca_pane || orca_tree {
        Some(Kind::Orca)
    } else {
        None
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn explicit_backend_and_environment_precedence() {
        for mask in 0..8 {
            let expected = match mask {
                0 => None,
                mask if mask & 1 != 0 => Some(Kind::Wezterm),
                _ => Some(Kind::Orca),
            };
            for explicit in [None, Some(Kind::Wezterm), Some(Kind::Orca)] {
                assert_eq!(
                    detect(explicit, mask & 1 != 0, mask & 2 != 0, mask & 4 != 0),
                    explicit.or(expected)
                );
            }
        }
    }
}

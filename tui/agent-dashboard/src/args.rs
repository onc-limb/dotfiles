use crate::detect::Kind;
use std::{ffi::OsString, path::PathBuf};

pub struct Args {
    pub backend: Option<Kind>,
    pub root: Option<PathBuf>,
}

impl Args {
    pub fn parse(input: impl IntoIterator<Item = OsString>) -> Result<Self, &'static str> {
        let mut args = Self {
            backend: None,
            root: None,
        };
        let mut input = input.into_iter();
        while let Some(arg) = input.next() {
            match arg.to_str() {
                Some("--backend") if args.backend.is_none() => {
                    args.backend = Some(match input.next().as_deref().and_then(|v| v.to_str()) {
                        Some("wezterm") => Kind::Wezterm,
                        Some("orca") => Kind::Orca,
                        _ => return Err("--backend には wezterm または orca を指定してください"),
                    });
                }
                Some("--root") if args.root.is_none() => {
                    args.root = Some(
                        input
                            .next()
                            .filter(|v| !v.is_empty() && !v.to_string_lossy().starts_with("--"))
                            .ok_or("--root にはワークツリーのパスを指定してください")?
                            .into(),
                    );
                }
                _ => return Err("使い方: agent-dashboard [--backend wezterm|orca] [--root PATH]"),
            }
        }
        Ok(args)
    }

    pub fn validate(&self, kind: Kind) -> Result<(), &'static str> {
        if kind == Kind::Wezterm && self.root.is_some() {
            return Err("--root は Orca でのみ指定できます");
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn parses_paths_and_rejects_invalid_arguments() {
        let parse = |input: &[&str]| Args::parse(input.iter().map(OsString::from));
        let args = parse(&["--backend", "orca", "--root", "/example path"]).unwrap();
        assert_eq!(args.backend, Some(Kind::Orca));
        assert_eq!(
            args.root.as_deref().unwrap().to_str(),
            Some("/example path")
        );
        assert!(args.validate(Kind::Wezterm).is_err());
        for bad in [
            &["--bad"][..],
            &["--backend", "bad"],
            &["--root"],
            &["--root", "--backend"],
        ] {
            assert!(parse(bad).is_err());
        }
    }
}

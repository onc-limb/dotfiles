use super::exec::{
    AdapterError, AdapterResult, COMMAND_TIMEOUT, CommandOptions, CommandRunner, ExitCode,
};
use crate::{GitStatus, js::trim};
use std::path::Path;

pub fn read_git_status(path: &Path, run: &dyn CommandRunner) -> AdapterResult<GitStatus> {
    let status = run.run(
        "git",
        &[
            "--no-optional-locks",
            "-c",
            "core.fsmonitor=false",
            "status",
            "--porcelain=v2",
            "--branch",
        ],
        &CommandOptions::in_dir(COMMAND_TIMEOUT, path),
    )?;
    let lines: Vec<_> = status.split('\n').filter(|line| !line.is_empty()).collect();
    let ahead = lines.iter().find_map(|line| {
        let (ahead, behind) = line.strip_prefix("# branch.ab +")?.split_once(" -")?;
        [ahead, behind]
            .iter()
            .all(|part| !part.is_empty() && part.bytes().all(|byte| byte.is_ascii_digit()))
            .then(|| ahead.parse().ok())
            .flatten()
    });
    let has_upstream = lines
        .iter()
        .any(|line| line.starts_with("# branch.upstream "));
    Ok(GitStatus {
        dirty: lines.iter().any(|line| !line.starts_with("# ")),
        unpushed: ahead.filter(|_| has_upstream),
    })
}

pub fn read_github_repository(
    path: &Path,
    run: &dyn CommandRunner,
) -> AdapterResult<Option<String>> {
    let remote = match run.run(
        "git",
        &["config", "--get", "remote.origin.url"],
        &CommandOptions::in_dir(COMMAND_TIMEOUT, path),
    ) {
        Ok(remote) => remote,
        Err(AdapterError::Command {
            code: Some(ExitCode::Number(1)),
            ..
        }) => return Ok(None),
        Err(error) => return Err(error),
    };
    let remote = trim(&remote).to_ascii_lowercase();
    let repo = [
        "https://github.com/",
        "ssh://git@github.com/",
        "git@github.com:",
    ]
    .iter()
    .find_map(|prefix| remote.strip_prefix(prefix))
    .and_then(|path| {
        let path = path.strip_suffix('/').unwrap_or(path);
        let (owner, name) = path.split_once('/')?;
        [owner, name]
            .iter()
            .all(|part| {
                !part.is_empty()
                    && part.bytes().all(|byte| {
                        byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'.' | b'-')
                    })
            })
            .then(|| format!("{owner}/{}", name.strip_suffix(".git").unwrap_or(name)))
    });
    Ok(repo)
}

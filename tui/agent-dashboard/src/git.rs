use crate::exec::CommandRunner;
use std::{
    collections::HashMap,
    ffi::OsStr,
    path::{Path, PathBuf},
    time::{Duration, Instant},
};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Worktree {
    pub dirty: usize,
    pub committed_at: u64,
}

#[derive(Default)]
pub struct Git {
    branch: HashMap<PathBuf, (Instant, Option<String>)>,
    worktree: HashMap<PathBuf, (Instant, Option<Worktree>)>,
}

impl Git {
    pub fn branch(&mut self, runner: &dyn CommandRunner, path: &Path) -> Option<String> {
        cached(&mut self.branch, path, Duration::from_secs(10), || {
            let output = command(
                runner,
                path,
                &[
                    "rev-parse",
                    "--path-format=absolute",
                    "--git-common-dir",
                    "--abbrev-ref",
                    "HEAD",
                ],
            )?;
            let mut lines = output.lines();
            lines.next().filter(|line| !line.is_empty())?;
            lines
                .next()
                .filter(|line| !line.is_empty())
                .map(str::to_owned)
        })
    }

    pub fn worktree(&mut self, runner: &dyn CommandRunner, path: &Path) -> Option<Worktree> {
        cached(&mut self.worktree, path, Duration::from_secs(30), || {
            let status = command(
                runner,
                path,
                &["--no-optional-locks", "status", "--porcelain"],
            )?;
            let head = command(runner, path, &["log", "-1", "--format=%ct"])?;
            Some(Worktree {
                dirty: status
                    .lines()
                    .filter(|line| !line.trim().is_empty())
                    .count(),
                committed_at: head.trim().parse().ok()?,
            })
        })
    }
}

fn cached<T: Clone>(
    cache: &mut HashMap<PathBuf, (Instant, Option<T>)>,
    path: &Path,
    ttl: Duration,
    get: impl FnOnce() -> Option<T>,
) -> Option<T> {
    if let Some((at, value)) = cache.get(path)
        && at.elapsed() < ttl
    {
        return value.clone();
    }
    let value = get();
    cache.insert(path.into(), (Instant::now(), value.clone()));
    value
}

fn command(runner: &dyn CommandRunner, path: &Path, args: &[&str]) -> Option<String> {
    if path.as_os_str().is_empty() {
        return None;
    }
    let args: Vec<_> = [OsStr::new("-C"), path.as_os_str()]
        .into_iter()
        .chain(args.iter().map(OsStr::new))
        .collect();
    let output = runner
        .run(OsStr::new("git"), &args, Duration::from_secs(2))
        .ok()?;
    String::from_utf8(output.bytes).ok()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::exec::tests::Fake;
    #[test]
    fn reuses_git_results_and_refreshes_expired_entries() {
        let runner = Fake::default();
        runner.push(Ok("/example/.git\nlogin-fix\n"));
        runner.push(Ok(" M login.rs\n?? new.rs\n"));
        runner.push(Ok("42\n"));
        let mut git = Git::default();
        let path = Path::new("/example");
        for _ in 0..2 {
            assert_eq!(git.branch(&runner, path).as_deref(), Some("login-fix"));
            assert_eq!(
                git.worktree(&runner, path),
                Some(Worktree {
                    dirty: 2,
                    committed_at: 42
                })
            );
        }
        assert_eq!(runner.commands.lock().unwrap().len(), 3);
        // status must not take index.lock, or the agents' own git commands can fail
        assert_eq!(
            runner.commands.lock().unwrap()[1][..5],
            ["git", "-C", "/example", "--no-optional-locks", "status"]
        );
        git.branch.get_mut(path).unwrap().0 -= Duration::from_secs(10);
        runner.push(Ok("/example/.git\nmain\n"));
        assert_eq!(git.branch(&runner, path).as_deref(), Some("main"));
    }
}

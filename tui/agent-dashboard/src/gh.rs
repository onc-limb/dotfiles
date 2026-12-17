use crate::exec::{self, CommandRunner};
use std::{
    collections::{HashMap, HashSet},
    sync::{
        Arc,
        mpsc::{self, Receiver, Sender},
    },
    thread,
    time::{Duration, Instant},
};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Pr {
    Open,
    Merged,
    Closed,
}

impl Pr {
    pub fn label(self) -> &'static str {
        match self {
            Self::Open => "OPEN",
            Self::Merged => "MERGED",
            Self::Closed => "CLOSED",
        }
    }
}

type Result = (String, Option<Pr>);

pub struct Gh {
    runner: Arc<dyn CommandRunner>,
    cache: HashMap<String, (Instant, Option<Pr>)>,
    pending: HashSet<String>,
    send: Sender<Result>,
    receive: Receiver<Result>,
}

impl Gh {
    pub fn new(runner: Arc<dyn CommandRunner>) -> Self {
        let (send, receive) = mpsc::channel();
        Self {
            runner,
            send,
            receive,
            cache: HashMap::new(),
            pending: HashSet::new(),
        }
    }

    pub fn poll(&mut self, url: &str) -> Option<Pr> {
        for (url, result) in self.receive.try_iter() {
            self.pending.remove(&url);
            self.cache.insert(url, (Instant::now(), result));
        }
        let cached = self.cache.get(url);
        if let Some(&(at, state)) = cached
            && (matches!(state, Some(Pr::Closed | Pr::Merged))
                || at.elapsed() < Duration::from_secs(300))
        {
            return state;
        }
        if self.pending.len() < 4 && self.pending.insert(url.to_owned()) {
            let send = self.send.clone();
            let runner = self.runner.clone();
            let url = url.to_owned();
            thread::spawn(move || {
                let value = if url.starts_with('-') {
                    None
                } else {
                    exec::run(
                        runner.as_ref(),
                        "gh",
                        &["pr", "view", &url, "--json", "state", "--jq", ".state"],
                        20,
                    )
                    .ok()
                    .and_then(|out| {
                        match String::from_utf8_lossy(&out.bytes).trim() {
                            "OPEN" => Some(Pr::Open),
                            "CLOSED" => Some(Pr::Closed),
                            "MERGED" => Some(Pr::Merged),
                            _ => None,
                        }
                    })
                };
                let _ = send.send((url, value));
            });
        }
        cached.and_then(|(_, state)| *state)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::exec::tests::Fake;
    #[test]
    fn caches_results_and_preserves_terminal_pr_state() {
        let runner = Arc::new(Fake::default());
        runner.push(Ok("OPEN\n"));
        runner.push(Ok("MERGED\n"));
        let mut gh = Gh::new(runner.clone());
        let url = "https://example.invalid/example/repo/pull/1";
        assert_eq!(gh.poll(url), None);
        let until = Instant::now() + Duration::from_secs(1);
        while gh.poll(url) != Some(Pr::Open) {
            assert!(Instant::now() < until);
            thread::yield_now();
        }
        assert_eq!(gh.poll(url), Some(Pr::Open));
        assert_eq!(runner.commands.lock().unwrap().len(), 1);
        gh.cache.get_mut(url).unwrap().0 -= Duration::from_secs(300);
        let until = Instant::now() + Duration::from_secs(1);
        while gh.poll(url) != Some(Pr::Merged) {
            assert!(Instant::now() < until);
            thread::yield_now();
        }
        gh.cache.get_mut(url).unwrap().0 -= Duration::from_secs(300);
        assert_eq!(gh.poll(url), Some(Pr::Merged));
        assert_eq!(runner.commands.lock().unwrap().len(), 2);
    }
}

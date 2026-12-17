use std::{
    ffi::OsStr,
    fmt,
    io::{self, Read},
    os::{fd::OwnedFd, unix::net::UnixStream},
    process::{Command, Stdio},
    sync::mpsc,
    thread,
    time::{Duration, Instant},
};

#[derive(Debug)]
pub enum Error {
    Io(io::Error),
    Timeout,
    Exit(Option<i32>),
    OutputTooLarge,
    InvalidResponse,
    MissingTarget,
    Slow,
}

impl fmt::Display for Error {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Io(err) => write!(f, "{err}"),
            Self::Timeout => f.write_str("タイムアウト"),
            Self::Exit(Some(code)) => write!(f, "終了コード {code}"),
            Self::Exit(None) => f.write_str("異常終了"),
            Self::OutputTooLarge => f.write_str("出力が大きすぎます"),
            Self::InvalidResponse => f.write_str("応答を読み取れません"),
            Self::MissingTarget => f.write_str("移動先がありません"),
            Self::Slow => f.write_str("応答が遅れています"),
        }
    }
}

impl From<io::Error> for Error {
    fn from(value: io::Error) -> Self {
        Self::Io(value)
    }
}

pub struct Output {
    pub bytes: Vec<u8>,
    pub elapsed: Duration,
}

#[derive(Debug, PartialEq, Eq)]
pub enum Completion {
    Finished,
    Running,
}

pub trait CommandRunner: Send + Sync {
    fn run(&self, program: &OsStr, args: &[&OsStr], timeout: Duration) -> Result<Output, Error>;
    fn start(&self, program: &OsStr, args: &[&OsStr], wait: Duration) -> Result<Completion, Error>;
}

pub fn run(
    runner: &dyn CommandRunner,
    program: &str,
    args: &[&str],
    timeout: u64,
) -> Result<Output, Error> {
    let args: Vec<_> = args.iter().map(OsStr::new).collect();
    runner.run(OsStr::new(program), &args, Duration::from_secs(timeout))
}

pub struct SystemRunner;

impl CommandRunner for SystemRunner {
    fn run(&self, program: &OsStr, args: &[&OsStr], timeout: Duration) -> Result<Output, Error> {
        let (mut output, writer) = UnixStream::pair()?;
        output.set_nonblocking(true)?;
        let mut child = Command::new(program)
            .args(args)
            .stdin(Stdio::null())
            .stdout(OwnedFd::from(writer))
            .stderr(Stdio::null())
            .spawn()?;
        let started = Instant::now();
        let mut bytes = Vec::new();
        let status = loop {
            let result = child.try_wait().map_err(Error::Io).and_then(|status| {
                read_available(&mut output, &mut bytes, started, timeout)?;
                if status.is_none() && started.elapsed() >= timeout {
                    return Err(Error::Timeout);
                }
                Ok(status)
            });
            match result {
                Ok(Some(status)) => break status,
                Ok(None) => thread::sleep(Duration::from_millis(10)),
                Err(error) => {
                    let _ = child.kill();
                    let _ = child.wait();
                    return Err(error);
                }
            }
        };
        let elapsed = started.elapsed();
        if !status.success() {
            return Err(Error::Exit(status.code()));
        }
        Ok(Output { bytes, elapsed })
    }

    fn start(&self, program: &OsStr, args: &[&OsStr], wait: Duration) -> Result<Completion, Error> {
        let mut child = Command::new(program)
            .args(args)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()?;
        let (finished, result) = mpsc::channel();
        thread::spawn(move || {
            let _ = finished.send(child.wait());
        });
        match result.recv_timeout(wait) {
            Ok(Ok(status)) if status.success() => Ok(Completion::Finished),
            Ok(Ok(status)) => Err(Error::Exit(status.code())),
            Ok(Err(error)) => Err(error.into()),
            Err(mpsc::RecvTimeoutError::Timeout) => Ok(Completion::Running),
            Err(mpsc::RecvTimeoutError::Disconnected) => {
                Err(io::Error::other("Could not wait for the child process").into())
            }
        }
    }
}

fn read_available(
    output: &mut UnixStream,
    bytes: &mut Vec<u8>,
    started: Instant,
    timeout: Duration,
) -> Result<(), Error> {
    const MAX_OUTPUT: usize = 32 * 1024 * 1024;
    let mut buffer = [0; 8192];
    loop {
        match output.read(&mut buffer) {
            Ok(0) => return Ok(()),
            Ok(read) => {
                if bytes.len() + read > MAX_OUTPUT {
                    return Err(Error::OutputTooLarge);
                }
                bytes.extend_from_slice(&buffer[..read]);
                if started.elapsed() >= timeout {
                    return Err(Error::Timeout);
                }
            }
            Err(error) if error.kind() == io::ErrorKind::WouldBlock => return Ok(()),
            Err(error)
                if error.kind() == io::ErrorKind::Interrupted && started.elapsed() < timeout => {}
            Err(error) => return Err(Error::Io(error)),
        }
    }
}

#[cfg(test)]
pub mod tests {
    use super::*;
    use std::{collections::VecDeque, sync::Mutex};

    #[derive(Default)]
    pub struct Fake {
        replies: Mutex<VecDeque<Result<Output, Error>>>,
        pub commands: Mutex<Vec<Vec<String>>>,
        pub starts: Mutex<Vec<Vec<String>>>,
    }

    impl Fake {
        pub fn push(&self, result: Result<&str, Error>) {
            self.push_with_latency(result, Duration::ZERO);
        }

        pub fn push_with_latency(&self, result: Result<&str, Error>, elapsed: Duration) {
            self.replies
                .lock()
                .unwrap()
                .push_back(result.map(|text| Output {
                    bytes: text.as_bytes().to_vec(),
                    elapsed,
                }));
        }
    }

    impl CommandRunner for Fake {
        fn run(
            &self,
            program: &OsStr,
            args: &[&OsStr],
            _timeout: Duration,
        ) -> Result<Output, Error> {
            self.commands
                .lock()
                .unwrap()
                .push(invocation(program, args));
            self.replies
                .lock()
                .unwrap()
                .pop_front()
                .expect("unscripted command")
        }
        fn start(
            &self,
            program: &OsStr,
            args: &[&OsStr],
            wait: Duration,
        ) -> Result<Completion, Error> {
            self.starts.lock().unwrap().push(invocation(program, args));
            self.replies
                .lock()
                .unwrap()
                .pop_front()
                .expect("unscripted command")
                .map(|out| {
                    if out.elapsed > wait {
                        Completion::Running
                    } else {
                        Completion::Finished
                    }
                })
        }
    }

    fn invocation(program: &OsStr, args: &[&OsStr]) -> Vec<String> {
        std::iter::once(program)
            .chain(args.iter().copied())
            .map(|arg| arg.to_string_lossy().into_owned())
            .collect()
    }

    #[test]
    fn system_runner_captures_output_and_stops_at_timeout() {
        assert_eq!(
            run(&SystemRunner, "printf", &["test"], 1).unwrap().bytes,
            b"test"
        );
        let result = SystemRunner.run(
            OsStr::new("sleep"),
            &[OsStr::new("5")],
            Duration::from_millis(40),
        );
        assert!(matches!(result, Err(Error::Timeout)));
    }
    #[test]
    fn system_runner_allows_a_late_helper_to_finish_and_clear_its_marker() {
        let files = crate::test_support::Temp::new();
        let busy = files.path().join("view-busy");
        let release = files.path().join("release");
        let done = files.path().join("finished");
        let command = r#"
            trap 'rm -f "$1"' EXIT
            : > "$1"
            n=0
            while [ ! -f "$2" ] && [ "$n" -lt 100 ]; do
                n=$((n+1))
                sleep 0.03
            done
            [ -f "$2" ] && : > "$3"
        "#;
        let args = [
            OsStr::new("-c"),
            OsStr::new(command),
            OsStr::new("test"),
            busy.as_os_str(),
            release.as_os_str(),
            done.as_os_str(),
        ];
        let outcome = SystemRunner.start(OsStr::new("/bin/sh"), &args, Duration::from_millis(50));
        assert_eq!(outcome.unwrap(), Completion::Running);
        assert!(!done.exists());
        std::fs::write(&release, "").unwrap();
        let deadline = Instant::now() + Duration::from_secs(3);
        while !done.exists() || busy.exists() {
            assert!(
                Instant::now() < deadline,
                "helper failed to finish its cleanup"
            );
            thread::sleep(Duration::from_millis(10));
        }
        assert_eq!(
            SystemRunner
                .start(
                    OsStr::new("/bin/sh"),
                    &[OsStr::new("-c"), OsStr::new("exit 0")],
                    Duration::from_secs(2)
                )
                .unwrap(),
            Completion::Finished
        );
        assert!(matches!(
            SystemRunner.start(
                OsStr::new("/bin/sh"),
                &[OsStr::new("-c"), OsStr::new("exit 12")],
                Duration::from_secs(2)
            ),
            Err(Error::Exit(Some(12)))
        ));
    }
}

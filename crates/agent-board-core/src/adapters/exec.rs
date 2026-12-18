use crate::sync::recover;
use serde_json::{Map, Value};
use std::collections::BTreeMap;
use std::fmt;
use std::fs::{self, File};
use std::io::{self, Read, Write};
use std::panic::{AssertUnwindSafe, catch_unwind, resume_unwind};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::{Arc, Mutex, mpsc};
use std::thread;
use std::time::{Duration, Instant};

pub const COMMAND_TIMEOUT: u64 = 8_000;
pub const GH_TIMEOUT: u64 = 20_000;
pub const SOURCE_TIMEOUT: u64 = 20_000;
pub const GITHUB_SOURCE_TIMEOUT: u64 = 30_000;
pub const MAX_BUFFER: usize = 32 * 1024 * 1024;

#[derive(Clone, Debug, PartialEq)]
pub enum ExitCode {
    Number(i32),
    Name(String),
}

impl fmt::Display for ExitCode {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Number(code) => code.fmt(f),
            Self::Name(name) => name.fmt(f),
        }
    }
}

#[derive(Clone, Debug, PartialEq)]
pub enum AdapterError {
    Timeout(String),
    SendOutcomeUnknown(String),
    OrcaSend(String),
    TaktMcp(String),
    Command {
        file: String,
        code: Option<ExitCode>,
        stdout: Option<String>,
    },
    Json(String),
    UnsafeTaktPath(PathBuf),
    Invalid(&'static str),
    InvalidLedgerFields,
    InvalidLauncherFields,
    Host(String),
    Io(String),
}

impl AdapterError {
    pub fn name(&self) -> &'static str {
        match self {
            Self::SendOutcomeUnknown(_) => "SendOutcomeUnknownError",
            Self::OrcaSend(_) => "OrcaSendError",
            Self::TaktMcp(_) => "TaktMcpError",
            Self::Timeout(_) => "AdapterTimeoutError",
            Self::Command { .. } => "CommandFailedError",
            Self::Json(_) => "JsonParseError",
            Self::UnsafeTaktPath(_) => "UnsafeTaktPathError",
            Self::InvalidLedgerFields => "InvalidLedgerFieldsError",
            Self::InvalidLauncherFields => "InvalidLauncherFieldsError",
            _ => "Error",
        }
    }
}

impl fmt::Display for AdapterError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Timeout(source) => write!(f, "{source} timed out"),
            Self::Command { file, code, .. } => match code {
                Some(code) => write!(f, "{file} failed ({code})"),
                None => write!(f, "{file} failed (no exit code)"),
            },
            Self::Json(source) => write!(f, "{source} returned invalid JSON"),
            Self::UnsafeTaktPath(path) => {
                write!(f, "TAKT path is a symbolic link: {}", path.display())
            }
            Self::Invalid(message) => f.write_str(message),
            Self::InvalidLedgerFields => f.write_str("Task ledger has missing or invalid fields"),
            Self::InvalidLauncherFields => {
                f.write_str("TAKT launcher record has missing or invalid fields")
            }
            Self::Host(message)
            | Self::Io(message)
            | Self::SendOutcomeUnknown(message)
            | Self::OrcaSend(message)
            | Self::TaktMcp(message) => f.write_str(message),
        }
    }
}
impl std::error::Error for AdapterError {}
impl From<io::Error> for AdapterError {
    fn from(error: io::Error) -> Self {
        Self::Io(error.to_string())
    }
}

pub type AdapterResult<T> = Result<T, AdapterError>;

#[derive(Clone, Debug, PartialEq)]
pub struct CommandOptions {
    pub cwd: Option<PathBuf>,
    pub timeout_ms: u64,
    pub env: BTreeMap<String, String>,
    pub stdout_to_file: bool,
}
impl CommandOptions {
    pub fn timed(timeout_ms: u64) -> Self {
        Self {
            cwd: None,
            timeout_ms,
            env: BTreeMap::new(),
            stdout_to_file: false,
        }
    }
    pub fn in_dir(timeout_ms: u64, path: &Path) -> Self {
        Self {
            cwd: Some(path.to_owned()),
            ..Self::timed(timeout_ms)
        }
    }
}
pub type CommandCompletion = Box<dyn FnOnce(AdapterResult<String>) + Send>;

pub trait CommandRunner: Send + Sync {
    fn start(
        &self,
        file: &str,
        args: &[&str],
        options: &CommandOptions,
        complete: CommandCompletion,
    );

    fn spawn_piped(
        &self,
        _file: &str,
        _args: &[&str],
        _cwd: &Path,
    ) -> AdapterResult<Box<dyn PipedProcess>> {
        Err(AdapterError::Invalid(
            "Command runner does not support piped processes",
        ))
    }

    fn run(&self, file: &str, args: &[&str], options: &CommandOptions) -> AdapterResult<String> {
        let (sender, receiver) = mpsc::channel();
        self.start(
            file,
            args,
            options,
            Box::new(move |result| {
                let _ = sender.send(result);
            }),
        );
        receiver
            .recv()
            .map_err(|_| AdapterError::Invalid("Command runner stopped unexpectedly"))?
    }
}

/// A subprocess with piped input and output. Dropping it stops and reaps the child.
pub trait PipedProcess {
    fn write(&mut self, line: String, deadline: Instant) -> AdapterResult<()>;
    fn read(&mut self, deadline: Instant) -> AdapterResult<Vec<u8>>;
}

type PipeWrite = (String, mpsc::Sender<io::Result<()>>);

struct SystemPipedProcess {
    name: String,
    child: Child,
    writes: mpsc::Sender<PipeWrite>,
    reads: mpsc::Receiver<io::Result<Vec<u8>>>,
}

fn spawn_piped(file: &str, args: &[&str], cwd: &Path) -> AdapterResult<Box<dyn PipedProcess>> {
    let mut child = Command::new(file)
        .args(args)
        .current_dir(cwd)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|error| {
            AdapterError::Io(format!(
                "spawn {file} {}",
                match error.kind() {
                    io::ErrorKind::NotFound => "ENOENT",
                    io::ErrorKind::PermissionDenied => "EACCES",
                    _ => return AdapterError::Io(error.to_string()),
                }
            ))
        })?;
    let mut stdin = child.stdin.take().expect("piped stdin");
    let mut stdout = child.stdout.take().expect("piped stdout");
    let (writes, incoming) = mpsc::channel::<PipeWrite>();
    thread::spawn(move || {
        for (line, complete) in incoming {
            let result = stdin.write_all(line.as_bytes());
            let failed = result.is_err();
            let _ = complete.send(result);
            if failed {
                break;
            }
        }
    });
    let (outgoing, reads) = mpsc::sync_channel(1);
    thread::spawn(move || {
        let mut chunk = [0; 8192];
        loop {
            let value = match stdout.read(&mut chunk) {
                Ok(0) => break,
                Ok(size) => Ok(chunk[..size].to_vec()),
                Err(error) if error.kind() == io::ErrorKind::Interrupted => continue,
                Err(error) => Err(error),
            };
            let failed = value.is_err();
            if outgoing.send(value).is_err() || failed {
                break;
            }
        }
    });
    Ok(Box::new(SystemPipedProcess {
        name: file.into(),
        child,
        writes,
        reads,
    }))
}

impl SystemPipedProcess {
    fn closed(&mut self, deadline: Instant) -> AdapterError {
        use std::os::unix::process::ExitStatusExt;
        loop {
            match self.child.try_wait() {
                Ok(Some(status)) => {
                    let code = status
                        .code()
                        .map(|code| code.to_string())
                        .unwrap_or_else(|| match status.signal() {
                            Some(1) => "SIGHUP".into(),
                            Some(2) => "SIGINT".into(),
                            Some(9) => "SIGKILL".into(),
                            Some(15) => "SIGTERM".into(),
                            _ => "null".into(),
                        });
                    return AdapterError::Io(format!("{} closed ({code})", self.name));
                }
                Ok(None) if Instant::now() < deadline => thread::sleep(Duration::from_millis(2)),
                Ok(None) => return AdapterError::Timeout(self.name.clone()),
                Err(error) => return error.into(),
            }
        }
    }
}

impl PipedProcess for SystemPipedProcess {
    fn write(&mut self, line: String, deadline: Instant) -> AdapterResult<()> {
        let (complete, result) = mpsc::channel();
        if self.writes.send((line, complete)).is_err() {
            return Err(self.closed(deadline));
        }
        match result.recv_timeout(deadline.saturating_duration_since(Instant::now())) {
            Ok(result) => result.map_err(Into::into),
            Err(mpsc::RecvTimeoutError::Timeout) => Err(AdapterError::Timeout(self.name.clone())),
            Err(mpsc::RecvTimeoutError::Disconnected) => Err(self.closed(deadline)),
        }
    }

    fn read(&mut self, deadline: Instant) -> AdapterResult<Vec<u8>> {
        match self
            .reads
            .recv_timeout(deadline.saturating_duration_since(Instant::now()))
        {
            Ok(result) => result.map_err(Into::into),
            Err(mpsc::RecvTimeoutError::Timeout) => Err(AdapterError::Timeout(self.name.clone())),
            Err(mpsc::RecvTimeoutError::Disconnected) => Err(self.closed(deadline)),
        }
    }
}

impl Drop for SystemPipedProcess {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

pub struct SystemRunner;

struct TempOutput(PathBuf);
impl Drop for TempOutput {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

#[derive(Default)]
struct Captured {
    bytes: Vec<u8>,
    overflow: bool,
}

type Capture = (
    Arc<std::sync::Mutex<Captured>>,
    thread::JoinHandle<io::Result<()>>,
);

fn capture(mut stream: impl Read + Send + 'static) -> Capture {
    let captured = Arc::new(std::sync::Mutex::new(Captured::default()));
    let copy = Arc::clone(&captured);
    let thread = thread::spawn(move || {
        let mut chunk = [0; 8192];
        loop {
            let read = stream.read(&mut chunk)?;
            if read == 0 {
                return Ok(());
            }
            let mut captured = recover(copy.lock());
            let available = MAX_BUFFER - captured.bytes.len();
            captured
                .bytes
                .extend_from_slice(&chunk[..read.min(available)]);
            if read > available {
                captured.overflow = true;
                return Ok(());
            }
        }
    });
    (captured, thread)
}

impl CommandRunner for SystemRunner {
    fn spawn_piped(
        &self,
        file: &str,
        args: &[&str],
        cwd: &Path,
    ) -> AdapterResult<Box<dyn PipedProcess>> {
        spawn_piped(file, args, cwd)
    }

    fn start(
        &self,
        file: &str,
        args: &[&str],
        options: &CommandOptions,
        complete: CommandCompletion,
    ) {
        let (mut child, temp) = match spawn(file, args, options) {
            Ok(process) => process,
            Err(error) => {
                complete(Err(error));
                return;
            }
        };
        let file = file.to_owned();
        let deadline = Instant::now() + Duration::from_millis(options.timeout_ms);
        thread::spawn(move || complete(wait(&file, &mut child, temp, deadline)));
    }
}

fn spawn(
    file: &str,
    args: &[&str],
    options: &CommandOptions,
) -> AdapterResult<(std::process::Child, Option<TempOutput>)> {
    let mut command = Command::new(file);
    command.args(args).envs(&options.env).stdin(Stdio::null());
    if let Some(path) = &options.cwd {
        command.current_dir(path);
    }
    let temp = if options.stdout_to_file {
        let temp = TempOutput(super::files::private_temp_dir(&std::env::temp_dir())?);
        command
            .stdout(File::create(temp.0.join("stdout"))?)
            .stderr(Stdio::null());
        Some(temp)
    } else {
        command.stdout(Stdio::piped()).stderr(Stdio::piped());
        None
    };
    let child = command.spawn().map_err(|error| AdapterError::Command {
        file: file.into(),
        code: if options.stdout_to_file {
            None
        } else {
            Some(ExitCode::Name(
                match error.kind() {
                    io::ErrorKind::NotFound => "ENOENT",
                    io::ErrorKind::PermissionDenied => "EACCES",
                    _ => "UNKNOWN",
                }
                .into(),
            ))
        },
        stdout: (!options.stdout_to_file).then(String::new),
    })?;
    Ok((child, temp))
}

fn wait(
    file: &str,
    child: &mut std::process::Child,
    temp: Option<TempOutput>,
    deadline: Instant,
) -> AdapterResult<String> {
    let stdout = child.stdout.take().map(capture);
    let stderr = child.stderr.take().map(capture);
    let mut status = None;
    loop {
        let overflow = || {
            stdout
                .iter()
                .chain(stderr.iter())
                .any(|(output, _)| recover(output.lock()).overflow)
        };
        if overflow() || Instant::now() >= deadline {
            let _ = child.kill();
            let _ = child.wait();
            return if overflow() {
                let stdout = stdout.as_ref().map(|(output, _)| {
                    String::from_utf8_lossy(&recover(output.lock()).bytes).into_owned()
                });
                Err(AdapterError::Command {
                    file: file.into(),
                    code: Some(ExitCode::Name("ERR_CHILD_PROCESS_STDIO_MAXBUFFER".into())),
                    stdout,
                })
            } else {
                Err(AdapterError::Timeout(file.into()))
            };
        }
        if status.is_none() {
            status = child.try_wait()?;
        }
        if let Some(status) = status
            && stdout
                .iter()
                .chain(stderr.iter())
                .all(|(_, thread)| thread.is_finished())
        {
            if overflow() {
                continue;
            }
            if let Some((_, thread)) = stderr {
                thread.join().expect("stderr reader panicked")?;
            }
            let bytes = match (temp, stdout) {
                (Some(temp), _) => fs::read(temp.0.join("stdout"))?,
                (_, Some((output, thread))) => {
                    thread.join().expect("stdout reader panicked")?;
                    std::mem::take(&mut recover(output.lock()).bytes)
                }
                _ => unreachable!("stdout is captured by file or pipe"),
            };
            let output = String::from_utf8_lossy(&bytes).into_owned();
            return if status.success() {
                Ok(output)
            } else {
                Err(AdapterError::Command {
                    file: file.into(),
                    code: status.code().map(ExitCode::Number),
                    stdout: Some(output),
                })
            };
        }
        thread::sleep(Duration::from_millis(2));
    }
}

pub(crate) struct Source<T> {
    receiver: mpsc::Receiver<thread::Result<AdapterResult<T>>>,
}
impl<T: Send + 'static> Source<T> {
    pub(crate) fn start(
        name: &'static str,
        timeout_ms: u64,
        read: impl FnOnce() -> AdapterResult<T> + Send + 'static,
    ) -> Self {
        Self::start_recording(name, timeout_ms, read, |_| {}, |_| {})
    }

    pub(crate) fn start_recording(
        name: &'static str,
        timeout_ms: u64,
        read: impl FnOnce() -> AdapterResult<T> + Send + 'static,
        record: impl FnOnce(&AdapterResult<T>) + Send + 'static,
        on_late: impl FnOnce(T) + Send + 'static,
    ) -> Self {
        let (sender, receiver) = mpsc::channel();
        let (done, wait) = mpsc::channel::<()>();
        let deadline = Instant::now() + Duration::from_millis(timeout_ms);
        let publish = Arc::new(Mutex::new(Some(
            move |result: thread::Result<AdapterResult<T>>| {
                let result = catch_unwind(AssertUnwindSafe(|| {
                    if let Ok(result) = &result {
                        record(result);
                    }
                    result
                }))
                .and_then(|result| result);
                let _ = sender.send(result);
            },
        )));
        let watchdog = Arc::clone(&publish);
        thread::spawn(move || {
            let error = match wait.recv_timeout(deadline.saturating_duration_since(Instant::now()))
            {
                Ok(()) => return,
                Err(mpsc::RecvTimeoutError::Timeout) => AdapterError::Timeout(name.into()),
                Err(mpsc::RecvTimeoutError::Disconnected) => {
                    AdapterError::Invalid("Source stopped unexpectedly")
                }
            };
            if let Some(publish) = recover(watchdog.lock()).take() {
                publish(Ok(Err(error)));
            }
        });
        thread::spawn(move || {
            let result = catch_unwind(AssertUnwindSafe(read));
            {
                let mut pending = recover(publish.lock());
                if let Some(publish) = pending.take() {
                    if Instant::now() < deadline {
                        publish(result);
                        let _ = done.send(());
                        return;
                    }
                    publish(Ok(Err(AdapterError::Timeout(name.into()))));
                }
            }
            let _ = done.send(());
            if let Ok(Ok(value)) = result {
                on_late(value);
            }
        });
        Self { receiver }
    }
    pub(crate) fn finish(self) -> AdapterResult<T> {
        match self.receiver.recv() {
            Ok(Ok(result)) => result,
            Ok(Err(panic)) => resume_unwind(panic),
            Err(_) => Err(AdapterError::Invalid("Source stopped unexpectedly")),
        }
    }
}

pub(crate) fn parse_json(text: &str, source: &str) -> AdapterResult<Value> {
    serde_json::from_str(text).map_err(|_| AdapterError::Json(source.into()))
}
pub(crate) fn record(value: &Value) -> AdapterResult<&Map<String, Value>> {
    value
        .as_object()
        .ok_or(AdapterError::Invalid("Expected a JSON object"))
}
pub(crate) fn array(value: &Value) -> AdapterResult<&[Value]> {
    value
        .as_array()
        .map(Vec::as_slice)
        .ok_or(AdapterError::Invalid("Expected a JSON array"))
}
pub(crate) fn string(value: &Value) -> AdapterResult<&str> {
    value
        .as_str()
        .ok_or(AdapterError::Invalid("Expected a string"))
}
pub(crate) fn optional_string(value: &Value) -> AdapterResult<Option<String>> {
    if value.is_null() {
        Ok(None)
    } else {
        string(value).map(|value| Some(value.into()))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_piped_process_exchanges_lines_and_is_reaped_when_dropped() {
        let directory = std::env::temp_dir();
        let deadline = Instant::now() + Duration::from_secs(3);
        let mut child = SystemRunner
            .spawn_piped(
                "/bin/sh",
                &[
                    "-c",
                    r#"IFS= read -r line; printf '%s\n%s\n' "$$" "$line"; read -r ignored"#,
                ],
                &directory,
            )
            .unwrap();
        child.write("request body\n".into(), deadline).unwrap();

        let mut output = Vec::new();
        while output.iter().filter(|&&byte| byte == b'\n').count() < 2 {
            output.extend(child.read(deadline).unwrap());
        }
        let output = std::str::from_utf8(&output).unwrap();
        let (pid, reply) = output.split_once('\n').unwrap();
        assert_eq!(reply, "request body\n");
        assert!(pid.parse::<u32>().is_ok());

        drop(child);
        assert!(
            !Command::new("/bin/kill")
                .args(["-0", pid])
                .output()
                .unwrap()
                .status
                .success()
        );
    }

    #[test]
    fn time_limits_are_independent() {
        assert_eq!(
            (
                COMMAND_TIMEOUT,
                GH_TIMEOUT,
                SOURCE_TIMEOUT,
                GITHUB_SOURCE_TIMEOUT
            ),
            (8000, 20000, 20000, 30000)
        );
    }

    #[test]
    fn file_capture_reports_a_missing_program_without_an_exit_code() {
        let temp = super::super::files::private_temp_dir(&std::env::temp_dir()).unwrap();
        let file = temp.join("missing");
        let mut options = CommandOptions::in_dir(COMMAND_TIMEOUT, &temp);
        options.stdout_to_file = true;
        let file = file.to_str().unwrap();
        assert_eq!(
            SystemRunner.run(file, &[], &options),
            Err(AdapterError::Command {
                file: file.into(),
                code: None,
                stdout: None,
            })
        );
        std::fs::remove_dir_all(temp).unwrap();
    }

    #[test]
    fn output_limit_and_source_timeout() {
        let (captured, reader) = capture(io::repeat(b'a'));
        reader.join().unwrap().unwrap();
        assert_eq!(recover(captured.lock()).bytes.len(), MAX_BUFFER);
        assert!(recover(captured.lock()).overflow);
        assert_eq!(
            Source::start("test", 100, || Ok("ready")).finish(),
            Ok("ready")
        );
        let (release, blocked) = mpsc::channel();
        let (report, reports) = mpsc::channel();
        let (late, late_results) = mpsc::channel();
        let source = Source::start_recording(
            "test",
            20,
            move || Ok(blocked.recv().unwrap()),
            move |result| report.send(result.clone()).unwrap(),
            move |value| late.send(value).unwrap(),
        );
        let timeout = Err(AdapterError::Timeout("test".into()));
        assert_eq!(
            reports.recv_timeout(Duration::from_secs(5)).unwrap(),
            timeout
        );
        assert_eq!(source.finish(), timeout);
        release.send("late").unwrap();
        assert_eq!(
            late_results.recv_timeout(Duration::from_secs(5)).unwrap(),
            "late"
        );
        assert!(reports.try_recv().is_err());
    }
}

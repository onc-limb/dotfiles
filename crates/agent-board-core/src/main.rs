use agent_board_core::{BoardOptions, serve::serve};
use std::{env, io, process::ExitCode};

fn main() -> ExitCode {
    let mut args = env::args_os().skip(1);
    if args.next().as_deref() != Some(std::ffi::OsStr::new("serve")) || args.next().is_some() {
        eprintln!("Usage: agent-board-core serve");
        return ExitCode::from(2);
    }
    let Some(home) = env::home_dir() else {
        eprintln!("HOME is unavailable");
        return ExitCode::from(2);
    };
    let mut options = BoardOptions::new(home);
    options.ledger_dir = env::var("AGENT_BOARD_LEDGER_DIR").ok();
    options.launcher_dir = env::var("AGENT_BOARD_TAKT_LAUNCHER_DIR").ok();
    if let Some(value) = env::var_os("AGENT_BOARD_SOURCE_TIMEOUT_MS") {
        let Some(milliseconds) = value
            .to_str()
            .and_then(|value| value.parse::<u32>().ok())
            .filter(|time| *time > 0)
        else {
            eprintln!("AGENT_BOARD_SOURCE_TIMEOUT_MS must be a positive integer");
            return ExitCode::from(2);
        };
        options.source_timeout_ms = u64::from(milliseconds);
    }
    match serve(io::stdin().lock(), io::stdout(), options) {
        Ok(()) => ExitCode::SUCCESS,
        Err(error) => {
            eprintln!("{error}");
            ExitCode::FAILURE
        }
    }
}

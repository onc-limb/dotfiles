mod agent;
mod app;
mod args;
mod backend;
mod chat;
mod detect;
mod drawer;
mod exec;
mod gh;
mod git;
mod json;
mod keys;
mod layout;
mod markdown;
mod palette;
mod sha256;
mod state;
mod takt;
#[cfg(test)]
mod test_support;
mod tile_memory;
mod tiles;
mod time;
mod transcript;
mod transcript_reader;
mod view;
mod worker;

use crate::{
    app::App,
    args::Args,
    backend::{Backend, Paths, orca::Orca, wezterm::Wezterm},
    detect::Kind,
    exec::SystemRunner,
    keys::Action,
    takt::Takt,
};
use ratatui::{
    Terminal,
    backend::CrosstermBackend,
    crossterm::{
        cursor::Show,
        event::{self, DisableMouseCapture, EnableMouseCapture},
        execute,
        terminal::{EnterAlternateScreen, LeaveAlternateScreen, disable_raw_mode, enable_raw_mode},
    },
};
use std::{
    env, io, panic,
    path::PathBuf,
    process::ExitCode,
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    },
    time::{Duration, Instant},
};

fn main() -> ExitCode {
    match run() {
        Ok(()) => ExitCode::SUCCESS,
        Err((code, reason)) => {
            eprintln!("agent-dashboard: {reason}");
            ExitCode::from(code)
        }
    }
}

fn run() -> Result<(), (u8, Box<dyn std::fmt::Display>)> {
    let unusable = |reason: &'static str| (2, Box::new(reason) as Box<dyn std::fmt::Display>);
    let io_error = |error: io::Error| (1, Box::new(error) as Box<dyn std::fmt::Display>);
    let args = Args::parse(env::args_os().skip(1)).map_err(unusable)?;
    let pane = env::var("WEZTERM_PANE")
        .ok()
        .filter(|value| !value.is_empty());
    let orca_pane = env::var_os("ORCA_PANE_KEY").is_some_and(|value| !value.is_empty());
    let orca_tree = env::var("ORCA_WORKTREE_ID")
        .ok()
        .filter(|value| !value.is_empty());
    let kind = detect::detect(args.backend, pane.is_some(), orca_pane, orca_tree.is_some())
        .ok_or_else(|| {
            unusable("WEZTERM_PANE、ORCA_PANE_KEY、ORCA_WORKTREE_ID または --backend が必要です")
        })?;
    args.validate(kind).map_err(unusable)?;
    let home = env::var_os("HOME")
        .map(PathBuf::from)
        .filter(|path| path.is_absolute())
        .ok_or_else(|| unusable("HOME の絶対パスが必要です"))?;
    let state = home.join(".local/state");
    let paths = Paths {
        home: home.clone(),
        state: state.clone(),
    };
    let (backend, label): (Box<dyn Backend>, _) = match kind {
        Kind::Wezterm => {
            let bin_dir = match env::var_os("AGENT_DASHBOARD_BIN_DIR") {
                Some(path) => path.into(),
                None => PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../bin"),
            };
            (
                Box::new(Wezterm::new(
                    pane.and_then(|pane| pane.parse().ok()),
                    bin_dir,
                    paths,
                )),
                "WezTerm",
            )
        }
        Kind::Orca => (
            Box::new(Orca::new(
                paths,
                args.root,
                orca_tree,
                env::current_dir().map_err(io_error)?,
            )),
            "Orca",
        ),
    };
    let takt = Takt::new(
        home,
        env::var("AGENT_DASHBOARD_TAKT_GLOBS").ok(),
        env::var("AGENT_DASHBOARD_TAKT_RUN_GLOBS").ok(),
    );
    let terminal_state = TerminalState::enter().map_err(io_error)?;
    let mut terminal = Terminal::new(CrosstermBackend::new(io::stdout())).map_err(io_error)?;
    let worker = worker::start(backend, label, Arc::new(SystemRunner), state.clone(), takt);
    let mut app = App::new(&state);
    let mut geometry = app::Geometry::default();
    let mut drawn_at = None;

    while terminal_state.0.load(Ordering::Acquire) {
        let now = time::now();
        for update in worker.updates.try_iter() {
            drawn_at = None;
            if let Some(memory) = app.update(update, now) {
                let _ = worker.memory.send(memory);
            }
        }
        if drawn_at != Some(now) {
            terminal
                .draw(|frame| geometry = view::draw(frame, &mut app, now))
                .map_err(io_error)?;
            drawn_at = Some(now);
        }
        if !event::poll(Duration::from_millis(100)).map_err(io_error)? {
            continue;
        }
        let event = event::read().map_err(io_error)?;
        if matches!(event, event::Event::Resize(_, _)) {
            drawn_at = None;
        }
        let Some(action) = keys::interpret(event) else {
            continue;
        };
        if action == Action::Quit {
            break;
        }
        drawn_at = None;
        match app.action(action, &geometry, Instant::now(), now) {
            Some(app::Effect::Request(request)) => {
                if let Err(error) = worker.request.try_send(request) {
                    app.notice = Some(format!("ダッシュボード: {error}"));
                }
            }
            Some(app::Effect::SaveMemory(view, memory)) => {
                let _ = worker.memory.send((view, memory));
            }
            None => {}
        }
    }
    drop(terminal_state);
    worker.finish_memory();
    Ok(())
}

struct TerminalState(Arc<AtomicBool>);

impl TerminalState {
    fn enter() -> io::Result<Self> {
        let state = Self(Arc::new(AtomicBool::new(true)));
        let active = state.0.clone();
        let parent = panic::take_hook();
        panic::set_hook(Box::new(move |info| {
            Self::restore(&active);
            parent(info);
        }));
        enable_raw_mode()?;
        execute!(io::stdout(), EnterAlternateScreen, EnableMouseCapture)?;
        Ok(state)
    }

    fn restore(active: &AtomicBool) {
        if active.swap(false, Ordering::AcqRel) {
            let _ = disable_raw_mode();
            let _ = execute!(
                io::stdout(),
                DisableMouseCapture,
                LeaveAlternateScreen,
                Show
            );
        }
    }
}

impl Drop for TerminalState {
    fn drop(&mut self) {
        Self::restore(&self.0);
    }
}

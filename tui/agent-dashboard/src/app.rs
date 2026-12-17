use crate::{
    agent::{Agent, Profile},
    chat::Anchor,
    drawer::{Drawer, Row, Selection},
    keys::Action,
    state::State,
    tile_memory::TileMemory,
    tiles::{self, Memory},
    worker::{Enrichment, Request, Snapshot, Update},
};
use ratatui::layout::{Position, Rect};
use std::{
    collections::HashMap,
    path::Path,
    time::{Duration, Instant},
};

#[derive(Default)]
pub struct Scroll {
    anchor: Option<Anchor>,
    pub new_messages: bool,
}

impl Scroll {
    pub fn visible_top(&self, rows: &[Option<Anchor>], height: usize) -> usize {
        let bottom = rows.len().saturating_sub(height);
        let Some(anchor) = self.anchor else {
            return bottom;
        };
        rows.iter()
            .position(|row| *row == Some(anchor))
            .or_else(|| {
                rows.iter()
                    .position(|row| row.is_some_and(|row| row.serial == anchor.serial))
            })
            .unwrap_or_default()
            .min(bottom)
    }

    fn move_to(&mut self, top: usize, rows: &[Option<Anchor>], bottom: usize) {
        self.anchor = if top < bottom { rows[top] } else { None };
        if self.anchor.is_none() {
            self.new_messages = false;
        }
    }
}

pub struct TileGeometry {
    pub id: String,
    pub area: Rect,
    pub rows: Vec<Option<Anchor>>,
    pub height: usize,
}

#[derive(Default)]
pub struct Geometry {
    pub tiles: Vec<TileGeometry>,
}

pub enum Effect {
    Request(Request),
    SaveMemory(String, Memory),
}

pub struct App {
    pub snapshot: Snapshot,
    pub details: Enrichment,
    pub tiles: Vec<(u8, String)>,
    pub selected: Option<String>,
    pub profile: Profile,
    pub drawer: Option<Selection>,
    pub rows: Drawer,
    pub full: bool,
    pub help: bool,
    pub left: usize,
    pub scroll: HashMap<String, Scroll>,
    pub notice: Option<String>,
    memory: HashMap<String, Memory>,
    storage: TileMemory,
    click: Option<(String, Instant)>,
}

impl App {
    pub fn new(state: &Path) -> Self {
        Self {
            snapshot: Snapshot::default(),
            details: Enrichment::default(),
            tiles: Vec::new(),
            selected: None,
            profile: Profile::All,
            drawer: None,
            rows: Drawer::default(),
            full: false,
            help: false,
            left: 0,
            scroll: HashMap::new(),
            notice: None,
            memory: HashMap::new(),
            storage: TileMemory::new(state),
            click: None,
        }
    }

    pub fn update(&mut self, update: Update, now: u64) -> Option<(String, Memory)> {
        match update {
            Update::Snapshot(snapshot) => {
                self.scroll
                    .retain(|id, _| snapshot.agents.iter().any(|agent| &agent.id == id));
                for agent in &snapshot.agents {
                    let source_changed = self
                        .agent(&agent.id)
                        .is_some_and(|previous| previous.transcript != agent.transcript);
                    let Some(scroll) = self
                        .scroll
                        .get_mut(&agent.id)
                        .filter(|scroll| scroll.anchor.is_some())
                    else {
                        continue;
                    };
                    let chat = snapshot.chats.get(&agent.id);
                    if source_changed {
                        scroll.anchor =
                            chat.and_then(|chat| chat.messages.first())
                                .map(|message| Anchor {
                                    serial: message.serial,
                                    line: 0,
                                });
                        scroll.new_messages = scroll.anchor.is_some();
                    } else if let Some(chat) = chat
                        && self
                            .snapshot
                            .chats
                            .get(&agent.id)
                            .is_none_or(|old| !old.same_newest(chat))
                    {
                        scroll.new_messages = true;
                    }
                }
                self.snapshot = snapshot;
                self.rebuild(now)
            }
            Update::Enrichment(details) => {
                self.details = details;
                self.rebuild_drawer(now);
                None
            }
            Update::Notice(notice) => {
                self.notice = notice;
                None
            }
        }
    }

    fn matches(&self, agent: &Agent) -> bool {
        self.profile == Profile::All || self.profile == agent.profile
    }

    pub fn agent(&self, id: &str) -> Option<&Agent> {
        self.snapshot.agents.iter().find(|agent| agent.id == id)
    }

    pub fn children(&self, parent: &str) -> Vec<&Agent> {
        self.snapshot
            .agents
            .iter()
            .filter(|agent| agent.parent.as_deref() == Some(parent))
            .collect()
    }

    pub fn name(&self, agent: &Agent) -> String {
        let first = self.snapshot.chats.get(&agent.id).map_or_else(
            || {
                if agent.transcript.is_none() {
                    agent.first_message.as_deref()
                } else {
                    None
                }
            },
            |chat| chat.first.as_deref(),
        );
        agent.name(first)
    }

    fn rebuild(&mut self, now: u64) -> Option<(String, Memory)> {
        self.rebuild_drawer(now);
        if self.snapshot.scope.is_empty() {
            return None;
        }
        let mut candidates: Vec<_> = self
            .snapshot
            .agents
            .iter()
            .filter(|agent| agent.parent.is_none() && self.matches(agent))
            .collect();
        candidates.sort_by_key(|agent| {
            (
                !matches!(agent.state, State::Waiting | State::Permission),
                std::cmp::Reverse(agent.updated_at),
            )
        });
        let ids: Vec<_> = candidates.iter().map(|agent| agent.id.clone()).collect();
        let scope = format!(
            "{}:{}",
            self.snapshot.scope,
            if self.profile == Profile::All {
                "all"
            } else {
                self.profile.label()
            }
        );
        let memory = self
            .memory
            .entry(scope.clone())
            .or_insert_with(|| self.storage.load(&scope));
        let (next, tiles) = tiles::number_tiles(memory, &ids, now * 1000);
        self.tiles = tiles;
        if self
            .selected
            .as_ref()
            .is_none_or(|id| !self.tiles.iter().any(|(_, member)| member == id))
        {
            self.selected = self.tiles.first().map(|(_, id)| id.clone());
            self.full = false;
        }
        // seen_at moves every refresh; save only when the numbers change (like the Agent Board's saveNumbers).
        let changed = !tiles::same_numbers(memory, &next);
        *memory = next.clone();
        changed.then_some((scope, next))
    }

    fn rebuild_drawer(&mut self, now: u64) {
        self.rows = Drawer::build(
            self.snapshot
                .agents
                .iter()
                .filter(|agent| self.matches(agent))
                .cloned(),
            self.details.jobs.iter().cloned(),
            now,
        );
        if let Some(selection) = &mut self.drawer {
            *selection = selection.restore(&self.rows);
        }
    }

    pub fn selected_index(&self) -> usize {
        self.tiles
            .iter()
            .position(|(_, id)| Some(id) == self.selected.as_ref())
            .unwrap_or_default()
    }

    pub fn action(
        &mut self,
        action: Action,
        geometry: &Geometry,
        at: Instant,
        now: u64,
    ) -> Option<Effect> {
        if action == Action::Help {
            self.help = !self.help;
            return None;
        }
        if self.help {
            if action == Action::Esc {
                self.help = false;
            }
            return None;
        }
        match action {
            Action::Drawer => {
                self.drawer = self.drawer.is_none().then(|| Selection::at(&self.rows, 0));
                return None;
            }
            Action::Refresh => return Some(Effect::Request(Request::Refresh)),
            _ => {}
        }
        if let Some(selection) = &mut self.drawer {
            match action {
                Action::Esc => self.drawer = None,
                Action::Scroll(dir) => {
                    *selection = Selection::at(
                        &self.rows,
                        selection.index.saturating_add_signed(dir.into()),
                    );
                }
                Action::Enter => {
                    if let Some(Row::Agent(id, _)) = self.rows.row(selection.index) {
                        self.drawer = None;
                        if self.tiles.iter().any(|(_, member)| member == id) {
                            self.selected = Some(id.clone());
                        } else {
                            return self.focus(id);
                        }
                    }
                }
                _ => {}
            }
            return None;
        }
        match action {
            Action::Esc => self.full = false,
            Action::Enter if self.selected.is_some() => self.full = !self.full,
            Action::Move(dir) => {
                let index = self
                    .selected_index()
                    .saturating_add_signed(dir.into())
                    .min(self.tiles.len().saturating_sub(1));
                self.selected = self.tiles.get(index).map(|(_, id)| id.clone());
            }
            Action::Number(number) => {
                if let Some((_, id)) = self.tiles.iter().find(|(n, _)| *n == number) {
                    self.selected = Some(id.clone());
                }
            }
            Action::Profile => {
                self.profile =
                    Profile::OPTIONS[(self.profile as usize + 1) % Profile::OPTIONS.len()];
                self.left = 0;
                return self
                    .rebuild(now)
                    .map(|(view, memory)| Effect::SaveMemory(view, memory));
            }
            Action::Focus => return self.selected.as_deref().and_then(|id| self.focus(id)),
            Action::Click(x, y) | Action::Wheel(x, y, _) => {
                let position = Position::new(x, y);
                if let Some(tile) = geometry
                    .tiles
                    .iter()
                    .find(|tile| tile.area.contains(position))
                {
                    if let Action::Wheel(_, _, direction) = action {
                        self.scroll(tile, Action::Scroll(direction));
                    } else {
                        self.selected = Some(tile.id.clone());
                        if self.click.take().is_some_and(|(previous, time)| {
                            previous == tile.id
                                && at.saturating_duration_since(time) < Duration::from_millis(500)
                        }) {
                            self.full = true;
                        } else {
                            self.click = Some((tile.id.clone(), at));
                        }
                    }
                }
            }
            Action::Scroll(_) | Action::Page(_) | Action::Top | Action::Bottom => {
                if let Some(tile) = geometry
                    .tiles
                    .iter()
                    .find(|tile| Some(&tile.id) == self.selected.as_ref())
                {
                    self.scroll(tile, action);
                }
            }
            _ => {}
        }
        None
    }

    fn focus(&self, id: &str) -> Option<Effect> {
        self.agent(id)
            .map(|agent| Effect::Request(Request::Focus(Box::new(agent.clone()))))
    }

    fn scroll(&mut self, tile: &TileGeometry, action: Action) {
        let scroll = self.scroll.entry(tile.id.clone()).or_default();
        let current = scroll.visible_top(&tile.rows, tile.height);
        let bottom = tile.rows.len().saturating_sub(tile.height);
        let top = match action {
            Action::Scroll(direction) => current.saturating_add_signed(isize::from(direction) * 3),
            Action::Page(direction) => {
                current.saturating_add_signed(isize::from(direction) * tile.height as isize)
            }
            Action::Top => 0,
            Action::Bottom => bottom,
            _ => current,
        }
        .min(bottom);
        scroll.move_to(top, &tile.rows, bottom);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{
        test_support::Temp,
        transcript::{Message, Role},
        transcript_reader::Conversation,
    };

    fn snapshot(count: u8, serial: u64) -> Snapshot {
        let mut state = Snapshot {
            scope: "wezterm:example".into(),
            ..Snapshot::default()
        };
        for i in 1..=count {
            let id = i.to_string();
            state.agents.push(Agent {
                id: id.clone(),
                state: State::Working,
                ..Agent::default()
            });
            state.chats.insert(
                id,
                Conversation {
                    messages: vec![Message {
                        role: Role::User,
                        text: format!("Message {serial}"),
                        steps: Vec::new(),
                        at: Some(serial),
                        serial,
                    }],
                    ..Conversation::default()
                },
            );
        }
        state
    }

    #[test]
    fn groups_children_and_focuses_overflow_from_drawer() {
        let home = Temp::new();
        let mut app = App::new(home.path());
        let mut state = snapshot(10, 1);
        state.agents[8].parent = Some("1".into());
        state.agents[9].parent = Some("gone".into());
        app.update(Update::Snapshot(state), 0);
        assert_eq!(app.tiles.len(), 7);
        assert_eq!(app.children("1")[0].id, "9");
        assert!(!app.tiles.iter().any(|(_, id)| id == "9" || id == "10"));
        let geometry = Geometry::default();
        let at = Instant::now();
        app.action(Action::Drawer, &geometry, at, 0);
        app.action(Action::Enter, &geometry, at, 0);
        assert_eq!(app.selected.as_deref(), Some("1"));
        assert!(app.drawer.is_none());
        app.action(Action::Drawer, &geometry, at, 0);
        for _ in 0..7 {
            app.action(Action::Scroll(1), &geometry, at, 0);
        }
        assert!(
            matches!(app.action(Action::Enter, &geometry, at, 0), Some(Effect::Request(Request::Focus(agent))) if agent.id == "8")
        );
        assert!(app.drawer.is_none());
    }

    #[test]
    fn saves_tile_numbers_only_when_they_change() {
        let home = Temp::new();
        let mut app = App::new(home.path());
        assert!(app.update(Update::Snapshot(snapshot(2, 1)), 0).is_some());
        for now in 1..=10 {
            assert!(app.update(Update::Snapshot(snapshot(2, 1)), now).is_none());
        }
        assert!(app.update(Update::Snapshot(snapshot(3, 1)), 11).is_some());
    }

    fn test_tile(id: &str, x: u16) -> TileGeometry {
        TileGeometry {
            id: id.into(),
            area: Rect::new(x, 0, 40, 10),
            height: 10,
            rows: (0..20)
                .map(|line| Some(Anchor { serial: 1, line }))
                .collect(),
        }
    }

    #[test]
    fn selects_clicks_maximizes_double_click_and_scrolls_hovered_tile() {
        let home = Temp::new();
        let mut app = App::new(home.path());
        app.update(Update::Snapshot(snapshot(2, 1)), 0);
        let geometry = Geometry {
            tiles: vec![test_tile("1", 0), test_tile("2", 40)],
        };
        let at = Instant::now();
        app.action(Action::Wheel(44, 5, -1), &geometry, at, 0);
        assert_eq!(app.scroll["2"].visible_top(&geometry.tiles[1].rows, 10), 7);
        assert_eq!(app.selected.as_deref(), Some("1"));
        app.action(Action::Click(44, 5), &geometry, at, 0);
        assert_eq!(app.selected.as_deref(), Some("2"));
        app.action(
            Action::Click(44, 5),
            &geometry,
            at + Duration::from_millis(20),
            0,
        );
        assert!(app.full);
        app.action(Action::Esc, &geometry, at, 0);
        assert!(!app.full);
    }
    #[test]
    fn drawer_enter_uses_the_same_agent_after_reordering_and_clamps_on_removal() {
        let home = Temp::new();
        let mut app = App::new(home.path());
        let mut state = snapshot(2, 1);
        state.agents[0].updated_at = 20;
        app.update(Update::Snapshot(state), 20);
        let geometry = Geometry::default();
        let at = Instant::now();
        app.action(Action::Drawer, &geometry, at, 20);
        assert!(matches!(app.rows.row(0), Some(Row::Agent(id, _)) if id == "1"));

        let mut updated = snapshot(2, 2);
        updated.agents[1].updated_at = 21;
        app.update(Update::Snapshot(updated), 21);
        assert_eq!(app.drawer.as_ref().unwrap().index, 1);
        assert!(matches!(app.rows.row(0), Some(Row::Agent(id, _)) if id == "2"));
        app.selected = Some("2".into());
        app.action(Action::Enter, &geometry, at, 21);
        assert_eq!(app.selected.as_deref(), Some("1"));

        app.action(Action::Drawer, &geometry, at, 21);
        app.action(Action::Scroll(1), &geometry, at, 21);
        let mut removed = snapshot(2, 3);
        removed.agents.remove(0);
        app.update(Update::Snapshot(removed), 22);
        assert_eq!(app.drawer.as_ref().unwrap().index, 0);
        assert!(matches!(app.rows.row(0), Some(Row::Agent(id, _)) if id == "2"));
    }
}

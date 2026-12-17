use ratatui::crossterm::event::{
    Event, KeyCode, KeyEventKind, KeyModifiers, MouseButton, MouseEventKind,
};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Action {
    Quit,
    Move(i8),
    Number(u8),
    Scroll(i8),
    Page(i8),
    Top,
    Bottom,
    Enter,
    Esc,
    Drawer,
    Focus,
    Profile,
    Refresh,
    Help,
    Click(u16, u16),
    Wheel(u16, u16, i8),
}

pub fn interpret(event: Event) -> Option<Action> {
    match event {
        Event::Key(key) if key.kind != KeyEventKind::Release => {
            use KeyCode::*;
            if key.code == Char('c') && key.modifiers.contains(KeyModifiers::CONTROL) {
                return Some(Action::Quit);
            }
            if !(key.modifiers - KeyModifiers::SHIFT).is_empty() {
                return None;
            }
            Some(match key.code {
                Char('h') | Left => Action::Move(-1),
                Char('l') | Right => Action::Move(1),
                Char(c @ '1'..='7') => Action::Number(c as u8 - b'0'),
                Char('j') | Down => Action::Scroll(1),
                Char('k') | Up => Action::Scroll(-1),
                Char('J') | PageDown => Action::Page(1),
                Char('K') | PageUp => Action::Page(-1),
                Char('g') => Action::Top,
                Char('G') => Action::Bottom,
                Enter => Action::Enter,
                Esc => Action::Esc,
                Char('b') => Action::Drawer,
                Char('o') => Action::Focus,
                Char('s') => Action::Profile,
                Char('r') => Action::Refresh,
                Char('?') => Action::Help,
                _ => return None,
            })
        }
        Event::Mouse(event) => match event.kind {
            MouseEventKind::Down(MouseButton::Left) => Some(Action::Click(event.column, event.row)),
            MouseEventKind::ScrollDown => Some(Action::Wheel(event.column, event.row, 1)),
            MouseEventKind::ScrollUp => Some(Action::Wheel(event.column, event.row, -1)),
            _ => None,
        },
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use ratatui::crossterm::event::{KeyEvent, MouseEvent};
    #[test]
    fn maps_all_shortcuts_and_mouse_events() {
        use KeyCode::*;
        for (key, action) in [
            (Char('h'), Action::Move(-1)),
            (Left, Action::Move(-1)),
            (Char('l'), Action::Move(1)),
            (Right, Action::Move(1)),
            (Char('1'), Action::Number(1)),
            (Char('7'), Action::Number(7)),
            (Char('j'), Action::Scroll(1)),
            (Down, Action::Scroll(1)),
            (Char('k'), Action::Scroll(-1)),
            (Up, Action::Scroll(-1)),
            (Char('J'), Action::Page(1)),
            (PageDown, Action::Page(1)),
            (Char('K'), Action::Page(-1)),
            (PageUp, Action::Page(-1)),
            (Char('g'), Action::Top),
            (Char('G'), Action::Bottom),
            (Enter, Action::Enter),
            (Esc, Action::Esc),
            (Char('b'), Action::Drawer),
            (Char('o'), Action::Focus),
            (Char('s'), Action::Profile),
            (Char('r'), Action::Refresh),
            (Char('?'), Action::Help),
        ] {
            assert_eq!(
                interpret(Event::Key(KeyEvent::new(key, KeyModifiers::NONE))),
                Some(action)
            );
        }
        assert_eq!(
            interpret(Event::Key(KeyEvent::new(Char('c'), KeyModifiers::CONTROL))),
            Some(Action::Quit)
        );
        for (kind, expected) in [
            (MouseEventKind::Down(MouseButton::Left), Action::Click(3, 4)),
            (MouseEventKind::ScrollUp, Action::Wheel(3, 4, -1)),
        ] {
            assert_eq!(
                interpret(Event::Mouse(MouseEvent {
                    kind,
                    column: 3,
                    row: 4,
                    modifiers: KeyModifiers::NONE
                })),
                Some(expected)
            );
        }
    }
}

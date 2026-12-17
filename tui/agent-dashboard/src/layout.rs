use ratatui::layout::Rect;
use unicode_width::{UnicodeWidthChar, UnicodeWidthStr};

pub struct Strip {
    pub boxes: Vec<(usize, Rect)>,
    pub left: usize,
    pub right: usize,
}

pub fn strip(area: Rect, count: usize, selected: usize, start: usize) -> Strip {
    if count == 0 || area.width == 0 {
        return Strip {
            boxes: Vec::new(),
            left: 0,
            right: 0,
        };
    }
    let visible = usize::from((area.width / 40).max(1)).min(count);
    let selected = selected.min(count - 1);
    let start = start
        .min(count - visible)
        .clamp(selected.saturating_add(1).saturating_sub(visible), selected);
    let width = area.width / visible as u16;
    let boxes = (0..visible)
        .map(|index| {
            (
                start + index,
                Rect::new(area.x + index as u16 * width, area.y, width, area.height),
            )
        })
        .collect();
    Strip {
        boxes,
        left: start,
        right: count - start - visible,
    }
}

pub fn width(text: &str) -> usize {
    UnicodeWidthStr::width(text)
}

pub fn sanitize(text: &str) -> String {
    text.chars()
        .map(|c| match c {
            '\n' => ' ',
            '\t' => ' ',
            c if c.is_control() => '�',
            c => c,
        })
        .collect()
}

pub fn clip(text: &str, max: usize) -> String {
    let mut used = 0;
    text.chars()
        .take_while(|c| {
            used += c.width().unwrap_or(0);
            used <= max
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn equal_width_strip_follows_selection_and_counts_hidden_tiles() {
        let strip_at =
            |width, selected, start| strip(Rect::new(0, 0, width, 10), 5, selected, start);
        let first = strip_at(100, 0, 0);
        assert_eq!(
            first.boxes,
            [(0, Rect::new(0, 0, 50, 10)), (1, Rect::new(50, 0, 50, 10))]
        );
        assert_eq!((first.left, first.right), (0, 3));
        let last = strip_at(100, 4, 0);
        assert_eq!(last.boxes[0].0, 3);
        assert_eq!((last.left, last.right), (3, 0));
        assert_eq!(strip_at(35, 2, 0).boxes, [(2, Rect::new(0, 0, 35, 10))]);
        assert_eq!(width("a全角"), 5);
        assert_eq!(clip("a全角", 4), "a全");
    }
}

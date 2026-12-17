use crate::json::{file_json, string};
use ratatui::style::Color;
use std::{fs, path::Path, time::SystemTime};

macro_rules! palette {
    ($($key:ident: $hex:literal),+ $(,)?) => {
        #[derive(Clone, Copy)]
        pub struct Palette { $(pub $key: Color),+ }

        impl Default for Palette {
            fn default() -> Self { Self { $($key: Color::from_u32($hex)),+ } }
        }

        impl Palette {
            fn load(path: &Path) -> Self {
                let mut palette = Self::default();
                if let Some(value) = file_json(path) {
                    $(if let Some(color) = string(&value[stringify!($key)]).and_then(parse) {
                        palette.$key = color;
                    })+
                }
                palette
            }
        }
    };
}

palette! {
    card: 0xFAFAF7, fg: 0x141414, muted: 0x6A6A64, accent: 0xFF4F00,
    accent_fg: 0xFFFFFF, surface: 0xDEDEDC, selection: 0xFFD8C2,
    ok: 0x2D7A3E, warn: 0xB87400, deco7: 0xB0B3E6, ink7: 0x2A3174, tab_accent: 0x7A3EC8,
}

fn parse(value: &str) -> Option<Color> {
    let value = value.strip_prefix('#')?;
    if value.len() != 6 {
        return None;
    }
    u32::from_str_radix(value, 16).ok().map(Color::from_u32)
}

#[derive(Default)]
pub struct Loader {
    palette: Palette,
    modified: Option<SystemTime>,
}

impl Loader {
    pub fn refresh(&mut self, path: &Path) -> Palette {
        let modified = fs::metadata(path)
            .ok()
            .and_then(|meta| meta.modified().ok());
        if modified != self.modified {
            self.palette = if modified.is_some() {
                Palette::load(path)
            } else {
                Palette::default()
            };
            self.modified = modified;
        }
        self.palette
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::test_support::Temp;
    use std::time::Duration;

    #[test]
    fn reloads_palette_in_place_and_restores_defaults_when_removed() {
        let home = Temp::new();
        let path = home.path().join("palette.json");
        let mut loader = Loader::default();
        assert_eq!(loader.refresh(&path).accent, Color::Rgb(255, 79, 0));
        home.write("palette.json", r##"{"accent":"#123456","fg":"invalid"}"##);
        assert_eq!(loader.refresh(&path).accent, Color::Rgb(18, 52, 86));
        home.write("palette.json", r##"{"accent":"#abcdef"}"##);
        let file = fs::File::options().write(true).open(&path).unwrap();
        file.set_modified(SystemTime::now() + Duration::from_secs(5))
            .unwrap();
        assert_eq!(loader.refresh(&path).accent, Color::Rgb(171, 205, 239));
        fs::remove_file(&path).unwrap();
        assert_eq!(loader.refresh(&path).accent, Palette::default().accent);
    }
}

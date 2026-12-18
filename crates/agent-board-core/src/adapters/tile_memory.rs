use super::{
    files::{read_optional, replace_private_file},
    snapshot_store::STATE_DIR,
};
use crate::{
    TileMemory, TileName, TileNumberEntry,
    js::{compare, entries, whitespace, wire},
};
use serde_json::{Map, Value, json};
use std::path::{Path, PathBuf};

pub const TILE_MEMORY_FORMAT: u32 = 1;
pub const MAX_TILE_NAME: usize = 40;
const MAX_NAMES: usize = 300;
const MAX_VIEWS: usize = 20;
const MAX_NUMBERS: usize = 30;

pub fn tile_memory_path(home: &Path) -> PathBuf {
    home.join(STATE_DIR).join("tile-memory.json")
}

pub fn empty_tile_memory() -> TileMemory {
    TileMemory {
        numbers: Map::new(),
        names: Map::new(),
    }
}

pub fn clean_number_entries(value: &Value) -> Option<Vec<TileNumberEntry>> {
    let mut entries = Vec::new();
    for entry in value.as_array()? {
        let [key, number, seen_at] = entry.as_array()?.as_slice() else {
            return None;
        };
        let key = key.as_str().filter(|key| !key.is_empty())?;
        let number = number
            .as_f64()
            .filter(|number| (1.0..=99.0).contains(number) && number.fract() == 0.0)?;
        let seen_at = seen_at.as_f64()?;
        if entries.len() < MAX_NUMBERS {
            entries.push((key.into(), number as u8, seen_at));
        }
    }
    Some(entries)
}

pub fn clean_tile_name(value: &Value) -> Option<String> {
    let name: String = value
        .as_str()?
        .split(whitespace)
        .filter(|part| !part.is_empty())
        .collect::<Vec<_>>()
        .join(" ")
        .chars()
        .take(MAX_TILE_NAME)
        .collect();
    (!name.is_empty()).then_some(name)
}

pub fn read_tile_memory(path: &Path) -> std::io::Result<TileMemory> {
    let mut memory = empty_tile_memory();
    let Some(value) =
        read_optional(path)?.and_then(|text| serde_json::from_str::<Value>(&text).ok())
    else {
        return Ok(memory);
    };
    let (Some(numbers), Some(names)) = (value["numbers"].as_object(), value["names"].as_object())
    else {
        return Ok(memory);
    };
    if value["format"].as_f64() != Some(f64::from(TILE_MEMORY_FORMAT)) {
        return Ok(memory);
    }
    for (view, values) in entries(numbers) {
        if let Some(clean) = clean_number_entries(values) {
            memory.numbers.insert(view.clone(), wire(clean));
        }
    }
    for (key, value) in entries(names) {
        if let (Some(saved_at), Some(name)) =
            (value["savedAt"].as_f64(), clean_tile_name(&value["name"]))
        {
            memory
                .names
                .insert(key.clone(), wire(TileName { name, saved_at }));
        }
    }
    Ok(memory)
}

pub fn trim_tile_memory(memory: TileMemory, view: Option<&str>) -> TileMemory {
    let mut names = entries(&memory.names);
    names.sort_by(|(_, a), (_, b)| {
        compare(
            b["savedAt"].as_f64().unwrap_or_default(),
            a["savedAt"].as_f64().unwrap_or_default(),
        )
    });
    let mut views = entries(&memory.numbers);
    let newest = |values: &Value| {
        values
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|entry| entry[2].as_f64())
            .fold(0.0, f64::max)
    };
    views.sort_by(|(a, x), (b, y)| {
        (Some(b.as_str()) == view)
            .cmp(&(Some(a.as_str()) == view))
            .then_with(|| compare(newest(y), newest(x)))
    });
    TileMemory {
        names: names
            .into_iter()
            .take(MAX_NAMES)
            .map(|(k, v)| (k.clone(), v.clone()))
            .collect(),
        numbers: views
            .into_iter()
            .take(MAX_VIEWS)
            .map(|(k, v)| (k.clone(), v.clone()))
            .collect(),
    }
}

pub fn write_tile_memory(path: &Path, memory: &TileMemory) -> std::io::Result<()> {
    replace_private_file(
        path,
        &wire(
            json!({"format": TILE_MEMORY_FORMAT, "numbers": memory.numbers, "names": memory.names}),
        )
        .to_string(),
    )
}

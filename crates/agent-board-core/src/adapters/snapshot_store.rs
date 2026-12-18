use super::files::{read_optional, replace_private_file};
use crate::js::wire;
use serde_json::{Value, json};
use std::path::{Path, PathBuf};

pub const SNAPSHOT_FORMAT: u32 = 3;
pub(crate) const STATE_DIR: &str = ".local/state/agent-board";

pub fn last_snapshot_path(home: &Path) -> PathBuf {
    home.join(STATE_DIR).join("last-snapshot.json")
}

pub fn read_last_snapshot(path: &Path) -> std::io::Result<Option<Value>> {
    let value = read_optional(path)?.and_then(|text| serde_json::from_str::<Value>(&text).ok());
    Ok(value.and_then(|mut value| {
        if value["format"].as_f64() != Some(f64::from(SNAPSHOT_FORMAT)) {
            return None;
        }
        let snapshot = value["snapshot"].take();
        (["tiles", "roots", "pinned", "groups", "errors"]
            .iter()
            .all(|key| snapshot[*key].is_array())
            && snapshot["updatedAt"].as_f64().is_some())
        .then_some(snapshot)
    }))
}

pub fn write_last_snapshot(path: &Path, snapshot: &Value) -> std::io::Result<()> {
    replace_private_file(
        path,
        &wire(json!({"format": SNAPSHOT_FORMAT, "snapshot": snapshot})).to_string(),
    )
}

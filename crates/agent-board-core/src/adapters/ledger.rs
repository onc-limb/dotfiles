use super::{
    exec::{AdapterError, AdapterResult, parse_json},
    files::{read_json_records, stat_optional},
    snapshot_store::STATE_DIR,
};
use crate::{TaskLedger, js::is_iso};
use std::path::{Path, PathBuf};

pub fn ledger_directory(home: &Path, override_dir: Option<&str>) -> PathBuf {
    override_dir
        .filter(|dir| !dir.is_empty())
        .map_or_else(|| home.join(STATE_DIR).join("tasks"), PathBuf::from)
}

pub fn parse_ledger(text: &str) -> AdapterResult<TaskLedger> {
    let value = parse_json(text, "task ledger")?;
    let invalid = AdapterError::InvalidLedgerFields;
    if !value.is_object()
        || ["paneKey", "terminalHandle", "project", "slug"]
            .iter()
            .any(|key| value[*key].as_str().is_none_or(str::is_empty))
        || ["root", "worktreePath"].iter().any(|key| {
            value[*key]
                .as_str()
                .is_none_or(|path| !Path::new(path).is_absolute())
        })
        || value.get("branch").is_none()
        || !matches!(value["agent"].as_str(), Some("claude" | "codex"))
        || !is_iso(&value["createdAt"])
        || (!value["endedAt"].is_null() && !is_iso(&value["endedAt"]))
    {
        return Err(invalid);
    }
    serde_json::from_value(value).map_err(|_| invalid)
}

pub fn list_ledgers(
    home: &Path,
    override_dir: Option<&str>,
    on_skip: impl FnMut(&str, AdapterError),
) -> AdapterResult<Vec<TaskLedger>> {
    read_json_records(
        &ledger_directory(home, override_dir),
        |text| {
            let ledger = parse_ledger(text)?;
            Ok(stat_optional(Path::new(&ledger.worktree_path))?
                .is_some_and(|meta| meta.is_dir())
                .then_some(ledger))
        },
        on_skip,
    )
}

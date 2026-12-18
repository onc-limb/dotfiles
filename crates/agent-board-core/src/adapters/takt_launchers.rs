use super::{
    exec::{AdapterError, AdapterResult, parse_json},
    files::read_json_records,
    snapshot_store::STATE_DIR,
};
use crate::{
    TaktLauncher,
    js::{is_iso, trim},
};
use std::path::{Path, PathBuf};

pub fn launcher_directory(home: &Path, override_dir: Option<&str>) -> PathBuf {
    override_dir.filter(|dir| !dir.is_empty()).map_or_else(
        || home.join(STATE_DIR).join("takt-launchers"),
        PathBuf::from,
    )
}

pub fn parse_launcher(text: &str) -> AdapterResult<TaktLauncher> {
    let value = parse_json(text, "TAKT launcher record")?;
    let invalid = AdapterError::InvalidLauncherFields;
    let absolute = |key: &str| {
        value[key]
            .as_str()
            .is_some_and(|path| Path::new(path).is_absolute())
    };
    if !value.is_object()
        || value["paneKey"]
            .as_str()
            .is_none_or(|pane| trim(pane).is_empty())
        || value.get("terminalHandle").is_none()
        || value.get("endedAt").is_none()
        || !absolute("projectPath")
        || (value.get("worktreePath").is_some() && !absolute("worktreePath"))
        || value["pid"]
            .as_f64()
            .is_none_or(|pid| pid <= 0.0 || pid > 9_007_199_254_740_991.0 || pid.fract() != 0.0)
        || !is_iso(&value["startedAt"])
        || (!value["endedAt"].is_null() && !is_iso(&value["endedAt"]))
    {
        return Err(invalid);
    }
    serde_json::from_value(value).map_err(|_| invalid)
}

pub fn list_launchers(
    home: &Path,
    override_dir: Option<&str>,
    on_skip: impl FnMut(&str, AdapterError),
) -> AdapterResult<Vec<TaktLauncher>> {
    read_json_records(
        &launcher_directory(home, override_dir),
        |text| parse_launcher(text).map(Some),
        on_skip,
    )
}

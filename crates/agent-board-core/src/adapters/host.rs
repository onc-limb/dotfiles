use serde_json::Value;

use super::exec::{AdapterError, AdapterResult, array};
use crate::{Session, Workspace};

pub const SESSION_LIMIT: usize = 200;

pub trait Host: Send + Sync {
    fn settings(&self) -> AdapterResult<Value>;
    fn settings_for_request(&self, _request: &str) -> AdapterResult<Value> {
        self.settings()
    }
    fn workspace_list(&self) -> AdapterResult<Value>;
    fn list_sessions(&self, workspace_id: &str) -> AdapterResult<Value>;
}

pub fn list_workspaces(host: &dyn Host) -> AdapterResult<Vec<Workspace>> {
    decode_list(host.workspace_list()?, "workspaces")
}

pub fn list_sessions(host: &dyn Host, workspace_id: &str) -> AdapterResult<(Vec<Session>, bool)> {
    let value = host.list_sessions(workspace_id)?;
    let truncated = value["truncated"] == true;
    Ok((decode_list(value, "sessions")?, truncated))
}

fn decode_list<T: serde::de::DeserializeOwned>(
    mut value: Value,
    key: &str,
) -> AdapterResult<Vec<T>> {
    array(&value[key])?;
    serde_json::from_value(value[key].take()).map_err(|error| AdapterError::Host(error.to_string()))
}

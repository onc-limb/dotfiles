use serde_json::{Value, json};
use std::path::Path;
use std::time::{Duration, Instant};

use super::exec::{AdapterError, AdapterResult, CommandRunner, PipedProcess, parse_json, record};

const VERSION: &str = "2025-06-18";
const BUFFER_LIMIT: usize = 1024 * 1024;

pub(super) fn call_takt_tool(
    runner: &dyn CommandRunner,
    cwd: &Path,
    name: &str,
    arguments: Value,
    timeout_ms: u64,
) -> AdapterResult<Value> {
    let deadline = Instant::now() + Duration::from_millis(timeout_ms);
    let mut process = runner
        .spawn_piped("takt-mcp", &[], cwd)
        .map_err(mcp_error)?;
    send(
        &mut *process,
        json!({
            "jsonrpc": "2.0", "id": 1, "method": "initialize",
            "params": { "protocolVersion": VERSION, "capabilities": {},
                "clientInfo": { "name": "orca-agent-board", "version": "1" } }
        }),
        deadline,
    )?;
    let mut buffer = Vec::new();
    let init = response(&mut *process, &mut buffer, 1, deadline)?;
    if init["protocolVersion"] != VERSION {
        return Err(AdapterError::TaktMcp(
            "Unsupported takt-mcp protocol version".into(),
        ));
    }
    send(
        &mut *process,
        json!({"jsonrpc": "2.0", "method": "notifications/initialized"}),
        deadline,
    )?;
    send(
        &mut *process,
        json!({
            "jsonrpc": "2.0", "id": 2, "method": "tools/call", "params": { "name": name, "arguments": arguments }
        }),
        deadline,
    )?;
    response(&mut *process, &mut buffer, 2, deadline)
}

fn mcp_error(error: AdapterError) -> AdapterError {
    match error {
        AdapterError::Timeout(_) | AdapterError::TaktMcp(_) => error,
        _ => AdapterError::TaktMcp(error.to_string()),
    }
}

fn send(process: &mut dyn PipedProcess, value: Value, deadline: Instant) -> AdapterResult<()> {
    process
        .write(format!("{value}\n"), deadline)
        .map_err(mcp_error)
}

fn response(
    process: &mut dyn PipedProcess,
    buffer: &mut Vec<u8>,
    id: u64,
    deadline: Instant,
) -> AdapterResult<Value> {
    loop {
        if Instant::now() >= deadline {
            return Err(AdapterError::Timeout("takt-mcp".into()));
        }
        if let Some(newline) = buffer.iter().position(|byte| *byte == b'\n') {
            let bytes: Vec<_> = buffer.drain(..=newline).collect();
            let line = String::from_utf8_lossy(&bytes);
            let line = crate::js::trim(&line);
            if line.is_empty() {
                continue;
            }
            let value = parse_json(line, "takt-mcp").map_err(mcp_error)?;
            record(&value).map_err(mcp_error)?;
            if value["id"].as_f64() != Some(id as f64) {
                continue;
            }
            if value["jsonrpc"] != "2.0" {
                return Err(AdapterError::TaktMcp(
                    "Invalid takt-mcp JSON-RPC response".into(),
                ));
            }
            if let Some(error) = value.get("error") {
                record(error).map_err(mcp_error)?;
                return Err(AdapterError::TaktMcp(
                    error["message"]
                        .as_str()
                        .unwrap_or("takt-mcp request failed")
                        .into(),
                ));
            }
            let result = value["result"].clone();
            record(&result).map_err(mcp_error)?;
            return Ok(result);
        }
        if buffer.len() > BUFFER_LIMIT
            && String::from_utf8_lossy(buffer).encode_utf16().count() > BUFFER_LIMIT
        {
            return Err(AdapterError::TaktMcp(
                "takt-mcp response exceeded the buffer limit".into(),
            ));
        }
        buffer.extend(process.read(deadline).map_err(mcp_error)?);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    struct Chunks(std::collections::VecDeque<Vec<u8>>);

    impl PipedProcess for Chunks {
        fn write(&mut self, _: String, _: Instant) -> AdapterResult<()> {
            panic!("this test only reads the response");
        }

        fn read(&mut self, _: Instant) -> AdapterResult<Vec<u8>> {
            self.0
                .pop_front()
                .ok_or(AdapterError::Invalid("unexpected read"))
        }
    }

    #[test]
    fn rejects_an_overlong_unterminated_response_counting_utf16_units() {
        let repeated = "é".repeat(BUFFER_LIMIT);
        let deadline = Instant::now() + Duration::from_secs(2);
        let mut chunks = Chunks([repeated.into_bytes(), b"x".to_vec()].into());
        let error = response(&mut chunks, &mut Vec::new(), 1, deadline).unwrap_err();
        assert_eq!(
            error,
            AdapterError::TaktMcp("takt-mcp response exceeded the buffer limit".into())
        );
    }

    #[test]
    fn decodes_split_utf8_and_skips_the_wrong_id_before_the_expected_reply() {
        let result = json!({"text": "届いた"});
        let input = format!(
            "\n{}\n{}\n",
            json!({"id": 9, "jsonrpc": "2.0"}),
            json!({"id": 1, "jsonrpc": "2.0", "result": result})
        );
        let split = input.find('届').unwrap() + 1;
        let (first, second) = input.as_bytes().split_at(split);
        let mut chunks = Chunks([first.to_vec(), second.to_vec()].into());
        let actual = response(
            &mut chunks,
            &mut Vec::new(),
            1,
            Instant::now() + Duration::from_secs(1),
        )
        .unwrap();
        assert_eq!(actual, result);
    }
}

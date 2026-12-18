use std::fs::{self, DirBuilder, DirEntry, Metadata, OpenOptions};
use std::io::{self, Write};
use std::os::unix::fs::{DirBuilderExt, OpenOptionsExt};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};

use super::exec::AdapterResult;

fn optional<T>(result: io::Result<T>) -> io::Result<Option<T>> {
    match result {
        Ok(value) => Ok(Some(value)),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(error),
    }
}

fn file_error(error: io::Error, operation: &str, path: &Path) -> io::Error {
    let (code, message) = match error.kind() {
        io::ErrorKind::NotFound => ("ENOENT", "no such file or directory"),
        io::ErrorKind::NotADirectory => ("ENOTDIR", "not a directory"),
        io::ErrorKind::IsADirectory => ("EISDIR", "illegal operation on a directory"),
        io::ErrorKind::AlreadyExists => ("EEXIST", "file already exists"),
        io::ErrorKind::PermissionDenied if error.raw_os_error() == Some(1) => {
            ("EPERM", "operation not permitted")
        }
        io::ErrorKind::PermissionDenied => ("EACCES", "permission denied"),
        _ => return error,
    };
    io::Error::new(
        error.kind(),
        format!("{code}: {message}, {operation} '{}'", path.display()),
    )
}

pub fn read_optional(path: &Path) -> io::Result<Option<String>> {
    optional(fs::read(path))
        .map_err(|error| file_error(error, "open", path))
        .map(|bytes| bytes.map(|bytes| String::from_utf8_lossy(&bytes).into_owned()))
}
pub fn stat_optional(path: &Path) -> io::Result<Option<Metadata>> {
    optional(fs::metadata(path)).map_err(|error| file_error(error, "stat", path))
}
pub fn lstat_optional(path: &Path) -> io::Result<Option<Metadata>> {
    optional(fs::symlink_metadata(path)).map_err(|error| file_error(error, "lstat", path))
}

pub fn read_directory(path: &Path) -> io::Result<Vec<DirEntry>> {
    let mut entries = optional(fs::read_dir(path))
        .map_err(|error| file_error(error, "scandir", path))?
        .into_iter()
        .flatten()
        .collect::<io::Result<Vec<_>>>()?;
    entries.sort_by_key(DirEntry::file_name);
    Ok(entries)
}

fn sequence() -> u64 {
    static SEQUENCE: AtomicU64 = AtomicU64::new(0);
    SEQUENCE.fetch_add(1, Ordering::Relaxed)
}

pub(crate) fn private_temp_dir(base: &Path) -> io::Result<PathBuf> {
    loop {
        let path = base.join(format!("agent-board-{}-{}", std::process::id(), sequence()));
        match DirBuilder::new().mode(0o700).create(&path) {
            Ok(()) => return Ok(path),
            Err(error) if error.kind() == io::ErrorKind::AlreadyExists => continue,
            Err(error) => return Err(error),
        }
    }
}

pub fn replace_private_file(path: &Path, text: &str) -> io::Result<()> {
    let parent = path
        .parent()
        .filter(|path| !path.as_os_str().is_empty())
        .unwrap_or(Path::new("."));
    DirBuilder::new()
        .recursive(true)
        .mode(0o700)
        .create(parent)
        .map_err(|error| file_error(error, "mkdir", parent))?;
    let temporary = parent.join(format!(
        "{}.{}.{}.tmp",
        path.file_name().unwrap_or_default().to_string_lossy(),
        std::process::id(),
        sequence()
    ));
    let mut file = OpenOptions::new()
        .create_new(true)
        .write(true)
        .mode(0o600)
        .open(&temporary)
        .map_err(|error| file_error(error, "open", &temporary))?;
    let result = file
        .write_all(text.as_bytes())
        .and_then(|()| fs::rename(&temporary, path));
    if result.is_err() {
        let _ = fs::remove_file(&temporary);
    }
    result
}

pub fn read_json_records<T>(
    directory: &Path,
    parse: impl Fn(&str) -> AdapterResult<Option<T>>,
    mut on_skip: impl FnMut(&str, super::exec::AdapterError),
) -> AdapterResult<Vec<T>> {
    let mut records = Vec::new();
    for entry in read_directory(directory)? {
        let name = entry.file_name();
        let name = name.to_string_lossy();
        if !entry.file_type()?.is_file() || name.starts_with('.') || !name.ends_with(".json") {
            continue;
        }
        let record = read_optional(&entry.path())
            .map_err(Into::into)
            .and_then(|text| text.map_or(Ok(None), |text| parse(&text)));
        match record {
            Ok(Some(record)) => records.push(record),
            Ok(None) => {}
            Err(error) => on_skip(&name, error),
        }
    }
    Ok(records)
}

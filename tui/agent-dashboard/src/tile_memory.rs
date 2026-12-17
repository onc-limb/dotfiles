use crate::tiles::Memory;
use std::{
    collections::BTreeMap,
    fs::{self, OpenOptions},
    io,
    os::unix::fs::OpenOptionsExt,
    path::{Path, PathBuf},
};

pub struct TileMemory(PathBuf);

impl TileMemory {
    pub fn new(state: &Path) -> Self {
        Self(state.join("agent-dashboard"))
    }

    pub fn load(&self, view: &str) -> Memory {
        self.read().remove(view).unwrap_or_default()
    }

    pub fn save(&self, view: &str, memory: Memory) -> io::Result<()> {
        fs::create_dir_all(&self.0)?;
        let lock = OpenOptions::new()
            .read(true)
            .write(true)
            .create(true)
            .truncate(false)
            .mode(0o600)
            .open(self.0.join("tile-memory.lock"))?;
        lock.lock()?;
        let mut memories = self.read();
        if memories.get(view) == Some(&memory) {
            return Ok(());
        }
        memories.insert(view.to_owned(), memory);
        let target = self.path();
        let tmp = self.0.join("tile-memory.tmp");
        if tmp.exists() {
            fs::remove_file(&tmp)?;
        }
        let file = OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(0o600)
            .open(&tmp)?;
        let result = serde_json::to_writer(&file, &memories)
            .map_err(io::Error::other)
            .and_then(|()| fs::rename(&tmp, target));
        if result.is_err() {
            let _ = fs::remove_file(tmp);
        }
        result
    }

    fn path(&self) -> PathBuf {
        self.0.join("tile-memory.json")
    }

    fn read(&self) -> BTreeMap<String, Memory> {
        fs::read(self.path())
            .ok()
            .and_then(|data| serde_json::from_slice(&data).ok())
            .unwrap_or_default()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{test_support::Temp, tiles::Entry};
    use std::{os::unix::fs::PermissionsExt, thread};

    #[test]
    fn replaces_one_view_atomically_and_keeps_board_file_untouched() {
        let home = Temp::new();
        let board = home.write("agent-board/tile-memory.json", "original");
        let board_time = fs::metadata(&board).unwrap().modified().unwrap();
        home.write("agent-dashboard/tile-memory.json", "{broken");
        let storage = TileMemory::new(home.path());
        assert!(storage.load("all").is_empty());
        let numbers = Memory::from([(
            "agent".into(),
            Entry {
                number: 1,
                seen_at: 100,
            },
        )]);
        thread::scope(|scope| {
            scope.spawn(|| storage.save("all", numbers.clone()).unwrap());
            scope.spawn(|| storage.save("work", numbers.clone()).unwrap());
        });
        assert_eq!(storage.load("all"), numbers);
        assert_eq!(storage.load("work"), numbers);
        storage.save("all", Memory::new()).unwrap();
        assert!(storage.load("all").is_empty());
        assert_eq!(storage.load("work"), numbers);
        assert_eq!(
            fs::metadata(storage.path()).unwrap().permissions().mode() & 0o777,
            0o600
        );
        assert_eq!(fs::read_to_string(&board).unwrap(), "original");
        assert_eq!(
            fs::metadata(&board).unwrap().modified().unwrap(),
            board_time
        );
    }
}

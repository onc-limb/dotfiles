use crate::transcript::{Message, Parser};
use std::{
    fs::{self, File, Metadata},
    io::{self, BufRead, BufReader, Read, Seek, SeekFrom},
    os::unix::fs::MetadataExt,
    path::Path,
    time::SystemTime,
};

const FIRST_BYTES: u64 = 512 * 1024;
const MAX_BYTES: u64 = 16 * 1024 * 1024;
const LIMIT: usize = 100;

#[derive(Clone, Debug, Default)]
pub struct Conversation {
    pub messages: Vec<Message>,
    pub first: Option<String>,
    pub pending: bool,
}

impl Conversation {
    pub fn same_newest(&self, other: &Self) -> bool {
        match (self.messages.last(), other.messages.last()) {
            (Some(a), Some(b)) => {
                self.messages.len() == other.messages.len()
                    && a.serial == b.serial
                    && a.role == b.role
                    && a.at == b.at
                    && a.text.chars().take(80).eq(b.text.chars().take(80))
                    && a.steps.len() == b.steps.len()
            }
            (None, None) => true,
            _ => false,
        }
    }
}

#[derive(PartialEq, Eq)]
struct Stamp {
    inode: (u64, u64),
    size: u64,
    modified: Option<SystemTime>,
}

impl From<&Metadata> for Stamp {
    fn from(meta: &Metadata) -> Self {
        Self {
            inode: (meta.dev(), meta.ino()),
            size: meta.len(),
            modified: meta.modified().ok(),
        }
    }
}

#[derive(Default)]
pub struct TranscriptCache {
    stamp: Option<Stamp>,
    parser: Parser,
    partial: Vec<u8>,
    conversation: Conversation,
}

impl TranscriptCache {
    pub fn refresh(&mut self, path: &Path) -> io::Result<&Conversation> {
        let meta = fs::metadata(path)?;
        if !meta.is_file() {
            return Err(io::ErrorKind::InvalidInput.into());
        }
        let observed = Stamp::from(&meta);
        if self.stamp.as_ref() == Some(&observed) {
            return Ok(&self.conversation);
        }

        let mut file = File::open(path)?;
        let stamp = Stamp::from(&file.metadata()?);
        let growing = self
            .stamp
            .as_ref()
            .filter(|old| old.inode == stamp.inode && stamp.size > old.size);
        if let Some(old) = growing
            && stamp.size - old.size <= MAX_BYTES
        {
            let bytes = read_slice(&mut file, old.size, stamp.size)?;
            let mut buffer = std::mem::take(&mut self.partial);
            buffer.extend(bytes);
            self.partial = feed_lines(&mut self.parser, &buffer);
        } else {
            let known_first = growing.and(self.conversation.first.as_deref());
            self.replace(&mut file, stamp.size, known_first.map(str::to_owned))?;
        }
        self.stamp = Some(stamp);
        self.parser.retain_recent(LIMIT);
        // A complete last record may arrive before its newline. Keep it out of
        // the append state until the line boundary is known.
        let preview = std::str::from_utf8(&self.partial)
            .ok()
            .filter(|line| line.starts_with('{'))
            .map(|line| {
                let mut preview = self.parser.clone();
                preview.feed(line);
                preview
            });
        let parser = preview.as_ref().unwrap_or(&self.parser);
        let messages: Vec<_> = parser
            .shown()
            .rev()
            .take(LIMIT)
            .collect::<Vec<_>>()
            .into_iter()
            .rev()
            .cloned()
            .collect();
        self.conversation = Conversation {
            messages,
            first: parser.first.clone(),
            pending: parser.ended == Some(false),
        };
        Ok(&self.conversation)
    }

    fn replace(
        &mut self,
        file: &mut File,
        size: u64,
        known_first: Option<String>,
    ) -> io::Result<()> {
        let mut budget = FIRST_BYTES;
        let last_serial = self.parser.last_serial().max(
            self.conversation
                .messages
                .last()
                .map_or(0, |message| message.serial),
        );
        loop {
            let start = size.saturating_sub(budget);
            let bytes = read_slice(file, start, size)?;
            let input = if start == 0 {
                bytes.as_slice()
            } else {
                let boundary = read_slice(file, start - 1, start)? == b"\n";
                if boundary {
                    &bytes
                } else {
                    bytes
                        .iter()
                        .position(|&byte| byte == b'\n')
                        .map_or(&[][..], |i| &bytes[i + 1..])
                }
            };
            let mut parser = Parser::after(last_serial);
            let partial = feed_lines(&mut parser, input);
            if start == 0 || budget >= MAX_BYTES || parser.shown().count() > LIMIT {
                if let Some(first) = known_first {
                    parser.first = Some(first);
                } else if start > 0 {
                    parser.first = first_utterance(file)?;
                }
                self.parser = parser;
                self.partial = partial;
                return Ok(());
            }
            budget = (budget * 4).min(MAX_BYTES);
        }
    }
}

fn first_utterance(file: &mut File) -> io::Result<Option<String>> {
    file.rewind()?;
    let mut reader = BufReader::new(file.take(MAX_BYTES));
    let mut parser = Parser::default();
    let mut line = Vec::new();
    while reader.read_until(b'\n', &mut line)? > 0 {
        if let Ok(line) = std::str::from_utf8(&line) {
            parser.feed(line);
            if parser.first.is_some() {
                return Ok(parser.first);
            }
        }
        line.clear();
    }
    Ok(None)
}

fn read_slice(file: &mut File, start: u64, end: u64) -> io::Result<Vec<u8>> {
    file.seek(SeekFrom::Start(start))?;
    let mut data = vec![0; (end - start) as usize];
    file.read_exact(&mut data)?;
    Ok(data)
}

fn feed_lines(parser: &mut Parser, bytes: &[u8]) -> Vec<u8> {
    let mut lines = bytes.split(|&byte| byte == b'\n').peekable();
    while let Some(line) = lines.next() {
        if lines.peek().is_none() {
            if line.len() > MAX_BYTES as usize {
                return vec![b' '];
            }
            return line.to_vec();
        }
        if let Ok(line) = std::str::from_utf8(line) {
            parser.feed(line);
        }
    }
    Vec::new()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::test_support::Temp;
    use std::{fs::OpenOptions, io::Write};

    #[test]
    fn reads_only_appended_bytes_and_recovers_after_truncation() {
        let home = Temp::new();
        let call = r#"{"type":"assistant","message":{"id":"a","content":[{"type":"tool_use","id":"b","name":"Bash","input":{"command":"printf example"}}]}}"#;
        let path = home.write("chat.jsonl", &format!("{call}\n{{broken\n"));
        let mut cache = TranscriptCache::default();
        let first = cache.refresh(&path).unwrap().messages.clone();
        let mut file = OpenOptions::new().append(true).open(&path).unwrap();
        write!(file, "{{\"type\":\"user\",\"message\":").unwrap();
        assert_eq!(cache.refresh(&path).unwrap().messages, first);
        writeln!(
            file,
            r#"{{"content":[{{"type":"tool_result","tool_use_id":"b","content":"example"}}]}}}}"#
        )
        .unwrap();
        let conversation = cache.refresh(&path).unwrap();
        assert_eq!(
            conversation.messages[0].steps[0].result.as_deref(),
            Some("example")
        );
        home.write(
            "chat.jsonl",
            "{\"type\":\"user\",\"message\":{\"content\":\"new\"}}\n",
        );
        assert_eq!(cache.refresh(&path).unwrap().messages[0].text, "new");
    }

    #[test]
    fn expands_tail_for_short_conversations_and_caps_read_window() {
        let home = Temp::new();
        let entry = "{\"type\":\"user\",\"message\":{\"content\":\"old\"}}\n";
        let padded = |len| format!("{entry}{}\n", "x".repeat(len));
        let path = home.write("chat.jsonl", &padded(FIRST_BYTES as usize + 1));
        assert_eq!(
            TranscriptCache::default().refresh(&path).unwrap().messages[0].text,
            "old"
        );
        home.write("chat.jsonl", &padded(MAX_BYTES as usize + 1));
        assert!(
            TranscriptCache::default()
                .refresh(&path)
                .unwrap()
                .messages
                .is_empty()
        );
    }

    #[test]
    fn shows_a_complete_final_record_once_when_the_newline_arrives_later() {
        let home = Temp::new();
        let path = home.write(
            "example.jsonl",
            r#"{"type":"user","message":{"content":"Fix login"}}"#,
        );
        let mut cache = TranscriptCache::default();
        let before = cache.refresh(&path).unwrap().clone();
        assert_eq!(before.messages[0].text, "Fix login");
        OpenOptions::new()
            .append(true)
            .open(&path)
            .unwrap()
            .write_all(b"\n")
            .unwrap();
        let after = cache.refresh(&path).unwrap();
        assert_eq!(before.messages, after.messages);
        assert!(before.same_newest(after));
    }
    #[test]
    fn unchanged_stamp_skips_the_body_and_append_reads_only_the_suffix() {
        let home = Temp::new();
        let original = "{\"type\":\"user\",\"message\":{\"content\":\"original\"}}\n";
        let changed = original.replace("original", "modified");
        let path = home.write("append.jsonl", original);
        let mut cache = TranscriptCache::default();
        assert_eq!(cache.refresh(&path).unwrap().messages[0].text, "original");
        let modified = fs::metadata(&path).unwrap().modified().unwrap();
        let mut file = OpenOptions::new().write(true).open(&path).unwrap();
        file.write_all(changed.as_bytes()).unwrap();
        file.set_modified(modified).unwrap();
        assert_eq!(cache.refresh(&path).unwrap().messages[0].text, "original");

        file.seek(SeekFrom::End(0)).unwrap();
        writeln!(
            file,
            r#"{{"type":"user","message":{{"content":"appended"}}}}"#
        )
        .unwrap();
        let words: Vec<_> = cache
            .refresh(&path)
            .unwrap()
            .messages
            .iter()
            .map(|message| message.text.as_str())
            .collect();
        assert_eq!(words, ["original", "appended"]);
    }

    #[test]
    fn reads_the_same_first_utterance_when_opened_after_the_tail_grows() {
        use crate::agent::Agent;
        let home = Temp::new();
        let prefix = concat!(
            "{\"type\":\"user\",\"isMeta\":true,\"message\":{\"content\":\"reminder\"}}\n",
            "{\"type\":\"user\",\"message\":{\"content\":\"<local-command-stdout>x</local-command-stdout>\"}}\n",
            "{\"type\":\"user\",\"message\":{\"content\":\"質問 0\"}}\n",
        );
        let path = home.write("long.jsonl", prefix);
        let mut watching = TranscriptCache::default();
        assert_eq!(
            watching.refresh(&path).unwrap().first.as_deref(),
            Some("質問 0")
        );
        let mut file = OpenOptions::new().append(true).open(&path).unwrap();
        let response = "a".repeat(4000);
        for n in 0..400 {
            if n > 0 {
                writeln!(
                    file,
                    r#"{{"type":"user","message":{{"content":"質問 {n}"}}}}"#
                )
                .unwrap();
            }
            writeln!(file, r#"{{"type":"assistant","message":{{"content":[{{"type":"text","text":"{response}"}}]}}}}"#).unwrap();
        }
        let mut reopening = TranscriptCache::default();
        for cache in [&mut watching, &mut reopening] {
            let chat = cache.refresh(&path).unwrap();
            assert_eq!(chat.messages.len(), 100);
            assert_ne!(chat.messages[0].text, "質問 0");
            assert_eq!(Agent::default().name(chat.first.as_deref()), "質問 0");
        }
    }

    #[test]
    fn assigns_fresh_serials_after_replacing_the_transcript() {
        let home = Temp::new();
        let line = "{\"type\":\"user\",\"message\":{\"content\":\"original\"}}\n";
        let path = home.write("original.jsonl", &line.repeat(119));
        let mut file = OpenOptions::new().append(true).open(&path).unwrap();
        write!(file, "{}", line.trim_end()).unwrap();
        let mut cache = TranscriptCache::default();
        assert_eq!(
            cache
                .refresh(&path)
                .unwrap()
                .messages
                .last()
                .unwrap()
                .serial,
            120
        );
        let replacement = home.write("replacement.jsonl", line);
        fs::rename(replacement, &path).unwrap();
        assert_eq!(cache.refresh(&path).unwrap().messages[0].serial, 121);
    }
}

//! Native history ranges used by project transfers. A fork names a point
//! in another session. Never copy a newer, unrelated turn from that file.
use std::collections::HashSet;
use std::fs::File;
use std::io::{BufRead, BufReader, Read, Seek, SeekFrom};

use anyhow::Result;
use serde_json::Value;

#[derive(Default)]
pub(crate) struct Range {
    pub full: bool,
    pub marks: HashSet<String>,
    pub prefix: u64,
}

impl Range {
    pub fn bytes(&self, input: &mut File) -> Result<Option<u64>> {
        input.rewind()?;
        if self.full {
            return Ok(Some(input.metadata()?.len()));
        }
        let mut end = self.prefix;
        if end > 0 {
            if end > input.metadata()?.len() {
                return Ok(None);
            }
            input.seek(SeekFrom::Start(end - 1))?;
            let mut last = [0];
            input.read_exact(&mut last)?;
            if last[0] != b'\n' {
                return Ok(None);
            }
            input.rewind()?;
        }
        if !self.marks.is_empty() {
            let mut offset = 0u64;
            let mut reader = BufReader::new(&mut *input);
            let mut line = Vec::new();
            loop {
                line.clear();
                let size = (&mut reader).take(16 << 20).read_until(b'\n', &mut line)?;
                if size == 0 || !line.ends_with(b"\n") {
                    break;
                }
                offset += size as u64;
                let Ok(row) = serde_json::from_slice::<Value>(&line) else {
                    break;
                };
                if row["type"] == "event_msg"
                    && matches!(
                        row["payload"]["type"].as_str(),
                        Some("task_complete" | "turn_aborted")
                    )
                    && row["payload"]["turn_id"]
                        .as_str()
                        .is_some_and(|id| self.marks.contains(id))
                {
                    end = end.max(offset);
                }
            }
            input.rewind()?;
        }
        Ok((end != 0).then_some(end))
    }
}

// Paginated Codex histories refer to the exact byte prefix of an ancestor.
// Keep the chain when a migrated session itself moves to another machine.
pub(crate) fn base(input: &mut File) -> Result<Option<(String, u64)>> {
    input.rewind()?;
    let mut line = Vec::new();
    BufReader::new((&mut *input).take(16 << 20)).read_until(b'\n', &mut line)?;
    input.rewind()?;
    let Ok(row) = serde_json::from_slice::<Value>(&line) else {
        return Ok(None);
    };
    let base = &row["payload"]["history_base"];
    Ok(
        match (base["thread_id"].as_str(), base["end_byte_offset"].as_u64()) {
            (Some(id), Some(end)) if id.len() == 36 && end > 0 => Some((id.to_owned(), end)),
            _ => None,
        },
    )
}

// A Claude JSONL file is a tree. A prefix can include abandoned branches,
// API request logs and summaries. Emit only the selected parent chains.
pub(crate) fn claude_branch(
    input: &mut File,
    output: &mut File,
    marks: &HashSet<String>,
) -> Result<bool> {
    use std::collections::HashMap;
    let mut lines = HashMap::new();
    let mut reader = BufReader::new(&mut *input);
    let mut offset = 0u64;
    let mut buffer = Vec::new();
    loop {
        buffer.clear();
        let size = (&mut reader)
            .take(16 << 20)
            .read_until(b'\n', &mut buffer)?;
        if size == 0 {
            break;
        }
        if !buffer.ends_with(b"\n") || lines.len() >= 500_000 {
            return Ok(false);
        }
        let Ok(row) = serde_json::from_slice::<Value>(&buffer) else {
            return Ok(false);
        };
        if let Some(id) = row["uuid"].as_str() {
            if id.len() > 128 {
                return Ok(false);
            }
            let parent = match row.get("parentUuid") {
                Some(Value::String(s)) if s.len() <= 128 => Some(s.clone()),
                Some(Value::Null) => None,
                _ => {
                    offset += size as u64;
                    continue;
                }
            };
            if lines
                .insert(id.to_owned(), (parent, offset, size as u64))
                .is_some()
            {
                return Ok(false);
            }
        }
        offset += size as u64;
    }
    let mut segments = std::collections::BTreeMap::new();
    for mark in marks {
        let mut current = Some(mark);
        let mut bound = u64::MAX;
        while let Some(key) = current {
            let Some((parent, start, bytes)) = lines.get(key) else {
                return Ok(false);
            };
            if *start >= bound {
                return Ok(false);
            }
            if segments.insert(*start, *bytes).is_some() {
                break;
            }
            bound = *start;
            current = parent.as_ref();
        }
    }
    if segments.is_empty() {
        return Ok(false);
    }
    for (start, bytes) in segments {
        input.seek(SeekFrom::Start(start))?;
        if std::io::copy(&mut input.take(bytes), output)? != bytes {
            return Ok(false);
        }
    }
    output.rewind()?;
    Ok(true)
}

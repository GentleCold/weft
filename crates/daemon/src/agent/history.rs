//! Native history ranges used by project transfers. A fork names a point
//! in another session. Never copy a newer, unrelated turn from that file.
use std::collections::{HashMap, HashSet};
use std::fs::File;
use std::io::{BufRead, BufReader, Read, Write};

mod claude;
pub(crate) use claude::ClaudeLog;

use anyhow::Result;
use serde_json::Value;

#[derive(Default)]
pub(crate) struct Range {
    pub marks: HashMap<String, u64>,
    /// Longest verified prefix needed by any descendant or by this id.
    pub prefix: u64,
    /// Prefix needed by sessions referencing this id directly.
    pub direct: u64,
    pub depth: usize,
    pub checkpoint: Option<String>,
}

mod agy;
pub(crate) use agy::Checkpoints;

// A native prompt can contain several base64-encoded pictures on one line.
const MAX_LINE: u64 = 128 << 20;

// An ancestor can back many Weft forks, each with its own cut. A private
// or incomplete tail must not disqualify an earlier, clean checkpoint.
#[derive(Default)]
pub(crate) struct Rollout {
    base: Option<(String, u64)>,
    turns: HashMap<String, u64>,
    // Byte boundaries are part of Codex's history_base contract. Keep a
    // digest so a concurrent rewrite cannot change the bytes we approved.
    records: Vec<(u64, [u8; 32])>,
}

impl Rollout {
    pub fn read(file: impl Read, id: &str) -> Result<Self> {
        use sha2::{Digest, Sha256};

        let mut log = Self::default();
        let mut public = HashSet::new();
        let mut hash = Sha256::new();
        let mut reader = BufReader::new(file);
        let mut offset = 0;
        let mut line = Vec::new();
        while log.records.len() < 500_000 {
            line.clear();
            let size = (&mut reader).take(MAX_LINE).read_until(b'\n', &mut line)?;
            if !line.ends_with(b"\n") {
                break;
            }
            if offset == 0 {
                let Some(meta) = header(&line).filter(|m| m.id == id) else {
                    break;
                };
                log.base = meta.base();
            } else {
                let Ok(row) = serde_json::from_slice::<CodexRow>(&line) else {
                    break;
                };
                if row.r#type == "session_meta" || !row.payload.exportable(&line, &mut public) {
                    break;
                }
                if let Some(turn) = row.mark() {
                    if turn.is_empty() || log.turns.contains_key(turn) {
                        break;
                    }
                    log.turns.insert(turn.to_owned(), offset + size as u64);
                }
            }
            offset += size as u64;
            hash.update(&line);
            log.records.push((offset, hash.clone().finalize().into()));
        }
        Ok(log)
    }

    pub fn base(&self) -> Option<&(String, u64)> {
        self.base.as_ref()
    }

    /// A transferred file can cover several destination CLI homes. Each
    /// receives only its own checkpoints and the bytes its forks inherit.
    pub fn prefix(
        &self,
        marks: &mut HashMap<String, u64>,
        inherited: &HashSet<u64>,
    ) -> Result<u64> {
        let mut end = 0;
        for (mark, boundary) in marks {
            let bytes = self
                .turns
                .get(mark)
                .ok_or_else(|| anyhow::anyhow!("missing Codex checkpoint"))?;
            *boundary = *bytes;
            end = end.max(*bytes);
        }
        for &bytes in inherited {
            anyhow::ensure!(self.digest(bytes).is_some(), "invalid Codex parent range");
            end = end.max(bytes);
        }
        anyhow::ensure!(end > 0, "empty Codex history");
        Ok(end)
    }

    fn digest(&self, end: u64) -> Option<&[u8; 32]> {
        let i = self.records.binary_search_by_key(&end, |r| r.0).ok()?;
        Some(&self.records[i].1)
    }
}

#[derive(Default)]
pub(crate) struct Rollouts(HashMap<String, Rollout>);

impl Rollouts {
    /// Resolve an inherited turn to its own rollout. Commit the lengths
    /// only once the entire chain to that point has been checked.
    pub fn include(
        &mut self,
        point: &mut super::Origin,
        ranges: &mut HashMap<String, Range>,
        open: impl Fn(&str) -> Result<Option<File>>,
    ) -> Result<bool> {
        let Some(at) = point.at.as_deref() else {
            return Ok(false);
        };
        let mut id = point.session.clone();
        let mut seen = HashSet::new();
        let mut limit = None;
        let mut chain = Vec::new();
        while seen.len() < 64 && seen.insert(id.clone()) {
            let log = match self.0.entry(id.clone()) {
                std::collections::hash_map::Entry::Occupied(entry) => entry.into_mut(),
                std::collections::hash_map::Entry::Vacant(entry) => {
                    let Some(file) = open(&id)? else {
                        return Ok(false);
                    };
                    entry.insert(Rollout::read(file, &id)?)
                }
            };
            if chain.is_empty() {
                // While locating an inherited turn only the header and the
                // target turn must fit. The rest of the parent's referenced
                // range can contain a later private turn we will never copy.
                if limit
                    .is_some_and(|end| log.records.first().is_none_or(|(header, _)| *header > end))
                {
                    return Ok(false);
                }
                if let Some(&end) = log
                    .turns
                    .get(at)
                    .filter(|&&n| limit.is_none_or(|max| n <= max))
                {
                    chain.push((id.clone(), end));
                }
            } else if let Some(end) = limit {
                if log.digest(end).is_none() {
                    return Ok(false);
                }
                chain.push((id.clone(), end));
            }
            if let Some((parent, bytes)) = &log.base {
                id.clone_from(parent);
                limit = Some(*bytes);
                continue;
            }
            let Some((source, _)) = chain.first() else {
                return Ok(false);
            };
            point.session.clone_from(source);
            // Children are sent first so the receiver can authorize each
            // parent file from the child's header before installing it.
            for (depth, (name, end)) in chain.into_iter().rev().enumerate() {
                let range = ranges.entry(name.clone()).or_default();
                range.depth = depth;
                range.prefix = range.prefix.max(end);
                if name == point.session {
                    range.direct = range.direct.max(end);
                }
            }
            return Ok(true);
        }
        Ok(false)
    }

    pub fn parent(&self, id: &str) -> Option<(&str, u64)> {
        self.0
            .get(id)?
            .base
            .as_ref()
            .map(|(id, bytes)| (id.as_str(), *bytes))
    }

    pub fn copy(&self, id: &str, input: File, out: &mut impl Write, end: u64) -> Result<()> {
        use sha2::{Digest, Sha256};
        let digest = self.0.get(id).and_then(|log| log.digest(end));
        let mut hash = Sha256::new();
        let mut reader = input.take(end);
        let mut buf = [0; 64 * 1024];
        while reader.limit() > 0 {
            let size = reader.read(&mut buf)?;
            anyhow::ensure!(size > 0, "truncated Codex history");
            hash.update(&buf[..size]);
            out.write_all(&buf[..size])?;
        }
        let actual: [u8; 32] = hash.finalize().into();
        anyhow::ensure!(
            digest == Some(&actual),
            "Codex history changed during export"
        );
        Ok(())
    }
}

#[derive(serde::Deserialize)]
struct SessionMeta {
    id: String,
    history_base: Option<HistoryBase>,
}

#[derive(serde::Deserialize)]
struct HistoryBase {
    thread_id: String,
    end_byte_offset: u64,
}

impl SessionMeta {
    fn base(self) -> Option<(String, u64)> {
        self.history_base.map(|b| (b.thread_id, b.end_byte_offset))
    }
}

fn header(line: &[u8]) -> Option<SessionMeta> {
    #[derive(serde::Deserialize)]
    struct Header {
        r#type: String,
        payload: SessionMeta,
    }
    let row: Header = serde_json::from_slice(line).ok()?;
    if row.r#type != "session_meta"
        || row
            .payload
            .history_base
            .as_ref()
            .is_some_and(|b| b.thread_id.len() != 36 || b.end_byte_offset == 0)
    {
        return None;
    }
    Some(row.payload)
}

#[derive(serde::Deserialize)]
struct CodexRow {
    r#type: String,
    payload: Event,
}

impl CodexRow {
    fn mark(&self) -> Option<&str> {
        if self.r#type == "event_msg"
            && matches!(
                self.payload.r#type.as_str(),
                "task_complete" | "turn_aborted"
            )
        {
            self.payload.turn_id.as_deref()
        } else {
            None
        }
    }
}

#[derive(serde::Deserialize)]
struct Event {
    #[serde(default)]
    r#type: String,
    turn_id: Option<String>,
    name: Option<String>,
    call_id: Option<String>,
    questions: Option<Vec<Value>>,
    #[serde(default, alias = "isSecret", alias = "secret", alias = "writeOnly")]
    is_secret: bool,
    format: Option<Value>,
}

impl Event {
    fn exportable(&self, bytes: &[u8], public: &mut HashSet<String>) -> bool {
        // Later byte prefixes would include the messages that the user
        // removed. Only checkpoints before a rollback are independently safe.
        if self.r#type == "thread_rolled_back"
            || self.is_secret
            || self
                .format
                .as_ref()
                .is_some_and(|value| value == "password")
            || self
                .questions
                .as_ref()
                .is_some_and(|q| q.iter().any(super::secret))
        {
            return false;
        }
        // A rollout is byte-addressed. Omit a private range instead of
        // rewriting it and invalidating checkpoints in dependent forks.
        if self.r#type.starts_with("mcp") {
            let Ok(row) = serde_json::from_slice::<Value>(bytes) else {
                return false;
            };
            let payload = &row["payload"];
            if private_metadata(payload)
                || !payload["result"]["meta"].is_null()
                || !payload["error"]["data"].is_null()
                || !payload["result"]["Err"]["data"].is_null()
            {
                return false;
            }
        }
        let name = self.name.as_deref().unwrap_or(&self.r#type);
        if matches!(
            name,
            "request_user_input" | "request_user_input_async" | "item/tool/requestUserInput"
        ) {
            // The original tool arguments are themselves JSON in a string.
            let Ok(row) = serde_json::from_slice::<Value>(bytes) else {
                return false;
            };
            let payload = &row["payload"];
            let args = payload
                .get("arguments")
                .or_else(|| payload.get("input"))
                .unwrap_or(payload);
            let parsed;
            let input = if let Some(encoded) = args.as_str() {
                let Ok(value) = serde_json::from_str::<Value>(encoded) else {
                    return false;
                };
                parsed = value;
                &parsed
            } else {
                args
            };
            if input["questions"].as_array().is_none_or(Vec::is_empty) || private_questions(input) {
                return false;
            }
        }
        // Do not infer privacy by searching encoded tool output. Only
        // include replies to calls that were themselves safe to copy.
        if matches!(
            name,
            "mcpServer/elicitation/request" | "elicitation_request" | "elicitation_response"
        ) {
            return false;
        }
        match self.r#type.as_str() {
            "function_call"
            | "custom_tool_call"
            | "local_shell_call"
            | "request_user_input"
            | "request_user_input_async"
            | "item/tool/requestUserInput" => {
                if let Some(id) = &self.call_id {
                    return public.insert(id.clone());
                }
            }
            "function_call_output" | "custom_tool_call_output" | "request_user_input_response" => {
                return self.call_id.as_ref().is_some_and(|id| public.remove(id));
            }
            _ => {}
        }
        true
    }
}

pub(super) fn private_metadata(value: &Value) -> bool {
    match value {
        Value::Object(map) => map.contains_key("_meta") || map.values().any(private_metadata),
        Value::Array(list) => list.iter().any(private_metadata),
        _ => false,
    }
}

fn private_questions(input: &Value) -> bool {
    super::secret(input)
        || input["questions"]
            .as_array()
            .is_some_and(|qs| qs.iter().any(super::secret))
}

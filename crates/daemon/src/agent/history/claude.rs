//! Native Claude logs are trees. Resolve all checkpoints in one walk so
//! an unfinished branch never prevents exporting a completed sibling.

use std::collections::{HashMap, HashSet};
use std::fs::File;
use std::io::{BufRead, BufReader, Read, Seek, SeekFrom, Write};

use anyhow::{ensure, Result};
use serde_json::Value;
use sha2::{Digest, Sha256};

#[derive(Default)]
pub(crate) struct ClaudeLog {
    ids: HashMap<String, usize>,
    lines: Vec<Line>,
}

struct Line {
    parent: Option<usize>,
    start: u64,
    len: u64,
    hash: [u8; 32],
    replies: Vec<usize>,
    assistant: bool,
    user: bool,
    complete: bool,
}

#[derive(Default)]
struct Node {
    calls: Vec<String>,
    results: Vec<String>,
    children: Vec<usize>,
    only_results: bool,
    private: bool,
}

impl ClaudeLog {
    pub fn read(file: impl Read, exporting: bool) -> Result<Self> {
        Self::scan(file, exporting, false, |_| {})
    }

    /// Decode once for both transcript and checkpoint selection. Retain
    /// message bodies only when the caller needs them for an import.
    pub(crate) fn import(file: File, keep: impl FnMut(Value)) -> Result<Self> {
        Self::scan(file, false, true, keep)
    }

    fn scan(
        file: impl Read,
        exporting: bool,
        whole: bool,
        mut keep: impl FnMut(Value),
    ) -> Result<Self> {
        let mut log = Self::default();
        let mut tree: Vec<Node> = Vec::new();
        let mut roots = Vec::new();
        let mut reader = BufReader::new(file);
        let mut offset = 0u64;
        let mut buffer = Vec::new();
        let mut budget = 500_000usize;
        let mut complete = false;
        let mut missing_branch = false;
        'rows: while tree.len() < 500_000 {
            buffer.clear();
            let len = (&mut reader)
                .take(super::MAX_LINE)
                .read_until(b'\n', &mut buffer)? as u64;
            if len == 0 {
                complete = true;
                break;
            }
            if !buffer.ends_with(b"\n") {
                break;
            }
            let start = offset;
            offset += len;
            let Ok(row) = serde_json::from_slice::<Value>(&buffer) else {
                break;
            };
            if row["isSidechain"] == true {
                continue;
            }
            // A missing parent also makes every descendant unreachable.
            // Never silently import the previous branch when the newest
            // conversation is broken. Independent bounded exports remain valid.
            let message = row["type"] == "user" || row["type"] == "assistant";
            missing_branch |= message;
            let Some(id) = row["uuid"].as_str() else {
                continue;
            };
            let parent = match row.get("parentUuid") {
                Some(Value::String(s)) => {
                    let Some(&at) = log.ids.get(s) else { continue };
                    Some(at)
                }
                Some(Value::Null) => None,
                _ => continue,
            };
            if id.is_empty() || id.len() > 128 || log.ids.contains_key(id) {
                break;
            }
            if message {
                missing_branch = false;
            }
            let assistant = row["type"] == "assistant";
            let mut node = Node {
                private: exporting
                    && (super::private_questions(&row["toolUseResult"])
                        || super::private_metadata(&row)),
                only_results: row["type"] == "user",
                ..Node::default()
            };
            for block in row["message"]["content"].as_array().into_iter().flatten() {
                let (list, key) = match block["type"].as_str() {
                    Some("tool_use") if assistant => {
                        node.private |= super::private_questions(&block["input"]);
                        (&mut node.calls, "id")
                    }
                    Some("tool_result") if row["type"] == "user" => {
                        (&mut node.results, "tool_use_id")
                    }
                    _ => {
                        node.only_results = false;
                        continue;
                    }
                };
                let Some(key) = block[key].as_str() else {
                    break 'rows;
                };
                if key.is_empty() || key.len() > 256 || budget == 0 {
                    break 'rows;
                }
                budget -= 1;
                list.push(key.to_owned());
            }
            node.only_results &= !node.results.is_empty();
            let index = tree.len();
            if let Some(parent) = parent {
                tree[parent].children.push(index);
            } else if node.results.is_empty() {
                roots.push(index);
            }
            log.ids.insert(id.into(), index);
            log.lines.push(Line {
                parent,
                start,
                len,
                hash: Sha256::digest(&buffer).into(),
                replies: Vec::new(),
                assistant,
                user: row["type"] == "user",
                complete: false,
            });
            tree.push(node);
            keep(row);
        }
        ensure!(
            !whole || complete && !missing_branch,
            "Incomplete Claude history. Wait for Claude to finish writing and retry."
        );
        log.resolve(&tree, roots, exporting);
        Ok(log)
    }

    // Parallel replies may be siblings. Charge each matching pure result to
    // its parent and require its bytes to precede any selected checkpoint.
    // Other user messages must themselves be on the selected parent chain.
    fn resolve(&mut self, tree: &[Node], roots: Vec<usize>, exporting: bool) {
        enum Visit<'a> {
            Enter(usize, usize),
            Leave(usize, Vec<&'a str>),
        }
        let mut stack: Vec<_> = roots.into_iter().map(|i| Visit::Enter(i, 0)).collect();
        let mut pending = HashSet::new();
        while let Some(visit) = stack.pop() {
            let (at, mut last) = match visit {
                Visit::Leave(at, removed) => {
                    pending.extend(removed);
                    for call in &tree[at].calls {
                        pending.remove(call.as_str());
                    }
                    continue;
                }
                Visit::Enter(at, last) => (at, last),
            };
            let node = &tree[at];
            if exporting && node.private {
                continue;
            }
            let line = &mut self.lines[at];
            let mut valid = true;
            let mut removed = Vec::new();
            let mut inserted = 0;
            for call in &node.calls {
                if !pending.insert(call.as_str()) {
                    valid = false;
                    break;
                }
                inserted += 1;
            }
            if !valid {
                for call in &node.calls[..inserted] {
                    pending.remove(call.as_str());
                }
                continue;
            }
            let direct = (!node.only_results).then_some(at);
            for reply in direct.into_iter().chain(
                node.children
                    .iter()
                    .copied()
                    .filter(|&i| tree[i].only_results),
            ) {
                let result = &tree[reply];
                if reply != at
                    && !result
                        .results
                        .iter()
                        .any(|id| pending.contains(id.as_str()))
                {
                    continue;
                }
                if exporting && result.private {
                    valid = false;
                    break;
                }
                for id in &result.results {
                    if !pending.remove(id.as_str()) {
                        valid = false;
                        break;
                    }
                    removed.push(id.as_str());
                }
                if reply != at {
                    last = last.max(reply);
                    line.replies.push(reply);
                }
            }
            stack.push(Visit::Leave(at, removed));
            if valid {
                line.complete = pending.is_empty() && last <= at;
                for &child in node
                    .children
                    .iter()
                    .filter(|&&i| !tree[i].only_results)
                    .chain(&line.replies)
                {
                    stack.push(Visit::Enter(child, last));
                }
            }
        }
    }

    /// A compaction may reset the physical parent. Follow a verified
    /// logical parent in the visible transcript only, never a nearby sibling.
    pub(crate) fn visible(&self, rows: &[Value]) -> Vec<bool> {
        self.select(rows.len().checked_sub(1), |i| {
            let row = &rows[i];
            if row["subtype"] != "compact_boundary" {
                return None;
            }
            let at = *self.ids.get(row["logicalParentUuid"].as_str()?)?;
            (at < i && self.lines[at].complete).then_some(at)
        })
    }

    fn select(
        &self,
        ends: impl IntoIterator<Item = usize>,
        previous: impl Fn(usize) -> Option<usize>,
    ) -> Vec<bool> {
        let mut include = vec![false; self.lines.len()];
        for end in ends {
            let mut next = Some(end);
            while let Some(i) = next {
                if include[i] {
                    break;
                }
                include[i] = true;
                let line = &self.lines[i];
                for &reply in &line.replies {
                    include[reply] = true;
                }
                next = line.parent.or_else(|| previous(i));
            }
        }
        include
    }

    pub fn has(&self, mark: &str) -> bool {
        self.ids
            .get(mark)
            .is_some_and(|&i| self.lines[i].complete && self.lines[i].assistant)
    }

    /// A plain --resume follows the latest branch. Only metadata may
    /// follow the checkpoint when recovering an interrupted writer.
    pub fn resumes_at(&self, mark: &str) -> bool {
        let Some(&expected) = self.ids.get(mark) else {
            return false;
        };
        // Late metadata can point back across a newer conversation row.
        if self.lines[expected + 1..]
            .iter()
            .any(|line| line.user || line.assistant)
        {
            return false;
        }
        let mut next = self.lines.len().checked_sub(1);
        while let Some(i) = next {
            let line = &self.lines[i];
            if !line.complete || line.user {
                return false;
            }
            if line.assistant {
                return i == expected;
            }
            next = line.parent;
        }
        false
    }

    /// An existing log may contain metadata and unrelated siblings that
    /// an export deliberately omits. Verify the actual parent chain and all
    /// parallel tool replies in one pass, independently for each branch.
    pub fn shared(&self, other: &Self) -> HashSet<&str> {
        let by_hash: HashMap<_, _> = other.lines.iter().map(|line| (&line.hash, line)).collect();
        let mut matched = Vec::with_capacity(self.lines.len());
        for line in &self.lines {
            let same = line.parent.is_none_or(|at| matched[at])
                && by_hash.get(&line.hash).is_some_and(|there| {
                    line.replies
                        .iter()
                        .map(|&at| &self.lines[at].hash)
                        .eq(there.replies.iter().map(|&at| &other.lines[at].hash))
                });
            matched.push(same);
        }
        self.ids
            .iter()
            .filter(|(id, at)| matched[**at] && self.has(id) && other.has(id))
            .map(|(id, _)| id.as_str())
            .collect()
    }

    pub fn copy(
        &self,
        mut input: impl Read + Seek,
        output: &mut File,
        marks: &mut HashMap<String, u64>,
    ) -> Result<()> {
        let start = input.stream_position()?;
        ensure!(
            !marks.is_empty() && marks.keys().all(|mark| self.has(mark)),
            "missing Claude checkpoint"
        );
        let mut ends: HashMap<_, _> = marks
            .iter_mut()
            .map(|(mark, end)| (self.ids[mark], end))
            .collect();
        let include = self.select(ends.keys().copied(), |_| None);
        let mut offset = 0;
        let mut bytes = Vec::new();
        for (index, (line, keep)) in self.lines.iter().zip(include).enumerate() {
            if !keep {
                continue;
            }
            input.seek(SeekFrom::Start(start + line.start))?;
            bytes.resize(line.len as usize, 0);
            input.read_exact(&mut bytes)?;
            ensure!(
                Sha256::digest(&bytes)[..] == line.hash,
                "Claude history changed during backup"
            );
            output.write_all(&bytes)?;
            offset += line.len;
            // A complete checkpoint includes all its tool replies by this
            // line. Count only bytes selected for this destination home.
            if let Some(end) = ends.remove(&index) {
                *end = offset;
            }
        }
        output.rewind()?;
        Ok(())
    }
}

#[test]
fn interrupted_resume_requires_the_complete_active_branch() {
    let base = concat!(
        "{\"uuid\":\"q\",\"type\":\"user\",\"parentUuid\":null}\n",
        "{\"uuid\":\"a\",\"type\":\"assistant\",\"parentUuid\":\"q\"}\n",
        "{\"uuid\":\"m\",\"type\":\"system\",\"parentUuid\":\"a\"}\n",
    );
    let log =
        |suffix: &str| ClaudeLog::scan(format!("{base}{suffix}").as_bytes(), false, true, |_| {});
    assert!(log("").unwrap().resumes_at("a"));
    assert!(log("{").is_err());
    let fork = log("{\"uuid\":\"b\",\"type\":\"assistant\",\"parentUuid\":\"q\"}\n").unwrap();
    assert!(fork.has("a") && !fork.resumes_at("a") && fork.resumes_at("b"));
    let pending = log("{\"uuid\":\"p\",\"type\":\"user\",\"parentUuid\":\"a\"}\n").unwrap();
    assert!(!pending.resumes_at("a"));
    let late = log(concat!(
        r#"{"uuid":"b","type":"assistant","parentUuid":"q"}"#,
        "\n",
        r#"{"uuid":"late","type":"system","parentUuid":"a"}"#,
        "\n",
    ))
    .unwrap();
    assert!(!late.resumes_at("a") && !late.resumes_at("b"));
}

//! A parent and its sub-agents can stream block zero concurrently. A
//! complete assistant event may echo just one block of the native message.
use std::collections::BTreeMap;

use super::super::context::{tokens, window};
use super::{
    printed, prose, tool_body, tool_kind, uncarded, Adapter, AgentEvent, HashMap, ItemBody,
    ToolStatus, Value,
};

#[derive(Default)]
pub(super) struct Channel {
    current: String,
    aliases: HashMap<String, String>,
    messages: HashMap<String, BTreeMap<u64, Block>>,
    requests: HashMap<String, Request>,
    corrections: Vec<Correction>,
    seen: std::collections::HashSet<(String, String)>,
    tool_starts: std::collections::HashSet<String>,
    tool_positions: HashMap<String, Vec<(u64, String)>>,
    pub(super) compacting: Option<String>,
    pub(super) pending: std::collections::HashSet<String>,
}

#[derive(Default)]
struct Request {
    model: Option<String>,
    input: Option<(u32, u32)>,
    output: u32,
    replies: Vec<String>,
}

impl Request {
    fn read(&mut self, message: &Value) {
        if let Some(model) = message["model"].as_str() {
            self.model = Some(model.to_owned());
        }
        // An echo can omit the cache breakdown present at message_start.
        if self.input.is_some() {
            return;
        }
        let usage = &message["usage"];
        let cache = |key: &str| usage.get(key).map_or(Some(0), tokens);
        if let (Some(input), Some(read), Some(created)) = (
            tokens(&usage["input_tokens"]),
            cache("cache_read_input_tokens"),
            cache("cache_creation_input_tokens"),
        ) {
            self.input = input
                .checked_add(read)
                .and_then(|n| n.checked_add(created))
                .filter(|n| *n > 0)
                .map(|n| (n, read));
        }
    }

    // Deltas and assistant echoes report the running output of one API message.
    fn update(&mut self, usage: &Value, turn: &mut super::Usage) -> bool {
        let Some((input, cached)) = self.input else {
            return false;
        };
        turn.input = input.into();
        turn.cached = cached.into();
        if let Some(output) = tokens(&usage["output_tokens"]) {
            turn.output += u64::from(output.saturating_sub(self.output));
            self.output = self.output.max(output);
        }
        true
    }
}

#[derive(Debug, PartialEq)]
enum Echo {
    Finish(String),
    Update(String),
    Duplicate,
}

// A one-part echo can omit the block index. Only let it correct a
// block that was already awaiting confirmation when the echo arrived.
struct Correction {
    key: String,
    candidates: Vec<u64>,
    uuid: String,
    thought: bool,
    text: String,
}

fn complete(id: String, thought: bool, text: String, parent: Option<&str>) -> AgentEvent {
    let body = if thought {
        ItemBody::Thought { text, done: true }
    } else {
        ItemBody::Agent { text, done: true }
    };
    AgentEvent::placed(id, body, parent)
}

struct Block {
    id: String,
    thought: bool,
    text: String,
    // Some providers omit the event UUID. An empty string records that echo.
    echo_id: Option<String>,
    deferred: Option<(String, String)>,
    done: bool,
}

impl Block {
    fn stop(&mut self, parent: Option<&str>) -> Option<AgentEvent> {
        if self.done || self.echo_id.is_some() {
            self.done = true;
            return None;
        }
        self.done = true;
        if let Some((id, text)) = self.deferred.take() {
            self.echo_id = Some(id);
            if self.text.trim().is_empty() {
                self.text.clone_from(&text);
                return Some(complete(self.id.clone(), self.thought, text, parent));
            }
        }
        (!self.text.is_empty()).then(|| AgentEvent::finished(self.id.clone()))
    }
}

impl Channel {
    pub(super) fn has_model_output(&self) -> bool {
        !self.requests.is_empty() || !self.messages.is_empty() || !self.tool_starts.is_empty()
    }

    // modelUsage is cumulative and may include helpers or earlier models.
    // Read only the capacity for the model that produced this message.
    pub(super) fn contexts(&self, events: &super::Events, models: &Value) {
        for request in self.requests.values() {
            let Some((used, _)) = request.input else {
                continue;
            };
            let model = match &request.model {
                Some(name) => models.get(name),
                None => models
                    .as_object()
                    .filter(|m| m.len() == 1)
                    .and_then(|m| m.values().next()),
            };
            let reading = weft_proto::ContextUsage {
                used,
                window: model.and_then(|m| window(&m["contextWindow"])),
                input_only: true,
            };
            for id in &request.replies {
                let _ = events.send(AgentEvent::Context {
                    id: id.clone(),
                    reading,
                });
            }
        }
    }

    pub(super) fn unfinished(&self) -> impl Iterator<Item = String> + '_ {
        self.messages
            .values()
            .flat_map(|blocks| blocks.values())
            .filter(|block| !block.text.is_empty() && !block.done && block.echo_id.is_none())
            .map(|block| block.id.clone())
            .chain(self.compacting.iter().cloned())
            .chain(self.pending.iter().cloned())
    }

    // Some providers use an API envelope ID for the stream and the native
    // message ID for its complete assistant blocks. Keep both in one channel.
    fn start(&mut self, api: Option<&str>, native: Option<&str>) {
        self.current = api
            .or(native)
            .map_or_else(weft_common::new_id, str::to_owned);
        if let (Some(api), Some(native)) = (api, native) {
            if api != native {
                self.aliases.insert(native.into(), api.into());
            }
        }
    }

    fn key<'a>(&'a self, id: &'a str) -> &'a str {
        self.aliases.get(id).map_or(id, String::as_str)
    }

    // Decide once for the whole snapshot. A fragment may omit earlier
    // thoughts or tools, shifting every following block. A complete array
    // keeps its indices even when several streams have a common prefix.
    fn snapshot(&self, key: Option<&str>, parts: &[Value]) -> bool {
        let key = key.unwrap_or(&self.current);
        let matches = |index: u64, kind: &str| {
            parts
                .get(index as usize)
                .is_some_and(|part| part["type"] == kind)
        };
        parts.len() > 1
            && self.tool_positions.get(key).is_none_or(|tools| {
                tools.iter().all(|(index, id)| {
                    matches(*index, "tool_use") && parts[*index as usize]["id"] == *id
                })
            })
            && self.messages.get(key).is_some_and(|blocks| {
                blocks.iter().all(|(&index, block)| {
                    matches(index, if block.thought { "thinking" } else { "text" })
                })
            })
    }

    // One assistant event can carry just one block, or repeat earlier
    // blocks of the same message. Never merge prose across native messages.
    fn echo(
        &mut self,
        key: Option<&str>,
        index: Option<u64>,
        uuid: Option<&str>,
        thought: bool,
        text: &str,
    ) -> Option<Echo> {
        let key = key.unwrap_or(&self.current);
        let blocks = self.messages.get_mut(key)?;
        // Providers can trim the final event on either side of block_stop.
        let normalized = text.trim();
        let same = |b: &Block| b.text == text || b.text.trim() == normalized;
        let matches = |b: &Block| b.thought == thought && b.echo_id.is_some() && same(b);
        let prefix = |b: &Block| {
            let start = b.text.trim();
            !start.is_empty() && normalized.starts_with(start)
        };
        let block = if let Some(index) = index {
            let block = blocks.get_mut(&index).filter(|b| b.thought == thought)?;
            // A complete array can revise a previously acknowledged part.
            // The index still identifies the original transcript row.
            if matches(block) {
                return Some(Echo::Duplicate);
            }
            block
        } else {
            let repeated = blocks.values().any(matches);
            // Echoes can arrive out of order, or extend a truncated stream
            // even after block_stop. Only an unambiguous prefix can
            // identify a row before the other blocks are acknowledged.
            let pending = |b: &Block| b.thought == thought && b.echo_id.is_none();
            // Only one unacknowledged block may accept a correction.
            // A replay of an earlier block is never such a correction.
            let single = !repeated && blocks.values().filter(|b| pending(b)).nth(1).is_none();
            // An empty live block may still receive its first delta. A
            // correction for an earlier row must not silence that stream.
            let empty = repeated
                || blocks
                    .values()
                    .filter(|b| pending(b))
                    .all(|b| b.done && b.text.trim().is_empty());
            let ambiguous = !repeated
                && blocks
                    .values()
                    .filter(|b| pending(b) && prefix(b))
                    .nth(1)
                    .is_some();
            let candidate = blocks
                .values_mut()
                .rev()
                .filter(|b| pending(b))
                .filter(|b| {
                    same(b)
                        || single
                        || (empty && b.text.trim().is_empty())
                        || (!repeated && !ambiguous && prefix(b))
                })
                .max_by_key(|b| (b.text == text, same(b), b.text.trim().len()));
            let Some(next) = candidate else {
                if repeated {
                    return Some(Echo::Duplicate);
                }
                if single {
                    return None;
                }
                if !self.corrections.iter().any(|c| {
                    c.key == key
                        && c.thought == thought
                        && c.text.trim() == normalized
                        && uuid.is_none_or(|id| id == c.uuid)
                }) {
                    self.corrections.push(Correction {
                        key: key.to_owned(),
                        candidates: blocks
                            .iter()
                            .filter_map(|(&i, b)| {
                                (pending(b) && (!ambiguous || prefix(b))).then_some(i)
                            })
                            .collect(),
                        uuid: uuid.unwrap_or_default().to_owned(),
                        thought,
                        text: text.to_owned(),
                    });
                }
                return Some(Echo::Duplicate);
            };
            // A reissued UUID cannot distinguish a replay from a new
            // empty block with identical final text. Wait for its deltas.
            if repeated && !next.done {
                next.deferred = Some((uuid.unwrap_or_default().to_owned(), text.to_owned()));
                return Some(Echo::Duplicate);
            }
            next
        };
        block.deferred = None;
        block.echo_id = Some(uuid.unwrap_or_default().to_owned());
        Some(if !same(block) {
            text.clone_into(&mut block.text);
            Echo::Update(block.id.clone())
        } else if block.done {
            Echo::Duplicate
        } else {
            Echo::Finish(block.id.clone())
        })
    }

    // A new reply must not appear before unplaced prose from a completed
    // message. Leave interleaved streams open until their blocks stop.
    fn before_reply(&mut self, events: &super::Events, parent: Option<&str>, key: Option<&str>) {
        if self.corrections.is_empty() {
            return;
        }
        let next = key.map_or(self.current.as_str(), |id| self.key(id));
        if self
            .corrections
            .iter()
            .all(|c| c.key != next && c.candidates.iter().all(|i| self.messages[&c.key][i].done))
        {
            self.reconcile(events, parent, true);
        }
    }

    // Match after the entire envelope so an indexed snapshot takes
    // precedence. At channel close preserve genuinely unmatched prose.
    pub(super) fn reconcile(
        &mut self,
        events: &super::Events,
        parent: Option<&str>,
        closing: bool,
    ) {
        self.corrections.retain_mut(|c| {
            let blocks = self.messages.get_mut(&c.key).unwrap();
            c.candidates.retain(|index| blocks[index].echo_id.is_none());
            // Equal words can occupy two separate positions in the same
            // envelope. A distinct part can still confirm a remaining row.
            if blocks.values().any(|b| {
                b.thought == c.thought
                    && b.text.trim() == c.text.trim()
                    && b.echo_id.as_ref().is_some_and(|id| {
                        id == &c.uuid || c.uuid.is_empty() || c.candidates.is_empty()
                    })
            }) {
                return false;
            }
            // A later delta may identify an early fragment. Prefer that
            // exact match before applying a correction or adding a new row.
            let exact = c.candidates.iter().find(|&&index| {
                let b = &blocks[&index];
                (closing || b.done) && b.text.trim() == c.text.trim()
            });
            let id = if let Some(index) = exact.or_else(|| match c.candidates.as_slice() {
                [only] if closing || blocks[only].done => Some(only),
                // At close, no further confirmations can distinguish common prefixes.
                rest if closing => rest
                    .iter()
                    .rev()
                    .filter(|i| {
                        let prefix = blocks[i].text.trim();
                        !prefix.is_empty() && c.text.trim().starts_with(prefix)
                    })
                    .max_by_key(|i| blocks[i].text.trim().len()),
                _ => None,
            }) {
                let block = blocks.get_mut(index).unwrap();
                block.echo_id = Some(std::mem::take(&mut c.uuid));
                block.deferred = None;
                if exact.is_some() {
                    if !block.done {
                        let _ = events.send(AgentEvent::finished(block.id.clone()));
                    }
                    return false;
                }
                block.text.clone_from(&c.text);
                block.id.clone()
            } else if closing {
                let id = if c.uuid.is_empty() {
                    weft_common::new_id()
                } else {
                    std::mem::take(&mut c.uuid)
                };
                if !c.thought {
                    if let Some(request) = self.requests.get_mut(&c.key) {
                        request.replies.push(id.clone());
                    }
                }
                id
            } else {
                return true;
            };
            let _ = events.send(complete(id, c.thought, std::mem::take(&mut c.text), parent));
            false
        });
    }

    // Late keyed events must never redirect subsequent unkeyed deltas.
    fn request(&mut self, id: Option<&str>) -> Option<&mut Request> {
        let id = id.unwrap_or(&self.current);
        self.requests
            .get_mut(self.aliases.get(id).map_or(id, String::as_str))
    }

    fn message(&mut self, id: Option<&str>) -> &mut BTreeMap<u64, Block> {
        let id = id.unwrap_or(&self.current);
        let key = self.aliases.get(id).map_or(id, String::as_str);
        if !self.messages.contains_key(key) {
            self.messages.insert(key.to_owned(), BTreeMap::new());
        }
        self.messages.get_mut(key).unwrap()
    }
}

impl Adapter {
    pub(super) fn assistant(&mut self, parent: Option<&str>, message: &Value) {
        let native = &message["message"];
        let local = native["model"] == "<synthetic>";
        let channel = self.streams.get(parent.unwrap_or_default());
        let key = message["api_message_id"]
            .as_str()
            .filter(|id| !id.is_empty())
            .or_else(|| native["id"].as_str().filter(|id| !id.is_empty()))
            .map(|id| channel.map_or(id, |c| c.key(id)).to_owned());
        let key = key.as_deref();
        let main = if parent.is_none() && !local {
            let channel = self.streams.entry(String::new()).or_default();
            let name = key
                .or_else(|| (!channel.current.is_empty()).then_some(channel.current.as_str()))
                .or_else(|| message["uuid"].as_str())
                .map_or_else(weft_common::new_id, str::to_owned);
            let request = channel.requests.entry(name.clone()).or_default();
            request.read(native);
            if request.update(&native["usage"], &mut self.usage) {
                self.emit(AgentEvent::Usage(self.usage));
            }
            Some(name)
        } else {
            None
        };
        let blocks = native["content"].as_array().map_or(&[][..], Vec::as_slice);
        let channel = self
            .streams
            .entry(parent.unwrap_or_default().into())
            .or_default();
        let uuid = message["uuid"].as_str().filter(|id| !id.is_empty());
        if let Some(uuid) = uuid.filter(|_| !local) {
            // Accept late usage but never replay content or move a native
            // fork checkpoint back behind an accepted revision.
            let name = key.unwrap_or(&channel.current);
            if !channel.seen.insert((name.to_owned(), uuid.to_owned())) {
                return;
            }
        }
        if !blocks.is_empty() {
            channel.before_reply(&self.events, parent, key);
        }
        if let Some(uuid) = uuid.filter(|_| parent.is_none() && !local) {
            let _ = self.events.send(AgentEvent::Mark(Some(uuid.to_owned())));
        }
        let snapshot = !local && channel.snapshot(key, blocks);
        if snapshot {
            let name = key.unwrap_or(&channel.current);
            channel.corrections.retain(|c| {
                c.key != name
                    || !c.candidates.iter().all(|&index| {
                        let kind = if c.thought { "thinking" } else { "text" };
                        blocks
                            .get(index as usize)
                            .and_then(|part| part[kind].as_str())
                            .is_some_and(|text| !text.trim().is_empty())
                    })
            });
        }
        for (index, part) in blocks.iter().enumerate() {
            let kind = part["type"].as_str().unwrap_or_default();
            if kind == "tool_use" {
                if let Some(body) = tool_body(part, &self.cwd) {
                    if let Some(id) = part["id"].as_str() {
                        if let Some(parent) = parent {
                            self.streams
                                .entry(parent.into())
                                .or_default()
                                .pending
                                .insert(id.into());
                        }
                        self.emit(AgentEvent::placed(id.into(), body, parent));
                    }
                }
                continue;
            }
            if !matches!(kind, "text" | "thinking") {
                continue;
            }
            let Some(text) = part[kind].as_str().filter(|s| !s.trim().is_empty()) else {
                continue;
            };
            let thought = kind == "thinking";
            let channel = self
                .streams
                .get_mut(parent.unwrap_or_default())
                .filter(|_| !local);
            let position = snapshot.then_some(index as u64);
            // A fragment can contain several equal parts under one event UUID.
            let event_id = uuid.map(|uuid| format!("{uuid}-{index}"));
            let echo =
                channel.and_then(|c| c.echo(key, position, event_id.as_deref(), thought, text));
            let streamed = echo.is_some();
            let id = match echo {
                Some(Echo::Duplicate) => continue,
                Some(Echo::Finish(id)) => {
                    self.emit(AgentEvent::finished(id));
                    continue;
                }
                Some(Echo::Update(id)) => id,
                None => event_id.unwrap_or_else(weft_common::new_id),
            };
            if local && !thought && parent.is_none() {
                self.local_output(id, text);
                continue;
            }
            let text = if local {
                printed(text)
            } else {
                text.to_owned()
            };
            if !thought && !streamed {
                if let Some(request) = main
                    .as_ref()
                    .and_then(|key| self.streams.get_mut("")?.requests.get_mut(key))
                {
                    request.replies.push(id.clone());
                }
            }
            self.emit(complete(id, thought, text, parent));
        }
        if let Some(channel) = self.streams.get_mut(parent.unwrap_or_default()) {
            channel.reconcile(&self.events, parent, false);
        }
    }

    pub(super) fn stream(&mut self, parent: Option<&str>, message: &Value) {
        let event = &message["event"];
        let index = event["index"].as_u64().unwrap_or(0);
        let key = message["api_message_id"]
            .as_str()
            .filter(|id| !id.is_empty());
        let channel = self
            .streams
            .entry(parent.unwrap_or_default().into())
            .or_default();
        let kind = event["type"].as_str().unwrap_or("");
        match kind {
            "message_start" => {
                channel.start(
                    key,
                    event["message"]["id"].as_str().filter(|id| !id.is_empty()),
                );
                if parent.is_some() {
                    return;
                }
                channel
                    .requests
                    .entry(channel.current.clone())
                    .or_default()
                    .read(&event["message"]);
            }
            "content_block_start" => {
                let part = &event["content_block"];
                let tool = if part["type"] == "tool_use" {
                    let Some(id) = part["id"].as_str() else {
                        return;
                    };
                    if !channel.tool_starts.insert(id.to_owned()) {
                        return;
                    }
                    Some(id)
                } else {
                    None
                };
                // Some providers omit message_start. Follow each new keyed
                // block, but do not switch back for a replayed block start.
                if let Some(id) = key {
                    let id = channel.key(id);
                    if id != channel.current
                        && !channel
                            .messages
                            .get(id)
                            .is_some_and(|m| m.contains_key(&index))
                    {
                        channel.current = id.to_owned();
                    }
                } else if channel
                    .messages
                    .get(&channel.current)
                    .and_then(|blocks| blocks.get(&index))
                    .is_some_and(|block| block.done || block.echo_id.is_some())
                {
                    // Without a message start or a key, reuse of a finished
                    // index is the only signal that a new reply has begun.
                    channel.start(None, None);
                }
                channel.before_reply(&self.events, parent, key);
                if let Some(id) = tool {
                    let name = channel.key(key.unwrap_or(&channel.current)).to_owned();
                    channel
                        .tool_positions
                        .entry(name)
                        .or_default()
                        .push((index, id.to_owned()));
                }
                match part["type"].as_str().unwrap_or("") {
                    kind @ ("text" | "thinking") => {
                        if channel.message(key).contains_key(&index) {
                            return;
                        }
                        let id = weft_common::new_id();
                        let thought = kind == "thinking";
                        let initial = part[kind].as_str().filter(|s| !s.is_empty());
                        if !thought && parent.is_none() {
                            if let Some(request) = channel.request(key) {
                                request.replies.push(id.clone());
                            }
                        }
                        channel.message(key).insert(
                            index,
                            Block {
                                id: id.clone(),
                                thought,
                                text: initial.unwrap_or_default().to_owned(),
                                echo_id: None,
                                deferred: None,
                                done: false,
                            },
                        );
                        if let Some(text) = initial {
                            self.emit(AgentEvent::placed(id.clone(), prose(thought), parent));
                            self.emit(AgentEvent::Append {
                                id,
                                text: text.into(),
                            });
                        }
                    }
                    "tool_use" if !uncarded(&part["name"]) => {
                        let Some(id) = part["id"].as_str() else {
                            return;
                        };
                        let name = part["name"].as_str().unwrap_or("tool");
                        let body = super::super::step(
                            tool_kind(name),
                            name,
                            None,
                            ToolStatus::Running,
                            Vec::new(),
                        );
                        if parent.is_some() {
                            channel.pending.insert(id.into());
                        }
                        self.emit(AgentEvent::placed(id.into(), body, parent));
                    }
                    _ => {}
                }
            }
            "content_block_delta" => {
                let delta = &event["delta"];
                let text = match delta["type"].as_str() {
                    Some("text_delta") => delta["text"].as_str(),
                    Some("thinking_delta") => delta["thinking"].as_str(),
                    _ => None,
                };
                let Some(text) = text.filter(|t| !t.is_empty()) else {
                    return;
                };
                let Some(block) = channel.message(key).get_mut(&index) else {
                    return;
                };
                if block.done || block.echo_id.is_some() {
                    return;
                }
                let id = block.id.clone();
                let first = block.text.is_empty();
                block.deferred = None;
                block.text.push_str(text);
                if first {
                    let body = prose(block.thought);
                    self.emit(AgentEvent::placed(id.clone(), body, parent));
                }
                self.emit(AgentEvent::Append {
                    id,
                    text: text.to_owned(),
                });
            }
            "content_block_stop" => {
                if let Some(event) = channel
                    .message(key)
                    .get_mut(&index)
                    .and_then(|block| block.stop(parent))
                {
                    let _ = self.events.send(event);
                }
                channel.reconcile(&self.events, parent, false);
            }
            "message_delta" if parent.is_none() => {
                if let Some(request) = channel.request(key) {
                    if request.update(&event["usage"], &mut self.usage) {
                        self.emit(AgentEvent::Usage(self.usage));
                    }
                }
            }
            _ => {}
        }
    }
}

#[cfg(test)]
mod tests {
    use super::super::Turn;
    use super::*;
    use serde_json::json;

    async fn adapter() -> (Adapter, super::super::super::events::Receiver) {
        use std::process::Stdio;

        // Obtain a portable child pipe without requiring a Claude installation.
        let mut child = tokio::process::Command::new(std::env::current_exe().unwrap())
            .arg("--list")
            .stdin(Stdio::piped())
            .stdout(Stdio::null())
            .spawn()
            .unwrap();
        let (events, rx) = super::super::super::events::channel();
        let adapter = Adapter::new(child.stdin.take().unwrap(), events, Default::default());
        child.wait().await.unwrap();
        (adapter, rx)
    }

    #[tokio::test]
    async fn command_receipts_surface_missing_skills_and_print_results_once() {
        let (mut adapter, mut rx) = adapter().await;
        let result = |text: &str| {
            json!({
                "type":"result", "subtype":"success", "is_error":false, "num_turns":2, "result":text
            })
        };
        adapter.command = true;
        let missing = "Unknown skill: example";
        for echo in [
            None,
            Some(json!({"type":"system","subtype":"local_command_output","content":missing})),
            Some(json!({"type":"assistant","message":{"model":"<synthetic>",
                "content":[{"type":"text","text":missing}]}})),
        ] {
            if let Some(echo) = echo {
                adapter.handle(echo).await.unwrap();
            }
            adapter.handle(result(missing)).await.unwrap();
            assert!(matches!(
                rx.recv().await,
                Some(AgentEvent::TurnEnd {
                    outcome: Turn::UnknownSkill,
                    ..
                })
            ));
            adapter.rejected_command = false;
        }
        adapter.local_output("first".into(), missing);
        adapter.local_output("second".into(), "additional diagnostic");
        adapter.handle(result("")).await.unwrap();
        assert!(matches!(rx.recv().await, Some(AgentEvent::Upsert { .. })));
        assert!(matches!(
            rx.recv().await,
            Some(AgentEvent::TurnEnd {
                outcome: Turn::UnknownSkill,
                ..
            })
        ));
        adapter.rejected_command = false;
        adapter.local_output("before".into(), "earlier diagnostic");
        adapter.handle(result(missing)).await.unwrap();
        assert!(matches!(rx.recv().await, Some(AgentEvent::Upsert { .. })));
        assert!(matches!(
            rx.recv().await,
            Some(AgentEvent::TurnEnd {
                outcome: Turn::UnknownSkill,
                ..
            })
        ));
        adapter.local_outputs.clear();
        adapter.handle(result("line one\nline two")).await.unwrap();
        assert!(matches!(rx.recv().await, Some(AgentEvent::Upsert {
            body: ItemBody::Agent { text, done: true }, ..
        }) if text == "line one  \nline two  "));
        assert!(matches!(
            rx.recv().await,
            Some(AgentEvent::TurnEnd {
                outcome: Turn::Completed,
                ..
            })
        ));
        adapter.local_outputs.clear();
        adapter
            .handle(json!({
                "type":"system","subtype":"local_command_output","content":"  once\n"
            }))
            .await
            .unwrap();
        adapter.local_output("second".into(), "diagnostic");
        adapter.handle(result("  once\n")).await.unwrap();
        assert!(matches!(rx.recv().await, Some(AgentEvent::Upsert { .. })));
        assert!(matches!(rx.recv().await, Some(AgentEvent::Upsert { .. })));
        assert!(matches!(
            rx.recv().await,
            Some(AgentEvent::TurnEnd {
                outcome: Turn::Completed,
                ..
            })
        ));
        adapter.local_outputs.clear();
        adapter.local_output("context".into(), "context");
        adapter.handle(result("answer")).await.unwrap();
        for expected in ["context", "answer"] {
            assert!(matches!(rx.recv().await, Some(AgentEvent::Upsert {
                body: ItemBody::Agent { text, .. }, ..
            }) if text.trim() == expected));
        }
        assert!(matches!(
            rx.recv().await,
            Some(AgentEvent::TurnEnd {
                outcome: Turn::Completed,
                ..
            })
        ));
        adapter.local_outputs.clear();
        adapter.command = false;
        adapter
            .handle(result("Unknown skill: example"))
            .await
            .unwrap();
        assert!(matches!(
            rx.recv().await,
            Some(AgentEvent::TurnEnd {
                outcome: Turn::Completed,
                ..
            })
        ));
    }

    #[tokio::test]
    async fn command_receipt_does_not_repeat_streamed_content_without_a_message_start() {
        let (mut adapter, mut rx) = adapter().await;
        adapter.command = true;
        let text = "Unknown skill: example";
        adapter.stream(
            None,
            &json!({"event":{
                "type":"content_block_start", "content_block":{"type":"text","text":text}
            }}),
        );
        adapter
            .handle(json!({"type":"result","subtype":"success","result":text}))
            .await
            .unwrap();
        drop(adapter);
        let mut replies = 0;
        let mut completed = false;
        while let Some(event) = rx.recv().await {
            match event {
                AgentEvent::Upsert {
                    body: ItemBody::Agent { .. },
                    ..
                } => replies += 1,
                AgentEvent::TurnEnd {
                    outcome: Turn::Completed,
                    ..
                } => completed = true,
                _ => {}
            }
        }
        assert!(completed);
        assert_eq!(replies, 1);
    }

    #[tokio::test]
    async fn mixed_stream_ids_share_reply_context_and_usage() {
        let (mut adapter, mut rx) = adapter().await;
        for (key, event) in [
            (
                "api",
                json!({"type":"message_start","message":{"id":"native","usage":{"input_tokens":4}}}),
            ),
            (
                "native",
                json!({"type":"content_block_start","content_block":{"type":"text"}}),
            ),
            (
                "api",
                json!({"type":"content_block_delta","delta":{"type":"text_delta","text":"once"}}),
            ),
            ("native", json!({"type":"content_block_stop"})),
            (
                "native",
                json!({"type":"message_delta","usage":{"output_tokens":3}}),
            ),
        ] {
            adapter.stream(None, &json!({"api_message_id":key, "event":event}));
        }
        assert_eq!(adapter.usage.output, 3);
        let mut echo = json!({"uuid":"first","message":{"id":"native","content":[{"type":"text","text":"once"}]}});
        adapter.assistant(None, &echo);
        assert_eq!(adapter.streams[""].requests["api"].replies.len(), 1);
        adapter.stream(
            None,
            &json!({"api_message_id":"native","event":{
                "index":1,"type":"content_block_start","content_block":{"type":"text","text":"o"}
            }}),
        );
        // First the same event, then a reissued echo after the streams diverge.
        adapter.assistant(None, &echo);
        let append = |text| {
            json!({"api_message_id":"api","event":{
                "index":1,"type":"content_block_delta","delta":{"type":"text_delta","text":text}
            }})
        };
        adapter.stream(None, &append("th"));
        echo["uuid"] = json!("reissued");
        adapter.assistant(None, &echo);
        adapter.stream(None, &append("er"));
        assert_eq!(adapter.streams[""].messages["api"][&1].text, "other");
        adapter.stream(
            None,
            &json!({"event":{"index":1,"type":"content_block_stop"}}),
        );
        adapter.stream(
            None,
            &json!({"event":{
                "index":2,"type":"content_block_start","content_block":{"type":"text","text":"last\n"}
            }}),
        );
        adapter.stream(
            None,
            &json!({"event":{"index":2,"type":"content_block_stop"}}),
        );
        // The third echo arrives before the second. Neither may replace an
        // already displayed row, even when its predecessor has no echo.
        for (text, index) in [("last", 2), ("other", 1)] {
            adapter.assistant(
                None,
                &json!({"uuid":text, "message":{
                    "id":"native","content":[{"type":"text","text":text}]
                }}),
            );
            let block = &adapter.streams[""].messages["api"][&index];
            assert_eq!(block.echo_id, Some(format!("{text}-0")));
            assert_eq!(block.text, if index == 2 { "last\n" } else { text });
        }
        // An empty stream may only supply text in the complete event.
        // A replay cannot claim it, but a new UUID can repeat the same words.
        adapter.stream(
            None,
            &json!({"event":{
                "index":3,"type":"content_block_start","content_block":{"type":"text"}
            }}),
        );
        for uuid in ["first", "another"] {
            echo["uuid"] = json!(uuid);
            adapter.assistant(None, &echo);
        }
        assert!(adapter.streams[""].messages["api"][&3].text.is_empty());
        adapter.stream(
            None,
            &json!({"event":{"index":3,"type":"content_block_stop"}}),
        );
        assert_eq!(
            adapter.streams[""].messages["api"][&3].echo_id.as_deref(),
            Some("another-0")
        );
        // The final assistant echo can be trimmed before block_stop.
        adapter.stream(None, &json!({"event":{
            "index":4,"type":"content_block_start","content_block":{"type":"text","text":"trimmed\n"}
        }}));
        adapter.assistant(
            None,
            &json!({"uuid":"final","message":{
                "id":"native","content":[{"type":"text","text":"trimmed"}]
            }}),
        );
        adapter.stream(
            None,
            &json!({"event":{"index":4,"type":"content_block_stop"}}),
        );
        assert_eq!(adapter.streams[""].messages["api"][&4].text, "trimmed\n");
        assert_eq!(adapter.streams[""].requests["api"].replies.len(), 5);
        adapter.stream(
            None,
            &json!({"event":{
                "index":5,"type":"content_block_start","content_block":{"type":"text"}
            }}),
        );
        echo["uuid"] = json!("different-uuid");
        adapter.assistant(None, &echo);
        adapter.stream(None, &json!({"event":{
            "index":5,"type":"content_block_delta","delta":{"type":"text_delta","text":"distinct"}
        }}));
        adapter.stream(
            None,
            &json!({"event":{"index":5,"type":"content_block_stop"}}),
        );
        assert_eq!(adapter.streams[""].messages["api"][&5].text, "distinct");
        let tool = json!({"api_message_id":"native","event":{
            "type":"content_block_start","index":6,
            "content_block":{"type":"tool_use","id":"read-1","name":"Read"}
        }});
        adapter.stream(None, &tool);
        // Usage, tool replays and stops may trail the next message.
        adapter.stream(
            None,
            &json!({"api_message_id":"b","event":{"type":"message_start","message":{"id":"b"}}}),
        );
        adapter.stream(
            None,
            &json!({"event":{"type":"content_block_start","content_block":{"type":"text"}}}),
        );
        adapter.stream(None, &tool);
        assert_eq!(adapter.streams[""].current, "b");
        for event in [
            json!({"type":"message_delta","usage":{"output_tokens":7}}),
            json!({"type":"content_block_stop"}),
            json!({"type":"message_stop"}),
        ] {
            adapter.stream(None, &json!({"api_message_id":"native","event":event}));
        }
        adapter.stream(None, &json!({"event":{"type":"content_block_delta","delta":{"type":"text_delta","text":"new"}}}));
        assert_eq!(adapter.usage.output, 7);
        assert_eq!(adapter.streams[""].messages["b"][&0].text, "new");
        // A provider can also omit message_start on successive messages.
        for key in ["c", "d"] {
            adapter.stream(
                None,
                &json!({"api_message_id":key,"event":{
                    "type":"content_block_start","content_block":{"type":"text"}
                }}),
            );
            adapter.stream(
                None,
                &json!({"event":{
                    "type":"content_block_delta","delta":{"type":"text_delta","text":key}
                }}),
            );
            adapter.stream(None, &json!({"event":{"type":"content_block_stop"}}));
            assert_eq!(adapter.streams[""].messages[key][&0].text, key);
        }
        for text in ["anonymous one", "anonymous two"] {
            adapter.stream(
                None,
                &json!({"event":{
                    "type":"content_block_start","content_block":{"type":"text"}
                }}),
            );
            adapter.stream(
                None,
                &json!({"event":{
                    "type":"content_block_delta","delta":{"type":"text_delta","text":text}
                }}),
            );
            adapter.stream(None, &json!({"event":{"type":"content_block_stop"}}));
            let channel = &adapter.streams[""];
            assert_eq!(channel.messages[&channel.current][&0].text, text);
        }
        for (index, text) in [(0, "H"), (1, "Hello")] {
            adapter.stream(None, &json!({"api_message_id":"overlap", "event":{
                "type":"content_block_start","index":index, "content_block":{"type":"text","text":text}
            }}));
        }
        let first = json!({"uuid":"original", "message":{"id":"overlap","content":[
            {"type":"text","text":"Hello world"},{"type":"text","text":"Hello again"}
        ]}});
        let ambiguous = json!({"uuid":"ambiguous", "message":{"id":"overlap","content":[
            {"type":"text","text":"Provisional"}
        ]}});
        adapter.assistant(None, &ambiguous);
        assert_eq!(adapter.streams[""].corrections.len(), 1);
        adapter.assistant(None, &first);
        assert!(adapter.streams[""].corrections.is_empty());
        let snapshot = &adapter.streams[""].messages["overlap"];
        assert_eq!(snapshot[&0].text, "Hello world");
        assert_eq!(snapshot[&1].text, "Hello again");
        let original = snapshot[&0].id.clone();
        let revision = json!({"uuid":"revision", "message":{"id":"overlap","content":[
            {"type":"text","text":"Final"},{"type":"text","text":"Hello again"}
        ]}});
        for mut envelope in [revision.clone(), revision, first, ambiguous] {
            envelope["type"] = json!("assistant");
            adapter.handle(envelope).await.unwrap();
        }
        let revised = &adapter.streams[""].messages["overlap"][&0];
        assert_eq!(revised.id, original);
        assert_eq!(revised.text, "Final");
        assert!(adapter.streams[""].requests["overlap"].replies.is_empty());
        for index in [1, 2] {
            adapter.stream(
                None,
                &json!({"api_message_id":"fragment", "event":{
                    "type":"content_block_start","index":index,"content_block":{"type":"text"}
                }}),
            );
            adapter.stream(
                None,
                &json!({"api_message_id":"fragment", "event":{
                    "type":"content_block_stop","index":index
                }}),
            );
        }
        let fragment = json!({"uuid":"one-envelope","message":{"id":"fragment","content":[
            {"type":"text","text":"same"},{"type":"text","text":"same"}
        ]}});
        adapter.assistant(None, &fragment);
        adapter.assistant(None, &fragment);
        let blocks = &adapter.streams[""].messages["fragment"];
        assert_eq!(blocks[&1].text, "same");
        assert_eq!(blocks[&2].text, "same");
        drop(adapter);
        let mut visible = 0;
        let mut marks = Vec::new();
        while let Some(event) = rx.recv().await {
            match event {
                AgentEvent::Upsert { .. } => visible += 1,
                AgentEvent::Mark(Some(uuid)) => marks.push(uuid),
                _ => {}
            }
        }
        assert!(marks.ends_with(&["original".into(), "revision".into(), "one-envelope".into()]));
        assert_eq!(visible, 19);
    }

    #[test]
    fn partial_snapshots_and_unidentified_repetitions_keep_stream_positions() {
        let mut channel = Channel::default();
        for (index, thought, text) in [(0, true, "thinking"), (1, false, "reply"), (2, false, "")] {
            channel.message(None).insert(
                index,
                Block {
                    id: index.to_string(),
                    thought,
                    text: text.into(),
                    done: index != 2,
                    echo_id: None,
                    deferred: None,
                },
            );
        }
        // A [text, tool] fragment omitted the leading thought.
        assert!(!channel.snapshot(
            None,
            &[
                serde_json::json!({"type":"text"}),
                serde_json::json!({"type":"tool_use"})
            ]
        ));
        assert_eq!(
            channel.echo(None, None, None, false, "reply"),
            Some(Echo::Duplicate)
        );
        assert!(channel.message(None)[&0].echo_id.is_none());
        assert!(channel.message(None)[&1].echo_id.is_some());
        // The next empty block only receives text via an unkeyed echo.
        assert_eq!(
            channel.echo(None, None, None, false, "reply"),
            Some(Echo::Duplicate)
        );
        let second = channel.message(None).get_mut(&2).unwrap();
        assert!(second.stop(None).is_some());
        assert_eq!(second.text, "reply");
    }

    #[test]
    fn an_omitted_tool_shifts_the_truncated_reply_in_a_fragment() {
        let mut channel = Channel::default();
        channel.message(None).insert(
            1,
            Block {
                id: "after-tool".into(),
                thought: false,
                text: "Hello".into(),
                done: true,
                echo_id: None,
                deferred: None,
            },
        );
        assert!(!channel.snapshot(
            None,
            &[
                serde_json::json!({"type":"text"}),
                serde_json::json!({"type":"tool_use"})
            ]
        ));
        channel
            .tool_positions
            .insert(String::new(), vec![(0, "read".into())]);
        let text = serde_json::json!({"type":"text","text":"Hello"});
        let next = serde_json::json!({"type":"text","text":"second"});
        assert!(!channel.snapshot(None, &[text.clone(), next]));
        let tool = |id: &str| serde_json::json!({"type":"tool_use","id":id});
        assert!(!channel.snapshot(None, &[tool("other"), text.clone()]));
        assert!(channel.snapshot(None, &[tool("read"), text]));
        assert_eq!(
            channel.echo(None, None, Some("a"), false, "Hello world"),
            Some(Echo::Update("after-tool".into()))
        );
        assert_eq!(
            channel.echo(None, None, Some("a"), false, "Hello world"),
            Some(Echo::Duplicate)
        );
    }

    #[test]
    fn a_single_pending_block_can_be_corrected_before_or_after_stop() {
        for done in [false, true] {
            let mut channel = Channel::default();
            let native = done.then_some("native");
            channel.start(native, native);
            channel.message(None).insert(
                0,
                Block {
                    id: "original".into(),
                    text: "The answer is 42".into(),
                    thought: false,
                    done,
                    echo_id: None,
                    deferred: None,
                },
            );
            if done {
                channel.message(None).insert(
                    1,
                    Block {
                        id: "intro".into(),
                        text: "Introduction".into(),
                        thought: false,
                        done: true,
                        echo_id: Some("first".into()),
                        deferred: None,
                    },
                );
                assert_eq!(
                    channel.echo(Some("native"), None, Some("replay"), false, "Introduction"),
                    Some(Echo::Duplicate)
                );
            }
            assert_eq!(
                channel.echo(
                    Some("other"),
                    None,
                    Some("reply"),
                    false,
                    "The answer is 43"
                ),
                None
            );
            assert_eq!(
                channel.echo(native, None, Some("reply"), false, "The answer is 43"),
                Some(Echo::Update("original".into()))
            );
            assert_eq!(channel.message(None)[&0].text, "The answer is 43");
        }
    }

    #[tokio::test]
    async fn fragment_corrections_wait_for_a_unique_stream_position() {
        for (first, empty) in [(true, true), (true, false), (false, false)] {
            let (events, mut rx) = super::super::super::events::channel();
            let mut channel = Channel::default();
            channel.start(None, Some("native"));
            for (index, text) in [
                (0, "The answer is 42"),
                (1, if empty { "" } else { "Introduction" }),
            ] {
                channel.message(None).insert(
                    index,
                    Block {
                        id: index.to_string(),
                        text: text.into(),
                        thought: false,
                        done: !(empty && index == 1),
                        echo_id: None,
                        deferred: None,
                    },
                );
            }
            let corrected = "The answer is 43";
            let mut parts = [("corrected", corrected), ("intro", "Introduction")];
            if !first {
                parts.reverse();
            }
            for (uuid, text) in parts {
                if empty && uuid == "intro" {
                    let live = channel.message(None).get_mut(&1).unwrap();
                    assert!(live.echo_id.is_none() && !live.done && live.text.is_empty());
                    live.text.push_str(text);
                    assert!(live.stop(None).is_some());
                }
                match channel.echo(None, None, Some(uuid), false, text) {
                    Some(Echo::Update(id)) => {
                        assert!(!first);
                        assert_eq!(id, "0");
                    }
                    Some(Echo::Duplicate) => {}
                    outcome => panic!("unexpected echo: {outcome:?}"),
                }
                channel.reconcile(&events, None, false);
            }
            assert_eq!(channel.message(None)[&0].text, corrected);
            assert_eq!(channel.message(None)[&1].text, "Introduction");
            assert!(channel.corrections.is_empty());
            drop(events);
            if first {
                assert!(matches!(rx.recv().await, Some(AgentEvent::Upsert {
                    id, body: ItemBody::Agent {text, done: true}
                }) if id == "0" && text == corrected));
            }
            assert!(rx.recv().await.is_none());
        }
    }

    #[tokio::test]
    async fn an_unplaced_fragment_precedes_the_next_reply() {
        let (events, mut rx) = super::super::super::events::channel();
        let mut channel = Channel::default();
        channel.start(Some("api"), Some("original"));
        for (index, text) in [(0, "The answer is 42"), (1, "Introduction")] {
            channel.message(None).insert(
                index,
                Block {
                    id: index.to_string(),
                    text: text.into(),
                    thought: false,
                    done: true,
                    echo_id: None,
                    deferred: None,
                },
            );
        }
        channel.echo(None, None, Some("early"), false, "The answer is 43");
        channel.before_reply(&events, None, Some("original"));
        assert_eq!(channel.corrections.len(), 1);
        channel.start(Some("later"), None);
        channel.before_reply(&events, None, None);
        assert!(channel.corrections.is_empty());
        events
            .send(complete("last".into(), false, "Final answer".into(), None))
            .unwrap();
        channel.reconcile(&events, None, true);
        drop(events);
        for expected in ["early", "last"] {
            assert!(matches!(rx.recv().await, Some(AgentEvent::Upsert {id, ..}) if id == expected));
        }
        assert!(rx.recv().await.is_none());
    }

    #[tokio::test]
    async fn an_early_echo_resolved_by_a_later_delta_does_not_add_another_reply() {
        let (events, mut rx) = super::super::super::events::channel();
        let mut channel = Channel::default();
        for (index, text) in [(0, "first"), (1, "")] {
            channel.message(None).insert(
                index,
                Block {
                    id: index.to_string(),
                    text: text.into(),
                    thought: false,
                    done: index == 0,
                    echo_id: None,
                    deferred: None,
                },
            );
        }
        channel.echo(None, None, Some("early"), false, "second");
        channel.reconcile(&events, None, false);
        assert_eq!(channel.corrections.len(), 1);
        let live = channel.message(None).get_mut(&1).unwrap();
        live.text.push_str("second");
        assert!(live.stop(None).is_some());
        channel.reconcile(&events, None, false);
        channel.reconcile(&events, None, true);
        assert_eq!(channel.message(None)[&1].echo_id.as_deref(), Some("early"));
        assert!(channel.message(None)[&0].echo_id.is_none());
        drop(events);
        assert!(rx.recv().await.is_none());
    }

    #[tokio::test]
    async fn two_distinct_fragments_can_complete_identical_prefixes() {
        let (events, _rx) = super::super::super::events::channel();
        let mut channel = Channel::default();
        for index in [1, 2] {
            channel.message(None).insert(
                index,
                Block {
                    id: index.to_string(),
                    text: "Hello".into(),
                    thought: false,
                    done: true,
                    echo_id: None,
                    deferred: None,
                },
            );
        }
        for id in ["fragment-0", "fragment-1", "fragment-1"] {
            channel.echo(None, None, Some(id), false, "Hello world");
        }
        assert_eq!(channel.corrections.len(), 2);
        channel.reconcile(&events, None, true);
        for index in [1, 2] {
            let block = &channel.message(None)[&index];
            assert_eq!(block.text, "Hello world");
            assert_eq!(block.echo_id, Some(format!("fragment-{}", index - 1)));
        }
    }

    #[tokio::test]
    async fn shared_prefixes_wait_for_confirmation_or_channel_close() {
        let (events, _rx) = super::super::super::events::channel();
        for confirm in [true, false] {
            let mut channel = Channel::default();
            channel.start(None, Some("message"));
            for (index, text) in [(0, "\nHello  "), (1, "Separate"), (2, "Hell")] {
                channel.message(None).insert(
                    index,
                    Block {
                        id: text.into(),
                        text: text.into(),
                        thought: false,
                        done: true,
                        echo_id: None,
                        deferred: None,
                    },
                );
            }
            assert_eq!(
                channel.echo(None, None, Some("reply"), false, "Hello world"),
                Some(Echo::Duplicate)
            );
            channel.reconcile(&events, None, false);
            assert_eq!(channel.corrections.len(), 1);
            if confirm {
                assert_eq!(
                    channel.echo(None, None, Some("exact"), false, "Hello"),
                    Some(Echo::Duplicate)
                );
            }
            channel.reconcile(&events, None, !confirm);
            assert!(channel.corrections.is_empty());
            assert_eq!(channel.message(None)[&1].text, "Separate");
            assert_eq!(
                channel.message(None)[&0].text,
                if confirm { "\nHello  " } else { "Hello world" }
            );
            assert_eq!(
                channel.message(None)[&2].text,
                if confirm { "Hello world" } else { "Hell" }
            );
            assert_eq!(
                channel.echo(None, None, Some("reply"), false, "Hello world"),
                Some(Echo::Duplicate)
            );
        }
    }

    #[test]
    fn separate_native_and_stream_ids_share_one_block_per_message() {
        let mut channel = Channel::default();
        for (api, native) in [("api-a", "a"), ("api-b", "b")] {
            channel.start(Some(api), Some(native));
            for (index, thought) in [(0, true), (1, false)] {
                channel.message(None).insert(
                    index,
                    Block {
                        id: format!("{native}-{index}"),
                        thought,
                        text: "same".into(),
                        done: false,
                        echo_id: None,
                        deferred: None,
                    },
                );
            }
            let key = channel.key(native).to_owned();
            for (index, thought) in [(0, true), (1, false)] {
                assert_eq!(
                    channel.echo(Some(&key), None, None, thought, "same"),
                    Some(Echo::Finish(format!("{native}-{index}")))
                );
                assert_eq!(
                    channel.echo(Some(api), None, None, thought, "same"),
                    Some(Echo::Duplicate)
                );
                assert_eq!(
                    channel.echo(Some(api), None, None, thought, "different"),
                    None
                );
            }
            // Identical content at another snapshot position was not streamed.
            assert_eq!(channel.echo(None, Some(2), None, false, "same"), None);
            channel.message(None).insert(
                2,
                Block {
                    id: "next".into(),
                    thought: false,
                    text: "same".into(),
                    done: false,
                    echo_id: None,
                    deferred: None,
                },
            );
            assert_eq!(
                channel.echo(None, Some(1), None, false, "same"),
                Some(Echo::Duplicate)
            );
            assert_eq!(
                channel.echo(None, Some(2), None, false, "same"),
                Some(Echo::Finish("next".into()))
            );
        }
    }
}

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
    messages: HashMap<String, BTreeMap<u64, Block>>,
    requests: HashMap<String, Request>,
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

struct Block {
    id: String,
    thought: bool,
    shown: bool,
    echoed: bool,
    done: bool,
}

impl Channel {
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
            .filter(|block| block.shown && !block.done && !block.echoed)
            .map(|block| block.id.clone())
            .chain(self.compacting.iter().cloned())
            .chain(self.pending.iter().cloned())
    }

    fn message(&mut self, id: Option<&str>) -> &mut BTreeMap<u64, Block> {
        if let Some(id) = id {
            if id != self.current {
                self.current = id.into();
            }
        }
        if !self.messages.contains_key(&self.current) {
            self.messages.insert(self.current.clone(), BTreeMap::new());
        }
        self.messages.get_mut(&self.current).unwrap()
    }
}

impl Adapter {
    pub(super) fn assistant(&mut self, parent: Option<&str>, message: &Value) {
        let native = &message["message"];
        let local = native["model"] == "<synthetic>";
        let key = message["api_message_id"]
            .as_str()
            .or_else(|| native["id"].as_str());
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
        let blocks = native["content"].as_array().into_iter().flatten();
        for (index, part) in blocks.enumerate() {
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
            let echo = channel
                .and_then(|c| c.messages.get_mut(key.unwrap_or(&c.current)))
                .and_then(|blocks| {
                    blocks
                        .values_mut()
                        .find(|b| b.thought == thought && !b.echoed)
                });
            let streamed = echo.is_some();
            let id = if let Some(block) = echo {
                block.echoed = true;
                if block.shown && block.done {
                    continue;
                }
                block.id.clone()
            } else if let Some(uuid) = message["uuid"].as_str() {
                format!("{uuid}-{index}")
            } else {
                weft_common::new_id()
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
            let body = if thought {
                ItemBody::Thought { text, done: true }
            } else {
                ItemBody::Agent { text, done: true }
            };
            self.emit(AgentEvent::placed(id, body, parent));
        }
    }

    pub(super) fn stream(&mut self, parent: Option<&str>, message: &Value) {
        let event = &message["event"];
        let index = event["index"].as_u64().unwrap_or(0);
        let key = message["api_message_id"].as_str();
        let channel = self
            .streams
            .entry(parent.unwrap_or_default().into())
            .or_default();
        match event["type"].as_str().unwrap_or("") {
            "message_start" => {
                channel.current = key
                    .or_else(|| event["message"]["id"].as_str())
                    .map_or_else(weft_common::new_id, str::to_owned);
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
                match part["type"].as_str().unwrap_or("") {
                    kind @ ("text" | "thinking") => {
                        let id = weft_common::new_id();
                        let thought = kind == "thinking";
                        let initial = part[kind].as_str().filter(|s| !s.is_empty());
                        if !thought && parent.is_none() {
                            if let Some(request) =
                                channel.requests.get_mut(key.unwrap_or(&channel.current))
                            {
                                request.replies.push(id.clone());
                            }
                        }
                        channel.message(key).insert(
                            index,
                            Block {
                                id: id.clone(),
                                thought,
                                shown: initial.is_some(),
                                echoed: false,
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
                if block.done || block.echoed {
                    return;
                }
                let id = block.id.clone();
                if !block.shown {
                    block.shown = true;
                    let body = prose(block.thought);
                    self.emit(AgentEvent::placed(id.clone(), body, parent));
                }
                self.emit(AgentEvent::Append {
                    id,
                    text: text.to_owned(),
                });
            }
            "content_block_stop" => {
                if let Some(block) = channel.message(key).get_mut(&index) {
                    block.done = true;
                    if block.shown && !block.echoed {
                        let id = block.id.clone();
                        self.emit(AgentEvent::finished(id));
                    }
                }
            }
            "message_delta" if parent.is_none() => {
                if let Some(request) = channel.requests.get_mut(key.unwrap_or(&channel.current)) {
                    if request.update(&event["usage"], &mut self.usage) {
                        self.emit(AgentEvent::Usage(self.usage));
                    }
                }
            }
            _ => {}
        }
    }
}

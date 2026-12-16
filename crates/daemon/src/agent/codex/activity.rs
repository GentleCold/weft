//! Collaboration calls describe operations, activity items describe a
//! lifecycle. Both belong to the same child, even when the spawn is absent.
use std::collections::{BTreeSet, HashMap};

use serde_json::Value;
use weft_proto::{AgentActivity, ItemBody, ToolKind, ToolStatus};

use crate::agent::{clip, excerpt, nonce};

#[derive(Default)]
pub(super) struct Activities(pub HashMap<String, Activity>);

pub(super) struct Activity {
    pub id: String,
    pub parent: Option<String>,
    pub name: String,
    info: AgentActivity,
    state: Option<ToolStatus>,
}

impl Activities {
    pub fn record(&mut self, item: &Value, at: u64, parent: Option<&str>) -> Option<Vec<String>> {
        let mut targets = BTreeSet::new();
        let operation = match item["type"].as_str()? {
            "subAgentActivity" => {
                targets.extend(item["agentThreadId"].as_str());
                None
            }
            "collabAgentToolCall" => {
                targets.extend(
                    item["receiverThreadIds"]
                        .as_array()
                        .into_iter()
                        .flatten()
                        .filter_map(Value::as_str),
                );
                if let Some(states) = item["agentsStates"].as_object() {
                    targets.extend(states.keys().map(String::as_str));
                }
                let op = item["tool"].as_str();
                // An unnamed wait can be attributed only if there is one
                // possible receiver. Never fabricate a child for a wait.
                if targets.is_empty() && op == Some("wait") {
                    let mut running = self
                        .0
                        .iter()
                        .filter(|(_, c)| !c.finished() && c.parent.as_deref() == parent);
                    if let (Some((id, _)), None) = (running.next(), running.next()) {
                        targets.insert(id);
                    }
                }
                op
            }
            _ => return None,
        };
        let targets: Vec<String> = targets
            .into_iter()
            .filter(|t| !t.is_empty())
            .map(str::to_owned)
            .collect();
        for target in &targets {
            let card = self
                .0
                .entry(target.clone())
                .or_insert_with(|| Activity::new(parent));
            if let Some(op) = operation {
                if !card.info.operations.iter().any(|x| x == op) && card.info.operations.len() < 16
                {
                    card.info.operations.push(clip(op, 40));
                }
                if op == "spawnAgent" && card.info.description.is_empty() {
                    card.info.description = excerpt(item["prompt"].as_str().unwrap_or_default());
                }
                match item["agentsStates"][target]["status"].as_str() {
                    Some("completed" | "shutdown") => card.finish(true, at),
                    Some("interrupted" | "errored" | "notFound") => card.finish(false, at),
                    Some("running" | "pendingInit")
                        if matches!(op, "resumeAgent" | "followupTask" | "sendInput") =>
                    {
                        card.resume()
                    }
                    _ => {}
                }
            } else {
                if let Some(path) = item["agentPath"].as_str().filter(|path| !path.is_empty()) {
                    card.info.path = clip(path, 160);
                }
                match item["kind"].as_str() {
                    Some("completed") => card.finish(true, at),
                    Some("interrupted") => card.finish(false, at),
                    _ => {}
                }
            }
            if item["model"].is_string() && (operation.is_none() || card.info.model.is_empty()) {
                card.info.model = ["model", "reasoningEffort"]
                    .iter()
                    .filter_map(|key| item[*key].as_str().map(|s| clip(s, 100)))
                    .collect::<Vec<_>>()
                    .join(" · ");
            }
        }
        // A spawn can fail before it gets a receiver. Leave it for
        // the ordinary failed-tool path in live and imported history.
        if targets.is_empty() && matches!(item["status"].as_str(), Some("failed" | "declined")) {
            return None;
        }
        Some(targets)
    }
}

impl Activity {
    pub fn new(parent: Option<&str>) -> Self {
        Self {
            id: format!("activity-{}", nonce()),
            parent: parent.map(str::to_owned),
            name: String::new(),
            info: AgentActivity::default(),
            state: None,
        }
    }

    pub fn finished(&self) -> bool {
        self.state.is_some()
    }

    pub fn finish(&mut self, success: bool, at: u64) {
        if !self.finished() {
            self.state = Some(if success {
                ToolStatus::Done
            } else {
                ToolStatus::Failed
            });
            self.info.finished_at = Some(at);
        }
    }

    pub fn resume(&mut self) {
        self.state = None;
        self.info.finished_at = None;
    }

    pub fn body(&self, turn: Option<&String>, active: bool) -> ItemBody {
        let status = self.state.unwrap_or(if turn.is_some() {
            ToolStatus::Background
        } else if active {
            ToolStatus::Running
        } else {
            ToolStatus::Inactive
        });
        ItemBody::Tool {
            tool: ToolKind::Other,
            agent: Some(Box::new(self.info.clone())),
            task: turn.filter(|_| !self.finished()).cloned(),
            label: if self.name.is_empty() {
                self.info.path.clone()
            } else {
                self.name.clone()
            },
            status,
            diffs: Vec::new(),
        }
    }
}

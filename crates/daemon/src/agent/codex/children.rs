//! A child has its own turn and requests. Closing the parent must not
//! close an active child, nor may a delayed event reopen a closed turn.
use std::collections::{HashMap, HashSet};

use serde_json::Value;
use weft_proto::ItemBody;

use super::{Activity, Adapter, AgentEvent, Thought};

#[derive(Default)]
pub(super) struct Child {
    pub parent: Option<String>,
    pub turn: Option<String>,
    ended: HashSet<String>,
    closed: bool,
    pub open: HashSet<String>,
    pub thoughts: HashMap<String, Thought>,
    name: Option<String>,
    looked_up: bool,
}

impl Child {
    pub fn active(&self) -> bool {
        self.turn.is_some()
    }

    pub fn accepts(&self, turn: Option<&str>) -> bool {
        !self.closed
            && turn.is_none_or(|id| {
                !self.ended.contains(id) && self.turn.as_deref().is_none_or(|current| current == id)
            })
    }

    pub fn resumed(&mut self) {
        self.closed = false;
    }
}

impl Adapter {
    pub(super) fn begin_child(&mut self, thread: &str, turn: &str) {
        let held = self.children.entry(thread.to_owned()).or_default();
        if held.ended.contains(turn) || held.turn.as_deref() == Some(turn) {
            return;
        }
        if let Some(previous) = held.turn.clone() {
            self.expire(thread, Some(&previous), None);
        }
        // Buffered items can precede turn/started. Keep streams already
        // identified with this turn while retiring earlier turns' ids.
        let prefix = self.child_id(thread, Some(turn), "");
        let child = self.children.get_mut(thread).unwrap();
        child.resumed();
        child.thoughts.retain(|id, _| id.starts_with(&prefix));
        child.turn = Some(turn.to_owned());
        if let Some(card) = self.activities.0.get_mut(thread) {
            card.resume();
            self.refresh_child(thread);
        } else if child.parent.is_some() {
            self.child_card(thread);
        }
    }

    pub(super) fn owner(&self, thread: &str) -> Option<&String> {
        self.children.get(thread)?.parent.as_ref()
    }

    pub(super) fn live_child(&self, thread: &str) -> bool {
        self.children.get(thread).is_some_and(Child::active)
    }

    pub(super) fn expire(&mut self, thread: &str, turn: Option<&str>, status: Option<&str>) {
        self.early.retain(|(_, params)| {
            !(params["threadId"] == thread
                && turn.is_none_or(|turn| params["turnId"].as_str().is_none_or(|t| t == turn))
                && params["item"]["delivery"] == "async")
        });
        let child = self.children.entry(thread.to_owned()).or_default();
        if let Some(turn) = turn {
            child.ended.insert(turn.to_owned());
            if child.turn.as_deref().is_some_and(|current| current != turn) {
                return;
            }
        } else {
            child.closed = true;
        }
        if let Some(current) = child.turn.take() {
            child.ended.insert(current);
        }
        // The JSON-RPC response may follow completion of this turn. It
        // alone tells us whether a submitted reply was accepted.
        let mut ids = std::mem::take(&mut child.open);
        for request in self.steering.values() {
            ids.remove(&request.item);
        }
        if !ids.is_empty() {
            for id in &ids {
                self.asked.remove(id);
                self.pending.remove(id);
                self.replies.remove(id);
            }
            self.emit(AgentEvent::CloseItems(ids.into_iter().collect()));
        }
        if let (Some(card), Some(status)) = (self.activities.0.get_mut(thread), status) {
            card.finish(status == "completed", weft_proto::now_ms());
        }
        self.refresh_child(thread);
    }

    pub(super) async fn stop_child(&mut self, id: &str, turn: &str) -> anyhow::Result<()> {
        for (thread, child) in &self.children {
            if child.parent.as_deref() == Some(id) && child.turn.as_deref() == Some(turn) {
                let params = serde_json::json!({ "threadId": thread, "turnId": turn });
                self.stopping
                    .insert(self.rpc.request("turn/interrupt", params).await?);
                break;
            }
        }
        Ok(())
    }

    pub(super) fn refresh_child(&self, thread: &str) {
        if let Some(card) = self.activities.0.get(thread) {
            let turn = self.children.get(thread).and_then(|c| c.turn.as_ref());
            self.emit(AgentEvent::placed(
                card.id.clone(),
                card.body(turn, self.active),
                card.parent.as_deref(),
            ));
        }
    }

    pub(super) fn name_child(&mut self, thread: &str, info: &Value) {
        if info["id"] != thread {
            return;
        }
        let child = self.children.entry(thread.to_owned()).or_default();
        let Some(name) = info["agentNickname"]
            .as_str()
            .filter(|s| !s.is_empty())
            .or_else(|| {
                info["agentRole"]
                    .as_str()
                    .filter(|s| !s.is_empty() && child.name.is_none())
            })
        else {
            return;
        };
        let name = crate::agent::clip(name, 80);
        child.name = Some(name.clone());
        if let Some(card) = self.activities.0.get_mut(thread) {
            card.name = name;
            self.refresh_child(thread);
        }
    }

    /// Only request metadata. The normal event loop will handle the answer,
    /// even if a child finishes while its nickname is in flight.
    pub(super) async fn read_names(&mut self) -> anyhow::Result<()> {
        for thread in std::mem::take(&mut self.unnamed) {
            let id = self
                .rpc
                .request(
                    "thread/read",
                    serde_json::json!({
                        "threadId": thread, "includeTurns": false
                    }),
                )
                .await?;
            self.name_requests.insert(id, thread);
        }
        Ok(())
    }

    pub(super) fn link_children(&mut self, targets: Vec<String>, item: &Value) {
        for thread in targets {
            self.attach_card(&thread);
            // Either event family can be the only end signal for
            // this child. expire preserves in-flight reply receipts.
            if self.activities.0[&thread].finished() {
                self.expire(&thread, None, None);
            } else {
                if item["kind"] == "started" {
                    self.children.get_mut(&thread).unwrap().resumed();
                }
                self.refresh_child(&thread);
            }
        }
        self.flush_children();
    }

    fn attach_card(&mut self, thread: &str) -> String {
        let child = self.children.entry(thread.to_owned()).or_default();
        let card = self
            .activities
            .0
            .entry(thread.to_owned())
            .or_insert_with(|| Activity::new(None));
        if let Some(name) = &child.name {
            card.name.clone_from(name);
        } else if !child.looked_up {
            child.looked_up = true;
            self.unnamed.push(thread.to_owned());
        }
        child.parent = Some(card.id.clone());
        card.id.clone()
    }

    /// A native server request can precede the spawn card. Present it
    /// immediately and reuse its parent when the activity event arrives.
    pub(super) fn request_item(&mut self, params: &Value, id: String, body: ItemBody) {
        let Some(thread) = params["threadId"].as_str().filter(|t| *t != self.thread) else {
            return self.emit(AgentEvent::Upsert { id, body });
        };
        if let Some(turn) = params["turnId"].as_str() {
            self.begin_child(thread, turn);
        }
        let parent = self.child_card(thread);
        self.children
            .get_mut(thread)
            .unwrap()
            .open
            .insert(id.clone());
        self.emit(AgentEvent::Inside { parent, id, body });
    }

    pub(super) fn child_card(&mut self, thread: &str) -> String {
        let parent = self.attach_card(thread);
        self.refresh_child(thread);
        self.flush_children();
        parent
    }
}

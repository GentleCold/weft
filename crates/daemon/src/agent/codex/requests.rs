//! Native server requests and asynchronous questions have different reply
//! paths. Only a signed-in user's explicit selection can resolve an approval.
use std::collections::{HashMap, HashSet};

use serde_json::{json, Value};
use weft_proto::{Delivery, ItemBody, OptionStyle, PermissionOption, Question};

use super::{command_text, first_line, pretty, questions, Adapter, AgentEvent};
use crate::agent::input::{self, Form};

pub(super) struct Pending {
    request: Value,
    decisions: HashMap<String, Value>,
}

pub(super) enum Asked {
    Input {
        request: Value,
        ids: Vec<String>,
    },
    Form {
        request: Value,
        form: Form,
    },
    FollowUp {
        thread: String,
        turn: String,
        questions: Vec<Question>,
    },
}

pub(super) struct Steering {
    pub item: String,
    answers: Vec<String>,
    origin: Asked,
    goal: Option<String>,
}

impl Adapter {
    fn request_id(&self, request: &Value) -> String {
        format!("request-{}-{request}", self.connection)
    }

    pub(super) fn resolved(&mut self, request: &Value) {
        let id = self.request_id(request);
        if self.pending.remove(&id).is_some() {
            self.emit(AgentEvent::withdrawn(&id));
        }
        if self.asked.remove(&id).is_some() {
            self.emit(AgentEvent::withdrawn(&id));
        }
    }

    pub(super) async fn approval(
        &mut self,
        request: Value,
        method: &str,
        params: &Value,
    ) -> anyhow::Result<()> {
        let id = self.request_id(&request);
        let permissions = method == "item/permissions/requestApproval";
        let human = params["kind"] == "humanCommand";
        let (title, mut detail) = if permissions {
            (
                "Additional permissions".to_string(),
                pretty(&params["permissions"]),
            )
        } else if method == "item/commandExecution/requestApproval" {
            let command = command_text(params);
            (first_line(&command), command)
        } else {
            (
                "Apply file changes".to_string(),
                params["grantRoot"].as_str().unwrap_or("").to_owned(),
            )
        };
        for value in
            ["reason", "additionalPermissions", "networkApprovalContext"].map(|key| &params[key])
        {
            if !value.is_null() {
                if !detail.is_empty() {
                    detail.push_str("\n\n");
                }
                detail.push_str(&pretty(value));
            }
        }
        let mut options = Vec::new();
        let mut decisions = HashMap::new();
        let mut offer = |label: String, style: OptionStyle, response: Value| {
            let id = format!("decision-{}", options.len());
            options.push(PermissionOption {
                grant: None,
                id: id.clone(),
                label,
                style,
            });
            decisions.insert(id, response);
        };
        if permissions {
            let mut granted = params["permissions"].clone();
            if let Some(map) = granted.as_object_mut() {
                map.retain(|key, v| {
                    !v.is_null() && matches!(key.as_str(), "fileSystem" | "network")
                });
                for (scope, label, style) in [
                    ("turn", "Allow this turn", OptionStyle::Allow),
                    ("session", "Allow this session", OptionStyle::AllowAlways),
                ] {
                    offer(
                        label.into(),
                        style,
                        json!({"permissions":granted, "scope":scope}),
                    );
                }
            }
            offer(
                "Deny".into(),
                OptionStyle::Deny,
                json!({"permissions":{}, "scope":"turn"}),
            );
        } else {
            let defaults = vec![json!("accept"), json!("acceptForSession"), json!("decline")];
            for decision in params["availableDecisions"].as_array().unwrap_or(&defaults) {
                let (label, style) = match decision.as_str() {
                    Some("accept") => ("Allow once".to_string(), OptionStyle::Allow),
                    Some("acceptForSession") if !human => {
                        ("Allow this session".into(), OptionStyle::AllowAlways)
                    }
                    Some("decline") => ("Deny".into(), OptionStyle::Deny),
                    Some("cancel") => ("Cancel turn".into(), OptionStyle::Deny),
                    None if !human && decision.get("acceptWithExecpolicyAmendment").is_some() => (
                        format!(
                            "Allow and save rule · {}",
                            pretty(
                                &decision["acceptWithExecpolicyAmendment"]["execpolicy_amendment"]
                            )
                        ),
                        OptionStyle::AllowAlways,
                    ),
                    None if !human && decision.get("applyNetworkPolicyAmendment").is_some() => {
                        let change =
                            &decision["applyNetworkPolicyAmendment"]["network_policy_amendment"];
                        let style = if change["action"] == "allow" {
                            OptionStyle::AllowAlways
                        } else {
                            OptionStyle::Deny
                        };
                        (format!("Save network rule · {}", pretty(change)), style)
                    }
                    _ => continue,
                };
                offer(label, style, json!({ "decision": decision }));
            }
        }
        if options.is_empty() {
            return self
                .rpc
                .respond(request, json!({"decision":"decline"}))
                .await;
        }
        self.pending
            .insert(id.clone(), Pending { request, decisions });
        self.request_item(
            params,
            id,
            ItemBody::Permission {
                proposal: None,
                title,
                detail,
                options,
                chosen: None,
            },
        );
        Ok(())
    }

    pub(super) async fn answer(&mut self, item_id: &str, option_id: &str) -> anyhow::Result<()> {
        let Some(pending) = self.pending.get_mut(item_id) else {
            self.emit(AgentEvent::withdrawn(item_id));
            return Ok(());
        };
        let Some(decision) = pending.decisions.remove(option_id) else {
            self.emit(AgentEvent::rejected(item_id, input::INVALID));
            return Ok(());
        };
        self.rpc.respond(pending.request.clone(), decision).await?;
        self.pending.remove(item_id);
        self.emit(AgentEvent::chosen(item_id, option_id));
        Ok(())
    }

    pub(super) async fn ask(
        &mut self,
        request: Value,
        params: &Value,
        form: bool,
    ) -> anyhow::Result<()> {
        let id = self.request_id(&request);
        let (asked, body) = if form {
            let Some((form, body)) = Form::read(params, &id, &self.events) else {
                self.warning(input::UNSUPPORTED);
                return self.rpc.respond(request, input::decline()).await;
            };
            (Asked::Form { request, form }, body)
        } else {
            let questions = questions(params);
            let ids: Vec<_> = params["questions"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(|q| q["id"].as_str().map(str::to_owned))
                .collect();
            if ids.len() != questions.len()
                || ids.is_empty()
                || ids.iter().collect::<HashSet<_>>().len() != ids.len()
            {
                self.warning(input::UNSUPPORTED);
                return self.rpc.respond(request, json!({"answers":{}})).await;
            }
            let delivery = if params["isBlocking"] == false {
                Delivery::Concurrent
            } else {
                Delivery::Blocking
            };
            (
                Asked::Input { request, ids },
                ItemBody::Question {
                    delivery,
                    prompt: String::new(),
                    questions,
                    answers: None,
                },
            )
        };
        self.asked.insert(id.clone(), asked);
        self.request_item(params, id, body);
        Ok(())
    }

    pub(super) fn follow_up(
        &mut self,
        id: &str,
        item: &Value,
        thread: &str,
        turn: &str,
    ) -> Option<ItemBody> {
        let questions = questions(item);
        if questions.is_empty() || questions.iter().any(|q| q.secret || q.text.is_empty()) {
            return None;
        }
        self.asked.insert(
            id.to_string(),
            Asked::FollowUp {
                thread: thread.to_owned(),
                turn: turn.to_owned(),
                questions: questions.clone(),
            },
        );
        Some(ItemBody::Question {
            delivery: Delivery::FollowUp,
            prompt: item["text"].as_str().unwrap_or("").to_owned(),
            questions,
            answers: None,
        })
    }

    pub(super) async fn reply(
        &mut self,
        item_id: &str,
        answers: Vec<String>,
    ) -> anyhow::Result<()> {
        let Some(mut asked) = self.asked.remove(item_id) else {
            self.emit(AgentEvent::rejected(item_id, input::CLOSED));
            return Ok(());
        };
        // A goal spans several native turns. Its top-level follow-ups can
        // steer the current turn, but never cross into a child or a new goal.
        if let Asked::FollowUp { thread, turn, .. } = &mut asked {
            if thread == &self.thread
                && self.active
                && self.goal.is_some()
                && self.pausing.is_none()
                && self.interrupt.is_none()
            {
                if let Some(active) = &self.turn {
                    turn.clone_from(active);
                } else if let Some(goal) = &mut self.goal {
                    self.asked.insert(item_id.to_owned(), asked);
                    goal.replies.push((item_id.to_owned(), answers));
                    return Ok(());
                }
            }
        }
        match &asked {
            Asked::Input { request, ids } => {
                let by_id: serde_json::Map<String, Value> = ids
                    .iter()
                    .zip(&answers)
                    .map(|(id, answer)| (id.clone(), json!({ "answers": [answer] })))
                    .collect();
                self.rpc
                    .respond(request.clone(), json!({ "answers": by_id }))
                    .await?;
            }
            Asked::Form { request, form } => {
                let Some(response) = form.reply(&answers) else {
                    self.asked.insert(item_id.to_owned(), asked);
                    self.emit(AgentEvent::rejected(item_id, input::INVALID));
                    return Ok(());
                };
                self.rpc.respond(request.clone(), response).await?;
            }
            Asked::FollowUp {
                thread,
                turn,
                questions,
            } => {
                if thread == &self.thread && self.turn.as_ref() != Some(turn) {
                    // Withdrawal and a failed queue write both leave the question open.
                    self.asked.insert(item_id.to_owned(), asked);
                    self.emit(AgentEvent::FollowUp {
                        id: item_id.to_owned(),
                        answers,
                    });
                    return Ok(());
                }
                if turn.is_empty() {
                    self.emit(AgentEvent::withdrawn(item_id));
                    return Ok(());
                }
                let text = input::follow_up(questions, &answers);
                let id = self
                    .rpc
                    .request(
                        "turn/steer",
                        json!({
                            "threadId": thread, "expectedTurnId": turn,
                            "clientUserMessageId": format!("reply-{item_id}"),
                            "input": [{"type":"text","text":text}],
                        }),
                    )
                    .await?;
                self.steering.insert(
                    id,
                    Steering {
                        item: item_id.to_string(),
                        answers,
                        origin: asked,
                        goal: self.goal.as_ref().map(|goal| goal.item.clone()),
                    },
                );
                return Ok(());
            }
        }
        self.emit(AgentEvent::answered(item_id, answers));
        Ok(())
    }

    pub(super) fn steered(&mut self, pending: Steering, result: Result<Value, Value>) {
        let Steering {
            item,
            answers,
            origin,
            goal,
        } = pending;
        if matches!(&origin, Asked::FollowUp { turn, .. } if result.as_ref().is_ok_and(|r| r["turnId"] == *turn))
        {
            self.emit(AgentEvent::answered(&item, answers));
        } else {
            let child = matches!(&origin, Asked::FollowUp { thread, .. } if thread != &self.thread);
            if child {
                let live = matches!(&origin, Asked::FollowUp { thread, turn, .. }
                    if self.children.get(thread).is_some_and(|c| c.active() && c.accepts(Some(turn))));
                if live {
                    self.asked.insert(item.clone(), origin);
                    self.emit(AgentEvent::rejected(
                        &item,
                        "The child did not accept this reply. Try again.",
                    ));
                } else {
                    self.emit(AgentEvent::withdrawn(&item));
                }
                return;
            }
            let current =
                matches!(&origin, Asked::FollowUp { turn, .. } if self.turn.as_ref() == Some(turn));
            if self.active {
                self.asked.insert(item.clone(), origin);
            }
            let same_goal = self.goal.as_mut().filter(|active| {
                result.is_err()
                    && !current
                    && self.pausing.is_none()
                    && self.interrupt.is_none()
                    && Some(&active.item) == goal.as_ref()
            });
            if let Some(active) = same_goal {
                active.replies.push((item, answers));
            } else {
                self.emit(AgentEvent::rejected(
                    &item,
                    "The agent did not accept the reply. Retry as a follow-up.",
                ));
            }
        }
    }
}

//! One delivery in flight per question across all devices. Only its author
//! receives the result. Private values never enter the replicated transcript.

use tokio::sync::oneshot;
use weft_proto::{
    Delivery, Effort, ItemBody, PromptIntent, Queued, QueuedReply, Reply, UserResponse,
};

use super::{agent, AgentCmd, Session};

pub type Receipt = oneshot::Sender<Result<Reply, String>>;

pub(super) struct Submission {
    pub receipt: Receipt,
    pub effort: Option<Effort>,
    pub during: Option<PromptIntent>,
}

const CLOSED: &str = "This request has ended. Check the latest messages.";
const STORAGE: &str = "Delivery could not be saved. Check the session before retrying.";

impl Session {
    pub(super) async fn submit(
        &mut self,
        id: String,
        response: UserResponse,
        submission: Submission,
    ) {
        let result = match self.route_input(&id, response, &submission).await {
            Ok(Some(command)) => {
                if self.writable().is_ok()
                    && self
                        .agent
                        .as_ref()
                        .is_some_and(|agent| agent.tx.send(command).is_ok())
                {
                    self.submitting.insert(id, submission);
                    return;
                }
                Err(CLOSED.into())
            }
            Ok(None) if self.queued_answer(&id) => Ok(Reply::AnswerQueued),
            Ok(None) => Ok(Reply::Submitted),
            Err(reason) => Err(reason),
        };
        let _ = submission.receipt.send(result);
    }

    fn queued_answer(&self, id: &str) -> bool {
        self.meta.queue.iter().any(|entry| {
            entry
                .reply
                .as_ref()
                .is_some_and(|reply| reply.question == id)
        })
    }

    async fn route_input(
        &mut self,
        id: &str,
        response: UserResponse,
        submission: &Submission,
    ) -> Result<Option<AgentCmd>, String> {
        if self.stop_at.is_some() {
            return Err("This turn is stopping. No response was sent.".into());
        }
        if self.submitting.contains_key(id) || self.queued_answer(id) {
            return Err("Another reply to this question is already being delivered.".into());
        }
        let at = *self.items.index.get(id).ok_or(CLOSED)?;
        let item = &self.items[at];
        match (&item.body, response) {
            (
                ItemBody::Permission {
                    chosen: None,
                    proposal: Some(_),
                    ..
                },
                UserResponse::Permission(choice),
            ) => {
                self.decide(id, choice).await?;
                Ok(None)
            }
            (
                ItemBody::Permission {
                    chosen: None,
                    proposal: None,
                    options,
                    ..
                },
                UserResponse::Permission(option_id),
            ) if options.iter().any(|option| option.id == option_id) => {
                Ok(Some(AgentCmd::Permission {
                    item_id: id.into(),
                    option_id,
                }))
            }
            (
                ItemBody::Question {
                    questions,
                    delivery,
                    answers: None,
                    ..
                },
                UserResponse::Answers(answers),
            ) => {
                if !answers.is_empty()
                    && (questions.len() != answers.len()
                        || questions.iter().zip(&answers).any(|(q, a)| {
                            a.len() > weft_proto::ANSWER_LIMIT
                                || (!q.optional && a.is_empty())
                                || (q.restricted
                                    && !q.multi
                                    && !a.is_empty()
                                    && !q.options.iter().any(|o| o.label == *a))
                        }))
                {
                    return Err(
                        "Check the required fields and choose from the listed options.".into(),
                    );
                }
                if *delivery == Delivery::FollowUp {
                    if questions.iter().any(|q| q.secret) {
                        return Err("A private answer requires a native request.".into());
                    }
                    let current = self.in_turn()
                        && self
                            .last_turn()
                            .and_then(|key| self.items.index.get(key))
                            .is_some_and(|start| *start < at);
                    // A child can still be running after the parent has
                    // finished. Its reply can only go to that live adapter.
                    let child = item.parent.is_some();
                    if child && (self.agent.is_none() || !self.open.contains(&at)) {
                        return Err(CLOSED.into());
                    }
                    if answers.is_empty() {
                        return self
                            .record_input(id, Some(UserResponse::Answers(answers)))
                            .await
                            .map(|_| None);
                    }
                    if !current && !child {
                        return self.follow_up(id, answers, submission).await.map(|_| None);
                    }
                }
                Ok(Some(AgentCmd::Answer {
                    item_id: id.into(),
                    answers,
                }))
            }
            _ => Err(CLOSED.into()),
        }
    }

    async fn follow_up(
        &mut self,
        id: &str,
        answers: Vec<String>,
        submission: &Submission,
    ) -> Result<Reply, String> {
        let item = &self.items[*self.items.index.get(id).ok_or(CLOSED)?];
        let ItemBody::Question {
            delivery: Delivery::FollowUp,
            questions,
            answers: None,
            ..
        } = &item.body
        else {
            return Err(CLOSED.into());
        };
        if item.parent.is_some()
            || self.stop_at.is_some()
            || questions.len() != answers.len()
            || questions.iter().any(|q| q.secret)
            || self.queued_answer(id)
        {
            return Err(CLOSED.into());
        }
        // An answer can outlive both its original upload and a native steering
        // attempt. It may wait after a Stop, but must not start another goal.
        let current = match &submission.during {
            Some(PromptIntent::Queue(turn) | PromptIntent::Steer(turn)) => {
                self.last_turn() == Some(turn)
            }
            _ => self.observed_idle(&submission.during),
        };
        if !current {
            return Err(
                "The conversation changed. Check the question before replying again.".into(),
            );
        }
        let text = agent::input::follow_up(questions, &answers);
        super::check_message(&text, &[])?;
        let entry = Queued {
            revision: weft_common::new_id(),
            notify: None,
            route: None,
            delivery: None,
            effort: submission.effort,
            id: weft_common::new_id(),
            text,
            attachments: vec![],
            reply: Some(QueuedReply {
                question: id.into(),
                answers,
            }),
        };
        self.deliver(
            entry,
            submission.during.clone(),
            false,
            super::steer::Fallback::Queue,
        )
        .await?;
        Ok(if self.queued_answer(id) {
            Reply::AnswerQueued
        } else {
            Reply::Submitted
        })
    }

    pub(super) async fn defer_reply(&mut self, id: &str, answers: Vec<String>) {
        if let Some(submission) = self.submitting.remove(id) {
            let result = self.follow_up(id, answers, &submission).await;
            let _ = submission.receipt.send(result);
        }
    }

    pub(super) async fn responded(
        &mut self,
        id: &str,
        result: Result<Option<UserResponse>, String>,
    ) {
        let receipt = self.submitting.remove(id);
        let result = match result {
            Ok(response) => self.record_input(id, response).await,
            Err(reason) => Err(reason),
        };
        if let Some(submission) = receipt {
            let _ = submission.receipt.send(result.map(|()| Reply::Submitted));
        }
    }

    pub(super) async fn record_input(
        &mut self,
        id: &str,
        response: Option<UserResponse>,
    ) -> Result<(), String> {
        self.writable()?;
        let at = *self.items.index.get(id).ok_or(CLOSED)?;
        let withdrawn = response.is_none();
        match (&mut self.items[at].body, response) {
            (
                ItemBody::Permission {
                    chosen: slot @ None,
                    ..
                },
                Some(UserResponse::Permission(choice)),
            ) => {
                *slot = Some(choice);
            }
            (
                ItemBody::Question {
                    questions,
                    answers: slot @ None,
                    ..
                },
                Some(UserResponse::Answers(mut given)),
            ) => {
                for (question, answer) in questions.iter().zip(&mut given) {
                    if question.secret {
                        *answer = "••••".into();
                    } else if question.restricted && question.multi {
                        if let Ok(labels) = serde_json::from_str::<Vec<String>>(answer) {
                            *answer = labels.join(", ");
                        }
                    }
                }
                *slot = Some(given);
            }
            (
                ItemBody::Permission {
                    chosen: slot @ None,
                    ..
                },
                None,
            ) => *slot = Some("cancelled".into()),
            (
                ItemBody::Question {
                    answers: slot @ None,
                    ..
                },
                None,
            ) => *slot = Some(Vec::new()),
            _ => return Err(CLOSED.into()),
        }
        self.touch(at);
        if !self.persist().await {
            return Err(STORAGE.into());
        }
        if withdrawn {
            return Err(CLOSED.into());
        }
        Ok(())
    }
}

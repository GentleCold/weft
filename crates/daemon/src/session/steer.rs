//! In-flight guidance is still a durable queue entry. It becomes a message
//! only when the CLI confirms delivery to the expected native turn.
use super::*;
use agent::SteerResult;

#[derive(Default)]
pub(super) struct Schedule {
    next: Option<(String, Instant)>,
    waiting: Option<(String, Instant)>,
    timed_out: Option<String>,
    inserting_until: Option<Instant>,
    // Only a fresh request for this turn can authorize a fallback.
    interruptible: HashSet<String>,
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) enum Fallback {
    Interrupt,
    Queue,
}

pub(super) fn locked(entry: &Queued) -> bool {
    entry.delivery == Some(SendStatus::Steering)
}

fn planning(cli: Cli, text: &str, route: Option<&MessageRoute>) -> bool {
    if route.is_some_and(|r| r.source.is_some() || r.wake_at.is_some()) {
        return false;
    }
    match text.split_whitespace().next() {
        Some("/plan") => true,
        Some("/cli:plan") => cli == Cli::Agy && text.starts_with("/cli:"),
        _ => false,
    }
}

#[test]
fn only_user_plan_commands_need_a_separate_turn() {
    assert!(planning(Cli::Codex, " /plan\noutline", None));
    assert!(planning(Cli::Agy, "/cli:plan outline", None));
    assert!(!planning(Cli::Claude, "/cli:plan outline", None));
    assert!(!planning(Cli::Agy, "/planning", None));
    assert!(!planning(Cli::Agy, "please /plan this", None));
    for (source, wake_at) in [(Some("peer".into()), None), (None, Some(1))] {
        let route = MessageRoute {
            source,
            wake_at,
            mode: SendMode::Queue,
        };
        assert!(!planning(Cli::Agy, "/plan text", Some(&route)));
        assert!(!planning(Cli::Agy, "/cli:plan text", Some(&route)));
    }
}

impl Schedule {
    pub(super) fn forget(&mut self, id: &str) {
        self.interruptible.remove(id);
        if self.waiting.as_ref().is_some_and(|(key, _)| key == id) {
            self.waiting = None;
        }
        if self.timed_out.as_deref() == Some(id) {
            self.timed_out = None;
        }
    }
}

impl Session {
    pub(super) fn plan_delivery(
        &self,
        entry: &mut Queued,
        intent: &Option<PromptIntent>,
        fallback: Fallback,
    ) -> SendMode {
        if entry.reply.is_some() {
            return SendMode::Queue;
        }
        let plan = self.agent.as_ref().is_some_and(|agent| {
            let launch = &agent.launch;
            launch.plan
                || planning(launch.cli, &entry.text, entry.route.as_ref())
                || self.last_prompt.is_some_and(|at| {
                    matches!(&self.items[at].body, ItemBody::User { text, route, .. }
                        if planning(launch.cli, text, route.as_ref()))
                })
        });
        let mode = match intent {
            Some(PromptIntent::Interrupt(_)) => SendMode::Interrupt,
            // Never steer or automatically interrupt across a plan boundary.
            Some(PromptIntent::Steer(_)) if plan => SendMode::Queue,
            Some(PromptIntent::Steer(turn))
                if self.is_current_turn(turn)
                    && self.stop_at.is_none()
                    && self.insert.is_none()
                    && !entry.text.trim_start().starts_with('/')
                    && self.agent.as_ref().is_some_and(|agent| {
                        agent.launch.cli == Cli::Codex
                            && (entry.effort.is_none() || entry.effort == agent.launch.effort)
                    }) =>
            {
                SendMode::Steer
            }
            Some(PromptIntent::Steer(turn))
                if fallback == Fallback::Interrupt
                    && self.is_current_turn(turn)
                    && self.stop_at.is_none()
                    && self.insert.is_none()
                    && self.meta.queue.is_empty() =>
            {
                SendMode::Interrupt
            }
            _ => SendMode::Queue,
        };
        entry
            .route
            .get_or_insert(MessageRoute {
                source: None,
                mode,
                wake_at: None,
            })
            .mode = mode;
        mode
    }

    pub(super) fn guide_queued(&mut self, id: String, mode: SendMode, fallback: Fallback) {
        if fallback == Fallback::Interrupt && self.stop_at.is_none() && self.insert.is_none() {
            match mode {
                SendMode::Steer => {
                    self.steering.interruptible.insert(id);
                }
                SendMode::Interrupt => self.try_insert(id),
                _ => {}
            }
        }
    }

    // An automatic interruption is best effort. Leave the message queued
    // if the CLI cannot stop. Only explicit Stop arms a forced shutdown.
    fn try_insert(&mut self, id: String) {
        if self.writable().is_ok()
            && self.in_turn()
            && self.stop_at.is_none()
            && self.insert.is_none()
            && self.meta.queue.first().is_some_and(|q| {
                q.id == id
                    && q.delivery.is_none()
                    && !self.peer_offline(q)
                    && Self::references(&self.id, q, &self.shared.config.borrow(), self.issued)
                        .is_ok()
            })
            && self.agent.as_ref().is_some_and(|agent| {
                let request = agent::Interrupt::Insert(id.clone());
                agent.tx.send(AgentCmd::Interrupt(request)).is_ok()
            })
        {
            self.insert = Some(id);
            self.steering.inserting_until = Some(Instant::now() + Duration::from_secs(4));
        }
    }

    pub(super) fn insert_refused(&mut self, id: &str) {
        // A late refusal cannot undo Stop or a different insertion.
        if self.stop_at.is_none() && self.insert.as_deref() == Some(id) {
            self.queue_insertion();
            self.insert = None;
        }
    }

    fn queue_insertion(&mut self) {
        self.steering.inserting_until = None;
        if let Some(route) = self
            .meta
            .queue
            .iter_mut()
            .find(|entry| Some(&entry.id) == self.insert.as_ref())
            .and_then(|entry| entry.route.as_mut())
            .filter(|route| route.mode == SendMode::Interrupt)
        {
            route.mode = SendMode::Queue;
            self.save_meta();
            self.queue_changed();
        }
    }

    pub(super) fn next_guide(&mut self) -> Option<Instant> {
        if self.stop_at.is_none() {
            if let Some(deadline) = self.steering.inserting_until {
                return Some(deadline);
            }
        }
        if let Some((_, deadline)) = self.steering.waiting {
            return Some(deadline);
        }
        let entry = self.meta.queue.first().filter(|item| {
            self.in_turn()
                && self.stop_at.is_none()
                && self.insert.is_none()
                && self.blocking.is_empty()
                && item.delivery.is_none()
                && item
                    .route
                    .as_ref()
                    .is_some_and(|route| route.mode == SendMode::Steer)
        });
        let Some(entry) = entry else {
            self.steering.next = None;
            return None;
        };
        // Give the author a short chance to recall consecutive sends. The
        // native harness picks the actual boundary between execution steps.
        if let Some((key, at)) = &self.steering.next {
            if key == &entry.id {
                return Some(*at);
            }
        }
        let at = if dispatch::source(entry).is_some() {
            Instant::now()
        } else {
            Instant::now() + Duration::from_millis(850)
        };
        self.steering.next = Some((entry.id.clone(), at));
        Some(at)
    }

    pub(super) async fn steer(&mut self) {
        if self.steering.inserting_until.is_some() {
            // Keep the id for a late acknowledgement from this turn.
            self.queue_insertion();
            return;
        }
        if let Some((id, _)) = self.steering.waiting.take() {
            self.steered(&id, SteerResult::Unconfirmed).await;
            self.steering.timed_out = Some(id);
            return;
        }
        self.steering.next = None;
        if self.hold_offline_peer(0).await {
            return;
        }
        let mut next = self.meta.clone();
        let entry = &mut next.queue[0];
        let id = entry.id.clone();
        entry.delivery = Some(SendStatus::Steering);
        if !self.update_queue(next).await {
            return;
        }
        // Stop or a disconnect can preempt the SQLite write.
        if self.stop_at.is_none()
            && self.writable().is_ok()
            && !self.peer_offline(&self.meta.queue[0])
            && Self::references(
                &self.id,
                &self.meta.queue[0],
                &self.shared.config.borrow(),
                self.issued,
            )
            .is_ok()
        {
            if let Some(agent) = &mut self.agent {
                let entry = &self.meta.queue[0];
                let text = dispatch::prompt(entry.text.clone(), dispatch::source(entry));
                let command = AgentCmd::Steer {
                    id: id.clone(),
                    text: agent.locations.explain(text),
                    attachments: entry.attachments.clone(),
                };
                if agent.tx.send(command).is_ok() {
                    self.steering.waiting = Some((id, Instant::now() + Duration::from_secs(15)));
                    self.report_delivery(entry, SendStatus::Steering);
                    return;
                }
            }
        }
        self.steered(&id, SteerResult::Refused).await;
    }

    pub(super) async fn steered(&mut self, id: &str, result: SteerResult) {
        // The UI can report uncertainty before a native receipt arrives.
        // Only the same unresolved attempt in this turn can still settle.
        let late = self.steering.timed_out.as_deref() == Some(id);
        let Some(at) = self.meta.queue.iter().position(|entry| {
            entry.id == id
                && (locked(entry) || late && entry.delivery == Some(SendStatus::Unconfirmed))
        }) else {
            return;
        };
        if late {
            self.steering.timed_out = None;
        } else {
            self.steering.waiting = None;
        }
        let fallback = self.steering.interruptible.remove(id)
            && matches!(result, SteerResult::Refused)
            && !late
            && at == 0
            && self.stop_at.is_none()
            && self.insert.is_none()
            && self.in_turn();
        let mut entry = self.meta.queue.remove(at);
        let status = match result {
            SteerResult::Accepted => {
                let references =
                    Self::references(&self.id, &entry, &self.shared.config.borrow(), self.issued)
                        .ok()
                        .flatten();
                let body = ItemBody::User {
                    route: entry.route.clone(),
                    text: std::mem::take(&mut entry.text),
                    attachments: std::mem::take(&mut entry.attachments),
                    references,
                    reply_to: None,
                    active: false,
                    stats: None,
                };
                self.upsert(entry.id.clone(), body);
                SendStatus::Steered
            }
            SteerResult::Refused | SteerResult::TurnEnded if self.peer_offline(&entry) => {
                entry.delivery = Some(SendStatus::Review);
                self.meta.queue.insert(at, entry.clone());
                SendStatus::Review
            }
            SteerResult::Refused | SteerResult::TurnEnded => {
                entry.delivery = None;
                if let Some(route) = &mut entry.route {
                    route.mode = if fallback {
                        SendMode::Interrupt
                    } else {
                        SendMode::Queue
                    };
                }
                self.meta.queue.insert(at, entry.clone());
                SendStatus::Queued
            }
            SteerResult::Unconfirmed => {
                entry.delivery = Some(SendStatus::Unconfirmed);
                self.meta.queue.insert(at, entry.clone());
                SendStatus::Unconfirmed
            }
        };
        self.save_meta();
        // The new item and dequeue use the same transaction. An interrupted
        // write leaves the durable "steering" row for recovery to quarantine.
        if self.persist().await {
            if status == SendStatus::Steered {
                self.links.observe(id);
                self.extend_links(id);
            } else if fallback && status == SendStatus::Queued {
                self.try_insert(id.to_owned());
            }
            self.queue_changed();
            self.report_delivery(&entry, status);
        }
    }

    pub(super) fn end_guidance(&mut self) {
        self.steering = Schedule::default();
        let mut changed = false;
        let mut notify = Vec::new();
        for entry in &mut self.meta.queue {
            if locked(entry) {
                entry.delivery = Some(SendStatus::Unconfirmed);
                if let Some(sender) = dispatch::source(entry) {
                    notify.push((sender.to_owned(), entry.id.clone()));
                }
                changed = true;
            }
            if let Some(route) = &mut entry.route {
                if route.mode != SendMode::Queue {
                    route.mode = SendMode::Queue;
                    changed = true;
                }
            }
        }
        for (sender, id) in notify {
            self.return_receipt(&sender, &id, SendStatus::Unconfirmed);
        }
        if changed {
            self.save_meta();
            self.queue_changed();
        }
    }
}

//! Thread notifications travel between two session writers.
//! Neither writer waits for the other. A reciprocal send cannot deadlock.
use super::*;
use crate::reader::peer;
use weft_proto::LinkAction;

pub struct Request {
    pub proof: String,
    pub label: Option<String>,
    pub run: String,
    pub thread: String,
    pub text: String,
    pub mode: SendMode,
    pub key: Option<String>,
    pub reply: oneshot::Sender<(String, SendStatus)>,
}

pub struct Envelope {
    id: String,
    sender: String,
    destination_run: String,
    fallback: steer::Fallback,
    request: Request,
    remote: Option<Arc<crate::access::Permit>>,
}

impl Envelope {
    fn queued(&self, queue: &[Queued]) -> Option<SendStatus> {
        let entry = queue.iter().find(|q| q.id == self.id)?;
        Some(if source(entry) == Some(&self.sender) {
            entry.delivery.unwrap_or(SendStatus::Queued)
        } else {
            SendStatus::Unconfirmed
        })
    }

    fn authorized(&self, session: &Session) -> bool {
        let config = session.shared.config.borrow();
        if !session.hub_online()
            || self.request.thread != session.id
            || self.sender == session.id
            || !config
                .available_at(&session.id, session.issued, true)
                .is_ok_and(|s| s.run_id == self.destination_run)
        {
            return false;
        }
        match &self.remote {
            Some(permit) => {
                permit.active
                    && peer::incoming(&config, &session.id, &self.sender, &self.id)
                        .is_some_and(|current| Arc::ptr_eq(&current, permit))
            }
            None => {
                peer::delivery(&self.id).is_some_and(|(scope, _)| {
                    peer::local(&config, &session.id, &self.sender, scope)
                }) && config
                    .available_at(&self.sender, session.issued, true)
                    .is_ok_and(|s| s.run_id == self.request.run)
            }
        }
    }

    pub(crate) fn remote(
        permit: &Arc<crate::access::Permit>,
        id: String,
        text: String,
        mode: SendMode,
        reply: oneshot::Sender<(String, SendStatus)>,
    ) -> Self {
        let link = &permit.link;
        Self {
            id,
            sender: link.source.id.clone(),
            destination_run: link.target.run_id.clone(),
            fallback: steer::Fallback::Interrupt,
            remote: Some(permit.clone()),
            request: Request {
                proof: String::new(),
                label: None,
                run: link.source.run_id.clone(),
                thread: link.target.id.clone(),
                text,
                mode,
                key: None,
                reply,
            },
        }
    }
}

#[derive(Default)]
pub(super) struct Links {
    sent: HashMap<String, String>,
    hops: u8,
}

impl Links {
    // Native guidance can become part of a turn that began with a user
    // prompt. Do not reset the delivery chain when it does.
    pub(super) fn observe(&mut self, id: &str) {
        if let Some((_, hops)) = peer::delivery(id) {
            self.hops = self.hops.max(hops);
        }
    }

    pub(super) fn recorded(&self, id: &str) -> bool {
        self.sent.values().any(|sent| sent == id)
    }
}

pub(super) fn source(entry: &Queued) -> Option<&str> {
    entry.route.as_ref()?.source.as_deref()
}

pub(super) fn needs_receipt(item: &Item, owner: &str) -> bool {
    matches!(&item.body, ItemBody::Dispatch { sender, status, .. }
        if sender == owner && item.id.starts_with("peer-") && peer::pending(*status))
}

pub(super) fn sender_available(
    config: &Config,
    owner: &str,
    sender: &str,
    id: &str,
    issued: u64,
) -> bool {
    if id.starts_with("peer-") {
        peer::incoming(config, owner, sender, id).is_some()
    } else if id.starts_with("send-") {
        peer::delivery(id).is_some_and(|(scope, _)| peer::local(config, owner, sender, scope))
    } else {
        config.available_at(sender, issued, true).is_ok()
    }
}

pub(super) fn prompt(text: String, sender: Option<&str>) -> String {
    match sender {
        Some(id) => format!("[Weft task from {id}]\n{text}"),
        None => text,
    }
}

impl Session {
    pub(super) fn follow_receipts(&self) {
        if self.unconfirmed.is_empty() {
            return;
        }
        let Some(node) = self.shared.node.upgrade() else {
            return;
        };
        let config = self.shared.config.borrow();
        if !self.hub_online() || config.available_at(&self.id, self.issued, true).is_err() {
            return;
        }
        for &at in self.unconfirmed.iter().rev() {
            let item = &self.items[at];
            if let ItemBody::Dispatch {
                thread,
                sender,
                status,
                ..
            } = &item.body
            {
                peer::follow(&node, &config, sender, thread, &item.id, *status);
            }
        }
    }

    pub(super) fn peer_offline(&self, entry: &Queued) -> bool {
        source(entry).is_some_and(|sender| {
            !self.hub_online()
                || !sender_available(
                    &self.shared.config.borrow(),
                    &self.id,
                    sender,
                    &entry.id,
                    self.issued,
                )
        })
    }

    // Only before handing text to the CLI. Once sent, guidance needs
    // its native receipt or the usual Unconfirmed recovery path.
    pub(super) async fn hold_offline_peer(&mut self, at: usize) -> bool {
        if !self.peer_offline(&self.meta.queue[at]) {
            return false;
        }
        let entry = &mut self.meta.queue[at];
        self.steering.forget(&entry.id);
        entry.delivery = Some(SendStatus::Review);
        self.save_meta();
        if self.persist().await {
            self.queue_changed();
            self.report_delivery(&self.meta.queue[at], SendStatus::Review);
        }
        true
    }

    pub(super) fn references(
        owner: &str,
        entry: &Queued,
        config: &Config,
        issued: u64,
    ) -> Result<Option<Vec<String>>, &'static str> {
        if let Some(sender) = source(entry) {
            if !sender_available(config, owner, sender, &entry.id, issued) {
                return Err(
                    "The sending thread is archived or unavailable. Review the message first.",
                );
            }
            return Ok(None);
        }
        if entry.reply.is_some() || entry.route.as_ref().is_some_and(|r| r.wake_at.is_some()) {
            return Ok(None);
        }
        crate::reader::selected(
            owner,
            &entry.id,
            &entry.text,
            config,
            entry.notify.as_ref(),
            issued,
        )
    }

    pub(super) fn extend_links(&self, id: &str) {
        let ItemBody::User {
            references: Some(refs),
            ..
        } = &self.items[self.items.index[id]].body
        else {
            return;
        };
        let config = self.shared.config.borrow();
        peer::update(&config, &self.id, id, refs, LinkAction::Activate);
    }

    pub(super) async fn dispatch(&mut self, request: Request) {
        let target = &request.thread;
        let Some(grant) = peer::partners(&self.shared.config.borrow(), &self.id).remove(target)
        else {
            return;
        };
        let hops = self.links.hops + 1;
        let authorized = |session: &Self| {
            let config = session.shared.config.borrow();
            session.hub_online()
                && session.in_turn()
                && session.stop_at.is_none()
                && session.agent.as_ref().is_some_and(|agent| {
                    agent.request_token == request.proof && agent.request_label == request.label
                })
                && config
                    .available_at(&session.id, session.issued, true)
                    .is_ok_and(|s| s.run_id == request.run)
                && match &grant.remote {
                    Some(remote) => remote.current(&config),
                    None => peer::local(&config, &session.id, target, &grant.scope),
                }
        };
        if !authorized(self)
            || request.text.trim().is_empty()
            || request.text.len() > 6144
            || request
                .key
                .as_ref()
                .is_some_and(|k| k.is_empty() || k.len() > 96)
        {
            return;
        }
        let key = match request.key.as_deref() {
            Some(k) => format!("{target}:key:{k}"),
            None => format!("{target}:{:?}:{}", request.mode, request.text),
        };
        if let Some(id) = self.links.sent.get(&key) {
            if let Some(Item {
                body:
                    ItemBody::Dispatch {
                        sender,
                        thread,
                        text,
                        mode,
                        status,
                        ..
                    },
                ..
            }) = self.items.index.get(id).map(|&at| &self.items[at])
            {
                if sender == &self.id
                    && thread == target
                    && *text == request.text
                    && *mode == request.mode
                {
                    let _ = request.reply.send((id.clone(), *status));
                }
            }
            return;
        }
        if self.links.sent.len() >= 16 || hops > 8 {
            return;
        }
        let prefix = if grant.remote.is_some() {
            "peer"
        } else {
            "send"
        };
        let id = format!("{prefix}-{}-{}-{hops}", grant.scope, weft_common::new_id());
        self.upsert(
            id.clone(),
            ItemBody::Dispatch {
                formation: None,
                sender: self.id.clone(),
                thread: target.clone(),
                text: request.text.clone(),
                mode: request.mode,
                status: SendStatus::Sending,
            },
        );
        if !self.persist().await {
            return;
        }
        self.links.sent.insert(key, id.clone());
        let destination = target.clone();
        let node = self.shared.node.upgrade();
        if !authorized(self) || node.is_none() {
            self.sent(&destination, &id, SendStatus::Failed);
            return;
        }
        let node = node.unwrap();
        if let Some(remote) = grant.remote {
            remote.send(node, id, request);
            return;
        }
        let message = Envelope {
            id: id.clone(),
            sender: self.id.clone(),
            destination_run: grant.run,
            remote: None,
            fallback: steer::Fallback::Interrupt,
            request,
        };
        if !node.wake_at(&destination, self.issued, Cmd::Receive(message)) {
            self.sent(&destination, &id, SendStatus::Failed);
        }
    }

    pub(super) async fn receive(&mut self, mut message: Envelope) {
        let recorded = if message.authorized(self) {
            self.shared
                .store
                .notification_receipt(message.sender.clone(), self.id.clone(), message.id.clone())
                .await
        } else {
            Some(SendStatus::Failed)
        };
        // The grant, either run or an archive revision can change during I/O.
        let prior = if message.authorized(self) {
            recorded.or_else(|| message.queued(&self.meta.queue))
        } else {
            Some(SendStatus::Failed)
        };
        let status = match prior {
            Some(status) => status,
            None => self.deliver_notification(&mut message).await,
        };
        let Envelope {
            id,
            sender,
            request,
            remote,
            ..
        } = message;
        // A newly started turn or offline hold has already notified the
        // local writer. Remote senders record the reply on their own machine.
        if remote.is_none()
            && (prior.is_some()
                || (!self.items.index.contains_key(&id) && status != SendStatus::Review))
            && self
                .shared
                .config
                .borrow()
                .available_at(&sender, self.issued, true)
                .is_ok_and(|s| s.run_id == request.run)
        {
            self.return_receipt(&sender, &id, status);
        }
        let _ = request.reply.send((id, status));
    }

    async fn deliver_notification(&mut self, message: &mut Envelope) -> SendStatus {
        use SendStatus::*;
        if self.meta.timeline.ready().is_err() {
            return Failed;
        }
        // A parent's first send may race the agenda. Finalize registration
        // here, then deliver exactly the submitted message.
        if let Some(creation) = self.meta.creation.as_ref() {
            if creation.registration.source != message.sender
                || creation.registration.retire
                || !self.due(crate::agenda::Due::First).await
                || self.meta.creation.is_some()
                || !message.authorized(self)
            {
                return Failed;
            }
        }
        if let Some(first) = &self.meta.timeline.first_delivery {
            let config = self.shared.config.borrow().clone();
            let Ok(spec) = config.available_at(&self.id, self.issued, true) else {
                return Failed;
            };
            if !first.allowed(spec).await || !message.authorized(self) {
                return Failed;
            }
        }
        let intent =
            self.last_turn()
                .filter(|_| self.in_turn())
                .map(|turn| match message.request.mode {
                    SendMode::Interrupt => PromptIntent::Interrupt(turn.into()),
                    SendMode::Steer => PromptIntent::Steer(turn.into()),
                    SendMode::Queue => PromptIntent::Queue(turn.into()),
                });
        let entry = weft_proto::Queued {
            revision: weft_common::new_id(),
            notify: None,
            id: message.id.clone(),
            effort: None,
            text: std::mem::take(&mut message.request.text),
            attachments: Vec::new(),
            reply: None,
            route: Some(MessageRoute {
                wake_at: None,
                source: Some(message.sender.clone()),
                mode: SendMode::Queue,
            }),
            delivery: None,
        };
        let result = self.deliver(entry, intent, false, message.fallback).await;
        if !message.authorized(self) {
            return Unconfirmed;
        }
        if result.is_err() {
            return Failed;
        }
        if let Some(status) = message.queued(&self.meta.queue) {
            return status;
        }
        // A committed prompt can still fail the final launch check.
        if !self.is_current_turn(&message.id) {
            return Failed;
        }
        match self.last_prompt.map(|at| &self.items[at].body) {
            Some(ItemBody::User {
                route: Some(route), ..
            }) if route.mode == SendMode::Interrupt => Interrupted,
            _ => Started,
        }
    }

    pub(super) fn report_delivery(&self, entry: &Queued, status: SendStatus) {
        if let Some(sender) = source(entry) {
            self.return_receipt(sender, &entry.id, status);
        }
    }

    pub(super) fn return_receipt(&self, sender: &str, id: &str, status: SendStatus) {
        if self
            .shared
            .config
            .borrow()
            .available_session(sender, true)
            .is_err()
        {
            return;
        }
        if let Some(node) = self.shared.node.upgrade() {
            node.wake_at(
                sender,
                self.issued,
                Cmd::Sent {
                    thread: self.id.clone(),
                    id: id.into(),
                    status,
                },
            );
        }
    }

    pub(super) fn sent(&mut self, thread: &str, id: &str, status: SendStatus) {
        if self.writable().is_err() {
            return;
        }
        let Some(&at) = self.items.index.get(id) else {
            return;
        };
        if matches!(&self.items[at].body, ItemBody::Dispatch { thread: target, sender, .. } if target == thread && sender == &self.id)
        {
            self.receipt(at, status);
        }
    }

    pub(super) fn receipt(&mut self, at: usize, next: SendStatus) {
        if let ItemBody::Dispatch { status, .. } = &mut self.items[at].body {
            if *status != next {
                *status = next;
                self.touch(at);
            }
        }
    }
}

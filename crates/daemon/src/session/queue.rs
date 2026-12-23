//! Accept once, then route to a new turn, live guidance or the durable queue.
//! Changing the queue and consuming or restoring a draft share a transaction.
use super::*;

impl Session {
    /// A retry can refer to a turn well before the resident window. The
    /// withdrawal record remains authoritative even after a rewind.
    pub(super) async fn delivered(&mut self, key: &str) -> Result<Option<Receipt>, String> {
        let (stored, withdrawn) = self
            .shared
            .store
            .receipts(self.id.clone(), vec![key.into()])
            .await
            .map_err(|_| "Could not verify message delivery.")?;
        if !withdrawn.is_empty() {
            Ok(Some(Receipt::Withdrawn))
        } else if !stored.is_empty() || self.meta.queue.iter().any(|q| q.id == key) {
            Ok(Some(Receipt::Stored))
        } else {
            Ok(None)
        }
    }

    pub(super) async fn accept_prompt(
        &mut self,
        run_id: String,
        message: Prompt,
        reply: PromptReply,
    ) {
        // A receipt belongs to its original message even if another
        // device changed the run while this one was disconnected.
        if let Some(key) = &message.key {
            if let Some(result) = self.delivered(key).await.transpose() {
                let _ = reply.send(result);
                return;
            }
        }
        // A reconnect may deliver a pre-archive outbox entry
        // after the same thread has already been restored.
        if let Err(problem) = self.writable() {
            let _ = reply.send(Err(problem));
            return;
        }
        if run_id != self.run_id() {
            let _ = reply.send(Err("run_changed".into()));
            return;
        }
        let consume = message.draft.is_some();
        let result = self.prompt(message).await;
        if let Ok(Some(id)) = result {
            if let Some(agent) = &mut self.agent {
                agent
                    .controls
                    .entry(id)
                    .or_insert_with(|| PendingControl {
                        draft: consume.then(|| self.meta.draft_origin.clone()),
                        replies: Vec::new(),
                    })
                    .replies
                    .push(reply);
            }
        } else {
            let _ = reply.send(result.map(|_| Receipt::Stored));
        }
    }

    pub(super) fn receipted_draft(&self) -> Option<usize> {
        let controls = &self.agent.as_ref()?.controls;
        if controls.is_empty() {
            return None;
        }
        self.changed.iter().copied().find(|&at| {
            let item = &self.items[at];
            matches!(item.body, ItemBody::Notice { .. })
                && controls
                    .get(&item.id)
                    .and_then(|control| control.draft.as_ref())
                    == Some(&self.meta.draft_origin)
        })
    }

    pub(super) fn broadcast_draft(&self) {
        self.publish_draft(None);
    }

    fn publish_draft(&self, author: Option<DraftAuthor>) {
        if let Some(tx) = &self.drafts {
            tx.send_replace(Arc::new(self.draft(author)));
        }
    }

    pub(super) fn draft(&self, author: Option<DraftAuthor>) -> Draft {
        Draft {
            author,
            text: self.meta.draft.clone(),
            attachments: self.meta.draft_files.clone(),
            origin: self.meta.draft_origin.clone(),
        }
    }

    pub(super) fn observed_idle(&self, during: &Option<PromptIntent>) -> bool {
        !self.in_turn()
            && match during {
                Some(PromptIntent::After(turn)) => self.last_turn() == Some(turn),
                None => self.last_turn().is_none(),
                _ => false,
            }
    }

    // The new revision and the message that consumed the old one must
    // share a transaction. A receipt lost on the way back is safe to retry.
    pub(super) fn after_prompt(&self, id: &str, consume: bool) -> Meta {
        let mut next = self.meta.clone();
        if consume {
            next.draft.clear();
            next.draft_files.clear();
            next.draft_origin = id.to_owned();
        }
        next
    }

    async fn prompt(&mut self, message: Prompt) -> Result<Option<String>, String> {
        let Prompt {
            text,
            attachments,
            effort,
            key,
            during,
            draft,
            notify,
        } = message;
        if self.meta.creation.is_some() {
            return Err("Thread registration is still pending.".into());
        }
        if key
            .as_ref()
            .is_some_and(|key| key.is_empty() || key.len() > 128)
        {
            return Err("Invalid prompt id.".into());
        }
        check_message(&text, &attachments)?;
        if let Some(prompt) = key.as_deref().filter(|_| text.contains("@{")) {
            let config = self.shared.config.borrow().clone();
            crate::reader::peer::catch_up(&config, &self.id, prompt, &text).await;
        }
        // A retry shares the original pending control's eventual receipt.
        if key.as_ref().is_some_and(|id| {
            self.agent
                .as_ref()
                .is_some_and(|agent| agent.controls.contains_key(id))
        }) {
            return Ok(key);
        }
        self.meta.timeline.ready()?;
        if let Some(revisions) = &draft {
            if key.is_none()
                || revisions.len() > 2
                || revisions.iter().any(|rev| rev.len() > 128)
                || !revisions.contains(&self.meta.draft_origin)
            {
                self.broadcast_draft();
                return Err("draft_changed".into());
            }
        }
        let consume = draft.is_some();
        let control = {
            let config = self.shared.config.borrow();
            let spec = config.available_session(&self.id, true)?;
            config
                .presets
                .get(&spec.preset_id)
                .filter(|_| attachments.is_empty())
                .and_then(|preset| agent::live_control(preset.cli, &text))
        };
        match &during {
            Some(PromptIntent::Interrupt(turn)) if !self.is_current_turn(turn) => {
                return Err("The turn to interrupt has ended. Retry as a normal message.".into());
            }
            Some(
                PromptIntent::Queue(turn) | PromptIntent::Steer(turn) | PromptIntent::After(turn),
            ) if !self.locate(turn).await? => {
                return Err(
                    "The conversation changed. Check the message before sending again.".into(),
                );
            }
            _ => {}
        }
        if let Some(action) = control {
            crate::reader::selected(
                &self.id,
                key.as_deref().unwrap_or_default(),
                &text,
                &self.shared.config.borrow(),
                notify.as_ref(),
                self.issued,
            )?;
            // Ordinary prompts can wait across turns. A control belongs
            // only to the goal the sender was looking at.
            let current = match &during {
                Some(
                    PromptIntent::Queue(turn)
                    | PromptIntent::Steer(turn)
                    | PromptIntent::Interrupt(turn),
                ) => self.is_current_turn(turn),
                _ => self.observed_idle(&during),
            };
            if !current {
                return Err(
                    "The goal may have changed. Check /goal status before trying again.".into(),
                );
            }
            if self.in_turn() {
                if matches!(action, agent::Control::Resume) {
                    return Err(
                        "Wait for the current turn to finish before resuming a goal.".into(),
                    );
                }
                if self.stop_at.is_some() {
                    return Err("Wait for the CLI to stop before changing the goal.".into());
                }
                let id = key.unwrap_or_else(weft_common::new_id);
                let command = AgentCmd::Goal {
                    id: id.clone(),
                    action,
                };
                if self
                    .agent
                    .as_ref()
                    .is_some_and(|agent| agent.tx.send(command).is_ok())
                {
                    return Ok(Some(id));
                }
                return Err("The agent closed before applying the command.".into());
            }
        }
        self.deliver(
            Queued {
                revision: weft_common::new_id(),
                notify,
                route: None,
                delivery: None,
                id: key.unwrap_or_else(weft_common::new_id),
                effort,
                text,
                attachments,
                reply: None,
            },
            during,
            consume,
            steer::Fallback::Interrupt,
        )
        .await?;
        Ok(None)
    }

    pub(super) async fn deliver(
        &mut self,
        mut entry: Queued,
        during: Option<PromptIntent>,
        consume: bool,
        fallback: steer::Fallback,
    ) -> Result<(), String> {
        let peer = dispatch::source(&entry).is_some();
        if peer && !self.hub_online() {
            return Err("Wait for the Hub to reconnect.".into());
        }
        // A peer never confirms a resume, even when a rewind removed
        // the last prompt and left a paused queue in an empty thread.
        if !self.in_turn() {
            let confirmed = !peer && self.observed_idle(&during);
            if !peer && !confirmed && self.last_prompt.is_none() {
                return Err("The conversation has changed.".into());
            }
            if confirmed || self.can_resume().await? {
                return self.start_turn(entry, consume).await;
            }
        }
        let refs = Self::references(&self.id, &entry, &self.shared.config.borrow(), self.issued)?;
        let mode = self.plan_delivery(&mut entry, &during, fallback);
        let id = entry.id.clone();
        let mut next = self.after_prompt(&id, consume);
        next.queue.push(entry);
        self.commit_queue(next).await?;
        if let Some(refs) = refs {
            crate::reader::peer::update(
                &self.shared.config.borrow(),
                &self.id,
                &id,
                &refs,
                LinkAction::Retain,
            );
        }
        if consume {
            self.broadcast_draft();
        }
        if self.writable().is_err() {
            // The message is durable. The archive check will hold it for review.
            return Ok(());
        }
        if peer && self.hold_offline_peer(self.meta.queue.len() - 1).await {
            return Ok(());
        }
        match during {
            // Only the client can force a stop. A peer can request a
            // best-effort interruption of the observed turn.
            Some(PromptIntent::Interrupt(turn)) if !peer => {
                if self.stop_at.is_none() {
                    self.interrupt(&turn, Some(id))?;
                }
            }
            Some(PromptIntent::Steer(_) | PromptIntent::Interrupt(_)) => {
                self.guide_queued(id, mode, fallback);
            }
            _ => {}
        }
        Ok(())
    }

    pub(super) async fn update_queue(&mut self, next: Meta) -> bool {
        if let Err(text) = self.commit_queue(next).await {
            self.input_error(text);
            return false;
        }
        true
    }

    pub(super) async fn commit_queue(&mut self, mut next: Meta) -> Result<(), String> {
        self.writable()?;
        // An older draft can exceed today's limit. It must not block a withdrawal.
        if next.draft_origin != self.meta.draft_origin {
            check_draft(&next)?;
        }
        let enqueued = next.queue.len() > self.meta.queue.len();
        if enqueued && json_bytes(&next.queue) > 8 * weft_proto::PROMPT_LIMIT {
            return Err(
                "The queue is full. Let a message run or remove one before sending more.".into(),
            );
        }
        // Withdrawing a queued prompt must not make it eligible for a
        // second delivery after the sender loses the receipt.
        let removed = (next.queue.len() < self.meta.queue.len()).then(|| {
            let kept: HashSet<_> = next.queue.iter().map(|q| &q.id).collect();
            self.meta
                .queue
                .iter()
                .find(|q| !kept.contains(&q.id))
                .unwrap()
                .id
                .clone()
        });
        if !next.queue.first().is_some_and(|q| {
            q.delivery.is_none() && next.timeline.ready_wake.as_ref() == Some(&q.id)
        }) {
            next.timeline.ready_wake = None;
        }
        let change = if let Some(id) = &removed {
            next.timeline.wake_paths.remove(id);
            Change::Withdraw(id.clone())
        } else if enqueued {
            Change::Enqueue
        } else {
            Change::Meta
        };
        self.written(self.shared.store.commit(&self.id, &next, change))
            .await?;
        if enqueued {
            // Recalling or steering this prompt must not revive a switch.
            self.queue_revision += 1;
            self.location = None;
        }
        if enqueued || removed.is_some() {
            let _ = self.shared.store.agenda.send(Some(self.id.clone()));
        }
        if enqueued && self.writable().is_err() && next.draft_origin != self.meta.draft_origin {
            next.draft = self.meta.draft.clone();
            next.draft_files = self.meta.draft_files.clone();
            next.draft_origin = self.meta.draft_origin.clone();
            self.save_meta();
        }
        if let Some(id) = removed {
            if let Some(item) = self.meta.queue.iter().find(|q| q.id == id) {
                self.report_delivery(item, SendStatus::Withdrawn);
                let config = self.shared.config.borrow();
                if let Ok(Some(refs)) = Self::references(&self.id, item, &config, self.issued) {
                    crate::reader::peer::update(&config, &self.id, &id, &refs, LinkAction::Retire);
                }
            }
            self.steering.forget(&id);
        }
        self.meta = next;
        self.queue_changed();
        Ok(())
    }

    pub(super) fn queue_changed(&mut self) {
        self.notify_attention();
        if self.in_turn() && !self.questions.is_empty() {
            self.report();
        }
        if let Some(tx) = &self.queue {
            tx.send_replace(Arc::new(self.meta.queue.clone()));
        }
    }

    /// Starts a turn nobody is waiting on an answer for; a failure to start
    /// is shown in the session.
    pub(super) async fn start_queued(&mut self, at: usize, interrupted: bool) {
        if self.writable().is_err() || self.hold_offline_peer(at).await {
            return;
        }
        let mut entry = self.meta.queue[at].clone();
        if entry
            .route
            .as_ref()
            .is_some_and(|route| route.wake_at.is_some())
        {
            let check = self.verify_wake(&entry.id).await;
            if self.writable().is_err() {
                return;
            }
            if !self.hub_online() {
                if self.meta.timeline.ready_wake.is_none() {
                    self.notice(NoticeLevel::Warn, "Wait for the Hub to reconnect.".into());
                }
                return;
            }
            if let Err(problem) = check {
                let mut next = self.meta.clone();
                next.queue[at].delivery = Some(SendStatus::Review);
                self.update_queue(next).await;
                self.notice(NoticeLevel::Warn, problem);
                return;
            }
        }
        if interrupted {
            entry
                .route
                .get_or_insert(MessageRoute {
                    wake_at: None,
                    source: None,
                    mode: SendMode::Interrupt,
                })
                .mode = SendMode::Interrupt;
        }
        if let Err(problem) = self.start_turn(entry, false).await {
            if self.writable().is_err() {
                return;
            }
            self.meta.timeline.ready_wake = None;
            self.notice(NoticeLevel::Error, problem);
            self.save_meta();
            self.set_state(SessionState::Error);
        }
    }

    pub(super) async fn stash(
        &mut self,
        run: &str,
        key: String,
        edit: weft_proto::StashEdit,
    ) -> Result<(), String> {
        use weft_proto::StashEdit;
        let available = |session: &Self| -> Result<(), String> {
            session
                .shared
                .config
                .borrow()
                .available_at(&session.id, session.issued, true)?;
            session.meta.timeline.ready()?;
            if session.run_id() != run {
                return Err("Thread changed.".into());
            }
            Ok(())
        };
        available(self)?;
        if key.len() != 32 || !key.bytes().all(|b| b.is_ascii_hexdigit()) {
            return Err("Invalid stash identifier.".into());
        }
        let mut draft = Meta::default();
        let action = match edit {
            StashEdit::Save { text, attachments } => {
                check_message(&text, &attachments)?;
                if text.is_empty() {
                    return Err("Empty stash.".into());
                }
                draft.draft = text;
                draft.draft_files = attachments;
                Change::SaveStash(key)
            }
            StashEdit::Take { base } => {
                if self.meta.draft_origin != base
                    || !self.meta.draft.is_empty()
                    || !self.meta.draft_files.is_empty()
                {
                    return Err("The draft changed.".into());
                }
                (draft.draft, draft.draft_files) = self
                    .shared
                    .store
                    .stashed(self.id.clone(), key.clone())
                    .await
                    .map_err(|_| "Stash unavailable.")?;
                draft.draft_origin = weft_common::new_id();
                check_draft(&draft)?;
                available(self)?;
                Change::RemoveStash(key)
            }
            StashEdit::Delete => Change::RemoveStash(key),
        };
        self.written(self.shared.store.commit(&self.id, &draft, action))
            .await?;
        if !draft.draft_origin.is_empty() {
            self.meta.draft = draft.draft;
            self.meta.draft_files = draft.draft_files;
            self.meta.draft_origin = draft.draft_origin;
            self.broadcast_draft();
        }
        Ok(())
    }

    pub(super) async fn save_draft(
        &mut self,
        text: String,
        attachments: Vec<Attachment>,
        origin: String,
        base: String,
        author: Option<DraftAuthor>,
    ) -> Result<(), String> {
        if !origin.is_empty() && origin != self.meta.draft_origin && base == self.meta.draft_origin
        {
            // Only the draft changes. Avoid copying the pending prompts.
            let next = Meta {
                draft: text,
                draft_files: attachments,
                draft_origin: origin,
                ..Meta::default()
            };
            check_draft(&next)?;
            self.written(self.shared.store.commit(&self.id, &next, Change::Draft))
                .await?;
            self.meta.draft = next.draft;
            self.meta.draft_files = next.draft_files;
            self.meta.draft_origin = next.draft_origin;
            self.publish_draft(author);
        } else {
            self.broadcast_draft();
        }
        Ok(())
    }

    /// Both withdrawal and recall retire the prompt ID. Recall also moves
    /// the text and attachments into the observed draft in the same write.
    pub(super) async fn withdraw_queued(&mut self, id: &str, draft: Option<&str>) -> bool {
        let Some(at) = self
            .meta
            .queue
            .iter()
            .position(|entry| entry.id == id && !steer::locked(entry))
        else {
            return false;
        };
        // Structured answers go back to their own question, leaving the draft alone.
        let recall = draft.filter(|_| self.meta.queue[at].reply.is_none());
        if recall.is_some_and(|base| base != self.meta.draft_origin) {
            return false;
        }
        let mut next = self.meta.clone();
        let mut entry = next.queue.remove(at);
        if recall.is_none() {
            return self.update_queue(next).await;
        }
        if !next.draft.is_empty() {
            next.draft.push('\n');
        }
        for file in &mut entry.attachments {
            let marker = file.marker.as_deref().unwrap_or_default();
            let missing = marker.is_empty() || !entry.text.contains(marker);
            if missing || next.draft.contains(marker) {
                let unique = format!("[{}-{}]", file.name, weft_common::new_id());
                if missing {
                    entry.text.push_str(&unique);
                } else {
                    entry.text = entry.text.replacen(marker, &unique, 1);
                }
                file.marker = Some(unique);
            }
        }
        next.draft.push_str(&entry.text);
        next.draft_files.extend(entry.attachments);
        next.draft_origin = weft_common::new_id();
        let saved = self.update_queue(next).await;
        if saved {
            self.broadcast_draft();
        }
        saved
    }

    pub(super) async fn send_next(&mut self, id: &str, now: bool, turn: Option<&str>) {
        if now == self.in_turn() || turn != self.last_turn() {
            return self.input_error("Turn changed. Check the queue and try again.".into());
        }
        let Some(at) = self
            .meta
            .queue
            .iter()
            .position(|entry| entry.id == id && entry.delivery.is_none())
        else {
            return;
        };
        if now {
            self.start_queued(at, false).await;
        } else if at > 0 {
            let mut next = self.meta.clone();
            next.queue[..=at].rotate_right(1);
            self.update_queue(next).await;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_the_writing_subscription_can_reuse_a_draft_after_commit() {
        let reader = DraftAuthor::default();
        let text = "held".repeat(10000);
        let mut draft = Draft {
            author: Some(reader.clone()),
            text: text.clone(),
            attachments: vec![],
            origin: "revision".into(),
        };
        let delivered = |message| match message {
            DaemonToClient::Draft { text, .. } => text,
            _ => panic!("unexpected message"),
        };
        assert!(delivered(draft.for_reader("s", &reader)).is_none());
        assert_eq!(
            delivered(draft.for_reader("s", &DraftAuthor::default())).as_ref(),
            Some(&text)
        );
        draft.author = None;
        assert_eq!(delivered(draft.for_reader("s", &reader)), Some(text));
    }
}

//! A fork and a rewind use the same cut in the transcript. Keep the
//! native checkpoint, answers to earlier questions and visible rows in sync.
use super::*;

impl Session {
    /// Where the CLI's conversation stands, as something a turn can start
    /// from: `Some(None)` for the empty conversation, `None` when it
    /// cannot be told exactly (the CLI has said nothing to mark it by).
    pub(super) fn point(&self) -> Option<Option<Origin>> {
        match (&self.meta.cli_session, &self.meta.origin) {
            (_, Some(origin)) => origin.at.is_some().then(|| Some(origin.clone())),
            (Some(session), None) => self.meta.mark.clone().map(|at| {
                Some(Origin {
                    session: session.clone(),
                    at: Some(at),
                })
            }),
            (None, None) => Some(None),
        }
    }

    /// Return the prompt to the empty draft and resume at the native
    /// checkpoint immediately before it. Preserve delivery receipts.
    pub(super) async fn rewind(&mut self, item_id: &str) -> Result<(), String> {
        if self.in_turn() || self.meta.creation.is_some() {
            return Err("the session is in the middle of a turn".to_string());
        }
        if !self.open.is_empty() || !self.submitting.is_empty() {
            return Err("Wait for pending replies and background tasks before rewinding.".into());
        }
        if !self.meta.draft.is_empty() || !self.meta.draft_files.is_empty() {
            return Err("clear the draft before rewinding".to_string());
        }
        self.resolve_item(item_id, true).await?;
        let at = *self
            .items
            .index
            .get(item_id)
            .ok_or("there is no such message")?;
        // Restoring the prompt can change the context window used by launch.
        if matches!(self.items[at].body, ItemBody::User { .. }) {
            self.restore(at).await?;
        }
        let ItemBody::User {
            text,
            attachments,
            route,
            ..
        } = &self.items[at].body
        else {
            return Err("there is no such message".to_string());
        };
        let launch = self.launch()?;
        if launch.cli == Cli::Agy {
            return Err("Antigravity cannot go back in a conversation".to_string());
        }
        if route
            .as_ref()
            .is_some_and(|r| r.source.is_some() || r.wake_at.is_some())
        {
            return Err("Only your own message can return to the composer.".into());
        }
        if !self.items[at].body.starts_turn() {
            return Err("Guidance belongs to its original turn.".into());
        }
        let recall = "Recall the queued answer before removing its question.";
        let mut missing = Vec::new();
        for reply in self.meta.queue.iter().filter_map(|q| q.reply.as_ref()) {
            match self.items.index.get(&reply.question) {
                Some(&pos) if pos >= at => return Err(recall.into()),
                None if self.items.sparse() => missing.push(reply.question.clone()),
                _ => {}
            }
        }
        if !missing.is_empty() {
            let removed = self
                .shared
                .store
                .removes_question(self.id.clone(), at, missing)
                .await
                .map_err(|_| "Could not check queued answers.")?;
            self.writable()?;
            if removed {
                return Err(recall.into());
            }
        }
        if self.meta.timeline.historical(at as u64) {
            return Err("fork an earlier run to continue from it".into());
        }
        let Some(point) = self.items.points.get(&(at as u64)).cloned() else {
            return Err("the CLI has no checkpoint before this message".to_string());
        };
        if let Some(point) = &point {
            tokio::time::timeout(
                std::time::Duration::from_secs(20),
                agent::verify_point(&launch, point),
            )
            .await
            .map_err(|_| "The CLI did not confirm the checkpoint. Try again.")??;
            if self.launch()? != launch {
                return Err("The session settings changed. Try again.".into());
            }
        }
        let text = text.clone();
        let attachments = attachments.clone();
        self.flush();
        if !self.persist().await {
            return Err("Could not save this session.".into());
        }
        self.writable()?;
        let mut next = self.meta.clone();
        // The next prompt forks even our own checkpoint: a deferred fork
        // or a side question may still need a later turn in the source.
        next.cli_session = None;
        next.mark = None;
        next.checkpoint = None;
        next.origin = point;
        next.timeline.ready_wake = None;
        next.timeline.hidden_files = next.timeline.files_before(at as u64);
        if let Some(prefix) = &mut next.timeline.inherited {
            prefix.len = prefix.len.min(at as u64);
        }
        next.draft_files = attachments;
        next.draft = text;
        next.draft_origin = weft_common::new_id();
        check_draft(&next)?;
        let cut = self
            .shared
            .store
            .cut(self.id.clone(), at, true)
            .await
            .map_err(|_| "Could not restore earlier questions.")?;
        let mut retire = crate::reader::peer::Batch::default();
        for (id, refs) in cut.retire {
            retire.message(&self.shared.config.borrow(), &self.id, &id, &refs);
        }
        let mut reopened = cut.reopen;
        for question in &mut reopened {
            next.seq += 1;
            question.seq = next.seq;
        }
        self.writable()?;
        self.shared
            .store
            .commit(
                &self.id,
                &next,
                Change::Cut {
                    len: at as u64,
                    reopened: reopened.clone(),
                    retire: retire.scopes.clone(),
                },
            )
            .await
            .map_err(|error| {
                // A paged cut can have committed the draft and part of
                // the suffix. Never write the old in-memory timeline back.
                self.storage_failed = true;
                tracing::error!(%error, "cannot finish restoring the draft");
                "Check disk space and restart the daemon before reopening this thread."
            })?;
        self.meta = next;
        self.location = None;
        self.agent = None;
        retire.send(LinkAction::Retire);
        // Load the new tail only after the cut and its restored questions
        // share one durable revision. No active native task can span a cut.
        (self.items, self.committed) = self
            .shared
            .store
            .reload_resident(self.id.clone())
            .await
            .map_err(|error| {
                tracing::error!(%error, "cannot reload shortened session");
                self.storage_failed = true;
                "Reopen this thread to see the restored draft."
            })?;
        self.last_prompt = last_prompt(&self.items);
        self.questions.retain(|pos| *pos < at);
        self.unconfirmed.retain(|pos| *pos < at);
        self.blocking.retain(|pos| *pos < at);
        self.settle();
        self.send(DaemonToClient::Cut {
            session_id: self.id.clone(),
            len: at as u64,
        });
        for question in reopened {
            self.publish_question(question);
        }
        self.broadcast_draft();
        self.set_state(SessionState::Idle);
        Ok(())
    }

    /// Resolve the visible prefix and its native checkpoint together. The
    /// CLI copies the conversation only when the fork gets its first prompt.
    async fn fork_point(
        &mut self,
        through: Option<(u32, u64)>,
    ) -> Result<(usize, Option<Origin>), String> {
        if let Some((index, version)) = through {
            let next = self
                .shared
                .store
                .next_turn(self.id.clone(), index, version)
                .await
                .map_err(|_| "the reply changed")?;
            // A live CLI can advance while the child is being registered.
            // Its last complete segment is safe to read, never to resume.
            let visible = (index as usize + 1, None);
            if self.meta.timeline.historical(index as u64) {
                return Ok(visible);
            }
            if let Some((end, point)) = next {
                return Ok(match point.filter(|p| p.at.is_some()) {
                    Some(point) => (end, Some(point)),
                    None => visible,
                });
            }
            let origin = if self.in_turn() {
                None
            } else {
                self.point().flatten()
            };
            return Ok((visible.0, origin));
        }
        if self.in_turn() {
            return Err("choose a reply from a completed turn".into());
        }
        // Even the latest reply can be a partial answer closed after a CLI
        // exit. An unbounded copy could include later turns from the source.
        let origin = self
            .point()
            .ok_or("wait for the CLI to provide a fork checkpoint")?;
        Ok((self.items.len(), origin))
    }

    /// Store the fork with a line under the copied items and its own title.
    pub(super) async fn copy_to(
        &mut self,
        target: crate::store::Target,
        through: Option<(u32, u64)>,
        reply: oneshot::Sender<Result<(), String>>,
    ) {
        self.flush();
        if !self.persist().await {
            let _ = reply.send(Err("Could not save this session.".into()));
            return;
        }
        let (end, origin) = match self.fork_point(through).await {
            Ok(point) => point,
            Err(problem) => {
                let _ = reply.send(Err(problem));
                return;
            }
        };
        let (changes, mut meta) = match self.fork_prefix(end, origin.is_none()).await {
            Ok(prefix) => prefix,
            Err(problem) => {
                let _ = reply.send(Err(problem));
                return;
            }
        };
        meta.origin = origin;
        if self
            .shared
            .config
            .borrow()
            .sessions
            .contains_key(&target.id)
        {
            let _ = reply.send(Err("This thread already exists.".into()));
            return;
        }
        if let Err(problem) = self.writable() {
            let _ = reply.send(Err(problem));
            return;
        }
        self.shared
            .store
            .copy(&self.id, target, end as u64, changes, meta, reply);
    }

    pub(super) async fn fork_prefix(
        &mut self,
        end: usize,
        visible_only: bool,
    ) -> Result<(Vec<Item>, Meta), String> {
        let cut = self
            .shared
            .store
            .cut(self.id.clone(), end, false)
            .await
            .map_err(|_| "Could not read the fork checkpoint.")?;
        let mut seq = self.meta.seq;
        let mut changes = cut.reopen;
        for question in &mut changes {
            seq += 1;
            question.seq = seq;
        }
        if let Some(at) = self.last_prompt.filter(|&at| at < end && self.in_turn()) {
            let mut copy = self.items[at].clone();
            if let ItemBody::User { active, .. } = &mut copy.body {
                *active = false;
                seq += 1;
                copy.seq = seq;
                changes.push(copy);
            }
        }
        // A fork owns neither the source CLI nor its open requests. The
        // source can still answer them and stop its background work.
        for &at in self.open.iter().filter(|&&at| at < end) {
            let mut copy = self.items[at].clone();
            detach_copy(&mut copy);
            seq += 1;
            copy.seq = seq;
            changes.push(copy);
        }
        seq += 1;
        // A fork that is forked before its first turn already ends in it.
        let line = (!cut.marked).then(|| Item {
            source_bytes: None,
            id: format!("notice-{}", weft_common::new_id()),
            ord: end as u64,
            seq,
            at: now_ms(),
            parent: None,
            body: ItemBody::Notice {
                level: NoticeLevel::Info,
                text: "forked".to_string(),
            },
        });
        changes.extend(line);
        // Historical messages retain their visible text, never a live
        // capability to read the source or the threads it referenced.
        for item in &mut changes {
            if let ItemBody::User { references, .. } = &mut item.body {
                *references = None;
            }
        }
        let mut timeline = self.meta.timeline.prefix(end as u64);
        if visible_only && end > 0 && !timeline.historical(end as u64 - 1) {
            if timeline.parts.len() >= 4096 {
                return Err("Too many previous runs.".into());
            }
            let config = self.shared.config.borrow();
            let spec = config.available_at(&self.id, self.issued, true)?;
            let preset = config
                .presets
                .get(&spec.preset_id)
                .ok_or("unknown configuration")?;
            timeline.parts.push(runs::Part::visible(
                end,
                spec,
                preset,
                self.meta.default_model.clone(),
            ));
        }
        timeline.inherited = Some(weft_proto::ForkPrefix {
            source: self.id.clone(),
            through: self.meta.seq,
            len: end as u64,
        });
        let meta = Meta {
            timeline,
            title: self.meta.title.clone(),
            seq,
            usage: if !visible_only && end == self.items.len() {
                self.meta.usage
            } else {
                Default::default()
            },
            default_model: self.meta.default_model.clone(),
            ..Meta::default()
        };
        Ok((changes, meta))
    }
}

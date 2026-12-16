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

    /// Only a later prompt can take its answer out of an earlier turn.
    /// Apply these changes in the same transaction as a fork or rewind.
    fn reopened(&self, end: usize, seq: &mut u64) -> Vec<Item> {
        let mut changes = Vec::new();
        for item in &self.items[end..] {
            let ItemBody::User {
                reply_to: Some(id), ..
            } = &item.body
            else {
                continue;
            };
            let Some(&at) = self.index.get(id).filter(|&&at| at < end) else {
                continue;
            };
            let mut question = self.items[at].clone();
            if let ItemBody::Question {
                delivery: Delivery::FollowUp,
                answers,
                ..
            } = &mut question.body
            {
                *answers = None;
                *seq += 1;
                question.seq = *seq;
                changes.push(question);
            }
        }
        changes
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
        let at = *self.index.get(item_id).ok_or("there is no such message")?;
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
        let text = text.clone();
        let attachments = attachments.clone();
        if self
            .meta
            .queue
            .iter()
            .filter_map(|q| q.reply.as_ref())
            .any(|reply| {
                self.index
                    .get(&reply.question)
                    .is_some_and(|pos| *pos >= at)
            })
        {
            return Err("Recall the queued answer before removing its question.".into());
        }
        if self.meta.timeline.historical(at as u64) {
            return Err("fork an earlier run to continue from it".into());
        }
        let Some(point) = self.points.get(&(at as u64)).cloned() else {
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
        let reopened = self.reopened(at, &mut next.seq);
        self.shared
            .store
            .commit(
                &self.id,
                &next,
                Change::Cut {
                    len: at as u64,
                    reopened: reopened.clone(),
                },
            )
            .await?;
        self.meta = next;
        self.agent = None;
        let mut retire = crate::reader::peer::Batch::default();
        for item in &self.items[at..] {
            if let ItemBody::User {
                references: Some(refs),
                ..
            } = &item.body
            {
                retire.message(&self.shared.config.borrow(), &self.id, &item.id, refs);
            }
        }
        retire.send(LinkAction::Retire);
        self.withdrawn.extend(
            self.items[at..]
                .iter()
                .filter(|item| item.id.starts_with("peer-"))
                .map(|item| item.id.clone()),
        );
        self.items.truncate(at);
        self.committed = self.items.iter().map(|i| i.seq).max().unwrap_or(0);
        self.last_prompt = last_prompt(&self.items);
        self.parked.retain(|pos| *pos < at);
        self.questions.retain(|pos| *pos < at);
        self.unconfirmed.retain(|pos| *pos < at);
        self.open.retain(|pos| *pos < at);
        self.settle();
        self.blocking.retain(|pos| *pos < at);
        self.index.retain(|_, held| *held < at);
        self.points.retain(|ord, _| *ord < at as u64);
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
    fn fork_point(&self, through: Option<(u32, u64)>) -> Result<(usize, Option<Origin>), String> {
        if let Some((index, version)) = through {
            let index = index as usize;
            if !self.items.get(index).is_some_and(|i| {
                i.seq == version
                    && i.parent.is_none()
                    && matches!(i.body, ItemBody::Agent { done: true, .. })
            }) {
                return Err("the reply changed".into());
            }
            if let Some(next) = self
                .items
                .iter()
                .skip(index + 1)
                .find(|i| i.parent.is_none() && i.body.starts_turn())
            {
                if self.meta.timeline.historical(index as u64) {
                    // The target selects today's harness. Do not resume a native
                    // conversation belonging to another directory or CLI.
                    return Ok((next.ord as usize, None));
                }
                // Only the next prompt's saved checkpoint bounds the native
                // history. Never substitute the latest state for a lost point.
                let point = self
                    .points
                    .get(&next.ord)
                    .and_then(Option::as_ref)
                    .filter(|point| point.at.is_some())
                    .ok_or("no historical checkpoint for this turn")?;
                return Ok((next.ord as usize, Some(point.clone())));
            }
        }
        if self.in_turn() {
            return Err("choose a reply from a completed turn".into());
        }
        // Even the latest reply can be a partial answer closed after a CLI
        // exit. An unbounded copy could include later turns from the source.
        let origin = self
            .point()
            .ok_or("wait for the CLI to provide a fork checkpoint")?;
        if through.is_some() && origin.is_none() {
            return Err("the CLI has no fork checkpoint for this reply".into());
        }
        Ok((self.items.len(), origin))
    }

    /// Store the fork with a line under the copied items and its own title.
    pub(super) async fn copy_to(
        &mut self,
        target: String,
        through: Option<(u32, u64)>,
        reply: oneshot::Sender<Result<(), String>>,
    ) {
        let (end, origin) = match self.fork_point(through) {
            Ok(point) => point,
            Err(problem) => {
                let _ = reply.send(Err(problem));
                return;
            }
        };
        self.flush();
        if !self.persist().await {
            let _ = reply.send(Err("Could not save this session.".into()));
            return;
        }
        let (changes, mut meta) = self.fork_prefix(end);
        meta.origin = origin;
        if self.shared.config.borrow().sessions.contains_key(&target) {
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

    pub(super) fn fork_prefix(&self, end: usize) -> (Vec<Item>, Meta) {
        let mut seq = self.meta.seq;
        let mut changes = self.reopened(end, &mut seq);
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
        let marked = self.items[..end].last().is_none_or(
            |item| matches!(&item.body, ItemBody::Notice { text, .. } if text == "forked"),
        );
        let line = (!marked).then(|| Item {
            id: format!("notice-{seq}"),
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
        timeline.inherited = Some(weft_proto::ForkPrefix {
            source: self.id.clone(),
            through: self.meta.seq,
            len: end as u64,
        });
        let meta = Meta {
            timeline,
            title: self.meta.title.clone(),
            seq,
            usage: if end == self.items.len() {
                self.meta.usage
            } else {
                Default::default()
            },
            default_model: self.meta.default_model.clone(),
            ..Meta::default()
        };
        (changes, meta)
    }
}

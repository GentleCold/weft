//! A restore permits new work. It never starts a queue, re-arms a
//! schedule or revives a capability from before the archive.
use super::*;

impl Session {
    pub(super) fn writable(&self) -> Result<(), String> {
        self.shared
            .config
            .borrow()
            .available_at(&self.id, self.issued, false)?;
        Ok(())
    }

    // The last processed boundary stays with the node's task slot across
    // idle eviction. Only acknowledge it after the hold is durable.
    pub(super) async fn check_archives(&mut self) -> bool {
        self.issued = self.checked.load(Ordering::Relaxed);
        let config = self.shared.config.borrow().clone();
        // Registration and source removal can both arrive without advancing
        // the machine's archive cursor. Check the approval itself as well.
        let listed = config.sessions.contains_key(&self.id);
        let hold = self
            .meta
            .creation
            .as_ref()
            .is_some_and(|creation| crate::agenda::hold(&creation.registration, &config));
        if config.archive_serial == self.issued && !hold {
            return true;
        }
        let archived = config.archived_since(&self.id, self.issued);
        if archived {
            self.cancel_execution().await;
            self.notify_attention();
            self.report();
        }
        self.links.revoke(&config, self.issued);
        if archived
            && (self.meta.timeline.ready_wake.is_some()
                || self.meta.wakes.iter().any(|wake| !wake.run_id.is_empty())
                || !self.meta.timeline.wake_paths.is_empty())
        {
            crate::agenda::disarm(&mut self.meta);
            self.save_meta();
        }
        let mut reviewed = None;
        if let Some(creation) = &mut self.meta.creation {
            if archived || hold {
                if listed {
                    reviewed = Some(self.meta.queue.len());
                    self.meta.queue.push(creation.instruction(false));
                    self.meta.creation = None;
                } else {
                    // Keep checkout ownership until the Hub confirms or declines.
                    creation.registration.retire = true;
                    creation.reply = false;
                }
                self.save_meta();
            }
        }
        // Keep text, attachments and structured answers for explicit recall.
        // Nothing here writes the composer or consumes its revision.
        for entry in &mut self.meta.queue {
            if !archived && Self::references(&self.id, entry, &config, self.issued).is_ok() {
                continue;
            }
            if steer::locked(entry) {
                // The CLI may already have seen it. Neither a late refusal
                // nor an interrupt fallback can make it runnable again.
                self.steering.forget(&entry.id);
                entry.delivery = Some(SendStatus::Unconfirmed);
                self.meta_changed = true;
            } else if entry.delivery.is_none() {
                entry.delivery = Some(SendStatus::Review);
                self.meta_changed = true;
            }
            if entry.notify.take().is_some() {
                entry.revision = weft_common::new_id();
                self.meta_changed = true;
            }
        }
        // Save the cursor in the same write as any hold. On an idle
        // thread the next real metadata write will carry it for free.
        self.meta.timeline.archive_seen = config.archive_serial;
        if self.meta_changed {
            if !self.persist().await {
                return false;
            }
            self.queue_changed();
            let _ = self.shared.store.agenda.send(Some(self.id.clone()));
        }
        self.issued = config.archive_serial;
        self.checked.store(self.issued, Ordering::Relaxed);
        if let Some(at) = reviewed {
            self.report_delivery(&self.meta.queue[at], SendStatus::Review);
        }
        true
    }

    pub(super) fn read_only(&self, cmd: Cmd, problem: String) -> Option<Cmd> {
        match cmd {
            #[cfg(test)]
            Cmd::TestEvent(_) => {}
            Cmd::Open { .. }
            | Cmd::Edits { .. }
            | Cmd::RunDirectory(..)
            | Cmd::RunHistory(_)
            | Cmd::ForkPoint(_)
            | Cmd::InputExcerpt(_)
            | Cmd::SnapshotReady(_) => return Some(cmd),
            Cmd::FlushHistory(reply) => {
                let _ = reply.send(false);
            }
            // A retry can still acknowledge an earlier commit. A rejected
            // peer send must report failure to its author. Both paths check
            // availability again before accepting any new work.
            Cmd::Prompt { .. } | Cmd::Receive(_) => return Some(cmd),
            Cmd::Schedule { receipt, .. }
            | Cmd::ChangeFiles { receipt, .. }
            | Cmd::EditNote { receipt, .. }
            | Cmd::Respond { receipt, .. }
            | Cmd::Side { receipt, .. } => {
                let _ = receipt.send(Err(problem));
            }
            Cmd::Draft { reply, .. } | Cmd::Rewind { reply, .. } | Cmd::Copy { reply, .. } => {
                let _ = reply.send(Err(problem));
            }
            Cmd::PrepareArchive {
                request_id, ready, ..
            } => {
                let _ = ready.send((request_id, false));
            }
            Cmd::PrepareRun { reply, .. } => {
                let _ = reply.send(Err(problem));
            }
            Cmd::Authorization { reply, .. } => {
                let _ = reply.send(Reply::Failed { text: problem });
            }
            Cmd::RecallQueued { reply, .. } => {
                let _ = reply.send(false);
            }
            Cmd::Due { done, .. } => {
                let _ = done.send(false);
            }
            Cmd::Targets { reply, .. } => {
                let _ = reply.send(Vec::new());
            }
            Cmd::Propose(request) => {
                let _ = request.reply.send(Err(problem));
            }
            Cmd::Unqueue { .. }
            | Cmd::SendNext { .. }
            | Cmd::StopTask { .. }
            | Cmd::StopSide { .. }
            | Cmd::DismissSide { .. } => self.input_error(problem),
            // Dropping a CLI request revokes it and retires any staged checkout.
            Cmd::Prepared(_) | Cmd::Dispatch(_) | Cmd::Sent { .. } => {}
        }
        None
    }
}

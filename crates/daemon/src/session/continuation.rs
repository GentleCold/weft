//! Scheduled prompts and new thread registrations use the session writer.
//! The next deadline goes to disk in the same transaction as the accepted
//! message. Opening a thread, reconnecting or a stale clock tick cannot
//! resume an already accepted occurrence.
use super::*;
use crate::agenda::{self, Due};
use crate::worktree::Identity;
use weft_proto::{EventWatch, Schedule, Wake, WakeEvent};

impl Session {
    pub(super) fn watch_events(
        &self,
        on: Option<String>,
        all: Option<String>,
        any: Option<String>,
        repeat: bool,
    ) -> anyhow::Result<EventWatch> {
        use anyhow::{ensure, Context};
        let (event, ids, all) = match (on, all, any) {
            (Some(on), None, None) => {
                let (event, id) = on
                    .split_once(':')
                    .context("use --on complete:ID, failed:ID, stopped:ID or input:ID")?;
                let event = match event {
                    "complete" => WakeEvent::Complete,
                    "failed" => WakeEvent::Failed,
                    "stopped" => WakeEvent::Stopped,
                    "input" => WakeEvent::Input,
                    _ => anyhow::bail!("unknown thread event"),
                };
                ensure!(!id.contains(','), "use --all or --any for multiple threads");
                (event, id.to_owned(), false)
            }
            (None, Some(ids), None) => (WakeEvent::Complete, ids, true),
            (None, None, Some(ids)) => (WakeEvent::Complete, ids, false),
            _ => anyhow::bail!("choose one schedule or event"),
        };
        let node = self.shared.node.upgrade().context("daemon stopping")?;
        let partners = crate::reader::peer::partners(&self.shared.config.borrow(), &self.id);
        let marks = node.clock.signals.borrow();
        let mut sources = BTreeMap::new();
        for id in ids.split(',').map(str::trim) {
            ensure!(
                id != self.id && partners.contains_key(id),
                "choose a linked, active thread"
            );
            ensure!(sources.len() < 16, "at most 16 linked threads");
            let mark = marks.get(id).context("waiting for linked thread status")?;
            ensure!(
                mark.run == partners[id].run && mark.archive == partners[id].archive,
                "thread changed"
            );
            ensure!(
                sources.insert(id.to_owned(), mark.clone()).is_none(),
                "duplicate thread"
            );
        }
        Ok(EventWatch {
            event,
            scopes: sources
                .keys()
                .map(|id| (id.clone(), partners[id].scope.clone()))
                .collect(),
            sources,
            all,
            repeat,
        })
    }

    pub(super) async fn schedule(
        &mut self,
        run: &str,
        change: Schedule,
        watch: Option<EventWatch>,
    ) -> Result<(), String> {
        self.meta.timeline.ready()?;
        if self.meta.creation.is_some() {
            return Err("Thread registration is still pending.".into());
        }
        self.check_wake_run(run)?;
        let mut next = self.meta.clone();
        let locate = |revision: &str| {
            self.meta
                .wakes
                .iter()
                .position(|entry| entry.revision == revision)
                .ok_or("This wake changed. Refresh the list.")
        };
        let change = match change {
            Schedule::Save {
                key,
                resume,
                revision,
                when,
                text,
            } => {
                if key.len() != 32 || !key.bytes().all(|c| c.is_ascii_hexdigit()) {
                    return Err("Invalid schedule key.".into());
                }
                if let Some(existing) = next.wakes.iter().find(|wake| wake.id == key) {
                    if existing.run_id == run
                        && existing.text == text
                        && existing.when.repeat == when.repeat
                        && (when.repeat.is_some() || existing.when.at == when.at)
                    {
                        return Ok(());
                    }
                    return Err("This wake changed. Refresh the list.".into());
                }
                agenda::check_text(&text).map_err(|e| e.to_string())?;
                let replace = revision.as_deref().map(locate).transpose()?;
                if !self.in_turn() {
                    let unknown = self.unknown_turn().await?;
                    if resume.as_deref() != unknown {
                        return Err("Check the last prompt before scheduling this thread.".into());
                    }
                } else if resume.is_some() {
                    return Err("The thread is running. Check its current turn.".into());
                }
                let config = self.shared.config.borrow().clone();
                let spec = config.available_session(&self.id, true)?;
                let path = self
                    .check_while_running(crate::worktree::wake_directory(&config.data_dir, spec))
                    .await?;
                self.check_wake_run(run)?;
                let when = if watch.is_some() {
                    when
                } else {
                    agenda::deadline(when.at, when.repeat).map_err(|e| e.to_string())?
                };
                next.timeline.wake_paths.insert(key.clone(), path);
                let wake = Wake {
                    watch,
                    // Edits start a new series. An older queued occurrence
                    // must never swallow the replacement instruction.
                    id: key.clone(),
                    resume,
                    problem: None,
                    revision: weft_common::new_id(),
                    run_id: run.to_owned(),
                    when,
                    text,
                };
                if let Some(at) = replace {
                    next.timeline.wake_paths.remove(&next.wakes[at].id);
                    next.wakes[at] = wake;
                } else if next.wakes.len() < agenda::MAX_WAKES {
                    next.wakes.push(wake);
                } else {
                    return Err("Cancel another wake before adding one.".into());
                }
                Change::Schedule(key)
            }
            Schedule::Run {
                revision,
                turn,
                busy,
            } => {
                if busy != self.in_turn()
                    || turn.as_deref() != self.last_turn()
                    || self.stop_at.is_some()
                {
                    return Err(
                        "The turn changed. Review the thread before running this wake.".into(),
                    );
                }
                return self.fire(locate(&revision)?, true).await;
            }
            Schedule::Cancel { revision } => {
                let wake = next.wakes.remove(locate(&revision)?);
                next.timeline.wake_paths.remove(&wake.id);
                Change::Meta
            }
        };
        next.wakes.sort_by_key(|w| w.when.at);
        self.written(self.shared.store.commit(&self.id, &next, change))
            .await?;
        self.meta = next;
        let _ = self.shared.store.agenda.send(Some(self.id.clone()));
        Ok(())
    }

    fn check_wake_run(&self, run: &str) -> Result<(), String> {
        self.writable()?;
        if self
            .shared
            .config
            .borrow()
            .available_session(&self.id, true)?
            .run_id
            != run
        {
            return Err("The thread changed. Review its current workspace first.".into());
        }
        Ok(())
    }

    pub(super) async fn verify_directory(
        spec: &SessionSpec,
        path: &Identity,
    ) -> Result<(), String> {
        crate::worktree::verify(&spec.root, &spec.cwd, spec.worktree.as_deref(), path).await
    }

    pub(super) async fn verify_wake(&mut self, id: &str) -> Result<Identity, String> {
        let config = self.shared.config.borrow().clone();
        let spec = config.available_session(&self.id, true)?;
        let path = self
            .meta
            .timeline
            .wake_paths
            .get(id)
            .cloned()
            .ok_or("Review the wake in the current workspace before running it.")?;
        let current = self
            .check_while_running(crate::worktree::wake_directory(&config.data_dir, spec))
            .await?;
        if current != path {
            return Err("The wake directory changed. Review its location first.".into());
        }
        self.check_wake_run(&spec.run_id)?;
        Ok(path)
    }

    pub(super) fn hub_online(&self) -> bool {
        self.shared
            .node
            .upgrade()
            .is_some_and(|node| *node.clock.online.borrow())
    }

    pub(super) async fn due(&mut self, action: Due) -> bool {
        if !self.hub_online()
            || self.meta.timeline.ready().is_err()
            || self
                .shared
                .config
                .borrow()
                .available_session(&self.id, true)
                .is_err()
        {
            return false;
        }
        match action {
            Due::First => self.finish_registration().await.is_ok(),
            Due::Resume(id) => {
                if self.meta.timeline.ready_wake.as_ref() != Some(&id) {
                    return true;
                }
                if self.state != SessionState::Idle || !self.blocking.is_empty() {
                    return false;
                }
                if self.meta.queue.first().is_some_and(|entry| {
                    entry.id == id
                        && entry.delivery.is_none()
                        && entry.route.as_ref().is_some_and(|r| r.wake_at.is_some())
                }) {
                    self.start_queued(0, false).await;
                } else {
                    self.meta.timeline.ready_wake = None;
                    self.save_meta();
                }
                self.persist().await && self.meta.timeline.ready_wake.is_none()
            }
            Due::Wake(revision) => {
                let Some(at) = self.meta.wakes.iter().position(|w| w.revision == revision) else {
                    return true;
                };
                let wake = &self.meta.wakes[at];
                if wake.problem.is_some() || wake.run_id != self.run_id() || wake.when.at > now_ms()
                {
                    return false;
                }
                if let Err(error) = self.fire(at, false).await {
                    if self.writable().is_err()
                        || !self.hub_online()
                        || self.stop_at.is_some()
                        || self.meta.wakes[at].when.at > now_ms()
                    {
                        return false;
                    }
                    let mut next = self.meta.clone();
                    let Some(failed) = next.wakes.iter_mut().find(|w| w.revision == revision)
                    else {
                        return false;
                    };
                    failed.problem = Some(error.clone());
                    failed.revision = weft_common::new_id();
                    if self
                        .written(self.shared.store.commit(&self.id, &next, Change::Meta))
                        .await
                        .is_err()
                    {
                        return false;
                    }
                    self.meta = next;
                    self.notice(NoticeLevel::Warn, error);
                    let _ = self.shared.store.agenda.send(Some(self.id.clone()));
                }
                true
            }
        }
    }

    async fn finish_registration(&mut self) -> Result<(), String> {
        let Some(creation) = &self.meta.creation else {
            return Ok(());
        };
        if creation.enrollment != *self.shared.store.enrollment {
            return Err("This thread was registered on another device.".into());
        }
        let request = &creation.registration;
        let verified = crate::worktree::verify(
            &creation.root,
            &request.cwd,
            request.worktree.as_deref(),
            &creation.directory,
        )
        .await;
        let node = self.shared.node.upgrade().ok_or("daemon stopping")?;
        if !*node.clock.online.borrow() {
            return Err("Wait for the Hub to reconnect.".into());
        }
        let expected = self
            .shared
            .config
            .borrow()
            .available_session(&self.id, true)
            .is_ok_and(|spec| {
                spec.run_id == request.id
                    && spec.project_id == request.project_id
                    && spec.cwd == request.cwd
                    && spec.worktree == request.worktree
                    && spec.root == creation.root
                    && spec.preset_id == request.selection.preset_id
                    && spec.provider_id == request.selection.provider_id
                    && spec.model == request.selection.model
                    && spec.effort == request.selection.effort
            });
        if self.in_turn() || !self.meta.queue.is_empty() || !self.blocking.is_empty() {
            return Err("thread changed".into());
        }
        self.writable()?;
        let remote = request.remote.as_ref().and_then(|_| {
            self.shared
                .config
                .borrow()
                .reader
                .as_ref()?
                .network
                .access
                .remote
                .creation(&request.id, &request.source)
        });
        let source = if request.remote.is_some() {
            remote
                .as_ref()
                .is_some_and(|route| route.matches_creation(creation, &self.meta.title))
        } else {
            self.shared
                .config
                .borrow()
                .available_session(&request.source, true)
                .is_ok_and(|s| {
                    s.run_id == request.run_id && s.archive_revision == request.archive_seen
                })
        };
        let mut next = self.meta.clone();
        next.creation = None;
        next.timeline.first_delivery = Some(runs::FirstDelivery::Manual);
        let sender = request.source.clone();
        let receipt = crate::agenda::receipt_id(&self.id);
        if let Some(entry) = creation.held_instruction() {
            next.queue.push(entry);
            self.commit_queue(next).await?;
            self.return_receipt(&sender, &receipt, SendStatus::Review);
            return Err("Inspect the pending instruction before sending.".into());
        }
        let result = if !expected || !source || request.retire {
            Err("The registered thread configuration changed.".to_string())
        } else {
            verified
        };
        if result.is_ok() {
            next.timeline.creator = Some(sender.clone());
            next.timeline.first_delivery =
                Some(runs::FirstDelivery::Check(creation.directory.clone()));
        }
        self.commit_queue(next).await?;
        if let Err(error) = result {
            self.return_receipt(&sender, &receipt, SendStatus::Failed);
            self.notice(NoticeLevel::Error, error.clone());
            return Err(error);
        }
        if let Some(route) = remote {
            route.registered();
        } else {
            self.return_receipt(&sender, &receipt, SendStatus::Started);
        }
        Ok(())
    }

    async fn fire(&mut self, at: usize, manual: bool) -> Result<(), String> {
        let before = self.meta.wakes.clone();
        let wake = &before[at];
        // A manual extra is independent of the regular occurrence, even
        // when both must wait behind the same long-running prompt.
        if manual && wake.watch.is_some() {
            return Err("An event wake runs only on its event.".into());
        }
        let extra = manual && wake.when.repeat.is_some();
        let prefix = if wake.watch.is_some() {
            "wake-event"
        } else if extra {
            "wake-extra"
        } else {
            "wake"
        };
        let key = format!("{prefix}-{}-", wake.id);
        if wake.problem.is_some() || wake.run_id != self.run_id() {
            return Err("Review this wake in the current workspace before running it.".into());
        }
        let path = self.verify_wake(&wake.id).await?;
        if !self.hub_online() {
            return Err("Wait for the Hub to reconnect.".into());
        }
        let now = now_ms();
        if !manual && now < wake.when.at {
            return Ok(());
        }
        let waiting = self.meta.queue.iter().any(|entry| {
            entry.id.starts_with(&key) && entry.route.as_ref().is_some_and(|r| r.wake_at.is_some())
        });
        if manual && waiting {
            return Err("A previous occurrence is still in the queue.".into());
        }
        // Advance a recurrence from now, never backfill every missed minute.
        // Running an upcoming instance early preserves its calendar.
        if let Some(watch) = &wake.watch {
            let node = self.shared.node.upgrade().ok_or("daemon stopping")?;
            let marks = node.clock.signals.borrow();
            if !agenda::triggered(watch, &marks, &self.shared.config.borrow(), &self.id) {
                // No mutation. Let the clock retry when the route is live again.
                return Ok(());
            }
            if watch.repeat {
                let mut advanced = watch.clone();
                for (id, seen) in &mut advanced.sources {
                    seen.clone_from(&marks[id]);
                }
                self.meta.wakes[at].watch = Some(advanced);
                self.meta.wakes[at].revision = weft_common::new_id();
            } else {
                self.meta.wakes.remove(at);
                self.meta.timeline.wake_paths.remove(&wake.id);
            }
        } else if let Some(repeat) = &wake.when.repeat {
            let planned = if extra {
                wake.when.at
            } else {
                agenda::next(repeat, now.max(wake.when.at)).map_err(|e| e.to_string())?
            };
            self.meta.wakes[at].when.at = planned;
            self.meta.wakes[at].revision = weft_common::new_id();
            self.meta.wakes.sort_by_key(|w| w.when.at);
        } else {
            self.meta.wakes.remove(at);
            self.meta.timeline.wake_paths.remove(&wake.id);
        }
        let result = if waiting {
            self.written(self.shared.store.commit(&self.id, &self.meta, Change::Meta))
                .await
        } else {
            let entry = Queued {
                revision: weft_common::new_id(),
                id: format!("{key}{}", wake.revision),
                text: wake.text.clone(),
                attachments: vec![],
                route: Some(MessageRoute {
                    source: None,
                    mode: SendMode::Queue,
                    wake_at: Some(if manual || wake.watch.is_some() {
                        now
                    } else {
                        wake.when.at
                    }),
                }),
                notify: None,
                delivery: None,
                effort: None,
                reply: None,
            };
            self.accept_scheduled(entry, manual, &path, wake.resume.as_deref())
                .await
        };
        if result.is_err() {
            if wake.when.repeat.is_none() {
                self.meta.timeline.wake_paths.insert(wake.id.clone(), path);
            }
            self.meta.wakes = before;
        } else {
            let _ = self.shared.store.agenda.send(Some(self.id.clone()));
        }
        result
    }

    async fn accept_scheduled(
        &mut self,
        entry: Queued,
        manual: bool,
        path: &Identity,
        resume: Option<&str>,
    ) -> Result<(), String> {
        if self.delivered(&entry.id).await?.is_some() {
            return Err("This occurrence has already been delivered.".into());
        }
        let idle = !self.in_turn() && self.blocking.is_empty() && self.meta.queue.is_empty();
        let approved = if idle && !manual && self.state == SessionState::Idle && resume.is_some() {
            self.unknown_turn().await? == resume
        } else {
            false
        };
        if idle && (manual || approved || self.can_resume().await?) {
            self.start_turn(entry, false).await
        } else {
            let mut next = self.meta.clone();
            next.timeline
                .wake_paths
                .insert(entry.id.clone(), path.clone());
            next.queue.push(entry.clone());
            self.commit_queue(next).await?;
            self.report_delivery(&entry, SendStatus::Queued);
            Ok(())
        }
    }

    /// A missing outcome does not grant permission to continue. An
    /// explicit confirmation only applies to that one historical prompt.
    async fn unknown_turn(&mut self) -> Result<Option<&str>, String> {
        let Some(at) = self.last_prompt else {
            return Ok(None);
        };
        self.restore(at).await?;
        if let ItemBody::User {
            active: false,
            stats,
            ..
        } = &self.items[at].body
        {
            if stats.as_ref().and_then(|s| s.completed).is_none() {
                return Ok(self.last_turn());
            }
        }
        Ok(None)
    }

    pub(super) async fn can_resume(&mut self) -> Result<bool, String> {
        if self.state != SessionState::Idle
            || !self.meta.queue.is_empty()
            || !self.blocking.is_empty()
        {
            return Ok(false);
        }
        if let Some(at) = self.last_prompt {
            self.restore(at).await?;
        }
        Ok(self.last_prompt.is_none_or(|at| {
            matches!(
                self.items[at].body,
                ItemBody::User {
                    stats: Some(TurnStats {
                        completed: Some(true),
                        ..
                    }),
                    ..
                }
            )
        }))
    }
}

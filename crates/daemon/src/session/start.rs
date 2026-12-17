//! Start a native turn only after its prompt, checkpoint and any
//! corresponding dequeue or question answer have been committed.
use super::*;

impl Session {
    /// Persist a question's answer, its prompt and the dequeue in one transaction.
    pub(super) async fn start_turn(&mut self, entry: Queued, consume: bool) -> Result<(), String> {
        let run = self.run_id();
        // A background stream can outlive its turn. Start commits directly
        // and must not advance the history cursor past an earlier append.
        if !self.flush_published().await {
            return Err("Could not save this session.".into());
        }
        self.writable()?;
        // On a cold open only the prompt outline may be in memory.
        if let Some(at) = self.last_prompt.filter(|&at| {
            self.context_limit().is_some()
                && matches!(self.items[at].body, ItemBody::User { stats: None, .. })
        }) {
            self.restore(at).await?;
        }
        let references =
            Self::references(&self.id, &entry, &self.shared.config.borrow(), self.issued)?;
        let source = dispatch::source(&entry).map(str::to_owned);
        let first = self
            .meta
            .creation
            .as_ref()
            .map(|c| (c.registration.fork, c.reply));
        if first.is_some() && entry.id != crate::agenda::receipt_id(&self.id) {
            return Err("The first instruction is still being registered.".into());
        }
        let wake = entry.route.as_ref().and_then(|r| r.wake_at).is_some();
        let Queued {
            revision: _,
            notify,
            route,
            delivery: _,
            effort,
            text,
            attachments,
            id,
            reply,
        } = entry;
        let activity = weft_common::release::ACTIVITY
            .try_read()
            .map_err(|_| "an update is in progress; retry shortly")?;
        // Hub updates travel independently of prompts. Only the level
        // comes from the prompt. All other launch settings stay local.
        let mut launch = self.launch()?;
        if let Some(level) = effort {
            if !launch.cli.efforts().contains(&level) {
                return Err("Choose an effort supported by this agent.".into());
            }
            launch.effort = effort;
        }
        let notify =
            notify.filter(|_| !wake && (source.is_none() || first.is_some_and(|(_, reply)| reply)));
        let authorize = notify.as_ref().is_some_and(|targets| !targets.is_empty());
        let mut input = text.clone();
        let menu = self
            .agent
            .as_ref()
            .filter(|a| a.launch.cli == launch.cli)
            .and_then(|a| a.commands.as_ref());
        let fresh = !wake
            && source.is_none()
            && launch.command(&mut input, !attachments.is_empty(), menu)?;
        if !self.match_agent((!authorize && !fresh).then_some(&launch)) {
            return Err(
                "Finish or stop the background work before starting a new agent process.".into(),
            );
        }
        let start = if self.agent.is_none() {
            let history = match (&self.meta.cli_session, &self.meta.origin) {
                (_, Some(origin)) => History::Copy(origin.clone()),
                (Some(id), None) => History::Resume(id.clone()),
                (None, None) => History::Empty,
            };
            let locations = if matches!(history, History::Empty) {
                Default::default()
            } else {
                self.shared
                    .store
                    .moved_files(&self.id, launch.data_dir.clone())
                    .await
                    .map_err(|error| format!("Cannot locate restored files: {error}"))?
            };
            Some((launch, history, locations))
        } else {
            None
        };
        let mut next = self.after_prompt(&id, consume);
        next.creation = None;
        if next.title.is_empty() && source.is_none() {
            // A message that is its attachments is named after the first.
            let said = match (text.trim(), attachments.first()) {
                ("", Some(first)) => &first.name,
                _ => &text,
            };
            next.title = title_from(said);
        }
        let point = self.point();
        // A cursor must not be reused by a later prompt. The database
        // fingerprint, however, stays valid until the native bytes change.
        next.mark = None;
        let mut answered = None;
        if let Some(reply) = reply {
            let closed = "The original question is no longer open. Recall the message to edit it.";
            let at = *self.items.index.get(&reply.question).ok_or(closed)?;
            let mut question = self.items[at].clone();
            match &mut question.body {
                ItemBody::Question {
                    delivery: Delivery::FollowUp,
                    questions,
                    answers: slot @ None,
                    ..
                } if question.parent.is_none()
                    && questions.len() == reply.answers.len()
                    && !questions.iter().any(|q| q.secret) =>
                {
                    *slot = Some(reply.answers)
                }
                _ => return Err(closed.into()),
            }
            next.seq += 1;
            question.seq = next.seq;
            answered = Some(Box::new(question));
        }
        next.seq += 1;
        let interrupted = route
            .as_ref()
            .is_some_and(|r| r.mode == SendMode::Interrupt);
        let route = route.map(|mut r| {
            if !interrupted {
                r.mode = SendMode::Queue;
            }
            r
        });
        // Looking up moved files and committing the prompt can each span a
        // Hub update. Check both ends before committing and before launch.
        let allowed = |session: &Self, prompt: &str| {
            let config = session.shared.config.borrow();
            let current = |id: &str| config.available_at(id, session.issued, true);
            current(&session.id).is_ok_and(|s| s.run_id == run)
                && source.as_deref().is_none_or(|id| {
                    dispatch::sender_available(&config, &session.id, id, prompt, session.issued)
                })
                && references.iter().flatten().all(|link| {
                    crate::reader::visible(&config, &session.id, prompt, link, session.issued, None)
                })
                && notify.iter().flat_map(|map| map.iter()).all(|(id, run)| {
                    crate::reader::visible(
                        &config,
                        &session.id,
                        prompt,
                        &format!("{id}!"),
                        session.issued,
                        Some(run),
                    )
                })
                && (!(wake || first.is_some() || source.is_some()) || session.hub_online())
        };
        self.writable()?;
        if !allowed(self, &id) {
            return Err(
                "The thread or a reference changed. Review the message and try again.".into(),
            );
        }
        let item = Item {
            source_bytes: None,
            id,
            seq: next.seq,
            ord: self.items.len() as u64,
            at: now_ms(),
            parent: None,
            body: ItemBody::User {
                route,
                text,
                attachments: attachments.clone(),
                references: references.clone(),
                reply_to: answered.as_ref().map(|item| item.id.clone()),
                active: true,
                stats: None,
            },
        };
        next.queue.retain(|entry| entry.id != item.id);
        next.timeline.wake_paths.remove(&item.id);
        next.timeline.ready_wake = None;
        let dequeued = next.queue.len() != self.meta.queue.len();
        self.shared
            .store
            .commit(
                &self.id,
                &next,
                Change::Start {
                    item: Box::new(item.clone()),
                    point: point.clone(),
                    answered: answered.clone(),
                },
            )
            .await?;
        let accepted = allowed(self, &item.id);
        if !accepted && consume {
            next.draft = self.meta.draft.clone();
            next.draft_files = self.meta.draft_files.clone();
            next.draft_origin = self.meta.draft_origin.clone();
        }
        // Start the CLI only after all attachments and the new prompt
        // were accepted in the same database transaction.
        let mut links = dispatch::Links::default();
        let reuse = start.is_none();
        if let Some((launch, history, mut locations)) = start.filter(|_| accepted) {
            let mut process = launch.clone();
            let request_token = weft_common::new_id();
            process
                .env
                .insert("WEFT_REQUEST_TOKEN".into(), request_token.clone());
            if authorize {
                links.attach(&mut process);
            }
            let (tx, task, events) = agent::spawn(process, history, &mut locations);
            self.agent = Some(Agent {
                request_token,
                request_label: None,
                locations,
                commands: None,
                model: None,
                controls: HashMap::new(),
                tx,
                task,
                events,
                launch,
            });
        }
        self.meta = next;
        if consume {
            self.broadcast_draft();
        }
        if let Some(question) = answered {
            self.publish_question(*question);
        }
        if let Some(point) = point {
            self.items.points.insert(item.ord, point);
        }
        self.links = links;
        if let Some(sender) = &source {
            let status = if !accepted {
                SendStatus::Failed
            } else if interrupted {
                SendStatus::Interrupted
            } else {
                SendStatus::Started
            };
            self.return_receipt(sender, &item.id, status);
        }
        self.committed = item.seq;
        self.last_prompt = Some(self.items.len());
        self.items.push(item.clone());
        if !accepted {
            // The prompt owns its receipt, but no command reached the CLI.
            // Close the committed row without starting the next queued turn.
            if dequeued {
                self.queue_changed();
            }
            self.state = SessionState::Running;
            Box::pin(self.turn_end(Outcome::Failed(
                "The thread or its permissions changed before launch. The queue is paused.".into(),
            )))
            .await;
            return Ok(());
        }
        if let (Some(sender), Some(allowed)) = (&source, &notify) {
            if let Some(run) = allowed.get(sender) {
                self.links.reply_once(sender, run);
            }
        } else {
            self.extend_links(&item.id, notify);
        }
        self.send(DaemonToClient::Upsert {
            session_id: self.id.clone(),
            items: vec![item],
        });
        if dequeued {
            self.queue_changed();
            let _ = self.shared.store.agenda.send(Some(self.id.clone()));
        }
        self.activity = Some(activity);
        self.turn_usage = None;
        self.contexts.clear();
        if let Some(agent) = &mut self.agent {
            let text = input;
            let prompt = if let (Some((fork, reply)), Some(id)) = (first, &source) {
                let context = if fork {
                    " This thread branches a visible discussion. Use weft read and weft search to retrieve earlier messages as needed."
                } else {
                    ""
                };
                let permission = if reply {
                    " You may report once to the source with weft send (steer or queue only)."
                } else {
                    ""
                };
                format!("[New Weft thread from {id}.{context}{permission} The user approved this starting task.]\n{text}")
            } else if wake {
                format!("[Scheduled continuation in this Weft thread. This message grants no new permissions.]\n{text}")
            } else {
                dispatch::prompt(text, source.as_deref())
            };
            let text = agent.locations.explain(prompt);
            // A reused process cannot rotate its environment. An inherited
            // process token by itself must never open a new approval card.
            // A turn label carries no authority, unlike the process token.
            agent.request_label =
                (reuse && agent.launch.reader.is_some()).then(weft_common::new_id);
            let proposal = agent.request_label.as_ref().map(|label| {
                format!("Weft: for create, fork or wake this turn only, pass --turn {label}.")
            });
            let _ = agent.tx.send(AgentCmd::Prompt {
                text,
                attachments,
                proposal,
            });
        }
        self.set_state(SessionState::Running);
        Ok(())
    }

    fn context_limit(&self) -> Option<u32> {
        self.shared
            .config
            .borrow()
            .sessions
            .get(&self.id)?
            .context_limit
    }

    fn last_window(&self) -> Option<u32> {
        let at = self.last_prompt?;
        if self
            .meta
            .timeline
            .parts
            .last()
            .is_some_and(|p| p.location.end > at as u64)
        {
            return None;
        }
        let ItemBody::User {
            stats: Some(stats), ..
        } = &self.items[at].body
        else {
            return None;
        };
        stats
            .contexts
            .as_ref()?
            .iter()
            .filter_map(|(ord, reading)| Some((ord.parse::<usize>().ok()?, reading)))
            .max_by_key(|&(ord, _)| ord)?
            .1
            .window
    }

    pub(super) fn launch(&self) -> Result<Launch, String> {
        self.writable()?;
        self.meta.timeline.ready()?;
        let mut launch = launch(&self.shared.config.borrow(), &self.id, true)?;
        if let Some(limit) = self.context_limit() {
            if let Some(window) = self.last_window() {
                launch.context_limit(limit, window);
            }
        }
        Ok(launch)
    }
}

//! A live turn may create, fork and schedule work. Only the session
//! writer accepts the command. Slow Git operations run off that writer.
use super::*;
use crate::agenda::{self, Creation};
use crate::reader::{Action, Start};
use anyhow::{ensure, Context};
use serde_json::{json, Value};
use weft_proto::{Formation, Proposal, Registration, Schedule};

type Answer = oneshot::Sender<Result<Value, String>>;
const CANCELLED: &str = "This proposal expired or the requesting turn ended.";
const PREPARE_TIMEOUT: Duration = Duration::from_secs(90);

pub struct Request {
    pub run: String,
    pub proof: String,
    pub label: Option<String>,
    pub action: Action,
    pub reply: Answer,
}

pub(super) struct Pending {
    run: String,
    plan: Proposal,
    directory: crate::worktree::Identity,
    text: String,
    expires: Instant,
    reply: Answer,
}

pub struct Prepared {
    requester: std::sync::Weak<Answer>,
    expires: Instant,
    turn: String,
    end: usize,
    creation: Creation,
    project: weft_proto::ProjectLocation,
    title: String,
    done: oneshot::Sender<Result<(), String>>,
}

fn delay(input: &str) -> anyhow::Result<u64> {
    let (amount, unit) = input
        .split_at_checked(input.len().saturating_sub(1))
        .context("invalid delay")?;
    let seconds = match unit {
        "s" => 1,
        "m" => 60,
        "h" => 3600,
        "d" => 86400,
        _ => anyhow::bail!("use a delay such as 30m, 2h or 1d"),
    };
    amount
        .parse::<u64>()?
        .checked_mul(seconds * 1000)
        .and_then(|d| now_ms().checked_add(d))
        .context("delay too long")
}

fn thread(
    config: &Config,
    spec: &SessionSpec,
    target: Option<String>,
    fork: bool,
    start: Start,
) -> anyhow::Result<(Proposal, String)> {
    let name = target.as_ref().unwrap_or(&spec.project_id);
    let mut candidates = config
        .projects
        .iter()
        .filter(|p| &p.id == name || &p.name == name);
    let project = candidates
        .next()
        .context("choose a registered project on this machine")?
        .clone();
    ensure!(
        candidates.next().is_none(),
        "ambiguous project name, use its id"
    );
    let Start {
        title,
        prompt,
        worktree: branch,
    } = start;
    ensure!(
        !title.trim().is_empty()
            && title.chars().count() <= 120
            && !title.chars().any(char::is_control),
        "choose a one-line title of at most 120 characters"
    );
    if let Some(name) = &branch {
        ensure!(
            !name.is_empty()
                && name.len() <= 180
                && !name.starts_with(['.', '-'])
                && !name.contains([':', '\\'])
                && !name.chars().any(char::is_whitespace)
                && !name.chars().any(char::is_control),
            "choose a valid branch name"
        );
    }
    let directory = if fork && branch.is_none() {
        spec.cwd.clone()
    } else {
        project.cwd.clone()
    };
    Ok((
        Proposal::Thread {
            fork,
            title,
            project,
            directory,
            branch,
        },
        prompt,
    ))
}

impl Session {
    fn authorize_proposal(
        &self,
        run: &str,
        proof: &str,
        label: Option<&str>,
    ) -> anyhow::Result<()> {
        let config = self.shared.config.borrow();
        let spec = config
            .available_session(&self.id, true)
            .map_err(anyhow::Error::msg)?;
        ensure!(
            self.in_turn()
                && self.stop_at.is_none()
                && self
                    .agent
                    .as_ref()
                    .is_some_and(|a| a.request_token == proof)
                && run == spec.run_id
                && self.meta.creation.is_none(),
            CANCELLED
        );
        ensure!(
            self.agent.as_ref().and_then(|a| a.request_label.as_deref()) == label,
            "Use the --turn label supplied for the current prompt. Never reuse an earlier label."
        );
        ensure!(
            self.remote_jobs.len() < 3 && self.proposals < 12,
            "too many proposals in this turn"
        );
        Ok(())
    }

    fn plan(&self, action: Action) -> anyhow::Result<(Proposal, String)> {
        let config = self.shared.config.borrow();
        let spec = config
            .available_session(&self.id, true)
            .map_err(anyhow::Error::msg)?;
        let plan = match action {
            Action::Create {
                project,
                start,
                machine: None,
                preset: None,
            } => thread(&config, spec, project, false, start)?,
            Action::Fork { start } => thread(&config, spec, None, true, start)?,
            _ => anyhow::bail!("invalid local proposal"),
        };
        agenda::check_text(&plan.1)?;
        Ok(plan)
    }

    pub(super) async fn propose(&mut self, request: Request) {
        let Request {
            action,
            run,
            proof,
            label,
            reply,
        } = request;
        if let Err(error) = self.authorize_proposal(&run, &proof, label.as_deref()) {
            let _ = reply.send(Err(error.to_string()));
            return;
        }
        if matches!(
            action,
            Action::Machines
                | Action::Projects { .. }
                | Action::Exec { .. }
                | Action::Create {
                    machine: Some(_),
                    ..
                }
        ) {
            self.propose_remote(action, reply);
            return;
        }
        if reply.is_closed() {
            return;
        }
        self.proposals += 1;
        if let Action::Wake {
            text,
            after,
            at,
            cron,
            zone,
            on,
            all,
            any,
            repeat,
        } = action
        {
            let result = async {
                let (when, watch) = match (after, at, cron, zone, on, all, any) {
                    (Some(s), None, None, None, None, None, None) if !repeat => {
                        (agenda::deadline(delay(&s)?, None)?, None)
                    }
                    (None, Some(s), None, None, None, None, None) if !repeat => (
                        agenda::deadline(
                            s.parse::<jiff::Timestamp>()?.as_millisecond().try_into()?,
                            None,
                        )?,
                        None,
                    ),
                    (None, None, Some(cron), zone, None, None, None) if !repeat => (
                        agenda::deadline(0, Some(agenda::recurrence(cron, zone)?))?,
                        None,
                    ),
                    (None, None, None, None, on, all, any) => (
                        weft_proto::Deadline {
                            at: 0,
                            repeat: None,
                        },
                        Some(self.watch_events(on, all, any, repeat)?),
                    ),
                    _ => anyhow::bail!("choose one time or event"),
                };
                let key = weft_common::new_id();
                self.schedule(
                    &run,
                    Schedule::Save {
                        key: key.clone(),
                        resume: None,
                        revision: None,
                        when,
                        text,
                    },
                    watch,
                )
                .await
                .map_err(anyhow::Error::msg)?;
                anyhow::Ok(json!({"status":"scheduled","thread":self.id,"id":key}))
            }
            .await;
            let _ = reply.send(result.map_err(|e| e.to_string()));
            return;
        }
        let (plan, text) = match self.plan(action) {
            Ok(plan) => plan,
            Err(e) => {
                let _ = reply.send(Err(e.to_string()));
                return;
            }
        };
        let Proposal::Thread {
            directory: path,
            fork,
            ..
        } = &plan
        else {
            unreachable!()
        };
        let directory = match self
            .check_while_running(crate::worktree::identity(path))
            .await
        {
            Ok(identity) if !reply.is_closed() => identity,
            Ok(_) => return,
            Err(error) => {
                let _ = reply.send(Err(error));
                return;
            }
        };
        let end = if *fork { self.items.len() } else { 0 };
        let pending = Pending {
            run,
            plan,
            directory,
            text,
            expires: Instant::now() + PREPARE_TIMEOUT,
            reply,
        };
        if let Err(error) = self.prepare_thread(end, pending).await {
            self.notice(NoticeLevel::Warn, error);
        }
    }

    async fn prepare_thread(&mut self, end: usize, pending: Pending) -> Result<(), String> {
        let Proposal::Thread {
            fork,
            title,
            project,
            directory,
            branch,
        } = pending.plan
        else {
            unreachable!()
        };
        let node = self.shared.node.upgrade().ok_or(CANCELLED)?;
        let turn = self.last_turn().ok_or(CANCELLED)?.to_owned();
        let config = node.config();
        let source = config.available_at(&self.id, self.issued, true)?;
        if source.run_id != pending.run || !config.projects.contains(&project) {
            let _ = pending.reply.send(Err(CANCELLED.into()));
            return Err(CANCELLED.into());
        }
        let activity = weft_common::release::ACTIVITY
            .try_read()
            .map_err(|_| "An update is in progress.")?;
        let preset_id = source.preset_id.clone();
        let target = weft_common::new_id();
        let receipt = agenda::receipt_id(&target);
        let registration = Registration {
            remote: None,
            id: target.clone(),
            retire: false,
            source: self.id.clone(),
            run_id: pending.run,
            archive_seen: source.archive_revision,
            project_id: project.id.clone(),
            fork,
            cwd: directory.clone(),
            worktree: branch
                .clone()
                .or_else(|| if fork { source.worktree.clone() } else { None }),
        };
        self.upsert(
            receipt.clone(),
            ItemBody::Dispatch {
                formation: Some(if fork {
                    Formation::Fork
                } else {
                    Formation::Create
                }),
                sender: self.id.clone(),
                thread: target.clone(),
                text: title.clone(),
                mode: SendMode::Queue,
                status: SendStatus::Sending,
            },
        );
        if !self.persist().await {
            return Err(CANCELLED.into());
        }
        self.writable()?;
        let issued = self.issued;
        let mut config = self.shared.config.clone();
        let source = self.id.clone();
        tokio::spawn(async move {
            let _activity = activity;
            let reply = Arc::new(pending.reply);
            let mut registration = registration;
            let mut checkout = None;
            let result = async {
                let approved = pending.directory;
                let location = if let Some(branch) = branch {
                    if crate::worktree::identity(&directory).await? != approved {
                        return Err(CANCELLED.into());
                    }
                    config.borrow().available_at(&source, issued, true)?;
                    let cwd = crate::worktree::prepare(&directory, &branch).await?;
                    registration.cwd = cwd.clone();
                    checkout = Some((cwd, branch));
                    let identity = crate::worktree::identity(&registration.cwd).await?;
                    if crate::worktree::identity(&directory).await? != approved {
                        return Err(CANCELLED.into());
                    }
                    identity
                } else {
                    approved
                };
                let creation = Creation {
                    issued,
                    enrollment: node.store().enrollment.to_string(),
                    directory: location,
                    root: project.cwd.clone(),
                    preset_id,
                    registration,
                    prompt: pending.text,
                };
                // Last check on the writer, after slow Git operations. A
                // stopped turn or a changed workspace cannot start work.
                config.borrow().available_at(&source, issued, true)?;
                let (done, saved) = oneshot::channel();
                node.tell(
                    &source,
                    issued,
                    Cmd::Prepared(Box::new(Prepared {
                        requester: Arc::downgrade(&reply),
                        expires: pending.expires,
                        turn,
                        end,
                        creation,
                        project,
                        title,
                        done,
                    })),
                );
                saved.await.map_err(|_| CANCELLED.to_owned())?
            }
            .await;
            // The writer only borrows the sender during its final check.
            let reply = Arc::into_inner(reply);
            if let Err(error) = result {
                if let Some(reply) = reply {
                    let _ = reply.send(Err(error));
                }
                node.wake(
                    &source,
                    Cmd::Sent {
                        thread: target,
                        id: receipt,
                        status: SendStatus::Failed,
                    },
                );
                if let Some((cwd, branch)) = checkout {
                    node.retire_checkout(&cwd, branch).await;
                }
                return;
            }
            let _ = node.store().agenda.send(Some(target.clone()));
            let Some(reply) = reply else { return };
            let registered = tokio::time::timeout(
                Duration::from_secs(12),
                config.wait_for(|c| c.sessions.contains_key(&target) || c.purged.contains(&target)),
            )
            .await;
            let status = match registered {
                Ok(Ok(state)) if state.purged.contains(&target) => {
                    let _ = reply.send(Err("The Hub declined this registration.".into()));
                    return;
                }
                Ok(Ok(_)) => "registered",
                _ => "pending",
            };
            let _ = reply.send(Ok(json!({"id":target, "status":status})));
        });
        Ok(())
    }

    pub(super) async fn prepared(&mut self, ready: Prepared) {
        let Prepared {
            requester,
            expires,
            turn,
            end,
            creation,
            project,
            title,
            done,
        } = ready;
        self.flush();
        if !self.persist().await {
            return;
        }
        let registration = &creation.registration;
        if !self.is_current_turn(&turn)
            || self.stop_at.is_some()
            || end > self.items.len()
            || self.meta.timeline.ready().is_err()
            || self.writable().is_err()
        {
            return;
        }
        let end = if registration.fork { end } else { 0 };
        let (changes, mut meta) = if registration.fork {
            let Ok(prefix) = self.fork_prefix(end).await else {
                return;
            };
            prefix
        } else {
            (vec![], Meta::default())
        };
        // The project, launch and archive revision must all come from
        // the configuration after the last asynchronous checkpoint read.
        let config = self.shared.config.borrow().clone();
        let Some(spec) = config
            .available_at(&self.id, creation.issued, true)
            .ok()
            .filter(|s| s.run_id == registration.run_id && s.preset_id == creation.preset_id)
        else {
            return;
        };
        let Some(preset) = config.presets.get(&spec.preset_id) else {
            return;
        };
        if !config.projects.contains(&project) || self.writable().is_err() {
            return;
        }
        if registration.fork {
            // The active native session is still being written. Branch
            // only the visible conversation, never its live CLI checkpoint.
            meta.timeline.parts.push(runs::Part {
                location: weft_proto::RunLocation {
                    end: end as u64,
                    cli: preset.cli,
                    model: spec
                        .model
                        .clone()
                        .or_else(|| self.meta.default_model.clone()),
                    root: spec.root.clone(),
                    cwd: spec.cwd.clone(),
                    worktree: spec.worktree.clone(),
                },
                env_id: preset.env_id.clone(),
                native: None,
                origin: None,
                mark: None,
                checkpoint: None,
                history: None,
            });
        }
        let target = crate::store::Target::proposed(registration.id.clone());
        meta.title = title;
        meta.creation = Some(Box::new(creation));
        if expires <= Instant::now() || requester.upgrade().is_none_or(|reply| reply.is_closed()) {
            return;
        }
        self.shared
            .store
            .copy(&self.id, target, end as u64, changes, meta, done);
    }
}

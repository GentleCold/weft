//! A live turn can create a local child. Forks and wakes still require
//! an exact decision. Git runs off the session writer.
use super::*;
use crate::agenda::{self, Creation};
use crate::reader::{Action, Start};
use anyhow::{ensure, Context};
use serde_json::{json, Value};
use weft_proto::{Formation, OptionStyle, PermissionOption, Proposal, Registration, Schedule};

type Answer = oneshot::Sender<Result<Value, String>>;
const CANCELLED: &str = "This proposal expired or the requesting turn ended.";
const APPROVAL: Duration = Duration::from_secs(15 * 60);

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

impl Pending {
    pub(super) fn live_directory(&self) -> Result<&crate::worktree::Identity, &'static str> {
        if self.expires <= Instant::now() || self.reply.is_closed() {
            return Err(CANCELLED);
        }
        Ok(&self.directory)
    }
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

fn option(id: &str, label: &str, style: OptionStyle) -> PermissionOption {
    PermissionOption {
        id: id.into(),
        label: label.into(),
        style,
        grant: None,
    }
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
            self.requests.len() + self.remote_jobs.len() < 3 && self.proposals < 12,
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
            Action::Wake {
                text,
                after,
                at,
                cron,
                zone,
            } => {
                ensure!(
                    self.meta.wakes.len() < agenda::MAX_WAKES,
                    "cancel another wake first"
                );
                let when = match (after, at, cron, zone) {
                    (Some(after), None, None, None) => agenda::deadline(delay(&after)?, None)?,
                    (None, Some(at), None, None) => agenda::deadline(
                        at.parse::<jiff::Timestamp>()?.as_millisecond().try_into()?,
                        None,
                    )?,
                    (None, None, Some(cron), zone) => {
                        agenda::deadline(0, Some(agenda::recurrence(cron, zone)?))?
                    }
                    _ => anyhow::bail!("choose exactly one of --after, --at and --cron"),
                };
                (Proposal::Wake { when }, text)
            }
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
        let (plan, text) = match self.plan(action) {
            Ok(plan) if !reply.is_closed() => plan,
            Ok(_) => return,
            Err(e) => {
                let _ = reply.send(Err(e.to_string()));
                return;
            }
        };
        // Bind the visible directory before asking. A path (including a
        // symlink to a project) can be replaced while the card is open.
        let path = match &plan {
            Proposal::Remote { .. } => unreachable!(),
            Proposal::Thread { directory, .. } => directory.clone(),
            Proposal::Wake { .. } => {
                let config = self.shared.config.borrow();
                let Ok(spec) = config.available_session(&self.id, true) else {
                    let _ = reply.send(Err(CANCELLED.into()));
                    return;
                };
                spec.cwd.clone()
            }
        };
        let directory = match self
            .check_while_running(crate::worktree::identity(&path))
            .await
        {
            Ok(identity) => identity,
            Err(error) => {
                let _ = reply.send(Err(error));
                return;
            }
        };
        let expires = match &plan {
            Proposal::Wake { when } => {
                APPROVAL.min(Duration::from_millis(when.at.saturating_sub(now_ms())))
            }
            _ => APPROVAL,
        };
        if expires.is_zero() || reply.is_closed() {
            let _ = reply.send(Err(CANCELLED.into()));
            return;
        }
        self.proposals += 1;
        if matches!(plan, Proposal::Thread { fork: false, .. }) {
            let pending = Pending {
                run,
                plan,
                directory,
                text,
                expires: Instant::now() + expires,
                reply,
            };
            if let Err(error) = self.prepare_thread(0, pending).await {
                self.notice(NoticeLevel::Warn, error);
            }
            return;
        }
        let id = format!("weft-action-{}", weft_common::new_id());
        let options = vec![
            option("allow", "Approve once", OptionStyle::Allow),
            option("deny", "Decline", OptionStyle::Deny),
        ];
        let title = match &plan {
            Proposal::Thread { title, .. } => title.clone(),
            Proposal::Remote { .. } => unreachable!(),
            Proposal::Wake { .. } => "Schedule a continuation".into(),
        };
        self.flush();
        self.upsert(
            id.clone(),
            ItemBody::Permission {
                proposal: Some(Box::new(plan.clone())),
                title,
                detail: text.clone(),
                options,
                chosen: None,
            },
        );
        self.requests.insert(
            id,
            Pending {
                run,
                plan,
                directory,
                text,
                expires: Instant::now() + expires,
                reply,
            },
        );
        if self.persist().await {
            self.set_state(SessionState::NeedsInput);
        }
    }

    pub(super) async fn expire_requests(&mut self) {
        let expired: Vec<_> = self
            .requests
            .iter()
            .filter(|(_, r)| r.live_directory().is_err())
            .map(|(id, _)| id.clone())
            .collect();
        for id in expired {
            self.cancel_request(&id);
        }
        self.after_decision().await;
    }

    fn cancel_request(&mut self, id: &str) {
        if let Some(pending) = self.requests.remove(id) {
            let _ = pending.reply.send(Err(CANCELLED.into()));
            if let Some(&at) = self.items.index.get(id) {
                self.close_item(at);
            }
        }
    }

    async fn after_decision(&mut self) {
        if self.persist().await && self.in_turn() && self.blocking.is_empty() {
            self.set_state(SessionState::Running);
        }
    }

    pub(super) async fn decide(&mut self, id: &str, choice: String) -> Result<(), String> {
        let request = self.requests.get(id).ok_or(CANCELLED)?;
        if !self.in_turn()
            || self.stop_at.is_some()
            || request.live_directory().is_err()
            || !self
                .shared
                .config
                .borrow()
                .available_session(&self.id, true)
                .is_ok_and(|s| s.run_id == request.run)
        {
            self.cancel_request(id);
            self.after_decision().await;
            return Err(CANCELLED.into());
        }
        let at = self.items.index[id];
        if !matches!(&self.items[at].body, ItemBody::Permission { proposal: Some(p), detail, chosen: None, .. } if **p == request.plan && detail == &request.text)
            || !matches!(choice.as_str(), "allow" | "deny")
        {
            return Err("Invalid proposal choice.".into());
        }
        let pending = self.requests.remove(id).unwrap();
        if choice == "allow" {
            if let Proposal::Wake { when } = &pending.plan {
                let change = Schedule::Save {
                    key: weft_common::new_id(),
                    resume: None,
                    revision: None,
                    when: when.clone(),
                    text: pending.text.clone(),
                };
                let result = self
                    .schedule(&pending.run, change, Some((id, &pending)))
                    .await;
                if let Err(error) = &result {
                    self.close_item(at);
                    self.notice(NoticeLevel::Warn, error.clone());
                }
                self.after_decision().await;
                let _ = pending.reply.send(
                    result
                        .clone()
                        .map(|_| json!({"status":"scheduled","thread":self.id})),
                );
                return result;
            }
        }
        self.record_input(id, Some(UserResponse::Permission(choice.clone())))
            .await?;
        self.after_decision().await;
        if choice == "deny" {
            let _ = pending
                .reply
                .send(Err("The user declined the proposal. Do not retry.".into()));
            return Ok(());
        }
        if self.stop_at.is_some() || self.writable().is_err() {
            let _ = pending.reply.send(Err(CANCELLED.into()));
            return Err(CANCELLED.into());
        }
        self.prepare_thread(at, pending).await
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

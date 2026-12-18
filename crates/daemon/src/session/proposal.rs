//! A live turn may create threads and schedule work. Only the session
//! writer accepts the command. Slow Git operations run off that writer.
use super::*;
use crate::agenda::{self, Creation};
use crate::reader::{Action, Options, Start};
use anyhow::{ensure, Context};
use serde_json::{json, Value};
use weft_proto::{Formation, ProjectLocation, Registration, Schedule, ThreadSelection};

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

struct Plan {
    project: ProjectLocation,
    start: Start,
    selection: ThreadSelection,
    reference: bool,
}

struct Pending {
    run: String,
    plan: Plan,
    directory: crate::worktree::Identity,
    expires: Instant,
    reply: Answer,
}

pub struct Prepared {
    requester: std::sync::Weak<Answer>,
    expires: Instant,
    turn: String,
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

pub(crate) fn selection(
    config: &Config,
    preset_id: String,
    inherit: Option<&SessionSpec>,
    provider: Option<&str>,
    model: Option<&str>,
    effort: Option<&str>,
) -> anyhow::Result<weft_proto::ThreadSelection> {
    let preset = config.presets.get(&preset_id).context("unknown harness")?;
    let provider_id = match provider {
        Some(name) => Some(config.profiles.resolve_provider(name)?),
        None => inherit.and_then(|s| s.provider_id.clone()),
    };
    let same = inherit.filter(|s| s.provider_id == provider_id && s.preset_id == preset_id);
    let model = match model {
        Some(name) => {
            ensure!(
                !name.trim().is_empty() && name.len() <= 512 && !name.chars().any(char::is_control),
                "invalid model"
            );
            Some(name.trim().to_string())
        }
        None => same.and_then(|s| s.model.clone()),
    };
    let effort = match effort {
        Some(level) => Some(
            *preset
                .cli
                .efforts()
                .iter()
                .find(|e| e.name() == level)
                .context("unsupported effort for this harness")?,
        ),
        None => same
            .map(|s| s.effort)
            .unwrap_or_else(|| preset.cli.effort(preset.last_effort)),
    };
    Ok(weft_proto::ThreadSelection {
        preset_id,
        provider_id,
        model,
        effort,
    })
}

fn thread(
    config: &Config,
    spec: &SessionSpec,
    target: Option<String>,
    options: Options,
    start: Start,
) -> anyhow::Result<Plan> {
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
    let Options {
        harness,
        account,
        provider,
        model,
        effort,
        reference,
    } = options;
    ensure!(
        !account || provider.is_none(),
        "choose an account or a provider"
    );
    let preset_id = match harness {
        Some(cli) => config
            .presets
            .values()
            .find(|p| p.cli.binary() == cli && p.env_id.is_none())
            .context("harness unavailable on this machine")?
            .id
            .clone(),
        None => spec.preset_id.clone(),
    };
    let inherit = (!account && preset_id == spec.preset_id).then_some(spec);
    let selected = selection(
        config,
        preset_id,
        inherit,
        provider.as_deref(),
        model.as_deref(),
        effort.as_deref(),
    )?;
    let title = &start.title;
    ensure!(
        !title.trim().is_empty()
            && title.chars().count() <= 120
            && !title.chars().any(char::is_control),
        "choose a one-line title of at most 120 characters"
    );
    if let Some(name) = &start.worktree {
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
    agenda::check_text(&start.prompt)?;
    Ok(Plan {
        project,
        start,
        selection: selected,
        reference,
    })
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

    fn plan(&self, action: Action) -> anyhow::Result<Plan> {
        let config = self.shared.config.borrow();
        let spec = config
            .available_session(&self.id, true)
            .map_err(anyhow::Error::msg)?;
        match action {
            Action::Create {
                project,
                start,
                machine: None,
                options,
            } => thread(&config, spec, project, *options, start),
            _ => anyhow::bail!("invalid local proposal"),
        }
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
        let plan = match self.plan(action) {
            Ok(plan) => plan,
            Err(e) => {
                let _ = reply.send(Err(e.to_string()));
                return;
            }
        };
        let directory = match self
            .check_while_running(crate::worktree::identity(&plan.project.cwd))
            .await
        {
            Ok(identity) if !reply.is_closed() => identity,
            Ok(_) => return,
            Err(error) => {
                let _ = reply.send(Err(error));
                return;
            }
        };
        let pending = Pending {
            run,
            plan,
            directory,
            expires: Instant::now() + PREPARE_TIMEOUT,
            reply,
        };
        if let Err(error) = self.prepare_thread(pending).await {
            self.notice(NoticeLevel::Warn, error);
        }
    }

    async fn prepare_thread(&mut self, pending: Pending) -> Result<(), String> {
        let Plan {
            start,
            selection,
            project,
            reference,
        } = pending.plan;
        let Start {
            title,
            prompt,
            worktree: branch,
        } = start;
        let directory = project.cwd.clone();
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
        let target = weft_common::new_id();
        let receipt = agenda::receipt_id(&target);
        let registration = Registration {
            selection,
            remote: None,
            id: target.clone(),
            retire: false,
            source: self.id.clone(),
            run_id: pending.run,
            archive_seen: source.archive_revision,
            project_id: project.id.clone(),
            cwd: directory.clone(),
            worktree: branch.clone(),
        };
        self.upsert(
            receipt.clone(),
            ItemBody::Dispatch {
                formation: Some(Formation::Create),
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
                    reference,
                    issued,
                    enrollment: node.store().enrollment.to_string(),
                    directory: location,
                    root: project.cwd.clone(),
                    registration,
                    prompt,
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
            || self.meta.timeline.ready().is_err()
            || self.writable().is_err()
        {
            return;
        }
        // Recheck the source and destination after the asynchronous checkout.
        let config = self.shared.config.borrow().clone();
        let Some(spec) = config
            .available_at(&self.id, creation.issued, true)
            .ok()
            .filter(|s| {
                s.run_id == registration.run_id && s.archive_revision == registration.archive_seen
            })
        else {
            return;
        };
        if !config.presets.contains_key(&spec.preset_id)
            || !config
                .presets
                .contains_key(&registration.selection.preset_id)
            || !config.projects.contains(&project)
            || self.writable().is_err()
        {
            return;
        }
        let target = crate::store::Target::proposed(registration.id.clone());
        let meta = Meta {
            title,
            creation: Some(Box::new(creation)),
            ..Default::default()
        };
        if expires <= Instant::now() || requester.upgrade().is_none_or(|reply| reply.is_closed()) {
            return;
        }
        self.shared
            .store
            .copy(&self.id, target, 0, vec![], meta, done);
    }
}

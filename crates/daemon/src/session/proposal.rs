//! A live turn may register projects, create threads and schedule work. Only the session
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

pub type Deletion = (mpsc::Sender<CatalogRequest>, weft_proto::ThreadLink);

pub struct Request {
    pub run: String,
    pub proof: String,
    pub label: Option<String>,
    pub action: Action,
    pub deletion: Option<Deletion>,
    pub reply: Answer,
}

pub(crate) struct CatalogRequest {
    message: weft_proto::DaemonToHub,
    lease: CatalogLease,
}

pub(crate) struct CatalogLease {
    pub reply: oneshot::Sender<Option<String>>,
    turn: watch::Receiver<()>,
}

impl CatalogLease {
    pub fn live(&self) -> bool {
        !self.reply.is_closed() && self.turn.has_changed().is_ok()
    }
}

impl CatalogRequest {
    pub(crate) fn into_message(
        self,
        deletions: &mut HashMap<String, CatalogLease>,
    ) -> Option<weft_proto::DaemonToHub> {
        if !self.lease.live() {
            return None;
        }
        if let weft_proto::DaemonToHub::DeleteThread { request_id, .. } = &self.message {
            deletions.retain(|_, lease| lease.live());
            deletions.insert(request_id.clone(), self.lease);
        }
        Some(self.message)
    }
}

fn project_at<'a>(projects: &'a [ProjectLocation], cwd: &str) -> Option<&'a ProjectLocation> {
    projects.iter().find(|p| p.cwd == cwd).or_else(|| {
        let path = crate::workspace::expand_home(cwd);
        projects
            .iter()
            .find(|p| crate::workspace::expand_home(&p.cwd) == path)
    })
}

// Only the writer can issue this lease. Stopping or ending the turn
// invalidates it even if the Hub has not drained its send queue yet.
fn start_catalog_request(
    config: watch::Receiver<Arc<Config>>,
    source: weft_proto::ThreadRevision,
    action: Action,
    deletion: Option<Deletion>,
    mut reply: Answer,
    turn: watch::Receiver<()>,
) {
    tokio::spawn(async move {
        let mut lease = turn.clone();
        let result = tokio::select! {
            biased;
            _ = reply.closed() => return,
            _ = lease.changed() => Err(CANCELLED.into()),
            result = async {
                match action {
                    Action::CreateProject { path, name } => register_project(config, source, &path, name, &turn).await,
                    Action::Delete { thread, purge } => delete_thread(config, source, thread, purge, deletion, turn).await,
                    _ => unreachable!(),
                }
            } => result,
        };
        let _ = reply.send(result);
    });
}

fn catalog_channel(
    config: &Config,
    source: &mut weft_proto::ThreadRevision,
) -> Result<mpsc::Sender<CatalogRequest>, String> {
    let session = config.available_at(&source.id, source.archive_seen, true)?;
    if session.run_id != source.run_id {
        return Err(CANCELLED.into());
    }
    source.archive_seen = session.archive_revision;
    config
        .catalog_tx
        .clone()
        .ok_or_else(|| "Update the Worker to manage projects and threads.".into())
}

async fn register_project(
    mut config: watch::Receiver<Arc<Config>>,
    mut source: weft_proto::ThreadRevision,
    path: &str,
    name: Option<String>,
    turn: &watch::Receiver<()>,
) -> Result<Value, String> {
    let name = name.unwrap_or_default();
    if name.len() > 512 || name.chars().any(char::is_control) {
        return Err("invalid project name".into());
    }
    if !config.borrow().project_registration {
        return Err("Update the Worker to register projects.".into());
    }
    let channel = catalog_channel(&config.borrow(), &mut source)?;
    if channel.is_closed() {
        return Err("Hub unavailable".into());
    }
    let cwd = crate::workspace::ensure_directory(path).await?;
    let lookup = |config: &Config| -> Result<Option<Value>, String> {
        let session = config.available_at(&source.id, source.archive_seen, true)?;
        if turn.has_changed().is_err() || session.run_id != source.run_id || channel.is_closed() {
            return Err(CANCELLED.into());
        }
        Ok(project_at(&config.projects, &cwd).map(|p| json!(p)))
    };
    if let Some(existing) = lookup(&config.borrow_and_update())? {
        return Ok(existing);
    }
    let (pending, _waiting) = oneshot::channel();
    let message = weft_proto::DaemonToHub::RegisterProject {
        source: source.clone(),
        // Two simultaneous CLI calls with a literal tilde and a
        // shell-expanded path must agree before either Config arrives.
        cwd: crate::workspace::expand_home(&cwd)
            .into_os_string()
            .into_string()
            .map_err(|_| "invalid project path")?,
        name: name.trim().to_owned(),
    };
    channel
        .try_send(CatalogRequest {
            message,
            lease: CatalogLease {
                reply: pending,
                turn: turn.clone(),
            },
        })
        .map_err(|_| "Hub busy or disconnected. Retry the same project path.")?;
    // Confirmation comes from the configuration that also makes the
    // returned ID usable immediately by a subsequent create command.
    let deadline = Instant::now() + Duration::from_secs(12);
    loop {
        tokio::select! {
            Ok(()) = config.changed() => {
                if let Some(project) = lookup(&config.borrow_and_update())? {
                    return Ok(project);
                }
            }
            _ = channel.closed() => break,
            _ = tokio::time::sleep_until(deadline) => break,
        }
    }
    Err("Project registration not confirmed. Retry the same path.".into())
}

async fn delete_thread(
    config: watch::Receiver<Arc<Config>>,
    mut source: weft_proto::ThreadRevision,
    id: String,
    purge: bool,
    observed: Option<Deletion>,
    turn: watch::Receiver<()>,
) -> Result<Value, String> {
    if crate::reader::target(&id).is_none() || source.id == id {
        return Err("Use the full ID of a different linked thread.".into());
    }
    if !config.borrow().thread_deletion {
        return Err("Update the Worker to delete threads.".into());
    }
    let (original, link) = observed.ok_or(if purge {
        "Use a child or a thread linked before it was archived."
    } else {
        "Use an idle child or a thread mentioned from here by the user."
    })?;
    let (pending, result) = oneshot::channel();
    let reader = config.borrow().reader.clone().ok_or(CANCELLED)?;
    if !reader.network.access.confirm_deletion(&link, purge).await {
        return Err("The link is no longer active. Check its archive state.".into());
    }
    {
        let snapshot = config.borrow();
        let channel = catalog_channel(&snapshot, &mut source)?;
        if !original.same_channel(&channel) || link.source != source || link.target.id != id {
            return Err(CANCELLED.into());
        }
        channel
            .try_send(CatalogRequest {
                message: weft_proto::DaemonToHub::DeleteThread {
                    request_id: weft_common::new_id(),
                    source,
                    target: link.target,
                    scope: link.scope,
                    purge,
                },
                lease: CatalogLease {
                    reply: pending,
                    turn,
                },
            })
            .map_err(|_| "Hub busy or disconnected.")?;
    }
    match tokio::time::timeout(Duration::from_secs(12), result).await {
        Ok(Ok(None)) => Ok(json!({"id": id, "status": if purge { "purged" } else { "archived" }})),
        Ok(Ok(Some(error))) => Err(error),
        _ => Err("Deletion not confirmed. Check Archive before retrying.".into()),
    }
}

struct Plan {
    project: ProjectLocation,
    start: Start,
    selection: ThreadSelection,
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
    inherit: Option<&ThreadSelection>,
    provider: Option<&str>,
    model: Option<&str>,
    effort: Option<&str>,
) -> anyhow::Result<weft_proto::ThreadSelection> {
    let preset = config.presets.get(&preset_id).context("unknown harness")?;
    let inherit = inherit.filter(|s| s.preset_id == preset_id);
    let provider_id = match provider {
        Some(name) => Some(config.profiles.resolve_provider(name)?),
        None => inherit.and_then(|s| s.provider_id.clone()),
    };
    let same = inherit.filter(|s| s.provider_id == provider_id);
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
            .filter(|s| preset.cli != Cli::Agy || s.model == model)
            .map(|s| s.effort)
            .unwrap_or_else(|| match preset.cli {
                Cli::Agy => None,
                cli => cli.effort(preset.last_effort),
            }),
    };
    Ok(weft_proto::ThreadSelection {
        preset_id,
        provider_id,
        model,
        effort,
    })
}

fn local_project(config: &Config, name: &str) -> anyhow::Result<ProjectLocation> {
    let mut candidates = config
        .projects
        .iter()
        .filter(|p| p.id == name || p.name == name);
    let project = candidates
        .next()
        .context("choose a registered project on this machine")?
        .clone();
    ensure!(
        candidates.next().is_none(),
        "ambiguous project name, use its id"
    );
    Ok(project)
}

// The writer polls these along with agent events, stops and client input.
// Keep the submission order even if a second Git probe finishes first.
pub(super) type Checks =
    futures_util::stream::FuturesOrdered<futures_util::future::BoxFuture<'static, Checked>>;

pub(super) struct Checked {
    request: Request,
    queue_revision: u64,
    result: anyhow::Result<(ProjectLocation, Destination)>,
}

enum Destination {
    List(Vec<String>),
    Move {
        cwd: String,
        directory: crate::worktree::ChoiceIdentity,
        unchanged: bool,
    },
}

async fn resolve(
    config: Arc<Config>,
    id: &str,
    issued: u64,
    action: &Action,
) -> anyhow::Result<(ProjectLocation, Destination)> {
    let Action::Switch {
        project,
        list,
        root,
        worktree,
    } = action
    else {
        unreachable!()
    };
    ensure!(
        *list as u8 + *root as u8 + worktree.is_some() as u8 <= 1
            && (*list || *root || project.is_some() || worktree.is_some()),
        "choose one destination"
    );
    let current = config
        .available_at(id, issued, true)
        .map_err(anyhow::Error::msg)?;
    let project = local_project(&config, project.as_deref().unwrap_or(&current.project_id))?;
    let destination = if *list {
        let trees = crate::worktree::list(&project.cwd)
            .await
            .map_err(anyhow::Error::msg)?;
        Destination::List(trees.into_iter().map(|tree| tree.branch).collect())
    } else {
        ensure!(
            config.thread_switch,
            "Update the Hub to support weft switch."
        );
        let (cwd, directory) = match worktree {
            Some(branch) => crate::worktree::existing(&project.cwd, branch)
                .await
                .map_err(anyhow::Error::msg)?,
            None => (
                project.cwd.clone(),
                crate::worktree::choice_identity(&project.cwd)
                    .await
                    .map_err(anyhow::Error::msg)?,
            ),
        };
        // Git and a restored thread can spell the same Windows directory
        // differently. Compare identities here, outside the session writer.
        let unchanged = current.project_id == project.id
            && current.worktree == *worktree
            && crate::worktree::choice_identity(&current.cwd)
                .await
                .as_ref()
                == Ok(&directory);
        Destination::Move {
            cwd,
            directory,
            unchanged,
        }
    };
    Ok((project, destination))
}

pub(super) struct Location {
    pub request: Arc<weft_proto::LocationRequest>,
    pub directory: crate::worktree::ChoiceIdentity,
    released: Option<Instant>,
}

impl Location {
    // The status queue and reconnect buffer hold the other reference
    // until the write succeeds. Leave time for the Hub's 15-minute job
    // after that, without keeping the CLI process itself alive.
    pub(super) fn waiting(&mut self) -> bool {
        Arc::strong_count(&self.request) > 1
            || self.released.get_or_insert_with(Instant::now).elapsed()
                < Duration::from_secs(15 * 60)
    }
}

fn thread(
    config: &Config,
    spec: &SessionSpec,
    target: Option<String>,
    options: Options,
    start: Start,
) -> anyhow::Result<Plan> {
    let project = local_project(config, target.as_deref().unwrap_or(&spec.project_id))?;
    let Options {
        harness,
        account,
        provider,
        model,
        effort,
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
    let current = ThreadSelection {
        preset_id: spec.preset_id.clone(),
        provider_id: spec.provider_id.clone(),
        model: spec.model.clone(),
        effort: spec.effort,
    };
    let inherit = if account {
        None
    } else if preset_id == current.preset_id {
        Some(&current)
    } else {
        config
            .thread_defaults
            .iter()
            .find(|s| s.preset_id == preset_id)
    };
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
    Ok(Plan {
        project,
        start,
        selection: selected,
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

    pub(super) fn finish_check(&mut self, checked: Checked) {
        let Checked {
            request,
            queue_revision,
            result,
        } = checked;
        if request.reply.is_closed() {
            return;
        }
        let result = self.accept_location(&request, queue_revision, result);
        let _ = request.reply.send(result.map_err(|e| e.to_string()));
    }

    fn accept_location(
        &mut self,
        request: &Request,
        queue_revision: u64,
        result: anyhow::Result<(ProjectLocation, Destination)>,
    ) -> anyhow::Result<Value> {
        self.authorize_proposal(&request.run, &request.proof, request.label.as_deref())?;
        self.writable().map_err(anyhow::Error::msg)?;
        let (project, destination) = result?;
        let config = self.shared.config.borrow().clone();
        let current = config
            .available_at(&self.id, self.issued, true)
            .map_err(anyhow::Error::msg)?;
        ensure!(
            config.projects.contains(&project),
            "The requested project changed."
        );
        let (cwd, directory, unchanged) = match destination {
            Destination::List(branches) => {
                return Ok(json!({ "project": project.id, "branches": branches,
                "current_project": current.project_id, "current": current.worktree, "cwd": current.cwd }))
            }
            Destination::Move {
                cwd,
                directory,
                unchanged,
            } => (cwd, directory, unchanged),
        };
        ensure!(
            config.thread_switch,
            "Update the Hub to support weft switch."
        );
        ensure!(
            self.meta.queue.is_empty() && self.queue_revision == queue_revision,
            "Finish queued messages before switching."
        );
        let Action::Switch { worktree, .. } = &request.action else {
            unreachable!()
        };
        let worktree = worktree.clone();
        let result = json!({ "pending": !unchanged, "project": project.id, "cwd": cwd, "worktree": worktree,
            "status": if unchanged { "Current location, no switch pending." } else {
                "Pending until this turn succeeds with no queue or background tasks. Check the location next turn."
            } });
        let stamp = worktree
            .as_deref()
            .map(|branch| directory.stamp(branch))
            .transpose()
            .map_err(anyhow::Error::msg)?;
        self.location = (!unchanged).then(|| Location {
            released: None,
            request: Arc::new(weft_proto::LocationRequest {
                run_id: current.run_id.clone(),
                archive_seen: current.archive_revision,
                project_id: project.id,
                worktree,
                stamp,
                ticket: weft_common::new_id(),
            }),
            directory,
        });
        Ok(result)
    }

    pub(super) async fn propose(&mut self, request: Request) {
        if let Err(error) =
            self.authorize_proposal(&request.run, &request.proof, request.label.as_deref())
        {
            let _ = request.reply.send(Err(error.to_string()));
            return;
        }
        if let Action::Switch { list, .. } = &request.action {
            if !*list && !self.meta.queue.is_empty() {
                let _ = request
                    .reply
                    .send(Err("Finish queued messages before switching.".into()));
                return;
            }
            // A blocked first check also holds the later ordered replies.
            // Bound both in-flight Git processes and buffered results.
            if self.location_checks.len() >= 4 {
                let _ = request
                    .reply
                    .send(Err("Worktree checks are busy. Retry shortly.".into()));
                return;
            }
            let queue_revision = self.queue_revision;
            let config = self.shared.config.borrow().clone();
            let id = self.id.clone();
            let issued = self.issued;
            self.location_checks.push_back(Box::pin(async move {
                let mut request = request;
                let result = tokio::select! {
                    _ = request.reply.closed() => Err(anyhow::anyhow!(CANCELLED)),
                    result = resolve(config, &id, issued, &request.action) => result,
                };
                Checked {
                    request,
                    queue_revision,
                    result,
                }
            }));
            return;
        }
        let Request {
            action,
            deletion,
            run,
            reply,
            ..
        } = request;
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
        if matches!(action, Action::CreateProject { .. } | Action::Delete { .. }) {
            let source = weft_proto::ThreadRevision {
                id: self.id.clone(),
                run_id: run,
                archive_seen: self.issued,
            };
            let turn = self
                .catalog_turn
                .get_or_insert_with(|| watch::channel(()).0)
                .subscribe();
            start_catalog_request(
                self.shared.config.clone(),
                source,
                action,
                deletion,
                reply,
                turn,
            );
            return;
        }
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
        } = pending.plan;
        let Start {
            title,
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
                    issued,
                    enrollment: node.store().enrollment.to_string(),
                    directory: location,
                    root: project.cwd.clone(),
                    registration,
                    prompt: String::new(),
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
                    node.retire_checkout(cwd, branch);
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

#[cfg(test)]
mod tests {
    use super::*;
    use weft_proto::{DaemonToHub, ThreadRevision};

    fn source() -> ThreadRevision {
        ThreadRevision {
            id: "source".into(),
            run_id: "run".into(),
            archive_seen: 7,
        }
    }

    fn snapshot(channel: Option<mpsc::Sender<CatalogRequest>>) -> Arc<Config> {
        let mut config = Config {
            project_registration: true,
            catalog_tx: channel,
            archive_serial: 7,
            ..Default::default()
        };
        config.sessions.insert(
            "source".into(),
            serde_json::from_value(json!({
                "id":"source","run_id":"run","archived":false,"archive_revision":3,
                "project_id":"p","preset_id":"a","root":".","cwd":"."
            }))
            .unwrap(),
        );
        Arc::new(config)
    }

    #[test]
    fn switching_from_claude_uses_only_the_executing_machines_codex_choice() {
        let mut config = Arc::try_unwrap(snapshot(None)).ok().unwrap();
        config.projects.push(ProjectLocation {
            id: "p".into(),
            name: "Example".into(),
            cwd: ".".into(),
        });
        for (id, cli) in [("a", Cli::Claude), ("b", Cli::Codex)] {
            config.presets.insert(
                id.into(),
                Preset {
                    id: id.into(),
                    cli,
                    machine_id: "here".into(),
                    env_id: None,
                    last_effort: None,
                    created_at: 1,
                },
            );
        }
        let parent = config.sessions.get_mut("source").unwrap();
        parent.provider_id = Some("claude-only".into());
        parent.model = Some("parent".into());
        let create = |config: &Config, harness: Option<&str>, account| {
            let options = Options {
                harness: harness.map(str::to_owned),
                account,
                provider: None,
                model: None,
                effort: None,
            };
            let start = Start {
                title: "Example".into(),
                worktree: None,
            };
            thread(config, &config.sessions["source"], None, options, start)
                .unwrap()
                .selection
        };
        assert_eq!(
            create(&config, None, false).provider_id.as_deref(),
            Some("claude-only")
        );
        assert_eq!(create(&config, Some("codex"), false).provider_id, None);
        for provider_id in [Some("codex-only".to_owned()), None] {
            let saved = ThreadSelection {
                preset_id: "b".into(),
                provider_id,
                model: Some("chosen".into()),
                effort: Some(Effort::Low),
            };
            config.thread_defaults = vec![saved.clone()];
            assert_eq!(create(&config, Some("codex"), false), saved);
            let login = create(&config, Some("codex"), true);
            assert_eq!(login.provider_id, None);
            assert_eq!(login.model, None);
            let override_model = selection(
                &config,
                "b".into(),
                Some(&saved),
                None,
                Some("custom"),
                Some("high"),
            )
            .unwrap();
            assert_eq!(override_model.model.as_deref(), Some("custom"));
            assert_eq!(override_model.effort, Some(Effort::High));
            let foreign = selection(&config, "a".into(), Some(&saved), None, None, None).unwrap();
            assert_eq!((foreign.provider_id, foreign.model), (None, None));
        }
    }

    #[tokio::test]
    async fn agy_defaults_are_scoped_to_the_matching_account_and_model() {
        let mut config = Arc::try_unwrap(snapshot(None)).ok().unwrap();
        config.presets.insert(
            "agy".into(),
            Preset {
                id: "agy".into(),
                cli: Cli::Agy,
                machine_id: "here".into(),
                env_id: None,
                last_effort: Some(Effort::High),
                created_at: 1,
            },
        );
        let saved = ThreadSelection {
            preset_id: "agy".into(),
            provider_id: Some("local".into()),
            model: Some("chosen".into()),
            effort: Some(Effort::Low),
        };
        let select =
            |model| selection(&config, "agy".into(), Some(&saved), None, model, None).unwrap();
        assert_eq!(select(None), saved);
        assert_eq!(select(Some("other")).effort, None);
        let mut login = crate::session::preset_launch(&config, "agy", ".", None).unwrap();
        login
            .env
            .insert("AGY_LLM_GATEWAY_MODELS".into(), "unrelated".into());
        assert_eq!(crate::agent::default_model(&login).await, None);
        assert!(crate::agent::native_models(&login).await.is_empty());
    }

    #[test]
    fn project_lookup_accepts_home_shorthand_but_prefers_exact_matches() {
        let short = "~/examples";
        let absolute = crate::workspace::expand_home(short)
            .to_string_lossy()
            .into_owned();
        let project = |cwd: &str| ProjectLocation {
            id: cwd.to_owned(),
            name: "Workshop".to_owned(),
            cwd: cwd.to_owned(),
        };
        let projects = [project(short), project(&absolute)];
        assert_eq!(project_at(&projects[..1], &absolute), Some(&projects[0]));
        assert_eq!(project_at(&projects[1..], short), Some(&projects[1]));
        assert_eq!(project_at(&projects, &absolute), Some(&projects[1]));
        assert!(project_at(&projects, "~/other").is_none());
    }

    #[tokio::test]
    async fn project_creation_waits_for_the_committed_directory() {
        let root = tempfile::tempdir().unwrap();
        let path = root.path().join("local");
        let path = path.to_str().unwrap();
        let (channel, mut requests) = mpsc::channel(1);
        let (settings, view) = watch::channel(snapshot(Some(channel.clone())));
        let (_active, turn) = watch::channel(());
        let create = register_project(view.clone(), source(), path, None, &turn);
        let hub = async {
            let request = requests.recv().await.unwrap();
            let Some(DaemonToHub::RegisterProject { source, cwd, name }) =
                request.into_message(&mut HashMap::new())
            else {
                panic!("missing registration")
            };
            assert_eq!(source.archive_seen, 3);
            assert_eq!(cwd, path);
            assert!(name.is_empty());
            assert!(std::path::Path::new(&cwd).is_dir());
            let mut update = snapshot(Some(channel));
            Arc::get_mut(&mut update)
                .unwrap()
                .projects
                .push(ProjectLocation {
                    id: "saved".into(),
                    name: "local".into(),
                    cwd,
                });
            settings.send_replace(update);
        };
        let (result, ()) = tokio::join!(create, hub);
        let project = result.unwrap();
        assert_eq!(project["id"], "saved");
        let retry = register_project(view, source(), path, Some("ignored".into()), &turn).await;
        assert_eq!(retry.unwrap(), project);
        assert!(requests.try_recv().is_err());
    }

    #[tokio::test]
    async fn eviction_waits_for_switch_transmission_and_the_hub_decision() {
        let root = tempfile::tempdir().unwrap();
        let mut location = Location {
            directory: crate::worktree::choice_identity(root.path().to_str().unwrap())
                .await
                .unwrap(),
            released: None,
            request: Arc::new(weft_proto::LocationRequest {
                run_id: "run".into(),
                project_id: "project".into(),
                archive_seen: 0,
                ticket: "ticket".into(),
                worktree: None,
                stamp: None,
            }),
        };
        let unsent = location.request.clone();
        assert!(location.waiting());
        assert!(location.released.is_none());
        drop(unsent);
        assert!(location.waiting());
        location.released = Some(Instant::now() - Duration::from_secs(901));
        assert!(!location.waiting());
    }

    #[tokio::test]
    async fn ending_the_turn_cancels_an_unsent_registration() {
        let root = tempfile::tempdir().unwrap();
        let (channel, mut requests) = mpsc::channel(1);
        let (_settings, view) = watch::channel(snapshot(Some(channel)));
        let (reply, mut result) = oneshot::channel();
        let (active, turn) = watch::channel(());
        start_catalog_request(
            view,
            source(),
            Action::CreateProject {
                path: root.path().to_str().unwrap().to_owned(),
                name: None,
            },
            None,
            reply,
            turn,
        );
        let request = requests.recv().await.unwrap();
        assert!(result.try_recv().is_err());
        drop(active);
        assert!(request.into_message(&mut HashMap::new()).is_none());
        assert_eq!(result.await.unwrap(), Err(CANCELLED.into()));
    }

    #[test]
    fn a_parked_archive_loses_authority_with_the_source_turn_or_caller() {
        for end_turn in [true, false] {
            let (active, turn) = watch::channel(());
            let (reply, waiting) = oneshot::channel();
            let lease = CatalogLease { reply, turn };
            assert!(lease.live());
            if end_turn {
                drop(active)
            } else {
                drop(waiting)
            }
            assert!(!lease.live());
        }
    }

    #[tokio::test]
    async fn deletion_fails_closed_without_capability_or_live_link() {
        let (channel, mut requests) = mpsc::channel(1);
        let (_active, turn) = watch::channel(());
        for enabled in [false, true] {
            let mut config = snapshot(Some(channel.clone()));
            Arc::get_mut(&mut config).unwrap().thread_deletion = enabled;
            let (_settings, view) = watch::channel(config);
            assert!(delete_thread(
                view,
                source(),
                weft_common::new_id(),
                true,
                None,
                turn.clone()
            )
            .await
            .is_err());
            assert!(requests.try_recv().is_err());
        }
    }

    #[tokio::test]
    async fn no_directory_for_an_unsupported_hub_or_stale_source() {
        let root = tempfile::tempdir().unwrap();
        let path = root.path().join("missing");
        let (_active, turn) = watch::channel(());
        let (channel, mut requests) = mpsc::channel(1);
        let (settings, view) = watch::channel(snapshot(None));
        let attempt =
            |source| register_project(view.clone(), source, path.to_str().unwrap(), None, &turn);
        assert!(attempt(source()).await.is_err());
        settings.send_replace(snapshot(Some(channel)));
        assert!(attempt(ThreadRevision {
            archive_seen: 2,
            ..source()
        })
        .await
        .is_err());
        assert!(attempt(ThreadRevision {
            run_id: "old".into(),
            ..source()
        })
        .await
        .is_err());
        assert!(!path.exists());
        assert!(requests.try_recv().is_err());
    }
}

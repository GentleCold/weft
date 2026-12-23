//! The sessions of this machine: starts a session task on demand and applies
//! what the hub says should exist.

use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::sync::{Arc, Mutex, Weak};
use std::time::Duration;

use tokio::sync::{mpsc, oneshot, watch, RwLock};
use weft_proto::{Item, MachineQuery, Query, Reply, SessionSpec, Transfer};

use crate::agent;
use crate::search::{self, Needle};
use crate::session::{self, Cmd, Config, Opened, Shared, Status};
use crate::store::{Meta, Points, Store, Target};
use crate::terminal::Terminals;
use crate::uploads::Uploads;
use crate::workspace;
use crate::worktree;

/// How long a request may wait for the daemon's view of the Hub to catch up.
const NEW_SESSION_WAIT: Duration = Duration::from_secs(3);

pub struct Node {
    shared: Shared,
    pub clock: crate::agenda::Clock,
    transfers: crate::transfer::Transfers,
    pub(crate) profiles: crate::profiles::Profiles,
    reader: Arc<crate::reader::Reader>,
    data_dir: PathBuf,
    /// See `Config::door`.
    door: String,
    pub terminals: Arc<Terminals>,
    config: watch::Sender<Arc<Config>>,
    /// Running session tasks. A task ends on its own when idle, so an entry
    /// may be closed; it is replaced on next use.
    live: Mutex<HashMap<String, session::Task>>,
    checkouts: Mutex<HashMap<PathBuf, Weak<RwLock<()>>>>,
    retired: Mutex<HashSet<(String, String)>>,
    cleanup: tokio::sync::Notify,
}

type Records = HashMap<String, SessionSpec>;
const FORMAT: u64 = 1;

fn journal(data: &std::path::Path, room: &str) -> PathBuf {
    data.join(format!("sessions-{room}.json"))
}

pub(crate) fn recorded_sessions(data: &std::path::Path, room: &str) -> anyhow::Result<Records> {
    let (version, sessions): (u64, Records) =
        serde_json::from_slice(&std::fs::read(journal(data, room))?)?;
    anyhow::ensure!(version == FORMAT, "unrecognized session journal");
    Ok(sessions)
}

impl Node {
    pub fn new(
        store: Store,
        uploads: Uploads,
        profiles: crate::profiles::Profiles,
        reader: Arc<crate::reader::Reader>,
        data_dir: PathBuf,
        door: String,
        status: mpsc::UnboundedSender<Status>,
    ) -> Arc<Self> {
        let (config, receiver) = watch::channel(Arc::new(Config::default()));
        Arc::new_cyclic(|node| Self {
            shared: Shared {
                node: node.clone(),
                store,
                uploads,
                config: receiver,
                status,
            },
            profiles,
            reader,
            transfers: crate::transfer::Transfers::default(),
            clock: crate::agenda::Clock::default(),
            data_dir,
            door,
            terminals: Arc::default(),
            config,
            live: Mutex::new(HashMap::new()),
            checkouts: Default::default(),
            retired: Default::default(),
            cleanup: Default::default(),
        })
    }

    pub fn apply_config(
        &self,
        message: weft_proto::HubToDaemon,
        registration: &mpsc::Sender<session::proposal::CatalogRequest>,
    ) {
        let weft_proto::HubToDaemon::Config {
            preparing,
            purged,
            presets,
            thread_defaults,
            projects,
            project_registration,
            thread_deletion,
            thread_switch,
            reserved_worktrees,
            sessions,
            via,
        } = message
        else {
            unreachable!("expected Hub configuration")
        };
        let previous = self.config.borrow();
        let archive_serial = sessions
            .iter()
            .map(|s| s.archive_revision)
            .max()
            .unwrap_or_default()
            .max(previous.archive_serial);
        let next = Arc::new(Config {
            archive_serial,
            preparing: Mutex::new(preparing.into_iter().collect()),
            reader: Some(self.reader.clone()),
            projects,
            thread_deletion,
            thread_switch,
            reserved_worktrees: Mutex::new(
                reserved_worktrees.unwrap_or_default().into_iter().collect(),
            ),
            catalog_tx: Some(registration.clone()),
            project_registration,
            thread_defaults: thread_defaults.unwrap_or_default(),
            presets: presets
                .into_iter()
                .map(|preset| (preset.id.clone(), preset))
                .collect(),
            sessions: sessions
                .into_iter()
                .map(|spec| (spec.id.clone(), spec))
                .collect(),
            purged: purged.into_iter().collect(),
            profiles: self.profiles.clone(),
            via,
            door: self.door.clone(),
            data_dir: self.data_dir.clone(),
        });
        let listed = next
            .sessions
            .keys()
            .filter(|id| !previous.sessions.contains_key(*id));
        self.shared.store.listed(listed.cloned().collect());
        drop(previous);
        self.config.send_replace(next);
    }

    /// Configuration is authoritative immediately. The Hub's purge list is
    /// cumulative, so a busy disk can coalesce intermediate configurations.
    /// Only this worker waits for tasks to close and reconciles the journal.
    pub fn start_cleanup(self: &Arc<Self>, room: String) {
        let mut changes = self.config.subscribe();
        tokio::spawn(crate::agenda::Clock::run(
            self.clone(),
            self.config.subscribe(),
        ));
        let node = self.clone();
        tokio::spawn(async move {
            let mut checked = HashSet::new();
            let mut removals = HashSet::new();
            loop {
                tokio::select! {
                    result = changes.changed() => if result.is_err() { break; },
                    _ = node.cleanup.notified() => {
                        removals.extend(node.retired.lock().unwrap().drain());
                    }
                }
                let current = changes.borrow_and_update().clone();
                let snapshot = current.clone();
                if !matches!(
                    tokio::task::spawn_blocking(move || {
                        crate::transfer::exclusions::configured(&snapshot, &[]).map(drop)
                    })
                    .await,
                    Ok(Ok(()))
                ) {
                    tracing::warn!("could not save private CLI paths");
                }
                node.reconcile(&room, &current, &mut checked, &mut removals)
                    .await;
            }
        });
    }

    async fn reconcile(
        &self,
        room: &str,
        next: &Config,
        checked: &mut HashSet<String>,
        removed: &mut HashSet<(String, String)>,
    ) {
        let path = journal(&self.data_dir, room);
        let restored = tokio::fs::read(&path).await.ok().and_then(|bytes| {
            serde_json::from_slice::<(u64, HashMap<String, SessionSpec>)>(&bytes).ok()
        });
        let mut remembered = restored
            .filter(|(version, _)| *version == FORMAT)
            .map(|(_, rows)| rows)
            .unwrap_or_default();
        checked.retain(|id| next.purged.contains(id) && !next.sessions.contains_key(id));
        let pending: Vec<_> = next
            .purged
            .iter()
            .filter(|id| !checked.contains(*id) && !next.sessions.contains_key(*id))
            .collect();
        let changed = remembered != next.sessions;
        if !changed && pending.is_empty() && removed.is_empty() {
            return;
        }
        remembered.extend(next.sessions.clone());
        // The file only remembers checkout metadata. A new thread can already
        // be on disk when an intermediate Hub snapshot or journal write is lost.
        let mut history = if !pending.is_empty() {
            match self.shared.store.locations().await {
                Ok(locations) => locations,
                Err(error) => {
                    tracing::warn!(%error, "cannot check worktree references");
                    return;
                }
            }
        } else {
            Default::default()
        };
        let mut preparing = if !pending.is_empty() {
            match self.shared.store.registrations().await {
                Ok(rows) => rows,
                Err(error) => {
                    tracing::warn!(%error, "cannot check pending registrations");
                    return;
                }
            }
        } else {
            Default::default()
        };
        let still_purged = |id: &str| {
            let current = self.config.borrow();
            current.purged.contains(id) && !current.sessions.contains_key(id)
        };
        for id in pending {
            if !still_purged(id) {
                continue;
            }
            let task = self.live.lock().unwrap().remove(id);
            if task.is_none() && !remembered.contains_key(id) && !history.contains_key(id) {
                checked.insert(id.clone());
                continue;
            }
            if let Some(task) = task {
                task.commands.closed().await;
            }
            if !still_purged(id) {
                continue;
            }
            if let Err(error) = self.shared.store.delete(id).await {
                tracing::warn!(%error, "could not remove session");
                continue;
            }
            let _ = self.shared.store.agenda.send(Some(id.clone()));
            checked.insert(id.clone());
            if let Some(request) = preparing.remove(id) {
                self.wake(
                    &request.source,
                    Cmd::Sent {
                        thread: id.clone(),
                        id: crate::agenda::receipt_id(id),
                        status: weft_proto::SendStatus::Failed,
                    },
                );
                if let Some(branch) = request.worktree {
                    removed.insert((request.cwd, branch));
                }
            }
            if let Some(tree) = remembered
                .remove(id)
                .and_then(|s| s.worktree.map(|b| (s.cwd, b)))
            {
                removed.insert(tree);
            }
            if let Some(timeline) = history.remove(id) {
                for (dir, branch) in timeline.locations() {
                    if let Some(branch) = branch {
                        removed.insert((dir.to_owned(), branch.to_owned()));
                    }
                }
            }
        }
        if !removed.is_empty() {
            let active = remembered
                .values()
                .map(|s| workspace::expand_home(&s.cwd))
                .collect();
            self.remove_checkouts(removed, active).await;
        }
        if !changed {
            return;
        }
        let temp = path.with_extension("tmp");
        if let Ok(bytes) = serde_json::to_vec(&(FORMAT, remembered)) {
            if let Err(error) = async {
                tokio::fs::write(&temp, bytes).await?;
                tokio::fs::rename(&temp, &path).await
            }
            .await
            {
                tracing::warn!(%error, "could not remember session worktrees");
            }
        }
    }

    // Failed preparations must report their decision even when a
    // reservation or an unavailable journal prevents immediate removal.
    pub(crate) fn retire_checkout(&self, cwd: String, branch: String) {
        self.retired.lock().unwrap().insert((cwd, branch));
        self.cleanup.notify_one();
    }

    // Every linked checkout shares its repository's Git common directory.
    fn checkout_lock(&self, repo: PathBuf) -> Arc<RwLock<()>> {
        let mut locks = self.checkouts.lock().unwrap();
        if let Some(lock) = locks.get(&repo).and_then(Weak::upgrade) {
            return lock;
        }
        locks.retain(|_, lock| lock.strong_count() > 0);
        let lock = Arc::new(RwLock::new(()));
        locks.insert(repo, Arc::downgrade(&lock));
        lock
    }

    // A bulk purge needs one journal scan per configuration. Release the
    // checkout lock between removals so interactive reuse can proceed.
    async fn remove_checkouts(
        &self,
        removed: &mut HashSet<(String, String)>,
        active: HashSet<PathBuf>,
    ) {
        let mut changes = self.config.subscribe();
        let mut checked = None;
        let mut paths = HashSet::new();
        let mut batch = std::mem::take(removed).into_iter();
        while let Some((path, branch)) = batch.next() {
            let cwd = workspace::expand_home(&path);
            let Ok(repo) = worktree::repository(&cwd).await else {
                continue;
            };
            let lock = self.checkout_lock(repo);
            loop {
                let _guard = lock.write().await;
                let current = changes.borrow_and_update().clone();
                let projects: Vec<_> = current
                    .reserved_worktrees
                    .lock()
                    .unwrap()
                    .iter()
                    .filter(|(_, name)| name == &branch)
                    .map(|(project, _)| project.clone())
                    .collect();
                if worktree::reserved(&cwd, &projects).await {
                    // Revisit this checkout on the next configuration. A
                    // pending transfer must not hold up unrelated purges.
                    removed.insert((path, branch));
                    break;
                }
                // A complete run can fit inside a wait or an earlier removal.
                if checked
                    .as_ref()
                    .is_none_or(|old| !Arc::ptr_eq(old, &current))
                {
                    let Ok((history, preparing)) = tokio::try_join!(
                        self.shared.store.locations(),
                        self.shared.store.registrations()
                    ) else {
                        // The session rows are already gone. Retain the
                        // remaining work until references can be verified.
                        removed.insert((path, branch));
                        removed.extend(batch);
                        return;
                    };
                    paths.clone_from(&active);
                    paths.extend(
                        history
                            .values()
                            .flat_map(|t| t.locations().map(|(path, _)| path))
                            .chain(preparing.values().map(|p| p.cwd.as_str()))
                            .chain(current.sessions.values().map(|s| s.cwd.as_str()))
                            .chain(current.projects.iter().map(|p| p.cwd.as_str()))
                            .map(workspace::expand_home),
                    );
                    checked = Some(current);
                }
                if changes.has_changed().unwrap_or(false) {
                    continue;
                }
                if !paths.contains(&cwd) {
                    worktree::remove(cwd, branch, &paths).await;
                }
                break;
            }
        }
    }

    // If cleanup won, recheck Git only after removal. Otherwise the
    // reservation protects the checkout until the Hub publishes a decision.
    async fn existing_worktree(
        &self,
        project_id: &str,
        cwd: &str,
        branch: &str,
        source: &weft_proto::WorktreeSource,
    ) -> Result<(String, worktree::Selection), String> {
        if !self
            .config()
            .projects
            .iter()
            .any(|p| p.id == project_id && p.cwd == cwd)
        {
            return Err("Unknown project.".into());
        }
        // A plain installation can have neither Git nor a repository.
        let guard = match worktree::repository(&workspace::expand_home(cwd)).await {
            Ok(repo) => Some(self.checkout_lock(repo).read_owned().await),
            Err(_) => None,
        };
        let current = self.config();
        let project = current
            .projects
            .iter()
            .find(|p| p.id == project_id && p.cwd == cwd)
            .ok_or("Unknown project.")?;
        current
            .reserved_worktrees
            .lock()
            .unwrap()
            .insert((cwd.to_owned(), branch.to_owned()));
        let (tree, selected) = worktree::selected(project, &current, source, branch).await?;
        if tree.branch != branch || guard.is_none() && !selected.restored() {
            return Err("Invalid worktree destination.".into());
        }
        Ok((tree.cwd, selected))
    }

    // Re-read the current binding after asynchronous checkout preparation.
    // The Hub also checks its authoritative catalog before publication.
    fn checked_destination(
        &self,
        project_id: &str,
        root: &str,
        cwd: String,
        branch: Option<&str>,
        selected: Option<&worktree::Selection>,
    ) -> Result<(String, bool), String> {
        let Some(tree) = selected else {
            return Ok((cwd, false));
        };
        let config = self.config();
        if !config
            .projects
            .iter()
            .any(|p| p.id == project_id && p.cwd == root)
            || tree.restored()
                && !config.sessions.values().any(|s| {
                    s.project_id == project_id
                        && s.cwd == cwd
                        && s.worktree.as_deref() == branch
                        && !s.archived
                        && !s.needs_access
                })
        {
            return Err("The selected checkout is no longer available.".into());
        }
        Ok((cwd, tree.restored()))
    }

    pub async fn make_worktree(
        &self,
        project_id: &str,
        root: &str,
        branch: &str,
        existing: Option<&weft_proto::WorktreeSource>,
    ) -> Result<(String, bool), String> {
        let Some(source) = existing else {
            return Ok((worktree::prepare(root, branch).await?, false));
        };
        let (cwd, tree) = self
            .existing_worktree(project_id, root, branch, source)
            .await?;
        tree.confirm(root, &cwd, branch).await?;
        self.checked_destination(project_id, root, cwd, Some(branch), Some(&tree))
    }

    /// What the hub last told this machine.
    pub fn config(&self) -> Arc<Config> {
        self.config.borrow().clone()
    }

    /// Ids of the sessions the hub listed.
    pub fn session_ids(&self) -> Vec<String> {
        self.config.borrow().sessions.keys().cloned().collect()
    }

    pub async fn edits(&self, id: &str, keys: Vec<String>) -> Result<session::Edits, String> {
        self.ask(id, |reply| Cmd::Edits {
            keys: keys.clone(),
            reply,
        })
        .await
    }

    /// Subscribes to a session; see `Cmd::Open`.
    pub async fn open(&self, id: &str, after: u64) -> Result<Opened, String> {
        self.ask(id, |reply| Cmd::Open { after, reply }).await?
    }

    /// Stores a copy of session `source` under the id `target`; see
    /// `Cmd::Copy`.
    pub async fn copy(
        &self,
        source: &str,
        target: Target,
        through: Option<(u32, u64)>,
    ) -> Result<(), String> {
        self.ask(source, |reply| Cmd::Copy {
            through,
            target: target.clone(),
            reply,
        })
        .await?
    }

    pub async fn prepare_run(
        &self,
        id: &str,
        run_id: &str,
        mut next: SessionSpec,
        checkout: bool,
        existing: Option<weft_proto::WorktreeSource>,
        ticket: Option<String>,
    ) -> Result<(String, bool), String> {
        let config = self.config();
        let current = config.available_session(id, true)?;
        if next.archived || next.id != id || current.run_id != run_id {
            return Err("The thread changed. Review its current workspace first.".into());
        }
        let mut selected = None;
        if let Some(source) = existing {
            if checkout {
                return Err("Invalid worktree destination.".into());
            }
            let branch = next.worktree.as_deref().ok_or("missing branch")?;
            let (cwd, directory) = self
                .existing_worktree(&next.project_id, &next.root, branch, &source)
                .await?;
            next.cwd = cwd;
            selected = Some(directory);
        } else if checkout {
            if !self.ask(id, Cmd::SnapshotReady).await? {
                return Err("finish the turn first".into());
            }
            let branch = next.worktree.as_deref().ok_or("missing branch")?;
            self.config
                .borrow()
                .available_at(id, config.archive_serial, true)?;
            next.cwd = worktree::prepare(&next.root, branch).await?;
        }
        let result = if self
            .config
            .borrow()
            .archived_since(id, config.archive_serial)
        {
            Err(session::ARCHIVED.into())
        } else {
            self.ask(id, |reply| Cmd::PrepareRun {
                run_id: run_id.to_owned(),
                next: Box::new(next.clone()),
                checkout,
                selected: selected.clone(),
                ticket: ticket.clone(),
                reply,
            })
            .await
            .and_then(|value| value)
        };
        if let Err(error) = result {
            if let Some(branch) = next.worktree.filter(|_| checkout) {
                self.retire_checkout(next.cwd, branch);
            }
            return Err(error);
        }
        self.checked_destination(
            &next.project_id,
            &next.root,
            result?,
            next.worktree.as_deref(),
            selected.as_ref(),
        )
    }

    /// Import an independent snapshot of a CLI conversation into the project.
    pub async fn import(
        &self,
        preset_id: &str,
        cwd: &str,
        cli_session: &str,
        target: Target,
        title: String,
    ) -> Result<(), String> {
        if self.available(&target.id) {
            return Err("This thread already exists.".into());
        }
        let launch = session::preset_launch(&self.config.borrow(), preset_id, cwd, None)?;
        let read = agent::cli_session(&launch, cli_session).await?;
        let mut points = Points::new();
        let mut items: Vec<Item> = read
            .items
            .into_iter()
            .enumerate()
            .map(|(ord, kept)| {
                let ord = ord as u64;
                if let Some(point) = kept.point {
                    points.insert(ord, point);
                }
                Item {
                    source_bytes: None,
                    id: format!("kept-{ord}"),
                    ord,
                    seq: ord + 1,
                    at: kept.at,
                    parent: kept.parent.map(|at| format!("kept-{at}")),
                    body: kept.body,
                }
            })
            .collect();
        let title = if title.is_empty() {
            items
                .iter()
                .find_map(|item| match &item.body {
                    weft_proto::ItemBody::User { text, .. } => Some(session::title_from(text)),
                    _ => None,
                })
                .unwrap_or_default()
        } else {
            title
        };
        let mut meta = Meta {
            title,
            ..Meta::default()
        };
        match read.continuation {
            agent::Continuation::Bounded { session, at } => {
                meta.origin = Some(agent::Origin {
                    session,
                    at: Some(at),
                });
            }
            agent::Continuation::Owned {
                session,
                mark,
                checkpoint,
            } => {
                meta.cli_session = Some(session);
                meta.mark = mark;
                meta.checkpoint = Some(checkpoint);
            }
            agent::Continuation::Transcript => {
                let ord = items.len() as u64;
                items.push(Item {
                    source_bytes: None,
                    id: format!("notice-{ord}"),
                    ord,
                    seq: ord + 1,
                    at: weft_proto::now_ms(),
                    parent: None,
                    body: weft_proto::ItemBody::Notice {
                        level: weft_proto::NoticeLevel::Warn,
                        text: "transcript_only".into(),
                    },
                });
            }
        }
        meta.seq = items.len() as u64;
        let (done, stored) = oneshot::channel();
        if self.available(&target.id) {
            return Err("This thread already exists.".into());
        }
        self.shared.store.import(target, items, points, meta, done);
        let lost = |_| "the conversation could not be stored".to_string();
        stored.await.map_err(lost)?
    }

    pub fn store(&self) -> &Store {
        &self.shared.store
    }

    pub fn uploader(&self) -> crate::uploads::Receiver {
        self.shared.uploads.receiver()
    }

    /// Answers a client's query about a session's machine, from the session's
    /// working directory.
    pub async fn query(&self, id: &str, query: Query, mutation: Option<u64>) -> Reply {
        if matches!(query, Query::Wakes) {
            if let Err(reason) = self.config.borrow().readable_session(id) {
                return Reply::Failed {
                    text: reason.into(),
                };
            }
            return match self.store().wakes(id.to_owned()).await {
                Ok(entries) => Reply::Wakes { entries },
                Err(error) => Reply::Failed {
                    text: error.to_string(),
                },
            };
        }
        let config = self.config();
        let access = match mutation {
            Some(seen) => config.available_at(id, seen, false),
            None if matches!(query, Query::Authorization { .. }) => {
                config.available_session(id, false)
            }
            None => config.readable_session(id),
        };
        let spec = match access {
            Ok(spec) => spec,
            Err(text) => return Reply::Failed { text: text.into() },
        };
        if matches!(
            query,
            Query::History { .. } | Query::Related { .. } | Query::PromptPositions { .. }
        ) {
            let flush = self
                .live
                .lock()
                .unwrap()
                .get(id)
                .and_then(|task| task.flush_history(config.issued(id)));
            if let Some(done) = flush {
                if !matches!(done.await, Ok(true)) {
                    return Reply::Failed {
                        text: "Could not synchronize recent messages.".into(),
                    };
                }
            }
        }
        let reading = matches!(
            query,
            Query::Related { .. }
                | Query::History { .. }
                | Query::PromptPositions { .. }
                | Query::ReadThread { .. }
                | Query::ResolveUploads { .. }
                | Query::Stashes
                | Query::ForkPoint
                | Query::TextPage { .. }
        );
        let cwd = &workspace::expand_home(&spec.cwd);
        let result = match query {
            Query::Wakes => unreachable!(),
            Query::Stashes => self
                .store()
                .stashes(id.to_owned())
                .await
                .map(|entries| Reply::Stashes { entries })
                .map_err(|_| "Could not list stashes.".to_owned()),
            Query::Stash { run_id, key, edit } => {
                let Some(seen) = mutation else {
                    return Reply::Failed {
                        text: "Missing archive revision.".into(),
                    };
                };
                let (reply, result) = oneshot::channel();
                self.wake_at(
                    id,
                    seen,
                    Cmd::Stash {
                        run_id,
                        key,
                        edit,
                        reply,
                    },
                );
                result
                    .await
                    .unwrap_or_else(|_| Err("Thread unavailable.".into()))
                    .map(|_| Reply::StashChanged)
            }
            Query::TextPage {
                id: item,
                ord,
                seq,
                page,
            } => self
                .store()
                .text_page(id.to_owned(), item, ord, seq, page)
                .await
                .map_err(|_| "Could not read this version of the message.".to_string()),
            Query::ResolveUploads { ids } => self
                .store()
                .resolve_uploads(id.to_owned(), ids)
                .await
                .map(|files| Reply::Uploads { files })
                .map_err(|_| "Could not locate restored uploads.".to_string()),
            Query::Related { section, before } => self
                .store()
                .related(id.to_string(), section, before)
                .await
                .map_err(|_| "Could not read earlier messages.".to_string()),
            Query::PromptPositions { before } => self
                .store()
                .prompt_positions(id.to_string(), before)
                .await
                .map_err(|_| "Could not locate earlier messages.".to_string()),
            Query::History { cursor } => self
                .store()
                .scrollback(id.to_string(), cursor)
                .await
                .map_err(|_| "Could not read the history page.".to_string()),
            Query::Retired => Err("This operation is no longer supported.".into()),
            Query::ReadThread { read } => self
                .store()
                .passages(id.to_owned(), read)
                .await
                .map(|messages| Reply::Passages { messages })
                .map_err(|_| "Could not read this thread.".to_string()),
            Query::RunHistory => self.ask(id, Cmd::RunHistory).await,
            Query::ForkPoint => self.ask(id, Cmd::ForkPoint).await,
            Query::Authorization { id: item } => {
                self.ask(id, |reply| Cmd::Authorization {
                    id: item.clone(),
                    reply,
                })
                .await
            }
            Query::Patch {
                id: item,
                ord,
                seq,
                patch,
            } => self
                .shared
                .store
                .body(id, item, ord, seq)
                .await
                .and_then(|body| match body {
                    weft_proto::ItemBody::Tool { mut diffs, .. }
                        if (patch as usize) < diffs.len() =>
                    {
                        Ok(Reply::Patch {
                            patch: diffs.swap_remove(patch as usize).patch,
                        })
                    }
                    _ => Err("This file is no longer available.".into()),
                }),
            Query::ReadFile {
                path,
                known,
                binary,
            } => workspace::read_file(cwd, &path, known, binary == Some(true)).await,
            Query::ListDir { path, known } => workspace::list_dir(cwd, &path, known).await,
            Query::OutsideGit { paths, end: None } => workspace::outside_git(cwd, paths).await,
            Query::OutsideGit {
                paths,
                end: Some(end),
            } => match self.ask(id, |reply| Cmd::RunDirectory(end, reply)).await {
                Ok(Some(dir)) => workspace::outside_git(&workspace::expand_home(&dir), paths).await,
                _ => Err("the previous run is unavailable".into()),
            },
            Query::NetChanges => workspace::net_changes(cwd, &self.data_dir).await,
            Query::GitStatus {
                reference,
                limit,
                target,
            } => {
                workspace::git_status(
                    cwd,
                    &self.shared.store,
                    reference.as_deref(),
                    limit,
                    target.as_deref(),
                )
                .await
            }
            Query::GitTree { commit, path } => workspace::git_tree(cwd, &commit, &path).await,
            Query::GitBlob { commit, path } => workspace::git_blob(cwd, &commit, &path).await,
            Query::Symbols { name, commit } => search::symbols(cwd, &name, commit.as_deref()).await,
            Query::Navigate {
                path,
                name,
                commit,
                revision,
                line,
                column,
                references,
            } => {
                crate::navigation::lookup(
                    cwd,
                    path,
                    name,
                    commit,
                    revision,
                    (line, column),
                    references,
                )
                .await
            }
            Query::GitDiff { path, commit, base } => {
                workspace::git_diff(
                    cwd,
                    &self.data_dir,
                    &path,
                    commit.as_deref(),
                    base.as_deref(),
                )
                .await
            }
            Query::GitShow { commit, base } => {
                workspace::git_show(cwd, &commit, base.as_deref()).await
            }
            Query::ReviewBranch {
                target,
                incremental,
            } => workspace::review::range(cwd, &self.shared.store, target, incremental)
                .await
                .map(|range| Reply::Comparison { range }),
            Query::CompleteReview { range } => {
                workspace::review::complete(cwd, &self.shared.store, range).await
            }
            Query::Search { text } => search::lines(cwd, &text).await,
            Query::Extensions
            | Query::Memory
            | Query::SetExtension { .. }
            | Query::ModelDefault => {
                let launch = match session::launch(&self.config.borrow(), id, false) {
                    Ok(launch) => launch,
                    Err(text) => return Reply::Failed { text },
                };
                match query {
                    Query::Extensions => agent::extensions(&launch).await,
                    Query::Memory => agent::memory(&launch).await,
                    Query::SetExtension { id, enabled } => {
                        agent::set_extension(&launch, &id, enabled).await
                    }
                    Query::ModelDefault => Ok(Reply::ModelDefault {
                        model: agent::default_model(&launch).await,
                    }),
                    _ => unreachable!(),
                }
            }
        };
        if reading
            && !self
                .config
                .borrow()
                .readable_session(id)
                .is_ok_and(|current| {
                    current.run_id == spec.run_id
                        && current.archive_revision == spec.archive_revision
                })
        {
            return Reply::Failed {
                text: "Thread changed. Reopen it and try again.".into(),
            };
        }
        result.unwrap_or_else(|text| Reply::Failed { text })
    }

    // Session startup settles interrupted turns and commits the changes
    // before processing commands. Never start a CLI or resume its queue.
    async fn prepare_snapshot(&self, ids: Vec<String>) -> anyhow::Result<()> {
        // A background child can still change the project or native
        // history even when the latest user item is already complete.
        let mut inspect: std::collections::HashSet<_> = {
            let live = self.live.lock().unwrap();
            ids.iter()
                .filter(|id| live.get(*id).is_some_and(|task| !task.commands.is_closed()))
                .cloned()
                .collect()
        };
        inspect.extend(self.shared.store.unfinished(ids).await?);
        for id in inspect {
            anyhow::ensure!(
                self.config.borrow().sessions.contains_key(&id),
                "session {id} is no longer available"
            );
            let (reply, answer) = oneshot::channel();
            let _ = self.task(&id).send((0, Cmd::SnapshotReady(reply)));
            anyhow::ensure!(
                answer.await?,
                "Wait for the active turn in session {id} to finish."
            );
        }
        Ok(())
    }

    /// Answers a question about this machine that is about no session.
    /// Paths are taken from the home directory.
    pub async fn machine(
        &self,
        query: MachineQuery,
        authorize: impl Fn() -> anyhow::Result<()> + Send + 'static,
    ) -> Reply {
        let installed = matches!(
            &query,
            MachineQuery::Archive {
                action: Transfer::Finish { .. },
                ..
            } | MachineQuery::ProjectTransfer {
                action: Transfer::Finish { .. },
                ..
            }
        );
        let snapshot = match &query {
            MachineQuery::Archive {
                action: Transfer::PrepareArchive { .. },
                ..
            } => Some(self.config.borrow().sessions.keys().cloned().collect()),
            MachineQuery::ProjectTransfer {
                action: Transfer::Prepare { .. },
                sessions,
                ..
            } => Some(sessions.iter().map(|s| s.source.clone()).collect()),
            _ => None,
        };
        if let Some(ids) = snapshot {
            if let Err(error) = authorize() {
                return Reply::Failed {
                    text: error.to_string(),
                };
            }
            if let Err(error) = self.prepare_snapshot(ids).await {
                return Reply::Failed {
                    text: error.to_string(),
                };
            }
        }
        let result = match query {
            MachineQuery::Usage {
                boundaries,
                project_id,
            } => self
                .shared
                .store
                .usage(self.config(), boundaries, project_id)
                .await
                .map_err(|_| "Could not read usage. Refresh and try again.".to_string()),
            MachineQuery::Worktrees { project_id } => {
                let config = self.config();
                match config.projects.iter().find(|p| p.id == project_id) {
                    Some(project) => worktree::choices(project, &config, None)
                        .await
                        .map(|(entries, restored)| Reply::Worktrees { entries, restored }),
                    None => Err("Unknown project.".into()),
                }
            }
            MachineQuery::Retired => Err("This operation is no longer supported.".into()),
            MachineQuery::Archive { index, action } => {
                self.transfers
                    .run(
                        self.config(),
                        action,
                        crate::transfer::Kind::Backup(index),
                        vec![],
                        authorize,
                    )
                    .await
            }
            MachineQuery::ProjectTransfer {
                peer,
                index,
                action,
                sessions,
            } => {
                self.transfers
                    .run(
                        self.config(),
                        action,
                        crate::transfer::Kind::Project { peer, index },
                        sessions,
                        authorize,
                    )
                    .await
            }
            MachineQuery::AccountQuota {
                cli,
                project_id,
                worktree_session,
                checkout,
            } => agent::quota::read(
                cli,
                &self.config(),
                project_id.as_deref(),
                worktree_session.as_deref(),
                checkout.as_ref(),
            )
            .await
            .map(|windows| Reply::AccountQuota { windows })
            .map_err(|_| "Could not read account limits.".to_string()),
            MachineQuery::Profiles { change } => self
                .profiles
                .apply(self.config(), change)
                .await
                .map_err(|e| e.to_string()),
            MachineQuery::HarnessConfig {
                cli,
                revision,
                text,
            } => crate::harness_config::access(cli, revision, text)
                .await
                .map_err(|error| error.to_string()),
            MachineQuery::Harness {
                cli,
                check,
                install,
                automatic,
            } => crate::harness::manage(
                &self.data_dir,
                cli,
                check,
                if install {
                    crate::harness::Install::Manual
                } else {
                    crate::harness::Install::None
                },
                automatic,
            )
            .await
            .map_err(|error| format!("{error:#}")),
            MachineQuery::UpdateServer { version } => {
                weft_common::release::update_running(&version)
                    .await
                    .map(|()| Reply::Updating)
            }
            MachineQuery::EnsureDirectory { path } => workspace::ensure_directory(&path)
                .await
                .map(|path| Reply::DirectoryReady { path }),
            MachineQuery::ListDir { path } => {
                let home = dirs::home_dir().unwrap_or_default();
                workspace::list_dir(&home, &path, None).await
            }
            MachineQuery::Titles { mut ids } => {
                if ids.len() > 256 {
                    Err("too many session titles".into())
                } else {
                    ids.retain(|id| self.available(id));
                    self.shared
                        .store
                        .titles(ids)
                        .await
                        .map(|titles| Reply::Titles { titles })
                        .map_err(|e| format!("cannot read titles: {e}"))
                }
            }
            MachineQuery::Previews { threads } => {
                if threads.len() > 64 {
                    Err("too many previews".into())
                } else {
                    let permitted = |config: &Config, thread: &weft_proto::ThreadRevision| {
                        config
                            .available_session(&thread.id, true)
                            .is_ok_and(|current| {
                                current.run_id == thread.run_id
                                    && current.archive_revision == thread.archive_seen
                            })
                    };
                    let config = self.config();
                    let mut allowed: Vec<_> = threads
                        .into_iter()
                        .filter(|t| permitted(&config, t))
                        .collect();
                    let ids = allowed.iter().map(|t| t.id.clone()).collect();
                    self.shared
                        .store
                        .previews(ids)
                        .await
                        .map(|mut items| {
                            let current = self.config();
                            if !Arc::ptr_eq(&config, &current) {
                                allowed.retain(|t| permitted(&current, t));
                                items.retain(|id, _| allowed.iter().any(|t| &t.id == id));
                            }
                            Reply::Previews { items }
                        })
                        .map_err(|_| "Could not read previews.".into())
                }
            }
            MachineQuery::Search { text } => match Needle::new(&text) {
                Some(needle) => self
                    .shared
                    .store
                    .search(needle)
                    .await
                    .map(|(mut hits, more)| {
                        hits.retain(|hit| self.available(&hit.session_id));
                        Reply::Messages { hits, more }
                    })
                    .map_err(|error| format!("cannot search the sessions: {error}")),
                None => Err("type two characters or more".to_string()),
            },
            MachineQuery::CliSessions {
                preset_id,
                cwd,
                text,
            } => self.cli_sessions(&preset_id, &cwd, text).await,
            MachineQuery::Excerpt {
                session_id,
                needs_input: true,
            } => self
                .ask(&session_id, Cmd::InputExcerpt)
                .await
                .map(|text| Reply::Excerpt { text }),
            MachineQuery::Excerpt { session_id, .. } => match self.known(&session_id).await {
                Ok(()) => self
                    .shared
                    .store
                    .excerpt(session_id)
                    .await
                    .map(|text| Reply::Excerpt { text })
                    .map_err(|_| "Could not read the last message.".to_string()),
                Err(error) => Err(error),
            },
        };
        if installed && result.is_ok() {
            let _ = self.shared.store.agenda.send(None);
        }
        result.unwrap_or_else(|text| Reply::Failed { text })
    }

    /// The conversations the CLI of preset `preset_id` keeps for `cwd` that it
    /// did not begin for a session of Weft.
    async fn cli_sessions(
        &self,
        preset_id: &str,
        cwd: &str,
        text: String,
    ) -> Result<Reply, String> {
        let launch = session::preset_launch(&self.config.borrow(), preset_id, cwd, None)?;
        let (sessions, more) = agent::cli_sessions(&launch, text).await?;
        Ok(Reply::CliSessions { sessions, more })
    }

    /// Sends a command that only matters to a session whose task is
    /// running.
    pub fn tell(&self, id: &str, seen: u64, cmd: Cmd) {
        let issued = self.config.borrow().issued(id).min(seen);
        if let Some(task) = self.live.lock().unwrap().get(id) {
            let _ = task.commands.send((issued, cmd));
        }
    }

    pub fn interrupt(&self, id: &str, stop: session::Stop) {
        if let Err(reason) = self
            .config
            .borrow()
            .available_at(id, stop.archive_seen, false)
        {
            let _ = stop.reply.send(Err(reason.into()));
        } else if let Some(task) = self.live.lock().unwrap().get(id) {
            let _ = task.stops.send(stop);
        }
    }

    /// Sends a command to a session, starting its task if needed.
    pub fn wake(&self, id: &str, cmd: Cmd) {
        self.route_message(id, cmd);
    }

    pub fn route_message(&self, id: &str, cmd: Cmd) -> bool {
        self.wake_at(id, u64::MAX, cmd)
    }

    /// Keep the sender's boundary until the serialized writer actually runs the
    /// command. A thread may be archived and restored while the command waits.
    pub fn wake_at(&self, id: &str, seen: u64, cmd: Cmd) -> bool {
        let config = self.config();
        if !config.sessions.contains_key(id) {
            return false;
        }
        match self.task(id).send((config.issued(id).min(seen), cmd)) {
            Ok(()) => true,
            Err(closed) => self.task(id).send(closed.0).is_ok(),
        }
    }

    /// Sends a command and waits for its answer, starting the session task if
    /// needed. A task can end between the lookup and the send, hence the
    /// second attempt.
    async fn ask<T>(
        &self,
        id: &str,
        make: impl Fn(oneshot::Sender<T>) -> Cmd,
    ) -> Result<T, String> {
        let issued = self.config.borrow().issued(id);
        for attempt in 0..2 {
            let (reply, answer) = oneshot::channel();
            let cmd = make(reply);
            if attempt == 0 {
                self.known(id).await?;
            }
            if self.task(id).send((issued, cmd)).is_ok() {
                if let Ok(value) = answer.await {
                    return Ok(value);
                }
            }
        }
        Err("the session could not be loaded".to_string())
    }

    /// A client can hear of a creation, restore or access grant first.
    async fn known(&self, id: &str) -> Result<(), String> {
        let mut config = self.config.subscribe();
        let ready = config.wait_for(|config| config.sessions.contains_key(id));
        let _ = tokio::time::timeout(NEW_SESSION_WAIT, ready).await;
        self.config
            .borrow()
            .readable_session(id)
            .map(|_| ())
            .map_err(String::from)
    }

    fn available(&self, id: &str) -> bool {
        self.config.borrow().sessions.contains_key(id)
    }

    pub(crate) fn needs_archive_check(&self, id: &str, serial: u64) -> bool {
        serial != 0
            && self
                .live
                .lock()
                .unwrap()
                .get(id)
                .is_none_or(|task| task.checked.load(std::sync::atomic::Ordering::Relaxed) < serial)
    }

    pub(crate) async fn check_archives(&self, id: &str) {
        let (reply, done) = oneshot::channel();
        let _ = self.task(id).send((0, Cmd::SnapshotReady(reply)));
        let _ = done.await;
    }

    fn task(&self, id: &str) -> mpsc::UnboundedSender<(u64, Cmd)> {
        let mut live = self.live.lock().unwrap();
        if let Some(task) = live.get(id).filter(|task| !task.commands.is_closed()) {
            return task.commands.clone();
        }
        let checked = live
            .get(id)
            .map(|task| task.checked.clone())
            .unwrap_or_default();
        let task = session::spawn(id.to_string(), self.shared.clone(), checked);
        let commands = task.commands.clone();
        live.insert(id.to_string(), task);
        commands
    }
}

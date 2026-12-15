//! The sessions of this machine: starts a session task on demand and applies
//! what the hub says should exist.

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use tokio::sync::{mpsc, oneshot, watch};
use weft_proto::{Attachment, Bot, Exit, Item, MachineQuery, Provider, Query, Reply, SessionSpec};

use crate::agent;
use crate::search::{self, Needle};
use crate::session::{self, Cmd, Config, Opened, Shared, Status};
use crate::store::{Meta, Points, Store};
use crate::terminal::Terminals;
use crate::uploads::Uploads;
use crate::workspace;
use crate::worktree;

/// How long a request may wait for the daemon's view of the Hub to catch up.
const NEW_SESSION_WAIT: Duration = Duration::from_secs(3);

pub struct Node {
    shared: Shared,
    uploads: Uploads,
    transfers: crate::transfer::Transfers,
    profiles: crate::profiles::Profiles,
    data_dir: PathBuf,
    /// See `Config::door`.
    door: String,
    pub terminals: Arc<Terminals>,
    config: watch::Sender<Arc<Config>>,
    /// Running session tasks. A task ends on its own when idle, so an entry
    /// may be closed; it is replaced on next use.
    live: Mutex<HashMap<String, mpsc::UnboundedSender<Cmd>>>,
}

impl Node {
    pub fn new(
        store: Store,
        uploads: Uploads,
        profiles: crate::profiles::Profiles,
        data_dir: PathBuf,
        door: String,
        status: mpsc::UnboundedSender<Status>,
    ) -> Self {
        let (config, receiver) = watch::channel(Arc::new(Config::default()));
        Self {
            shared: Shared {
                store,
                config: receiver,
                status,
            },
            uploads,
            profiles,
            transfers: crate::transfer::Transfers::default(),
            data_dir,
            door,
            terminals: Arc::default(),
            config,
            live: Mutex::new(HashMap::new()),
        }
    }

    pub async fn apply_config(
        &self,
        room: &str,
        deletions: (u64, Vec<String>),
        bots: Vec<Bot>,
        sessions: Vec<SessionSpec>,
        provider: Option<Provider>,
        via: Option<Exit>,
    ) {
        let next = Arc::new(Config {
            bots: bots.into_iter().map(|bot| (bot.id.clone(), bot)).collect(),
            sessions: sessions
                .into_iter()
                .map(|spec| (spec.id.clone(), spec))
                .collect(),
            provider,
            profiles: self.profiles.clone(),
            via,
            door: self.door.clone(),
            data_dir: self.data_dir.clone(),
        });
        let previous = self.config.send_replace(next.clone());
        let (generation, purged) = deletions;
        let path = self.data_dir.join(format!("sessions-{room}.json"));
        let restored = tokio::fs::read(&path).await.ok().and_then(|bytes| {
            serde_json::from_slice::<(u64, HashMap<String, SessionSpec>)>(&bytes).ok()
        });
        let (epoch, mut remembered) =
            restored.unwrap_or_else(|| (generation, previous.sessions.clone()));
        if epoch == generation && remembered == next.sessions {
            return;
        }
        remembered.extend(next.sessions.clone());
        if epoch == generation {
            let mut removed = Vec::new();
            for id in purged {
                if next.sessions.contains_key(&id) || !remembered.contains_key(&id) {
                    continue;
                }
                let task = self.live.lock().unwrap().remove(&id);
                if let Some(task) = task {
                    task.closed().await;
                }
                if let Err(error) = self.shared.store.delete(&id).await {
                    tracing::warn!(%error, "could not remove session");
                    continue;
                }
                if let Some(spec) = remembered.remove(&id) {
                    removed.push(spec);
                }
            }
            for spec in removed {
                if let Some(branch) = spec.worktree {
                    let others = remembered
                        .values()
                        .map(|other| workspace::expand_home(&other.cwd))
                        .collect();
                    tokio::spawn(worktree::remove(
                        workspace::expand_home(&spec.cwd),
                        branch,
                        others,
                    ));
                }
            }
        }
        let temp = path.with_extension("tmp");
        if let Ok(bytes) = serde_json::to_vec(&(generation, remembered)) {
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

    /// What the hub last told this machine.
    pub fn config(&self) -> Arc<Config> {
        self.config.borrow().clone()
    }

    /// Ids of the sessions the hub listed.
    pub fn session_ids(&self) -> Vec<String> {
        self.config.borrow().sessions.keys().cloned().collect()
    }

    /// Subscribes to a session; see `Cmd::Open`.
    pub async fn open(&self, id: &str, after: u64) -> Result<Opened, String> {
        self.ask(id, |reply| Cmd::Open { after, reply }).await
    }

    /// Starts a turn, or queues the prompt behind the running one; see
    /// `ClientToDaemon::Prompt` for `key`. Fails when the agent cannot
    /// start, or when an attachment is not a file the daemon was handed.
    pub async fn prompt(
        &self,
        id: &str,
        text: &str,
        attachments: &[Attachment],
        key: Option<String>,
        interrupt_turn: Option<String>,
    ) -> Result<(), String> {
        self.uploads.check(attachments).await?;
        self.ask(id, |reply| Cmd::Prompt {
            text: text.to_string(),
            attachments: attachments.to_vec(),
            key: key.clone(),
            interrupt_turn: interrupt_turn.clone(),
            reply,
        })
        .await?
    }

    /// Stores a copy of session `source` under the id `target`; see
    /// `Cmd::Copy`.
    pub async fn copy(
        &self,
        source: &str,
        target: &str,
        through: Option<(u32, u32)>,
    ) -> Result<(), String> {
        let target = target.to_string();
        self.ask(source, |reply| Cmd::Copy {
            through,
            target: target.clone(),
            reply,
        })
        .await?
    }

    /// Stores what the CLI of bot `bot_id` keeps of its own conversation
    /// `cli_session`, begun in `cwd`, as the session `target`: its items,
    /// and the conversation as the one the session's next turn goes on
    /// with.
    pub async fn import(
        &self,
        bot_id: &str,
        cwd: &str,
        cli_session: &str,
        target: String,
        title: String,
    ) -> Result<(), String> {
        let launch = session::bot_launch(&self.config.borrow(), bot_id, cwd)?;
        let read = agent::cli_session(&launch, cli_session).await?;
        let mut points = Points::new();
        let items: Vec<Item> = read
            .items
            .into_iter()
            .enumerate()
            .map(|(ord, kept)| {
                let ord = ord as u64;
                if let Some(point) = kept.point {
                    points.insert(ord, point);
                }
                Item {
                    id: format!("kept-{ord}"),
                    ord,
                    seq: ord + 1,
                    at: kept.at,
                    parent: None,
                    body: kept.body,
                }
            })
            .collect();
        let destination = tokio::fs::canonicalize(&launch.cwd)
            .await
            .unwrap_or(launch.cwd);
        let copy = read.cwd != destination;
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
        let meta = Meta {
            cli_session: (!copy).then(|| cli_session.to_owned()),
            origin: copy.then(|| agent::Origin {
                session: cli_session.to_owned(),
                at: read.end.clone(),
            }),
            mark: read.end,
            title,
            seq: items.len() as u64,
            ..Meta::default()
        };
        let (done, stored) = oneshot::channel();
        self.shared.store.import(target, items, points, meta, done);
        let lost = |_| "the conversation could not be stored".to_string();
        stored.await.map_err(lost)?
    }

    pub async fn save_draft(
        &self,
        id: &str,
        text: String,
        attachments: Vec<Attachment>,
        origin: String,
        base: String,
    ) -> Result<(), String> {
        self.uploads.check(&attachments).await?;
        self.wake(
            id,
            Cmd::Draft {
                text,
                attachments,
                origin,
                base,
            },
        );
        Ok(())
    }

    pub async fn edit_queued(
        &self,
        session: &str,
        previous: weft_proto::Queued,
        text: String,
        attachments: Vec<Attachment>,
        recall: Option<String>,
    ) -> Reply {
        if let Err(text) = self.uploads.check(&attachments).await {
            return Reply::Failed { text };
        }
        match self
            .ask(session, |reply| Cmd::EditQueued {
                previous: previous.clone(),
                text: text.clone(),
                attachments: attachments.clone(),
                recall: recall.clone(),
                reply,
            })
            .await
        {
            Ok(saved) => Reply::QueueEdited { saved },
            Err(text) => Reply::Failed { text },
        }
    }

    /// Goes back to before one of the user's messages; see `Cmd::Rewind`.
    pub async fn rewind(&self, id: &str, item_id: &str) -> Result<(), String> {
        self.ask(id, |reply| Cmd::Rewind {
            item_id: item_id.to_string(),
            reply,
        })
        .await?
    }

    /// Answers a client's query about a session's machine, from the session's
    /// working directory.
    pub async fn query(&self, id: &str, query: Query) -> Reply {
        let launch = session::launch(&self.config.borrow(), id, false);
        let launch = match launch {
            Ok(launch) => launch,
            Err(text) => return Reply::Failed { text },
        };
        let cwd = &launch.cwd;
        let result = match query {
            Query::ReadFile { path } => workspace::read_file(cwd, &path).await,
            Query::ListDir { path } => workspace::list_dir(cwd, &path).await,
            Query::Untracked { paths } => workspace::untracked_edits(cwd, paths).await,
            Query::NetChanges => workspace::net_changes(cwd, &self.data_dir).await,
            Query::GitStatus { reference, limit } => {
                workspace::git_status(cwd, reference.as_deref(), limit).await
            }
            Query::GitTree { commit, path } => workspace::git_tree(cwd, &commit, &path).await,
            Query::GitBlob { commit, path } => workspace::git_blob(cwd, &commit, &path).await,
            Query::Symbols { name, commit } => search::symbols(cwd, &name, commit.as_deref()).await,
            Query::Navigate {
                path,
                name,
                commit,
                line,
                column,
            } => crate::navigation::lookup(cwd, path, name, commit, line, column).await,
            Query::GitDiff { path } => workspace::git_diff(cwd, &self.data_dir, &path).await,
            Query::GitShow { commit } => workspace::git_show(cwd, &commit).await,
            Query::Extensions => agent::extensions(&launch).await,
            Query::Memory => agent::memory(&launch).await,
            Query::SetExtension { id, enabled } => {
                agent::set_extension(&launch, &id, enabled).await
            }
            Query::Put { name, data } => self.uploads.put(&name, &data).await,
            Query::Search { text } => search::lines(cwd, &text).await,
            Query::ModelDefault => Ok(Reply::ModelDefault {
                model: agent::default_model(&launch).await,
            }),
        };
        result.unwrap_or_else(|text| Reply::Failed { text })
    }

    /// Answers a question about this machine that is about no session.
    /// Paths are taken from the home directory.
    pub async fn machine(&self, query: MachineQuery) -> Reply {
        let result = match query {
            MachineQuery::Archive { action } => {
                self.transfers
                    .run(self.config(), action, crate::transfer::Kind::Backup, vec![])
                    .await
            }
            MachineQuery::ProjectHistory { action, sessions } => {
                self.transfers
                    .run(
                        self.config(),
                        action,
                        crate::transfer::Kind::History,
                        sessions,
                    )
                    .await
            }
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
            MachineQuery::ProjectTransfer { action } => {
                self.transfers
                    .run(self.config(), action, crate::transfer::Kind::Files, vec![])
                    .await
            }
            MachineQuery::Harness {
                cli,
                check,
                install,
                automatic,
            } => crate::harness::manage(&self.data_dir, cli, check, install, automatic)
                .await
                .map_err(|error| format!("{error:#}")),
            MachineQuery::UpdateServer { version } => {
                weft_common::release::update_running(&version)
                    .await
                    .map(|()| Reply::Updating)
            }
            MachineQuery::EnsureDirectory { path } => workspace::ensure_directory(&path).await,
            MachineQuery::ListDir { path } => {
                let home = dirs::home_dir().unwrap_or_default();
                workspace::list_dir(&home, &path).await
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
            MachineQuery::CliSessions { bot_id, cwd, text } => {
                self.cli_sessions(&bot_id, &cwd, text).await
            }
            MachineQuery::Excerpt { session_id } => self
                .ask(&session_id, |reply| Cmd::Excerpt { reply })
                .await
                .map(|text| Reply::Excerpt { text }),
        };
        result.unwrap_or_else(|text| Reply::Failed { text })
    }

    /// The conversations the CLI of bot `bot_id` keeps for `cwd` that it
    /// did not begin for a session of Weft.
    async fn cli_sessions(&self, bot_id: &str, cwd: &str, text: String) -> Result<Reply, String> {
        let launch = session::bot_launch(&self.config.borrow(), bot_id, cwd)?;
        let taken = self
            .shared
            .store
            .taken(self.config().sessions.keys().cloned().collect())
            .await;
        let taken = taken.map_err(|error| format!("cannot read the sessions: {error}"))?;
        let (sessions, more) = agent::cli_sessions(&launch, taken, text).await?;
        Ok(Reply::CliSessions { sessions, more })
    }

    /// Sends a command that only matters to a session whose task is
    /// running.
    pub fn tell(&self, id: &str, cmd: Cmd) {
        if !self.available(id) {
            return;
        }
        if let Some(task) = self.live.lock().unwrap().get(id) {
            let _ = task.send(cmd);
        }
    }

    /// Sends a command to a session, starting its task if needed.
    pub fn wake(&self, id: &str, cmd: Cmd) {
        if self.available(id) {
            let _ = self.task(id).send(cmd);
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
        for attempt in 0..2 {
            let (reply, answer) = oneshot::channel();
            let cmd = make(reply);
            if attempt == 0 {
                self.known(id, matches!(cmd, Cmd::Prompt { .. })).await?;
            }
            if self.task(id).send(cmd).is_ok() {
                if let Ok(value) = answer.await {
                    return Ok(value);
                }
            }
        }
        Err("the session could not be loaded".to_string())
    }

    /// A client can hear of a creation, restore or access grant first.
    /// A restricted session can already be opened while prompts wait for the grant.
    async fn known(&self, id: &str, require_access: bool) -> Result<(), String> {
        let mut config = self.config.subscribe();
        let ready = config.wait_for(|config| config.available_session(id, require_access).is_ok());
        let _ = tokio::time::timeout(NEW_SESSION_WAIT, ready).await;
        self.config
            .borrow()
            .available_session(id, require_access)
            .map(|_| ())
            .map_err(String::from)
    }

    fn available(&self, id: &str) -> bool {
        self.config.borrow().available_session(id, false).is_ok()
    }

    fn task(&self, id: &str) -> mpsc::UnboundedSender<Cmd> {
        let mut live = self.live.lock().unwrap();
        if let Some(task) = live.get(id).filter(|task| !task.is_closed()) {
            return task.clone();
        }
        let task = session::spawn(id.to_string(), self.shared.clone());
        live.insert(id.to_string(), task.clone());
        task
    }
}

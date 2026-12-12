//! The sessions of this machine: starts a session task on demand and applies
//! what the hub says should exist.

use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use tokio::sync::{mpsc, oneshot, watch};
use weft_proto::{Bot, Provider, Query, Reply, SessionSpec};

use crate::agent;
use crate::session::{self, Cmd, Config, Opened, Shared, Status};
use crate::store::Store;
use crate::workspace;
use crate::worktree;

/// How long a request for a session the hub has not listed yet may wait.
const NEW_SESSION_WAIT: Duration = Duration::from_secs(3);

pub struct Node {
    shared: Shared,
    config: watch::Sender<Arc<Config>>,
    /// Running session tasks. A task ends on its own when idle, so an entry
    /// may be closed; it is replaced on next use.
    live: Mutex<HashMap<String, mpsc::UnboundedSender<Cmd>>>,
}

impl Node {
    pub fn new(store: Store, status: mpsc::UnboundedSender<Status>) -> Self {
        let (config, receiver) = watch::channel(Arc::new(Config::default()));
        Self {
            shared: Shared {
                store,
                config: receiver,
                status,
            },
            config,
            live: Mutex::new(HashMap::new()),
        }
    }

    /// Replaces the configuration with what the hub sent. Sessions that were
    /// known and are no longer listed have been deleted: their data goes too,
    /// and so does a worktree that was made for one, if it is clean.
    /// Stored sessions the hub never listed in this run are left alone, so
    /// pointing the daemon at another hub cannot wipe history.
    pub fn apply_config(
        &self,
        bots: Vec<Bot>,
        sessions: Vec<SessionSpec>,
        provider: Option<Provider>,
    ) {
        let next = Arc::new(Config {
            bots: bots.into_iter().map(|bot| (bot.id.clone(), bot)).collect(),
            sessions: sessions
                .into_iter()
                .map(|spec| (spec.id.clone(), spec))
                .collect(),
            provider,
        });
        let previous = self.config.send_replace(next.clone());
        let mut live = self.live.lock().unwrap();
        for (id, spec) in previous
            .sessions
            .iter()
            .filter(|(id, _)| !next.sessions.contains_key(*id))
        {
            // A running task sees the change, stops and deletes as well.
            live.remove(id);
            self.shared.store.delete(id);
            if let Some(branch) = &spec.worktree {
                let others = next
                    .sessions
                    .values()
                    .map(|other| workspace::expand_home(&other.cwd))
                    .collect();
                let cwd = workspace::expand_home(&spec.cwd);
                tokio::spawn(worktree::remove(cwd, branch.clone(), others));
            }
        }
    }

    /// Ids of the sessions the hub listed.
    pub fn session_ids(&self) -> Vec<String> {
        self.config.borrow().sessions.keys().cloned().collect()
    }

    /// Subscribes to a session; see `Cmd::Open`.
    pub async fn open(&self, id: &str, after: u64) -> Result<Opened, String> {
        self.ask(id, |reply| Cmd::Open { after, reply }).await
    }

    /// Starts a turn, or queues the prompt behind the running one. Fails
    /// when the agent cannot start.
    pub async fn prompt(&self, id: &str, text: &str) -> Result<(), String> {
        self.ask(id, |reply| Cmd::Prompt {
            text: text.to_string(),
            reply,
        })
        .await?
    }

    pub fn interrupt(&self, id: &str) {
        self.tell(id, Cmd::Interrupt);
    }

    pub fn permission(&self, id: &str, item_id: String, option_id: String) {
        self.tell(id, Cmd::Permission { item_id, option_id });
    }

    pub fn answer(&self, id: &str, item_id: String, answers: Vec<String>) {
        self.tell(id, Cmd::Answer { item_id, answers });
    }

    pub fn unqueue(&self, id: &str, queued_id: String) {
        self.tell(id, Cmd::Unqueue { id: queued_id });
    }

    /// Sends a queued prompt at once. The queue outlives the session task,
    /// so the task is started when needed.
    pub fn send_now(&self, id: &str, queued_id: String) {
        let _ = self.task(id).send(Cmd::SendNow { id: queued_id });
    }

    pub fn draft(&self, id: &str, text: String, origin: String) {
        self.tell(id, Cmd::Draft { text, origin });
    }

    pub fn side(&self, id: &str, text: String) {
        self.tell(id, Cmd::Side { text });
    }

    pub fn dismiss_side(&self, id: &str) {
        self.tell(id, Cmd::DismissSide);
    }

    /// Stores a copy of session `source` under the id `target`; see
    /// `Cmd::Copy`.
    pub async fn copy(&self, source: &str, target: &str) -> Result<(), String> {
        let target = target.to_string();
        self.ask(source, |reply| Cmd::Copy {
            target: target.clone(),
            reply,
        })
        .await?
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
        let launch = session::launch(&self.config.borrow(), id);
        let launch = match launch {
            Ok(launch) => launch,
            Err(text) => return Reply::Failed { text },
        };
        let cwd = &launch.cwd;
        let result = match query {
            Query::ReadFile { path } => workspace::read_file(cwd, &path).await,
            Query::ListDir { path } => workspace::list_dir(cwd, &path).await,
            Query::GitStatus => workspace::git_status(cwd).await,
            Query::GitDiff { path } => workspace::git_diff(cwd, &path).await,
            Query::GitShow { commit } => workspace::git_show(cwd, &commit).await,
            Query::Extensions => agent::extensions(&launch).await,
            Query::SetExtension { id, enabled } => {
                agent::set_extension(&launch, &id, enabled).await
            }
        };
        result.unwrap_or_else(|text| Reply::Failed { text })
    }

    /// Sends a command that only matters to a session that is running.
    fn tell(&self, id: &str, cmd: Cmd) {
        if let Some(task) = self.live.lock().unwrap().get(id) {
            let _ = task.send(cmd);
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
        self.known(id).await?;
        for _ in 0..2 {
            let (reply, answer) = oneshot::channel();
            if self.task(id).send(make(reply)).is_ok() {
                if let Ok(value) = answer.await {
                    return Ok(value);
                }
            }
        }
        Err("the session could not be loaded".to_string())
    }

    /// Checks that the hub listed the session. A client learns of a new
    /// session from the hub at the same moment this daemon does and may ask
    /// for it first, so an unknown session gets a moment to arrive.
    async fn known(&self, id: &str) -> Result<(), String> {
        let mut config = self.config.subscribe();
        let listed = config.wait_for(|config| config.sessions.contains_key(id));
        let found = matches!(
            tokio::time::timeout(NEW_SESSION_WAIT, listed).await,
            Ok(Ok(_))
        );
        found
            .then_some(())
            .ok_or_else(|| "unknown session".to_string())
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

//! The sessions of this machine: starts a session task on demand and applies
//! what the hub says should exist.

use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use tokio::sync::{mpsc, oneshot, watch};
use weft_proto::{Bot, Provider, SessionSpec};

use crate::session::{self, Cmd, Config, Opened, Shared, Status};
use crate::store::Store;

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
    /// known and are no longer listed have been deleted: their data goes too.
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
                .map(|spec| (spec.id, spec.bot_id))
                .collect(),
            provider,
        });
        let previous = self.config.send_replace(next.clone());
        let mut live = self.live.lock().unwrap();
        for id in previous
            .sessions
            .keys()
            .filter(|id| !next.sessions.contains_key(*id))
        {
            // A running task sees the change, stops and deletes as well.
            live.remove(id);
            self.shared.store.delete(id);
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

    /// Starts a turn. Fails when one is running or the agent cannot start.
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

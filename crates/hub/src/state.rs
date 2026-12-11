//! In-memory hub state. Every change is applied here first, written to the
//! store, pushed to the affected daemon and broadcast to all clients.

use std::collections::HashMap;
use std::sync::{Arc, Mutex};

use tokio::sync::{broadcast, mpsc};
use weft_common::new_id;
use weft_proto::{
    now, Bot, BotInput, ClientToHub, HubToClient, HubToDaemon, Machine, Provider, ProviderView,
    Session, SessionSpec, SessionState,
};

use crate::models;
use crate::store::{Store, BOTS, MACHINES, SESSIONS, SETTINGS};

type Reply = mpsc::UnboundedSender<HubToClient>;

pub struct Hub {
    store: Store,
    token: String,
    inner: Mutex<Inner>,
    changes: broadcast::Sender<Arc<HubToClient>>,
}

#[derive(Default)]
struct Inner {
    machines: HashMap<String, Machine>,
    bots: HashMap<String, Bot>,
    sessions: HashMap<String, Session>,
    provider: Option<Provider>,
    /// Connected daemons by machine id, each with the id of its connection.
    daemons: HashMap<String, (u64, mpsc::UnboundedSender<HubToDaemon>)>,
    next_link: u64,
}

impl Hub {
    pub fn load(store: Store) -> anyhow::Result<Self> {
        let token = match store.get::<String>(SETTINGS, "token")? {
            Some(token) => token,
            None => {
                // Two ids: 244 random bits.
                let token = format!("{}{}", new_id(), new_id());
                store.put_now(SETTINGS, "token", &token)?;
                token
            }
        };
        let mut inner = Inner {
            provider: store.get(SETTINGS, "provider")?,
            ..Inner::default()
        };
        for mut machine in store.load::<Machine>(MACHINES)? {
            machine.online = false;
            inner.machines.insert(machine.id.clone(), machine);
        }
        for bot in store.load::<Bot>(BOTS)? {
            inner.bots.insert(bot.id.clone(), bot);
        }
        for mut session in store.load::<Session>(SESSIONS)? {
            // No daemon is connected yet, so nothing is running.
            if session.state != SessionState::Error {
                session.state = SessionState::Idle;
            }
            inner.sessions.insert(session.id.clone(), session);
        }
        Ok(Self {
            store,
            token,
            inner: Mutex::new(inner),
            changes: broadcast::channel(256).0,
        })
    }

    /// The token clients and daemons join with.
    pub fn token(&self) -> &str {
        &self.token
    }

    /// Returns the full state and a receiver for every change after it.
    pub fn subscribe(&self) -> (HubToClient, broadcast::Receiver<Arc<HubToClient>>) {
        let inner = self.inner.lock().unwrap();
        // Subscribing under the lock means no change falls between the two.
        let changes = self.changes.subscribe();
        let mut machines: Vec<_> = inner.machines.values().cloned().collect();
        machines.sort_by(|a, b| a.name.cmp(&b.name));
        let mut bots: Vec<_> = inner.bots.values().cloned().collect();
        bots.sort_by_key(|b| b.created_at);
        let mut sessions: Vec<_> = inner.sessions.values().cloned().collect();
        sessions.sort_by_key(|s| s.created_at);
        let snapshot = HubToClient::Snapshot {
            machines,
            bots,
            sessions,
            provider: view(&inner.provider),
        };
        (snapshot, changes)
    }

    pub fn handle_client(self: &Arc<Self>, msg: ClientToHub, reply: &Reply) {
        let result = match msg {
            ClientToHub::Hello { .. } => Ok(()),
            ClientToHub::Ping => {
                let _ = reply.send(HubToClient::Pong);
                Ok(())
            }
            ClientToHub::SaveBot { bot } => self.save_bot(bot),
            ClientToHub::DeleteBot { id } => {
                self.delete_bot(&id);
                Ok(())
            }
            ClientToHub::CreateSession { request_id, bot_id } => {
                self.create_session(bot_id).map(|session_id| {
                    let _ = reply.send(HubToClient::SessionCreated {
                        request_id,
                        session_id,
                    });
                })
            }
            ClientToHub::RenameSession { id, title } => {
                self.update_session(&id, |s| s.title = title.trim().to_string());
                Ok(())
            }
            ClientToHub::MarkRead { id } => {
                self.update_session(&id, |s| s.unread = false);
                Ok(())
            }
            ClientToHub::DeleteSession { id } => {
                self.delete_session(&id);
                Ok(())
            }
            ClientToHub::SetProvider { base_url, api_key } => {
                self.set_provider(base_url, api_key);
                Ok(())
            }
            ClientToHub::ListModels { request_id } => {
                self.list_models(request_id, reply.clone());
                Ok(())
            }
        };
        if let Err(text) = result {
            let _ = reply.send(HubToClient::Error {
                text: text.to_string(),
            });
        }
    }

    /// Registers a daemon connection and returns its id.
    pub fn daemon_connected(
        &self,
        machine: Machine,
        tx: mpsc::UnboundedSender<HubToDaemon>,
    ) -> u64 {
        let mut inner = self.inner.lock().unwrap();
        inner.next_link += 1;
        let link = inner.next_link;
        // A reconnect replaces the old connection; dropping its sender ends it.
        inner.daemons.insert(machine.id.clone(), (link, tx));
        self.store.put(MACHINES, &machine.id, &machine);
        inner.machines.insert(machine.id.clone(), machine.clone());
        self.push_config(&inner, &machine.id);
        self.emit(HubToClient::MachineChanged { machine });
        link
    }

    pub fn daemon_disconnected(&self, machine_id: &str, link: u64) {
        let mut inner = self.inner.lock().unwrap();
        // A newer connection for the same machine may already be in place.
        if inner.daemons.get(machine_id).map(|(id, _)| *id) != Some(link) {
            return;
        }
        inner.daemons.remove(machine_id);
        if let Some(machine) = inner.machines.get_mut(machine_id) {
            machine.online = false;
            let machine = machine.clone();
            self.emit(HubToClient::MachineChanged { machine });
        }
    }

    /// Applies a status report from a daemon.
    pub fn session_status(
        &self,
        machine_id: &str,
        id: &str,
        state: SessionState,
        title: Option<String>,
    ) {
        {
            let inner = self.inner.lock().unwrap();
            let owner = inner
                .sessions
                .get(id)
                .and_then(|s| inner.bots.get(&s.bot_id))
                .map(|b| b.machine_id.as_str());
            if owner != Some(machine_id) {
                return;
            }
        }
        self.update_session(id, |s| {
            if s.state != state {
                // A turn that ends, fails or stops to ask is worth a look. A
                // daemon that reconnects and reports idle is not.
                let was_busy = matches!(s.state, SessionState::Running | SessionState::NeedsInput);
                let needs_look = matches!(state, SessionState::NeedsInput | SessionState::Error);
                if needs_look || (was_busy && state == SessionState::Idle) {
                    s.unread = true;
                }
                s.state = state;
                s.updated_at = now();
            }
            if let Some(title) = title {
                s.title = title;
            }
        });
    }

    /// Creates a bot, or changes the one `input.id` names.
    fn save_bot(&self, input: BotInput) -> Result<(), &'static str> {
        let mut inner = self.inner.lock().unwrap();
        if !inner.machines.contains_key(&input.machine_id) {
            return Err("unknown machine");
        }
        let existing = input.id.as_ref().and_then(|id| inner.bots.get(id));
        let bot = Bot {
            id: existing.map(|b| b.id.clone()).unwrap_or_else(new_id),
            name: input.name,
            // A bot's sessions live on its machine, in its CLI's format, so
            // neither can change after creation.
            machine_id: existing
                .map(|b| b.machine_id.clone())
                .unwrap_or(input.machine_id),
            cli: existing.map(|b| b.cli).unwrap_or(input.cli),
            cwd: input.cwd,
            model: input.model.filter(|m| !m.trim().is_empty()),
            permission: input.permission,
            env: input.env,
            created_at: existing.map(|b| b.created_at).unwrap_or_else(now),
        };
        self.store.put(BOTS, &bot.id, &bot);
        inner.bots.insert(bot.id.clone(), bot.clone());
        self.push_config(&inner, &bot.machine_id);
        self.emit(HubToClient::BotChanged { bot });
        Ok(())
    }

    /// Deletes a bot and its sessions.
    fn delete_bot(&self, id: &str) {
        let mut inner = self.inner.lock().unwrap();
        let Some(bot) = inner.bots.remove(id) else {
            return;
        };
        self.store.delete(BOTS, id);
        let gone: Vec<String> = inner
            .sessions
            .values()
            .filter(|s| s.bot_id == id)
            .map(|s| s.id.clone())
            .collect();
        for session_id in gone {
            inner.sessions.remove(&session_id);
            self.store.delete(SESSIONS, &session_id);
            self.emit(HubToClient::SessionDeleted { id: session_id });
        }
        self.push_config(&inner, &bot.machine_id);
        self.emit(HubToClient::BotDeleted { id: id.to_string() });
    }

    /// Creates an empty session for a bot and returns its id.
    fn create_session(&self, bot_id: String) -> Result<String, &'static str> {
        let mut inner = self.inner.lock().unwrap();
        let machine_id = inner
            .bots
            .get(&bot_id)
            .map(|b| b.machine_id.clone())
            .ok_or("unknown bot")?;
        let session = Session {
            id: new_id(),
            bot_id,
            title: String::new(),
            state: SessionState::Idle,
            unread: false,
            created_at: now(),
            updated_at: now(),
        };
        let id = session.id.clone();
        self.store.put(SESSIONS, &id, &session);
        inner.sessions.insert(id.clone(), session.clone());
        self.push_config(&inner, &machine_id);
        self.emit(HubToClient::SessionChanged { session });
        Ok(id)
    }

    fn delete_session(&self, id: &str) {
        let mut inner = self.inner.lock().unwrap();
        let Some(session) = inner.sessions.remove(id) else {
            return;
        };
        self.store.delete(SESSIONS, id);
        if let Some(machine_id) = inner
            .bots
            .get(&session.bot_id)
            .map(|b| b.machine_id.clone())
        {
            self.push_config(&inner, &machine_id);
        }
        self.emit(HubToClient::SessionDeleted { id: id.to_string() });
    }

    /// Sets the provider. An empty address removes it; no key keeps the one
    /// already stored.
    fn set_provider(&self, base_url: String, api_key: Option<String>) {
        let mut inner = self.inner.lock().unwrap();
        let base_url = base_url.trim().to_string();
        let api_key = api_key
            .map(|k| k.trim().to_string())
            .filter(|k| !k.is_empty())
            .or_else(|| inner.provider.as_ref().map(|p| p.api_key.clone()))
            .unwrap_or_default();
        inner.provider = (!base_url.is_empty()).then_some(Provider { base_url, api_key });
        match &inner.provider {
            Some(provider) => self.store.put(SETTINGS, "provider", provider),
            None => self.store.delete(SETTINGS, "provider"),
        }
        for machine_id in inner.daemons.keys() {
            self.push_config(&inner, machine_id);
        }
        self.emit(HubToClient::ProviderChanged {
            provider: view(&inner.provider),
        });
    }

    /// Asks the provider for its models and answers `reply` when it has.
    fn list_models(&self, request_id: String, reply: Reply) {
        let provider = self.inner.lock().unwrap().provider.clone();
        tokio::spawn(async move {
            let (models, error) = match provider {
                None => (Vec::new(), Some("no provider is set".to_string())),
                Some(provider) => match models::list(&provider).await {
                    Ok(models) => (models, None),
                    Err(err) => (Vec::new(), Some(format!("{err:#}"))),
                },
            };
            let _ = reply.send(HubToClient::Models {
                request_id,
                models,
                error,
            });
        });
    }

    fn update_session(&self, id: &str, change: impl FnOnce(&mut Session)) {
        let mut inner = self.inner.lock().unwrap();
        let Some(session) = inner.sessions.get_mut(id) else {
            return;
        };
        let before = (
            session.title.clone(),
            session.state,
            session.unread,
            session.updated_at,
        );
        change(session);
        let after = (
            session.title.clone(),
            session.state,
            session.unread,
            session.updated_at,
        );
        if before == after {
            return;
        }
        let session = session.clone();
        self.store.put(SESSIONS, &session.id, &session);
        self.emit(HubToClient::SessionChanged { session });
    }

    /// Sends a machine everything it should know.
    fn push_config(&self, inner: &Inner, machine_id: &str) {
        let Some((_, tx)) = inner.daemons.get(machine_id) else {
            return;
        };
        let bots: Vec<Bot> = inner
            .bots
            .values()
            .filter(|b| b.machine_id == machine_id)
            .cloned()
            .collect();
        let sessions = inner
            .sessions
            .values()
            .filter(|s| bots.iter().any(|b| b.id == s.bot_id))
            .map(|s| SessionSpec {
                id: s.id.clone(),
                bot_id: s.bot_id.clone(),
            })
            .collect();
        let _ = tx.send(HubToDaemon::Config {
            bots,
            sessions,
            provider: inner.provider.clone(),
        });
    }

    fn emit(&self, msg: HubToClient) {
        // An error only means no client is connected.
        let _ = self.changes.send(Arc::new(msg));
    }
}

fn view(provider: &Option<Provider>) -> ProviderView {
    match provider {
        Some(p) => ProviderView {
            base_url: p.base_url.clone(),
            key_set: !p.api_key.is_empty(),
        },
        None => ProviderView::default(),
    }
}

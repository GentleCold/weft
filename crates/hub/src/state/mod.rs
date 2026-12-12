//! In-memory hub state. Every change is applied here first, written to the
//! store, pushed to the affected daemon and broadcast to all clients.

mod notices;
mod release;
mod sessions;

use std::collections::HashMap;
use std::sync::{Arc, Mutex};

use anyhow::Context;
use tokio::sync::{broadcast, mpsc};
use tokio::time::Instant;
use weft_common::new_id;
use weft_common::relay::Meeting;
use weft_proto::{
    now, Bot, BotInput, ClientToHub, HubToClient, HubToDaemon, Machine, Provider, ProviderView,
    Session, SessionSpec, SessionState, AVATARS,
};

use self::sessions::{abandon, Waiting};
use crate::models;
use crate::pairing;
use crate::store::{Store, BOTS, MACHINES, SESSIONS, SETTINGS};

type Reply = mpsc::UnboundedSender<HubToClient>;

pub struct Hub {
    store: Store,
    token: String,
    /// The relay the hub listens in and its room there; none until the hub
    /// has been started with a relay once.
    meeting: Option<Meeting>,
    inner: Mutex<Inner>,
    changes: broadcast::Sender<Arc<HubToClient>>,
}

#[derive(Default)]
struct Inner {
    machines: HashMap<String, Machine>,
    bots: HashMap<String, Bot>,
    sessions: HashMap<String, Session>,
    provider: Option<Provider>,
    /// Where a notice is posted when the user is at no device.
    push: Option<String>,
    /// The version of the newest release the hub has learnt of, and when
    /// it last asked.
    release: Option<String>,
    release_asked: Option<Instant>,
    /// Counts the state changes daemons report, and says which one each
    /// session saw last. A notice is about one of them and is dropped when
    /// the session has changed again.
    events: u64,
    last_event: HashMap<String, u64>,
    /// Connected clients by the id of their connection.
    clients: HashMap<u64, Client>,
    /// Connected daemons by machine id, each with the id of its connection.
    daemons: HashMap<String, (u64, mpsc::UnboundedSender<HubToDaemon>)>,
    /// The last id given to a connection, of a client or of a daemon.
    next_link: u64,
    /// Sessions that wait for their machine to make a worktree or to copy
    /// the session they fork, by the id of the request sent to it.
    waiting: HashMap<String, Waiting>,
}

/// A connected device.
struct Client {
    reply: Reply,
    /// Until when the user counts as being at it.
    present_until: Option<Instant>,
}

/// Gives the hub a new token, which shuts out whatever holds the old one.
pub fn new_token(store: &Store) -> anyhow::Result<String> {
    // Two ids: 244 random bits.
    let token = format!("{}{}", new_id(), new_id());
    store.put_now(SETTINGS, "token", &token)?;
    Ok(token)
}

impl Hub {
    pub fn load(store: Store) -> anyhow::Result<Self> {
        let token = match store.get::<String>(SETTINGS, "token")? {
            Some(token) => token,
            None => new_token(&store)?,
        };
        let relay = store.get::<String>(SETTINGS, "relay")?;
        let meeting = relay.map(|relay| Meeting::new(&relay, &token));
        let mut inner = Inner {
            provider: store.get(SETTINGS, "provider")?,
            push: store.get(SETTINGS, "push")?,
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
            meeting,
            inner: Mutex::new(inner),
            changes: broadcast::channel(256).0,
        })
    }

    /// The token clients and daemons join with.
    pub fn token(&self) -> &str {
        &self.token
    }

    /// The relay the hub listens in and its room there.
    pub fn meeting(&self) -> anyhow::Result<&Meeting> {
        self.meeting
            .as_ref()
            .context("this hub has no relay yet: start it with --relay <address of your relay>")
    }

    /// Uses up a pairing code. True when its secret was good.
    pub async fn redeem_pairing(&self, secret: String) -> bool {
        let store = self.store.clone();
        let redeemed = tokio::task::spawn_blocking(move || pairing::redeem(&store, &secret));
        matches!(redeemed.await, Ok(Ok(true)))
    }

    /// Makes a pairing code and answers `reply` with it.
    fn new_pairing(&self, request_id: String, reply: Reply) {
        let (store, meeting) = (self.store.clone(), self.meeting().cloned());
        tokio::task::spawn_blocking(move || {
            let made = meeting
                .and_then(|meeting| pairing::create(&store, &meeting))
                .and_then(|code| Ok((pairing::qr_rows(&code)?, code)));
            let _ = reply.send(match made {
                Ok((qr, code)) => HubToClient::PairingCode {
                    request_id,
                    code,
                    qr,
                    seconds: pairing::LIFETIME,
                    error: None,
                },
                Err(err) => HubToClient::PairingCode {
                    request_id,
                    code: String::new(),
                    qr: Vec::new(),
                    seconds: 0,
                    error: Some(format!("{err:#}")),
                },
            });
        });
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
            push: inner.push.clone().unwrap_or_default(),
        };
        (snapshot, changes)
    }

    /// Registers a client connection and returns its id. `reply` carries
    /// what is meant for this client alone.
    pub fn client_connected(&self, reply: Reply) -> u64 {
        let mut inner = self.inner.lock().unwrap();
        inner.next_link += 1;
        let id = inner.next_link;
        inner.clients.insert(
            id,
            Client {
                reply,
                present_until: None,
            },
        );
        id
    }

    pub fn client_disconnected(&self, id: u64) {
        self.inner.lock().unwrap().clients.remove(&id);
    }

    pub fn handle_client(self: &Arc<Self>, client: u64, msg: ClientToHub, reply: &Reply) {
        let result = match msg {
            ClientToHub::Hello { .. } | ClientToHub::Pair { .. } => Ok(()),
            ClientToHub::NewPairing { request_id } => {
                self.new_pairing(request_id, reply.clone());
                Ok(())
            }
            ClientToHub::Presence { present } => {
                self.presence(client, present);
                Ok(())
            }
            ClientToHub::SetPush { url } => self.set_push(url),
            ClientToHub::TestPush { request_id } => {
                self.test_push(request_id, reply.clone());
                Ok(())
            }
            ClientToHub::Ping => {
                let _ = reply.send(HubToClient::Pong);
                Ok(())
            }
            ClientToHub::SaveBot { bot } => self.save_bot(bot),
            ClientToHub::DeleteBot { id } => {
                self.delete_bot(&id);
                Ok(())
            }
            ClientToHub::CreateSession {
                request_id,
                bot_id,
                cwd,
                worktree,
            } => {
                self.create_session(request_id, bot_id, cwd, worktree, reply);
                Ok(())
            }
            ClientToHub::ForkSession { request_id, id } => {
                self.fork_session(request_id, &id, reply);
                Ok(())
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
        abandon(&mut inner, &machine.id);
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
        abandon(&mut inner, machine_id);
        if let Some(machine) = inner.machines.get_mut(machine_id) {
            machine.online = false;
            let machine = machine.clone();
            self.emit(HubToClient::MachineChanged { machine });
        }
    }

    /// Creates a bot, or changes the one `input.id` names.
    fn save_bot(&self, input: BotInput) -> Result<(), &'static str> {
        let mut inner = self.inner.lock().unwrap();
        if !inner.machines.contains_key(&input.machine_id) {
            return Err("unknown machine");
        }
        let existing = input.id.as_ref().and_then(|id| inner.bots.get(id));
        let avatar = input
            .avatar
            .filter(|avatar| *avatar < AVATARS)
            .or(existing.map(|b| b.avatar))
            .unwrap_or_else(|| spare_avatar(inner.bots.values()));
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
            avatar,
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
            inner.last_event.remove(&session_id);
            self.store.delete(SESSIONS, &session_id);
            self.emit(HubToClient::SessionDeleted { id: session_id });
        }
        self.push_config(&inner, &bot.machine_id);
        self.emit(HubToClient::BotDeleted { id: id.to_string() });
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
                cwd: s.cwd.clone(),
                worktree: s.worktree.clone(),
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

/// An avatar for a new bot: one of those the fewest bots wear, picked at
/// random, so bots stay easy to tell apart.
fn spare_avatar<'a>(bots: impl Iterator<Item = &'a Bot>) -> u8 {
    let mut worn = [0usize; AVATARS as usize];
    for bot in bots {
        worn[usize::from(bot.avatar % AVATARS)] += 1;
    }
    let least = worn.iter().copied().min().unwrap_or(0);
    let spare: Vec<u8> = (0..AVATARS)
        .filter(|avatar| worn[usize::from(*avatar)] == least)
        .collect();
    let roll = usize::from_str_radix(&new_id()[..8], 16).unwrap_or(0);
    spare[roll % spare.len()]
}

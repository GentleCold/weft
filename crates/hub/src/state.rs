//! In-memory hub state. Every change is applied here first, written to the
//! store, pushed to the affected daemon and broadcast to all clients.

use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use anyhow::Context;
use tokio::sync::{broadcast, mpsc};
use tokio::time::Instant;
use weft_common::new_id;
use weft_common::relay::Meeting;
use weft_common::{release, VERSION};
use weft_proto::{
    now, Bot, BotInput, ClientToHub, HubToClient, HubToDaemon, Machine, Provider, ProviderView,
    Session, SessionSpec, SessionState, AVATARS,
};

use crate::models;
use crate::pairing;
use crate::push::{self, Notice};
use crate::store::{Store, BOTS, MACHINES, SESSIONS, SETTINGS};

type Reply = mpsc::UnboundedSender<HubToClient>;

/// A device says it is in use every 20 seconds; one that has not for this
/// long is taken as left.
const PRESENCE_LEASE: Duration = Duration::from_secs(50);
/// How long a session that wants a look waits before anyone is told: a
/// device that shows it reads it in this time, and a turn that only ended to
/// start the next queued prompt has moved on.
const NOTIFY_GRACE: Duration = Duration::from_millis(1500);
/// How long the hub takes the newest release it knows of for the newest.
const RELEASE_LEASE: Duration = Duration::from_secs(3600);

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

impl Client {
    fn present(&self, now: Instant) -> bool {
        self.present_until.is_some_and(|until| until > now)
    }
}

/// A session a client asked for that is created once its machine has done
/// its part: made the worktree, or copied the session this one forks.
struct Waiting {
    machine_id: String,
    /// The session as it will be. The directory of a worktree comes with
    /// the machine's answer.
    session: Session,
    /// The client's own id for its request, and where the answer goes.
    request_id: String,
    reply: Reply,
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
            // Stored before sessions had a directory of their own.
            if session.cwd.is_empty() {
                if let Some(bot) = inner.bots.get(&session.bot_id) {
                    session.cwd = bot.cwd.clone();
                }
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

    /// The newest release, for a client that has just got its snapshot;
    /// none while the hub knows of none.
    pub fn release(&self) -> Option<HubToClient> {
        let inner = self.inner.lock().unwrap();
        inner.release.as_deref().map(release_notice)
    }

    /// Asks which release is the newest, unless it asked within
    /// `RELEASE_LEASE`, and tells every client when the answer is new.
    /// Called when a device connects or says someone is at it, so a hub
    /// nobody uses asks nothing.
    pub fn look_for_release(self: &Arc<Self>) {
        {
            let mut inner = self.inner.lock().unwrap();
            let now = Instant::now();
            if inner
                .release_asked
                .is_some_and(|asked| now.duration_since(asked) < RELEASE_LEASE)
            {
                return;
            }
            inner.release_asked = Some(now);
        }
        let hub = self.clone();
        tokio::spawn(async move {
            let version = match release::latest().await {
                Ok(version) => version,
                Err(err) => return tracing::debug!("cannot learn the newest release: {err:#}"),
            };
            let mut inner = hub.inner.lock().unwrap();
            if inner.release.as_deref() == Some(version.as_str()) {
                return;
            }
            if release::newer(&version, VERSION) {
                tracing::info!(
                    "Weft {version} is out; run `weft-hub update` and restart to use it"
                );
            }
            hub.emit(release_notice(&version));
            inner.release = Some(version);
        });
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
                if let Some(client) = self.inner.lock().unwrap().clients.get_mut(&client) {
                    client.present_until = present.then(|| Instant::now() + PRESENCE_LEASE);
                }
                if present {
                    self.look_for_release();
                }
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

    /// Applies a status report from a daemon.
    pub fn session_status(
        self: &Arc<Self>,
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
        let (mut moved, mut wants_look) = (false, false);
        self.update_session(id, |s| {
            if s.state != state {
                moved = true;
                // A turn that ends, fails or stops to ask is worth a look. A
                // daemon that reconnects and reports idle is not.
                let was_busy = matches!(s.state, SessionState::Running | SessionState::NeedsInput);
                let needs_look = matches!(state, SessionState::NeedsInput | SessionState::Error);
                if needs_look || (was_busy && state == SessionState::Idle) {
                    s.unread = true;
                    wants_look = true;
                }
                s.state = state;
                s.updated_at = now();
            }
            if let Some(title) = title {
                s.title = title;
            }
        });
        if !moved {
            return;
        }
        let event = {
            let mut inner = self.inner.lock().unwrap();
            inner.events += 1;
            let event = inner.events;
            inner.last_event.insert(id.to_string(), event);
            event
        };
        if wants_look {
            let (hub, id) = (self.clone(), id.to_string());
            tokio::spawn(async move {
                tokio::time::sleep(NOTIFY_GRACE).await;
                hub.notify(&id, event);
            });
        }
    }

    /// Tells the user about the state a session reached with `event`,
    /// unless the session was read or has moved on since. The devices the
    /// user is at are told; when there is none, every device is, and the
    /// notice goes to the push address.
    fn notify(&self, id: &str, event: u64) {
        let inner = self.inner.lock().unwrap();
        let Some(session) = inner.sessions.get(id) else {
            return;
        };
        if !session.unread || inner.last_event.get(id) != Some(&event) {
            return;
        }
        let state = session.state;
        let bot = inner.bots.get(&session.bot_id);
        let bot = bot.map(|bot| bot.name.as_str()).unwrap_or_default();
        let Some(notice) = Notice::about(&session.title, bot, state) else {
            return;
        };
        let now = Instant::now();
        let anyone = inner.clients.values().any(|client| client.present(now));
        let push = (!anyone).then(|| inner.push.clone()).flatten();
        for client in inner
            .clients
            .values()
            .filter(|client| !anyone || client.present(now))
        {
            let _ = client.reply.send(HubToClient::Notify {
                session_id: id.to_string(),
                title: notice.title.clone(),
                text: notice.text.clone(),
                pushed: push.is_some(),
            });
        }
        if let Some(url) = push {
            tokio::spawn(async move {
                if let Err(problem) = push::post(&url, &notice).await {
                    tracing::warn!("push failed: {problem}");
                }
            });
        }
    }

    /// A machine's answer about the worktree a new session waits for.
    pub fn worktree_made(
        &self,
        machine_id: &str,
        request_id: &str,
        cwd: Option<String>,
        error: Option<String>,
    ) {
        let made = cwd.ok_or_else(|| error.unwrap_or_else(|| "no worktree was made".to_string()));
        self.machine_answered(machine_id, request_id, made.map(Some));
    }

    /// A machine's answer about the copy a fork waits for.
    pub fn session_copied(&self, machine_id: &str, request_id: &str, error: Option<String>) {
        self.machine_answered(machine_id, request_id, error.map_or(Ok(None), Err));
    }

    /// Creates the session that waited for a machine's answer to
    /// `request_id`, or tells the client why there is none. `done` carries
    /// the directory the machine put the session in, if it chose one.
    fn machine_answered(
        &self,
        machine_id: &str,
        request_id: &str,
        done: Result<Option<String>, String>,
    ) {
        let mut inner = self.inner.lock().unwrap();
        let asked = inner
            .waiting
            .get(request_id)
            .is_some_and(|waiting| waiting.machine_id == machine_id);
        if !asked {
            return;
        }
        let Some(mut waiting) = inner.waiting.remove(request_id) else {
            return;
        };
        let made = match done {
            // The bot may have been deleted while the machine worked.
            Ok(_) if !inner.bots.contains_key(&waiting.session.bot_id) => {
                Err("unknown bot".to_string())
            }
            Ok(cwd) => {
                if let Some(cwd) = cwd {
                    waiting.session.cwd = cwd;
                }
                Ok(self.add_session(&mut inner, waiting.session))
            }
            Err(problem) => Err(problem),
        };
        answer(&waiting.reply, waiting.request_id, made);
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

    /// Creates an empty session for a bot and answers `reply` with its id.
    /// It works in `cwd`, or in the bot's directory. With `worktree`, the
    /// bot's machine first checks that branch out in a worktree of its own,
    /// and the session is created when the machine has answered.
    fn create_session(
        &self,
        request_id: String,
        bot_id: String,
        cwd: Option<String>,
        worktree: Option<String>,
        reply: &Reply,
    ) {
        let mut inner = self.inner.lock().unwrap();
        let Some(bot) = inner.bots.get(&bot_id) else {
            return answer(reply, request_id, Err("unknown bot".to_string()));
        };
        let machine_id = bot.machine_id.clone();
        let cwd = cwd
            .map(|cwd| cwd.trim().to_string())
            .filter(|cwd| !cwd.is_empty())
            .unwrap_or_else(|| bot.cwd.clone());
        let Some(branch) = worktree.map(|branch| branch.trim().to_string()) else {
            let id = self.add_session(&mut inner, new_session(bot_id, cwd, None));
            return answer(reply, request_id, Ok(id));
        };
        let Some((_, daemon)) = inner.daemons.get(&machine_id) else {
            let problem = "the machine is offline; it has to be online to make a worktree";
            return answer(reply, request_id, Err(problem.to_string()));
        };
        let asked = new_id();
        let _ = daemon.send(HubToDaemon::MakeWorktree {
            request_id: asked.clone(),
            cwd: cwd.clone(),
            branch: branch.clone(),
        });
        inner.waiting.insert(
            asked,
            Waiting {
                machine_id,
                session: new_session(bot_id, cwd, Some(branch)),
                request_id,
                reply: reply.clone(),
            },
        );
    }

    /// Forks session `id` and answers `reply` with the id of the fork: a
    /// session of the same bot in the same directory, under the same title.
    /// It is created when the machine has copied the conversation, which
    /// the machine refuses in the middle of a turn.
    fn fork_session(&self, request_id: String, id: &str, reply: &Reply) {
        let mut inner = self.inner.lock().unwrap();
        let Some(source) = inner.sessions.get(id).cloned() else {
            return answer(reply, request_id, Err("unknown session".to_string()));
        };
        let Some(machine_id) = inner.bots.get(&source.bot_id).map(|b| b.machine_id.clone()) else {
            return answer(reply, request_id, Err("unknown bot".to_string()));
        };
        let Some((_, daemon)) = inner.daemons.get(&machine_id) else {
            let problem = "the machine is offline; it has to be online to fork a session";
            return answer(reply, request_id, Err(problem.to_string()));
        };
        // A fork in a worktree shares it: the last of the two to be deleted
        // takes the worktree with it.
        let session = Session {
            forked_from: Some(source.id),
            title: source.title,
            ..new_session(source.bot_id, source.cwd, source.worktree)
        };
        let asked = new_id();
        let _ = daemon.send(HubToDaemon::CopySession {
            request_id: asked.clone(),
            source: id.to_string(),
            target: session.id.clone(),
        });
        inner.waiting.insert(
            asked,
            Waiting {
                machine_id,
                session,
                request_id,
                reply: reply.clone(),
            },
        );
    }

    /// Adds a session and tells its machine and every client.
    fn add_session(&self, inner: &mut Inner, session: Session) -> String {
        let machine_id = inner.bots[&session.bot_id].machine_id.clone();
        let id = session.id.clone();
        self.store.put(SESSIONS, &id, &session);
        inner.sessions.insert(id.clone(), session.clone());
        self.push_config(inner, &machine_id);
        self.emit(HubToClient::SessionChanged { session });
        id
    }

    fn delete_session(&self, id: &str) {
        let mut inner = self.inner.lock().unwrap();
        let Some(session) = inner.sessions.remove(id) else {
            return;
        };
        inner.last_event.remove(id);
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

    /// Sets the push address. An empty one turns the push off.
    fn set_push(&self, url: String) -> Result<(), &'static str> {
        let url = url.trim().to_string();
        if !url.is_empty() && !push::is_address(&url) {
            return Err("the push address has to start with http:// or https://");
        }
        let mut inner = self.inner.lock().unwrap();
        inner.push = (!url.is_empty()).then_some(url.clone());
        match &inner.push {
            Some(url) => self.store.put(SETTINGS, "push", url),
            None => self.store.delete(SETTINGS, "push"),
        }
        self.emit(HubToClient::PushChanged { push: url });
        Ok(())
    }

    /// Posts a test notice to the push address and answers `reply` with how
    /// it went.
    fn test_push(&self, request_id: String, reply: Reply) {
        let url = self.inner.lock().unwrap().push.clone();
        tokio::spawn(async move {
            let error = match url {
                None => Some("no push address is set".to_string()),
                Some(url) => push::post(&url, &Notice::test()).await.err(),
            };
            let _ = reply.send(HubToClient::PushTested { request_id, error });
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

/// What tells a client that `version` is the newest release.
fn release_notice(version: &str) -> HubToClient {
    HubToClient::Release {
        version: version.to_string(),
        page: release::page(version),
        apk: release::apk(version),
    }
}

/// A session that has not had a turn.
fn new_session(bot_id: String, cwd: String, worktree: Option<String>) -> Session {
    Session {
        id: new_id(),
        bot_id,
        cwd,
        worktree,
        forked_from: None,
        title: String::new(),
        state: SessionState::Idle,
        unread: false,
        created_at: now(),
        updated_at: now(),
    }
}

/// Answers a client's `CreateSession` or `ForkSession`.
fn answer(reply: &Reply, request_id: String, made: Result<String, String>) {
    let (session_id, error) = match made {
        Ok(id) => (Some(id), None),
        Err(error) => (None, Some(error)),
    };
    let _ = reply.send(HubToClient::SessionCreated {
        request_id,
        session_id,
        error,
    });
}

/// Fails the sessions that wait for a machine whose connection is gone: its
/// answer cannot arrive any more.
fn abandon(inner: &mut Inner, machine_id: &str) {
    let lost: Vec<String> = inner
        .waiting
        .iter()
        .filter(|(_, waiting)| waiting.machine_id == machine_id)
        .map(|(id, _)| id.clone())
        .collect();
    for id in lost {
        if let Some(waiting) = inner.waiting.remove(&id) {
            let problem = "the machine went offline before it answered";
            answer(&waiting.reply, waiting.request_id, Err(problem.to_string()));
        }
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

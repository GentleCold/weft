//! In-memory hub state. Every change is applied here first, written to the
//! store, pushed to the affected daemon and broadcast to all clients.

mod notices;
mod projects;
mod release;
mod sessions;
mod trash;

use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Mutex};

use anyhow::Context;
use tokio::sync::{broadcast, mpsc, oneshot};
use tokio::time::Instant;
use weft_common::new_id;
use weft_common::relay::Meeting;
use weft_proto::{
    Bot, ClientToHub, Exit, HubToClient, HubToDaemon, Machine, Project, Provider, ProviderView,
    Session, SessionSpec,
};

use self::sessions::Waiting;
use crate::pairing;
use crate::store::{Store, MACHINES, SETTINGS};

type Reply = mpsc::UnboundedSender<HubToClient>;

pub struct Hub {
    generation: u64,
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
    projects: HashMap<String, Project>,
    bots: HashMap<String, Bot>,
    sessions: HashMap<String, Session>,
    provider: Option<Provider>,
    /// Where a notice is posted when the user is at no device.
    push: Option<String>,
    /// The version of the newest release the hub has learnt of, and when
    /// it asks again.
    release: Option<String>,
    release_due: Option<Instant>,
    /// Counts the state changes daemons report, and says which one each
    /// session saw last. A notice is about one of them and is dropped when
    /// the session has changed again.
    events: u64,
    last_event: HashMap<String, u64>,
    /// Connected clients by the id of their connection.
    clients: HashMap<u64, Client>,
    /// Connected daemons by machine id, each with the id of its connection.
    daemons: HashMap<String, (u64, mpsc::UnboundedSender<HubToDaemon>)>,
    model_readers: HashSet<String>,
    lookups: HashMap<(u64, String), oneshot::Sender<Option<Vec<String>>>>,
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
        projects::load(&store, &mut inner)?;
        Ok(Self {
            generation: store.get(SETTINGS, "generation")?.unwrap_or(0),
            store,
            token,
            meeting,
            inner: Mutex::new(inner),
            changes: broadcast::channel(256).0,
        })
    }

    pub fn validate(&self) -> anyhow::Result<()> {
        let inner = self.inner.lock().unwrap();
        for project in inner.projects.values() {
            anyhow::ensure!(
                inner.machines.contains_key(&project.machine_id),
                "a project has no machine"
            );
        }
        for bot in inner.bots.values() {
            anyhow::ensure!(
                inner.machines.contains_key(&bot.machine_id),
                "a bot has no machine"
            );
        }
        for session in inner.sessions.values() {
            let bot = inner
                .bots
                .get(&session.bot_id)
                .context("a session has no bot")?;
            let project = inner
                .projects
                .get(&session.project_id)
                .context("a session has no project")?;
            anyhow::ensure!(
                bot.machine_id == project.machine_id,
                "a session crosses machines"
            );
        }
        Ok(())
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
        let mut projects: Vec<_> = inner.projects.values().cloned().collect();
        projects.sort_by_key(|p| p.created_at);
        let mut bots: Vec<_> = inner.bots.values().cloned().collect();
        bots.sort_by_key(|b| b.created_at);
        let mut sessions: Vec<_> = inner.sessions.values().cloned().collect();
        sessions.sort_by_key(|s| s.created_at);
        let snapshot = HubToClient::Snapshot {
            machines,
            projects,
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
            ClientToHub::ImportProject { request_id, space } => {
                let _ = reply.send(HubToClient::SpaceRestored {
                    request_id,
                    error: self.restore_space(*space, true).err().map(str::to_owned),
                });
                Ok(())
            }
            ClientToHub::RestoreSpace {
                request_id, space, ..
            } => {
                let _ = reply.send(HubToClient::SpaceRestored {
                    request_id,
                    error: self.restore_space(*space, false).err().map(str::to_owned),
                });
                Ok(())
            }
            // Older clients can still ask. Never create a plaintext export.
            ClientToHub::BackupHub { request_id } => {
                let _ = reply.send(HubToClient::HubBackup {
                    request_id,
                    path: None,
                    error: Some("update the app to make an encrypted backup".into()),
                });
                Ok(())
            }
            ClientToHub::UpdateHub {
                request_id,
                version,
            } => {
                let reply = reply.clone();
                tokio::spawn(async move {
                    let error = weft_common::release::update_running(&version).await.err();
                    let _ = reply.send(HubToClient::HubUpdating { request_id, error });
                });
                Ok(())
            }
            ClientToHub::NewPairing { request_id } => {
                self.new_pairing(request_id, reply.clone());
                Ok(())
            }
            ClientToHub::Presence { present } => {
                self.presence(client, present);
                Ok(())
            }
            ClientToHub::RenameMachine { id, name } => self.rename_machine(&id, &name),
            ClientToHub::RouteMachine { id, via } => self.route_machine(&id, via),
            ClientToHub::SetPush { url } => self.set_push(url),
            ClientToHub::TestPush { request_id } => {
                self.test_push(request_id, reply.clone());
                Ok(())
            }
            ClientToHub::Ping => {
                let _ = reply.send(HubToClient::Pong);
                Ok(())
            }
            ClientToHub::SaveProject {
                project,
                request_id,
            } => {
                let saved = self.save_project(project);
                if let Some(request_id) = request_id {
                    let _ = reply.send(HubToClient::ProjectSaved {
                        request_id,
                        error: saved.err().map(str::to_string),
                    });
                    Ok(())
                } else {
                    saved
                }
            }
            ClientToHub::SaveBot { bot } => self.save_bot(bot),
            ClientToHub::OrderProjects { machine_id, ids } => {
                self.order_projects(&machine_id, ids, reply)
            }
            ClientToHub::Recycle { id } => self.recycle(&id, trash::Action::Recycle),
            ClientToHub::Restore { id } => self.recycle(&id, trash::Action::Restore),
            ClientToHub::Purge { id, deleted_at } => self.purge([(id, deleted_at)].into(), None),
            ClientToHub::EmptyTrash {
                request_id,
                entries,
                sessions,
            } => {
                let result = self.purge(entries, Some(sessions));
                let _ = reply.send(HubToClient::TrashEmptied {
                    request_id,
                    error: result.err().map(str::to_owned),
                });
                Ok(())
            }
            ClientToHub::CreateSession {
                request_id,
                bot_id,
                project_id,
                worktree,
            } => {
                self.create_session(request_id, bot_id, project_id, worktree, reply);
                Ok(())
            }
            ClientToHub::ConfirmAccess { id } => self.confirm_access(&id),
            ClientToHub::TuneSession { id, effort, .. } => self.tune_session(&id, effort),
            ClientToHub::SetSession {
                id,
                pinned,
                archived,
            } => {
                self.update_session(&id, |s| {
                    s.archived = archived.unwrap_or(s.archived && pinned != Some(true));
                    s.pinned = !s.archived && pinned.unwrap_or(s.pinned);
                });
                Ok(())
            }
            ClientToHub::ForkSession { request_id, id } => {
                self.fork_session(request_id, &id, reply);
                Ok(())
            }
            ClientToHub::ImportSession {
                request_id,
                bot_id,
                project_id,
                cli_session,
                title,
            } => {
                self.import_session(request_id, bot_id, project_id, cli_session, title, reply);
                Ok(())
            }
            ClientToHub::RenameSession { id, title } => {
                // An empty name hands the title back to the daemon.
                let title = title.trim().to_string();
                self.update_session(&id, |s| {
                    s.named = !title.is_empty();
                    s.title = title;
                });
                Ok(())
            }
            ClientToHub::MarkRead { id } => {
                self.update_session(&id, |s| s.unread = false);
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
        mut machine: Machine,
        tx: mpsc::UnboundedSender<HubToDaemon>,
        model_lookup: bool,
    ) -> Result<u64, &'static str> {
        let mut inner = self.inner.lock().unwrap();
        // A daemon says what the machine is; where its model requests
        // leave is the hub's to keep.
        let known = inner.machines.get(&machine.id);
        if let Some(saved) = known.filter(|saved| saved.named) {
            machine.name.clone_from(&saved.name);
            machine.named = true;
        }
        if let Some(saved) = known {
            machine.project_order.clone_from(&saved.project_order);
            machine.trash.clone_from(&saved.trash);
            machine.purged.clone_from(&saved.purged);
        }
        machine.via = known.and_then(|known| known.via.clone());
        self.store.commit(MACHINES, &machine.id, &machine)?;
        inner.next_link += 1;
        let link = inner.next_link;
        // A reconnect replaces the old connection; dropping its sender ends it.
        if let Some((previous, _)) = inner.daemons.insert(machine.id.clone(), (link, tx)) {
            inner.lookups.retain(|(owner, _), _| *owner != previous);
        }
        if model_lookup {
            inner.model_readers.insert(machine.id.clone());
        } else {
            inner.model_readers.remove(&machine.id);
        }
        inner.machines.insert(machine.id.clone(), machine.clone());
        self.push_config(&inner, &machine.id);
        self.emit(HubToClient::MachineChanged { machine });
        Ok(link)
    }

    pub fn daemon_disconnected(&self, machine_id: &str, link: u64) {
        let mut inner = self.inner.lock().unwrap();
        // A newer connection for the same machine may already be in place.
        if inner.daemons.get(machine_id).map(|(id, _)| *id) != Some(link) {
            return;
        }
        inner.daemons.remove(machine_id);
        inner.model_readers.remove(machine_id);
        inner.lookups.retain(|(owner, _), _| *owner != link);
        if let Some(machine) = inner.machines.get_mut(machine_id) {
            machine.online = false;
            let machine = machine.clone();
            self.emit(HubToClient::MachineChanged { machine });
        }
    }

    fn rename_machine(&self, id: &str, name: &str) -> Result<(), &'static str> {
        let name = name.trim();
        if name.is_empty() || name.chars().count() > 80 || name.chars().any(char::is_control) {
            return Err("use a machine name of 1 to 80 characters");
        }
        let mut inner = self.inner.lock().unwrap();
        let machine = inner.machines.get_mut(id).ok_or("unknown machine")?;
        machine.name = name.to_string();
        machine.named = true;
        self.store.put(MACHINES, id, machine);
        self.emit(HubToClient::MachineChanged {
            machine: machine.clone(),
        });
        Ok(())
    }

    /// Has the model requests of machine `id` leave through `via`, or from
    /// the machine itself. The way out is one machine long: a machine that
    /// others leave through reaches the provider itself.
    fn route_machine(&self, id: &str, via: Option<String>) -> Result<(), &'static str> {
        let mut inner = self.inner.lock().unwrap();
        if let Some(exit) = &via {
            let through = inner.machines.get(exit).ok_or("unknown machine")?;
            if exit == id {
                return Err("a machine cannot leave through itself");
            }
            if through.via.is_some() {
                return Err("that machine leaves through another one itself");
            }
            let used = |other: &Machine| other.via.as_deref() == Some(id);
            if inner.machines.values().any(used) {
                return Err("other machines leave through this one");
            }
        }
        let machine = inner.machines.get_mut(id).ok_or("unknown machine")?;
        machine.via = via;
        let machine = machine.clone();
        self.store.put(MACHINES, id, &machine);
        self.push_config(&inner, id);
        self.emit(HubToClient::MachineChanged { machine });
        Ok(())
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
    fn list_models(self: &Arc<Self>, request_id: String, reply: Reply) {
        let provider = self.inner.lock().unwrap().provider.clone();
        let hub = self.clone();
        tokio::spawn(async move {
            let (models, error) = match provider.as_ref() {
                None => (Vec::new(), Some("no provider is set".to_string())),
                Some(provider) => match weft_common::models::list(provider).await {
                    Ok(models) => (models, None),
                    Err(err) => match hub.read_elsewhere(provider).await {
                        Some(models) => (models, None),
                        None => (Vec::new(), Some(format!("{err:#}"))),
                    },
                },
            };
            if hub.inner.lock().unwrap().provider != provider {
                let _ = reply.send(HubToClient::Models {
                    request_id,
                    models: Vec::new(),
                    error: Some("provider changed; read the list again".into()),
                });
                return;
            }
            let _ = reply.send(HubToClient::Models {
                request_id,
                models,
                error,
            });
        });
    }

    async fn read_elsewhere(&self, provider: &Provider) -> Option<Vec<String>> {
        let readers = {
            let inner = self.inner.lock().unwrap();
            let mut readers: Vec<_> = inner
                .model_readers
                .iter()
                .filter(|id| inner.machines[*id].via.is_none())
                .cloned()
                .collect();
            readers.sort_by_key(|id| {
                !inner
                    .machines
                    .values()
                    .any(|machine| machine.via.as_ref() == Some(id))
            });
            readers
        };
        let deadline = Instant::now() + std::time::Duration::from_secs(19);
        for machine in readers {
            if Instant::now() >= deadline {
                break;
            }
            let (answer, result) = oneshot::channel();
            let key = {
                let mut inner = self.inner.lock().unwrap();
                if inner.provider.as_ref() != Some(provider) {
                    return None;
                }
                let Some((link, daemon)) = inner.daemons.get(&machine) else {
                    continue;
                };
                let key = (*link, new_id());
                if daemon
                    .send(HubToDaemon::ListModels {
                        request_id: key.1.clone(),
                    })
                    .is_err()
                {
                    continue;
                }
                inner.lookups.insert(key.clone(), answer);
                key
            };
            let until = deadline.min(Instant::now() + std::time::Duration::from_secs(9));
            let response = tokio::time::timeout_at(until, result).await;
            self.inner.lock().unwrap().lookups.remove(&key);
            if let Ok(Ok(Some(models))) = response {
                return Some(models);
            }
        }
        None
    }

    pub fn models_read(&self, link: u64, request_id: String, models: Option<Vec<String>>) {
        if let Some(answer) = self
            .inner
            .lock()
            .unwrap()
            .lookups
            .remove(&(link, request_id))
        {
            let _ = answer.send(models);
        }
    }

    /// Sends a machine everything it should know.
    fn push_config(&self, inner: &Inner, machine_id: &str) {
        let Some((_, tx)) = inner.daemons.get(machine_id) else {
            return;
        };
        let here = |bot: &&Bot| bot.machine_id == machine_id;
        let bots: Vec<Bot> = inner.bots.values().filter(here).cloned().collect();
        let ids: HashSet<&str> = bots.iter().map(|bot| bot.id.as_str()).collect();
        let sessions = inner
            .sessions
            .values()
            .filter(|s| ids.contains(s.bot_id.as_str()))
            .map(|s| SessionSpec {
                recycled: inner.recycled(s),
                needs_access: s.needs_access,
                id: s.id.clone(),
                bot_id: s.bot_id.clone(),
                cwd: s.cwd.clone(),
                model: inner.bots[&s.bot_id].model.clone(),
                // A protocol 5 daemon predating persistent effort rejects the entire
                // config if it sees an unknown variant. Preserve the saved choice.
                effort: match s.effort {
                    Some(weft_proto::Effort::Persistent)
                        if !inner.machines[machine_id].persistent =>
                    {
                        Some(weft_proto::Effort::Xhigh)
                    }
                    value => value,
                },
                worktree: s.worktree.clone(),
            })
            .collect();
        let via = inner.machines.get(machine_id).and_then(|m| m.via.as_ref());
        let via = via.map(|exit| Exit {
            machine_id: exit.clone(),
            name: (inner.machines.get(exit)).map_or_else(String::new, |m| m.name.clone()),
        });
        let _ = tx.send(HubToDaemon::Config {
            generation: self.generation,
            purged: inner.machines[machine_id].purged.clone(),
            bots,
            sessions,
            provider: inner.provider.clone(),
            via,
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
            local_profiles: true,
            base_url: p.base_url.clone(),
            key_set: !p.api_key.is_empty(),
        },
        None => ProviderView {
            local_profiles: true,
            ..Default::default()
        },
    }
}

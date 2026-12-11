//! One task per live session. It owns the session's items, starts the agent
//! CLI when a prompt arrives, applies what the agent reports, stores it and
//! broadcasts it to the clients that have the session open.

use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

use tokio::sync::{broadcast, mpsc, oneshot, watch};
use tokio::time::Instant;
use weft_proto::{
    Bot, DaemonToClient, Item, ItemBody, NoticeLevel, Provider, SessionState, ToolStatus, Usage,
};

use crate::agent::{self, AgentCmd, AgentEvent, Launch};
use crate::store::{Meta, Store};

/// Streamed text is written to disk at most this often.
const FLUSH_EVERY: Duration = Duration::from_millis(250);
/// How often an idle session checks whether it can let go of resources.
const IDLE_CHECK: Duration = Duration::from_secs(60);
/// An idle CLI process is stopped after this long; the next prompt resumes it.
const AGENT_IDLE: Duration = Duration::from_secs(20 * 60);

/// What the hub last told this machine.
#[derive(Default)]
pub struct Config {
    pub bots: HashMap<String, Bot>,
    /// Session id to bot id.
    pub sessions: HashMap<String, String>,
    pub provider: Option<Provider>,
}

/// A status report for the hub.
pub struct Status {
    pub id: String,
    pub state: SessionState,
    pub title: Option<String>,
}

/// What every session task shares.
#[derive(Clone)]
pub struct Shared {
    pub store: Store,
    pub config: watch::Receiver<Arc<Config>>,
    pub status: mpsc::UnboundedSender<Status>,
}

pub enum Cmd {
    Open {
        after: u64,
        reply: oneshot::Sender<Opened>,
    },
    Prompt {
        text: String,
        reply: oneshot::Sender<Result<(), String>>,
    },
    Interrupt,
    Permission {
        item_id: String,
        option_id: String,
    },
}

/// The answer to `Cmd::Open`: what the client is missing, plus live updates.
pub struct Opened {
    pub items: Vec<Item>,
    pub state: SessionState,
    pub usage: Usage,
    pub live: broadcast::Receiver<Arc<DaemonToClient>>,
}

struct Agent {
    tx: mpsc::UnboundedSender<AgentCmd>,
    events: mpsc::UnboundedReceiver<AgentEvent>,
    /// What it was started with. When the configuration asks for something
    /// else, an idle agent is stopped so the next turn starts a new one.
    launch: Launch,
}

struct Session {
    id: String,
    shared: Shared,
    items: Vec<Item>,
    /// Item id to position in `items`.
    index: HashMap<String, usize>,
    meta: Meta,
    state: SessionState,
    live: broadcast::Sender<Arc<DaemonToClient>>,
    agent: Option<Agent>,
    /// Items with streamed text that is not on disk yet.
    dirty: HashSet<usize>,
    flush_at: Option<Instant>,
    interrupted: bool,
    last_active: Instant,
}

/// Starts the task for session `id` and returns the channel that drives it.
/// The task ends on its own once the session is idle and nobody watches it;
/// sending then fails and the caller starts a new one.
pub fn spawn(id: String, shared: Shared) -> mpsc::UnboundedSender<Cmd> {
    let (tx, rx) = mpsc::unbounded_channel();
    tokio::spawn(async move {
        let (meta, items) = match shared.store.load(&id).await {
            Ok(loaded) => loaded,
            Err(err) => {
                tracing::error!("cannot load session {id}: {err:#}");
                return;
            }
        };
        let index = items
            .iter()
            .enumerate()
            .map(|(at, item)| (item.id.clone(), at))
            .collect();
        let mut session = Session {
            id,
            shared,
            items,
            index,
            meta,
            state: SessionState::Idle,
            live: broadcast::channel(1024).0,
            agent: None,
            dirty: HashSet::new(),
            flush_at: None,
            interrupted: false,
            last_active: Instant::now(),
        };
        session.recover();
        session.run(rx).await;
    });
    tx
}

impl Session {
    async fn run(mut self, mut cmds: mpsc::UnboundedReceiver<Cmd>) {
        let mut config = self.shared.config.clone();
        loop {
            let wake = self.flush_at.unwrap_or_else(|| Instant::now() + IDLE_CHECK);
            tokio::select! {
                cmd = cmds.recv() => match cmd {
                    Some(cmd) => self.command(cmd),
                    None => break,
                },
                Some(event) = next_event(&mut self.agent) => self.agent_event(event),
                changed = config.changed() => {
                    if changed.is_err() || !self.exists() {
                        break;
                    }
                    self.config_changed();
                }
                _ = tokio::time::sleep_until(wake) => {
                    self.flush();
                    if self.state == SessionState::Idle && self.last_active.elapsed() > AGENT_IDLE {
                        self.agent = None;
                    }
                    let unwatched = self.live.receiver_count() == 0;
                    if self.agent.is_none() && unwatched && self.last_active.elapsed() > IDLE_CHECK {
                        break;
                    }
                }
            }
        }
        if self.exists() {
            self.flush();
        } else {
            // The session was deleted; nothing of it may stay on disk.
            self.shared.store.delete(&self.id);
        }
    }

    fn command(&mut self, cmd: Cmd) {
        self.last_active = Instant::now();
        match cmd {
            Cmd::Open { after, reply } => {
                let items = self
                    .items
                    .iter()
                    .filter(|item| item.seq > after)
                    .cloned()
                    .collect();
                let _ = reply.send(Opened {
                    items,
                    state: self.state,
                    usage: self.meta.usage,
                    live: self.live.subscribe(),
                });
            }
            Cmd::Prompt { text, reply } => {
                let _ = reply.send(self.prompt(text));
            }
            Cmd::Interrupt => {
                if let (true, Some(agent)) = (self.in_turn(), &self.agent) {
                    self.interrupted = true;
                    let _ = agent.tx.send(AgentCmd::Interrupt);
                }
            }
            Cmd::Permission { item_id, option_id } => {
                if let Some(agent) = &self.agent {
                    let _ = agent.tx.send(AgentCmd::Permission { item_id, option_id });
                }
            }
        }
    }

    fn prompt(&mut self, text: String) -> Result<(), String> {
        if self.in_turn() {
            return Err("a turn is already running".to_string());
        }
        if self.agent.is_none() {
            let launch = self.launch()?;
            let resume = self.meta.cli_session.clone();
            let (events_tx, events) = mpsc::unbounded_channel();
            self.agent = Some(Agent {
                tx: agent::spawn(launch.clone(), resume, events_tx),
                events,
                launch,
            });
        }
        if self.meta.title.is_empty() {
            self.meta.title = title_from(&text);
        }
        self.upsert(
            format!("user-{}", self.meta.seq + 1),
            ItemBody::User { text: text.clone() },
        );
        self.interrupted = false;
        if let Some(agent) = &self.agent {
            let _ = agent.tx.send(AgentCmd::Prompt(text));
        }
        self.set_state(SessionState::Running);
        Ok(())
    }

    /// Builds the launch settings from the bot this session belongs to.
    fn launch(&self) -> Result<Launch, String> {
        let config = self.shared.config.borrow();
        let bot = config
            .sessions
            .get(&self.id)
            .and_then(|bot_id| config.bots.get(bot_id))
            .ok_or("this session's bot no longer exists")?;
        Ok(Launch {
            cli: bot.cli,
            cwd: expand_home(&bot.cwd),
            model: bot.model.clone(),
            permission: bot.permission,
            provider: config.provider.clone(),
            env: bot.env.clone(),
        })
    }

    fn agent_event(&mut self, event: AgentEvent) {
        self.last_active = Instant::now();
        match event {
            AgentEvent::CliSession(id) => {
                self.meta.cli_session = Some(id);
                self.save_meta();
            }
            AgentEvent::Upsert { id, body } => self.upsert(id, body),
            AgentEvent::Append { id, text } => {
                let Some(&at) = self.index.get(&id) else {
                    return;
                };
                if !self.items[at].body.append(&text) {
                    return;
                }
                self.meta.seq += 1;
                self.items[at].seq = self.meta.seq;
                self.dirty.insert(at);
                self.flush_at
                    .get_or_insert_with(|| Instant::now() + FLUSH_EVERY);
                self.send(DaemonToClient::Append {
                    session_id: self.id.clone(),
                    item_id: id,
                    seq: self.meta.seq,
                    text,
                });
            }
            AgentEvent::Update { id, apply } => {
                let Some(&at) = self.index.get(&id) else {
                    return;
                };
                apply(&mut self.items[at].body);
                self.touch(at);
            }
            AgentEvent::Usage(usage) => {
                self.meta.usage = usage;
                self.send_state();
            }
            AgentEvent::Title(title) => {
                self.meta.title = title;
                self.save_meta();
                self.report();
            }
            AgentEvent::TurnEnd { error } => self.turn_end(error),
            AgentEvent::Exited { error } => {
                self.agent = None;
                if self.in_turn() {
                    self.turn_end(Some(error.unwrap_or_else(|| "the CLI exited".to_string())));
                } else if let Some(error) = error {
                    tracing::warn!("agent of session {} stopped: {error}", self.id);
                }
            }
        }
        // A turn waits for the user exactly while a permission item is open.
        if self.in_turn() {
            let waiting = self
                .items
                .iter()
                .rev()
                .take(64)
                .any(|item| matches!(&item.body, ItemBody::Permission { chosen: None, .. }));
            let state = if waiting {
                SessionState::NeedsInput
            } else {
                SessionState::Running
            };
            self.set_state(state);
        }
    }

    fn turn_end(&mut self, error: Option<String>) {
        self.settle();
        if std::mem::take(&mut self.interrupted) {
            self.notice(NoticeLevel::Info, "interrupted".to_string());
        }
        let state = match error {
            Some(text) => {
                self.notice(NoticeLevel::Error, text);
                SessionState::Error
            }
            None => SessionState::Idle,
        };
        self.flush();
        self.save_meta();
        self.set_state(state);
    }

    /// Closes everything a turn left open: streaming prose, running tools and
    /// unanswered permission requests.
    fn settle(&mut self) {
        let open: Vec<usize> = self
            .items
            .iter()
            .enumerate()
            .filter(|(_, item)| is_open(&item.body))
            .map(|(at, _)| at)
            .collect();
        for at in open {
            match &mut self.items[at].body {
                ItemBody::Agent { done, .. } | ItemBody::Thought { done, .. } => *done = true,
                ItemBody::Tool { status, .. } => *status = ToolStatus::Failed,
                ItemBody::Permission { chosen, .. } => *chosen = Some("cancelled".to_string()),
                _ => {}
            }
            self.touch(at);
        }
    }

    /// Runs once after loading: a turn that was cut off by a daemon restart
    /// is closed and marked.
    fn recover(&mut self) {
        self.meta.seq = self
            .items
            .iter()
            .map(|item| item.seq)
            .fold(self.meta.seq, u64::max);
        if self.items.iter().any(|item| is_open(&item.body)) {
            self.settle();
            self.notice(NoticeLevel::Warn, "daemon_restarted".to_string());
            self.save_meta();
        }
    }

    /// False once the hub no longer lists this session.
    fn exists(&self) -> bool {
        self.shared.config.borrow().sessions.contains_key(&self.id)
    }

    /// Stops an idle agent whose launch settings are out of date.
    fn config_changed(&mut self) {
        let Some(agent) = &self.agent else {
            return;
        };
        if self.in_turn() {
            return;
        }
        if self.launch().ok().as_ref() != Some(&agent.launch) {
            self.agent = None;
        }
    }

    fn in_turn(&self) -> bool {
        matches!(self.state, SessionState::Running | SessionState::NeedsInput)
    }

    /// Inserts an item or replaces the body of the one with the same id.
    fn upsert(&mut self, id: String, body: ItemBody) {
        let at = match self.index.get(&id) {
            Some(&at) => {
                self.items[at].body = body;
                at
            }
            None => {
                let at = self.items.len();
                self.items.push(Item {
                    id: id.clone(),
                    ord: at as u64,
                    seq: 0,
                    body,
                });
                self.index.insert(id, at);
                at
            }
        };
        self.touch(at);
    }

    fn notice(&mut self, level: NoticeLevel, text: String) {
        self.upsert(
            format!("notice-{}", self.meta.seq + 1),
            ItemBody::Notice { level, text },
        );
    }

    /// Gives the item a new version, stores it and sends it out whole.
    fn touch(&mut self, at: usize) {
        self.meta.seq += 1;
        self.items[at].seq = self.meta.seq;
        self.dirty.remove(&at);
        self.shared.store.put_item(&self.id, &self.items[at]);
        self.send(DaemonToClient::Upsert {
            session_id: self.id.clone(),
            item: self.items[at].clone(),
        });
    }

    fn flush(&mut self) {
        self.flush_at = None;
        if self.dirty.is_empty() {
            return;
        }
        for at in self.dirty.drain() {
            self.shared.store.put_item(&self.id, &self.items[at]);
        }
        self.save_meta();
    }

    fn save_meta(&self) {
        self.shared.store.put_meta(&self.id, &self.meta);
    }

    fn set_state(&mut self, state: SessionState) {
        if self.state == state {
            return;
        }
        self.state = state;
        self.send_state();
        self.report();
    }

    fn send_state(&self) {
        self.send(DaemonToClient::State {
            session_id: self.id.clone(),
            state: self.state,
            usage: self.meta.usage,
        });
    }

    fn report(&self) {
        let title = (!self.meta.title.is_empty()).then(|| self.meta.title.clone());
        let _ = self.shared.status.send(Status {
            id: self.id.clone(),
            state: self.state,
            title,
        });
    }

    fn send(&self, message: DaemonToClient) {
        // An error only means no client has the session open.
        let _ = self.live.send(Arc::new(message));
    }
}

/// Waits for the agent's next event; never resolves when there is no agent.
async fn next_event(agent: &mut Option<Agent>) -> Option<AgentEvent> {
    match agent {
        Some(agent) => agent.events.recv().await,
        None => std::future::pending().await,
    }
}

fn is_open(body: &ItemBody) -> bool {
    matches!(
        body,
        ItemBody::Agent { done: false, .. }
            | ItemBody::Thought { done: false, .. }
            | ItemBody::Tool {
                status: ToolStatus::Running,
                ..
            }
            | ItemBody::Permission { chosen: None, .. }
    )
}

/// A session is named after the first line of its first prompt.
fn title_from(prompt: &str) -> String {
    let line = prompt
        .lines()
        .find(|line| !line.trim().is_empty())
        .unwrap_or("")
        .trim();
    let mut title: String = line.chars().take(48).collect();
    if line.chars().count() > 48 {
        title.push('…');
    }
    title
}

fn expand_home(path: &str) -> PathBuf {
    match (path.strip_prefix('~'), dirs::home_dir()) {
        (Some(rest), Some(home)) => home.join(rest.trim_start_matches(['/', '\\'])),
        _ => PathBuf::from(path),
    }
}

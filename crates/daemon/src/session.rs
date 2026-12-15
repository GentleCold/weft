//! One task per live session. It owns the session's items, starts the agent
//! CLI when a prompt arrives, applies what the agent reports, stores it and
//! broadcasts it to the clients that have the session open.
//!
//! Beside its items a session keeps what belongs to it but is no part of the
//! conversation: the queue, the draft of the message box and a side question.
//!
//! Prompts that arrive during a turn wait in a queue. When a turn ends well
//! the oldest one starts the next turn. After an error or a stop the queue
//! stays as it is, for the user to send or drop.

use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

use tokio::sync::{broadcast, mpsc, oneshot, watch};
use tokio::time::Instant;
use weft_proto::{
    now_ms, Attachment, Bot, Cli, DaemonToClient, Exit, Item, ItemBody, NoticeLevel, Provider,
    Queued, SessionSpec, SessionState, SideNote, ToolStatus, TurnStats, Usage,
};

use crate::agent::{self, AgentCmd, AgentEvent, History, Launch, Origin};
use crate::store::{Change, Meta, Points, Store};
use crate::via;
use crate::workspace;

/// Streamed text is written to disk at most this often.
const FLUSH_EVERY: Duration = Duration::from_millis(250);
/// A notice about a session quotes this much of what the session says.
const EXCERPT_CHARS: usize = 160;
/// How often an idle session checks whether it can let go of resources.
const IDLE_CHECK: Duration = Duration::from_secs(60);
/// An idle CLI process is stopped after this long; the next prompt resumes it.
const AGENT_IDLE: Duration = Duration::from_secs(20 * 60);

/// What the hub last told this machine.
#[derive(Default)]
pub struct Config {
    pub bots: HashMap<String, Bot>,
    pub sessions: HashMap<String, SessionSpec>,
    pub provider: Option<Provider>,
    pub profiles: crate::profiles::Profiles,
    /// The machine the model requests of this one's agents leave through,
    /// when they do not leave from here.
    pub via: Option<Exit>,
    /// The address on this machine that agents are then given in the
    /// provider's place; see `via::door`.
    pub door: String,
    pub data_dir: PathBuf,
}

impl Config {
    pub fn available_session(
        &self,
        id: &str,
        require_access: bool,
    ) -> Result<&SessionSpec, &'static str> {
        let spec = self
            .sessions
            .get(id)
            .filter(|spec| !spec.recycled)
            .ok_or("unknown session")?;
        if require_access && spec.needs_access {
            return Err("confirm full access before continuing this session");
        }
        Ok(spec)
    }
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
        attachments: Vec<Attachment>,
        key: Option<String>,
        interrupt_turn: Option<String>,
        reply: oneshot::Sender<Result<(), String>>,
    },
    Interrupt {
        turn: Option<String>,
        next: Option<String>,
    },
    Permission {
        item_id: String,
        option_id: String,
    },
    Answer {
        item_id: String,
        answers: Vec<String>,
    },
    Unqueue {
        id: String,
    },
    EditQueued {
        previous: Queued,
        recall: Option<String>,
        text: String,
        attachments: Vec<Attachment>,
        reply: oneshot::Sender<bool>,
    },
    SendNext {
        id: String,
        now: bool,
        turn: Option<String>,
    },
    /// The unsent text of the message box, as the device `origin` has it.
    Draft {
        text: String,
        attachments: Vec<Attachment>,
        origin: String,
        base: String,
    },
    /// Asks a side question, replacing the one the session shows.
    Side {
        text: String,
    },
    DismissSide,
    /// Stores a copy of the session as it stands under the id `target`: a
    /// fork. `reply` hears of it once the copy is on disk, or why there is
    /// none: a session is not copied in the middle of a turn.
    Copy {
        through: Option<(u32, u32)>,
        target: String,
        reply: oneshot::Sender<Result<(), String>>,
    },
    /// What the session last has to say to its user; see
    /// `MachineQuery::Excerpt`.
    Excerpt {
        reply: oneshot::Sender<String>,
    },
    /// Goes back to before the user's message `item_id`; see
    /// `ClientToDaemon::Rewind`.
    Rewind {
        item_id: String,
        reply: oneshot::Sender<Result<(), String>>,
    },
}

/// A side question that came back from the CLI: the question and its answer,
/// or why there is none.
type SideAnswer = (String, Result<String, String>);

/// The answer to `Cmd::Open`: what the client is missing, plus live updates.
pub struct Opened {
    pub items: Vec<Item>,
    pub state: SessionState,
    pub usage: Usage,
    pub default_model: Option<String>,
    pub queue: Vec<Queued>,
    pub draft: String,
    pub draft_files: Vec<Attachment>,
    pub draft_origin: String,
    pub side: Option<SideNote>,
    /// How many items the session has.
    pub len: u64,
    pub live: broadcast::Receiver<Arc<DaemonToClient>>,
}

struct Agent {
    tx: mpsc::UnboundedSender<AgentCmd>,
    task: tokio::task::JoinHandle<()>,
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
    /// Where the CLI's conversation stood before each of the user's
    /// messages.
    points: Points,
    meta: Meta,
    state: SessionState,
    live: broadcast::Sender<Arc<DaemonToClient>>,
    agent: Option<Agent>,
    /// Items with streamed text that is not on disk yet.
    dirty: HashSet<usize>,
    flush_at: Option<Instant>,
    activity: Option<tokio::sync::RwLockReadGuard<'static, ()>>,
    turn_usage: Option<Usage>,
    stop_at: Option<Instant>,
    insert: Option<String>,
    /// Where the answer to a side question comes back to this task.
    side_answers: mpsc::UnboundedSender<SideAnswer>,
    last_active: Instant,
}

/// Starts the task for session `id` and returns the channel that drives it.
/// The task ends on its own once the session is idle and nobody watches it;
/// sending then fails and the caller starts a new one.
pub fn spawn(id: String, shared: Shared) -> mpsc::UnboundedSender<Cmd> {
    let (tx, rx) = mpsc::unbounded_channel();
    tokio::spawn(async move {
        let (meta, items, points) = match shared.store.load(&id).await {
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
        let (side_answers, answered) = mpsc::unbounded_channel();
        let mut session = Session {
            id,
            shared,
            items,
            index,
            points,
            meta,
            state: SessionState::Idle,
            live: broadcast::channel(1024).0,
            agent: None,
            dirty: HashSet::new(),
            flush_at: None,
            activity: None,
            turn_usage: None,
            stop_at: None,
            insert: None,
            side_answers,
            last_active: Instant::now(),
        };
        session.recover();
        session.run(rx, answered).await;
    });
    tx
}

impl Session {
    async fn run(
        mut self,
        mut cmds: mpsc::UnboundedReceiver<Cmd>,
        mut side_answers: mpsc::UnboundedReceiver<SideAnswer>,
    ) {
        let mut config = self.shared.config.clone();
        while self.exists() {
            let wake = self.flush_at.unwrap_or_else(|| Instant::now() + IDLE_CHECK);
            let deadline = self.stop_at.unwrap_or(wake);
            tokio::select! {
                _ = tokio::time::sleep_until(deadline), if self.stop_at.is_some() => {
                    if let Some(agent) = self.agent.take() {
                        agent.task.abort();
                        let _ = agent.task.await;
                    }
                    self.turn_end(Some("The CLI did not confirm the stop. Check the queue before resuming.".into())).await;
                }
                cmd = cmds.recv() => match cmd {
                    Some(cmd) => self.command(cmd).await,
                    None => break,
                },
                Some(event) = next_event(&mut self.agent) => self.agent_event(event).await,
                Some((question, answer)) = side_answers.recv() => self.side_answered(&question, answer),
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
        self.flush();
    }

    async fn command(&mut self, cmd: Cmd) {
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
                    default_model: self.meta.default_model.clone(),
                    queue: self.meta.queue.clone(),
                    draft: self.meta.draft.clone(),
                    draft_files: self.meta.draft_files.clone(),
                    draft_origin: self.meta.draft_origin.clone(),
                    side: self.meta.side.clone(),
                    len: self.items.len() as u64,
                    live: self.live.subscribe(),
                });
            }
            Cmd::Prompt {
                text,
                attachments,
                key,
                interrupt_turn,
                reply,
            } => {
                let _ = reply.send(self.prompt(text, attachments, key, interrupt_turn).await);
            }
            Cmd::Interrupt { turn, next } => self.interrupt(turn.as_deref(), next),
            Cmd::Permission { item_id, option_id } => {
                self.tell_agent(AgentCmd::Permission { item_id, option_id });
            }
            Cmd::Answer { item_id, answers } => {
                self.tell_agent(AgentCmd::Answer { item_id, answers });
            }
            Cmd::Unqueue { id } => {
                let mut next = self.meta.clone();
                next.queue.retain(|entry| entry.id != id);
                if next.queue.len() != self.meta.queue.len() {
                    self.update_queue(next).await;
                }
            }
            Cmd::EditQueued {
                previous,
                recall,
                text,
                attachments,
                reply,
            } => {
                let mut next = self.meta.clone();
                let Some(at) = next.queue.iter().position(|entry| *entry == previous) else {
                    let _ = reply.send(false);
                    return;
                };
                let saved = if let Some(base) = recall {
                    if base != next.draft_origin {
                        let _ = reply.send(false);
                        return;
                    }
                    // A late reply or lost connection must never leave the
                    // original runnable, or lose the message between writes.
                    let mut entry = next.queue.remove(at);
                    if !next.draft.is_empty() {
                        next.draft.push('\n');
                    }
                    for file in &mut entry.attachments {
                        let marker = file.marker.as_deref().unwrap_or_default();
                        if marker.is_empty()
                            || next.draft.contains(marker)
                            || !entry.text.contains(marker)
                        {
                            let unique = format!("[{}-{}]", file.name, weft_common::new_id());
                            if marker.is_empty() || !entry.text.contains(marker) {
                                entry.text.push_str(&unique);
                            } else {
                                entry.text = entry.text.replacen(marker, &unique, 1);
                            }
                            file.marker = Some(unique);
                        }
                    }
                    next.draft.push_str(&entry.text);
                    next.draft_files.extend(entry.attachments);
                    next.draft_origin = weft_common::new_id();
                    if self.update_queue(next).await {
                        self.broadcast_draft();
                        true
                    } else {
                        false
                    }
                } else if !text.trim().is_empty() || !attachments.is_empty() {
                    // Older clients still edit in place.
                    next.queue[at].text = text;
                    next.queue[at].attachments = attachments;
                    self.update_queue(next).await
                } else {
                    false
                };
                let _ = reply.send(saved);
            }
            Cmd::SendNext { id, now, turn } => {
                let at = self.meta.queue.iter().position(|entry| entry.id == id);
                if now == self.in_turn() || turn.as_deref() != self.last_turn() {
                    self.send(DaemonToClient::Error {
                        opening: false,
                        session_id: Some(self.id.clone()),
                        text: "Turn changed. Check the queue and try again.".into(),
                        key: None,
                    });
                } else if let Some(at) = at {
                    if now {
                        self.start_queued(at).await;
                    } else if at > 0 {
                        let mut next = self.meta.clone();
                        next.queue[..=at].rotate_right(1);
                        self.update_queue(next).await;
                    }
                }
            }
            Cmd::Draft {
                text,
                attachments,
                origin,
                base,
            } => {
                if !origin.is_empty()
                    && origin != self.meta.draft_origin
                    && base == self.meta.draft_origin
                {
                    let mut next = self.meta.clone();
                    next.draft_files = attachments;
                    next.draft = text;
                    next.draft_origin = origin;
                    if let Err(text) = self
                        .shared
                        .store
                        .commit(&self.id, &next, Change::Meta)
                        .await
                    {
                        self.send(DaemonToClient::Error {
                            opening: false,
                            session_id: Some(self.id.clone()),
                            text,
                            key: None,
                        });
                        return;
                    }
                    self.meta = next;
                }
                self.broadcast_draft();
            }
            Cmd::Side { text } => self.ask_side(text),
            Cmd::DismissSide => {
                if self.meta.side.take().is_some() {
                    self.side_changed();
                }
            }
            Cmd::Copy {
                target,
                through,
                reply,
            } => self.copy_to(target, through, reply),
            Cmd::Excerpt { reply } => {
                let _ = reply.send(self.excerpt());
            }
            Cmd::Rewind { item_id, reply } => {
                let _ = reply.send(self.rewind(&item_id).await);
            }
        }
    }

    /// Where the CLI's conversation stands, as something a turn can start
    /// from: `Some(None)` for the empty conversation, `None` when it
    /// cannot be told exactly (the CLI has said nothing to mark it by).
    fn point(&self) -> Option<Option<Origin>> {
        match (&self.meta.cli_session, &self.meta.origin) {
            (Some(session), _) => self.meta.mark.clone().map(|at| {
                Some(Origin {
                    session: session.clone(),
                    at: Some(at),
                })
            }),
            (None, Some(origin)) => origin.at.is_some().then(|| Some(origin.clone())),
            (None, None) => Some(None),
        }
    }

    /// Goes back to before the user's message `item_id`: drops it and what
    /// follows, hands its text back to an empty message box, and has the
    /// next turn start from the CLI's conversation as it stood then.
    async fn rewind(&mut self, item_id: &str) -> Result<(), String> {
        if self.in_turn() {
            return Err("the session is in the middle of a turn".to_string());
        }
        if !self.meta.draft.is_empty() || !self.meta.draft_files.is_empty() {
            return Err("clear the draft before rewinding".to_string());
        }
        if self.launch()?.cli == Cli::Agy {
            return Err("Antigravity cannot go back in a conversation".to_string());
        }
        let found = self
            .index
            .get(item_id)
            .map(|&at| (at, &self.items[at].body));
        let Some((
            at,
            ItemBody::User {
                text, attachments, ..
            },
        )) = found
        else {
            return Err("there is no such message".to_string());
        };
        let text = text.clone();
        let attachments = attachments.clone();
        let Some(point) = self.points.get(&(at as u64)).cloned() else {
            return Err("this message is from before Weft could go back to one".to_string());
        };
        self.flush();
        let mut next = self.meta.clone();
        match (next.cli_session.clone(), point) {
            // The conversation itself goes back: its next turn leaves out
            // what came after the point. A copy keeps the names of what it
            // copied, so the point is one of this conversation too.
            (Some(session), Some(Origin { at, .. })) => {
                next.mark = at.clone();
                next.origin = Some(Origin { session, at });
            }
            // Back to the empty conversation, or a fork that has not had a
            // turn of its own.
            (_, point) => {
                next.cli_session = None;
                next.mark = None;
                next.origin = point;
            }
        }
        next.draft_files = attachments;
        next.draft = text;
        next.draft_origin = weft_common::new_id();
        self.shared
            .store
            .commit(&self.id, &next, Change::Cut(at as u64))
            .await?;
        self.meta = next;
        self.agent = None;
        self.items.truncate(at);
        self.index.retain(|_, held| *held < at);
        self.points.retain(|ord, _| *ord < at as u64);
        self.send(DaemonToClient::Cut {
            session_id: self.id.clone(),
            len: at as u64,
        });
        self.broadcast_draft();
        self.set_state(SessionState::Idle);
        Ok(())
    }

    fn broadcast_draft(&self) {
        self.send(DaemonToClient::Draft {
            session_id: self.id.clone(),
            text: self.meta.draft.clone(),
            attachments: self.meta.draft_files.clone(),
            origin: self.meta.draft_origin.clone(),
        });
    }

    /// Resolve the visible prefix and its native checkpoint together. The
    /// CLI copies the conversation only when the fork gets its first prompt.
    fn fork_point(&self, through: Option<(u32, u32)>) -> Result<(usize, Option<Origin>), String> {
        if self.in_turn() {
            return Err("the session is in the middle of a turn".into());
        }
        let cli = self.launch()?.cli;
        if let Some((index, version)) = through {
            let index = index as usize;
            if !self.items.get(index).is_some_and(|i| {
                i.seq == u64::from(version)
                    && i.parent.is_none()
                    && matches!(i.body, ItemBody::Agent { done: true, .. })
            }) {
                return Err("the reply changed".into());
            }
            if let Some(next) = self
                .items
                .iter()
                .skip(index + 1)
                .find(|i| i.parent.is_none() && matches!(i.body, ItemBody::User { .. }))
            {
                // Only the next prompt's saved checkpoint bounds the native
                // history. Never substitute the latest state for a lost point.
                if cli == Cli::Agy {
                    return Err("no historical checkpoint for this agent".into());
                }
                let point = self
                    .points
                    .get(&next.ord)
                    .and_then(Option::as_ref)
                    .filter(|point| point.at.is_some())
                    .ok_or("no historical checkpoint for this turn")?;
                return Ok((next.ord as usize, Some(point.clone())));
            }
        }
        // Even the latest reply can be a partial answer closed after a CLI
        // exit. An unbounded copy could include later turns from the source.
        let origin = match cli {
            Cli::Codex if through.is_some() => Some(
                self.point()
                    .flatten()
                    .ok_or("wait for a new Codex reply before forking")?,
            ),
            Cli::Claude => self
                .point()
                .ok_or("wait for a new Claude reply before forking")?,
            _ => self.meta.origin.clone().or_else(|| {
                let session = self.meta.cli_session.clone()?;
                let at = self.meta.mark.clone();
                Some(Origin { session, at })
            }),
        };
        Ok((self.items.len(), origin))
    }

    /// Store the fork with a line under the copied items and its own title.
    fn copy_to(
        &mut self,
        target: String,
        through: Option<(u32, u32)>,
        reply: oneshot::Sender<Result<(), String>>,
    ) {
        let (end, origin) = match self.fork_point(through) {
            Ok(point) => point,
            Err(problem) => {
                let _ = reply.send(Err(problem));
                return;
            }
        };
        self.flush();
        let seq = self.meta.seq + 1;
        // A fork that is forked before its first turn already ends in it.
        let marked = self.items[..end].last().is_none_or(
            |item| matches!(&item.body, ItemBody::Notice { text, .. } if text == "forked"),
        );
        let line = (!marked).then(|| Item {
            id: format!("notice-{seq}"),
            ord: end as u64,
            seq,
            at: now_ms(),
            parent: None,
            body: ItemBody::Notice {
                level: NoticeLevel::Info,
                text: "forked".to_string(),
            },
        });
        let meta = Meta {
            origin,
            title: self.meta.title.clone(),
            seq,
            usage: if end == self.items.len() {
                self.meta.usage
            } else {
                Default::default()
            },
            default_model: self.meta.default_model.clone(),
            ..Meta::default()
        };
        self.shared
            .store
            .copy(&self.id, target, end as u64, line, meta, reply);
    }

    /// Shows the side question and has the CLI answer it beside this task,
    /// from a copy of the conversation as it is now.
    fn ask_side(&mut self, question: String) {
        let failed = |problem: String| (None, problem);
        let (answer, problem) = match self.launch() {
            Ok(launch) => {
                // The conversation as it is now; a fork that has not had a
                // turn has the one it began with, and one that went back
                // ends where it went back to.
                let own = self.meta.cli_session.clone();
                let from = self
                    .meta
                    .origin
                    .clone()
                    .or_else(|| own.map(|session| Origin { session, at: None }));
                let (answers, asked) = (self.side_answers.clone(), question.clone());
                tokio::spawn(async move {
                    let answer = agent::side_question(&launch, from.as_ref(), &asked).await;
                    let _ = answers.send((asked, answer));
                });
                (None, String::new())
            }
            Err(problem) => failed(problem),
        };
        self.meta.side = Some(SideNote {
            question,
            answer,
            problem,
        });
        self.side_changed();
    }

    /// Fills in the answer, unless the question was replaced or dismissed
    /// while the CLI worked.
    fn side_answered(&mut self, question: &str, answer: Result<String, String>) {
        let Some(side) = &mut self.meta.side else {
            return;
        };
        if side.question != question || side.answer.is_some() || !side.problem.is_empty() {
            return;
        }
        match answer {
            Ok(text) => side.answer = Some(text),
            Err(problem) => side.problem = problem,
        }
        self.side_changed();
    }

    fn side_changed(&mut self) {
        self.save_meta();
        self.send(DaemonToClient::Side {
            session_id: self.id.clone(),
            side: self.meta.side.clone(),
        });
    }

    fn tell_agent(&self, cmd: AgentCmd) {
        if let Some(agent) = &self.agent {
            let _ = agent.tx.send(cmd);
        }
    }

    fn last_turn(&self) -> Option<&str> {
        self.items
            .iter()
            .rev()
            .find(|item| item.parent.is_none() && matches!(item.body, ItemBody::User { .. }))
            .map(|item| item.id.as_str())
    }

    fn is_current_turn(&self, id: &str) -> bool {
        self.in_turn() && self.last_turn() == Some(id)
    }

    fn interrupt(&mut self, turn: Option<&str>, next: Option<String>) {
        if !self.in_turn()
            || next
                .as_ref()
                .is_some_and(|id| !self.meta.queue.iter().any(|entry| &entry.id == id))
        {
            return;
        }
        if turn.is_some_and(|id| !self.is_current_turn(id)) {
            return;
        }
        self.insert = next;
        if self.stop_at.is_none() {
            self.stop_at = Some(Instant::now() + Duration::from_secs(4));
            self.tell_agent(AgentCmd::Interrupt);
        }
    }

    /// The question the session waits with, or the beginning of the agent's
    /// last answer, on one line. Nothing when the agent has not spoken
    /// since the user's last message.
    fn excerpt(&self) -> String {
        let own = self.items.iter().rev().filter(|item| item.parent.is_none());
        let mut said = "";
        for item in own {
            said = match &item.body {
                ItemBody::Agent { text, .. } if !text.trim().is_empty() => text,
                ItemBody::Permission {
                    title,
                    chosen: None,
                    ..
                } => title,
                ItemBody::Question {
                    questions,
                    answers: None,
                } => questions.first().map_or("", |first| &first.text),
                ItemBody::Notice {
                    level: NoticeLevel::Error,
                    text,
                } => text,
                ItemBody::User { .. } => break,
                _ => continue,
            };
            break;
        }
        let line = said.split_whitespace().collect::<Vec<_>>().join(" ");
        agent::clip(&line, EXCERPT_CHARS)
    }

    /// Starts a turn, or queues the prompt when one is running. The message
    /// or the queued prompt has `key` as its id; a prompt the session
    /// already holds under its key arrived before and is not taken again.
    async fn prompt(
        &mut self,
        text: String,
        attachments: Vec<Attachment>,
        key: Option<String>,
        interrupt_turn: Option<String>,
    ) -> Result<(), String> {
        let held = |key: &String| {
            self.index.contains_key(key) || self.meta.queue.iter().any(|queued| &queued.id == key)
        };
        if key.as_ref().is_some_and(held) {
            return Ok(());
        }
        if interrupt_turn
            .as_ref()
            .is_some_and(|turn| !self.is_current_turn(turn))
        {
            return Err("the turn to interrupt has ended; retry as a normal message".into());
        }
        if !self.in_turn() {
            return self.start_turn(text, attachments, key).await;
        }
        let id = key.unwrap_or_else(weft_common::new_id);
        let mut next = self.meta.clone();
        next.queue.push(Queued {
            id: id.clone(),
            text,
            attachments,
        });
        self.commit_queue(next).await?;
        if let Some(turn) = interrupt_turn {
            self.interrupt(Some(&turn), Some(id));
        }
        Ok(())
    }

    async fn update_queue(&mut self, next: Meta) -> bool {
        if let Err(text) = self.commit_queue(next).await {
            self.send(DaemonToClient::Error {
                opening: false,
                session_id: Some(self.id.clone()),
                text,
                key: None,
            });
            return false;
        }
        true
    }

    async fn commit_queue(&mut self, next: Meta) -> Result<(), String> {
        self.shared
            .store
            .commit(&self.id, &next, Change::Meta)
            .await?;
        self.meta = next;
        self.queue_changed();
        Ok(())
    }

    fn queue_changed(&self) {
        self.send(DaemonToClient::Queue {
            session_id: self.id.clone(),
            queue: self.meta.queue.clone(),
        });
    }

    /// Starts a turn nobody is waiting on an answer for; a failure to start
    /// is shown in the session.
    async fn start_queued(&mut self, at: usize) {
        let queued = self.meta.queue[at].clone();
        if let Err(problem) = self
            .start_turn(queued.text, queued.attachments, Some(queued.id))
            .await
        {
            self.notice(NoticeLevel::Error, problem);
            self.save_meta();
            self.set_state(SessionState::Error);
        }
    }

    /// Starts a turn with a message of the user's, which has the id `id`
    /// when it was given one before: a queued prompt keeps its own.
    async fn start_turn(
        &mut self,
        text: String,
        attachments: Vec<Attachment>,
        id: Option<String>,
    ) -> Result<(), String> {
        let activity = weft_common::release::ACTIVITY
            .try_read()
            .map_err(|_| "an update is in progress; retry shortly")?;
        // Settings that changed in the middle of the last turn count now.
        self.drop_stale_agent();
        if self.agent.is_none() {
            let launch = self.launch()?;
            let history = match (&self.meta.cli_session, &self.meta.origin) {
                (Some(_), Some(origin)) => History::Back(origin.clone()),
                (Some(id), None) => History::Resume(id.clone()),
                (None, Some(origin)) => History::Copy(origin.clone()),
                (None, None) => History::Empty,
            };
            let (events_tx, events) = mpsc::unbounded_channel();
            let (tx, task) = agent::spawn(launch.clone(), history, events_tx);
            self.agent = Some(Agent {
                tx,
                task,
                events,
                launch,
            });
        }
        let mut next = self.meta.clone();
        if next.title.is_empty() {
            // A message that is its attachments is named after the first.
            let said = match (text.trim(), attachments.first()) {
                ("", Some(first)) => &first.name,
                _ => &text,
            };
            next.title = title_from(said);
        }
        let point = self.point();
        // The previous checkpoint belongs only to this prompt. A crash
        // before the next mark must not attach it to a later prompt too.
        next.mark = None;
        next.seq += 1;
        let item = Item {
            id: id.unwrap_or_else(|| format!("user-{}", next.seq)),
            seq: next.seq,
            ord: self.items.len() as u64,
            at: now_ms(),
            parent: None,
            body: ItemBody::User {
                text: text.clone(),
                attachments: attachments.clone(),
                stats: None,
            },
        };
        next.queue.retain(|entry| entry.id != item.id);
        let dequeued = next.queue.len() != self.meta.queue.len();
        self.shared
            .store
            .commit(
                &self.id,
                &next,
                Change::Start(Box::new(item.clone()), point.clone()),
            )
            .await?;
        self.meta = next;
        if let Some(point) = point {
            self.points.insert(item.ord, point);
        }
        self.index.insert(item.id.clone(), self.items.len());
        self.items.push(item.clone());
        self.send(DaemonToClient::Upsert {
            session_id: self.id.clone(),
            item,
        });
        if dequeued {
            self.queue_changed();
        }
        self.activity = Some(activity);
        self.turn_usage = None;
        self.tell_agent(AgentCmd::Prompt { text, attachments });
        self.set_state(SessionState::Running);
        Ok(())
    }

    fn launch(&self) -> Result<Launch, String> {
        launch(&self.shared.config.borrow(), &self.id, true)
    }

    async fn agent_event(&mut self, event: AgentEvent) {
        self.last_active = Instant::now();
        match event {
            AgentEvent::Model(model) => {
                if self
                    .agent
                    .as_ref()
                    .is_some_and(|agent| agent.launch.model.is_none())
                {
                    self.meta.default_model = Some(model);
                    self.save_meta();
                    self.send_state();
                }
            }
            AgentEvent::CliSession(id) => {
                // A conversation the session did not go on with is one the
                // CLI began for it.
                if self.meta.cli_session.as_deref() != Some(id.as_str()) {
                    self.shared.store.put_started(&id);
                }
                self.meta.cli_session = Some(id);
                // A fork has a conversation of its own from here on, and a
                // conversation that went back has left out what came after.
                self.meta.origin = None;
                self.save_meta();
            }
            AgentEvent::Mark(mark) => {
                self.meta.mark = mark;
                if self.meta.mark.is_none() {
                    self.save_meta();
                }
            }
            AgentEvent::Upsert { id, body } => self.upsert(id, body),
            AgentEvent::Inside { parent, id, body } => self.place(id, body, Some(parent)),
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
                self.turn_usage = Some(usage);
                self.meta.usage = usage;
                self.send_state();
            }
            AgentEvent::Title(title) => {
                self.meta.title = title;
                self.save_meta();
                self.report();
            }
            AgentEvent::TurnEnd { error } => self.turn_end(error).await,
            AgentEvent::Exited { error } => {
                self.agent = None;
                if self.in_turn() {
                    self.turn_end(Some(error.unwrap_or_else(|| "the CLI exited".to_string())))
                        .await;
                } else if let Some(error) = error {
                    tracing::warn!("agent of session {} stopped: {error}", self.id);
                }
            }
        }
        // A turn waits for the user exactly while a permission request or a
        // question is open.
        if self.in_turn() {
            let waiting = self.items.iter().rev().take(64).any(|item| {
                matches!(
                    &item.body,
                    ItemBody::Permission { chosen: None, .. }
                        | ItemBody::Question { answers: None, .. }
                )
            });
            let state = if waiting {
                SessionState::NeedsInput
            } else {
                SessionState::Running
            };
            self.set_state(state);
        }
    }

    async fn turn_end(&mut self, error: Option<String>) {
        self.settle();
        if let Some(&index) = self.last_turn().and_then(|id| self.index.get(id)) {
            let item = &mut self.items[index];
            if let ItemBody::User { text, stats, .. } = &mut item.body {
                // Restore the pre-command checkpoint only after a successful
                // command that finished without advancing native history.
                if error.is_none()
                    && self.stop_at.is_none()
                    && self.meta.mark.is_none()
                    && self
                        .agent
                        .as_ref()
                        .is_some_and(|agent| agent.launch.can_finish_without_turn(text))
                {
                    self.meta.mark = self
                        .points
                        .get(&item.ord)
                        .and_then(Option::as_ref)
                        .and_then(|point| point.at.clone());
                }
                *stats = Some(TurnStats {
                    elapsed_ms: now_ms().saturating_sub(item.at),
                    usage: self.turn_usage.take(),
                });
                self.touch(index);
            }
        }
        self.activity = None;
        let interrupted = self.stop_at.take().is_some();
        if interrupted && error.is_none() {
            self.notice(NoticeLevel::Info, "interrupted".to_string());
        }
        let next = if interrupted {
            self.insert
                .take()
                .filter(|_| error.is_none())
                .and_then(|id| self.meta.queue.iter().position(|entry| entry.id == id))
        } else {
            (error.is_none() && !self.meta.queue.is_empty()).then_some(0)
        };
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
        if let Some(at) = next {
            self.start_queued(at).await;
        }
    }

    /// Closes everything a turn left open: streaming prose, running tools,
    /// unanswered permission requests and questions.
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
                ItemBody::Tool { status, .. } | ItemBody::Compaction { status, .. } => {
                    *status = ToolStatus::Failed
                }
                ItemBody::Permission { chosen, .. } => *chosen = Some("cancelled".to_string()),
                ItemBody::Question { answers, .. } => *answers = Some(Vec::new()),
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
        let count = self.meta.queue.len();
        self.meta
            .queue
            .retain(|entry| !self.index.contains_key(&entry.id));
        if self.meta.queue.len() != count {
            self.save_meta();
        }
        if self.items.iter().any(|item| is_open(&item.body)) {
            self.settle();
            self.notice(NoticeLevel::Warn, "daemon_restarted".to_string());
            self.save_meta();
        }
        // The CLI that was answering a side question is gone with the task.
        if let Some(side) = &mut self.meta.side {
            if side.answer.is_none() && side.problem.is_empty() {
                side.problem = "the daemon restarted before the answer came".to_string();
                self.save_meta();
            }
        }
    }

    /// False once the hub no longer lists this session.
    fn exists(&self) -> bool {
        self.shared.config.borrow().sessions.contains_key(&self.id)
    }

    /// Stops an idle agent whose launch settings are out of date. One in
    /// the middle of a turn goes on; the next turn starts a new one.
    fn config_changed(&mut self) {
        if !self.in_turn() {
            self.drop_stale_agent();
        }
    }

    fn drop_stale_agent(&mut self) {
        let stale = self
            .agent
            .as_ref()
            .is_some_and(|agent| self.launch().ok().as_ref() != Some(&agent.launch));
        if stale {
            self.agent = None;
        }
    }

    fn in_turn(&self) -> bool {
        matches!(self.state, SessionState::Running | SessionState::NeedsInput)
    }

    /// Inserts an item or replaces the body of the one with the same id.
    fn upsert(&mut self, id: String, body: ItemBody) {
        self.place(id, body, None);
    }

    /// Inserts an item, or replaces the body of the one with the same id.
    /// `parent` is the tool call a new item was made inside, if it was.
    fn place(&mut self, id: String, body: ItemBody, parent: Option<String>) {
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
                    at: now_ms(),
                    parent,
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
            default_model: self.meta.default_model.clone(),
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

pub fn launch(config: &Config, id: &str, require_access: bool) -> Result<Launch, String> {
    let spec = config.available_session(id, require_access)?;
    let bot = bot_launch(config, &spec.bot_id, &spec.cwd)?;
    Ok(Launch {
        model: bot.model.or_else(|| spec.model.clone()),
        effort: bot.cli.effort(spec.effort),
        ..bot
    })
}

/// The launch settings of bot `bot_id` for a session in `cwd` that has no
/// model or effort of its own.
pub fn bot_launch(config: &Config, bot_id: &str, cwd: &str) -> Result<Launch, String> {
    let bot = config.bots.get(bot_id).ok_or("unknown bot")?;
    let mut provider = if bot.native_auth {
        None
    } else if let Some(id) = &bot.provider_id {
        Some(config.profiles.provider(id)?)
    } else {
        config.provider.clone()
    };
    let mut env = match &bot.env_id {
        Some(id) => config.profiles.env(id)?,
        None => bot.env.clone(),
    };
    if let (Some(provider), Some(_)) = (&mut provider, &config.via) {
        provider.base_url = if bot.provider_id.is_some() {
            format!(
                "{}/to/{}",
                config.door,
                crate::profiles::destination(provider)
            )
        } else {
            config.door.clone()
        };
        via::skip_proxy(&mut env);
    }
    Ok(Launch {
        generation: agent::GENERATION.load(std::sync::atomic::Ordering::Relaxed),
        native_auth: bot.native_auth,
        cli: bot.cli,
        cwd: workspace::expand_home(cwd),
        data_dir: config.data_dir.clone(),
        model: bot.model.clone(),
        effort: bot.cli.effort(None),
        provider,
        env,
    })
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
            | ItemBody::Compaction {
                status: ToolStatus::Running,
                ..
            }
            | ItemBody::Permission { chosen: None, .. }
            | ItemBody::Question { answers: None, .. }
    )
}

/// A session is named after the first line of its first prompt.
pub(crate) fn title_from(prompt: &str) -> String {
    let line = prompt
        .lines()
        .find(|line| !line.trim().is_empty())
        .unwrap_or("")
        .trim();
    agent::clip(line, 48)
}

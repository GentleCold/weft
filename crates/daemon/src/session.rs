//! One task per live session. It owns the session's items, starts the agent
//! CLI when a prompt arrives, applies what the agent reports, stores it and
//! broadcasts it to the clients that have the session open.
//!
//! Beside its items a session keeps what belongs to it but is no part of the
//! conversation: the queue and the draft of the message box.
//!
//! Prompts join a durable queue before steering or waiting. When a turn ends well
//! the oldest one starts the next turn. After an error or a stop the queue
//! stays as it is, for the user to send or drop.

mod archiving;
mod checkpoint;
mod continuation;
pub(crate) mod dispatch;
mod files;
mod input;
mod live;
pub(crate) mod proposal;
mod queue;
mod remote;
pub(crate) mod runs;
mod start;
mod steer;

use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Arc;
use std::time::Duration;

use tokio::sync::{mpsc, oneshot, watch};
use tokio::time::Instant;
use weft_proto::{
    now_ms, Attachment, Cli, DaemonToClient, Delivery, Effort, Item, ItemBody, LinkAction,
    MessageRoute, NoticeLevel, Preset, PromptIntent, Queued, Reply, SendMode, SendStatus,
    SessionSpec, SessionState, ToolStatus, TurnStats, Usage, UserResponse,
};

use crate::agent::{self, AgentCmd, AgentEvent, History, Launch, Origin, Outcome};
use crate::store::{Change, Meta, Resident, Store};
use crate::via;
use crate::workspace;

// Count escaped JSON bytes without keeping an extra copy of a long turn.
#[derive(Default)]
struct Bytes(usize);

impl std::io::Write for Bytes {
    fn write(&mut self, part: &[u8]) -> std::io::Result<usize> {
        self.0 = self.0.saturating_add(part.len());
        Ok(part.len())
    }

    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

pub(crate) fn json_bytes(value: &impl serde::Serialize) -> usize {
    let mut size = Bytes::default();
    if serde_json::to_writer(&mut size, value).is_ok() {
        size.0
    } else {
        usize::MAX
    }
}

const TOO_LONG: &str =
    "Message too long. Attach the text as a file or split it into shorter messages.";

fn check_message(text: &str, files: &[Attachment]) -> Result<(), String> {
    if text.len() > weft_proto::PROMPT_LIMIT
        || json_bytes(&(text, files)) > weft_proto::PROMPT_LIMIT
    {
        return Err(TOO_LONG.into());
    }
    Ok(())
}

fn check_draft(meta: &Meta) -> Result<(), String> {
    if meta.draft_origin.len() > 128 {
        return Err("Invalid draft revision.".into());
    }
    check_message(&meta.draft, &meta.draft_files)
}

/// Streamed text is written to disk at most this often.
const FLUSH_EVERY: Duration = Duration::from_millis(250);
/// How often an idle session checks whether it can let go of resources.
const IDLE_CHECK: Duration = Duration::from_secs(15);
/// An idle CLI process is stopped after this long; the next prompt resumes it.
const AGENT_IDLE: Duration = Duration::from_secs(20 * 60);

/// What the hub last told this machine.
#[derive(Default)]
pub struct Config {
    pub reader: Option<Arc<crate::reader::Reader>>,
    pub preparing: std::sync::Mutex<HashSet<String>>,
    pub presets: HashMap<String, Preset>,
    pub thread_defaults: Vec<weft_proto::ThreadSelection>,
    pub projects: Vec<weft_proto::ProjectLocation>,
    pub project_registration: bool,
    pub thread_deletion: bool,
    pub thread_switch: bool,
    pub reserved_worktrees: std::sync::Mutex<HashSet<(String, String)>>,
    pub catalog_tx: Option<mpsc::Sender<proposal::CatalogRequest>>,
    pub sessions: HashMap<String, SessionSpec>,
    /// Last archive revision observed in this machine's configuration.
    pub archive_serial: u64,
    pub purged: HashSet<String>,
    pub profiles: crate::profiles::Profiles,
    /// Launch the CLI with the local forwarding address.
    pub via: bool,
    /// The address on this machine that agents are then given in the
    /// provider's place; see `via::door`.
    pub door: String,
    pub data_dir: PathBuf,
}

impl Config {
    pub fn readable_session(&self, id: &str) -> Result<&SessionSpec, &'static str> {
        self.sessions.get(id).ok_or("unknown session")
    }

    pub fn archived_since(&self, id: &str, serial: u64) -> bool {
        self.sessions
            .get(id)
            .is_some_and(|s| s.archive_revision > serial)
    }

    pub fn issued(&self, id: &str) -> u64 {
        // Even a command drained after restoration keeps the old boundary.
        if self.sessions.get(id).is_some_and(|s| s.archived) {
            0
        } else {
            self.archive_serial
        }
    }

    pub fn available_at(
        &self,
        id: &str,
        issued: u64,
        require_access: bool,
    ) -> Result<&SessionSpec, &'static str> {
        let spec = self.available_session(id, require_access)?;
        if spec.archive_revision > issued {
            return Err("This change predates an archive. Reopen the thread, then retry.");
        }
        Ok(spec)
    }

    pub fn available_session(
        &self,
        id: &str,
        require_access: bool,
    ) -> Result<&SessionSpec, &'static str> {
        let spec = self.readable_session(id)?;
        if spec.archived {
            return Err(ARCHIVED);
        }
        if require_access && spec.needs_access {
            return Err("confirm full access before continuing this session");
        }
        Ok(spec)
    }
}

pub const ARCHIVED: &str = "This thread is archived. Restore it before making changes.";

/// A status report for the hub.
pub struct Status {
    pub location: Option<Arc<weft_proto::LocationRequest>>,
    pub events: Option<weft_proto::EventMarks>,
    pub id: String,
    pub state: SessionState,
    pub background: bool,
    pub question_seq: Option<u64>,
    pub through: u64,
}

/// What every session task shares.
#[derive(Clone)]
pub struct Shared {
    pub node: std::sync::Weak<crate::node::Node>,
    pub store: Store,
    pub uploads: crate::uploads::Uploads,
    pub config: watch::Receiver<Arc<Config>>,
    pub status: mpsc::UnboundedSender<Status>,
}

pub struct Prompt {
    pub text: String,
    pub attachments: Vec<Attachment>,
    pub effort: Option<Effort>,
    pub key: Option<String>,
    pub during: Option<PromptIntent>,
    pub draft: Option<Vec<String>>,
    pub notify: Option<std::collections::BTreeMap<String, String>>,
}

pub enum Cmd {
    #[cfg(test)]
    TestEvent(Box<AgentEvent>),
    Propose(Box<proposal::Request>),
    Remote(remote::Update),
    Prepared(Box<proposal::Prepared>),
    Schedule {
        run_id: String,
        change: weft_proto::Schedule,
        receipt: input::Receipt,
    },
    Due {
        action: crate::agenda::Due,
        done: oneshot::Sender<bool>,
    },
    Dispatch(dispatch::Request),
    Receive(dispatch::Envelope),
    Sent {
        thread: String,
        id: String,
        status: SendStatus,
    },
    ChangeFiles {
        selection: weft_proto::FileSelection,
        restore: bool,
        receipt: input::Receipt,
    },
    Stash {
        run_id: String,
        key: String,
        edit: weft_proto::StashEdit,
        reply: oneshot::Sender<Result<(), String>>,
    },
    Authorization {
        id: String,
        reply: oneshot::Sender<Reply>,
    },
    Edits {
        keys: Vec<String>,
        reply: oneshot::Sender<Edits>,
    },
    Open {
        after: u64,
        reply: oneshot::Sender<Result<Opened, String>>,
    },
    FlushHistory(oneshot::Sender<bool>),
    Prompt {
        run_id: String,
        message: Prompt,
        reply: PromptReply,
    },
    SnapshotReady(oneshot::Sender<bool>),
    PrepareArchive {
        request_id: String,
        ready: mpsc::UnboundedSender<(String, bool)>,
        release: oneshot::Receiver<()>,
    },
    PrepareRun {
        run_id: String,
        next: Box<SessionSpec>,
        checkout: bool,
        selected: Option<crate::worktree::Selection>,
        ticket: Option<String>,
        reply: oneshot::Sender<Result<String, String>>,
    },
    RunHistory(oneshot::Sender<Reply>),
    ForkPoint(oneshot::Sender<Reply>),
    RunDirectory(u64, oneshot::Sender<Option<String>>),
    InputExcerpt(oneshot::Sender<String>),
    StopTask {
        item_id: String,
        task: String,
    },
    Respond {
        item_id: String,
        response: UserResponse,
        during: Option<PromptIntent>,
        effort: Option<Effort>,
        receipt: input::Receipt,
    },
    Unqueue {
        id: String,
    },
    RecallQueued {
        id: String,
        base: String,
        reply: oneshot::Sender<bool>,
    },
    SendNext {
        id: String,
        now: bool,
        turn: Option<String>,
    },
    /// The unsent text of the message box, as the device `origin` has it.
    Draft {
        author: Option<DraftAuthor>,
        text: String,
        attachments: Vec<Attachment>,
        origin: String,
        base: String,
        reply: oneshot::Sender<Result<(), String>>,
    },
    /// Fork a completed prefix, even while a later turn is running.
    /// Only the idle thread can be copied through its very last item.
    Copy {
        through: Option<(u32, u64)>,
        target: crate::store::Target,
        reply: oneshot::Sender<Result<(), String>>,
    },
    /// Goes back to before the user's message `item_id`; see
    /// `ClientToDaemon::Rewind`.
    Rewind {
        item_id: String,
        reply: oneshot::Sender<Result<(), String>>,
    },
}

type PromptReply = oneshot::Sender<Result<Receipt, String>>;

impl Cmd {
    // Poll Git beside the session loop. Only the writer may inspect the
    // ticket, current run, archive revision and queue after the check.
    async fn confirm_checkout(mut self, issued: u64) -> Option<(u64, Self)> {
        let Self::PrepareRun {
            next,
            selected: Some(tree),
            reply,
            ..
        } = &mut self
        else {
            unreachable!()
        };
        let branch = next.worktree.as_deref().unwrap_or_default();
        let result = tokio::select! {
            _ = reply.closed() => return None,
            result = tree.confirm(&next.root, &next.cwd, branch) => result,
        };
        if let Err(error) = result {
            if let Self::PrepareRun { reply, .. } = self {
                let _ = reply.send(Err(error));
            }
            return None;
        }
        Some((issued, self))
    }

    // Only a transcript change can advance the cursor. Keep cold opens
    // and edits to the composer independent of the history writer.
    fn needs_versions(&self) -> bool {
        !matches!(
            self,
            Self::Open { .. }
                | Self::FlushHistory(_)
                | Self::Edits { .. }
                | Self::RunDirectory(..)
                | Self::RunHistory(_)
                | Self::ForkPoint(_)
                | Self::InputExcerpt(_)
                | Self::Authorization { .. }
                | Self::PrepareArchive { .. }
                | Self::SnapshotReady(_)
                | Self::Draft { .. }
                | Self::Stash { .. }
                | Self::Unqueue { .. }
                | Self::RecallQueued { .. }
        )
    }
}

pub enum Receipt {
    Stored,
    Withdrawn,
}

// Only the live subscription that wrote a draft can omit its echo.
// Neither a client-provided revision nor a reused stream number is proof.
#[derive(Clone, Default)]
pub struct DraftAuthor(Arc<()>);

pub struct Draft {
    author: Option<DraftAuthor>,
    text: String,
    attachments: Vec<Attachment>,
    origin: String,
}

impl Draft {
    pub fn for_reader(&self, id: &str, reader: &DraftAuthor) -> DaemonToClient {
        let own = self
            .author
            .as_ref()
            .is_some_and(|a| Arc::ptr_eq(&a.0, &reader.0));
        DaemonToClient::Draft {
            session_id: id.into(),
            text: (!own).then(|| self.text.clone()),
            attachments: self.attachments.clone(),
            origin: self.origin.clone(),
        }
    }
}

pub struct Edits {
    pub delivered: Vec<String>,
    pub withdrawn: Vec<String>,
    pub drafts: watch::Receiver<Arc<Draft>>,
}

/// The answer to `Cmd::Open`: what the client is missing, plus live updates.
pub struct Opened {
    pub history: Option<crate::store::History>,
    pub inherited: Option<weft_proto::ForkPrefix>,
    pub queue: watch::Receiver<Arc<Vec<Queued>>>,
    /// How many items the session has.
    pub len: u64,
    pub live: live::Cursor,
    pub attention: watch::Receiver<Arc<Attention>>,
}

#[derive(PartialEq)]
pub struct Attention {
    pub run_id: String,
    pub history_end: u64,
    pub state: SessionState,
    pub usage: Usage,
    pub default_model: Option<String>,
    pub active_model: Option<String>,
    pub effort_options: Option<weft_proto::EffortOptions>,
    pub commands: Option<Arc<Vec<weft_proto::SlashCommand>>>,
    pub hidden_files: Arc<weft_proto::FileSelection>,
    pub turn: Option<String>,
    pub through: u64,
    pub blocking: Option<u64>,
    pub items: Arc<Vec<Item>>,
}

fn agent_card(item: &Item) -> bool {
    item.parent.is_none()
        && matches!(&item.body,
        ItemBody::Tool { agent: Some(_), diffs, .. } if diffs.is_empty())
}

fn needs_reply(item: &Item) -> bool {
    if let ItemBody::Permission {
        proposal: Some(plan),
        ..
    } = &item.body
    {
        if matches!(plan.as_ref(), weft_proto::Proposal::Remote { .. }) {
            return false;
        }
    }
    matches!(
        item.body,
        ItemBody::Permission { chosen: None, .. } | ItemBody::Question { answers: None, .. }
    )
}

/// Send the file list and counts first. Materialize a large patch only
/// when the reader opens it at this exact version.
pub fn summary(item: &Item, history: bool) -> Option<Item> {
    if let Some(short) = crate::store::long_excerpt(item) {
        return Some(short);
    }
    let ItemBody::Tool {
        tool,
        agent,
        task,
        label,
        status,
        diffs,
    } = &item.body
    else {
        return None;
    };
    if diffs.is_empty()
        || !history && diffs.iter().map(|d| d.patch.len()).sum::<usize>() <= 32 << 10
    {
        return None;
    }
    let diffs = diffs
        .iter()
        .enumerate()
        .map(|(index, diff)| {
            if diff.patch.is_empty() {
                return diff.clone();
            }
            let mut added = 0;
            let mut removed = 0;
            let mut inside = false;
            for line in diff.patch.lines() {
                inside |= line.starts_with("@@ ");
                if line.starts_with('+') && (inside || !line.starts_with("+++ ")) {
                    added += 1;
                }
                if line.starts_with('-') && (inside || !line.starts_with("--- ")) {
                    removed += 1;
                }
            }
            weft_proto::FileDiff {
                path: diff.path.clone(),
                patch: String::new(),
                source: Some(weft_proto::PatchSource {
                    id: item.id.clone(),
                    ord: item.ord,
                    seq: item.seq,
                    index: index as u32,
                    added,
                    removed,
                }),
            }
        })
        .collect();
    Some(Item {
        source_bytes: None,
        id: item.id.clone(),
        ord: item.ord,
        seq: item.seq,
        at: item.at,
        parent: item.parent.clone(),
        body: ItemBody::Tool {
            tool: *tool,
            agent: agent.clone(),
            task: task.clone(),
            label: label.clone(),
            status: *status,
            diffs,
        },
    })
}

struct PendingControl {
    draft: Option<String>,
    replies: Vec<PromptReply>,
}

struct Agent {
    /// Some Codex connections accept new turns after an asynchronous question
    /// but finish them before recording the input. Resume once it is safe.
    resume_when_idle: bool,
    request_token: String,
    request_label: Option<String>,
    locations: crate::uploads::Locations,
    commands: Option<agent::Commands>,
    model: Option<String>,
    default_effort: Option<Effort>,
    tx: mpsc::UnboundedSender<AgentCmd>,
    task: tokio::task::JoinHandle<bool>,
    /// A control is confirmed by its durable notice. Dropping the agent
    /// drops any outstanding receipts, rejecting them at the originating socket.
    controls: HashMap<String, PendingControl>,
    events: agent::AgentEvents,
    /// What it was started with. When the configuration asks for something
    /// else, an idle agent is stopped so the next turn starts a new one.
    launch: Launch,
}

pub(crate) fn pending(item: &Item, owner: &str) -> bool {
    is_open(item)
        || needs_reply(item)
        || matches!(item.body, ItemBody::User { active: true, .. })
        || matches!(&item.body, ItemBody::Dispatch { sender, status, .. }
            if sender == owner && crate::reader::peer::pending(*status))
}

fn last_prompt(items: &Resident) -> Option<usize> {
    items
        .iter()
        .rfind(|item| item.parent.is_none() && item.body.starts_turn())
        .map(|item| item.ord as usize)
}

struct Session {
    id: String,
    shared: Shared,
    checked: Arc<AtomicU64>,
    issued: u64,
    items: Resident,
    last_prompt: Option<usize>,
    /// Unsettled native items. Streamed deltas never scan the transcript.
    open: BTreeSet<usize>,
    blocking: HashSet<usize>,
    submitting: HashMap<String, input::Submission>,
    catalog_turn: Option<watch::Sender<()>>,
    queue_revision: u64,
    location_checks: proposal::Checks,
    location: Option<proposal::Location>,
    remote_jobs: HashMap<String, oneshot::Sender<()>>,
    remote_turn: Option<String>,
    authorizations: HashMap<String, String>,
    meta: Meta,
    reserved: u64,
    state: SessionState,
    // Highest version on an actual committed row, excluding the range
    // reserved for future updates. A child can finish on an earlier row.
    committed: u64,
    reported: Option<(SessionState, u64, bool, Option<u64>)>,
    live: live::Live,
    drafts: Option<watch::Sender<Arc<Draft>>>,
    queue: Option<watch::Sender<Arc<Vec<Queued>>>>,
    questions: BTreeSet<usize>,
    /// Outgoing peer messages that may still receive a delivery receipt.
    unconfirmed: BTreeSet<usize>,
    // The menu survives tuning. Only a live CLI can report its default.
    effort_levels: Option<Vec<Effort>>,
    attention: watch::Sender<Arc<Attention>>,
    agent: Option<Agent>,
    claude_writer: Option<tokio::task::JoinHandle<bool>>,
    /// Items with streamed text that is not on disk yet.
    dirty: HashSet<usize>,
    /// A published append is still ahead of the SQLite snapshot.
    pending_text: Arc<AtomicBool>,
    streams: crate::store::Streams,
    /// Full changes for this event. They become visible together on commit.
    changed: Vec<usize>,
    meta_changed: bool,
    started: Option<String>,
    storage_failed: bool,
    flush_at: Option<Instant>,
    activity: Option<tokio::sync::RwLockReadGuard<'static, ()>>,
    turn_usage: Option<Usage>,
    contexts: BTreeMap<String, weft_proto::ContextUsage>,
    stops: mpsc::UnboundedReceiver<Stop>,
    stop_at: Option<Instant>,
    insert: Option<String>,
    steering: steer::Schedule,
    links: dispatch::Links,
    /// Only the current question owns a CLI. Replacement and dismissal cancel it.
    last_active: Instant,
}

pub struct Stop {
    pub archive_seen: u64,
    pub turn: String,
    pub next: Option<String>,
    pub reply: oneshot::Sender<Result<(), String>>,
}

pub struct Task {
    pub commands: mpsc::UnboundedSender<(u64, Cmd)>,
    pub stops: mpsc::UnboundedSender<Stop>,
    pub checked: Arc<AtomicU64>,
    pending_text: Arc<AtomicBool>,
}

impl Task {
    /// Only an outstanding live append needs the writer. The caller reads
    /// the page on its own WAL snapshot after this short barrier.
    pub fn flush_history(&self, issued: u64) -> Option<oneshot::Receiver<bool>> {
        if !self.pending_text.load(Ordering::Acquire) {
            return None;
        }
        let (reply, done) = oneshot::channel();
        let _ = self.commands.send((issued, Cmd::FlushHistory(reply)));
        Some(done)
    }
}

/// Starts the task for session `id` and returns the channel that drives it.
/// The task ends on its own once the session is idle and nobody watches it;
/// sending then fails and the caller starts a new one.
pub fn spawn(id: String, shared: Shared, checked: Arc<AtomicU64>) -> Task {
    let (commands, rx) = mpsc::unbounded_channel();
    let (stops, urgent) = mpsc::unbounded_channel();
    let pending_text = Arc::new(AtomicBool::new(false));
    let task = Task {
        commands,
        stops,
        checked: checked.clone(),
        pending_text: pending_text.clone(),
    };
    tokio::spawn(async move {
        let crate::store::Loaded {
            meta,
            through,
            items,
            receipts,
        } = match shared.store.load(&id).await {
            Ok(loaded) => loaded,
            Err(err) => {
                tracing::error!("cannot load session {id}: {err:#}");
                return;
            }
        };
        let mut open = BTreeSet::new();
        let mut active = None;
        let mut questions = BTreeSet::new();
        let mut unconfirmed = BTreeSet::new();
        for item in items.iter() {
            let at = item.ord as usize;
            if matches!(item.body, ItemBody::User { active: true, .. }) {
                active = Some(at);
            }
            if is_open(item) {
                open.insert(at);
            }
            if needs_reply(item) {
                questions.insert(at);
            }
            if dispatch::needs_receipt(item, &id) {
                unconfirmed.insert(at);
            }
        }
        let seen = meta
            .timeline
            .archive_seen
            .min(shared.config.borrow().archive_serial);
        checked.store(seen, Ordering::Relaxed);
        let mut session = Session {
            id,
            shared,
            issued: seen,
            checked,
            open,
            questions,
            unconfirmed,
            effort_levels: None,
            attention: watch::channel(Arc::new(Attention {
                run_id: String::new(),
                history_end: 0,
                state: SessionState::Idle,
                usage: Usage::default(),
                default_model: None,
                active_model: None,
                effort_options: None,
                commands: None,
                hidden_files: Arc::default(),
                turn: None,
                through: 0,
                blocking: None,
                items: Arc::default(),
            }))
            .0,
            blocking: HashSet::new(),
            submitting: HashMap::new(),
            catalog_turn: None,
            queue_revision: 0,
            location_checks: Default::default(),
            location: None,
            remote_jobs: HashMap::new(),
            remote_turn: None,
            authorizations: HashMap::new(),
            last_prompt: last_prompt(&items),
            items,
            meta,
            reserved: 0,
            state: SessionState::Idle,
            committed: through,
            reported: None,
            live: live::Live::new(),
            drafts: None,
            queue: None,
            agent: None,
            claude_writer: None,
            dirty: HashSet::new(),
            pending_text,
            streams: Default::default(),
            changed: Vec::new(),
            meta_changed: false,
            started: None,
            storage_failed: false,
            flush_at: None,
            activity: None,
            turn_usage: None,
            contexts: BTreeMap::new(),
            stops: urgent,
            stop_at: None,
            insert: None,
            steering: Default::default(),
            links: Default::default(),
            last_active: Instant::now(),
        };
        session.meta.seq = session.meta.seq.max(session.committed);
        if !session.exists() {
            if session.meta.creation.is_some()
                && !session.shared.config.borrow().purged.contains(&session.id)
            {
                session.check_archives().await;
            }
            return;
        }
        // An idle reader never needs a write transaction. Recovery and
        // outstanding delivery receipts may publish before the first command.
        let receipts = if session.writable().is_ok() {
            receipts
        } else {
            Vec::new()
        };
        if (active.is_some() || !session.open.is_empty() || !receipts.is_empty())
            && !session.reserve_versions().await
        {
            return;
        }
        session.recover(active);
        if session.writable().is_ok() {
            for (at, next) in receipts {
                session.receipt(at, next);
            }
            session.apply_run();
        }
        // Report the recovered version, even when no question or live
        // request would trigger a second status update.
        if !session.persist().await {
            return;
        }
        session.report();
        session.run(rx).await;
    });
    task
}

// Every cursor must be exactly representable by the client. Validate the
// same headroom on restore as on first open, before installing any history.
pub(crate) fn version_reservation(seq: u64, rows: u64) -> Option<u64> {
    let end = seq.checked_add(rows)?.checked_add(1 << 24)?;
    (end < 1 << 53).then_some(end)
}

impl Session {
    /// A stream can be ahead of SQLite by a flush interval. Reserve versions
    /// before publishing any, so even a crash cannot reuse a client's cursor
    /// for the recovered item. Leave room to close all open items in one step.
    async fn reserve_versions(&mut self) -> bool {
        let Some(end) = version_reservation(self.meta.seq, self.items.len() as u64) else {
            tracing::error!("session version limit reached");
            return false;
        };
        if let Err(error) = self.written(self.shared.store.reserve(&self.id, end)).await {
            tracing::error!(%error, "cannot reserve session versions");
            return false;
        }
        self.reserved = end;
        true
    }

    async fn run(mut self, mut cmds: mpsc::UnboundedReceiver<(u64, Cmd)>) {
        let mut checks = futures_util::stream::FuturesUnordered::new();
        let mut config = self.shared.config.clone();
        while self.persist().await && self.exists() {
            self.items.trim(|at, id| {
                self.last_prompt == Some(at)
                    || self.open.contains(&at)
                    || self.questions.contains(&at)
                    || self.unconfirmed.contains(&at)
                    || self.dirty.contains(&at)
                    || self.blocking.contains(&at)
                    || self.submitting.contains_key(id)
                    || self.links.recorded(id)
            });
            if !self.check_archives().await {
                break;
            }
            if self.reserved != 0
                && self.reserved.saturating_sub(self.meta.seq) <= self.open.len() as u64 + 16
                && !self.reserve_versions().await
            {
                break;
            }
            let wake = self.flush_at.unwrap_or_else(|| Instant::now() + IDLE_CHECK);
            let deadline = self.stop_at.unwrap_or(wake);
            let guide = self.next_guide();
            tokio::select! {
                _ = tokio::time::sleep_until(deadline), if self.stop_at.is_some() => {
                    if let Some(agent) = self.agent.take() {
                        agent.task.abort();
                        let _ = agent.task.await;
                    }
                    self.settle();
                    self.turn_end(Outcome::Failed("The CLI did not confirm the stop. Check the queue before resuming.".into())).await;
                }
                Some(stop) = self.stops.recv() => self.stop(stop),
                _ = tokio::time::sleep_until(guide.unwrap_or(wake)), if guide.is_some() => {
                    if self.writable().is_ok() { self.steer().await; }
                }
                Some(check) = futures_util::StreamExt::next(&mut self.location_checks),
                    if !self.location_checks.is_empty() => self.finish_check(check),
                cmd = cmds.recv() => match cmd {
                    Some((issued, cmd @ Cmd::PrepareRun { selected: Some(_), .. })) => {
                        checks.push(cmd.confirm_checkout(issued));
                    }
                    Some((issued, cmd)) => {
                        if !self.dispatch_command(issued, cmd).await { break; }
                    }
                    None => break,
                },
                Some(checked) = futures_util::StreamExt::next(&mut checks), if !checks.is_empty() => {
                    if let Some((issued, cmd)) = checked {
                        if !self.dispatch_command(issued, cmd).await { break; }
                    }
                }
                Some(event) = next_event(&mut self.agent) => {
                    if self.writable().is_ok() { self.agent_event(event).await; }
                }
                closed = async { self.claude_writer.as_mut().unwrap().await }, if self.claude_writer.is_some() => {
                    self.writer_closed(matches!(closed, Ok(true)));
                }
                changed = config.changed() => {
                    if changed.is_err() || !self.exists() {
                        break;
                    }
                    if self.writable().is_ok() {
                        self.config_changed();
                    }
                }
                _ = tokio::time::sleep_until(wake) => {
                    self.flush();
                    if !self.in_turn() && self.last_active.elapsed() > AGENT_IDLE {
                        self.match_agent(None);
                    }
                    let unwatched = self.live.idle() && self.drafts.as_ref().is_none_or(|tx| tx.receiver_count() == 0);
                    if self.agent.is_none() && unwatched && self.last_active.elapsed() > IDLE_CHECK
                        && self.claude_writer.is_none() && checks.is_empty()
                        && !self.location.as_mut().is_some_and(proposal::Location::waiting) {
                        break;
                    }
                }
            }
        }
        self.cancel_execution().await;
        self.flush();
        self.persist().await;
    }

    // The Hub normally prevents archiving active sessions. A new turn
    // can race the last report, especially across a dropped control link.
    async fn cancel_execution(&mut self) {
        self.end_remote();
        if let Some(agent) = self.agent.take() {
            agent.task.abort();
            let _ = agent.task.await;
        }
        if self.storage_failed {
            return;
        }
        self.settle();
        if self.in_turn() {
            self.turn_end(Outcome::Failed(
                "The session was closed. The queue is paused.".into(),
            ))
            .await;
        }
        self.activity = None;
    }

    /// Resolve an ID before an event is allowed to create a new row.
    /// On I/O failure, close the task and resume from the last commit.
    async fn locate(&mut self, key: &str) -> Result<bool, String> {
        self.resolve_item(key, false).await
    }

    async fn resolve_item(&mut self, key: &str, keep_body: bool) -> Result<bool, String> {
        if self.items.index.contains_key(key) {
            return Ok(true);
        }
        if !self.items.sparse() {
            return Ok(false);
        }
        let lookup = self.shared.store.lookup(&self.id, key).await;
        // Hub updates can cross the disk read even though commands are
        // serialized. An intervening archive also revokes a restored thread.
        self.writable()?;
        match lookup {
            Ok(Some(row)) => {
                if keep_body {
                    self.items.insert_for_use(row);
                } else {
                    self.items.insert(row);
                }
                Ok(true)
            }
            Ok(None) => Ok(false),
            Err(error) => {
                tracing::error!(%error, "cannot locate message");
                self.storage_failed = true;
                Err("Could not read this conversation.".into())
            }
        }
    }

    async fn dispatch_command(&mut self, issued: u64, cmd: Cmd) -> bool {
        if !self.check_archives().await {
            return false;
        }
        self.issued = self.issued.min(issued);
        self.command(cmd).await;
        true
    }

    async fn command(&mut self, mut cmd: Cmd) {
        self.last_active = Instant::now();
        if self.reserved == 0
            && cmd.needs_versions()
            && self.writable().is_ok()
            && !self.reserve_versions().await
        {
            self.storage_failed = true;
            return;
        }
        if let Err(problem) = self.writable() {
            let Some(read) = self.read_only(cmd, problem) else {
                return;
            };
            cmd = read;
        } else {
            self.apply_run();
        }
        match cmd {
            #[cfg(test)]
            Cmd::TestEvent(event) => self.agent_event(*event).await,
            Cmd::Remote(update) => self.remote_update(update).await,
            Cmd::Propose(request) => self.propose(*request).await,
            Cmd::Prepared(prepared) => self.prepared(*prepared).await,
            Cmd::Schedule {
                run_id,
                change,
                receipt,
            } => {
                let result = self
                    .schedule(&run_id, change, None)
                    .await
                    .map(|_| Reply::Wakes {
                        entries: self.meta.wakes.clone(),
                    });
                let _ = receipt.send(result);
            }
            Cmd::Due { action, done } => {
                let _ = done.send(self.due(action).await);
            }
            Cmd::Dispatch(request) => self.dispatch(request).await,
            Cmd::Receive(message) => self.receive(message).await,
            Cmd::Sent { thread, id, status } => {
                if matches!(self.locate(&id).await, Ok(true)) {
                    self.sent(&thread, &id, status);
                }
            }
            Cmd::ChangeFiles {
                selection,
                restore,
                receipt,
            } => {
                let _ = receipt.send(self.change_files(selection, restore).await);
            }
            Cmd::Stash {
                run_id,
                key,
                edit,
                reply,
            } => {
                let _ = reply.send(self.stash(&run_id, key, edit).await);
            }
            Cmd::PrepareRun {
                run_id,
                next,
                checkout,
                selected,
                ticket,
                reply,
            } => {
                let _ = reply.send(
                    self.prepare_run(&run_id, *next, checkout, selected, ticket)
                        .await,
                );
            }
            Cmd::RunDirectory(end, reply) => {
                let parts = &self.meta.timeline.parts;
                let part = parts.binary_search_by_key(&end, |p| p.location.end).ok();
                let _ = reply.send(
                    part.map(|i| parts[i].location.cwd.clone())
                        .filter(|dir| !dir.is_empty()),
                );
            }
            Cmd::ForkPoint(reply) => {
                let end = self.items.len();
                let result = self.shared.store.last_reply(self.id.clone(), end).await;
                let _ = reply.send(match result {
                    Ok(through) => Reply::ForkPoint { through },
                    Err(_) => Reply::Failed {
                        text: "Could not find the last reply.".into(),
                    },
                });
            }
            Cmd::RunHistory(reply) => {
                let runs = self
                    .meta
                    .timeline
                    .parts
                    .iter()
                    .map(|part| part.location.clone())
                    .collect();
                let _ = reply.send(Reply::RunHistory {
                    run_id: self.run_id(),
                    runs,
                });
            }
            Cmd::InputExcerpt(reply) => {
                // A background child can need approval after its parent ended.
                // Never use an earlier answer to describe an open request.
                let text = self.request_for_notice().and_then(|item| match &item.body {
                    ItemBody::Permission { title, .. } => Some(title),
                    ItemBody::Question { questions, .. } => questions.first().map(|q| &q.text),
                    _ => None,
                });
                let _ = reply.send(text.map_or_else(String::new, |s| agent::excerpt(s)));
            }
            Cmd::PrepareArchive {
                request_id,
                ready,
                release,
            } => {
                // The session writer serializes this barrier with wakeups,
                // queued starts and client commands. Other sessions keep running.
                let idle = !self.in_turn()
                    && !self.background()
                    && self.blocking.is_empty()
                    && self.submitting.is_empty();
                if ready.send((request_id, idle)).is_ok() && idle {
                    let _ = release.await;
                }
            }
            Cmd::SnapshotReady(reply) => {
                let _ = reply.send(!self.in_turn() && !self.background());
            }
            Cmd::Authorization { id, reply } => {
                let pending = self.authorizations.get(&id).filter(|_| {
                    self.stop_at.is_none()
                        && self
                            .items
                            .index
                            .get(&id)
                            .is_some_and(|at| self.open.contains(at))
                });
                let _ = reply.send(match pending {
                    Some(url) => Reply::Authorization { url: url.clone() },
                    None => Reply::Failed {
                        text: "This request has ended.".into(),
                    },
                });
            }
            Cmd::Edits { keys, reply } => {
                let mut delivered = Vec::new();
                let mut withdrawn = Vec::new();
                if !keys.is_empty() {
                    match self
                        .shared
                        .store
                        .receipts(self.id.clone(), keys.clone())
                        .await
                    {
                        Ok(found) => (delivered, withdrawn) = found,
                        Err(error) => {
                            tracing::error!(%error, "cannot look up message receipts");
                            return;
                        }
                    }
                    if !self.meta.queue.is_empty() {
                        let mut missing: HashSet<_> = keys.into_iter().collect();
                        for id in withdrawn.iter().chain(&delivered) {
                            missing.remove(id);
                        }
                        delivered
                            .extend(self.meta.queue.iter().filter_map(|q| missing.take(&q.id)));
                    }
                }
                if self.drafts.is_none() {
                    self.drafts = Some(watch::channel(Arc::new(self.draft(None))).0);
                }
                let _ = reply.send(Edits {
                    delivered,
                    withdrawn,
                    drafts: self.drafts.as_ref().unwrap().subscribe(),
                });
            }
            Cmd::FlushHistory(reply) => {
                if !reply.is_closed() {
                    let _ = reply.send(self.flush_published().await);
                }
            }
            Cmd::Open { after, reply } => {
                if reply.is_closed() {
                    return;
                }
                // A rewind can remove the newest rows without retiring their
                // versions. Only a cursor above the issued range is invalid.
                if after > self.meta.seq {
                    let _ = reply.send(Err("history_ahead".into()));
                    return;
                }
                self.follow_receipts();
                // Freeze the read view before subscribing. Subsequent edits
                // are seen exactly once, on the live channel.
                self.flush();
                if !self.persist().await {
                    return;
                }
                let history = match self.shared.store.history(&self.id, after).await {
                    Ok(history) => history,
                    Err(err) => {
                        tracing::error!(%err, "cannot open session history");
                        return;
                    }
                };
                let attention = self.attention.subscribe();
                self.notify_attention();
                let _ = reply.send(Ok(Opened {
                    attention,
                    history,
                    inherited: self.meta.timeline.inherited.clone(),
                    queue: self
                        .queue
                        .get_or_insert_with(|| watch::channel(Arc::new(self.meta.queue.clone())).0)
                        .subscribe(),
                    len: self.items.len() as u64,
                    live: self.live.subscribe(),
                }));
            }
            Cmd::Prompt {
                run_id,
                message,
                reply,
            } => self.accept_prompt(run_id, message, reply).await,
            Cmd::StopTask { item_id, task } => {
                if self.items.index.get(&item_id).is_some_and(|at| {
                    matches!(
                        &self.items[*at].body,
                        ItemBody::Tool {
                            status: ToolStatus::Background,
                            task: Some(current),
                            ..
                        } if *current == task
                    )
                }) {
                    self.tell_agent(AgentCmd::StopTask { item_id, task });
                }
            }
            Cmd::Respond {
                item_id,
                response,
                during,
                effort,
                receipt,
            } => {
                self.submit(
                    item_id,
                    response,
                    input::Submission {
                        receipt,
                        effort,
                        during,
                    },
                )
                .await;
            }
            Cmd::Unqueue { id } => {
                self.withdraw_queued(&id, None).await;
            }
            Cmd::RecallQueued { id, base, reply } => {
                let _ = reply.send(self.withdraw_queued(&id, Some(&base)).await);
            }
            Cmd::SendNext { id, now, turn } => self.send_next(&id, now, turn.as_deref()).await,
            Cmd::Draft {
                author,
                text,
                attachments,
                origin,
                base,
                reply,
            } => {
                let _ = reply.send(
                    self.save_draft(text, attachments, origin, base, author)
                        .await,
                );
            }
            Cmd::Copy {
                target,
                through,
                reply,
            } => self.copy_to(target, through, reply).await,
            Cmd::Rewind { item_id, reply } => {
                let _ = reply.send(self.rewind(&item_id).await);
            }
        }
    }

    fn tell_agent(&self, cmd: AgentCmd) {
        if let Some(agent) = &self.agent {
            let _ = agent.tx.send(cmd);
        }
    }

    fn input_error(&self, text: String) {
        self.send(DaemonToClient::Error {
            stream: None,
            session_id: Some(self.id.clone()),
            text,
            key: None,
        });
    }

    fn last_turn(&self) -> Option<&str> {
        self.last_prompt.map(|at| self.items[at].id.as_str())
    }

    fn is_current_turn(&self, id: &str) -> bool {
        self.in_turn() && self.last_turn() == Some(id)
    }

    fn stop(&mut self, stop: Stop) {
        // An urgent stop can arrive while another command owns `self.issued`.
        let previous = self.issued;
        self.issued = previous.min(stop.archive_seen);
        let result = self.interrupt(&stop.turn, stop.next);
        self.issued = previous;
        let _ = stop.reply.send(result);
    }

    /// Read-only checkout checks can span several Git processes. Drop
    /// them immediately when the user stops the current turn.
    async fn check_while_running<T>(
        &mut self,
        check: impl std::future::Future<Output = Result<T, String>>,
    ) -> Result<T, String> {
        tokio::pin!(check);
        let mut config = self.shared.config.clone();
        while self.stop_at.is_none() {
            self.writable()?;
            tokio::select! {
                biased;
                changed = config.changed() => {
                    changed.map_err(|_| "The daemon is stopping.")?;
                }
                Some(stop) = self.stops.recv(), if self.in_turn() => self.stop(stop),
                result = &mut check => return self.writable().and(result),
            }
        }
        Err("The current turn was stopped.".into())
    }

    /// Writes stay ordered, but a slow transaction cannot keep a CLI running
    /// after a stop. Only the session task ever changes the turn or its queue.
    async fn written(
        &mut self,
        write: impl std::future::Future<Output = Result<(), String>>,
    ) -> Result<(), String> {
        tokio::pin!(write);
        if self.in_turn()
            && self.last_prompt.is_some_and(|at| {
                matches!(self.items[at].body, ItemBody::User { active: true, .. })
            })
        {
            let mut config = self.shared.config.clone();
            loop {
                let deadline = self.stop_at.unwrap_or_else(Instant::now);
                tokio::select! {
                    result = &mut write => return result,
                    Some(stop) = self.stops.recv() => self.stop(stop),
                    changed = config.changed() => {
                        if changed.is_err() || self.writable().is_err() {
                            if let Some(agent) = &self.agent {
                                agent.task.abort();
                            }
                            break;
                        }
                    }
                    _ = tokio::time::sleep_until(deadline), if self.stop_at.is_some() => {
                        if let Some(agent) = &self.agent {
                            agent.task.abort();
                        }
                        break;
                    }
                }
            }
        }
        write.await
    }

    fn interrupt(&mut self, turn: &str, next: Option<String>) -> Result<(), String> {
        self.writable()?;
        if !self.is_current_turn(turn) {
            return Err("The turn changed. Check the current reply before stopping it.".into());
        }
        if let Some(id) = &next {
            let entry = self
                .meta
                .queue
                .iter()
                .find(|entry| &entry.id == id && entry.delivery.is_none())
                .ok_or("That message has left the queue.")?;
            Self::references(&self.id, entry, &self.shared.config.borrow(), self.issued)?;
        }
        if self.stop_at.is_some() && next.is_some() {
            return Err("A stop is already in progress.".into());
        }
        self.insert = next;
        if self.stop_at.is_none() {
            self.end_remote();
            self.stop_at = Some(Instant::now() + Duration::from_secs(4));
            self.tell_agent(AgentCmd::Interrupt(agent::Interrupt::Stop));
        }
        Ok(())
    }

    fn publish_question(&mut self, question: Item) {
        self.committed = self.committed.max(question.seq);
        let at = question.ord as usize;
        self.items[at] = question.clone();
        self.update_question(at);
        self.notify_attention();
        self.send(DaemonToClient::Upsert {
            session_id: self.id.clone(),
            items: vec![question],
        });
    }

    async fn agent_event(&mut self, event: AgentEvent) {
        self.last_active = Instant::now();
        if let AgentEvent::Upsert { id, .. }
        | AgentEvent::Inside { id, .. }
        | AgentEvent::Append { id, .. }
        | AgentEvent::Update { id, .. }
        | AgentEvent::Context { id, .. } = &event
        {
            if self.locate(id).await.is_err() {
                return;
            }
        }
        match event {
            AgentEvent::Steered { id, result } => self.steered(&id, result).await,
            AgentEvent::InsertRefused { id } => self.insert_refused(&id),
            AgentEvent::Commands(commands) => {
                if let Some(agent) = &mut self.agent {
                    agent.commands = Some(commands);
                    self.notify_attention();
                }
            }
            AgentEvent::Efforts(options) => {
                if let Some(agent) = &mut self.agent {
                    if agent.launch.effort.is_none() {
                        agent.default_effort = options.as_ref().and_then(|o| o.current);
                    }
                }
                self.effort_levels = options.map(|o| o.levels);
                self.notify_attention();
            }
            AgentEvent::Model(model) => {
                if let Some(agent) = &mut self.agent {
                    agent.model = Some(model.clone());
                    if agent.launch.model.is_none() {
                        self.meta.default_model = Some(model);
                        self.save_meta();
                    }
                    self.notify_attention();
                }
            }
            AgentEvent::CliSession(id) => {
                // A conversation the session did not go on with is one the
                // CLI began for it.
                if self.meta.cli_session.as_deref() != Some(id.as_str()) {
                    self.started = Some(id.clone());
                    self.meta.checkpoint = None;
                }
                self.meta.cli_session = Some(id);
                // Both a fork and a rewind now have a conversation of their own.
                self.meta.origin = None;
                self.save_meta();
            }
            AgentEvent::Checkpoint(checkpoint) => {
                self.meta.checkpoint = Some(checkpoint);
            }
            AgentEvent::Mark(mark) => {
                self.meta.mark = mark;
                if self.meta.mark.is_none() {
                    self.save_meta();
                }
            }
            AgentEvent::Upsert { id, body } => {
                if matches!(
                    body,
                    ItemBody::Question {
                        delivery: Delivery::FollowUp,
                        ..
                    }
                ) {
                    if let Some(agent) = &mut self.agent {
                        agent.resume_when_idle = agent.launch.cli == Cli::Codex;
                    }
                }
                self.upsert(id, body);
            }
            AgentEvent::Inside { parent, id, body } => self.place(id, body, Some(parent)),
            AgentEvent::Append { id, text } => {
                let Some(&at) = self.items.index.get(&id) else {
                    return;
                };
                if self.restore(at).await.is_err()
                    || self.writable().is_err()
                    || !self.items[at].body.append(&text)
                {
                    return;
                }
                // Only an unfinished row can be sent ahead of disk. On
                // restart recover() closes it with a strictly newer version.
                if !self.open.contains(&at) {
                    self.touch(at);
                    return;
                }
                self.dirty.insert(at);
                self.flush_at
                    .get_or_insert_with(|| Instant::now() + FLUSH_EVERY);
                if self.streams.defer(&self.items[at], &text) {
                    return;
                }
                debug_assert!(self.meta.seq < self.reserved);
                self.meta.seq += 1;
                self.items[at].seq = self.meta.seq;
                self.pending_text.store(true, Ordering::Release);
                self.send(DaemonToClient::Append {
                    session_id: self.id.clone(),
                    item_id: id,
                    seq: self.meta.seq,
                    text,
                });
            }
            AgentEvent::Update { id, apply } => {
                let Some(&at) = self.items.index.get(&id) else {
                    return;
                };
                if self.restore(at).await.is_err() || self.writable().is_err() {
                    return;
                }
                apply(&mut self.items[at].body);
                self.touch(at);
            }
            AgentEvent::Usage(usage) => {
                self.turn_usage = Some(usage);
                self.meta.usage = usage;
                self.notify_attention();
            }
            AgentEvent::Context { id, reading } => {
                if let Some(&at) = self.items.index.get(&id) {
                    if self.last_prompt.is_some_and(|start| start < at)
                        && self.items[at].parent.is_none()
                        && matches!(self.items[at].body, ItemBody::Agent { .. })
                    {
                        self.contexts.insert(at.to_string(), reading);
                    }
                }
            }
            AgentEvent::Title(title) => {
                self.meta.title = title;
                self.save_meta();
            }
            AgentEvent::InputError(message) => self.input_error(message),
            AgentEvent::Authorization { id, url } => {
                self.authorizations.insert(id, url);
            }
            AgentEvent::FollowUp { id, answers } => self.defer_reply(&id, answers).await,
            AgentEvent::Responded { id, result } => self.responded(&id, result).await,
            AgentEvent::CloseItems(ids) => {
                for id in ids {
                    if let Some(&at) = self.items.index.get(&id) {
                        if self.open.contains(&at) {
                            self.close_item(at);
                        }
                    }
                }
            }
            AgentEvent::TurnEnd {
                outcome,
                continuing,
            } => {
                if self.in_turn() {
                    self.settle_except(&continuing);
                    self.turn_end(outcome).await;
                }
            }
            AgentEvent::Exited { error } => {
                self.agent = None;
                self.settle();
                self.notify_attention();
                if self.in_turn() {
                    self.turn_end(Outcome::Failed(
                        error.unwrap_or_else(|| "the CLI exited".to_string()),
                    ))
                    .await;
                } else if let Some(error) = error {
                    tracing::warn!("agent of session {} stopped: {error}", self.id);
                }
            }
        }
        if !self.in_turn() {
            if self.open.is_empty() {
                self.activity = None;
            } else {
                // A background snapshot can resume work without a prompt.
                // Even a brief resume invalidates an idle switch ticket.
                self.location = None;
                if self.activity.is_none() {
                    self.activity = Some(weft_common::release::ACTIVITY.read().await);
                }
            }
        }
        if self.in_turn() && self.persist().await {
            let state = if !self.blocking.is_empty() {
                SessionState::NeedsInput
            } else {
                SessionState::Running
            };
            self.set_state(state);
        }
    }

    fn empty_codex_turn(&self) -> bool {
        let (Some(agent), Some(at)) = (&self.agent, self.last_prompt) else {
            return false;
        };
        self.turn_usage.is_none()
            && self.items.len() == at + 1
            && matches!(&self.items[at].body, ItemBody::User { text, .. }
                if agent::expects_output(agent.launch.cli, text))
    }

    async fn turn_end(&mut self, mut outcome: Outcome) {
        self.end_remote();
        self.end_guidance();
        self.links = dispatch::Links::default();
        let requested = self.insert.take();
        let cut = (self.stop_at.is_some() || requested.is_some())
            && matches!(outcome, Outcome::Interrupted | Outcome::Paused);
        let stopped = self.stop_at.is_some() || cut;
        // A completion receipt alone does not prove the CLI consumed the
        // prompt. Do not release another queued message or retry this one.
        if !stopped && matches!(outcome, Outcome::Completed) && self.empty_codex_turn() {
            if let Some(agent) = &mut self.agent {
                agent.resume_when_idle = true;
            }
            outcome = Outcome::Failed("codex_empty_turn".into());
        }
        let completed = matches!(outcome, Outcome::Completed);
        let rejected_skill = matches!(outcome, Outcome::UnknownSkill);
        let error = match outcome {
            Outcome::UnknownSkill => Some("claude_unknown_skill".to_string()),
            Outcome::Failed(message) | Outcome::Blocked(message) | Outcome::Limited(message) => {
                Some(message)
            }
            Outcome::Interrupted if !stopped => {
                Some("The agent stopped. The queue is paused.".into())
            }
            Outcome::Interrupted | Outcome::Paused | Outcome::Completed => None,
        };
        if let Some(index) = self.last_prompt {
            if self.restore(index).await.is_err() {
                return;
            }
            let prior = self
                .items
                .points
                .get(&(index as u64))
                .and_then(Option::as_ref)
                .filter(|point| {
                    !rejected_skill || self.meta.cli_session.as_ref() == Some(&point.session)
                })
                .and_then(|point| point.at.clone());
            let item = &mut self.items[index];
            if let ItemBody::User {
                text,
                stats,
                active,
                route,
                ..
            } = &mut item.body
            {
                *active = false;
                // A local Claude rejection and supported Codex controls
                // leave the previous model checkpoint in place.
                let local = rejected_skill
                    || error.is_none()
                        && self
                            .agent
                            .as_ref()
                            .is_some_and(|agent| agent.launch.can_finish_without_turn(text));
                if local
                    && route
                        .as_ref()
                        .is_none_or(|route| route.source.is_none() && route.wake_at.is_none())
                    && self.stop_at.is_none()
                    && self.meta.mark.is_none()
                {
                    self.meta.mark = prior;
                }
                *stats = Some(TurnStats {
                    completed: Some(completed && !stopped),
                    elapsed_ms: now_ms().saturating_sub(item.at),
                    usage: self.turn_usage.take(),
                    contexts: (!self.contexts.is_empty())
                        .then(|| std::mem::take(&mut self.contexts)),
                });
                self.touch(index);
            }
        }
        let interrupted = self.stop_at.take().is_some() || cut;
        if cut && error.is_none() {
            self.notice(NoticeLevel::Info, "interrupted".to_string());
        }
        let next = if self.writable().is_err() {
            None
        } else if interrupted {
            requested.filter(|_| error.is_none()).and_then(|id| {
                self.meta
                    .queue
                    .iter()
                    .position(|entry| entry.id == id && entry.delivery.is_none())
            })
        } else {
            (completed
                && self
                    .meta
                    .queue
                    .first()
                    .is_some_and(|q| q.delivery.is_none()))
            .then_some(0)
        };
        self.meta.timeline.ready_wake = next
            .filter(|_| !interrupted && completed)
            .map(|at| &self.meta.queue[at])
            .filter(|entry| entry.route.as_ref().is_some_and(|r| r.wake_at.is_some()))
            .map(|entry| entry.id.clone());
        let state = match error {
            Some(text) => {
                self.notice(NoticeLevel::Error, text);
                SessionState::Error
            }
            None => SessionState::Idle,
        };
        if next.is_none() {
            let outcome = if interrupted {
                weft_proto::WakeEvent::Stopped
            } else if completed {
                weft_proto::WakeEvent::Complete
            } else {
                weft_proto::WakeEvent::Failed
            };
            self.record_event(outcome, self.meta.seq);
        }
        self.flush();
        self.save_meta();
        if !self.persist().await {
            return;
        }
        self.state = state;
        self.notify_attention();
        if !completed
            || stopped
            || !self.meta.queue.is_empty()
            || !self.open.is_empty()
            || self.writable().is_err()
        {
            self.location = None;
        }
        self.report_with_location(self.location.as_ref().map(|l| l.request.clone()));
        if self.meta.timeline.ready_wake.is_some() {
            // The clock releases this exact entry only on a live Hub.
            let _ = self.shared.store.agenda.send(Some(self.id.clone()));
        } else if let Some(at) = next {
            self.start_queued(at, cut).await;
        }
        // Keep the update lock through the commit and queued turn handoff.
        // Background tasks still own the CLI after the parent ends.
        if !self.in_turn() && self.open.is_empty() {
            self.activity = None;
        }
    }

    /// Closes everything a turn left open: streaming prose, running tools,
    /// unanswered permission requests and questions.
    fn settle(&mut self) {
        self.settle_except(&HashSet::new());
    }

    fn settle_except(&mut self, continuing: &HashSet<String>) {
        if self.agent.is_none() {
            self.submitting.clear();
            self.authorizations.clear();
        }
        for at in std::mem::take(&mut self.open) {
            let item = &self.items[at];
            let in_flight = self.submitting.contains_key(&item.id)
                && item.parent.is_none()
                && matches!(
                    item.body,
                    ItemBody::Question {
                        delivery: Delivery::FollowUp,
                        ..
                    }
                );
            let background = matches!(
                item.body,
                ItemBody::Tool {
                    status: ToolStatus::Background,
                    ..
                }
            );
            if self.agent.is_some() && (background || in_flight || continuing.contains(&item.id)) {
                self.open.insert(at);
            } else {
                self.close_item(at);
            }
        }
    }

    fn close_item(&mut self, at: usize) {
        self.submitting.remove(&self.items[at].id);
        close_body(&mut self.items[at].body, ToolStatus::Failed);
        self.touch(at);
    }

    /// Runs once after loading: a turn that was cut off by a daemon restart
    /// is closed and marked.
    fn recover(&mut self, active: Option<usize>) {
        self.end_guidance();
        let count = self.meta.queue.len();
        self.meta
            .queue
            .retain(|entry| !self.items.index.contains_key(&entry.id));
        if self.meta.queue.len() != count {
            self.save_meta();
        }
        // A prompt can have reached disk before the first CLI event.
        if let Some(at) = active {
            self.meta.timeline.ready_wake = None;
            let item = &mut self.items[at];
            if let ItemBody::User { active, stats, .. } = &mut item.body {
                *active = false;
                *stats = Some(TurnStats {
                    completed: Some(false),
                    // The end time is unknown. Downtime is not agent work.
                    elapsed_ms: 0,
                    usage: None,
                    contexts: None,
                });
            }
            self.touch(at);
        }
        if active.is_some() || !self.open.is_empty() {
            self.settle();
            self.notice(NoticeLevel::Warn, "daemon_restarted".to_string());
            self.save_meta();
        } else if matches!(
            self.items.last().map(|item| &item.body),
            Some(ItemBody::Notice {
                level: NoticeLevel::Error,
                ..
            })
        ) {
            self.state = SessionState::Error;
        }
    }

    /// False once the hub no longer lists this session.
    fn exists(&self) -> bool {
        self.shared.config.borrow().sessions.contains_key(&self.id)
    }

    /// Stops an idle agent whose launch settings are out of date. One in
    /// the middle of a turn goes on; the next turn starts a new one.
    fn config_changed(&mut self) {
        self.apply_run();
        if !self.in_turn() && self.agent.is_some() {
            self.match_agent(self.launch().ok().as_ref());
        }
    }

    fn match_agent(&mut self, launch: Option<&Launch>) -> bool {
        if self
            .agent
            .as_ref()
            .is_none_or(|agent| launch == Some(&agent.launch))
        {
            return true;
        }
        if !self.open.is_empty() || !self.submitting.is_empty() {
            return false;
        }
        // An idle CLI can be detached by a configuration change before
        // the next prompt arrives. Reap its writer even while the thread is watched.
        self.claude_writer = self
            .agent
            .take()
            .filter(|agent| agent.launch.cli == Cli::Claude)
            .map(|agent| agent.task);
        // A restart can discard the handle while this thread is still open.
        if self.claude_writer.is_some() && self.meta.cli_session.is_some() {
            self.meta.timeline.verify_claude = true;
            self.save_meta();
        }
        self.settle();
        self.notify_attention();
        true
    }

    /// Only a clean exit can clear the pending check without reading the transcript.
    async fn finish_claude_writer(&mut self) -> Result<(), String> {
        if let Some(writer) = &mut self.claude_writer {
            let closed = tokio::time::timeout(Duration::from_secs(4), writer)
                .await
                .map_err(|_| "Claude is still closing the previous session. Try again shortly.")?;
            self.writer_closed(matches!(closed, Ok(true)));
        }
        Ok(())
    }

    fn writer_closed(&mut self, clean: bool) {
        self.claude_writer = None;
        if clean && self.meta.timeline.verify_claude {
            self.meta.timeline.verify_claude = false;
            self.save_meta();
        }
    }

    fn in_turn(&self) -> bool {
        matches!(self.state, SessionState::Running | SessionState::NeedsInput)
    }

    /// A CLI may amend a tool after it reported completion. Never apply a
    /// partial edit to a compact row, even after a read failure.
    async fn restore(&mut self, at: usize) -> Result<(), String> {
        if !self.items.parked.contains(&at) {
            return Ok(());
        }
        let item = &mut self.items[at];
        match self
            .shared
            .store
            .body(&self.id, item.id.clone(), item.ord, item.seq)
            .await
        {
            Ok(body) => {
                item.body = body;
                self.items.parked.remove(&at);
                Ok(())
            }
            Err(error) => {
                self.storage_failed = true;
                self.input_error(error.clone());
                self.set_state(SessionState::Error);
                Err(error)
            }
        }
    }

    /// Inserts an item or replaces the body of the one with the same id.
    fn upsert(&mut self, id: String, body: ItemBody) {
        self.place(id, body, None);
    }

    /// Inserts an item, or replaces the body of the one with the same id.
    /// `parent` is the tool call a new item was made inside, if it was.
    fn place(&mut self, id: String, body: ItemBody, parent: Option<String>) {
        let at = match self.items.index.get(&id) {
            Some(&at) => {
                if !self.items.parked.remove(&at)
                    && matches!(body, ItemBody::Tool { .. })
                    && self.items[at].body == body
                {
                    return;
                }
                self.items[at].body = body;
                at
            }
            None => {
                let at = self.items.len();
                self.items.push(Item {
                    source_bytes: None,
                    id,
                    ord: at as u64,
                    seq: 0,
                    at: now_ms(),
                    parent,
                    body,
                });
                at
            }
        };
        self.touch(at);
    }

    fn notice(&mut self, level: NoticeLevel, text: String) {
        self.upsert(
            format!("notice-{}", weft_common::new_id()),
            ItemBody::Notice { level, text },
        );
    }

    /// Gives an item a new version and stages the whole row for publication.
    fn touch(&mut self, at: usize) {
        debug_assert!(self.meta.seq < self.reserved);
        self.update_question(at);
        if dispatch::needs_receipt(&self.items[at], &self.id) {
            self.unconfirmed.insert(at);
        } else {
            self.unconfirmed.remove(&at);
        }
        let body = &self.items[at].body;
        if is_open(&self.items[at]) {
            self.open.insert(at);
        } else {
            self.authorizations.remove(&self.items[at].id);
            self.open.remove(&at);
        }
        if needs_reply(&self.items[at])
            && matches!(
                body,
                ItemBody::Permission { chosen: None, .. }
                    | ItemBody::Question {
                        delivery: Delivery::Blocking,
                        answers: None,
                        ..
                    }
            )
        {
            self.blocking.insert(at);
        } else {
            self.blocking.remove(&at);
        }
        self.meta.seq += 1;
        self.items[at].seq = self.meta.seq;
        self.dirty.remove(&at);
        self.streams.replace(at);
        self.items.recheck(at);
        debug_assert!(!self.items.parked.contains(&at));
        if self.changed.last() != Some(&at) {
            self.changed.push(at);
        }
    }

    fn flush(&mut self) {
        self.flush_at = None;
    }

    async fn flush_published(&mut self) -> bool {
        if !self.pending_text.load(Ordering::Relaxed) {
            return true;
        }
        self.persist_rows(true).await
    }

    fn save_meta(&mut self) {
        self.meta_changed = true;
    }

    /// A failed write must not leave a live session with a hole in its
    /// history. Discard the task and make subscribers reopen from SQLite.
    async fn persist(&mut self) -> bool {
        // A later committed row must cover every earlier published append,
        // including when a page request races the start of a new batch.
        let include_published =
            !self.changed.is_empty() && self.pending_text.load(Ordering::Relaxed);
        self.persist_rows(include_published).await
    }

    async fn persist_rows(&mut self, include_published: bool) -> bool {
        if self.storage_failed {
            return false;
        }
        let flush_all = self.flush_at.is_none();
        let streaming = (flush_all || include_published) && !self.dirty.is_empty();
        if self.changed.is_empty() && !self.meta_changed && !streaming {
            return true;
        }
        if streaming {
            // A giant stream with no published delta can wait for its own
            // timer. If it just crossed the threshold after a live append,
            // replace that append with a fresh excerpt version now.
            for at in self.streams.deferred().collect::<Vec<_>>() {
                if flush_all || self.items[at].seq > self.committed {
                    self.touch(at);
                }
            }
        }
        // A single event can close several tasks and revisit the same row.
        // Send each final body once, in version order, before parking it.
        if self.changed.len() > 1 {
            self.changed.sort_unstable_by_key(|&at| self.items[at].seq);
            self.changed.dedup();
        }
        let mut rows: Vec<_> = self
            .changed
            .iter()
            .map(|&at| self.items[at].clone())
            .collect();
        if streaming {
            let items = &self.items;
            let through = self.committed;
            rows.extend(
                self.dirty
                    .extract_if(|&at| flush_all || items[at].seq > through)
                    .map(|at| items[at].clone()),
            );
        }
        let committed = rows.iter().map(|i| i.seq).fold(self.committed, u64::max);
        // A live command consumes its source only when its result is
        // durable. A newer draft belongs to a different edit.
        if let Some(seq) = self.request_for_notice().map(|item| item.seq) {
            if self.reported.and_then(|r| r.3) != Some(seq) {
                self.record_event(weft_proto::WakeEvent::Input, seq);
            }
        }
        let consumed = self.receipted_draft();
        let meta = std::mem::take(&mut self.meta_changed).then(|| self.meta.clone());
        let commit =
            (!self.changed.is_empty() || meta.is_some() || self.started.is_some()).then(|| {
                crate::store::Commit {
                    meta,
                    consumed: consumed.map(|at| self.items[at].id.clone()),
                    started: self.started.take(),
                }
            });
        let save = self.shared.store.save(&self.id, rows, commit);
        if let Err(error) = self.written(save).await {
            tracing::error!(%error, "cannot save session");
            self.storage_failed = true;
            self.agent = None;
            self.input_error(
                "Storage failed. Check disk space before continuing this session.".into(),
            );
            self.set_state(SessionState::Error);
            return false;
        }
        self.committed = committed;
        if self.dirty.is_empty() {
            self.flush_at = None;
        }
        if include_published || flush_all {
            self.pending_text.store(false, Ordering::Release);
        }
        if let Some(at) = consumed {
            self.meta.draft.clear();
            self.meta.draft_files.clear();
            self.meta.draft_origin.clone_from(&self.items[at].id);
            self.broadcast_draft();
        }
        let requests = self.changed.iter().any(|&at| {
            matches!(
                self.items[at].body,
                ItemBody::Question { .. } | ItemBody::Permission { .. }
            )
        });
        if requests || self.changed.iter().any(|&at| agent_card(&self.items[at])) {
            self.notify_attention();
        }
        if !self.in_turn()
            && (requests
                || self
                    .changed
                    .iter()
                    .any(|&at| matches!(self.items[at].body, ItemBody::Dispatch { .. }))
                || self
                    .reported
                    .is_some_and(|(_, _, old, _)| old != self.background()))
        {
            self.report();
        }
        for at in self.changed.drain(..) {
            if let Some(receipts) = self
                .agent
                .as_mut()
                .and_then(|agent| agent.controls.remove(&self.items[at].id))
            {
                for receipt in receipts.replies {
                    let _ = receipt.send(Ok(Receipt::Stored));
                }
            }
            if !self.live.idle() {
                let item = &self.items[at];
                self.live.send(DaemonToClient::Upsert {
                    session_id: self.id.clone(),
                    items: vec![summary(item, false).unwrap_or_else(|| item.clone())],
                });
            }
            if park(&mut self.items[at]) {
                self.items.parked.insert(at);
            }
        }
        true
    }

    fn update_question(&mut self, at: usize) {
        if needs_reply(&self.items[at]) {
            self.questions.insert(at);
        } else {
            self.questions.remove(&at);
        }
    }

    fn through(&self) -> u64 {
        if self.in_turn() {
            0
        } else {
            self.committed
        }
    }

    fn open_questions(&self) -> impl DoubleEndedIterator<Item = &Item> + Clone {
        self.questions
            .iter()
            .map(|&at| &self.items[at])
            .filter(|item| {
                !self.meta.queue.iter().any(|queued| {
                    queued
                        .reply
                        .as_ref()
                        .is_some_and(|reply| reply.question == item.id)
                })
            })
    }

    fn request_for_notice(&self) -> Option<&Item> {
        if let Some(&at) = self.blocking.iter().max() {
            return Some(&self.items[at]);
        }
        // Finishing a short turn must not replace its unanswered follow-up
        // with a completion notice. Never revive old forms on startup.
        let live = self.in_turn() || self.background();
        self.open_questions().next_back().filter(|item| {
            let current = item.ord as usize >= self.last_prompt.unwrap_or(0);
            if live {
                current || item.parent.is_some()
            } else {
                current
                    && item.parent.is_none()
                    && self.reported.and_then(|report| report.3) == Some(item.seq)
            }
        })
    }

    // A slow reader needs the newest controls immediately, including
    // questions that arrive after the SQLite snapshot was opened.
    fn notify_attention(&self) {
        if self.attention.receiver_count() == 0 {
            return;
        }
        // Keep active launchers reachable even when the live history starts
        // after them. Only their small cards travel here, never child output.
        let agents = self
            .open
            .iter()
            .map(|&at| &self.items[at])
            .filter(|it| agent_card(it));
        let open = self.open_questions().chain(agents);
        // Usage and model updates share the previous form bodies. Comparing
        // immutable versions avoids copying a multi-megabyte approval.
        let previous = self.attention.borrow().items.clone();
        let items = if open
            .clone()
            .map(|it| it.seq)
            .eq(previous.iter().map(|it| it.seq))
        {
            previous
        } else {
            Arc::new(open.cloned().collect())
        };
        let attention = Attention {
            run_id: self.run_id(),
            history_end: self
                .meta
                .timeline
                .parts
                .last()
                .map_or(0, |p| p.location.end),
            state: self.state,
            usage: self.meta.usage,
            default_model: self.meta.default_model.clone(),
            active_model: self.agent.as_ref().and_then(|a| a.model.clone()),
            effort_options: self
                .effort_levels
                .as_ref()
                .map(|levels| weft_proto::EffortOptions {
                    current: self.agent.as_ref().and_then(|a| a.default_effort),
                    levels: levels.clone(),
                }),
            commands: self
                .agent
                .as_ref()
                .and_then(|a| a.commands.as_ref())
                .map(|c| c.available.clone()),
            turn: self.last_turn().map(str::to_owned),
            hidden_files: self.meta.timeline.hidden_files.clone(),
            through: self.through(),
            blocking: self.blocking.iter().max().map(|&at| self.items[at].seq),
            items,
        };
        self.attention.send_if_modified(|current| {
            if **current == attention {
                return false;
            }
            *current = Arc::new(attention);
            true
        });
    }

    fn set_state(&mut self, state: SessionState) {
        self.state = state;
        self.notify_attention();
        self.report();
    }

    fn background(&self) -> bool {
        !self.in_turn() && self.agent.is_some() && !self.open.is_empty()
    }

    fn record_event(&mut self, event: weft_proto::WakeEvent, seq: u64) {
        use weft_proto::WakeEvent;
        // A triggered turn must not bounce back through a second subscription.
        if self
            .last_turn()
            .is_some_and(|id| id.starts_with("wake-event-"))
        {
            return;
        }
        let config = self.shared.config.borrow();
        let Ok(spec) = config.available_at(&self.id, self.issued, true) else {
            return;
        };
        let events = &mut self.meta.timeline.events;
        if events
            .as_ref()
            .is_none_or(|m| m.run != spec.run_id || m.archive != spec.archive_revision)
        {
            *events = Some(weft_proto::EventMarks {
                run: spec.run_id.clone(),
                archive: spec.archive_revision,
                ..Default::default()
            });
        }
        let marks = events.as_mut().unwrap();
        let cursor = match event {
            WakeEvent::Complete => &mut marks.complete,
            WakeEvent::Stopped => &mut marks.stopped,
            WakeEvent::Failed => &mut marks.failed,
            WakeEvent::Input => &mut marks.input,
        };
        if seq > *cursor {
            *cursor = seq;
            self.meta_changed = true;
        }
    }

    fn report(&mut self) {
        self.report_with_location(None);
    }

    fn report_with_location(&mut self, location: Option<Arc<weft_proto::LocationRequest>>) {
        // Blocking background requests need a sidebar mark and a
        // notification. They do not make the foreground turn interruptible.
        let state = if !self.in_turn() && !self.blocking.is_empty() {
            SessionState::NeedsInput
        } else {
            self.state
        };
        let through = self.through();
        let background = self.background();
        let question_seq = self.request_for_notice().map(|item| item.seq);
        let latest = (state, through, background, question_seq);
        if self.reported == Some(latest) && location.is_none() {
            return;
        }
        self.reported = Some(latest);
        let _ = self.shared.status.send(Status {
            location,
            events: (!self.storage_failed)
                .then(|| self.meta.timeline.events.clone())
                .flatten(),
            id: self.id.clone(),
            state,
            background,
            question_seq,
            through,
        });
    }

    fn send(&self, message: DaemonToClient) {
        self.live.send(message);
    }
}

pub fn launch(config: &Config, id: &str, require_access: bool) -> Result<Launch, String> {
    let spec = config.available_session(id, require_access)?;
    let preset = preset_launch(
        config,
        &spec.preset_id,
        &spec.cwd,
        spec.provider_id.as_deref(),
    )?;
    Ok(Launch {
        reader: config.reader.as_ref().map(|service| service.issue(spec)),
        model: spec.model.clone(),
        effort: preset.cli.effort(spec.effort),
        ..preset
    })
}

/// Native history access passes no provider. A run uses the thread's choice.
pub fn preset_launch(
    config: &Config,
    preset_id: &str,
    cwd: &str,
    provider_id: Option<&str>,
) -> Result<Launch, String> {
    let preset = config.presets.get(preset_id).ok_or("unknown harness")?;
    let mut provider = provider_id
        .map(|id| config.profiles.provider(id))
        .transpose()?;
    let cwd = workspace::expand_home(cwd);
    let mut env = config.profiles.env_at(preset.env_id.as_deref(), &cwd)?;
    if let Some(provider) = provider.as_mut().filter(|_| config.via) {
        provider.base_url = format!(
            "{}/to/{}",
            config.door,
            crate::profiles::destination(provider)
        );
        via::skip_proxy(&mut env);
    }
    Ok(Launch {
        plan: false,
        reader: None,
        generation: agent::GENERATION.load(std::sync::atomic::Ordering::Relaxed),
        native_auth: provider.is_none(),
        cli: preset.cli,
        cwd,
        data_dir: config.data_dir.clone(),
        model: None,
        effort: preset.cli.effort(None),
        compact_at: None,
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

/// Only identity, turn boundaries, outstanding questions and the state of
/// active operations are needed between events. Keep small rows intact.
pub(crate) fn park(item: &mut Item) -> bool {
    if is_open(item) {
        return false;
    }
    match &mut item.body {
        ItemBody::User {
            active: false,
            text,
            attachments,
            ..
        } if text.len() > 512 || !attachments.is_empty() => {
            *text = String::new();
            *attachments = Vec::new();
        }
        ItemBody::Agent { text, .. }
        | ItemBody::Thought { text, .. }
        | ItemBody::Notice { text, .. }
            if text.len() > 512 =>
        {
            *text = String::new()
        }
        ItemBody::Tool { agent, diffs, .. } if agent.is_some() || !diffs.is_empty() => {
            *agent = None;
            *diffs = Vec::new();
        }
        ItemBody::Permission {
            chosen: Some(_),
            proposal: Some(plan),
            ..
        } if matches!(plan.as_ref(), weft_proto::Proposal::Remote { .. }) => {
            // A completed result can be much larger than the card header.
            if let weft_proto::Proposal::Remote { record } = plan.as_mut() {
                record.result = String::new();
                record.action.argv = Vec::new();
                record.action.prompt = String::new();
            }
        }
        ItemBody::Permission {
            detail,
            chosen: Some(_),
            ..
        } if detail.len() > 512 => *detail = String::new(),
        _ => return false,
    }
    true
}

fn close_body(body: &mut ItemBody, end: ToolStatus) {
    match body {
        ItemBody::Agent { done, .. } | ItemBody::Thought { done, .. } => *done = true,
        ItemBody::Tool { status, task, .. } => {
            *task = None;
            *status = end;
        }
        ItemBody::Compaction { status, .. } => *status = end,
        ItemBody::Permission {
            chosen, proposal, ..
        } => {
            if let Some(weft_proto::Proposal::Remote { record }) = proposal.as_deref_mut() {
                record.state = if record.scope.is_none() {
                    weft_proto::RemoteState::Cancelled
                } else {
                    weft_proto::RemoteState::Unconfirmed
                };
            }
            *chosen = Some("cancelled".to_string());
        }
        ItemBody::Question { answers, .. } => *answers = Some(Vec::new()),
        _ => {}
    }
}

pub(crate) fn detach_copy(item: &mut Item) {
    if is_open(item) {
        close_body(&mut item.body, ToolStatus::Inactive);
    }
}

fn is_open(item: &Item) -> bool {
    // A follow-up for a child expires with that child. Only a top-level
    // question may be answered after its turn as a new prompt.
    item.parent.is_some() && matches!(item.body, ItemBody::Question { answers: None, .. })
        || matches!(
            item.body,
            ItemBody::Agent { done: false, .. }
                | ItemBody::Thought { done: false, .. }
                | ItemBody::Tool {
                    status: ToolStatus::Running | ToolStatus::Background,
                    ..
                }
                | ItemBody::Compaction {
                    status: ToolStatus::Running,
                    ..
                }
                | ItemBody::Permission { chosen: None, .. }
                | ItemBody::Question {
                    delivery: Delivery::Blocking | Delivery::Concurrent,
                    answers: None,
                    ..
                }
        )
}

/// A session is named after the first line of its first prompt.
pub(crate) fn title_from(prompt: &str) -> String {
    let line = prompt
        .lines()
        .find(|line| !line.trim().is_empty())
        .unwrap_or("")
        .trim();
    // The message keeps its Markdown. In a title, show the heading itself.
    let heading = line.trim_start_matches('#');
    let title = if (1..=6).contains(&(line.len() - heading.len()))
        && heading.starts_with(char::is_whitespace)
    {
        heading.trim_start()
    } else {
        line
    };
    agent::clip(title, 48)
}

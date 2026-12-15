//! The conversation between a client and the daemon that owns a session:
//! commands that change the session, queries about its machine, the
//! terminals in its directory, and what the daemon sends back.

use serde::{Deserialize, Serialize};
use ts_rs::TS;

use crate::{Attachment, Cli, FileDiff, Item, SessionState, Usage};

/// Only the client and the two daemons see the cross-machine mapping.
#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct HistoryLink {
    pub source: String,
    pub target: String,
    pub bot_id: String,
    pub cli: Cli,
}

/// A prompt sent while a turn was running. It starts the next turn.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct Queued {
    pub id: String,
    pub text: String,
    #[serde(default)]
    pub attachments: Vec<Attachment>,
}

/// A side question about a session and what came of it. The CLI answers it
/// from a copy of the conversation so far, without tools; the session's
/// items never show it and its turns do not wait for it. A session has one
/// at a time, the same on every device, until it is dismissed.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct SideNote {
    pub question: String,
    /// Markdown. `None` while the CLI is answering, or when it failed.
    pub answer: Option<String>,
    /// Why there is no answer; empty unless the CLI failed.
    pub problem: String,
}

/// Something a client asks of the machine a session runs on without taking
/// part in the session. Relative paths are taken from the session's working
/// directory.
#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum Query {
    ReadFile {
        path: String,
    },
    ListDir {
        path: String,
    },
    NetChanges,
    /// Paths absent from both the current index and HEAD.
    Untracked {
        paths: Vec<String>,
    },
    /// Branches and recent commits of the working directory.
    GitStatus {
        reference: Option<String>,
        limit: Option<u32>,
    },
    GitTree {
        commit: String,
        path: String,
    },
    GitBlob {
        commit: String,
        path: String,
    },
    Symbols {
        name: String,
        commit: Option<String>,
    },
    Navigate {
        path: String,
        name: String,
        commit: Option<String>,
        line: u32,
        column: u32,
    },
    /// The uncommitted changes to one file.
    GitDiff {
        path: String,
    },
    /// What one commit changed.
    GitShow {
        commit: String,
    },
    /// The skills and plugins the session's CLI would load.
    Extensions,
    /// The files the session's CLI reads before a conversation: what the
    /// user wrote for it to follow, and what it noted for itself. Answered
    /// with `Memory`.
    Memory,
    /// Turns a plugin or skill on or off, where the CLI can. Answered with
    /// the new `Extensions`.
    SetExtension {
        id: String,
        enabled: bool,
    },
    /// Hands the daemon a file for a message that is about to be sent:
    /// `data` is its content in base64, at most `UPLOAD_LIMIT` bytes of it.
    /// Answered with `Stored`. The session does not change until a `Prompt`
    /// names the file; one that no message names is dropped after a day.
    Put {
        name: String,
        data: String,
    },
    /// Looks for `text` in the files of the working directory, their names
    /// and their lines, whatever its case. Answered with `Lines`.
    Search {
        text: String,
    },
    ModelDefault,
}

/// The references selecting the provider and native history for this bot.
#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct TransferBot {
    pub id: String,
    pub cli: Cli,
    pub env_id: Option<String>,
    pub provider_id: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(tag = "step", rename_all = "snake_case")]
pub enum Transfer {
    Prepare {
        path: String,
        /// Distinct project roots and worktrees in a full client backup.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        roots: Option<Vec<String>>,
        /// Session, owning bot and working directory at the client's snapshot.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        expected: Option<Vec<(String, String, String)>>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        bots: Option<Vec<TransferBot>>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        group: Option<String>,
    },
    Receive {
        path: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        group: Option<String>,
        #[ts(type = "number")]
        bytes: u64,
        digest: String,
    },
    Read {
        id: String,
        #[ts(type = "number")]
        offset: u64,
    },
    Write {
        id: String,
        #[ts(type = "number")]
        offset: u64,
        data: String,
    },
    Finish {
        id: String,
        /// A history import publishes both verified streams together.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        project: Option<String>,
    },
    /// Verify a completed two-stream transfer before repeating registration.
    CheckProject {
        path: String,
        files: String,
        history: String,
    },
    /// Confirm this machine has the matching database before retrying a Hub restore.
    CheckArchive {
        digest: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        path: Option<String>,
    },
    Cancel {
        id: String,
    },
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct ProviderInfo {
    pub id: String,
    pub name: String,
    pub base_url: String,
    pub key_set: bool,
    pub revision: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(tag = "action", rename_all = "snake_case")]
pub enum ProfileAction {
    List,
    Save {
        id: Option<String>,
        revision: Option<String>,
        name: String,
        base_url: String,
        api_key: Option<String>,
    },
    Delete {
        id: String,
        revision: String,
    },
    Models {
        id: String,
    },
    ReadEnv {
        id: String,
    },
    SaveEnv {
        env: std::collections::BTreeMap<String, String>,
    },
}

/// Something a client asks of a machine that is about no session. A path
/// may begin with `~`, the home directory, which is also what a relative
/// path is taken from.
#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum MachineQuery {
    /// Automatically generated titles may contain the user's first words.
    /// They travel only over the client-to-machine connection.
    Titles {
        ids: Vec<String>,
    },
    /// Compressed machine data, carried only inside a client tunnel.
    Archive {
        action: Transfer,
    },
    /// Prepare a new project's directory before registering it with the hub.
    EnsureDirectory {
        path: String,
    },
    Profiles {
        change: ProfileAction,
    },
    HarnessConfig {
        cli: Cli,
        revision: Option<String>,
        text: Option<String>,
    },
    ProjectHistory {
        action: Transfer,
        /// Sent with prepare and finish only.
        sessions: Vec<HistoryLink>,
    },
    ProjectTransfer {
        action: Transfer,
    },
    Harness {
        cli: Cli,
        check: bool,
        install: bool,
        automatic: Option<bool>,
    },
    UpdateServer {
        version: String,
    },
    /// Answered with `Reply::Dir`.
    ListDir {
        path: String,
    },
    /// Looks for `text` in what the user and the agents wrote in the
    /// sessions of the machine, whatever its case. Answered with
    /// `Reply::Messages`.
    Search {
        text: String,
    },
    /// The conversations the CLI of bot `bot_id` keeps on the machine for
    /// the directory `cwd` that are not sessions of Weft, newest first.
    /// Answered with `Reply::CliSessions`.
    CliSessions {
        bot_id: String,
        cwd: String,
        text: String,
    },
    /// What session `session_id` last has to say to its user, for a notice
    /// about it: such text reaches a device from the machine, never by way
    /// of the hub. Answered with `Reply::Excerpt`.
    Excerpt {
        session_id: String,
    },
}

/// A conversation a CLI keeps on its machine by itself, begun in a terminal
/// or by another program.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct CliSession {
    pub cwd: String,
    /// The CLI's own name for it.
    pub id: String,
    /// How it begins: the first line of the user's first message.
    pub title: String,
    /// When it last changed, in milliseconds since the Unix epoch.
    #[ts(type = "number")]
    pub at: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct Terminal {
    pub cwd: String,
    /// Chosen by the device that started it.
    pub id: String,
    /// When it was started, in milliseconds since the Unix epoch.
    #[ts(type = "number")]
    pub at: u64,
}

/// A message that holds what was searched for.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct MessageHit {
    pub session_id: String,
    pub item_id: String,
    /// Whether the user wrote it; an agent did otherwise.
    pub user: bool,
    /// When the message began, as `Item::at`.
    #[ts(type = "number")]
    pub at: u64,
    /// The text around the first place it was found, on one line.
    pub excerpt: String,
}

/// A line of a file that holds what was searched for.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct LineHit {
    /// From the working directory.
    pub path: String,
    /// Counted from 1.
    pub line: u32,
    /// The line, or the part of a long one around what was found.
    pub text: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct DirEntry {
    pub name: String,
    pub dir: bool,
    #[ts(type = "number")]
    pub size: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct NetChange {
    pub path: String,
    pub untracked: bool,
    pub added: Option<u32>,
    pub removed: Option<u32>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct GitCommit {
    pub hash: String,
    pub subject: String,
    pub author: String,
    /// Seconds since the Unix epoch.
    #[ts(type = "number")]
    pub at: u64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum ExtensionKind {
    Skill,
    Plugin,
    /// A command someone wrote for the CLI: a prompt kept in a file, called
    /// for by its name after a slash.
    Command,
    /// An MCP server the CLI is set up with: `description` says where it
    /// runs.
    Mcp,
}

/// A skill, plugin, command or MCP server of an agent CLI.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct Extension {
    /// What `SetExtension` names it by.
    pub id: String,
    pub kind: ExtensionKind,
    pub name: String,
    pub description: String,
    /// Where it comes from: `user`, `project`, or the plugin that brings it.
    pub source: String,
    pub enabled: bool,
    /// Whether `SetExtension` works for it.
    pub switchable: bool,
    /// The file that says what it is, for `ReadFile`: a skill's `SKILL.md`,
    /// a plugin's readme. Empty when there is none.
    #[serde(default)]
    pub path: String,
}

/// The harness's automatic memory setting. Instructions and rules are independent.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum MemoryMode {
    Enabled,
    Disabled,
    ReadOnly,
    WriteOnly,
    /// Reading is explicitly off, generation could not be confirmed.
    ReadDisabled,
}

/// Whose a memory file is.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum MemoryScope {
    /// The user's, for every project.
    User,
    /// The project's: it lies in the working directory or above it.
    Project,
    /// The agent's: what it noted for itself.
    Agent,
    Index,
    Summary,
    Internal,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct MemoryFile {
    /// Absolute, for `ReadFile`.
    pub path: String,
    /// The path as it is listed: from the working directory or from the
    /// home directory (`~/…`) when the file lies under one of them.
    pub name: String,
    pub scope: MemoryScope,
    #[ts(type = "number")]
    pub size: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum Reply {
    Titles {
        titles: std::collections::BTreeMap<String, String>,
    },
    DirectoryReady {
        path: String,
    },
    Profiles {
        providers: Vec<ProviderInfo>,
        selected: Option<String>,
    },
    ProviderModels {
        models: Vec<String>,
    },
    Environment {
        id: String,
        env: std::collections::BTreeMap<String, String>,
    },
    HarnessConfig {
        path: String,
        revision: String,
        text: String,
    },
    Untracked {
        paths: Vec<String>,
    },
    ProjectSnapshot {
        id: String,
        #[ts(type = "number")]
        bytes: u64,
        digest: String,
        files: u32,
        skipped: u32,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        omitted: Option<u32>,
        git: bool,
    },
    Receiving {
        id: String,
    },
    ProjectChunk {
        data: String,
    },
    Transferred,

    Harness {
        installed: String,
        latest: Option<String>,
        automatic: bool,
    },
    Updating,
    QueueEdited {
        saved: bool,
    },
    File {
        /// The absolute path that was read.
        path: String,
        mime: String,
        #[ts(type = "number")]
        size: u64,
        /// Base64. `None` when the file is larger than the daemon sends.
        data: Option<String>,
    },
    Dir {
        path: String,
        entries: Vec<DirEntry>,
    },
    NetChanges {
        head: Option<String>,
        files: Option<Vec<NetChange>>,
        truncated: bool,
    },
    Git {
        branch: String,
        branches: Vec<String>,
        more: bool,
        commits: Vec<GitCommit>,
    },
    Source {
        text: String,
    },
    Navigation {
        definitions: Vec<LineHit>,
        references: Vec<LineHit>,
        more: bool,
        semantic: bool,
    },
    Diff {
        message: String,
        parent: Option<String>,
        root: String,
        diffs: Vec<FileDiff>,
    },
    Extensions {
        extensions: Vec<Extension>,
    },
    /// The answer to `Query::Memory`, in the order the files are listed.
    Memory {
        files: Vec<MemoryFile>,
        /// Absent when the harness setting could not be determined.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        mode: Option<MemoryMode>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        briefing: Option<String>,
    },
    Stored {
        attachment: Attachment,
    },
    /// The newest messages that hold what was searched for; `more` when
    /// there are others.
    Messages {
        hits: Vec<MessageHit>,
        more: bool,
    },
    /// The question a session waits with, or the beginning of its agent's
    /// last answer, on one line; empty when the agent said nothing since
    /// the user's last message.
    Excerpt {
        text: String,
    },
    /// `more` when there are older ones than are listed.
    CliSessions {
        sessions: Vec<CliSession>,
        more: bool,
    },
    /// The files whose names hold what was searched for, and the lines
    /// that do; `more` when either list was cut.
    Lines {
        files: Vec<String>,
        lines: Vec<LineHit>,
        more: bool,
    },
    ModelDefault {
        model: Option<String>,
    },
    Failed {
        text: String,
    },
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum ClientToDaemon {
    Hello {
        protocol: u32,
        token: String,
    },
    /// Subscribe to a session. `after` is the highest `seq` the client holds
    /// (0 for none). Answered with `Opened`.
    Open {
        session_id: String,
        #[serde(default)]
        progressive: bool,
        #[ts(type = "number")]
        after: u64,
    },
    Close {
        session_id: String,
    },
    /// Starts a turn, or joins the queue when one is running. The
    /// attachments are what `Query::Put` was answered with. With a `key`,
    /// the message or the queued prompt it becomes has the key as its id,
    /// which tells the client it arrived, and a prompt whose key the
    /// session already holds is not taken twice: a client that never
    /// learnt of the arrival sends it again.
    Prompt {
        session_id: String,
        text: String,
        #[serde(default)]
        attachments: Vec<Attachment>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        key: Option<String>,
        #[serde(default)]
        #[ts(optional)]
        interrupt_turn: Option<String>,
    },
    Interrupt {
        session_id: String,
        #[serde(default)]
        #[ts(optional)]
        turn: Option<String>,
        #[serde(default)]
        #[ts(optional)]
        next: Option<String>,
    },
    Permission {
        session_id: String,
        item_id: String,
        option_id: String,
    },
    /// Answers the question item `item_id`: one answer per question. An
    /// empty list dismisses the questions.
    Answer {
        session_id: String,
        item_id: String,
        answers: Vec<String>,
    },
    /// Takes a prompt out of the queue.
    Unqueue {
        session_id: String,
        id: String,
    },
    SendNext {
        session_id: String,
        id: String,
        now: bool,
        turn: Option<String>,
    },
    EditQueued {
        request_id: String,
        session_id: String,
        previous: Queued,
        /// If set, move this entry into the shared draft at this exact revision.
        #[serde(default)]
        #[ts(optional)]
        recall: Option<String>,
        text: String,
        attachments: Vec<Attachment>,
    },
    /// What is typed in the session's message box and not sent yet. The
    /// daemon keeps it and passes it on, so another device can go on with
    /// it. `origin` names the device that typed it.
    Draft {
        session_id: String,
        text: String,
        attachments: Vec<Attachment>,
        origin: String,
        base: String,
    },
    /// Asks a side question; see `SideNote`. It replaces the one the session
    /// shows.
    Side {
        session_id: String,
        text: String,
    },
    /// Takes the side question and its answer away.
    DismissSide {
        session_id: String,
    },
    /// Goes back to before the user's message `item_id`: that message and
    /// everything after it leave the session and the CLI's conversation,
    /// and its text returns to the message box when the box is empty.
    /// Files the agent changed since stay as they are. Refused in the
    /// middle of a turn; the refusal comes as an `Error`.
    Rewind {
        session_id: String,
        item_id: String,
    },
    /// Answered with `Response` carrying the same `request_id`.
    Request {
        request_id: String,
        session_id: String,
        query: Query,
    },
    /// Answered with `Response` carrying the same `request_id`.
    Ask {
        request_id: String,
        query: MachineQuery,
    },
    /// Follows the terminal `term_id` on this machine: answered
    /// with what it wrote after position `after` (0 for all the daemon
    /// keeps) as `TermOutput`, and with what it writes from then on.
    /// `start` begins a new shell under that id, `cols` wide and `rows`
    /// high, when none runs under it; without `start`, a terminal that is
    /// not there is answered with `TermExit`.
    TermOpen {
        login: Option<Cli>,
        cwd: String,
        term_id: String,
        start: bool,
        cols: u16,
        rows: u16,
        #[ts(type = "number")]
        after: u64,
    },
    /// What was typed into a terminal, as the bytes its shell reads.
    TermInput {
        term_id: String,
        data: String,
    },
    /// The size of the terminal on the device that is in use. A terminal
    /// has one size, the last it was given.
    TermResize {
        term_id: String,
        cols: u16,
        rows: u16,
    },
    /// Stops following a terminal. Its shell runs on.
    TermClose {
        term_id: String,
    },
    /// Ends a terminal's shell and what runs in it.
    TermKill {
        term_id: String,
    },
    /// Answered with `Pong`.
    Ping,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum DaemonToClient {
    Welcome {
        version: String,
    },
    Rejected {
        reason: String,
    },
    Preview {
        session_id: String,
        items: Vec<Item>,
    },
    History {
        session_id: String,
        items: Vec<Item>,
    },
    /// The items the client is missing, in `ord` order. Live updates follow.
    Opened {
        session_id: String,
        items: Vec<Item>,
        state: SessionState,
        usage: Usage,
        default_model: Option<String>,
        queue: Vec<Queued>,
        draft: String,
        draft_files: Vec<Attachment>,
        draft_origin: String,
        side: Option<SideNote>,
        /// How many items the session has. A client that holds more drops
        /// the rest: the session was rewound while it was away.
        #[ts(type = "number")]
        len: u64,
    },
    /// The session was rewound: the items from position `len` on are gone.
    Cut {
        session_id: String,
        #[ts(type = "number")]
        len: u64,
    },
    /// The session's side question changed: asked, answered or dismissed.
    Side {
        session_id: String,
        side: Option<SideNote>,
    },
    /// The unsent text of the message box changed on the device `origin`,
    /// which ignores this echo of its own typing.
    Draft {
        session_id: String,
        text: String,
        attachments: Vec<Attachment>,
        origin: String,
    },
    /// The prompts waiting for the running turn to end, in order.
    Queue {
        session_id: String,
        queue: Vec<Queued>,
    },
    Response {
        request_id: String,
        reply: Reply,
    },
    /// Insert the item, or replace the one with the same id.
    Upsert {
        session_id: String,
        item: Item,
    },
    /// Append `text` to an item's streaming field: `text` of `Agent` and
    /// `Thought`, `output` of `Tool`.
    Append {
        session_id: String,
        item_id: String,
        #[ts(type = "number")]
        seq: u64,
        text: String,
    },
    State {
        session_id: String,
        state: SessionState,
        usage: Usage,
        default_model: Option<String>,
    },
    Error {
        /// True when the subscription failed. A failed command may
        /// arrive in between two pages of the same successful open.
        #[serde(default)]
        opening: bool,
        session_id: Option<String>,
        text: String,
        /// The key of the prompt that could not be taken, when that is
        /// what went wrong.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        key: Option<String>,
    },
    Terminals {
        terminals: Vec<Terminal>,
    },
    /// What a terminal wrote, in base64: the bytes from position `offset`
    /// of all it has written. A client that holds the terminal up to
    /// another position starts over with these: the daemon no longer keeps
    /// what lies between. Empty when the client holds everything.
    TermOutput {
        term_id: String,
        #[ts(type = "number")]
        offset: u64,
        data: String,
    },
    /// The terminal is over: its shell ended with `code`, where the system
    /// tells one, or it could not be started, which `error` explains.
    /// Neither is set for a terminal that is not there.
    TermExit {
        term_id: String,
        code: Option<i32>,
        error: Option<String>,
    },
    Pong,
}

//! Wire types shared by the hub, the daemon and the app.
//!
//! Every message is one JSON text frame on a WebSocket. The TypeScript types
//! the app uses, and the constants below, are generated from this file:
//! `cargo run -p weft-proto --bin export-ts`.

use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};
use ts_rs::TS;

/// Bumped on every incompatible wire change. Nodes exchange it in `Hello` and
/// refuse to talk when it differs.
pub const PROTOCOL_VERSION: u32 = 2;

pub const DEFAULT_HUB_PORT: u16 = 7717;
pub const DEFAULT_DAEMON_PORT: u16 = 7718;

/// How many bot avatars the app draws. A bot's `avatar` is below this.
pub const AVATARS: u8 = 16;

// ---------------------------------------------------------------- model ----

/// An agent CLI the daemon knows how to drive.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum Cli {
    Claude,
    Codex,
    Agy,
}

impl Cli {
    pub const ALL: [Cli; 3] = [Cli::Claude, Cli::Codex, Cli::Agy];

    /// Name of the executable on `PATH`.
    pub fn binary(self) -> &'static str {
        match self {
            Cli::Claude => "claude",
            Cli::Codex => "codex",
            Cli::Agy => "agy",
        }
    }
}

/// How much an agent may do without asking.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum PermissionMode {
    /// Ask before every edit and command.
    #[default]
    Ask,
    /// Edit files in the working directory freely; ask for the rest.
    Auto,
    /// Never ask.
    Full,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum SessionState {
    #[default]
    Idle,
    Running,
    /// Waiting for the user to answer a permission request or a question.
    NeedsInput,
    Error,
}

/// A machine that runs a daemon.
#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct Machine {
    pub id: String,
    pub name: String,
    pub os: String,
    /// Address clients use to reach the daemon. `None` means the daemon is on
    /// the hub's own host, so clients reuse the hub host they already know.
    pub host: Option<String>,
    pub port: u16,
    pub clis: Vec<Cli>,
    pub version: String,
    pub online: bool,
    /// The daemon reaches the hub through the relay, so the hub has seen no
    /// address of it. Without a `host`, clients reach it through the relay
    /// only.
    #[serde(default)]
    pub relayed: bool,
}

/// A bot: one CLI on one machine with a default directory and launch options.
#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct Bot {
    pub id: String,
    pub name: String,
    pub machine_id: String,
    pub cli: Cli,
    /// The directory a new session starts in, unless it names another.
    pub cwd: String,
    pub model: Option<String>,
    pub permission: PermissionMode,
    /// Extra environment variables for the CLI process. They win over the
    /// variables derived from the global provider.
    pub env: BTreeMap<String, String>,
    /// Which of the app's `AVATARS` pictures stands for this bot.
    #[serde(default)]
    pub avatar: u8,
    #[ts(type = "number")]
    pub created_at: u64,
}

/// What a client sends to create or edit a bot. `id: None` creates one.
#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct BotInput {
    pub id: Option<String>,
    pub name: String,
    pub machine_id: String,
    pub cli: Cli,
    pub cwd: String,
    pub model: Option<String>,
    pub permission: PermissionMode,
    pub env: BTreeMap<String, String>,
    /// `None` lets the hub pick one for a new bot and keeps an existing one.
    pub avatar: Option<u8>,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct Session {
    pub id: String,
    pub bot_id: String,
    /// The directory the session works in, on its bot's machine. Set when
    /// the session is created and never changed: the CLI keeps its own
    /// session by directory.
    #[serde(default)]
    pub cwd: String,
    /// The branch of the git worktree that was made for this session, when
    /// one was. `cwd` is then inside that worktree.
    #[serde(default)]
    pub worktree: Option<String>,
    /// The session this one began as a copy of, when it is a fork.
    #[serde(default)]
    pub forked_from: Option<String>,
    pub title: String,
    pub state: SessionState,
    /// Set when a turn ends or needs input; cleared when any device reads it.
    pub unread: bool,
    #[ts(type = "number")]
    pub created_at: u64,
    #[ts(type = "number")]
    pub updated_at: u64,
}

/// The global model provider: one base URL and key that every CLI is pointed
/// at.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct Provider {
    pub base_url: String,
    pub api_key: String,
}

impl Provider {
    /// The address without a trailing slash or `/v1`, so both `https://host`
    /// and `https://host/v1` work.
    pub fn root(&self) -> &str {
        let trimmed = self.base_url.trim().trim_end_matches('/');
        trimmed.strip_suffix("/v1").unwrap_or(trimmed)
    }
}

/// The provider as clients see it. The key never leaves the hub and daemons.
#[derive(Debug, Clone, Default, Serialize, Deserialize, TS)]
pub struct ProviderView {
    pub base_url: String,
    pub key_set: bool,
}

// ------------------------------------------------------- hub <-> client ----

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum ClientToHub {
    Hello {
        protocol: u32,
        token: String,
    },
    /// The first frame of a device that is not paired yet, in place of
    /// `Hello`: `code` is the secret a pairing code carries. Answered with
    /// `Paired` or `Rejected`; the connection closes after either.
    Pair {
        protocol: u32,
        code: String,
    },
    /// Asks for a pairing code that lets one more device join. `host` and
    /// `port` are where this device reaches the hub; the code carries them
    /// to the next one. Answered with `PairingCode` carrying the same
    /// `request_id`.
    NewPairing {
        request_id: String,
        host: String,
        port: u16,
    },
    SaveBot {
        bot: BotInput,
    },
    DeleteBot {
        id: String,
    },
    /// Answered with `SessionCreated` carrying the same `request_id`.
    /// `cwd: None` is the bot's directory. `worktree` names a branch: the
    /// machine checks it out in a new git worktree of the repository `cwd`
    /// is in, creating the branch if needed, and the session works there.
    CreateSession {
        request_id: String,
        bot_id: String,
        cwd: Option<String>,
        worktree: Option<String>,
    },
    /// Makes a new session of the same bot, in the same directory, that
    /// begins with a copy of session `id` as it stands. The two go their
    /// own ways from there. Answered with `SessionCreated` carrying the
    /// same `request_id`.
    ForkSession {
        request_id: String,
        id: String,
    },
    RenameSession {
        id: String,
        title: String,
    },
    DeleteSession {
        id: String,
    },
    MarkRead {
        id: String,
    },
    /// `api_key: None` keeps the stored key.
    SetProvider {
        base_url: String,
        api_key: Option<String>,
    },
    /// Answered with `Models` carrying the same `request_id`.
    ListModels {
        request_id: String,
    },
    /// Whether the user is at this device: the app is in front and was
    /// touched lately. Sent when it changes and repeated while true, so a
    /// device that falls silent counts as left.
    Presence {
        present: bool,
    },
    /// Sets the address the hub posts a notice to when the user is at no
    /// device. Empty turns the push off.
    SetPush {
        url: String,
    },
    /// Posts a test notice to the push address. Answered with `PushTested`
    /// carrying the same `request_id`.
    TestPush {
        request_id: String,
    },
    /// Answered with `Pong`. Lets a client notice a dead connection.
    Ping,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum HubToClient {
    Welcome {
        version: String,
        /// The relay the hub and its machines listen in, when there is one:
        /// where a client finds them when it cannot reach them directly.
        #[serde(default)]
        relay: Option<String>,
    },
    /// Sent instead of `Welcome`; the connection closes after it.
    Rejected {
        reason: String,
    },
    /// The answer to `Pair`: the token to say `Hello` with from now on.
    Paired {
        token: String,
    },
    /// Full state, sent once after `Welcome`. Changes follow as they happen.
    Snapshot {
        machines: Vec<Machine>,
        bots: Vec<Bot>,
        sessions: Vec<Session>,
        provider: ProviderView,
        /// The push address; empty when there is none.
        push: String,
    },
    MachineChanged {
        machine: Machine,
    },
    BotChanged {
        bot: Bot,
    },
    BotDeleted {
        id: String,
    },
    SessionChanged {
        session: Session,
    },
    SessionDeleted {
        id: String,
    },
    ProviderChanged {
        provider: ProviderView,
    },
    PushChanged {
        push: String,
    },
    /// A session wants a look: its turn ended or failed, or it waits for an
    /// answer, and no device has read it since. Sent to the devices the user
    /// is at, or to all of them when the user is at none. `pushed` says the
    /// notice also went to the push address.
    Notify {
        session_id: String,
        title: String,
        text: String,
        pushed: bool,
    },
    PushTested {
        request_id: String,
        error: Option<String>,
    },
    /// A code that pairs one more device, once, within `seconds`. `qr` is
    /// the same code as a QR code: one string per row, `1` for a dark
    /// module. `error` says why there is no code.
    PairingCode {
        request_id: String,
        code: String,
        qr: Vec<String>,
        seconds: u32,
        error: Option<String>,
    },
    /// One of `session_id` and `error` is set.
    SessionCreated {
        request_id: String,
        session_id: Option<String>,
        error: Option<String>,
    },
    Models {
        request_id: String,
        models: Vec<String>,
        error: Option<String>,
    },
    Error {
        text: String,
    },
    Pong,
}

// ------------------------------------------------------- hub <-> daemon ----

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum DaemonToHub {
    Hello {
        protocol: u32,
        token: String,
        machine_id: String,
        name: String,
        os: String,
        /// Overrides the address the hub observed, when set.
        host: Option<String>,
        port: u16,
        clis: Vec<Cli>,
        version: String,
        /// This connection comes through the relay.
        #[serde(default)]
        relayed: bool,
    },
    SessionStatus {
        id: String,
        state: SessionState,
        title: Option<String>,
    },
    /// The answer to `MakeWorktree`: the directory the session should work
    /// in, or why there is none.
    WorktreeMade {
        request_id: String,
        cwd: Option<String>,
        error: Option<String>,
    },
    /// The answer to `CopySession`: `error` says why there is no copy.
    SessionCopied {
        request_id: String,
        error: Option<String>,
    },
}

/// A session as the daemon needs it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SessionSpec {
    pub id: String,
    pub bot_id: String,
    pub cwd: String,
    /// See `Session::worktree`. The machine removes the worktree when the
    /// session is deleted and nothing uncommitted is left in it.
    pub worktree: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum HubToDaemon {
    Welcome {
        version: String,
        /// The relay the hub listens in, when there is one. The daemon
        /// listens there too from now on.
        #[serde(default)]
        relay: Option<String>,
    },
    Rejected {
        reason: String,
    },
    /// Everything this machine should know, sent after `Welcome` and again on
    /// every change. It replaces the previous one.
    Config {
        bots: Vec<Bot>,
        sessions: Vec<SessionSpec>,
        provider: Option<Provider>,
    },
    /// Check out `branch` in a new worktree of the repository `cwd` is in.
    /// Answered with `WorktreeMade` carrying the same `request_id`.
    MakeWorktree {
        request_id: String,
        cwd: String,
        branch: String,
    },
    /// Store a copy of session `source` as it stands under the id `target`,
    /// which the hub lists once the copy exists. Answered with
    /// `SessionCopied` carrying the same `request_id`.
    CopySession {
        request_id: String,
        source: String,
        target: String,
    },
}

// ---------------------------------------------------- daemon <-> client ----

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum ToolKind {
    Execute,
    Edit,
    Read,
    Search,
    Fetch,
    Other,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum ToolStatus {
    Running,
    Done,
    Failed,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum StepStatus {
    Pending,
    Active,
    Done,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct PlanStep {
    pub text: String,
    pub status: StepStatus,
}

/// One changed file as a unified diff.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct FileDiff {
    pub path: String,
    pub patch: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum OptionStyle {
    Allow,
    AllowAlways,
    Deny,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct PermissionOption {
    pub id: String,
    pub label: String,
    pub style: OptionStyle,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum NoticeLevel {
    Info,
    Warn,
    Error,
}

/// One answer the agent offers to a question.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct Choice {
    pub label: String,
    pub description: String,
}

/// Something the agent asks the user in the middle of a turn.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct Question {
    /// A word or two naming what the question is about.
    pub header: String,
    pub text: String,
    /// May be empty: then the answer is free text.
    pub options: Vec<Choice>,
    /// Whether several options may be picked.
    pub multi: bool,
}

/// What a session is made of. A session is an ordered list of items; an item
/// changes in place while the agent streams into it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum ItemBody {
    User {
        text: String,
    },
    /// Agent prose, as Markdown.
    Agent {
        text: String,
        done: bool,
    },
    Thought {
        text: String,
        done: bool,
    },
    Tool {
        tool: ToolKind,
        /// One line: the command, the file, the query.
        title: String,
        /// The full input, formatted for reading.
        detail: String,
        output: String,
        status: ToolStatus,
        diffs: Vec<FileDiff>,
    },
    Plan {
        steps: Vec<PlanStep>,
    },
    Permission {
        title: String,
        detail: String,
        options: Vec<PermissionOption>,
        /// The option the user picked; `None` while the request is open.
        chosen: Option<String>,
    },
    Question {
        questions: Vec<Question>,
        /// One answer per question, in order; `None` while the agent waits.
        /// Empty when the questions were dismissed.
        answers: Option<Vec<String>>,
    },
    Notice {
        level: NoticeLevel,
        text: String,
    },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct Item {
    pub id: String,
    /// Position in the session. Never changes.
    #[ts(type = "number")]
    pub ord: u64,
    /// Version: the session-wide counter at the item's last change. A client
    /// that has seen `seq` N needs exactly the items with `seq > N`.
    #[ts(type = "number")]
    pub seq: u64,
    pub body: ItemBody,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct Usage {
    #[ts(type = "number")]
    pub input: u64,
    #[ts(type = "number")]
    pub output: u64,
}

/// A prompt sent while a turn was running. It starts the next turn.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct Queued {
    pub id: String,
    pub text: String,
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
    /// Branch, changed files and recent commits of the working directory.
    GitStatus,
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
    /// Turns a plugin or skill on or off, where the CLI can. Answered with
    /// the new `Extensions`.
    SetExtension {
        id: String,
        enabled: bool,
    },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct DirEntry {
    pub name: String,
    pub dir: bool,
    #[ts(type = "number")]
    pub size: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct GitFile {
    pub path: String,
    /// The two status letters of `git status --porcelain`.
    pub status: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct GitCommit {
    pub hash: String,
    pub subject: String,
    /// Seconds since the Unix epoch.
    #[ts(type = "number")]
    pub at: u64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum ExtensionKind {
    Skill,
    Plugin,
}

/// A skill or plugin of an agent CLI.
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
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum Reply {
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
    Git {
        branch: String,
        files: Vec<GitFile>,
        commits: Vec<GitCommit>,
    },
    Diff {
        diffs: Vec<FileDiff>,
    },
    Extensions {
        extensions: Vec<Extension>,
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
        #[ts(type = "number")]
        after: u64,
    },
    Close {
        session_id: String,
    },
    /// Starts a turn, or joins the queue when one is running.
    Prompt {
        session_id: String,
        text: String,
    },
    Interrupt {
        session_id: String,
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
    /// Sends a queued prompt at once: the running turn is interrupted and
    /// the prompt starts the next one.
    SendNow {
        session_id: String,
        id: String,
    },
    /// What is typed in the session's message box and not sent yet. The
    /// daemon keeps it and passes it on, so another device can go on with
    /// it. `origin` names the device that typed it.
    Draft {
        session_id: String,
        text: String,
        origin: String,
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
    /// The items the client is missing, in `ord` order. Live updates follow.
    Opened {
        session_id: String,
        items: Vec<Item>,
        state: SessionState,
        usage: Usage,
        queue: Vec<Queued>,
        draft: String,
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
    },
    Error {
        session_id: Option<String>,
        text: String,
    },
    Pong,
}

impl ItemBody {
    /// Appends streamed text to the field `Append` targets. Returns false when
    /// the item has no such field.
    pub fn append(&mut self, more: &str) -> bool {
        match self {
            ItemBody::Agent { text, .. } | ItemBody::Thought { text, .. } => text.push_str(more),
            ItemBody::Tool { output, .. } => output.push_str(more),
            _ => return false,
        }
        true
    }
}

/// Seconds since the Unix epoch.
pub fn now() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

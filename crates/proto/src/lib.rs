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
pub const PROTOCOL_VERSION: u32 = 1;

pub const DEFAULT_HUB_PORT: u16 = 7717;
pub const DEFAULT_DAEMON_PORT: u16 = 7718;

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
    /// Waiting for the user to answer a permission request.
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
}

/// A bot: one CLI on one machine with a default directory and launch options.
#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct Bot {
    pub id: String,
    pub name: String,
    pub machine_id: String,
    pub cli: Cli,
    pub cwd: String,
    pub model: Option<String>,
    pub permission: PermissionMode,
    /// Extra environment variables for the CLI process. They win over the
    /// variables derived from the global provider.
    pub env: BTreeMap<String, String>,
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
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct Session {
    pub id: String,
    pub bot_id: String,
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
    SaveBot {
        bot: BotInput,
    },
    DeleteBot {
        id: String,
    },
    /// Answered with `SessionCreated` carrying the same `request_id`.
    CreateSession {
        request_id: String,
        bot_id: String,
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
    /// Answered with `Pong`. Lets a client notice a dead connection.
    Ping,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum HubToClient {
    Welcome {
        version: String,
    },
    /// Sent instead of `Welcome`; the connection closes after it.
    Rejected {
        reason: String,
    },
    /// Full state, sent once after `Welcome`. Changes follow as they happen.
    Snapshot {
        machines: Vec<Machine>,
        bots: Vec<Bot>,
        sessions: Vec<Session>,
        provider: ProviderView,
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
    SessionCreated {
        request_id: String,
        session_id: String,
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
    },
    SessionStatus {
        id: String,
        state: SessionState,
        title: Option<String>,
    },
}

/// A session as the daemon needs it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SessionSpec {
    pub id: String,
    pub bot_id: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum HubToDaemon {
    Welcome {
        version: String,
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

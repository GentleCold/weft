//! The hub's two conversations: with a client, and with a daemon.

use serde::{Deserialize, Serialize};
use ts_rs::TS;

/// Portable metadata only. Route, identity, permissions and private CLI
/// configuration are established independently on the receiving machine.
#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct SpaceIndex {
    pub machine_id: String,
    pub projects: Vec<Project>,
    pub bots: Vec<Bot>,
    pub sessions: Vec<Session>,
    pub order: Vec<String>,
    #[ts(type = "Record<string, number>")]
    pub trash: std::collections::BTreeMap<String, u64>,
}

use crate::{
    Bot, BotInput, Cli, Effort, Machine, Project, ProjectInput, Provider, ProviderView, Session,
    SessionState,
};

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum ClientToHub {
    ImportProject {
        request_id: String,
        space: Box<SpaceIndex>,
    },
    RestoreSpace {
        request_id: String,
        space: Box<SpaceIndex>,
        /// A revoked machine whose complete index the user chose to move.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        replaces: Option<String>,
    },
    BackupHub {
        request_id: String,
    },
    UpdateHub {
        request_id: String,
        version: String,
    },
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
    /// Asks for a pairing code that lets one more device join. Answered
    /// with `PairingCode` carrying the same `request_id`.
    NewPairing {
        request_id: String,
    },
    SaveProject {
        #[serde(default)]
        #[ts(optional)]
        request_id: Option<String>,
        project: ProjectInput,
    },
    OrderProjects {
        machine_id: String,
        ids: Vec<String>,
    },
    Recycle {
        id: String,
    },
    Restore {
        id: String,
    },
    /// All listed trash timestamps and the exact set of affected sessions
    /// must still match when the confirmation reaches the hub.
    EmptyTrash {
        request_id: String,
        #[ts(type = "Record<string, number>")]
        entries: std::collections::BTreeMap<String, u64>,
        sessions: Vec<String>,
    },
    Purge {
        id: String,
        #[ts(type = "number")]
        deleted_at: u64,
    },
    SaveBot {
        bot: BotInput,
    },
    /// Answered with `SessionCreated` carrying the same `request_id`. The
    /// session works in its project's directory. `worktree` names a branch:
    /// the machine checks it out in a new git worktree of the repository
    /// that directory is in, creating the branch if needed, and the session
    /// works there.
    CreateSession {
        project_id: String,
        request_id: String,
        bot_id: String,
        worktree: Option<String>,
    },
    /// Makes a new session of the same bot, in the same directory, that
    /// begins with a copy of session `id` as it stands. The two go their
    /// own ways from there. Answered with `SessionCreated` carrying the
    /// same `request_id`.
    ForkSession {
        /// Index and sequence of a completed response. Fork at the end of its turn.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        through: Option<(u32, u32)>,
        request_id: String,
        id: String,
    },
    /// Makes a new session of bot `bot_id` that goes on with `cli_session`,
    /// a conversation the bot's CLI keeps on the machine by itself (see
    /// `MachineQuery::CliSessions`), under `title`. Answered with
    /// `SessionCreated` carrying the same `request_id`.
    ImportSession {
        request_id: String,
        bot_id: String,
        project_id: String,
        cli_session: String,
        title: String,
    },
    RenameSession {
        id: String,
        title: String,
    },
    /// Pins or archives a session, or takes that back. `None` leaves the
    /// mark as it is.
    SetSession {
        id: String,
        pinned: Option<bool>,
        archived: Option<bool>,
    },
    RenameMachine {
        id: String,
        name: String,
    },
    ConfirmAccess {
        id: String,
    },
    TuneSession {
        id: String,
        model: Option<String>,
        effort: Option<Effort>,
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
    /// Has the model requests of machine `id`'s agents leave through the
    /// machine `via`, which reaches the provider where `id` cannot; `None`
    /// has them leave from `id` itself again. A machine that others leave
    /// through leaves from itself.
    RouteMachine {
        id: String,
        via: Option<String>,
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

/// A release of Weft: `page` is its page on the web and `apk` the Android
/// app's file there.
#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct Release {
    pub version: String,
    pub page: String,
    pub apk: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum HubToClient {
    DeviceApprovals {
        trusted: bool,
        generation: u32,
        revision: u32,
        #[ts(type = "number | null")]
        transfer_until: Option<u64>,
        pending: Vec<crate::DeviceApproval>,
    },
    SpaceRestored {
        request_id: String,
        error: Option<String>,
    },
    TrashEmptied {
        request_id: String,
        error: Option<String>,
    },
    ProjectSaved {
        request_id: String,
        error: Option<String>,
    },
    HubBackup {
        request_id: String,
        path: Option<String>,
        error: Option<String>,
    },
    HubUpdating {
        request_id: String,
        error: Option<String>,
    },
    Welcome {
        version: String,
    },
    /// Sent instead of `Welcome` or `Paired`; the connection closes after
    /// it. `release` is the newest release the hub knows of, or the one it
    /// runs: an app the hub is too new for learns of it nowhere else. A hub
    /// from before 0.1.5 sends none.
    Rejected {
        reason: String,
        release: Option<Release>,
    },
    /// The answer to `Pair`: the token to say `Hello` with from now on.
    Paired {
        token: String,
    },
    /// Full state, sent once after `Welcome`. Changes follow as they happen.
    Snapshot {
        machines: Vec<Machine>,
        projects: Vec<Project>,
        bots: Vec<Bot>,
        sessions: Vec<Session>,
        provider: ProviderView,
        /// The push address; empty when there is none.
        push: String,
    },
    MachineChanged {
        machine: Machine,
    },
    ProjectChanged {
        project: Project,
    },
    ProjectDeleted {
        id: String,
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
    /// The newest release of Weft, sent after the snapshot once the hub
    /// knows it, and again when a newer one is out. A client holds its
    /// `version` against its own, the hub's and the machines'.
    Release(Release),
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

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum DaemonToHub {
    Hello {
        protocol: u32,
        token: String,
        machine_id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        room: Option<String>,
        #[serde(default)]
        dedicated: bool,
        name: String,
        os: String,
        clis: Vec<Cli>,
        version: String,
        #[serde(default)]
        model_lookup: bool,
        #[serde(default)]
        persistent: bool,
        #[serde(default)]
        ensure_directory: bool,
        #[serde(default)]
        project_history: bool,
        #[serde(default)]
        fork_at: bool,
    },
    /// Published only after the relay accepts the listening socket.
    RelayReady { listening: bool },
    Models {
        request_id: String,
        models: Option<Vec<String>>,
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
    /// The answer to `CopySession` and to `ImportSession`: `error` says why
    /// there is no copy.
    SessionCopied {
        request_id: String,
        error: Option<String>,
    },
}

/// A session as the daemon needs it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct SessionSpec {
    #[serde(default)]
    pub needs_access: bool,
    #[serde(default)]
    pub recycled: bool,
    pub id: String,
    pub bot_id: String,
    pub cwd: String,
    /// See `Session::model` and `Session::effort`.
    pub model: Option<String>,
    pub effort: Option<Effort>,
    /// See `Session::worktree`. The machine removes the worktree when the
    /// session is deleted and nothing uncommitted is left in it.
    pub worktree: Option<String>,
}

/// The machine another one's model requests leave through.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct Exit {
    pub machine_id: String,
    /// What the machine is called, for a message about it.
    pub name: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum HubToDaemon {
    Access {
        isolated: bool,
        clients: Vec<String>,
        callers: Vec<String>,
        exit: Option<crate::Endpoint>,
    },
    ListModels {
        request_id: String,
    },
    Welcome {
        version: String,
    },
    Rejected {
        reason: String,
    },
    /// Everything this machine should know, sent after `Welcome` and again on
    /// every change. It replaces the previous one.
    Config {
        #[ts(type = "number")]
        generation: u64,
        purged: Vec<String>,
        bots: Vec<Bot>,
        sessions: Vec<SessionSpec>,
        provider: Option<Provider>,
        /// The machine this one's model requests leave through; see
        /// `Machine::via`.
        via: Option<Exit>,
    },
    /// Check out `branch` in a new worktree of the repository `cwd` is in.
    /// Answered with `WorktreeMade` carrying the same `request_id`.
    MakeWorktree {
        request_id: String,
        cwd: String,
        branch: String,
        automatic: bool,
    },
    /// Store a copy of session `source` as it stands under the id `target`,
    /// which the hub lists once the copy exists. Answered with
    /// `SessionCopied` carrying the same `request_id`.
    CopySession {
        /// Index and sequence of a completed response. Fork at the end of its turn.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        through: Option<(u32, u32)>,
        request_id: String,
        source: String,
        target: String,
    },
    /// Store what the CLI of bot `bot_id` keeps of its own conversation
    /// `cli_session`, begun in `cwd`, as the session `target`, which the
    /// hub lists once it is stored. Answered with `SessionCopied` carrying
    /// the same `request_id`.
    ImportSession {
        request_id: String,
        bot_id: String,
        cwd: String,
        cli_session: String,
        target: String,
        title: String,
    },
}

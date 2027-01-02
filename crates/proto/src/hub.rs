//! The hub's two conversations: with a client, and with a daemon.

use serde::{Deserialize, Serialize};
use ts_rs::TS;

/// Portable metadata only. Route, identity, permissions and private CLI
/// configuration are established independently on the receiving machine.
#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct SpaceIndex {
    pub machine_id: String,
    /// Install a single thread into the named existing project.
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub thread_only: Option<bool>,
    pub projects: Vec<Project>,
    pub presets: Vec<Preset>,
    pub sessions: Vec<Session>,
    pub order: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub pin_order: Option<Vec<String>>,
}

use crate::{Cli, Effort, Machine, Preset, Project, ProjectInput, Session, SessionState};

/// The thread the user saw. Restoring it invalidates earlier requests
/// even when it still has the same project, preset and native run.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct ThreadRevision {
    pub id: String,
    pub run_id: String,
    #[ts(type = "number")]
    pub archive_seen: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct ExistingWorktree {
    pub branch: String,
    pub stamp: String,
}

/// Reusing a discovered branch must fail closed on a Hub that only
/// recognizes the thread revision form.
#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(untagged)]
pub enum WorktreeSource {
    Thread(ThreadRevision),
    Existing(ExistingWorktree),
}

/// One successful main turn can ask to move its own thread locally.
#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct LocationRequest {
    pub run_id: String,
    #[ts(type = "number")]
    pub archive_seen: u64,
    pub project_id: String,
    pub worktree: Option<String>,
    pub stamp: Option<String>,
    pub ticket: String,
}

/// The Hub checks the endpoints. Only the two daemons see the random
/// prompt id and the exact selection that produced this scope digest.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct ThreadLink {
    pub from: String,
    pub to: String,
    pub source: ThreadRevision,
    pub target: ThreadRevision,
    pub scope: String,
    /// Only a paired client's whole-thread selection may be activated.
    #[serde(default)]
    pub collaborate: bool,
}

/// The source writer can narrow or activate an existing client selection.
/// It has no authority to create a link, change its scope or reopen it.
#[derive(Debug, Clone, Copy, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum LinkAction {
    Retain,
    Activate,
    Retire,
}

/// Only paired clients participate. The Hub checks the audience and
/// signature without opening the description or any attachment parts.
#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct SharedMessage {
    pub id: String,
    pub sender: String,
    pub ephemeral: String,
    pub keys: Vec<(String, String)>,
    pub body: String,
    pub parts: u32,
    pub signature: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct SharingClient {
    pub name: String,
    pub public_key: String,
    pub signing_key: String,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum GameSlot {
    Boxes,
    Rush,
    Soccer,
    Sprouts,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct GameSave {
    pub slot: GameSlot,
    pub sender: String,
    pub id: String,
    pub previous: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub accepted: Option<String>,
    #[ts(type = "number")]
    pub at: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct GameTable {
    pub revision: String,
    pub host: String,
    pub guest: Option<String>,
    pub cols: u8,
    pub rows: u8,
    pub first: u8,
    pub moves: Vec<u16>,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct PaperTable {
    pub revision: String,
    pub host: String,
    pub guest: Option<String>,
    pub slot: GameSlot,
    pub seeds: u8,
    pub moves: Vec<Vec<u16>>,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum GameAction {
    List,
    OpenPaper {
        slot: GameSlot,
        seeds: u8,
    },
    Draw {
        revision: String,
        path: Vec<u16>,
    },
    Get {
        slot: GameSlot,
        sender: String,
        id: String,
    },
    Save {
        slot: GameSlot,
        previous: Option<String>,
        message: SharedMessage,
    },
    Create {
        cols: u8,
        rows: u8,
        first: u8,
    },
    Join {
        revision: String,
    },
    Move {
        revision: String,
        edge: u16,
    },
    Leave {
        revision: String,
    },
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum ClientToHub {
    WatchGames {
        active: bool,
    },
    Game {
        request_id: String,
        action: GameAction,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        paper: Option<bool>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        pass_play: Option<bool>,
    },
    ListShared {
        request_id: String,
    },
    PostShared {
        request_id: String,
        message: SharedMessage,
    },
    UploadShared {
        request_id: String,
        id: String,
        part: u32,
        data: String,
    },
    ReadShared {
        request_id: String,
        id: String,
        part: u32,
    },
    DeleteShared {
        request_id: String,
        id: String,
    },
    StopRemote {
        request_id: String,
        job: String,
        challenge: String,
    },
    LinkThreads {
        request_id: String,
        links: Vec<ThreadLink>,
    },
    ImportProject {
        request_id: String,
        source: String,
        space: Box<SpaceIndex>,
        /// Preflight without a receipt. The destination signs the installed index.
        receipt: Option<String>,
    },
    RestoreSpace {
        request_id: String,
        /// Reuse the existing installation only if its run bindings still match.
        index_only: bool,
        space: Box<SpaceIndex>,
        /// Null runs preflight. Only a signed installation can be registered.
        receipt: Option<String>,
        /// A revoked machine whose complete index the user chose to move.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        replaces: Option<String>,
    },
    Hello {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        version: Option<String>,
        protocol: u32,
        token: String,
    },
    /// Asks for a pairing code that lets one more device join. Answered
    /// with `PairingCode` carrying the same `request_id`.
    NewPairing {
        request_id: String,
    },
    SaveProject {
        request_id: String,
        project: ProjectInput,
    },
    OrderMachines {
        ids: Vec<String>,
    },
    OrderProjects {
        machine_id: String,
        ids: Vec<String>,
    },
    OrderPins {
        machine_id: String,
        ids: Vec<String>,
    },
    OrderAllPins {
        ids: Vec<String>,
    },
    /// Removing an unused directory or preset never deletes a thread.
    RemoveConfig {
        id: String,
        request_id: String,
    },
    DeleteArchived {
        id: String,
        stamp: String,
        request_id: String,
    },
    /// Answered with `SessionCreated` carrying the same `request_id`. The
    /// session works in its project's directory. `worktree` names a branch:
    /// the machine checks it out in a new git worktree of the repository
    /// that directory is in, creating the branch if needed, and the session
    /// works there.
    CreateSession {
        project_id: String,
        request_id: String,
        preset_id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        provider_id: Option<String>,
        model: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        effort: Option<Effort>,
        worktree: Option<String>,
        reuse: Option<WorktreeSource>,
    },
    /// Move a thread at a turn boundary. Reuse names a thread on the
    /// destination project whose checkout should be shared.
    ContinueSession {
        request_id: String,
        #[serde(flatten)]
        thread: ThreadRevision,
        project_id: String,
        preset_id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        provider_id: Option<String>,
        model: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        effort: Option<Effort>,
        worktree: Option<String>,
        reuse: Option<WorktreeSource>,
    },
    /// Makes a new session of the same preset, in the same directory, that
    /// begins with a copy of session `id` as it stands. The two go their
    /// own ways from there. Answered with `SessionCreated` carrying the
    /// same `request_id`.
    ForkSession {
        /// Index and sequence of a completed response. Fork at the end of its turn.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[ts(optional, type = "[number, number]")]
        through: Option<(u32, u64)>,
        request_id: String,
        #[serde(flatten)]
        thread: ThreadRevision,
    },
    /// Makes a new session of preset `preset_id` that goes on with `cli_session`,
    /// a conversation the preset's CLI keeps on the machine by itself (see
    /// `MachineQuery::CliSessions`). Answered with
    /// `SessionCreated` carrying the same `request_id`.
    ImportSession {
        request_id: String,
        preset_id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        provider_id: Option<String>,
        model: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        effort: Option<Effort>,
        project_id: String,
        cli_session: String,
    },
    RenameSession {
        #[serde(flatten)]
        thread: ThreadRevision,
        title: String,
    },
    PinSession {
        #[serde(flatten)]
        thread: ThreadRevision,
        pinned: bool,
    },
    /// Restore only the revision the client saw in the archive.
    ArchiveSession {
        request_id: String,
        #[serde(flatten)]
        thread: ThreadRevision,
        restore: Option<String>,
    },
    RenameMachine {
        id: String,
        name: String,
    },
    ConfirmAccess {
        #[serde(flatten)]
        thread: ThreadRevision,
    },
    TuneSession {
        #[serde(flatten)]
        thread: ThreadRevision,
        effort: Option<Effort>,
    },
    SetContextLimit {
        request_id: String,
        #[serde(flatten)]
        thread: ThreadRevision,
        previous: Option<u32>,
        limit: Option<u32>,
    },
    MarkRead {
        #[serde(flatten)]
        thread: ThreadRevision,
        notice: Option<String>,
    },
    /// Add a silent reminder when absent or clear the exact mark seen by the client.
    ToggleUnreadMark {
        #[serde(flatten)]
        thread: ThreadRevision,
        previous: Option<String>,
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
    GameChanged,
    GameState {
        request_id: String,
        clients: Vec<SharingClient>,
        saves: Vec<GameSave>,
        /// Slots awaiting re-encryption for a newly paired client.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        waiting: Option<Vec<GameSlot>>,
        table: Option<GameTable>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        paper: Option<Vec<PaperTable>>,
        message: Option<SharedMessage>,
        error: Option<String>,
    },
    SharedChanged,
    SharedInbox {
        request_id: String,
        clients: Vec<SharingClient>,
        messages: Vec<SharedMessage>,
    },
    SharedPart {
        request_id: String,
        data: Option<String>,
    },
    /// More recent windows on the same device have all the live slots.
    Suspended,
    /// Device id to client release, for the lifetime of the connection.
    ConnectedClients {
        #[ts(type = "Record<string, string>")]
        versions: std::collections::BTreeMap<String, String>,
    },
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
    ConfigSaved {
        request_id: String,
        error: Option<String>,
    },
    Welcome {
        version: String,
        /// Stable across DNS changes, distinct after provisioning another Hub.
        hub_id: String,
        device_id: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        sharing: Option<bool>,
    },
    /// A refused client can still be directed to the current release.
    Rejected {
        reason: String,
        release: Option<Release>,
    },
    /// Full state, sent once after `Welcome`. Changes follow as they happen.
    Snapshot {
        #[serde(skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        features: Option<Vec<String>>,
        machines: Vec<Machine>,
        projects: Vec<Project>,
        presets: Vec<Preset>,
        sessions: Vec<Session>,
    },
    MachineChanged {
        machine: Machine,
    },
    MachinesOrdered {
        ids: Vec<String>,
    },
    ProjectChanged {
        project: Project,
    },
    ProjectDeleted {
        id: String,
    },
    PresetChanged {
        preset: Preset,
    },
    PresetDeleted {
        id: String,
    },
    SessionChanged {
        session: Session,
    },
    SessionDeleted {
        id: String,
    },
    /// The newest release of Weft, sent after the snapshot once the hub
    /// knows it, and again when a newer one is out. A client holds its
    /// `version` against its own, the hub's and the machines'.
    Release(Release),
    /// State only. The selected client decides whether to include a local preview.
    Notify {
        session_id: String,
        title: String,
        state: SessionState,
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
    Error {
        text: String,
    },
    Pong,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum DaemonToHub {
    /// An active main turn requests a change to one outgoing linked thread.
    DeleteThread {
        request_id: String,
        source: ThreadRevision,
        target: ThreadRevision,
        scope: String,
        purge: bool,
    },
    /// Register a local directory for a live turn. The authenticated
    /// connection supplies the machine. A committed Config confirms it.
    RegisterProject {
        source: ThreadRevision,
        cwd: String,
        name: String,
    },
    /// Only opaque machine-local IDs. Names, addresses and keys stay on the daemon.
    ProviderIndex {
        request_id: String,
        ids: Vec<String>,
        removing: Option<String>,
    },
    ClaimRemote {
        job: String,
        challenge: String,
    },
    RemoteDirectory {
        job: String,
        challenge: String,
        directory: Option<String>,
    },
    PrepareRemote {
        request: crate::RemoteRequest,
    },
    FinishRemote {
        job: String,
    },
    EndRemoteTurn {
        turn: String,
    },
    UpdateLinks {
        action: LinkAction,
        scopes: Vec<String>,
    },
    RegisterThread {
        registration: crate::Registration,
    },
    Hello {
        protocol: u32,
        token: String,
        machine_id: String,
        room: String,
        name: String,
        os: String,
        clis: Vec<Cli>,
        workspace: String,
        version: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        worktree_discovery: Option<bool>,
    },
    /// Published only after the relay accepts the listening socket.
    RelayReady {
        listening: bool,
    },
    SessionStatus {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        location: Option<LocationRequest>,
        #[serde(skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        events: Option<crate::EventMarks>,
        id: String,
        state: SessionState,
        background: bool,
        /// Current request version, independent of whether execution pauses.
        #[ts(type = "number | null")]
        question_seq: Option<u64>,
        /// Absent when reconnecting without an open session on this daemon.
        #[ts(type = "number | null")]
        through: Option<u64>,
    },
    /// Confirm that the turn still authorizes a parked archive.
    DeletionReady {
        challenge: String,
        live: bool,
    },
    /// This socket's session writer is parked until ArchiveSettled.
    ArchiveReady {
        request_id: String,
        idle: bool,
    },
    RunPrepared {
        request_id: String,
        cwd: Option<String>,
        /// A plain installation needs a live binding at publication.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        restored: Option<bool>,
    },
    /// The machine is updating and did not start this operation.
    Updating {
        request_id: String,
    },
    /// The checkout path on success. Diagnostics stay on the machine.
    WorktreeMade {
        request_id: String,
        cwd: Option<String>,
        /// A plain installation needs a live binding at publication.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        restored: Option<bool>,
    },
    /// The result of a copy or import.
    SessionCopied {
        request_id: String,
        target: String,
        ok: bool,
    },
}

/// A session as the daemon needs it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct SessionSpec {
    /// Only a user-supplied name, to resolve live local references.
    #[serde(default)]
    pub title: String,
    #[serde(default)]
    pub needs_access: bool,
    pub archived: bool,
    #[serde(default)]
    #[ts(type = "number")]
    pub archive_revision: u64,
    pub id: String,
    pub preset_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub provider_id: Option<String>,
    pub run_id: String,
    pub project_id: String,
    pub root: String,
    pub model: Option<String>,
    pub cwd: String,
    pub effort: Option<Effort>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub context_limit: Option<u32>,
    /// See `Session::worktree`. The machine removes the worktree when the
    /// session is deleted and nothing uncommitted is left in it.
    pub worktree: Option<String>,
}

/// The machine another one's model requests leave through.
#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct Exit {
    pub machine_id: String,
    pub endpoint: crate::Endpoint,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum HubToDaemon {
    ProvidersChecked {
        request_id: String,
        ok: bool,
    },
    RemoteClaimed {
        job: String,
        challenge: String,
    },
    InspectRemote {
        job: String,
        challenge: String,
        project: crate::ProjectLocation,
    },
    RemotePeers {
        machine: String,
        machines: Vec<crate::PeerMachine>,
    },
    RemoteRoute {
        ticket: Box<crate::RemoteTicket>,
        scope: Option<crate::RemoteScope>,
        peer: crate::Endpoint,
    },
    RemoteClosed {
        job: String,
        reason: String,
    },
    LinksRetired {
        scopes: Vec<String>,
    },
    ThreadEvents {
        marks: std::collections::BTreeMap<String, crate::EventMarks>,
    },
    ThreadRoutes {
        /// A presence change replaces all routes. Other frames update
        /// only the listed links and revoke the named scopes.
        full: bool,
        revoked: Vec<String>,
        links: Vec<ThreadLink>,
        endpoints: std::collections::BTreeMap<String, crate::Endpoint>,
        active: Vec<String>,
        /// Outgoing, committed archive grants. These confer no read route.
        #[serde(default)]
        purge: Vec<ThreadLink>,
    },
    Access {
        isolated: bool,
        /// Online, non-isolated counterparts for client-mediated project copies.
        peers: Vec<String>,
        clients: Vec<String>,
        callers: Vec<String>,
        exit: Option<Exit>,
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
        /// Run changes durably reserved on the Hub, including across reconnects.
        preparing: Vec<String>,
        purged: Vec<String>,
        presets: Vec<Preset>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        thread_defaults: Option<Vec<crate::ThreadSelection>>,
        /// Older Workers omit this and cannot accept RegisterProject.
        #[serde(default)]
        project_registration: bool,
        #[serde(default)]
        thread_deletion: bool,
        #[serde(default)]
        thread_switch: bool,
        /// Branches reserved by pending checkout reuse, including after reconnect.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        reserved_worktrees: Option<Vec<(String, String)>>,
        /// Include roots with independent CLI history and no Weft session.
        projects: Vec<crate::ProjectLocation>,
        sessions: Vec<SessionSpec>,
        /// Launch with the local forwarding address. Only Access chooses its destination.
        via: bool,
    },
    ConfirmDeletion {
        request_id: String,
        challenge: String,
    },
    ThreadDeletion {
        request_id: String,
        error: Option<String>,
    },
    /// Check idle state on the session writer, not just the last Hub report.
    PrepareArchive {
        request_id: String,
        id: String,
    },
    /// Release only after any committed configuration has been sent.
    ArchiveSettled {
        request_id: String,
    },
    /// This exact receipt is no longer publishable. Never delete a listed thread.
    DiscardCopy {
        request_id: String,
        target: String,
    },
    /// Freeze the previous execution context while preparing the next.
    PrepareRun {
        request_id: String,
        id: String,
        run_id: String,
        next: Box<SessionSpec>,
        checkout: bool,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        existing: Option<WorktreeSource>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        ticket: Option<String>,
    },
    /// Check out `branch` in a new worktree of the repository `cwd` is in.
    /// Answered with `WorktreeMade` carrying the same `request_id`.
    MakeWorktree {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        project_id: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        existing: Option<WorktreeSource>,
        request_id: String,
        cwd: String,
        branch: String,
    },
    /// Store a copy of session `source` as it stands under the id `target`,
    /// which the hub lists once the copy exists. Answered with
    /// `SessionCopied` carrying the same `request_id`.
    CopySession {
        /// Index and sequence of a completed response. Fork at the end of its turn.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[ts(optional, type = "[number, number]")]
        through: Option<(u32, u64)>,
        request_id: String,
        source: String,
        target: String,
    },
    /// Store what the CLI of preset `preset_id` keeps of its own conversation
    /// `cli_session`, begun in `cwd`, as the session `target`, which the
    /// hub lists once it is stored. Answered with `SessionCopied` carrying
    /// the same `request_id`.
    ImportSession {
        request_id: String,
        preset_id: String,
        cwd: String,
        cli_session: String,
        target: String,
        title: String,
    },
}

//! The conversation between a client and the daemon that owns a session:
//! commands that change the session, queries about its machine, the
//! terminals in its directory, and what the daemon sends back.

use serde::{Deserialize, Serialize};
use ts_rs::TS;

use crate::{Attachment, Cli, Effort, Item, SessionState, Usage};

/// The Hub's archive revision visible when a session change was sent.
pub type ArchiveRevision = u64;

/// Only the client and the two daemons see the cross-machine mapping.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct HistoryLink {
    pub source: String,
    pub target: String,
    /// Bind to an existing root. No project files or Git state may follow.
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub thread_only: Option<bool>,
    pub project_id: String,
    pub run_id: String,
    pub worktree: Option<String>,
    pub preset_id: String,
    pub cli: Cli,
}

/// Capture the sender's intent before compression, upload and reconnects.
#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(tag = "mode", content = "turn", rename_all = "snake_case")]
pub enum PromptIntent {
    /// Last turn seen while idle. State-changing CLI controls must not
    /// replay against a goal started later on another device.
    After(String),
    Queue(String),
    Steer(String),
    Interrupt(String),
}

/// An explicit choice. A prompt received when idle starts immediately.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum SendMode {
    #[default]
    Queue,
    Steer,
    Interrupt,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum SendStatus {
    Sending,
    Queued,
    Steering,
    Steered,
    Started,
    Interrupted,
    Withdrawn,
    Unconfirmed,
    Review,
    Failed,
}

/// The source thread is absent for a message from the user's own composer.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct MessageRoute {
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional, type = "number")]
    pub wake_at: Option<u64>,
    pub source: Option<String>,
    pub mode: SendMode,
}

/// Small mutable part of a queue entry. Changes of delivery state must
/// not send a multi-megabyte prompt or its attachment list again.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct QueueSlot {
    pub id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub mode: Option<SendMode>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub delivery: Option<SendStatus>,
}

/// A prompt sent while a turn was running. Until acknowledged it belongs
/// to the queue, including during a native steer request.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct Queued {
    pub id: String,
    /// A machine-issued revision for the immutable text, attachments and
    /// authorization. Delivery state and order have their own small delta.
    #[serde(default)]
    pub revision: String,
    /// Stale approval metadata can only trigger review, never delivery.
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub notify: Option<std::collections::BTreeMap<String, String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub route: Option<MessageRoute>,
    /// A torn-down native request cannot be replayed automatically.
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub delivery: Option<SendStatus>,
    /// The sender's selection, preserved while this prompt waits.
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub effort: Option<Effort>,
    pub text: String,
    #[serde(default)]
    pub attachments: Vec<Attachment>,
    /// Only public, top-level follow-ups may wait for a later turn. Removing
    /// this entry leaves the original question unanswered on every device.
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub reply: Option<QueuedReply>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct QueuedReply {
    pub question: String,
    pub answers: Vec<String>,
}

/// Stored exchange retained by encrypted backups and project copies.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SideNote {
    pub series: String,
    pub number: u32,
    pub at: u64,
    pub cwd: String,
    pub source: Option<String>,
    pub question: String,
    /// Markdown. `None` while the CLI is answering, or when it failed.
    pub answer: Option<String>,
    /// Why there is no answer; empty unless the CLI failed.
    pub problem: String,
}

/// Older pages never become part of a live subscription. Before is
/// exclusive, From is inclusive and Around takes a stable message ID.
#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum HistoryCursor {
    Before(#[ts(type = "number")] u64),
    From(#[ts(type = "number")] u64),
    Around(String),
}

/// Sparse lookups for thread features which span the retained window.
#[derive(Debug, Clone, Copy, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum HistorySection {
    Remote,
    Files,
    Edits,
    Comments,
    Prompts,
}

/// Immutable snapshots live with the daemon. Only previews cross the
/// connection until one is moved back into the shared draft.
#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct StashPreview {
    pub key: String,
    #[ts(type = "number")]
    pub at: u64,
    pub text: String,
    pub files: u32,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum StashEdit {
    Save {
        text: String,
        attachments: Vec<Attachment>,
    },
    Take {
        base: String,
    },
    Delete,
}

/// Something a client asks of the machine a session runs on without taking
/// part in the session. Relative paths are taken from the session's working
/// directory.
#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum Query {
    Stashes,
    Stash {
        run_id: String,
        key: String,
        edit: StashEdit,
    },
    Wakes,
    /// Ordinals only. Loading the thread rail never fetches message bodies.
    PromptPositions {
        #[ts(type = "number")]
        before: u64,
    },
    History {
        cursor: HistoryCursor,
    },
    /// One page of the original text behind an oversized excerpt.
    TextPage {
        id: String,
        #[ts(type = "number")]
        ord: u64,
        #[ts(type = "number")]
        seq: u64,
        page: u32,
    },
    Related {
        section: HistorySection,
        #[ts(type = "number")]
        before: u64,
    },
    /// Find uploads referenced by this thread after a machine restore.
    ResolveUploads {
        ids: Vec<String>,
    },
    // Protocol 11 callers get a failed reply instead of waiting for a timeout.
    #[ts(skip)]
    #[serde(rename = "note", alias = "article")]
    Retired,
    ReadThread {
        read: crate::ReadThread,
    },
    RunHistory,
    /// Last completed main reply before any active turn, even outside
    /// the client's retained suffix. The fork rechecks both coordinates.
    ForkPoint,
    Authorization {
        id: String,
    },
    Patch {
        patch: u32,
        id: String,
        #[ts(type = "number")]
        ord: u64,
        #[ts(type = "number")]
        seq: u64,
    },
    ReadFile {
        path: String,
        /// Accept raw file blocks before the metadata reply.
        #[serde(skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        binary: Option<bool>,
        #[serde(skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        known: Option<String>,
    },
    ListDir {
        path: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        known: Option<String>,
    },
    NetChanges,
    /// Paths ignored by Git or outside the working directory shown by the Git panel.
    OutsideGit {
        /// An earlier run's exclusive end. A client cannot invent a directory.
        #[ts(optional, type = "number")]
        end: Option<u64>,
        paths: Vec<String>,
    },
    /// Branches and recent commits of the working directory.
    GitStatus {
        reference: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        target: Option<String>,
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
        /// For a working-tree patch, require the file revision shown in the diff.
        #[ts(optional)]
        revision: Option<String>,
        line: u32,
        column: u32,
        /// A definition jump never waits for a workspace reference scan.
        references: bool,
    },
    /// One file in a commit, or the working copy against HEAD.
    GitDiff {
        path: String,
        commit: Option<String>,
        #[ts(optional)]
        base: Option<String>,
    },
    /// Pin the endpoints of a branch comparison before opening any patch.
    ReviewBranch {
        target: String,
        incremental: bool,
    },
    CompleteReview {
        range: ReviewRange,
    },
    /// What one commit changed.
    GitShow {
        commit: String,
        #[ts(optional)]
        base: Option<String>,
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
    /// Looks for `text` in the files of the working directory, their names
    /// and their lines, whatever its case. Answered with `Lines`.
    Search {
        text: String,
    },
    ModelDefault,
}

/// Native history location at the time of transfer.
#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct TransferPreset {
    pub id: String,
    pub cli: Cli,
    pub env_id: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(tag = "step", rename_all = "snake_case")]
pub enum Transfer {
    /// The exact source index. Session, preset and directory mappings are
    /// checked against the daemon before taking the snapshot.
    PrepareArchive {
        space: String,
    },
    Prepare {
        /// The source project root.
        roots: Vec<String>,
        /// Session, harness, provider and working directory at the client's snapshot.
        expected: Vec<(String, String, Option<String>, String)>,
        presets: Vec<TransferPreset>,
    },
    Receive {
        /// The source index for a machine restore. Projects have a separate preflight.
        space: Option<String>,
        path: String,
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
        /// Raw payload following the JSON header.
        #[serde(skip)]
        #[ts(skip)]
        data: Vec<u8>,
    },
    Finish {
        id: String,
    },
    /// Check that the destination still holds the installed project and sessions.
    CheckProject {
        id: String,
        space: String,
        digest: String,
        /// A replacement must use the same CLI and installed history directory.
        #[serde(skip_serializing_if = "Option::is_none")]
        #[ts(optional, type = "Record<string, string>")]
        presets: Option<std::collections::BTreeMap<String, String>>,
    },
    /// Check the receipt against every restored directory, in snapshot order.
    CheckArchive {
        /// The source signs its own proof. Installed copies use the destination receipt.
        proof: Option<String>,
        digest: String,
        space: String,
        root: Option<String>,
        replaces: Option<String>,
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
    NativeModels {
        preset_id: String,
        project_id: String,
    },
}

/// One native account limit. Missing values never imply a full allowance.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct QuotaWindow {
    pub label: String,
    pub minutes: Option<u32>,
    pub remaining_percent: Option<f64>,
    #[ts(type = "number | null")]
    pub remaining_amount: Option<u64>,
    /// Unix milliseconds.
    #[ts(type = "number | null")]
    pub resets_at: Option<i64>,
}

/// Something a client asks of a machine that is about no session. A path
/// may begin with `~`, the home directory, which is also what a relative
/// path is taken from.
#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum MachineQuery {
    Worktrees {
        project_id: String,
    },
    #[ts(skip)]
    #[serde(rename = "notes")]
    Retired,
    /// Successive local midnights on the viewing device, in Unix milliseconds.
    /// Each pair bounds one day, including short and long daylight-saving days.
    Usage {
        #[ts(type = "number[]")]
        boundaries: Vec<u64>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        project_id: Option<String>,
    },
    /// Automatically generated titles may contain the user's first words.
    /// They travel only over the client-to-machine connection.
    Titles {
        ids: Vec<String>,
    },
    /// The first screen on a newly paired client. No subscription or read receipt.
    Previews {
        threads: Vec<crate::ThreadRevision>,
    },
    /// Compressed machine data, carried only inside a client tunnel.
    Archive {
        /// Digest of the original portable index, including its source machine.
        index: String,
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
    ProjectTransfer {
        /// Identity at the opposite end, fixed for the transfer and receipt.
        peer: String,
        index: String,
        action: Transfer,
        /// The selected mapping at preparation, installation and verification.
        sessions: Vec<HistoryLink>,
    },
    AccountQuota {
        cli: Cli,
        project_id: Option<String>,
        worktree_session: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        checkout: Option<crate::ExistingWorktree>,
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
    /// The conversations the CLI of preset `preset_id` keeps on the machine for
    /// the directory `cwd` that are not sessions of Weft, newest first.
    /// Answered with `Reply::CliSessions`.
    CliSessions {
        preset_id: String,
        cwd: String,
        text: String,
    },
    /// What session `session_id` last has to say to its user, for a notice
    /// about it: such text reaches a device from the machine, never by way
    /// of the hub. Answered with `Reply::Excerpt`.
    Excerpt {
        session_id: String,
        needs_input: bool,
    },
}

/// Dated turns in retained history, grouped by start day and the CLI of
/// that run. Each measurement has its own coverage. No thread identifiers,
/// prompt text, model names or paths leave the machine.
#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct UsageDay {
    #[ts(type = "number")]
    pub start: u64,
    pub cli: Cli,
    pub turns: u32,
    pub timed: u32,
    #[ts(type = "number")]
    pub elapsed_ms: u64,
    pub outputs: u32,
    #[ts(type = "number")]
    pub output: u64,
    /// Sum of last-context snapshots for computing a mean over `contexts`.
    /// This is never a token spend.
    pub contexts: u32,
    #[ts(type = "number")]
    pub context: u64,
    /// Only snapshots with a cache reading contribute to this denominator.
    #[ts(type = "number")]
    pub cache_base: u64,
    #[ts(type = "number")]
    pub cached: u64,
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
    /// Present when a different thread supplied this input.
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub source: Option<String>,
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
    /// An inexpensive invalidation hint for a working-copy review.
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub revision: Option<String>,
    pub untracked: bool,
    pub added: Option<u32>,
    pub removed: Option<u32>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct ChangeTotals {
    #[ts(type = "number")]
    pub added: u64,
    #[ts(type = "number")]
    pub removed: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct ReviewPoint {
    pub target: String,
    pub head: String,
    #[ts(type = "number")]
    pub at: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct ReviewRange {
    pub directory: String,
    pub branch: String,
    pub target: String,
    pub head: String,
    pub base: String,
    pub previous: Option<ReviewPoint>,
    pub incremental: bool,
    pub commits: u32,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct GitCommit {
    pub hash: String,
    /// Reachable from the selected review target, when comparison succeeded.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub shared: Option<bool>,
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

/// One command announced by a harness. Aliases inherit the original command's visibility.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct SlashCommand {
    pub label: String,
    pub description: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub alias_of: Option<String>,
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
    /// A shared skill can also be disabled by this CLI's own preferences.
    /// The id enables it there, independently of the global installation.
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub disabled_by_cli: Option<String>,
    /// False for extensions that only the model can invoke in Claude Code.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub user_invocable: Option<bool>,
    /// Other spellings of the same file, for checking live CLI announcements.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub aliases: Option<Vec<String>>,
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
pub struct GitWorktree {
    pub root: String,
    pub stamp: String,
    pub branch: String,
    pub cwd: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum Reply {
    Worktrees {
        entries: Vec<GitWorktree>,
        /// Existing bound directories restored without Git metadata.
        restored: Vec<GitWorktree>,
    },
    Stashes {
        entries: Vec<StashPreview>,
    },
    StashChanged,
    Usage {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        project_id: Option<String>,
        days: Vec<UsageDay>,
        /// First retained turn in this scope, even outside the requested range.
        #[ts(type = "number | null")]
        earliest: Option<u64>,
        /// Some turns could not be assigned to a harness.
        partial: bool,
    },
    Wakes {
        entries: Vec<crate::Wake>,
    },
    PromptPositions {
        #[ts(type = "number[]")]
        positions: Vec<u64>,
        more: bool,
    },
    History {
        items: Vec<Item>,
        #[ts(type = "number")]
        len: u64,
        #[ts(type = "number")]
        through: u64,
    },
    Related {
        items: Vec<Item>,
        /// For edits, the prompt that bounds this page and its continuation.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        turn: Option<String>,
        /// More matches are already known in the indexed range.
        more: bool,
        /// Older rows are still being indexed. An empty page in this
        /// state is temporary and must not advance the cursor.
        indexing: bool,
    },
    Uploads {
        files: Vec<Attachment>,
    },
    FilesChanged {
        revision: String,
    },
    Passages {
        messages: Vec<crate::Passage>,
    },
    TextPage {
        text: String,
        pages: u32,
    },
    RunHistory {
        run_id: String,
        runs: Vec<RunLocation>,
    },
    ForkPoint {
        #[ts(type = "[number, number] | null")]
        through: Option<(u32, u64)>,
    },
    Authorization {
        url: String,
    },
    Patch {
        patch: String,
    },
    Titles {
        titles: std::collections::BTreeMap<String, String>,
    },
    Previews {
        items: std::collections::BTreeMap<String, Vec<Item>>,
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
    HarnessConfig {
        path: String,
        revision: String,
        text: String,
    },
    OutsideGit {
        paths: Vec<String>,
    },
    ProjectSnapshot {
        id: String,
        proof: Option<String>,
        #[ts(type = "number")]
        bytes: u64,
        digest: String,
        files: u32,
        skipped: u32,
        omitted: u32,
        git: bool,
    },
    Receiving {
        id: String,
        /// Exact destination index to check with the Hub before streaming files.
        space: Option<Box<crate::SpaceIndex>>,
    },
    ProjectChunk {
        data: String,
    },
    Transferred,
    ProjectStatus {
        receipt: Option<String>,
        /// The exact index signed when a destination preset was replaced.
        #[serde(skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        space: Option<Box<crate::SpaceIndex>>,
    },
    ArchiveStatus {
        space: Box<crate::SpaceIndex>,
        receipt: String,
    },

    AccountQuota {
        windows: Vec<QuotaWindow>,
    },
    Harness {
        /// A preference change never waits for version detection.
        installed: Option<String>,
        latest: Option<String>,
        automatic: bool,
    },
    Updating,
    Submitted,
    AnswerQueued,
    QueueRecalled {
        saved: bool,
    },
    File {
        /// The absolute path that was read.
        path: String,
        mime: String,
        #[ts(type = "number")]
        size: u64,
        /// SHA-256 of the file, omitted above the file limit.
        #[serde(skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        digest: Option<String>,
        /// Base64 when sent inline.
        data: Option<String>,
        /// Sent separately on the same request lane.
        #[serde(skip)]
        #[ts(skip)]
        bytes: Vec<u8>,
    },
    Dir {
        path: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        digest: Option<String>,
        entries: Vec<DirEntry>,
        truncated: bool,
    },
    NetChanges {
        head: Option<String>,
        files: Option<Vec<NetChange>>,
        truncated: bool,
    },
    Comparison {
        range: ReviewRange,
    },
    ReviewSaved,
    Git {
        branch: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        target: Option<String>,
        review: Option<ReviewPoint>,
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
    Commit {
        message: String,
        files: Vec<NetChange>,
        /// Includes files beyond the directory display limit.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        totals: Option<ChangeTotals>,
        truncated: bool,
    },
    Diff {
        parent: Option<String>,
        /// Present only for a working file that stayed stable while Git read it.
        revision: Option<String>,
        root: String,
        patch: String,
        deleted: bool,
        truncated: bool,
    },
    Extensions {
        extensions: Vec<Extension>,
        /// Discovery was incomplete. Show available entries and allow a retry.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        partial: Option<bool>,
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

/// A permission option id or one answer per question. An empty array
/// dismisses the question group.
#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(untagged)]
pub enum UserResponse {
    Permission(String),
    Answers(Vec<String>),
}

/// A piece of one attachment. The receiver is scoped to a client socket.
/// A new file starts at zero and replaces any abandoned partial upload.
#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct UploadPart {
    pub id: String,
    pub name: String,
    pub offset: u32,
    pub size: u32,
    /// Raw payload following the JSON header.
    #[serde(skip)]
    #[ts(skip)]
    pub data: Vec<u8>,
}

/// A native CLI login, optionally in the selected preset's configuration home.
#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct CliLogin {
    pub cli: Cli,
    pub preset_id: Option<String>,
}

/// An off-screen conversation has no need for history. A pending
/// prompt alone does not need the text of the shared draft either.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum Background {
    Receipts,
    Draft,
}

/// Removed entries in the thread file list. Each address is the ordinal and
/// version of a finished reply, then the link index or -(diagram index + 1).
/// No path in a message can authorize a deletion from disk.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct FileSelection {
    pub revision: String,
    #[ts(type = "[number, number, number][]")]
    pub slots: std::collections::BTreeSet<(u32, u64, i32)>,
}

/// Versions held by the client or confirmed by a local fork at creation.
#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct ForkPrefix {
    pub source: String,
    #[ts(type = "number")]
    pub through: u64,
    #[ts(type = "number")]
    pub len: u64,
}

/// Private to one retained view on one machine. These hints may only
/// suppress bytes the subscriber already holds, never acknowledge a send.
#[derive(Debug, Clone, Default, Serialize, Deserialize, TS)]
pub struct Retained {
    pub queue: Vec<String>,
    pub files: Option<String>,
    #[ts(optional)]
    pub fork: Option<ForkPrefix>,
    /// First retained ordinal, including when reusing a fork. Zero on a cold open.
    #[ts(type = "number")]
    pub start: u64,
}

/// This version covers just the contiguous suffix [start, len).
#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct HistoryWindow {
    #[ts(type = "number")]
    pub start: u64,
    #[ts(type = "number")]
    pub through: u64,
    /// All ordinals below this boundary still match the previous version.
    /// A lagging client can keep an older page under the reader's eyes.
    #[ts(type = "number")]
    pub unchanged: u64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum CommandLane {
    Bulk,
    Interactive,
    Archive,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum ClientToDaemon {
    Schedule {
        request_id: String,
        session_id: String,
        /// Last Hub archive revision visible when this change was sent.
        #[serde(default)]
        #[ts(optional, type = "number")]
        archive_seen: ArchiveRevision,
        run_id: String,
        change: crate::Schedule,
    },
    ChangeFiles {
        request_id: String,
        session_id: String,
        #[serde(default)]
        #[ts(optional, type = "number")]
        archive_seen: ArchiveRevision,
        selection: FileSelection,
        restore: bool,
    },
    #[ts(skip)]
    #[serde(rename = "edit_note")]
    Retired {
        request_id: String,
    },
    Hello {
        protocol: u32,
        token: String,
    },
    /// Subscribe to a session. `after` is the highest `seq` the client holds
    /// (0 for none). Answered with `Opened`.
    Open {
        session_id: String,
        /// Unique on this connection, including across close and reopen.
        stream: u32,
        #[ts(type = "number")]
        after: u64,
        /// When the conversation is off screen, follow only draft and receipts.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        background: Option<Background>,
        /// Check durable acceptance before reconciling the shared draft.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        pending: Option<Vec<String>>,
        #[serde(skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        retained: Option<Retained>,
    },
    /// One credit per consumed block, including blocks of cancelled requests.
    ChunkAck,
    /// Acknowledge one complete live frame, including a discarded one.
    UpdateAck,
    Close {
        session_id: String,
    },
    /// Separate bounded uploads for replies, bulk text and archive indexes.
    /// Offset zero starts over within the selected lane.
    /// The final part carries the compression flag for the whole command.
    CommandPart {
        request_id: String,
        lane: CommandLane,
        offset: u32,
        /// Raw payload following the JSON header.
        #[serde(skip)]
        #[ts(skip)]
        data: Vec<u8>,
        last: bool,
        compressed: bool,
    },
    /// Answered with Transferred for each part, Stored for the final part.
    Upload {
        request_id: String,
        session_id: String,
        #[serde(default)]
        #[ts(optional, type = "number")]
        archive_seen: ArchiveRevision,
        part: UploadPart,
    },
    /// Drop a read whose client is no longer waiting for the result.
    CancelRequest {
        request_id: String,
    },
    /// Starts a turn, or joins the queue when one is running. The
    /// attachments are what `Upload` was answered with. With a `key`,
    /// the message or the queued prompt it becomes has the key as its id,
    /// which tells the client it arrived, and a prompt whose key the
    /// session already holds is not taken twice: a client that never
    /// learnt of the arrival sends it again.
    Prompt {
        session_id: String,
        /// A delayed message must not launch on a different checkout.
        run_id: String,
        /// Last Hub archive revision visible when the prompt was sent.
        #[serde(default)]
        #[ts(type = "number")]
        archive_seen: ArchiveRevision,
        text: String,
        /// Reject pending pre-upgrade notification requests without expanding them.
        #[ts(optional)]
        notify: Option<std::collections::BTreeMap<String, String>>,
        /// The session level shown on the sending device.
        #[ts(optional)]
        effort: Option<Effort>,
        #[serde(default)]
        attachments: Vec<Attachment>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        key: Option<String>,
        #[serde(default)]
        #[ts(optional)]
        during: Option<PromptIntent>,
        /// Revisions of the shared draft visible to the sender (including
        /// a local edit awaiting its acknowledgement).
        #[serde(default)]
        #[ts(optional)]
        draft: Option<Vec<String>>,
    },
    Interrupt {
        session_id: String,
        #[serde(default)]
        #[ts(optional, type = "number")]
        archive_seen: ArchiveRevision,
        turn: String,
        #[serde(default)]
        #[ts(optional)]
        next: Option<String>,
    },
    StopTask {
        session_id: String,
        #[serde(default)]
        #[ts(optional, type = "number")]
        archive_seen: ArchiveRevision,
        item_id: String,
        task: String,
    },
    /// Confirm delivery to the originating CLI, or report why it failed.
    Respond {
        session_id: String,
        request_id: String,
        #[serde(default)]
        #[ts(optional, type = "number")]
        archive_seen: ArchiveRevision,
        item_id: String,
        response: UserResponse,
        /// A late public answer respects the outcome of the observed turn.
        #[ts(optional)]
        during: Option<PromptIntent>,
        #[ts(optional)]
        effort: Option<Effort>,
    },
    /// Takes a prompt out of the queue.
    Unqueue {
        session_id: String,
        #[serde(default)]
        #[ts(optional, type = "number")]
        archive_seen: ArchiveRevision,
        id: String,
    },
    SendNext {
        session_id: String,
        #[serde(default)]
        #[ts(optional, type = "number")]
        archive_seen: ArchiveRevision,
        id: String,
        now: bool,
        turn: Option<String>,
    },
    /// Move an immutable queue entry into the shared draft at this revision.
    RecallQueued {
        request_id: String,
        session_id: String,
        #[serde(default)]
        #[ts(optional, type = "number")]
        archive_seen: ArchiveRevision,
        id: String,
        base: String,
    },
    /// What is typed in the session's message box and not sent yet. The
    /// daemon keeps it and passes it on, so another device can go on with
    /// it. `origin` names the device that typed it.
    Draft {
        session_id: String,
        #[serde(default)]
        #[ts(optional, type = "number")]
        archive_seen: ArchiveRevision,
        text: String,
        attachments: Vec<Attachment>,
        origin: String,
        base: String,
    },
    /// Goes back to before the user's message `item_id`: that message and
    /// everything after it leave the session and the CLI's conversation,
    /// and its text returns to the message box when the box is empty.
    /// Files the agent changed since stay as they are. Refused in the
    /// middle of a turn; the refusal comes as an `Error`.
    Rewind {
        session_id: String,
        #[serde(default)]
        #[ts(optional, type = "number")]
        archive_seen: ArchiveRevision,
        item_id: String,
    },
    /// Answered with `Response` carrying the same `request_id`.
    Request {
        request_id: String,
        session_id: String,
        #[serde(default)]
        #[ts(optional, type = "number")]
        archive_seen: ArchiveRevision,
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
        stream: u32,
        login: Option<CliLogin>,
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
        stream: u32,
        data: String,
    },
    /// The size of the terminal on the device that is in use. A terminal
    /// has one size, the last it was given.
    TermResize {
        term_id: String,
        cols: u16,
        rows: u16,
    },
    /// A terminal block has been consumed by the screen, including a replay.
    TermAck {
        term_id: String,
        stream: u32,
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

/// The last replay write must reach the emulator before it accepts input.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum TermPhase {
    Replaying,
    CaughtUp,
    Live,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum DaemonToClient {
    /// First page replaces this machine's index. Later pages update
    /// individual threads. A null entry removes a thread's last wake.
    WakeIndex {
        reset: bool,
        entries: std::collections::BTreeMap<String, Option<crate::NextWake>>,
    },
    Welcome {
        version: String,
    },
    Rejected {
        reason: String,
    },
    /// The JSON header of a binary block. A line feed separates it from
    /// a deflated slice of a UTF-8 frame or an opt-in raw file block.
    Chunk {
        lane: Lane,
        /// Total byte length on each raw file block.
        #[serde(skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        file_size: Option<u32>,
        last: bool,
    },
    /// Live frames have a separate window so a large file cannot hold up
    /// typing, question cards or terminal input.
    Update {
        stream: u32,
        message: Box<DaemonToClient>,
    },
    /// The latest controls always travel independently of the transcript.
    /// These rows do not advance its cursor.
    Attention {
        stream: u32,
        run_id: String,
        #[ts(type = "number")]
        history_end: u64,
        session_id: String,
        state: SessionState,
        usage: Usage,
        default_model: Option<String>,
        active_model: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        effort_options: Option<crate::EffortOptions>,
        turn: Option<String>,
        /// Minimum visible version before a completion is read.
        #[ts(type = "number")]
        through: u64,
        #[ts(type = "number | null")]
        blocking: Option<u64>,
    },
    /// A separate, flow-controlled lane for the open forms and running subagent cards.
    /// A usage or model change does not repeat any of these bytes.
    Controls {
        stream: u32,
        session_id: String,
        run_id: String,
        #[ts(type = "number[]")]
        order: Vec<u64>,
        items: Vec<Item>,
        #[serde(skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        commands: Option<Vec<SlashCommand>>,
        #[serde(skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        hidden_files: Option<FileSelection>,
    },
    Preview {
        stream: u32,
        session_id: String,
        items: Vec<Item>,
    },
    /// A complete bounded snapshot or the changes since the retained
    /// version. Live updates follow on the same ordered stream.
    Opened {
        stream: u32,
        session_id: String,
        items: Vec<Item>,
        window: HistoryWindow,
        /// Reuse only the confirmed overlap with the parent's retained
        /// rows. The items include every change made by the fork itself.
        #[serde(skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        inherited: Option<ForkPrefix>,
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
    /// Durable receipts, including prompts removed from the queue.
    Delivered {
        session_id: String,
        /// Present for a snapshot, even when none of the requested keys matched.
        #[serde(skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        stream: Option<u32>,
        keys: Vec<String>,
        /// Retire these outbox entries without expecting a transcript row.
        withdrawn: Vec<String>,
    },
    /// Only the subscription that submitted this exact draft may
    /// reuse its local text after the store commits the revision.
    Draft {
        session_id: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        text: Option<String>,
        attachments: Vec<Attachment>,
        origin: String,
    },
    /// Only prompt revisions not retained on the client carry their contents.
    Queue {
        session_id: String,
        order: Vec<QueueSlot>,
        added: Vec<Queued>,
    },
    /// Refuse only the submitted edit. A concurrent control failure
    /// cannot confirm or invalidate a pending draft.
    DraftRejected {
        session_id: String,
        origin: String,
        text: String,
    },
    Response {
        request_id: String,
        reply: Reply,
    },
    /// Insert or replace items in increasing position and version order.
    Upsert {
        session_id: String,
        items: Vec<Item>,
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
    Error {
        /// Only a subscription failure closes a stream. A failed command
        /// may arrive in between two pages of the same successful open.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        stream: Option<u32>,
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
        /// Never answer terminal queries from a replayed screen.
        phase: TermPhase,
        data: String,
    },
    /// This screen lost input. Ignore the rest of that stream, including
    /// any Enter already in flight, until the client reopens the screen.
    TermInputRejected {
        term_id: String,
        stream: u32,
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

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(untagged)]
pub enum Lane {
    Stream(u32),
    Draft { draft: u32 },
    Queue { queue: u32 },
    Controls { controls: u32 },
    Status { status: u32 },
    Request(String),
}

/// A prefix of the thread belongs to the directory used at the time.
/// The daemon alone keeps native conversation ids and checkpoints.
#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct RunLocation {
    /// Exclusive position of the first item in the following run.
    #[ts(type = "number")]
    pub end: u64,
    pub cli: Cli,
    pub model: Option<String>,
    pub root: String,
    pub cwd: String,
    pub worktree: Option<String>,
}

//! The conversation between a client and the daemon that owns a session:
//! commands that change the session, queries about its machine, and what the
//! daemon sends back.

use serde::{Deserialize, Serialize};
use ts_rs::TS;

use crate::{FileDiff, Item, SessionState, Usage};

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

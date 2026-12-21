//! Session items: what a conversation is made of.

use serde::{Deserialize, Serialize};
use ts_rs::TS;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum ToolKind {
    Execute,
    Edit,
    Read,
    Search,
    Fetch,
    Skill,
    Other,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum ToolStatus {
    Running,
    /// Independent work with its own stop control, surviving a turn boundary.
    Background,
    /// Not running, with no terminal result reported.
    Inactive,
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
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub source: Option<PatchSource>,
}

/// Only present on the wire. The transcript always keeps the exact patch.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct PatchSource {
    pub id: String,
    #[ts(type = "number")]
    pub ord: u64,
    #[ts(type = "number")]
    pub seq: u64,
    pub index: u32,
    pub added: u32,
    pub removed: u32,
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
    /// The complete proposed scope, displayed before a persistent grant.
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub grant: Option<String>,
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

/// Blocking requests pause the turn. Concurrent requests keep a native
/// reply channel. Follow-ups can still be answered after the turn ends.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum Delivery {
    #[default]
    Blocking,
    Concurrent,
    FollowUp,
}

/// Something the agent asks the user in the middle of a turn.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct Question {
    /// Only the origin is public. A pending authorization URL is fetched
    /// separately, on demand, and never becomes part of session history.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub site: Option<String>,
    /// A word or two naming what the question is about.
    pub header: String,
    pub text: String,
    /// May be empty: then the answer is free text.
    pub options: Vec<Choice>,
    /// Whether several options may be picked.
    pub multi: bool,
    #[serde(default)]
    pub secret: bool,
    #[serde(default)]
    pub optional: bool,
    /// Only the listed choices are valid. Multi-choice submissions
    /// preserve the selected labels as a JSON array, including commas.
    #[serde(default)]
    pub restricted: bool,
    /// Index of an optional free-text companion. Both fields retain their
    /// answer slots, including when displayed by an older client.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub other_index: Option<u8>,
}

/// A file the user sent along with a message. The daemon keeps it on the
/// session's machine, for the agent to read.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct Attachment {
    #[serde(default)]
    pub marker: Option<String>,
    /// The file's name on the device it came from.
    pub name: String,
    pub mime: String,
    #[ts(type = "number")]
    pub size: u64,
    /// Where the daemon keeps it: an absolute path on the session's machine.
    pub path: String,
}

/// One card per child, with native operations in observation order.
/// Never include the child's raw messages or the collaboration protocol.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct AgentActivity {
    pub path: String,
    pub description: String,
    pub model: String,
    pub operations: Vec<String>,
    #[ts(type = "number | null")]
    pub finished_at: Option<u64>,
}

/// What a session is made of. A session is an ordered list of items; an item
/// changes in place while the agent streams into it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum ItemBody {
    /// A receipt on the sending thread. The receiving message has the
    /// same id and carries its source separately from its plain text.
    Dispatch {
        #[serde(skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        formation: Option<crate::Formation>,
        sender: String,
        thread: String,
        text: String,
        mode: crate::SendMode,
        status: crate::SendStatus,
    },
    User {
        #[serde(skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        route: Option<crate::MessageRoute>,
        /// May be empty when the message is its attachments.
        text: String,
        #[serde(default)]
        attachments: Vec<Attachment>,
        /// Read scopes selected in Weft. Native imports and follow-up
        /// answers are text only, even if they contain a matching marker.
        #[serde(skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        references: Option<Vec<String>>,
        /// A later prompt can answer an earlier asynchronous question.
        /// A cut before this prompt must reopen that question.
        #[serde(skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        reply_to: Option<String>,
        /// Committed with the prompt, cleared with the turn's final rows.
        #[serde(default)]
        active: bool,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        stats: Option<TurnStats>,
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
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        agent: Option<Box<AgentActivity>>,
        /// The stoppable native task on this card. A later turn can reuse the card.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        task: Option<String>,
        /// A short display label. Never interpret a stored command title
        /// as a label or send its arguments and results to subscribers.
        #[serde(default)]
        label: String,
        status: ToolStatus,
        diffs: Vec<FileDiff>,
    },
    Plan {
        steps: Vec<PlanStep>,
    },
    Permission {
        #[serde(skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        proposal: Option<Box<crate::Proposal>>,
        title: String,
        detail: String,
        options: Vec<PermissionOption>,
        /// The option the user picked; `None` while the request is open.
        chosen: Option<String>,
    },
    Question {
        #[serde(default)]
        delivery: Delivery,
        #[serde(default)]
        prompt: String,
        questions: Vec<Question>,
        /// One answer per question, in order; `None` while the agent waits.
        /// Empty when the questions were dismissed.
        answers: Option<Vec<String>>,
    },
    Compaction {
        status: ToolStatus,
        automatic: Option<bool>,
        #[ts(type = "number | null")]
        before: Option<u64>,
        #[ts(type = "number | null")]
        after: Option<u64>,
    },
    Notice {
        level: NoticeLevel,
        text: String,
    },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct Item {
    pub id: String,
    /// Serialized body bytes when this row carries only an excerpt.
    /// The complete text remains in the owning thread at this version.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub source_bytes: Option<u32>,
    /// Position in the session. Never changes.
    #[ts(type = "number")]
    pub ord: u64,
    /// Version: the session-wide counter at the item's last change. A client
    /// that has seen `seq` N needs exactly the items with `seq > N`.
    #[ts(type = "number")]
    pub seq: u64,
    /// When the item began, in milliseconds since the Unix epoch; 0 when
    /// that was not kept.
    #[serde(default)]
    #[ts(type = "number")]
    pub at: u64,
    /// The tool call the item was made inside, by that call's item id:
    /// what a sub-agent said and did. Such an item is shown inside the
    /// call, not in the line of the conversation.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub parent: Option<String>,
    pub body: ItemBody,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct TurnStats {
    /// Only a normal completion releases queued follow-ups. Imports can
    /// have timing information without a recorded outcome.
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub completed: Option<bool>,
    #[ts(type = "number")]
    pub elapsed_ms: u64,
    pub usage: Option<Usage>,
    /// Main replies by decimal position. Tagged item bodies read JSON keys as strings.
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub contexts: Option<std::collections::BTreeMap<String, ContextUsage>>,
}

/// A single CLI reading, independent of turn totals and user preferences.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct ContextUsage {
    pub used: u32,
    pub window: Option<u32>,
    /// Only the last request's input was reported.
    pub input_only: bool,
}

/// What the session's last turn cost, as far as its CLI says.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct Usage {
    /// The tokens the model last read: how long the conversation is.
    #[ts(type = "number")]
    pub input: u64,
    /// How many of `input` the provider had kept from an earlier request.
    #[serde(default)]
    #[ts(type = "number")]
    pub cached: u64,
    /// The tokens the model wrote in the turn.
    #[ts(type = "number")]
    pub output: u64,
}

impl ItemBody {
    /// Guidance belongs to the active turn. There is no native checkpoint
    /// to rewind to between it and the original prompt.
    pub fn starts_turn(&self) -> bool {
        matches!(self, Self::User { route, .. }
            if !route.as_ref().is_some_and(|r| r.mode == crate::SendMode::Steer))
    }

    pub fn compaction(status: ToolStatus) -> Self {
        Self::Compaction {
            status,
            automatic: None,
            before: None,
            after: None,
        }
    }

    /// Appends streamed text to the field `Append` targets. Returns false when
    /// the item has no such field.
    pub fn append(&mut self, more: &str) -> bool {
        match self {
            ItemBody::Agent { text, .. } | ItemBody::Thought { text, .. } => text.push_str(more),
            _ => return false,
        }
        true
    }
}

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

/// What a session is made of. A session is an ordered list of items; an item
/// changes in place while the agent streams into it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum ItemBody {
    User {
        /// May be empty when the message is its attachments.
        text: String,
        #[serde(default)]
        attachments: Vec<Attachment>,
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
        /// A dedicated sub-agent activity, even if its launch call was omitted.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        agent_path: Option<String>,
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

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct TurnStats {
    #[ts(type = "number")]
    pub elapsed_ms: u64,
    pub usage: Option<Usage>,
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
            ItemBody::Tool { output, .. } => output.push_str(more),
            _ => return false,
        }
        true
    }
}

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

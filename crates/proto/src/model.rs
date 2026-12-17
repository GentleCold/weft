//! What the hub keeps and every side names: machines, projects, presets,
//! sessions and the model provider.

use serde::{Deserialize, Serialize};
use ts_rs::TS;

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

    pub fn effort(self, requested: Option<Effort>) -> Option<Effort> {
        requested
            .filter(|level| self.efforts().contains(level))
            .or(match self {
                Self::Claude => Some(Effort::High),
                Self::Codex => Some(Effort::Xhigh),
                Self::Agy => None,
            })
    }

    /// The efforts the CLI can be started with; none when it has no such
    /// setting.
    pub fn efforts(self) -> &'static [Effort] {
        use Effort::*;
        match self {
            Cli::Claude => &[Low, Medium, High, Xhigh, Max],
            Cli::Codex => &[Low, Medium, High, Xhigh, Persistent],
            Cli::Agy => &[],
        }
    }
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
    #[serde(default)]
    pub named: bool,
    pub os: String,
    pub clis: Vec<Cli>,
    pub version: String,
    pub online: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub endpoint: Option<Endpoint>,
    #[serde(default)]
    pub project_order: Vec<String>,
    #[serde(default)]
    pub purged: Vec<String>,
    /// The machine the model requests of this one's agents leave through,
    /// for a machine that cannot reach the provider itself. `None` when
    /// they leave from the machine itself.
    pub via: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct Endpoint {
    pub room: String,
    pub public_key: String,
    pub isolated: bool,
}

/// A project: a directory on a machine.
#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct Project {
    /// The workspace's starting directory. Projects beside it stay in place.
    #[serde(default)]
    pub general: bool,
    pub id: String,
    pub name: String,
    pub machine_id: String,
    /// The directory new sessions start from.
    pub cwd: String,
    #[ts(type = "number")]
    pub created_at: u64,
}

/// What a client sends to create or rename a project. `id: None` creates
/// one; an existing project keeps its machine and directory, which its
/// sessions live in.
#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct ProjectInput {
    /// Make this directory the starting point without moving existing threads.
    #[serde(default)]
    pub make_general: bool,
    pub id: Option<String>,
    pub name: String,
    pub machine_id: String,
    pub cwd: String,
}

/// How hard a model is asked to think. A CLI takes the levels it knows
/// (`Cli::efforts`); a model may know fewer and answers for itself.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum Effort {
    Low,
    Medium,
    High,
    Xhigh,
    Persistent,
    Max,
}

impl Effort {
    /// The level by the name the CLIs give it.
    pub fn name(self) -> &'static str {
        match self {
            Effort::Low => "low",
            Effort::Medium => "medium",
            Effort::High => "high",
            Effort::Xhigh => "xhigh",
            Effort::Persistent => "persistent",
            Effort::Max => "max",
        }
    }
}

/// Authentication and launch defaults for a harness on one machine.
#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct Preset {
    /// A machine can run its installed CLIs without a configuration step.
    #[serde(default)]
    pub automatic: bool,
    pub id: String,
    pub name: String,
    pub machine_id: String,
    #[serde(default)]
    pub native_auth: bool,
    /// An explicit model, or the CLI default.
    pub model: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub provider_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub env_id: Option<String>,
    pub cli: Cli,
    /// Only seeds new sessions. Each existing session has its own effort.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub last_effort: Option<Effort>,
    #[ts(type = "number")]
    pub created_at: u64,
}

/// What a client sends to create or edit a preset. `id: None` creates one.
#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct PresetInput {
    pub id: Option<String>,
    pub name: String,
    pub machine_id: String,
    #[serde(default)]
    pub native_auth: bool,
    /// Null selects the CLI default.
    pub model: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub provider_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub env_id: Option<String>,
    pub cli: Cli,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct Session {
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub events: Option<crate::EventMarks>,
    /// The thread's pattern stays the same across runs and project transfers.
    pub avatar: u8,
    #[serde(default)]
    pub needs_access: bool,
    #[serde(default)]
    pub project_id: String,
    pub id: String,
    pub preset_id: String,
    /// The model for this thread. Null uses the selected CLI's default.
    pub model: Option<String>,
    /// A compare-and-set token for changes to the execution context.
    pub run_id: String,
    /// Directory of the current native run. Older links retain their own base.
    pub cwd: String,
    /// The branch of the git worktree that was made for this session, when
    /// one was. `cwd` is then inside that worktree.
    pub worktree: Option<String>,
    /// The session this one began as a copy of, when it is a fork.
    pub forked_from: Option<String>,
    pub title: String,
    /// Whether the user gave the title. One the user gave stays; otherwise
    /// the title follows what the session's daemon reports.
    #[serde(default)]
    pub named: bool,
    #[serde(default)]
    pub pinned: bool,
    /// A fresh stamp for each stay in the archive. Only this exact
    /// revision may be restored or permanently removed.
    pub archived: Option<String>,
    /// Remains on the thread after restore to fence older pending work.
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional, type = "number")]
    pub archive_revision: Option<u64>,
    /// The effort of this session's next turns.
    #[serde(default)]
    pub effort: Option<Effort>,
    /// A user threshold in tokens. Absence follows the CLI.
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub context_limit: Option<u32>,
    pub state: SessionState,
    /// A child is still using the session after its foreground turn ended.
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub background: Option<bool>,
    /// Set when a turn ends or needs input; cleared when any device reads it.
    pub unread: bool,
    /// Identifies this notification, even for two turns in one second.
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub notice: Option<String>,
    /// Version of the actionable question, including an asynchronous one
    /// while the agent continues running. Its contents stay on the machine.
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional, type = "number")]
    pub question_seq: Option<u64>,
    /// A completion notice may beat the corresponding encrypted history.
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional, type = "number")]
    pub notice_seq: Option<u64>,
    #[ts(type = "number")]
    pub created_at: u64,
    #[ts(type = "number")]
    pub updated_at: u64,
}

/// Credentials for one model provider.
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

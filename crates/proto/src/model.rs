//! What the hub keeps and every side names: machines, projects, bots,
//! sessions and the model provider.

use std::collections::BTreeMap;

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

    /// The efforts the CLI can be started with; none when it has no such
    /// setting.
    pub fn efforts(self) -> &'static [Effort] {
        use Effort::*;
        match self {
            Cli::Claude => &[Low, Medium, High, Xhigh, Max],
            Cli::Codex => &[Low, Medium, High, Xhigh],
            Cli::Agy => &[],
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
    pub clis: Vec<Cli>,
    pub version: String,
    pub online: bool,
    /// The machine the model requests of this one's agents leave through,
    /// for a machine that cannot reach the provider itself. `None` when
    /// they leave from the machine itself.
    pub via: Option<String>,
}

/// A project: a directory on a machine. Its bots work there.
#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct Project {
    pub id: String,
    pub name: String,
    pub machine_id: String,
    /// The directory a new session of its bots starts in.
    pub cwd: String,
    #[ts(type = "number")]
    pub created_at: u64,
}

/// What a client sends to create or rename a project. `id: None` creates
/// one; an existing project keeps its machine and directory, which its
/// sessions live in.
#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct ProjectInput {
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
            Effort::Max => "max",
        }
    }
}

/// A bot: one CLI with its launch options, in a project.
#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct Bot {
    pub id: String,
    pub name: String,
    pub project_id: String,
    pub cli: Cli,
    pub model: Option<String>,
    /// `None` leaves the effort to the CLI.
    #[serde(default)]
    pub effort: Option<Effort>,
    pub permission: PermissionMode,
    /// Extra environment variables for the CLI process. They win over the
    /// variables derived from the global provider.
    pub env: BTreeMap<String, String>,
    /// Which of the app's `AVATARS` pictures stands for this bot.
    pub avatar: u8,
    #[ts(type = "number")]
    pub created_at: u64,
}

/// What a client sends to create or edit a bot. `id: None` creates one.
#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct BotInput {
    pub id: Option<String>,
    pub name: String,
    /// An existing bot stays in its project and keeps its CLI: its sessions
    /// are in that CLI's format, in that project's directory.
    pub project_id: String,
    pub cli: Cli,
    pub model: Option<String>,
    pub effort: Option<Effort>,
    pub permission: PermissionMode,
    pub env: BTreeMap<String, String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct Session {
    pub id: String,
    pub bot_id: String,
    /// The directory the session works in, on its project's machine. Set when
    /// the session is created and never changed: the CLI keeps its own
    /// session by directory.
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
    /// Kept at the head of its bot's list.
    #[serde(default)]
    pub pinned: bool,
    /// Put away: listed apart from the rest until it is taken back.
    #[serde(default)]
    pub archived: bool,
    /// The model of this session's next turns; `None` is its bot's.
    #[serde(default)]
    pub model: Option<String>,
    /// The effort of this session's next turns; `None` is its bot's.
    #[serde(default)]
    pub effort: Option<Effort>,
    /// What this session's next turns may do unasked; `None` is its bot's.
    #[serde(default)]
    pub permission: Option<PermissionMode>,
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

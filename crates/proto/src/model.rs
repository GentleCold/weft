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
    /// This daemon can decode and apply Codex persistent effort.
    #[serde(default)]
    pub persistent: bool,
    #[serde(default)]
    pub ensure_directory: bool,
    #[serde(default)]
    pub project_history: bool,
    #[serde(default)]
    pub fork_at: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub endpoint: Option<Endpoint>,
    #[serde(default)]
    pub project_order: Vec<String>,
    #[serde(default)]
    #[ts(type = "Record<string, number>")]
    pub trash: BTreeMap<String, u64>,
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
    #[serde(default)]
    pub dedicated: bool,
}

/// A project: a directory on a machine.
#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct Project {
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

/// A bot: a CLI profile on a machine.
#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct Bot {
    pub id: String,
    pub name: String,
    pub machine_id: String,
    #[serde(default)]
    pub native_auth: bool,
    /// An explicit model, or the CLI default. Keep null in persisted bots
    /// to distinguish them from records predating bot model selection.
    #[serde(default)]
    pub model: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub provider_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub env_id: Option<String>,
    pub cli: Cli,
    pub env: BTreeMap<String, String>,
    /// Only seeds new sessions. Each existing session has its own effort.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub last_effort: Option<Effort>,
    /// Which of the app's `AVATARS` pictures stands for this bot.
    pub avatar: u8,
    #[ts(type = "number")]
    pub created_at: u64,
}

// Older protocol 5 clients omit the model. Modern clients send null for the CLI default.
mod explicit_model {
    use serde::{Deserialize, Serialize};

    pub(super) fn deserialize<'de, D: serde::Deserializer<'de>>(
        value: D,
    ) -> Result<Option<Option<String>>, D::Error> {
        Option::<String>::deserialize(value).map(Some)
    }

    pub(super) fn serialize<S: serde::Serializer>(
        model: &Option<Option<String>>,
        writer: S,
    ) -> Result<S::Ok, S::Error> {
        model.serialize(writer)
    }
}

/// What a client sends to create or edit a bot. `id: None` creates one.
#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct BotInput {
    pub id: Option<String>,
    pub name: String,
    pub machine_id: String,
    #[serde(default)]
    pub native_auth: bool,
    /// Omitted by legacy clients, null for the CLI default.
    #[serde(
        default,
        with = "explicit_model",
        skip_serializing_if = "Option::is_none"
    )]
    #[ts(type = "string | null")]
    pub model: Option<Option<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub provider_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub env_id: Option<String>,
    pub cli: Cli,
    pub env: BTreeMap<String, String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct Session {
    #[serde(default)]
    pub needs_access: bool,
    #[serde(default)]
    pub project_id: String,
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
    #[serde(default)]
    pub pinned: bool,
    /// Put away: listed apart from the rest until it is taken back.
    #[serde(default)]
    pub archived: bool,
    /// The bot's model mirrored for older clients.
    #[serde(default)]
    pub model: Option<String>,
    /// The effort of this session's next turns.
    #[serde(default)]
    pub effort: Option<Effort>,
    pub state: SessionState,
    /// Set when a turn ends or needs input; cleared when any device reads it.
    pub unread: bool,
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

/// The provider as clients see it. The key never leaves the hub and daemons.
#[derive(Debug, Clone, Default, Serialize, Deserialize, TS)]
pub struct ProviderView {
    #[serde(default)]
    pub local_profiles: bool,
    pub base_url: String,
    pub key_set: bool,
}

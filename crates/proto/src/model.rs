//! What the hub keeps and every side names: machines, bots, sessions and the
//! model provider.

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
}

/// A bot: one CLI on one machine with a default directory and launch options.
#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct Bot {
    pub id: String,
    pub name: String,
    pub machine_id: String,
    pub cli: Cli,
    /// The directory a new session starts in, unless it names another.
    pub cwd: String,
    pub model: Option<String>,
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
    pub machine_id: String,
    pub cli: Cli,
    pub cwd: String,
    pub model: Option<String>,
    pub permission: PermissionMode,
    pub env: BTreeMap<String, String>,
    /// `None` lets the hub pick one for a new bot and keeps an existing one.
    pub avatar: Option<u8>,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct Session {
    pub id: String,
    pub bot_id: String,
    /// The directory the session works in, on its bot's machine. Set when
    /// the session is created and never changed: the CLI keeps its own
    /// session by directory.
    pub cwd: String,
    /// The branch of the git worktree that was made for this session, when
    /// one was. `cwd` is then inside that worktree.
    pub worktree: Option<String>,
    /// The session this one began as a copy of, when it is a fork.
    pub forked_from: Option<String>,
    pub title: String,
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

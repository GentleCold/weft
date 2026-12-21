//! The Hub receives only a prepared thread's registration. Requests,
//! initial instructions, reply grants and schedules stay on the machine.
use serde::{Deserialize, Serialize};
use ts_rs::TS;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum Formation {
    Create,
    Fork,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct ProjectLocation {
    pub id: String,
    pub name: String,
    pub cwd: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct ThreadSelection {
    pub preset_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub provider_id: Option<String>,
    pub model: Option<String>,
    pub effort: Option<crate::Effort>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct Registration {
    pub selection: ThreadSelection,
    /// Hub challenge of the exact cross-machine creation.
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub remote: Option<String>,
    pub id: String,
    /// Resolve a lost acknowledgement without creating a new thread.
    pub retire: bool,
    pub source: String,
    pub run_id: String,
    #[ts(type = "number")]
    pub archive_seen: u64,
    pub project_id: String,
    pub cwd: String,
    pub worktree: Option<String>,
}

/// Five calendar fields in the named time zone, never a shell command.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct Recurrence {
    pub cron: String,
    pub zone: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct Deadline {
    #[ts(type = "number")]
    pub at: u64,
    pub repeat: Option<Recurrence>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(tag = "action", rename_all = "snake_case")]
pub enum Proposal {
    Remote {
        record: Box<crate::RemoteRecord>,
    },
    Thread {
        fork: bool,
        title: String,
        project: ProjectLocation,
        directory: String,
        branch: Option<String>,
    },
    Wake {
        when: Deadline,
    },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum WakeEvent {
    Complete,
    Failed,
    Stopped,
    Input,
}

/// Sequences are scoped to a run. No text leaves the source machine.
#[derive(Debug, Default, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct EventMarks {
    pub run: String,
    #[ts(type = "number")]
    pub archive: u64,
    #[ts(type = "number")]
    pub complete: u64,
    #[ts(type = "number")]
    pub failed: u64,
    #[ts(type = "number")]
    pub stopped: u64,
    #[ts(type = "number")]
    pub input: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct EventWatch {
    pub event: WakeEvent,
    pub all: bool,
    pub repeat: bool,
    pub sources: std::collections::BTreeMap<String, EventMarks>,
    /// Preserve the original collaboration across temporary disconnects.
    pub scopes: std::collections::BTreeMap<String, String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct Wake {
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub watch: Option<EventWatch>,
    /// Explicit permission to resume an imported turn with no known outcome.
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub resume: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub problem: Option<String>,
    pub id: String,
    pub revision: String,
    pub run_id: String,
    pub text: String,
    pub when: Deadline,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct NextWake {
    /// A live event subscription has no delivery time, but is not paused.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub paused: Option<bool>,
    #[ts(type = "number | null")]
    pub at: Option<u64>,
    pub revision: String,
    pub count: u32,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(tag = "action", rename_all = "snake_case")]
pub enum Schedule {
    Save {
        /// Stable across retries of the same edit until the client receives a receipt.
        key: String,
        /// Confirmed by the user against the last visible historical prompt.
        #[serde(skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        resume: Option<String>,
        /// None creates a new schedule. An edit replaces exactly one revision.
        revision: Option<String>,
        when: Deadline,
        text: String,
    },
    Run {
        revision: String,
        /// Bind an immediate run to what the author saw before confirmation.
        turn: Option<String>,
        busy: bool,
    },
    Cancel {
        revision: String,
    },
}

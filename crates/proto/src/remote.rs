//! The Hub sees route metadata. Only Noise peers exchange RemoteAction.
use crate::{ProjectLocation, ThreadRevision};
use serde::{Deserialize, Serialize};
use ts_rs::TS;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct PeerMachine {
    pub id: String,
    pub name: String,
    pub online: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub version: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum RemoteKind {
    Projects,
    Exec,
    Create,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum RemoteScope {
    Once,
    Turn,
    Thread,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct RemoteRequest {
    pub request_id: String,
    pub from: String,
    pub to: String,
    pub source: ThreadRevision,
    pub turn: String,
    pub kind: RemoteKind,
    /// Blinded hash of the private action. Selector hashes resolve catalog entries.
    pub digest: String,
    pub project: Option<String>,
    pub preset: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct RemoteTicket {
    pub challenge: String,
    pub directory: Option<String>,
    pub request: RemoteRequest,
    pub project: Option<ProjectLocation>,
    pub preset_id: Option<String>,
    pub preset: Option<String>,
    pub machine: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct RemoteAction {
    #[serde(default)]
    pub reference: bool,
    /// Absent in older clients and for an explicit native login.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub use_defaults: Option<bool>,
    pub provider: Option<String>,
    pub model: Option<String>,
    pub effort: Option<String>,
    pub nonce: String,
    pub argv: Vec<String>,
    pub title: String,
    pub prompt: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum RemoteState {
    Pending,
    Connecting,
    Running,
    Completed,
    Declined,
    Cancelled,
    Failed,
    Unconfirmed,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct RemoteRecord {
    pub ticket: RemoteTicket,
    pub action: RemoteAction,
    pub scope: Option<RemoteScope>,
    pub state: RemoteState,
    pub result: String,
}

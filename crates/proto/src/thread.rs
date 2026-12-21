use serde::{Deserialize, Serialize};
use ts_rs::TS;

/// The local reader exposes conversation text only. No tool inputs, drafts,
/// private answers, environment, provider or machine credentials.
#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct Passage {
    pub id: String,
    pub ordinal: u32,
    pub user: bool,
    /// Present when a different thread supplied this input.
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub source: Option<String>,
    #[ts(type = "number")]
    pub at: u64,
    pub text: String,
    pub more: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS, Default)]
pub struct ReadThread {
    #[ts(optional)]
    pub message: Option<String>,
    #[ts(optional)]
    pub search: Option<String>,
    #[ts(optional)]
    pub before: Option<u32>,
    #[ts(optional)]
    pub offset: Option<u32>,
    #[ts(optional)]
    pub limit: Option<u32>,
}

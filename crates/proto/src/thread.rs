//! User-curated context, independent of the harness's own memory.
use serde::{Deserialize, Serialize};
use ts_rs::TS;

/// A single replacement in Unicode scalar positions. Unchanged portions of a
/// long note never travel back to the machine with an edit.
#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct NoteEdit {
    pub base: u32,
    pub start: u32,
    pub remove: u32,
    pub insert: String,
    #[ts(optional)]
    pub source: Option<String>,
    /// Only a sharing action may replace this list.
    #[ts(optional)]
    pub projects: Option<Vec<String>>,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct NoteHead {
    pub thread: String,
    pub version: u32,
    pub title: String,
    #[ts(type = "number")]
    pub at: u64,
    pub projects: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct NoteVersion {
    #[ts(type = "number")]
    pub at: u64,
    pub removed: u32,
    pub added: u32,
    pub source: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct Note {
    pub head: NoteHead,
    pub version: u32,
    pub text: String,
    /// Only the selected version travels with the body. Versions are consecutive.
    pub revision: Option<NoteVersion>,
}

/// A reviewed note version and the destination metadata chosen by the
/// reader. The digest binds the preview to the exact local image bytes.
#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct Article {
    pub slug: String,
    pub title: String,
    pub summary: String,
    pub category: String,
    pub digest: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct Category {
    pub id: String,
    pub name: String,
}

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

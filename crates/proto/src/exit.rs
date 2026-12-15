//! The conversation between two daemons when the model requests of one
//! machine's agents leave through the other, the exit: a machine that
//! cannot reach the provider hands each request to one that can and gets
//! the answer back as it arrives.

use serde::{Deserialize, Serialize};

/// Bytes as a message carries them: as they are when they are text, in
/// base64 otherwise.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Payload {
    Text(String),
    Base64(String),
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum DaemonToExit {
    /// The first frame. It is no client's hello, so a daemon that knows no
    /// exits turns the caller away.
    #[serde(rename = "exit_hello")]
    Hello { protocol: u32, token: String },
    /// Sends one request to the provider: `path` is what follows the
    /// provider's address, with the query. Answered with `Head`, then the
    /// body in `Chunk`s, then `End`, all carrying the same `id`.
    Fetch {
        id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        target: Option<String>,
        method: String,
        path: String,
        headers: Vec<(String, String)>,
        body: Payload,
    },
    /// Gives up the request `id`: whoever made it no longer waits.
    Cancel { id: String },
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum ExitToDaemon {
    Welcome {
        #[serde(default)]
        profiles: bool,
        version: String,
    },
    Rejected {
        reason: String,
    },
    /// The provider answered: its status and headers.
    Head {
        id: String,
        status: u16,
        headers: Vec<(String, String)>,
    },
    /// The next part of the answer's body.
    Chunk {
        id: String,
        data: Payload,
    },
    /// The answer is complete; `error` says why it is not, or why there is
    /// none.
    End {
        id: String,
        error: Option<String>,
    },
}

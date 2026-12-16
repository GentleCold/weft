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
    /// A provider route uses a separate handshake from a session.
    #[serde(rename = "exit_hello")]
    Hello {
        protocol: u32,
        token: String,
    },
    /// Authorizes a single dispatch. Never replay this message. The path
    /// follows the approved provider root and includes the query.
    Fetch {
        id: String,
        target: String,
        method: String,
        path: String,
        headers: Vec<(String, Payload)>,
        /// Exactly this many upload bytes, or None for a streamed body
        /// terminated by Finish. Zero completes the request here.
        length: Option<u64>,
    },
    Upload {
        id: String,
        data: Payload,
    },
    Finish {
        id: String,
    },
    /// The local HTTP reader consumed another batch of answer chunks.
    Received {
        id: String,
    },
    /// The caller has received End or cancelled the request. Until then
    /// the exit keeps the request active, including a slow tunnel's tail.
    Release {
        id: String,
    },
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum ExitToDaemon {
    Welcome {
        version: String,
    },
    Rejected {
        reason: String,
    },
    /// The provider's HTTP writer consumed another batch of upload chunks.
    Uploaded {
        id: String,
    },
    /// The provider can answer before the upload finishes. Stop sending
    /// request bytes and drain the answer through End.
    Head {
        id: String,
        status: u16,
        headers: Vec<(String, Payload)>,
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
        error: Option<ProviderError>,
    },
}

/// Transport errors can contain credentials or URLs. Only a category
/// crosses the tunnel or appears in an agent's error message.
#[derive(Debug, Clone, Copy, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ProviderError {
    Busy,
    Chained,
    Unapproved,
    Invalid,
    Unreachable,
    Interrupted,
    Timeout,
}

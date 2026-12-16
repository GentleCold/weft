//! Wire types shared by the hub, the daemon and the app.
//!
//! Every message is one JSON text frame on a WebSocket. The TypeScript types
//! the app uses, and the constants below, are generated from this crate:
//! `cargo run -p weft-proto --bin export-ts`.

mod cloud;
mod continuation;
mod exit;
mod hub;
mod item;
mod model;
mod session;
mod thread;

pub use cloud::*;
pub use continuation::*;
pub use exit::*;
pub use hub::*;
pub use item::*;
pub use model::*;
pub use session::*;
pub use thread::*;

/// Bumped on every incompatible wire change. Nodes exchange it in `Hello` and
/// refuse to talk when it differs.
pub const PROTOCOL_VERSION: u32 = 8;

pub const DEFAULT_DAEMON_PORT: u16 = 7718;

/// How many thread avatars the app draws.
pub const AVATARS: u8 = 64;

/// The largest file a client may attach to a message, in bytes. It travels
/// as one message through the tunnel, which carries 64 MiB.
pub const UPLOAD_LIMIT: u64 = 20 * 1024 * 1024;

/// Text and attachment references in a prompt or draft, as a JSON tuple.
/// The file bytes travel separately and have their own limit.
pub const PROMPT_LIMIT: usize = 2 * 1024 * 1024;
/// Maximum UTF-8 byte length of one answer in a question form.
pub const ANSWER_LIMIT: usize = 64 * 1024;

/// Milliseconds since the Unix epoch.
pub fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

/// Seconds since the Unix epoch.
pub fn now() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

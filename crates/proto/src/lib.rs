//! Wire types shared by the hub, the daemon and the app.
//!
//! Every message is one JSON text frame on a WebSocket. The TypeScript types
//! the app uses, and the constants below, are generated from this crate:
//! `cargo run -p weft-proto --bin export-ts`.

mod cloud;
mod exit;
mod hub;
mod item;
mod model;
mod session;

pub use cloud::*;
pub use exit::*;
pub use hub::*;
pub use item::*;
pub use model::*;
pub use session::*;

/// Bumped on every incompatible wire change. Nodes exchange it in `Hello` and
/// refuse to talk when it differs.
pub const PROTOCOL_VERSION: u32 = 7;
/// The last Linux Hub protocol, for exporting an existing installation.
pub const EXPORT_HUB_PROTOCOL: u32 = 5;

pub const DEFAULT_DAEMON_PORT: u16 = 7718;

/// How many bot avatars the app draws. A bot's `avatar` is below this.
pub const AVATARS: u8 = 16;

/// The largest file a client may attach to a message, in bytes. It travels
/// as one message through the tunnel, which carries 64 MiB.
pub const UPLOAD_LIMIT: u64 = 20 * 1024 * 1024;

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

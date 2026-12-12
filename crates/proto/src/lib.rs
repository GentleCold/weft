//! Wire types shared by the hub, the daemon and the app.
//!
//! Every message is one JSON text frame on a WebSocket. The TypeScript types
//! the app uses, and the constants below, are generated from this crate:
//! `cargo run -p weft-proto --bin export-ts`.

mod hub;
mod item;
mod model;
mod session;

pub use hub::*;
pub use item::*;
pub use model::*;
pub use session::*;

/// Bumped on every incompatible wire change. Nodes exchange it in `Hello` and
/// refuse to talk when it differs.
pub const PROTOCOL_VERSION: u32 = 3;

pub const DEFAULT_HUB_PORT: u16 = 7717;
pub const DEFAULT_DAEMON_PORT: u16 = 7718;

/// How many bot avatars the app draws. A bot's `avatar` is below this.
pub const AVATARS: u8 = 16;

/// Seconds since the Unix epoch.
pub fn now() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

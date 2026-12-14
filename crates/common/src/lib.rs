//! What the hub and the daemon binaries share besides the wire types: how
//! they start up, how they serve and check a peer, how they open their
//! database, how they reach the relay and how they learn of a new release.

pub mod models;
mod proxy;
pub mod relay;
pub mod release;
pub mod serve;

use std::path::{Path, PathBuf};
use std::time::Duration;

use anyhow::Context;
use rusqlite::Connection;
use weft_proto::PROTOCOL_VERSION;

/// The Weft release. Every crate in the workspace carries the same version.
pub const VERSION: &str = env!("CARGO_PKG_VERSION");

/// Logs to stderr at `info`, or at what `RUST_LOG` asks for. Colours are for
/// a terminal only: a log file or a journal gets plain text.
pub fn init_logging() {
    use std::io::IsTerminal;
    tracing_subscriber::fmt()
        .with_writer(std::io::stderr)
        .with_ansi(std::io::stderr().is_terminal())
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_default_env().unwrap_or_else(|_| "info".into()),
        )
        .init();
}

/// The directory a binary keeps its files in, created if missing and closed
/// to other users: `chosen`, or the one `own_data_dir` finds.
pub fn data_dir(chosen: Option<PathBuf>) -> anyhow::Result<PathBuf> {
    let dir = match chosen {
        Some(dir) => dir,
        None => own_data_dir()?,
    };
    std::fs::create_dir_all(&dir).with_context(|| format!("cannot create {}", dir.display()))?;
    // The databases hold the token and the provider's key: on a machine
    // other people log into, nobody else gets to read them.
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o700))
            .with_context(|| format!("cannot close {} to other users", dir.display()))?;
    }
    Ok(dir)
}

/// Where a binary keeps its files when it is not told: `data` beside the
/// program, so that an installation is one directory and leaves nothing
/// elsewhere. Three cases keep to `weft` under the user data directory: an
/// installation from before 0.1.3 that has its files there, a program in a
/// `bin` directory, which it shares with other programs, and a directory
/// the program may not write in.
fn own_data_dir() -> anyhow::Result<PathBuf> {
    let shared = dirs::data_dir().map(|dir| dir.join("weft"));
    let in_use = |dir: &PathBuf| dir.read_dir().is_ok_and(|mut files| files.next().is_some());
    if let Some(dir) = shared.clone().filter(in_use) {
        return Ok(dir);
    }
    let beside = std::env::current_exe()
        .ok()
        .and_then(|program| Some(program.parent()?.to_path_buf()))
        .filter(|dir| !dir.ends_with("bin"))
        .map(|dir| dir.join("data"))
        .filter(|dir| std::fs::create_dir_all(dir).is_ok());
    beside
        .or(shared)
        .context("no directory to keep files in; pass --data-dir")
}

/// Opens a SQLite database tuned for one writer and frequent small writes.
pub fn open_database(path: &Path) -> anyhow::Result<Connection> {
    let conn = Connection::open(path).with_context(|| format!("cannot open {}", path.display()))?;
    conn.pragma_update(None, "journal_mode", "WAL")?;
    conn.pragma_update(None, "synchronous", "NORMAL")?;
    Ok(conn)
}

/// A random identifier: 122 random bits from the OS generator, as hex.
pub fn new_id() -> String {
    uuid::Uuid::new_v4().simple().to_string()
}

/// A client for requests over HTTP that gives up after `limit`. It goes
/// through the proxy the environment names, like the way to the relay.
pub fn http_client(limit: Duration) -> reqwest::Result<reqwest::Client> {
    reqwest::Client::builder()
        .timeout(limit)
        .user_agent(format!("weft/{VERSION}"))
        .build()
}

/// Checks a peer's `Hello`. Returns why it is refused, or `None` to let it in.
pub fn refusal(protocol: u32, token: &str, expected: &str) -> Option<String> {
    wrong_protocol(protocol).or_else(|| (!same(token, expected)).then(|| "wrong token".to_string()))
}

/// Why a peer that speaks `protocol` is refused, or `None` when it speaks
/// this side's version.
pub fn wrong_protocol(protocol: u32) -> Option<String> {
    (protocol != PROTOCOL_VERSION).then(|| {
        format!(
            "protocol mismatch: this side speaks version {PROTOCOL_VERSION} (weft {VERSION}); \
             upgrade the older side"
        )
    })
}

/// Compares in constant time so a secret cannot be guessed byte by byte.
pub fn same(a: &str, b: &str) -> bool {
    let (a, b) = (a.as_bytes(), b.as_bytes());
    a.len() == b.len() && a.iter().zip(b).fold(0u8, |acc, (x, y)| acc | (x ^ y)) == 0
}

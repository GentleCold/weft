//! The Weft daemon: runs on every machine that hosts agents. It starts the
//! agent CLIs, turns what they do into session items, stores them and serves
//! them to clients. The hub tells it which bots and sessions exist. It finds
//! the hub, and clients find it, through the relay.

mod agent;
mod harness;
mod hub_link;
mod node;
mod search;
mod server;
mod session;
mod store;
mod terminal;
mod transfer;
mod uploads;
mod via;
mod workspace;
mod worktree;

use std::net::SocketAddr;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use anyhow::Context;
use clap::{Parser, Subcommand};
use serde::{Deserialize, Serialize};
use tokio::sync::mpsc;
use weft_common::relay::{self, Meeting};
use weft_common::VERSION;
use weft_proto::{Cli, DEFAULT_DAEMON_PORT};

#[derive(Parser)]
#[command(name = "weftd", version, about = "Weft daemon")]
struct Args {
    /// The relay the hub listens in, such as `relay.example.com`. Needed on
    /// the first run only; it is remembered afterwards.
    #[arg(long, env = "WEFT_RELAY")]
    relay: Option<String>,
    /// The hub's join token (`weft-hub token`). Needed on the first run only.
    #[arg(long, env = "WEFT_TOKEN", hide_env_values = true)]
    token: Option<String>,
    /// Where the daemon listens on this machine. Nothing connects here
    /// from outside: clients come through the relay, and their tunnels end
    /// at this address.
    #[arg(long, env = "WEFT_DAEMON_LISTEN", default_value_t = SocketAddr::from(([127, 0, 0, 1], DEFAULT_DAEMON_PORT)))]
    listen: SocketAddr,
    /// Name shown for this machine. Defaults to the host name.
    #[arg(long)]
    name: Option<String>,
    /// Where sessions and settings live. Defaults to `data` beside the
    /// program.
    #[arg(long, env = "WEFT_DATA_DIR")]
    data_dir: Option<PathBuf>,
    #[command(subcommand)]
    command: Option<Command>,
}

#[derive(Subcommand)]
enum Command {
    /// Replace the Weft programs in this program's directory, `weftd` and
    /// `weft-hub`, with those of the newest release, then exit.
    Update,
}

/// What the daemon remembers between runs, in `daemon.json`.
#[derive(Default, Clone, Serialize, Deserialize)]
#[serde(default)]
struct Saved {
    token: String,
    machine_id: String,
    /// The relay the hub and this machine listen in.
    relay: String,
}

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    weft_common::init_logging();
    let args = Args::parse();
    if let Some(Command::Update) = args.command {
        return weft_common::release::update().await;
    }
    let data_dir = weft_common::data_dir(args.data_dir)?;

    let saved_path = data_dir.join("daemon.json");
    let mut saved: Saved = match std::fs::read(&saved_path) {
        Ok(bytes) => serde_json::from_slice(&bytes)
            .with_context(|| format!("{} is damaged; fix or remove it", saved_path.display()))?,
        Err(_) => Saved::default(),
    };
    if let Some(token) = args.token {
        saved.token = token.trim().to_string();
    }
    if let Some(given) = args.relay {
        saved.relay = relay::address(&given)?;
    }
    if saved.machine_id.is_empty() {
        saved.machine_id = weft_common::new_id();
    }
    if saved.relay.is_empty() || saved.token.is_empty() {
        anyhow::bail!(
            "first run: pass --relay <address of the hub's relay> and \
             --token <token from `weft-hub token`>"
        );
    }
    save(&saved_path, &saved)?;

    let clis: Vec<Cli> = Cli::ALL
        .into_iter()
        .filter(|cli| which::which(cli.binary()).is_ok())
        .collect();
    if clis.is_empty() {
        tracing::warn!("none of claude, codex, agy is on PATH; bots cannot run on this machine");
    }
    let name = args
        .name
        .unwrap_or_else(|| gethostname::gethostname().to_string_lossy().into_owned());

    // Agents are told where an attached file lies, whatever directory they
    // work in.
    let uploads = uploads::Uploads::new(std::path::absolute(data_dir.join("uploads"))?);
    let store = store::Store::open(&data_dir.join("daemon.db"), uploads.clone())?;
    let (status_tx, status_rx) = mpsc::unbounded_channel();
    let meeting = Meeting::new(&saved.relay, &saved.token);
    let door = via::door::Door::new(meeting.clone(), saved.token.clone());
    tokio::spawn(harness::daily(data_dir.clone()));
    let node = node::Node::new(
        store,
        uploads,
        std::path::absolute(data_dir)?,
        door.address(args.listen),
        status_tx,
    );
    let node = Arc::new(node);
    // Whoever comes through the relay holds the token.
    let key = relay::psk(&saved.token);
    let identity = hub_link::Identity {
        meeting: meeting.clone(),
        token: saved.token.clone(),
        machine_id: saved.machine_id.clone(),
        name,
        clis,
    };
    tokio::spawn(hub_link::run(identity, node.clone(), status_rx));

    let router = server::router(Arc::new(server::Server {
        node,
        token: saved.token,
        door,
    }));
    tracing::info!("weftd {VERSION}");
    let keys = move || vec![key];
    weft_common::serve::serve(args.listen, router, meeting, saved.machine_id, keys).await
}

/// Writes `daemon.json`, readable by its owner only: it holds the token.
fn save(path: &Path, saved: &Saved) -> anyhow::Result<()> {
    let mut options = std::fs::OpenOptions::new();
    options.write(true).create(true).truncate(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let file = options
        .open(path)
        .with_context(|| format!("cannot write {}", path.display()))?;
    serde_json::to_writer_pretty(file, saved)?;
    Ok(())
}

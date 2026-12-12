//! The Weft daemon: runs on every machine that hosts agents. It starts the
//! agent CLIs, turns what they do into session items, stores them and serves
//! them to clients. The hub tells it which bots and sessions exist.

mod agent;
mod hub_link;
mod node;
mod server;
mod session;
mod store;
mod workspace;
mod worktree;

use std::net::SocketAddr;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use anyhow::Context;
use clap::Parser;
use serde::{Deserialize, Serialize};
use tokio::sync::mpsc;
use weft_common::VERSION;
use weft_proto::{Cli, DEFAULT_DAEMON_PORT, DEFAULT_HUB_PORT};

#[derive(Parser)]
#[command(name = "weftd", version, about = "Weft daemon")]
struct Args {
    /// Address of the hub, as `host` or `host:port`. Needed on the first run
    /// only; it is remembered afterwards.
    #[arg(long, env = "WEFT_HUB")]
    hub: Option<String>,
    /// The hub's join token (`weft-hub token`). Needed on the first run only.
    #[arg(long, env = "WEFT_TOKEN", hide_env_values = true)]
    token: Option<String>,
    /// Address clients connect to.
    #[arg(long, env = "WEFT_DAEMON_LISTEN", default_value_t = SocketAddr::from(([0, 0, 0, 0], DEFAULT_DAEMON_PORT)))]
    listen: SocketAddr,
    /// Name shown for this machine. Defaults to the host name.
    #[arg(long)]
    name: Option<String>,
    /// Address clients should use to reach this machine, when the one the
    /// hub sees is not it (for example behind NAT).
    #[arg(long)]
    host: Option<String>,
    /// Where sessions and settings live. Defaults to the user data directory.
    #[arg(long, env = "WEFT_DATA_DIR")]
    data_dir: Option<PathBuf>,
}

/// What the daemon remembers between runs, in `daemon.json`.
#[derive(Default, Serialize, Deserialize)]
struct Saved {
    hub: String,
    token: String,
    machine_id: String,
}

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    weft_common::init_logging();
    let args = Args::parse();
    let data_dir = weft_common::data_dir(args.data_dir)?;

    let saved_path = data_dir.join("daemon.json");
    let mut saved: Saved = match std::fs::read(&saved_path) {
        Ok(bytes) => serde_json::from_slice(&bytes)
            .with_context(|| format!("{} is damaged; fix or remove it", saved_path.display()))?,
        Err(_) => Saved::default(),
    };
    if let Some(hub) = args.hub {
        saved.hub = hub;
    }
    if let Some(token) = args.token {
        saved.token = token.trim().to_string();
    }
    if saved.machine_id.is_empty() {
        saved.machine_id = weft_common::new_id();
    }
    if saved.hub.is_empty() || saved.token.is_empty() {
        anyhow::bail!(
            "first run: pass --hub <host[:port]> and --token <token from `weft-hub token`>"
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

    let store = store::Store::open(&data_dir.join("daemon.db"))?;
    let (status_tx, status_rx) = mpsc::unbounded_channel();
    let node = Arc::new(node::Node::new(store, status_tx));
    let identity = hub_link::Identity {
        hub_url: hub_url(&saved.hub),
        token: saved.token.clone(),
        machine_id: saved.machine_id,
        name,
        host: args.host,
        port: args.listen.port(),
        clis,
    };
    tokio::spawn(hub_link::run(identity, node.clone(), status_rx));

    let app = server::router(Arc::new(server::Server {
        node,
        token: saved.token,
    }));
    let listener = tokio::net::TcpListener::bind(args.listen)
        .await
        .with_context(|| format!("cannot listen on {}", args.listen))?;
    tracing::info!("weftd {VERSION} listening on {}", args.listen);
    axum::serve(listener, app)
        .with_graceful_shutdown(async {
            let _ = tokio::signal::ctrl_c().await;
        })
        .await?;
    Ok(())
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

/// Turns `host`, `host:port` or a pasted URL into the hub's WebSocket URL.
fn hub_url(input: &str) -> String {
    let rest = input.trim().trim_end_matches('/');
    let rest = rest.strip_suffix("/ws").unwrap_or(rest);
    let rest = rest.split_once("://").map_or(rest, |(_, rest)| rest);
    if rest.contains(':') {
        format!("ws://{rest}/ws")
    } else {
        format!("ws://{rest}:{DEFAULT_HUB_PORT}/ws")
    }
}

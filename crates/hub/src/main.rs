//! The Weft hub: the single source of truth for machines, bots, sessions and
//! status. Clients and daemons each keep one WebSocket to it.

mod models;
mod push;
mod state;
mod store;

use std::net::SocketAddr;
use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

use anyhow::Context;
use axum::extract::ws::{Message, WebSocket, WebSocketUpgrade};
use axum::extract::{ConnectInfo, State};
use axum::response::Response;
use axum::routing::{any, get};
use axum::Router;
use clap::{Parser, Subcommand};
use tokio::sync::{broadcast, mpsc};
use weft_common::VERSION;
use weft_proto::{ClientToHub, DaemonToHub, HubToClient, HubToDaemon, Machine, DEFAULT_HUB_PORT};

use crate::state::Hub;

/// A peer gets this long to say hello.
const HELLO_LIMIT: Duration = Duration::from_secs(10);
/// A daemon pings every 20 seconds; a link silent for this long is dead.
const DAEMON_SILENCE_LIMIT: Duration = Duration::from_secs(60);

#[derive(Parser)]
#[command(name = "weft-hub", version, about = "Weft hub")]
struct Args {
    /// Address to listen on.
    #[arg(long, env = "WEFT_HUB_LISTEN", default_value_t = format!("0.0.0.0:{DEFAULT_HUB_PORT}"))]
    listen: String,
    /// Where the database and the token live. Defaults to the user data
    /// directory.
    #[arg(long, env = "WEFT_DATA_DIR")]
    data_dir: Option<PathBuf>,
    #[command(subcommand)]
    command: Option<Command>,
}

#[derive(Subcommand)]
enum Command {
    /// Print the token that clients and daemons use to join, then exit.
    Token,
}

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    weft_common::init_logging();
    let args = Args::parse();
    let data_dir = weft_common::data_dir(args.data_dir)?;
    let store = store::Store::open(&data_dir.join("hub.db"))?;
    let hub = Arc::new(Hub::load(store)?);

    if let Some(Command::Token) = args.command {
        println!("{}", hub.token());
        return Ok(());
    }

    let app = Router::new()
        .route("/ws", any(upgrade))
        .route("/health", get(|| async { "ok" }))
        .with_state(hub);
    let listener = tokio::net::TcpListener::bind(&args.listen)
        .await
        .with_context(|| format!("cannot listen on {}", args.listen))?;
    tracing::info!(
        "weft-hub {VERSION} listening on {}; run `weft-hub token` to get the join token",
        args.listen
    );
    axum::serve(
        listener,
        app.into_make_service_with_connect_info::<SocketAddr>(),
    )
    .with_graceful_shutdown(async {
        let _ = tokio::signal::ctrl_c().await;
    })
    .await?;
    Ok(())
}

async fn upgrade(
    ws: WebSocketUpgrade,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    State(hub): State<Arc<Hub>>,
) -> Response {
    ws.on_upgrade(move |socket| async move {
        if let Err(err) = serve(socket, peer, hub).await {
            tracing::debug!("connection from {peer} ended: {err:#}");
        }
    })
}

/// The first frame decides what the peer is: a client or a daemon. Both
/// `Hello` messages carry `protocol` and `token`, so they are checked before
/// the frame is parsed as either.
async fn serve(mut socket: WebSocket, peer: SocketAddr, hub: Arc<Hub>) -> anyhow::Result<()> {
    let first = match tokio::time::timeout(HELLO_LIMIT, socket.recv()).await {
        Ok(Some(Ok(Message::Text(text)))) => text,
        _ => return Ok(()),
    };
    let hello: serde_json::Value = serde_json::from_str(&first)?;
    let protocol = hello["protocol"]
        .as_u64()
        .and_then(|version| u32::try_from(version).ok())
        .unwrap_or(0);
    let token = hello["token"].as_str().unwrap_or("");
    if let Some(reason) = weft_common::refusal(protocol, token, hub.token()) {
        // Both rejection types serialize the same way.
        send(&mut socket, &HubToClient::Rejected { reason }).await?;
        return Ok(());
    }
    if hello.get("machine_id").is_some() {
        serve_daemon(socket, peer, hub, serde_json::from_value(hello)?).await
    } else {
        serve_client(socket, hub).await
    }
}

async fn serve_client(mut socket: WebSocket, hub: Arc<Hub>) -> anyhow::Result<()> {
    send(
        &mut socket,
        &HubToClient::Welcome {
            version: VERSION.to_string(),
        },
    )
    .await?;
    let (snapshot, mut changes) = hub.subscribe();
    send(&mut socket, &snapshot).await?;
    // What is meant for this client only: replies and notices.
    let (reply_tx, mut reply_rx) = mpsc::unbounded_channel::<HubToClient>();
    let client = hub.client_connected(reply_tx.clone());
    let result = async {
        loop {
            tokio::select! {
                frame = socket.recv() => {
                    let text = match frame {
                        Some(Ok(Message::Text(text))) => text,
                        Some(Ok(Message::Close(_))) | None | Some(Err(_)) => return Ok(()),
                        Some(Ok(_)) => continue,
                    };
                    match serde_json::from_str::<ClientToHub>(&text) {
                        Ok(msg) => hub.handle_client(client, msg, &reply_tx),
                        Err(err) => {
                            let _ = reply_tx.send(HubToClient::Error { text: format!("bad message: {err}") });
                        }
                    }
                }
                change = changes.recv() => match change {
                    Ok(msg) => send(&mut socket, &*msg).await?,
                    // This client fell behind; a fresh snapshot brings it level.
                    Err(broadcast::error::RecvError::Lagged(_)) => {
                        let (snapshot, fresh) = hub.subscribe();
                        changes = fresh;
                        send(&mut socket, &snapshot).await?;
                    }
                    Err(broadcast::error::RecvError::Closed) => return Ok(()),
                },
                Some(msg) = reply_rx.recv() => send(&mut socket, &msg).await?,
            }
        }
    }
    .await;
    hub.client_disconnected(client);
    result
}

async fn serve_daemon(
    mut socket: WebSocket,
    peer: SocketAddr,
    hub: Arc<Hub>,
    hello: DaemonToHub,
) -> anyhow::Result<()> {
    let DaemonToHub::Hello {
        machine_id,
        name,
        os,
        host,
        port,
        clis,
        version,
        ..
    } = hello
    else {
        return Ok(());
    };
    send(
        &mut socket,
        &HubToDaemon::Welcome {
            version: VERSION.to_string(),
        },
    )
    .await?;
    // A daemon on the hub's own host is reached through the hub's address.
    let host = host.or_else(|| (!peer.ip().is_loopback()).then(|| peer.ip().to_string()));
    let machine = Machine {
        id: machine_id.clone(),
        name,
        os,
        host,
        port,
        clis,
        version,
        online: true,
    };
    let (tx, mut rx) = mpsc::unbounded_channel::<HubToDaemon>();
    let link = hub.daemon_connected(machine, tx);
    tracing::info!("daemon {machine_id} connected from {peer}");
    let result = async {
        loop {
            tokio::select! {
                _ = tokio::time::sleep(DAEMON_SILENCE_LIMIT) => {
                    anyhow::bail!("daemon {machine_id} went silent");
                }
                frame = socket.recv() => {
                    let text = match frame {
                        Some(Ok(Message::Text(text))) => text,
                        Some(Ok(Message::Close(_))) | None | Some(Err(_)) => return Ok(()),
                        Some(Ok(_)) => continue,
                    };
                    match serde_json::from_str(&text) {
                        Ok(DaemonToHub::SessionStatus { id, state, title }) => {
                            hub.session_status(&machine_id, &id, state, title);
                        }
                        Ok(DaemonToHub::WorktreeMade { request_id, cwd, error }) => {
                            hub.worktree_made(&machine_id, &request_id, cwd, error);
                        }
                        Ok(DaemonToHub::SessionCopied { request_id, error }) => {
                            hub.session_copied(&machine_id, &request_id, error);
                        }
                        _ => {}
                    }
                }
                Some(msg) = rx.recv() => send(&mut socket, &msg).await?,
            }
        }
    }
    .await;
    hub.daemon_disconnected(&machine_id, link);
    tracing::info!("daemon {machine_id} disconnected");
    result
}

async fn send<T: serde::Serialize>(socket: &mut WebSocket, msg: &T) -> anyhow::Result<()> {
    socket
        .send(Message::Text(serde_json::to_string(msg)?.into()))
        .await?;
    Ok(())
}

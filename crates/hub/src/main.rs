//! The Weft hub: the single source of truth for machines, bots, sessions and
//! status. Clients and daemons each keep one connection to it, a tunnel
//! through the relay that ends at the hub's own listener on this machine.

mod models;
mod pairing;
mod push;
mod state;
mod store;

use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

use anyhow::Context;
use axum::extract::ws::{Message, WebSocket, WebSocketUpgrade};
use axum::extract::State;
use axum::response::Response;
use axum::routing::{any, get};
use axum::Router;
use clap::{Parser, Subcommand};
use tokio::sync::{broadcast, mpsc};
use weft_common::relay::{self, Meeting};
use weft_common::VERSION;
use weft_proto::{
    ClientToHub, DaemonToHub, HubToClient, HubToDaemon, Machine, DEFAULT_HUB_PORT, PROTOCOL_VERSION,
};

use crate::state::Hub;
use crate::store::SETTINGS;

/// A peer gets this long to say hello.
const HELLO_LIMIT: Duration = Duration::from_secs(10);
/// A daemon pings every 20 seconds; a link silent for this long is dead.
const DAEMON_SILENCE_LIMIT: Duration = Duration::from_secs(60);
/// A device that showed a bad pairing code waits this long to hear so,
/// which makes guessing codes slow.
const BAD_CODE_WAIT: Duration = Duration::from_secs(1);

#[derive(Parser)]
#[command(name = "weft-hub", version, about = "Weft hub")]
struct Args {
    /// Where the hub listens on this machine. Nothing connects here from
    /// outside: devices and machines come through the relay, and their
    /// tunnels end at this address.
    #[arg(long, env = "WEFT_HUB_LISTEN", default_value_t = format!("127.0.0.1:{DEFAULT_HUB_PORT}"))]
    listen: String,
    /// Where the database and the token live. Defaults to the user data
    /// directory.
    #[arg(long, env = "WEFT_DATA_DIR")]
    data_dir: Option<PathBuf>,
    /// The relay this hub listens in, where devices and machines find it:
    /// the address of a deployed `relay/`, such as `relay.example.com`.
    /// Needed on the first run only; it is remembered afterwards.
    #[arg(long, env = "WEFT_RELAY")]
    relay: Option<String>,
    #[command(subcommand)]
    command: Option<Command>,
}

#[derive(Subcommand)]
enum Command {
    /// Print the token that daemons use to join, then exit.
    Token {
        /// Replace the token with a new one first, which shuts out every
        /// daemon and device that holds the old one, a lost device among
        /// them.
        #[arg(long)]
        new: bool,
    },
    /// Print a pairing code, as text and as a QR code, that lets one more
    /// device join, then exit.
    Pair,
    /// Replace the Weft programs in this program's directory, `weft-hub`
    /// and `weftd`, with those of the newest release, then exit.
    Update,
}

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    weft_common::init_logging();
    let args = Args::parse();
    if let Some(Command::Update) = args.command {
        return weft_common::release::update().await;
    }
    let data_dir = weft_common::data_dir(args.data_dir)?;
    let store = store::Store::open(&data_dir.join("hub.db"))?;
    // The relay is chosen where the hub is started; the other commands
    // read what it remembered.
    if let (Some(given), None) = (&args.relay, &args.command) {
        store.put_now(SETTINGS, "relay", &relay::address(given)?)?;
    }
    if let Some(Command::Token { new: true }) = args.command {
        state::new_token(&store)?;
        eprintln!(
            "This is a new token. Restart the hub, then join every daemon again with \
             `weftd --token <token>` and pair every device again."
        );
    }
    let hub = Arc::new(Hub::load(store.clone())?);

    match args.command {
        Some(Command::Token { .. }) => {
            println!("{}", hub.token());
            return Ok(());
        }
        Some(Command::Pair) => return print_pairing(&store, hub.meeting()?),
        Some(Command::Update) | None => {}
    }
    let meeting = hub.meeting()?.clone();

    let app = Router::new()
        .route("/ws", any(upgrade))
        .route("/health", get(|| async { "ok" }))
        .with_state(hub.clone());
    let listener = tokio::net::TcpListener::bind(&args.listen)
        .await
        .with_context(|| format!("cannot listen on {}", args.listen))?;
    tracing::info!(
        "weft-hub {VERSION} listening in the relay at {}; run `weft-hub pair` to add a device",
        meeting.relay
    );
    // Whoever comes through the relay holds the token, or the secret of a
    // pairing code that is out.
    let token_key = relay::psk(hub.token());
    let keys = move || {
        let mut keys = vec![token_key];
        keys.extend(pairing::tunnel_keys(&store));
        keys
    };
    let local = relay::local_url(listener.local_addr()?);
    tokio::spawn(relay::listen(
        meeting,
        relay::HUB_NODE.to_string(),
        local,
        keys,
    ));
    axum::serve(listener, app)
        .with_graceful_shutdown(async {
            let _ = tokio::signal::ctrl_c().await;
        })
        .await?;
    Ok(())
}

/// Makes a pairing code and prints it.
fn print_pairing(store: &store::Store, meeting: &Meeting) -> anyhow::Result<()> {
    let code = pairing::create(store, meeting)?;
    println!("{}", pairing::qr_text(&code)?);
    println!("Pairing code: {code}");
    println!(
        "It leads to this hub through the relay at {}. Scan it in the Weft app or paste it \
         there; it works once, within {} minutes.",
        meeting.relay,
        pairing::LIFETIME / 60
    );
    Ok(())
}

async fn upgrade(ws: WebSocketUpgrade, State(hub): State<Arc<Hub>>) -> Response {
    ws.on_upgrade(move |socket| async move {
        if let Err(err) = serve(socket, hub).await {
            tracing::debug!("a connection ended: {err:#}");
        }
    })
}

/// The first frame decides what the peer is: a device that wants to pair, a
/// client or a daemon. Both `Hello` messages carry `protocol` and `token`,
/// so they are checked before the frame is parsed as either.
async fn serve(mut socket: WebSocket, hub: Arc<Hub>) -> anyhow::Result<()> {
    let first = match tokio::time::timeout(HELLO_LIMIT, socket.recv()).await {
        Ok(Some(Ok(Message::Text(text)))) => text,
        _ => return Ok(()),
    };
    let hello: serde_json::Value = serde_json::from_str(&first)?;
    let protocol = hello["protocol"]
        .as_u64()
        .and_then(|version| u32::try_from(version).ok())
        .unwrap_or(0);
    if hello["type"] == "pair" {
        let secret = hello["code"].as_str().unwrap_or("").to_string();
        return pair_device(socket, hub, protocol, secret).await;
    }
    let token = hello["token"].as_str().unwrap_or("");
    if let Some(reason) = weft_common::refusal(protocol, token, hub.token()) {
        // Both rejection types serialize the same way.
        send(&mut socket, &HubToClient::Rejected { reason }).await?;
        return Ok(());
    }
    if hello.get("machine_id").is_some() {
        serve_daemon(socket, hub, serde_json::from_value(hello)?).await
    } else {
        serve_client(socket, hub).await
    }
}

/// Hands the token to a device that shows the secret of a pairing code.
async fn pair_device(
    mut socket: WebSocket,
    hub: Arc<Hub>,
    protocol: u32,
    secret: String,
) -> anyhow::Result<()> {
    let reason = if protocol != PROTOCOL_VERSION {
        weft_common::refusal(protocol, "", "")
    } else if hub.redeem_pairing(secret).await {
        None
    } else {
        tokio::time::sleep(BAD_CODE_WAIT).await;
        Some("this pairing code was used already or has run out; make a new one".to_string())
    };
    let answer = match reason {
        Some(reason) => HubToClient::Rejected { reason },
        None => HubToClient::Paired {
            token: hub.token().to_string(),
        },
    };
    send(&mut socket, &answer).await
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
    if let Some(release) = hub.release() {
        send(&mut socket, &release).await?;
    }
    hub.look_for_release();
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
    hub: Arc<Hub>,
    hello: DaemonToHub,
) -> anyhow::Result<()> {
    let DaemonToHub::Hello {
        machine_id,
        name,
        os,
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
    let machine = Machine {
        id: machine_id.clone(),
        name,
        os,
        clis,
        version,
        online: true,
    };
    let (tx, mut rx) = mpsc::unbounded_channel::<HubToDaemon>();
    let link = hub.daemon_connected(machine, tx);
    tracing::info!("daemon {machine_id} connected");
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

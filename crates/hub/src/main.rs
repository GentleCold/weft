//! The Weft hub: the single source of truth for machines, bots, sessions and
//! status. Clients and daemons each keep one WebSocket to it.

mod models;
mod pairing;
mod push;
mod state;
mod store;

use std::net::{IpAddr, Ipv4Addr, SocketAddr, UdpSocket};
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
    /// Address to listen on.
    #[arg(long, env = "WEFT_HUB_LISTEN", default_value_t = format!("0.0.0.0:{DEFAULT_HUB_PORT}"))]
    listen: String,
    /// Where the database and the token live. Defaults to the user data
    /// directory.
    #[arg(long, env = "WEFT_DATA_DIR")]
    data_dir: Option<PathBuf>,
    /// A relay to listen in as well, for devices and machines that cannot
    /// reach this hub directly: the address of a deployed `relay/`, such as
    /// `relay.example.com`. Remembered afterwards; an empty one forgets it.
    #[arg(long, env = "WEFT_RELAY")]
    relay: Option<String>,
    #[command(subcommand)]
    command: Option<Command>,
}

#[derive(Subcommand)]
enum Command {
    /// Print the token that daemons use to join, then exit.
    Token,
    /// Print a pairing code, as text and as a QR code, that lets one more
    /// device join, then exit.
    Pair {
        /// Where devices reach this hub: HOST or HOST:PORT. Defaults to
        /// this machine's address on its network and the port the hub
        /// listens on.
        #[arg(long)]
        address: Option<String>,
    },
}

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    weft_common::init_logging();
    let args = Args::parse();
    let data_dir = weft_common::data_dir(args.data_dir)?;
    let store = store::Store::open(&data_dir.join("hub.db"))?;
    // The relay is chosen where the hub is started; the other commands
    // read what it remembered.
    if let (Some(given), None) = (&args.relay, &args.command) {
        if given.trim().is_empty() {
            store.take::<String>(SETTINGS, "relay")?;
        } else {
            store.put_now(SETTINGS, "relay", &relay::address(given)?)?;
        }
    }
    let hub = Arc::new(Hub::load(store.clone())?);

    match args.command {
        Some(Command::Token) => {
            println!("{}", hub.token());
            return Ok(());
        }
        Some(Command::Pair { address }) => {
            return print_pairing(&store, address, &args.listen, hub.meeting())
        }
        None => {}
    }

    let app = Router::new()
        .route("/ws", any(upgrade))
        .route("/health", get(|| async { "ok" }))
        .with_state(hub.clone());
    let listener = tokio::net::TcpListener::bind(&args.listen)
        .await
        .with_context(|| format!("cannot listen on {}", args.listen))?;
    tracing::info!(
        "weft-hub {VERSION} listening on {}; run `weft-hub pair` to add a device",
        args.listen
    );
    if let Some(meeting) = hub.meeting() {
        // Whoever comes through the relay holds the token, or the secret of
        // a pairing code that is out.
        let token_key = relay::psk(hub.token());
        let keys = move || {
            let mut keys = vec![token_key];
            keys.extend(pairing::tunnel_keys(&store));
            keys
        };
        let local = relay::local_url(listener.local_addr()?);
        tokio::spawn(relay::listen(
            meeting.clone(),
            relay::HUB_NODE.to_string(),
            local,
            keys,
        ));
    }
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

/// Makes a pairing code for the hub at `address`, or at this machine's own
/// address and the port of `listen`, and prints it.
fn print_pairing(
    store: &store::Store,
    address: Option<String>,
    listen: &str,
    meeting: Option<&Meeting>,
) -> anyhow::Result<()> {
    let listen_port = listen.rsplit(':').next().and_then(|port| port.parse().ok());
    // The addresses this machine has besides the one the code leads to.
    let mut others: Vec<String> = Vec::new();
    let (host, port) = match address.as_deref().map(|given| given.rsplit_once(':')) {
        Some(Some((host, port))) => (
            host.to_string(),
            port.parse().context("the port is not a number")?,
        ),
        Some(None) => (
            address.unwrap_or_default(),
            listen_port.unwrap_or(DEFAULT_HUB_PORT),
        ),
        None => {
            let mut found = own_addresses().into_iter();
            let first = found
                .next()
                .context("cannot tell this machine's address; pass --address")?;
            others = found.map(|ip| ip.to_string()).collect();
            (first.to_string(), listen_port.unwrap_or(DEFAULT_HUB_PORT))
        }
    };
    let code = pairing::create(store, &host, port, meeting)?;
    println!("{}", pairing::qr_text(&code)?);
    println!("Pairing code: {code}");
    let through = match meeting {
        Some(meeting) => format!(", and through the relay at {}", meeting.relay),
        None => String::new(),
    };
    println!(
        "It leads to the hub at {host}:{port}{through}. Scan it in the Weft app or type it \
         there; it works once, within {} minutes.",
        pairing::LIFETIME / 60
    );
    if !others.is_empty() {
        println!(
            "This machine also has {}. If devices reach it by one of these, or by a name, \
             pass --address <host[:port]>.",
            others.join(", ")
        );
    }
    Ok(())
}

/// The addresses other devices may reach this machine at, the likeliest
/// first: the one its traffic leaves by, then a private network, then a
/// tailnet, then the rest. Left out are the addresses nothing outside this
/// machine reaches: loopback, link-local, the bridges of containers and
/// virtual machines, and the range a proxy's virtual interface takes
/// (198.18.0.0/15).
fn own_addresses() -> Vec<Ipv4Addr> {
    let reachable = |ip: &Ipv4Addr| {
        !(ip.is_loopback() || ip.is_link_local() || ip.is_unspecified() || is_benchmark(ip))
    };
    let mut found: Vec<(u8, Ipv4Addr)> = Vec::new();
    if let Some(ip) = route_address().filter(reachable) {
        found.push((0, ip));
    }
    for interface in if_addrs::get_if_addrs().unwrap_or_default() {
        let IpAddr::V4(ip) = interface.ip() else {
            continue;
        };
        let usable = interface.is_oper_up() && !is_bridge(&interface.name) && reachable(&ip);
        if !usable || found.iter().any(|(_, known)| *known == ip) {
            continue;
        }
        let rank = if ip.is_private() {
            1
        } else if is_tailnet(&ip) {
            2
        } else {
            3
        };
        found.push((rank, ip));
    }
    found.sort_by_key(|(rank, _)| *rank);
    found.into_iter().map(|(_, ip)| ip).collect()
}

/// The address this machine's traffic leaves by. Nothing is sent:
/// connecting a UDP socket only picks the route.
fn route_address() -> Option<Ipv4Addr> {
    let socket = UdpSocket::bind("0.0.0.0:0").ok()?;
    socket.connect("192.0.2.1:9").ok()?;
    match socket.local_addr().ok()?.ip() {
        IpAddr::V4(ip) => Some(ip),
        IpAddr::V6(_) => None,
    }
}

/// 198.18.0.0/15, set aside for benchmarks; proxies in TUN mode give their
/// virtual interface an address from it.
fn is_benchmark(ip: &Ipv4Addr) -> bool {
    let [a, b, ..] = ip.octets();
    a == 198 && (b == 18 || b == 19)
}

/// 100.64.0.0/10, the shared range Tailscale hands its addresses out of.
fn is_tailnet(ip: &Ipv4Addr) -> bool {
    let [a, b, ..] = ip.octets();
    a == 100 && (64..128).contains(&b)
}

/// Whether an interface of this name is a bridge to containers or virtual
/// machines on this machine, which other devices do not reach.
fn is_bridge(name: &str) -> bool {
    let name = name.to_ascii_lowercase();
    [
        "docker",
        "br-",
        "veth",
        "virbr",
        "vmnet",
        "vboxnet",
        "vethernet",
        "lxc",
        "cni",
        "podman",
    ]
    .iter()
    .any(|prefix| name.starts_with(prefix))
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

/// The first frame decides what the peer is: a device that wants to pair, a
/// client or a daemon. Both `Hello` messages carry `protocol` and `token`,
/// so they are checked before the frame is parsed as either.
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
        serve_daemon(socket, peer, hub, serde_json::from_value(hello)?).await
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
            relay: hub.meeting().map(|meeting| meeting.relay.clone()),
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
        relayed,
        ..
    } = hello
    else {
        return Ok(());
    };
    send(
        &mut socket,
        &HubToDaemon::Welcome {
            version: VERSION.to_string(),
            relay: hub.meeting().map(|meeting| meeting.relay.clone()),
        },
    )
    .await?;
    // A daemon on the hub's own host is reached through the hub's address.
    // One that came through the relay showed no address of its own: the
    // peer is this hub's end of the tunnel.
    let seen = (!relayed && !peer.ip().is_loopback()).then(|| peer.ip().to_string());
    let host = host.or(seen);
    let machine = Machine {
        id: machine_id.clone(),
        name,
        os,
        host,
        port,
        clis,
        version,
        online: true,
        relayed,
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

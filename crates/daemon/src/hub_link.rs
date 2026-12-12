//! The daemon's connection to the hub: announces this machine, receives its
//! configuration and reports session status. Reconnects forever. The
//! connection is the daemon's own when the hub can be reached, and a tunnel
//! through the relay when it cannot.

use std::collections::HashMap;
use std::sync::Arc;
use std::time::Duration;

use anyhow::Context;
use futures_util::{SinkExt, StreamExt};
use tokio::net::TcpStream;
use tokio::sync::{mpsc, watch};
use tokio::time::Instant;
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::{MaybeTlsStream, WebSocketStream};
use weft_common::relay::{self, Heard, Meeting, Tunnel};
use weft_common::VERSION;
use weft_proto::{Cli, DaemonToHub, HubToDaemon, SessionState, PROTOCOL_VERSION};

use crate::node::Node;
use crate::session::Status;
use crate::workspace;
use crate::worktree;

const PING_EVERY: Duration = Duration::from_secs(20);
/// The hub answers every ping, so this much silence means the link is dead.
const SILENCE_LIMIT: Duration = Duration::from_secs(60);
const RETRY_MAX: Duration = Duration::from_secs(30);
const CONNECT_LIMIT: Duration = Duration::from_secs(10);
/// How long the hub gets to answer directly when there is a relay to try
/// after it.
const DIRECT_LIMIT: Duration = Duration::from_secs(4);

/// What this machine tells the hub about itself, and where it finds it.
pub struct Identity {
    /// `ws://host:port/ws`, for a machine that knows an address of the hub.
    pub hub_url: Option<String>,
    /// The relay the hub listens in, when this machine knows of one. The
    /// hub's word on it is written here.
    pub relay: watch::Sender<Option<String>>,
    pub token: String,
    pub machine_id: String,
    pub name: String,
    pub host: Option<String>,
    pub port: u16,
    pub clis: Vec<Cli>,
}

/// Runs until the process ends.
pub async fn run(identity: Identity, node: Arc<Node>, mut status: mpsc::UnboundedReceiver<Status>) {
    // The last status of every session that reported one, replayed on each
    // connect because the hub may have missed changes or restarted.
    let mut last: HashMap<String, Status> = HashMap::new();
    let mut retry = Duration::from_secs(1);
    loop {
        let started = Instant::now();
        if let Err(err) = connection(&identity, &node, &mut status, &mut last).await {
            tracing::warn!("hub link lost: {err:#}");
        }
        // A connection that held for a while earns a quick retry.
        if started.elapsed() > RETRY_MAX {
            retry = Duration::from_secs(1);
        }
        let wake = Instant::now() + retry;
        retry = (retry * 2).min(RETRY_MAX);
        loop {
            tokio::select! {
                _ = tokio::time::sleep_until(wake) => break,
                Some(report) = status.recv() => {
                    last.insert(report.id.clone(), report);
                }
            }
        }
    }
}

async fn connection(
    identity: &Identity,
    node: &Arc<Node>,
    status: &mut mpsc::UnboundedReceiver<Status>,
    last: &mut HashMap<String, Status>,
) -> anyhow::Result<()> {
    let mut wire = open(identity).await?;
    let hello = DaemonToHub::Hello {
        protocol: PROTOCOL_VERSION,
        token: identity.token.clone(),
        machine_id: identity.machine_id.clone(),
        name: identity.name.clone(),
        os: std::env::consts::OS.to_string(),
        host: identity.host.clone(),
        port: identity.port,
        clis: identity.clis.clone(),
        version: VERSION.to_string(),
        relayed: matches!(wire, Wire::Relayed(_)),
    };
    wire.send(frame(&hello)?).await?;

    // Status goes out only after the first configuration: the hub ignores
    // reports for sessions it has not assigned to this machine.
    let mut synced = false;
    // Answers to the hub's requests, from the tasks that work on them.
    let (answer, mut answers) = mpsc::unbounded_channel::<DaemonToHub>();
    let mut heard = Instant::now();
    let mut ping = tokio::time::interval(PING_EVERY);
    loop {
        tokio::select! {
            incoming = wire.recv() => {
                let incoming = incoming?;
                heard = Instant::now();
                let Some(text) = incoming else {
                    continue;
                };
                match serde_json::from_str::<HubToDaemon>(&text) {
                    Ok(HubToDaemon::Welcome { version, relay }) => {
                        tracing::info!("connected to the hub {} (weft {version})", wire.route(identity));
                        // The hub says where it and its machines listen.
                        if let Some(relay) = relay {
                            identity.relay.send_if_modified(|known| {
                                let moved = known.as_ref() != Some(&relay);
                                if moved {
                                    *known = Some(relay);
                                }
                                moved
                            });
                        }
                    }
                    Ok(HubToDaemon::Rejected { reason }) => anyhow::bail!("the hub refused: {reason}"),
                    Ok(HubToDaemon::Config { bots, sessions, provider }) => {
                        node.apply_config(bots, sessions, provider);
                        if synced {
                            continue;
                        }
                        synced = true;
                        while let Ok(report) = status.try_recv() {
                            last.insert(report.id.clone(), report);
                        }
                        let ids = node.session_ids();
                        last.retain(|id, _| ids.contains(id));
                        for id in ids {
                            // A session that has not reported is not running.
                            let report = match last.get(&id) {
                                Some(report) => status_frame(report)?,
                                None => frame(&DaemonToHub::SessionStatus {
                                    id,
                                    state: SessionState::Idle,
                                    title: None,
                                })?,
                            };
                            wire.send(report).await?;
                        }
                    }
                    Ok(HubToDaemon::MakeWorktree { request_id, cwd, branch }) => {
                        // A checkout takes a while; the link keeps serving.
                        let answer = answer.clone();
                        tokio::spawn(async move {
                            let made = worktree::make(&workspace::expand_home(&cwd), &branch).await;
                            let (cwd, error) = match made {
                                Ok(cwd) => (Some(cwd), None),
                                Err(error) => (None, Some(error)),
                            };
                            let _ = answer.send(DaemonToHub::WorktreeMade { request_id, cwd, error });
                        });
                    }
                    Ok(HubToDaemon::CopySession { request_id, source, target }) => {
                        // The copy waits for the disk; the link keeps serving.
                        let (node, answer) = (node.clone(), answer.clone());
                        tokio::spawn(async move {
                            let error = node.copy(&source, &target).await.err();
                            let _ = answer.send(DaemonToHub::SessionCopied { request_id, error });
                        });
                    }
                    Err(err) => tracing::debug!("ignored a hub message: {err}"),
                }
            }
            Some(made) = answers.recv() => wire.send(frame(&made)?).await?,
            Some(report) = status.recv() => {
                if synced {
                    wire.send(status_frame(&report)?).await?;
                }
                last.insert(report.id.clone(), report);
            }
            _ = ping.tick() => {
                if heard.elapsed() > SILENCE_LIMIT {
                    anyhow::bail!("the hub went silent");
                }
                wire.ping().await?;
            }
        }
    }
}

/// The connection to the hub: the daemon's own, or a tunnel through the
/// relay.
enum Wire {
    Direct(Box<WebSocketStream<MaybeTlsStream<TcpStream>>>),
    Relayed(Box<Tunnel>),
}

impl Wire {
    async fn send(&mut self, text: String) -> anyhow::Result<()> {
        match self {
            Wire::Direct(socket) => socket.send(Message::text(text)).await?,
            Wire::Relayed(tunnel) => tunnel.send(&text).await?,
        }
        Ok(())
    }

    /// Asks the hub for a sign of life.
    async fn ping(&mut self) -> anyhow::Result<()> {
        match self {
            Wire::Direct(socket) => socket.send(Message::Ping(Default::default())).await?,
            Wire::Relayed(tunnel) => tunnel.ping().await?,
        }
        Ok(())
    }

    /// The hub's next message, or `None` for a sign of life that is not
    /// one. Fails when the connection is over. Safe to drop while it waits.
    async fn recv(&mut self) -> anyhow::Result<Option<String>> {
        let closed = "the hub closed the connection";
        match self {
            Wire::Direct(socket) => match socket.next().await.context(closed)?? {
                Message::Text(text) => Ok(Some(text.as_str().to_string())),
                Message::Close(_) => anyhow::bail!(closed),
                _ => Ok(None),
            },
            Wire::Relayed(tunnel) => match tunnel.recv().await?.context(closed)? {
                Heard::Text(text) => Ok(Some(text)),
                Heard::Ping => tunnel.pong().await.map(|()| None),
                Heard::Pong => Ok(None),
            },
        }
    }

    /// How this connection reaches the hub, for the log.
    fn route(&self, identity: &Identity) -> String {
        match self {
            Wire::Direct(_) => format!("at {}", identity.hub_url.as_deref().unwrap_or_default()),
            Wire::Relayed(_) => "through the relay".to_string(),
        }
    }
}

/// Reaches the hub: directly when it answers at its address, else through
/// the relay.
async fn open(identity: &Identity) -> anyhow::Result<Wire> {
    let relay = identity.relay.borrow().clone();
    // Why the hub was not reached at its address, when it has one.
    let direct = match &identity.hub_url {
        Some(url) => {
            let limit = if relay.is_some() {
                DIRECT_LIMIT
            } else {
                CONNECT_LIMIT
            };
            match tokio::time::timeout(limit, tokio_tungstenite::connect_async(url.as_str())).await
            {
                Ok(Ok((socket, _))) => return Ok(Wire::Direct(Box::new(socket))),
                Ok(Err(err)) => Some(format!("cannot reach the hub at {url}: {err}")),
                Err(_) => Some(format!("the hub at {url} did not answer")),
            }
        }
        None => None,
    };
    let Some(relay) = relay else {
        anyhow::bail!(direct.unwrap_or_default());
    };
    let meeting = Meeting::new(&relay, &identity.token);
    let tunnel = relay::dial(&meeting, relay::HUB_NODE, &relay::psk(&identity.token))
        .await
        .with_context(|| match direct {
            Some(direct) => format!("{direct}; nor through the relay at {relay}"),
            None => format!("cannot reach the hub through the relay at {relay}"),
        })?;
    Ok(Wire::Relayed(Box::new(tunnel)))
}

fn status_frame(report: &Status) -> anyhow::Result<String> {
    frame(&DaemonToHub::SessionStatus {
        id: report.id.clone(),
        state: report.state,
        title: report.title.clone(),
    })
}

fn frame(message: &DaemonToHub) -> anyhow::Result<String> {
    Ok(serde_json::to_string(message)?)
}

//! The daemon's connection to the hub: announces this machine, receives its
//! configuration and reports session status. Reconnects forever.

use std::collections::HashMap;
use std::sync::Arc;
use std::time::Duration;

use anyhow::Context;
use futures_util::{SinkExt, StreamExt};
use tokio::sync::mpsc;
use tokio::time::Instant;
use tokio_tungstenite::tungstenite::Message;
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

/// What this machine tells the hub about itself.
pub struct Identity {
    /// `ws://host:port/ws`
    pub hub_url: String,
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
    let connect = tokio_tungstenite::connect_async(identity.hub_url.as_str());
    let (socket, _) = tokio::time::timeout(CONNECT_LIMIT, connect)
        .await
        .context("the hub did not answer")?
        .with_context(|| format!("cannot reach the hub at {}", identity.hub_url))?;
    let (mut sink, mut stream) = socket.split();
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
    };
    sink.send(frame(&hello)?).await?;

    // Status goes out only after the first configuration: the hub ignores
    // reports for sessions it has not assigned to this machine.
    let mut synced = false;
    // Answers to the hub's requests, from the tasks that work on them.
    let (answer, mut answers) = mpsc::unbounded_channel::<DaemonToHub>();
    let mut heard = Instant::now();
    let mut ping = tokio::time::interval(PING_EVERY);
    loop {
        tokio::select! {
            incoming = stream.next() => {
                let incoming = incoming.context("the hub closed the connection")??;
                heard = Instant::now();
                let text = match incoming {
                    Message::Text(text) => text,
                    Message::Close(_) => anyhow::bail!("the hub closed the connection"),
                    _ => continue,
                };
                match serde_json::from_str::<HubToDaemon>(text.as_str()) {
                    Ok(HubToDaemon::Welcome { version }) => {
                        tracing::info!("connected to hub {} (weft {version})", identity.hub_url);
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
                            sink.send(report).await?;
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
            Some(made) = answers.recv() => sink.send(frame(&made)?).await?,
            Some(report) = status.recv() => {
                if synced {
                    sink.send(status_frame(&report)?).await?;
                }
                last.insert(report.id.clone(), report);
            }
            _ = ping.tick() => {
                if heard.elapsed() > SILENCE_LIMIT {
                    anyhow::bail!("the hub went silent");
                }
                sink.send(Message::Ping(Default::default())).await?;
            }
        }
    }
}

fn status_frame(report: &Status) -> anyhow::Result<Message> {
    frame(&DaemonToHub::SessionStatus {
        id: report.id.clone(),
        state: report.state,
        title: report.title.clone(),
    })
}

fn frame(message: &DaemonToHub) -> anyhow::Result<Message> {
    Ok(Message::text(serde_json::to_string(message)?))
}

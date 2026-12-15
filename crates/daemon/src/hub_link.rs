//! The daemon's connection to the hub, a tunnel through the relay:
//! announces this machine, receives its configuration and reports session
//! status. Reconnects forever.

use std::collections::{HashMap, VecDeque};
use std::sync::Arc;
use std::time::Duration;

use anyhow::Context;
use tokio::sync::mpsc;
use tokio::time::Instant;
use weft_common::relay::{self, Heard, Meeting, Tunnel};
use weft_common::VERSION;
use weft_proto::{Cli, DaemonToHub, HubToDaemon, SessionState, PROTOCOL_VERSION};

use crate::node::Node;
use crate::session::Status;
use crate::worktree;

const PING_EVERY: Duration = Duration::from_secs(20);
/// The hub answers every ping, so this much silence means the link is dead.
const SILENCE_LIMIT: Duration = Duration::from_secs(60);
const RETRY_MAX: Duration = Duration::from_secs(30);

/// What this machine tells the hub about itself, and where it finds it.
pub struct Identity {
    pub dedicated: bool,
    /// The relay the hub listens in and its room there.
    pub meeting: Meeting,
    pub access: crate::access::Access,
    pub token: String,
    pub machine_id: String,
    pub name: String,
    pub clis: Vec<Cli>,
}

// Long operations finish independently of a particular control socket.
// The Hub deduplicates results by its random request id.
struct Answers {
    send: mpsc::UnboundedSender<DaemonToHub>,
    receive: mpsc::UnboundedReceiver<DaemonToHub>,
    recent: VecDeque<(Instant, String)>,
}

/// Runs until the process ends.
pub async fn run(
    identity: Identity,
    node: Arc<Node>,
    mut status: mpsc::UnboundedReceiver<Status>,
    local: String,
) {
    // The last status of every session that reported one, replayed on each
    // connect because the hub may have missed changes or restarted.
    let mut last: HashMap<String, Status> = HashMap::new();
    let (send, receive) = mpsc::unbounded_channel();
    let mut answers = Answers {
        send,
        receive,
        recent: VecDeque::new(),
    };
    let mut retry = Duration::from_secs(1);
    loop {
        let started = Instant::now();
        if let Err(err) = connection(
            &identity,
            &node,
            &mut status,
            &mut last,
            &mut answers,
            &local,
        )
        .await
        {
            tracing::warn!("hub link lost: {err:#}");
        }
        identity.access.drop_cloud();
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
    answers: &mut Answers,
    local: &str,
) -> anyhow::Result<()> {
    let cloud = identity.access.cloud();
    let mut wire = if cloud {
        Wire::Cloud(Box::new(
            relay::Control::dial(&identity.meeting.relay).await?,
        ))
    } else {
        let key = relay::psk(&identity.token);
        Wire::Local(Box::new(
            relay::dial(&identity.meeting, relay::HUB_NODE, &key)
                .await
                .with_context(|| {
                    format!("cannot reach the hub through {}", identity.meeting.relay)
                })?,
        ))
    };
    let hello = DaemonToHub::Hello {
        dedicated: identity.dedicated,
        room: cloud.then(|| identity.meeting.room.clone()),
        protocol: if cloud {
            PROTOCOL_VERSION
        } else {
            weft_proto::EXPORT_HUB_PROTOCOL
        },
        token: identity.token.clone(),
        machine_id: identity.machine_id.clone(),
        name: identity.name.clone(),
        os: std::env::consts::OS.to_string(),
        clis: identity.clis.clone(),
        version: VERSION.to_string(),
        model_lookup: true,
        persistent: true,
        ensure_directory: true,
        project_history: true,
        fork_at: true,
    };
    let body = frame(&hello)?;
    match &mut wire {
        Wire::Cloud(socket) => identity.access.identify(socket, body).await?,
        Wire::Local(tunnel) => tunnel.send(&body).await?,
    }

    // Status goes out only after the first configuration: the hub ignores
    // reports for sessions it has not assigned to this machine.
    // The listener belongs to this control connection. Dropping the
    // connection cancels the listener and its retry timer as one unit.
    let (ready, mut listening) = tokio::sync::watch::channel(false);
    let access = identity.access.clone();
    let listener = relay::listen(
        identity.meeting.clone(),
        identity.machine_id.clone(),
        local.to_owned(),
        move || access.keys(),
        ready,
    );
    tokio::pin!(listener);
    let mut synced = false;
    let answer = &answers.send;
    let mut heard = Instant::now();
    let mut ping = tokio::time::interval(PING_EVERY);
    loop {
        tokio::select! {
            _ = &mut listener, if synced => anyhow::bail!("relay listener stopped"),
            Ok(()) = listening.changed(), if cloud => {
                let listening = *listening.borrow_and_update();
                wire.send(&frame(&DaemonToHub::RelayReady { listening })?).await?;
            }
            incoming = wire.receive() => {
                let incoming = incoming?;
                heard = Instant::now();
                let Some(text) = incoming else {
                    continue;
                };
                match serde_json::from_str::<HubToDaemon>(&text) {
                    Ok(HubToDaemon::Access { isolated, clients, callers, exit }) => {
                        identity.access.update(isolated || identity.dedicated, clients, callers, exit);
                    }
                    Ok(HubToDaemon::Welcome { version }) => {
                        tracing::info!("connected to the hub (weft {version})");
                    }
                    Ok(HubToDaemon::Rejected { reason }) => anyhow::bail!("the hub refused: {reason}"),
                    Ok(HubToDaemon::Config { generation, purged, bots, sessions, provider, via }) => {
                        anyhow::ensure!(!cloud || provider.is_none() && bots.iter().all(|bot| bot.env.is_empty()), "unexpected secrets from Worker");
                        anyhow::ensure!(!identity.dedicated || (bots.len() <= 1 && via.is_none()), "invalid dedicated machine configuration");
                        node.apply_config(&identity.meeting.room, (generation, purged), bots, sessions, provider, via).await;
                        if synced {
                            continue;
                        }
                        synced = true;
                        answers.recent.retain(|(at, _)| at.elapsed() < Duration::from_secs(900));
                        for (_, text) in &answers.recent {
                            wire.send(text).await?;
                        }
                        while let Ok(report) = status.try_recv() {
                            last.insert(report.id.clone(), report);
                        }
                        let ids = node.session_ids();
                        let config = node.config();
                        last.retain(|id, _| config.sessions.contains_key(id));
                        for id in ids {
                            // A session that has not reported is not running.
                            let report = match last.get(&id) {
                                Some(report) => status_frame(report, cloud)?,
                                None => frame(&DaemonToHub::SessionStatus {
                                    id,
                                    state: SessionState::Idle,
                                    title: None,
                                })?,
                            };
                            wire.send(&report).await?;
                        }
                    }
                    Ok(HubToDaemon::ListModels { request_id }) => {
                        let config = node.config();
                        let answer = answer.clone();
                        tokio::spawn(async move {
                            let models = match (&config.provider, &config.via) {
                                (Some(provider), None) => weft_common::models::list(provider).await.ok(),
                                _ => None,
                            };
                            let _ = answer.send(DaemonToHub::Models { request_id, models });
                        });
                    }
                    Ok(HubToDaemon::MakeWorktree { request_id, cwd, branch, automatic }) => {
                        // A checkout takes a while; the link keeps serving.
                        let answer = answer.clone();
                        tokio::spawn(async move {
                            let made = worktree::prepare(&cwd, &branch, automatic).await;
                            let (cwd, error) = match made {
                                Ok(cwd) => (Some(cwd), None),
                                Err(error) => (None, Some(error)),
                            };
                            let _ = answer.send(DaemonToHub::WorktreeMade { request_id, cwd, error });
                        });
                    }
                    Ok(HubToDaemon::CopySession { request_id, source, target, through }) => {
                        // The copy waits for the disk; the link keeps serving.
                        let (node, answer) = (node.clone(), answer.clone());
                        tokio::spawn(async move {
                            let error = node.copy(&source, &target, through).await.err();
                            let _ = answer.send(DaemonToHub::SessionCopied { request_id, error });
                        });
                    }
                    Ok(HubToDaemon::ImportSession { request_id, bot_id, cwd, cli_session, target, title }) => {
                        // Reading a long conversation takes a while; the link keeps serving.
                        let (node, answer) = (node.clone(), answer.clone());
                        tokio::spawn(async move {
                            let error = node.import(&bot_id, &cwd, &cli_session, target, title).await.err();
                            // Older hubs use the returned directory to clear a provisional worktree.
                            let _ = answer.send(if cloud {
                                DaemonToHub::SessionCopied { request_id, error }
                            } else {
                                DaemonToHub::WorktreeMade { request_id, cwd: error.is_none().then_some(cwd), error }
                            });
                        });
                    }
                    Err(err) => tracing::debug!("ignored a hub message: {err}"),
                }
            }
            Some(made) = answers.receive.recv(), if synced => {
                let text = frame(&made)?;
                if matches!(made, DaemonToHub::WorktreeMade { .. } | DaemonToHub::SessionCopied { .. }) {
                    if answers.recent.len() == 32 {
                        answers.recent.pop_front();
                    }
                    answers.recent.push_back((Instant::now(), text.clone()));
                }
                wire.send(&text).await?;
            }
            Some(report) = status.recv() => {
                let latest = last.entry(report.id.clone()).insert_entry(report);
                if synced {
                    wire.send(&status_frame(latest.get(), cloud)?).await?;
                }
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

enum Wire {
    Cloud(Box<relay::Control>),
    Local(Box<Tunnel>),
}

impl Wire {
    async fn send(&mut self, text: &str) -> anyhow::Result<()> {
        match self {
            Self::Cloud(socket) => socket.send(text).await,
            Self::Local(tunnel) => tunnel.send(text).await,
        }
    }

    async fn receive(&mut self) -> anyhow::Result<Option<String>> {
        match self {
            Self::Cloud(socket) => Ok(socket
                .receive()
                .await?
                .filter(|text| text != r#"{"type":"pong"}"#)),
            Self::Local(tunnel) => hear(tunnel).await,
        }
    }

    async fn ping(&mut self) -> anyhow::Result<()> {
        match self {
            Self::Cloud(socket) => socket.send(r#"{"type":"ping"}"#).await,
            Self::Local(tunnel) => tunnel.ping().await,
        }
    }
}

/// The hub's next message, or `None` for a sign of life. Fails when the
/// tunnel is over. Safe to drop while it waits.
async fn hear(tunnel: &mut Tunnel) -> anyhow::Result<Option<String>> {
    match tunnel
        .recv()
        .await?
        .context("the hub closed the connection")?
    {
        Heard::Text(text) => Ok(Some(text)),
        Heard::Ping => tunnel.pong().await.map(|()| None),
        Heard::Pong => Ok(None),
    }
}

fn status_frame(report: &Status, cloud: bool) -> anyhow::Result<String> {
    frame(&DaemonToHub::SessionStatus {
        id: report.id.clone(),
        state: report.state,
        title: if cloud { None } else { report.title.clone() },
    })
}

fn frame(message: &DaemonToHub) -> anyhow::Result<String> {
    Ok(serde_json::to_string(message)?)
}

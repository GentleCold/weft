//! The daemon's connection to the hub, a tunnel through the relay:
//! announces this machine, receives its configuration and reports session
//! status. Reconnects forever.

use std::collections::HashMap;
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
    /// The relay the hub listens in and its room there.
    pub meeting: Meeting,
    pub token: String,
    pub machine_id: String,
    pub name: String,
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
    let key = relay::psk(&identity.token);
    let mut wire = relay::dial(&identity.meeting, relay::HUB_NODE, &key)
        .await
        .with_context(|| format!("cannot reach the hub through {}", identity.meeting.relay))?;
    let hello = DaemonToHub::Hello {
        protocol: PROTOCOL_VERSION,
        token: identity.token.clone(),
        machine_id: identity.machine_id.clone(),
        name: identity.name.clone(),
        os: std::env::consts::OS.to_string(),
        clis: identity.clis.clone(),
        version: VERSION.to_string(),
        model_lookup: true,
    };
    wire.send(&frame(&hello)?).await?;

    // Status goes out only after the first configuration: the hub ignores
    // reports for sessions it has not assigned to this machine.
    let mut synced = false;
    // Answers to the hub's requests, from the tasks that work on them.
    let (answer, mut answers) = mpsc::unbounded_channel::<DaemonToHub>();
    let mut heard = Instant::now();
    let mut ping = tokio::time::interval(PING_EVERY);
    loop {
        tokio::select! {
            incoming = hear(&mut wire) => {
                let incoming = incoming?;
                heard = Instant::now();
                let Some(text) = incoming else {
                    continue;
                };
                match serde_json::from_str::<HubToDaemon>(&text) {
                    Ok(HubToDaemon::Welcome { version }) => {
                        tracing::info!("connected to the hub (weft {version})");
                    }
                    Ok(HubToDaemon::Rejected { reason }) => anyhow::bail!("the hub refused: {reason}"),
                    Ok(HubToDaemon::Config { generation, purged, bots, sessions, provider, via }) => {
                        node.apply_config(&identity.meeting.room, (generation, purged), bots, sessions, provider, via).await;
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
                    Ok(HubToDaemon::CopySession { request_id, source, target }) => {
                        // The copy waits for the disk; the link keeps serving.
                        let (node, answer) = (node.clone(), answer.clone());
                        tokio::spawn(async move {
                            let error = node.copy(&source, &target).await.err();
                            let _ = answer.send(DaemonToHub::SessionCopied { request_id, error });
                        });
                    }
                    Ok(HubToDaemon::ImportSession { request_id, bot_id, cwd, cli_session, target, title }) => {
                        // Reading a long conversation takes a while; the link keeps serving.
                        let (node, answer) = (node.clone(), answer.clone());
                        tokio::spawn(async move {
                            let branch = format!("weft/{target}");
                            let made = match worktree::prepare(&cwd, &branch, true).await {
                                Ok(directory) => match node.import(&bot_id, &directory, &cli_session, target, title).await {
                                    Ok(()) => Ok(directory),
                                    Err(error) => {
                                        if directory != cwd {
                                            worktree::remove(directory.into(), branch, Vec::new()).await;
                                        }
                                        Err(error)
                                    }
                                },
                                Err(error) => Err(error),
                            };
                            let (cwd, error) = match made {
                                Ok(cwd) => (Some(cwd), None),
                                Err(error) => (None, Some(error)),
                            };
                            let _ = answer.send(DaemonToHub::WorktreeMade { request_id, cwd, error });
                        });
                    }
                    Err(err) => tracing::debug!("ignored a hub message: {err}"),
                }
            }
            Some(made) = answers.recv() => wire.send(&frame(&made)?).await?,
            Some(report) = status.recv() => {
                if synced {
                    wire.send(&status_frame(&report)?).await?;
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

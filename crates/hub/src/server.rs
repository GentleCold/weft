//! The WebSocket every peer of the hub connects to: a device that pairs, a
//! client or a daemon.

use std::sync::Arc;
use std::time::Duration;

use axum::extract::ws::{Message, WebSocket, WebSocketUpgrade};
use axum::extract::State;
use axum::response::Response;
use axum::routing::any;
use axum::Router;
use tokio::sync::{broadcast, mpsc};
use weft_common::serve::{frame, hello};
use weft_common::VERSION;
use weft_proto::{ClientToHub, DaemonToHub, HubToClient, HubToDaemon, Machine};

use crate::state::Hub;

/// A daemon pings every 20 seconds; a link silent for this long is dead.
const DAEMON_SILENCE_LIMIT: Duration = Duration::from_secs(60);
/// A device that showed a bad pairing code waits this long to hear so,
/// which makes guessing codes slow.
const BAD_CODE_WAIT: Duration = Duration::from_secs(1);

pub fn router(hub: Arc<Hub>) -> Router {
    Router::new().route("/ws", any(upgrade)).with_state(hub)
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
    let Some(first) = hello(&mut socket).await else {
        return Ok(());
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
        // Both rejection types serialize the same way, but for the
        // release, which a daemon reads past.
        send(&mut socket, &hub.rejected(reason)).await?;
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
    let mut reason = weft_common::wrong_protocol(protocol);
    if reason.is_none() && !hub.redeem_pairing(secret).await {
        tokio::time::sleep(BAD_CODE_WAIT).await;
        reason = Some("this pairing code was used already or has run out; make a new one".into());
    }
    let answer = match reason {
        Some(reason) => hub.rejected(reason),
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
        model_lookup,
        persistent,
        ensure_directory,
        project_history,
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
        persistent,
        ensure_directory,
        project_history,
        endpoint: None,
        trash: Default::default(),
        purged: Vec::new(),
        project_order: Vec::new(),
        named: false,
        // The hub keeps what it was told about the machine's way out.
        via: None,
    };
    let (tx, mut rx) = mpsc::unbounded_channel::<HubToDaemon>();
    let link = hub
        .daemon_connected(machine, tx, model_lookup)
        .map_err(anyhow::Error::msg)?;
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
                        Ok(DaemonToHub::Models { request_id, models }) => {
                            hub.models_read(link, request_id, models);
                        }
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
    Ok(socket.send(frame(msg)?).await?)
}

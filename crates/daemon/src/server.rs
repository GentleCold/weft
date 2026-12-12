//! The WebSocket clients connect to for session content. A client subscribes
//! to the sessions it shows and drives them from here.

use std::collections::HashMap;
use std::sync::Arc;
use std::time::Duration;

use axum::extract::ws::{Message, WebSocket, WebSocketUpgrade};
use axum::extract::State;
use axum::response::Response;
use axum::routing::{any, get};
use axum::Router;
use futures_util::{SinkExt, StreamExt};
use tokio::sync::mpsc;
use tokio::task::JoinHandle;
use weft_common::VERSION;
use weft_proto::{ClientToDaemon, DaemonToClient};

use crate::node::Node;

/// A client gets this long to say hello.
const HELLO_LIMIT: Duration = Duration::from_secs(10);
/// Messages waiting for a slow client. When it is full the session
/// subscription falls behind and catches up with one `Opened`, so a slow
/// client costs bounded memory.
const OUTBOX: usize = 256;

pub struct Server {
    pub node: Arc<Node>,
    pub token: String,
}

pub fn router(server: Arc<Server>) -> Router {
    Router::new()
        .route("/ws", any(upgrade))
        .route("/health", get(|| async { "ok" }))
        .with_state(server)
}

async fn upgrade(ws: WebSocketUpgrade, State(server): State<Arc<Server>>) -> Response {
    ws.on_upgrade(move |socket| async move {
        if let Err(err) = serve(socket, server).await {
            tracing::debug!("client connection ended: {err:#}");
        }
    })
}

async fn serve(mut socket: WebSocket, server: Arc<Server>) -> anyhow::Result<()> {
    let first = match tokio::time::timeout(HELLO_LIMIT, socket.recv()).await {
        Ok(Some(Ok(Message::Text(text)))) => text,
        _ => return Ok(()),
    };
    let reason = match serde_json::from_str::<ClientToDaemon>(&first) {
        Ok(ClientToDaemon::Hello { protocol, token }) => {
            weft_common::refusal(protocol, &token, &server.token)
        }
        _ => Some("expected hello".to_string()),
    };
    let (mut sink, mut stream) = socket.split();
    if let Some(reason) = reason {
        sink.send(frame(&DaemonToClient::Rejected { reason })?)
            .await?;
        return Ok(());
    }
    sink.send(frame(&DaemonToClient::Welcome {
        version: VERSION.to_string(),
    })?)
    .await?;

    let (out, mut outbox) = mpsc::channel::<Arc<DaemonToClient>>(OUTBOX);
    let writer = tokio::spawn(async move {
        while let Some(message) = outbox.recv().await {
            let Ok(message) = frame(&message) else {
                continue;
            };
            if sink.send(message).await.is_err() {
                break;
            }
        }
    });
    // One forwarding task per session this client has open.
    let mut open: HashMap<String, JoinHandle<()>> = HashMap::new();
    while let Some(Ok(incoming)) = stream.next().await {
        let text = match incoming {
            Message::Text(text) => text,
            Message::Close(_) => break,
            _ => continue,
        };
        let reply = match serde_json::from_str::<ClientToDaemon>(&text) {
            Ok(ClientToDaemon::Hello { .. }) => None,
            Ok(ClientToDaemon::Ping) => Some(DaemonToClient::Pong),
            Ok(ClientToDaemon::Open { session_id, after }) => {
                let task = tokio::spawn(forward(
                    server.node.clone(),
                    session_id.clone(),
                    after,
                    out.clone(),
                ));
                if let Some(old) = open.insert(session_id, task) {
                    old.abort();
                }
                None
            }
            Ok(ClientToDaemon::Close { session_id }) => {
                if let Some(task) = open.remove(&session_id) {
                    task.abort();
                }
                None
            }
            Ok(ClientToDaemon::Prompt { session_id, text }) => server
                .node
                .prompt(&session_id, &text)
                .await
                .err()
                .map(|text| DaemonToClient::Error {
                    session_id: Some(session_id),
                    text,
                }),
            Ok(ClientToDaemon::Interrupt { session_id }) => {
                server.node.interrupt(&session_id);
                None
            }
            Ok(ClientToDaemon::Permission {
                session_id,
                item_id,
                option_id,
            }) => {
                server.node.permission(&session_id, item_id, option_id);
                None
            }
            Ok(ClientToDaemon::Answer {
                session_id,
                item_id,
                answers,
            }) => {
                server.node.answer(&session_id, item_id, answers);
                None
            }
            Ok(ClientToDaemon::Unqueue { session_id, id }) => {
                server.node.unqueue(&session_id, id);
                None
            }
            Ok(ClientToDaemon::SendNow { session_id, id }) => {
                server.node.send_now(&session_id, id);
                None
            }
            Ok(ClientToDaemon::Draft {
                session_id,
                text,
                origin,
            }) => {
                server.node.draft(&session_id, text, origin);
                None
            }
            Ok(ClientToDaemon::Side { session_id, text }) => {
                server.node.side(&session_id, text);
                None
            }
            Ok(ClientToDaemon::DismissSide { session_id }) => {
                server.node.dismiss_side(&session_id);
                None
            }
            Ok(ClientToDaemon::Rewind {
                session_id,
                item_id,
            }) => server
                .node
                .rewind(&session_id, &item_id)
                .await
                .err()
                .map(|text| DaemonToClient::Error {
                    session_id: Some(session_id),
                    text,
                }),
            Ok(ClientToDaemon::Request {
                request_id,
                session_id,
                query,
            }) => {
                // A query may take a while; the connection keeps serving.
                let (node, out) = (server.node.clone(), out.clone());
                tokio::spawn(async move {
                    let reply = node.query(&session_id, query).await;
                    let _ = out
                        .send(Arc::new(DaemonToClient::Response { request_id, reply }))
                        .await;
                });
                None
            }
            Err(err) => Some(DaemonToClient::Error {
                session_id: None,
                text: format!("bad message: {err}"),
            }),
        };
        if let Some(reply) = reply {
            if out.send(Arc::new(reply)).await.is_err() {
                break;
            }
        }
    }
    for task in open.into_values() {
        task.abort();
    }
    writer.abort();
    Ok(())
}

/// Sends a session's missing items, then its live updates, until the client
/// goes away. When the client falls behind the live stream, it is brought
/// level with a new `Opened` from the last version it was sent.
async fn forward(
    node: Arc<Node>,
    session_id: String,
    mut after: u64,
    out: mpsc::Sender<Arc<DaemonToClient>>,
) {
    loop {
        let opened = match node.open(&session_id, after).await {
            Ok(opened) => opened,
            Err(text) => {
                let error = DaemonToClient::Error {
                    session_id: Some(session_id),
                    text,
                };
                let _ = out.send(Arc::new(error)).await;
                return;
            }
        };
        after = opened
            .items
            .iter()
            .map(|item| item.seq)
            .fold(after, u64::max);
        let message = DaemonToClient::Opened {
            session_id: session_id.clone(),
            items: opened.items,
            state: opened.state,
            usage: opened.usage,
            queue: opened.queue,
            draft: opened.draft,
            side: opened.side,
            len: opened.len,
        };
        if out.send(Arc::new(message)).await.is_err() {
            return;
        }
        // The stream ends when this client fell behind or the session task
        // stopped: open again. If the session is gone, the open reports it.
        let mut live = opened.live;
        while let Ok(message) = live.recv().await {
            match &*message {
                DaemonToClient::Upsert { item, .. } => after = after.max(item.seq),
                DaemonToClient::Append { seq, .. } => after = after.max(*seq),
                _ => {}
            }
            if out.send(message).await.is_err() {
                return;
            }
        }
    }
}

fn frame(message: &DaemonToClient) -> anyhow::Result<Message> {
    Ok(Message::Text(serde_json::to_string(message)?.into()))
}

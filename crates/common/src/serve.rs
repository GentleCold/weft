//! How the hub and the daemon serve their peers: a listener on this machine
//! that every tunnel through the relay ends at, and the first and the
//! following frames of the WebSocket a peer opens there.

use std::net::SocketAddr;
use std::time::Duration;

use anyhow::Context;
use axum::extract::ws::{Message, Utf8Bytes, WebSocket};
use axum::routing::get;
use axum::Router;
use serde::Serialize;

use crate::relay::{self, Meeting, Psk};

/// A peer gets this long to say hello.
const HELLO_LIMIT: Duration = Duration::from_secs(10);

/// Serves `router` at `listen` and has the tunnels that reach `node` in
/// `meeting` end there, as if their callers had connected to `/ws`. `psks`
/// gives the secrets a caller may hold, asked anew for every tunnel. Runs
/// until the process is interrupted.
pub async fn serve(
    listen: SocketAddr,
    router: Router,
    meeting: Meeting,
    node: String,
    psks: impl Fn() -> Vec<Psk> + Send + Sync + 'static,
) -> anyhow::Result<()> {
    let listener = tokio::net::TcpListener::bind(listen)
        .await
        .with_context(|| format!("cannot listen on {listen}"))?;
    let local = relay::local_url(listener.local_addr()?);
    tokio::spawn(relay::listen(meeting, node, local, psks));
    axum::serve(listener, router.route("/health", get(|| async { "ok" })))
        .with_graceful_shutdown(async {
            let _ = tokio::signal::ctrl_c().await;
        })
        .await?;
    Ok(())
}

/// The first frame of a peer, which has to be text and come in time; `None`
/// for a peer that sent something else or nothing.
pub async fn hello(socket: &mut WebSocket) -> Option<Utf8Bytes> {
    match tokio::time::timeout(HELLO_LIMIT, socket.recv()).await {
        Ok(Some(Ok(Message::Text(text)))) => Some(text),
        _ => None,
    }
}

/// A message as the text frame that carries it.
pub fn frame<T: Serialize>(message: &T) -> anyhow::Result<Message> {
    Ok(Message::Text(serde_json::to_string(message)?.into()))
}

//! The end that answers: another machine's daemon calls through the relay
//! and asks for requests to the provider, which this machine reaches.

use std::collections::HashMap;
use std::sync::Arc;
use std::time::Duration;

use anyhow::Context;
use axum::extract::ws::{Message, WebSocket};
use futures_util::{SinkExt, StreamExt};
use tokio::sync::mpsc;
use tokio::task::JoinHandle;
use tokio::time::Instant;
use weft_common::serve::frame;
use weft_common::VERSION;
use weft_proto::{DaemonToExit, ExitToDaemon, Payload};

use super::{carried, pack, unpack};
use crate::server::Server;
use crate::session::Config;

/// Messages waiting for a slow caller. A request that fills it waits, and
/// so does the provider's answer behind it.
const OUTBOX: usize = 64;
/// The provider gets this long to take a connection.
const CONNECT_LIMIT: Duration = Duration::from_secs(15);
/// What arrives of an answer within this time goes on as one message: a
/// model's answer comes a few words at a time.
const GATHER: Duration = Duration::from_millis(20);
/// A message that holds this much of an answer waits for no more.
const CHUNK: usize = 32 << 10;

/// Serves a daemon that said hello. `refused` is why it is turned away, if
/// it is.
pub async fn serve(
    socket: WebSocket,
    server: Arc<Server>,
    refused: Option<String>,
    token: String,
    mut permissions: tokio::sync::watch::Receiver<crate::access::Grants>,
) -> anyhow::Result<()> {
    let (mut sink, mut stream) = socket.split();
    if let Some(reason) = refused {
        sink.send(frame(&ExitToDaemon::Rejected { reason })?)
            .await?;
        return Ok(());
    }
    sink.send(frame(&ExitToDaemon::Welcome {
        profiles: true,
        version: VERSION.to_string(),
    })?)
    .await?;
    // No limit on the whole of a request: a model may think for minutes
    // and answer for longer. Whoever asked gives up when it has waited
    // enough, and says so with `Cancel`.
    // And no redirect is followed: what a caller sends, its key included,
    // goes to the provider and nowhere else.
    let client = reqwest::Client::builder()
        .connect_timeout(CONNECT_LIMIT)
        .redirect(reqwest::redirect::Policy::none())
        .build()?;

    let (out, mut outbox) = mpsc::channel::<ExitToDaemon>(OUTBOX);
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
    // The requests that are being answered, by id.
    let mut running: HashMap<String, JoinHandle<()>> = HashMap::new();
    loop {
        let incoming = tokio::select! {
            changed = permissions.changed() => {
                if changed.is_err() || !permissions.borrow().allows(&token,true) { break; }
                continue;
            }
            message = stream.next() => match message { Some(Ok(message)) => message, _ => break },
        };
        let text = match incoming {
            Message::Text(text) => text,
            Message::Close(_) => break,
            _ => continue,
        };
        match serde_json::from_str::<DaemonToExit>(&text) {
            Ok(DaemonToExit::Fetch {
                id,
                target,
                method,
                path,
                headers,
                body,
            }) => {
                running.retain(|_, task| !task.is_finished());
                let asked = Asked {
                    id: id.clone(),
                    target,
                    method,
                    path,
                    headers,
                    body,
                };
                let task = answer(client.clone(), server.node.config(), asked, out.clone());
                running.insert(id, tokio::spawn(task));
            }
            Ok(DaemonToExit::Cancel { id }) => {
                if let Some(task) = running.remove(&id) {
                    task.abort();
                }
            }
            Ok(DaemonToExit::Hello { .. }) => {}
            Err(err) => tracing::debug!("ignored a message of a daemon: {err}"),
        }
    }
    // Nobody is left to hear the answers.
    for task in running.into_values() {
        task.abort();
    }
    writer.abort();
    Ok(())
}

/// One request as it was asked for.
struct Asked {
    id: String,
    target: Option<String>,
    method: String,
    path: String,
    headers: Vec<(String, String)>,
    body: Payload,
}

/// Sends the request to the provider and its answer to `out`, ending with
/// why there is none or why it broke off.
async fn answer(
    client: reqwest::Client,
    config: Arc<Config>,
    asked: Asked,
    out: mpsc::Sender<ExitToDaemon>,
) {
    let id = asked.id.clone();
    let done = carry(client, &config, asked, &out).await;
    let error = done.err().map(|err| format!("{err:#}"));
    let _ = out.send(ExitToDaemon::End { id, error }).await;
}

async fn carry(
    client: reqwest::Client,
    config: &Config,
    asked: Asked,
    out: &mpsc::Sender<ExitToDaemon>,
) -> anyhow::Result<()> {
    // The way out is one machine long, so two machines cannot send a
    // request round in a circle.
    anyhow::ensure!(
        config.via.is_none(),
        "that machine's own model requests leave through another machine"
    );
    let root = match asked.target {
        Some(target) => config
            .profiles
            .approved_root(&target)
            .context("add this provider address on the exit machine first")?,
        None => config
            .provider
            .as_ref()
            .context("no model provider is set")?
            .root()
            .to_owned(),
    };
    anyhow::ensure!(asked.path.starts_with('/'), "not a path of the provider");
    let url = format!("{root}{}", asked.path);
    let method = reqwest::Method::from_bytes(asked.method.as_bytes())?;
    let mut request = client.request(method, &url).body(unpack(asked.body)?);
    for (name, value) in &asked.headers {
        request = request.header(name, value);
    }
    let mut response = (request.send().await).context("that machine cannot reach the provider")?;
    let gone = |_| anyhow::anyhow!("the caller is gone");
    let head = ExitToDaemon::Head {
        id: asked.id.clone(),
        status: response.status().as_u16(),
        headers: carried(response.headers()),
    };
    out.send(head).await.map_err(gone)?;

    let mut more = true;
    while more {
        let Some(first) = response.chunk().await? else {
            break;
        };
        // What arrives soon after goes on with it.
        let mut held = first.to_vec();
        let until = Instant::now() + GATHER;
        while more && held.len() < CHUNK {
            let Ok(next) = tokio::time::timeout_at(until, response.chunk()).await else {
                break;
            };
            match next? {
                Some(bytes) => held.extend_from_slice(&bytes),
                None => more = false,
            }
        }
        let chunk = ExitToDaemon::Chunk {
            id: asked.id.clone(),
            data: pack(held),
        };
        out.send(chunk).await.map_err(gone)?;
    }
    Ok(())
}

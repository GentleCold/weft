//! The end that asks: an address on this machine that agents take for the
//! provider, and the tunnel that carries what they send there to the exit.
//!
//! One tunnel carries every request, each under an id, so a request does
//! not wait for a tunnel of its own to open. The tunnel is opened by the
//! first request and shut once none has used it for a while.

use std::collections::HashMap;
use std::net::SocketAddr;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use anyhow::Context;
use axum::body::{Body, Bytes};
use axum::extract::{DefaultBodyLimit, State};
use axum::http::{HeaderMap, HeaderName, HeaderValue, Method, StatusCode, Uri};
use axum::response::{IntoResponse, Response};
use axum::routing::any;
use axum::{Json, Router};
use futures_util::stream;
use serde_json::json;
use tokio::sync::mpsc;
use tokio::time::Instant;
use weft_common::relay::{self, Heard, Meeting, Tunnel};
use weft_proto::{DaemonToExit, ExitToDaemon, PROTOCOL_VERSION};

use super::{carried, pack, unpack};
use crate::server::Server;

/// What an agent's address begins with on this machine's listener.
const PREFIX: &str = "/provider/";
/// The largest request an agent may send: a conversation with its
/// pictures. The tunnel carries twice as much.
const BODY_MAX: usize = 32 << 20;
const PING_EVERY: Duration = Duration::from_secs(20);
/// The exit's end of the tunnel answers every ping, so this much silence
/// means it is gone.
const SILENCE_LIMIT: Duration = Duration::from_secs(60);
/// A tunnel no request has used for this long is shut: a machine whose
/// agents are idle keeps none.
const IDLE_LIMIT: Duration = Duration::from_secs(5 * 60);
/// A tunnel that did not open is tried once more after this long.
const REDIAL_AFTER: Duration = Duration::from_secs(1);

/// The door of this machine.
pub struct Door {
    meeting: Meeting,
    access: crate::access::Access,
    /// A part of the address, made anew for every run. Only an agent this
    /// daemon started knows it, so nobody else on the machine gets through.
    key: String,
    /// The tunnel to the exit, while there is one.
    link: Mutex<Option<Link>>,
}

struct Link {
    exit: String,
    asks: mpsc::UnboundedSender<Ask>,
}

/// What the task that holds the tunnel is told.
enum Ask {
    Fetch {
        id: String,
        fetch: DaemonToExit,
        events: mpsc::UnboundedSender<Event>,
    },
    Cancel {
        id: String,
    },
}

/// What comes back for a request, in this order.
enum Event {
    Head {
        status: u16,
        headers: Vec<(String, String)>,
    },
    Chunk(Vec<u8>),
    /// The last one: the answer is complete, or why it is not.
    End(Option<String>),
}

/// A request on its way. Dropped before its answer is complete, it tells
/// the exit to give the request up.
struct Waiting {
    id: String,
    events: mpsc::UnboundedReceiver<Event>,
    asks: mpsc::UnboundedSender<Ask>,
    done: bool,
}

impl Drop for Waiting {
    fn drop(&mut self) {
        if !self.done {
            let id = std::mem::take(&mut self.id);
            let _ = self.asks.send(Ask::Cancel { id });
        }
    }
}

impl Door {
    pub fn new(meeting: Meeting, access: crate::access::Access) -> Self {
        Self {
            meeting,
            access,
            key: weft_common::new_id(),
            link: Mutex::new(None),
        }
    }

    /// The address an agent is given in the provider's place, for a daemon
    /// that listens at `listen`.
    pub fn address(&self, listen: SocketAddr) -> String {
        format!("http://{}{PREFIX}{}", relay::reachable(listen), self.key)
    }

    /// Hands a request to the machine `exit`, through the tunnel to it or a
    /// new one.
    fn ask(&self, exit: &str, id: String, fetch: DaemonToExit) -> Option<Waiting> {
        let (meeting, token) = self.access.exit(&self.meeting)?;
        let (events, heard) = mpsc::unbounded_channel();
        let ask = Ask::Fetch {
            id: id.clone(),
            fetch,
            events,
        };
        let mut link = self.link.lock().unwrap();
        let held = link.take().filter(|held| held.exit == exit);
        // A tunnel that was shut in the meantime hands the request back.
        let sent = match held {
            Some(Link { asks, .. }) => asks.send(ask).map(|()| asks).map_err(|back| back.0),
            None => Err(ask),
        };
        let asks = sent.unwrap_or_else(|ask| {
            let (asks, asked) = mpsc::unbounded_channel();
            let caller = Caller {
                meeting,
                token,
                exit: exit.to_string(),
            };
            tokio::spawn(caller.run(asked));
            let _ = asks.send(ask);
            asks
        });
        *link = Some(Link {
            exit: exit.to_string(),
            asks: asks.clone(),
        });
        Some(Waiting {
            id,
            events: heard,
            asks,
            done: false,
        })
    }
}

/// The routes of the door, beside the daemon's own.
pub fn routes() -> Router<Arc<Server>> {
    Router::new()
        .route(&format!("{PREFIX}{{key}}/{{*path}}"), any(forward))
        .layer(DefaultBodyLimit::max(BODY_MAX))
}

async fn forward(
    State(server): State<Arc<Server>>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    let door = &server.door;
    // What the provider is asked goes on as the agent wrote it: the path
    // after the key, with the query.
    let whole = uri
        .path_and_query()
        .map_or(uri.path(), |whole| whole.as_str());
    let asked = whole
        .strip_prefix(PREFIX)
        .and_then(|rest| rest.split_once('/'));
    let Some((_, path)) = asked.filter(|(key, _)| weft_common::same(key, &door.key)) else {
        return StatusCode::NOT_FOUND.into_response();
    };
    let config = server.node.config();
    let Some(exit) = &config.via else {
        return refusal("this machine's model requests leave from the machine itself again");
    };
    let (target, path) = if let Some(addressed) = path.strip_prefix("to/") {
        let Some((target, rest)) = addressed.split_once('/') else {
            return StatusCode::NOT_FOUND.into_response();
        };
        if config.profiles.approved_root(target).is_none() {
            return refusal("the provider changed; start a new turn");
        }
        (Some(target.to_owned()), rest)
    } else {
        (None, path)
    };
    let id = weft_common::new_id();
    let fetch = DaemonToExit::Fetch {
        id: id.clone(),
        target,
        method: method.as_str().to_string(),
        path: format!("/{path}"),
        headers: carried(&headers),
        body: pack(body.into()),
    };
    let Some(mut waiting) = door.ask(&exit.machine_id, id, fetch) else {
        return refusal("the exit is unavailable");
    };
    let (status, headers) = match waiting.events.recv().await {
        Some(Event::Head { status, headers }) => (status, headers),
        Some(Event::End(error)) => {
            waiting.done = true;
            let error = error.unwrap_or_else(|| "it sent no answer".to_string());
            return refusal(&format!(
                "this machine's model requests leave through the machine {}, and that did \
                 not work: {error}. Check that weftd runs there and reaches the provider, or \
                 pick another way out for this machine in the app's settings",
                exit.name
            ));
        }
        _ => return refusal("the tunnel to the other machine closed"),
    };
    let mut response = Response::new(Body::from_stream(stream::unfold(waiting, body_part)));
    *response.status_mut() = StatusCode::from_u16(status).unwrap_or(StatusCode::BAD_GATEWAY);
    for (name, value) in headers {
        let name = HeaderName::from_bytes(name.as_bytes());
        if let (Ok(name), Ok(value)) = (name, HeaderValue::from_str(&value)) {
            response.headers_mut().append(name, value);
        }
    }
    response
}

/// The next part of an answer's body; none once it is complete.
async fn body_part(mut waiting: Waiting) -> Option<(std::io::Result<Bytes>, Waiting)> {
    if waiting.done {
        return None;
    }
    let part = match waiting.events.recv().await {
        Some(Event::Chunk(bytes)) => Ok(Bytes::from(bytes)),
        Some(Event::End(None)) => {
            waiting.done = true;
            return None;
        }
        Some(Event::End(Some(error))) => {
            waiting.done = true;
            Err(std::io::Error::other(error))
        }
        Some(Event::Head { .. }) | None => {
            waiting.done = true;
            Err(std::io::Error::other("the answer broke off"))
        }
    };
    Some((part, waiting))
}

/// Tells an agent why its request went nowhere. The answer is one an agent
/// CLI shows and does not try again: trying again would only make the user
/// wait for the same words.
fn refusal(text: &str) -> Response {
    let said = json!({
        "type": "error",
        "error": { "type": "invalid_request_error", "message": format!("Weft: {text}") },
    });
    (StatusCode::BAD_REQUEST, Json(said)).into_response()
}

/// The task that holds a tunnel to an exit.
struct Caller {
    meeting: Meeting,
    token: String,
    exit: String,
}

impl Caller {
    /// Carries requests until the tunnel breaks or lies idle, then tells
    /// whoever still waits why there is no answer.
    async fn run(self, mut asks: mpsc::UnboundedReceiver<Ask>) {
        let mut waiting: HashMap<String, mpsc::UnboundedSender<Event>> = HashMap::new();
        let Err(err) = self.carry(&mut asks, &mut waiting).await else {
            return;
        };
        let why = format!("{err:#}");
        tracing::warn!("the way out through {} is lost: {why}", self.exit);
        asks.close();
        while let Ok(ask) = asks.try_recv() {
            if let Ask::Fetch { id, events, .. } = ask {
                waiting.insert(id, events);
            }
        }
        for events in waiting.into_values() {
            let _ = events.send(Event::End(Some(why.clone())));
        }
    }

    /// Returns once the tunnel has lain idle and no request waits.
    async fn carry(
        &self,
        asks: &mut mpsc::UnboundedReceiver<Ask>,
        waiting: &mut HashMap<String, mpsc::UnboundedSender<Event>>,
    ) -> anyhow::Result<()> {
        let mut wire = self.dial().await?;
        let hello = DaemonToExit::Hello {
            protocol: PROTOCOL_VERSION,
            token: self.token.clone(),
        };
        wire.send(&serde_json::to_string(&hello)?).await?;

        let mut supports_profiles = None;
        let mut heard = Instant::now();
        let mut used = Instant::now();
        let mut ping = tokio::time::interval(PING_EVERY);
        // False once no more requests come this way.
        let mut open = true;
        while open || !waiting.is_empty() {
            tokio::select! {
                incoming = hear(&mut wire) => {
                    let incoming = incoming?;
                    heard = Instant::now();
                    let Some(text) = incoming else {
                        continue;
                    };
                    match serde_json::from_str::<ExitToDaemon>(&text) {
                        Ok(ExitToDaemon::Welcome { profiles, .. }) => supports_profiles = Some(profiles),
                        // What a daemon from before there were exits says.
                        Ok(ExitToDaemon::Rejected { reason }) if reason == "expected hello" => {
                            anyhow::bail!("the weftd of the other machine is too old; update it")
                        }
                        Ok(ExitToDaemon::Rejected { reason }) => {
                            anyhow::bail!("the other machine refused: {reason}")
                        }
                        Ok(ExitToDaemon::Head { id, status, headers }) => {
                            tell(waiting, &id, Event::Head { status, headers });
                        }
                        Ok(ExitToDaemon::Chunk { id, data }) => {
                            tell(waiting, &id, Event::Chunk(unpack(data)?));
                        }
                        Ok(ExitToDaemon::End { id, error }) => {
                            if let Some(events) = waiting.remove(&id) {
                                let _ = events.send(Event::End(error));
                            }
                            used = Instant::now();
                        }
                        Err(err) => tracing::debug!("ignored a message of the exit: {err}"),
                    }
                }
                ask = asks.recv(), if open && supports_profiles.is_some() => match ask {
                    Some(Ask::Fetch { id, fetch, events }) => {
                        if supports_profiles == Some(false) && matches!(fetch, DaemonToExit::Fetch { target: Some(_), .. }) {
                            let _ = events.send(Event::End(Some("update the exit daemon to use this provider".into())));
                            continue;
                        }
                        waiting.insert(id, events);
                        used = Instant::now();
                        wire.send(&serde_json::to_string(&fetch)?).await?;
                    }
                    Some(Ask::Cancel { id }) => {
                        // An answer that is complete needs no giving up.
                        if waiting.remove(&id).is_some() {
                            let cancel = DaemonToExit::Cancel { id };
                            wire.send(&serde_json::to_string(&cancel)?).await?;
                        }
                    }
                    None => open = false,
                },
                _ = ping.tick() => {
                    anyhow::ensure!(heard.elapsed() < SILENCE_LIMIT, "the other machine went silent");
                    if waiting.is_empty() && used.elapsed() > IDLE_LIMIT {
                        // A request that is on its way here is still taken.
                        asks.close();
                    }
                    wire.ping().await?;
                }
            }
        }
        Ok(())
    }

    async fn dial(&self) -> anyhow::Result<Tunnel> {
        let key = relay::psk(&self.token);
        let first = relay::dial(&self.meeting, &self.exit, &key).await;
        let wire = match first {
            Ok(wire) => Ok(wire),
            Err(_) => {
                tokio::time::sleep(REDIAL_AFTER).await;
                relay::dial(&self.meeting, &self.exit, &key).await
            }
        };
        wire.context("it cannot be reached through the relay")
    }
}

/// Passes `event` to whoever waits for the request `id`. A request nobody
/// waits for any more was given up.
fn tell(waiting: &mut HashMap<String, mpsc::UnboundedSender<Event>>, id: &str, event: Event) {
    if let Some(events) = waiting.get(id) {
        if events.send(event).is_err() {
            waiting.remove(id);
        }
    }
}

/// The exit's next message, or `None` for a sign of life. Fails when the
/// tunnel is over. Safe to drop while it waits.
async fn hear(tunnel: &mut Tunnel) -> anyhow::Result<Option<String>> {
    match tunnel
        .recv()
        .await?
        .context("the other machine closed the tunnel")?
    {
        Heard::Text(text) => Ok(Some(text)),
        Heard::Ping => tunnel.pong().await.map(|()| None),
        Heard::Pong => Ok(None),
    }
}

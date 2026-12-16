//! The agent's loopback HTTP endpoint. The body stays on this machine
//! until the exit is ready. A dropped handler or response body
//! releases its place on the shared tunnel.

use std::net::SocketAddr;
use std::sync::Arc;
use std::time::Duration;

use axum::body::{Body, BodyDataStream, Bytes, HttpBody};
use axum::extract::{Request, State};
use axum::http::{header, HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::any;
use axum::{Json, Router};
use futures_util::stream::{self, FusedStream, StreamExt};
use serde_json::json;
use tokio::sync::{watch, Mutex, Semaphore, SemaphorePermit};
use tokio::time::timeout;
use weft_common::relay::{self, Meeting};
use weft_proto::{DaemonToExit, ProviderError};

use super::link::{Event, Failure, Link, Waiting};
use super::{carried, encode, pack, BATCH, CHUNK, REQUESTS, WINDOW};
use crate::access::{Access, Grants, Route};
use crate::server::Server;

const PREFIX: &str = "/provider/";
const START_LIMIT: Duration = Duration::from_secs(20);
const DRAIN_LIMIT: Duration = Duration::from_millis(500);
const BACKOFF_MS: &[u64] = &[250, 500, 1000, 2000, 4000];
static SLOTS: Semaphore = Semaphore::const_new(REQUESTS);
type Incoming = stream::Fuse<BodyDataStream>;

pub struct Door {
    meeting: Meeting,
    access: Access,
    /// A new address for every run, known only to agents we started.
    key: String,
    /// Concurrent requests share a single dial as well as the live tunnel.
    link: Mutex<Option<Link>>,
}

impl Door {
    pub fn new(meeting: Meeting, access: Access) -> Self {
        Self {
            meeting,
            access,
            key: weft_common::new_id(),
            link: Mutex::new(None),
        }
    }

    pub fn address(&self, listen: SocketAddr) -> String {
        format!("http://{}{PREFIX}{}", relay::reachable(listen), self.key)
    }

    async fn connect(
        &self,
        route: Arc<Route>,
        permissions: watch::Receiver<Grants>,
    ) -> Result<Link, Failure> {
        let mut held = self.link.lock().await;
        if let Some(link) = held.as_ref().filter(|link| link.active(&route)) {
            return Ok(link.clone());
        }
        let meeting = self.meeting.remote(route.room.clone());
        let link = Link::open(meeting, route, permissions).await?;
        *held = Some(link.clone());
        Ok(link)
    }

    /// Only retry while the writer can prove Fetch has never been sent.
    /// A reconnect needs a fresh grant for the same machine, room and key.
    async fn start(
        &self,
        server: &Arc<Server>,
        target: &str,
        fetch: Arc<str>,
        id: &str,
    ) -> Result<Waiting, &'static str> {
        let mut online = server.node.clock.online.subscribe();
        let mut permissions = self.access.watch();
        let mut expected = permissions.borrow().exit.clone();
        let mut delays = BACKOFF_MS.iter();
        loop {
            online
                .wait_for(|online| *online)
                .await
                .map_err(|_| "the Hub is unavailable")?;
            let route = permissions.borrow_and_update().exit.clone();
            if !*online.borrow() {
                continue;
            }
            let route = route.ok_or("the Hub has not authorized an exit for this machine")?;
            let bound = expected.get_or_insert_with(|| route.clone());
            if **bound != *route || !approved(server, target) {
                return Err("the provider route changed. Start a new turn");
            }
            let connect = self.connect(route.clone(), permissions.clone());
            let connected = tokio::select! {
                biased;
                _ = permissions.wait_for(|g| !current(g, &route)) => Err(Failure::Offline),
                link = connect => link,
            };
            // Never race the dispatch acknowledgement against a retry.
            let result = match connected {
                Ok(link) => link.start(server, target, fetch.clone(), id).await,
                Err(failure) => Err(failure),
            };
            match result {
                Ok(waiting) => return Ok(waiting),
                Err(Failure::Refused) => {
                    return Err(
                        "the exit refused the connection. Check the route and device authorization",
                    )
                }
                Err(Failure::Offline) => {
                    if *online.borrow() && permissions.borrow().exit.as_deref() != Some(&route) {
                        return Err("the provider route changed. Start a new turn");
                    }
                    let delay = delays
                        .next()
                        .ok_or("the exit is unavailable. Check its Hub connection")?;
                    tokio::time::sleep(Duration::from_millis(*delay)).await;
                }
            }
        }
    }
}

pub(super) fn current(grants: &Grants, route: &Arc<Route>) -> bool {
    grants
        .exit
        .as_ref()
        .is_some_and(|held| Arc::ptr_eq(held, route))
}

pub(super) fn approved(server: &Server, target: &str) -> bool {
    let config = server.node.config();
    config.via && config.profiles.approved_root(target).is_some()
}

pub fn routes() -> Router<Arc<Server>> {
    Router::new().route(&format!("{PREFIX}{{key}}/{{*path}}"), any(forward))
}

fn length(headers: &HeaderMap, body: &Body) -> Result<Option<u64>, ()> {
    let mut values = headers.get_all(header::CONTENT_LENGTH).iter();
    let Some(value) = values.next() else {
        return Ok(body.is_end_stream().then_some(0));
    };
    if values.next().is_some()
        || headers.contains_key(header::TRANSFER_ENCODING)
        || !value.as_bytes().iter().all(u8::is_ascii_digit)
    {
        return Err(());
    }
    value
        .to_str()
        .map_err(|_| ())?
        .parse()
        .map(Some)
        .map_err(|_| ())
}

async fn forward(State(server): State<Arc<Server>>, request: Request) -> Response {
    let door = &server.door;
    let (parts, body) = request.into_parts();
    let whole = parts
        .uri
        .path_and_query()
        .map_or(parts.uri.path(), |whole| whole.as_str());
    let asked = whole
        .strip_prefix(PREFIX)
        .and_then(|rest| rest.split_once('/'));
    let Some((_, path)) = asked.filter(|(key, _)| weft_common::same(key, &door.key)) else {
        return StatusCode::NOT_FOUND.into_response();
    };
    let Some((target, path)) = path.strip_prefix("to/").and_then(|p| p.split_once('/')) else {
        return StatusCode::NOT_FOUND.into_response();
    };
    if !approved(&server, target) {
        return refusal("the provider route changed. Start a new turn");
    }
    let Ok(slot) = SLOTS.try_acquire() else {
        return refusal("too many model requests. Wait for one to finish");
    };
    let Ok(length) = length(&parts.headers, &body) else {
        return refusal("invalid request length");
    };
    let id = weft_common::new_id();
    let Ok(fetch) = encode(&DaemonToExit::Fetch {
        id: id.clone(),
        target: target.to_owned(),
        method: parts.method.to_string(),
        path: format!("/{path}"),
        headers: carried(&parts.headers),
        length,
    }) else {
        return refusal("the provider path or headers are too large");
    };
    let slot = Arc::new(slot);
    let mut body = body.into_data_stream().fuse();
    let start = door.start(&server, target, fetch.into(), &id);
    let mut start = std::pin::pin!(timeout(START_LIMIT, start));
    // Hyper detects a truncated upload when its body is polled. While
    // waiting for authorization or a dial, keep a bounded local prefix
    // so a caller that already left need not start a provider request.
    let mut prefix = Vec::new();
    let mut buffered = 0;
    let ready = loop {
        tokio::select! {
            biased;
            next = body.next(), if !body.is_terminated() && buffered < CHUNK && prefix.len() < WINDOW => {
                match next {
                    Some(Ok(bytes)) => {
                        buffered += bytes.len();
                        prefix.push(bytes);
                    }
                    None if length.is_none_or(|n| n == buffered as u64) => {}
                    _ => return refusal("the upload was interrupted"),
                }
            }
            result = &mut start => break result,
        }
    };
    let mut waiting = match ready.unwrap_or(Err(
        "the exit did not connect in time. Check the Hub connection",
    )) {
        Ok(waiting) => waiting,
        Err(error) => {
            discard(body, slot);
            return refusal(error);
        }
    };
    let first = tokio::select! {
        biased;
        event = waiting.events.recv() => {
            discard(body, slot.clone());
            event
        }
        result = upload(prefix, &mut body, length, &waiting.upload) => {
            if result.is_err() {
                return refusal("the upload was interrupted");
            }
            waiting.events.recv().await
        }
    };
    let (status, headers) = match first {
        Some(Event::Head(status, headers)) => (status, headers),
        Some(Event::End(Some(error))) => return refusal(reason(error)),
        _ => return refusal("the tunnel closed during the request. Check the exit machine"),
    };
    let stream = stream::try_unfold(
        (waiting, slot, 0),
        |(mut waiting, slot, mut count)| async move {
            match waiting.events.recv().await {
                Some(Event::Chunk(bytes)) => {
                    count += 1;
                    if count == BATCH {
                        waiting.upload.received().await;
                        count = 0;
                    }
                    Ok(Some((bytes, (waiting, slot, count))))
                }
                Some(Event::End(None)) => Ok(None),
                _ => Err(std::io::Error::other("the provider answer broke off")),
            }
        },
    );
    let mut response = Response::new(Body::from_stream(stream));
    *response.status_mut() = status;
    *response.headers_mut() = headers;
    response
}

/// Closing a loopback socket with unread upload bytes can reset it before
/// the agent reads an early answer. Return the answer immediately and
/// briefly drain locally under the same concurrency limit.
fn discard(mut body: Incoming, slot: Arc<SemaphorePermit<'static>>) {
    if !body.is_terminated() {
        tokio::spawn(async move {
            let _slot = slot;
            let _ = timeout(DRAIN_LIMIT, async {
                while let Some(Ok(_)) = body.next().await {}
            })
            .await;
        });
    }
}

/// Pull only as fast as the exit's HTTP writer consumes the upload. The
/// known length is a counter, never a buffer size. EOF on a short body
/// cancels the request instead of turning it into a successful upload.
async fn upload(
    prefix: Vec<Bytes>,
    incoming: &mut Incoming,
    mut left: Option<u64>,
    upload: &super::link::Upload,
) -> Result<(), ()> {
    let mut body = stream::iter(prefix.into_iter().map(Ok)).chain(incoming);
    let mut bytes = Bytes::new();
    while left != Some(0) {
        upload.credit().await?;
        while bytes.is_empty() {
            match body.next().await {
                Some(Ok(next)) => bytes = next,
                None if left.is_none() => return upload.finish().await,
                _ => return Err(()),
            }
        }
        let size = CHUNK.min(bytes.len());
        if let Some(remaining) = &mut left {
            *remaining = remaining.checked_sub(size as u64).ok_or(())?;
        }
        upload.send(pack(bytes.split_to(size).to_vec())).await?;
    }
    Ok(())
}

fn reason(error: ProviderError) -> &'static str {
    match error {
        ProviderError::Busy => "the exit is busy. Wait for another request to finish",
        ProviderError::Chained => "the exit uses another machine for its model requests",
        ProviderError::Unapproved => "add this provider address on the exit machine first",
        ProviderError::Invalid => "check the provider path, method and headers",
        ProviderError::Unreachable => {
            "the exit could not reach the provider. Check the exit's provider settings"
        }
        ProviderError::Interrupted => "the provider answer broke off",
        ProviderError::Timeout => "the provider request timed out",
    }
}

/// Use a non-retryable status for local failures, including an uncertain
/// dispatch. The CLI must not silently submit the same generation again.
fn refusal(text: &str) -> Response {
    let said = json!({
        "type": "error",
        "error": { "type": "invalid_request_error", "message": format!("Weft: {text}") },
    });
    (StatusCode::BAD_REQUEST, Json(said)).into_response()
}

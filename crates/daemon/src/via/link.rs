//! One authenticated tunnel shared by this door's requests. Each HTTP
//! reader has its own window. Neither direction waits for a slow reader
//! on a different request, even while the network writer is blocked.

use std::collections::HashMap;
use std::sync::{Arc, Mutex, Weak};
use std::time::Duration;

use axum::body::Bytes;
use axum::http::{header, HeaderMap, StatusCode};
use tokio::sync::{mpsc, oneshot, watch, Notify, Semaphore};
use tokio::time::{timeout, Instant};
use weft_common::relay::{self, Heard, Meeting, Reader, Writer};
use weft_proto::{
    DaemonToExit as Ask, ExitToDaemon as Answer, Payload, ProviderError, PROTOCOL_VERSION,
};

use super::door::{approved, current};
use super::{chunk, credit, encode, restore, FRAME_LIMIT, IDLE_LIMIT, TICK, WINDOW, WRITE_LIMIT};
use crate::access::{Grants, Route};
use crate::server::Server;

const OPEN_LIMIT: Duration = Duration::from_secs(8);
const SILENCE_LIMIT: Duration = Duration::from_secs(60);

#[derive(Clone)]
pub(super) struct Link {
    route: Arc<Route>,
    out: mpsc::Sender<Write>,
    release: Arc<Notify>,
}

pub(super) enum Failure {
    Offline,
    Refused,
}

impl Failure {
    fn transport(error: anyhow::Error) -> Self {
        if relay::interrupted(&error) {
            Self::Offline
        } else {
            Self::Refused
        }
    }
}

enum Write {
    Fetch {
        server: Weak<Server>,
        target: String,
        id: String,
        text: Arc<str>,
        pending: Pending,
        started: oneshot::Sender<Result<(), Failure>>,
    },
    More(Ask),
}

pub(super) enum Event {
    Head(StatusCode, HeaderMap),
    Chunk(Bytes),
    End(Option<ProviderError>),
}

pub(super) struct Waiting {
    pub events: mpsc::Receiver<Event>,
    pub upload: Upload,
    release: Arc<Notify>,
}

impl Drop for Waiting {
    fn drop(&mut self) {
        self.events.close();
        // Cancellation must always fit, even if the data queue is full.
        self.release.notify_one();
    }
}

pub(super) struct Upload {
    id: String,
    out: mpsc::Sender<Write>,
    window: Arc<Semaphore>,
}

impl Upload {
    pub async fn credit(&self) -> Result<(), ()> {
        self.window.acquire().await.map_err(|_| ())?.forget();
        Ok(())
    }

    pub async fn send(&self, data: Payload) -> Result<(), ()> {
        let message = Ask::Upload {
            id: self.id.clone(),
            data,
        };
        self.out.send(Write::More(message)).await.map_err(|_| ())
    }

    pub async fn finish(&self) -> Result<(), ()> {
        let message = Ask::Finish {
            id: self.id.clone(),
        };
        self.out.send(Write::More(message)).await.map_err(|_| ())
    }

    pub async fn received(&self) {
        let message = Ask::Received {
            id: self.id.clone(),
        };
        let _ = self.out.send(Write::More(message)).await;
    }
}

impl Link {
    pub fn active(&self, route: &Arc<Route>) -> bool {
        Arc::ptr_eq(&self.route, route) && !self.out.is_closed()
    }

    pub async fn open(
        meeting: Meeting,
        route: Arc<Route>,
        mut permissions: watch::Receiver<Grants>,
    ) -> Result<Self, Failure> {
        let (reader, writer) = timeout(OPEN_LIMIT, handshake(&meeting, &route))
            .await
            .map_err(|_| Failure::Offline)??;
        let (out, queue) = mpsc::channel(WINDOW);
        let link = Self {
            route: route.clone(),
            out,
            release: Arc::default(),
        };
        let calls = Calls {
            release: link.release.clone(),
            pending: Mutex::default(),
            pong: Notify::new(),
        };
        tokio::spawn(async move {
            // Never cancel a partial Noise write and reuse its socket.
            tokio::select! {
                biased;
                _ = permissions.wait_for(|g| !current(g, &route)) => {}
                _ = calls.read(reader) => {}
                _ = calls.write(writer, queue, &route) => {}
            }
        });
        Ok(link)
    }

    pub async fn start(
        &self,
        server: &Arc<Server>,
        target: &str,
        text: Arc<str>,
        id: &str,
    ) -> Result<Waiting, Failure> {
        // A full window plus Head and End always fit without blocking
        // receipt of another request's data or control traffic.
        let (events, inbox) = mpsc::channel(WINDOW + 2);
        let window = Arc::new(Semaphore::new(WINDOW));
        let waiting = Waiting {
            events: inbox,
            upload: Upload {
                id: id.to_owned(),
                out: self.out.clone(),
                window: window.clone(),
            },
            release: self.release.clone(),
        };
        let (started, dispatch) = oneshot::channel();
        let pending = Pending {
            events,
            window,
            last: Instant::now(),
            responding: false,
            ended: false,
        };
        self.out
            .send(Write::Fetch {
                server: Arc::downgrade(server),
                id: id.to_owned(),
                target: target.to_owned(),
                text,
                pending,
                started,
            })
            .await
            .map_err(|_| Failure::Offline)?;
        dispatch.await.map_err(|_| Failure::Offline)??;
        Ok(waiting)
    }
}

async fn handshake(meeting: &Meeting, route: &Route) -> Result<(Reader, Writer), Failure> {
    let key = relay::psk(&route.token);
    let wire = relay::dial(meeting, &route.machine_id, &key)
        .await
        .map_err(Failure::transport)?;
    let hello = Ask::Hello {
        protocol: PROTOCOL_VERSION,
        token: route.token.clone(),
    };
    let (mut reader, mut writer) = wire.split();
    writer
        .send(&encode(&hello).map_err(|_| Failure::Refused)?)
        .await
        .map_err(Failure::transport)?;
    loop {
        match reader.recv(FRAME_LIMIT).await.map_err(Failure::transport)? {
            Some(Heard::Text(text)) => match serde_json::from_str::<Answer>(&text) {
                Ok(Answer::Welcome { .. }) => return Ok((reader, writer)),
                _ => return Err(Failure::Refused),
            },
            Some(Heard::Ping) => writer.pong().await.map_err(Failure::transport)?,
            Some(Heard::Pong) => {}
            Some(Heard::Block(_)) => return Err(Failure::Refused),
            None => return Err(Failure::Offline),
        }
    }
}

struct Pending {
    events: mpsc::Sender<Event>,
    window: Arc<Semaphore>,
    last: Instant,
    responding: bool,
    ended: bool,
}

struct Calls {
    pending: Mutex<HashMap<String, Pending>>,
    release: Arc<Notify>,
    pong: Notify,
}

impl Calls {
    async fn read(&self, mut reader: Reader) -> anyhow::Result<()> {
        loop {
            let text = match timeout(SILENCE_LIMIT, reader.recv(FRAME_LIMIT)).await?? {
                Some(Heard::Text(text)) => text,
                Some(Heard::Ping) => {
                    self.pong.notify_one();
                    continue;
                }
                Some(Heard::Pong) => continue,
                Some(Heard::Block(_)) => anyhow::bail!("unexpected provider block"),
                None => return Ok(()),
            };
            let answer = serde_json::from_str::<Answer>(&text)?;
            let id = match &answer {
                Answer::Uploaded { id }
                | Answer::Head { id, .. }
                | Answer::Chunk { id, .. }
                | Answer::End { id, .. } => id,
                _ => anyhow::bail!("unexpected provider greeting"),
            };
            let mut calls = self.pending.lock().unwrap();
            let Some(call) = calls.get_mut(id) else {
                continue;
            };
            if call.events.is_closed() || call.ended {
                continue;
            }
            call.last = Instant::now();
            let event = match answer {
                Answer::Uploaded { .. } => {
                    credit(&call.window)?;
                    continue;
                }
                Answer::Head {
                    status, headers, ..
                } if !call.responding => {
                    call.responding = true;
                    let status = StatusCode::from_u16(status)?;
                    let mut headers = restore(headers)?;
                    // The agent must not follow a provider redirect with
                    // the credentials it sent to the loopback address.
                    if status.is_redirection() {
                        headers.remove(header::LOCATION);
                    }
                    Event::Head(status, headers)
                }
                Answer::Chunk { data, .. } if call.responding => Event::Chunk(chunk(data)?.into()),
                Answer::End { error, .. } => {
                    call.ended = true;
                    self.release.notify_one();
                    Event::End(error)
                }
                _ => anyhow::bail!("unexpected provider reply"),
            };
            if let Err(mpsc::error::TrySendError::Full(_)) = call.events.try_send(event) {
                anyhow::bail!("provider exceeded response window");
            }
        }
    }

    /// No socket I/O under the table lock. Releases bypass queued data,
    /// and any queued chunks for a released or answered call are skipped.
    async fn write(
        &self,
        mut writer: Writer,
        mut queue: mpsc::Receiver<Write>,
        route: &Arc<Route>,
    ) -> anyhow::Result<()> {
        let mut tick = tokio::time::interval_at(Instant::now() + TICK, TICK);
        let mut used = Instant::now();
        loop {
            tokio::select! {
                biased;
                _ = self.release.notified() => {
                    for id in self.finished() {
                        timeout(WRITE_LIMIT, writer.send(&encode(&Ask::Release { id })?)).await??;
                        used = Instant::now();
                    }
                }
                _ = tick.tick() => {
                    if self.pending.lock().unwrap().is_empty() && used.elapsed() >= IDLE_LIMIT {
                        return Ok(());
                    }
                    self.release.notify_one();
                    timeout(WRITE_LIMIT, writer.ping()).await??;
                }
                _ = self.pong.notified() => timeout(WRITE_LIMIT, writer.pong()).await??,
                next = queue.recv() => match next {
                    Some(Write::Fetch { server, target, id, text, pending, started }) => {
                        let Some(server) = server.upgrade() else { return Ok(()) };
                        if !*server.node.clock.online.borrow() || !current(&server.access.watch().borrow(), route) {
                            return Ok(());
                        }
                        if !approved(&server, &target) {
                            let _ = started.send(Err(Failure::Refused));
                            continue;
                        }
                        // The irreversible boundary. Before it, a dropped
                        // sender proves no Fetch was attempted. After it
                        // even an ambiguous write error must not retry.
                        if started.send(Ok(())).is_err() {
                            continue;
                        }
                        self.pending.lock().unwrap().insert(id, pending);
                        timeout(WRITE_LIMIT, writer.send(&text)).await??;
                    }
                    Some(Write::More(message)) => {
                        let (id, upload) = match &message {
                            Ask::Upload { id, .. } | Ask::Finish { id } => (id, true),
                            Ask::Received { id } => (id, false),
                            _ => unreachable!(),
                        };
                        {
                            let mut calls = self.pending.lock().unwrap();
                            let Some(call) = calls.get_mut(id) else { continue };
                            if call.events.is_closed() || call.ended || (upload && call.responding) {
                                continue;
                            }
                            call.last = Instant::now();
                        }
                        timeout(WRITE_LIMIT, writer.send(&encode(&message)?)).await??;
                    }
                    None => return Ok(()),
                }
            }
        }
    }

    fn finished(&self) -> Vec<String> {
        let mut done = Vec::new();
        self.pending.lock().unwrap().retain(|id, call| {
            if !call.ended && !call.events.is_closed() {
                if call.last.elapsed() < IDLE_LIMIT {
                    return true;
                }
                let _ = call
                    .events
                    .try_send(Event::End(Some(ProviderError::Timeout)));
            }
            done.push(id.clone());
            false
        });
        done
    }
}

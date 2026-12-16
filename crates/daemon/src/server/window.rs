//! Large blocks and live traffic have separate windows. Only their producers
//! wait for credit. Control replies and heartbeats bypass both.

use std::collections::VecDeque;
use std::io::Write;
use std::sync::{Arc, Mutex};
use std::time::Instant;

use axum::extract::ws::Message;
use base64::{engine::general_purpose::STANDARD as BASE64, Engine};
use flate2::{write::DeflateEncoder, Compression};
use tokio::sync::{mpsc, Semaphore, SemaphorePermit};
use weft_common::relay::FRAME_MAX;
use weft_common::serve::frame;
use weft_proto::{DaemonToClient as Msg, Lane, Reply};

const CREDITS: usize = 4;
// Several small state frames arrive together on open. Charge in fractions
// of a KiB so they and a preview fit without waiting another round trip.
const LIVE_UNIT: usize = 256;
const LIVE_UNITS: usize = (24 << 10) / LIVE_UNIT;
pub const PAGE: usize = 384 << 10;
const WIRE: usize = 80 << 10;
const START: usize = 8 << 10;
const TOO_LARGE: &str = "This result exceeds the transfer limit.";

#[derive(Clone)]
pub struct Window {
    out: mpsc::Sender<Message>,
    credits: Arc<Semaphore>,
    pace: Arc<Mutex<Pace>>,
    live: Arc<Semaphore>,
    assembling: Arc<Semaphore>,
    bulk: Arc<Semaphore>,
    queries: Arc<Semaphore>,
}

impl Window {
    pub fn new(out: mpsc::Sender<Message>) -> Self {
        Self {
            out,
            credits: Arc::new(Semaphore::new(CREDITS)),
            pace: Arc::new(Mutex::new(Pace::default())),
            live: Arc::new(Semaphore::new(LIVE_UNITS)),
            assembling: Arc::new(Semaphore::new(FRAME_MAX)),
            bulk: Arc::new(Semaphore::new(2)),
            queries: Arc::new(Semaphore::new(8)),
        }
    }

    pub fn received(&self) {
        if self.pace.lock().unwrap().received() {
            self.credits.add_permits(1);
        }
    }

    pub fn updated(&self) {
        if let Some(units) = self.pace.lock().unwrap().updates.pop_front() {
            self.live.add_permits(units);
        }
    }

    /// Acquire before reading a file, building a diff or serializing a reply.
    /// Directory listings and other small requests never wait behind files.
    pub async fn query(&self, bulk: bool) -> Option<SemaphorePermit<'_>> {
        let jobs = if bulk { &self.bulk } else { &self.queries };
        tokio::select! {
            _ = self.out.closed() => None,
            job = jobs.acquire() => job.ok(),
        }
    }

    pub async fn send(&self, message: &Msg) -> Result<(), ()> {
        self.out
            .send(frame(message).map_err(|_| ())?)
            .await
            .map_err(|_| ())
    }

    pub async fn reply(&self, request_id: String, reply: Reply) {
        let lane = Lane::Request(request_id.clone());
        if self
            .transfer(
                lane,
                Msg::Response {
                    request_id: request_id.clone(),
                    reply,
                },
            )
            .await
            .is_err()
        {
            let _ = self
                .send(&Msg::Response {
                    request_id,
                    reply: Reply::Failed {
                        text: TOO_LARGE.into(),
                    },
                })
                .await;
        }
    }

    /// One producer per lane. Once a client has all the chunks it delivers
    /// the frame exactly as it would a small message on the same stream.
    pub async fn transfer(&self, lane: Lane, message: Msg) -> Result<(), ()> {
        let wrapped = match lane {
            Lane::Stream(stream)
            | Lane::Draft { draft: stream }
            | Lane::Side { side: stream }
            | Lane::Queue { queue: stream }
            | Lane::Controls { controls: stream }
            | Lane::Status { status: stream } => Msg::Update {
                stream,
                message: Box::new(message),
            },
            Lane::Request(_) => message,
        };
        // Serialize a small envelope exactly once. Stop at the first byte
        // past the live window before allocating anything for a bulk reply.
        if let Some(text) = encode(&wrapped, 8192) {
            let units = text.len().div_ceil(LIVE_UNIT);
            let frame = Message::Text(text.into());
            if !matches!(lane, Lane::Request(_)) {
                let permit = tokio::select! {
                    _ = self.out.closed() => return Err(()),
                    got = self.live.acquire_many(units as u32) => got.map_err(|_| ())?,
                };
                let slot = self.out.reserve().await.map_err(|_| ())?;
                let mut pace = self.pace.lock().unwrap();
                pace.updates.push_back(units);
                slot.send(frame);
                permit.forget();
                return Ok(());
            }
            return self.out.send(frame).await.map_err(|_| ());
        }
        let message = match wrapped {
            Msg::Update { message, .. } => *message,
            message => message,
        };
        // History pages usually fit the first reservation. Larger replies
        // wait for their measured size without holding a partial reservation.
        let fast = self
            .assembling
            .try_acquire_many((2 * PAGE) as u32)
            .ok()
            .and_then(|space| encode(&message, 2 * PAGE).map(|s| (space, s.into_bytes())));
        let (_space, json) = match fast {
            Some(ready) => ready,
            None => {
                let (size, message) = tokio::task::spawn_blocking(move || {
                    (crate::session::json_bytes(&message), message)
                })
                .await
                .map_err(|_| ())?;
                if size > FRAME_MAX {
                    return Err(());
                }
                let space = tokio::select! {
                    _ = self.out.closed() => return Err(()),
                    got = self.assembling.acquire_many(size as u32) => got.map_err(|_| ())?,
                };
                let json = tokio::task::spawn_blocking(move || encode(&message, size))
                    .await
                    .map_err(|_| ())?
                    .ok_or(())?;
                (space, json.into_bytes())
            }
        };
        let mut at = 0;
        let mut ratio = None;
        let mut bytes = json;
        while at < bytes.len() {
            let permit = tokio::select! {
                _ = self.out.closed() => return Err(()),
                acquired = self.credits.acquire() => acquired.map_err(|_| ())?,
            };
            let target = self.pace.lock().unwrap().target.unwrap_or(START);
            let (rest, used, data) = tokio::task::spawn_blocking(move || {
                let tail = &bytes[at..];
                let size = ratio.map_or(PAGE, |(raw, encoded)| target * raw / encoded);
                let mut used = tail.len().min(size.clamp(target / 2, PAGE));
                let mut data = compress(&tail[..used])?;
                if data.len() > (target + target / 8).min(WIRE) {
                    used = (used * target / data.len()).max(target / 2);
                    data = compress(&tail[..used])?;
                    if data.len() > (target * 2).min(WIRE) {
                        used = target / 2;
                        data = compress(&tail[..used])?;
                    }
                }
                Ok::<_, ()>((bytes, used, data))
            })
            .await
            .map_err(|_| ())??;
            bytes = rest;
            let encoded = data.len();
            ratio = Some((used, encoded));
            at += used;
            let chunk = frame(&Msg::Chunk {
                lane: lane.clone(),
                data,
                last: at == bytes.len(),
            })
            .map_err(|_| ())?;
            let slot = self.out.reserve().await.map_err(|_| ())?;
            // Record sizes in socket order, even across concurrent producers.
            let mut pace = self.pace.lock().unwrap();
            pace.pending.push_back(encoded);
            slot.send(chunk);
            permit.forget();
        }
        Ok(())
    }
}

/// No allocation follows a length hint in the message. A partial write
/// means the caller must reserve more space and retry the complete frame.
fn encode(message: &Msg, limit: usize) -> Option<String> {
    struct Capped(Vec<u8>, usize);
    impl Write for Capped {
        fn write(&mut self, part: &[u8]) -> std::io::Result<usize> {
            if self.0.len() + part.len() > self.1 {
                return Ok(0);
            }
            self.0.extend_from_slice(part);
            Ok(part.len())
        }

        fn flush(&mut self) -> std::io::Result<()> {
            Ok(())
        }
    }
    let mut capped = Capped(Vec::with_capacity(512), limit);
    serde_json::to_writer(&mut capped, message).ok()?;
    String::from_utf8(capped.0).ok()
}

/// Estimate throughput from the spacing of acknowledgements, excluding
/// idle periods and the initial round trip. Aim for about 70 ms per block
/// so a slow connection can still slip an interactive reply between blocks.
#[derive(Default)]
struct Pace {
    pending: VecDeque<usize>,
    updates: VecDeque<usize>,
    last: Option<Instant>,
    target: Option<usize>,
}

impl Pace {
    fn received(&mut self) -> bool {
        let Some(bytes) = self.pending.pop_front() else {
            return false;
        };
        let now = Instant::now();
        if let Some(last) = self.last {
            let ms = now.duration_since(last).as_millis().max(1) as usize;
            let current = self.target.unwrap_or(START);
            let estimate = (bytes * 70 / ms).clamp(4 << 10, WIRE.min(3 * current));
            self.target = Some((current + estimate) / 2);
        }
        self.last = (!self.pending.is_empty()).then_some(now);
        true
    }
}

fn compress(bytes: &[u8]) -> Result<String, ()> {
    let mut encoder = DeflateEncoder::new(Vec::new(), Compression::fast());
    encoder.write_all(bytes).map_err(|_| ())?;
    Ok(BASE64.encode(encoder.finish().map_err(|_| ())?))
}

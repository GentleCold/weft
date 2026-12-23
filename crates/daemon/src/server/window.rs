//! Large blocks and live traffic have separate windows. Only their producers
//! wait for credit. Control replies and heartbeats bypass both.

use std::collections::VecDeque;
use std::io::Write;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use axum::extract::ws::Message;
use flate2::{write::DeflateEncoder, Compression};
use tokio::sync::{mpsc, OwnedSemaphorePermit, Semaphore};
use weft_common::relay::FRAME_MAX;
use weft_common::serve::frame;
use weft_proto::{DaemonToClient as Msg, Lane, Reply};

const CREDITS: usize = 4;
const MAX_CREDITS: usize = 16;
// Several small state frames arrive together on open. Charge in fractions
// of a KiB so they and a preview fit without waiting another round trip.
const LIVE_UNIT: usize = 256;
const LIVE_UNITS: usize = (24 << 10) / LIVE_UNIT;
pub const PAGE: usize = 384 << 10;
// Leave room for the header, packet flag and Noise tag in one message.
const WIRE: usize = 60 << 10;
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
        let returned = self.pace.lock().unwrap().received(Instant::now());
        if returned > 0 {
            self.credits.add_permits(returned);
        }
    }

    pub fn updated(&self) {
        if let Some(units) = self.pace.lock().unwrap().updates.pop_front() {
            self.live.add_permits(units);
        }
    }

    /// Acquire before reading a file, building a diff or serializing a reply.
    /// Directory listings and other small requests never wait behind files.
    pub async fn query(&self, bulk: bool) -> Option<OwnedSemaphorePermit> {
        let jobs = if bulk { &self.bulk } else { &self.queries };
        tokio::select! {
            _ = self.out.closed() => None,
            job = jobs.clone().acquire_owned() => job.ok(),
        }
    }

    pub async fn send(&self, message: &Msg) -> Result<(), ()> {
        self.out
            .send(frame(message).map_err(|_| ())?)
            .await
            .map_err(|_| ())
    }

    pub async fn reply(&self, request_id: String, mut reply: Reply) {
        let lane = Lane::Request(request_id.clone());
        if let Reply::File { bytes, .. } = &mut reply {
            if !bytes.is_empty() {
                let raw = std::mem::take(bytes);
                if self.parts(lane.clone(), raw, true).await.is_err() {
                    reply = Reply::Failed {
                        text: TOO_LARGE.into(),
                    };
                }
            }
        }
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
        self.parts(lane, json, false).await
    }

    async fn parts(&self, lane: Lane, mut bytes: Vec<u8>, raw: bool) -> Result<(), ()> {
        let file_size = raw.then_some(bytes.len() as u32);
        let mut at = 0;
        let mut ratio = None;
        while at < bytes.len() {
            let permit = tokio::select! {
                _ = self.out.closed() => return Err(()),
                acquired = self.credits.acquire() => acquired.map_err(|_| ())?,
            };
            let target = self
                .pace
                .lock()
                .unwrap()
                .begin(Instant::now(), &self.credits);
            // Raw blocks share cancellation, acknowledgements and backpressure
            // with JSON without a compression task or an intermediate copy.
            let (chunk, encoded) = if raw {
                let end = (at + target).min(bytes.len());
                let data = &bytes[at..end];
                at = end;
                (
                    block(lane.clone(), at == bytes.len(), file_size, data)?,
                    data.len(),
                )
            } else {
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
                (
                    block(lane.clone(), at == bytes.len(), None, &data)?,
                    encoded,
                )
            };
            let slot = self.out.reserve().await.map_err(|_| ())?;
            // Record enqueue times and sizes in socket order across producers.
            let mut pace = self.pace.lock().unwrap();
            pace.pending.push_back((Instant::now(), encoded, raw));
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

/// Aim for 70 ms per block so interactive replies can pass between blocks.
const BLOCK_US: u128 = 70_000;

#[derive(Default)]
struct Pace {
    pending: VecDeque<(Instant, usize, bool)>,
    updates: VecDeque<usize>,
    last: Option<(Instant, Instant)>,
    target: Option<usize>,
    fastest: Option<Duration>,
    extra: usize,
    rate: Sample,
    fast_file: bool,
    idle_since: Option<Instant>,
}

#[derive(Default)]
struct Sample {
    send: u128,
    ack: u128,
    bytes: usize,
    count: usize,
}

impl Sample {
    // A credit stall is visible a second time as a gap in acknowledgments.
    // Don't include that time in the estimate of the link's capacity.
    fn record(
        &mut self,
        send: u128,
        ack: u128,
        bytes: usize,
        current: usize,
        lag: u128,
    ) -> Option<usize> {
        if send > 2 * BLOCK_US && ack <= 2 * send {
            return None;
        }
        if ack > 5 * BLOCK_US && lag > 6 * BLOCK_US {
            // A sharp drop cannot wait for the next group of blocks.
            *self = Self::default();
            return Some(((bytes as u128 * BLOCK_US / ack) as usize).clamp(current / 2, current));
        }
        self.send += send;
        self.ack += ack;
        self.bytes += bytes;
        self.count += 1;
        let elapsed = self.send.max(self.ack).max(1);
        // Batch jittery ACKs. A fast path needs fewer samples to ramp up.
        let fast = lag < BLOCK_US && elapsed < 2 * BLOCK_US;
        if self.count < (if fast { 2 } else { 5 }) && elapsed < 7 * BLOCK_US {
            return None;
        }
        let group = std::mem::take(self);
        let estimate = (group.bytes as u128 * BLOCK_US / elapsed) as usize;
        let backed_up = lag > 4 * BLOCK_US && group.send * 4 < group.ack * 3;
        (estimate >= current || backed_up).then_some(((estimate + current) / 2).min(2 * current))
    }
}

impl Pace {
    fn begin(&mut self, now: Instant, credits: &Semaphore) -> usize {
        // A phone can move to a different link between two visits. Only
        // retire unused credits. Other producers may already hold a permit.
        if self
            .idle_since
            .take()
            .is_some_and(|last| now.duration_since(last) >= Duration::from_secs(20))
        {
            self.fastest = None;
            self.fast_file = false;
            self.target = None;
            self.extra -= credits.forget_permits(self.extra);
        }
        self.target.unwrap_or(START)
    }

    fn received(&mut self, now: Instant) -> usize {
        let Some((sent, bytes, raw)) = self.pending.pop_front() else {
            return 0;
        };
        let rtt = now.duration_since(sent);
        let base = self.fastest.map_or(rtt, |old| old.min(rtt));
        self.fastest = Some(base);
        let lag = (rtt - base).as_micros();
        if let Some((previous, acked)) = self.last {
            let send = sent.duration_since(previous).as_micros();
            let ack = now.duration_since(acked).as_micros();
            if let Some(size) =
                self.rate
                    .record(send, ack, bytes, self.target.unwrap_or(START), lag)
            {
                // At the packet ceiling an estimate twice that size signals
                // spare capacity. Grow the flight only on a responsive link.
                self.fast_file = raw && size >= 2 * WIRE;
                self.target = Some(size.clamp(1024, WIRE));
            }
        }
        self.last = (!self.pending.is_empty()).then_some((sent, now));
        if self.last.is_none() {
            self.rate = Sample::default();
            self.idle_since = Some(now);
        }
        // Cover one measured round trip and bound outstanding bulk bytes.
        // Grow faster only with a full window on a responsive connection.
        let size = self.target.unwrap_or(START);
        // Once file blocks reach the packet ceiling, fill the remaining
        // byte budget with credits while acknowledgements keep up.
        let target = if raw && size == WIRE {
            MAX_CREDITS
        } else {
            (base.as_micros() / BLOCK_US) as usize
        };
        let credits = CREDITS + self.extra;
        let budget = if !raw || !self.fast_file || lag >= 2 * BLOCK_US {
            512 << 10
        } else if lag >= BLOCK_US {
            // Hold steady while extra blocks have filled the pipe.
            credits * size
        } else {
            1 << 20
        };
        let desired = target.min(budget / size).clamp(CREDITS, MAX_CREDITS);
        if self.extra > 0 && (credits > desired || lag > 9 * BLOCK_US) {
            self.extra -= 1;
            0
        } else if credits < desired && self.pending.len() + 1 >= credits && lag < 4 * BLOCK_US {
            let ramp = self.rate.count > 0 && lag < 2 * BLOCK_US && size > 2048;
            let n = (desired - credits).min(if ramp { 2 } else { 1 });
            self.extra += n;
            1 + n
        } else {
            1
        }
    }
}

fn block(lane: Lane, last: bool, file_size: Option<u32>, data: &[u8]) -> Result<Message, ()> {
    let mut packet = Vec::with_capacity(data.len() + 96);
    serde_json::to_writer(
        &mut packet,
        &Msg::Chunk {
            lane,
            last,
            file_size,
        },
    )
    .map_err(|_| ())?;
    if packet.len() > 1024 || data.len() > WIRE {
        return Err(());
    }
    packet.push(b'\n');
    packet.extend_from_slice(data);
    Ok(Message::Binary(packet.into()))
}

fn compress(bytes: &[u8]) -> Result<Vec<u8>, ()> {
    let mut encoder = DeflateEncoder::new(Vec::new(), Compression::fast());
    encoder.write_all(bytes).map_err(|_| ())?;
    encoder.finish().map_err(|_| ())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn one_authenticated_packet_fits_even_an_escaped_request_id() {
        let request = "\0\n".repeat(64);
        let data = vec![b'\n'; WIRE];
        let Message::Binary(bytes) =
            block(Lane::Request(request.clone()), true, None, &data).unwrap()
        else {
            panic!("expected a binary block");
        };
        assert!(bytes.len() + 17 <= 65_535);
        let mut parts = bytes.splitn(2, |&b| b == b'\n');
        let header: Msg = serde_json::from_slice(parts.next().unwrap()).unwrap();
        assert!(
            matches!(header, Msg::Chunk { lane: Lane::Request(id), last: true, file_size: None } if id == request)
        );
        assert_eq!(parts.next().unwrap(), data);
        assert!(block(Lane::Stream(2), false, None, &vec![0; WIRE + 1]).is_err());
    }

    #[test]
    fn long_round_trips_preserve_throughput_until_bandwidth_drops() {
        for (rtt, jitter) in [(600, [0; 7]), (1000, [0, 45, 3, 22, 10, 50, 14])] {
            let mut pace = Pace::default();
            let mut now = Instant::now();
            let mut wire = now;
            // Refill one credit per ACK. The link serializes the blocks
            // and the return path adds jitter without reordering ACKs.
            for i in 0..64 {
                while pace.pending.len() < CREDITS {
                    pace.pending
                        .push_back((now, pace.target.unwrap_or(START), false));
                }
                let (sent, bytes, _) = pace.pending[0];
                let rate = if i < 32 { 1 << 20 } else { 128 << 10 };
                wire = wire.max(sent) + Duration::from_secs_f64(bytes as f64 / rate as f64);
                let delay = rtt + jitter[i % jitter.len()];
                now = now.max(wire + Duration::from_millis(delay));
                pace.received(now);
                let target = pace.target.unwrap_or(START);
                // 70 ms carries about 72 KiB at 1 MiB/s and 9 KiB at 128 KiB/s.
                if (16..32).contains(&i) {
                    assert!((40 << 10..=WIRE).contains(&target), "{i}: {target}");
                } else if i >= 32 + CREDITS {
                    assert!((6 << 10..=12 << 10).contains(&target), "{i}: {target}");
                }
            }
        }
    }

    #[test]
    fn distant_link_fills_one_round_trip_and_releases_extra_credits_on_congestion() {
        let mut pace = Pace::default();
        let mut free = CREDITS;
        let mut now = Instant::now();
        let mut wire = now;
        let start = now;
        let mut drained = false;
        for i in 0..140 {
            while free > 0 {
                pace.pending
                    .push_back((now, pace.target.unwrap_or(START), false));
                free -= 1;
            }
            let (sent, bytes, _) = pace.pending[0];
            let rate = if i < 60 { 128 << 10 } else { 24 << 10 };
            wire = wire.max(sent) + Duration::from_secs_f64(bytes as f64 / rate as f64);
            now = wire + Duration::from_secs(1);
            free += pace.received(now);
            assert_eq!(free + pace.pending.len(), CREDITS + pace.extra);
            assert!(free + pace.pending.len() <= MAX_CREDITS);
            if i == 59 {
                assert!(pace.extra > 0);
                assert!(now.duration_since(start) < Duration::from_secs(9));
            }
            if i > 60 && pace.extra == 0 {
                drained = true;
            }
            // At 24 KiB/s, a 4 KiB minimum would keep over a second
            // of traffic queued. Check both goodput and queuing delay
            // once the blocks in flight at the old rate have drained.
            if i >= 96 {
                assert!((1500..=2000).contains(&pace.target.unwrap()));
                assert!(now.duration_since(sent) < Duration::from_millis(1300));
            }
        }
        assert!(drained);
        while !pace.pending.is_empty() {
            free += pace.received(now + Duration::from_secs(5));
        }
        assert_eq!(free, CREDITS);
        assert_eq!(pace.received(now), 0);
    }

    #[test]
    fn fast_file_reads_grow_within_the_byte_budget_and_return_live_credits() {
        let mut now = Instant::now();
        let mut pace = Pace {
            target: Some(WIRE),
            ..Pace::default()
        };
        for raw in [true, false] {
            // First drain blocks already in flight, then measure a full
            // window of the new traffic class.
            for _ in 0..2 * MAX_CREDITS {
                while pace.pending.len() < CREDITS + pace.extra {
                    pace.pending.push_back((now, WIRE, raw));
                }
                now += Duration::from_millis(if raw { 4 } else { 10 });
                pace.received(now);
                assert!((CREDITS + pace.extra) * WIRE <= 1 << 20);
            }
            if raw {
                assert!((CREDITS + pace.extra) * WIRE > 512 << 10);
            } else {
                assert_eq!(pace.extra, 0);
            }
        }
    }

    #[tokio::test]
    async fn file_blocks_precede_the_digest_and_share_the_ack_window() {
        let (sender, mut inbox) = mpsc::channel(16);
        let window = Window::new(sender);
        let bytes = vec![0xab; (1 << 20) + 7];
        let size = bytes.len() as u64;
        let reply = Reply::File {
            path: "clip.mp4".into(),
            mime: "video/mp4".into(),
            size,
            digest: Some("digest".into()),
            data: None,
            bytes: bytes.clone(),
        };
        let send = window.clone();
        let task = tokio::spawn(async move { send.reply("file".into(), reply).await });
        let mut received = Vec::new();
        while let Message::Binary(block) = inbox.recv().await.unwrap() {
            let mut parts = block.splitn(2, |&b| b == b'\n');
            let header: Msg = serde_json::from_slice(parts.next().unwrap()).unwrap();
            let data = parts.next().unwrap();
            assert!(!data.is_empty() && data.len() <= WIRE);
            received.extend_from_slice(data);
            assert!(
                matches!(header, Msg::Chunk { lane: Lane::Request(id), last, file_size: Some(n) }
                if id == "file" && last == (received.len() == bytes.len()) && n as u64 == size)
            );
            window.received();
        }
        task.await.unwrap();
        assert_eq!(received, bytes);
        assert!(window.pace.lock().unwrap().pending.is_empty());
    }

    #[test]
    fn idle_recalibration_preserves_concurrent_reservations() {
        let start = Instant::now();
        let mut pace = Pace {
            target: Some(WIRE),
            fastest: Some(Duration::from_secs(1)),
            extra: MAX_CREDITS - CREDITS,
            idle_since: Some(start),
            ..Pace::default()
        };
        let credits = Semaphore::new(MAX_CREDITS);
        // Another producer already holds several permits when the link
        // changes. It can still enqueue those blocks or cancel its work.
        let reserved = CREDITS + 3;
        let permits = credits.try_acquire_many(reserved as u32).unwrap();
        let now = start + Duration::from_secs(20);
        assert_eq!(pace.begin(now, &credits), START);
        assert_eq!(credits.available_permits(), 0);
        assert_eq!(pace.extra, 3);
        assert!(pace.fastest.is_none());
        permits.forget();
        for _ in 0..reserved {
            pace.pending.push_back((now, START, false));
        }
        for i in 1..=reserved {
            credits.add_permits(pace.received(now + Duration::from_millis(10 * i as u64)));
            assert_eq!(
                credits.available_permits() + pace.pending.len(),
                CREDITS + pace.extra
            );
        }
        assert_eq!(credits.available_permits(), CREDITS);
        assert_eq!(pace.fastest, Some(Duration::from_millis(10)));
    }

    #[test]
    fn compressed_acks_cannot_outrun_the_sender() {
        let mut pace = Pace::default();
        let start = Instant::now();
        for i in 0..CREDITS {
            let sent = start + Duration::from_millis(i as u64 * 70);
            pace.pending.push_back((sent, START, false));
        }
        for _ in 0..CREDITS {
            pace.received(start + Duration::from_secs(1));
            assert_eq!(pace.target.unwrap_or(START), START);
        }
        assert!(pace.last.is_none());
    }

    #[tokio::test]
    async fn cancellation_returns_only_the_unsent_credit() {
        let (sender, mut receiver) = mpsc::channel(1);
        let window = Window::new(sender);
        let reply = || Reply::Failed {
            text: "x".repeat(9000),
        };
        window.reply("first".into(), reply()).await;
        let mut second = Box::pin(window.reply("second".into(), reply()));
        assert!(futures_util::poll!(&mut second).is_pending());
        assert_eq!(window.credits.available_permits(), CREDITS - 2);
        drop(second);
        assert_eq!(window.credits.available_permits(), CREDITS - 1);
        receiver.try_recv().unwrap();
        window.received();
        window.received();
        assert_eq!(window.credits.available_permits(), CREDITS);
    }
}

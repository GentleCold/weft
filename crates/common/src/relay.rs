//! The Hub checks the device and route at each WebSocket upgrade. The
//! relay receives only a derived credential, never the device token.
//! Each daemon listens in its own room. Noise NNpsk0 authenticates a
//! separate pairwise secret and binds the handshake to the room and node.
//! Only the original installation can use its old room during export.
//!
//! After the relay greeting each binary WebSocket message holds one Noise
//! packet. The first two are the handshake. Each subsequent packet carries
//! a flag and a piece of the inner text frame. The Noise limit is 65535
//! bytes, so a long frame travels in pieces. Independently compressed
//! replies and raw uploads each fit in one packet with their JSON header.
//! Two more flags carry a ping and its answer from end to end.

use std::collections::VecDeque;
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr};
use std::sync::{Arc, Mutex, Once};
use std::time::Duration;

use anyhow::Context;
use futures_util::stream::{SplitSink, SplitStream};
use futures_util::{SinkExt, StreamExt};
use sha2::{Digest, Sha256};
use snow::{Builder, TransportState};
use tokio::net::TcpStream;
use tokio::sync::{oneshot, watch};
use tokio::time::Instant;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::tungstenite::http::{HeaderValue, StatusCode};
use tokio_tungstenite::tungstenite::protocol::frame::coding::CloseCode;
use tokio_tungstenite::tungstenite::protocol::WebSocketConfig;
use tokio_tungstenite::tungstenite::{Error, Message};
use tokio_tungstenite::{MaybeTlsStream, WebSocketStream};

use crate::proxy;

const PATTERN: &str = "Noise_NNpsk0_25519_ChaChaPoly_SHA256";
/// The last piece of a text frame.
const LAST: u8 = 0;
/// A piece of a text frame with more to follow.
const MORE: u8 = 1;
const PING: u8 = 2;
const PONG: u8 = 3;
/// A complete block, including its header, in either direction.
const BLOCK: u8 = 4;
/// How much of a text frame goes into one Noise message.
const PIECE: usize = 60_000;
/// An NNpsk0 handshake message carries a 32-byte key and a 16-byte tag.
const HANDSHAKE_BYTES: usize = 48;
/// The largest Noise message.
const NOISE_MAX: usize = 65_535;
/// A text frame put together from pieces may grow to this.
pub const FRAME_MAX: usize = 64 << 20;
/// How many callers may be shaking hands with this node at once. Calling
/// takes no secret, so a caller past this pushes out the one that has been
/// at it longest: one that means it is done in a moment, one that only
/// holds a place is not.
const PENDING_MAX: usize = 32;

const CONNECT_LIMIT: Duration = Duration::from_secs(10);
/// The other end gets this long to take a tunnel and shake hands.
const HANDSHAKE_LIMIT: Duration = Duration::from_secs(10);
const PING_EVERY: Duration = Duration::from_secs(30);
/// The relay answers every ping, so this much silence means it is gone.
const SILENCE_LIMIT: Duration = Duration::from_secs(75);
const RETRY_MAX: Duration = Duration::from_secs(30);

type Socket = WebSocketStream<MaybeTlsStream<TcpStream>>;
/// A secret both ends of a tunnel hold.
pub type Psk = [u8; 32];

/// A daemon room and the caller's independent relay credential.
#[derive(Clone)]
pub struct Meeting {
    /// `wss://host` or `ws://host:port`, without a slash at the end.
    pub relay: String,
    pub room: String,
    /// What a node shows the relay to listen in the room.
    key: String,
}

impl Meeting {
    pub fn new(relay: &str, private: &str) -> Self {
        let key = Sha256::digest(format!("weft relay listen\n{private}"));
        Self {
            relay: relay.to_string(),
            room: hex(&Sha256::digest(key)[..16]),
            key: access_key(private),
        }
    }

    fn url(&self, verb: &str, name: &str) -> String {
        format!("{}/{}/{verb}/{name}", self.relay, self.room)
    }

    /// The caller keeps its own credential when dialing an assigned exit.
    pub fn remote(&self, room: String) -> Self {
        Self {
            relay: self.relay.clone(),
            room,
            key: self.key.clone(),
        }
    }

    /// What both ends of a tunnel to `node` mix into the handshake.
    fn prologue(&self, node: &str) -> Vec<u8> {
        format!("weft relay 2\n{}/{node}", self.room).into_bytes()
    }
}

/// The Hub receives only a hash of this credential during enrollment.
pub fn access_key(private: &str) -> String {
    hex(&Sha256::digest(format!("weft relay access\n{private}")))
}

pub fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|byte| format!("{byte:02x}")).collect()
}

/// Reads a relay address as a user gives it: `host`, `host:port`, or a URL
/// that starts with `wss://`, `https://` or, for a relay on this machine
/// during development, `ws://` or `http://`. Returns it as a WebSocket URL
/// without a slash at the end.
pub fn address(input: &str) -> anyhow::Result<String> {
    let input = input.trim().trim_end_matches('/');
    let (scheme, rest) = match input.split_once("://") {
        Some(("wss" | "https", rest)) => ("wss", rest),
        Some(("ws" | "http", rest)) => ("ws", rest),
        Some(_) => anyhow::bail!("the relay address has to start with wss:// or https://"),
        None => ("wss", input),
    };
    anyhow::ensure!(
        !rest.is_empty()
            && rest.len() <= 320
            && !rest.contains(char::is_whitespace)
            && !rest.contains(['/', '?', '#', '@', '\\', '%']),
        "enter only the Worker domain"
    );
    let url = reqwest::Url::parse(&format!("{scheme}://{rest}"))?;
    let host = url.host_str().unwrap_or_default();
    let local = matches!(host, "localhost" | "127.0.0.1" | "[::1]");
    anyhow::ensure!(
        local
            || (scheme == "wss"
                && host.len() <= 253
                && host.contains('.')
                && host.split('.').all(|label| (1..=63).contains(&label.len())
                    && !label.starts_with('-')
                    && !label.ends_with('-')
                    && label
                        .bytes()
                        .all(|b| b.is_ascii_alphanumeric() || b == b'-'))),
        "use a valid Worker domain and a secure connection"
    );
    Ok(url.origin().ascii_serialization())
}

/// Where a listener on this machine is reached from this machine.
pub fn reachable(listening: SocketAddr) -> SocketAddr {
    let ip = match listening.ip() {
        ip if !ip.is_unspecified() => ip,
        IpAddr::V4(_) => Ipv4Addr::LOCALHOST.into(),
        IpAddr::V6(_) => Ipv6Addr::LOCALHOST.into(),
    };
    SocketAddr::new(ip, listening.port())
}

/// The WebSocket URL of a listener on this machine that a tunnel is
/// carried to.
pub(crate) fn local_url(listening: SocketAddr) -> String {
    format!("ws://{}/ws", reachable(listening))
}

/// The key a tunnel is locked with, from the secret both ends hold.
pub fn psk(secret: &str) -> Psk {
    Sha256::digest(format!("weft relay psk\n{secret}")).into()
}

/// What arrives through a tunnel.
pub enum Heard {
    Text(String),
    Block(Vec<u8>),
    /// The other end asks for a sign of life: answer with `pong`.
    Ping,
    /// The other end answered a ping.
    Pong,
}

/// One end of a tunnel after the handshake.
pub struct Tunnel {
    reader: Reader,
    writer: Writer,
}

// A blocked network write must not prevent the daemon from receiving a
// stop, an answer or a new request. Noise owns both directions' counters.
// Hold its lock for one cipher operation only, never across socket I/O.
pub struct Reader {
    socket: SplitStream<Socket>,
    noise: Arc<Mutex<TransportState>>,
    partial: Vec<u8>,
}

pub struct Writer {
    socket: SplitSink<Socket, Message>,
    noise: Arc<Mutex<TransportState>>,
}

impl Tunnel {
    fn new(socket: Socket, state: TransportState) -> Self {
        let (sink, stream) = socket.split();
        let noise = Arc::new(Mutex::new(state));
        Self {
            reader: Reader {
                socket: stream,
                noise: noise.clone(),
                partial: Vec::new(),
            },
            writer: Writer {
                socket: sink,
                noise,
            },
        }
    }

    pub async fn send(&mut self, text: &str) -> anyhow::Result<()> {
        self.writer.send(text).await
    }

    pub async fn ping(&mut self) -> anyhow::Result<()> {
        self.writer.ping().await
    }

    pub async fn pong(&mut self) -> anyhow::Result<()> {
        self.writer.pong().await
    }

    pub async fn recv(&mut self) -> anyhow::Result<Option<Heard>> {
        self.reader.recv(FRAME_MAX).await
    }

    /// Keep receiving cancellations and flow control while a write waits.
    /// Dropping an unfinished write requires dropping both halves.
    pub fn split(self) -> (Reader, Writer) {
        (self.reader, self.writer)
    }
}

impl Writer {
    pub async fn ping(&mut self) -> anyhow::Result<()> {
        self.seal(PING, &[]).await
    }

    pub async fn pong(&mut self) -> anyhow::Result<()> {
        self.seal(PONG, &[]).await
    }

    pub async fn send(&mut self, text: &str) -> anyhow::Result<()> {
        let bytes = text.as_bytes();
        let mut pieces = bytes.chunks(PIECE).peekable();
        if pieces.peek().is_none() {
            return self.seal(LAST, &[]).await;
        }
        while let Some(piece) = pieces.next() {
            let flag = if pieces.peek().is_some() { MORE } else { LAST };
            self.seal(flag, piece).await?;
        }
        Ok(())
    }

    async fn seal(&mut self, flag: u8, piece: &[u8]) -> anyhow::Result<()> {
        let mut plain = Vec::with_capacity(piece.len() + 1);
        plain.push(flag);
        plain.extend_from_slice(piece);
        let mut sealed = vec![0; plain.len() + 16];
        let length = self
            .noise
            .lock()
            .unwrap()
            .write_message(&plain, &mut sealed)?;
        sealed.truncate(length);
        self.socket.send(Message::binary(sealed)).await?;
        Ok(())
    }
}

// A fixed non-final size bounds both the number of fragments and bytes.
// Empty messages are one LAST packet, never an empty continuation.
fn valid_piece(flag: u8, held: usize, len: usize, limit: usize) -> bool {
    let remaining = limit.min(FRAME_MAX).saturating_sub(held);
    match flag {
        MORE => len == PIECE && len < remaining,
        LAST => len <= PIECE && len <= remaining && (len > 0 || held == 0),
        _ => false,
    }
}

impl Reader {
    /// The next thing the other end says, or `None` when the tunnel closed.
    /// Safe to drop while it waits: nothing that arrived is lost.
    pub async fn recv(&mut self, limit: usize) -> anyhow::Result<Option<Heard>> {
        loop {
            let Some(frame) = self.socket.next().await else {
                return Ok(None);
            };
            let sealed = match frame? {
                Message::Binary(packet) => packet,
                Message::Text(_) => anyhow::bail!("expected a binary Noise packet"),
                Message::Close(Some(close)) if !transport_close(close.code) => {
                    anyhow::bail!("the relay refused the connection")
                }
                Message::Close(_) => return Ok(None),
                _ => continue,
            };
            let mut plain = vec![0; sealed.len()];
            let length = self
                .noise
                .lock()
                .unwrap()
                .read_message(&sealed, &mut plain)?;
            let Some((flag, piece)) = plain[..length].split_first() else {
                anyhow::bail!("empty relay packet")
            };
            match *flag {
                LAST | MORE => {
                    anyhow::ensure!(
                        valid_piece(*flag, self.partial.len(), piece.len(), limit),
                        "invalid relay fragment"
                    );
                    self.partial.extend_from_slice(piece);
                    if *flag == LAST {
                        let whole = std::mem::take(&mut self.partial);
                        return Ok(Some(Heard::Text(String::from_utf8(whole)?)));
                    }
                }
                BLOCK => {
                    anyhow::ensure!(
                        self.partial.is_empty()
                            && !piece.is_empty()
                            && piece.len() <= limit.min(NOISE_MAX - 17),
                        "invalid relay block"
                    );
                    return Ok(Some(Heard::Block(piece.to_vec())));
                }
                PING if piece.is_empty() => return Ok(Some(Heard::Ping)),
                PONG if piece.is_empty() => return Ok(Some(Heard::Pong)),
                _ => anyhow::bail!("invalid relay flag"),
            }
        }
    }
}

/// A TLS control connection to a personal Worker. This never carries
/// session items. Only the local development endpoint can use plain WS.
pub struct Control {
    pub tx: ControlWriter,
    pub rx: ControlReader,
}

pub struct ControlWriter(SplitSink<Socket, Message>);
pub struct ControlReader(SplitStream<Socket>);

impl Control {
    pub async fn dial(worker: &str) -> anyhow::Result<Self> {
        let uri: axum::http::Uri = worker.parse()?;
        let local = matches!(uri.host(), Some("127.0.0.1" | "localhost" | "[::1]"));
        anyhow::ensure!(
            (uri.scheme_str() == Some("wss") || local && uri.scheme_str() == Some("ws"))
                && uri
                    .authority()
                    .is_some_and(|auth| !auth.as_str().contains('@'))
                && uri.path().len() == 33
                && uri.path()[1..].bytes().all(|b| b.is_ascii_hexdigit())
                && uri.query().is_none(),
            "expected a secure Worker domain"
        );
        let socket = open(&format!("{worker}/weft/v1"), None, 8 << 20).await?;
        let (tx, rx) = socket.split();
        Ok(Self {
            tx: ControlWriter(tx),
            rx: ControlReader(rx),
        })
    }
}

impl ControlWriter {
    pub async fn send(&mut self, text: &str) -> anyhow::Result<()> {
        tokio::time::timeout(
            Duration::from_secs(8),
            self.0.send(Message::text(text.to_owned())),
        )
        .await
        .context("Hub write timed out")??;
        Ok(())
    }
}

impl ControlReader {
    pub async fn receive(&mut self) -> anyhow::Result<Option<String>> {
        match self.0.next().await.context("Worker connection closed")?? {
            Message::Text(data) => Ok(Some(data.to_string())),
            Message::Close(_) => anyhow::bail!("Worker closed the connection"),
            _ => Ok(None),
        }
    }
}

// Keep policy and protocol refusals distinct from a dropped peer, even
// after Noise has opened and the caller is waiting for a greeting.
fn transport_close(code: CloseCode) -> bool {
    matches!(
        code,
        CloseCode::Normal
            | CloseCode::Away
            | CloseCode::Error
            | CloseCode::Restart
            | CloseCode::Again
    )
}

/// Only interrupted transport and temporary relay failures warrant another
/// attempt. An explicit refusal or failed authentication ends the call.
pub fn interrupted(error: &anyhow::Error) -> bool {
    use std::io::ErrorKind;
    use tokio_tungstenite::tungstenite::error::ProtocolError;

    let temporary = |io: &std::io::Error| {
        !matches!(
            io.kind(),
            ErrorKind::InvalidData
                | ErrorKind::InvalidInput
                | ErrorKind::PermissionDenied
                | ErrorKind::Unsupported
        )
    };
    match error.downcast_ref::<Error>() {
        Some(Error::Http(response)) => {
            let status = response.status();
            status.is_server_error() || matches!(status.as_u16(), 404 | 408 | 429)
        }
        Some(Error::Io(io)) => temporary(io),
        Some(
            Error::ConnectionClosed
            | Error::Protocol(
                ProtocolError::ResetWithoutClosingHandshake | ProtocolError::HandshakeIncomplete,
            ),
        ) => true,
        _ => {
            error
                .downcast_ref::<std::io::Error>()
                .is_some_and(temporary)
                || error.is::<tokio::time::error::Elapsed>()
        }
    }
}

/// Opens a tunnel to `node`. Fails when the node is not listening, does not
/// answer in time, or holds another secret.
pub async fn dial(meeting: &Meeting, node: &str, psk: &Psk) -> anyhow::Result<Tunnel> {
    open_tunnel(meeting, "connect", node, psk).await
}

/// Agent requests have their own Hub route and a fresh key per approval.
pub async fn agent(meeting: &Meeting, node: &str, psk: &Psk) -> anyhow::Result<Tunnel> {
    open_tunnel(meeting, "agent", node, psk).await
}

/// Thread traffic has its own Hub route and directional Noise key.
pub async fn thread(meeting: &Meeting, node: &str, psk: &Psk) -> anyhow::Result<Tunnel> {
    open_tunnel(meeting, "thread", node, psk).await
}

async fn open_tunnel(
    meeting: &Meeting,
    verb: &str,
    node: &str,
    psk: &Psk,
) -> anyhow::Result<Tunnel> {
    let mut socket = connect(&meeting.url(verb, node), Some(&meeting.key)).await?;
    tokio::time::timeout(HANDSHAKE_LIMIT, async {
        // The relay says `ready` once the node has taken the tunnel.
        match socket.next().await {
            Some(Ok(Message::Text(text))) if text.as_str() == "ready" => {}
            Some(Err(err)) => return Err(err.into()),
            Some(Ok(Message::Close(Some(close)))) if !transport_close(close.code) => {
                anyhow::bail!("the relay refused the connection")
            }
            None | Some(Ok(Message::Close(_))) => {
                return Err(std::io::Error::from(std::io::ErrorKind::UnexpectedEof))
                    .context("the relay closed the tunnel")
            }
            _ => anyhow::bail!("invalid relay greeting"),
        }
        let mut noise = Builder::new(PATTERN.parse()?)
            .psk(0, psk)?
            .prologue(&meeting.prologue(node))?
            .build_initiator()?;
        let mut buffer = [0; 128];
        let length = noise.write_message(&[], &mut buffer)?;
        socket
            .send(Message::binary(buffer[..length].to_vec()))
            .await?;
        let answer = match socket.next().await {
            Some(Ok(Message::Binary(packet))) if packet.len() == HANDSHAKE_BYTES => packet,
            Some(Err(err)) => return Err(err.into()),
            // During Noise a clean close without a reply signals an
            // invalid secret. Only a transient failure can be retried.
            Some(Ok(Message::Close(Some(close))))
                if close.code != CloseCode::Normal && transport_close(close.code) =>
            {
                return Err(std::io::Error::from(std::io::ErrorKind::UnexpectedEof).into())
            }
            None => return Err(std::io::Error::from(std::io::ErrorKind::UnexpectedEof).into()),
            _ => anyhow::bail!("the other end holds another secret"),
        };
        noise.read_message(&answer, &mut buffer)?;
        Ok(Tunnel::new(socket, noise.into_transport_mode()?))
    })
    .await
    .context("the other end did not answer through the relay")?
}

/// Listens in the relay as `node` and hands every tunnel that opens to the
/// local listener at `local` (`ws://127.0.0.1:port/ws`), as if its caller
/// had connected there. `psks` gives the secrets a caller may hold, asked
/// anew for every tunnel. Runs until the process ends.
pub async fn listen(
    meeting: Meeting,
    node: String,
    local: String,
    psks: impl Fn() -> Vec<Psk> + Send + Sync + 'static,
    ready: watch::Sender<bool>,
) {
    let psks = Arc::new(psks);
    let pending = Arc::new(Mutex::new(Pending::default()));
    let mut retry = Duration::from_secs(1);
    loop {
        let started = Instant::now();
        match waiting(&meeting, &node, &local, &psks, &pending, &ready).await {
            Ok(()) => tracing::debug!("the relay closed the connection"),
            Err(err) => tracing::warn!("relay link lost: {err:#}"),
        }
        ready.send_replace(false);
        // A connection that held for a while earns a quick retry.
        if started.elapsed() > RETRY_MAX {
            retry = Duration::from_secs(1);
        }
        tokio::time::sleep(retry).await;
        retry = (retry * 2).min(RETRY_MAX);
    }
}

/// One connection to the relay as a listening node.
async fn waiting(
    meeting: &Meeting,
    node: &str,
    local: &str,
    psks: &Arc<impl Fn() -> Vec<Psk> + Send + Sync + 'static>,
    pending: &Arc<Mutex<Pending>>,
    ready: &watch::Sender<bool>,
) -> anyhow::Result<()> {
    let mut socket = connect(&meeting.url("listen", node), Some(&meeting.key)).await?;
    ready.send_replace(true);
    tracing::info!("listening in the relay");
    let mut heard = Instant::now();
    let mut ping = tokio::time::interval(PING_EVERY);
    loop {
        tokio::select! {
            frame = socket.next() => {
                let Some(frame) = frame else {
                    return Ok(());
                };
                heard = Instant::now();
                let text = match frame? {
                    Message::Text(text) => text,
                    Message::Close(_) => return Ok(()),
                    _ => continue,
                };
                let Some(id) = text.as_str().strip_prefix("open:") else {
                    continue;
                };
                let call = Call {
                    url: meeting.url("accept", id),
                    key: meeting.key.clone(),
                    prologue: meeting.prologue(node),
                    local: local.to_string(),
                };
                let psks = psks.clone();
                let pushed_out = {
                    let mut list = pending.lock().unwrap();
                    let pushed_out = (list.calls.len() >= PENDING_MAX)
                        .then(|| list.calls.pop_front())
                        .flatten();
                    list.next += 1;
                    let id = list.next;
                    let (leave, told) = oneshot::channel();
                    list.calls.push_back((id, leave));
                    let shaking = Shaking { id, told, pending: pending.clone() };
                    tokio::spawn(async move {
                        if let Err(err) = serve(call, psks, shaking).await {
                            tracing::debug!("a tunnel ended: {err:#}");
                        }
                    });
                    pushed_out
                };
                if let Some((_, leave)) = pushed_out {
                    let _ = leave.send(());
                }
            }
            _ = ping.tick() => {
                anyhow::ensure!(heard.elapsed() < SILENCE_LIMIT, "the relay went silent");
                socket.send(Message::text("ping")).await?;
            }
        }
    }
}

/// The callers that are still shaking hands, the oldest first.
#[derive(Default)]
struct Pending {
    next: u64,
    /// Each with the way to tell it to leave.
    calls: VecDeque<(u64, oneshot::Sender<()>)>,
}

/// A caller's place among those shaking hands, given up when dropped.
struct Shaking {
    id: u64,
    /// Hears when a newer caller pushes this one out.
    told: oneshot::Receiver<()>,
    pending: Arc<Mutex<Pending>>,
}

impl Drop for Shaking {
    fn drop(&mut self) {
        let mut list = self.pending.lock().unwrap();
        list.calls.retain(|(id, _)| *id != self.id);
    }
}

/// A tunnel a caller asked for.
struct Call {
    /// Where the node takes it.
    url: String,
    key: String,
    prologue: Vec<u8>,
    /// The node's own listener.
    local: String,
}

/// Takes one tunnel and carries it to the local listener and back.
/// `shaking` is held until the caller has shown its secret.
async fn serve(
    call: Call,
    psks: Arc<impl Fn() -> Vec<Psk> + Send + Sync + 'static>,
    mut shaking: Shaking,
) -> anyhow::Result<()> {
    let mut socket = connect(&call.url, Some(&call.key)).await?;
    // The secrets may come from a database.
    let psks = tokio::task::spawn_blocking(move || psks()).await?;
    let answered = tokio::select! {
        answered = tokio::time::timeout(HANDSHAKE_LIMIT, answer(&mut socket, &psks, &call.prologue)) => {
            answered.context("the caller did not shake hands").and_then(|answered| answered)
        }
        _ = &mut shaking.told => Err(anyhow::anyhow!("newer callers pushed this one out")),
    };
    drop(shaking);
    let noise = match answered {
        Ok(noise) => noise,
        Err(err) => {
            // Said aloud, so the relay lets the caller go at once.
            let _ = socket.close(None).await;
            return Err(err);
        }
    };
    let local = &call.local;
    // The listener is handed frames whole, and hands them back so.
    let whole = WebSocketConfig::default()
        .max_message_size(Some(FRAME_MAX))
        .max_frame_size(Some(FRAME_MAX));
    let (inner, _) = tokio_tungstenite::connect_async_with_config(local, Some(whole), true)
        .await
        .with_context(|| format!("cannot reach {local}"))?;
    let (mut inner_sink, mut inner_stream) = inner.split();
    let Tunnel {
        mut reader,
        mut writer,
    } = Tunnel::new(socket, noise);
    let pong = tokio::sync::Notify::new();
    let incoming = async {
        loop {
            match reader.recv(FRAME_MAX).await? {
                Some(Heard::Text(text)) => inner_sink.send(Message::text(text)).await?,
                Some(Heard::Block(block)) => inner_sink.send(Message::binary(block)).await?,
                Some(Heard::Ping) => {
                    pong.notify_one();
                    inner_sink.send(Message::Ping(Default::default())).await?;
                }
                Some(Heard::Pong) => {}
                None => return Ok(()),
            }
        }
    };
    let outgoing = async {
        loop {
            tokio::select! {
                biased;
                _ = pong.notified() => writer.seal(PONG, &[]).await?,
                frame = inner_stream.next() => match frame {
                    Some(Ok(Message::Text(text))) => writer.send(text.as_str()).await?,
                    Some(Ok(Message::Binary(block))) => {
                        anyhow::ensure!(block.len() <= NOISE_MAX - 17, "oversized relay block");
                        writer.seal(BLOCK, &block).await?;
                    }
                    Some(Ok(Message::Close(_))) | Some(Err(_)) | None => return Ok(()),
                    Some(Ok(_)) => {}
                },
            }
        }
    };
    // Cancel only on connection termination, never between Noise pieces.
    tokio::select! {
        result = incoming => result,
        result = outgoing => result,
    }
}

/// The listening end of the handshake. The caller is let in when its first
/// message opens under one of `psks`.
async fn answer(
    socket: &mut Socket,
    psks: &[Psk],
    prologue: &[u8],
) -> anyhow::Result<TransportState> {
    let first = match socket.next().await {
        Some(Ok(Message::Binary(packet))) if packet.len() == HANDSHAKE_BYTES => packet,
        _ => anyhow::bail!("the caller left"),
    };
    let mut buffer = [0; 128];
    for psk in psks {
        let mut noise = Builder::new(PATTERN.parse()?)
            .psk(0, psk)?
            .prologue(prologue)?
            .build_responder()?;
        if noise.read_message(&first, &mut buffer).is_err() {
            continue;
        }
        let length = noise.write_message(&[], &mut buffer)?;
        socket
            .send(Message::binary(buffer[..length].to_vec()))
            .await?;
        return Ok(noise.into_transport_mode()?);
    }
    // Closing without an answer tells the caller its secret is not ours.
    anyhow::bail!("the caller holds another secret")
}

/// Opens a socket to the relay, straight or through the proxy that the
/// environment names, showing `key` when the node listens or takes a
/// tunnel.
async fn connect(url: &str, key: Option<&str>) -> anyhow::Result<Socket> {
    open(url, key, NOISE_MAX).await
}

async fn open(url: &str, key: Option<&str>, max: usize) -> anyhow::Result<Socket> {
    // Several TLS providers may be linked in; say which one once.
    static PROVIDER: Once = Once::new();
    PROVIDER.call_once(|| {
        let _ = rustls::crypto::aws_lc_rs::default_provider().install_default();
    });
    let mut request = url.into_client_request()?;
    if let Some(key) = key {
        request
            .headers_mut()
            .insert("x-weft-key", HeaderValue::from_str(key)?);
    }
    let config = WebSocketConfig::default()
        .max_message_size(Some(max))
        .max_frame_size(Some(max));
    let secure = request.uri().scheme_str() == Some("wss");
    let host = request
        .uri()
        .host()
        .context("the relay's address has no host")?
        .to_string();
    let port = request
        .uri()
        .port_u16()
        .unwrap_or(if secure { 443 } else { 80 });
    let opening = async {
        let stream = proxy::open(secure, &host, port)
            .await
            .context("cannot reach the relay")?;
        match tokio_tungstenite::client_async_tls_with_config(request, stream, Some(config), None)
            .await
        {
            Ok((socket, _)) => Ok(socket),
            // The relay's word for a node that is not there, or a tunnel
            // that is gone.
            Err(Error::Http(response)) if response.status() == StatusCode::NOT_FOUND => {
                Err(Error::Http(response)).context("the other end is not listening in the relay")
            }
            Err(Error::Http(response)) if response.status() == StatusCode::FORBIDDEN => {
                anyhow::bail!(
                    "the relay refused the connection. Check device authorization and the Hub domain"
                )
            }
            Err(err) => Err(err).context("cannot reach the relay"),
        }
    };
    match tokio::time::timeout(CONNECT_LIMIT, opening).await {
        Ok(result) => result,
        Err(err) => Err(err).context("the relay did not answer"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_full_continuations_can_precede_a_final_fragment() {
        for n in [0, 1, PIECE - 1, PIECE + 1] {
            assert!(!valid_piece(MORE, 0, n, FRAME_MAX));
        }
        assert!(!valid_piece(LAST, PIECE, 0, FRAME_MAX));
        assert!(!valid_piece(MORE, 0, PIECE, PIECE));
        assert!(valid_piece(LAST, 0, 0, FRAME_MAX));
        let mut held = 0;
        while FRAME_MAX - held > PIECE {
            assert!(valid_piece(MORE, held, PIECE, FRAME_MAX));
            held += PIECE;
        }
        assert!(valid_piece(LAST, held, FRAME_MAX - held, FRAME_MAX));
        assert!(!valid_piece(LAST, held, FRAME_MAX - held + 1, FRAME_MAX));
    }
}

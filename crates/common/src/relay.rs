//! Tunnels through the relay: how a device, the hub and the machines reach
//! each other. The relay (`relay/src/index.ts`) pairs two WebSockets and
//! passes frames between them; this module is what the hub and the daemon
//! do at their end. `app/src/lib/tunnel.ts` is the app's end.
//!
//! A hub and its machines meet in one room of the relay. In it the hub
//! listens as `hub` and every daemon under its machine id. To listen, a
//! node shows the relay a key made from the hub's token, and the room's
//! name is the start of that key's hash: whoever holds the token finds the
//! room and may listen in it, whoever knows only its name (a pairing code
//! carries it) may call but not listen, and neither gives the token away.
//!
//! What a tunnel carries is encrypted between its two ends with the Noise
//! pattern `NNpsk0`: both ends prove they hold the same secret, and the
//! relay, which does not, can read nothing and forge nothing. The secret is
//! the hub's token, or the secret of a pairing code for a device that has
//! no token yet. The handshake is tied to the room and the node, so a
//! tunnel that the relay led to another node does not open.
//!
//! On the wire every frame is text: the base64 of one Noise message. The
//! first two are the handshake. After it a message holds one flag byte and
//! a piece of a text frame of the connection the tunnel stands in for; a
//! Noise message is at most 65535 bytes, so a long frame travels in pieces.
//! Two more flags carry a ping and its answer from end to end.

use std::collections::VecDeque;
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr};
use std::sync::{Arc, Mutex, Once};
use std::time::Duration;

use anyhow::Context;
use base64::engine::general_purpose::STANDARD as BASE64;
use base64::Engine;
use futures_util::{SinkExt, StreamExt};
use sha2::{Digest, Sha256};
use snow::{Builder, TransportState};
use tokio::net::TcpStream;
use tokio::sync::oneshot;
use tokio::time::Instant;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::tungstenite::http::{HeaderValue, StatusCode};
use tokio_tungstenite::tungstenite::protocol::WebSocketConfig;
use tokio_tungstenite::tungstenite::{Error, Message};
use tokio_tungstenite::{MaybeTlsStream, WebSocketStream};

use crate::proxy;

/// The name the hub listens under.
pub const HUB_NODE: &str = "hub";

const PATTERN: &str = "Noise_NNpsk0_25519_ChaChaPoly_SHA256";
/// The last piece of a text frame.
const LAST: u8 = 0;
/// A piece of a text frame with more to follow.
const MORE: u8 = 1;
const PING: u8 = 2;
const PONG: u8 = 3;
/// How much of a text frame goes into one Noise message.
const PIECE: usize = 60_000;
/// The largest Noise message.
const NOISE_MAX: usize = 65_535;
/// A text frame put together from pieces may grow to this.
pub const FRAME_MAX: usize = 64 << 20;
/// The longest frame the relay may hand over: the base64 of one Noise
/// message, with room to spare.
const WIRE_MAX: usize = 128 << 10;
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

/// A relay and the room a hub and its machines meet in, as a holder of
/// the hub's token knows them.
#[derive(Clone)]
pub struct Meeting {
    /// `wss://host` or `ws://host:port`, without a slash at the end.
    pub relay: String,
    pub room: String,
    /// What a node shows the relay to listen in the room.
    key: String,
}

impl Meeting {
    /// The room of the hub with this token, at `relay`.
    pub fn new(relay: &str, token: &str) -> Self {
        let key = Sha256::digest(format!("weft relay listen\n{token}"));
        Self {
            relay: relay.to_string(),
            room: hex(&Sha256::digest(key)[..16]),
            key: hex(&key),
        }
    }

    fn url(&self, verb: &str, name: &str) -> String {
        format!("{}/{}/{verb}/{name}", self.relay, self.room)
    }

    /// Dial-only address. No listener credentials are needed by a caller.
    pub fn remote(&self, room: String) -> Self {
        Self {
            relay: self.relay.clone(),
            room,
            key: String::new(),
        }
    }

    /// The Cloudflare rule that fences the relay: what a custom rule of the
    /// relay's domain, with the action Block, has to match. It names every
    /// request to the relay's host whose path is not in this room, so
    /// whoever does not know the room is turned away before the request
    /// reaches the relay, where it would count against the plan.
    pub fn fence(&self) -> String {
        let host = self.relay.split_once("://").map_or("", |(_, rest)| rest);
        let host = host.split(['/', ':']).next().unwrap_or_default();
        format!(
            r#"(lower(http.host) eq "{}" and not starts_with(http.request.uri.path, "/{}/"))"#,
            host.to_ascii_lowercase(),
            self.room
        )
    }

    /// What both ends of a tunnel to `node` mix into the handshake.
    fn prologue(&self, node: &str) -> Vec<u8> {
        format!("weft relay 1\n{}/{node}", self.room).into_bytes()
    }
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
        !rest.is_empty() && rest.len() <= 200 && !rest.contains(char::is_whitespace),
        "the relay address is empty or too long"
    );
    Ok(format!("{scheme}://{rest}"))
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
    /// The other end asks for a sign of life: answer with `pong`.
    Ping,
    /// The other end answered a ping.
    Pong,
}

/// One end of a tunnel after the handshake: text frames in both directions,
/// as on the connection it stands in for.
pub struct Tunnel {
    socket: Socket,
    noise: TransportState,
    /// The pieces so far of a text frame that is still arriving.
    partial: Vec<u8>,
}

impl Tunnel {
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

    /// Asks the other end for a sign of life; it answers with `Heard::Pong`.
    pub async fn ping(&mut self) -> anyhow::Result<()> {
        self.seal(PING, &[]).await
    }

    /// Answers a ping.
    pub async fn pong(&mut self) -> anyhow::Result<()> {
        self.seal(PONG, &[]).await
    }

    /// The next thing the other end says, or `None` when the tunnel closed.
    /// Safe to drop while it waits: nothing that arrived is lost.
    pub async fn recv(&mut self) -> anyhow::Result<Option<Heard>> {
        loop {
            let Some(frame) = self.socket.next().await else {
                return Ok(None);
            };
            let sealed = match frame? {
                Message::Text(text) => BASE64.decode(text.as_bytes())?,
                Message::Close(_) => return Ok(None),
                _ => continue,
            };
            let mut plain = vec![0; sealed.len()];
            let length = self.noise.read_message(&sealed, &mut plain)?;
            let Some((flag, piece)) = plain[..length].split_first() else {
                continue;
            };
            match *flag {
                LAST | MORE => {
                    anyhow::ensure!(
                        self.partial.len() + piece.len() <= FRAME_MAX,
                        "a frame through the relay is too long"
                    );
                    self.partial.extend_from_slice(piece);
                    if *flag == LAST {
                        let whole = std::mem::take(&mut self.partial);
                        return Ok(Some(Heard::Text(String::from_utf8(whole)?)));
                    }
                }
                PING => return Ok(Some(Heard::Ping)),
                PONG => return Ok(Some(Heard::Pong)),
                _ => {}
            }
        }
    }

    async fn seal(&mut self, flag: u8, piece: &[u8]) -> anyhow::Result<()> {
        let mut plain = Vec::with_capacity(piece.len() + 1);
        plain.push(flag);
        plain.extend_from_slice(piece);
        let mut sealed = vec![0; plain.len() + 16];
        let length = self.noise.write_message(&plain, &mut sealed)?;
        self.socket
            .send(Message::text(BASE64.encode(&sealed[..length])))
            .await?;
        Ok(())
    }
}

/// A TLS control connection to a personal Worker. This never carries
/// session items. Only the local development endpoint can use plain WS.
pub struct Control(Socket);

impl Control {
    pub async fn dial(worker: &str) -> anyhow::Result<Self> {
        let uri: axum::http::Uri = worker.parse()?;
        let local = matches!(uri.host(), Some("127.0.0.1" | "localhost" | "[::1]"));
        anyhow::ensure!(
            (uri.scheme_str() == Some("wss") || local && uri.scheme_str() == Some("ws"))
                && uri
                    .authority()
                    .is_some_and(|auth| !auth.as_str().contains('@'))
                && uri.path() == "/"
                && uri.query().is_none(),
            "expected a secure Worker domain"
        );
        Ok(Self(
            open(&format!("{worker}/weft/v1"), None, 8 << 20).await?,
        ))
    }

    pub async fn send(&mut self, text: &str) -> anyhow::Result<()> {
        self.0.send(Message::text(text.to_owned())).await?;
        Ok(())
    }

    pub async fn receive(&mut self) -> anyhow::Result<Option<String>> {
        match self.0.next().await.context("Worker connection closed")?? {
            Message::Text(data) => Ok(Some(data.to_string())),
            Message::Close(_) => anyhow::bail!("Worker closed the connection"),
            _ => Ok(None),
        }
    }
}

/// Opens a tunnel to `node`. Fails when the node is not listening, does not
/// answer in time, or holds another secret.
pub async fn dial(meeting: &Meeting, node: &str, psk: &Psk) -> anyhow::Result<Tunnel> {
    let mut socket = connect(&meeting.url("connect", node), None).await?;
    tokio::time::timeout(HANDSHAKE_LIMIT, async {
        // The relay says `ready` once the node has taken the tunnel.
        match socket.next().await {
            Some(Ok(Message::Text(text))) if text.as_str() == "ready" => {}
            _ => anyhow::bail!("the relay closed the tunnel"),
        }
        let mut noise = Builder::new(PATTERN.parse()?)
            .psk(0, psk)?
            .prologue(&meeting.prologue(node))?
            .build_initiator()?;
        let mut buffer = [0; 128];
        let length = noise.write_message(&[], &mut buffer)?;
        socket
            .send(Message::text(BASE64.encode(&buffer[..length])))
            .await?;
        let answer = match socket.next().await {
            Some(Ok(Message::Text(text))) => BASE64.decode(text.as_bytes())?,
            _ => anyhow::bail!("the other end holds another secret"),
        };
        noise.read_message(&answer, &mut buffer)?;
        Ok(Tunnel {
            socket,
            noise: noise.into_transport_mode()?,
            partial: Vec::new(),
        })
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
) {
    let psks = Arc::new(psks);
    let pending = Arc::new(Mutex::new(Pending::default()));
    let mut retry = Duration::from_secs(1);
    loop {
        let started = Instant::now();
        match waiting(&meeting, &node, &local, &psks, &pending).await {
            Ok(()) => tracing::debug!("the relay closed the connection"),
            Err(err) => tracing::warn!("relay link lost: {err:#}"),
        }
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
) -> anyhow::Result<()> {
    let mut socket = connect(&meeting.url("listen", node), Some(&meeting.key)).await?;
    tracing::info!("listening in the relay at {}", meeting.relay);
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
    let (inner, _) = tokio_tungstenite::connect_async_with_config(local, Some(whole), false)
        .await
        .with_context(|| format!("cannot reach {local}"))?;
    let (mut inner_sink, mut inner_stream) = inner.split();
    let mut tunnel = Tunnel {
        socket,
        noise,
        partial: Vec::new(),
    };
    loop {
        tokio::select! {
            heard = tunnel.recv() => match heard? {
                Some(Heard::Text(text)) => inner_sink.send(Message::text(text)).await?,
                // The listener hears the ping too, as it would from a caller
                // that had connected to it.
                Some(Heard::Ping) => {
                    inner_sink.send(Message::Ping(Default::default())).await?;
                    tunnel.pong().await?;
                }
                Some(Heard::Pong) => {}
                None => break,
            },
            frame = inner_stream.next() => match frame {
                Some(Ok(Message::Text(text))) => tunnel.send(text.as_str()).await?,
                Some(Ok(Message::Close(_))) | Some(Err(_)) | None => break,
                Some(Ok(_)) => {}
            },
        }
    }
    let _ = tunnel.socket.close(None).await;
    let _ = inner_sink.close().await;
    Ok(())
}

/// The listening end of the handshake. The caller is let in when its first
/// message opens under one of `psks`.
async fn answer(
    socket: &mut Socket,
    psks: &[Psk],
    prologue: &[u8],
) -> anyhow::Result<TransportState> {
    let first = match socket.next().await {
        Some(Ok(Message::Text(text))) => BASE64.decode(text.as_bytes())?,
        _ => anyhow::bail!("the caller left"),
    };
    let mut buffer = [0; 128];
    for psk in psks {
        let mut noise = Builder::new(PATTERN.parse()?)
            .psk(0, psk)?
            .prologue(prologue)?
            .build_responder()?;
        if first.len() > NOISE_MAX || noise.read_message(&first, &mut buffer).is_err() {
            continue;
        }
        let length = noise.write_message(&[], &mut buffer)?;
        socket
            .send(Message::text(BASE64.encode(&buffer[..length])))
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
    open(url, key, WIRE_MAX).await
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
                anyhow::bail!("the other end is not listening in the relay")
            }
            Err(Error::Http(response)) if response.status() == StatusCode::FORBIDDEN => {
                anyhow::bail!(
                    "the relay refused this hub's room. If a Cloudflare rule fences the \
                     relay, it was made for another token: `weft-hub fence` prints the \
                     rule for this one"
                )
            }
            Err(err) => Err(err).context("cannot reach the relay"),
        }
    };
    match tokio::time::timeout(CONNECT_LIMIT, opening).await {
        Ok(result) => result,
        Err(_) => anyhow::bail!("the relay did not answer"),
    }
}

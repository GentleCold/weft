//! Keep network I/O independent across machines. Only the per-connection
//! task owns the socket. The registry lock never covers I/O or a channel send.

use std::collections::HashMap;
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::{Arc, LazyLock, Mutex};
use std::time::Duration;

use futures_util::{SinkExt, StreamExt};
use tauri::ipc::{Channel, InvokeResponseBody, Request};
use tokio::sync::{mpsc, oneshot, Semaphore};
use tokio::time::timeout;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::tungstenite::http::HeaderValue;
use tokio_tungstenite::tungstenite::protocol::WebSocketConfig;
use tokio_tungstenite::tungstenite::Message;

const PACKET: usize = 65_535;
const CONTROL: usize = 8 << 20;
// The WebView can pause while native networking keeps running. Only two
// batches may cross the IPC boundary without a receipt from JavaScript.
const BATCH: usize = 256 << 10;
const BATCHES: usize = 2;
const IDLE_PINGS: u8 = if cfg!(mobile) { 10 } else { 0 };
const IDLE_INTERVAL: Duration = Duration::from_secs(30);
type Write = (Message, oneshot::Sender<()>);
static NEXT: AtomicU32 = AtomicU32::new(1);
static SOCKETS: LazyLock<Mutex<HashMap<u32, Peer>>> = LazyLock::new(Mutex::default);

struct Peer {
    packets: bool,
    send: mpsc::Sender<Write>,
    read: Arc<Semaphore>,
    // Removing the entry wakes a pending connection, read or write.
    _cancel: oneshot::Sender<()>,
}

// Keep an idle mobile transport warm while WebView timers are suspended.
// Only actual client writes replenish the budget. WebSocket control frames
// never enter the application channel or consume a Noise nonce.
async fn next_write(
    queue: &mut mpsc::Receiver<Write>,
    remaining: &mut u8,
    interval: Duration,
) -> Option<(Message, Option<oneshot::Sender<()>>)> {
    let write = if *remaining == 0 {
        queue.recv().await?
    } else {
        match timeout(interval, queue.recv()).await {
            Ok(frame) => frame?,
            Err(_) => {
                *remaining -= 1;
                return Some((Message::Ping(Default::default()), None));
            }
        }
    };
    *remaining = IDLE_PINGS;
    Some((write.0, Some(write.1)))
}

pub fn release() {
    SOCKETS.lock().unwrap().clear();
}

#[tauri::command]
pub fn socket_close(id: u32) {
    SOCKETS.lock().unwrap().remove(&id);
}

#[tauri::command]
pub fn socket_drained(id: u32) {
    if let Some(peer) = SOCKETS.lock().unwrap().get(&id) {
        if peer.read.available_permits() < BATCHES {
            peer.read.add_permits(1);
        }
    }
}

#[tauri::command]
pub async fn socket_write(request: Request<'_>) -> Result<(), String> {
    let id: u32 = request
        .headers()
        .get("x-weft-id")
        .and_then(|v| v.to_str().ok())
        .and_then(|s| s.parse().ok())
        .ok_or("missing id")?;
    let (packets, send) = {
        let peers = SOCKETS.lock().unwrap();
        let peer = peers.get(&id).ok_or("closed")?;
        (peer.packets, peer.send.clone())
    };
    let frame = if packets {
        Message::binary(crate::chunk::bytes(&request, PACKET)?.into_owned())
    } else {
        let bytes = crate::chunk::bytes(&request, CONTROL)?.into_owned();
        Message::text(String::from_utf8(bytes).map_err(|_| "invalid control message")?)
    };
    // The WebView accounts for this packet until the socket accepts it.
    // A full native writer slows uploads without blocking inbound frames.
    let (done, written) = oneshot::channel();
    send.send((frame, done)).await.map_err(|_| "closed")?;
    written.await.map_err(|_| "closed".into())
}

fn endpoint(raw: &str, packets: bool) -> Option<tauri::Url> {
    let url = tauri::Url::parse(raw).ok()?;
    let local = matches!(url.host_str()?, "127.0.0.1" | "[::1]" | "localhost");
    if !(url.scheme() == "wss" || url.scheme() == "ws" && local)
        || !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
    {
        return None;
    }
    let mut path = url.path_segments()?;
    let prefix = path.next()?;
    let hex = |s: &str| s.len() == 32 && s.bytes().all(|b| b.is_ascii_hexdigit());
    let valid = hex(prefix)
        && if packets {
            hex(path.next()?) && path.next()? == "connect" && hex(path.next()?)
        } else {
            path.next()? == "weft" && path.next()? == "v1"
        };
    (valid && path.next().is_none()).then_some(url)
}

/// Return the ID immediately for cancellation. On open, send the ID on
/// the ordered channel, then frames, true at batch boundaries, null at EOF.
#[tauri::command]
pub fn socket_run(url: String, key: Option<String>, events: Channel) -> Result<u32, String> {
    let packets = key.is_some();
    let url = endpoint(&url, packets).ok_or("invalid endpoint")?;
    let mut request = url
        .as_str()
        .into_client_request()
        .map_err(|_| "invalid URL")?;
    if let Some(key) = key {
        if key.len() != 64 || !key.bytes().all(|b| b.is_ascii_hexdigit()) {
            return Err("invalid relay key".into());
        }
        request.headers_mut().insert(
            "x-weft-key",
            HeaderValue::from_str(&key).map_err(|_| "invalid key")?,
        );
    }
    let max = if packets { PACKET } else { CONTROL };
    let config = WebSocketConfig::default()
        .max_message_size(Some(max))
        .max_frame_size(Some(max));
    let id = NEXT.fetch_add(1, Ordering::Relaxed);
    let (send, mut queue) = mpsc::channel(1);
    let (cancel, closed) = oneshot::channel();
    let read = Arc::new(Semaphore::new(BATCHES));
    SOCKETS.lock().unwrap().insert(
        id,
        Peer {
            packets,
            send,
            read: read.clone(),
            _cancel: cancel,
        },
    );
    tauri::async_runtime::spawn(async move {
        let run = async {
            let dial = tokio_tungstenite::connect_async_with_config(request, Some(config), true);
            let Ok(Ok((socket, _))) = timeout(Duration::from_secs(10), dial).await else {
                return;
            };
            if events
                .send(InvokeResponseBody::Json(id.to_string()))
                .is_err()
            {
                return;
            }
            let (mut sink, mut stream) = socket.split();
            let read = async {
                let mut remaining = 0usize;
                while let Some(Ok(frame)) = stream.next().await {
                    let charge = frame.len().max(4096);
                    let data = match frame {
                        Message::Text(s) if !packets || s.as_str() == "ready" => {
                            InvokeResponseBody::Json(serde_json::to_string(s.as_str()).unwrap())
                        }
                        Message::Binary(b) if packets => InvokeResponseBody::Raw(b.to_vec()),
                        Message::Ping(_) | Message::Pong(_) => continue,
                        _ => break,
                    };
                    if remaining == 0 {
                        let Ok(batch) = read.acquire().await else {
                            break;
                        };
                        batch.forget();
                        remaining = BATCH;
                    }
                    if events.send(data).is_err() {
                        break;
                    }
                    remaining = remaining.saturating_sub(charge);
                    if remaining == 0
                        && events
                            .send(InvokeResponseBody::Json("true".into()))
                            .is_err()
                    {
                        break;
                    }
                }
            };
            let write = async {
                let mut remaining = 0;
                while let Some((frame, done)) =
                    next_write(&mut queue, &mut remaining, IDLE_INTERVAL).await
                {
                    if !matches!(
                        timeout(Duration::from_secs(30), sink.send(frame)).await,
                        Ok(Ok(()))
                    ) {
                        break;
                    }
                    if let Some(done) = done {
                        let _ = done.send(());
                    }
                }
            };
            tokio::select! { _ = read => {}, _ = write => {} }
        };
        tokio::select! { _ = closed => {}, _ = run => {} }
        socket_close(id);
        let _ = events.send(InvokeResponseBody::Json("null".into()));
    });
    Ok(id)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn idle_control_frames_are_bounded_and_preserve_writes() {
        let (tx, mut rx) = mpsc::channel(1);
        let mut remaining = 1;
        assert!(matches!(
            next_write(&mut rx, &mut remaining, Duration::ZERO).await,
            Some((Message::Ping(_), None))
        ));
        assert_eq!(remaining, 0);
        assert!(timeout(
            Duration::from_millis(10),
            next_write(&mut rx, &mut remaining, Duration::ZERO)
        )
        .await
        .is_err());
        let (done, ack) = oneshot::channel();
        tx.send((Message::text("test"), done)).await.unwrap();
        let (frame, receipt) = next_write(&mut rx, &mut remaining, Duration::ZERO)
            .await
            .unwrap();
        assert_eq!(frame, Message::text("test"));
        assert_eq!(remaining, IDLE_PINGS);
        receipt.unwrap().send(()).unwrap();
        ack.await.unwrap();
        drop(tx);
        remaining = 1;
        assert!(next_write(&mut rx, &mut remaining, Duration::ZERO)
            .await
            .is_none());
    }

    #[test]
    fn separates_signed_control_from_keyed_binary_routes() {
        let segment = "a".repeat(32);
        let root = format!("wss://example.org/{segment}");
        let control = format!("{root}/weft/v1");
        let relay = format!("{root}/{segment}/connect/{segment}");
        assert!(endpoint(&control, false).is_some());
        assert!(endpoint(&relay, true).is_some());
        assert!(endpoint(&relay, false).is_none());
        assert!(endpoint(&control, true).is_none());
        for local in ["127.0.0.1:8080", "[::1]", "localhost"] {
            assert!(endpoint(&format!("ws://{local}/{segment}/weft/v1"), false).is_some());
        }
        for invalid in [
            control.replace("wss:", "ws:"),
            control.replace("wss:", "https:"),
            control.replace("example.org", "user:pass@example.org"),
            format!("{control}?key"),
            format!("{control}#ref"),
            format!("{control}/"),
            relay.replace("/connect/", "/listen/"),
            relay.replace("/connect/", "/%63onnect/"),
            relay.replace(&segment, "other"),
            format!("{relay}/weft/v1"),
        ] {
            assert!(endpoint(&invalid, true).is_none());
            assert!(endpoint(&invalid, false).is_none());
        }
    }
}

//! Model requests that leave through another machine. A machine that cannot
//! reach the provider starts its agents with an address of this daemon in
//! the provider's place (`door`). The daemon hands each request through a
//! tunnel to the daemon of a machine that can (`exit`), which sends it to
//! the provider and passes the answer back as it arrives. The hub says
//! which machine that is (`Machine::via`).
//!
//! A request travels as the agent made it, its key included. The exit puts
//! the provider's address before the path and nothing else, so what comes
//! through a door reaches the provider only.

pub mod door;
pub mod exit;
mod link;

use std::collections::{BTreeMap, HashSet};
use std::time::Duration;

use axum::http::{header, HeaderMap, HeaderName, HeaderValue};
use base64::engine::general_purpose::STANDARD as BASE64;
use base64::Engine;
use tokio::sync::Semaphore;
use weft_proto::Payload;

// Even a base64 chunk fits one Noise piece. Each HTTP consumer returns
// credit in batches, so the relay cannot accumulate a whole slow transfer.
const CHUNK: usize = 32 << 10;
const FRAME_LIMIT: usize = 64 << 10;
const WINDOW: usize = 16;
const BATCH: usize = WINDOW / 2;
const REQUESTS: usize = 32;
const WRITE_LIMIT: Duration = Duration::from_secs(15);
const IDLE_LIMIT: Duration = Duration::from_secs(5 * 60);
const TICK: Duration = Duration::from_secs(20);

fn credit(window: &Semaphore) -> anyhow::Result<()> {
    anyhow::ensure!(
        window.available_permits() <= WINDOW - BATCH,
        "unexpected credit"
    );
    window.add_permits(BATCH);
    Ok(())
}

fn encode(message: &impl serde::Serialize) -> anyhow::Result<String> {
    let text = serde_json::to_string(message)?;
    anyhow::ensure!(text.len() <= FRAME_LIMIT, "provider frame too large");
    Ok(text)
}

/// Headers that are about one connection, not about the request or the
/// answer: each end makes its own.
const OF_THE_CONNECTION: &[&str] = &[
    "connection",
    "content-length",
    "forwarded",
    "proxy-authenticate",
    "trailer",
    "x-original-url",
    "x-rewrite-url",
    "expect",
    "host",
    "keep-alive",
    "proxy-authorization",
    "proxy-connection",
    "te",
    "transfer-encoding",
    "upgrade",
];

fn end_to_end(headers: &HeaderMap) -> impl Fn(&HeaderName) -> bool {
    let local: HashSet<_> = headers
        .get_all(header::CONNECTION)
        .iter()
        .filter_map(|value| value.to_str().ok())
        .flat_map(|value| value.split(','))
        .filter_map(|name| name.trim().parse::<HeaderName>().ok())
        .collect();
    move |name| {
        !OF_THE_CONNECTION.contains(&name.as_str())
            && !name.as_str().starts_with("x-forwarded-")
            && !local.contains(name)
    }
}

/// The headers that go along with a request or an answer.
fn carried(headers: &HeaderMap) -> Vec<(String, Payload)> {
    let keep = end_to_end(headers);
    headers
        .iter()
        .filter(|(name, _)| keep(name))
        .map(|(name, value)| (name.to_string(), pack(value.as_bytes().to_vec())))
        .collect()
}

/// Validate again at the HTTP boundary, even for an authenticated peer.
fn restore(headers: Vec<(String, Payload)>) -> anyhow::Result<HeaderMap> {
    let mut map = HeaderMap::new();
    for (name, value) in headers {
        map.try_append(
            HeaderName::from_bytes(name.as_bytes())?,
            HeaderValue::from_bytes(&unpack(value)?)?,
        )?;
    }
    let keep = end_to_end(&map);
    map.retain(|name, _| keep(name));
    Ok(map)
}

/// Text goes as text, unless it would grow more on its way than base64
/// does: a message is JSON, where a quote or a line break takes two bytes
/// and other control characters six.
fn pack(bytes: Vec<u8>) -> Payload {
    let grown = |byte: &u8| match byte {
        b'"' | b'\\' | b'\n' | b'\r' | b'\t' | 0x08 | 0x0c => 1,
        0..=0x1f => 5,
        _ => 0,
    };
    match String::from_utf8(bytes) {
        Ok(text) if text.as_bytes().iter().map(grown).sum::<usize>() <= text.len() / 3 => {
            Payload::Text(text)
        }
        Ok(text) => Payload::Base64(BASE64.encode(text)),
        Err(binary) => Payload::Base64(BASE64.encode(binary.as_bytes())),
    }
}

fn unpack(payload: Payload) -> anyhow::Result<Vec<u8>> {
    Ok(match payload {
        Payload::Text(text) => text.into_bytes(),
        Payload::Base64(coded) => BASE64.decode(coded)?,
    })
}

fn chunk(payload: Payload) -> anyhow::Result<Vec<u8>> {
    let bytes = unpack(payload)?;
    anyhow::ensure!((1..=CHUNK).contains(&bytes.len()), "invalid provider chunk");
    Ok(bytes)
}

/// Has an agent reach this machine without the proxy the environment
/// names: the door is here. `env` is the agent's own environment, which
/// wins over the daemon's.
pub fn skip_proxy(env: &mut BTreeMap<String, String>) {
    for name in ["NO_PROXY", "no_proxy"] {
        let set = env.get(name).cloned().or_else(|| std::env::var(name).ok());
        let mut hosts = set.unwrap_or_default().trim().to_string();
        if !hosts.is_empty() {
            hosts.push(',');
        }
        hosts.push_str("127.0.0.1,localhost");
        env.insert(name.to_string(), hosts);
    }
}

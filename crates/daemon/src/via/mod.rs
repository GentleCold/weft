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

use std::collections::BTreeMap;

use axum::http::HeaderMap;
use base64::engine::general_purpose::STANDARD as BASE64;
use base64::Engine;
use weft_proto::Payload;

/// Headers that are about one connection, not about the request or the
/// answer: each end makes its own.
const OF_THE_CONNECTION: [&str; 9] = [
    "connection",
    "expect",
    "host",
    "keep-alive",
    "proxy-authorization",
    "proxy-connection",
    "te",
    "transfer-encoding",
    "upgrade",
];

/// The headers that go along with a request or an answer.
fn carried(headers: &HeaderMap) -> Vec<(String, String)> {
    headers
        .iter()
        .filter(|(name, _)| !OF_THE_CONNECTION.contains(&name.as_str()))
        .filter_map(|(name, value)| Some((name.to_string(), value.to_str().ok()?.to_string())))
        .collect()
}

/// Text goes as text, unless it would grow more on its way than base64
/// does: a message is JSON, where a quote or a line break takes two bytes
/// and other control characters six. So a request of the largest size fits
/// a frame of the tunnel whatever it is made of.
fn pack(bytes: Vec<u8>) -> Payload {
    let grown = |byte: &u8| match byte {
        b'"' | b'\\' | b'\n' | b'\r' | b'\t' | 0x08 | 0x0c => 1,
        0..=0x1f => 5,
        _ => 0,
    };
    let growth: usize = bytes.iter().map(grown).sum();
    match String::from_utf8(bytes) {
        Ok(text) if growth <= text.len() / 3 => Payload::Text(text),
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

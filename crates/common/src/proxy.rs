//! The way out to the relay: straight, or through the HTTP proxy that the
//! environment names.
//!
//! `HTTPS_PROXY` counts for a relay at `wss://`, `HTTP_PROXY` for one at
//! `ws://` and `ALL_PROXY` for both, in capitals or in small letters.
//! `NO_PROXY` lists the hosts to reach straight, and a relay on this
//! machine is always reached straight. The proxy is asked for a tunnel
//! with `CONNECT`, so TLS still runs between this program and the relay
//! and the proxy sees only where the tunnel leads.

use std::net::IpAddr;
use std::sync::Once;

use anyhow::Context;
use base64::engine::general_purpose::STANDARD as BASE64;
use base64::Engine;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;

/// The proxy's answer to `CONNECT` may be this long.
const ANSWER_MAX: usize = 8192;

struct Proxy {
    host: String,
    port: u16,
    /// `user:password`, when the proxy asks for one.
    login: Option<String>,
}

/// Opens a TCP stream that leads to `host:port`, through the proxy when
/// the environment names one for it. `secure` says whether TLS will run
/// over the stream, which decides whose proxy variable counts.
pub(crate) async fn open(secure: bool, host: &str, port: u16) -> anyhow::Result<TcpStream> {
    // An IPv6 address comes in brackets from a URL.
    let bare = host.trim_start_matches('[').trim_end_matches(']');
    let Some(proxy) = chosen(secure, bare) else {
        return Ok(TcpStream::connect((bare, port)).await?);
    };
    let place = format!("{}:{}", proxy.host, proxy.port);
    static SAID: Once = Once::new();
    SAID.call_once(|| tracing::info!("going to the relay through the proxy at {place}"));
    let mut stream = TcpStream::connect((proxy.host.as_str(), proxy.port))
        .await
        .with_context(|| format!("cannot reach the proxy at {place}"))?;
    let mut ask = format!("CONNECT {host}:{port} HTTP/1.1\r\nHost: {host}:{port}\r\n");
    if let Some(login) = &proxy.login {
        ask += &format!("Proxy-Authorization: Basic {}\r\n", BASE64.encode(login));
    }
    ask += "\r\n";
    stream.write_all(ask.as_bytes()).await?;
    // Byte by byte, so that nothing of what follows the answer is taken.
    let mut answer = Vec::new();
    let mut byte = [0u8; 1];
    while !answer.ends_with(b"\r\n\r\n") {
        anyhow::ensure!(
            answer.len() < ANSWER_MAX,
            "the proxy at {place} gave no HTTP answer"
        );
        anyhow::ensure!(
            stream.read(&mut byte).await? == 1,
            "the proxy at {place} closed the connection"
        );
        answer.push(byte[0]);
    }
    let answer = String::from_utf8_lossy(&answer);
    let status = answer.lines().next().unwrap_or_default();
    anyhow::ensure!(
        status.split_whitespace().nth(1) == Some("200"),
        "the proxy at {place} refused the tunnel: {status}"
    );
    Ok(stream)
}

/// The proxy for a relay at `host`, or none to reach it straight.
fn chosen(secure: bool, host: &str) -> Option<Proxy> {
    let host = host.to_ascii_lowercase();
    let local = host == "localhost" || host.parse::<IpAddr>().is_ok_and(|ip| ip.is_loopback());
    if local || spared(&host) {
        return None;
    }
    let names = if secure {
        ["HTTPS_PROXY", "https_proxy", "ALL_PROXY", "all_proxy"]
    } else {
        ["HTTP_PROXY", "http_proxy", "ALL_PROXY", "all_proxy"]
    };
    for name in names {
        let Some(value) = variable(name) else {
            continue;
        };
        match parse(&value) {
            Some(proxy) => return Some(proxy),
            None => {
                static SAID: Once = Once::new();
                SAID.call_once(|| {
                    tracing::warn!("{name} is not an http:// proxy; it is left out");
                });
            }
        }
    }
    None
}

/// Whether `NO_PROXY` names `host`, as itself or as a domain above it.
fn spared(host: &str) -> bool {
    let Some(list) = variable("NO_PROXY").or_else(|| variable("no_proxy")) else {
        return false;
    };
    list.split(',').any(|entry| {
        let entry = entry.trim().trim_start_matches('.').to_ascii_lowercase();
        entry == "*"
            || (!entry.is_empty()
                && host
                    .strip_suffix(&entry)
                    .is_some_and(|rest| rest.is_empty() || rest.ends_with('.')))
    })
}

fn variable(name: &str) -> Option<String> {
    std::env::var(name)
        .ok()
        .filter(|value| !value.trim().is_empty())
}

/// Reads `http://[user:password@]host[:port]`; the scheme may be left out.
fn parse(value: &str) -> Option<Proxy> {
    let rest = match value.trim().split_once("://") {
        Some(("http", rest)) => rest,
        Some(_) => return None,
        None => value.trim(),
    };
    let rest = rest.split('/').next()?;
    let (login, place) = match rest.rsplit_once('@') {
        Some((login, place)) => (Some(login), place),
        None => (None, rest),
    };
    let (host, port) = match place.rsplit_once(':') {
        Some((host, port)) if !port.ends_with(']') => (host, port.parse().ok()?),
        _ => (place, 80),
    };
    let host = host.trim_start_matches('[').trim_end_matches(']');
    if host.is_empty() {
        return None;
    }
    Some(Proxy {
        host: host.to_string(),
        port,
        login: login.map(unescaped),
    })
}

/// Turns the `%xx` of a URL back into the bytes they stand for.
fn unescaped(text: &str) -> String {
    let bytes = text.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut at = 0;
    while at < bytes.len() {
        let code = (bytes[at] == b'%')
            .then(|| text.get(at + 1..at + 3))
            .flatten()
            .and_then(|hex| u8::from_str_radix(hex, 16).ok());
        match code {
            Some(byte) => {
                out.push(byte);
                at += 3;
            }
            None => {
                out.push(bytes[at]);
                at += 1;
            }
        }
    }
    String::from_utf8_lossy(&out).into_owned()
}

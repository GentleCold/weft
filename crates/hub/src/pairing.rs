//! Pairing codes: how one more device joins without anyone typing the hub's
//! address or token. A code names the hub's address and a secret that works
//! once, for ten minutes. The device reads the address out of the code,
//! shows the secret to the hub and is handed the token.
//!
//! A code is the bytes below in Crockford base32, in groups of five:
//! the secret (5 bytes), the port (2 bytes, big-endian), the host (the four
//! bytes of an IPv4 address, or a zero byte and the name in UTF-8) and one
//! check byte, so that a mistyped code is told from a hub that is down.
//!
//! A hub that listens in a relay makes a longer code, which also says where
//! the relay is, for a device that cannot reach the hub directly: the
//! secret (10 bytes), the port, the host (a length byte and the name, or a
//! zero byte and the four bytes of an IPv4 address), the room (8 bytes),
//! the relay's address to the end (without `wss://`) and the check byte,
//! which starts from another value so that the two kinds are told apart.
//! Its secret is longer because the tunnel through the relay is locked
//! with it, and a short one could be guessed from a recording of the tunnel.
//! `app/src/lib/pairing.ts` reads both.

use std::net::Ipv4Addr;

use anyhow::Context;
use qrcode::render::unicode::Dense1x2;
use qrcode::{Color, QrCode};
use serde::{Deserialize, Serialize};
use weft_common::new_id;
use weft_common::relay::{self, Meeting, Psk};
use weft_proto::now;

use crate::store::{Store, PAIRINGS};

/// How long a code works, in seconds.
pub const LIFETIME: u32 = 600;

const ALPHABET: &[u8; 32] = b"0123456789ABCDEFGHJKMNPQRSTVWXYZ";

/// A code that has been handed out and not used.
#[derive(Serialize, Deserialize)]
struct Pairing {
    secret: String,
    expires: u64,
}

/// The hex digits of the secret in a code that names a relay.
const RELAY_SECRET: usize = 20;

/// Makes a code for the hub that devices reach at `host:port`, and through
/// `meeting` when the hub listens in a relay, and stores its secret. Codes
/// that ran out are dropped on the way.
pub fn create(
    store: &Store,
    host: &str,
    port: u16,
    meeting: Option<&Meeting>,
) -> anyhow::Result<String> {
    for old in store.load::<Pairing>(PAIRINGS)? {
        if old.expires <= now() {
            store.take::<Pairing>(PAIRINGS, &old.secret)?;
        }
    }
    // The first bytes of a random id, as hex digits.
    let secret = new_id()[..if meeting.is_some() { RELAY_SECRET } else { 10 }].to_string();
    let code = encode(&secret, host.trim(), port, meeting)?;
    let pairing = Pairing {
        secret,
        expires: now() + u64::from(LIFETIME),
    };
    store.put_now(PAIRINGS, &pairing.secret, &pairing)?;
    Ok(code)
}

/// Uses up the code with this secret. True when it was there and in time.
pub fn redeem(store: &Store, secret: &str) -> anyhow::Result<bool> {
    let found = store.take::<Pairing>(PAIRINGS, secret)?;
    Ok(found.is_some_and(|pairing| pairing.expires > now()))
}

/// The keys of the tunnels a device may open through the relay to redeem a
/// code: one for every code that is out and names a relay.
pub fn tunnel_keys(store: &Store) -> Vec<Psk> {
    let pairings = store.load::<Pairing>(PAIRINGS).unwrap_or_default();
    pairings
        .iter()
        .filter(|pairing| pairing.secret.len() == RELAY_SECRET && pairing.expires > now())
        .map(|pairing| relay::psk(&pairing.secret))
        .collect()
}

/// The rows of the QR code that says `code`: `1` for a dark module.
pub fn qr_rows(code: &str) -> anyhow::Result<Vec<String>> {
    let qr = qr(code)?;
    let width = qr.width();
    let row = |modules: &[Color]| {
        modules
            .iter()
            .map(|module| if *module == Color::Dark { '1' } else { '0' })
            .collect()
    };
    Ok(qr.to_colors().chunks(width).map(row).collect())
}

/// The QR code that says `code`, drawn with block characters for a terminal
/// with a dark ground.
pub fn qr_text(code: &str) -> anyhow::Result<String> {
    Ok(qr(code)?
        .render::<Dense1x2>()
        .dark_color(Dense1x2::Light)
        .light_color(Dense1x2::Dark)
        .build())
}

fn qr(code: &str) -> anyhow::Result<QrCode> {
    QrCode::new(code).context("the code does not fit a QR code")
}

fn encode(
    secret: &str,
    host: &str,
    port: u16,
    meeting: Option<&Meeting>,
) -> anyhow::Result<String> {
    anyhow::ensure!(
        !host.is_empty() && host.len() <= 200,
        "the hub address is empty or too long"
    );
    let mut bytes = unhex(secret)?;
    bytes.extend(port.to_be_bytes());
    let ip = host.parse::<Ipv4Addr>().ok();
    let Some(meeting) = meeting else {
        match ip {
            Some(ip) if ip.octets()[0] != 0 => bytes.extend(ip.octets()),
            _ => {
                bytes.push(0);
                bytes.extend(host.as_bytes());
            }
        }
        bytes.push(check(0x5a, &bytes));
        return Ok(base32(&bytes));
    };
    match ip {
        Some(ip) => {
            bytes.push(0);
            bytes.extend(ip.octets());
        }
        None => {
            bytes.push(host.len() as u8);
            bytes.extend(host.as_bytes());
        }
    }
    bytes.extend(unhex(&meeting.room)?);
    let relay = &meeting.relay;
    bytes.extend(relay.strip_prefix("wss://").unwrap_or(relay).as_bytes());
    bytes.push(check(0xa5, &bytes));
    Ok(base32(&bytes))
}

fn unhex(digits: &str) -> anyhow::Result<Vec<u8>> {
    let byte = |at| u8::from_str_radix(digits.get(at..at + 2).unwrap_or(""), 16);
    Ok((0..digits.len())
        .step_by(2)
        .map(byte)
        .collect::<Result<_, _>>()?)
}

/// One byte that changes when any byte before it does. `seed` tells the
/// two kinds of code apart.
fn check(seed: u8, bytes: &[u8]) -> u8 {
    bytes.iter().fold(seed, |sum: u8, byte| {
        sum.wrapping_mul(31).wrapping_add(*byte)
    })
}

/// Crockford base32, most significant bits first, a dash after every five
/// characters.
fn base32(bytes: &[u8]) -> String {
    let (mut out, mut held, mut bits) = (String::new(), 0u32, 0);
    let push = |value: u32, out: &mut String| {
        if out.len() % 6 == 5 {
            out.push('-');
        }
        out.push(ALPHABET[value as usize & 31] as char);
    };
    for byte in bytes {
        held = held << 8 | u32::from(*byte);
        bits += 8;
        while bits >= 5 {
            bits -= 5;
            push(held >> bits, &mut out);
        }
    }
    if bits > 0 {
        push(held << (5 - bits), &mut out);
    }
    out
}

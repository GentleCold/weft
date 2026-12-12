//! Pairing codes: how one more device joins without anyone typing the hub's
//! address or token. A code names the hub's address and a secret that works
//! once, for ten minutes. The device reads the address out of the code,
//! shows the secret to the hub and is handed the token.
//!
//! A code is the bytes below in Crockford base32, in groups of five:
//! the secret (5 bytes), the port (2 bytes, big-endian), the host (the four
//! bytes of an IPv4 address, or a zero byte and the name in UTF-8) and one
//! check byte, so that a mistyped code is told from a hub that is down.
//! `app/src/lib/pairing.ts` reads it.

use std::net::Ipv4Addr;

use anyhow::Context;
use qrcode::render::unicode::Dense1x2;
use qrcode::{Color, QrCode};
use serde::{Deserialize, Serialize};
use weft_common::new_id;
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

/// Makes a code for the hub that devices reach at `host:port` and stores
/// its secret. Codes that ran out are dropped on the way.
pub fn create(store: &Store, host: &str, port: u16) -> anyhow::Result<String> {
    for old in store.load::<Pairing>(PAIRINGS)? {
        if old.expires <= now() {
            store.take::<Pairing>(PAIRINGS, &old.secret)?;
        }
    }
    // The first five bytes of a random id, as ten hex digits.
    let secret = new_id()[..10].to_string();
    let code = encode(&secret, host.trim(), port)?;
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

fn encode(secret: &str, host: &str, port: u16) -> anyhow::Result<String> {
    anyhow::ensure!(
        !host.is_empty() && host.len() <= 200,
        "the hub address is empty or too long"
    );
    let mut bytes: Vec<u8> = (0..secret.len())
        .step_by(2)
        .map(|at| u8::from_str_radix(&secret[at..at + 2], 16))
        .collect::<Result<_, _>>()?;
    bytes.extend(port.to_be_bytes());
    match host.parse::<Ipv4Addr>() {
        Ok(ip) if ip.octets()[0] != 0 => bytes.extend(ip.octets()),
        _ => {
            bytes.push(0);
            bytes.extend(host.as_bytes());
        }
    }
    bytes.push(check(&bytes));
    Ok(base32(&bytes))
}

/// One byte that changes when any byte before it does.
fn check(bytes: &[u8]) -> u8 {
    bytes.iter().fold(0x5a, |sum: u8, byte| {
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

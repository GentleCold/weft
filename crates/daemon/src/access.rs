//! A Worker authenticates the control connection. A separate X25519
//! secret authenticates each pair of endpoints on the relay.

use std::time::Duration;

use anyhow::{bail, ensure};
use curve25519_dalek::montgomery::MontgomeryPoint;
use ring::hmac;
use ring::signature::{Ed25519KeyPair, KeyPair};
use sha2::{Digest, Sha256};
use tokio::sync::watch;
use weft_common::relay::{self, hex, Psk};
use weft_proto::{CloudReply, CloudRequest, DeviceBinding, DeviceRole, Endpoint, HubHandshake};

use crate::Saved;

#[derive(Default, Clone, PartialEq)]
pub struct Grants {
    pub isolated: bool,
    clients: Vec<String>,
    callers: Vec<String>,
    exit: Option<(String, String)>,
}

#[derive(Clone)]
pub struct Access {
    private: Option<[u8; 32]>,
    grants: watch::Sender<Grants>,
}

impl Access {
    pub fn new(saved: &Saved) -> Self {
        let mut initial = Grants::default();
        if saved.private.is_none() {
            initial.clients.push(saved.token.clone());
            initial.callers.push(saved.token.clone());
        }
        Self {
            private: saved.private,
            grants: watch::channel(initial).0,
        }
    }

    pub async fn identify(&self, socket: &mut relay::Control, body: String) -> anyhow::Result<()> {
        let private = self
            .private
            .ok_or_else(|| anyhow::anyhow!("missing device key"))?;
        sign_first(socket, &private, body).await
    }

    pub fn cloud(&self) -> bool {
        self.private.is_some()
    }

    pub fn update(
        &self,
        isolated: bool,
        clients: Vec<String>,
        callers: Vec<String>,
        exit: Option<Endpoint>,
    ) {
        let Some(secret) = self.private else { return };
        let derive = |key: &str| -> Option<String> {
            let shared = shared_key(&secret, key)?;
            Some(hex(&Sha256::digest(format!(
                "weft peer v1\n{}",
                hex(&shared)
            ))))
        };
        let next = Grants {
            isolated,
            clients: clients.iter().filter_map(|key| derive(key)).collect(),
            callers: callers
                .iter()
                .filter(|_| !isolated)
                .filter_map(|key| derive(key))
                .collect(),
            exit: exit
                .filter(|other| !isolated && !other.isolated)
                .and_then(|other| Some((other.room, derive(&other.public_key)?))),
        };
        self.grants.send_if_modified(|held| {
            if *held == next {
                return false;
            }
            *held = next;
            true
        });
    }

    pub fn drop_cloud(&self) {
        if self.cloud() {
            self.grants.send_replace(Grants::default());
        }
    }

    pub fn keys(&self) -> Vec<Psk> {
        let grants = self.grants.borrow();
        grants
            .clients
            .iter()
            .chain(&grants.callers)
            .map(|key| relay::psk(key))
            .collect()
    }

    pub fn exit(&self, meeting: &relay::Meeting) -> Option<(relay::Meeting, String)> {
        let grants = self.grants.borrow();
        if !self.cloud() {
            return Some((meeting.clone(), grants.callers.first()?.clone()));
        }
        let (room, secret) = grants.exit.as_ref()?;
        Some((meeting.remote(room.clone()), secret.clone()))
    }

    pub fn watch(&self) -> watch::Receiver<Grants> {
        self.grants.subscribe()
    }
}

impl Grants {
    pub fn allows(&self, token: &str, exit: bool) -> bool {
        let allowed = if exit { &self.callers } else { &self.clients };
        allowed
            .iter()
            .any(|expected| weft_common::same(token, expected))
    }
}

fn shared_key(secret: &[u8; 32], key: &str) -> Option<[u8; 32]> {
    if key.len() != 64 || !key.is_ascii() {
        return None;
    }
    let mut public = [0u8; 32];
    for (byte, pair) in public.iter_mut().zip(key.as_bytes().as_chunks::<2>().0) {
        *byte = u8::from_str_radix(std::str::from_utf8(pair).ok()?, 16).ok()?;
    }
    let shared = MontgomeryPoint(public).mul_clamped(*secret).to_bytes();
    (shared != [0; 32]).then_some(shared)
}

/// Sign the exact JSON bytes once, using a key separate from the Noise
/// secret. A reconnect starts with a fresh challenge from the Hub.
async fn sign_first(
    socket: &mut relay::Control,
    private: &[u8; 32],
    body: String,
) -> anyhow::Result<()> {
    socket
        .send(&serde_json::to_string(&HubHandshake::Identify)?)
        .await?;
    let (nonce, upgrade_key) = tokio::time::timeout(Duration::from_secs(18), async {
        loop {
            if let Some(text) = socket.receive().await? {
                let HubHandshake::Nonce { nonce, upgrade_key } = serde_json::from_str(&text)?
                else {
                    bail!("expected a Hub challenge");
                };
                ensure!(
                    nonce.len() == 64 && nonce.bytes().all(|b| b.is_ascii_hexdigit()),
                    "invalid Hub challenge"
                );
                return Ok((nonce, upgrade_key));
            }
        }
    })
    .await??;
    let seed = Sha256::digest(format!("weft device signing v1\n{}", hex(private)));
    let key = Ed25519KeyPair::from_seed_unchecked(&seed)
        .map_err(|_| anyhow::anyhow!("invalid signing key"))?;
    let signature = key.sign(format!("weft hub proof v1\n{nonce}\n{body}").as_bytes());
    let signing_key = hex(key.public_key().as_ref());
    let signature = hex(signature.as_ref());
    let binding = if let Some(peer) = upgrade_key {
        let shared =
            shared_key(private, &peer).ok_or_else(|| anyhow::anyhow!("invalid upgrade key"))?;
        let relay_hash = hex(&Sha256::digest(relay::access_key(&hex(private))));
        let input =
            format!("weft hub upgrade v1\n{nonce}\n{signing_key}\n{signature}\n{relay_hash}");
        let key = hmac::Key::new(hmac::HMAC_SHA256, &shared);
        let mac = hex(hmac::sign(&key, input.as_bytes()).as_ref());
        Some(DeviceBinding { relay_hash, mac })
    } else {
        None
    };
    let frame = HubHandshake::Signed {
        signing_key,
        signature,
        binding,
        body,
    };
    socket.send(&serde_json::to_string(&frame)?).await
}

async fn exchange(
    worker: &str,
    private: &[u8; 32],
    request: CloudRequest,
) -> anyhow::Result<CloudReply> {
    tokio::time::timeout(Duration::from_secs(20), async {
        let mut socket = relay::Control::dial(worker).await?;
        sign_first(&mut socket, private, serde_json::to_string(&request)?).await?;
        loop {
            if let Some(text) = socket.receive().await? {
                return Ok(serde_json::from_str(&text)?);
            }
        }
    })
    .await?
}

/// An upgrade changes only the path. Do not send a saved token to an
/// operator-supplied hostname or replace an identity before verification.
pub async fn resume_device(saved: &mut Saved, prefix: &str) -> anyhow::Result<()> {
    let uri: axum::http::Uri = saved.relay.parse()?;
    ensure!(
        uri.path() == "/" && prefix.len() == 32 && prefix.bytes().all(|c| c.is_ascii_hexdigit()),
        "expected a legacy cloud address and its 32-digit path"
    );
    let address = format!(
        "{}/{}",
        saved.relay.trim_end_matches('/'),
        prefix.to_ascii_lowercase()
    );
    let request = CloudRequest::ResumeDevice {
        token: saved.token.clone(),
    };
    let private = saved
        .private
        .as_ref()
        .ok_or_else(|| anyhow::anyhow!("no device key"))?;
    match exchange(&address, private, request).await? {
        CloudReply::Registered {
            id,
            role: DeviceRole::Machine,
        } if id == saved.machine_id => {
            saved.relay = address;
            Ok(())
        }
        CloudReply::Rejected { reason } if reason == "pair the trusted device first" => {
            bail!("pair the trusted device before upgrading this machine")
        }
        _ => bail!("could not verify this machine on the upgraded Hub"),
    }
}

/// Only the enrolling machine knows the verifier.
pub async fn enroll(worker: &str, name: &str, code: String) -> anyhow::Result<Saved> {
    let rest = code
        .strip_prefix("W2-")
        .ok_or_else(|| anyhow::anyhow!("expected a machine invitation"))?;
    let (prefix, ticket) = rest
        .split_once('-')
        .ok_or_else(|| anyhow::anyhow!("invalid invitation"))?;
    ensure!(
        [prefix, ticket]
            .iter()
            .all(|s| s.len() == 32 && s.bytes().all(|b| b.is_ascii_hexdigit())),
        "invalid machine invitation"
    );
    let address = format!("{worker}/{prefix}");
    let worker = address.as_str();
    let mut private = [0u8; 32];
    getrandom::fill(&mut private).map_err(|_| anyhow::anyhow!("no device key"))?;
    let public_key = hex(&MontgomeryPoint::mul_base_clamped(private).to_bytes());
    let mut secret = [0u8; 32];
    getrandom::fill(&mut secret).map_err(|_| anyhow::anyhow!("no enrollment secret"))?;
    let verifier = hex(&secret);
    let request = CloudRequest::Enroll {
        proof: hex(&Sha256::digest(verifier.as_bytes())),
        relay_hash: hex(&Sha256::digest(relay::access_key(&hex(&private)))),
        code,
        name: format!(
            "{} ({} {})",
            name.chars().take(58).collect::<String>(),
            std::env::consts::OS,
            std::env::consts::ARCH
        ),
        role: DeviceRole::Machine,
        public_key,
    };
    let challenge = match exchange(worker, &private, request).await? {
        CloudReply::Challenge { challenge }
            if challenge.len() == 64 && challenge.bytes().all(|b| b.is_ascii_hexdigit()) =>
        {
            challenge
        }
        CloudReply::Rejected { reason } => bail!("device invitation refused: {reason}"),
        _ => bail!("invalid reply; check the Worker version"),
    };
    let digits = u32::from_str_radix(&challenge[..8], 16)? % 1_000_000;
    eprintln!("Open Weft on the trusted device. Check {:03} {:03} before approving this machine within five minutes.",
        digits / 1000, digits % 1000);
    let mut until = tokio::time::Instant::now() + Duration::from_secs(300);
    let mut lost = None;
    let (token, id) = loop {
        if tokio::time::Instant::now() >= until {
            match lost {
                None => bail!("approval expired; pair again"),
                Some(error) => {
                    return Err(anyhow::Error::context(
                        error,
                        "Worker unavailable during approval; check the connection and retry",
                    ))
                }
            }
        }
        tokio::time::sleep(Duration::from_secs(3)).await;
        let request = CloudRequest::Verify {
            challenge: challenge.clone(),
            verifier: verifier.clone(),
        };
        match exchange(worker, &private, request).await {
            Ok(CloudReply::Enrolled { token, id }) => break (token, id),
            Ok(CloudReply::Challenge { .. }) => lost = None,
            Ok(CloudReply::Rejected { reason }) => bail!("device approval refused: {reason}"),
            Ok(_) => bail!("unexpected approval reply; check the Worker version"),
            Err(err) if err.is::<serde_json::Error>() => {
                bail!("invalid reply; check the Worker version")
            }
            Err(err) => {
                // If a verification reply was lost, the Worker can return the
                // same identity for ten minutes. Never extend on each retry.
                if lost.is_none() {
                    tracing::warn!("Worker unavailable, retrying the same approval");
                    until = tokio::time::Instant::now() + Duration::from_secs(600);
                }
                lost = Some(err);
            }
        }
    };
    ensure!(token.len() == 64 && id.len() == 32, "invalid Worker answer");
    Ok(Saved {
        dedicated: false,
        relay: worker.into(),
        machine_id: id,
        token,
        private: Some(private),
    })
}

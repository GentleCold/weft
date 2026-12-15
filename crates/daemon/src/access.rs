//! A Worker authenticates the control connection. A separate X25519
//! secret authenticates each pair of endpoints on the relay.

use std::time::Duration;

use anyhow::{bail, ensure};
use curve25519_dalek::montgomery::MontgomeryPoint;
use ring::signature::{Ed25519KeyPair, KeyPair};
use sha2::{Digest, Sha256};
use tokio::sync::watch;
use weft_common::relay::{self, hex, Psk};
use weft_proto::{CloudReply, CloudRequest, DeviceRole, Endpoint, HubHandshake};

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
            if key.len() != 64 || !key.is_ascii() {
                return None;
            }
            let mut public = [0u8; 32];
            for (byte, pair) in public.iter_mut().zip(key.as_bytes().as_chunks::<2>().0) {
                *byte = u8::from_str_radix(std::str::from_utf8(pair).ok()?, 16).ok()?;
            }
            let shared = MontgomeryPoint(public).mul_clamped(secret).to_bytes();
            if shared == [0; 32] {
                return None;
            }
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
    let nonce = tokio::time::timeout(Duration::from_secs(18), async {
        loop {
            if let Some(text) = socket.receive().await? {
                let HubHandshake::Nonce { nonce } = serde_json::from_str(&text)? else {
                    bail!("expected a Hub challenge");
                };
                ensure!(
                    nonce.len() == 64 && nonce.bytes().all(|b| b.is_ascii_hexdigit()),
                    "invalid Hub challenge"
                );
                return Ok(nonce);
            }
        }
    })
    .await??;
    let seed = Sha256::digest(format!("weft device signing v1\n{}", hex(private)));
    let key = Ed25519KeyPair::from_seed_unchecked(&seed)
        .map_err(|_| anyhow::anyhow!("invalid signing key"))?;
    let signature = key.sign(format!("weft hub proof v1\n{nonce}\n{body}").as_bytes());
    let frame = HubHandshake::Signed {
        signing_key: hex(key.public_key().as_ref()),
        signature: hex(signature.as_ref()),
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

/// The browser sees only the public request ID, never the device secret.
pub async fn enroll(worker: &str, name: &str, code: String) -> anyhow::Result<Saved> {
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
        name: name.into(),
        role: DeviceRole::Machine,
        public_key,
    };
    let CloudReply::Challenge { challenge } = exchange(worker, &private, request).await? else {
        bail!("check the machine invitation and Cloudflare Access settings");
    };
    let site = worker.replacen("ws", "http", 1);
    eprintln!("Open {site}/weft/approve#{challenge} and check request ID {challenge}.");
    let until = tokio::time::Instant::now() + Duration::from_secs(300);
    let (token, id) = loop {
        ensure!(
            tokio::time::Instant::now() < until,
            "approval expired; pair again"
        );
        tokio::time::sleep(Duration::from_secs(3)).await;
        let request = CloudRequest::Verify {
            challenge: challenge.clone(),
            verifier: verifier.clone(),
        };
        match exchange(worker, &private, request).await {
            Ok(CloudReply::Enrolled { token, id }) => break (token, id),
            Ok(CloudReply::Challenge { .. }) | Err(_) => continue,
            _ => bail!("device approval failed; check the Worker version and pair again"),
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

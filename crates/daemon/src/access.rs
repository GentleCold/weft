//! A Worker authenticates the control connection. A separate X25519
//! secret authenticates each pair of endpoints on the relay.

use std::time::Duration;

use anyhow::{bail, ensure};
use curve25519_dalek::montgomery::MontgomeryPoint;
use sha2::{Digest, Sha256};
use tokio::sync::watch;
use weft_common::relay::{self, hex, Psk};
use weft_proto::{CloudReply, CloudRequest, DeviceRole, Endpoint};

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

async fn exchange(worker: &str, request: CloudRequest) -> anyhow::Result<CloudReply> {
    tokio::time::timeout(Duration::from_secs(20), async {
        let mut socket = relay::Control::dial(worker).await?;
        socket.send(&serde_json::to_string(&request)?).await?;
        loop {
            if let Some(text) = socket.receive().await? {
                return Ok(serde_json::from_str(&text)?);
            }
        }
    })
    .await?
}

/// The verification code never appears on the command line or in a log.
pub async fn enroll(worker: &str, name: &str, code: String) -> anyhow::Result<Saved> {
    let mut private = [0u8; 32];
    getrandom::fill(&mut private).map_err(|_| anyhow::anyhow!("no device key"))?;
    let public_key = hex(&MontgomeryPoint::mul_base_clamped(private).to_bytes());
    let request = CloudRequest::Enroll {
        code,
        name: name.into(),
        role: DeviceRole::Machine,
        public_key,
    };
    let CloudReply::Challenge { challenge } = exchange(worker, request).await? else {
        bail!("check the machine invitation and SMTP settings");
    };
    eprintln!("Enter the 8-digit code sent to your verification email:");
    let otp = tokio::task::spawn_blocking(|| {
        let mut line = String::new();
        std::io::stdin().read_line(&mut line)?;
        Ok::<_, std::io::Error>(line.trim().to_owned())
    })
    .await??;
    let answer = exchange(worker, CloudRequest::Verify { challenge, otp }).await?;
    let CloudReply::Enrolled { token, id } = answer else {
        bail!("email verification failed")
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

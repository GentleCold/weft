//! A Worker authenticates the control connection. A separate X25519
//! secret authenticates each pair of endpoints on the relay.

use std::collections::{BTreeMap, HashMap, HashSet};
use std::sync::Arc;
use std::time::Duration;

use anyhow::{bail, ensure, Context};
use curve25519_dalek::montgomery::MontgomeryPoint;
use ring::signature::{Ed25519KeyPair, KeyPair};
use sha2::{Digest, Sha256};
use tokio::sync::{broadcast, watch};
use weft_common::relay::{self, hex, Psk};
use weft_proto::{
    CloudReply, CloudRequest, DeviceRole, Exit, HubHandshake, LinkAction, ThreadLink,
    PROTOCOL_VERSION,
};

use crate::Saved;

#[derive(Default, Clone, PartialEq)]
pub struct Grants {
    isolated: bool,
    pub peers: Vec<String>,
    clients: Vec<String>,
    callers: Vec<String>,
    pub exit: Option<Arc<Route>>,
}

/// One grant is the identity of a tunnel. Never mix a new room or key with
/// the previous destination, including across a brief revocation.
#[derive(PartialEq)]
pub struct Route {
    pub machine_id: String,
    pub room: String,
    pub token: String,
}

#[derive(PartialEq)]
pub struct Permit {
    pub link: ThreadLink,
    pub route: Arc<Route>,
    pub incoming: bool,
    pub active: bool,
}

#[derive(PartialEq)]
pub struct LocalPermit {
    pub link: ThreadLink,
    pub active: bool,
}

#[derive(Default)]
pub struct Permits {
    retiring: HashSet<String>,
    activating: HashSet<String>,
    pub local: BTreeMap<String, LocalPermit>,
    purge: BTreeMap<String, ThreadLink>,
    pub by_scope: BTreeMap<String, Arc<Permit>>,
    // One Noise key per peer, independent of the number of shared passages.
    incoming: Vec<Psk>,
}

impl Permits {
    pub fn partners(&self) -> impl Iterator<Item = &ThreadLink> {
        self.local.values().filter(|p| p.active).map(|p| &p.link)
    }

    pub fn accepts(&self, token: &str) -> bool {
        self.incoming.contains(&relay::psk(token))
    }
}

#[derive(Clone)]
pub struct Access {
    pub remote: Arc<crate::remote::Control>,
    private: [u8; 32],
    grants: watch::Sender<Grants>,
    permits: watch::Sender<Permits>,
    updates: broadcast::Sender<(LinkAction, Vec<String>)>,
}

impl Access {
    pub fn new(saved: &Saved) -> Self {
        Self {
            remote: Arc::new(crate::remote::Control::new(saved.private)),
            private: saved.private,
            grants: watch::channel(Grants::default()).0,
            permits: watch::channel(Permits::default()).0,
            updates: broadcast::channel(128).0,
        }
    }

    pub async fn identify(&self, socket: &mut relay::Control, body: String) -> anyhow::Result<()> {
        sign_first(socket, &self.private, body).await
    }

    pub fn update(
        &self,
        isolated: bool,
        peers: Vec<String>,
        clients: Vec<String>,
        callers: Vec<String>,
        exit: Option<Exit>,
    ) {
        if isolated {
            self.remote.clear();
        }
        let derive = |key: &str| -> Option<String> {
            let shared = shared_key(&self.private, key)?;
            Some(hex(&Sha256::digest(format!(
                "weft peer v1\n{}",
                hex(&shared)
            ))))
        };
        let mut next = Grants {
            isolated,
            peers: if isolated { vec![] } else { peers },
            clients: clients.iter().filter_map(|key| derive(key)).collect(),
            callers: callers
                .iter()
                .filter(|_| !isolated)
                .filter_map(|key| derive(key))
                .collect(),
            exit: exit
                .filter(|other| !isolated && !other.endpoint.isolated)
                .and_then(|other| {
                    Some(Arc::new(Route {
                        machine_id: other.machine_id,
                        room: other.endpoint.room,
                        token: derive(&other.endpoint.public_key)?,
                    }))
                }),
        };
        self.grants.send_if_modified(|held| {
            if *held == next {
                return false;
            }
            if held.exit == next.exit {
                next.exit = held.exit.take();
            }
            *held = next;
            true
        });
    }

    pub fn drop_cloud(&self) {
        self.remote.clear();
        self.permits.send_replace(Permits::default());
        self.grants.send_replace(Grants::default());
    }

    pub fn thread_routes(&self, this: &str, message: weft_proto::HubToDaemon) {
        let weft_proto::HubToDaemon::ThreadRoutes {
            full,
            mut revoked,
            links,
            endpoints,
            active,
            purge,
        } = message
        else {
            unreachable!("expected thread routes")
        };
        let active: HashSet<_> = active.into_iter().collect();
        let isolated = self.grants.borrow().isolated;
        let mut routes = HashMap::new();
        let mut next = HashMap::with_capacity(links.len());
        let mut local = HashMap::new();
        for link in links {
            if link.from == this && link.to == this {
                // The sender can already read with its committed selection.
                // Only activation permits the reverse direction or delivery.
                let active = link.collaborate && active.contains(&link.scope);
                local.insert(link.scope.clone(), LocalPermit { link, active });
                continue;
            }
            let incoming = link.to == this;
            let peer = if incoming { &link.from } else { &link.to };
            let Some(endpoint) = endpoints.get(peer) else {
                revoked.push(link.scope);
                continue;
            };
            if incoming == (link.from == this)
                || (incoming && isolated)
                || (!incoming && endpoint.isolated)
            {
                revoked.push(link.scope);
                continue;
            }
            let Some(route) = routes.entry((incoming, peer.clone())).or_insert_with(|| {
                let shared = shared_key(&self.private, &endpoint.public_key)?;
                let token = hex(&Sha256::digest(format!(
                    "weft thread v1\n{}\n{}\n{}",
                    link.from,
                    link.to,
                    hex(&shared)
                )));
                Some(Arc::new(Route {
                    machine_id: peer.clone(),
                    room: endpoint.room.clone(),
                    token,
                }))
            }) else {
                revoked.push(link.scope);
                continue;
            };
            next.insert(
                link.scope.clone(),
                Arc::new(Permit {
                    active: link.collaborate && active.contains(&link.scope),
                    link,
                    incoming,
                    route: route.clone(),
                }),
            );
        }
        self.permits.send_if_modified(|old| {
            let allowed =
                |key: &String| !old.retiring.contains(key.strip_prefix('r').unwrap_or(key));
            local.retain(|key, _| allowed(key));
            next.retain(|key, _| allowed(key));
            let before = old.by_scope.len() + old.local.len();
            if full {
                old.purge.clear();
                old.by_scope.retain(|scope, _| next.contains_key(scope));
                old.local.retain(|scope, _| local.contains_key(scope));
            }
            for scope in revoked {
                old.purge.remove(&scope);
                old.activating.remove(&scope);
                old.by_scope.remove(&scope);
                old.local.remove(&scope);
            }
            // Presence changes can refresh the entire route table while
            // the activation of a committed selection is in flight.
            old.activating.retain(|scope| {
                if active.contains(scope) {
                    return false;
                }
                if let Some(link) = local.get(scope) {
                    return old.local.get(scope) == Some(link);
                }
                if let Some(permit) = next.get(scope) {
                    return old
                        .by_scope
                        .get(scope)
                        .is_some_and(|p| p.link == permit.link);
                }
                !full
            });
            // A parent can lose its read route and retain purge eligibility
            // in the very same frame. Never install this as a peer permit.
            for link in purge {
                if link.from == this && !link.collaborate && !old.retiring.contains(&link.scope) {
                    old.purge.insert(link.scope.clone(), link);
                }
            }
            let mut changed = old.by_scope.len() + old.local.len() != before;
            for (scope, link) in local {
                if old.local.get(&scope) != Some(&link) {
                    old.local.insert(scope, link);
                    changed = true;
                }
            }
            // Preserve identity only for grants continuously held through
            // this update. A disconnect or revocation breaks a live request.
            for (key, item) in next {
                if old.by_scope.get(&key) != Some(&item) {
                    old.by_scope.insert(key, item);
                    changed = true;
                }
            }
            if changed {
                let mut tokens = HashSet::new();
                old.incoming = old
                    .by_scope
                    .values()
                    .filter(|p| p.incoming && tokens.insert(&p.route.token))
                    .map(|p| relay::psk(&p.route.token))
                    .collect();
            }
            changed
        });
    }

    // Freeze both revisions and the outgoing scope before queueing a
    // proposal. Prefer an already active grant over a pending selection.
    pub fn deletion(&self, source: &str, id: &str, purge: bool) -> Option<ThreadLink> {
        let permits = self.permits.borrow();
        let matches = |link: &ThreadLink| link.source.id == source && link.target.id == id;
        if purge {
            return permits.purge.values().find(|link| matches(link)).cloned();
        }
        permits
            .local
            .values()
            .filter(|p| p.link.collaborate)
            .map(|p| (&p.link, p.active))
            .chain(
                permits
                    .by_scope
                    .values()
                    .filter(|p| !p.incoming && !p.link.scope.starts_with('r') && p.link.collaborate)
                    .map(|p| (&p.link, p.active)),
            )
            .filter(|(link, active)| {
                matches(link) && (*active || permits.activating.contains(&link.scope))
            })
            .max_by_key(|(_, active)| *active)
            .map(|(link, _)| link.clone())
    }

    // The source writer can commit a mention before activation returns.
    // A purge must already be eligible at admission and never waits.
    pub async fn confirm_deletion(&self, link: &ThreadLink, purge: bool) -> bool {
        let key = &link.scope;
        if purge {
            return self.permits.borrow().purge.get(key) == Some(link);
        }
        let mut changes = self.watch_permits();
        let active = |held: &Permits| {
            let (current, active) = if let Some(local) = held.local.get(key) {
                (&local.link, local.active)
            } else {
                let permit = held.by_scope.get(key)?;
                (&permit.link, permit.active && !permit.incoming)
            };
            (current.source == link.source && current.target == link.target).then_some(active)
        };
        tokio::time::timeout(
            Duration::from_millis(1500),
            changes.wait_for(|held| active(held) != Some(false)),
        )
        .await
        .is_ok_and(|result| result.is_ok_and(|held| active(&held) == Some(true)))
    }

    pub fn permit(&self, scope: &str) -> Option<Arc<Permit>> {
        let permit = self.permits.borrow().by_scope.get(scope).cloned()?;
        (!permit.incoming || !self.grants.borrow().isolated).then_some(permit)
    }

    pub fn watch_permits(&self) -> watch::Receiver<Permits> {
        self.permits.subscribe()
    }

    pub fn updates(&self) -> broadcast::Receiver<(LinkAction, Vec<String>)> {
        self.updates.subscribe()
    }

    // Block both directions immediately, including a snapshot already on
    // the wire. Only the durable Hub acknowledgment ends this hold.
    pub fn retiring(&self, scopes: &[String]) {
        self.permits.send_modify(|held| {
            for key in scopes {
                held.retiring.insert(key.clone());
                held.activating.remove(key);
                held.local.remove(key);
                held.purge.remove(key);
                held.by_scope.remove(key);
                held.by_scope.remove(&format!("r{key}"));
            }
        });
    }

    pub fn retired(&self, scopes: &[String]) {
        self.permits.send_if_modified(|held| {
            for key in scopes {
                held.retiring.remove(key);
            }
            false
        });
    }

    pub fn update_links(&self, action: LinkAction, scopes: Vec<String>) {
        if matches!(action, LinkAction::Retire) {
            self.retiring(&scopes);
        } else if matches!(action, LinkAction::Activate) {
            // A retained prompt can refer to the same target as the active
            // prompt. Only locally committed scopes can be awaiting activation.
            self.permits.send_modify(|held| {
                for key in &scopes {
                    if held
                        .local
                        .get(key)
                        .is_some_and(|p| p.link.collaborate && !p.active)
                        || held
                            .by_scope
                            .get(key)
                            .is_some_and(|p| p.link.collaborate && !p.active && !p.incoming)
                    {
                        held.activating.insert(key.clone());
                    }
                }
            });
        }
        if !scopes.is_empty() {
            let _ = self.updates.send((action, scopes));
        }
    }

    pub fn keys(&self) -> Vec<Psk> {
        let grants = self.grants.borrow();
        let permits = self.permits.borrow();
        let incoming: &[Psk] = if grants.isolated {
            &[]
        } else {
            &permits.incoming
        };
        grants
            .clients
            .iter()
            .chain(&grants.callers)
            .map(|key| relay::psk(key))
            .chain(incoming.iter().copied())
            .chain(
                (!grants.isolated)
                    .then(|| self.remote.keys())
                    .into_iter()
                    .flatten(),
            )
            .collect()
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

pub(crate) fn shared_key(secret: &[u8; 32], key: &str) -> Option<[u8; 32]> {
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

fn signing_key(private: &[u8; 32]) -> anyhow::Result<Ed25519KeyPair> {
    let seed = Sha256::digest(format!("weft device signing v1\n{}", hex(private)));
    Ed25519KeyPair::from_seed_unchecked(&seed).map_err(|_| anyhow::anyhow!("invalid signing key"))
}

/// A committed project can be registered after its source disconnects.
/// Only the destination signs, after verifying the durable receipt.
pub fn identity(dir: &std::path::Path) -> anyhow::Result<Saved> {
    crate::sealed::read::<Saved>(dir, "identity.enc")?.context("machine is not paired")
}

pub fn installation(
    device: &Saved,
    kind: &'static str,
    other: &str,
    index: &[u8],
) -> anyhow::Result<String> {
    let hash = hex(&Sha256::digest(index));
    let message = format!("weft {kind} v1\n{}\n{other}\n{hash}", device.machine_id);
    Ok(hex(signing_key(&device.private)?
        .sign(message.as_bytes())
        .as_ref()))
}

/// Sign the exact JSON bytes once, using a key separate from the Noise
/// secret. A reconnect starts with a fresh challenge from the Hub.
async fn sign_first(
    socket: &mut relay::Control,
    private: &[u8; 32],
    body: String,
) -> anyhow::Result<()> {
    socket
        .tx
        .send(&serde_json::to_string(&HubHandshake::Identify)?)
        .await?;
    let nonce = tokio::time::timeout(Duration::from_secs(18), async {
        loop {
            if let Some(text) = socket.rx.receive().await? {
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
    let key = signing_key(private)?;
    let signature = key.sign(format!("weft hub proof v1\n{nonce}\n{body}").as_bytes());
    let signing_key = hex(key.public_key().as_ref());
    let signature = hex(signature.as_ref());
    let frame = HubHandshake::Signed {
        signing_key,
        signature,
        body,
    };
    socket.tx.send(&serde_json::to_string(&frame)?).await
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
            if let Some(text) = socket.rx.receive().await? {
                return Ok(serde_json::from_str(&text)?);
            }
        }
    })
    .await?
}

/// Prove that the new TLS host owns both credential digests before
/// allowing it to receive a token or relay key. Keep the same path.
pub async fn bind_domain(dir: &std::path::Path, domain: &str) -> anyhow::Result<()> {
    use ring::hmac;
    let mut saved = identity(dir)?;
    ensure!(!dir.join(PENDING).try_exists()?, "finish pairing first");
    let origin = relay::address(domain)?;
    ensure!(origin.starts_with("wss://"), "use the secure Worker domain");
    let (_, prefix) = saved
        .relay
        .rsplit_once('/')
        .context("invalid Hub address")?;
    ensure!(
        prefix.len() == 32 && prefix.bytes().all(|b| b.is_ascii_hexdigit()),
        "invalid Hub path"
    );
    let worker = format!("{origin}/{prefix}");
    let mut nonce = [0u8; 32];
    getrandom::fill(&mut nonce).map_err(|_| anyhow::anyhow!("no device challenge"))?;
    let nonce = hex(&nonce);
    let request = CloudRequest::VerifyDomain {
        protocol: PROTOCOL_VERSION,
        nonce: nonce.clone(),
    };
    let CloudReply::DomainProof { proof } = exchange(&worker, &saved.private, request).await?
    else {
        bail!("the Worker did not recognize this machine");
    };
    let token = hex(&Sha256::digest(saved.token.as_bytes()));
    let relay = hex(&Sha256::digest(relay::access_key(&hex(&saved.private))));
    let key = hmac::Key::new(hmac::HMAC_SHA256, format!("{token}\n{relay}").as_bytes());
    let input = format!("weft worker domain v1\n{worker}\n{nonce}");
    let expected = hmac::sign(&key, input.as_bytes());
    ensure!(
        weft_common::same(&proof, &hex(expected.as_ref())),
        "Hub address verification failed"
    );
    saved.relay = worker;
    crate::sealed::write(dir, "identity.enc", &saved)
}

const ATTEMPT: &str = "identity.attempt";
const PENDING: &str = "identity.pending";

#[derive(serde::Serialize, serde::Deserialize)]
struct Attempt {
    fingerprint: String,
    private: [u8; 32],
    verifier: String,
    challenge: Option<String>,
}

// Bind a retry to the same Worker, invitation and displayed machine name.
// The Worker may consume the invitation even if its reply never arrives.
fn attempt(dir: &std::path::Path, worker: &str, code: &str, name: &str) -> anyhow::Result<Attempt> {
    let fingerprint = hex(&Sha256::digest(serde_json::to_vec(&(worker, code, name))?));
    if let Some(saved) = crate::sealed::read::<Attempt>(dir, ATTEMPT)? {
        if saved.fingerprint == fingerprint {
            return Ok(saved);
        }
    }
    let mut private = [0u8; 32];
    let mut secret = [0u8; 32];
    getrandom::fill(&mut private).map_err(|_| anyhow::anyhow!("no device key"))?;
    getrandom::fill(&mut secret).map_err(|_| anyhow::anyhow!("no enrollment secret"))?;
    let saved = Attempt {
        fingerprint,
        private,
        verifier: hex(&secret),
        challenge: None,
    };
    crate::sealed::write(dir, ATTEMPT, &saved)?;
    Ok(saved)
}

pub async fn enroll(
    dir: &std::path::Path,
    worker: &str,
    name: &str,
    code: String,
) -> anyhow::Result<Saved> {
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
    let name = format!(
        "{} ({} {})",
        name.chars().take(58).collect::<String>(),
        std::env::consts::OS,
        std::env::consts::ARCH
    );
    let mut attempt = attempt(dir, worker, &code, &name)?;
    let private = attempt.private;
    let challenge = if let Some(challenge) = attempt.challenge.take() {
        challenge
    } else {
        let request = CloudRequest::Enroll {
            protocol: PROTOCOL_VERSION,
            proof: hex(&Sha256::digest(attempt.verifier.as_bytes())),
            relay_hash: hex(&Sha256::digest(relay::access_key(&hex(&private)))),
            code,
            name,
            role: DeviceRole::Machine,
            public_key: hex(&MontgomeryPoint::mul_base_clamped(private).to_bytes()),
        };
        let challenge = match exchange(worker, &private, request).await? {
            CloudReply::Challenge {
                protocol: PROTOCOL_VERSION,
                challenge,
            } if challenge.len() == 64 && challenge.bytes().all(|b| b.is_ascii_hexdigit()) => {
                challenge
            }
            CloudReply::Rejected { reason } => bail!("device invitation refused: {reason}"),
            _ => bail!("invalid reply; check the Worker version"),
        };
        attempt.challenge = Some(challenge.clone());
        crate::sealed::write(dir, ATTEMPT, &attempt)?;
        challenge
    };
    let verifier = attempt.verifier;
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
            protocol: PROTOCOL_VERSION,
            challenge: challenge.clone(),
            verifier: verifier.clone(),
        };
        match exchange(worker, &private, request).await {
            Ok(CloudReply::Enrolled {
                protocol: PROTOCOL_VERSION,
                token,
                id,
            }) => break (token, id),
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
        relay: worker.into(),
        machine_id: id,
        token,
        private,
    })
}

/// The Worker can activate a machine only after a durable local save.
/// A lost reply leaves the same candidate for an idempotent retry on
/// startup. No old identity is touched before a positive acknowledgement.
pub async fn install(dir: &std::path::Path, candidate: Option<Saved>) -> anyhow::Result<()> {
    if let Some(saved) = candidate {
        crate::sealed::write(dir, PENDING, &saved)?;
        std::fs::remove_file(dir.join(ATTEMPT))?;
    }
    let Some(saved) = crate::sealed::read::<Saved>(dir, PENDING)? else {
        return Ok(());
    };
    let request = CloudRequest::ConfirmMachine {
        protocol: PROTOCOL_VERSION,
        token: saved.token.clone(),
        machine_id: saved.machine_id.clone(),
    };
    match exchange(&saved.relay, &saved.private, request)
        .await
        .context("pairing not confirmed; start weftd to retry before approval expires")?
    {
        CloudReply::Confirmed => crate::sealed::write(dir, "identity.enc", &saved)?,
        CloudReply::Rejected { reason } if reason == "check machine approval" => {
            std::fs::remove_file(dir.join(PENDING))?;
            bail!("approval expired or revoked; any previous credentials are unchanged");
        }
        CloudReply::Rejected { reason } => bail!("machine approval refused: {reason}"),
        _ => bail!("unexpected confirmation; check the Worker version"),
    }
    std::fs::remove_file(dir.join(PENDING))?;
    Ok(())
}

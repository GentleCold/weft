//! A client links a particular prompt and marker, not two whole machines.
//! One bounded request per Noise tunnel. Never replay a notification.
use super::{notebook, target, Config};
use crate::access::{Access, Permit};
use crate::node::Node;
use crate::session::{dispatch, Cmd};
use anyhow::{ensure, Context, Result};
use axum::extract::ws::WebSocket;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::sync::Arc;
use std::time::Duration;
use tokio::sync::{oneshot, Semaphore};
use tokio::time::timeout;
use weft_common::relay::{self, Heard, Meeting};
use weft_proto::{LinkAction, ReadThread, SendMode, SendStatus, PROTOCOL_VERSION};

const DEADLINE: Duration = Duration::from_secs(10);

pub(crate) struct Network {
    meeting: Meeting,
    access: Access,
    inbound: Arc<Semaphore>,
    outbound: Semaphore,
    receipts: std::sync::Mutex<std::collections::HashSet<String>>,
}

impl Network {
    pub fn new(meeting: Meeting, access: Access) -> Self {
        Self {
            meeting,
            access,
            inbound: Arc::new(Semaphore::new(8)),
            outbound: Semaphore::new(8),
            receipts: Default::default(),
        }
    }
}

#[derive(Clone)]
pub(crate) struct Grant {
    permit: Arc<Permit>,
    access: Access,
    prompt: String,
    marker: String,
}

fn scope(owner: &str, prompt: &str, marker: &str) -> String {
    relay::hex(&Sha256::digest(format!(
        "weft reference v1\n{owner}\n{prompt}\n{marker}"
    )))
}

// Remote receipts embed the client outbox id. Accept only its canonical
// representation so that the separators in scopes and slots are unambiguous.
fn client_prompt(prompt: &str) -> bool {
    let Some(id) = prompt.strip_prefix("p-") else {
        return false;
    };
    id.len() == 36
        && id.bytes().enumerate().all(|(i, byte)| match i {
            8 | 13 | 18 | 23 => byte == b'-',
            _ => byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte),
        })
}

// The prompt and the Hub's grant travel on different sockets. Wait only
// on a missing route, and only for this exact client message. This scan
// grants nothing. The Markdown parser and the writer still check every
// marker, revision and permission at commit.
pub(crate) async fn catch_up(config: &Config, owner: &str, prompt: &str, text: &str) {
    let Some(reader) = config.reader.as_ref() else {
        return;
    };
    let access = &reader.network.access;
    // In the common case the Hub frame arrived first. Avoid a second
    // Markdown parse, including for large local-only messages.
    let missing = |marker: &str| {
        !config.sessions.contains_key(&marker[..32])
            && access.permit(&scope(owner, prompt, marker)).is_none()
    };
    if !client_prompt(prompt) || !super::candidates(text).any(|(_, marker)| missing(marker)) {
        return;
    }
    let mut updates = access.watch_permits();
    let Ok(markers) = super::markers(text) else {
        return;
    };
    let pending: Vec<_> = markers
        .into_iter()
        .filter(|marker| missing(marker))
        .map(|marker| scope(owner, prompt, marker))
        .collect();
    if !pending.is_empty() {
        let _ = timeout(
            Duration::from_millis(1500),
            updates
                .wait_for(|permits| pending.iter().all(|key| permits.by_scope.contains_key(key))),
        )
        .await;
    }
}

fn lookup(
    config: &Config,
    owner: &str,
    prompt: &str,
    marker: &str,
    incoming: bool,
) -> Option<Arc<Permit>> {
    let (other, _) = target(marker)?;
    let permit = config
        .reader
        .as_ref()?
        .network
        .access
        .permit(&scope(owner, prompt, marker))?;
    let link = &permit.link;
    let local = if incoming { &link.target } else { &link.source };
    let spec = config.available_session(&local.id, true).ok()?;
    (permit.incoming == incoming
        && link.source.id == owner
        && link.target.id == other
        && spec.run_id == local.run_id
        && spec.archive_revision == local.archive_seen)
        .then_some(permit)
}

pub(crate) fn outgoing(config: &Config, owner: &str, prompt: &str, marker: &str) -> Option<Grant> {
    if !client_prompt(prompt) {
        return None;
    }
    let permit = lookup(config, owner, prompt, marker, false)?;
    Some(Grant {
        permit,
        access: config.reader.as_ref()?.network.access.clone(),
        prompt: prompt.to_owned(),
        marker: marker.to_owned(),
    })
}

// One turn or rewind can affect many scopes. The Hub persists a batch
// atomically and refreshes each affected daemon only once per batch.
#[derive(Default)]
pub(crate) struct Batch {
    access: Option<Access>,
    scopes: Vec<String>,
}

impl Batch {
    pub(crate) fn grant(&mut self, grant: &Grant) {
        self.access.get_or_insert_with(|| grant.access.clone());
        self.scopes.push(grant.permit.link.scope.clone());
    }

    pub(crate) fn message(&mut self, config: &Config, owner: &str, prompt: &str, refs: &[String]) {
        let Some(reader) = &config.reader else { return };
        for value in refs {
            let Some((id, _)) = target(value) else {
                continue;
            };
            if !config.sessions.contains_key(id) {
                self.access
                    .get_or_insert_with(|| reader.network.access.clone());
                self.scopes.push(scope(owner, prompt, value));
            }
        }
    }

    pub(crate) fn send(self, action: LinkAction) {
        if let Some(access) = self.access {
            let mut scopes = self.scopes.into_iter();
            while !scopes.as_slice().is_empty() {
                access.update_links(action, scopes.by_ref().take(128).collect());
            }
        }
    }
}

pub(crate) fn update(
    config: &Config,
    owner: &str,
    prompt: &str,
    refs: &[String],
    action: LinkAction,
) {
    let mut changes = Batch::default();
    changes.message(config, owner, prompt, refs);
    changes.send(action);
}

// Recover the authorization for one durable delivery, never from its text.
fn sent_by(id: &str) -> Option<&str> {
    let (prompt, nonce) = id.strip_prefix("peer-")?.rsplit_once('-')?;
    // Exactly sixteen canonical slots. An alternative spelling of a
    // slot cannot bypass the queue, transcript or withdrawal check.
    (nonce.len() == 1
        && b"0123456789abcdef".contains(&nonce.as_bytes()[0])
        && client_prompt(prompt))
    .then_some(prompt)
}

pub(crate) fn incoming(
    config: &Config,
    owner: &str,
    sender: &str,
    id: &str,
) -> Option<Arc<Permit>> {
    lookup(config, sender, sent_by(id)?, &format!("{owner}!"), true)
}

#[derive(Serialize, Deserialize)]
pub(crate) enum Operation {
    Read(ReadThread),
    Note(Option<u32>),
    Send {
        id: String,
        text: String,
        mode: SendMode,
    },
    Receipt {
        id: String,
    },
}

#[derive(Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub(crate) enum Packet {
    Thread {
        protocol: u32,
        token: String,
        owner: String,
        prompt: String,
        marker: String,
        op: Operation,
    },
}

impl Grant {
    pub(crate) fn run(&self) -> &str {
        &self.permit.link.target.run_id
    }

    pub(super) fn machine(&self) -> &str {
        &self.permit.link.to
    }

    pub(crate) fn delivery_id(&self, slot: usize) -> String {
        format!("peer-{}-{slot:x}", self.prompt)
    }

    pub(crate) fn current(&self, config: &Config) -> bool {
        lookup(
            config,
            &self.permit.link.source.id,
            &self.prompt,
            &self.marker,
            self.permit.incoming,
        )
        .is_some_and(|p| Arc::ptr_eq(&p, &self.permit))
    }

    pub(super) async fn request(&self, node: &Node, op: Operation) -> Result<Value> {
        self.exchange(node, op, &mut false).await
    }

    async fn exchange(&self, node: &Node, op: Operation, posted: &mut bool) -> Result<Value> {
        let config = node.config();
        let network = &config.reader.as_ref().context("no reader")?.network;
        let _slot = if matches!(op, Operation::Receipt { .. }) {
            network.outbound.try_acquire()?
        } else {
            timeout(Duration::from_millis(750), network.outbound.acquire()).await??
        };
        let route = &self.permit.route;
        let packet = Packet::Thread {
            protocol: PROTOCOL_VERSION,
            token: route.token.clone(),
            owner: self.permit.link.source.id.clone(),
            prompt: self.prompt.clone(),
            marker: self.marker.clone(),
            op,
        };
        let request = serde_json::to_string(&packet)?;
        let live = || *node.clock.online.borrow() && self.current(&node.config());
        timeout(DEADLINE, async {
            ensure!(live(), "expired link");
            let meeting = network.meeting.remote(route.room.clone());
            let psk = relay::psk(&route.token);
            let dial = || relay::thread(&meeting, &route.machine_id, &psk);
            // The very first link can reach the listener just ahead of
            // its Noise key. Retry the handshake only, never the write.
            let tunnel = match dial().await {
                Ok(tunnel) => tunnel,
                Err(_) if live() => {
                    tokio::time::sleep(Duration::from_millis(300)).await;
                    ensure!(live(), "expired link");
                    dial().await?
                }
                Err(error) => return Err(error),
            };
            let (mut reader, mut writer) = tunnel.split();
            ensure!(live(), "expired link");
            *posted = true;
            writer.send(&request).await?;
            loop {
                match reader.recv(7 << 20).await?.context("thread unavailable")? {
                    Heard::Text(reply) => {
                        ensure!(live(), "expired link");
                        return Ok(serde_json::from_str(&reply)?);
                    }
                    Heard::Ping => writer.pong().await?,
                    Heard::Pong => {}
                    Heard::Block(_) => anyhow::bail!("unexpected thread block"),
                }
            }
        })
        .await?
    }
}

pub(crate) async fn serve(mut socket: WebSocket, node: &Node, packet: Packet) -> Result<()> {
    let Packet::Thread {
        protocol,
        token,
        owner,
        prompt,
        marker,
        op,
    } = packet;
    ensure!(
        protocol == PROTOCOL_VERSION
            && client_prompt(&prompt)
            && owner.len() == 32
            && token.len() == 64
            && target(&marker).is_some(),
        "invalid link"
    );
    let config = node.config();
    let network = &config.reader.as_ref().context("no reader")?.network;
    let mut changes = network.access.watch_permits();
    let key = scope(&owner, &prompt, &marker);
    let sending = matches!(op, Operation::Send { .. });
    let ready = |p: &Permit| !sending || p.active;
    if !network.access.permit(&key).is_some_and(|p| ready(&p)) {
        // A known peer may have just opened a different source thread.
        // Waiting for its route never grants access to another scope.
        ensure!(changes.borrow().accepts(&token), "missing grant");
        drop(
            timeout(
                Duration::from_millis(1500),
                changes.wait_for(|permits| permits.by_scope.get(&key).is_some_and(|p| ready(p))),
            )
            .await??,
        );
    }
    let permit = lookup(&config, &owner, &prompt, &marker, true).context("missing grant")?;
    ensure!(
        weft_common::same(&token, &permit.route.token)
            && *node.clock.online.borrow()
            && ready(&permit),
        "invalid grant"
    );
    let slot = network.inbound.clone().try_acquire_owned()?;
    let grant = Grant {
        permit,
        access: network.access.clone(),
        prompt,
        marker,
    };
    let (id, suffix) = target(&grant.marker).context("invalid marker")?;
    let thread = id.to_owned();
    timeout(DEADLINE, async {
        let answer = match op {
            Operation::Read(read) => {
                let deadline = std::time::Instant::now() + DEADLINE;
                ensure!(
                    suffix.is_empty()
                        || suffix.strip_prefix('#').is_some_and(
                            |key| read.search.is_none() && read.message.as_deref() == Some(key)
                        ),
                    "message outside link"
                );
                node.store()
                    .read(move |db| {
                        let _slot = slot;
                        let rows = super::scan(&db, &thread, read, || {
                            ensure!(
                                std::time::Instant::now() < deadline,
                                "read deadline reached"
                            );
                            Ok(())
                        })?;
                        Ok(json!(rows))
                    })
                    .await?
            }
            Operation::Note(version) => {
                ensure!(
                    suffix.is_empty() || version.is_some_and(|n| suffix == format!("~{n}")),
                    "note outside link"
                );
                node.store()
                    .read(move |db| {
                        let _slot = slot;
                        let note = notebook::read(&db, &thread, version)?;
                        Ok(json!({"text": note.text, "version": note.version}))
                    })
                    .await?
            }
            Operation::Send { id, text, mode } => {
                ensure!(
                    suffix == "!"
                        && sent_by(&id) == Some(&grant.prompt)
                        && text.len() <= 6144
                        && !text.trim().is_empty(),
                    "invalid delivery"
                );
                let (reply, result) = oneshot::channel();
                let message = dispatch::Envelope::remote(&grant.permit, id, text, mode, reply);
                ensure!(
                    node.wake_at(&thread, config.issued(&thread), Cmd::Receive(message)),
                    "thread unavailable"
                );
                json!(result.await?.1)
            }
            Operation::Receipt { id } => {
                ensure!(
                    suffix == "!" && sent_by(&id) == Some(&grant.prompt),
                    "invalid receipt"
                );
                json!(node.store().peer_receipt(owner, thread, id, slot).await?)
            }
        };
        ensure!(
            *node.clock.online.borrow() && grant.current(&node.config()),
            "expired link"
        );
        socket.send(weft_common::serve::frame(&answer)?).await?;
        Ok(())
    })
    .await?
}

impl Grant {
    pub(crate) fn send(self, node: Arc<Node>, id: String, request: dispatch::Request) {
        tokio::spawn(async move {
            let op = Operation::Send {
                id: id.clone(),
                text: request.text,
                mode: request.mode,
            };
            let mut posted = false;
            let answer = self.exchange(&node, op, &mut posted).await;
            let status = answer
                .ok()
                .and_then(|v| serde_json::from_value(v).ok())
                .unwrap_or(if posted {
                    SendStatus::Unconfirmed
                } else {
                    SendStatus::Failed
                });
            self.report(&node, &id, status);
            let _ = request.reply.send((id.clone(), status));
            let link = &self.permit.link;
            follow(
                &node,
                &node.config(),
                &link.source.id,
                &link.target.id,
                &id,
                status,
            );
        });
    }

    async fn status(&self, node: &Node, op: Operation) -> Result<SendStatus> {
        Ok(serde_json::from_value(self.request(node, op).await?)?)
    }

    fn report(&self, node: &Node, id: &str, status: SendStatus) {
        let link = &self.permit.link;
        let config = node.config();
        if config
            .available_session(&link.source.id, true)
            .is_ok_and(|s| {
                s.run_id == link.source.run_id && s.archive_revision == link.source.archive_seen
            })
        {
            node.wake_at(
                &link.source.id,
                config.issued(&link.source.id),
                Cmd::Sent {
                    id: id.to_owned(),
                    thread: link.target.id.clone(),
                    status,
                },
            );
        }
    }
}

pub(crate) fn pending(status: SendStatus) -> bool {
    use SendStatus::*;
    matches!(status, Sending | Queued | Steering | Unconfirmed)
}

// Lost replies and pending guidance can be reconciled on reopen. A receipt
// can never start a turn, including after a daemon restart.
pub(crate) fn follow(
    node: &Arc<Node>,
    config: &Config,
    owner: &str,
    thread: &str,
    id: &str,
    mut status: SendStatus,
) {
    if !pending(status) {
        return;
    }
    let Some(prompt) = sent_by(id) else { return };
    let Some(grant) = outgoing(config, owner, prompt, &format!("{thread}!")) else {
        return;
    };
    let Some(reader) = config.reader.clone() else {
        return;
    };
    let id = id.to_owned();
    {
        let mut active = reader.network.receipts.lock().unwrap();
        if active.len() >= 64 || !active.insert(id.clone()) {
            return;
        }
    }
    let node = Arc::downgrade(node);
    tokio::spawn(async move {
        for delay in [1, 2, 4, 8, 16, 30, 60, 120] {
            tokio::time::sleep(Duration::from_secs(delay)).await;
            let Some(node) = node.upgrade() else { break };
            if !grant.current(&node.config()) {
                break;
            }
            let Ok(next) = grant
                .status(&node, Operation::Receipt { id: id.clone() })
                .await
            else {
                continue;
            };
            if next != status {
                grant.report(&node, &id, next);
                status = next;
            }
            if !pending(status) {
                break;
            }
        }
        reader.network.receipts.lock().unwrap().remove(&id);
    });
}

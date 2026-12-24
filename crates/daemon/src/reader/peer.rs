//! A client links a particular prompt and marker, not two whole machines.
//! One bounded request per Noise tunnel. Never replay a notification.
use super::{messages, target, Config};
use crate::access::{Access, Permit};
use crate::node::Node;
use crate::session::{dispatch, Cmd};
use anyhow::{ensure, Context, Result};
use axum::extract::ws::WebSocket;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;
use std::sync::Arc;
use std::time::Duration;
use tokio::sync::{oneshot, Semaphore};
use tokio::time::timeout;
use weft_common::relay::{self, Heard, Meeting};
use weft_proto::{LinkAction, ReadThread, SendMode, SendStatus, PROTOCOL_VERSION};

const DEADLINE: Duration = Duration::from_secs(10);

pub(crate) struct Network {
    pub(crate) meeting: Meeting,
    pub(crate) access: Access,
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
    prompt: String,
    marker: String,
}

pub(crate) fn scope(owner: &str, prompt: &str, marker: &str) -> String {
    relay::hex(&Sha256::digest(format!(
        "weft reference v1\n{owner}\n{prompt}\n{marker}"
    )))
}

// Only canonical outbox IDs can establish new scopes.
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
    let local = access.watch_permits();
    let missing = |marker: &str| match config.sessions.get(marker) {
        Some(s) => {
            (s.archived || marker != owner)
                && !local
                    .borrow()
                    .local
                    .contains_key(&scope(owner, prompt, marker))
        }
        None => access.permit(&scope(owner, prompt, marker)).is_none(),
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
            updates.wait_for(|permits| {
                pending.iter().all(|key| {
                    permits.by_scope.contains_key(key) || permits.local.contains_key(key)
                })
            }),
        )
        .await;
    }
}

fn digest(key: &str) -> bool {
    let key = key.strip_prefix('r').unwrap_or(key);
    key.len() == 64 && key.bytes().all(|b| b.is_ascii_hexdigit())
}

// A committed thread pair can use the route itself as its locator in either direction.
fn key(owner: &str, prompt: &str, marker: &str) -> String {
    if digest(prompt) {
        prompt.to_owned()
    } else {
        scope(owner, prompt, marker)
    }
}

fn lookup(
    config: &Config,
    owner: &str,
    prompt: &str,
    marker: &str,
    incoming: bool,
) -> Option<Arc<Permit>> {
    let other = target(marker)?;
    let permit = config
        .reader
        .as_ref()?
        .network
        .access
        .permit(&key(owner, prompt, marker))?;
    let link = &permit.link;
    if digest(prompt) && (!permit.active || marker != link.target.id) {
        return None;
    }
    let local = if incoming { &link.target } else { &link.source };
    let spec = config.readable_session(&local.id).ok()?;
    if spec.needs_access || spec.archived && (!incoming || link.collaborate) {
        return None;
    }
    (permit.incoming == incoming
        && link.source.id == owner
        && link.target.id == other
        && spec.run_id == local.run_id
        && spec.archive_revision == local.archive_seen)
        .then_some(permit)
}

pub(crate) fn outgoing(config: &Config, owner: &str, prompt: &str, marker: &str) -> Option<Grant> {
    if !client_prompt(prompt) && !digest(prompt) {
        return None;
    }
    let permit = lookup(config, owner, prompt, marker, false)?;
    Some(Grant {
        permit,
        prompt: prompt.to_owned(),
        marker: marker.to_owned(),
    })
}

// One turn or rewind can affect many scopes. The Hub persists a batch
// atomically and refreshes each affected daemon only once per batch.
#[derive(Default)]
pub(crate) struct Batch {
    access: Option<Access>,
    pub(crate) scopes: Vec<String>,
}

impl Batch {
    pub(crate) fn message(&mut self, config: &Config, owner: &str, prompt: &str, refs: &[String]) {
        let Some(reader) = &config.reader else { return };
        for value in refs {
            if target(value).is_some() {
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

// A disconnect can fall between the local commit and Hub activation.
// On a fresh route snapshot reconcile only still-pending client grants.
// Never infer a link from raw text, a copied transcript or a queued entry.
pub(crate) fn reconcile(
    node: &Node,
    access: Access,
    machine: &str,
    links: &[weft_proto::ThreadLink],
    active: &[String],
) {
    let active: std::collections::HashSet<_> = active.iter().collect();
    let mut pending = BTreeMap::<String, std::collections::HashSet<String>>::new();
    for link in links {
        if link.from == machine && link.collaborate && !active.contains(&link.scope) {
            pending
                .entry(link.source.id.clone())
                .or_default()
                .insert(link.scope.clone());
        }
    }
    if pending.is_empty() {
        return;
    }
    let store = node.store().clone();
    tokio::spawn(async move {
        let committed = store
            .read(move |db| {
                let mut matches = Vec::new();
                let mut query = db.prepare(super::REFERENCE_ROWS)?;
                for (owner, mut wanted) in pending {
                    let mut rows = query.query([&owner])?;
                    while let Some(row) = rows.next()? {
                        let prompt: String = row.get(0)?;
                        if !client_prompt(&prompt) {
                            continue;
                        }
                        for marker in crate::store::json_field::<Vec<String>>(row, 1)? {
                            let key = scope(&owner, &prompt, &marker);
                            if target(&marker).is_some() && wanted.remove(&key) {
                                matches.push(key);
                            }
                        }
                        if wanted.is_empty() {
                            break;
                        }
                    }
                }
                Ok(matches)
            })
            .await;
        if let Ok(scopes) = committed {
            for batch in scopes.chunks(128) {
                access.update_links(LinkAction::Activate, batch.to_vec());
            }
        }
    });
}

pub(crate) struct Partner {
    pub archive: u64,
    pub run: String,
    pub scope: String,
    pub remote: Option<Grant>,
}

fn live(config: &Config, revision: &weft_proto::ThreadRevision) -> bool {
    config
        .available_session(&revision.id, true)
        .is_ok_and(|s| s.run_id == revision.run_id && s.archive_revision == revision.archive_seen)
}

// The paired client and the daemon use separate sockets. A just-started
// agent can issue a command before activation returns from the Hub. Never
// hold the session writer while waiting, and recheck at dispatch.
pub(super) async fn await_partner(config: &Config, owner: &str, target: &str) {
    let Some(reader) = &config.reader else { return };
    let mut changes = reader.network.access.watch_permits();
    let _ = timeout(Duration::from_millis(1500), async {
        loop {
            changes.borrow_and_update();
            if partners(config, owner).contains_key(target) || changes.changed().await.is_err() {
                break;
            }
        }
    })
    .await;
}

pub(crate) fn partners(config: &Config, owner: &str) -> BTreeMap<String, Partner> {
    let mut result = BTreeMap::new();
    let Some(reader) = &config.reader else {
        return result;
    };
    let access = &reader.network.access;
    let watch = access.watch_permits();
    let permits = watch.borrow();
    for link in permits.partners() {
        let (this, other) = if link.source.id == owner {
            (&link.source, &link.target)
        } else {
            (&link.target, &link.source)
        };
        if this.id == owner && live(config, this) && live(config, other) {
            result.insert(
                other.id.clone(),
                Partner {
                    archive: other.archive_seen,
                    run: other.run_id.clone(),
                    scope: link.scope.clone(),
                    remote: None,
                },
            );
        }
    }
    for permit in permits.by_scope.values() {
        let link = &permit.link;
        if permit.incoming
            || !permit.active
            || link.source.id != owner
            || !live(config, &link.source)
        {
            continue;
        }
        result.insert(
            link.target.id.clone(),
            Partner {
                archive: link.target.archive_seen,
                run: link.target.run_id.clone(),
                scope: link.scope.clone(),
                remote: Some(Grant {
                    permit: permit.clone(),
                    prompt: link.scope.clone(),
                    marker: link.target.id.clone(),
                }),
            },
        );
    }
    result
}

// A new nonce per delivery avoids slot reuse on later turns. Carry the
// hop count through queues, restarts and native interruptions.
pub(crate) fn delivery(id: &str) -> Option<(&str, u8)> {
    let rest = id
        .strip_prefix("peer-")
        .or_else(|| id.strip_prefix("send-"))?;
    let (scope, rest) = rest.split_once('-')?;
    let (nonce, hops) = rest.split_once('-')?;
    (digest(scope)
        && nonce.len() == 32
        && nonce.bytes().all(|b| b.is_ascii_hexdigit())
        && hops.len() == 1
        && matches!(hops.as_bytes()[0], b'1'..=b'8'))
    .then(|| (scope, hops.as_bytes()[0] - b'0'))
}

pub(crate) fn watching(
    config: &Config,
    owner: &str,
    id: &str,
    key: &str,
    marks: &weft_proto::EventMarks,
) -> bool {
    if local(config, owner, id, key) {
        return config
            .sessions
            .get(id)
            .is_some_and(|s| s.run_id == marks.run && s.archive_revision == marks.archive);
    }
    let Some(reader) = &config.reader else {
        return false;
    };
    reader.network.access.permit(key).is_some_and(|p| {
        let link = &p.link;
        p.active
            && !p.incoming
            && link.source.id == owner
            && link.target.id == id
            && live(config, &link.source)
            && link.target.run_id == marks.run
            && link.target.archive_seen == marks.archive
    })
}

pub(crate) fn read_only(config: &Config, owner: &str, id: &str, scope: &str) -> bool {
    let Some(reader) = &config.reader else {
        return false;
    };
    let permits = reader.network.access.watch_permits();
    let held = permits.borrow();
    held.local.get(scope).is_some_and(|permit| {
        let link = &permit.link;
        !permit.active
            && link.source.id == owner
            && link.target.id == id
            && live(config, &link.source)
            && config.readable_session(id).is_ok_and(|s| {
                !s.needs_access
                    && s.run_id == link.target.run_id
                    && s.archive_revision == link.target.archive_seen
            })
    })
}

pub(crate) fn local(config: &Config, owner: &str, sender: &str, scope: &str) -> bool {
    let Some(reader) = &config.reader else {
        return false;
    };
    reader
        .network
        .access
        .watch_permits()
        .borrow()
        .local
        .get(scope)
        .is_some_and(|permit| {
            let link = &permit.link;
            permit.active
                && ((link.source.id == owner && link.target.id == sender)
                    || (link.target.id == owner && link.source.id == sender))
                && live(config, &link.source)
                && live(config, &link.target)
        })
}

pub(crate) fn incoming(
    config: &Config,
    owner: &str,
    sender: &str,
    id: &str,
) -> Option<Arc<Permit>> {
    lookup(config, sender, delivery(id)?.0, owner, true)
}

#[derive(Serialize, Deserialize)]
pub(crate) enum Operation {
    Index,
    Messages(messages::Request),
    Read(ReadThread),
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
    pub(super) fn machine(&self) -> &str {
        &self.permit.link.to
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

    // Prefer an explicit prompt to an automatic partner link. An activated
    // mention wins over a pending one. Only the target can verify an archive.
    pub(super) fn priority(&self) -> (bool, bool, bool) {
        (
            client_prompt(&self.prompt),
            self.permit.active,
            self.permit.link.collaborate,
        )
    }

    fn allows_text(&self, config: &Config) -> bool {
        // The receiving daemon can distinguish an actual archived target
        // from a read-only grant requested for an ordinary live thread.
        client_prompt(&self.prompt)
            && (self.permit.active
                || !self.permit.link.collaborate
                    && (!self.permit.incoming
                        || config
                            .readable_session(&self.marker)
                            .is_ok_and(|s| s.archived)))
    }

    // A committed prompt may launch its agent just before the Hub confirms
    // activation. Only accept that transition on the exact original route.
    async fn await_activation(&mut self, config: &Config) -> Result<()> {
        let previous = &self.permit;
        if !previous.active && previous.link.collaborate {
            let mut changes = config
                .reader
                .as_ref()
                .context("no reader")?
                .network
                .access
                .watch_permits();
            let key = &previous.link.scope;
            let ready = timeout(
                Duration::from_millis(1500),
                changes.wait_for(|all| {
                    all.by_scope
                        .get(key)
                        .is_none_or(|p| !Arc::ptr_eq(p, previous))
                }),
            )
            .await??;
            let next = ready.by_scope.get(key).context("expired link")?;
            ensure!(
                next.active
                    && next.link == previous.link
                    && next.route == previous.route
                    && next.incoming == previous.incoming,
                "changed link"
            );
            self.permit = next.clone();
        }
        Ok(())
    }

    pub(super) async fn messages(
        &mut self,
        node: &Node,
        page: messages::Request,
    ) -> Result<messages::Page> {
        // Only the original prompt proves a user selection. Active partner
        // routes (including children and reverse routes) use a digest instead.
        let config = node.config();
        self.await_activation(&config).await?;
        ensure!(self.allows_text(&config), "missing user selection");
        let limit = page.limit;
        let value = self.request(node, Operation::Messages(page)).await?;
        messages::Page::from_peer(value, limit)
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
            && (client_prompt(&prompt) || digest(&prompt))
            && owner.len() == 32
            && token.len() == 64
            && target(&marker).is_some(),
        "invalid link"
    );
    let config = node.config();
    let network = &config.reader.as_ref().context("no reader")?.network;
    let mut changes = network.access.watch_permits();
    let key = key(&owner, &prompt, &marker);
    let ready = |p: &Permit| match op {
        Operation::Send { .. } => p.active,
        Operation::Messages(_) => p.active || !p.link.collaborate,
        _ => true,
    };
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
        prompt,
        marker,
    };
    let thread = grant.marker.clone();
    timeout(DEADLINE, async {
        let answer = match op {
            Operation::Read(_) => anyhow::bail!("unsupported lookup"),
            Operation::Messages(page) => {
                ensure!(grant.allows_text(&config), "missing user selection");
                json!(node.store().messages(thread, page, slot).await?)
            }
            Operation::Index => {
                let snapshot = config.clone();
                node.store()
                    .read(move |db| {
                        let _slot = slot;
                        Ok(json!(super::index(&db, &snapshot, &thread)?))
                    })
                    .await?
            }
            Operation::Send { id, text, mode } => {
                ensure!(
                    !matches!(mode, SendMode::Interrupt)
                        && id.starts_with("peer-")
                        && delivery(&id).is_some_and(|(scope, _)| scope == grant.prompt)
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
                    id.starts_with("peer-")
                        && delivery(&id).is_some_and(|(scope, _)| scope == grant.prompt),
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
    let Some((prompt, _)) = delivery(id) else {
        return;
    };
    let Some(grant) = outgoing(config, owner, prompt, thread) else {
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

#[cfg(test)]
mod tests {
    use super::*;
    use weft_proto::{ThreadLink, ThreadRevision};

    const PROMPT: &str = "p-aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";

    fn fixture() -> Result<(Access, Config, ThreadLink)> {
        let machine = "a".repeat(32);
        let access = Access::new(&crate::Saved {
            machine_id: machine.clone(),
            private: [7; 32],
            token: String::new(),
            relay: String::new(),
        });
        let home = tempfile::tempdir()?;
        let reader = super::super::Reader::install(
            home.path(),
            "127.0.0.1:0".parse()?,
            Meeting::new("ws://127.0.0.1", "fixture"),
            access.clone(),
        )?;
        let mut config = Config {
            reader: Some(Arc::new(reader)),
            ..Default::default()
        };
        let revision = |id: &str| ThreadRevision {
            id: id.to_owned(),
            run_id: id.to_owned(),
            archive_seen: 1,
        };
        let a = "b".repeat(32);
        let b = "c".repeat(32);
        for id in [&a, &b] {
            config.sessions.insert(id.clone(), serde_json::from_value(json!({
                "id": id, "run_id": id, "archive_revision": 1, "archived": false, "project_id": "p",
                "preset_id": "test", "root": "/example", "cwd": "/example"
            }))?);
        }
        let link = ThreadLink {
            from: machine.clone(),
            to: machine.clone(),
            source: revision(&a),
            target: revision(&b),
            scope: scope(&a, PROMPT, &b),
            collaborate: true,
        };
        Ok((access, config, link))
    }

    #[tokio::test]
    async fn remote_text_requires_the_original_selection_even_for_active_partners() -> Result<()> {
        let (access, mut config, mut link) = fixture()?;
        let (a, b) = (&link.source.id, &link.target.id);
        config.sessions.remove(b);
        link.to = "d".repeat(32);
        access.update(true, vec![], vec![], vec![], None);
        let endpoint = |isolated| weft_proto::Endpoint {
            room: "fixture".into(),
            public_key: format!("09{}", "00".repeat(31)),
            isolated,
        };
        let publish = |isolated, active| {
            let peer = endpoint(isolated);
            access.thread_routes(
                &link.from,
                weft_proto::HubToDaemon::ThreadRoutes {
                    full: true,
                    revoked: vec![],
                    links: vec![link.clone()],
                    endpoints: BTreeMap::from([(link.to.clone(), peer)]),
                    active: if active {
                        vec![link.scope.clone()]
                    } else {
                        vec![]
                    },
                    purge: vec![],
                },
            );
        };
        publish(false, true);
        let db = rusqlite::Connection::open_in_memory()?;
        db.execute_batch("CREATE TABLE items(session TEXT,id TEXT,parent TEXT,body TEXT);")?;
        let selected = || -> Result<Grant> {
            super::super::references(&db, &config, a)?
                .remote
                .remove(b)
                .context("no route")
        };
        assert!(!selected()?.allows_text(&config));
        let body = json!({"kind":"user","references":[b]}).to_string();
        db.execute("INSERT INTO items VALUES(?1,'other',NULL,?2)", (a, body))?;
        assert!(!selected()?.allows_text(&config));
        db.execute("UPDATE items SET id=?1", [PROMPT])?;
        publish(false, false);
        let mut grant = selected()?;
        assert_eq!(grant.prompt, PROMPT);
        assert!(!grant.allows_text(&config));
        let (activation, ()) = tokio::join!(grant.await_activation(&config), async {
            tokio::task::yield_now().await;
            publish(false, true);
        });
        activation?;
        assert!(grant.current(&config) && grant.allows_text(&config));
        let another = "p-ffffffff-aaaa-bbbb-eeee-cccccccccccc";
        db.execute(
            "INSERT INTO items SELECT session,?1,NULL,body FROM items",
            [another],
        )?;
        for collaborate in [true, false] {
            let mut duplicate = link.clone();
            duplicate.scope = scope(a, another, b);
            duplicate.collaborate = collaborate;
            access.thread_routes(
                &link.from,
                weft_proto::HubToDaemon::ThreadRoutes {
                    full: false,
                    revoked: vec![],
                    links: vec![duplicate],
                    active: vec![],
                    purge: vec![],
                    endpoints: BTreeMap::from([(link.to.clone(), endpoint(false))]),
                },
            );
            for reverse in [false, true] {
                db.pragma_update(None, "reverse_unordered_selects", reverse)?;
                assert_eq!(selected()?.prompt, PROMPT);
            }
        }
        publish(true, true);
        assert!(!grant.current(&config));
        assert!(selected().is_err());
        publish(false, true);
        assert!(!grant.current(&config));
        let fresh = selected()?;
        config.sessions.get_mut(a).unwrap().archive_revision += 1;
        assert!(!fresh.current(&config));
        Ok(())
    }

    #[test]
    fn only_archived_targets_serve_read_only_message_routes() -> Result<()> {
        let (_, mut config, mut link) = fixture()?;
        let target = link.target.id.clone();
        link.collaborate = false;
        let grant = Grant {
            permit: Arc::new(Permit {
                link,
                incoming: true,
                active: false,
                route: Arc::new(crate::access::Route {
                    machine_id: "fixture".into(),
                    room: "test".into(),
                    token: String::new(),
                }),
            }),
            prompt: PROMPT.into(),
            marker: target.clone(),
        };
        assert!(!grant.allows_text(&config));
        config.sessions.get_mut(&target).unwrap().archived = true;
        assert!(grant.allows_text(&config));
        Ok(())
    }

    #[tokio::test]
    async fn local_partners_require_active_selection_and_both_live_revisions() -> Result<()> {
        let (access, mut config, link) = fixture()?;
        let machine = link.from.clone();
        let a = link.source.id.clone();
        let b = link.target.id.clone();
        let prompt = PROMPT;
        let publish = |active| {
            access.thread_routes(
                &machine,
                weft_proto::HubToDaemon::ThreadRoutes {
                    full: true,
                    revoked: vec![],
                    links: vec![link.clone()],
                    endpoints: BTreeMap::new(),
                    active: if active {
                        vec![link.scope.clone()]
                    } else {
                        vec![]
                    },
                    purge: vec![],
                },
            )
        };
        publish(false);
        assert!(access.deletion(&a, &b, true).is_none());
        assert!(partners(&config, &a).is_empty());
        assert!(partners(&config, &b).is_empty());
        // The first read can precede activation. Neither a route alone nor
        // an unrelated prompt containing the same marker is a selection.
        assert!(super::super::visible(&config, &a, prompt, &b, 1));
        assert!(!super::super::visible(&config, &a, "other", &b, 1));
        let db = rusqlite::Connection::open_in_memory()?;
        db.execute_batch("CREATE TABLE items(session TEXT,id TEXT,parent TEXT,body TEXT);")?;
        let readable = || super::super::references(&db, &config, &a).unwrap();
        assert!(!readable().threads.contains(&b));
        let body = json!({"kind":"user","references":[b]}).to_string();
        db.execute("INSERT INTO items VALUES(?1,'other',NULL,?2)", (&a, body))?;
        assert!(!readable().threads.contains(&b));
        db.execute("UPDATE items SET id=?1", [prompt])?;
        let first = readable();
        assert!(first.threads.contains(&b));
        assert!(read_only(&config, &a, &b, &first.local[&b]));
        assert!(!local(&config, &a, &b, &first.local[&b]));
        assert!(!super::super::references(&db, &config, &b)?
            .threads
            .contains(&a));
        access.drop_cloud();
        assert!(!readable().threads.contains(&b));
        publish(false);
        let wait = await_partner(&config, &a, &b);
        let mut queued = link.clone();
        queued.scope = "f".repeat(64);
        access.thread_routes(
            &machine,
            weft_proto::HubToDaemon::ThreadRoutes {
                full: false,
                revoked: vec![],
                links: vec![queued],
                endpoints: BTreeMap::new(),
                active: vec![],
                purge: vec![],
            },
        );
        assert!(access.deletion(&a, &b, false).is_none());
        access.update_links(LinkAction::Activate, vec![link.scope.clone()]);
        let pending = access.deletion(&a, &b, false).unwrap();
        assert_eq!(pending.scope, link.scope);
        publish(false);
        assert_eq!(access.deletion(&a, &b, false), Some(pending.clone()));
        let (_, ready, ()) = tokio::join!(wait, access.confirm_deletion(&pending, false), async {
            tokio::task::yield_now().await;
            publish(true)
        });
        assert!(ready);
        let mut stale = pending.clone();
        stale.target.archive_seen += 1;
        assert!(!access.confirm_deletion(&stale, false).await);
        for (owner, target) in [(&a, &b), (&b, &a)] {
            assert!(partners(&config, owner).contains_key(target));
            assert!(local(&config, owner, target, &link.scope));
            assert!(!local(&config, owner, target, &"f".repeat(64)));
        }
        config.sessions.get_mut(&b).unwrap().archived = true;
        assert!(partners(&config, &a).is_empty());
        let mut archived = link.clone();
        archived.collaborate = false;
        archived.target.archive_seen += 1;
        config.sessions.get_mut(&b).unwrap().archive_revision = 2;
        access.thread_routes(
            &machine,
            weft_proto::HubToDaemon::ThreadRoutes {
                full: true,
                revoked: vec![],
                links: vec![archived.clone()],
                endpoints: BTreeMap::new(),
                active: vec![],
                purge: vec![archived.clone()],
            },
        );
        assert!(!access.confirm_deletion(&pending, false).await);
        access.update_links(LinkAction::Activate, vec![archived.scope.clone()]);
        assert!(access.deletion(&a, &b, false).is_none());
        assert_eq!(access.deletion(&a, &b, true), Some(archived.clone()));
        assert!(access.confirm_deletion(&archived, true).await);
        assert!(read_only(&config, &a, &b, &link.scope));
        assert!(!read_only(&config, &b, &a, &link.scope));
        assert!(!local(&config, &a, &b, &link.scope));
        config.sessions.get_mut(&b).unwrap().archive_revision = 3;
        assert!(!read_only(&config, &a, &b, &link.scope));
        config.sessions.get_mut(&b).unwrap().archived = false;
        publish(true);
        assert!(!access.confirm_deletion(&archived, true).await);
        config.sessions.get_mut(&b).unwrap().archive_revision = 2;
        assert!(!local(&config, &b, &a, &link.scope));
        config.sessions.get_mut(&b).unwrap().archive_revision = 1;
        access.drop_cloud();
        assert!(partners(&config, &a).is_empty());
        publish(true);
        assert!(local(&config, &a, &b, &link.scope));
        access.retiring(std::slice::from_ref(&link.scope));
        publish(true);
        assert!(!local(&config, &a, &b, &link.scope));
        access.retired(std::slice::from_ref(&link.scope));
        publish(true);
        assert!(local(&config, &a, &b, &link.scope));
        assert_eq!(access.deletion(&a, &b, false), Some(link.clone()));
        assert!(access.deletion(&b, &a, false).is_none());
        assert!(access.deletion(&a, &b, true).is_none());
        access.thread_routes(
            &machine,
            weft_proto::HubToDaemon::ThreadRoutes {
                full: false,
                revoked: vec![link.scope.clone()],
                links: vec![],
                endpoints: BTreeMap::new(),
                active: vec![],
                purge: vec![],
            },
        );
        assert!(access.deletion(&a, &b, false).is_none());
        assert!(!local(&config, &a, &b, &link.scope));
        Ok(())
    }

    #[test]
    fn only_unquoted_user_selections_can_supply_scopes() {
        let id = "d".repeat(32);
        let selected = format!("@{{{id}}}");
        for text in [
            format!("> {selected}"),
            format!("`{selected}`"),
            format!("[{selected}](example)"),
            format!("\\{selected}"),
            format!("@{{{id}!}}"),
        ] {
            assert!(super::super::markers(&text).unwrap().is_empty());
        }
        let text = format!("{selected} @{{{id}#key}} @{{{id}~2}}");
        assert_eq!(
            super::super::markers(&text).unwrap(),
            std::collections::BTreeSet::from([id.as_str()])
        );
    }

    #[test]
    fn bounded_delivery_chain() {
        let key = "a".repeat(64);
        let id = format!("peer-r{key}-{}", weft_common::new_id());
        assert_eq!(delivery(&format!("{id}-8")).unwrap().1, 8);
        for suffix in ["0", "9", "01", "", "1-2"] {
            assert!(delivery(&format!("{id}-{suffix}")).is_none());
        }
        assert!(delivery("send-forged-1").is_none());
    }
}

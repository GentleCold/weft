//! Agent jobs have their own directional Noise keys, independent of clients,
//! references and provider forwarding. A control disconnect drops all jobs.
mod execute;
mod receive;
pub use execute::supervise;
pub use receive::serve;

use std::collections::HashMap;
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;

use anyhow::{ensure, Context, Result};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};
use tokio::sync::{broadcast, watch, Semaphore};
use tokio::time::timeout;
use weft_common::relay::{self, Heard, Meeting};
use weft_proto::{
    DaemonToHub, Endpoint, PeerMachine, RemoteAction, RemoteKind, RemoteRequest, RemoteScope,
    RemoteTicket, PROTOCOL_VERSION,
};

pub fn hash(data: impl AsRef<[u8]>) -> String {
    relay::hex(&Sha256::digest(data))
}

pub fn directory_key(identity: &crate::worktree::Identity) -> Result<String> {
    Ok(hash(serde_json::to_vec(identity)?))
}

pub fn digest(action: &RemoteAction) -> String {
    hash(serde_json::to_vec(action).unwrap())
}

fn validate(request: &RemoteRequest, action: &RemoteAction) -> Result<()> {
    ensure!(
        action.nonce.len() == 32 && request.digest == digest(action),
        "changed request"
    );
    // Protocol 11 records include these fields. Creation cannot carry a task.
    ensure!(
        !action.reference && action.prompt.is_empty(),
        "send a separate message after creation"
    );
    ensure!(
        request.kind == RemoteKind::Create
            || (action.provider.is_none() && action.model.is_none() && action.effort.is_none()),
        "unexpected thread settings"
    );
    ensure!(
        action.use_defaults.is_none()
            || (request.kind == RemoteKind::Create && action.provider.is_none()),
        "unexpected destination defaults"
    );
    match request.kind {
        RemoteKind::Exec => {
            ensure!(
                action.title.is_empty()
                    && action.argv.first().is_some_and(|v| !v.is_empty())
                    && !action.argv.iter().any(|v| v.contains('\0')),
                "invalid argument vector"
            );
        }
        RemoteKind::Create => {
            ensure!(
                action.argv.is_empty()
                    && !action.title.trim().is_empty()
                    && action.title.chars().count() <= 120
                    && !action.title.chars().any(char::is_control),
                "choose a one-line title of at most 120 characters"
            );
        }
        RemoteKind::Projects => ensure!(
            action.argv.is_empty() && action.title.is_empty(),
            "invalid listing"
        ),
    }
    Ok(())
}

#[derive(Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum Packet {
    AgentJob {
        protocol: u32,
        job: String,
        token: String,
        action: RemoteAction,
    },
}

#[derive(Serialize, Deserialize)]
enum Response {
    Running,
    Result(Value),
    Failed(String),
    Unconfirmed(String),
}

pub struct Route {
    pub ticket: RemoteTicket,
    pub scope: Option<RemoteScope>,
    token: String,
    room: String,
    admit_until: std::time::Instant,
    accepted: OnceLock<RemoteAction>,
    claimed: watch::Sender<bool>,
    stopped: watch::Sender<bool>,
    registered: watch::Sender<bool>,
}

pub type Event = Result<Arc<Route>, String>;

#[derive(Default)]
struct Jobs {
    sending: HashMap<String, watch::Sender<Option<Event>>>,
    receiving: HashMap<String, Arc<Route>>,
}

pub struct Control {
    private: [u8; 32],
    pub outgoing: broadcast::Sender<DaemonToHub>,
    machines: Mutex<(String, Vec<PeerMachine>)>,
    jobs: Mutex<Jobs>,
    slots: Semaphore,
}

impl Control {
    pub fn new(private: [u8; 32]) -> Self {
        Self {
            private,
            outgoing: broadcast::channel(128).0,
            machines: Mutex::default(),
            jobs: Mutex::default(),
            slots: Semaphore::new(4),
        }
    }

    pub fn peers(&self, machine: String, peers: Vec<PeerMachine>) {
        *self.machines.lock().unwrap() = (machine, peers);
    }

    pub fn machines(&self) -> Vec<PeerMachine> {
        self.machines.lock().unwrap().1.clone()
    }

    pub fn target(&self, name: &str) -> Result<(String, PeerMachine)> {
        let peers = self.machines.lock().unwrap();
        let mut matches = peers.1.iter().filter(|p| p.id == name || p.name == name);
        let target = matches
            .next()
            .context("No matching peer. Check pairing and isolation.")?;
        ensure!(
            matches.next().is_none(),
            "Ambiguous machine name. Use its ID."
        );
        ensure!(target.online, "The selected machine is offline.");
        Ok((peers.0.clone(), target.clone()))
    }

    pub fn keys(&self) -> Vec<relay::Psk> {
        self.jobs
            .lock()
            .unwrap()
            .receiving
            .values()
            .filter(|r| r.admissible())
            .map(|r| relay::psk(&r.token))
            .collect()
    }

    pub fn clear(&self) {
        *self.machines.lock().unwrap() = Default::default();
        let mut jobs = self.jobs.lock().unwrap();
        for (_, route) in jobs.receiving.drain() {
            route.stopped.send_replace(true);
        }
        jobs.sending.clear();
    }

    pub fn close(&self, id: &str, reason: String) {
        let mut jobs = self.jobs.lock().unwrap();
        if let Some(route) = jobs.receiving.remove(id) {
            route.stopped.send_replace(true);
        }
        if let Some(sender) = jobs.sending.remove(id) {
            sender.send_replace(Some(Err(reason)));
        }
    }

    pub fn route(
        &self,
        this: &str,
        ticket: RemoteTicket,
        scope: Option<RemoteScope>,
        peer: Endpoint,
    ) {
        let request = &ticket.request;
        let incoming = request.to == this;
        let other = if incoming { &request.from } else { &request.to };
        let peers = self.machines.lock().unwrap();
        if peers.0 != this
            || !peers.1.iter().any(|m| m.id == *other && m.online)
            || peer.isolated
            || incoming == (request.from == this)
            || scope != Some(RemoteScope::Once)
        {
            return;
        }
        let Some(shared) = crate::access::shared_key(&self.private, &peer.public_key) else {
            return;
        };
        let id = request.request_id.clone();
        let token = hash(format!(
            "weft agent v1\n{}\n{}\n{id}\n{}\n{}",
            request.from,
            request.to,
            ticket.challenge,
            relay::hex(&shared)
        ));
        let route = Arc::new(Route {
            ticket,
            scope,
            room: peer.room,
            token,
            // The caller has 18 s to dial. Never admit an old grant if
            // retirement was delayed on the control channel.
            admit_until: std::time::Instant::now() + Duration::from_secs(30),
            accepted: OnceLock::new(),
            claimed: watch::channel(false).0,
            stopped: watch::channel(false).0,
            registered: watch::channel(false).0,
        });
        let mut jobs = self.jobs.lock().unwrap();
        if incoming {
            jobs.receiving.entry(id).or_insert(route);
        } else if let Some(sender) = jobs.sending.get(&id) {
            sender.send_replace(Some(Ok(route)));
        }
    }

    pub fn prepare(self: &Arc<Self>, request: RemoteRequest, action: &RemoteAction) -> Result<Job> {
        validate(&request, action)?;
        let (tx, changes) = watch::channel(None);
        let job = Job {
            id: request.request_id.clone(),
            changes,
            control: self.clone(),
        };
        self.jobs.lock().unwrap().sending.insert(job.id.clone(), tx);
        self.outgoing
            .send(DaemonToHub::PrepareRemote { request })
            .map_err(|_| anyhow::anyhow!("offline"))?;
        Ok(job)
    }

    pub fn claimed(&self, id: &str, challenge: &str) {
        if let Some(route) = self.jobs.lock().unwrap().receiving.get(id) {
            if route.ticket.challenge == challenge && route.accepted.get().is_some() {
                route.claimed.send_replace(true);
            }
        }
    }

    pub fn creation(&self, id: &str, source: &str) -> Option<Arc<Route>> {
        let jobs = self.jobs.lock().unwrap();
        let route = jobs.receiving.get(id)?;
        let r = &route.ticket.request;
        (r.source.id == source
            && r.kind == RemoteKind::Create
            && route.scope == Some(RemoteScope::Once)
            && *route.claimed.borrow()
            && !*route.stopped.borrow())
        .then(|| route.clone())
    }
}

pub struct Job {
    pub id: String,
    pub changes: watch::Receiver<Option<Event>>,
    control: Arc<Control>,
}

impl Drop for Job {
    fn drop(&mut self) {
        self.control.jobs.lock().unwrap().sending.remove(&self.id);
        let _ = self.control.outgoing.send(DaemonToHub::FinishRemote {
            job: self.id.clone(),
        });
    }
}

impl Route {
    fn admissible(&self) -> bool {
        self.accepted.get().is_none()
            && !*self.stopped.borrow()
            && std::time::Instant::now() < self.admit_until
    }

    pub fn matches_creation(&self, creation: &crate::agenda::Creation, title: &str) -> bool {
        let r = &creation.registration;
        let approved = &self.ticket.request;
        approved.source.id == r.source
            && r.worktree.is_none()
            && r.remote.as_ref() == Some(&self.ticket.challenge)
            && approved.request_id == r.id
            && approved.source.run_id == r.run_id
            && approved.source.archive_seen == r.archive_seen
            && self.ticket.preset_id.as_ref() == Some(&r.selection.preset_id)
            && self
                .ticket
                .project
                .as_ref()
                .is_some_and(|p| p.id == r.project_id && p.cwd == r.cwd)
            && self.accepted.get().is_some_and(|a| a.title == title)
    }

    pub fn registered(&self) {
        self.registered.send_replace(true);
    }

    pub async fn run(
        &self,
        meeting: &Meeting,
        action: RemoteAction,
        posted: &mut bool,
        running: impl std::future::Future<Output = Result<()>>,
    ) -> Result<Value> {
        let request = &self.ticket.request;
        let meeting = meeting.remote(self.room.clone());
        let psk = relay::psk(&self.token);
        let dial = || relay::agent(&meeting, &request.to, &psk);
        let tunnel = timeout(Duration::from_secs(18), async {
            match dial().await {
                Ok(t) => Ok(t),
                Err(_) => {
                    tokio::time::sleep(Duration::from_millis(350)).await;
                    dial().await
                }
            }
        })
        .await??;
        let (mut reader, mut writer) = tunnel.split();
        let packet = Packet::AgentJob {
            protocol: PROTOCOL_VERSION,
            job: request.request_id.clone(),
            token: self.token.clone(),
            action,
        };
        *posted = true;
        writer.send(&serde_json::to_string(&packet)?).await?;
        let mut running = Some(running);
        let period = Duration::from_secs(5);
        let mut ping = tokio::time::interval_at(tokio::time::Instant::now() + period, period);
        let mut last = tokio::time::Instant::now();
        loop {
            let receive = reader.recv(256 << 10);
            tokio::pin!(receive);
            let frame = loop {
                tokio::select! {
                    reply = &mut receive => break reply?.context("lost connection")?,
                    _ = ping.tick() => {
                        ensure!(last.elapsed() < Duration::from_secs(20), "no reply");
                        writer.ping().await?;
                    }
                }
            };
            last = tokio::time::Instant::now();
            match frame {
                Heard::Text(text) => match serde_json::from_str(&text)? {
                    Response::Running => running.take().context("duplicate start")?.await?,
                    Response::Result(value) => return Ok(value),
                    Response::Failed(error) => {
                        *posted = false;
                        anyhow::bail!("{error}")
                    }
                    Response::Unconfirmed(error) => anyhow::bail!("{error}"),
                },
                Heard::Ping => writer.pong().await?,
                Heard::Pong => {}
                Heard::Block(_) => anyhow::bail!("unexpected block"),
            }
        }
    }
}

#[cfg(test)]
pub(crate) mod tests;

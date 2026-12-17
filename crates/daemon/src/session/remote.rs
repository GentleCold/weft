//! Only the session writer can authorize the caller and commit a card.
//! Never park that writer on a network request or remote process.
use super::*;
use crate::reader::Action;
use crate::remote::{self as channel, Job};
use anyhow::{ensure, Context, Result};
use serde_json::Value;
use weft_proto::{
    DaemonToHub, Proposal, RemoteAction, RemoteKind, RemoteRecord, RemoteRequest, RemoteState,
    ThreadRevision,
};

type Answer = oneshot::Sender<Result<Value, String>>;

pub struct Update {
    id: String,
    record: Option<RemoteRecord>,
    saved: oneshot::Sender<()>,
}

pub(super) fn active(state: &RemoteState) -> bool {
    matches!(
        state,
        RemoteState::Pending | RemoteState::Connecting | RemoteState::Running
    )
}

impl Session {
    pub(super) fn end_remote(&mut self) {
        self.remote_jobs.clear();
        if let Some(turn) = self.remote_turn.take() {
            if let Some(reader) = &self.shared.config.borrow().reader {
                let _ = reader
                    .network
                    .access
                    .remote
                    .outgoing
                    .send(DaemonToHub::EndRemoteTurn { turn });
            }
        }
    }

    pub(super) async fn remote_update(&mut self, update: Update) {
        let Update { id, record, saved } = update;
        if !self.remote_jobs.contains_key(&id) || !self.in_turn() || self.stop_at.is_some() {
            return;
        }
        let Some(record) = record else {
            self.remote_jobs.remove(&id);
            let _ = saved.send(());
            return;
        };
        let pending = record.state == RemoteState::Pending;
        if !active(&record.state) {
            self.remote_jobs.remove(&id);
        }
        let chosen = (!active(&record.state)).then(|| "closed".into());
        self.flush();
        self.upsert(
            format!("weft-remote-{id}"),
            ItemBody::Permission {
                title: record.ticket.machine.clone(),
                detail: String::new(),
                chosen,
                options: Vec::new(),
                proposal: Some(Box::new(Proposal::Remote {
                    record: Box::new(record),
                })),
            },
        );
        if self.persist().await {
            if pending {
                self.set_state(SessionState::NeedsInput);
            } else if self.blocking.is_empty() {
                self.set_state(SessionState::Running);
            }
            let _ = saved.send(());
        }
    }

    pub(super) fn propose_remote(&mut self, action: Action, reply: Answer) {
        let config = self.shared.config.borrow().clone();
        let Some(reader) = config.reader.as_ref() else {
            return;
        };
        let control = &reader.network.access.remote;
        if matches!(action, Action::Machines) {
            let _ = reply.send(Ok(serde_json::json!(control.machines())));
            return;
        }
        let Some(node) = self.shared.node.upgrade() else {
            return;
        };
        let make = || -> Result<_> {
            ensure!(self.hub_online(), "Hub unavailable");
            let spec = config
                .available_at(&self.id, self.issued, true)
                .map_err(anyhow::Error::msg)?;
            let mut payload = RemoteAction {
                nonce: weft_common::new_id(),
                title: String::new(),
                prompt: String::new(),
                argv: vec![],
            };
            let (kind, name, project, preset) = match action {
                Action::Projects { machine } => (RemoteKind::Projects, machine, None, None),
                Action::Exec {
                    machine,
                    project,
                    argv,
                } => {
                    payload.argv = argv;
                    (RemoteKind::Exec, machine, project, None)
                }
                Action::Create {
                    machine: Some(machine),
                    project: Some(project),
                    start,
                    preset,
                } => {
                    ensure!(
                        start.worktree.is_none(),
                        "Remote creation uses the registered directory."
                    );
                    payload.title = start.title;
                    payload.prompt = start.prompt;
                    (RemoteKind::Create, machine, Some(project), preset)
                }
                _ => anyhow::bail!("Choose a destination project."),
            };
            let (from, to) = control.target(&name)?;
            let request = RemoteRequest {
                from,
                to,
                turn: self.remote_turn.clone().unwrap_or_else(weft_common::new_id),
                source: ThreadRevision {
                    id: self.id.clone(),
                    run_id: spec.run_id.clone(),
                    archive_seen: spec.archive_revision,
                },
                request_id: weft_common::new_id(),
                digest: channel::digest(&payload),
                kind,
                project: project.map(channel::hash),
                preset: preset.map(channel::hash),
            };
            let job = control.prepare(request.clone(), &payload)?;
            Ok((job, request, payload))
        };
        let (job, request, payload) = match make() {
            Ok(value) => value,
            Err(error) => {
                let _ = reply.send(Err(error.to_string()));
                return;
            }
        };
        let (stop, stopped) = oneshot::channel();
        self.proposals += 1;
        self.remote_turn = Some(request.turn.clone());
        self.remote_jobs.insert(job.id.clone(), stop);
        let task = Task {
            node,
            issued: self.issued,
            request,
            payload,
            meeting: reader.network.meeting.clone(),
        };
        tokio::spawn(task.run(job, reply, stopped));
    }
}

struct Task {
    node: Arc<crate::node::Node>,
    issued: u64,
    request: RemoteRequest,
    payload: RemoteAction,
    meeting: weft_common::relay::Meeting,
}

impl Task {
    async fn save(&self, record: Option<RemoteRecord>) -> Result<()> {
        let (saved, result) = oneshot::channel();
        self.node.tell(
            &self.request.source.id,
            self.issued,
            Cmd::Remote(Box::new(Update {
                id: self.request.request_id.clone(),
                record,
                saved,
            })),
        );
        result.await.context("The turn ended.")
    }

    async fn exchange(
        &self,
        job: &mut Job,
        record: &mut Option<RemoteRecord>,
        posted: &mut bool,
    ) -> Result<Value> {
        let route = loop {
            let wait = if record.is_some() { 910 } else { 20 };
            tokio::time::timeout(Duration::from_secs(wait), job.changes.changed()).await??;
            let event = job
                .changes
                .borrow_and_update()
                .clone()
                .context("missing route")?;
            let route = event.map_err(anyhow::Error::msg)?;
            ensure!(route.ticket.request == self.request, "Mismatched request.");
            let state = if route.scope.is_some() {
                RemoteState::Connecting
            } else {
                RemoteState::Pending
            };
            *record = Some(RemoteRecord {
                ticket: route.ticket.clone(),
                action: self.payload.clone(),
                scope: route.scope,
                state,
                result: String::new(),
            });
            self.save(record.clone()).await?;
            if route.scope.is_some() {
                break route;
            }
        };
        let mut running = record.clone().unwrap();
        running.state = RemoteState::Running;
        tokio::select! {
            biased;
            _ = job.changes.changed() => {
                let reason = job.changes.borrow().clone().and_then(Result::err).unwrap_or("Disconnected.".into());
                anyhow::bail!("{reason}")
            }
            answer = route.run(&self.meeting, self.payload.clone(), posted, self.save(Some(running))) => answer,
        }
    }

    async fn run(self, mut job: Job, mut reply: Answer, stopped: oneshot::Receiver<()>) {
        let mut posted = false;
        let mut record = None;
        let answer = tokio::select! {
            biased;
            _ = stopped => return,
            _ = reply.closed() => Err(anyhow::anyhow!("Caller disconnected.")),
            _ = tokio::time::sleep(Duration::from_secs(1280)) => Err(anyhow::anyhow!("Request timed out.")),
            result = self.exchange(&mut job, &mut record, &mut posted) => result,
        };
        drop(job);
        let answer = answer.map_err(|e| e.to_string());
        if let Some(r) = &mut record {
            (r.state, r.result) = match &answer {
                Ok(value) => (
                    if value["success"] == false {
                        RemoteState::Failed
                    } else {
                        RemoteState::Completed
                    },
                    serde_json::to_string_pretty(value).unwrap(),
                ),
                Err(e) if e == "Declined." => (RemoteState::Declined, e.clone()),
                Err(e) if e == "Cancelled." || e == "Access revoked." => {
                    (RemoteState::Cancelled, e.clone())
                }
                Err(e) if posted => (RemoteState::Unconfirmed, e.clone()),
                Err(e) => (RemoteState::Failed, e.clone()),
            };
        }
        if self.save(record).await.is_ok() {
            let _ = reply.send(answer.map_err(|error| if posted {
                format!("{error} The request may have run. Check the target. Do not automatically repeat it.")
            } else { error }));
        }
    }
}

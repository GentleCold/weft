//! The session writer checks the live turn even for commands with no card.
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

enum Change {
    Check,
    Finish,
    Card(Box<RemoteRecord>),
}

pub struct Update {
    id: String,
    change: Change,
    ack: oneshot::Sender<()>,
}

impl Session {
    pub(super) fn end_remote(&mut self) {
        self.location_checks.clear();
        self.catalog_turn = None;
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
        let Update { id, change, ack } = update;
        if !self.remote_jobs.contains_key(&id) || !self.in_turn() || self.stop_at.is_some() {
            return;
        }
        let Change::Card(record) = change else {
            if matches!(change, Change::Finish) {
                self.remote_jobs.remove(&id);
            }
            let _ = ack.send(());
            return;
        };
        let finished = !matches!(record.state, RemoteState::Connecting | RemoteState::Running);
        if finished {
            self.remote_jobs.remove(&id);
        }
        self.flush();
        self.upsert(
            format!("weft-remote-{id}"),
            ItemBody::Permission {
                title: record.ticket.machine.clone(),
                detail: String::new(),
                chosen: finished.then(|| "closed".into()),
                options: Vec::new(),
                proposal: Some(Box::new(Proposal::Remote { record })),
            },
        );
        if self.persist().await {
            if self.blocking.is_empty() {
                self.set_state(SessionState::Running);
            }
            let _ = ack.send(());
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
            ensure!(
                self.remote_jobs.len() < 3,
                "Three remote jobs are already running in this thread. Wait for one to finish and retry."
            );
            ensure!(self.hub_online(), "Hub unavailable");
            let spec = config
                .available_at(&self.id, self.issued, true)
                .map_err(anyhow::Error::msg)?;
            let mut payload = RemoteAction {
                reference: false,
                use_defaults: None,
                provider: None,
                model: None,
                effort: None,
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
                    (RemoteKind::Exec, machine, Some(project), None)
                }
                Action::Create {
                    machine: Some(machine),
                    project: Some(project),
                    start,
                    options,
                } => {
                    ensure!(
                        start.worktree.is_none(),
                        "Remote creation uses the registered directory."
                    );
                    payload.title = start.title;
                    if !options.account && options.provider.is_none() {
                        payload.use_defaults = Some(true);
                    }
                    payload.provider = options.provider;
                    payload.model = options.model;
                    payload.effort = options.effort;
                    (RemoteKind::Create, machine, Some(project), options.harness)
                }
                _ => anyhow::bail!("Choose a destination project."),
            };
            let (from, target) = control.target(&name)?;
            // Older peers sign the original action shape and use native login.
            if !target
                .version
                .as_deref()
                .is_some_and(|v| weft_common::release::newer(v, "0.1.28"))
            {
                payload.use_defaults = None;
            }
            let request = RemoteRequest {
                from,
                to: target.id,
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
    async fn update(&self, change: Change) -> Result<()> {
        let (ack, result) = oneshot::channel();
        self.node.tell(
            &self.request.source.id,
            self.issued,
            Cmd::Remote(Update {
                id: self.request.request_id.clone(),
                change,
                ack,
            }),
        );
        result.await.context("The turn ended.")
    }

    async fn exchange(
        &self,
        job: &mut Job,
        record: &mut Option<Box<RemoteRecord>>,
        posted: &mut bool,
    ) -> Result<Value> {
        tokio::time::timeout(Duration::from_secs(20), job.changes.changed()).await??;
        let route = job
            .changes
            .borrow_and_update()
            .clone()
            .context("missing route")?
            .map_err(anyhow::Error::msg)?;
        ensure!(route.ticket.request == self.request, "Mismatched request.");
        if self.request.kind != RemoteKind::Exec {
            *record = Some(Box::new(RemoteRecord {
                ticket: route.ticket.clone(),
                action: self.payload.clone(),
                scope: route.scope,
                state: RemoteState::Connecting,
                result: String::new(),
            }));
        }
        self.update(record.clone().map_or(Change::Check, Change::Card))
            .await?;
        if let Some(card) = record {
            card.state = RemoteState::Running;
        }
        let running = self.update(record.clone().map_or(Change::Check, Change::Card));
        tokio::select! {
            biased;
            _ = job.changes.changed() => {
                let reason = job.changes.borrow().clone().and_then(Result::err).unwrap_or("Disconnected.".into());
                anyhow::bail!("{reason}")
            }
            answer = route.run(&self.meeting, self.payload.clone(), posted, running) => answer,
        }
    }

    async fn run(self, mut job: Job, mut reply: Answer, stopped: oneshot::Receiver<()>) {
        let mut posted = false;
        let mut record = None;
        let answer = tokio::select! {
            biased;
            _ = stopped => return,
            _ = reply.closed() => Err(anyhow::anyhow!("Caller disconnected.")),
            _ = tokio::time::sleep(Duration::from_secs(390)) => Err(anyhow::anyhow!("Request timed out.")),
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
                Err(e) if e == "Cancelled." || e == "Access revoked." => {
                    (RemoteState::Cancelled, e.clone())
                }
                Err(e) if posted => (RemoteState::Unconfirmed, e.clone()),
                Err(e) => (RemoteState::Failed, e.clone()),
            };
        }
        if self
            .update(record.map_or(Change::Finish, Change::Card))
            .await
            .is_ok()
        {
            let _ = reply.send(answer.map_err(|error| if posted {
                format!("{error} The request may have run. Check the target. Do not automatically repeat it.")
            } else { error }));
        }
    }
}

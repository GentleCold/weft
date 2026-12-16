//! Read jobs belong to their request lane. Attachment and archive writes
//! drain in socket order on a separate task, never on the command reader.
use std::collections::HashMap;
use std::sync::Arc;

use tokio::sync::{mpsc, watch};
use weft_proto::{ClientToDaemon as In, MachineQuery, Query, Reply, Transfer};

use super::{Subscription, Window};
use crate::access::Grants;
use crate::node::Node;

#[derive(Clone)]
struct Client {
    out: Window,
    node: Arc<Node>,
    token: String,
    grants: watch::Receiver<Grants>,
}

impl Client {
    fn allowed(&self) -> bool {
        self.grants.borrow().allows(&self.token, false)
    }

    async fn ask(&self, query: MachineQuery) -> Reply {
        let peer = match &query {
            MachineQuery::ProjectTransfer {
                action: Transfer::Cancel { .. } | Transfer::CheckProject { .. },
                ..
            } => None,
            MachineQuery::ProjectTransfer { peer, .. } => Some(peer.clone()),
            _ => None,
        };
        let (grants, token) = (self.grants.clone(), self.token.clone());
        let check = move || {
            let current = grants.borrow();
            anyhow::ensure!(current.allows(&token, false), "device unavailable");
            if let Some(id) = &peer {
                anyhow::ensure!(current.peers.contains(id), "offline or isolated machine");
            }
            Ok(())
        };
        if let Err(error) = check() {
            return Reply::Failed {
                text: error.to_string(),
            };
        }
        self.node.machine(query, check).await
    }

    async fn writes(self, mut inbox: mpsc::Receiver<In>) {
        let mut upload = self.node.uploader();
        while let Some(message) = inbox.recv().await {
            if !self.allowed() {
                break;
            }
            let (id, reply) = match message {
                In::Upload {
                    request_id,
                    session_id,
                    archive_seen,
                    part,
                } => {
                    let config = self.node.config();
                    let reply = match config.available_at(&session_id, archive_seen, false) {
                        Err(reason) => Reply::Failed {
                            text: reason.into(),
                        },
                        Ok(_) => {
                            let Ok((next, result)) = tokio::task::spawn_blocking(move || {
                                let result = upload.write(session_id, part);
                                (upload, result)
                            })
                            .await
                            else {
                                break;
                            };
                            upload = next;
                            result.unwrap_or_else(|error| Reply::Failed {
                                text: error.to_string(),
                            })
                        }
                    };
                    (request_id, reply)
                }
                In::Ask { request_id, query } => (request_id, self.ask(query).await),
                _ => unreachable!(),
            };
            self.out.reply(id, reply).await;
        }
    }
}

pub(super) struct Requests {
    client: Client,
    reads: HashMap<String, Subscription>,
    mutations: HashMap<String, tokio::task::JoinHandle<()>>,
    writes: mpsc::Sender<In>,
    _worker: Subscription,
}

impl Requests {
    pub fn new(
        node: Arc<Node>,
        out: Window,
        grants: watch::Receiver<Grants>,
        token: String,
    ) -> Self {
        let client = Client {
            node,
            out,
            grants,
            token,
        };
        let (writes, inbox) = mpsc::channel(8);
        let worker = tokio::spawn(client.clone().writes(inbox));
        Self {
            client,
            writes,
            reads: HashMap::new(),
            mutations: HashMap::new(),
            _worker: Subscription(worker),
        }
    }

    pub async fn handle(&mut self, message: In, bytes: usize) {
        let (id, bulk, read) = match &message {
            In::CancelRequest { request_id } => {
                self.reads.remove(request_id);
                return;
            }
            In::Upload { request_id, .. }
            | In::Ask {
                request_id,
                query:
                    MachineQuery::Archive {
                        action: Transfer::Write { .. },
                        ..
                    }
                    | MachineQuery::ProjectTransfer {
                        action: Transfer::Write { .. },
                        ..
                    },
            } => {
                let id = request_id.clone();
                if bytes > 128 << 10 || self.writes.try_send(message).is_err() {
                    self.client
                        .out
                        .reply(
                            id,
                            Reply::Failed {
                                text: "upload window exceeded".into(),
                            },
                        )
                        .await;
                }
                return;
            }
            In::Request {
                request_id, query, ..
            } => {
                let bulk = matches!(
                    query,
                    Query::SideHistory { .. }
                        | Query::ReadFile { .. }
                        | Query::Note { .. }
                        | Query::NoteDelta { .. }
                        | Query::ReadThread { .. }
                        | Query::GitBlob { .. }
                        | Query::Patch { .. }
                        | Query::GitDiff { .. }
                        | Query::GitShow { .. }
                        | Query::NetChanges
                );
                (
                    request_id.clone(),
                    bulk,
                    !matches!(
                        query,
                        Query::SetExtension { .. }
                            | Query::CompleteReview { .. }
                            | Query::Article {
                                publish: Some(_),
                                ..
                            }
                    ),
                )
            }
            In::Ask { request_id, query } => {
                let bulk = matches!(
                    query,
                    MachineQuery::Archive { .. } | MachineQuery::ProjectTransfer { .. }
                );
                let read = matches!(
                    query,
                    MachineQuery::Titles { .. }
                        | MachineQuery::Previews { .. }
                        | MachineQuery::Usage { .. }
                        | MachineQuery::Notes
                        | MachineQuery::ListDir { .. }
                        | MachineQuery::Search { .. }
                        | MachineQuery::CliSessions { .. }
                        | MachineQuery::Excerpt { .. }
                        | MachineQuery::Archive {
                            action: Transfer::Read { .. },
                            ..
                        }
                        | MachineQuery::ProjectTransfer {
                            action: Transfer::Read { .. },
                            ..
                        }
                );
                (request_id.clone(), bulk, read)
            }
            _ => unreachable!(),
        };
        self.reads.retain(|_, task| !task.0.is_finished());
        self.mutations.retain(|_, task| !task.is_finished());
        if self.reads.len() + self.mutations.len() >= 64
            || self.reads.contains_key(&id)
            || self.mutations.contains_key(&id)
        {
            self.client
                .out
                .reply(
                    id,
                    Reply::Failed {
                        text: "too many pending requests".into(),
                    },
                )
                .await;
            return;
        }
        let client = self.client.clone();
        let task = tokio::spawn(async move {
            let Some(_job) = client.out.query(bulk).await else {
                return;
            };
            if !client.allowed() {
                return;
            }
            // An isolated peer loses an in-flight download too, even when the
            // approving client can still operate both machines independently.
            let peer = match &message {
                In::Ask {
                    query:
                        MachineQuery::ProjectTransfer {
                            peer,
                            action: Transfer::Read { .. },
                            ..
                        },
                    ..
                } => Some(peer.clone()),
                _ => None,
            };
            let (request_id, reply) = match message {
                In::Request {
                    request_id,
                    session_id,
                    archive_seen,
                    query,
                } => {
                    let seen = (!read).then_some(archive_seen);
                    (
                        request_id,
                        client.node.query(&session_id, query, seen).await,
                    )
                }
                In::Ask { request_id, query } => (request_id, client.ask(query).await),
                _ => unreachable!(),
            };
            let Some(peer) = peer else {
                return client.out.reply(request_id, reply).await;
            };
            let mut grants = client.grants.clone();
            tokio::select! {
                biased;
                _ = grants.wait_for(|current| !current.peers.contains(&peer)) => {}
                _ = client.out.reply(request_id.clone(), reply) => return,
            }
            client
                .out
                .reply(
                    request_id,
                    Reply::Failed {
                        text: "offline or isolated machine".into(),
                    },
                )
                .await;
        });
        // Never abandon a mutation between its side effect and its commit.
        if read {
            self.reads.insert(id, Subscription(task));
        } else {
            self.mutations.insert(id, task);
        }
    }
}

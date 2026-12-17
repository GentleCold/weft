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
        let (writes, inbox) = mpsc::channel(weft_proto::UPLOAD_WINDOW);
        let worker = tokio::spawn(client.clone().writes(inbox));
        Self {
            client,
            writes,
            reads: HashMap::new(),
            mutations: HashMap::new(),
            _worker: Subscription(worker),
        }
    }

    pub async fn handle(&mut self, message: In) {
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
                if self.writes.try_send(message).is_err() {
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
                        | Query::History { .. }
                        | Query::TextPage { .. }
                        | Query::Related { .. }
                        | Query::ResolveUploads { .. }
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
            // On upgrade, two passive panels can spend seconds waiting
            // for old rows. Don't let them take both file/history slots.
            // Check authorization again after the wait, as for every read.
            if let In::Request {
                request_id,
                session_id,
                query: Query::Related { section, before },
                ..
            } = &message
            {
                if !client.allowed() {
                    return;
                }
                if client.node.config().readable_session(session_id).is_err()
                    || client
                        .node
                        .store()
                        .wait_for_panels(session_id, *section, *before)
                        .await
                        .is_err()
                {
                    return client
                        .out
                        .reply(
                            request_id.clone(),
                            Reply::Failed {
                                text: "Could not read earlier messages.".into(),
                            },
                        )
                        .await;
                }
            }
            let Some(job) = client.out.query(bulk).await else {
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
            let query = async {
                match message {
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
                }
            };
            let job = Arc::new(job);
            let (request_id, reply) = crate::store::QUERY_PERMIT.scope(job.clone(), query).await;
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

#[cfg(test)]
mod tests {
    use super::*;
    use crate::store::{Store, QUERY_PERMIT};
    use crate::uploads::Uploads;
    use tokio::sync::oneshot;

    #[tokio::test]
    async fn cancelled_readers_keep_both_slots_until_the_blocking_jobs_exit() {
        let dir = tempfile::tempdir_in(".").unwrap();
        let uploads = Uploads::new(dir.path().join("uploads"));
        let store = Store::open(&dir.path().join("reads.db"), uploads, "test").unwrap();
        let (out, _inbox) = mpsc::channel(1);
        let window = Window::new(out);
        let mut releases = Vec::new();
        for file in [false, true] {
            let permit = Arc::new(window.query(true).await.unwrap());
            let (started, ready) = oneshot::channel();
            let (release, wait) = oneshot::channel();
            releases.push(release);
            let store = store.clone();
            let task = tokio::spawn(QUERY_PERMIT.scope(permit, async move {
                if file {
                    // The same blocking path owns the slot during filesystem
                    // reads. Cancellation skips further hashing or encoding.
                    return crate::store::blocking_read(move |request| {
                        started.send(()).unwrap();
                        let _ = wait.blocking_recv();
                        assert!(request.check().is_err());
                        Ok(())
                    })
                    .await;
                }
                store
                    .read(move |db| {
                        db.query_row("SELECT count(*) FROM items", [], |_| Ok(()))?;
                        started.send(()).unwrap();
                        let _ = wait.blocking_recv();
                        Ok(())
                    })
                    .await
            }));
            ready.await.unwrap();
            task.abort();
            assert!(task.await.unwrap_err().is_cancelled());
        }
        let mut first = Box::pin(window.query(true));
        let mut second = Box::pin(window.query(true));
        assert!(futures_util::poll!(&mut first).is_pending());
        assert!(futures_util::poll!(&mut second).is_pending());
        // Small queries remain independent of the occupied bulk slots.
        let _small = window.query(false).await.unwrap();
        releases.pop().unwrap().send(()).unwrap();
        let _first = first.await.unwrap();
        assert!(futures_util::poll!(&mut second).is_pending());
        releases.pop().unwrap().send(()).unwrap();
        let _second = second.await.unwrap();
    }
}

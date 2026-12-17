//! The WebSocket clients connect to for session content. A client subscribes
//! to the sessions it shows and drives them from here.

mod commands;
mod requests;
mod subscription;
use subscription::{follow_edits, subscribe};
mod window;

use std::collections::HashMap;
use std::sync::Arc;

use axum::extract::ws::{Message, WebSocket, WebSocketUpgrade};
use axum::extract::State;
use axum::response::Response;
use axum::routing::any;
use axum::Router;
use futures_util::{SinkExt, StreamExt};
use tokio::sync::{mpsc, oneshot, Semaphore};
use tokio::task::JoinHandle;
use weft_common::relay;
use weft_common::serve::{frame, hello};
use weft_common::VERSION;
use weft_proto::{Background, ClientToDaemon, DaemonToClient, DaemonToExit, Lane};

use crate::node::Node;
use crate::session::{Cmd, DraftAuthor, Receipt};
use crate::terminal;
use crate::via::door::{self, Door};
use crate::via::exit;
use window::Window;

/// Messages waiting for a slow client. When it is full the session
/// subscription falls behind and catches up with one `Opened`, so a slow
/// client costs bounded memory.
const OUTBOX: usize = 16;

pub struct Server {
    pub node: Arc<Node>,
    pub access: crate::access::Access,
    /// Where this machine's agents send their model requests when those
    /// leave through another machine.
    pub door: Door,
}

pub fn router(server: Arc<Server>) -> Router {
    Router::new()
        .route("/ws", any(upgrade))
        .route("/thread", axum::routing::post(crate::reader::serve))
        .merge(door::routes())
        .with_state(server)
}

async fn upgrade(ws: WebSocketUpgrade, State(server): State<Arc<Server>>) -> Response {
    let ws = ws
        .max_frame_size(relay::FRAME_MAX)
        .max_message_size(relay::FRAME_MAX);
    ws.on_upgrade(move |socket| async move {
        if let Err(err) = serve(socket, server).await {
            tracing::debug!("client connection ended: {err:#}");
        }
    })
}

async fn serve(mut socket: WebSocket, server: Arc<Server>) -> anyhow::Result<()> {
    let Some(first) = hello(&mut socket).await else {
        return Ok(());
    };
    if first.len() > 64 << 10 {
        return Ok(());
    }
    if let Ok(packet) = serde_json::from_str::<crate::remote::Packet>(&first) {
        return crate::remote::serve(socket, &server.node, packet).await;
    }
    if let Ok(packet) = serde_json::from_str::<crate::reader::peer::Packet>(&first) {
        return crate::reader::peer::serve(socket, &server.node, packet).await;
    }
    let permissions = server.access.watch();
    if let Ok(DaemonToExit::Hello { protocol, token }) = serde_json::from_str(&first) {
        let refused = weft_common::wrong_protocol(protocol)
            .or_else(|| (!permissions.borrow().allows(&token, true)).then(|| "wrong token".into()));
        return exit::serve(socket, server, refused, token, permissions).await;
    }
    let (reason, token) = match serde_json::from_str::<ClientToDaemon>(&first) {
        Ok(ClientToDaemon::Hello { protocol, token }) => {
            let reason = weft_common::wrong_protocol(protocol).or_else(|| {
                (!permissions.borrow().allows(&token, false)).then(|| "wrong token".into())
            });
            (reason, token)
        }
        _ => (Some("expected hello".to_string()), String::new()),
    };
    let (mut sink, mut stream) = socket.split();
    if let Some(reason) = reason {
        sink.send(frame(&DaemonToClient::Rejected { reason })?)
            .await?;
        return Ok(());
    }
    sink.send(frame(&DaemonToClient::Welcome {
        version: VERSION.to_string(),
    })?)
    .await?;

    let (sender, mut outbox) = mpsc::channel(OUTBOX);
    let out = Window::new(sender);
    let mut requests = requests::Requests::new(
        server.node.clone(),
        out.clone(),
        permissions.clone(),
        token.clone(),
    );
    let (ping, mut pings) = mpsc::channel(1);
    let writer = async move {
        let pong = frame(&DaemonToClient::Pong).unwrap();
        loop {
            let message = tokio::select! {
                biased;
                Some(()) = pings.recv() => pong.clone(),
                value = outbox.recv() => match value { Some(value) => value, None => break },
            };
            if sink.send(message).await.is_err() {
                break;
            }
        }
    };
    // Drop the reader, writer, and every subscription as one unit. In
    // particular, a saturated reply queue must never postpone revocation.
    let mut grants = permissions.clone();
    let reader = async {
        // One forwarding task per session this client has open, and one per
        // terminal it follows.
        let mut open: HashMap<String, (Subscription, DraftAuthor)> = HashMap::new();
        let mut followed: HashMap<String, Screen> = HashMap::new();
        let mut command_bytes = [const { Vec::new() }; 3];
        let mut notes = server.node.note_changes();
        let mut shells = server.node.terminals.changed.subscribe();
        shells.mark_changed();
        loop {
            let incoming = tokio::select! {
                biased;
                received = stream.next() => match received { Some(Ok(frame)) => frame, _ => break },
                _ = notes.changed() => {
                    if !permissions.borrow().allows(&token, false) ||
                        out.send(&DaemonToClient::NotesChanged).await.is_err() {
                        break;
                    }
                    continue;
                }
                _ = shells.changed() => {
                    let terminals = server.node.terminals.list();
                    if out.send(&DaemonToClient::Terminals { terminals }).await.is_err() {
                        break;
                    }
                    continue;
                }
            };
            if !permissions.borrow().allows(&token, false) {
                break;
            }
            let message = match incoming {
                Message::Text(text) => commands::decode(text.as_bytes(), false),
                Message::Binary(block) => commands::decode(&block, true),
                Message::Close(_) => break,
                _ => continue,
            };
            let node = &server.node;
            let mut paste = None;
            let command_frame = match message {
                Ok(ClientToDaemon::CommandPart {
                    request_id,
                    lane,
                    offset,
                    data,
                    last,
                    compressed,
                }) => {
                    if request_id.is_empty() || request_id.len() > 128 {
                        break;
                    }
                    let buffer = &mut command_bytes[lane as usize];
                    match commands::append(buffer, lane, offset as usize, &data, last, compressed)
                        .await
                    {
                        Ok(Some(input @ ClientToDaemon::TermInput { .. })) => {
                            paste = Some(request_id);
                            Ok(input)
                        }
                        Ok(command) => {
                            out.reply(request_id, weft_proto::Reply::Transferred).await;
                            match command {
                                Some(message) => Ok(message),
                                None => continue,
                            }
                        }
                        Err(()) => {
                            *buffer = Vec::new();
                            out.reply(
                                request_id,
                                weft_proto::Reply::Failed {
                                    text: "Invalid command. Reopen the session and retry.".into(),
                                },
                            )
                            .await;
                            continue;
                        }
                    }
                }
                message => message,
            };
            if let Ok(
                ClientToDaemon::Request { request_id, .. }
                | ClientToDaemon::Ask { request_id, .. }
                | ClientToDaemon::Upload { request_id, .. }
                | ClientToDaemon::CancelRequest { request_id }
                | ClientToDaemon::Schedule { request_id, .. }
                | ClientToDaemon::ChangeFiles { request_id, .. }
                | ClientToDaemon::EditNote { request_id, .. }
                | ClientToDaemon::Respond { request_id, .. }
                | ClientToDaemon::Side { request_id, .. }
                | ClientToDaemon::RecallQueued { request_id, .. },
            ) = &command_frame
            {
                if request_id.is_empty() || request_id.len() > 128 {
                    break;
                }
            }
            let reply = match command_frame {
                Ok(ClientToDaemon::Hello { .. }) => None,
                Ok(ClientToDaemon::Ping) => {
                    let _ = ping.try_send(());
                    None
                }
                Ok(ClientToDaemon::ChunkAck) => {
                    out.received();
                    None
                }
                Ok(ClientToDaemon::UpdateAck) => {
                    out.updated();
                    None
                }
                Ok(ClientToDaemon::Open {
                    session_id,
                    after,
                    pending,
                    background,
                    retained,
                    stream,
                }) => {
                    let author = DraftAuthor::default();
                    let task = tokio::spawn(forward(
                        node.clone(),
                        session_id.clone(),
                        (stream, after),
                        (pending.unwrap_or_default(), author.clone()),
                        background,
                        retained.unwrap_or_default(),
                        out.clone(),
                    ));
                    open.insert(session_id, (Subscription(task), author));
                    None
                }
                Ok(ClientToDaemon::Close { session_id }) => {
                    open.remove(&session_id);
                    None
                }
                Ok(ClientToDaemon::Prompt {
                    session_id,
                    run_id,
                    archive_seen,
                    notify,
                    text,
                    attachments,
                    effort,
                    key,
                    during,
                    draft,
                }) => {
                    let (reply, result) = oneshot::channel();
                    node.wake_at(
                        &session_id,
                        archive_seen,
                        Cmd::Prompt {
                            run_id,
                            message: crate::session::Prompt {
                                text,
                                attachments,
                                effort,
                                key: key.clone(),
                                during,
                                draft,
                                notify,
                            },
                            reply,
                        },
                    );
                    completion(
                        out.clone(),
                        session_id,
                        key.map(Submission::Prompt),
                        result,
                        |receipt| receipt,
                    );
                    None
                }
                Ok(ClientToDaemon::Interrupt {
                    session_id,
                    turn,
                    next,
                    archive_seen,
                }) => {
                    let (reply, result) = oneshot::channel();
                    node.interrupt(
                        &session_id,
                        crate::session::Stop {
                            archive_seen,
                            turn,
                            next,
                            reply,
                        },
                    );
                    completion(out.clone(), session_id, None, result, |()| Receipt::Stored);
                    None
                }
                Ok(ClientToDaemon::Rewind {
                    session_id,
                    item_id,
                    archive_seen,
                }) => {
                    let (reply, result) = oneshot::channel();
                    node.wake_at(&session_id, archive_seen, Cmd::Rewind { item_id, reply });
                    completion(out.clone(), session_id, None, result, |()| Receipt::Stored);
                    None
                }
                Ok(
                    message @ (ClientToDaemon::Request { .. }
                    | ClientToDaemon::Ask { .. }
                    | ClientToDaemon::Upload { .. }
                    | ClientToDaemon::CancelRequest { .. }),
                ) => {
                    requests.handle(message).await;
                    None
                }
                Ok(ClientToDaemon::TermOpen {
                    stream,
                    login,
                    cwd,
                    term_id,
                    start,
                    cols,
                    rows,
                    after,
                }) => {
                    let start = start.then(|| terminal::Start {
                        cols,
                        rows,
                        login,
                        config: node.config(),
                    });
                    let (node, id, out) = (node.clone(), term_id.clone(), out.clone());
                    let credits = Arc::new(Semaphore::new(SCREEN_BLOCKS));
                    let task = tokio::spawn(follow(
                        node,
                        cwd,
                        id,
                        start,
                        after,
                        stream,
                        (out, credits.clone()),
                    ));
                    followed.insert(
                        term_id,
                        Screen {
                            stream,
                            credits,
                            _task: Subscription(task),
                        },
                    );
                    None
                }
                Ok(ClientToDaemon::TermAck { term_id, stream }) => {
                    if let Some(screen) = followed.get(&term_id) {
                        if screen.stream == stream
                            && screen.credits.available_permits() < SCREEN_BLOCKS
                        {
                            screen.credits.add_permits(1);
                        }
                    }
                    None
                }
                Ok(ClientToDaemon::TermClose { term_id }) => {
                    followed.remove(&term_id);
                    None
                }
                Ok(ClientToDaemon::TermInput {
                    term_id,
                    stream,
                    data,
                }) => {
                    let active = followed
                        .get(&term_id)
                        .is_some_and(|screen| screen.stream == stream);
                    let sent = active && node.terminals.input(&term_id, data);
                    if let Some(request) = paste {
                        let receipt = if sent {
                            weft_proto::Reply::Transferred
                        } else {
                            weft_proto::Reply::Failed {
                                text: "Terminal input interrupted.".into(),
                            }
                        };
                        out.reply(request, receipt).await;
                    }
                    if active && !sent {
                        followed.remove(&term_id);
                        Some(DaemonToClient::TermInputRejected { term_id, stream })
                    } else {
                        None
                    }
                }
                Ok(ClientToDaemon::TermResize {
                    term_id,
                    cols,
                    rows,
                }) => {
                    node.terminals.resize(&term_id, cols, rows);
                    None
                }
                Ok(ClientToDaemon::TermKill { term_id }) => {
                    node.terminals.kill(&term_id);
                    None
                }
                // The queue outlives the session's task, so the task is started
                // when it is not running.
                Ok(ClientToDaemon::Respond {
                    request_id,
                    session_id,
                    item_id,
                    response,
                    during,
                    effort,
                    archive_seen,
                }) => {
                    submission(
                        node,
                        &out,
                        request_id,
                        session_id,
                        archive_seen,
                        |receipt| Cmd::Respond {
                            item_id,
                            response,
                            during,
                            effort,
                            receipt,
                        },
                    );
                    None
                }
                Ok(ClientToDaemon::Schedule {
                    request_id,
                    session_id,
                    run_id,
                    change,
                    archive_seen,
                }) => {
                    submission(
                        node,
                        &out,
                        request_id,
                        session_id,
                        archive_seen,
                        |receipt| Cmd::Schedule {
                            run_id,
                            change,
                            receipt,
                        },
                    );
                    None
                }
                Ok(ClientToDaemon::ChangeFiles {
                    request_id,
                    session_id,
                    selection,
                    restore,
                    archive_seen,
                }) => {
                    submission(
                        node,
                        &out,
                        request_id,
                        session_id,
                        archive_seen,
                        |receipt| Cmd::ChangeFiles {
                            selection,
                            restore,
                            receipt,
                        },
                    );
                    None
                }
                Ok(ClientToDaemon::EditNote {
                    request_id,
                    session_id,
                    change,
                    archive_seen,
                }) => {
                    submission(
                        node,
                        &out,
                        request_id,
                        session_id,
                        archive_seen,
                        |receipt| Cmd::EditNote { change, receipt },
                    );
                    None
                }
                Ok(ClientToDaemon::Side {
                    base,
                    request_id,
                    session_id,
                    text,
                    archive_seen,
                }) => {
                    submission(
                        node,
                        &out,
                        request_id,
                        session_id,
                        archive_seen,
                        |receipt| Cmd::Side {
                            base,
                            text,
                            receipt,
                        },
                    );
                    None
                }
                Ok(ClientToDaemon::RecallQueued {
                    request_id,
                    session_id,
                    id,
                    base,
                    archive_seen,
                }) => {
                    let (reply, result) = oneshot::channel();
                    node.wake_at(
                        &session_id,
                        archive_seen,
                        Cmd::RecallQueued { id, base, reply },
                    );
                    let out = out.clone();
                    tokio::spawn(async move {
                        out.reply(
                            request_id,
                            weft_proto::Reply::QueueRecalled {
                                saved: result.await.unwrap_or(false),
                            },
                        )
                        .await;
                    });
                    None
                }
                Ok(ClientToDaemon::Draft {
                    session_id,
                    text,
                    attachments,
                    origin,
                    base,
                    archive_seen,
                }) => {
                    let (reply, result) = oneshot::channel();
                    node.wake_at(
                        &session_id,
                        archive_seen,
                        Cmd::Draft {
                            author: open.get(&session_id).map(|(_, author)| author.clone()),
                            text,
                            attachments,
                            origin: origin.clone(),
                            base,
                            reply,
                        },
                    );
                    completion(
                        out.clone(),
                        session_id,
                        Some(Submission::Draft(origin)),
                        result,
                        |()| Receipt::Stored,
                    );
                    None
                }
                Ok(ClientToDaemon::Unqueue {
                    session_id,
                    id,
                    archive_seen,
                }) => {
                    node.wake_at(&session_id, archive_seen, Cmd::Unqueue { id });
                    None
                }
                Ok(ClientToDaemon::SendNext {
                    session_id,
                    id,
                    now,
                    turn,
                    archive_seen,
                }) => {
                    node.wake_at(&session_id, archive_seen, Cmd::SendNext { id, now, turn });
                    None
                }
                Ok(ClientToDaemon::StopTask {
                    session_id,
                    archive_seen,
                    item_id,
                    task,
                }) => {
                    node.tell(&session_id, archive_seen, Cmd::StopTask { item_id, task });
                    None
                }
                Ok(ClientToDaemon::StopSide {
                    session_id,
                    archive_seen,
                    revision,
                }) => {
                    node.tell(&session_id, archive_seen, Cmd::StopSide { revision });
                    None
                }
                Ok(ClientToDaemon::DismissSide {
                    session_id,
                    archive_seen,
                    revision,
                }) => {
                    node.tell(&session_id, archive_seen, Cmd::DismissSide { revision });
                    None
                }
                Ok(ClientToDaemon::CommandPart { .. }) => unreachable!(),
                Err(err) => Some(DaemonToClient::Error {
                    stream: None,
                    session_id: None,
                    text: format!("bad message: {err}"),
                    key: None,
                }),
            };
            if let Some(reply) = reply {
                if out.send(&reply).await.is_err() {
                    break;
                }
            }
        }
    };
    tokio::select! {
        biased;
        _ = grants.wait_for(|g| !g.allows(&token, false)) => {}
        _ = writer => {}
        _ = reader => {}
        _ = wake_index(&server.node, &out) => {}
    }
    Ok(())
}

/// Coalesce slow connections at the latest snapshot. Paging runs beside
/// the socket reader so neither commands nor heartbeats wait for the list.
async fn wake_index(node: &Node, out: &Window) -> Result<(), ()> {
    let mut changes = node.clock.index.subscribe();
    let mut previous = Arc::new(crate::agenda::Index::new());
    let mut reset = true;
    loop {
        let current = changes.borrow_and_update().clone();
        let updated = current
            .iter()
            .filter(|(id, next)| previous.get(*id) != Some(*next))
            .map(|(id, next)| (id.clone(), Some(next.clone())));
        let removed = previous
            .keys()
            .filter(|id| !current.contains_key(*id))
            .map(|id| (id.clone(), None));
        let mut delta = updated.chain(removed).collect::<Vec<_>>().into_iter();
        while reset || delta.len() > 0 {
            let entries = delta.by_ref().take(128).collect();
            out.send(&DaemonToClient::WakeIndex { reset, entries })
                .await?;
            reset = false;
        }
        previous = current;
        changes.changed().await.map_err(|_| ())?;
    }
}

struct Subscription(JoinHandle<()>);

impl Drop for Subscription {
    fn drop(&mut self) {
        self.0.abort();
    }
}

/// A late error belongs only to the subscription that caused it.
async fn forward(
    node: Arc<Node>,
    session_id: String,
    (stream, after): (u32, u64),
    (pending, author): (Vec<String>, DraftAuthor),
    background: Option<Background>,
    retained: weft_proto::Retained,
    out: Window,
) {
    let result = tokio::select! {
        result = follow_edits(&node, &session_id, pending, stream, &out, background != Some(Background::Receipts), author) => result,
        result = subscribe(&node, &session_id, after, stream, &out, retained), if background.is_none() => result,
    };
    let Err(text) = result else {
        return;
    };
    let _ = out
        .send(&DaemonToClient::Error {
            stream: Some(stream),
            session_id: Some(session_id),
            text,
            key: None,
        })
        .await;
}

/// The emulator returns a credit only once it has consumed a block.
const SCREEN_BLOCKS: usize = 8;
struct Screen {
    stream: u32,
    credits: Arc<Semaphore>,
    _task: Subscription,
}

async fn follow(
    node: Arc<Node>,
    cwd: String,
    term_id: String,
    start: Option<terminal::Start>,
    after: u64,
    stream: u32,
    (out, credits): (Window, Arc<Semaphore>),
) {
    let terminal = match node
        .terminals
        .open(&term_id, &crate::workspace::expand_home(&cwd), start)
        .await
    {
        Ok(terminal) => terminal,
        Err(error) => {
            let gone = terminal::over(&term_id, None, error);
            let _ = out.transfer(Lane::Stream(stream), gone).await;
            return;
        }
    };
    let mut follower = terminal.follow(term_id, after);
    drop(terminal);
    while let Ok(permit) = credits.acquire().await {
        let message = follower.next().await;
        let ended = matches!(message, DaemonToClient::TermExit { .. });
        if out.transfer(Lane::Stream(stream), message).await.is_err() || ended {
            return;
        }
        permit.forget();
    }
}

// Only the author waits for acceptance. Stop must not wait behind disk or CLI input.
fn submission(
    node: &Node,
    out: &Window,
    request_id: String,
    session_id: String,
    archive_seen: u64,
    make: impl FnOnce(oneshot::Sender<Result<weft_proto::Reply, String>>) -> Cmd,
) {
    let (receipt, result) = oneshot::channel();
    node.wake_at(&session_id, archive_seen, make(receipt));
    let out = out.clone();
    tokio::spawn(async move {
        let reply = match result.await {
            Ok(Ok(reply)) => reply,
            Ok(Err(text)) => weft_proto::Reply::Failed { text },
            Err(_) => weft_proto::Reply::Failed {
                text: "The session closed before delivery was confirmed.".into(),
            },
        };
        out.reply(request_id, reply).await;
    });
}

enum Submission {
    Prompt(String),
    Draft(String),
}

/// Enqueue commands in wire order. Only a receipt waits for disk, never
/// the socket that must keep draining acknowledgements and heartbeats.
fn completion<T: Send + 'static>(
    out: Window,
    session_id: String,
    submission: Option<Submission>,
    result: oneshot::Receiver<Result<T, String>>,
    receipt: fn(T) -> Receipt,
) {
    tokio::spawn(async move {
        let outcome = result.await.unwrap_or_else(|_| {
            Err("Session unavailable. Reopen it and check the latest messages.".into())
        });
        let key = match submission {
            Some(Submission::Prompt(key)) => Some(key),
            Some(Submission::Draft(origin)) => {
                if let Err(text) = outcome {
                    let _ = out
                        .send(&DaemonToClient::DraftRejected {
                            session_id,
                            origin,
                            text,
                        })
                        .await;
                }
                return;
            }
            None => None,
        };
        let message = match outcome {
            Ok(value) => {
                let Some(key) = key else { return };
                let (keys, withdrawn) = match receipt(value) {
                    Receipt::Stored => (vec![key], Vec::new()),
                    Receipt::Withdrawn => (Vec::new(), vec![key]),
                };
                DaemonToClient::Delivered {
                    session_id,
                    stream: None,
                    keys,
                    withdrawn,
                }
            }
            Err(text) => DaemonToClient::Error {
                stream: None,
                session_id: Some(session_id),
                text,
                key,
            },
        };
        let _ = out.send(&message).await;
    });
}

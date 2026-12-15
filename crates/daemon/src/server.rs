//! The WebSocket clients connect to for session content. A client subscribes
//! to the sessions it shows and drives them from here.

use std::collections::HashMap;
use std::sync::Arc;

use axum::extract::ws::{Message, WebSocket, WebSocketUpgrade};
use axum::extract::State;
use axum::response::Response;
use axum::routing::any;
use axum::Router;
use futures_util::{SinkExt, StreamExt};
use tokio::sync::mpsc;
use tokio::task::JoinHandle;
use weft_common::relay;
use weft_common::serve::{frame, hello};
use weft_common::VERSION;
use weft_proto::{ClientToDaemon, DaemonToClient, DaemonToExit, ItemBody};

use crate::node::Node;
use crate::session::Cmd;
use crate::terminal;
use crate::via::door::{self, Door};
use crate::via::exit;

/// Messages waiting for a slow client. When it is full the session
/// subscription falls behind and catches up with one `Opened`, so a slow
/// client costs bounded memory.
const OUTBOX: usize = 256;
const TOO_LARGE: &str = "This session item exceeds the transfer limit.";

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
        .merge(door::routes())
        .with_state(server)
}

async fn upgrade(ws: WebSocketUpgrade, State(server): State<Arc<Server>>) -> Response {
    // A file comes as one frame: as long as a tunnel carries.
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
    let mut permissions = server.access.watch();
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

    let (out, mut outbox) = mpsc::channel::<Arc<DaemonToClient>>(OUTBOX);
    let writer = tokio::spawn(async move {
        while let Some(message) = outbox.recv().await {
            // Dropping a versioned update also invalidates the subscription.
            let opening = matches!(
                &*message,
                DaemonToClient::Opened { .. }
                    | DaemonToClient::History { .. }
                    | DaemonToClient::Upsert { .. }
                    | DaemonToClient::Append { .. }
            );
            let session = match &*message {
                DaemonToClient::Opened { session_id, .. }
                | DaemonToClient::History { session_id, .. }
                | DaemonToClient::Append { session_id, .. }
                | DaemonToClient::Upsert { session_id, .. }
                | DaemonToClient::Queue { session_id, .. }
                | DaemonToClient::Draft { session_id, .. }
                | DaemonToClient::Side { session_id, .. } => Some(session_id.as_str()),
                _ => None,
            };
            let Ok(message) = frame(&*message) else {
                continue;
            };
            // A single oversized item or draft cannot fit in a tunnel.
            // Report it without breaking every session on this connection.
            if matches!(&message, Message::Text(text) if text.len() > relay::FRAME_MAX) {
                if let Some(id) = session {
                    let error = DaemonToClient::Error {
                        opening,
                        session_id: Some(id.to_owned()),
                        text: TOO_LARGE.to_string(),
                        key: None,
                    };
                    if let Ok(error) = frame(&error) {
                        if sink.send(error).await.is_err() {
                            break;
                        }
                    }
                }
                continue;
            }
            if sink.send(message).await.is_err() {
                break;
            }
        }
    });
    // One forwarding task per session this client has open, and one per
    // terminal it follows.
    let mut open: HashMap<String, JoinHandle<()>> = HashMap::new();
    let mut followed: HashMap<String, JoinHandle<()>> = HashMap::new();
    let mut shells = server.node.terminals.changed.subscribe();
    shells.mark_changed();
    loop {
        let incoming = tokio::select! {
            biased;
            changed = permissions.changed() => {
                if changed.is_err() || !permissions.borrow().allows(&token,false) { break; }
                continue;
            }
            received = stream.next() => match received { Some(Ok(frame)) => frame, _ => break },
            _ = shells.changed() => {
                let terminals = server.node.terminals.list();
                if out.send(Arc::new(DaemonToClient::Terminals { terminals })).await.is_err() {
                    break;
                }
                continue;
            }
        };
        if !permissions.borrow().allows(&token, false) {
            break;
        }
        let text = match incoming {
            Message::Text(text) => text,
            Message::Close(_) => break,
            _ => continue,
        };
        let node = &server.node;
        let reply = match serde_json::from_str::<ClientToDaemon>(&text) {
            Ok(ClientToDaemon::Hello { .. }) => None,
            Ok(ClientToDaemon::Ping) => Some(DaemonToClient::Pong),
            Ok(ClientToDaemon::Open {
                session_id,
                after,
                progressive,
            }) => {
                let task = tokio::spawn(forward(
                    node.clone(),
                    session_id.clone(),
                    after,
                    progressive,
                    out.clone(),
                ));
                if let Some(old) = open.insert(session_id, task) {
                    old.abort();
                }
                None
            }
            Ok(ClientToDaemon::Close { session_id }) => {
                if let Some(task) = open.remove(&session_id) {
                    task.abort();
                }
                None
            }
            Ok(ClientToDaemon::Prompt {
                session_id,
                text,
                attachments,
                key,
                interrupt_turn,
            }) => {
                let started = node
                    .prompt(
                        &session_id,
                        &text,
                        &attachments,
                        key.clone(),
                        interrupt_turn,
                    )
                    .await;
                failure(session_id, started, key)
            }
            Ok(ClientToDaemon::Rewind {
                session_id,
                item_id,
            }) => {
                let went_back = node.rewind(&session_id, &item_id).await;
                failure(session_id, went_back, None)
            }
            Ok(ClientToDaemon::Request {
                request_id,
                session_id,
                query,
            }) => {
                // A query may take a while; the connection keeps serving.
                let (node, out) = (node.clone(), out.clone());
                let (permissions, token) = (permissions.clone(), token.clone());
                tokio::spawn(async move {
                    if out.is_closed() || !permissions.borrow().allows(&token, false) {
                        return;
                    }
                    let reply = node.query(&session_id, query).await;
                    let _ = out
                        .send(Arc::new(DaemonToClient::Response { request_id, reply }))
                        .await;
                });
                None
            }
            Ok(ClientToDaemon::Ask { request_id, query }) => {
                let (node, out) = (node.clone(), out.clone());
                let (permissions, token) = (permissions.clone(), token.clone());
                tokio::spawn(async move {
                    let blocked = {
                        let current = permissions.borrow();
                        if out.is_closed() || !current.allows(&token, false) {
                            return;
                        }
                        current.isolated
                            && matches!(
                                query,
                                weft_proto::MachineQuery::ProjectTransfer { .. }
                                    | weft_proto::MachineQuery::ProjectHistory { .. }
                            )
                    };
                    let reply = if blocked {
                        weft_proto::Reply::Failed {
                            text: "isolated machine".into(),
                        }
                    } else {
                        node.machine(query).await
                    };
                    let _ = out
                        .send(Arc::new(DaemonToClient::Response { request_id, reply }))
                        .await;
                });
                None
            }
            Ok(ClientToDaemon::TermOpen {
                login,
                cwd,
                term_id,
                start,
                cols,
                rows,
                after,
            }) => {
                let start = start.then_some((cols, rows, login));
                let (node, id, out) = (node.clone(), term_id.clone(), out.clone());
                let task = tokio::spawn(follow(node, cwd, id, start, after, out));
                if let Some(old) = followed.insert(term_id, task) {
                    old.abort();
                }
                None
            }
            Ok(ClientToDaemon::TermClose { term_id }) => {
                if let Some(task) = followed.remove(&term_id) {
                    task.abort();
                }
                None
            }
            Ok(ClientToDaemon::TermInput { term_id, data }) => {
                node.terminals.input(&term_id, data);
                None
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
            Ok(ClientToDaemon::EditQueued {
                request_id,
                session_id,
                previous,
                recall,
                text,
                attachments,
            }) => {
                let reply = node
                    .edit_queued(&session_id, previous, text, attachments, recall)
                    .await;
                Some(DaemonToClient::Response { request_id, reply })
            }
            Ok(ClientToDaemon::Draft {
                session_id,
                text,
                attachments,
                origin,
                base,
            }) => {
                let result = node
                    .save_draft(&session_id, text, attachments, origin, base)
                    .await;
                failure(session_id, result, None)
            }
            Ok(ClientToDaemon::Unqueue { session_id, id }) => {
                node.wake(&session_id, Cmd::Unqueue { id });
                None
            }
            Ok(ClientToDaemon::SendNext {
                session_id,
                id,
                now,
                turn,
            }) => {
                node.wake(&session_id, Cmd::SendNext { id, now, turn });
                None
            }
            // The rest only matters to a session whose task is running.
            Ok(other) => {
                if let Some((session_id, cmd)) = command(other) {
                    node.tell(&session_id, cmd);
                }
                None
            }
            Err(err) => Some(DaemonToClient::Error {
                opening: false,
                session_id: None,
                text: format!("bad message: {err}"),
                key: None,
            }),
        };
        if let Some(reply) = reply {
            if out.send(Arc::new(reply)).await.is_err() {
                break;
            }
        }
    }
    for task in open.into_values().chain(followed.into_values()) {
        task.abort();
    }
    writer.abort();
    Ok(())
}

// Count escaped JSON bytes without keeping an extra copy of a long turn.
#[derive(Default)]
struct Bytes(usize);

impl std::io::Write for Bytes {
    fn write(&mut self, part: &[u8]) -> std::io::Result<usize> {
        self.0 += part.len();
        Ok(part.len())
    }

    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

fn too_large(session_id: String) -> DaemonToClient {
    DaemonToClient::Error {
        opening: true,
        session_id: Some(session_id),
        text: TOO_LARGE.to_string(),
        key: None,
    }
}

fn json_bytes(value: &impl serde::Serialize) -> usize {
    let mut size = Bytes::default();
    if serde_json::to_writer(&mut size, value).is_ok() {
        size.0
    } else {
        usize::MAX
    }
}

/// Sends a session's missing items, then its live updates, until the client
/// goes away. When the client falls behind the live stream, it is brought
/// level with a new `Opened` from the last version it was sent.
async fn forward(
    node: Arc<Node>,
    session_id: String,
    mut after: u64,
    progressive: bool,
    out: mpsc::Sender<Arc<DaemonToClient>>,
) {
    loop {
        let opened = match node.open(&session_id, after).await {
            Ok(opened) => opened,
            Err(text) => {
                let error = DaemonToClient::Error {
                    opening: true,
                    session_id: Some(session_id),
                    text,
                    key: None,
                };
                let _ = out.send(Arc::new(error)).await;
                return;
            }
        };
        let cold = progressive && after == 0 && opened.items.len() > 96;
        after = opened
            .items
            .iter()
            .map(|item| item.seq)
            .fold(after, u64::max);
        let mut items = opened.items;
        let mut message = DaemonToClient::Opened {
            session_id: session_id.clone(),
            items: if progressive {
                Vec::new()
            } else {
                std::mem::take(&mut items)
            },
            state: opened.state,
            usage: opened.usage,
            default_model: opened.default_model,
            queue: opened.queue,
            draft: opened.draft,
            draft_files: opened.draft_files,
            draft_origin: opened.draft_origin,
            side: opened.side,
            len: opened.len,
        };
        // Refuse an impossible open before sending history or starting
        // live forwarding. An incomplete open has no safe next cursor.
        let envelope = json_bytes(&message);
        if envelope > relay::FRAME_MAX {
            let _ = out.send(Arc::new(too_large(session_id))).await;
            return;
        }
        if cold {
            let mut preview: Vec<_> = items
                .iter()
                .rev()
                .filter(|item| item.parent.is_none())
                .filter(|item| match &item.body {
                    ItemBody::User { text, .. } | ItemBody::Agent { text, .. } => {
                        text.len() <= 32768
                    }
                    _ => false,
                })
                .take(6)
                .cloned()
                .collect();
            preview.reverse();
            let first = DaemonToClient::Preview {
                session_id: session_id.clone(),
                items: preview,
            };
            if out.send(Arc::new(first)).await.is_err() {
                return;
            }
        }
        if progressive {
            // Incremental opens contain sparse ordinals. Buffer them on the
            // client until Opened so a dropped transfer never advances seq.
            const PAGE: usize = 1 << 20;
            let header = json_bytes(&DaemonToClient::History {
                session_id: session_id.clone(),
                items: Vec::new(),
            });
            let mut page = Vec::new();
            let mut tail_bytes = 0;
            for item in items {
                let size = json_bytes(&item);
                if size > relay::FRAME_MAX.saturating_sub(header) {
                    let _ = out.send(Arc::new(too_large(session_id))).await;
                    return;
                }
                if !page.is_empty() && (page.len() >= 64 || tail_bytes + size + 1 > PAGE) {
                    let chunk = DaemonToClient::History {
                        session_id: session_id.clone(),
                        items: std::mem::take(&mut page),
                    };
                    if out.send(Arc::new(chunk)).await.is_err() {
                        return;
                    }
                    tail_bytes = 0;
                }
                tail_bytes += size + usize::from(!page.is_empty());
                page.push(item);
            }
            // The last page normally shares a frame with the queue and draft.
            // If only their sum exceeds the limit, send the page separately.
            if envelope + tail_bytes > relay::FRAME_MAX {
                let chunk = DaemonToClient::History {
                    session_id: session_id.clone(),
                    items: page,
                };
                if out.send(Arc::new(chunk)).await.is_err() {
                    return;
                }
            } else if let DaemonToClient::Opened { items, .. } = &mut message {
                *items = page;
            }
        }
        if out.send(Arc::new(message)).await.is_err() {
            return;
        }
        // The stream ends when this client fell behind or the session task
        // stopped: open again. If the session is gone, the open reports it.
        let mut live = opened.live;
        while let Ok(message) = live.recv().await {
            let version = match &*message {
                DaemonToClient::Upsert { item, .. } => Some(item.seq),
                DaemonToClient::Append { seq, .. } => Some(*seq),
                _ => None,
            };
            if let Some(seq) = version {
                // Falling behind will reopen from `after`. Never skip a
                // version the writer would have to drop.
                if json_bytes(&*message) > relay::FRAME_MAX {
                    let _ = out.send(Arc::new(too_large(session_id))).await;
                    return;
                }
                after = after.max(seq);
            }
            if out.send(message).await.is_err() {
                return;
            }
        }
    }
}

/// Sends a client what a terminal wrote after position `after`, then what
/// it writes, until the terminal is over or the client goes away. When the
/// client falls behind, it is brought level from what the terminal keeps.
/// `start` gives the size of a new shell to begin when none runs.
async fn follow(
    node: Arc<Node>,
    cwd: String,
    term_id: String,
    start: Option<(u16, u16, Option<weft_proto::Cli>)>,
    mut after: u64,
    out: mpsc::Sender<Arc<DaemonToClient>>,
) {
    let terminal = match node
        .terminals
        .open(&term_id, &crate::workspace::expand_home(&cwd), start)
        .await
    {
        Ok(terminal) => terminal,
        Err(error) => {
            let gone = terminal::over(&term_id, None, error);
            let _ = out.send(Arc::new(gone)).await;
            return;
        }
    };
    loop {
        let mut followed = terminal.follow(&term_id, after);
        after = followed.first.0;
        if out.send(followed.first.1).await.is_err() {
            return;
        }
        if let Some(over) = followed.over {
            let _ = out.send(over).await;
            return;
        }
        // The stream ends when this client fell behind: follow again.
        while let Ok((end, message)) = followed.live.recv().await {
            after = end;
            let over = matches!(*message, DaemonToClient::TermExit { .. });
            if out.send(message).await.is_err() || over {
                return;
            }
        }
    }
}

/// The session and the command for its task that a client's message stands
/// for, when the message is nothing more than that command.
fn command(message: ClientToDaemon) -> Option<(String, Cmd)> {
    use ClientToDaemon as Msg;
    Some(match message {
        Msg::Interrupt {
            session_id,
            turn,
            next,
        } => (session_id, Cmd::Interrupt { turn, next }),
        Msg::Permission {
            session_id,
            item_id,
            option_id,
        } => (session_id, Cmd::Permission { item_id, option_id }),
        Msg::Answer {
            session_id,
            item_id,
            answers,
        } => (session_id, Cmd::Answer { item_id, answers }),
        Msg::Draft { .. } => return None,
        Msg::Side { session_id, text } => (session_id, Cmd::Side { text }),
        Msg::DismissSide { session_id } => (session_id, Cmd::DismissSide),
        Msg::Hello { .. }
        | Msg::Ping
        | Msg::Open { .. }
        | Msg::Close { .. }
        | Msg::Prompt { .. }
        | Msg::Rewind { .. }
        | Msg::Request { .. }
        | Msg::Ask { .. }
        | Msg::EditQueued { .. }
        | Msg::Unqueue { .. }
        | Msg::SendNext { .. }
        | Msg::TermOpen { .. }
        | Msg::TermInput { .. }
        | Msg::TermResize { .. }
        | Msg::TermClose { .. }
        | Msg::TermKill { .. } => return None,
    })
}

fn failure(
    session_id: String,
    done: Result<(), String>,
    key: Option<String>,
) -> Option<DaemonToClient> {
    done.err().map(|text| DaemonToClient::Error {
        opening: false,
        session_id: Some(session_id),
        text,
        key,
    })
}

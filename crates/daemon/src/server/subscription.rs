//! Session subscriptions and catch-up for slow readers.

use std::collections::HashSet;
use std::sync::Arc;

use tokio::sync::watch;
use weft_proto::{DaemonToClient, Lane};

use super::window::{Window, PAGE};
use crate::node::Node;
use crate::session::{json_bytes, Attention, Opened};

// A draft never needs the transcript. Subscribe atomically with the
// receipts snapshot so an intervening prompt cannot be missed.
pub(super) async fn follow_edits(
    node: &Node,
    id: &str,
    keys: Vec<String>,
    stream: u32,
    out: &Window,
    follow_draft: bool,
) -> Result<(), String> {
    use weft_proto::DaemonToClient as Msg;
    if keys.len() > 512 || keys.iter().any(|key| key.len() > 128) {
        return Err("Too many pending prompts.".into());
    }
    let check = !keys.is_empty();
    let edits = node.edits(id, keys).await?;
    let lane = Lane::Draft { draft: stream };
    if check || !follow_draft {
        out.transfer(
            lane.clone(),
            Msg::Delivered {
                session_id: id.into(),
                stream: Some(stream),
                keys: edits.delivered,
                withdrawn: edits.withdrawn,
            },
        )
        .await
        .map_err(|_| "Could not synchronize receipts.".to_string())?;
    }
    if !follow_draft {
        return Ok(());
    }
    let mut drafts = edits.drafts;
    drafts.mark_changed();
    follow(out, lane, drafts).await
}

// For drafts and side questions only the latest state matters.
async fn follow(
    out: &Window,
    lane: Lane,
    mut updates: watch::Receiver<Arc<DaemonToClient>>,
) -> Result<(), String> {
    while updates.changed().await.is_ok() {
        let message = updates.borrow_and_update().clone();
        out.transfer(lane.clone(), Arc::unwrap_or_clone(message))
            .await
            .map_err(|_| "Could not synchronize session state.".to_string())?;
    }
    Err("Session closed.".into())
}

async fn queue(
    id: &str,
    stream: u32,
    out: &Window,
    mut updates: watch::Receiver<Arc<Vec<weft_proto::Queued>>>,
    retained: Vec<String>,
) -> Result<(), String> {
    // A prompt can retain its ID when its authorization is withdrawn.
    // Only a matching immutable revision can stand in for the payload.
    let mut known: HashSet<_> = retained
        .into_iter()
        .filter(|r| r.len() == 32)
        .take(512)
        .collect();
    updates.mark_changed();
    while updates.changed().await.is_ok() {
        let current = updates.borrow_and_update().clone();
        let order: Vec<_> = current
            .iter()
            .map(|q| weft_proto::QueueSlot {
                id: q.id.clone(),
                mode: q.route.as_ref().map(|r| r.mode),
                delivery: q.delivery,
            })
            .collect();
        let added = current
            .iter()
            .filter(|q| q.revision.is_empty() || !known.contains(&q.revision))
            .cloned()
            .collect();
        known = current.iter().map(|q| q.revision.clone()).collect();
        out.transfer(
            Lane::Queue { queue: stream },
            DaemonToClient::Queue {
                session_id: id.into(),
                order,
                added,
            },
        )
        .await
        .map_err(|_| "Could not send the queue.".to_string())?;
    }
    Err("Session closed.".into())
}

/// History, foreground state and open CLI forms make progress independently.
/// A slow transfer on one lane never holds another lane's watch receiver.
pub(super) async fn subscribe(
    node: &Node,
    id: &str,
    after: u64,
    stream: u32,
    out: &Window,
    retained: weft_proto::Retained,
) -> Result<(), String> {
    let opened = node.open(id, after).await?;
    let state = opened.attention.clone();
    let prompts = opened.queue.clone();
    let mut side = opened.side.clone();
    // A matching revision is itself the initial snapshot. Mark only
    // this value seen, so a concurrent answer is still delivered.
    if !matches!(side.borrow_and_update().as_ref(),
        DaemonToClient::Side { revision, .. } if retained.side.as_ref() == Some(revision))
    {
        side.mark_changed();
    }
    tokio::select! {
        biased;
        result = status(id, stream, out, state.clone()) => result,
        result = controls(id, stream, out, state, retained.files) => result,
        result = queue(id, stream, out, prompts, retained.queue) => result,
        result = follow(out, Lane::Side { side: stream }, side) => result,
        result = transcript(node, id, after, stream, out, opened, retained.fork) => result,
    }
}

type Updates = watch::Receiver<Arc<Attention>>;

async fn status(id: &str, stream: u32, out: &Window, mut updates: Updates) -> Result<(), String> {
    updates.mark_changed();
    while updates.changed().await.is_ok() {
        let current = updates.borrow_and_update().clone();
        let message = DaemonToClient::Attention {
            stream,
            run_id: current.run_id.clone(),
            history_end: current.history_end,
            session_id: id.into(),
            state: current.state,
            usage: current.usage,
            default_model: current.default_model.clone(),
            active_model: current.active_model.clone(),
            turn: current.turn.clone(),
            through: current.through,
            blocking: current.blocking,
        };
        out.transfer(Lane::Status { status: stream }, message)
            .await
            .map_err(|_| "Could not send session status.".to_string())?;
    }
    Err("Session closed.".into())
}

async fn controls(
    id: &str,
    stream: u32,
    out: &Window,
    mut updates: Updates,
    files: Option<String>,
) -> Result<(), String> {
    let mut previous: Option<Arc<Attention>> = None;
    updates.mark_changed();
    while updates.changed().await.is_ok() {
        let current = updates.borrow_and_update().clone();
        let old = previous.as_deref();
        let menu = old
            .filter(|old| old.run_id == current.run_id)
            .and_then(|old| old.commands.as_ref());
        let commands = (menu != current.commands.as_ref())
            .then(|| current.commands.as_deref().cloned().unwrap_or_default());
        let known_files = old.map(|old| &old.hidden_files.revision).or(files.as_ref());
        let hidden_files = (known_files != Some(&current.hidden_files.revision))
            .then(|| (*current.hidden_files).clone());
        if commands.is_none()
            && hidden_files.is_none()
            && old.is_some_and(|old| Arc::ptr_eq(&old.items, &current.items))
        {
            continue;
        }
        let known: HashSet<_> = old
            .into_iter()
            .flat_map(|old| old.items.iter().map(|it| it.seq))
            .collect();
        let message = DaemonToClient::Controls {
            stream,
            run_id: current.run_id.clone(),
            session_id: id.into(),
            commands,
            hidden_files,
            order: current.items.iter().map(|it| it.seq).collect(),
            items: current
                .items
                .iter()
                .filter(|it| !known.contains(&it.seq))
                .cloned()
                .collect(),
        };
        out.transfer(Lane::Controls { controls: stream }, message)
            .await
            .map_err(|_| "Could not transfer open questions.".to_string())?;
        previous = Some(current);
    }
    Err("Session closed.".into())
}

/// Pages form complete version prefixes. Catch up from the last version
/// actually handed to the writer if the subscriber falls behind.
async fn transcript(
    node: &Node,
    id: &str,
    mut after: u64,
    stream: u32,
    out: &Window,
    mut opened: Opened,
    fork: Option<weft_proto::ForkPrefix>,
) -> Result<(), String> {
    let send = async |message: DaemonToClient| {
        out.transfer(Lane::Stream(stream), message)
            .await
            .map_err(|_| "This session item exceeds the transfer limit.".to_string())
    };
    let mut previewed = false;
    if let (0, Some(base), Some(mut prefix)) = (after, &opened.inherited, fork) {
        // An older view of the parent is useful too. Every edit since
        // then has a higher version, including detached questions.
        if prefix.source == base.source
            && prefix.through > 0
            && prefix.through <= base.through
            && prefix.len > 0
            && base.len > 0
        {
            prefix.len = prefix.len.min(base.len);
            after = prefix.through;
            opened.history = opened.history.and_then(|cursor| cursor.skip_to(after));
            let header = send(DaemonToClient::Inherited {
                stream,
                session_id: id.into(),
                prefix,
            });
            if let Some(reader) = &opened.history {
                // A subscriber can exhaust even the small-message window.
                // Do not keep the WAL snapshot pinned while it is stalled.
                tokio::pin!(header);
                if let Ok(sent) = tokio::time::timeout_at(reader.expires, &mut header).await {
                    sent?;
                } else {
                    drop(opened.history.take());
                    header.await?;
                    opened = node.open(id, after).await?;
                }
            } else {
                header.await?;
            }
        }
    }
    loop {
        let snapshot = async {
            let failure = |err: anyhow::Error| {
                tracing::error!(%err, "cannot read session history");
                "Could not read session history.".to_string()
            };
            let mut cursor = opened.history;
            let mut page = Vec::new();
            if !previewed && after == 0 {
                previewed = true;
                if let Some(reader) = cursor.take() {
                    let (reader, items) =
                        reader.preview(opened.len, PAGE).await.map_err(failure)?;
                    if !items.is_empty() {
                        let preview = send(DaemonToClient::Preview {
                            stream,
                            session_id: id.into(),
                            items,
                        });
                        tokio::pin!(preview);
                        if let Ok(sent) =
                            tokio::time::timeout_at(reader.expires, &mut preview).await
                        {
                            sent?;
                        } else {
                            drop(reader);
                            preview.await?;
                            return Ok::<_, String>(());
                        }
                    }
                    cursor = Some(reader);
                }
            }
            while let Some(reader) = cursor {
                let expires = reader.expires;
                let (remaining, items) = reader.page(PAGE).await.map_err(failure)?;
                after = items.last().unwrap().seq;
                if remaining.is_none() && (items.len() > 1 || json_bytes(&items) <= PAGE) {
                    page = items;
                    break;
                }
                let message = DaemonToClient::History {
                    session_id: id.into(),
                    stream,
                    items,
                };
                let sent = send(message);
                tokio::pin!(sent);
                // Release a pinned WAL even when the receiver stops
                // acknowledging blocks. Resume at a complete page.
                // The final page no longer owns a database reader. Even on
                // a slow link finish this snapshot, then consume live deltas.
                if remaining.is_none() {
                    sent.await?;
                    break;
                }
                match tokio::time::timeout_at(expires, &mut sent).await {
                    Ok(result) => result?,
                    Err(_) => {
                        drop(remaining);
                        sent.await?;
                        return Ok::<_, String>(());
                    }
                }
                cursor = remaining;
            }
            send(DaemonToClient::Opened {
                stream,
                session_id: id.into(),
                items: page,
                len: opened.len,
            })
            .await?;
            let mut live = opened.live;
            while let Ok(message) = live.recv().await {
                let version = match &*message {
                    DaemonToClient::Upsert { items, .. } => items.last().unwrap().seq,
                    DaemonToClient::Append { seq, .. } => *seq,
                    _ => after,
                };
                send(Arc::unwrap_or_clone(message)).await?;
                after = after.max(version);
            }
            Ok(())
        };
        snapshot.await?;
        opened = node.open(id, after).await?;
    }
}

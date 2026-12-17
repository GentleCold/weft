//! Session subscriptions and catch-up for slow readers.

use std::collections::HashSet;
use std::sync::Arc;

use tokio::sync::watch;
use weft_proto::{DaemonToClient, ForkPrefix, HistoryWindow, Lane};

use super::window::{Window, PAGE};
use crate::node::Node;
use crate::session::{Attention, DraftAuthor, Opened};

// A draft never needs the transcript. Subscribe atomically with the
// receipts snapshot so an intervening prompt cannot be missed.
pub(super) async fn follow_edits(
    node: &Node,
    id: &str,
    keys: Vec<String>,
    stream: u32,
    out: &Window,
    follow_draft: bool,
    author: DraftAuthor,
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
    follow(out, lane, drafts, |snapshot| {
        snapshot.for_reader(id, &author)
    })
    .await
}

// For drafts and side questions only the latest state matters.
async fn follow<T>(
    out: &Window,
    lane: Lane,
    mut updates: watch::Receiver<Arc<T>>,
    encode: impl Fn(Arc<T>) -> DaemonToClient,
) -> Result<(), String> {
    while updates.changed().await.is_ok() {
        let message = updates.borrow_and_update().clone();
        out.transfer(lane.clone(), encode(message))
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
        result = follow(out, Lane::Side { side: stream }, side,Arc::unwrap_or_clone) => result,
        result = transcript(node, id, after, stream, out, opened, (retained.fork, retained.start)) => result,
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

// Reuse only a range that existed at the fork point. Any detached
// questions or other edits made by the fork have a higher version.
fn overlap(mut parent: ForkPrefix, base: &ForkPrefix, first: u64) -> Option<ForkPrefix> {
    parent.len = parent.len.min(base.len);
    (parent.source == base.source
        && parent.through > 0
        && parent.through <= base.through
        && first < parent.len)
        .then_some(parent)
}

fn history_error(err: anyhow::Error) -> String {
    tracing::error!(%err, "cannot read session history");
    "Could not read session history.".to_string()
}

/// The snapshot and its live receiver are acquired together. After
/// falling behind, resume at the version actually handed to the writer.
async fn transcript(
    node: &Node,
    id: &str,
    mut after: u64,
    stream: u32,
    out: &Window,
    mut opened: Opened,
    (fork, mut first): (Option<ForkPrefix>, u64),
) -> Result<(), String> {
    let send = async |message: DaemonToClient| {
        out.transfer(Lane::Stream(stream), message)
            .await
            .map_err(|_| "This session item exceeds the transfer limit.".to_string())
    };
    let mut inherited = None;
    if after == 0 {
        inherited = fork
            .zip(opened.inherited.as_ref())
            .and_then(|(parent, base)| overlap(parent, base, first));
        if let Some(prefix) = &inherited {
            after = prefix.through;
            opened.history = opened.history.and_then(|cursor| cursor.skip_to(after));
        } else {
            first = 0;
        }
        if after == 0 {
            if let Some(reader) = opened.history.take() {
                let (reader, items) = reader
                    .preview(opened.len, PAGE)
                    .await
                    .map_err(history_error)?;
                opened.history = Some(reader);
                if !items.is_empty() {
                    let preview = send(DaemonToClient::Preview {
                        stream,
                        session_id: id.into(),
                        items,
                    });
                    tokio::pin!(preview);
                    let expires = opened.history.as_ref().unwrap().expires;
                    if let Ok(sent) = tokio::time::timeout_at(expires, &mut preview).await {
                        sent?;
                    } else {
                        // Never pin the WAL indefinitely behind an unresponsive receiver.
                        drop(opened.history.take());
                        preview.await?;
                        opened = node.open(id, 0).await?;
                    }
                }
            }
        }
    }
    loop {
        // A cut can remove every retained row without advancing a version.
        if first > 0 && first >= opened.len {
            opened = node.open(id, 0).await?;
            first = 0;
            inherited = None;
        }
        let (mut window, items) = match opened.history {
            Some(reader) => reader
                .recent(first, opened.len)
                .await
                .map_err(history_error)?,
            None => (
                HistoryWindow {
                    start: first,
                    through: after,
                    unchanged: opened.len,
                },
                Vec::new(),
            ),
        };
        if first != window.start || items.len() as u64 == opened.len - window.start {
            inherited = None;
        }
        first = window.start;
        after = after.max(window.through);
        window.through = after;
        send(DaemonToClient::Opened {
            stream,
            session_id: id.into(),
            items,
            window,
            inherited: inherited.take(),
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
        opened = node.open(id, after).await?;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn fork_requires_a_common_retained_range_and_a_safe_version() {
        let base = ForkPrefix {
            source: "a".into(),
            len: 980,
            through: 1400,
        };
        let parent = ForkPrefix {
            source: "a".into(),
            len: 1100,
            through: 1399,
        };
        let shared = overlap(parent.clone(), &base, 960).unwrap();
        assert_eq!((shared.len, shared.through), (980, 1399));
        assert!(overlap(parent.clone(), &base, 980).is_none());
        assert!(overlap(
            ForkPrefix {
                through: 1401,
                ..parent.clone()
            },
            &base,
            960
        )
        .is_none());
        assert!(overlap(
            ForkPrefix {
                source: "b".into(),
                ..parent
            },
            &base,
            960
        )
        .is_none());
    }
}

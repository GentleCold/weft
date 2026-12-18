//! Serialize ordinary writes in batches. A copy freezes its source in
//! command order between batches. Long jobs share the writer one page at
//! a time and acknowledge only after publishing their last transaction.

use std::collections::VecDeque;
use std::path::Path;
use std::sync::{mpsc, Arc};
use std::time::Duration;

use anyhow::Result;
use rusqlite::{params, Connection, Transaction, TransactionBehavior};
use weft_proto::{Attachment, Item, ItemBody};

use super::maintenance::BYTES;
use super::trimming::Trim;
use super::{
    checkpoint, drafts, forks, pending_history, put_item, put_meta, put_point, review_of,
    upload_refs, Ack, Change, Commit, Meta,
};
use crate::session::json_bytes;
use crate::uploads::Uploads;

#[cfg(test)]
mod tests;

pub(super) enum Write {
    Reserve {
        session: String,
        end: u64,
        done: Ack,
    },
    Review {
        range: weft_proto::ReviewRange,
        done: Ack,
    },
    Note {
        session: String,
        change: weft_proto::NoteEdit,
        done: Ack,
    },
    Save {
        session: String,
        items: Vec<Item>,
        commit: Option<Commit>,
        done: Ack,
    },
    Commit {
        session: String,
        meta: Meta,
        change: Change,
        done: Ack,
    },
    Listed(Arc<str>, Vec<String>),
    LinksRetired(Vec<String>),
    Delete {
        session: String,
        enrollment: Arc<str>,
        rejected: Option<String>,
        done: Ack,
    },
    Copy(forks::Request),
}

const MAX_WRITES: usize = 64;

impl Write {
    // Budget the queued payload. Avoid serializing streamed prose twice
    // or charging a draft for an unchanged queue.
    fn remaining_budget(&self, budget: usize) -> Option<usize> {
        let budget = budget.checked_sub(std::mem::size_of::<Self>())?;
        let payload = match self {
            Self::Reserve { session, .. } | Self::Delete { session, .. } => session.len(),
            Self::Review { range, .. } => json_bytes(range),
            Self::Note { change, .. } => json_bytes(change),
            Self::Listed(_, ids) | Self::LinksRetired(ids) => json_bytes(ids),
            Self::Save { items, commit, .. } => {
                let meta = commit.as_ref().and_then(|c| c.meta.as_ref());
                let bytes = meta.map_or(0, |m| json_bytes(&(m, &m.creation)));
                let left = budget
                    .checked_sub(bytes)?
                    .checked_sub(std::mem::size_of_val(items.as_slice()))?;
                return items.iter().try_fold(left, |size, item| {
                    size.checked_sub(match &item.body {
                        ItemBody::Agent { text, .. } | ItemBody::Thought { text, .. } => text.len(),
                        _ => json_bytes(item),
                    })
                });
            }
            Self::Commit {
                meta,
                change: Change::Draft,
                ..
            } => json_bytes(&(&meta.draft, &meta.draft_files)),
            Self::Commit { meta, change, .. } => {
                let extra = match change {
                    Change::Start {
                        item,
                        point,
                        answered,
                    } => json_bytes(&(item, point, answered)),
                    Change::Cut {
                        reopened, retire, ..
                    } => json_bytes(&(reopened, retire)),
                    _ => 0,
                };
                json_bytes(&(meta, &meta.creation)).saturating_add(extra)
            }
            // Freeze a source only between committed batches.
            Self::Copy(_) => return None,
        };
        budget.checked_sub(payload)
    }
}

// Always accept the first command, even if oversized. Only measure it
// when a second command is waiting. Preserve the first overflow in order.
fn collect_batch(
    first: Write,
    queue: &mpsc::Receiver<Write>,
    next: &mut Option<Write>,
) -> Vec<Write> {
    let mut batch = vec![first];
    let mut remaining = BYTES;
    for write in queue.try_iter().take(MAX_WRITES - 1) {
        if batch.len() == 1 {
            remaining = batch[0].remaining_budget(BYTES).unwrap_or(0);
        }
        let Some(left) = write.remaining_budget(remaining) else {
            *next = Some(write);
            break;
        };
        remaining = left;
        batch.push(write);
    }
    batch
}

pub(super) fn sync_mode(db: &Connection, streaming: &mut bool, transient: bool) -> Result<()> {
    if *streaming != transient {
        db.pragma_update(
            None,
            "synchronous",
            if transient { "NORMAL" } else { "FULL" },
        )?;
        *streaming = transient;
    }
    Ok(())
}

#[derive(Default)]
struct Batch {
    replies: Vec<Ack>,
    trims: Vec<(Trim, Ack)>,
    released: bool,
}

impl Batch {
    fn after_cleanup(&mut self, done: Ack, cleanup: Option<Trim>) {
        if let Some(job) = cleanup {
            self.trims.push((job, done));
        } else {
            self.replies.push(done);
        }
    }

    fn apply(&mut self, tx: &mut Transaction<'_>, write: Write, uploads: &Uploads) -> Result<()> {
        match write {
            Write::Reserve {
                ref session, done, ..
            }
            | Write::Note {
                ref session, done, ..
            }
            | Write::Save {
                ref session, done, ..
            }
            | Write::Commit {
                ref session, done, ..
            } if pending_history(tx, session)? => {
                let _ = done.send(Err("Thread history is being updated.".into()));
            }
            Write::Review { range, done } => {
                let directory = &range.directory;
                let latest = review_of(tx, directory, &range.branch)?;
                if latest != range.previous {
                    if latest.is_some_and(|p| p.target == range.target && p.head == range.head) {
                        self.replies.push(done);
                    } else {
                        let _ = done.send(Err("review_changed".into()));
                    }
                    return Ok(());
                }
                tx.execute(
                "INSERT OR REPLACE INTO review_points(directory,branch,target,head,at) VALUES(?1,?2,?3,?4,?5)",
                params![directory, range.branch, range.target, range.head, weft_proto::now_ms() as i64],
            )?;
                self.replies.push(done);
            }
            Write::Note {
                session,
                change,
                done,
            } => {
                // A stale note version must not roll back a live turn.
                let mut save = tx.savepoint()?;
                if let Err(error) =
                    crate::notebook::edit(&save, &session, &change, weft_proto::now_ms())
                {
                    // SQLITE_FULL can roll back the entire transaction. Never
                    // let the rest of the batch run in autocommit mode.
                    if save.is_autocommit() {
                        self.replies.push(done);
                        return Err(error);
                    }
                    save.rollback()?;
                    save.commit()?; // RELEASE the rolled-back savepoint.
                    let _ = done.send(Err(error.to_string()));
                    return Ok(());
                }
                save.commit()?;
                self.replies.push(done);
            }
            Write::Reserve { session, end, done } => {
                self.replies.push(done);
                tx.prepare_cached(
                    "INSERT INTO sessions(id,seq) VALUES(?1,?2)
                 ON CONFLICT(id) DO UPDATE SET seq=max(sessions.seq,excluded.seq)",
                )?
                .execute(params![session, end as i64])?;
            }
            Write::Save {
                session,
                items,
                commit,
                done,
            } => {
                self.replies.push(done);
                for item in &items {
                    put_item(tx, &session, item)?;
                }
                let Some(Commit {
                    meta,
                    consumed,
                    started,
                }) = commit
                else {
                    return Ok(());
                };
                if let Some(meta) = meta {
                    put_meta(tx, &session, &meta)?;
                }
                if let Some(id) = consumed {
                    drafts::consume(tx, &session, &id)?;
                }
                if let Some(id) = started {
                    tx.execute(
                        "INSERT OR IGNORE INTO started (cli_session) VALUES (?1)",
                        [id],
                    )?;
                }
            }
            Write::Commit {
                session,
                meta,
                change,
                done,
            } => {
                // A draft or paste can reuse the last copy of another
                // session's file. Reject stale references independently
                // of unrelated writers sharing this transaction.
                let files: &[Attachment] = match &change {
                    Change::SaveStash(_) | Change::RemoveStash(_) | Change::Draft => {
                        &meta.draft_files
                    }
                    Change::Enqueue => meta.queue.last().map_or(&[][..], |q| &q.attachments),
                    Change::Start { item, .. } => match &item.body {
                        ItemBody::User { attachments, .. } => attachments,
                        _ => &[],
                    },
                    Change::Meta
                    | Change::Schedule(_)
                    | Change::Withdraw(_)
                    | Change::Cut { .. } => &[],
                };
                if let Err(reason) = uploads.check(files) {
                    let _ = done.send(Err(reason));
                    return Ok(());
                }
                // A missed acknowledgment must never recreate a plan
                // that another device has edited, cancelled or run.
                if let Change::Schedule(key) = &change {
                    if tx.execute(
                        "INSERT OR IGNORE INTO wake_receipts VALUES (?1,?2)",
                        params![session, key],
                    )? == 0
                    {
                        let _ = done.send(Err("This wake changed. Refresh the list.".into()));
                        return Ok(());
                    }
                }
                if let Change::SaveStash(key) | Change::RemoveStash(key) = &change {
                    if drafts::stash(
                        tx,
                        &session,
                        key,
                        &meta,
                        matches!(change, Change::SaveStash(_)),
                    )? {
                        self.replies.push(done);
                    } else {
                        let _ = done.send(Err("The stash changed or is full.".into()));
                    }
                    return Ok(());
                }
                if matches!(change, Change::Draft) {
                    self.replies.push(done);
                    tx.prepare_cached("INSERT OR IGNORE INTO sessions(id) VALUES (?1)")?
                        .execute([&session])?;
                    drafts::save(tx, &session, &meta)?;
                    return Ok(());
                }
                let mut cleanup = None;
                put_meta(tx, &session, &meta)?;
                match change {
                    Change::SaveStash(_) | Change::RemoveStash(_) => unreachable!(),
                    Change::Meta | Change::Draft | Change::Enqueue | Change::Schedule(_) => (),
                    Change::Withdraw(id) => {
                        tx.execute(
                            "INSERT OR IGNORE INTO withdrawn VALUES (?1, ?2)",
                            params![session, id],
                        )?;
                    }
                    Change::Start {
                        item,
                        point,
                        answered,
                    } => {
                        if let Some(question) = answered {
                            put_item(tx, &session, &question)?;
                        }
                        put_item(tx, &session, &item)?;
                        if let Some(point) = point {
                            put_point(tx, &session, item.ord, &point)?;
                        }
                    }
                    Change::Cut {
                        len,
                        reopened,
                        retire,
                    } => {
                        if !retire.is_empty() {
                            let mut stmt = tx.prepare_cached(
                                "INSERT OR IGNORE INTO retired_links(scope) VALUES(?1)",
                            )?;
                            for scope in retire {
                                stmt.execute([scope])?;
                            }
                        }
                        for item in reopened {
                            put_item(tx, &session, &item)?;
                        }
                        cleanup = Trim::begin(tx, &session, Some(len))?;
                    }
                }
                self.after_cleanup(done, cleanup);
            }
            Write::LinksRetired(scopes) => {
                tx.execute(
                    "DELETE FROM retired_links WHERE scope IN (SELECT value FROM json_each(?1))",
                    [serde_json::to_string(&scopes)?],
                )?;
            }
            Write::Listed(enrollment, ids) => {
                let ids = serde_json::to_string(&ids)?;
                tx.execute(
                    "DELETE FROM awaiting_index WHERE id IN (SELECT value FROM json_each(?1))",
                    [&ids],
                )?;
                tx.execute(
                    "DELETE FROM unlisted_copies WHERE enrollment=?2
                     AND target IN (SELECT value FROM json_each(?1))",
                    (&ids, &*enrollment),
                )?;
            }
            Write::Delete {
                session,
                enrollment,
                rejected,
                done,
            } => {
                if let Some(request) = rejected {
                    if !tx.prepare_cached(
                        "SELECT 1 FROM unlisted_copies WHERE target=?1 AND request=?2 AND enrollment=?3"
                    )?.exists((&session, request, &*enrollment))? {
                        return Ok(());
                    }
                }
                // A stale purge must not race a machine restore that just
                // installed these same ids on an otherwise empty machine.
                if tx
                    .prepare_cached("SELECT 1 FROM awaiting_index WHERE id=?1")?
                    .exists([&session])?
                {
                    let _ = done.send(Err("waiting for the restored index".into()));
                    return Ok(());
                }
                if tx
                    .prepare_cached(
                        "SELECT 1 FROM sessions WHERE id=?1 AND creation IS NOT NULL
                     AND json_extract(creation,'$.enrollment') IS NOT ?2
                     UNION ALL SELECT 1 FROM unlisted_copies
                     WHERE target=?1 AND enrollment!=?2",
                    )?
                    .exists(params![session, &*enrollment])?
                {
                    let _ = done.send(Err(
                        "pending thread belongs to a different enrollment".into()
                    ));
                    return Ok(());
                }
                // The source can be closed, recycled, or stop before it
                // hears about rejection. Keep its receipt with the purge.
                tx.execute(
                    "INSERT OR IGNORE INTO rejected_threads
                SELECT source,id FROM (
                  SELECT id,json_extract(creation,'$.registration.source') AS source
                  FROM sessions WHERE id=?1 AND creation IS NOT NULL
                ) WHERE source IN (SELECT id FROM sessions)",
                    [&session],
                )?;
                tx.execute("DELETE FROM unlisted_copies WHERE target=?1", [&session])?;
                tx.execute("DELETE FROM rejected_threads WHERE source=?1", [&session])?;
                crate::notebook::remove(tx, &session)?;
                tx.execute("DELETE FROM asides WHERE session=?1", [&session])?;
                upload_refs::release(tx, &session, i64::MIN, 0)?;
                self.released = true;
                tx.execute("DELETE FROM pending_history WHERE target=?1", [&session])?;
                let cleanup = Trim::begin(tx, &session, None)?;
                self.after_cleanup(done, cleanup);
                tx.execute("DELETE FROM withdrawn WHERE session = ?1", [&session])?;
                tx.execute("DELETE FROM wake_receipts WHERE session = ?1", [&session])?;
                tx.execute("DELETE FROM sessions WHERE id = ?1", [&session])?;
            }
            Write::Copy(_) => unreachable!("copies run between batches"),
        }
        Ok(())
    }
}

#[derive(Default)]
struct Background {
    copies: VecDeque<forks::Job>,
    trims: VecDeque<(Trim, Ack)>,
    released: bool,
    prefer_trim: bool,
}

impl Background {
    fn idle(&self) -> bool {
        self.trims.is_empty() && self.copies.is_empty()
    }

    fn advance(&mut self, db: &mut Connection, streaming: &mut bool) {
        if self.prefer_trim || self.copies.is_empty() {
            if let Some((job, done)) = self.trims.pop_front() {
                self.prefer_trim = false;
                match job.advance(db, streaming) {
                    Ok(false) => self.trims.push_back((job, done)),
                    result => {
                        // On failure the marker survives for startup recovery.
                        let _ = done.send(result.map(|_| ()).map_err(|err| format!("{err:#}")));
                    }
                }
                return;
            }
        }
        if let Some(job) = self.copies.pop_front() {
            self.prefer_trim = true;
            if let Some(job) = job.advance(db, streaming) {
                self.copies.push_back(job);
            }
        }
    }

    fn commit_batch(
        &mut self,
        db: &mut Connection,
        streaming: &mut bool,
        writes: Vec<Write>,
        uploads: &Uploads,
    ) {
        let mut batch = Batch::default();
        let result = (|| -> Result<()> {
            // A single committed action makes the entire batch durable.
            let transient = writes
                .iter()
                .all(|op| matches!(op, Write::Save { commit: None, .. }));
            sync_mode(db, streaming, transient)?;
            let mut tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
            for write in writes {
                batch.apply(&mut tx, write, uploads)?;
            }
            tx.commit()?;
            Ok(())
        })();
        let reply = match result {
            Ok(()) => {
                self.trims.extend(batch.trims);
                self.released |= batch.released;
                Ok(())
            }
            Err(err) => {
                tracing::error!("database write failed: {err:#}");
                batch
                    .replies
                    .extend(batch.trims.into_iter().map(|(_, done)| done));
                Err(format!("{err:#}"))
            }
        };
        for done in batch.replies {
            let _ = done.send(reply.clone());
        }
    }
}

pub(super) fn write_loop(
    mut db: Connection,
    queue: mpsc::Receiver<Write>,
    uploads: Uploads,
    path: &Path,
    mut pacer: checkpoint::Pacer,
) {
    let mut streaming = false;
    let mut jobs = Background {
        released: db
            .query_row("SELECT EXISTS(SELECT 1 FROM released_uploads)", [], |r| {
                r.get(0)
            })
            .unwrap_or(false),
        ..Default::default()
    };
    let mut next = None;
    std::thread::scope(|scope| {
        let mut collector = None;
        loop {
            let paused = !jobs.idle() && pacer.pause();
            if !jobs.idle() && !paused {
                jobs.advance(&mut db, &mut streaming);
            }
            // A pending copy may still acquire a reference to a purged file.
            if jobs.idle() && std::mem::take(&mut jobs.released) {
                let wake = collector.get_or_insert_with(|| {
                    let (send, work) = mpsc::sync_channel(1);
                    scope.spawn(|| upload_refs::collect(path, &uploads, work));
                    send
                });
                let _ = wake.try_send(());
            }
            let first = if let Some(write) = next.take() {
                write
            } else if jobs.idle() {
                let Ok(write) = queue.recv() else { break };
                write
            } else if paused {
                match queue.recv_timeout(Duration::from_millis(8)) {
                    Ok(write) => write,
                    Err(mpsc::RecvTimeoutError::Timeout) => continue,
                    Err(mpsc::RecvTimeoutError::Disconnected) => {
                        pacer = checkpoint::Pacer::default();
                        continue;
                    }
                }
            } else {
                let Ok(write) = queue.try_recv() else {
                    continue;
                };
                write
            };
            if let Write::Copy(request) = first {
                if let Some(job) = request.start(&mut db, path, &mut streaming) {
                    jobs.copies.push_back(job);
                }
                continue;
            }
            let batch = collect_batch(first, &queue, &mut next);
            jobs.commit_batch(&mut db, &mut streaming, batch, &uploads);
        }
    });
}

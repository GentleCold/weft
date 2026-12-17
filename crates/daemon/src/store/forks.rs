//! Freeze a prefix with copy-on-write, without a long-lived WAL reader.
//! Only the final commit installs session metadata and releases
//! the target. A failed copy has no registration, queue or runnable work.

use std::path::Path;
use std::sync::Arc;

use anyhow::{ensure, Result};
use rusqlite::{
    params, Connection, OpenFlags, OptionalExtension, Transaction, TransactionBehavior,
};
use weft_proto::Item;

use super::maintenance::{page_end, BYTES, ROWS};
use super::{pending_history, put_item, put_meta, Ack, Meta};

// This expression is used by both the range copy and the preimage triggers.
fn detached(kind: &str) -> String {
    format!("CASE {kind}
        WHEN 'user' THEN json_remove(body,'$.references')
        WHEN 'tool' THEN json_remove(body,'$.detail','$.output','$.agent_path','$.title','$.deferred_bytes')
        ELSE body END")
}

// Fetch the preimage only for a pending copy that still needs it.
// Referring directly to old.body would make every delete read the payload.
pub(super) fn preserve_changes(db: &Connection) -> rusqlite::Result<()> {
    let scrub = detached("json_extract(body,'$.kind')");
    for event in ["UPDATE", "DELETE"] {
        db.execute_batch(&format!(
            "CREATE TRIGGER IF NOT EXISTS preserve_fork_{event} BEFORE {event} ON items
             WHEN EXISTS (SELECT 1 FROM pending_history WHERE source=old.session AND boundary>old.ord)
             BEGIN
                INSERT INTO items(session,ord,seq,id,body,point,at,parent,upload_ids)
                SELECT p.target,i.ord,i.seq,i.id,{scrub},i.point,i.at,i.parent,i.upload_ids
                FROM pending_history p CROSS JOIN items i
                WHERE p.source=old.session AND p.boundary>old.ord
                    AND i.session=old.session AND i.ord=old.ord
                    AND NOT EXISTS (SELECT 1 FROM items WHERE session=p.target AND ord=old.ord);
             END;"
        ))?;
    }
    Ok(())
}

/// Agent proposals have a separate durable registration. Only copies
/// requested by the Hub carry a replayable completion receipt.
#[derive(Clone)]
pub struct Target {
    pub id: String,
    receipt: Option<(Arc<str>, String)>,
}

impl Target {
    pub fn proposed(id: String) -> Self {
        Self { id, receipt: None }
    }

    pub fn requested(id: &str, request: &str, store: &super::Store) -> Self {
        Self {
            id: id.to_owned(),
            receipt: Some((store.enrollment.clone(), request.to_owned())),
        }
    }
}

pub(super) enum Source {
    Thread(String),
    Native(super::Points),
}

pub(super) struct Request {
    pub source: Source,
    pub target: Target,
    pub end: u64,
    pub changes: Vec<Item>,
    pub meta: Meta,
    pub done: Ack,
}

pub(super) struct Job {
    request: Request,
    token: String,
    reader: Option<Connection>,
    next: u64,
    failure: Option<String>,
}

// The fork notice normally excludes inherited turns, but it can arrive
// many transactions after the first prompt. Skip those prompts for both
// the live triggers and the usage backfill. Keep notices (at = -1) so
// later edits to the inherited prefix still fall behind the boundary.
pub(super) fn exclude_inherited_usage(db: &Connection) -> rusqlite::Result<()> {
    db.execute_batch(
        "CREATE TRIGGER IF NOT EXISTS skip_inherited_usage BEFORE INSERT ON usage_turns
         WHEN new.at > 0 AND EXISTS (SELECT 1 FROM pending_history WHERE target=new.session AND operation='fork')
         BEGIN SELECT raise(IGNORE); END;",
    )
}

impl Request {
    pub(super) fn start(
        mut self,
        db: &mut Connection,
        path: &Path,
        streaming: &mut bool,
    ) -> Option<Job> {
        let token = weft_common::new_id();
        let mut begin = || -> Result<Option<Connection>> {
            super::writer::sync_mode(db, streaming, false)?;
            let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
            ensure!(
                !tx.prepare_cached(
                    "SELECT 1 FROM sessions WHERE id=?1 UNION ALL SELECT 1 FROM items WHERE session=?1"
                )?.exists([&self.target.id])? && !pending_history(&tx, &self.target.id)?,
                "This thread already exists."
            );
            let (operation, source, reader) = match &self.source {
                Source::Thread(id) => {
                    ensure!(!pending_history(&tx, id)?, "Source copy is incomplete.");
                    let len: i64 = tx.query_row(
                        "SELECT coalesce(max(ord)+1,0) FROM items WHERE session=?1",
                        [id],
                        |row| row.get(0),
                    )?;
                    ensure!(
                        len >= i64::try_from(self.end)?,
                        "The source history changed."
                    );
                    // Readers between pages see the original or its preimage.
                    let reader =
                        Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_ONLY)?;
                    ("fork", Some(id), Some(reader))
                }
                Source::Native(_) => ("import", None, None),
            };
            ensure!(
                !tx.prepare(
                    "SELECT 1 FROM pending_history WHERE operation IN ('fork','import') LIMIT 1 OFFSET 3"
                )?
                .exists([])?,
                "Four threads are already being copied. Retry after one finishes."
            );
            tx.execute(
                "INSERT INTO pending_history(target,token,source,boundary,operation) VALUES(?1,?2,?3,?4,?5)",
                (&self.target.id, &token, source, self.end as i64, operation),
            )?;
            tx.commit()?;
            Ok(reader)
        };
        match begin() {
            Ok(reader) => {
                self.changes.reverse();
                Some(Job {
                    request: self,
                    token,
                    reader,
                    next: 0,
                    failure: None,
                })
            }
            Err(error) => {
                let _ = self.done.send(Err(error.to_string()));
                None
            }
        }
    }
}

impl Job {
    pub(super) fn advance(mut self, db: &mut Connection, streaming: &mut bool) -> Option<Self> {
        let result = super::writer::sync_mode(db, streaming, false).and_then(|()| self.page(db));
        match result {
            Ok(false) => return Some(self),
            Ok(true) => {
                let _ = self.request.done.send(self.failure.map_or(Ok(()), Err));
            }
            Err(error) if self.failure.is_none() => {
                self.reader = None;
                self.failure = Some(error.to_string());
                return Some(self);
            }
            Err(error) => {
                // Keep the durable marker on cleanup failure. Startup retries
                // before any readers, upload sweep or registration can run.
                tracing::warn!(%error, "could not discard incomplete fork");
                let _ = self.request.done.send(Err(self.failure.unwrap()));
            }
        }
        None
    }

    fn page(&mut self, db: &mut Connection) -> Result<bool> {
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let target = &self.request.target.id;
        // Deletion can retire an unpublished target. A retry may already
        // own the same ID, so never discard another copy's rows.
        if !tx
            .prepare_cached("SELECT 1 FROM pending_history WHERE target=?1 AND token=?2")?
            .exists((target, &self.token))?
        {
            self.failure = Some("The copy was cancelled.".into());
            return Ok(true);
        }
        if self.failure.is_some() {
            return discard(tx, target);
        }
        let end = self.request.end;
        if self.next < end {
            let (Source::Thread(source), Some(reader)) = (&self.request.source, &self.reader)
            else {
                anyhow::bail!("Missing copy source.")
            };
            // A source edit, cut or purge may have raced ahead of the
            // range copy. Skip those originals without loading their bodies.
            let mut saved = tx.prepare_cached(
                "SELECT ord FROM items WHERE session=?1 AND ord>=?2 AND ord<?3 ORDER BY ord LIMIT ?4",
            )?;
            let mut limit = end;
            let mut rows = saved.query((target, self.next as i64, end as i64, ROWS as i64))?;
            while let Some(row) = rows.next()? {
                let ord = row.get::<_, i64>(0)? as u64;
                if ord != self.next {
                    limit = ord;
                    break;
                }
                self.next += 1;
                limit = self.next;
            }
            drop(rows);
            drop(saved);
            if self.next == limit {
                tx.commit()?;
                return Ok(false);
            }
            let last = page_end(reader, source, self.next)?
                .ok_or_else(|| anyhow::anyhow!("missing fork row"))?
                .min(limit);
            // Read a single payload at a time. INSERT ... SELECT from the
            // same table would spool the entire prefix before writing it.
            let scrub = detached("coalesce(h.kind,json_extract(body,'$.kind'))");
            let mut select = reader.prepare_cached(&format!(
                "SELECT i.ord,i.seq,i.id,
                    {scrub},
                    i.point,i.at,i.parent,i.upload_ids,h.kind,h.preview,h.parts,h.octets
                 FROM item_outline h CROSS JOIN items i USING(session,ord)
                 WHERE h.session=?1 AND h.ord>=?2 AND h.ord<?3
                 AND h.seq=i.seq AND h.id=i.id ORDER BY h.ord",
            ))?;
            let mut rows = select.query((source, self.next as i64, last as i64))?;
            let mut insert = tx.prepare_cached(
                "INSERT INTO items(session,ord,seq,id,body,point,at,parent,upload_ids)
                 VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9)",
            )?;
            let mut prose = tx.prepare_cached(super::outline::PROSE)?;
            while self.next < last {
                let row = rows
                    .next()?
                    .ok_or_else(|| anyhow::anyhow!("missing fork row"))?;
                ensure!(
                    row.get::<_, i64>(0)? == self.next as i64,
                    "gap in fork history"
                );
                // An immutable prose row has no grants or native output
                // to scrub. Reuse its exact projection from the frozen view.
                if row.get::<_, Option<i64>>(11)?.is_some_and(|n| n > 65536)
                    && matches!(row.get_ref(8)?.as_str_or_null()?, Some("agent" | "thought"))
                {
                    prose.execute(params![
                        target,
                        self.next as i64,
                        row.get_ref(2)?,
                        row.get_ref(1)?,
                        row.get_ref(5)?,
                        row.get_ref(6)?,
                        row.get_ref(8)?,
                        row.get_ref(9)?,
                        row.get_ref(10)?,
                        row.get_ref(11)?,
                        row.get_ref(4)?
                    ])?;
                }
                insert.execute(params![
                    target,
                    self.next as i64,
                    row.get_ref(1)?,
                    row.get_ref(2)?,
                    row.get_ref(3)?,
                    row.get_ref(4)?,
                    row.get_ref(5)?,
                    row.get_ref(6)?,
                    row.get_ref(7)?,
                ])?;
                self.next += 1;
            }
        } else {
            let mut bytes = 0;
            for _ in 0..ROWS {
                let Some(item) = self.request.changes.last() else {
                    break;
                };
                let size = crate::session::json_bytes(item);
                if bytes > 0 && size > BYTES.saturating_sub(bytes) {
                    break;
                }
                bytes += size;
                put_item(&tx, target, item)?;
                if let Source::Native(points) = &mut self.request.source {
                    if let Some(point) = points.remove(&item.ord) {
                        super::put_point(&tx, target, item.ord, &point)?;
                    }
                }
                self.request.changes.pop();
            }
        }
        let complete = self.next == end && self.request.changes.is_empty();
        if complete {
            if let Source::Native(points) = &self.request.source {
                ensure!(points.is_empty(), "Missing imported checkpoint.");
                if let Some(id) = &self.request.meta.cli_session {
                    // Claim only the CLI's verified, independent copy. Never
                    // take ownership of an original or another writer's run.
                    ensure!(
                        tx.execute(
                            "INSERT OR IGNORE INTO started(cli_session)
                         SELECT ?1 WHERE NOT EXISTS (SELECT 1 FROM sessions WHERE cli_session=?1)",
                            [id],
                        )? == 1,
                        "The CLI did not create an independent copy."
                    );
                }
            }
            tx.execute("DELETE FROM pending_history WHERE target=?1", [target])?;
            put_meta(&tx, target, &self.request.meta)?;
            if let Some((enrollment, request)) = &self.request.target.receipt {
                tx.execute(
                    "INSERT INTO unlisted_copies(target,request,enrollment) VALUES(?1,?2,?3)",
                    (target, request, &**enrollment),
                )?;
            }
        }
        tx.commit()?;
        Ok(complete)
    }
}

// Discard only explicitly marked targets. Ordinary sessions can have rows
// without metadata, for example after a streamed write or an old import.
pub(super) fn recover(db: &mut Connection) -> Result<()> {
    while let Some(id) = db
        .query_row(
            "SELECT target FROM pending_history WHERE operation IN ('fork','import') LIMIT 1",
            [],
            |r| r.get::<_, String>(0),
        )
        .optional()?
    {
        while !discard(
            db.transaction_with_behavior(TransactionBehavior::Immediate)?,
            &id,
        )? {}
    }
    Ok(())
}

fn discard(tx: Transaction<'_>, target: &str) -> Result<bool> {
    ensure!(
        !tx.prepare("SELECT 1 FROM sessions WHERE id=?1")?
            .exists([target])?,
        "incomplete fork has published metadata"
    );
    tx.execute(
        "UPDATE pending_history SET source=NULL WHERE target=?1 AND source IS NOT NULL",
        [target],
    )?;
    let end = page_end(&tx, target, 0)?;
    if let Some(end) = end {
        tx.execute(
            "DELETE FROM items WHERE session=?1 AND ord<?2",
            (target, end as i64),
        )?;
    } else {
        tx.execute("DELETE FROM pending_history WHERE target=?1", [target])?;
    }
    tx.commit()?;
    Ok(end.is_none())
}

#[cfg(test)]
mod tests;

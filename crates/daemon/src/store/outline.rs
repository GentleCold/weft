//! Keep conversation metadata and panel indexes separate from large payloads.

use std::collections::{BTreeSet, VecDeque};
use std::ops::Bound::{Excluded, Unbounded};
use std::path::Path;
use std::sync::{Arc, Mutex, Weak};
use std::time::Duration;

use anyhow::Result;
use rusqlite::ErrorCode::{DatabaseBusy, DatabaseLocked};
use rusqlite::{params, Connection, TransactionBehavior};
use tokio::sync::watch;
use weft_proto::{Item, ItemBody};

use super::related;

// A narrow projection lets a cold open skip payload pages. An expression
// index on a WITHOUT ROWID table still looks up every primary record in
// SQLite. Maintain this outline in the same transaction, including copies,
// imports and cuts. Pending operations and replies need the original body.
pub(super) const CATEGORY: &str = "CASE WHEN json_valid(body) THEN json_extract(body,'$.kind') END";
const HEAD: &str = "CASE category
    WHEN 'agent' THEN CASE WHEN json_extract(body,'$.done') THEN 'agent' END
    WHEN 'thought' THEN CASE WHEN json_extract(body,'$.done') THEN 'thought' END
    WHEN 'tool' THEN CASE WHEN json_extract(body,'$.status') IN ('done','failed','inactive') THEN 'tool' END
    WHEN 'user' THEN CASE WHEN NOT coalesce(json_extract(body,'$.active'),0)
        AND json_extract(body,'$.reply_to') IS NULL AND json_extract(body,'$.route') IS NULL
        AND coalesce(json_array_length(body,'$.attachments'),0)=0
        AND coalesce(json_array_length(body,'$.references'),0)=0
        THEN 'user' END
    END";

// Recovery is independent of the client panels. A turn can also be
// active (2), answer an earlier question (4), own a live reference (8)
// or need its upload paths checked (16).
// Keep unknown rows as recovery candidates until the backfill reaches them.
// Only rows with a NULL kind need the recovery check.
const ACTIVITY: &str = "CASE category
    WHEN 'user' THEN (parent IS NULL AND coalesce(json_extract(body,'$.route.mode'),'')!='steer')
        + 2 * coalesce(json_extract(body,'$.active'),0)
        + 4 * (json_extract(body,'$.reply_to') IS NOT NULL)
        + 8 * (coalesce(json_array_length(body,'$.references'),0)>0)
        + 16 * (coalesce(body->'$.attachments','[]')!='[]')
    WHEN 'notice' THEN 0
    WHEN 'plan' THEN 0
    WHEN 'permission' THEN 2 * (json_extract(body,'$.chosen') IS NULL)
    WHEN 'question' THEN 2 * (json_type(body,'$.answers') IS NULL OR json_type(body,'$.answers')='null')
    WHEN 'dispatch' THEN 2 * (json_extract(body,'$.status') IN ('sending','queued','steering','unconfirmed'))
    WHEN 'compaction' THEN 2 * (json_extract(body,'$.status')='running')
    ELSE CASE WHEN category IS NULL THEN 18 ELSE 2 END END";

pub(super) const TURN: &str = "parent IS NULL AND (kind='user' OR activity & 1 != 0)";
pub(super) const RECOVER: &str = "kind IS NULL AND (activity IS NULL OR activity & 2 != 0)";
pub(super) const LINKS: &str = "kind IS NULL AND (activity IS NULL OR activity & 12 != 0)";

// NULL skips a row. An empty string points at a bounded original. Only
// unusually large replies need a stored excerpt, never a shortened prompt.
const PREVIEW: &str = "CASE WHEN parent IS NULL THEN CASE
    WHEN category IN ('agent','notice') THEN
        CASE WHEN octet_length(body) <= 65536 THEN ''
             ELSE json_set(body, '$.text', substr(json_extract(body,'$.text'),1,1400) || '…') END
    WHEN octet_length(body) <= 7168 AND category IN ('user','dispatch') THEN ''
    END END";

fn schema(conn: &mut Connection) -> Result<()> {
    let exists = conn.table_exists(None, "item_outline")?;
    if exists
        && conn
            .prepare("SELECT 1 FROM pragma_table_info('item_outline') WHERE name='activity'")?
            .exists([])?
    {
        return Ok(());
    }
    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let parts = related::PARTS;
    if exists {
        // Keep the existing outline readable. Backfill only the new
        // panel flags and lengths, without rebuilding historical excerpts.
        tx.execute_batch(
            "ALTER TABLE item_outline ADD COLUMN parts INTEGER NOT NULL DEFAULT 0;
             ALTER TABLE item_outline ADD COLUMN octets INTEGER;
             ALTER TABLE item_outline ADD COLUMN activity INTEGER;
             CREATE TABLE pending_panels (
                session TEXT PRIMARY KEY, last INTEGER NOT NULL
             ) WITHOUT ROWID;
             DROP TRIGGER IF EXISTS outline_insert;
             DROP TRIGGER IF EXISTS outline_update;",
        )?;
    } else {
        // OFFSET prevents subquery flattening. Stream one row at a time and
        // validate its JSON once across the three projections.
        tx.execute_batch(&format!(
            "CREATE TABLE item_outline (
                session TEXT NOT NULL, ord INTEGER NOT NULL, id TEXT NOT NULL,
                seq INTEGER NOT NULL, at INTEGER NOT NULL, parent TEXT, point TEXT,
                kind TEXT, preview TEXT, parts INTEGER NOT NULL, octets INTEGER,
                activity INTEGER, PRIMARY KEY(session,ord)
             ) WITHOUT ROWID;
             INSERT INTO item_outline SELECT session,ord,id,seq,at,parent,point,{HEAD},{PREVIEW},{parts},octet_length(body),{ACTIVITY}
                FROM (SELECT *,{CATEGORY} AS category FROM items LIMIT -1 OFFSET 0);
             CREATE INDEX recent_messages ON item_outline(session,ord) WHERE preview IS NOT NULL;
             CREATE TRIGGER outline_delete AFTER DELETE ON items BEGIN
                DELETE FROM item_outline WHERE session=old.session AND ord=old.ord;
             END;
             CREATE TRIGGER outline_point AFTER UPDATE OF point ON items BEGIN
                UPDATE item_outline SET point=new.point WHERE session=new.session AND ord=new.ord;
             END;"
        ))?;
    }
    tx.execute_batch(
        &format!("CREATE INDEX message_position ON item_outline(session,id);
         CREATE INDEX related_items ON item_outline(session,ord,parts) WHERE parts & 7 != 0;
         CREATE INDEX session_rows ON item_outline(session,ord,id,seq,kind,point,at,parent);
         CREATE INDEX completed_replies ON item_outline(session,ord,seq) WHERE parent IS NULL AND kind='agent';
         CREATE INDEX turn_starts ON item_outline(session,ord) WHERE {TURN};
         CREATE INDEX recovery_items ON item_outline(session,ord) WHERE {RECOVER};
         CREATE INDEX linked_items ON item_outline(session,ord) WHERE {LINKS};"),
    )?;
    if exists {
        tx.execute_batch(
            "INSERT INTO pending_panels
             SELECT session,max(ord) FROM item_outline INDEXED BY message_position GROUP BY session;"
        )?;
    }
    let category = CATEGORY.replace("body", "new.body");
    for (op, event) in [("insert", "INSERT"), ("update", "UPDATE OF seq,body")] {
        // A same-version rewrite (e.g. a restored file path) must always
        // recompute the index, even if the new body has the same length.
        let rewrite = if op == "update" {
            "old.seq=new.seq OR"
        } else {
            ""
        };
        tx.execute_batch(&format!(
            "CREATE TRIGGER outline_{op} AFTER {event} ON items
             WHEN octet_length(new.body)<=65536 OR {rewrite} NOT EXISTS (
                SELECT 1 FROM item_outline WHERE session=new.session AND ord=new.ord
                AND id=new.id AND seq=new.seq AND octets=octet_length(new.body)
             ) BEGIN
                 INSERT INTO item_outline SELECT
                    new.session,new.ord,new.id,new.seq,new.at,parent,new.point,{HEAD},{PREVIEW},{parts},octet_length(body),{ACTIVITY}
                 FROM (SELECT new.body AS body,new.parent AS parent,{category} AS category) WHERE true
                 ON CONFLICT(session,ord) DO UPDATE SET seq=new.seq, point=new.point,
                    id=new.id, at=new.at, parent=new.parent, parts=excluded.parts,
                    kind=excluded.kind, preview=excluded.preview, octets=excluded.octets, activity=excluded.activity;
             END;"
        ))?;
    }
    tx.commit()?;
    Ok(())
}

pub(super) const PROSE: &str =
    "INSERT INTO item_outline(session,ord,id,seq,at,parent,kind,preview,parts,octets,activity,point)
     VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,2,?11)
     ON CONFLICT(session,ord) DO UPDATE SET seq=excluded.seq,kind=excluded.kind,
        preview=excluded.preview,parts=excluded.parts,octets=excluded.octets,activity=2
     WHERE id=excluded.id";

// The writer already has typed text. Re-parsing a long escaped JSON
// string several times in a trigger can allocate many times its size.
// Prime just this exact version in the same transaction as the payload.
// Staging databases have no outline until installation.
pub(super) fn prepare_prose(db: &Connection, id: &str, item: &Item, bytes: usize) -> Result<()> {
    if bytes <= 65536 {
        return Ok(());
    }
    let (kind, preview, files) = match &item.body {
        ItemBody::Agent { text, done } => {
            let files = text.contains("](")
                || text.contains("]:")
                || text.contains("<file://")
                || text
                    .as_bytes()
                    .windows(7)
                    .any(|w| w.eq_ignore_ascii_case(b"mermaid"));
            (
                done.then_some("agent"),
                item.parent.is_none().then(|| ItemBody::Agent {
                    text: crate::agent::clip(text, 1400),
                    done: *done,
                }),
                files,
            )
        }
        ItemBody::Thought { done, .. } => (done.then_some("thought"), None, false),
        _ => return Ok(()),
    };
    if !db.table_exists(None, "item_outline")? {
        return Ok(());
    }
    let preview = preview
        .map(|body| serde_json::to_string(&body))
        .transpose()?;
    db.prepare_cached(PROSE)?.execute(params![
        id,
        item.ord as i64,
        item.id,
        item.seq as i64,
        item.at as i64,
        item.parent,
        kind,
        preview,
        files,
        bytes as i64,
        rusqlite::types::Null
    ])?;
    Ok(())
}

// A maximum ordinal alone cannot expose an interior gap. Maintain one
// counter per non-empty history. Updating a row changes neither trigger.
fn counts(db: &mut Connection) -> Result<()> {
    if db.table_exists(None, "thread_counts")? {
        return Ok(());
    }
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    tx.execute_batch(
        "CREATE TABLE thread_counts (
            session TEXT PRIMARY KEY, rows INTEGER NOT NULL CHECK(rows>0)
         ) WITHOUT ROWID;
         INSERT INTO thread_counts
            SELECT session,count(ord) FROM item_outline INDEXED BY message_position GROUP BY session;
         CREATE TRIGGER count_insert AFTER INSERT ON item_outline BEGIN
            INSERT INTO thread_counts VALUES (new.session,1)
            ON CONFLICT(session) DO UPDATE SET rows=rows+1;
         END;
         CREATE TRIGGER count_delete AFTER DELETE ON item_outline BEGIN
            DELETE FROM thread_counts WHERE session=old.session AND rows=1;
            UPDATE thread_counts SET rows=rows-1 WHERE session=old.session;
         END;"
    )?;
    tx.commit()?;
    Ok(())
}

#[derive(Default)]
struct Progress {
    pending: BTreeSet<String>,
    failed: BTreeSet<String>,
    priority: Mutex<VecDeque<Weak<str>>>,
}

impl Progress {
    // One priority slot per thread. Its last active reader owns it,
    // including when a request times out or the panel closes early.
    fn request(&self, session: &str) -> Option<Arc<str>> {
        if !self.pending.contains(session) {
            return None;
        }
        let mut queue = self.priority.lock().unwrap();
        if let Some(active) = queue
            .iter()
            .filter_map(Weak::upgrade)
            .find(|id| &**id == session)
        {
            return Some(active);
        }
        let ticket: Arc<str> = session.into();
        queue.push_back(Arc::downgrade(&ticket));
        Some(ticket)
    }

    // Alternate visible panels at page boundaries. When none are open,
    // rotate through all remaining threads, newest pages first.
    fn next(&self, after: &str) -> Option<String> {
        let mut queue = self.priority.lock().unwrap();
        queue.retain(|entry| entry.strong_count() > 0);
        if queue.len() > 1 && queue[0].upgrade().as_deref() == Some(after) {
            queue.rotate_left(1);
        }
        if let Some(id) = queue
            .iter()
            .filter_map(Weak::upgrade)
            .find(|id| self.pending.contains(&**id))
        {
            return Some(id.to_string());
        }
        self.pending
            .range::<str, _>((Excluded(after), Unbounded))
            .next()
            .or_else(|| self.pending.first())
            .cloned()
    }
}

/// Only a panel that still needs old rows waits. A request for a
/// specific thread takes precedence over indexing the rest of the disk.
#[derive(Clone)]
pub(super) struct Panels {
    progress: watch::Receiver<Progress>,
}

impl Panels {
    pub(super) async fn wait(&self, session: &str) -> Result<()> {
        const RETRY: &str = "Could not index this thread. Restart the daemon to retry.";
        let mut progress = self.progress.clone();
        let _ticket = progress.borrow().request(session);
        let state = progress
            .wait_for(|state| !state.pending.contains(session))
            .await
            .map_err(|_| anyhow::anyhow!(RETRY))?;
        anyhow::ensure!(!state.failed.contains(session), RETRY);
        Ok(())
    }
}

#[cfg(test)]
pub(super) fn start(db: &mut Connection, path: &Path) -> Result<Panels> {
    install(db)?;
    resume(db, path)
}

pub(super) fn install(db: &mut Connection) -> Result<()> {
    schema(db)?;
    super::text::revisions(db)?;
    counts(db)?;
    super::upload_refs::install(db)?;
    db.execute_batch(
        "CREATE INDEX IF NOT EXISTS prompt_items ON item_outline(session,ord) WHERE parts & 8 != 0;
         CREATE INDEX IF NOT EXISTS search_messages ON item_outline(at DESC,session,ord,id)
         WHERE parent IS NULL AND (kind IS NULL OR kind IN ('user','agent'));",
    )?;
    Ok(())
}

pub(super) fn resume(db: &Connection, path: &Path) -> Result<Panels> {
    let mut state = Progress::default();
    if db.table_exists(None, "pending_panels")? {
        let mut query = db.prepare("SELECT session FROM pending_panels")?;
        state.pending = query
            .query_map([], |r| r.get(0))?
            .collect::<rusqlite::Result<_>>()?;
    }
    let (sender, progress) = watch::channel(state);
    if !progress.borrow().pending.is_empty() {
        let path = path.to_owned();
        std::thread::Builder::new()
            .name("weftd-panels".into())
            .spawn(move || {
                if let Err(error) = backfill(&path, sender) {
                    tracing::warn!("could not index panels: {error}");
                }
            })?;
    }
    Ok(Panels { progress })
}

fn backfill(path: &Path, progress: watch::Sender<Progress>) -> Result<()> {
    let mut db = Connection::open(path)?;
    db.busy_timeout(Duration::from_secs(5))?;
    index_pending(&progress, |id| fill_page(&mut db, id));
    Ok(())
}

fn index_pending(
    progress: &watch::Sender<Progress>,
    mut fill: impl FnMut(&str) -> rusqlite::Result<bool>,
) {
    let mut delay = 50;
    let mut after = String::new();
    while !progress.is_closed() {
        let Some(id) = progress.borrow().next(&after) else {
            break;
        };
        let result = fill(&id);
        if let Err(error) = &result {
            if matches!(
                error.sqlite_error_code(),
                Some(DatabaseBusy | DatabaseLocked)
            ) {
                // A writer can outlast the SQLite timeout. Keep the cursor
                // and queue intact, and recheck priority after backing off.
                std::thread::sleep(Duration::from_millis(delay));
                delay = (delay * 2).min(800);
                continue;
            }
            tracing::warn!("could not index thread panels: {error}");
        }
        delay = 50;
        after.clone_from(&id);
        if matches!(result, Ok(false)) {
            continue;
        }
        // Retire failures only in memory. The last committed cursor
        // remains in pending_panels for the next daemon start.
        progress.send_modify(|state| {
            state.pending.remove(&id);
            if result.is_err() {
                state.failed.insert(id);
            }
        });
    }
}

// Parse original bodies outside the write transaction. Newer revisions
// are maintained by triggers. A cut, replacement, or crash between the
// read and the commit can never attach flags to a different message.
fn fill_page(db: &mut Connection, id: &str) -> rusqlite::Result<bool> {
    let last: i64 = db.query_row(
        "SELECT last FROM pending_panels WHERE session=?1",
        [id],
        |row| row.get(0),
    )?;
    let mut used = 0;
    let mut flags = Vec::new();
    {
        // Stream bodies in primary key order. Looking up each large
        // payload from the smaller outline would seek through overflow
        // pages repeatedly. Only old unclassified rows need JSON kind.
        let mut stmt = db.prepare_cached(&format!(
            "SELECT ord,id,seq,{},octet_length(body),{ACTIVITY} FROM (
                 SELECT ord,id,seq,parent,body,coalesce((
                     SELECT h.kind FROM item_outline h WHERE h.session=items.session AND h.ord=items.ord
                 ),{CATEGORY}) AS category FROM items
                 WHERE session=?1 AND ord<=?2 ORDER BY ord DESC LIMIT 128 OFFSET 0
             )",
            related::PARTS
        ))?;
        let mut rows = stmt.query((id, last))?;
        while let Some(row) = rows.next()? {
            let bytes: u32 = row.get(4)?;
            flags.push((
                row.get::<_, i64>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, i64>(2)?,
                row.get::<_, i64>(3)?,
                bytes,
                row.get::<_, i64>(5)?,
            ));
            used += bytes as usize;
            if used >= super::maintenance::BYTES {
                break;
            }
        }
    }
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let more = flags.last().filter(|row| row.0 > 0).map(|row| row.0 - 1);
    if !flags.is_empty() {
        let mut update = tx.prepare_cached(
            "UPDATE item_outline SET parts=?5,octets=?6,activity=?7 WHERE session=?1 AND ord=?2 AND id=?3 AND seq=?4",
        )?;
        for (ord, message, seq, parts, bytes, activity) in flags {
            update.execute((id, ord, message, seq, parts, bytes, activity))?;
        }
    }
    if let Some(ord) = more {
        tx.execute(
            "UPDATE pending_panels SET last=?2 WHERE session=?1",
            (id, ord),
        )?;
    } else {
        tx.execute("DELETE FROM pending_panels WHERE session=?1", [id])?;
    }
    tx.commit()?;
    Ok(more.is_none())
}

#[cfg(test)]
mod tests;

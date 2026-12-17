//! Keep conversation metadata and panel indexes separate from large payloads.

use anyhow::Result;
use rusqlite::{params, Connection, TransactionBehavior};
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
    if conn.table_exists(None, "item_outline")? {
        conn.prepare("SELECT parts,octets,activity FROM item_outline LIMIT 0")?;
        return Ok(());
    }
    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
    anyhow::ensure!(
        !tx.prepare("SELECT 1 FROM items")?.exists([])?,
        "missing message index"
    );
    let parts = related::PARTS;
    tx.execute_batch(&format!(
        "CREATE TABLE item_outline (
            session TEXT NOT NULL, ord INTEGER NOT NULL, id TEXT NOT NULL,
            seq INTEGER NOT NULL, at INTEGER NOT NULL, parent TEXT, point TEXT,
            kind TEXT, preview TEXT, parts INTEGER NOT NULL, octets INTEGER NOT NULL,
            activity INTEGER, PRIMARY KEY(session,ord)
         ) WITHOUT ROWID;
         CREATE INDEX recent_messages ON item_outline(session,ord) WHERE preview IS NOT NULL;
         CREATE INDEX message_position ON item_outline(session,id);
         CREATE INDEX related_items ON item_outline(session,ord,parts) WHERE parts & 7 != 0;
         CREATE INDEX session_rows ON item_outline(session,ord,id,seq,kind,point,at,parent);
         CREATE INDEX completed_replies ON item_outline(session,ord,seq) WHERE parent IS NULL AND kind='agent';
         CREATE INDEX turn_starts ON item_outline(session,ord) WHERE {TURN};
         CREATE INDEX recovery_items ON item_outline(session,ord) WHERE {RECOVER};
         CREATE INDEX linked_items ON item_outline(session,ord) WHERE {LINKS};
         CREATE TRIGGER outline_delete AFTER DELETE ON items BEGIN
            DELETE FROM item_outline WHERE session=old.session AND ord=old.ord;
         END;
         CREATE TRIGGER outline_point AFTER UPDATE OF point ON items BEGIN
            UPDATE item_outline SET point=new.point WHERE session=new.session AND ord=new.ord;
         END;"
    ))?;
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

#[cfg(test)]
mod tests;

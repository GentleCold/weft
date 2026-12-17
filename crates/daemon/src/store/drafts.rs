//! A draft changes with typing. Keeping it on its own pages avoids copying
//! a large queue or timeline into the WAL on each edit.
use super::{Connection, Meta, Transaction};
use rusqlite::params;

pub(super) fn schema(db: &Connection) -> anyhow::Result<()> {
    if db.table_exists(None, "drafts")? {
        return Ok(());
    }
    let tx = db.unchecked_transaction()?;
    tx.execute_batch(
        "CREATE TABLE drafts (
            id TEXT PRIMARY KEY, draft TEXT NOT NULL, draft_files TEXT NOT NULL, draft_origin TEXT NOT NULL
         ) WITHOUT ROWID;
         CREATE TRIGGER delete_draft AFTER DELETE ON sessions BEGIN
             DELETE FROM drafts WHERE id=old.id;
         END;",
    )?;

    if tx
        .prepare("SELECT 1 FROM pragma_table_info('sessions') WHERE name='draft'")?
        .exists([])?
    {
        // Give each queued payload a stable revision once. Preserve its
        // fields and order when withdrawing a neighbour on another device.
        tx.execute_batch(
            "INSERT INTO drafts(id,draft,draft_files,draft_origin)
             SELECT id,draft,draft_files,draft_origin FROM sessions
             WHERE draft!='' OR draft_files!='[]' OR draft_origin!='';
             ALTER TABLE sessions DROP COLUMN draft;
             ALTER TABLE sessions DROP COLUMN draft_files;
             ALTER TABLE sessions DROP COLUMN draft_origin;
             UPDATE sessions SET queue=(
                 SELECT json_group_array(json_set(value,'$.revision',
                     coalesce(nullif(value->>'$.revision',''),lower(hex(randomblob(16))))) ORDER BY key)
                 FROM json_each(sessions.queue)
             ) WHERE queue!='[]' AND CASE WHEN json_valid(queue)
                 THEN json_type(queue)='array'
                 AND NOT EXISTS (SELECT 1 FROM json_each(sessions.queue) WHERE type!='object') END;",
        )?;
    }
    tx.commit()?;
    Ok(())
}

/// A live CLI control writes a new draft revision alongside its notice
/// without cloning the queue or serializing the timeline.
pub(super) fn consume(tx: &Transaction, id: &str, revision: &str) -> anyhow::Result<()> {
    put(tx, id, "", "[]", revision)
}

pub(super) fn save(tx: &Transaction, id: &str, meta: &Meta) -> anyhow::Result<()> {
    // Even an empty draft keeps its revision to reject stale edits.
    let revision = &meta.draft_origin;
    if meta.draft_files.is_empty() {
        if meta.draft.is_empty() && revision.is_empty() {
            tx.prepare_cached("DELETE FROM drafts WHERE id=?1")?
                .execute([id])?;
            return Ok(());
        }
        return put(tx, id, &meta.draft, "[]", revision);
    }
    // A revision names one immutable edit. Metadata-only writes can keep
    // large attachment lists in place without re-encoding them.
    if !revision.is_empty()
        && tx
            .prepare_cached("SELECT 1 FROM drafts WHERE id=?1 AND draft_origin=?2")?
            .exists(params![id, revision])?
    {
        return Ok(());
    }
    put(
        tx,
        id,
        &meta.draft,
        &serde_json::to_string(&meta.draft_files)?,
        revision,
    )
}

fn put(tx: &Transaction, id: &str, text: &str, files: &str, revision: &str) -> anyhow::Result<()> {
    tx.prepare_cached(
        "INSERT INTO drafts(id,draft,draft_files,draft_origin) VALUES (?1,?2,?3,?4)
         ON CONFLICT(id) DO UPDATE SET draft=?2,draft_files=?3,draft_origin=?4
         WHERE draft_origin!=?4 OR draft!=?2 OR draft_files!=?3",
    )?
    .execute(params![id, text, files, revision])?;
    Ok(())
}

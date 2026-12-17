//! A draft changes with typing. Keeping it on its own pages avoids copying
//! a large queue or timeline into the WAL on each edit.
use super::{Connection, Meta, Transaction};
use rusqlite::params;

pub(super) fn schema(db: &Connection) -> anyhow::Result<()> {
    db.execute_batch(
        "CREATE TABLE IF NOT EXISTS drafts (
            id TEXT PRIMARY KEY, draft TEXT NOT NULL, draft_files TEXT NOT NULL, draft_origin TEXT NOT NULL
         ) WITHOUT ROWID;
         CREATE TRIGGER IF NOT EXISTS delete_draft AFTER DELETE ON sessions BEGIN
             DELETE FROM drafts WHERE id=old.id;
         END;",
    )?;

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

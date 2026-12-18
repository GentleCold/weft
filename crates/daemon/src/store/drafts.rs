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

// Install separately from transcript tables. A consumed key is a receipt:
// an offline device retrying an acknowledged save cannot resurrect it.
pub(super) fn stash_schema(db: &Connection) -> anyhow::Result<()> {
    db.execute_batch(
        "CREATE TABLE IF NOT EXISTS stashes (
            slot INTEGER PRIMARY KEY, session TEXT NOT NULL, key TEXT NOT NULL,
            at INTEGER NOT NULL, text TEXT NOT NULL, files TEXT NOT NULL, UNIQUE(session,key)
         );
         CREATE INDEX IF NOT EXISTS active_stashes ON stashes(session,slot) WHERE at>0;
         CREATE TRIGGER IF NOT EXISTS delete_stashes AFTER DELETE ON sessions BEGIN
            DELETE FROM stashes WHERE session=old.id;
         END;",
    )?;
    Ok(())
}

impl super::Store {
    pub async fn stashes(&self, id: String) -> anyhow::Result<Vec<weft_proto::StashPreview>> {
        self.read(move |db| {
            let mut stmt = db.prepare(
                "SELECT key,at,substr(text,1,300),json_array_length(files) FROM stashes
                 WHERE session=?1 AND at>0 ORDER BY slot DESC",
            )?;
            let rows = stmt.query_map([id], |r| {
                Ok(weft_proto::StashPreview {
                    key: r.get(0)?,
                    at: r.get::<_, i64>(1)? as u64,
                    text: r.get(2)?,
                    files: r.get(3)?,
                })
            })?;
            Ok(rows.collect::<rusqlite::Result<_>>()?)
        })
        .await
    }

    pub async fn stashed(
        &self,
        id: String,
        key: String,
    ) -> anyhow::Result<(String, Vec<weft_proto::Attachment>)> {
        self.read(move |db| {
            Ok(db.query_row(
                "SELECT text,files FROM stashes WHERE session=?1 AND key=?2 AND at>0",
                (id, key),
                |r| Ok((r.get(0)?, super::json_field(r, 1)?)),
            )?)
        })
        .await
    }
}

pub(super) fn stash(
    tx: &Transaction,
    id: &str,
    key: &str,
    meta: &Meta,
    saving: bool,
) -> anyhow::Result<bool> {
    if saving {
        if tx
            .prepare_cached("SELECT 1 FROM stashes WHERE session=?1 AND key=?2")?
            .exists((id, key))?
        {
            return Ok(true);
        }
        if tx
            .prepare_cached("SELECT 1 FROM stashes WHERE session=?1 AND at>0 LIMIT 1 OFFSET 63")?
            .exists([id])?
        {
            return Ok(false);
        }
        tx.execute("INSERT OR IGNORE INTO sessions(id) VALUES (?1)", [id])?;
        tx.execute(
            "INSERT INTO stashes(session,key,at,text,files) VALUES (?1,?2,?3,?4,?5)",
            params![
                id,
                key,
                weft_proto::now_ms() as i64,
                meta.draft,
                serde_json::to_string(&meta.draft_files)?
            ],
        )?;
    } else if meta.draft_origin.is_empty() {
        // A client can discard an entry while its original save is still
        // in flight. A late delivery must not undo that deletion.
        tx.execute("INSERT OR IGNORE INTO sessions(id) VALUES (?1)", [id])?;
        tx.execute(
            "INSERT INTO stashes(session,key,at,text,files) VALUES (?1,?2,0,'','[]')
             ON CONFLICT(session,key) DO UPDATE SET at=0,text='',files='[]'",
            (id, key),
        )?;
    } else {
        if tx.execute(
            "UPDATE stashes SET at=0,text='',files='[]' WHERE session=?1 AND key=?2 AND at>0",
            (id, key),
        )? == 0
        {
            return Ok(false);
        }
        save(tx, id, meta)?;
    }
    Ok(true)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::store::{attachments, initialize, read_meta};

    #[test]
    fn pop_and_retire_are_one_write_even_on_retry() -> anyhow::Result<()> {
        let mut db = Connection::open_in_memory()?;
        initialize(&mut db)?;
        let draft = Meta {
            draft: "a draft [one]".into(),
            draft_origin: "r1".into(),
            draft_files: serde_json::from_str(
                r#"[{"path":"/one","name":"one","mime":"text/plain","size":1,"marker":"[one]"}]"#,
            )?,
            ..Meta::default()
        };
        let tx = db.transaction()?;
        assert!(stash(&tx, "a", "late", &Meta::default(), false)?);
        assert!(stash(&tx, "a", "late", &draft, true)?);
        assert!(!stash(&tx, "a", "late", &draft, false)?);
        assert!(attachments(&tx, Some("a"))?.is_empty());
        assert!(stash(&tx, "a", "k", &draft, true)?);
        assert!(stash(&tx, "a", "k", &draft, true)?);
        assert!(attachments(&tx, Some("a"))?.contains("/one"));
        assert!(!stash(&tx, "b", "k", &draft, false)?);
        tx.commit()?;
        let tx = db.transaction()?;
        assert!(stash(&tx, "a", "k", &draft, false)?);
        tx.rollback()?;
        let tx = db.transaction()?;
        assert_eq!(read_meta(&tx, "a")?.draft, "");
        assert!(stash(&tx, "a", "k", &draft, false)?);
        assert_eq!(read_meta(&tx, "a")?.draft, draft.draft);
        assert!(attachments(&tx, Some("a"))?.contains("/one"));
        assert!(stash(&tx, "a", "k", &draft, true)?);
        assert!(!stash(&tx, "a", "k", &draft, false)?);
        consume(&tx, "a", "r2")?;
        assert!(attachments(&tx, Some("a"))?.is_empty());
        tx.execute("DELETE FROM sessions WHERE id='a'", [])?;
        assert!(!tx.prepare("SELECT 1 FROM stashes")?.exists([])?);
        Ok(())
    }
}

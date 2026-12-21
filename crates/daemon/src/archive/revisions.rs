//! Read and restore the inert revision records in version 3 full backups.
//! This format is private to the archive. No live command can submit a revision.
use anyhow::{ensure, Result};
use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};

#[derive(Serialize, Deserialize)]
struct Change {
    base: u32,
    start: u32,
    remove: u32,
    insert: String,
    source: Option<String>,
}

const MAX_TEXT: usize = 1 << 20;
const MAX_VERSIONS: u32 = 8192;

fn byte(text: &str, index: u32) -> Result<usize> {
    let mut chars = text.char_indices();
    for _ in 0..index {
        ensure!(chars.next().is_some(), "invalid note range");
    }
    Ok(chars.offset())
}

fn replace(text: &mut String, change: &Change) -> Result<()> {
    ensure!(
        change.insert.len() <= MAX_TEXT && !change.insert.contains('\0'),
        "note_too_large"
    );
    let start = byte(text, change.start)?;
    let end = start + byte(&text[start..], change.remove)?;
    ensure!(
        text.len() - (end - start) + change.insert.len() <= MAX_TEXT,
        "note_too_large"
    );
    text.replace_range(start..end, &change.insert);
    Ok(())
}

#[derive(Serialize, Deserialize)]
pub(super) struct Revision {
    at: u64,
    edit: Change,
}

impl Revision {
    pub(super) fn install(self, db: &Connection, id: &str) -> Result<()> {
        let at = i64::try_from(self.at)?;
        let change = self.edit;
        let (version, mut text): (u32, String) = db
            .query_row(
                "SELECT version,body FROM notes WHERE session=?1",
                [id],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .optional()?
            .unwrap_or_default();
        ensure!(version == change.base, "invalid revision sequence");
        ensure!(change.base < MAX_VERSIONS, "note_limit");
        ensure!(
            change
                .source
                .as_ref()
                .is_none_or(|s| !s.is_empty() && s.len() <= 512),
            "invalid source"
        );
        replace(&mut text, &change)?;
        let title: String = text
            .lines()
            .map(|line| line.trim_matches([' ', '#', '\t']))
            .find(|line| !line.is_empty())
            .unwrap_or("")
            .chars()
            .take(96)
            .collect();
        db.execute(
            "INSERT INTO note_edits(session,version,at,start,removed,inserted,source)
        VALUES(?1,?2,?3,?4,?5,?6,?7)",
            params![
                id,
                change.base + 1,
                at,
                change.start,
                change.remove,
                change.insert,
                change.source
            ],
        )?;
        db.execute(
            "INSERT INTO notes(session,version,at,title,projects,body)
        VALUES(?1,?2,?3,?4,'[]',?5) ON CONFLICT(session) DO UPDATE SET
        version=excluded.version, at=excluded.at, title=excluded.title,
        projects=excluded.projects, body=excluded.body",
            params![id, change.base + 1, at, title, text],
        )?;
        Ok(())
    }
}
pub(super) fn pack(
    db: &Connection,
    id: &str,
    mut take: impl FnMut(Revision) -> Result<()>,
) -> Result<()> {
    let Some(through) = db
        .query_row("SELECT version FROM notes WHERE session=?1", [id], |row| {
            row.get::<_, u32>(0)
        })
        .optional()?
    else {
        return Ok(());
    };
    let mut count = 0;
    let mut stmt = db.prepare(
        "SELECT version,at,start,removed,inserted,source FROM note_edits
         WHERE session=?1 AND version <= ?2 ORDER BY version",
    )?;
    let mut rows = stmt.query(params![id, through])?;
    while let Some(row) = rows.next()? {
        let version = row.get::<_, u32>(0)?;
        count += 1;
        ensure!(version == count, "incomplete revision history");
        take(Revision {
            at: row.get::<_, i64>(1)? as u64,
            edit: Change {
                base: version - 1,
                start: row.get(2)?,
                remove: row.get(3)?,
                insert: row.get(4)?,
                source: row.get(5)?,
            },
        })?;
    }
    ensure!(count == through, "incomplete revision history");
    Ok(())
}

#[test]
fn recover_existing_revisions_in_order() -> Result<()> {
    let db = Connection::open_in_memory()?;
    crate::store::schema(&db)?;
    let row = |base, start, remove, insert: &str| -> Revision {
        Revision {
            at: 1,
            edit: Change {
                base,
                start,
                remove,
                insert: insert.into(),
                source: None,
            },
        }
    };
    row(0, 0, 0, "🌱ab").install(&db, "original")?;
    assert!(row(0, 1, 1, "x").install(&db, "original").is_err());
    row(1, 1, 1, "c").install(&db, "original")?;
    pack(&db, "original", |r| r.install(&db, "restored"))?;
    let text: String =
        db.query_row("SELECT body FROM notes WHERE session='restored'", [], |r| {
            r.get(0)
        })?;
    assert_eq!(text, "🌱cb");
    Ok(())
}

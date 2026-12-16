//! One optional Markdown document per thread. The head is a materialized
//! read, the history is an append-only list of small replacements.
use anyhow::{ensure, Result};
use rusqlite::{params, Connection, OptionalExtension, Transaction};
use serde::{Deserialize, Serialize};
use weft_proto::{Note, NoteEdit, NoteHead, NoteVersion};

const MAX_TEXT: usize = 1 << 20;
const MAX_VERSIONS: u32 = 8192;

pub(crate) fn schema(db: &Connection) -> Result<()> {
    db.execute_batch(
        "CREATE TABLE IF NOT EXISTS notes (
            session TEXT PRIMARY KEY, version INTEGER NOT NULL, at INTEGER NOT NULL,
            title TEXT NOT NULL, projects TEXT NOT NULL, body TEXT NOT NULL
         ) WITHOUT ROWID;
         CREATE TABLE IF NOT EXISTS note_edits (
            session TEXT NOT NULL, version INTEGER NOT NULL, at INTEGER NOT NULL,
            start INTEGER NOT NULL, removed INTEGER NOT NULL, inserted TEXT NOT NULL,
            source TEXT, PRIMARY KEY(session,version)
         ) WITHOUT ROWID;",
    )?;
    Ok(())
}

pub fn remove(db: &Transaction, id: &str) -> Result<()> {
    db.execute("DELETE FROM notes WHERE session=?1", [id])?;
    db.execute("DELETE FROM note_edits WHERE session=?1", [id])?;
    Ok(())
}

fn head(row: &rusqlite::Row<'_>) -> rusqlite::Result<NoteHead> {
    Ok(NoteHead {
        thread: row.get(0)?,
        version: row.get(1)?,
        at: row.get::<_, i64>(2)? as u64,
        title: row.get(3)?,
        projects: crate::store::json_field(row, 4)?,
    })
}

pub fn list(db: &Connection) -> Result<Vec<NoteHead>> {
    let mut stmt =
        db.prepare("SELECT session,version,at,title,projects FROM notes ORDER BY at DESC")?;
    let heads = stmt.query_map([], head)?.collect::<rusqlite::Result<_>>()?;
    Ok(heads)
}

fn current(db: &Connection, id: &str) -> Result<(NoteHead, String)> {
    Ok(db
        .query_row(
            "SELECT session,version,at,title,projects,body FROM notes WHERE session=?1",
            [id],
            |row| Ok((head(row)?, row.get(5)?)),
        )
        .optional()?
        .unwrap_or_else(|| {
            (
                NoteHead {
                    thread: id.into(),
                    version: 0,
                    title: String::new(),
                    at: 0,
                    projects: vec![],
                },
                String::new(),
            )
        }))
}

fn byte(text: &str, index: u32) -> Result<usize> {
    let mut chars = text.char_indices();
    for _ in 0..index {
        ensure!(chars.next().is_some(), "invalid note range");
    }
    Ok(chars.offset())
}

pub(crate) fn replace(text: &mut String, change: &NoteEdit) -> Result<()> {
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

pub fn edit(db: &Connection, id: &str, change: &NoteEdit, at: u64) -> Result<()> {
    let at = i64::try_from(at)?;
    let (head, mut text) = current(db, id)?;
    ensure!(head.version == change.base, "note_conflict");
    ensure!(change.base < MAX_VERSIONS, "note_limit");
    ensure!(
        change
            .source
            .as_ref()
            .is_none_or(|s| !s.is_empty() && s.len() <= 512),
        "invalid source"
    );
    let projects = change.projects.as_ref().unwrap_or(&head.projects);
    ensure!(
        projects.len() <= 512 && projects.iter().all(|p| !p.is_empty() && p.len() <= 128),
        "invalid projects"
    );
    replace(&mut text, change)?;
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
        VALUES(?1,?2,?3,?4,?5,?6) ON CONFLICT(session) DO UPDATE SET
        version=excluded.version, at=excluded.at, title=excluded.title,
        projects=excluded.projects, body=excluded.body",
        params![
            id,
            change.base + 1,
            at,
            title,
            serde_json::to_string(projects)?,
            text
        ],
    )?;
    Ok(())
}

/// Show exactly the replacement accepted for this revision. Use Unicode
/// scalar positions, including for the bounded context on either side.
pub fn delta(db: &Connection, id: &str, version: u32) -> Result<weft_proto::Reply> {
    ensure!((1..=MAX_VERSIONS).contains(&version), "note_missing");
    let mut text = String::new();
    let mut result = None;
    for_each(db, id, version, |row| {
        let change = row.edit;
        if change.base + 1 != version {
            return replace(&mut text, &change);
        }
        let start = byte(&text, change.start)?;
        let end = start + byte(&text[start..], change.remove)?;
        let (prefix, suffix) = (&text[..start], &text[end..]);
        let before = prefix
            .char_indices()
            .rev()
            .nth(120)
            .map(|(at, ch)| format!("…{}", &prefix[at + ch.len_utf8()..]))
            .unwrap_or_else(|| prefix.to_owned());
        let after = suffix
            .char_indices()
            .nth(120)
            .map(|(at, _)| format!("{}…", &suffix[..at]))
            .unwrap_or_else(|| suffix.to_owned());
        result = Some(weft_proto::Reply::NoteDelta {
            version,
            before,
            after,
            removed: text[start..end].to_owned(),
            inserted: change.insert,
        });
        Ok(())
    })?;
    result.ok_or_else(|| anyhow::anyhow!("note_missing"))
}

pub fn read(db: &Connection, id: &str, version: Option<u32>) -> Result<Note> {
    let (head, mut text) = current(db, id)?;
    let version = version.unwrap_or(head.version);
    ensure!(version <= head.version, "note_missing");
    let revision = db
        .query_row(
            "SELECT at,removed,length(inserted),source FROM note_edits WHERE session=?1 AND version=?2",
            params![id, version],
            |row| Ok(NoteVersion {
                at: row.get::<_, i64>(0)? as u64,
                removed: row.get(1)?,
                added: row.get(2)?,
                source: row.get(3)?,
            }),
        )
        .optional()?;
    ensure!(version == 0 || revision.is_some(), "note_missing");
    if version != head.version {
        text.clear();
        for_each(db, id, version, |row| replace(&mut text, &row.edit))?;
    }
    Ok(Note {
        head,
        version,
        text,
        revision,
    })
}

#[derive(Serialize, Deserialize)]
pub(crate) struct Revision {
    pub at: u64,
    pub edit: NoteEdit,
}

pub(crate) fn for_each(
    db: &Connection,
    id: &str,
    through: u32,
    mut take: impl FnMut(Revision) -> Result<()>,
) -> Result<()> {
    let mut stmt = db.prepare(
        "SELECT version,at,start,removed,inserted,source FROM note_edits
         WHERE session=?1 AND version <= ?2 ORDER BY version",
    )?;
    let mut rows = stmt.query(params![id, through])?;
    while let Some(row) = rows.next()? {
        let version = row.get::<_, u32>(0)?;
        take(Revision {
            at: row.get::<_, i64>(1)? as u64,
            edit: NoteEdit {
                base: version - 1,
                start: row.get(2)?,
                remove: row.get(3)?,
                insert: row.get(4)?,
                source: row.get(5)?,
                projects: None,
            },
        })?;
    }
    Ok(())
}

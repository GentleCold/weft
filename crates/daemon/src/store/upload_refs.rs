//! Collect only files released by a purge. The index retains the other
//! holders, including staged preimages, drafts and queued messages.

#[cfg(test)]
use std::collections::HashSet;
use std::path::Path;
use std::sync::mpsc;

use anyhow::{ensure, Result};
use rusqlite::{Connection, OpenFlags, TransactionBehavior};

use crate::uploads::{References, Uploads};

mod index;
pub(super) use index::install;

#[cfg(test)]
mod tests;

#[cfg(test)]
pub(crate) fn attachments(db: &Connection, session: Option<&str>) -> Result<HashSet<String>> {
    let mut sql = "SELECT path FROM upload_owners WHERE session NOT IN
        (SELECT target FROM pending_history WHERE operation!='rewind')"
        .to_string();
    if session.is_some() {
        sql.push_str(" AND session=?1");
    }
    let mut stmt = db.prepare(&sql)?;
    let paths = stmt
        .query_map(rusqlite::params_from_iter(session), |r| r.get(0))?
        .collect::<rusqlite::Result<HashSet<String>>>()?;
    ensure!(!paths.contains(""), "invalid attachment");
    Ok(paths)
}

// A prepared point query avoids materializing all references at startup.
// A malformed entry blocks both the age sweep and per-purge collector.
fn owners(db: &Connection) -> Result<rusqlite::CachedStatement<'_>> {
    let mut held = db.prepare_cached("SELECT 1 FROM upload_owners WHERE token=?1")?;
    ensure!(!held.exists([""])?, "invalid attachment");
    Ok(held)
}

pub(super) fn sweep(db: &Connection, uploads: &Uploads) -> Result<()> {
    let mut held = owners(db)?;
    uploads.sweep(|id| Ok(held.exists([id])?))
}

/// Draft and queue slots precede the transcript. Record candidates
/// before any deletion triggers run, in the same transaction.
pub(super) fn release(db: &Connection, session: &str, first: i64, end: i64) -> Result<()> {
    db.prepare_cached(
        "INSERT OR IGNORE INTO released_uploads
        SELECT path FROM upload_owners WHERE session=?1 AND ord>=?2 AND ord<?3",
    )?
    .execute((session, first, end))?;
    Ok(())
}

/// Wake once for any number of overlapping purges. Only open a connection
/// when there is work. A crash after a commit is covered by the age sweep.
pub(super) fn collect(path: &Path, uploads: &Uploads, work: mpsc::Receiver<()>) {
    while work.recv().is_ok() {
        if let Err(error) = drain(path, uploads) {
            tracing::warn!(%error, "deferring upload cleanup");
        }
    }
}

fn drain(path: &Path, uploads: &Uploads) -> Result<()> {
    let mut db = Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_WRITE)?;
    db.busy_timeout(std::time::Duration::from_secs(5))?;
    loop {
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let mut freed = Vec::new();
        let count = {
            let mut page =
                tx.prepare_cached("SELECT path FROM released_uploads ORDER BY path LIMIT 64")?;
            let mut held = owners(&tx)?;
            let paths = page
                .query_map([], |row| row.get(0))?
                .collect::<rusqlite::Result<Vec<String>>>()?;
            let mut remove = tx.prepare_cached("DELETE FROM released_uploads WHERE path=?1")?;
            let count = paths.len();
            for path in paths {
                remove.execute([&path])?;
                if let Some(id) = References::id(Path::new(&path)) {
                    if !held.exists([id])? {
                        freed.push(path);
                    }
                }
            }
            count
        };
        if count == 0 {
            return Ok(());
        }
        uploads.retire(freed, || Ok(tx.commit()?))?;
    }
}

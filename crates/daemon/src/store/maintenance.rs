//! Copy and remove history in bounded transactions on the single writer.
//! Every operation survives a crash as a marker. Foreground writes run
//! between pages and readers never observe an unpublished target.

use anyhow::Result;
use rusqlite::Connection;

pub(super) const ROWS: usize = 256;
pub(super) const BYTES: usize = 4 << 20;

/// Check on the reader's own snapshot before looking up an unpublished
/// target. A missing session alone can also mean an interrupted live turn.
pub(crate) fn pending_history(db: &Connection, id: &str) -> rusqlite::Result<bool> {
    db.prepare_cached("SELECT 1 FROM pending_history WHERE target=?1")?
        .exists([id])
}

// Look ahead using record lengths only. One oversized record must be able
// to make progress on its own. Apply the same budget when rolling back.
pub(super) fn page_end(db: &Connection, id: &str, start: u64) -> Result<Option<u64>> {
    let mut stmt = db.prepare_cached(
        "SELECT h.ord,coalesce(h.octets,
             (SELECT octet_length(body) FROM items WHERE session=h.session AND ord=h.ord))
         FROM item_outline h WHERE h.session=?1 AND h.ord>=?2 ORDER BY h.ord LIMIT ?3",
    )?;
    let mut rows = stmt.query((id, start as i64, ROWS as i64))?;
    let mut remaining = BYTES;
    let mut end = None;
    while let Some(row) = rows.next()? {
        let size = row.get::<_, u32>(1)? as usize;
        if end.is_some() && size > remaining {
            break;
        }
        end = Some(row.get::<_, i64>(0)? as u64 + 1);
        remaining = remaining.saturating_sub(size);
    }
    Ok(end)
}

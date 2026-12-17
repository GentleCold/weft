//! A version cursor owns a read snapshot, never the writer. Reading a
//! page and sending it are separate so a slow peer ties up no DB thread.

use std::collections::BTreeMap;
use std::time::Duration;

use rusqlite::{Connection, OptionalExtension, Row, Rows};
use tokio::time::Instant;
use weft_proto::{HistoryCursor, HistoryWindow, Item, ItemBody, Reply};

use super::{blocking_read, json_field, text, Read, Store};

// Keep the first response small even when an old database contains large
// unprojected tool bodies. Always make progress by one complete message.
const RECENT: usize = 96 << 10;
const SEEK: usize = 48 << 10;
const SCROLLBACK: usize = 256 << 10;
const ROWS: usize = 512;
// Allow a full delta plus another page of edits before the retained window.
const PROBE_ROWS: i64 = 2 * ROWS as i64;
const READ_BYTES: usize = 2 << 20;

pub struct History {
    conn: Connection,
    session: String,
    after: u64,
    end: u64,
    pub expires: Instant,
}

/// Use two rightmost seeks. Combining both aggregates in one SELECT
/// would walk the full transcript, even when no rows have changed.
pub(super) fn bounds(db: &Connection, id: &str) -> rusqlite::Result<(u64, u64)> {
    db.query_row(
        "SELECT (SELECT coalesce(max(ord)+1,0) FROM item_outline WHERE session=?1),
                (SELECT coalesce(max(seq),0) FROM items WHERE session=?1)",
        [id],
        |r| Ok((r.get::<_, i64>(0)? as u64, r.get::<_, i64>(1)? as u64)),
    )
}

impl Store {
    pub async fn scrollback(&self, id: String, cursor: HistoryCursor) -> anyhow::Result<Reply> {
        self.read_with_cancel(move |mut conn, request| {
            request.interrupt_on_cancel(&mut conn)?;
            anyhow::ensure!(!super::pending_history(&conn, &id)?, "incomplete thread");
            let (len, through) = bounds(&conn, &id)?;
            let (edge, reverse, budget) = match cursor {
                HistoryCursor::Before(end) => (end.min(len), true, SCROLLBACK),
                HistoryCursor::From(first) => (first.min(len), false, SCROLLBACK),
                HistoryCursor::Around(item) => {
                    anyhow::ensure!(item.len() <= 1024, "Invalid message ID.");
                    let end = conn
                        .query_row(
                            "SELECT ord+1 FROM item_outline INDEXED BY message_position
                             WHERE session=?1 AND id=?2 ORDER BY ord DESC LIMIT 1",
                            (&id, item),
                            |r| r.get::<_, i64>(0).map(|v| v as u64),
                        )
                        .optional()?
                        .unwrap_or(0);
                    (end, true, SEEK)
                }
            };
            let items = PageReader::new(&conn, &id, request).range(edge, reverse, budget)?;
            Ok(Reply::History {
                items,
                len,
                through,
            })
        })
        .await
    }

    /// Read all first-screen previews in a single bounded background job.
    pub async fn previews(&self, ids: Vec<String>) -> anyhow::Result<BTreeMap<String, Vec<Item>>> {
        self.read_with_cancel(move |mut conn, request| {
            request.interrupt_on_cancel(&mut conn)?;
            let mut pages = BTreeMap::new();
            // Share the initial four 8 KiB blocks. Waiting for an ACK
            // before showing any thread costs a round trip on a new device.
            let budget = ((32 << 10) / ids.len().max(1)).clamp(512, 4096);
            for id in ids {
                request.check()?;
                if super::pending_history(&conn, &id)? {
                    continue;
                }
                let items = preview(&conn, &id, budget, request)?;
                if !items.is_empty() {
                    pages.insert(id, items);
                }
            }
            Ok(pages)
        })
        .await
    }

    /// MAX establishes the snapshot before control returns to the session.
    /// An up-to-date subscriber needs only a seek in the version index.
    pub async fn history(&self, session: &str, after: u64) -> anyhow::Result<Option<History>> {
        let session = session.to_string();
        self.read(move |conn| {
            anyhow::ensure!(
                !super::pending_history(&conn, &session)?,
                "incomplete thread"
            );
            let end: Option<u64> = conn.query_row(
                "SELECT max(seq) FROM items WHERE session=?1",
                [&session],
                |row| Ok(row.get::<_, Option<i64>>(0)?.map(|n| n as u64)),
            )?;
            Ok(end.filter(|end| *end > after).map(|end| History {
                conn,
                session,
                after,
                end,
                expires: Instant::now() + Duration::from_secs(30),
            }))
        })
        .await
    }
}

// A preview never advances the transcript cursor or includes tool output.
fn preview(
    conn: &Connection,
    session: &str,
    budget: usize,
    request: &Read,
) -> anyhow::Result<Vec<Item>> {
    // Seek the last six eligible rows. A long run of tools or oversized
    // prompts costs no extra payload reads on a new device.
    let mut stmt = conn.prepare_cached(
        "SELECT h.id,h.ord,h.seq,h.at,h.parent,
                CASE WHEN h.preview='' THEN
                  (SELECT body FROM items WHERE session=h.session AND ord=h.ord)
                ELSE h.preview END
         FROM item_outline h INDEXED BY recent_messages
         WHERE h.session=?1 AND h.preview IS NOT NULL
         ORDER BY h.ord DESC LIMIT 6",
    )?;
    let mut recent = Vec::new();
    let mut used = 1; // opening bracket, then a comma or closing bracket per item
    let mut rows = stmt.query([session])?;
    loop {
        // Give the latest message room. Extra context must fit in a
        // smaller window shared with the other threads opened alongside it.
        let limit = if recent.is_empty() {
            budget
        } else {
            budget.min(2048)
        };
        let left = limit.saturating_sub(used);
        if left == 0 {
            break;
        }
        request.check()?;
        let Some(row) = rows.next()? else { break };
        let mut item = item(row)?;
        if let Some(text) = preview_text(&mut item.body) {
            if text.len() > 4000 {
                *text = crate::agent::clip(text, 1400);
            }
        }
        let mut size = crate::session::json_bytes(&item).saturating_add(1);
        if size > left && left >= 384 {
            if let Some(text) = preview_text(&mut item.body) {
                // Removing a UTF-8 byte saves at least one JSON byte.
                // Even escape-heavy text gets a short, measured prefix.
                let trim = size - left + "…".len();
                let end = text.len().saturating_sub(trim).max((left - 256) / 6);
                text.truncate(text.floor_char_boundary(end));
                text.push('…');
                size = crate::session::json_bytes(&item).saturating_add(1);
            } else if recent.is_empty() && size < 1536 {
                // Keep a prompt whole even if it uses a little more of
                // the shared budget. No partial prompt is actionable.
                recent.push(item);
                break;
            }
        }
        if size > left {
            if recent.is_empty() {
                continue;
            }
            break;
        }
        used += size;
        recent.push(item);
    }
    recent.reverse();
    Ok(recent)
}

// Never shorten a user prompt or a dispatch in the preview.
fn preview_text(body: &mut ItemBody) -> Option<&mut String> {
    match body {
        ItemBody::Agent { text, .. } | ItemBody::Notice { text, .. } => Some(text),
        _ => None,
    }
}

pub(super) fn item(row: &Row<'_>) -> rusqlite::Result<Item> {
    with_body(row, json_field(row, 5)?)
}

pub(super) fn with_body(row: &Row<'_>, body: ItemBody) -> rusqlite::Result<Item> {
    Ok(Item {
        source_bytes: None,
        id: row.get(0)?,
        ord: row.get::<_, i64>(1)? as u64,
        seq: row.get::<_, i64>(2)? as u64,
        at: row.get::<_, i64>(3)? as u64,
        parent: row.get(4)?,
        body,
    })
}

// A failed delta and its replacement share the same raw read budget.
// SQLite can load a whole WITHOUT ROWID value even for octet_length().
// Use the small outline for both ordinal and version seeks.
struct PageReader<'a> {
    conn: &'a Connection,
    id: &'a str,
    request: &'a Read,
    raw: usize,
}

struct Delta {
    latest: u64,
    count: usize,
}

impl<'a> PageReader<'a> {
    fn new(conn: &'a Connection, id: &'a str, request: &'a Read) -> Self {
        Self {
            conn,
            id,
            request,
            raw: 0,
        }
    }

    fn range(&mut self, edge: u64, reverse: bool, budget: usize) -> anyhow::Result<Vec<Item>> {
        let mut stmt = self.conn.prepare_cached(if reverse {
            "SELECT ord,octets FROM item_outline WHERE session=?1 AND ord<?2 ORDER BY ord DESC"
        } else {
            "SELECT ord,octets FROM item_outline WHERE session=?1 AND ord>=?2 ORDER BY ord"
        })?;
        let mut items = self.read(stmt.query((self.id, edge as i64))?, budget, None)?;
        if reverse {
            items.reverse();
        }
        Ok(items)
    }

    fn read(
        &mut self,
        mut rows: Rows<'_>,
        budget: usize,
        delta: Option<Delta>,
    ) -> anyhow::Result<Vec<Item>> {
        let mut fetch = self.conn.prepare_cached(
            "SELECT id,ord,seq,at,parent,body FROM items WHERE session=?1 AND ord=?2",
        )?;
        let mut items = Vec::new();
        let mut projected = 0;
        let mut reply = None;
        while items.len() < ROWS && projected < budget {
            self.request.check()?;
            // Only a single message may exceed a page limit. A multi-row
            // delta must fit in full or be replaced by an ordinal suffix.
            let single = items.is_empty() && delta.as_ref().is_none_or(|d| d.count == 1);
            if !single && self.raw >= READ_BYTES {
                break;
            }
            let Some(row) = rows.next()? else { break };
            let ord: i64 = row.get(0)?;
            // Before backfill the original is the only source of its
            // length. Never probe it for lookahead or a multi-row delta.
            let bytes = match row.get::<_, Option<u32>>(1)? {
                Some(len) => len as usize,
                None if single => 0, // measure the row below
                None => break,
            };
            if bytes > text::INLINE {
                // Try the stored excerpt without reading the original.
                // Do not follow an oversized lookahead off this page.
                if !single && delta.is_none() {
                    break;
                }
                if let Some(short) = text::indexed(self.conn, self.id, ord, bytes)? {
                    let size = crate::session::json_bytes(&short);
                    if !single && size > budget - projected {
                        break;
                    }
                    items.push(short);
                    projected += size;
                    continue;
                }
                // Thoughts and nested replies may need a whole SQLite row.
                // Only the one-row progress allowance can cover that read.
                if !single {
                    break;
                }
            }
            if !single && bytes + 128 > budget - projected {
                let (kind, top): (Option<String>, bool) = self.conn.query_row(
                    "SELECT kind,parent IS NULL FROM item_outline WHERE session=?1 AND ord=?2",
                    (self.id, ord),
                    |r| Ok((r.get(0)?, r.get(1)?)),
                )?;
                // Only a completed latest reply gets a separate allowance,
                // so its prompt's usage update can stay in the same delta.
                // Defer the large read until the other changes all fit.
                if delta.as_ref().is_some_and(|d| d.latest == ord as u64)
                    && top
                    && kind.as_deref() == Some("agent")
                    && bytes > budget
                    && bytes < weft_common::relay::FRAME_MAX - 2 * RECENT
                {
                    reply = Some((items.len(), ord));
                    continue;
                }
                // Tools can shrink substantially when patches are projected.
                // The outline has no kind for an unfinished tool.
                if kind.is_some_and(|kind| kind != "tool") {
                    break;
                }
            }
            if !single && bytes > READ_BYTES - self.raw {
                break;
            }
            self.request.check()?;
            let mut original = fetch.query((self.id, ord))?;
            let row = original
                .next()?
                .ok_or(rusqlite::Error::QueryReturnedNoRows)?;
            let bytes = row.get_ref(5)?.as_bytes()?.len();
            self.raw += bytes;
            if bytes > text::INLINE {
                self.request.check()?;
                if let Some(short) = text::from_row(row, bytes)? {
                    items.push(short);
                    break;
                }
            }
            let mut next = item(row)?;
            let mut size = bytes + 128;
            if matches!(next.body, ItemBody::Tool { .. }) {
                self.request.check()?;
                if let Some(summary) = crate::session::summary(&next, true) {
                    next = summary;
                }
                size = crate::session::json_bytes(&next);
            }
            if !single && size > budget - projected {
                break;
            }
            projected += size;
            items.push(next);
        }
        if let (Some((at, ord)), Some(delta)) = (reply, delta) {
            if items.len() + 1 == delta.count {
                self.request.check()?;
                items.insert(at, fetch.query_row((self.id, ord), item)?);
            }
        }
        Ok(items)
    }
}

impl History {
    // Subscriptions bypass the request window. Bound active SQLite work,
    // releasing the slot before the client waits for transfer credit.
    async fn read<T: Send + 'static>(
        mut self,
        job: impl FnOnce(Self, &Read) -> anyhow::Result<T> + Send + 'static,
    ) -> anyhow::Result<T> {
        static READERS: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(2);
        let permit = READERS.acquire().await?;
        blocking_read(move |request| {
            let _permit = permit;
            request.interrupt_on_cancel(&mut self.conn)?;
            job(self, request)
        })
        .await
    }

    // Limit the covering index scan before filtering by ordinal. If the
    // extra row exists, even the earliest changed ordinal is uncertain.
    fn probe(&self, first: u64, len: u64) -> rusqlite::Result<Option<(u64, usize)>> {
        if self.after == 0 || first >= len {
            return Ok(None);
        }
        self.conn
            .query_row(
                "SELECT min(ord),count(*) FILTER (WHERE ord>=?3)
                 FROM (SELECT ord FROM items INDEXED BY item_versions
                       WHERE session=?1 AND seq>?2 ORDER BY seq LIMIT ?4+1)
                 HAVING count(*)<=?4",
                (&self.session, self.after as i64, first as i64, PROBE_ROWS),
                |r| Ok((r.get::<_, i64>(0)? as u64, r.get::<_, u32>(1)? as usize)),
            )
            .optional()
    }

    /// An open only promises continuity from the first retained ordinal.
    /// A long absence replaces that suffix instead of streaming the gap
    /// while current replies wait. The same snapshot owns the live cursor.
    pub async fn recent(self, first: u64, len: u64) -> anyhow::Result<(HistoryWindow, Vec<Item>)> {
        self.read(move |reader, request| {
            let mut window = HistoryWindow {
                start: first,
                through: reader.end,
                unchanged: 0,
            };
            let conn = &reader.conn;
            let id = &reader.session;
            let mut page = PageReader::new(conn, id, request);
            if let Some((unchanged, count)) = reader.probe(first, len)? {
                window.unchanged = unchanged;
                if count == 0 {
                    return Ok((window, Vec::new()));
                }
                if count <= ROWS {
                    let delta = Delta {
                        latest: len - 1,
                        count,
                    };
                    let mut stmt = conn.prepare_cached(
                        "SELECT i.ord,h.octets FROM items i INDEXED BY item_versions
                         CROSS JOIN item_outline h USING(session,ord)
                         WHERE i.session=?1 AND i.seq>?2 AND i.ord>=?3 ORDER BY i.seq",
                    )?;
                    let rows = stmt.query((id, reader.after as i64, first as i64))?;
                    let items = page.read(rows, RECENT, Some(delta))?;
                    if items.len() == count {
                        return Ok((window, items));
                    }
                }
            }
            let mut items = page.range(len, true, RECENT)?;
            let head = items
                .first()
                .ok_or_else(|| anyhow::anyhow!("missing transcript tail"))?;
            if head.ord > 0 {
                // Prefer a complete turn over the previous turn's orphaned tail.
                if let Some(at) = items
                    .iter()
                    .position(|it| it.parent.is_none() && it.body.starts_turn())
                {
                    items.drain(..at);
                }
            }
            window.start = items[0].ord;
            Ok((window, items))
        })
        .await
    }

    /// Advance inside the same frozen read transaction as the live cursor.
    pub fn skip_to(mut self, after: u64) -> Option<Self> {
        self.after = after;
        (self.end > after).then_some(self)
    }

    pub async fn preview(self, len: u64, page: usize) -> anyhow::Result<(Self, Vec<Item>)> {
        self.read(move |reader, request| {
            // A handful of long replies can still take seconds. SQLite
            // can use stored lengths without reading overflow pages.
            if len <= 96 {
                let bytes: i64 = reader.conn.query_row(
                    "SELECT coalesce(sum(coalesce(octets,1048576)+128),0) FROM item_outline WHERE session=?1",
                    [&reader.session],
                    |row| row.get(0),
                )?;
                if bytes <= page as i64 {
                    return Ok((reader, Vec::new()));
                }
            }
            let recent = preview(&reader.conn, &reader.session, 7 * 1024, request)?;
            Ok((reader, recent))
        })
        .await
    }
}

#[cfg(test)]
mod tests;

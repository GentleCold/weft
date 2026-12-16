//! A version cursor owns a read snapshot, never the writer. Reading a
//! page and sending it are separate so a slow peer ties up no DB thread.

use std::collections::BTreeMap;
use std::time::Duration;

use rusqlite::{Connection, Row};
use tokio::time::Instant;
use weft_proto::{Item, ItemBody};

use super::{json_field, Store};

pub struct History {
    conn: Connection,
    session: String,
    after: u64,
    end: u64,
    // One projected row can straddle a page boundary. It does not
    // advance the cursor until the next page is actually returned.
    pending: Option<Box<(Item, usize)>>,
    pub expires: Instant,
}

impl Store {
    /// Read all first-screen previews in a single bounded background job.
    pub async fn previews(&self, ids: Vec<String>) -> anyhow::Result<BTreeMap<String, Vec<Item>>> {
        self.read(move |conn| {
            let mut pages = BTreeMap::new();
            for id in ids {
                let items = preview(&conn, &id, 4 * 1024)?;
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
                pending: None,
                expires: Instant::now() + Duration::from_secs(30),
            }))
        })
        .await
    }
}

// A preview never advances the transcript cursor or includes tool output.
fn preview(conn: &Connection, session: &str, budget: usize) -> anyhow::Result<Vec<Item>> {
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
    for row in stmt.query_map([session], item)? {
        // Give the latest message room. Extra context must fit in a
        // smaller window shared with the other threads opened alongside it.
        let limit = if recent.is_empty() { budget } else { 2048 };
        let left = limit.saturating_sub(used);
        if left == 0 {
            break;
        }
        let mut item = row?;
        if let Some(text) = preview_text(&mut item.body) {
            if text.len() > 4000 {
                *text = crate::agent::clip(text, 1400);
            }
        }
        let mut size = crate::session::json_bytes(&item).saturating_add(1);
        if size > left && left >= 1024 {
            // Six bytes per character also covers escaped controls. Leave
            // the rest for metadata and measure the actual result below.
            if let Some(text) = preview_text(&mut item.body) {
                *text = crate::agent::clip(text, (left - 256) / 6);
                size = crate::session::json_bytes(&item).saturating_add(1);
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

fn item(row: &Row<'_>) -> rusqlite::Result<Item> {
    Ok(Item {
        id: row.get(0)?,
        ord: row.get::<_, i64>(1)? as u64,
        seq: row.get::<_, i64>(2)? as u64,
        at: row.get::<_, i64>(3)? as u64,
        parent: row.get(4)?,
        body: json_field(row, 5)?,
    })
}

impl History {
    /// Advance inside the same frozen read transaction as the live cursor.
    pub fn skip_to(mut self, after: u64) -> Option<Self> {
        self.pending = None;
        self.after = after;
        (self.end > after).then_some(self)
    }

    pub async fn preview(self, len: u64, page: usize) -> anyhow::Result<(Self, Vec<Item>)> {
        tokio::task::spawn_blocking(move || {
            // A handful of long replies can still take seconds. SQLite
            // knows the byte length without reading overflow pages.
            if len <= 96 {
                let bytes: i64 = self.conn.query_row(
                    "SELECT coalesce(sum(octet_length(body)+128),0) FROM items WHERE session=?1",
                    [&self.session],
                    |row| row.get(0),
                )?;
                if bytes <= page as i64 {
                    return Ok((self, Vec::new()));
                }
            }
            let recent = preview(&self.conn, &self.session, 7 * 1024)?;
            Ok((self, recent))
        })
        .await?
    }

    /// Estimate the page size from the stored JSON and the projected tool.
    /// An individual long message may still need more than one wire block.
    pub async fn page(mut self, budget: usize) -> anyhow::Result<(Option<Self>, Vec<Item>)> {
        tokio::task::spawn_blocking(move || {
            let mut items = Vec::new();
            let mut bytes = 0;
            if let Some(pending) = self.pending.take() {
                let (item, size) = *pending;
                bytes = size;
                self.after = item.seq;
                items.push(item);
            }
            if bytes < budget && self.after < self.end {
                let mut stmt = self.conn.prepare_cached(
                    "SELECT id,ord,seq,at,parent,body FROM items
                     WHERE session=?1 AND seq>?2 ORDER BY seq",
                )?;
                let mut rows = stmt.query((&self.session, self.after as i64))?;
                while let Some(row) = rows.next()? {
                    let raw = row.get_ref(5)?.as_bytes()?;
                    // Only a tool can shrink substantially on projection.
                    // Do not decode or retain a second oversized reply.
                    if bytes > 0
                        && bytes + raw.len() + 128 > budget
                        && !raw.starts_with(br#"{"kind":"tool""#)
                    {
                        break;
                    }
                    let mut next = item(row)?;
                    if let Some(summary) = crate::session::summary(&next, true) {
                        next = summary;
                    }
                    let size = if matches!(next.body, ItemBody::Tool { .. }) {
                        crate::session::json_bytes(&next)
                    } else {
                        raw.len() + 128
                    };
                    if bytes > 0 && bytes + size > budget {
                        self.pending = Some(Box::new((next, size)));
                        break;
                    }
                    bytes += size;
                    self.after = next.seq;
                    items.push(next);
                    if bytes >= budget {
                        break;
                    }
                }
            }
            anyhow::ensure!(!items.is_empty(), "history cursor did not advance");
            Ok(((self.after < self.end).then_some(self), items))
        })
        .await?
    }
}

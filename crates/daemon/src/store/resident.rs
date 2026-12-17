//! A writer uses absolute ordinals just like a reader. The latest rows
//! stay contiguous. Earlier rows are present only while they need work.

use std::ops::{Index, IndexMut};

use anyhow::{ensure, Result};

use super::*;
use crate::session;

const WINDOW: usize = 512;
const COLUMNS: &str = "id,ord,seq,kind,point,at,parent";
const AT_OR_AFTER: &str = "SELECT 1 FROM item_outline INDEXED BY message_position
    WHERE session=?1 AND id=?2 AND ord>=?3";

#[derive(Default)]
pub struct Resident {
    rows: BTreeMap<usize, Item>,
    pub index: HashMap<String, usize>,
    pub parked: HashSet<usize>,
    pub points: Points,
    trim_at: usize,
}

impl Index<usize> for Resident {
    type Output = Item;

    fn index(&self, at: usize) -> &Item {
        &self.rows[&at]
    }
}

impl IndexMut<usize> for Resident {
    fn index_mut(&mut self, at: usize) -> &mut Item {
        self.rows.get_mut(&at).expect("resident item")
    }
}

impl Resident {
    /// Logical length, including the rows on disk.
    pub fn len(&self) -> usize {
        self.rows.last_key_value().map_or(0, |(&at, _)| at + 1)
    }

    pub fn last(&self) -> Option<&Item> {
        self.rows.last_key_value().map(|(_, item)| item)
    }

    pub fn iter(&self) -> impl DoubleEndedIterator<Item = &Item> {
        self.rows.values()
    }

    pub fn get(&self, at: usize) -> Option<&Item> {
        self.rows.get(&at)
    }

    pub fn sparse(&self) -> bool {
        self.rows.len() < self.len()
    }

    pub fn push(&mut self, item: Item) {
        let at = item.ord as usize;
        self.index
            .entry(item.id.clone())
            .and_modify(|held| *held = (*held).max(at))
            .or_insert(at);
        self.rows.insert(at, item);
    }

    pub fn insert(&mut self, mut row: Stored) {
        row.parked = row.parked || session::park(&mut row.item);
        self.insert_for_use(row);
    }

    /// Preserve a body already fetched for the current operation.
    pub fn insert_for_use(&mut self, row: Stored) {
        let at = row.item.ord as usize;
        if row.parked {
            self.parked.insert(at);
        }
        if let Some(point) = row.point {
            self.points.insert(row.item.ord, point);
        }
        self.push(row.item);
    }

    // A batch of background operations can close without appending any
    // rows. Give each older revision the same weight as a new step.
    pub fn recheck(&mut self, at: usize) {
        if at < self.len().saturating_sub(WINDOW) {
            self.trim_at = self.trim_at.saturating_sub(1);
        }
    }

    /// Amortize trimming across closed steps. A long-running task or a
    /// question still awaiting its answer can outlive many such windows.
    pub fn trim(&mut self, keep: impl Fn(usize, &str) -> bool) {
        if self.rows.len() < self.trim_at.max(WINDOW + 128) {
            return;
        }
        let first = self.len().saturating_sub(WINDOW);
        self.rows.retain(|&at, item| {
            if at >= first || keep(at, &item.id) {
                return true;
            }
            if self.index.get(&item.id) == Some(&at) {
                self.index.remove(&item.id);
            }
            self.parked.remove(&at);
            self.points.remove(&item.ord);
            false
        });
        self.trim_at = self.rows.len() + 128;
    }
}

pub struct Stored {
    item: Item,
    parked: bool,
    point: Option<Option<Origin>>,
}

fn row(db: &Connection, session: &str, r: &rusqlite::Row) -> Result<Stored> {
    let ord = r.get::<_, i64>(1)?;
    let kind: Option<String> = r.get(3)?;
    let body = match &kind {
        Some(kind) => head(kind),
        None => db
            .prepare_cached("SELECT body FROM items WHERE session=?1 AND ord=?2")?
            .query_row((session, ord), |r| json_field(r, 0))?,
    };
    let item = Item {
        source_bytes: None,
        id: r.get(0)?,
        ord: ord as u64,
        seq: r.get::<_, i64>(2)? as u64,
        at: r.get::<_, i64>(5)? as u64,
        parent: r.get(6)?,
        body,
    };
    Ok(Stored {
        item,
        parked: kind.is_some(),
        point: r
            .get::<_, Option<String>>(4)?
            .map(|v| serde_json::from_str(&v))
            .transpose()?,
    })
}

fn by_id(db: &Connection, session: &str, id: &str) -> Result<Option<Stored>> {
    let mut query = db.prepare_cached(&format!(
        "SELECT {COLUMNS} FROM item_outline INDEXED BY message_position
         WHERE session=?1 AND id=?2 ORDER BY ord DESC LIMIT 1"
    ))?;
    let mut rows = query.query((session, id))?;
    rows.next()?.map(|r| row(db, session, r)).transpose()
}

pub(super) fn load(db: &Connection, id: &str, meta: &Meta) -> Result<(Resident, u64)> {
    load_rows(db, id, &meta.queue)
}

fn load_rows(db: &Connection, id: &str, queue: &[Queued]) -> Result<(Resident, u64)> {
    let (len, through) = history::bounds(db, id)?;
    let first = len.saturating_sub(WINDOW as u64);
    let mut items = Resident::default();
    let count: Option<i64> = db
        .query_row(
            "SELECT rows FROM thread_counts WHERE session=?1",
            [id],
            |r| r.get(0),
        )
        .optional()?;
    ensure!(
        count.unwrap_or_default() as u64 == len,
        "gap in session history"
    );
    if first > 0 {
        let mut query = db.prepare(&format!(
            "SELECT {COLUMNS} FROM item_outline INDEXED BY turn_starts
             WHERE session=?1 AND ord<?2 AND {} ORDER BY ord DESC LIMIT 1",
            outline::TURN
        ))?;
        if let Some(r) = query.query((id, first as i64))?.next()? {
            items.insert(row(db, id, r)?);
        }
        // An old outline without the activity flags still has a complete
        // conservative index. Keep just the newest exceptional prompt.
        let mut query = db.prepare(&format!(
            "SELECT {COLUMNS} FROM item_outline INDEXED BY recovery_items
             WHERE session=?1 AND ord<?2 AND {} ORDER BY ord DESC",
            outline::RECOVER
        ))?;
        let mut rows = query.query((id, first as i64))?;
        let mut latest = items.last().map(|i| i.ord);
        while let Some(r) = rows.next()? {
            let value = row(db, id, r)?;
            let item = &value.item;
            let start = item.parent.is_none()
                && item.body.starts_turn()
                && latest.is_none_or(|v| item.ord > v);
            if start {
                latest = Some(item.ord);
            }
            if start || session::pending(item, id) {
                items.insert(value);
            }
        }
        // An older pending row still needs recovery by ordinal. Only the
        // latest occurrence may answer an ID lookup, even outside the tail.
        let mut later = db.prepare(AT_OR_AFTER)?;
        for (&at, item) in &items.rows {
            if items.index.get(&item.id) == Some(&at)
                && later.exists((id, &item.id, at as i64 + 1))?
            {
                items.index.remove(&item.id);
            }
        }
        // A crash after delivery can leave a stale entry in the queue.
        // Retain its exact ID until recovery has removed the duplicate.
        for q in queue {
            if let Some(value) = by_id(db, id, &q.id)? {
                if value.item.ord < first {
                    items.insert(value);
                }
            }
        }
    }
    let mut query = db.prepare(&format!(
        "SELECT {COLUMNS} FROM item_outline INDEXED BY session_rows WHERE session=?1 AND ord>=?2 ORDER BY ord"
    ))?;
    let mut rows = query.query((id, first as i64))?;
    let mut next = first;
    while let Some(r) = rows.next()? {
        let stored = row(db, id, r)?;
        ensure!(stored.item.ord == next, "gap in session history at {next}");
        items.insert(stored);
        next += 1;
    }
    ensure!(next == len, "incomplete session history");
    Ok((items, through))
}

impl Store {
    pub async fn removes_question(
        &self,
        id: String,
        end: usize,
        keys: Vec<String>,
    ) -> Result<bool> {
        self.read(move |db| {
            ensure!(!pending_history(&db, &id)?, "incomplete thread");
            let mut query = db.prepare(AT_OR_AFTER)?;
            for key in keys {
                if query.exists((&id, key, end as i64))? {
                    return Ok(true);
                }
            }
            Ok(false)
        })
        .await
    }

    /// The live writer already owns the queue and delivery state.
    pub async fn reload_resident(&self, id: String) -> Result<(Resident, u64)> {
        self.read(move |db| {
            ensure!(!pending_history(&db, &id)?, "incomplete thread");
            load_rows(&db, &id, &[])
        })
        .await
    }

    /// A native adapter can update a tool from an earlier turn. Reuse the
    /// prepared ID seek across bursts, releasing the read lock each time.
    pub async fn lookup(&self, id: &str, key: &str) -> Result<Option<Stored>> {
        let (id, key) = (id.to_owned(), key.to_owned());
        let mut db = self.positions.clone().lock_owned().await;
        blocking_read(move |_| {
            let tx = db.transaction()?;
            ensure!(!pending_history(&tx, &id)?, "incomplete thread");
            by_id(&tx, &id, &key)
        })
        .await
    }
}

pub(super) fn question(db: &Connection, id: &str, key: &str, end: usize) -> Result<Option<Item>> {
    Ok(by_id(db, id, key)?
        .map(|r| r.item)
        .filter(|i| i.ord < end as u64))
}

#[cfg(test)]
mod tests;

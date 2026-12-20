//! The target commits a notification before the sender hears its outcome.
//! Reconcile unfinished receipts from that same snapshot after a restart.
//! This never delivers a message, reads a transcript or recreates a grant.
use super::*;
use std::collections::HashMap;
use weft_proto::{SendMode, SendStatus};

#[cfg(test)]
mod tests;

// A session-only scan of session_rows can look cheaper to SQLite without
// statistics. Seek the exact ID, including collisions with unrelated rows.
const DELIVERY: &str = "SELECT CASE WHEN h.kind IS NULL
        AND json_extract(i.body,'$.kind')='user' AND json_extract(i.body,'$.route.source')=?3
        THEN json_quote(json_extract(i.body,'$.route.mode')) END
    FROM item_outline h INDEXED BY message_position CROSS JOIN items i USING(session,ord)
    WHERE h.session=?1 AND h.id=?2 ORDER BY h.ord DESC LIMIT 1";

fn recorded(
    db: &Connection,
    source: &str,
    target: &str,
    id: &str,
) -> rusqlite::Result<Option<SendStatus>> {
    use SendStatus::*;
    if db
        .prepare_cached("SELECT 1 FROM withdrawn WHERE session=?1 AND id=?2")?
        .exists([target, id])?
    {
        return Ok(Some(Withdrawn));
    }
    db.prepare_cached(DELIVERY)?
        .query_row([target, id, source], |row| {
            // An occupied ID is never available for a new delivery. Only
            // the original sender can learn the stored route's outcome.
            if row.get_ref(0)?.data_type() == rusqlite::types::Type::Null {
                return Ok(Unconfirmed);
            }
            Ok(match json_field::<SendMode>(row, 0)? {
                SendMode::Queue => Started,
                SendMode::Steer => Steered,
                SendMode::Interrupt => Interrupted,
            })
        })
        .optional()
}

fn uncertain(error: anyhow::Error) -> Option<SendStatus> {
    tracing::warn!(%error, "cannot verify notification delivery");
    Some(SendStatus::Unconfirmed)
}

impl Store {
    /// Only a successful miss permits the receiver to consider a new send.
    /// The receiving writer checks its own queue after this snapshot.
    pub(crate) async fn notification_receipt(
        &self,
        source: String,
        target: String,
        id: String,
    ) -> Option<SendStatus> {
        self.read(move |db| {
            anyhow::ensure!(!pending_history(&db, &target)?, "incomplete thread");
            Ok(recorded(&db, &source, &target, &id)?)
        })
        .await
        .unwrap_or_else(uncertain)
    }

    pub(crate) async fn peer_receipt(
        &self,
        source: String,
        target: String,
        id: String,
        slot: tokio::sync::OwnedSemaphorePermit,
    ) -> anyhow::Result<SendStatus> {
        let status = self
            .read(move |db| {
                let _slot = slot;
                let ids = HashMap::from([(id.as_str(), 0)]);
                let pending = HashMap::from([(target.as_str(), ids)]);
                Ok(resolve(&db, &source, pending, true)?
                    .pop()
                    .map(|(_, status)| status))
            })
            .await
            .unwrap_or_else(uncertain);
        Ok(status.unwrap_or(SendStatus::Unconfirmed))
    }

    pub(crate) async fn creation_receipts(
        &self,
        sources: Vec<String>,
    ) -> anyhow::Result<Vec<(String, String, SendStatus)>> {
        self.read(move |db| {
            // The partial agenda index limits the second lookup to sessions
            // with pending work. Keep instructions on the target.
            let mut query = db.prepare(
                "WITH restored AS (SELECT value FROM json_each(?1))
                 SELECT source,target,0 FROM rejected_threads WHERE source IN restored
                 UNION ALL
                 SELECT json_extract(q.value,'$.route.source'),s.id,1
                 FROM sessions s CROSS JOIN json_each(s.queue) q
                 WHERE (s.wakes != '[]' OR s.creation IS NOT NULL OR s.queue != '[]')
                   AND instr(s.queue,'thread-' || s.id)
                   AND json_extract(q.value,'$.id')='thread-' || s.id
                   AND json_extract(q.value,'$.delivery')='review'
                   AND json_extract(q.value,'$.route.source') IN restored",
            )?;
            let rows = query.query_map([serde_json::to_string(&sources)?], |row| {
                let status = if row.get(2)? {
                    SendStatus::Review
                } else {
                    SendStatus::Failed
                };
                Ok((row.get(0)?, row.get(1)?, status))
            })?;
            Ok(rows.collect::<rusqlite::Result<_>>()?)
        })
        .await
    }
}

pub(super) fn reconcile(
    db: &Connection,
    source: &str,
    items: &Resident,
) -> anyhow::Result<Vec<(usize, SendStatus)>> {
    use SendStatus::*;
    let mut pending = HashMap::<&str, HashMap<&str, usize>>::new();
    for item in items.iter() {
        let at = item.ord as usize;
        if let ItemBody::Dispatch {
            thread,
            sender,
            status: Sending | Queued | Steering | Unconfirmed,
            ..
        } = &item.body
        {
            if sender != source || item.id.starts_with("peer-") {
                continue;
            }
            pending.entry(thread).or_default().insert(&item.id, at);
        }
    }
    let mut changes = resolve(db, source, pending, false)?;
    changes.retain(
        |&(at, next)| matches!(items[at].body, ItemBody::Dispatch { status, .. } if status != next),
    );
    Ok(changes)
}

fn resolve(
    db: &Connection,
    source: &str,
    pending: HashMap<&str, HashMap<&str, usize>>,
    live: bool,
) -> anyhow::Result<Vec<(usize, SendStatus)>> {
    use SendStatus::*;
    let mut changes = Vec::new();
    for (target, pending_ids) in pending {
        if pending_history(db, target)? {
            continue;
        }
        // Reuse the prepared seeks and read each target's queue at most once.
        let mut ids = HashMap::new();
        for (id, at) in pending_ids {
            if let Some(status) = recorded(db, source, target, id)? {
                changes.push((at, status));
            } else {
                ids.insert(id, at);
            }
        }
        if ids.is_empty() {
            continue;
        }
        let (queue, preparing, creator) = db
            .query_row(
                "SELECT queue, creation IS NOT NULL, json_extract(timeline,'$.creator') FROM sessions WHERE id=?1",
                [target],
                |r| {
                    Ok((
                        json_field::<Vec<weft_proto::Queued>>(r, 0)?,
                        r.get::<_, bool>(1)?,
                        r.get::<_, Option<String>>(2)?,
                    ))
                },
            )
            .optional()?
            .unwrap_or_default();
        let receipt = crate::agenda::receipt_id(target);
        if preparing {
            ids.remove(receipt.as_str());
        } else if creator.as_deref() == Some(source) {
            if let Some(at) = ids.remove(receipt.as_str()) {
                changes.push((at, Started));
            }
        }
        for entry in queue {
            if entry
                .route
                .as_ref()
                .and_then(|route| route.source.as_deref())
                == Some(source)
            {
                if let Some(at) = ids.remove(entry.id.as_str()) {
                    // No replay of a native request whose acknowledgment was lost.
                    changes.push((
                        at,
                        if live {
                            entry.delivery.unwrap_or(Queued)
                        } else if entry.delivery == Some(Review) && entry.id == receipt {
                            Review
                        } else if entry.delivery.is_some() {
                            Unconfirmed
                        } else {
                            Queued
                        },
                    ));
                }
            }
        }
        if let Some(&at) = ids.get(receipt.as_str()) {
            if db
                .prepare_cached("SELECT 1 FROM rejected_threads WHERE source=?1 AND target=?2")?
                .exists([source, target])?
            {
                ids.remove(receipt.as_str());
                changes.push((at, Failed));
            }
        }
        // Missing evidence after deletion or rewind is not a refusal.
        changes.extend(ids.into_values().map(|at| (at, Unconfirmed)));
    }
    Ok(changes)
}

// A lost acknowledgement can be retried against the same preceding turn
// after a rewind. Live goal controls use notices as their prompt receipts.
// Only exceptional rows need a body lookup.
pub(super) fn retire_cut(
    db: &Connection,
    session: &str,
    start: u64,
    end: u64,
) -> rusqlite::Result<()> {
    db.execute(
        "INSERT OR IGNORE INTO withdrawn (session,id)
         SELECT h.session,h.id FROM item_outline h
         WHERE h.session=?1 AND h.ord>=?2 AND h.ord<?3 AND (
             h.id GLOB 'peer-*' OR h.kind='user' OR
             (h.kind IS NULL AND h.parent IS NULL AND
              (SELECT json_extract(body,'$.kind') FROM items
               WHERE session=h.session AND ord=h.ord) IN ('user','notice'))
         )",
        (session, start as i64, end as i64),
    )?;
    Ok(())
}

// Only the requested IDs are looked up. A withdrawal supersedes delivery.
pub(super) fn receipts(
    db: &Connection,
    id: &str,
    keys: &[String],
) -> anyhow::Result<(Vec<String>, Vec<String>)> {
    anyhow::ensure!(!super::pending_history(db, id)?, "incomplete thread");
    let mut stmt = db.prepare(
        "SELECT key.value, EXISTS(SELECT 1 FROM withdrawn WHERE session=?1 AND id=key.value),
             EXISTS(SELECT 1 FROM item_outline INDEXED BY message_position WHERE session=?1 AND id=key.value)
         FROM json_each(?2) key"
    )?;
    let mut rows = stmt.query((id, serde_json::to_string(keys)?))?;
    let (mut delivered, mut withdrawn) = (Vec::new(), Vec::new());
    while let Some(row) = rows.next()? {
        if row.get::<_, bool>(1)? {
            withdrawn.push(row.get(0)?);
        } else if row.get::<_, bool>(2)? {
            delivered.push(row.get(0)?);
        }
    }
    Ok((delivered, withdrawn))
}

impl Store {
    pub async fn receipts(
        &self,
        id: String,
        keys: Vec<String>,
    ) -> anyhow::Result<(Vec<String>, Vec<String>)> {
        self.read(move |db| receipts(&db, &id, &keys)).await
    }
}

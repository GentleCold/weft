//! The target commits a notification before the sender hears its outcome.
//! Reconcile unfinished receipts from that same snapshot after a restart.
//! This never delivers a message, reads a transcript or recreates a grant.
use super::*;
use std::collections::HashMap;
use weft_proto::{SendMode, SendStatus};

impl Store {
    pub(crate) async fn peer_receipt(
        &self,
        source: String,
        target: String,
        id: String,
        slot: tokio::sync::OwnedSemaphorePermit,
    ) -> anyhow::Result<SendStatus> {
        self.read(move |db| {
            let _slot = slot;
            let ids = HashMap::from([(id.as_str(), 0)]);
            let pending = HashMap::from([(target.as_str(), ids)]);
            Ok(resolve(&db, &source, pending, true)?
                .pop()
                .map_or(SendStatus::Unconfirmed, |(_, status)| status))
        })
        .await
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
    items: &[Item],
) -> anyhow::Result<Vec<(usize, SendStatus)>> {
    use SendStatus::*;
    let mut pending = HashMap::<&str, HashMap<&str, usize>>::new();
    for (at, item) in items.iter().enumerate() {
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
    for (target, mut ids) in pending {
        // One queue and one narrow lookup per target, even after a burst.
        let mut rows = db.prepare_cached(
            "SELECT h.id, json_quote(json_extract(i.body, '$.route.mode'))
             FROM item_outline h CROSS JOIN items i USING(session, ord)
             WHERE h.session=?1 AND h.kind IS NULL
             AND h.id IN (SELECT key FROM json_each(?2))
             AND json_extract(i.body, '$.kind')='user'
             AND json_extract(i.body, '$.route.source')=?3",
        )?;
        let delivered = rows.query_map(
            params![target, serde_json::to_string(&ids)?, source],
            |row| Ok((row.get::<_, String>(0)?, json_field::<SendMode>(row, 1)?)),
        )?;
        for row in delivered {
            let (id, mode) = row?;
            let status = match mode {
                SendMode::Queue => Started,
                SendMode::Steer => Steered,
                SendMode::Interrupt => Interrupted,
            };
            if let Some(at) = ids.remove(id.as_str()) {
                changes.push((at, status));
            }
        }
        if ids.is_empty() {
            continue;
        }
        let (queue, preparing) = db
            .query_row(
                "SELECT queue, creation IS NOT NULL FROM sessions WHERE id=?1",
                [target],
                |r| {
                    Ok((
                        json_field::<Vec<weft_proto::Queued>>(r, 0)?,
                        r.get::<_, bool>(1)?,
                    ))
                },
            )
            .optional()?
            .unwrap_or_default();
        let receipt = crate::agenda::receipt_id(target);
        if preparing {
            ids.remove(receipt.as_str());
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
        let mut withdrawn =
            db.prepare_cached("SELECT 1 FROM withdrawn WHERE session=?1 AND id=?2")?;
        for (id, at) in ids {
            // Missing evidence after deletion or rewind is not a refusal.
            changes.push((
                at,
                if withdrawn.exists([target, id])? {
                    Withdrawn
                } else {
                    Unconfirmed
                },
            ));
        }
    }
    Ok(changes)
}

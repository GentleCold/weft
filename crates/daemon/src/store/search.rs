use anyhow::{ensure, Context, Result};
use rusqlite::{params, Connection};
use weft_proto::{ItemBody, MessageHit, Passage, ReadThread};

use super::Store;
use crate::search::{Needle, MESSAGE_HITS};

// Keep the partial index outermost. NULL kinds include active and routed messages.
// Project a NULL on misses so even a fruitless scan yields after each candidate
// for cancellation, without copying nonmatching bodies into Rust.
const SEARCH: &str = "SELECT h.session, h.id, h.at,
        CASE WHEN i.body LIKE ?1 ESCAPE '!' THEN i.body END
    FROM item_outline h INDEXED BY search_messages CROSS JOIN items i USING(session,ord)
    WHERE h.parent IS NULL AND (h.kind IS NULL OR h.kind IN ('user','agent'))
      AND h.session NOT IN (SELECT target FROM pending_history)
    ORDER BY h.at DESC";

impl Store {
    /// The newest matching user and agent messages, and whether more exist.
    pub async fn search(&self, needle: Needle) -> anyhow::Result<(Vec<MessageHit>, bool)> {
        self.read_with_cancel(move |mut conn, request| {
            request.interrupt_on_cancel(&mut conn)?;
            scan(&conn, &needle, || request.0.is_closed())
        })
        .await
    }

    pub async fn passages(&self, id: String, read: ReadThread) -> anyhow::Result<Vec<Passage>> {
        self.read_with_cancel(move |mut conn, request| {
            request.interrupt_on_cancel(&mut conn)?;
            passages(&conn, &id, read, || request.check())
        })
        .await
    }
}

fn passages(
    db: &Connection,
    id: &str,
    read: ReadThread,
    check: impl Fn() -> Result<()>,
) -> Result<Vec<Passage>> {
    ensure!(!crate::store::pending_history(db, id)?, "incomplete thread");
    let limit = read.limit.unwrap_or(8).clamp(1, 32) as usize;
    let offset = read.offset.unwrap_or(0) as usize;
    let needle = read
        .search
        .as_deref()
        .map(|v| Needle::new(v).context("empty search"))
        .transpose()?;
    // A separate plan for exact references avoids scanning a long thread
    // backwards. Filter known tool rows before touching their payloads.
    let (index, filter) = if read.message.is_some() {
        ("message_position", "h.id=?3")
    } else {
        ("session_rows", "?3 IS NULL")
    };
    let mut stmt = db.prepare(&format!(
        "SELECT h.id,h.ord,h.at,json_extract(i.body,'$.kind')='user' AND json_extract(i.body,'$.route.wake_at') IS NULL,
                json_extract(i.body,'$.text'),json_extract(i.body,'$.route.source')
         FROM item_outline h INDEXED BY {index} CROSS JOIN items i USING(session,ord)
         WHERE h.session=?1 AND h.ord < ?2 AND h.parent IS NULL AND {filter}
           AND (h.kind IN ('user','agent') OR (h.kind IS NULL AND json_extract(i.body,'$.kind') IN ('user','agent')))
         ORDER BY h.ord DESC"
    ))?;
    let mut rows = stmt.query(params![id, read.before.unwrap_or(u32::MAX), read.message])?;
    let mut out = Vec::new();
    loop {
        check()?;
        let Some(row) = rows.next()? else { break };
        let raw = row.get::<_, String>(4)?;
        let (text, more) = if let Some(needle) = &needle {
            let Some(excerpt) = needle.excerpt(&raw) else {
                continue;
            };
            (excerpt, true)
        } else {
            let mut chars = raw.chars().skip(offset);
            let text: String = chars
                .by_ref()
                .take(if read.message.is_some() { 32768 } else { 4096 })
                .collect();
            (text, chars.next().is_some())
        };
        let source = row.get::<_, Option<String>>(5)?;
        out.push(Passage {
            id: row.get(0)?,
            ordinal: row.get(1)?,
            at: row.get::<_, i64>(2)? as u64,
            user: source.is_none() && row.get(3)?,
            source,
            text,
            more,
        });
        if out.len() >= limit {
            break;
        }
    }
    out.reverse();
    Ok(out)
}

fn scan(
    conn: &Connection,
    needle: &Needle,
    mut cancelled: impl FnMut() -> bool,
) -> anyhow::Result<(Vec<MessageHit>, bool)> {
    let mut stmt = conn.prepare(SEARCH)?;
    let mut rows = stmt.query([needle.like()])?;
    let mut hits = Vec::new();
    while !cancelled() {
        let Some(row) = rows.next()? else { break };
        let Some(body) = row.get_ref(3)?.as_str_or_null()? else {
            continue;
        };
        if !body.starts_with(r#"{"kind":"user""#) && !body.starts_with(r#"{"kind":"agent""#) {
            continue;
        }
        let (user, source, text) = match serde_json::from_str(body) {
            Ok(ItemBody::User { text, route, .. }) => {
                let author = route
                    .as_ref()
                    .is_none_or(|r| r.source.is_none() && r.wake_at.is_none());
                (author, route.and_then(|r| r.source), text)
            }
            Ok(ItemBody::Agent { text, .. }) => (false, None, text),
            _ => continue,
        };
        let Some(excerpt) = needle.excerpt(&text) else {
            continue;
        };
        if hits.len() == MESSAGE_HITS {
            return Ok((hits, true));
        }
        hits.push(MessageHit {
            session_id: row.get(0)?,
            item_id: row.get(1)?,
            user,
            source,
            at: row.get::<_, i64>(2)? as u64,
            excerpt,
        });
    }
    Ok((hits, false))
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::sync::oneshot;

    fn database() -> anyhow::Result<Connection> {
        let mut db = Connection::open_in_memory()?;
        crate::store::initialize(&mut db)?;
        Ok(db)
    }

    #[test]
    fn newest_first_without_sort_or_tool_scan() -> anyhow::Result<()> {
        let db = database()?;
        let mut explain = db.prepare(&format!("EXPLAIN QUERY PLAN {SEARCH}"))?;
        let plan = explain
            .query_map(["%hit%"], |row| row.get::<_, String>(3))?
            .collect::<rusqlite::Result<Vec<_>>>()?
            .join("\n");
        assert!(plan.contains("search_messages"), "{plan}");
        assert!(plan.contains("SEARCH i USING PRIMARY KEY"), "{plan}");
        assert!(!plan.contains("TEMP B-TREE"), "{plan}");

        db.execute_batch(r#"
            INSERT INTO items(session,ord,seq,id,at,parent,body) VALUES
            ('a',1,1,'plain',10,NULL,'{"kind":"user","text":"É!_%"}'),
            ('a',2,2,'child',50,'x','{"kind":"agent","text":"É!_%","done":true}'),
            ('a',3,3,'tool',60,NULL,'{"kind":"tool","status":"done","text":"É!_%"}'),
            ('b',1,1,'live',40,NULL,'{"kind":"agent","text":"É!_%","done":false}'),
            ('b',2,2,'peer',30,NULL,'{"kind":"user","route":{"source":"a","mode":"queue"},"text":"É!_%"}'),
            ('b',3,3,'wake',20,NULL,'{"kind":"user","route":{"wake_at":1,"mode":"queue"},"text":"É!_%"}'),
            ('b',4,4,'metadata',70,NULL,'{"kind":"user","references":["É!_%"],"text":"other"}'),
            ('b',5,5,'false',80,NULL,'{"kind":"agent","text":"X!_%","done":true}');
        "#)?;
        let needle = Needle::new("é!_%").unwrap();
        let mut rows = db.prepare(SEARCH)?;
        assert_eq!(rows.query_map([needle.like()], |_| Ok(()))?.count(), 6);
        let (hits, more) = scan(&db, &needle, || false)?;
        assert!(!more);
        let authors: Vec<_> = hits
            .iter()
            .map(|h| (h.item_id.as_str(), h.user, h.source.as_deref()))
            .collect();
        assert_eq!(
            authors,
            [
                ("live", false, None),
                ("peer", false, Some("a")),
                ("wake", false, None),
                ("plain", true, None),
            ]
        );
        Ok(())
    }

    #[test]
    fn stops_on_cancellation_even_between_misses() -> anyhow::Result<()> {
        let db = database()?;
        db.execute_batch(
            r#"
            WITH RECURSIVE n(x) AS (VALUES(1) UNION ALL SELECT x+1 FROM n WHERE x<1000)
            INSERT INTO items(session,ord,seq,id,at,body)
            SELECT 'a',x,x,x,x,'{"kind":"agent","text":"sample","done":true}' FROM n;
        "#,
        )?;
        let (request, receiver) = oneshot::channel::<()>();
        let mut receiver = Some(receiver);
        let mut checks = 0;
        let (hits, _) = scan(&db, &Needle::new("missing").unwrap(), || {
            checks += 1;
            if checks == 4 {
                drop(receiver.take());
            }
            request.is_closed()
        })?;
        assert_eq!(checks, 4);
        assert!(hits.is_empty());

        let needle = Needle::new("sample").unwrap();
        let mut steps = 0;
        let (hits, more) = scan(&db, &needle, || {
            steps += 1;
            false
        })?;
        assert!(more);
        assert_eq!(steps, MESSAGE_HITS + 1);
        assert_eq!(hits.len(), MESSAGE_HITS);
        assert_eq!(hits[0].at, 1000);
        db.execute("DELETE FROM items WHERE ord > ?1", [MESSAGE_HITS as i64])?;
        let (hits, more) = scan(&db, &needle, || false)?;
        assert_eq!(hits.len(), MESSAGE_HITS);
        assert!(!more);
        Ok(())
    }
}

//! Text from one user-selected remote thread. The route supplies the thread
//! identity. A cursor can only move within that thread.
use super::{text, Read, Store};
use anyhow::{ensure, Result};
use rusqlite::Connection;
use serde::{Deserialize, Serialize};
use std::collections::VecDeque;
use tokio::sync::Mutex;

pub(super) const BYTES: usize = 64 << 10;

#[derive(Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Cursor {
    ordinal: u32,
    // A page may stop inside a long message. Only resume the same version.
    partial: Option<(String, usize)>,
}

impl std::str::FromStr for Cursor {
    type Err = &'static str;
    fn from_str(text: &str) -> Result<Self, Self::Err> {
        let invalid = "use the before value returned by --messages";
        let mut parts = text.split(':');
        let ordinal = parts.next().and_then(|n| n.parse().ok()).ok_or(invalid)?;
        let partial = match (parts.next(), parts.next()) {
            (None, None) => None,
            (Some(stamp), Some(end))
                if parts.next().is_none()
                    && stamp.len() == 64
                    && stamp.bytes().all(|b| b.is_ascii_hexdigit()) =>
            {
                Some((stamp.to_owned(), end.parse().map_err(|_| invalid)?))
            }
            _ => return Err(invalid),
        };
        Ok(Self { ordinal, partial })
    }
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Request {
    pub before: Option<Cursor>,
    pub limit: u8,
}

#[derive(Clone, Copy, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub(super) enum Role {
    User,
    Agent,
}

#[derive(Serialize, Deserialize)]
struct Message {
    ordinal: u32,
    role: Role,
    text: String,
}

#[derive(Serialize, Deserialize)]
pub(crate) struct Page {
    messages: Vec<Message>,
    #[serde(skip_serializing_if = "Option::is_none")]
    before: Option<String>,
}

impl Page {
    pub(crate) fn from_peer(value: serde_json::Value, limit: u8) -> Result<Self> {
        let page: Self = serde_json::from_value(value)?;
        ensure!(
            page.messages.len() <= usize::from(limit)
                && page.messages.iter().map(|m| m.text.len()).sum::<usize>() <= BYTES
                && page
                    .before
                    .as_ref()
                    .is_none_or(|s| s.parse::<Cursor>().is_ok()),
            "invalid message page"
        );
        Ok(page)
    }
}

// The same committed-prompt check runs for every page and on reconnect.
// Seek only outline candidates before touching potentially large payloads.
pub(crate) fn references(db: &Connection) -> rusqlite::Result<rusqlite::Statement<'_>> {
    db.prepare(&format!(
        "SELECT i.id,json_extract(i.body,'$.references')
         FROM item_outline h INDEXED BY linked_items CROSS JOIN items i USING(session,ord)
         WHERE h.session=?1 AND {} AND (activity IS NULL OR activity & 8 != 0)
           AND h.parent IS NULL AND i.parent IS NULL
           AND json_extract(i.body,'$.kind')='user'
           AND json_type(i.body,'$.references')='array'",
        super::outline::LINKS
    ))
}

impl Store {
    pub(crate) async fn messages(
        &self,
        thread: String,
        page: Request,
        slot: tokio::sync::OwnedSemaphorePermit,
    ) -> Result<Page> {
        let permit = text::READERS.acquire().await?;
        let cache = self.text_pages.clone();
        self.read_with_cancel(move |mut db, cancel| {
            let _permits = (slot, permit);
            cancel.interrupt_on_cancel(&mut db)?;
            read(&db, &thread, page, &cache, cancel)
        })
        .await
    }
}

fn read(
    db: &Connection,
    thread: &str,
    request: Request,
    cache: &Mutex<VecDeque<text::Window>>,
    cancel: &Read,
) -> Result<Page> {
    ensure!((1..=32).contains(&request.limit), "invalid page size");
    ensure!(!super::pending_history(db, thread)?, "incomplete history");
    let before = request.before;
    let mut partial = before.as_ref().and_then(|c| c.partial.as_ref());
    let end = before.as_ref().map_or(i64::MAX, |c| {
        i64::from(c.ordinal) + i64::from(partial.is_some())
    });
    // Bit 8 marks top-level, non-routed prompts. A live agent reply has
    // no completed kind yet, but always has an outline preview.
    let mut statement = db.prepare(
        "SELECT ord,octets,parts & 8 FROM item_outline
         WHERE session=?1 AND ord<?2 AND parent IS NULL AND
           (parts & 8 != 0 OR kind='agent' OR
            (kind IS NULL AND preview IS NOT NULL AND
             (preview='' OR json_extract(preview,'$.kind')='agent')))
         ORDER BY ord DESC",
    )?;
    let mut inline = db.prepare(
        "SELECT json_extract(body,'$.kind'),json_extract(body,'$.text')
         FROM items WHERE session=?1 AND ord=?2
           AND json_extract(body,'$.kind') IN ('user','agent')
           AND json_extract(body,'$.route.source') IS NULL
           AND json_extract(body,'$.route.wake_at') IS NULL",
    )?;
    // Unlike a large agent reply, a prompt may consist solely of attachment
    // metadata. Test only whether text exists when it would start a new page.
    let mut prompt_text = db.prepare(
        "SELECT 1 FROM items WHERE session=?1 AND ord=?2 AND json_extract(body,'$.text')<>''",
    )?;
    let mut rows = statement.query((thread, end))?;
    let mut messages: Vec<Message> = Vec::new();
    let mut next = None;
    let mut remaining = BYTES;
    while let Some(row) = rows.next()? {
        cancel.check()?;
        let ordinal: u32 = row.get(0)?;
        let large = row.get::<_, u32>(1)? as usize > BYTES;
        // Never load a large reply just to decide whether a cursor is needed.
        if large {
            if let Some(last) = messages.last() {
                if row.get::<_, i64>(2)? != 0 && !prompt_text.exists((thread, ordinal))? {
                    continue;
                }
                next = Some(last.ordinal.to_string());
                break;
            }
        }
        let (role, text) = if large {
            let continuation = partial.take();
            let resume = continuation.map(|(_, end)| *end);
            if let Some(end) = resume {
                ensure!(
                    before.as_ref().is_some_and(|c| c.ordinal == ordinal) && end > 0,
                    "message changed"
                );
            }
            let part = text::message_suffix(db, cache, thread, ordinal.into(), resume, cancel)?;
            if let Some((expected, _)) = continuation {
                ensure!(*expected == part.stamp, "message changed");
            }
            if part.start > 0 {
                next = Some(format!("{ordinal}:{}:{}", part.stamp, part.start));
            }
            (part.role, part.text)
        } else {
            ensure!(partial.is_none(), "message changed");
            let mut values = inline.query((thread, ordinal))?;
            let Some(value) = values.next()? else {
                continue;
            };
            let role = match value.get_ref(0)?.as_str()? {
                "user" => Role::User,
                "agent" => Role::Agent,
                _ => anyhow::bail!("invalid conversation row"),
            };
            (role, value.get::<_, String>(1)?)
        };
        if text.is_empty() {
            continue;
        }
        if messages.len() == usize::from(request.limit) || text.len() > remaining {
            next = messages.last().map(|last| last.ordinal.to_string());
            break;
        }
        remaining -= text.len();
        messages.push(Message {
            ordinal,
            role,
            text,
        });
        if next.is_some() {
            break;
        }
    }
    ensure!(partial.is_none(), "message changed");
    messages.reverse();
    Ok(Page {
        messages,
        before: next,
    })
}

#[cfg(test)]
pub(crate) fn test_database() -> Result<Connection> {
    let mut db = Connection::open_in_memory()?;
    super::initialize(&mut db)?;
    Ok(db)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn reference_lookup_skips_unrelated_bodies() -> Result<()> {
        let db = test_database()?;
        db.execute_batch(
            r#"
            INSERT INTO items(session,ord,seq,id,parent,body) VALUES
            ('a',0,1,'p',NULL,'{"kind":"user","references":["target"]}'),
            ('a',1,2,'child','t','{"kind":"user","references":["other"]}'),
            ('a',2,3,'t',NULL,'{"kind":"tool","references":["other"]}'),
            ('b',0,1,'elsewhere',NULL,'{"kind":"user","references":["other"]}');
            WITH RECURSIVE ord(n) AS (VALUES(3) UNION ALL SELECT n+1 FROM ord WHERE n<1000)
            INSERT INTO items(session,ord,seq,id,body)
              SELECT 'a',n,n+1,'a'||n,'{"kind":"agent","text":"unrelated","done":true}' FROM ord;
        "#,
        )?;
        let mut query = references(&db)?;
        let prompts = query
            .query_map(["a"], |row| row.get::<_, String>(0))?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        assert_eq!(prompts, ["p"]);
        assert!(query.get_status(rusqlite::StatementStatus::VmStep) < 500);
        Ok(())
    }

    fn page(db: &Connection, before: Option<&str>, limit: u8) -> Result<Page> {
        let (sender, _receiver) = tokio::sync::oneshot::channel();
        let cancel = Read(sender.into());
        let request = Request {
            before: before.map(|s| s.parse().unwrap()),
            limit,
        };
        read(db, "a", request, &Mutex::default(), &cancel)
    }

    #[test]
    fn oversized_replies_use_versioned_windows_in_reverse() -> Result<()> {
        let db = test_database()?;
        let (sender, _receiver) = tokio::sync::oneshot::channel();
        let cancel = Read(sender.into());
        let cache = Mutex::default();
        let text = "a织🧵\\\n".repeat(1 << 20);
        db.execute(
            "INSERT INTO items(session,ord,seq,id,body) VALUES('a',0,1,'long',?1)",
            [json!({"kind":"agent","text":text,"done":false}).to_string()],
        )?;
        let mut end = text.len();
        let mut first = None;
        let mut before = None;
        loop {
            let page = read(&db, "a", Request { before, limit: 8 }, &cache, &cancel)?;
            let part = &page.messages[0].text;
            assert!((1..=BYTES).contains(&part.len()));
            assert_eq!(part, &text[end - part.len()..end]);
            end -= part.len();
            let Some(cursor) = page.before else {
                break;
            };
            first.get_or_insert_with(|| cursor.clone());
            before = Some(cursor.parse().unwrap());
        }
        assert_eq!(end, 0);
        assert!(!cache.blocking_lock().is_empty());
        let other = text.replace('a', "b");
        db.execute(
            "UPDATE items SET body=?1",
            [json!({"kind":"agent","text":other,"done":false}).to_string()],
        )?;
        let stale = Request {
            before: Some(first.unwrap().parse().unwrap()),
            limit: 8,
        };
        assert!(read(&db, "a", stale, &cache, &cancel).is_err());
        let page = read(
            &db,
            "a",
            Request {
                before: None,
                limit: 8,
            },
            &cache,
            &cancel,
        )?;
        assert!(other.ends_with(&page.messages[0].text));
        Ok(())
    }

    #[test]
    fn medium_prompts_reuse_the_original_window_until_rewritten() -> Result<()> {
        let db = test_database()?;
        let text = "u".repeat(8 * BYTES);
        let original = json!({"kind":"user","text":text}).to_string();
        db.execute(
            "INSERT INTO items(session,ord,seq,id,body) VALUES('a',0,1,'prompt',?1)",
            [&original],
        )?;
        // An existing database can hold an original without an explicit nonce.
        db.execute("DELETE FROM text_revisions", [])?;
        let (sender, _receiver) = tokio::sync::oneshot::channel();
        let cancel = Read(sender.into());
        let cache = Mutex::default();
        let fetch = |before| read(&db, "a", Request { before, limit: 1 }, &cache, &cancel);
        db.execute(
            "INSERT INTO items(session,ord,seq,id,body) VALUES('a',1,2,'recent',?1)",
            [json!({"kind":"agent","text":"latest","done":true}).to_string()],
        )?;
        let short = fetch(None)?;
        assert_eq!(short.messages[0].text, "latest");
        assert!(cache.blocking_lock().is_empty());
        let newest = fetch(Some(short.before.unwrap().parse().unwrap()))?;
        let cursor: Cursor = newest.before.unwrap().parse().unwrap();
        assert!(matches!(newest.messages[0].role, Role::User));
        assert_eq!(fetch(Some(cursor.clone()))?.messages[0].text.len(), BYTES);
        assert_eq!(cache.blocking_lock().len(), 1);
        db.execute(
            "UPDATE items SET body=?1 WHERE ord=0",
            [json!({"kind":"user","text":"v".repeat(text.len())}).to_string()],
        )?;
        assert!(fetch(Some(cursor.clone())).is_err());
        db.execute("DELETE FROM items", [])?;
        db.execute(
            "INSERT INTO items(session,ord,seq,id,body) VALUES('a',0,1,'prompt',?1)",
            [original],
        )?;
        assert!(fetch(Some(cursor)).is_err());
        Ok(())
    }

    #[test]
    fn a_full_page_does_not_advertise_filtered_history() -> Result<()> {
        let db = test_database()?;
        db.execute_batch(
            r#"
            INSERT INTO items(session,ord,seq,id,body) VALUES
            ('a',0,1,'wake','{"kind":"user","text":"scheduled","route":{"wake_at":2}}'),
            ('a',1,2,'peer','{"kind":"user","text":"forwarded","route":{"source":"b"}}'),
            ('a',2,3,'note','{"kind":"notice","text":"status"}'),
            ('a',3,4,'empty','{"kind":"user","text":"","attachments":[{"path":"file"}]}'),
            ('a',5,6,'reply','{"kind":"agent","text":"only message","done":true}');
        "#,
        )?;
        db.execute(
            "INSERT INTO items(session,ord,seq,id,body) VALUES('a',4,5,'upload',?1)",
            [
                json!({"kind":"user","text":"","attachments":[{"path":"x".repeat(BYTES)}]})
                    .to_string(),
            ],
        )?;
        let result = page(&db, None, 1)?;
        assert_eq!(result.messages.len(), 1);
        assert!(result.before.is_none());
        Ok(())
    }

    #[test]
    fn only_selected_thread_prose_in_stable_pages() -> Result<()> {
        let db = test_database()?;
        db.execute_batch(r#"
            INSERT INTO items(session,ord,seq,id,parent,body) VALUES
            ('a',0,1,'prompt',NULL,'{"kind":"user","text":"one","attachments":[{"path":"private"}]}'),
            ('a',1,2,'thought',NULL,'{"kind":"thought","text":"hidden","done":true}'),
            ('a',2,3,'nested','tool','{"kind":"agent","text":"nested"}'),
            ('a',3,4,'tool',NULL,'{"kind":"tool","text":"secret"}'),
            ('a',4,5,'wake',NULL,'{"kind":"user","text":"scheduled","route":{"wake_at":2}}'),
            ('a',5,6,'peer',NULL,'{"kind":"user","text":"incoming","route":{"source":"b"}}'),
            ('a',6,7,'question',NULL,'{"kind":"question","text":"hidden","answers":["private"]}'),
            ('a',7,8,'empty',NULL,'{"kind":"user","text":""}'),
            ('a',8,9,'reply',NULL,'{"kind":"agent","text":"two","done":true}'),
            ('a',9,10,'live',NULL,'{"kind":"agent","text":"three","done":false}'),
            ('b',10,11,'other',NULL,'{"kind":"user","text":"another thread"}');
        "#)?;
        let recent = page(&db, None, 2)?;
        assert!(Page::from_peer(json!(recent), 1).is_err());
        assert!(Page::from_peer(json!({"messages":[],"before":"other"}), 2).is_err());
        assert_eq!(
            json!(recent),
            json!({"messages":[
            {"ordinal":8,"role":"agent","text":"two"},
            {"ordinal":9,"role":"agent","text":"three"}],"before":"8"})
        );
        db.execute(
            "INSERT INTO items(session,ord,seq,id,body) VALUES('a',10,11,'new',?1)",
            [json!({"kind":"user","text":"newer"}).to_string()],
        )?;
        let old = page(&db, recent.before.as_deref(), 2)?;
        assert_eq!(
            json!(old),
            json!({"messages":[{"ordinal":0,"role":"user","text":"one"}]})
        );
        for limit in [0, 33] {
            assert!(page(&db, None, limit).is_err());
        }
        db.execute(
            "INSERT INTO pending_history(target,token) VALUES('a','fork')",
            [],
        )?;
        assert!(page(&db, None, 8).is_err());
        Ok(())
    }

    #[test]
    fn long_text_resumes_on_utf8_boundaries_at_the_same_revision() -> Result<()> {
        let db = test_database()?;
        let text = "织".repeat(BYTES);
        db.execute(
            "INSERT INTO items(session,ord,seq,id,body) VALUES('a',0,5,'long',?1)",
            [json!({"kind":"agent","text":text,"done":true}).to_string()],
        )?;
        let mut result = String::new();
        let mut before = None;
        loop {
            let part = page(&db, before.as_deref(), 32)?;
            let fragment = &part.messages[0].text;
            assert!((1..=BYTES).contains(&fragment.len()));
            result.insert_str(0, fragment);
            before = part.before;
            if before.is_none() {
                break;
            }
        }
        assert_eq!(result, text);
        let cursor = page(&db, None, 1)?.before.unwrap();
        let stamp = cursor.split(':').nth(1).unwrap();
        for (ord, end) in [(0, 0), (0, 1), (0, 9999999), (1, 3)] {
            assert!(page(&db, Some(&format!("{ord}:{stamp}:{end}")), 1).is_err());
        }
        let first = page(&db, None, 1)?;
        db.execute("UPDATE items SET body=replace(body,'织','编')", [])?;
        assert!(page(&db, first.before.as_deref(), 1).is_err());
        let first = page(&db, None, 1)?;
        db.execute("UPDATE items SET seq=6", [])?;
        assert!(page(&db, first.before.as_deref(), 1).is_err());
        Ok(())
    }
}

//! Text from one user-selected remote thread. The route supplies the thread
//! identity. A cursor can only move within that thread.
use anyhow::{ensure, Context, Result};
use rusqlite::Connection;
use serde::{Deserialize, Serialize};

const BYTES: usize = 64 << 10;

#[derive(Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Cursor {
    ordinal: u32,
    // A page may stop inside a long message. Only resume the same version.
    partial: Option<(i64, usize)>,
}

impl std::str::FromStr for Cursor {
    type Err = &'static str;
    fn from_str(text: &str) -> Result<Self, Self::Err> {
        let invalid = "use the before value returned by --messages";
        let mut parts = text.split(':');
        let ordinal = parts.next().and_then(|n| n.parse().ok()).ok_or(invalid)?;
        let partial = match (parts.next(), parts.next()) {
            (None, None) => None,
            (Some(seq), Some(end)) if parts.next().is_none() => Some((
                seq.parse().map_err(|_| invalid)?,
                end.parse().map_err(|_| invalid)?,
            )),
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

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
enum Role {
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
pub(super) struct Page {
    messages: Vec<Message>,
    #[serde(skip_serializing_if = "Option::is_none")]
    before: Option<String>,
}

impl Page {
    pub(super) fn from_peer(value: serde_json::Value, limit: u8) -> Result<Self> {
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

pub(super) fn read(db: &Connection, thread: &str, request: Request) -> Result<Page> {
    ensure!((1..=32).contains(&request.limit), "invalid page size");
    ensure!(
        !crate::store::pending_history(db, thread)?,
        "incomplete history"
    );
    let before = request.before;
    let mut partial = before.as_ref().and_then(|c| c.partial);
    let end = before.as_ref().map_or(i64::MAX, |c| {
        i64::from(c.ordinal) + i64::from(partial.is_some())
    });
    // Read only the two prose kinds. Skip nested activity, forwarded
    // messages and wake instructions. Live rows can have a null outline kind.
    let mut statement = db.prepare(
        "SELECT h.ord,h.seq,json_extract(i.body,'$.kind'),json_extract(i.body,'$.text')
         FROM item_outline h INDEXED BY session_rows CROSS JOIN items i USING(session,ord)
         WHERE h.session=?1 AND h.ord<?2 AND h.parent IS NULL
           AND (h.kind IN ('user','agent') OR h.kind IS NULL)
           AND json_extract(i.body,'$.kind') IN ('user','agent')
           AND json_extract(i.body,'$.route.source') IS NULL
           AND json_extract(i.body,'$.route.wake_at') IS NULL
         ORDER BY h.ord DESC",
    )?;
    let mut rows = statement.query((thread, end))?;
    let mut messages: Vec<Message> = Vec::new();
    let mut next = None;
    let mut remaining = BYTES;
    while let Some(row) = rows.next()? {
        let ordinal = row.get(0)?;
        let seq: i64 = row.get(1)?;
        let role = match row.get_ref(2)?.as_str()? {
            "user" => Role::User,
            "agent" => Role::Agent,
            _ => anyhow::bail!("invalid conversation row"),
        };
        let text = row.get_ref(3)?.as_str()?;
        let text = if let Some((version, end)) = partial.take() {
            ensure!(
                before.as_ref().is_some_and(|c| c.ordinal == ordinal) && version == seq && end > 0,
                "message changed"
            );
            text.get(..end).context("invalid cursor")?
        } else {
            text
        };
        if text.is_empty() {
            continue;
        }
        if messages.len() == usize::from(request.limit)
            || !messages.is_empty() && text.len() > remaining
        {
            next = messages.last().map(|last| last.ordinal.to_string());
            break;
        }
        let start = text.ceil_char_boundary(text.len().saturating_sub(remaining));
        let text = &text[start..];
        remaining -= text.len();
        messages.push(Message {
            ordinal,
            role,
            text: text.to_owned(),
        });
        if start > 0 {
            next = Some(format!("{ordinal}:{seq}:{start}"));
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
mod tests {
    use super::*;
    use serde_json::json;

    fn database() -> Result<(tempfile::TempDir, Connection)> {
        let dir = tempfile::tempdir()?;
        let path = dir.path().join("db");
        let uploads = crate::uploads::Uploads::new(dir.path().join("uploads"));
        let _store = crate::store::Store::open(&path, uploads, "test")?;
        Ok((dir, Connection::open(path)?))
    }

    fn page(db: &Connection, before: Option<&str>, limit: u8) -> Result<Page> {
        read(
            db,
            "a",
            Request {
                before: before.map(|s| s.parse().unwrap()),
                limit,
            },
        )
    }

    #[test]
    fn only_selected_thread_prose_in_stable_pages() -> Result<()> {
        let (_dir, db) = database()?;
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
        let (_dir, db) = database()?;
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
        for bad in ["0:5:0", "0:5:1", "0:5:9999999", "1:5:3"] {
            assert!(page(&db, Some(bad), 1).is_err());
        }
        let first = page(&db, None, 1)?;
        db.execute("UPDATE items SET seq=6", [])?;
        assert!(page(&db, first.before.as_deref(), 1).is_err());
        Ok(())
    }
}

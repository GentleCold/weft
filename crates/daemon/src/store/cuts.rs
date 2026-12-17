//! Indexed reads for forks, rewinds and review. The owning session flushes
//! the selected prefix before looking up a checkpoint.

use anyhow::{ensure, Result};
use weft_proto::Delivery;

use super::*;

pub(crate) struct Cut {
    pub marked: bool,
    pub reopen: Vec<Item>,
    pub retire: Vec<(String, Vec<String>)>,
}

/// Returning None means that no turn follows the selected reply. A turn
/// with no saved native origin is different: it only allows a visible fork.
fn next_turn(
    db: &Connection,
    id: &str,
    ord: u32,
    seq: u64,
) -> Result<Option<(usize, Option<Origin>)>> {
    ensure!(
        db.prepare(
            "SELECT 1 FROM item_outline WHERE session=?1 AND ord=?2 AND seq=?3
         AND parent IS NULL AND kind='agent'"
        )?
        .exists((id, ord, seq as i64))?,
        "the reply changed"
    );
    let mut next: Option<i64> = db.query_row(
        &format!(
            "SELECT min(ord) FROM item_outline INDEXED BY turn_starts
         WHERE session=?1 AND ord>?2 AND {}",
            outline::TURN
        ),
        (id, ord),
        |r| r.get(0),
    )?;
    // During an upgrade, routed prompts in the unindexed range are
    // exceptions. Check those up to the first known turn, in order.
    let mut query = db.prepare(&format!(
        "SELECT ord FROM item_outline INDEXED BY recovery_items
         WHERE session=?1 AND ord>?2 AND ord<?3 AND {} AND parent IS NULL
         AND activity IS NULL ORDER BY ord",
        outline::RECOVER
    ))?;
    let mut rows = query.query((id, ord, next.unwrap_or(i64::MAX)))?;
    while let Some(r) = rows.next()? {
        let at: i64 = r.get(0)?;
        if content(db, id, at)?.starts_turn() {
            next = Some(at);
            break;
        }
    }
    let Some(at) = next else { return Ok(None) };
    let point: Option<String> = db.query_row(
        "SELECT point FROM item_outline WHERE session=?1 AND ord=?2",
        (id, at),
        |r| r.get(0),
    )?;
    Ok(Some((
        at as usize,
        point
            .map(|s| serde_json::from_str(&s))
            .transpose()?
            .flatten(),
    )))
}

fn content(db: &Connection, id: &str, at: i64) -> Result<ItemBody> {
    Ok(db
        .prepare_cached("SELECT body FROM items WHERE session=?1 AND ord=?2")?
        .query_row((id, at), |r| json_field(r, 0))?)
}

/// Only a later reply can take its answer out of an earlier question.
/// A rewind must also retire all discarded cross-machine grants.
fn cut(db: &Connection, id: &str, end: usize, rewind: bool) -> Result<Cut> {
    let mut result = Cut {
        marked: end == 0,
        reopen: vec![],
        retire: vec![],
    };
    if !rewind && end != 0 {
        let kind: Option<String> = db.query_row(
            "SELECT kind FROM item_outline WHERE session=?1 AND ord=?2",
            (id, end as i64 - 1),
            |r| r.get(0),
        )?;
        result.marked = kind.is_none()
            && matches!(
                content(db, id, (end-1) as i64)?, ItemBody::Notice { text, .. } if text == "forked"
            );
    }
    let mut query = db.prepare(&format!(
        "SELECT ord,id FROM item_outline INDEXED BY linked_items
         WHERE session=?1 AND ord>=?2 AND {} AND (?3 OR activity IS NULL OR activity & 4 != 0)
         ORDER BY ord",
        outline::LINKS
    ))?;
    let mut rows = query.query((id, end as i64, rewind))?;
    while let Some(row) = rows.next()? {
        let ItemBody::User {
            reply_to,
            references,
            ..
        } = content(db, id, row.get(0)?)?
        else {
            continue;
        };
        if let (true, Some(refs)) = (rewind, references) {
            result.retire.push((row.get(1)?, refs));
        }
        let Some(key) = reply_to else { continue };
        let Some(mut question) = resident::question(db, id, &key, end)? else {
            continue;
        };
        if let ItemBody::Question {
            delivery: Delivery::FollowUp,
            answers,
            ..
        } = &mut question.body
        {
            *answers = None;
            result.reopen.push(question);
        }
    }
    Ok(result)
}

impl Store {
    pub async fn last_reply(&self, id: String, end: usize) -> Result<Option<(u32, u64)>> {
        self.read(move |db| {
            ensure!(!pending_history(&db, &id)?, "incomplete thread");
            Ok(db
                .query_row(
                    "SELECT ord,seq FROM item_outline INDEXED BY completed_replies
                 WHERE session=?1 AND ord<?2 AND parent IS NULL AND kind='agent'
                 ORDER BY ord DESC LIMIT 1",
                    (id, end as i64),
                    |r| Ok((r.get(0)?, r.get::<_, i64>(1)? as u64)),
                )
                .optional()?)
        })
        .await
    }

    pub async fn next_turn(
        &self,
        id: String,
        ord: u32,
        seq: u64,
    ) -> Result<Option<(usize, Option<Origin>)>> {
        self.read(move |db| {
            ensure!(!pending_history(&db, &id)?, "incomplete thread");
            next_turn(&db, &id, ord, seq)
        })
        .await
    }

    pub async fn cut(&self, id: String, end: usize, rewind: bool) -> Result<Cut> {
        self.read(move |db| {
            ensure!(!pending_history(&db, &id)?, "incomplete thread");
            cut(&db, &id, end, rewind)
        })
        .await
    }

    pub async fn completed(&self, id: String, replies: Vec<(u32, u64)>) -> Result<bool> {
        self.read(move |db| {
            ensure!(!pending_history(&db, &id)?, "incomplete thread");
            let mut query = db.prepare("SELECT 1 FROM item_outline WHERE session=?1 AND ord=?2 AND seq=?3 AND kind='agent'")?;
            for (at, seq) in replies {
                if !query.exists((&id,at,seq as i64))? { return Ok(false); }
            }
            Ok(true)
        }).await
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn restores_only_crossing_answers_and_references() -> Result<()> {
        let mut db = Connection::open_in_memory()?;
        schema(&db)?;
        outline::start(&mut db, Path::new(":memory:"))?;
        db.execute_batch(r#"
           INSERT INTO items(session,ord,id,seq,body) VALUES
            ('s',0,'q',8,'{"kind":"question","delivery":"follow_up","questions":[],"answers":["yes"]}'),
            ('s',1,'a',2,'{"kind":"agent","text":"End","done":true}'),
            ('s',2,'g',3,'{"kind":"user","text":"Extra","route":{"source":null,"mode":"steer"}}'),
            ('s',3,'p',4,'{"kind":"user","text":"Reply","reply_to":"q","references":["b"]}'),
            ('s',4,'n',5,'{"kind":"notice","level":"info","text":"forked"}');
           UPDATE items SET point='{"session":"s","at":"turn"}' WHERE ord=3;
        "#)?;
        for _ in 0..2 {
            ensure!(next_turn(&db, "s", 1, 3).is_err());
            let (end, origin) = next_turn(&db, "s", 1, 2)?.unwrap();
            assert_eq!(end, 3);
            assert_eq!(origin.unwrap().at.as_deref(), Some("turn"));
            let change = cut(&db, "s", end, true)?;
            assert_eq!(change.retire, [("p".into(), vec!["b".into()])]);
            assert!(matches!(
                change.reopen.as_slice(),
                [Item {
                    ord: 0,
                    body: ItemBody::Question { answers: None, .. },
                    ..
                }]
            ));
            assert!(cut(&db, "s", end, false)?.retire.is_empty());
            assert!(cut(&db, "s", 0, true)?.reopen.is_empty());
            let all = cut(&db, "s", 5, false)?;
            assert!(all.marked && all.reopen.is_empty());
            db.execute("UPDATE item_outline SET activity=NULL", [])?;
        }
        Ok(())
    }
}

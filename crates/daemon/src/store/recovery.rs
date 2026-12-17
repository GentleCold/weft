//! Reconcile offline attachments after restoring a thread to another machine.
//! Only search references in this thread. Never accept a path from the caller.

use std::collections::HashSet;
use std::path::Path;

use anyhow::{ensure, Result};
use rusqlite::Connection;
use weft_proto::Attachment;

use super::{json_field, Store};
use crate::uploads::References;

impl Store {
    pub async fn resolve_uploads(
        &self,
        session: String,
        ids: Vec<String>,
    ) -> Result<Vec<Attachment>> {
        self.read_with_cancel(move |mut db, request| {
            request.interrupt_on_cancel(&mut db)?;
            lookup(&db, &session, ids, || request.check())
        })
        .await
    }
}

fn lookup(
    db: &Connection,
    session: &str,
    ids: Vec<String>,
    check: impl Fn() -> Result<()>,
) -> Result<Vec<Attachment>> {
    ensure!(
        ids.len() <= 128
            && ids
                .iter()
                .all(|id| id.len() == 32 && id.bytes().all(|b| b.is_ascii_hexdigit())),
        "invalid upload list"
    );
    // Cleanup still counts uploads in a pending rewind. A reader must
    // never resolve a file from the partially removed suffix.
    ensure!(!super::pending_history(db, session)?, "incomplete thread");
    let mut wanted: HashSet<_> = ids.into_iter().map(|id| id.to_ascii_lowercase()).collect();
    let mut found = Vec::new();
    // A draft may name old uploads on a thread with millions of messages.
    // Seek only the newest prompt for each requested token.
    let mut stmt = db.prepare(
        "SELECT body -> '$.attachments' FROM items WHERE session=?1 AND ord IN (
            SELECT (SELECT ord FROM upload_owners INDEXED BY upload_by_token
                WHERE token=wanted.value AND session=?1 AND ord>=0 ORDER BY ord DESC LIMIT 1)
            FROM json_each(?2) wanted
        ) ORDER BY ord DESC",
    )?;
    let mut rows = stmt.query((session, serde_json::to_string(&wanted)?))?;
    while !wanted.is_empty() {
        check()?;
        let Some(row) = rows.next()? else { break };
        if row.get_ref(0)?.data_type() == rusqlite::types::Type::Null {
            continue;
        }
        let files: Vec<Attachment> = json_field(row, 0)?;
        for file in files {
            if References::id(Path::new(&file.path)).is_some_and(|id| wanted.remove(&id)) {
                found.push(file);
            }
        }
    }
    Ok(found)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::store::{outline, schema, upload_refs};

    #[test]
    fn rewinding_hides_uploads_from_readers_but_keeps_them_for_cleanup() -> Result<()> {
        let mut db = Connection::open_in_memory()?;
        schema(&db)?;
        outline::start(&mut db, Path::new(":memory:"))?;
        let id = "a".repeat(32);
        let path = format!("/data/{id}.txt");
        let body = serde_json::json!({
            "kind":"user","text":"photo","attachments":[
                {"path":path,"size":3,"name":"photo.txt","mime":"text/plain"}
            ]
        });
        db.execute_batch(
            r#"INSERT INTO sessions(id) VALUES('s');
               WITH RECURSIVE n(x) AS (SELECT 0 UNION ALL SELECT x+1 FROM n WHERE x<300)
               INSERT INTO items(session,ord,id,seq,body)
               SELECT 's',x,'m'||x,x+1,'{"kind":"user","text":"prompt"}' FROM n;"#,
        )?;
        db.execute("UPDATE items SET body=?1 WHERE ord=300", [body.to_string()])?;
        let tx = db.transaction()?;
        let job = crate::store::trimming::Trim::begin(&tx, "s", Some(1))?.unwrap();
        tx.commit()?;
        assert!(upload_refs::attachments(&db, None)?.contains(&path));
        assert!(lookup(&db, "s", vec![id.clone()], || Ok(())).is_err());
        assert!(job.advance(&mut db, &mut false)?);
        assert!(lookup(&db, "s", vec![id], || Ok(()))?.is_empty());
        Ok(())
    }

    #[test]
    fn find_only_requested_uploads_on_the_correct_thread() -> Result<()> {
        let mut db = Connection::open_in_memory()?;
        schema(&db)?;
        outline::start(&mut db, Path::new(":memory:"))?;
        let first = "a".repeat(32);
        let other = "b".repeat(32);
        for (thread, id) in [("s", &first), ("other", &other)] {
            let body = serde_json::json!({
                "kind":"user","text":"earlier", "attachments":[
                    {"path":format!("/data/{id}.txt"), "size":3, "name":"same.txt", "mime":"text/plain"}
                ]
            });
            db.execute(
                "INSERT INTO items(session,ord,id,seq,body) VALUES (?1,0,'p',1,?2)",
                (thread, body.to_string()),
            )?;
        }
        let files = lookup(&db, "s", vec![first.clone(), other, first.clone()], || {
            Ok(())
        })?;
        assert_eq!(files.len(), 1);
        assert_eq!(files[0].path, format!("/data/{first}.txt"));
        assert!(lookup(&db, "s", vec!["bad".into()], || Ok(())).is_err());
        assert!(lookup(&db, "s", vec![first], || anyhow::bail!("cancelled")).is_err());
        Ok(())
    }
}

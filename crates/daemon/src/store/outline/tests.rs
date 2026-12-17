use super::*;

// A released database with a populated outline and no panel flags.
fn prior(db: &mut Connection) -> Result<()> {
    crate::store::schema(db)?;
    db.execute_batch(&format!(
        r#"WITH RECURSIVE slots(n) AS (SELECT 0 UNION ALL SELECT n+1 FROM slots WHERE n<299)
           INSERT INTO items(session,ord,id,seq,body)
               SELECT 't', n, 'm'||n, n+1, '{{"kind":"user","text":"test"}}' FROM slots;
           CREATE TABLE item_outline (
               session TEXT NOT NULL, ord INTEGER NOT NULL, id TEXT NOT NULL,
               seq INTEGER NOT NULL, at INTEGER NOT NULL, parent TEXT, point TEXT,
               kind TEXT, preview TEXT, PRIMARY KEY(session,ord)
           ) WITHOUT ROWID;
           INSERT INTO item_outline SELECT session,ord,id,seq,at,parent,point,{HEAD},{PREVIEW}
               FROM (SELECT *,{CATEGORY} AS category FROM items);
           CREATE INDEX recent_messages ON item_outline(session,ord) WHERE preview IS NOT NULL;
           CREATE TRIGGER outline_delete AFTER DELETE ON items BEGIN
               DELETE FROM item_outline WHERE session=old.session AND ord=old.ord;
           END;"#,
    ))?;
    Ok(())
}

#[tokio::test]
async fn failed_page_isolated_until_restart_preserves_items_and_cursor() -> Result<()> {
    let dir = tempfile::tempdir_in(".")?;
    let path = dir.path().join("store.db");
    let mut db = weft_common::open_database(&path)?;
    prior(&mut db)?;
    db.execute_batch(
        "INSERT INTO items(session,ord,id,seq,body)
             SELECT 'z',ord,id,seq,body FROM items WHERE ord=0;
         INSERT INTO item_outline
             SELECT 'z',ord,id,seq,at,parent,point,kind,preview FROM item_outline WHERE ord=0;
         CREATE TEMP TABLE original AS SELECT * FROM items;",
    )?;
    schema(&mut db)?;
    db.execute_batch(
        "CREATE TRIGGER fail_page BEFORE UPDATE OF parts ON item_outline
         WHEN new.session='t' AND new.ord=150 BEGIN SELECT raise(ABORT,'test fault'); END;",
    )?;
    let panels = start(&mut db, &path)?;
    let limit = Duration::from_secs(5);
    let error = tokio::time::timeout(limit, panels.wait("t"))
        .await?
        .unwrap_err();
    assert!(error.to_string().contains("Restart"));
    tokio::time::timeout(limit, panels.wait("z")).await??;
    assert!(tokio::time::timeout(limit, panels.wait("t"))
        .await?
        .is_err());
    let exists = |sql: &str| db.prepare(sql)?.exists([]);
    assert!(exists(
        "SELECT 1 FROM pending_panels WHERE session='t' AND last=171"
    )?);
    assert!(!exists(
        "SELECT 1 FROM item_outline WHERE parts != CASE WHEN session='z' OR ord>171 THEN 8 ELSE 0 END"
    )?);
    drop(panels);

    db.execute_batch(
        "DROP TRIGGER fail_page;
         CREATE TRIGGER no_replay BEFORE UPDATE OF parts ON item_outline
         WHEN new.ord>171 BEGIN SELECT raise(ABORT,'replayed committed page'); END;",
    )?;
    let panels = start(&mut db, &path)?;
    tokio::time::timeout(limit, panels.wait("t")).await??;
    let exists = |sql: &str| db.prepare(sql)?.exists([]);
    assert!(!exists("SELECT 1 FROM pending_panels")?);
    assert!(!exists("SELECT 1 FROM item_outline WHERE parts!=8")?);
    assert!(!exists(
        "SELECT * FROM original EXCEPT SELECT * FROM items"
    )?);
    assert!(!exists(
        "SELECT * FROM items EXCEPT SELECT * FROM original"
    )?);
    Ok(())
}

#[test]
fn transient_write_lock_retries_the_same_page_and_shares_priority() -> Result<()> {
    let dir = tempfile::tempdir_in(".")?;
    let path = dir.path().join("store.db");
    let mut db = weft_common::open_database(&path)?;
    prior(&mut db)?;
    schema(&mut db)?;
    db.busy_timeout(Duration::ZERO)?;
    let writer = Connection::open(&path)?;
    writer.execute_batch("BEGIN IMMEDIATE")?;
    let state = Progress {
        pending: ["a", "t", "z"].map(String::from).into(),
        ..Progress::default()
    };
    let t = state.request("t");
    let _z = state.request("z");
    let _t = state.request("t");
    drop(t);
    let (sender, progress) = watch::channel(state);
    let mut attempts = Vec::new();
    index_pending(&sender, |id| {
        attempts.push(id.to_owned());
        if id != "t" {
            assert!(writer.is_autocommit());
            return Ok(true);
        }
        let page = fill_page(&mut db, id);
        if attempts.len() == 1 {
            assert_eq!(
                page.as_ref().unwrap_err().sqlite_error_code(),
                Some(DatabaseBusy)
            );
            writer.execute_batch("COMMIT")?;
        } else if attempts.len() == 2 {
            assert!(db
                .prepare("SELECT 1 FROM pending_panels WHERE last=171")?
                .exists([])?);
        }
        page
    });
    assert_eq!(attempts, ["t", "t", "z", "t", "t", "a"]);
    assert!(progress.borrow().failed.is_empty());
    assert!(!db.prepare("SELECT 1 FROM pending_panels")?.exists([])?);
    Ok(())
}

#[tokio::test]
async fn upgrade_resumes_around_live_writes_and_cuts() -> Result<()> {
    let dir = tempfile::tempdir_in(".")?;
    let path = dir.path().join("store.db");
    let mut db = weft_common::open_database(&path)?;
    prior(&mut db)?;
    schema(&mut db)?;
    assert!(!fill_page(&mut db, "t")?);
    let last: i64 = db.query_row("SELECT last FROM pending_panels", [], |row| row.get(0))?;
    assert_eq!(last, 171);
    db.execute_batch(
        r#"DELETE FROM items WHERE session='t' AND ord>=270;
           UPDATE items SET seq=301,body='{"kind":"agent","text":"[a](/a)","done":true}' WHERE ord IN (1,220);
           INSERT INTO items(session,ord,id,seq,body)
               VALUES('t',270,'other',302,'{"kind":"agent","text":"none","done":true}');"#,
    )?;
    drop(db);
    let mut db = weft_common::open_database(&path)?;
    let panels = start(&mut db, &path)?;
    panels.wait("new").await?;
    panels.wait("t").await?;
    assert!(!db.prepare("SELECT 1 FROM pending_panels")?.exists([])?);
    let counts: (i64, i64, i64) = db.query_row(
        "SELECT count(*),sum(parts=1),sum(parts=8) FROM item_outline",
        [],
        |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
    )?;
    assert_eq!(counts, (271, 2, 268));
    Ok(())
}

#[test]
fn upgrading_before_any_outline_matches_live_projection() -> Result<()> {
    let mut db = Connection::open_in_memory()?;
    crate::store::schema(&db)?;
    db.execute_batch(
        r#"INSERT INTO items(session,ord,id,seq,body)
           VALUES('t',0,'u',1,'{"kind":"user","text":"hello"}'),
                 ('t',1,'a',2,'{"kind":"agent","text":"[a](/a)","done":true}'),
                 ('t',2,'w',3,'{"kind":"user","active":true,"attachments":[{"path":"p"}]}');"#,
    )?;
    schema(&mut db)?;
    db.execute_batch(
        "CREATE TEMP TABLE before AS SELECT * FROM item_outline;
                      UPDATE items SET body=body;",
    )?;
    assert!(!db
        .prepare("SELECT * FROM before EXCEPT SELECT * FROM item_outline")?
        .exists([])?);
    assert!(db
        .prepare("SELECT 1 FROM item_outline WHERE ord=2 AND kind IS NULL AND parts=9")?
        .exists([])?);
    Ok(())
}

#[test]
fn long_prose_matches_the_sql_projection_and_preserves_checkpoints() -> Result<()> {
    let mut db = Connection::open_in_memory()?;
    crate::store::schema(&db)?;
    start(&mut db, Path::new(":memory:"))?;
    let text = format!("{} MeRmaid", "🧵\n\"".repeat(32_000));
    let mut item = Item {
        source_bytes: None,
        id: "m".into(),
        ord: 0,
        seq: 1,
        at: 5,
        parent: None,
        body: ItemBody::Agent {
            text: text.clone(),
            done: false,
        },
    };
    let tx = db.transaction()?;
    for body in [
        ItemBody::Agent {
            text: text.clone(),
            done: false,
        },
        ItemBody::Agent {
            text: "p".repeat(91_000),
            done: true,
        },
        ItemBody::Thought { text, done: true },
        ItemBody::Agent {
            text: "ok".into(),
            done: true,
        },
    ] {
        item.seq += 1;
        item.body = body;
        crate::store::put_item(&tx, "s", &item)?;
        // Even an unfinished reply with a file link must not make the
        // next streaming write read this entire body to check ownership.
        assert!(!tx
            .prepare("SELECT 1 FROM item_outline WHERE activity IS NULL OR activity & 16 != 0")?
            .exists([])?);
        if item.seq == 2 {
            crate::store::put_point(&tx, "s", 0, &None)?;
        }
        tx.execute_batch(
            "CREATE TEMP TABLE before AS SELECT * FROM item_outline;
                          UPDATE items SET body=body;",
        )?;
        assert!(!tx
            .prepare("SELECT * FROM before EXCEPT SELECT * FROM item_outline")?
            .exists([])?);
        assert!(tx
            .prepare("SELECT 1 FROM before WHERE point='null'")?
            .exists([])?);
        tx.execute_batch("DROP TABLE before;")?;
    }
    assert!(tx
        .prepare("SELECT 1 FROM thread_counts WHERE rows=1")?
        .exists([])?);
    tx.execute("DELETE FROM items", [])?;
    assert!(!tx.prepare("SELECT 1 FROM thread_counts")?.exists([])?);
    Ok(())
}

#[test]
fn newest_pages_rotate_between_old_threads_before_visiting_older_history() -> Result<()> {
    let mut db = Connection::open_in_memory()?;
    prior(&mut db)?;
    db.execute_batch(
        "INSERT INTO items(session,ord,id,seq,body)
            SELECT 'u',ord,id,seq,body FROM items WHERE session='t';
         INSERT INTO item_outline SELECT 'u',ord,id,seq,at,parent,point,kind,preview
            FROM item_outline WHERE session='t';",
    )?;
    install(&mut db)?;
    let state = Progress {
        pending: ["t", "u"].map(String::from).into(),
        ..Default::default()
    };
    let ticket = state.request("u");
    assert_eq!(state.next("").as_deref(), Some("u"));
    drop(ticket);
    let (sender, _progress) = watch::channel(state);
    let mut attempts = Vec::new();
    index_pending(&sender, |id| {
        attempts.push(id.to_string());
        let done = fill_page(&mut db, id)?;
        if attempts.len() == 2 {
            assert!(!db
                .prepare("SELECT 1 FROM item_outline WHERE (ord>171) != (octets IS NOT NULL)")?
                .exists([])?);
        }
        Ok(done)
    });
    assert_eq!(attempts, ["t", "u", "t", "u", "t", "u"]);
    Ok(())
}

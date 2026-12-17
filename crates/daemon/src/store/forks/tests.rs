use super::*;
use crate::store::{self, outline, schema, Write};
use crate::uploads::Uploads;
use std::sync::mpsc;
use tokio::sync::oneshot;
use weft_proto::ItemBody;

fn fixture(path: &Path) -> Result<Connection> {
    let mut db = weft_common::open_database(path)?;
    schema(&db)?;
    outline::start(&mut db, path)?;
    db.execute_batch(
        r#"INSERT INTO sessions(id,seq) VALUES('source',800);
           WITH RECURSIVE n(x) AS (SELECT 0 UNION ALL SELECT x+1 FROM n WHERE x<799)
           INSERT INTO items(session,ord,seq,id,at,body)
            SELECT 'source',x,x+1,'m'||x,42,'{"kind":"agent","text":"original","done":true}' FROM n;
           UPDATE items SET body='{"kind":"user","text":"prompt","references":["grant"]}',
              point='null' WHERE ord=0;
           UPDATE items SET body='{"kind":"tool","tool":"other","status":"done","diffs":[],"detail":"old","output":"large"}'
              WHERE ord=1;"#,
    )?;
    Ok(db)
}

fn request(target: &str) -> (Request, oneshot::Receiver<Result<(), String>>) {
    let (done, result) = oneshot::channel();
    (
        Request {
            source: Source::Thread("source".into()),
            target: Target::proposed(target.into()),
            end: 799,
            changes: vec![Item {
                source_bytes: None,
                id: "m3".into(),
                ord: 3,
                seq: 801,
                at: 42,
                parent: None,
                body: ItemBody::Agent {
                    text: "detached".into(),
                    done: true,
                },
            }],
            meta: Meta {
                seq: 801,
                title: "fork".into(),
                ..Meta::default()
            },
            done,
        },
        result,
    )
}

#[test]
fn writer_interleaves_a_purge_and_draft_before_copying_the_last_upload() -> Result<()> {
    let dir = tempfile::tempdir_in(".")?;
    let path = dir.path().join("db");
    let db = fixture(&path)?;
    let files = dir.path().canonicalize()?.join("uploads");
    std::fs::create_dir(&files)?;
    let file = files.join("a".repeat(32));
    std::fs::write(&file, b"x")?;
    let mut body = serde_json::json!({"kind":"user","text":"photo","attachments":[
        {"path":file,"name":"photo","size":1,"mime":"text/plain"}]});
    db.execute(
        "UPDATE items SET body=?1,upload_ids='[\"old\"]' WHERE ord=798",
        [body.to_string()],
    )?;
    let orphan = files.join("b".repeat(32));
    std::fs::write(&orphan, b"y")?;
    body["attachments"][0]["path"] = serde_json::json!(orphan);
    db.execute("UPDATE items SET body=?1 WHERE ord=799", [body.to_string()])?;
    // Make the ordering assertion in the writer transaction itself. No
    // timeouts, scheduler assumptions or polling a fast copy.
    db.execute_batch(
        "CREATE TRIGGER check_interleave BEFORE INSERT ON drafts WHEN new.id='other'
         BEGIN
            SELECT CASE WHEN (SELECT count(*) FROM items WHERE session='fork') NOT BETWEEN 1 AND 797
                OR EXISTS(SELECT 1 FROM sessions WHERE id='fork')
                THEN raise(ABORT,'writer blocked behind fork') END;
         END;",
    )?;
    let (send, queue) = mpsc::channel();
    let (fork, copied) = request("fork");
    send.send(Write::Copy(fork)).unwrap();
    let (done, drafted) = oneshot::channel();
    send.send(Write::Commit {
        session: "other".into(),
        meta: Meta {
            draft: "typing".into(),
            ..Meta::default()
        },
        change: store::Change::Draft,
        done,
    })
    .unwrap();
    let (done, deleted) = oneshot::channel();
    send.send(Write::Delete {
        session: "source".into(),
        enrollment: "test".into(),
        rejected: None,
        done,
    })
    .unwrap();
    drop(send);
    store::write_loop(db, queue, Uploads::new(files), &path, Default::default());
    assert_eq!(deleted.blocking_recv()?, Ok(()));
    assert_eq!(drafted.blocking_recv()?, Ok(()));
    assert_eq!(copied.blocking_recv()?, Ok(()));
    let db = Connection::open(path)?;
    assert!(!pending_history(&db, "fork")?);
    assert!(file.exists());
    assert!(!orphan.exists());
    assert!(db
        .prepare("SELECT 1 FROM items WHERE session='fork' AND ord=798 AND upload_ids='[\"old\"]'")?
        .exists([])?);
    assert!(!db
        .prepare(
            "SELECT 1 FROM items WHERE session='source'
        OR body LIKE '%grant%' OR body LIKE '%detail%' OR body LIKE '%output%'"
        )?
        .exists([])?);
    let (meta, items, points) = store::load_session(&db, "fork")?;
    assert_eq!(
        (meta.title.as_str(), items.len(), items[3].seq),
        ("fork", 799, 801)
    );
    assert_eq!(points.get(&0), Some(&None));
    assert!(matches!(&items[3].body, ItemBody::Agent { text, .. } if text == "detached"));
    Ok(())
}

#[test]
fn frozen_reader_excludes_later_changes_and_publication_is_atomic() -> Result<()> {
    let dir = tempfile::tempdir_in(".")?;
    let path = dir.path().join("db");
    let mut db = fixture(&path)?;
    let (fork, mut result) = request("fork");
    let mut streaming = false;
    let job = fork.start(&mut db, &path, &mut streaming).unwrap();
    db.execute(
        "UPDATE items SET seq=810, body=json_set(body,'$.text','edited') WHERE ord=700",
        [],
    )?;
    let job = job.advance(&mut db, &mut streaming).unwrap();
    assert!(result.try_recv().is_err());
    let before = Connection::open(&path)?;
    before.execute_batch("BEGIN")?;
    assert!(pending_history(&before, "fork")?);
    assert!(db
        .execute("INSERT INTO sessions(id) VALUES('fork')", [])
        .is_err());
    assert!(store::load_session(&before, "fork").is_err());
    let (duplicate, rejected) = request("fork");
    assert!(duplicate.start(&mut db, &path, &mut streaming).is_none());
    assert!(rejected.blocking_recv()?.is_err());
    let mut active = Some(job);
    while let Some(job) = active {
        active = job.advance(&mut db, &mut streaming);
    }
    assert_eq!(result.blocking_recv()?, Ok(()));
    assert!(pending_history(&before, "fork")?);
    assert!(!before
        .prepare("SELECT 1 FROM sessions WHERE id='fork'")?
        .exists([])?);
    assert!(!pending_history(&db, "fork")?);
    let (_, items, _) = store::load_session(&db, "fork")?;
    assert_eq!(items[700].seq, 701);
    assert!(matches!(&items[700].body, ItemBody::Agent { text, .. } if text == "original"));
    Ok(())
}

#[test]
fn interrupted_and_failed_copies_never_claim_or_erase_other_rows() -> Result<()> {
    let dir = tempfile::tempdir_in(".")?;
    let path = dir.path().join("db");
    let mut db = fixture(&path)?;
    db.execute("INSERT INTO items(session,ord,seq,id,body) SELECT 'stream',ord,seq,id,body FROM items WHERE ord=0", [])?;
    let mut streaming = false;
    let (fork, _) = request("fork");
    let job = fork.start(&mut db, &path, &mut streaming).unwrap();
    drop(job.advance(&mut db, &mut streaming).unwrap());
    drop(db);
    let mut db = weft_common::open_database(&path)?;
    assert!(pending_history(&db, "fork")?);
    recover(&mut db)?;
    assert!(!pending_history(&db, "fork")?);
    assert!(db
        .prepare("SELECT 1 FROM items WHERE session='stream'")?
        .exists([])?);
    db.execute_batch(
        "CREATE TRIGGER fail_copy BEFORE INSERT ON items WHEN new.session='fork' AND new.ord=400
         BEGIN SELECT raise(ABORT,'fixture failure'); END;",
    )?;
    let (fork, result) = request("fork");
    let mut active = fork.start(&mut db, &path, &mut streaming);
    while let Some(job) = active {
        active = job.advance(&mut db, &mut streaming);
    }
    assert!(result
        .blocking_recv()?
        .unwrap_err()
        .contains("fixture failure"));
    assert!(!db.prepare("SELECT 1 FROM pending_history UNION ALL SELECT 1 FROM items WHERE session='fork'
        UNION ALL SELECT 1 FROM item_outline WHERE session='fork' UNION ALL SELECT 1 FROM sessions WHERE id='fork'")?.exists([])?);
    Ok(())
}

#[tokio::test]
async fn readers_cannot_observe_a_partially_copied_prefix() -> Result<()> {
    use crate::search::Needle;
    use weft_proto::{HistoryCursor, HistorySection};

    let dir = tempfile::tempdir_in(".")?;
    let path = dir.path().join("db");
    let mut db = fixture(&path)?;
    let store = store::Store::open(&path, Uploads::new(dir.path().join("uploads")), "test")?;
    // Even a catalog that already names the target must see no activity.
    let mut config = crate::session::Config::default();
    config.sessions.insert(
        "fork".into(),
        serde_json::from_value(serde_json::json!({
            "id":"fork", "archived":false, "preset_id":"preset", "run_id":"run",
            "project_id":"project", "root":"/fixture", "cwd":"/fixture"
        }))?,
    );
    let config = std::sync::Arc::new(config);
    let (mut fork, result) = request("fork");
    fork.changes.push(Item {
        id: "notice-802".into(),
        ord: fork.end,
        seq: 802,
        at: 43,
        parent: None,
        source_bytes: None,
        body: ItemBody::Notice {
            level: weft_proto::NoticeLevel::Info,
            text: "forked".into(),
        },
    });
    fork.meta.seq = 802;
    let mut streaming = false;
    let job = fork.start(&mut db, &path, &mut streaming).unwrap();
    let job = job.advance(&mut db, &mut streaming).unwrap();
    assert!(store.load("fork").await.is_err());
    assert!(store.body("fork", "m3".into(), 3, 4).await.is_err());
    assert!(store.excerpt("fork".into()).await?.is_empty());
    assert!(store.history("fork", 0).await.is_err());
    assert!(store
        .scrollback("fork".into(), HistoryCursor::From(0))
        .await
        .is_err());
    assert!(store
        .related("fork".into(), HistorySection::Prompts, 256)
        .await
        .is_err());
    assert!(store
        .passages("fork".into(), Default::default())
        .await
        .is_err());
    let previews = store.previews(vec!["source".into(), "fork".into()]).await?;
    assert!(previews.contains_key("source") && !previews.contains_key("fork"));
    let (hits, more) = store.search(Needle::new("prompt").unwrap()).await?;
    assert!(!more && hits.len() == 1 && hits[0].session_id == "source");

    // A mixed backfill batch still indexes the following ordinary row.
    db.execute_batch(
        "INSERT OR IGNORE INTO usage_turns(session,ord,at) VALUES ('fork',0,42),('other',0,42);",
    )?;
    assert!(db
        .prepare("SELECT 1 FROM usage_turns WHERE session='other'")?
        .exists([])?);
    assert!(matches!(
        store.usage(config, vec![1, 100]).await?,
        weft_proto::Reply::Usage { earliest: None, days, partial: false } if days.is_empty()
    ));
    let mut active = Some(job);
    while let Some(job) = active {
        active = job.advance(&mut db, &mut streaming);
    }
    assert_eq!(result.await?, Ok(()));
    assert!(db
        .prepare("SELECT 1 FROM usage_turns WHERE session='fork' AND at=-1")?
        .exists([])?);
    db.execute(
        r#"INSERT INTO items(session,ord,seq,id,at,body) VALUES
           ('fork',800,803,'new',44,'{"kind":"user","text":"new turn"}')"#,
        [],
    )?;
    assert!(db
        .prepare("SELECT 1 FROM usage_turns WHERE session='fork' AND at=44")?
        .exists([])?);
    let (hits, more) = store.search(Needle::new("prompt").unwrap()).await?;
    assert!(!more && hits.len() == 2 && hits.iter().any(|hit| hit.session_id == "fork"));
    assert!(store.body("fork", "m3".into(), 3, 801).await.is_ok());
    assert!(store.body("fork", "new".into(), 800, 803).await.is_ok());
    Ok(())
}

#[test]
fn oversized_body_gets_its_own_page_and_empty_creation_keeps_its_instruction() -> Result<()> {
    let dir = tempfile::tempdir_in(".")?;
    let path = dir.path().join("db");
    let mut db = fixture(&path)?;
    db.execute(
        "UPDATE items SET body=json_set(body,'$.text',?1) WHERE ord=2",
        ["x".repeat(BYTES)],
    )?;
    assert_eq!(page_end(&db, "source", 0)?, Some(2));
    assert_eq!(page_end(&db, "source", 2)?, Some(3));
    let (mut copy, result) = request("new");
    copy.end = 0;
    copy.changes.clear();
    copy.meta = Meta::default();
    copy.meta.creation = Some(serde_json::from_value(serde_json::json!({
        "issued": 1, "enrollment":"test", "prompt":"instruction", "reply":false,
        "directory":{"path":"/fixture","node":[1,2],"created":1},
        "root":"/fixture","preset_id":"preset",
        "registration":{"id":"new","retire":false,"source":"source","run_id":"run",
                         "archive_seen":1,"project_id":"p","fork":false,"cwd":"/fixture","worktree":null}
    }))?);
    let mut streaming = false;
    let job = copy.start(&mut db, &path, &mut streaming).unwrap();
    assert!(!db
        .prepare("SELECT 1 FROM sessions WHERE creation IS NOT NULL")?
        .exists([])?);
    assert!(job.advance(&mut db, &mut streaming).is_none());
    assert_eq!(result.blocking_recv()?, Ok(()));
    let (meta, items, _) = store::load_session(&db, "new")?;
    assert_eq!(meta.creation.unwrap().prompt, "instruction");
    assert!(items.is_empty() && meta.queue.is_empty());
    Ok(())
}

#[test]
fn unknown_lengths_do_not_force_one_commit_per_message() -> Result<()> {
    let db = fixture(Path::new(":memory:"))?;
    db.execute(
        "UPDATE items SET body=json_object('kind','agent','done',1,'text',hex(zeroblob(?1))) WHERE ord=300",
        [(BYTES / 2) as i64],
    )?;
    db.execute("UPDATE item_outline SET octets=NULL", [])?;
    let mut pages = vec![];
    let mut at = 0;
    while let Some(end) = page_end(&db, "source", at)? {
        pages.push(end);
        at = end;
    }
    assert_eq!(pages, [256, 300, 301, 557, 800]);
    Ok(())
}

#[test]
fn concurrent_copies_preserve_their_own_versions_and_scrub_outputs_without_detail() -> Result<()> {
    let dir = tempfile::tempdir_in(".")?;
    let path = dir.path().join("db");
    let mut db = fixture(&path)?;
    db.execute_batch(
        r#"UPDATE items SET body=json_remove(body,'$.detail') WHERE ord=1;
           UPDATE items SET body='{"kind":"tool","tool":"other","status":"done","diffs":[],"output":"private","deferred_bytes":10,"agent_path":"secret","title":"old"}' WHERE ord=702;"#,
    )?;
    let mut streaming = false;
    let first = request("a");
    let second = request("b");
    let a = first.0.start(&mut db, &path, &mut streaming).unwrap();
    db.execute("UPDATE items SET seq=810,body=json_set(body,'$.text','new') WHERE session='source' AND ord=700", [])?;
    let b = second.0.start(&mut db, &path, &mut streaming).unwrap();
    db.execute("DELETE FROM items WHERE session='source' AND ord>=700", [])?;
    for job in [b, a] {
        let mut next = Some(job);
        while let Some(page) = next {
            next = page.advance(&mut db, &mut streaming);
        }
    }
    for result in [first.1, second.1] {
        assert_eq!(result.blocking_recv()?, Ok(()));
    }
    for (id, expected) in [("a", "original"), ("b", "new")] {
        let (_, rows, _) = store::load_session(&db, id)?;
        assert_eq!(rows.len(), 799);
        assert!(matches!(&rows[700].body, ItemBody::Agent {text, ..} if text == expected));
        // Cover both the ordinary copy and the delete preimage.
        assert!(!db.prepare(
            "SELECT 1 FROM items WHERE session=?1 AND ord IN (1,702)
             AND (body LIKE '%output%' OR body LIKE '%deferred_bytes%' OR body LIKE '%agent_path%' OR body LIKE '%title%')"
        )?.exists([id])?);
    }
    Ok(())
}

#[test]
fn running_out_of_pages_never_publishes_the_copy_or_damages_its_source() -> Result<()> {
    let dir = tempfile::tempdir_in(".")?;
    let path = dir.path().join("db");
    let mut db = fixture(&path)?;
    let mut streaming = false;
    let (fork, result) = request("fork");
    let job = fork.start(&mut db, &path, &mut streaming).unwrap();
    let job = job.advance(&mut db, &mut streaming).unwrap();
    let pages: u32 = db.pragma_query_value(None, "page_count", |r| r.get(0))?;
    let _: u32 = db.pragma_update_and_check(None, "max_page_count", pages, |r| r.get(0))?;
    let mut active = job.advance(&mut db, &mut streaming);
    assert!(active
        .as_ref()
        .unwrap()
        .failure
        .as_ref()
        .is_some_and(|why| why.contains("full")));
    assert!(pending_history(&db, "fork")?);
    assert!(store::load_session(&db, "fork").is_err());
    while let Some(job) = active {
        active = job.advance(&mut db, &mut streaming);
    }
    assert!(result.blocking_recv()?.is_err());
    drop(db);
    let mut db = weft_common::open_database(&path)?;
    recover(&mut db)?;
    assert!(!pending_history(&db, "fork")?);
    assert!(!db.prepare("SELECT 1 FROM sessions WHERE id='fork' UNION ALL SELECT 1 FROM items WHERE session='fork'")?.exists([])?);
    assert_eq!(store::load_session(&db, "source")?.1.len(), 800);
    Ok(())
}

fn import(target: &str) -> (Request, oneshot::Receiver<Result<(), String>>) {
    let (mut task, result) = request(target);
    task.source = Source::Native([(1, None), (702, None)].into_iter().collect());
    task.end = 0;
    task.meta.cli_session = Some("independent".into());
    task.target.receipt = Some(("enrolled".into(), "operation".into()));
    task.changes = (0..800)
        .map(|ord| Item {
            ord,
            seq: ord + 1,
            id: format!("p{ord}"),
            parent: None,
            source_bytes: None,
            at: 42,
            body: serde_json::from_str(r#"{"kind":"user","text":"prompt"}"#).unwrap(),
        })
        .collect();
    (task, result)
}

#[test]
fn import_yields_to_drafts_and_publishes_ownership_only_at_the_end() -> Result<()> {
    let dir = tempfile::tempdir_in(".")?;
    let path = dir.path().join("db");
    let db = fixture(&path)?;
    db.execute_batch(
        "CREATE TRIGGER require_partial BEFORE INSERT ON drafts WHEN new.id='other' BEGIN
            SELECT CASE WHEN (SELECT count(*) FROM items WHERE session='native') NOT BETWEEN 1 AND 799
                OR EXISTS (SELECT 1 FROM started)
                OR EXISTS (SELECT 1 FROM unlisted_copies)
                OR EXISTS (SELECT 1 FROM sessions WHERE id='native')
            THEN raise(ABORT,'writer blocked behind import') END;
        END;"
    )?;
    let (send, queue) = mpsc::channel();
    let (task, copied) = import("native");
    send.send(Write::Copy(task)).unwrap();
    let (done, drafted) = oneshot::channel();
    send.send(Write::Commit {
        session: "other".into(),
        meta: Meta {
            draft: "typing".into(),
            ..Meta::default()
        },
        change: store::Change::Draft,
        done,
    })
    .unwrap();
    let (second, conflict) = import("duplicate");
    send.send(Write::Copy(second)).unwrap();
    drop(send);
    store::write_loop(
        db,
        queue,
        Uploads::new(dir.path().join("uploads")),
        &path,
        Default::default(),
    );
    assert_eq!(drafted.blocking_recv()?, Ok(()));
    assert_eq!(copied.blocking_recv()?, Ok(()));
    assert!(conflict
        .blocking_recv()?
        .unwrap_err()
        .contains("independent copy"));
    let db = Connection::open(path)?;
    assert!(!db
        .prepare(
            "SELECT 1 FROM items WHERE session='duplicate' UNION ALL SELECT 1 FROM pending_history"
        )?
        .exists([])?);
    assert!(db
        .prepare("SELECT 1 FROM started WHERE cli_session='independent'")?
        .exists([])?);
    let (_, items, points) = store::load_session(&db, "native")?;
    assert_eq!(items.len(), 800);
    assert_eq!(points.keys().copied().collect::<Vec<_>>(), [1, 702]);
    assert_eq!(
        db.query_row("SELECT target FROM unlisted_copies", [], |r| r
            .get::<_, String>(0))?,
        "native"
    );
    Ok(())
}

#[tokio::test]
async fn restart_replays_only_unlisted_copies_for_this_enrollment() -> Result<()> {
    let dir = tempfile::tempdir_in(".")?;
    let path = dir.path().join("db");
    let mut db = fixture(&path)?;
    for target in ["listed", "expired", "other"] {
        let (mut task, result) = request(target);
        let enrollment = if target == "other" {
            "another"
        } else {
            "device"
        };
        task.target.receipt = Some((enrollment.into(), format!("job-{target}")));
        let mut job = task.start(&mut db, &path, &mut false);
        while let Some(next) = job {
            job = next.advance(&mut db, &mut false);
        }
        assert_eq!(result.await?, Ok(()));
    }
    let (interrupted, _done) = import("incomplete");
    let job = interrupted.start(&mut db, &path, &mut false).unwrap();
    drop(job.advance(&mut db, &mut false).unwrap());
    drop(db);
    let store = store::Store::open(&path, Uploads::new(dir.path().join("uploads")), "device")?;
    let mut receipts = store.unlisted().await?;
    receipts.sort();
    assert_eq!(
        receipts,
        [
            ("expired".into(), "job-expired".into()),
            ("listed".into(), "job-listed".into())
        ]
    );
    store.listed(vec!["listed".into(), "other".into()]);
    assert!(store.delete("other").await.is_err());
    for (id, request) in [
        ("listed", "job-listed"),
        ("expired", "wrong"),
        ("other", "job-other"),
    ] {
        store.reject_copy(id.into(), request.into());
    }
    store.reserve("barrier", 1).await.unwrap();
    assert_eq!(
        store.unlisted().await?,
        [("expired".into(), "job-expired".into())]
    );
    store.reject_copy("expired".into(), "job-expired".into());
    store.reserve("barrier", 2).await.unwrap();
    let db = Connection::open(&path)?;
    assert!(!db.prepare("SELECT 1 FROM sessions WHERE id='expired' UNION ALL SELECT 1 FROM items WHERE session='incomplete'")?.exists([])?);
    assert!(store.unlisted().await?.is_empty());
    assert!(db
        .prepare("SELECT 1 FROM unlisted_copies WHERE target='other' AND enrollment='another'")?
        .exists([])?);
    for id in ["source", "listed", "other"] {
        assert!(db
            .prepare("SELECT 1 FROM sessions WHERE id=?1")?
            .exists([id])?);
    }
    Ok(())
}

use super::*;

fn history() -> Result<Connection> {
    let mut db = Connection::open_in_memory()?;
    schema(&db)?;
    outline::start(&mut db, std::path::Path::new(":memory:"))?;
    seed_history(&db)?;
    Ok(db)
}

fn seed_history(db: &Connection) -> Result<()> {
    db.execute_batch(
        r#"
        WITH RECURSIVE rows(n) AS (SELECT 0 UNION ALL SELECT n+1 FROM rows WHERE n<999)
        INSERT INTO items(session,ord,seq,id,body)
        SELECT 's',n,n+1,'m'||n,CASE WHEN n=100 THEN '{"kind":"user","text":"Start"}'
           ELSE '{"kind":"agent","text":"Ready","done":true}' END FROM rows;
        UPDATE items SET seq=2000 WHERE ord=2;
        INSERT INTO withdrawn VALUES('s','m1'), ('other','m4');
    "#,
    )?;
    Ok(())
}

#[tokio::test(flavor = "current_thread")]
async fn archive_and_restore_during_sparse_lookup_rejects_stale_receipt() -> Result<()> {
    use session::{Cmd, Config, Shared};
    use tokio::sync::{mpsc, watch};
    use weft_proto::SendStatus::{Failed, Started};

    let dir = tempfile::tempdir_in(".")?;
    let path = dir.path().join("history.db");
    let uploads = Uploads::new(dir.path().join("uploads"));
    let store = Store::open(&path, uploads.clone(), "test")?;
    let db = Connection::open(&path)?;
    seed_history(&db)?;
    db.execute_batch(
        r#"UPDATE items SET body='{"kind":"dispatch","sender":"s","thread":"other",
           "text":"test","mode":"queue","status":"failed"}' WHERE ord IN (2,999);"#,
    )?;
    let status = |id| match by_id(&db, "s", id)?.unwrap().item.body {
        ItemBody::Dispatch { status, .. } => Ok(status),
        _ => anyhow::bail!("expected dispatch {id}"),
    };

    let config = |revision, archived| {
        let spec = serde_json::from_value(serde_json::json!({
            "id": "s", "preset_id": "p", "run_id": "r", "project_id": "project",
            "root": ".", "cwd": ".", "archived": archived, "archive_revision": revision
        }))
        .unwrap();
        Arc::new(Config {
            archive_serial: revision,
            sessions: HashMap::from([("s".into(), spec)]),
            ..Default::default()
        })
    };
    let (hub, config_rx) = watch::channel(config(0, false));
    let shared = Shared {
        node: Default::default(),
        store: store.clone(),
        uploads,
        config: config_rx,
        status: mpsc::unbounded_channel().0,
    };
    let task = session::spawn("s".into(), shared, Arc::default());
    let sent = |revision, id: &str| {
        let cmd = Cmd::Sent {
            thread: "other".into(),
            id: id.into(),
            status: Started,
        };
        task.commands.send((revision, cmd)).unwrap();
    };
    let flush = async |revision| {
        let (reply, done) = oneshot::channel();
        let cmd = Cmd::Edits {
            keys: vec![],
            reply,
        };
        task.commands.send((revision, cmd)).unwrap();
        done.await.unwrap();
    };

    // Reserve versions on a resident row before blocking the older lookup.
    sent(0, "m999");
    flush(0).await;
    assert_eq!(status("m999")?, Started);

    let guard = store.positions.lock().await;
    let owners = Arc::strong_count(&store.positions);
    sent(0, "m2");
    // On this runtime the extra Arc means lookup has yielded at lock_owned().
    tokio::time::timeout(std::time::Duration::from_secs(5), async {
        while Arc::strong_count(&store.positions) <= owners {
            tokio::task::yield_now().await;
        }
    })
    .await
    .expect("Sent did not reach the sparse lookup");
    hub.send_replace(config(1, true));
    hub.send_replace(config(1, false));
    drop(guard);
    flush(1).await;
    assert_eq!(task.checked.load(std::sync::atomic::Ordering::Relaxed), 1);
    assert_eq!(status("m2")?, Failed);

    sent(1, "m2");
    flush(1).await;
    assert_eq!(status("m2")?, Started);
    Ok(())
}

#[test]
fn sparse_rows_keep_absolute_ordinals_and_receipts() -> Result<()> {
    let db = history()?;
    let (mut items, through) = load(&db, "s", &Meta::default())?;
    assert_eq!((items.len(), through), (1000, 2000));
    assert_eq!(items.rows.len(), WINDOW + 1);
    assert_eq!(items.index["m100"], 100);
    assert!(items[100].body.starts_turn());
    assert!(!items.index.contains_key("m2"));
    items.insert(by_id(&db, "s", "m2")?.unwrap());
    assert_eq!(items.index["m2"], 2);
    assert_eq!(items[2].seq, 2000);
    assert!(items.parked.contains(&2));
    assert!(by_id(&db, "other", "m2")?.is_none());
    let (stored, retired) =
        receipts::receipts(&db, "s", &["m4".into(), "m1".into(), "absent".into()])?;
    assert_eq!(stored, ["m4"]);
    assert_eq!(retired, ["m1"]);
    db.execute("DELETE FROM items WHERE ord=2", [])?;
    assert!(load(&db, "s", &Meta::default()).is_err());
    Ok(())
}

#[test]
fn sparse_duplicate_uses_the_latest_row_even_after_trimming() -> Result<()> {
    let db = history()?;
    db.execute_batch(
        r#"
        UPDATE items SET id='m400', body='{"kind":"question","questions":[]}' WHERE ord=10;
        UPDATE items SET body='{"kind":"question","questions":[]}' WHERE ord BETWEEN 200 AND 327;
    "#,
    )?;
    let (mut items, _) = load(&db, "s", &Meta::default())?;
    assert!(!items.index.contains_key("m400"));
    items.insert(by_id(&db, "s", "m400")?.unwrap());
    assert_eq!(items.index["m400"], 400);
    items.trim(|at, _| at == 10);
    assert_eq!(items[10].id, "m400");
    assert!(items.get(400).is_none());
    assert!(!items.index.contains_key("m400"));
    items.insert(by_id(&db, "s", "m400")?.unwrap());
    assert_eq!(items.index["m400"], 400);
    Ok(())
}

#[tokio::test]
async fn rewind_reads_only_the_local_history() -> Result<()> {
    let dir = tempfile::tempdir_in(".")?;
    let path = dir.path().join("history.db");
    let store = Store::open(&path, Uploads::new(dir.path().join("uploads")), "test")?;
    let db = Connection::open(&path)?;
    seed_history(&db)?;
    db.execute_batch(
        r#"
        INSERT INTO sessions(id,queue) VALUES ('other','[{}]');
        UPDATE items SET body='{"kind":"dispatch","sender":"s","thread":"other",
            "text":"test","mode":"queue","status":"sending"}' WHERE ord=2;
        UPDATE items SET body='{"kind":"user","text":"Draft","attachments":[
            {"name":"a","mime":"text/plain","size":1,"path":"a"}]}', point='null' WHERE ord=20;
        UPDATE items SET body='{"kind":"question","questions":[],"answers":[]}' WHERE ord=40;
    "#,
    )?;
    assert!(store.load("s").await.is_err());
    let (mut items, through) = store.reload_resident("s".into()).await?;
    assert_eq!(through, 2000);
    assert!(items.get(20).is_none() && items.get(40).is_none());
    items.insert_for_use(store.lookup("s", "m20").await?.unwrap());
    assert!(!items.parked.contains(&20));
    assert_eq!(items.points[&20], None);
    assert!(
        matches!(&items[20].body, ItemBody::User { attachments, .. } if attachments.len() == 1)
    );
    assert!(
        store
            .removes_question("s".into(), 20, vec!["m40".into()])
            .await?
    );
    assert!(
        !store
            .removes_question("s".into(), 41, vec!["m40".into()])
            .await?
    );
    Ok(())
}

#[test]
fn restart_recovers_outstanding_work_with_and_without_the_new_indexes() -> Result<()> {
    let db = history()?;
    db.execute_batch(r#"
        UPDATE items SET body='{"kind":"user","text":"Earlier","active":true}' WHERE ord=4;
        UPDATE items SET body='{"kind":"agent","text":"Wait","done":false}' WHERE ord=5;
        UPDATE items SET body='{"kind":"question","questions":[]}' WHERE ord=6;
        UPDATE items SET body='{"kind":"dispatch","sender":"s","thread":"other","text":"test","mode":"queue","status":"sending"}' WHERE ord=7;
        UPDATE items SET body='{"kind":"question","questions":[],"answers":[]}' WHERE ord=8;
        UPDATE items SET body='{"kind":"permission","title":"","detail":"","options":[],"chosen":null}' WHERE ord=9;
        UPDATE items SET body='{"kind":"user","text":"Next","references":["x"]}' WHERE ord=311;
        UPDATE items SET body='{"kind":"user","text":"Guide","route":{"source":"a","mode":"steer"}}' WHERE ord=312;
        UPDATE items SET body='{"kind":"notice","text":"Failed","level":"error"}' WHERE ord=999;
    "#)?;
    for _ in 0..2 {
        let (items, _) = load(&db, "s", &Meta::default())?;
        for at in [4, 5, 6, 7, 9, 311] {
            assert_eq!(items[at].ord, at as u64);
        }
        assert!(items.get(8).is_none());
        assert!(items.get(312).is_none());
        assert!(matches!(items[999].body, ItemBody::Notice { .. }));
        let changes = receipts::reconcile(&db, "s", &items)?;
        assert!(changes.iter().all(|&(at, _)| at == 7));
        db.execute("UPDATE item_outline SET activity=NULL", [])?;
    }
    Ok(())
}

#[test]
fn trimming_keeps_active_positions_and_releases_related_tables() -> Result<()> {
    let db = history()?;
    let (mut items, _) = load(&db, "s", &Meta::default())?;
    let mut item = items[999].clone();
    for n in 1000..5000 {
        item.id = format!("m{n}");
        item.ord = n;
        items.push(item.clone());
        items.points.insert(n, None);
        items.parked.insert(n as usize);
        items.trim(|at, _| at == 100 || at == 1003);
        assert!(items.rows.len() < WINDOW + 132);
    }
    assert_eq!(items.len(), 5000);
    assert_eq!(items[1003].id, "m1003");
    assert!(items.parked.contains(&1003));
    assert!(items.points.contains_key(&1003));
    assert!(!items.points.contains_key(&1004));
    assert_eq!(items.index.len(), items.rows.len());
    for at in 5000 - WINDOW..5000 {
        assert_eq!(items[at].ord, at as u64);
    }
    Ok(())
}

#[test]
fn closing_a_large_batch_without_appending_releases_its_history() -> Result<()> {
    let db = history()?;
    db.execute_batch(
        r#"UPDATE items SET body='{"kind":"question","questions":[]}',
        id=CASE WHEN ord=10 THEN 'm900' ELSE id END WHERE ord<480;"#,
    )?;
    let (mut items, _) = load(&db, "s", &Meta::default())?;
    assert_eq!(items[10].id, "m900");
    items.trim(|_, _| true);
    assert_eq!(items.index["m900"], 900);
    for n in 0..480 {
        items.recheck(n);
        items.trim(|at, _| at > n);
    }
    assert!(items.rows.len() < WINDOW + 128);
    assert_eq!(items.index["m900"], 900);
    Ok(())
}

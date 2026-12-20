use super::*;
use anyhow::Result;
use rusqlite::StatementStatus;
use SendStatus::*;

fn fixture() -> Result<Connection> {
    let mut db = Connection::open_in_memory()?;
    crate::store::initialize(&mut db)?;
    db.execute_batch(
        r#"INSERT INTO items(session,ord,id,seq,body) VALUES
           ('t',0,'a',1,'{"kind":"user","text":"a","route":{"source":"s","mode":"queue"}}'),
           ('t',1,'b',2,'{"kind":"user","text":"b","route":{"source":"s","mode":"steer"}}'),
           ('t',2,'c',3,'{"kind":"user","text":"c","route":{"source":"s","mode":"interrupt"}}'),
           ('t',3,'prompt',4,'{"kind":"user","text":"ordinary"}');
           INSERT INTO sessions(id,queue) VALUES ('t','[
             {"id":"q","text":"q","route":{"source":"s","mode":"queue"}},
             {"id":"g","text":"g","route":{"source":"s","mode":"steer"},"delivery":"steering"},
             {"id":"r","text":"r","route":{"source":"s","mode":"queue"},"delivery":"review"}
           ]');"#,
    )?;
    Ok(db)
}

fn statuses(db: &Connection, source: &str, keys: &[&str], live: bool) -> Result<Vec<SendStatus>> {
    let ids = keys.iter().enumerate().map(|(at, &id)| (id, at)).collect();
    let mut found = resolve(db, source, HashMap::from([("t", ids)]), live)?;
    found.sort_unstable_by_key(|&(at, _)| at);
    Ok(found.into_iter().map(|(_, status)| status).collect())
}

#[test]
fn delivery_seeks_do_not_grow_with_the_target_history() -> Result<()> {
    let db = fixture()?;
    let steps = || -> Result<i32> {
        let before = db
            .prepare_cached(DELIVERY)?
            .get_status(StatementStatus::VmStep);
        assert_eq!(
            statuses(&db, "s", &["a", "b", "c"], false)?,
            [Started, Steered, Interrupted]
        );
        let after = db
            .prepare_cached(DELIVERY)?
            .get_status(StatementStatus::VmStep);
        Ok(after - before)
    };
    let short = steps()?;
    assert!(short > 0);
    db.execute_batch(
        r#"WITH RECURSIVE rows(n) AS (SELECT 4 UNION ALL SELECT n+1 FROM rows WHERE n<8191)
           INSERT INTO items(session,ord,id,seq,body)
             SELECT 't',n,'m'||n,n+1,'{"kind":"agent","text":"done","done":true}' FROM rows;"#,
    )?;
    let long = steps()?;
    assert!(long > 0 && long <= short + 12, "short={short}, long={long}");
    Ok(())
}

#[test]
fn only_absent_ids_allow_a_new_notification() -> Result<()> {
    let db = fixture()?;
    let lookup = |id| recorded(&db, "s", "t", id);
    assert_eq!(lookup("new")?, None);
    assert_eq!(lookup("prompt")?, Some(Unconfirmed));
    assert_eq!(recorded(&db, "other", "t", "a")?, Some(Unconfirmed));
    assert_eq!(recorded(&db, "s", "other", "a")?, None);
    for _ in 0..2 {
        assert_eq!(lookup("a")?, Some(Started));
        assert_eq!(lookup("b")?, Some(Steered));
        assert_eq!(lookup("c")?, Some(Interrupted));
    }
    db.execute_batch(
        "INSERT INTO withdrawn VALUES ('t','a'),('t','q'),('t','c'),('other','b');
         DELETE FROM items WHERE session='t' AND id='c';",
    )?;
    assert_eq!(lookup("c")?, Some(Withdrawn));
    assert_eq!(
        statuses(&db, "s", &["a", "q", "c", "b"], true)?,
        [Withdrawn, Withdrawn, Withdrawn, Steered]
    );
    Ok(())
}

#[test]
fn queue_receipts_are_scoped_and_recovery_cannot_replay_guidance() -> Result<()> {
    let db = fixture()?;
    let keys = ["q", "g", "r"];
    assert_eq!(statuses(&db, "s", &keys, true)?, [Queued, Steering, Review]);
    assert_eq!(
        statuses(&db, "s", &keys, false)?,
        [Queued, Unconfirmed, Unconfirmed]
    );
    assert_eq!(statuses(&db, "other", &keys, true)?, [Unconfirmed; 3]);
    db.execute(
        "INSERT INTO pending_history(target,token) VALUES ('t','token')",
        [],
    )?;
    assert!(statuses(&db, "s", &["a", "q"], true)?.is_empty());
    assert!(statuses(&db, "s", &["a", "q"], false)?.is_empty());
    Ok(())
}

#[tokio::test]
async fn rewind_retires_prompt_keys_atomically_and_survives_reopen() -> Result<()> {
    let dir = tempfile::tempdir_in(".")?;
    let path = dir.path().join("history.db");
    let open = || Store::open(&path, Uploads::new(dir.path().join("uploads")), "test");
    let store = open()?;
    let db = Connection::open(&path)?;
    db.execute_batch(
        r#"
        INSERT INTO items(session,ord,id,seq,body) VALUES
          ('s',0,'previous',1,'{"kind":"user","text":"prior"}'),
          ('s',1,'ordinary',2,'{"kind":"user","text":"retry"}'),
          ('s',2,'answer',3,'{"kind":"user","text":"reply","reply_to":"q"}'),
          ('s',3,'steer',4,'{"kind":"user","text":"guide","route":{"mode":"steer"}}'),
          ('s',4,'peer-1',5,'{"kind":"user","text":"peer","route":{"source":"p","mode":"queue"}}'),
          ('s',5,'control',6,'{"kind":"notice","text":"goal","level":"info"}'),
          ('s',6,'output',7,'{"kind":"agent","text":"ok","done":true}'),
          ('other',0,'ordinary',1,'{"kind":"user","text":"unrelated"}');
        CREATE TRIGGER fail_cut BEFORE DELETE ON items WHEN old.ord=2
          BEGIN SELECT raise(ABORT,'simulated failure'); END;
    "#,
    )?;
    let cut = || {
        store.commit(
            "s",
            &Meta {
                seq: 7,
                draft: "retry".into(),
                ..Default::default()
            },
            Change::Cut {
                len: 1,
                reopened: vec![],
                retire: vec!["gone".into()],
            },
        )
    };
    assert!(cut().await.is_err());
    assert!(store.retired_links().await?.is_empty());
    assert!(!db.prepare("SELECT 1 FROM withdrawn")?.exists([])?);
    assert_eq!(history::bounds(&db, "s")?, (7, 7));
    db.execute_batch("DROP TRIGGER fail_cut")?;
    cut().await.unwrap();
    assert_eq!(history::bounds(&db, "s")?, (1, 1));
    drop(store);

    let store = open()?;
    assert_eq!(store.retired_links().await?, ["gone"]);
    store.forget_links(vec!["gone".into()]);
    let removed = ["ordinary", "answer", "steer", "peer-1", "control"].map(String::from);
    let mut keys = removed.to_vec();
    keys.extend(["previous".into(), "output".into(), "fresh".into()]);
    let (delivered, withdrawn) = store.receipts("s".into(), keys).await?;
    assert_eq!(delivered, ["previous"]);
    assert_eq!(withdrawn, removed);
    assert_eq!(store.load("s").await?.meta.draft, "retry");
    assert_eq!(recorded(&db, "p", "s", "peer-1")?, Some(Withdrawn));
    assert_eq!(
        store
            .receipts("other".into(), vec!["ordinary".into()])
            .await?
            .0,
        ["ordinary"]
    );

    // Retry the exact key against the same preceding prompt, without a
    // draft revision. No preset is installed in this synthetic session.
    use crate::session::{Cmd, Prompt, Receipt};
    let (task, _hub) = test_session(&store, &dir);
    for issued in [0, 1] {
        let (reply, received) = oneshot::channel();
        let cmd = Cmd::Prompt {
            run_id: "r".into(),
            message: Prompt {
                key: Some("ordinary".into()),
                during: Some(weft_proto::PromptIntent::After("previous".into())),
                text: "retry".into(),
                attachments: vec![],
                effort: None,
                draft: None,
                notify: None,
            },
            reply,
        };
        task.commands.send((issued, cmd)).unwrap();
        assert!(matches!(received.await?, Ok(Receipt::Withdrawn)));
    }
    assert_eq!(history::bounds(&db, "s")?, (1, 1));
    assert!(store.load("s").await?.meta.queue.is_empty());
    Ok(())
}

#[tokio::test]
async fn failed_reads_and_unpublished_forks_never_allow_delivery() -> Result<()> {
    let dir = tempfile::tempdir_in(".")?;
    let path = dir.path().join("db");
    let store = Store::open(&path, Uploads::new(dir.path().join("uploads")), "test")?;
    let db = Connection::open(&path)?;
    let incoming = || store.notification_receipt("s".into(), "t".into(), "a".into());
    let slots = Arc::new(tokio::sync::Semaphore::new(1));
    let poll = || {
        store.peer_receipt(
            "s".into(),
            "t".into(),
            "a".into(),
            slots.clone().try_acquire_owned().unwrap(),
        )
    };
    assert_eq!(incoming().await, None);
    db.execute_batch(
        r#"INSERT INTO items(session,ord,id,seq,body) VALUES
           ('t',0,'a',1,'{"kind":"user","text":"a","route":{"source":"s","mode":"queue"}}');
           INSERT INTO pending_history(target,token) VALUES ('t','token');"#,
    )?;
    assert_eq!(incoming().await, Some(Unconfirmed));
    assert_eq!(poll().await?, Unconfirmed);
    db.execute("DELETE FROM pending_history", [])?;
    assert_eq!(incoming().await, Some(Started));
    assert_eq!(poll().await?, Started);
    db.execute_batch("DROP INDEX message_position")?;
    assert_eq!(incoming().await, Some(Unconfirmed));
    assert_eq!(poll().await?, Unconfirmed);
    Ok(())
}

#[test]
fn empty_thread_receipt_survives_restart_for_its_creator_only() -> Result<()> {
    let db = fixture()?;
    db.execute(
        "UPDATE sessions SET timeline=? WHERE id='t'",
        [r#"{"creator":"s"}"#],
    )?;
    assert_eq!(statuses(&db, "s", &["thread-t"], false)?, [Started]);
    assert_eq!(statuses(&db, "other", &["thread-t"], false)?, [Unconfirmed]);
    Ok(())
}

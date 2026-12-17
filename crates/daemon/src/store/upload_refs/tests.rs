use super::*;
use crate::store::{outline, schema};
use rusqlite::StatementStatus;
use serde_json::json;
use std::path::Path;

fn database() -> anyhow::Result<Connection> {
    let mut db = Connection::open_in_memory()?;
    schema(&db)?;
    outline::start(&mut db, Path::new(":memory:"))?;
    Ok(db)
}

fn files(path: &str) -> serde_json::Value {
    json!([{"path":path,"name":"file","mime":"text/plain","size":1}])
}

#[test]
fn projects_arrays_from_messages_drafts_and_queued_prompts() -> anyhow::Result<()> {
    let db = database()?;
    let text = "x".repeat(1 << 20);
    let body = json!({"kind":"user","text":text,"attachments":files("/sent")});
    db.execute(
        "INSERT INTO items(session,ord,seq,id,body) VALUES('a',0,1,'m',?1)",
        [serde_json::to_string_pretty(&body)?],
    )?;
    // The upload must survive cleanup while the panel worker catches up.
    db.execute("UPDATE item_outline SET parts=0,activity=NULL", [])?;
    let queue = json!([{"text":text,"id":"q1","attachments":files("/queued")},
        {"text":"legacy","id":"q2"},{"text":"again","id":"q3","attachments":files("/sent")}]);
    db.execute(
        "INSERT INTO sessions(id,queue) VALUES('a',?1)",
        [serde_json::to_string_pretty(&queue)?],
    )?;
    db.execute(
        "INSERT INTO drafts VALUES('b','text',?1,'revision')",
        [files("/draft").to_string()],
    )?;
    let projected: String =
        db.query_row("SELECT path FROM upload_owners WHERE ord=0", [], |row| {
            row.get(0)
        })?;
    assert_eq!(projected, "/sent");
    assert_eq!(
        attachments(&db, Some("a"))?,
        HashSet::from(["/sent".into(), "/queued".into()])
    );
    assert_eq!(
        attachments(&db, Some("b"))?,
        HashSet::from(["/draft".into()])
    );
    assert_eq!(
        attachments(&db, None)?,
        HashSet::from(["/sent".into(), "/queued".into(), "/draft".into()])
    );
    db.execute("UPDATE drafts SET draft_files='[{}]'", [])?;
    assert!(attachments(&db, None).is_err());
    assert!(attachments(&db, Some("a")).is_ok());
    Ok(())
}

#[test]
fn rebuilding_finds_indexed_unknown_and_invalid_upload_lists() -> Result<()> {
    let mut db = database()?;
    let body = |path| json!({"kind":"user","text":"x","attachments":files(path)}).to_string();
    db.execute_batch("DROP TRIGGER owner_insert;")?;
    db.execute(
        "INSERT INTO items(session,ord,seq,id,body) VALUES
         ('indexed',0,1,'a',?1),('pending',0,1,'b',?2),
         ('invalid',0,1,'c','{\"kind\":\"user\",\"attachments\":{}}'),
         ('broken',0,1,'d','broken')",
        [body("/sent"), body("/waiting")],
    )?;
    db.execute(
        "UPDATE item_outline SET parts=0,activity=NULL WHERE session='pending'",
        [],
    )?;
    db.execute("DELETE FROM upload_owners", [])?;
    outline::install(&mut db)?;
    assert!(attachments(&db, Some("indexed"))?.contains("/sent"));
    assert!(attachments(&db, Some("pending"))?.contains("/waiting"));
    for id in ["invalid", "broken"] {
        assert!(attachments(&db, Some(id)).is_err());
    }
    Ok(())
}

#[test]
fn pending_copies_are_private_and_ordinary_history_costs_no_extra_steps() -> anyhow::Result<()> {
    let db = database()?;
    let steps = || -> rusqlite::Result<i32> {
        let mut stmt = db.prepare("SELECT path FROM upload_owners")?;
        assert!(!stmt.exists([])?);
        Ok(stmt.get_status(StatementStatus::VmStep))
    };
    let empty = steps()?;
    db.execute_batch(
        r#"WITH RECURSIVE n(x) AS (SELECT 0 UNION ALL SELECT x+1 FROM n WHERE x<511)
           INSERT INTO items(session,ord,seq,id,body)
            SELECT 's',x,x+1,'m'||x,CASE x % 4
                WHEN 0 THEN '{"kind":"agent","text":"answer","done":true}'
                WHEN 1 THEN '{"kind":"notice","text":"notice"}'
                WHEN 2 THEN '{"kind":"permission","chosen":"approve"}'
                ELSE '{"kind":"question","answers":["ok"]}' END FROM n;"#,
    )?;
    assert_eq!(steps()?, empty);
    db.execute(
        "INSERT INTO pending_history(target,token) VALUES('fork','token')",
        [],
    )?;
    let body = json!({"kind":"user","text":"x","attachments":files("/kept")});
    db.execute(
        "INSERT INTO items(session,ord,seq,id,body) VALUES('fork',0,1,'p',?1)",
        [body.to_string()],
    )?;
    assert!(attachments(&db, Some("fork"))?.is_empty());
    db.execute("DELETE FROM pending_history", [])?;
    assert!(attachments(&db, None)?.contains("/kept"));
    db.execute("UPDATE items SET body='malformed' WHERE session='fork'", [])?;
    assert!(attachments(&db, None).is_err());
    Ok(())
}

#[test]
fn purge_visits_only_the_current_page_and_keeps_new_holders() -> Result<()> {
    use crate::store::{self, Write};
    use std::sync::mpsc;
    use tokio::sync::oneshot;
    let dir = tempfile::tempdir_in(".")?;
    let path = dir.path().join("db");
    let mut db = weft_common::open_database(&path)?;
    schema(&db)?;
    outline::start(&mut db, &path)?;
    let root = dir.path().canonicalize()?.join("uploads");
    std::fs::create_dir(&root)?;
    let real = |n: usize| root.join(format!("{n:032x}.jpg"));
    for n in [1, 2, 3, 4, 300, 4000] {
        std::fs::write(real(n), b"x")?;
    }
    db.execute_batch(
        "INSERT INTO sessions(id) VALUES ('gone'),('retained');
         CREATE TRIGGER after_page BEFORE INSERT ON drafts WHEN new.id='paste'
         BEGIN
            SELECT CASE WHEN (SELECT count(*) FROM released_uploads) != 256
              OR (SELECT count(*) FROM upload_owners WHERE session='retained') != 4096
              OR NOT EXISTS (SELECT 1 FROM pending_history WHERE target='gone')
            THEN raise(ABORT,'unbounded upload purge') END;
         END;",
    )?;
    // The old client accepted a dotted spelling. New pastes reject it,
    // but a pre-existing holder must still protect the canonical file.
    let dotted = format!("{}/./.", real(4).to_str().unwrap());
    let current = Uploads::new(root.clone());
    let rejected: Vec<weft_proto::Attachment> = serde_json::from_value(files(&dotted))?;
    assert!(current.check(&rejected).is_err());
    db.execute(
        "INSERT INTO drafts VALUES('retained-draft','',?1,'r')",
        [files(&dotted).to_string()],
    )?;
    // Keep one alias in another directory with a differently cased ID.
    let body = |file: &Path| {
        json!({"kind":"user","text":"x","attachments":files(file.to_str().unwrap())}).to_string()
    };
    let tx = db.transaction()?;
    {
        let mut put =
            tx.prepare("INSERT INTO items(session,ord,id,seq,body) VALUES(?1,?2,?2,?2,?3)")?;
        for n in 0..4096 {
            put.execute(("gone", n as i64, body(&real(n))))?;
            let other = if n == 300 {
                Path::new("/alias").join(format!("{n:032X}-photo"))
            } else {
                real(n + 4096)
            };
            put.execute(("retained", n as i64, body(&other)))?;
        }
    }
    tx.commit()?;
    let (send, queue) = mpsc::channel();
    let (done, deleted) = oneshot::channel();
    send.send(Write::Delete {
        session: "gone".into(),
        enrollment: "device".into(),
        rejected: None,
        done,
    })
    .unwrap();
    let (done, pasted) = oneshot::channel();
    send.send(Write::Commit {
        session: "paste".into(),
        meta: store::Meta {
            draft: "draft".into(),
            draft_origin: "edit".into(),
            draft_files: serde_json::from_value(files(real(2).to_str().unwrap()))?,
            ..Default::default()
        },
        change: store::Change::Draft,
        done,
    })
    .unwrap();
    drop(send);
    store::write_loop(
        db,
        queue,
        Uploads::new(root.clone()),
        &path,
        Default::default(),
    );
    assert_eq!(pasted.blocking_recv()?, Ok(()));
    assert_eq!(deleted.blocking_recv()?, Ok(()));
    assert!(real(2).exists() && real(4).exists() && real(300).exists());
    assert!(!real(1).exists() && !real(3).exists() && !real(4000).exists());
    let db = Connection::open(path)?;
    assert!(!db.prepare("SELECT 1 FROM released_uploads UNION ALL SELECT 1 FROM upload_owners WHERE session='gone'")?.exists([])?);
    Ok(())
}

#[test]
fn reservation_closes_the_paste_race_and_failed_commits_keep_the_file() -> Result<()> {
    let dir = tempfile::tempdir_in(".")?;
    let root = dir.path().canonicalize()?;
    let file = root.join("f".repeat(32));
    std::fs::write(&file, b"x")?;
    let name = file.to_str().unwrap();
    let stored: Vec<weft_proto::Attachment> = serde_json::from_value(files(name))?;
    let uploads = Uploads::new(root);
    assert!(uploads.check(&stored).is_ok());
    assert!(uploads
        .retire(vec![name.into()], || {
            assert!(file.exists());
            assert!(uploads.check(&stored).is_err());
            anyhow::bail!("fixture failure")
        })
        .is_err());
    assert!(uploads.check(&stored).is_ok());
    uploads.retire(vec![name.into()], || Ok(()))?;
    assert!(!file.exists());
    Ok(())
}

#[test]
fn same_version_redirects_release_the_old_path_and_preserve_duplicate_mentions() -> Result<()> {
    let db = database()?;
    let old = "0".repeat(32);
    let token = "ab".repeat(16);
    let new = format!(r#"/a"b/data/{token}.png"#);
    let first = files(&format!("/data/{old}"));
    let second = files(&new);
    let body = |f: &serde_json::Value| {
        json!({"kind":"user","text":"x","attachments":[f[0],f[0]]}).to_string()
    };
    db.execute(
        "INSERT INTO items(session,ord,id,seq,body) VALUES('s',0,'m',1,?1)",
        [body(&first)],
    )?;
    db.execute(
        "UPDATE items SET body=?1 WHERE session='s'",
        [body(&second)],
    )?;
    assert_eq!(attachments(&db, Some("s"))?, HashSet::from([new]));
    assert_eq!(
        db.query_row("SELECT token FROM upload_owners", [], |r| r
            .get::<_, String>(0))?,
        token
    );
    db.execute(
        "UPDATE items SET body=json_remove(body,'$.attachments')",
        [],
    )?;
    assert!(attachments(&db, None)?.is_empty());
    Ok(())
}

#[test]
fn rebuild_before_resuming_an_interrupted_purge_and_sweeping_old_files() -> Result<()> {
    use crate::store::trimming::{self, Trim};
    use std::fs::File;
    use std::time::{Duration, SystemTime};
    let dir = tempfile::tempdir_in(".")?;
    let root = dir.path().canonicalize()?;
    let path = root.join("state");
    let uploads = Uploads::new(root.clone());
    let draft = root.join("a".repeat(32));
    let queued = root.join("b".repeat(32));
    let obsolete = root.join("c".repeat(32));
    let stale = SystemTime::now() - Duration::from_secs(48 * 3600);
    for file in [&draft, &queued, &obsolete] {
        File::create(file)?.set_modified(stale)?;
    }
    let mut db = weft_common::open_database(&path)?;
    schema(&db)?;
    outline::install(&mut db)?;
    db.execute_batch(
        "INSERT INTO sessions(id) VALUES('gone'),('alive');
        INSERT INTO drafts VALUES('alive','','[]','r');",
    )?;
    // Share a prompt in the removed first page and in the pending suffix.
    let files_a = files(draft.to_str().unwrap());
    let files_b = files(queued.to_str().unwrap());
    let msg = |list: &serde_json::Value| json!({"kind":"user","text":"x","attachments":list});
    db.execute(
        "WITH RECURSIVE n(x) AS (SELECT 0 UNION ALL SELECT x+1 FROM n WHERE x<300)
         INSERT INTO items(session,ord,id,seq,body)
         SELECT 'gone',x,x,x+1,CASE WHEN x=0 THEN ?1 ELSE ?2 END FROM n",
        [msg(&files_a).to_string(), msg(&files_b).to_string()],
    )?;
    let tx = db.transaction()?;
    assert!(Trim::begin(&tx, "gone", None)?.is_some());
    tx.execute("DELETE FROM sessions WHERE id='gone'", [])?;
    tx.commit()?;
    db.execute_batch("DROP TRIGGER owner_drafts_update;DROP TRIGGER owner_sessions_update;")?;
    db.execute("UPDATE drafts SET draft_files=?1", [files_a.to_string()])?;
    db.execute(
        "UPDATE sessions SET queue=?1",
        [json!([msg(&files_b)]).to_string()],
    )?;
    drop(db);

    let mut db = weft_common::open_database(&path)?;
    outline::install(&mut db)?;
    assert!(db.prepare("SELECT 1 FROM released_uploads")?.exists([])?);
    trimming::recover(&mut db)?;
    let version =
        |db: &Connection| db.query_row("PRAGMA schema_version", [], |r| r.get::<_, i64>(0));
    let before = version(&db)?;
    outline::install(&mut db)?;
    assert_eq!(version(&db)?, before, "warm startup must reuse the index");
    drain(&path, &uploads)?;
    sweep(&db, &uploads)?;
    assert!(draft.exists() && queued.exists());
    assert!(!obsolete.exists());
    assert!(attachments(&db, Some("gone"))?.is_empty());
    db.execute("UPDATE sessions SET queue='[]'", [])?;
    sweep(&db, &uploads)?;
    assert!(draft.exists() && !queued.exists());
    Ok(())
}

#[test]
fn malformed_legacy_arrays_allow_startup_but_never_unlink_files() -> Result<()> {
    let mut db = Connection::open_in_memory()?;
    schema(&db)?;
    db.execute_batch(
        "INSERT INTO sessions(id,queue) VALUES('bad','broken');
        INSERT INTO drafts VALUES('draft','','[','r');",
    )?;
    outline::install(&mut db)?;
    assert!(owners(&db).is_err());
    for value in [
        "null",
        "{}",
        r#"[1]"#,
        r#"["bad"]"#,
        r#"[{"attachments":"bad"}]"#,
    ] {
        db.execute("UPDATE sessions SET queue=?1", [value])?;
        db.execute("UPDATE drafts SET draft_files=?1", [value])?;
        for id in ["draft", "bad"] {
            assert!(attachments(&db, Some(id)).is_err(), "{id} {value}");
        }
    }
    db.execute_batch("UPDATE drafts SET draft_files='[]';UPDATE sessions SET queue='[]';")?;
    assert!(owners(&db).is_ok());
    Ok(())
}

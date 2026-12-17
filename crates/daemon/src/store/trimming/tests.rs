use super::*;
use crate::store::{self, forks, outline, schema, Change, Meta, Write};
use crate::uploads::Uploads;
use std::path::Path;
use std::sync::mpsc;
use tokio::sync::oneshot;

fn fixture(path: &Path) -> Result<Connection> {
    let mut db = weft_common::open_database(path)?;
    schema(&db)?;
    outline::start(&mut db, path)?;
    db.execute_batch(
        r#"INSERT INTO sessions(id,seq) VALUES('s',800);
           WITH RECURSIVE n(x) AS (SELECT 0 UNION ALL SELECT x+1 FROM n WHERE x<799)
           INSERT INTO items(session,ord,seq,id,body)
           SELECT 's',x,x+1,'u'||x,'{"kind":"user","text":"prompt"}' FROM n;"#,
    )?;
    Ok(db)
}

#[test]
fn unrelated_writes_run_before_a_large_rewind_completes() -> Result<()> {
    let dir = tempfile::tempdir_in(".")?;
    let path = dir.path().join("db");
    let db = fixture(&path)?;
    db.execute_batch(
        "CREATE TRIGGER require_partial BEFORE INSERT ON drafts WHEN new.id='other' BEGIN
             SELECT CASE WHEN NOT EXISTS (SELECT 1 FROM pending_history WHERE target='s')
             OR (SELECT count(*) FROM items WHERE session='s') NOT BETWEEN 2 AND 799
             THEN raise(ABORT,'writer blocked by rewind') END;
         END;",
    )?;
    let (send, queue) = mpsc::channel();
    let write = |id: &str, change| {
        let (done, result) = oneshot::channel();
        send.send(Write::Commit {
            session: id.into(),
            meta: Meta {
                draft: "original".into(),
                seq: 801,
                ..Default::default()
            },
            change,
            done,
        })
        .unwrap();
        result
    };
    let rewind = write(
        "s",
        Change::Cut {
            len: 1,
            reopened: vec![],
        },
    );
    let draft = write("other", Change::Draft);
    let conflict = write("s", Change::Draft);
    drop(send);
    store::write_loop(
        db,
        queue,
        Uploads::new(dir.path().join("uploads")),
        &path,
        Default::default(),
    );
    assert!(draft.blocking_recv()?.is_ok());
    assert!(conflict.blocking_recv()?.is_err());
    assert!(rewind.blocking_recv()?.is_ok());
    let db = Connection::open(path)?;
    let (meta, rows, _) = store::load_session(&db, "s")?;
    assert_eq!(meta.draft, "original");
    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0].id, "u0");
    assert_eq!(
        db.query_row(
            "SELECT count(*) FROM withdrawn WHERE session='s'",
            [],
            |r| r.get::<_, i32>(0)
        )?,
        799
    );
    Ok(())
}

#[test]
fn interrupted_removals_resume_before_the_thread_becomes_visible() -> Result<()> {
    for keep in [Some(5), None] {
        let dir = tempfile::tempdir_in(".")?;
        let path = dir.path().join("db");
        let mut db = fixture(&path)?;
        let tx = db.transaction()?;
        let job = Trim::begin(&tx, "s", keep)?.unwrap();
        if keep.is_none() {
            tx.execute("DELETE FROM sessions WHERE id='s'", [])?;
        }
        tx.commit()?;
        db.execute_batch(
            "CREATE TRIGGER fail BEFORE DELETE ON items WHEN old.ord=400
            BEGIN SELECT raise(ABORT,'fixture failure'); END;",
        )?;
        assert!(job.advance(&mut db, &mut false).is_err());
        assert!(store::read_meta(&db, "s").is_err());
        assert!(!db
            .prepare("SELECT 1 FROM withdrawn WHERE id='u400'")?
            .exists([])?);
        db.execute_batch("DROP TRIGGER fail")?;
        drop(db);
        let mut db = weft_common::open_database(&path)?;
        forks::recover(&mut db)?;
        recover(&mut db)?;
        assert!(!store::pending_history(&db, "s")?);
        assert_eq!(
            db.query_row("SELECT count(*) FROM items", [], |r| r.get::<_, u32>(0))?,
            keep.unwrap_or(0) as u32
        );
        assert_eq!(
            db.query_row("SELECT count(*) FROM withdrawn", [], |r| r.get::<_, u32>(0))?,
            if keep.is_some() { 795 } else { 0 }
        );
    }
    Ok(())
}

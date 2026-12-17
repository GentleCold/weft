use super::*;
use tokio::sync::oneshot;

fn reserve(id: &str) -> (Write, oneshot::Receiver<Result<(), String>>) {
    let (done, result) = oneshot::channel();
    let write = Write::Reserve {
        session: id.into(),
        end: 1,
        done,
    };
    (write, result)
}

fn note(insert: String) -> (Write, oneshot::Receiver<Result<(), String>>) {
    let (done, result) = oneshot::channel();
    let write = Write::Note {
        session: "note".into(),
        change: weft_proto::NoteEdit {
            base: 0,
            start: 0,
            remove: 0,
            insert,
            source: None,
            projects: None,
        },
        done,
    };
    (write, result)
}

#[test]
fn failed_note_head_rolls_back_its_revision_only() -> Result<()> {
    let mut db = Connection::open_in_memory()?;
    crate::store::schema(&db)?;
    db.execute_batch(
        "CREATE TRIGGER fail_head BEFORE INSERT ON notes
         BEGIN SELECT raise(ABORT,'head failed'); END;",
    )?;
    let (first, before) = reserve("before");
    let (edit, rejected) = note("draft".into());
    let (last, after) = reserve("after");
    Background::default().commit_batch(
        &mut db,
        &mut false,
        vec![first, edit, last],
        &Uploads::new("uploads".into()),
    );
    assert!(before.blocking_recv()?.is_ok());
    assert!(rejected
        .blocking_recv()?
        .unwrap_err()
        .contains("head failed"));
    assert!(after.blocking_recv()?.is_ok());
    assert!(!db.prepare("SELECT 1 FROM note_edits")?.exists([])?);
    assert_eq!(
        db.query_row("SELECT count(*) FROM sessions", [], |r| r.get::<_, u32>(0))?,
        2
    );
    Ok(())
}

#[test]
fn disk_full_during_note_stops_the_batch_before_autocommit() -> Result<()> {
    let mut db = Connection::open_in_memory()?;
    crate::store::schema(&db)?;
    let pages: u32 = db.pragma_query_value(None, "page_count", |r| r.get(0))?;
    let _: u32 = db.pragma_update_and_check(None, "max_page_count", pages, |r| r.get(0))?;
    // Both reservations fit in existing pages. Only the note needs more.
    let (first, before) = reserve("before");
    let (edit, rejected) = note("x".repeat(1 << 20));
    let (last, after) = reserve("after");
    Background::default().commit_batch(
        &mut db,
        &mut false,
        vec![first, edit, last],
        &Uploads::new("uploads".into()),
    );
    assert!(before.blocking_recv()?.is_err());
    assert!(rejected.blocking_recv()?.unwrap_err().contains("full"));
    assert!(!matches!(after.blocking_recv(), Ok(Ok(()))));
    assert!(db.is_autocommit());
    assert!(!db
        .prepare("SELECT 1 FROM sessions UNION ALL SELECT 1 FROM note_edits")?
        .exists([])?);
    Ok(())
}

#[test]
fn foreground_batches_stop_at_the_command_limit() {
    let (send, queue) = mpsc::channel();
    for _ in 0..MAX_WRITES {
        send.send(reserve("s").0).unwrap();
    }
    let mut next = None;
    let writes = collect_batch(reserve("first").0, &queue, &mut next);
    assert_eq!(writes.len(), MAX_WRITES);
    assert!(next.is_none());
    assert_eq!(queue.try_iter().count(), 1);
}

#[test]
fn byte_limit_preserves_fifo_and_oversized_writes_make_progress() {
    let (send, queue) = mpsc::channel();
    let draft = |id: &str, bytes| Write::Commit {
        session: id.into(),
        meta: Meta {
            draft: "x".repeat(bytes),
            ..Meta::default()
        },
        change: Change::Draft,
        done: oneshot::channel().0,
    };
    send.send(draft("second", BYTES / 2)).unwrap();
    send.send(Write::Save {
        session: "large".into(),
        items: vec![Item {
            id: "m".into(),
            ord: 0,
            seq: 1,
            at: 1,
            parent: None,
            source_bytes: None,
            body: ItemBody::Agent {
                text: "x".repeat(BYTES + 1),
                done: false,
            },
        }],
        commit: None,
        done: oneshot::channel().0,
    })
    .unwrap();
    send.send(reserve("last").0).unwrap();
    let mut next = None;
    let first = collect_batch(draft("first", BYTES / 2), &queue, &mut next);
    assert_eq!(first.len(), 1);
    let second = collect_batch(next.take().unwrap(), &queue, &mut next);
    assert!(matches!(second.as_slice(), [Write::Commit { session, .. }] if session == "second"));
    let large = collect_batch(next.take().unwrap(), &queue, &mut next);
    assert!(matches!(large.as_slice(), [Write::Save { .. }]));
    assert!(matches!(next, Some(Write::Reserve { session, .. }) if session == "last"));
    assert!(queue.try_recv().is_err());
}

use super::*;

#[test]
fn missing_index_does_not_trigger_a_history_rewrite() -> Result<()> {
    let mut db = Connection::open_in_memory()?;
    crate::store::schema(&db)?;
    db.execute(
        "INSERT INTO items(session,ord,id,seq,body) VALUES('s',0,'i',1,'{}')",
        [],
    )?;
    assert!(install(&mut db).is_err());
    assert!(!db.table_exists(None, "item_outline")?);
    assert!(db.prepare("SELECT 1 FROM items WHERE id='i'")?.exists([])?);
    Ok(())
}

#[test]
fn inserts_and_updates_produce_the_same_projection() -> Result<()> {
    let mut db = Connection::open_in_memory()?;
    crate::store::schema(&db)?;
    install(&mut db)?;
    db.execute_batch(
        r#"INSERT INTO items(session,ord,id,seq,body)
           VALUES('t',0,'u',1,'{"kind":"user","text":"hello"}'),
                 ('t',1,'a',2,'{"kind":"agent","text":"[a](/a)","done":true}'),
                 ('t',2,'w',3,'{"kind":"user","active":true,"attachments":[{"path":"p"}]}');"#,
    )?;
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
    install(&mut db)?;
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

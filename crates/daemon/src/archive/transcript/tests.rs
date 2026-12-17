use super::*;
use crate::archive::{Layout, Limited, LIMIT, RECORD};
use flate2::{read::GzDecoder, write::GzEncoder, Compression};
use std::collections::HashMap;
use weft_proto::Cli;

const ID: &str = "11111111111111111111111111111111";
const TARGET: &str = "22222222222222222222222222222222";

fn row(ord: u64) -> Item {
    Item {
        id: format!("m{ord}"),
        ord,
        seq: ord + 1,
        at: 0,
        parent: None,
        source_bytes: None,
        body: ItemBody::Agent {
            text: "ok".into(),
            done: true,
        },
    }
}

fn session(seq: u64, length: Option<u64>, batch: Batch) -> Record {
    Record::Session {
        id: ID.into(),
        cli: Cli::Codex,
        home: None,
        scope: None,
        folder: 0,
        missing: None,
        meta: Box::new(Meta {
            seq,
            ..Meta::default()
        }),
        length,
        items: batch.items,
        points: batch.points,
        upload_ids: batch.upload_ids,
    }
}

fn pack(db: &Connection, out: &mut impl Write, copies: &thread::Copies) -> Result<()> {
    let mut meta = Meta::default();
    let source = Source::new(db, ID, &mut meta)?;
    let points = source.checkpoints(0, source.length as u64, &mut false, &mut false)?;
    source.pack(
        out,
        points,
        copies,
        &mut UploadAliases::default(),
        |_| Ok(()),
        |length, batch| session(meta.seq, length, batch),
    )?;
    write(out, Record::End)
}

fn install(db: &mut Connection, input: &mut impl Read) -> Result<usize> {
    let Record::Session {
        id,
        length,
        mut meta,
        items,
        points,
        upload_ids,
        ..
    } = read(input)?
    else {
        anyhow::bail!("missing test session");
    };
    let tx = db.transaction()?;
    let mut redirect = links::Links::new(&Layout::default(), &[], HashMap::new());
    let (len, _) = Restore {
        source: &id,
        id: TARGET,
        tx: &tx,
        length,
    }
    .install(
        input,
        Batch {
            items,
            points,
            upload_ids,
        },
        &mut meta,
        &mut UploadAliases::default(),
        &mut redirect,
        |file| Ok(std::mem::replace(&mut file.path, "/new/image.png".into())),
    )?;
    ensure!(
        matches!(read(input)?, Record::End),
        "unexpected trailing record"
    );
    tx.commit()?;
    Ok(len)
}

#[test]
fn round_trip_larger_than_one_record() -> Result<()> {
    let dir = tempfile::tempdir_in(".")?;
    let mut db = Connection::open(dir.path().join("test.db"))?;
    store::schema(&db)?;
    let tx = db.transaction()?;
    let text = "x".repeat(1 << 20);
    let mut item = row(0);
    item.body = ItemBody::Agent { text, done: true };
    for n in 0..129 {
        item.ord = n;
        item.seq = 129 - n;
        item.id = format!("m{n}");
        store::put_item(&tx, ID, &item)?;
    }
    tx.commit()?;
    let mut out = Limited {
        inner: GzEncoder::new(Vec::new(), Compression::fast()),
        remaining: LIMIT,
    };
    pack(&db, &mut out, &HashMap::new())?;
    assert!(LIMIT - out.remaining > RECORD);
    let bytes = out.inner.finish()?;
    let mut input = GzDecoder::new(bytes.as_slice()).take(LIMIT + 1);
    assert_eq!(install(&mut db, &mut input)?, 129);
    assert_eq!(input.read(&mut [0])?, 0);
    let same: i64 = db.query_row(
        "SELECT count(*) FROM items a JOIN items b USING(ord,seq,id,body) WHERE a.session=?1 AND b.session=?2",
        (ID, TARGET), |r| r.get(0))?;
    assert_eq!(same, 129);
    Ok(())
}

#[test]
fn legacy_session_and_cross_batch_references() -> Result<()> {
    let mut db = Connection::open_in_memory()?;
    store::schema(&db)?;
    let tx = db.transaction()?;
    let mut first = row(0);
    first.body = ItemBody::Agent {
        text: format!("@{{{ID}}} [file](/old/uploads/{ID}.png)"),
        done: true,
    };
    store::put_item(&tx, ID, &first)?;
    tx.commit()?;
    let mut raw = Vec::new();
    pack(&db, &mut raw, &HashMap::new())?;
    assert!(matches!(
        read(&mut raw.as_slice())?,
        Record::Session { length: None, .. }
    ));
    assert_eq!(install(&mut db, &mut raw.as_slice())?, 1);
    db.execute("DELETE FROM items WHERE session=?1", [TARGET])?;
    let tx = db.transaction()?;
    for (ord, text) in [
        format!("![image][upload]\n\n[upload]: </old/uploads/{TARGET}.png#L12> \"title\""),
        format!("See <file:///old/uploads/{TARGET}.png#L23> here."),
    ]
    .into_iter()
    .enumerate()
    {
        let mut item = row(ord as u64 + 1);
        item.body = ItemBody::Agent { text, done: true };
        store::put_item(&tx, ID, &item)?;
    }
    for n in 3..ROWS {
        store::put_item(&tx, ID, &row(n as u64))?;
    }
    let mut last = row(ROWS as u64);
    last.body = serde_json::from_value(serde_json::json!({
        "kind":"user", "text":"prompt", "references":[ID, TARGET],
        "attachments":[{"path":format!("{ID}.png"),"name":"image.png","mime":"image/png","size":2}]
    }))?;
    store::put_item(&tx, ID, &last)?;
    tx.execute(
        "UPDATE items SET upload_ids=?1 WHERE session=?2 AND ord=?3",
        (serde_json::to_string(&[TARGET])?, ID, ROWS as i64),
    )?;
    store::put_point(&tx, ID, last.ord, &None)?;
    tx.commit()?;
    let link = weft_proto::HistoryLink {
        source: ID.into(),
        target: TARGET.into(),
        thread_only: Some(true),
        project_id: "test".into(),
        run_id: "run".into(),
        worktree: None,
        preset_id: "test".into(),
        cli: Cli::Codex,
    };
    raw.clear();
    pack(&db, &mut raw, &HashMap::from([(ID, &link)]))?;
    assert_eq!(install(&mut db, &mut raw.as_slice())?, ROWS + 1);
    let text: String = db.query_row(
        "SELECT json_extract(body,'$.text') FROM items WHERE session=?1 AND ord=0",
        [TARGET],
        |r| r.get(0),
    )?;
    assert_eq!(text, format!("@{{{TARGET}}} [file](/new/image.png)"));
    for (ord, expected) in [
        (
            1,
            "![image][upload]\n\n[upload]: </new/image.png#L12> \"title\"",
        ),
        (2, "See <file:///new/image.png#L23> here."),
    ] {
        let text: String = db.query_row(
            "SELECT json_extract(body,'$.text') FROM items WHERE session=?1 AND ord=?2",
            (TARGET, ord),
            |r| r.get(0),
        )?;
        assert_eq!(text, expected);
    }
    let (refs, point, ids): (String,String,String) = db.query_row(
        "SELECT json_extract(body,'$.references'),point,upload_ids FROM items WHERE session=?1 AND ord=?2",
        (TARGET, ROWS as i64), |r| Ok((r.get(0)?,r.get(1)?,r.get(2)?)))?;
    assert_eq!(refs, serde_json::to_string(&[TARGET])?);
    assert_eq!(point, "null");
    assert_eq!(ids, serde_json::to_string(&[TARGET])?);
    Ok(())
}

#[test]
fn rejects_unsafe_counters_and_histories_with_no_room_to_resume() -> Result<()> {
    let mut db = Connection::open_in_memory()?;
    store::schema(&db)?;
    for seq in [u64::MAX, 1 << 53, (1 << 53) - (1 << 24) - 1] {
        let mut raw = vec![];
        write(&mut raw, session(seq, Some(1), Batch::default()))?;
        write(&mut raw, Record::End)?;
        assert!(install(&mut db, &mut raw.as_slice())
            .unwrap_err()
            .to_string()
            .contains("counters"));
    }

    let tx = db.transaction()?;
    store::put_item(&tx, ID, &row(0))?;
    for field in ["seq", "at", "ord"] {
        tx.execute(&format!("UPDATE items SET {field}=-1"), [])?;
        assert!(pack(&tx, &mut Vec::new(), &HashMap::new()).is_err());
        let previous = i64::from(field == "seq");
        tx.execute(&format!("UPDATE items SET {field}=?1"), [previous])?;
    }
    Ok(())
}

#[test]
fn only_top_level_turn_starts_can_hold_checkpoints() -> Result<()> {
    let mut db = Connection::open_in_memory()?;
    store::schema(&db)?;
    let mut prompt = row(0);
    prompt.body = serde_json::from_value(serde_json::json!({
        "kind":"user", "text":"prompt", "route":{"mode":"interrupt", "source":ID}
    }))?;
    let mut nested = prompt.clone();
    nested.parent = Some("tool".into());
    let mut steer = row(0);
    steer.body = serde_json::from_value(serde_json::json!({
        "kind":"user", "text":"guidance", "route":{"mode":"steer"}
    }))?;
    let native = Some(crate::agent::Origin {
        session: "native".into(),
        at: Some("mark".into()),
    });
    for (first, ord, point, valid) in [
        (prompt.clone(), 1, native.clone(), false),
        (prompt.clone(), 1, None, false),
        (nested, 0, native.clone(), false),
        (steer, 0, None, false),
        (prompt, 0, native, true),
    ] {
        let batch = Batch {
            items: vec![first, row(1)],
            points: Points::from([(ord, point.clone())]),
            ..Batch::default()
        };
        let mut raw = Vec::new();
        write(&mut raw, session(2, None, batch))?;
        write(&mut raw, Record::End)?;
        let result = install(&mut db, &mut raw.as_slice());
        if valid {
            assert_eq!(result?, 2);
            assert_eq!(store::load_session(&db, TARGET)?.2[&ord], point);
        } else {
            assert!(result.unwrap_err().to_string().contains("checkpoint"));
        }
    }
    Ok(())
}

#[test]
fn repeated_transfer_checks_current_and_original_ids_in_either_order() -> Result<()> {
    const ORIGINAL: &str = "abcdefabcdefabcdefabcdefabcdefab";
    let root = tempfile::tempdir_in(".")?;
    std::fs::write(root.path().join("a.png"), b"ab")?;
    let mut db = Connection::open_in_memory()?;
    store::schema(&db)?;
    for reverse in [false, true] {
        for equal in [true, false] {
            let tx = db.transaction()?;
            let mut raw = vec![];
            let mut files = [(ID, TARGET), (TARGET, ORIGINAL)];
            if reverse {
                files.reverse();
            }
            for (ord, (stable, old)) in files.into_iter().enumerate() {
                let mut prompt = row(ord as u64);
                prompt.body = serde_json::from_value(serde_json::json!({
                    "kind":"user", "text":"prompt",
                    "attachments":[{"path":format!("{stable}.png"),"name":"image.png","mime":"image/png","size":2}]
                }))?;
                write(
                    &mut raw,
                    Record::Rows {
                        id: ID.into(),
                        batch: Batch {
                            items: vec![prompt],
                            upload_ids: BTreeMap::from([(ord as u64, vec![old.into()])]),
                            ..Batch::default()
                        },
                    },
                )?;
            }
            let mut aliases = UploadAliases::default();
            let mut meta = Meta {
                seq: 2,
                draft: format!(
                    "[a](/uploads/{ID}) [b](/uploads/{TARGET}) [old](/uploads/{ORIGINAL})"
                ),
                ..Meta::default()
            };
            Restore {
                source: ID,
                id: TARGET,
                tx: &tx,
                length: Some(2),
            }
            .install(
                &mut raw.as_slice(),
                Batch::default(),
                &mut meta,
                &mut aliases,
                &mut links::Links::new(&Layout::default(), &[], HashMap::new()),
                |file| {
                    let path = if file.path.starts_with(ID) {
                        "/new/a.png"
                    } else {
                        "/new/b.png"
                    };
                    Ok(std::mem::replace(&mut file.path, path.into()))
                },
            )?;
            assert_eq!(
                meta.draft,
                "[a](/new/a.png) [b](/new/b.png) [old](/new/b.png)"
            );
            std::fs::write(root.path().join("b.png"), if equal { b"ab" } else { b"ba" })?;
            let result = aliases.verify(root.path(), |name| name.into());
            if equal {
                result?;
            } else {
                assert_eq!(
                    result.unwrap_err().to_string(),
                    "conflicting upload contents"
                );
            }
        }
    }
    Ok(())
}

#[test]
fn malformed_and_truncated_batches_roll_back() -> Result<()> {
    let mut db = Connection::open_in_memory()?;
    store::schema(&db)?;
    let mut prefix = Vec::new();
    write(&mut prefix, session(2, Some(2), Batch::default()))?;
    let rows = |id: &str, items| Record::Rows {
        id: id.into(),
        batch: Batch {
            items,
            ..Batch::default()
        },
    };
    write(&mut prefix, rows(ID, vec![row(0)]))?;
    let mut future = row(1);
    future.seq = 3;
    let mut zero = row(1);
    zero.seq = 0;
    let mut excerpt = row(1);
    excerpt.source_bytes = Some(400);
    let mut overflow = row(1);
    overflow.at = 1 << 53;
    let mut bad_point = rows(ID, vec![row(1)]);
    if let Record::Rows { batch, .. } = &mut bad_point {
        batch.points.insert(0, None);
    }
    let mut bad_upload = rows(ID, vec![row(1)]);
    if let Record::Rows { batch, .. } = &mut bad_upload {
        batch.upload_ids.insert(0, vec![]);
    }
    let mut overflow_point = rows(ID, vec![row(1)]);
    if let Record::Rows { batch, .. } = &mut overflow_point {
        batch.points.insert(u64::MAX, None);
    }
    for invalid in [
        rows(TARGET, vec![row(1)]),
        rows(ID, vec![]),
        rows(ID, vec![row(0)]),
        rows(ID, vec![row(2)]),
        rows(ID, vec![row(1), row(2)]),
        rows(ID, vec![future]),
        rows(ID, vec![zero]),
        rows(ID, vec![excerpt]),
        rows(ID, vec![overflow]),
        bad_point,
        overflow_point,
        bad_upload,
        Record::End,
    ] {
        let mut raw = prefix.clone();
        write(&mut raw, invalid)?;
        write(&mut raw, Record::End)?;
        assert!(install(&mut db, &mut raw.as_slice()).is_err());
    }
    let mut raw = prefix.clone();
    write(&mut raw, rows(ID, vec![row(1)]))?;
    let end = raw.len();
    write(&mut raw, Record::End)?;
    for cut in [
        prefix.len() - 1,
        prefix.len(),
        prefix.len() + 3,
        end - 1,
        end,
        raw.len() - 1,
    ] {
        assert!(install(&mut db, &mut &raw[..cut]).is_err());
    }
    assert!(!db.prepare("SELECT 1 FROM items")?.exists([])?);
    assert_eq!(install(&mut db, &mut raw.as_slice())?, 2);
    Ok(())
}

#[test]
fn secret_history_stays_private_across_runs_until_a_fresh_prompt() -> Result<()> {
    let mut db = Connection::open_in_memory()?;
    store::schema(&db)?;
    let tx = db.transaction()?;
    let point = Some(crate::agent::Origin {
        session: "native".into(),
        at: Some("mark".into()),
    });
    for n in 0..5 {
        let mut item = row(n);
        item.body = if n == 1 {
            serde_json::from_value(serde_json::json!({
                "kind":"question", "answers":[], "questions":[
                    {"header":"Input","text":"Value","options":[],"multi":false,"secret":true}
                ]
            }))?
        } else {
            serde_json::from_value(serde_json::json!({"kind":"user","text":"test"}))?
        };
        store::put_item(&tx, ID, &item)?;
        if n != 1 {
            store::put_point(&tx, ID, n, if n == 3 { &None } else { &point })?;
        }
    }
    let source = Source::new(&tx, ID, &mut Meta::default())?;
    let (mut private, mut skipped) = (false, false);
    let before = source.checkpoints(0, 2, &mut private, &mut skipped)?;
    assert_eq!(before[&0], point);
    assert!(private && !skipped);
    let after = source.checkpoints(2, 5, &mut private, &mut skipped)?;
    assert!(!private && skipped && !after.contains_key(&2));
    assert_eq!(after[&3], None);
    assert_eq!(after[&4], point);
    Ok(())
}

#[test]
fn record_and_machine_limits_still_apply() {
    let error = read(&mut (RECORD + 1).to_be_bytes().as_slice())
        .err()
        .unwrap();
    assert!(error.to_string().contains("128 MiB"));
    let mut out = Limited {
        inner: Vec::new(),
        remaining: 10,
    };
    assert!(write(&mut out, Record::End).is_err());
    assert!(out.inner.len() <= 10);
}

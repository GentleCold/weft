use super::*;

fn version() -> Version {
    Version {
        session: "s".into(),
        id: "m".into(),
        ord: 0,
        seq: 7,
        nonce: None,
    }
}

fn agent(text: String) -> ItemBody {
    ItemBody::Agent { text, done: true }
}

fn item(body: ItemBody) -> Item {
    Item {
        source_bytes: None,
        id: "m".into(),
        at: 0,
        ord: 0,
        seq: 7,
        parent: None,
        body,
    }
}

#[test]
fn encoded_threshold_includes_envelope_and_escaped_bytes() {
    let overhead = serde_json::to_string(&agent(String::new())).unwrap().len();
    let mut text = "x".repeat(INLINE - overhead - 6);
    text.push('\0');
    assert!(long_excerpt(&item(agent(text.clone()))).is_none());
    text.push('x');
    let short = long_excerpt(&item(agent(text))).unwrap();
    assert_eq!(short.source_bytes, Some((INLINE + 1) as u32));
    let body = ItemBody::Notice {
        level: NoticeLevel::Warn,
        text: "🧵\n".repeat(INLINE / 5 + 1),
    };
    let bytes = serde_json::to_string(&body).unwrap().len();
    assert_eq!(
        long_excerpt(&item(body)).unwrap().source_bytes,
        Some(bytes as u32)
    );
}

#[test]
fn page_boundaries_keep_whole_utf8_characters_and_controls() -> Result<()> {
    let (sender, _receiver) = tokio::sync::oneshot::channel();
    let request = Read(sender.into());
    let source = "x".repeat(PAGE - 1) + "🧵中文\0\\\n" + &"y".repeat(PAGE);
    let body = serde_json::to_string(&agent(source.clone()))?;
    let window = Window::read(version(), 0, &body, &request)?;
    let mut copy = String::new();
    for n in 0..3 {
        let Reply::TextPage { pages, text } = window.page(n)? else {
            panic!()
        };
        assert_eq!(pages, 3);
        assert!(text.len() <= PAGE + 3);
        copy.push_str(&text);
    }
    assert!(copy == source);
    assert!(window.page(3).is_err());
    assert!(Window::read(version(), u32::MAX as usize, &body, &request).is_err());
    Ok(())
}

#[test]
fn blocks_do_not_split_escapes_surrogates_or_literal_backslashes() -> Result<()> {
    for sequence in [
        r"\uD83E\uDDF5",
        r"\\uD83E\\uDDF5",
        r#"\\\""#,
        r"\u001f\n",
        r"\\\\\\",
    ] {
        for cut in 1..=sequence.len() {
            let prefix = "x".repeat(PAGE - cut);
            let encoded = format!("{prefix}{sequence}尾");
            let (left, right) = encoded.split_at(split(&encoded));
            let decode = |s: &str| serde_json::from_str::<String>(&format!("\"{s}\""));
            assert!(decode(left)? + &decode(right)? == decode(&encoded)?);
        }
    }
    Ok(())
}

#[test]
fn window_preserves_absolute_boundaries_and_limits_retained_text() -> Result<()> {
    let (sender, receiver) = tokio::sync::oneshot::channel();
    let request = Read(sender.into());
    let source = "x".repeat(PAGE - 1) + &("🧵".repeat(PAGE / 4 * (WINDOW + 1))) + "\n";
    let body = serde_json::to_string(&ItemBody::Thought {
        text: source.clone(),
        done: true,
    })?;
    let window = Window::read(version(), WINDOW / 4 + 1, &body, &request)?;
    assert_eq!(window.first, 1);
    assert!(window.text.capacity() <= WINDOW * PAGE + 3);
    for n in window.first..window.first + WINDOW {
        let Reply::TextPage { text, .. } = window.page(n)? else {
            panic!()
        };
        let start = source.floor_char_boundary(n * PAGE);
        let end = source.floor_char_boundary((n + 1) * PAGE);
        assert!(text == source[start..end]);
    }
    assert!(window.page(0).is_err());
    assert!(window.page(WINDOW + 1).is_err());
    drop(receiver);
    assert!(Window::read(version(), 0, &body, &request).is_err());
    Ok(())
}

fn database(body: &str) -> Result<Connection> {
    populate(Connection::open_in_memory()?, body)
}

fn populate(db: Connection, body: &str) -> Result<Connection> {
    db.execute_batch(
        "CREATE TABLE pending_history(target TEXT PRIMARY KEY);
         CREATE TABLE items(session,id,ord,seq,body TEXT,PRIMARY KEY(session,ord)) WITHOUT ROWID;
         CREATE TABLE item_outline(session,id,ord,seq,octets,PRIMARY KEY(session,ord)) WITHOUT ROWID;"
    )?;
    revisions(&db)?;
    db.execute("INSERT INTO items VALUES('s','m',0,7,?1)", [body])?;
    db.execute(
        "INSERT INTO item_outline VALUES('s','m',0,7,?1)",
        [body.len() as i64],
    )?;
    Ok(db)
}

// Printable, deterministic input with little repetition and no JSON escapes.
fn noisy(len: usize) -> String {
    let mut x = 12345_u32;
    (0..len)
        .map(|_| {
            x ^= x << 13;
            x ^= x >> 17;
            x ^= x << 5;
            char::from(
                b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/"
                    [(x & 63) as usize],
            )
        })
        .collect()
}

#[test]
#[ignore = "local timing of large synthetic WITHOUT ROWID messages"]
fn benchmark_repeated_pages() -> Result<()> {
    use std::time::Instant;

    let (sender, _receiver) = tokio::sync::oneshot::channel();
    let request = Read(sender.into());
    const BYTES: usize = 100 << 20;
    for input in ["repeated", "noisy"] {
        let line = "x".repeat(120) + "🧵\\\n";
        let encoded = serde_json::to_string(&line)?;
        let block = &encoded[1..encoded.len() - 1];
        assert_eq!(block.len(), 128);
        let (payload, decoded) = if input == "repeated" {
            (
                block.repeat(BYTES / block.len()),
                BYTES / block.len() * line.len(),
            )
        } else {
            (noisy(BYTES), BYTES)
        };
        let body = format!(r#"{{"kind":"agent","text":"{payload}","done":true}}"#);
        drop(payload);
        let dir = tempfile::tempdir_in(".")?;
        let path = dir.path().join("pages.db");
        let db = populate(weft_common::open_database(&path)?, &body)?;
        drop(body);
        db.execute_batch("PRAGMA wal_checkpoint(TRUNCATE)")?;
        let pages = decoded.div_ceil(PAGE);
        let cache = Mutex::default();
        let time = |numbers: &[usize]| -> Result<_> {
            let start = Instant::now();
            for &number in numbers {
                let reply = read_page(&db, &cache, version(), number, &request)?;
                assert!(
                    matches!(reply, Reply::TextPage { pages: total, .. } if total as usize == pages)
                );
            }
            Ok(start.elapsed())
        };
        let cold = time(&[0])?;
        let warm = time(&[0])?;
        let sequential = time(&(1..pages).collect::<Vec<_>>())?;
        let retained: usize = cache
            .blocking_lock()
            .iter()
            .map(|w| w.text.capacity() + w.ahead.iter().map(|p| p.len()).sum::<usize>())
            .sum();
        let jumps = time(&[450, 90, 380, 210])?;
        eprintln!("100 MiB {input}, {pages} pages: cold {cold:?}, warm {warm:?}, full {:?}, jumps {jumps:?}, retained {retained} bytes", cold + sequential);
        for query in [
            "SELECT body FROM items WHERE session='s' AND ord=0",
            "SELECT octet_length(body) FROM items WHERE session='s' AND ord=0",
            "SELECT substr(CAST(body AS BLOB),?1,1048576) FROM items WHERE session='s' AND ord=0",
        ] {
            let start = Instant::now();
            for number in [450, 90, 380, 210] {
                let mut stmt = db.prepare(query)?;
                let offset = (stmt.parameter_count() == 1).then_some((number * PAGE + 1) as i64);
                let mut rows = stmt.query(rusqlite::params_from_iter(offset))?;
                std::hint::black_box(rows.next()?.unwrap().get_ref(0)?);
            }
            eprintln!("{query}: {:?}", start.elapsed());
        }
    }
    Ok(())
}

#[test]
fn distant_misses_share_offsets_and_decode_only_overlapping_blocks() -> Result<()> {
    let line = "🧵\n\0\\\"尾";
    let count = 31 * PAGE / line.len() + 1;
    let source = line.repeat(count);
    let body = format!(
        r#"{{"kind":"thought","done":true,"text":"{}"}}"#,
        r#"\uD83E\uDDF5\n\u0000\\\"尾"#.repeat(count)
    );
    let db = database(&body)?;
    let (sender, receiver) = tokio::sync::oneshot::channel();
    let request = Read(sender.into());
    let cache = Mutex::default();
    let read = |n| read_page(&db, &cache, version(), n, &request);
    let pages = source.len().div_ceil(PAGE);
    read(pages - 1)?;
    let index = cache.blocking_lock()[0].index.clone();
    assert!(index.offsets.len() <= body.len().div_ceil(PAGE) + 2);
    assert!(read(pages).is_err());
    assert!(read(u32::MAX as usize).is_err());

    db.execute_batch("UPDATE item_outline SET octets=NULL")?;
    for n in [0, 16, 8, 24].into_iter().chain(0..pages) {
        let Reply::TextPage { text, pages: total } = read(n)? else {
            panic!()
        };
        assert_eq!(total as usize, pages);
        let start = source.floor_char_boundary(n * PAGE);
        let end = source.floor_char_boundary(((n + 1) * PAGE).min(source.len()));
        assert!(text == source[start..end]);
        let windows = cache.blocking_lock();
        assert!(windows.len() <= WINDOWS);
        for window in windows.iter() {
            assert!(Arc::ptr_eq(&index, &window.index));
            let blocks = index.blocks(window.first);
            let span = blocks.last().unwrap().decoded - blocks[0].decoded;
            assert!(span <= (WINDOW + 2) * PAGE);
        }
    }
    drop(receiver);
    assert!(read(pages - 1).is_err());
    assert!(Window::seek(index, 0, body.as_bytes(), &request).is_err());
    Ok(())
}

#[test]
fn sequential_miss_packs_a_bounded_range_and_hits_skip_the_payload() -> Result<()> {
    let source = noisy(INLINE);
    let db = database(&format!(
        r#"{{"kind":"agent","text":"{source}","done":true}}"#
    ))?;
    let (sender, _receiver) = tokio::sync::oneshot::channel();
    let request = Read(sender.into());
    let cache = Mutex::default();
    let read = |n| read_page(&db, &cache, version(), n, &request);
    read(0)?;
    assert!(cache.blocking_lock()[0].ahead.is_empty());
    read(WINDOW)?;
    let (first, end) = {
        let windows = cache.blocking_lock();
        let w = windows.back().unwrap();
        let bytes: usize = w.ahead.iter().map(|p| p.len()).sum();
        assert!(bytes <= PACKED);
        assert!(!w.ahead.is_empty() && w.ahead.len() <= AHEAD);
        assert!(w.end() < w.index.pages);
        (w.first + WINDOW, w.end())
    };
    db.execute_batch(
        "UPDATE item_outline SET octets=NULL;
         CREATE TEMP VIEW items AS
         SELECT session,id,ord,seq,abs(-9223372036854775808) AS body FROM main.items",
    )?;
    for n in (first..end).rev() {
        let Reply::TextPage { text, .. } = read(n)? else {
            panic!()
        };
        assert!(text == source[n * PAGE..(n + 1) * PAGE]);
    }
    assert!(read(end).is_err());
    Ok(())
}

#[test]
fn same_length_rewrites_and_late_wal_readers_cannot_reuse_stale_pages() -> Result<()> {
    let dir = tempfile::tempdir_in(".")?;
    let path = dir.path().join("versions.db");
    let body = |c: &str| serde_json::to_string(&agent(c.repeat(INLINE)));
    let db = populate(weft_common::open_database(&path)?, &body("a")?)?;
    // Simulate a row that predates installation of the triggers.
    db.execute_batch("DELETE FROM text_revisions")?;
    let old = Connection::open(&path)?;
    old.execute_batch("BEGIN")?;
    let (sender, _receiver) = tokio::sync::oneshot::channel();
    let request = Read(sender.into());
    let cache = Mutex::default();
    let check = |conn: &Connection, n, byte| -> Result<()> {
        let Reply::TextPage { text, .. } = read_page(conn, &cache, version(), n, &request)? else {
            panic!()
        };
        assert_eq!(text.len(), PAGE);
        assert!(text.bytes().all(|b| b == byte));
        Ok(())
    };
    check(&old, 0, b'a')?;
    let writer = Connection::open(&path)?;
    writer.execute("UPDATE items SET body=?1", [body("b")?])?;
    check(&db, 0, b'b')?;
    // A reader of the first snapshot finishes a forward miss late.
    check(&old, WINDOW, b'a')?;
    check(&old, 40, b'a')?;
    check(&db, 40, b'b')?;
    writer.execute_batch("DELETE FROM items; DELETE FROM item_outline")?;
    assert!(read_page(&db, &cache, version(), 40, &request).is_err());
    let restored = body("c")?;
    writer.execute("INSERT INTO items VALUES('s','m',0,7,?1)", [&restored])?;
    writer.execute(
        "INSERT INTO item_outline VALUES('s','m',0,7,?1)",
        [restored.len() as i64],
    )?;
    check(&db, 40, b'c')?;
    check(&old, 40, b'a')?;
    check(&db, 40, b'c')?;
    Ok(())
}

#[test]
fn warm_pages_recheck_identity_version_and_pending_history() -> Result<()> {
    let mut db = database(&serde_json::to_string(&agent("x".repeat(INLINE)))?)?;
    let (sender, _receiver) = tokio::sync::oneshot::channel();
    let request = Read(sender.into());
    let cache = Arc::new(Mutex::default());
    // Interrupt any SQLite operation that would block another cache reader.
    let other = cache.clone();
    db.progress_handler(1, Some(move || other.try_lock().is_err()))?;
    for i in 0..=WINDOWS {
        read_page(&db, &cache, version(), i * (WINDOW + 1), &request)?;
    }
    assert_eq!(cache.blocking_lock().len(), WINDOWS);
    read_page(&db, &cache, version(), 0, &request)?;
    // Returning to both ends should leave the cached windows unchanged.
    let starts = |cache: &VecDeque<Window>| cache.iter().map(|w| w.first).collect::<Vec<_>>();
    let before = starts(&cache.blocking_lock());
    read_page(&db, &cache, version(), 1, &request)?;
    read_page(&db, &cache, version(), WINDOWS * (WINDOW + 1), &request)?;
    assert_eq!(starts(&cache.blocking_lock()), before);

    let read = |v, n| read_page(&db, &cache, v, n, &request);
    db.execute_batch("UPDATE item_outline SET octets=octets+1")?;
    assert!(read(version(), 0).is_err());
    db.execute_batch("UPDATE item_outline SET octets=octets-1")?;
    for other in [
        Version {
            id: "wrong".into(),
            ..version()
        },
        Version {
            session: "other".into(),
            ..version()
        },
        Version {
            ord: 1,
            ..version()
        },
        Version {
            seq: 8,
            ..version()
        },
    ] {
        assert!(read(other, 0).is_err());
    }
    db.execute_batch("INSERT INTO pending_history VALUES('s')")?;
    assert!(read(version(), 0).is_err());
    db.execute_batch(
        "DELETE FROM pending_history; UPDATE item_outline SET seq=8; UPDATE items SET seq=8",
    )?;
    assert!(read(version(), 0).is_err());
    read(
        Version {
            seq: 8,
            ..version()
        },
        0,
    )?;
    db.execute_batch("DELETE FROM item_outline; DELETE FROM items")?;
    assert!(read(
        Version {
            seq: 8,
            ..version()
        },
        0
    )
    .is_err());
    Ok(())
}

#[test]
fn only_prose_with_required_metadata_can_be_paged() {
    let (sender, _receiver) = tokio::sync::oneshot::channel();
    let request = Read(sender.into());
    for body in [
        r#"{"kind":"user","text":"x"}"#,
        r#"{"kind":"agent","text":"x"}"#,
        r#"{"kind":"notice","text":"x"}"#,
        r#"{"kind":"thought","done":true,"text":42}"#,
    ] {
        assert!(Window::read(version(), 0, body, &request).is_err());
    }
}

#[test]
fn a_stream_switches_at_the_same_encoded_boundary_as_history() {
    let mut streams = Streams::default();
    let mut message = item(ItemBody::Agent {
        text: String::new(),
        done: false,
    });
    let overhead = crate::session::json_bytes(&message.body);
    let chunk = "z".repeat(INLINE - overhead - 6);
    assert!(message.body.append(&chunk));
    assert!(!streams.defer(&message, &chunk));
    assert!(message.body.append("\0"));
    assert!(!streams.defer(&message, "\0"));
    assert!(long_excerpt(&message).is_none());
    assert!(message.body.append("é"));
    assert!(streams.defer(&message, "é"));
    assert_eq!(
        long_excerpt(&message).unwrap().source_bytes,
        Some(INLINE as u32 + 2)
    );
    assert_eq!(streams.deferred().collect::<Vec<_>>(), [0]);
    streams.replace(0);
    assert!(streams.deferred().next().is_none());
    message.body = agent("renamed".into());
    assert!(!streams.defer(&message, "d"));
}

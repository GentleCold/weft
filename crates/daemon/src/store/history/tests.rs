use super::*;
use crate::store::head;
use crate::uploads::Uploads;
use HistoryCursor::{Around, Before, From};

fn message(ord: u64, seq: u64) -> Item {
    Item {
        source_bytes: None,
        id: format!("m{ord}"),
        ord,
        seq,
        at: ord,
        parent: None,
        body: head("agent"),
    }
}

async fn fixture(items: Vec<Item>) -> (tempfile::TempDir, Store) {
    let dir = tempfile::tempdir_in(".").unwrap();
    let uploads = Uploads::new(dir.path().join("uploads"));
    let store = Store::open(&dir.path().join("history.db"), uploads, "test").unwrap();
    store.save("s", items, None).await.unwrap();
    (dir, store)
}

async fn recent(store: &Store, after: u64, first: u64, len: u64) -> (HistoryWindow, Vec<Item>) {
    let reader = store.history("s", after).await.unwrap().unwrap();
    reader.recent(first, len).await.unwrap()
}

#[tokio::test]
async fn scrollback_clamps_edges_and_reports_the_whole_snapshot() {
    let rows = vec![message(0, 1), message(1, 8), message(2, 3)];
    let (_dir, store) = fixture(rows.clone()).await;
    store
        .save("other", vec![message(0, 99)], None)
        .await
        .unwrap();
    for (cursor, expected) in [
        (Before(0), 0..0),
        (Before(2), 0..2),
        (Before(u64::MAX), 0..3),
        (From(2), 2..3),
        (From(u64::MAX), 3..3),
        (Around("m1".into()), 0..2),
        (Around("missing".into()), 0..0),
    ] {
        let reply = store.scrollback("s".into(), cursor.clone()).await.unwrap();
        let Reply::History {
            items,
            len,
            through,
        } = reply
        else {
            panic!("{cursor:?}")
        };
        assert_eq!((len, through), (3, 8));
        assert_eq!(items, rows[expected], "{cursor:?}");
    }
    assert!(store
        .scrollback("s".into(), Around("x".repeat(1025)))
        .await
        .is_err());
}

#[tokio::test]
async fn around_uses_the_latest_ordinal_for_duplicate_ids() {
    let mut rows: Vec<_> = (0..800).map(|n| message(n, n + 1)).collect();
    rows[5].seq = 1000;
    rows[700].id = rows[5].id.clone();
    let (_dir, store) = fixture(rows.clone()).await;
    let Reply::History { items, through, .. } = store
        .scrollback("s".into(), Around(rows[5].id.clone()))
        .await
        .unwrap()
    else {
        panic!("expected history");
    };
    assert_eq!(items.last(), Some(&rows[700]));
    assert_eq!(through, 1000);
}

#[tokio::test]
async fn published_appends_are_covered_before_a_page_or_later_commit() {
    use crate::agent::AgentEvent;
    use crate::session::Cmd;
    use tokio::sync::oneshot;
    use weft_proto::DaemonToClient;

    let (dir, store) = fixture((0..800).map(|i| message(i, i + 1)).collect()).await;
    let (task, _hub) = crate::store::test_session(&store, &dir);
    let send = |event| {
        task.commands
            .send((1, Cmd::TestEvent(Box::new(event))))
            .unwrap()
    };
    let append = |text: &str| {
        send(AgentEvent::Append {
            id: "m0".into(),
            text: text.into(),
        })
    };
    let page = async || {
        let Reply::History { items, through, .. } =
            store.scrollback("s".into(), Before(1)).await.unwrap()
        else {
            panic!("expected history");
        };
        let ItemBody::Agent { text, .. } = &items[0].body else {
            panic!("expected agent");
        };
        (text.clone(), items[0].seq, through)
    };
    send(AgentEvent::Upsert {
        id: "m0".into(),
        body: ItemBody::Agent {
            text: "a".into(),
            done: false,
        },
    });
    let (reply, opened) = oneshot::channel();
    task.commands
        .send((1, Cmd::Open { after: 800, reply }))
        .unwrap();
    let opened = opened.await.unwrap().unwrap();
    let mut live = opened.live;
    let frozen = opened.history.unwrap();
    assert!(task.flush_history(0).is_none());

    append("b");
    assert!(matches!(
        &*live.recv().await.unwrap(),
        DaemonToClient::Append { seq: 802, .. }
    ));
    // A request issued before an archive and restore cannot force a write.
    let stale = task.flush_history(0).expect("published text");
    assert!(!stale.await.unwrap());
    let barrier = task.flush_history(1).expect("published text");
    assert!(barrier.await.unwrap());
    assert_eq!(page().await, ("ab".into(), 802, 802));
    assert!(task.flush_history(0).is_none());

    // The later upsert must never become visible with the old m0.
    append("c");
    send(AgentEvent::Upsert {
        id: "m799".into(),
        body: ItemBody::Agent {
            text: "later".into(),
            done: false,
        },
    });
    assert!(matches!(
        &*live.recv().await.unwrap(),
        DaemonToClient::Append { seq: 803, .. }
    ));
    assert!(
        matches!(&*live.recv().await.unwrap(), DaemonToClient::Upsert { items, .. } if items[0].seq == 804)
    );
    assert_eq!(page().await, ("abc".into(), 803, 804));
    assert!(task.flush_history(0).is_none());

    // A different stream that has exceeded the inline limit has no
    // published append. Reading m0 must not force its giant body to disk.
    send(AgentEvent::Append {
        id: "m799".into(),
        text: "x".repeat(crate::store::text::INLINE),
    });
    append("d");
    assert!(matches!(
        &*live.recv().await.unwrap(),
        DaemonToClient::Append { seq: 805, .. }
    ));
    assert!(task.flush_history(1).unwrap().await.unwrap());
    assert_eq!(page().await, ("abcd".into(), 805, 805));
    assert!(task.flush_history(1).is_none());

    // The next full flush still owns that body and must publish it once.
    let (reply, opened) = oneshot::channel();
    task.commands
        .send((1, Cmd::Open { after: 805, reply }))
        .unwrap();
    let opened = opened.await.unwrap().unwrap();
    let (window, delta) = opened.history.unwrap().recent(0, 800).await.unwrap();
    assert_eq!((window.through, delta.len(), delta[0].ord), (806, 1, 799));
    assert!(delta[0].source_bytes.is_some());

    // Holding or reading the old WAL snapshot cannot block those commits.
    let (window, items) = frozen.recent(0, 800).await.unwrap();
    assert_eq!(window.through, 801);
    assert!(matches!(&items[0].body, ItemBody::Agent { text, .. } if text == "a"));
}

#[tokio::test]
async fn recent_keeps_a_snapshot_and_advances_past_off_window_edits() {
    let rows = vec![message(0, 9), message(1, 8), message(2, 3), message(3, 7)];
    let (_dir, store) = fixture(rows.clone()).await;
    let frozen = store.history("s", 0).await.unwrap().unwrap();
    store.save("s", vec![message(0, 10)], None).await.unwrap();
    let (window, items) = frozen.recent(0, 4).await.unwrap();
    assert_eq!((window.start, window.through), (0, 9));
    assert_eq!(window.unchanged, 0);
    assert_eq!(items, rows);

    let (window, delta) = recent(&store, 3, 1, 4).await;
    assert_eq!((window.start, window.through), (1, 10));
    assert_eq!(window.unchanged, 0);
    assert_eq!(delta, [message(3, 7), message(1, 8)]);
    let (window, delta) = recent(&store, 9, 1, 4).await;
    assert_eq!((window.start, window.through), (1, 10));
    assert!(delta.is_empty());
    assert_eq!(window.unchanged, 0);
    assert!(store.history("s", window.through).await.unwrap().is_none());
}

#[tokio::test]
async fn large_delta_replaces_the_suffix_at_a_top_level_turn() {
    let mut rows: Vec<_> = (0..5).map(|i| message(i, i + 1)).collect();
    rows[0].body = ItemBody::Agent {
        text: "x".repeat(RECENT),
        done: true,
    };
    rows[0].seq = 6;
    rows[1].body = head("user");
    rows[1].parent = Some("m0".into());
    rows[3].body = head("user");
    let (_dir, store) = fixture(rows.clone()).await;
    for after in [0, 1] {
        let (window, items) = recent(&store, after, 0, 5).await;
        assert_eq!((window.start, window.through), (3, 6));
        assert_eq!(items, rows[3..]);
    }
}

#[tokio::test]
async fn range_caps_rows_and_preserves_absolute_positions_in_both_directions() {
    let len = ROWS as u64 + 1;
    let rows: Vec<_> = (0..len).map(|i| message(i, i + 1)).collect();
    let (_dir, store) = fixture(rows.clone()).await;
    for (cursor, expected) in [(From(0), &rows[..ROWS]), (Before(len), &rows[1..])] {
        let Reply::History { items, .. } = store.scrollback("s".into(), cursor).await.unwrap()
        else {
            panic!()
        };
        assert_eq!(items, expected);
    }
}

#[tokio::test]
async fn oversized_message_makes_progress_without_truncation() {
    let mut large = message(1, 2);
    large.body = ItemBody::Agent {
        text: "x".repeat(SCROLLBACK.max(RECENT)),
        done: true,
    };
    let (_dir, store) = fixture(vec![message(0, 1), large.clone()]).await;
    let (window, items) = recent(&store, 0, 0, 2).await;
    assert_eq!((window.start, window.through), (1, 2));
    assert_eq!(items, std::slice::from_ref(&large));
    for (cursor, expected) in [
        (From(0), message(0, 1)),
        (From(1), large.clone()),
        (Before(2), large),
    ] {
        let Reply::History { items, .. } = store.scrollback("s".into(), cursor).await.unwrap()
        else {
            panic!()
        };
        assert_eq!(items, [expected]);
    }
}

#[tokio::test]
async fn legacy_tools_count_raw_bytes_but_return_only_versioned_patch_sources() {
    let mut tool = message(1, 4);
    tool.body = head("tool");
    let ItemBody::Tool { diffs, .. } = &mut tool.body else {
        unreachable!()
    };
    diffs.push(weft_proto::FileDiff {
        path: "example.rs".into(),
        patch: "-old\n+new\n".into(),
        source: None,
    });
    let (_dir, store) = fixture(vec![message(0, 1), tool, message(2, 3)]).await;
    let db = Connection::open(&*store.path).unwrap();
    let legacy = "UPDATE items SET body=json_set(body,'$.detail',?1) WHERE ord=1";
    db.execute(legacy, ["x".repeat(RECENT)]).unwrap();

    let (window, items) = recent(&store, 0, 0, 3).await;
    assert_eq!((window.start, window.through), (0, 4));
    assert_eq!(items.len(), 3);
    let ItemBody::Tool { diffs, .. } = &items[1].body else {
        panic!()
    };
    assert!(diffs[0].patch.is_empty());
    let source = diffs[0].source.as_ref().unwrap();
    assert_eq!(
        (source.id.as_str(), source.ord, source.seq, source.index),
        ("m1", 1, 4, 0)
    );
    assert_eq!((source.added, source.removed), (1, 1));
    let (_, delta) = recent(&store, 3, 1, 3).await;
    assert_eq!(delta, items[1..2]);

    // A single raw tool can exhaust the read budget even when its summary is tiny.
    db.execute(legacy, ["x".repeat(READ_BYTES)]).unwrap();
    let Reply::History { items, .. } = store.scrollback("s".into(), From(1)).await.unwrap() else {
        panic!()
    };
    assert_eq!(items, delta);
}

#[tokio::test]
async fn lookahead_never_fetches_an_unaffordable_body() {
    let first = message(0, 1);
    let size = serde_json::to_vec(&first.body).unwrap().len() + 128;
    let (_dir, store) = fixture(vec![first.clone(), message(1, 2)]).await;
    store
        .read_with_cancel(move |db, request| {
            // Even evaluating the next length would overflow on an exact fit.
            // With room left, a lookup of the second payload would overflow.
            db.execute_batch(
                "CREATE TEMP VIEW items AS
                 SELECT session,ord,seq,id,at,parent,
                    CASE WHEN ord=1 THEN abs(-9223372036854775808) ELSE body END AS body
                 FROM main.items",
            )?;
            let mut stmt = db.prepare(
                "SELECT 0,?1 UNION ALL
                 SELECT 1,CASE WHEN ?2 THEN abs(-9223372036854775808) ELSE ?3 END",
            )?;
            for budget in [size, usize::MAX] {
                let rows = stmt.query(((size - 128) as i64, budget == size, READ_BYTES as i64))?;
                let mut page = PageReader::new(&db, "s", request);
                let items = page.read(rows, budget, None)?;
                assert_eq!(items, std::slice::from_ref(&first));
            }
            Ok(())
        })
        .await
        .unwrap();
}

#[tokio::test]
async fn giant_deltas_use_only_indexed_excerpts_before_replacing_the_suffix() {
    let (_dir, store) = fixture((0..32).map(|ord| message(ord, ord + 2)).collect()).await;
    let db = Connection::open(&*store.path).unwrap();
    db.execute_batch(
        r#"UPDATE item_outline SET octets=100<<20, preview='{"kind":"agent","text":"short…","done":true}'
           WHERE ord<31;"#,
    )
    .unwrap();
    store
        .read_with_cancel(|db, request| {
            // Every original except the last is a trap. The fast path can
            // still deliver all 31 indexed excerpts in one delta.
            db.execute_batch(
                "CREATE TEMP VIEW items AS
                 SELECT session,ord,seq,id,at,parent,
                    CASE WHEN ord<31 THEN abs(-9223372036854775808) ELSE body END AS body
                 FROM main.items",
            )?;
            let mut stmt = db.prepare("SELECT ord,octets FROM item_outline ORDER BY ord")?;
            let mut page = PageReader::new(&db, "s", request);
            let rows = page.read(
                stmt.query([])?,
                RECENT,
                Some(Delta {
                    latest: 31,
                    count: 32,
                }),
            )?;
            assert_eq!(rows.len(), 32);
            assert!(rows[..31]
                .iter()
                .all(|row| row.source_bytes == Some(100 << 20)));
            assert_eq!(page.raw, crate::session::json_bytes(&rows[31].body));
            // Legacy outlines must not probe the giant body for its length.
            let mut unknown = db.prepare("SELECT 0,NULL UNION ALL SELECT 31,100")?;
            let delta = Delta {
                latest: 31,
                count: 2,
            };
            assert!(page
                .read(unknown.query([])?, RECENT, Some(delta))?
                .is_empty());
            Ok(())
        })
        .await
        .unwrap();

    // A thought or nested reply without a preview cannot share that
    // allowance. Any attempted JSON projection of its body would fail.
    db.execute_batch(
        "UPDATE items SET body='invalid' WHERE ord<31;
         UPDATE item_outline SET octets=100<<20,kind='thought',preview=NULL WHERE ord<31;
         UPDATE item_outline SET kind='agent',parent='m0' WHERE ord=30;",
    )
    .unwrap();
    for after in [1, 31] {
        let (window, rows) = recent(&store, after, 0, 32).await;
        assert_eq!((window.start, window.through), (31, 33));
        assert_eq!(rows, [message(31, 33)]);
    }
}

#[tokio::test]
async fn unindexed_giant_reads_charge_one_original_and_keep_escaped_text() {
    let mut rows = vec![message(0, 1), message(1, 2)];
    let original = "🧵\0\n".repeat(text::INLINE / 12 + 1);
    rows[0].body = ItemBody::Thought {
        text: original.clone(),
        done: false,
    };
    rows[1].parent = Some("m0".into());
    rows[1].body = ItemBody::Agent {
        text: original,
        done: true,
    };
    let expected: Vec<_> = rows
        .iter()
        .map(|it| text::long_excerpt(it).unwrap())
        .collect();
    let (_dir, store) = fixture(rows).await;
    Connection::open(&*store.path)
        .unwrap()
        .execute_batch("UPDATE item_outline SET octets=NULL WHERE ord=1")
        .unwrap();
    store
        .read_with_cancel(move |db, request| {
            for short in expected {
                let mut page = PageReader::new(&db, "s", request);
                let items = page.range(short.ord, false, SCROLLBACK)?;
                assert_eq!(page.raw, short.source_bytes.unwrap() as usize);
                assert_eq!(items, [short]);
            }
            Ok(())
        })
        .await
        .unwrap();
}

#[tokio::test]
async fn off_window_versions_only_invalidate_the_earlier_pages() {
    let (_dir, store) = fixture(vec![message(0, 9), message(1, 8), message(2, 3)]).await;
    let db = Connection::open(&*store.path).unwrap();
    // Any attempt to deserialize the off-window edit would fail.
    db.execute("UPDATE items SET body='invalid' WHERE ord=0", [])
        .unwrap();
    let (window, items) = recent(&store, 4, 1, 3).await;
    assert_eq!((window.start, window.through, window.unchanged), (1, 9, 0));
    assert_eq!(items, [message(1, 8)]);
}

#[tokio::test]
async fn oversized_latest_tool_cannot_bypass_the_raw_budget() {
    let mut tool = message(2, 4);
    tool.body = head("tool");
    let (_dir, store) = fixture(vec![message(0, 1), message(1, 5), tool.clone()]).await;
    let db = Connection::open(&*store.path).unwrap();
    db.execute(
        "UPDATE items SET body=json_set(body,'$.detail',?1) WHERE ord=2",
        ["x".repeat(READ_BYTES)],
    )
    .unwrap();
    let (window, items) = recent(&store, 2, 1, 3).await;
    assert_eq!((window.start, window.through, window.unchanged), (2, 5, 1));
    assert_eq!(items, std::slice::from_ref(&tool));
}

#[tokio::test]
async fn replacement_suffix_shares_the_failed_delta_read_budget() {
    let mut rows = vec![message(0, 4), message(1, 5), message(2, 3)];
    rows[0].body = head("tool");
    rows[1].body = head("tool");
    let (_dir, store) = fixture(rows).await;
    let db = Connection::open(&*store.path).unwrap();
    db.execute(
        "UPDATE items SET body=json_set(body,'$.detail',?1) WHERE ord<2",
        ["x".repeat(READ_BYTES / 2)],
    )
    .unwrap();
    // The delta reads tool 0. Tool 1 still cannot fit after switching
    // directions to read the suffix, but the latest message must survive.
    let (window, items) = recent(&store, 3, 0, 3).await;
    assert_eq!((window.start, window.through, window.unchanged), (2, 5, 0));
    assert_eq!(items, [message(2, 3)]);
}

#[tokio::test]
async fn oversized_live_reply_keeps_the_prompt_revision_in_the_same_delta() {
    let mut rows = vec![message(0, 1), message(1, 5), message(2, 3), message(3, 4)];
    rows[1].body = head("user");
    rows[3].body = ItemBody::Agent {
        text: "x".repeat(READ_BYTES + 1),
        done: true,
    };
    let (_dir, store) = fixture(rows.clone()).await;
    let (window, items) = recent(&store, 2, 1, 4).await;
    assert_eq!((window.start, window.through, window.unchanged), (1, 5, 1));
    assert_eq!(items, [rows[2].clone(), rows[3].clone(), rows[1].clone()]);
}

#[tokio::test]
async fn off_window_edits_affect_the_prefix_but_do_not_use_delta_slots() {
    let first = 4;
    let len = first + ROWS as u64 + 1;
    let mut rows: Vec<_> = (0..len).map(|i| message(i, i + 1)).collect();
    rows[1].seq = len + 1;
    let (_dir, store) = fixture(rows.clone()).await;

    let (window, items) = recent(&store, len, first, len).await;
    assert_eq!(
        (window.start, window.through, window.unchanged),
        (first, len + 1, 1)
    );
    assert!(items.is_empty());

    let (window, delta) = recent(&store, first + 1, first, len).await;
    assert_eq!((window.start, window.unchanged), (first, 1));
    assert_eq!(delta, rows[first as usize + 1..]);

    let (window, suffix) = recent(&store, first, first, len).await;
    assert_eq!((window.start, window.unchanged), (first + 1, 1));
    assert_eq!(suffix, delta);
}

#[tokio::test]
async fn off_window_flood_bounds_the_probe_and_replaces_the_uncertain_suffix() {
    let len = 8 * PROBE_ROWS as u64;
    let rows = (0..len).map(|i| message(i, i + 1)).collect();
    let (_dir, store) = fixture(rows).await;
    let mut reader = store.history("s", 1).await.unwrap().unwrap();
    // A full scan of the off-window changes would exhaust this VM budget
    // before reaching the single retained edit.
    reader.conn.progress_handler(32_000, Some(|| true)).unwrap();
    assert_eq!(reader.probe(len - 1, len).unwrap(), None);
    let (window, items) = reader.recent(len - 1, len).await.unwrap();
    assert_eq!(window.unchanged, 0);
    assert_eq!(window.through, len);
    assert_eq!(window.start, len - ROWS as u64);
    assert_eq!(items.last(), Some(&message(len - 1, len)));
}

#[tokio::test]
async fn gap_certifies_the_untouched_prefix_even_when_new_rows_do_not_fit() {
    let rows = (0..700).map(|i| message(i, i + 1)).collect();
    let (_dir, store) = fixture(rows).await;
    let (window, _) = recent(&store, 10, 5, 700).await;
    assert!(window.start > 10);
    assert_eq!(window.unchanged, 10);
    store.save("s", vec![message(3, 701)], None).await.unwrap();
    let (window, _) = recent(&store, 10, 5, 700).await;
    assert_eq!(window.unchanged, 3);
}

#[tokio::test]
async fn around_seeks_with_less_context_and_keeps_the_whole_target() {
    let mut rows = vec![message(0, 1), message(1, 3), message(2, 2)];
    rows[1].body = ItemBody::Agent {
        text: "x".repeat(SEEK),
        done: true,
    };
    let (_dir, store) = fixture(rows.clone()).await;
    for (cursor, expected) in [
        (Around("m1".into()), 1..2),
        (Around("m2".into()), 2..3),
        (Before(3), 0..3),
    ] {
        let Reply::History {
            items,
            len,
            through,
        } = store.scrollback("s".into(), cursor).await.unwrap()
        else {
            panic!()
        };
        assert_eq!((len, through), (3, 3));
        assert_eq!(items, rows[expected]);
    }
}

#[tokio::test]
async fn exact_fit_delta_keeps_the_retained_start() {
    let mut edit = message(0, 9);
    let overhead = serde_json::to_vec(&edit.body).unwrap().len() + 128;
    edit.body = ItemBody::Agent {
        text: "x".repeat(RECENT - overhead),
        done: true,
    };
    let (_dir, store) = fixture(vec![edit, message(1, 2), message(2, 3)]).await;
    let (window, items) = recent(&store, 3, 1, 3).await;
    assert_eq!((window.start, window.through), (1, 9));
    assert!(items.is_empty());
}

#[tokio::test]
async fn many_previews_share_the_initial_window_without_splitting_unicode_or_prompts() {
    let (_dir, store) = fixture(Vec::new()).await;
    let mut ids = Vec::new();
    for n in 0..64 {
        let id = format!("s{n}");
        let mut item = message(0, 1);
        let unit = ["纬", "\n", "🧶", "\0", "line of text "][n % 5];
        item.body = ItemBody::Agent {
            text: unit.repeat(2000),
            done: true,
        };
        store.save(&id, vec![item], None).await.unwrap();
        ids.push(id);
    }
    let previews = store.previews(ids.clone()).await.unwrap();
    assert_eq!(previews.len(), ids.len());
    let mut bytes = 0;
    for id in &ids {
        let items = &previews[id];
        bytes += crate::session::json_bytes(items);
        let ItemBody::Agent { text, .. } = &items[0].body else {
            panic!()
        };
        assert!(text.len() > 32 && text.ends_with('…'));
    }
    assert!(bytes <= 32 << 10);
    let mut prompt = message(1, 2);
    prompt.body = head("user");
    if let ItemBody::User { text, .. } = &mut prompt.body {
        *text = "x".repeat(1024);
    }
    store.save("s0", vec![prompt.clone()], None).await.unwrap();
    assert_eq!(store.previews(ids).await.unwrap()["s0"], [prompt]);
}

#[tokio::test]
async fn preview_and_skip_keep_the_same_snapshot_for_the_retained_delta() {
    let rows = vec![message(0, 1), message(1, 2)];
    let (_dir, store) = fixture(rows.clone()).await;
    let reader = store.history("s", 0).await.unwrap().unwrap();
    let (reader, preview) = reader.preview(2, 1).await.unwrap();
    assert_eq!(preview, rows);
    store.save("s", vec![message(1, 3)], None).await.unwrap();
    let (window, items) = reader.skip_to(1).unwrap().recent(0, 2).await.unwrap();
    assert_eq!((window.start, window.through, window.unchanged), (0, 2, 1));
    assert_eq!(items, rows[1..]);
}

#[tokio::test]
async fn cancelled_subscription_stops_row_work_and_interrupts_sql() {
    use tokio::sync::oneshot;
    let (_dir, store) = fixture(vec![message(0, 1)]).await;
    let reader = store.history("s", 0).await.unwrap().unwrap();
    let (started, ready) = oneshot::channel();
    let (resume, wait) = oneshot::channel();
    let (finished, result) = oneshot::channel();
    let task =
        tokio::spawn(reader.read(move |reader, request| {
            started.send(()).unwrap();
            wait.blocking_recv()?;
            assert!(request.check().is_err());
            let error = reader.conn.query_row(
            "WITH RECURSIVE seq(n) AS (VALUES(0) UNION ALL SELECT n+1 FROM seq WHERE n<10000)
             SELECT sum(n) FROM seq",
            [],
            |r| r.get::<_, i64>(0),
        ).unwrap_err();
            finished.send(error.sqlite_error_code()).unwrap();
            Ok(())
        }));
    ready.await.unwrap();
    task.abort();
    assert!(task.await.unwrap_err().is_cancelled());
    resume.send(()).unwrap();
    assert_eq!(
        result.await.unwrap(),
        Some(rusqlite::ErrorCode::OperationInterrupted)
    );
}

#[tokio::test]
async fn escaped_giant_reply_has_a_versioned_source_and_a_bounded_tail() {
    let mut reply = message(1, 2);
    let original = "\u{1f}".repeat(super::super::text::INLINE / 6 + 1);
    reply.body = ItemBody::Agent {
        done: true,
        text: original.clone(),
    };
    let (_dir, db) = fixture(vec![message(0, 1), reply.clone()]).await;
    let (_, rows) = recent(&db, 0, 0, 2).await;
    let short = rows.last().unwrap();
    assert!(short.source_bytes.is_some());
    assert!(crate::session::json_bytes(short) < 10000);
    assert_eq!(*short, crate::session::summary(&reply, false).unwrap());
    let part = |seq, page| db.text_page("s".into(), "m1".into(), 1, seq, page);
    let Reply::TextPage { text, pages } = part(2, 0).await.unwrap() else {
        panic!()
    };
    assert!(original.starts_with(&text) && pages > 1);
    assert!(part(3, 0).await.is_err());
    db.save("s", vec![message(1, 3)], None).await.unwrap();
    assert!(part(2, 0).await.is_err());
}

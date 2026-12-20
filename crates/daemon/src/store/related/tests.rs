use super::*;
use crate::store::outline::CATEGORY;
use serde_json::{json, Value};
use HistorySection::*;

// Exercise the real mask and indexed seeks without starting a Store.
fn fixture() -> Connection {
    let db = Connection::open_in_memory().unwrap();
    db.execute_batch(
        &format!("CREATE TABLE pending_history(target TEXT PRIMARY KEY, token TEXT NOT NULL);
         CREATE TABLE items(session, ord, id, seq, at, parent, body TEXT, PRIMARY KEY(session,ord));
         CREATE TABLE item_outline(session, ord, id, seq, at, parent, parts, octets, preview TEXT, kind, activity, PRIMARY KEY(session,ord));
         CREATE INDEX turn_starts ON item_outline(session,ord) WHERE {};
         CREATE INDEX message_position ON item_outline(session,id);
         CREATE INDEX prompt_items ON item_outline(session,ord) WHERE parts & 8 != 0;
         CREATE INDEX related_items ON item_outline(session,ord,parts) WHERE parts & 7 != 0;", crate::store::outline::TURN),
    ).unwrap();
    db
}

fn insert(db: &Connection, ord: i64, parent: Option<&str>, body: Value) {
    db.execute(
        "INSERT INTO items VALUES('s',?1,'m'||?1,?1+10,42,?2,?3)",
        (ord, parent, body.to_string()),
    )
    .unwrap();
    db.execute(
        &format!(
            "INSERT INTO item_outline(session,ord,id,seq,at,parent,parts,octets) SELECT session,ord,id,seq,at,parent,{PARTS},octet_length(body)
                  FROM (SELECT *,{CATEGORY} AS category FROM items WHERE ord=?1)"
        ),
        [ord],
    )
    .unwrap();
}

fn page(db: &Connection, section: HistorySection, before: u64, expected_more: bool) -> Vec<Item> {
    let Reply::Related {
        items,
        more,
        indexing: false,
        ..
    } = read(db, "s", section, before).unwrap()
    else {
        panic!("expected related rows")
    };
    assert_eq!(more, expected_more);
    items
}

fn text(item: &Item) -> &str {
    match &item.body {
        ItemBody::User { text, .. } | ItemBody::Agent { text, .. } => text,
        _ => panic!("expected text"),
    }
}

#[test]
fn navigation_seeks_only_personal_prompts_including_insertions() {
    let db = fixture();
    for (i, route) in [
        Value::Null,
        json!({"mode":"steer"}),
        json!({"mode":"interrupt"}),
        json!({"source":"peer"}),
        json!({"wake_at":42}),
        Value::Null,
    ]
    .into_iter()
    .enumerate()
    {
        insert(
            &db,
            i as i64,
            (i == 5).then_some("child"),
            json!({"kind":"user","text":"text","attachments":[],"route":route}),
        );
    }
    db.execute_batch("DROP TABLE items").unwrap();
    let read = |before| match prompt_positions(&db, "s", before).unwrap() {
        Reply::PromptPositions { positions, more } => (positions, more),
        _ => unreachable!(),
    };
    assert_eq!(read(6), (vec![0, 1, 2], false));
    db.execute_batch(
        "WITH RECURSIVE series(x) AS (
        SELECT 6 UNION ALL SELECT x+1 FROM series WHERE x<4101
    ) INSERT INTO item_outline(session,ord,parts) SELECT 's',x,8 FROM series;",
    )
    .unwrap();
    let (page, more) = read(4102);
    assert!(more);
    assert_eq!(page, (6..4102).collect::<Vec<_>>());
    assert_eq!(read(page[0]), (vec![0, 1, 2], false));
    db.execute_batch("INSERT INTO pending_history VALUES('s','import')")
        .unwrap();
    assert!(prompt_positions(&db, "s", 42).is_err());
}

#[test]
fn a_giant_math_reply_cannot_block_earlier_files() {
    let db = fixture();
    insert(
        &db,
        4,
        None,
        json!({"kind":"agent","done":true,"text":"[prior](prior.pdf)"}),
    );
    insert(
        &db,
        7,
        None,
        json!({"kind":"agent","done":true,"text":"$$\n[x](math)\n$$\n[real](real.pdf)"}),
    );
    // An indexed excerpt must avoid reading the body, even above the wire limit.
    db.execute_batch("UPDATE item_outline SET octets=65<<20, preview='{\"kind\":\"agent\",\"done\":true,\"text\":\"$$…\"}' WHERE ord=7;
        UPDATE items SET body='do not read' WHERE ord=7;").unwrap();
    let recent = page(&db, Files, 8, true);
    assert_eq!(recent.len(), 1);
    assert_eq!(recent[0].source_bytes, Some(65 << 20));
    assert_eq!(text(&recent[0]), "$$…");
    let older = page(&db, Files, recent[0].ord, false);
    assert_eq!(text(&older[0]), "[prior](prior.pdf)");
}

#[test]
fn file_autolinks_survive_compaction_and_can_match_alone() {
    let db = fixture();
    let link = "<file:///project/notes.pdf>";
    for (i, suffix) in ["", "\n\n[web](https://example.invalid)"]
        .iter()
        .enumerate()
    {
        let body = format!("{}\n\n{link}{suffix}", "a".repeat(5000));
        insert(
            &db,
            i as i64,
            None,
            json!({"kind":"agent","done":true,"text":body}),
        );
    }
    let rows = page(&db, Files, 3, false);
    assert_eq!(rows.len(), 2);
    assert!(rows.iter().all(|row| text(row) == link));
}

#[test]
fn files_preserve_upload_order_and_prompt_markers_even_for_guidance() {
    let db = fixture();
    let files = json!([
        {"name":"a","path":"/uploads/first","marker":"【a · 1】","size":5,"mime":"text/plain"},
        {"name":"a","path":"/uploads/second","marker":"【a · 2】","size":7,"mime":"image/png"}
    ]);
    let prompt = format!("【a · 2】{}【a · 1】", "x".repeat(9000));
    insert(
        &db,
        3,
        None,
        json!({"kind":"user","text":prompt,"attachments":files,
        "route":{"mode":"steer"},"references":["ref"],"stats":{"elapsed_ms":8,"usage":null}}),
    );
    insert(
        &db,
        5,
        Some("child"),
        json!({"kind":"agent","done":false,"text":"![plot](/plot.png)"}),
    );
    let rows = page(&db, Files, u64::MAX, false);
    assert_eq!(rows.len(), 2);
    assert_eq!((rows[0].ord, rows[0].seq, text(&rows[0])), (3, 13, ""));
    assert!(matches!(rows[1].body, ItemBody::Agent { done: false, .. }));
    assert_eq!(rows[1].parent.as_deref(), Some("child"));
    let prompts = page(&db, Prompts, 6, false);
    assert_eq!(text(&prompts[0]), prompt);
    for row in [&rows[0], &prompts[0]] {
        let body = json!(row.body);
        assert_eq!(body["attachments"], files);
        assert!(body.get("stats").is_none() && body.get("references").is_none());
    }
}

#[test]
fn comments_keep_first_line_and_all_range_headers_without_quoted_code() {
    let db = fixture();
    let a = "a.rs:2 @ abc..def · before";
    let b = "b.rs:7 @ def..ghi · after";
    let source = format!(
        "fix\nnotes\n\n{a}\n````\n{}\n````\n\n{b}\n```\nold\n```",
        "q".repeat(100_000)
    );
    for (ord, parent, route) in [
        (0, None, json!({"mode":"steer"})),
        (1, Some("child"), Value::Null),
        (2, None, json!({"mode":"queue","source":"peer"})),
        (3, None, json!({"mode":"queue","wake_at":123})),
    ] {
        insert(
            &db,
            ord,
            parent,
            json!({"kind":"user","route":route,"text":source,
            "attachments":[{"path":"/a","name":"a","size":1,"mime":"image/png"}]}),
        );
    }
    let rows = page(&db, Comments, 4, false);
    assert_eq!(rows.len(), 1);
    assert_eq!(text(&rows[0]), format!("fix\n\n{a}\n````\n\n{b}\n```"));
    assert_eq!(json!(rows[0].body)["attachments"], json!([]));
    let prompts = page(&db, Prompts, 4, false);
    assert_eq!(prompts.len(), 1);
    assert_eq!(text(&prompts[0]), source);
    assert_eq!(comments(&format!("note\n{a}\n```\n\n{b}\n```rs")), "");
    assert_eq!(
        comments(&format!("{a}\n```\n\n{b}\n```")),
        format!("{a}\n```\n\n{b}\n```")
    );
}

#[test]
fn edit_pages_stop_at_the_same_turn_across_guidance_and_child_work() {
    let mut db = Connection::open_in_memory().unwrap();
    crate::store::initialize(&mut db).unwrap();
    let edit = json!({"kind":"tool","tool":"edit","status":"done","detail":"x".repeat(READ_BYTES / 2),
        "diffs":[{"path":"local.md","patch":"+ok"}]});
    for (ord, body) in [
        json!({"kind":"user","text":"old"}),
        edit.clone(),
        json!({"kind":"user","text":"new","route":{"wake_at":1}}),
        edit.clone(),
        json!({"kind":"user","text":"also","route":{"mode":"steer"}}),
        edit,
        json!({"kind":"user","text":"next"}),
    ]
    .into_iter()
    .enumerate()
    {
        db.execute(
            "INSERT INTO items(session,ord,id,seq,parent,body) VALUES('s',?1,'m'||?1,?1+1,?2,?3)",
            (ord as i64, (ord == 3).then_some("child"), body.to_string()),
        )
        .unwrap();
    }
    for (before, expected) in [(6, 5), (5, 3)] {
        let Reply::Related {
            items, turn, more, ..
        } = read(&db, "s", Edits, before).unwrap()
        else {
            panic!()
        };
        assert_eq!(turn.as_deref(), Some("m2"));
        assert_eq!(items.len(), 1);
        assert_eq!(items[0].ord, expected);
        assert_eq!(more, before == 6);
    }
    assert!(page(&db, Edits, 7, false).is_empty());
}

#[test]
fn edits_use_the_original_diff_index_and_version_after_path_filtering() {
    let db = fixture();
    for (ord, status) in [(0, "failed"), (1, "running"), (2, "done")] {
        insert(
            &db,
            ord,
            Some("child"),
            json!({"kind":"tool","tool":"edit","status":status,
            "label":"private","task":"task","detail":"x".repeat(10000),
            "diffs":[{"path":"é".repeat(2049),"patch":"+skip"},
                     {"path":"bad\0name","patch":"-skip"},
                     {"path":"ok","patch":"--- a\n+++ b\n@@ -1 +1 @@\n-old\n+new\n+more\n"}]}),
        );
    }
    let rows = page(&db, Edits, 3, false);
    assert_eq!(rows.len(), 1);
    let body = json!(rows[0].body);
    assert_eq!(body["label"], "");
    assert_eq!(
        body["diffs"],
        json!([{"path":"ok","patch":"",
        "source":{"id":"m2","ord":2,"seq":12,"index":2,"added":2,"removed":1}}])
    );
    assert!(body.get("task").is_none() && body.get("detail").is_none());
}

#[test]
fn files_keep_link_slots_references_headings_and_exact_mermaid_blocks() {
    let db = fixture();
    let first = "  ~~~~MerMaid extra\n  graph LR\n    A --> B\n  ~~~~";
    let second = "> ```mermaid\n> graph TD\n> ```";
    let links = [
        "[line](lib.rs:3)",
        "![map][plan]",
        "[plan][]",
        "[plan]",
        "[![x](a.png)](b)",
        "[map](b)",
    ];
    let definition = "[Plan]: <plan 1.png> \"name\"";
    let source = format!(
        "{} {}\n\n{definition}\n\n## Sketch\n\n{first}\n\n{second}\n\n```rs\n[x](fake)\n```",
        "é".repeat(9000),
        links.join(" ")
    );
    insert(
        &db,
        4,
        None,
        json!({"kind":"agent","done":true,"text":source}),
    );
    let rows = page(&db, Files, 5, false);
    let out = text(&rows[0]);
    assert!(out.len() < 300);
    // A collapsed reference can become a shortcut. Verify the resolved
    // destinations in slot order, including nested and duplicate links.
    let paths: Vec<_> = Parser::new(out)
        .filter_map(|event| match event {
            Event::Start(Tag::Link { dest_url, .. } | Tag::Image { dest_url, .. }) => {
                Some(dest_url.into_string())
            }
            _ => None,
        })
        .collect();
    assert_eq!(
        paths,
        [
            "lib.rs:3",
            "plan 1.png",
            "plan 1.png",
            "plan 1.png",
            "b",
            "a.png",
            "b"
        ]
    );
    for part in [definition, "## Sketch", first, second] {
        assert!(out.contains(part), "{out:?}");
    }
    assert!(!out.contains("fake"));
}

#[test]
fn false_positives_do_not_copy_long_bodies_or_turn_math_into_links() {
    let mut source = format!(
        "mermaid {}\n\n```txt\n[x](fake)\n```\n\n[web](https://example.invalid)",
        "x".repeat(5000)
    );
    compact(&mut source);
    assert!(source.is_empty());
    let formula = "$[x](math)$ and [real](a)";
    let mut source = format!("{}\n\n{formula}", "x".repeat(5000));
    compact(&mut source);
    assert_eq!(source.trim(), formula);
}

#[test]
fn sparse_prompt_seek_survives_reopen() {
    let mut db = Connection::open_in_memory().unwrap();
    crate::store::initialize(&mut db).unwrap();
    db.execute_batch(
        r#"INSERT INTO items(session,ord,id,seq,body)
               VALUES('s',0,'u',1,'{"kind":"user","text":"old prompt"}');
           WITH RECURSIVE slots(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM slots WHERE n<1000)
           INSERT INTO items(session,ord,id,seq,body)
               SELECT 's',n,'m'||n,n+1,'{"kind":"agent","text":"reply","done":true}' FROM slots;"#,
    )
    .unwrap();
    crate::store::initialize(&mut db).unwrap();
    // Walking the intervening replies would trip the progress handler.
    db.progress_handler(1000, Some(|| true)).unwrap();
    let prompts = page(&db, Prompts, 1001, false);
    assert_eq!(prompts.len(), 1);
    assert_eq!(text(&prompts[0]), "old prompt");
}

#[test]
fn prompts_stop_at_ten_and_page_before_oversized_messages_without_truncation() {
    let db = fixture();
    for ord in 0..12 {
        insert(
            &db,
            ord,
            None,
            json!({"kind":"user","text":ord.to_string()}),
        );
    }
    let huge = "x".repeat(PAGE_BYTES);
    insert(&db, 12, None, json!({"kind":"user","text":huge}));
    insert(&db, 13, None, json!({"kind":"user","text":"new"}));
    let recent = page(&db, Prompts, 14, true);
    assert_eq!(recent.len(), 1);
    let middle = page(&db, Prompts, recent[0].ord, true);
    assert_eq!(middle.len(), 1);
    assert_eq!(text(&middle[0]), huge);
    let older = page(&db, Prompts, middle[0].ord, false);
    assert_eq!(
        older.iter().map(|i| i.ord).collect::<Vec<_>>(),
        (2..12).collect::<Vec<_>>()
    );
    assert!(page(&db, Prompts, 0, false).is_empty());
}

#[test]
fn raw_budget_bounds_work_independently_of_the_wire_size() {
    let db = fixture();
    let body = json!({"kind":"tool","tool":"edit","status":"done","detail":"x".repeat(READ_BYTES / 2),
        "diffs":[{"path":"a","patch":"+ok"}]});
    insert(&db, 0, None, body.clone());
    insert(&db, 1, None, body);
    let rows = page(&db, Edits, 2, true);
    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0].ord, 1);
    assert!(crate::session::json_bytes(&rows) < 500);
    assert_eq!(page(&db, Edits, 1, false)[0].ord, 0);
}

#[test]
fn corrupt_bodies_wrong_sections_and_invalid_versions_are_errors() {
    let db = fixture();
    insert(&db, 0, None, json!({"kind":"user","text":"hello"}));
    for (sql, section) in [
        ("UPDATE item_outline SET seq=-1", Prompts),
        ("UPDATE item_outline SET seq=11", Prompts),
        ("UPDATE item_outline SET seq=10, parts=2", Edits),
        ("UPDATE items SET body='{'", Edits),
        ("DELETE FROM items", Edits),
    ] {
        db.execute(sql, []).unwrap();
        assert!(read(&db, "s", section, 1).is_err(), "{sql}");
    }
}

#[test]
fn file_pages_bound_candidates_and_keep_the_oldest_cursor_exclusive() {
    let db = fixture();
    let last = ROWS as i64;
    for ord in 0..=last {
        insert(
            &db,
            ord,
            None,
            json!({"kind":"agent","text":"[f](a)","done":true}),
        );
    }
    let rows = page(&db, Files, u64::MAX, true);
    assert_eq!(rows.len(), ROWS);
    assert_eq!(rows[0].ord, 1);
    let older = page(&db, Files, rows[0].ord, false);
    assert_eq!(older.len(), 1);
    assert_eq!(older[0].ord, 0);
}

#[test]
fn remote_history_uses_absolute_positions_and_preserves_receipts() {
    let db = fixture();
    let (ticket, action) = crate::remote::tests::fixture();
    let record = weft_proto::RemoteRecord {
        ticket,
        action,
        scope: Some(weft_proto::RemoteScope::Once),
        state: weft_proto::RemoteState::Completed,
        result: "receipt".into(),
    };
    let body = json!({"kind":"permission","title":"destination","detail":"","options":[],
        "chosen":"closed","proposal":{"action":"remote","record":record}});
    insert(&db, 3, None, body.clone());
    insert(
        &db,
        4,
        None,
        json!({"kind":"agent","text":"unrelated","done":true}),
    );
    insert(&db, 6, None, body);
    for table in ["items", "item_outline"] {
        db.execute(
            &format!("UPDATE {table} SET id='weft-remote-'||ord WHERE ord IN (3,6)"),
            [],
        )
        .unwrap();
    }
    let past = page(&db, Remote, 6, false);
    assert_eq!(past.len(), 1);
    assert_eq!(past[0].ord, 3);
    assert_eq!(
        serde_json::to_value(&past[0].body).unwrap()["proposal"]["record"]["result"],
        "receipt"
    );
}

//! A narrow index of finished prompts. Copies retain their fork notice,
//! so the last such notice fences off the entire inherited prefix, even
//! on a fork of a fork. A cut removes its index rows in the same write.

use std::collections::{BTreeMap, HashMap, HashSet};
use std::path::Path;
use std::sync::Arc;

use anyhow::{ensure, Result};
use rusqlite::{params, Connection, TransactionBehavior};
use serde::Deserialize;
use tokio::sync::Semaphore;
use weft_proto::{Cli, Reply, UsageDay};

use super::Store;
use crate::session::Config;

// -1 marks a fork. Omit prompts with no recorded timestamp.
// Keep the missing measurements NULL, including cache reads in old data.
// The view is only used on a changed prompt or during the one-time build.
const SCHEMA: &str = r#"
    CREATE TABLE usage_turns (
        session TEXT NOT NULL, ord INTEGER NOT NULL, at INTEGER NOT NULL,
        elapsed INTEGER, context INTEGER, cached INTEGER, output INTEGER,
        PRIMARY KEY(session,ord)
    ) WITHOUT ROWID;
    CREATE INDEX usage_dates ON usage_turns(at,ord) WHERE at>0;
    CREATE INDEX usage_forks ON usage_turns(session,ord) WHERE at=-1;
    CREATE TABLE usage_cursor (session TEXT NOT NULL, ord INTEGER NOT NULL);
    INSERT INTO usage_cursor VALUES ('',-1);
    CREATE VIEW usage_source AS
        SELECT session,ord,CASE json_extract(body,'$.kind') WHEN 'notice' THEN -1 ELSE at END AS at,
               json_extract(body,'$.stats.elapsed_ms') AS elapsed,
               json_extract(body,'$.stats.usage.input') AS context,
               json_extract(body,'$.stats.usage.cached') AS cached,
               json_extract(body,'$.stats.usage.output') AS output
        FROM items WHERE parent IS NULL AND json_valid(body) AND
            CASE json_extract(body,'$.kind')
                WHEN 'user' THEN at>0 AND NOT coalesce(json_extract(body,'$.active'),0)
                    AND json_extract(body,'$.route.mode') IS NOT 'steer'
                WHEN 'notice' THEN json_extract(body,'$.level')='info' AND json_extract(body,'$.text')='forked'
            END;
    CREATE TRIGGER usage_delete AFTER DELETE ON items WHEN old.parent IS NULL BEGIN
        DELETE FROM usage_turns WHERE session=old.session AND ord=old.ord;
    END;
    -- A rewind can cut through an inherited prefix, removing its notice.
    -- The earlier prompts must not become new activity on this thread.
    CREATE TRIGGER usage_cut BEFORE DELETE ON usage_turns WHEN old.at=-1 BEGIN
        DELETE FROM usage_turns WHERE session=old.session AND ord<old.ord;
    END;
"#;

pub(super) fn start(db: &mut Connection, path: &Path) -> Result<Arc<Semaphore>> {
    if !db.table_exists(None, "usage_turns")? {
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        tx.execute_batch(SCHEMA)?;
        // All live bodies are serialized with the kind first. Avoid another
        // JSON parse on the hot path for streaming text and file patches.
        for (name, event) in [("insert", "INSERT"), ("update", "UPDATE OF body")] {
            tx.execute_batch(&format!(
                r#"CREATE TRIGGER usage_{name} AFTER {event} ON items
                   WHEN new.parent IS NULL AND
                        (new.body GLOB '{{"kind":"user",*' OR new.body GLOB '{{"kind":"notice",*')
                   BEGIN
                       DELETE FROM usage_turns WHERE session=new.session AND ord=new.ord;
                       INSERT INTO usage_turns SELECT * FROM usage_source
                           WHERE session=new.session AND ord=new.ord;
                   END;"#
            ))?;
        }
        tx.commit()?;
    }
    // Only dashboard readers wait for the migration. Also limit concurrent
    // readers across devices, including a cancelled request still in SQLite.
    let gate = Arc::new(Semaphore::new(1));
    if db.prepare("SELECT 1 FROM usage_cursor")?.exists([])? {
        let permit = gate.clone().try_acquire_owned()?;
        let path = path.to_path_buf();
        std::thread::Builder::new()
            .name("weftd-usage".into())
            .spawn(move || {
                if let Err(error) = backfill(&path) {
                    tracing::warn!("could not index usage: {error}");
                    permit.semaphore().close();
                }
            })?;
    }
    Ok(gate)
}

// Walk the covering index in cursor order, skipping stored previews.
const PAGE: &str = "SELECT h.session,h.ord,h.id,h.seq,f.at,f.elapsed,f.context,f.cached,f.output
    FROM item_outline h INDEXED BY session_rows LEFT JOIN usage_source f USING(session,ord)
    WHERE (h.session,h.ord) > (?1,?2)
      AND h.parent IS NULL AND (h.kind IS NULL OR h.kind='user')
    ORDER BY h.session,h.ord LIMIT ?3";

// Read each page and extract the small numeric projection in a WAL snapshot
// before taking a write lock. If a turn changed or vanished in between,
// the live triggers already own the newer result. The cursor and its page
// commit together, so a daemon restart can continue where it left off.
fn backfill(path: &Path) -> Result<()> {
    let mut db = Connection::open(path)?;
    db.busy_timeout(std::time::Duration::from_secs(30))?;
    db.execute(&format!("CREATE TEMP TABLE page AS {PAGE}"), ("", -1, 0))?;
    let insert = format!("INSERT INTO page {PAGE}");
    loop {
        let cursor: (String, i64) =
            db.query_row("SELECT session,ord FROM usage_cursor", [], |row| {
                Ok((row.get(0)?, row.get(1)?))
            })?;
        db.execute("DELETE FROM page", [])?;
        db.prepare_cached(&insert)?
            .execute((cursor.0, cursor.1, 256))?;
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        if !tx.prepare("SELECT 1 FROM page")?.exists([])? {
            tx.execute("DELETE FROM usage_cursor", [])?;
            tx.commit()?;
            return Ok(());
        }
        tx.execute_batch(
            "INSERT OR IGNORE INTO usage_turns
             SELECT p.session,p.ord,p.at,p.elapsed,p.context,p.cached,p.output
             FROM page p CROSS JOIN item_outline h INDEXED BY session_rows USING(session,ord)
             WHERE p.at IS NOT NULL AND h.id=p.id AND h.seq=p.seq;
             UPDATE usage_cursor SET (session,ord) =
                 (SELECT session,ord FROM page ORDER BY session DESC,ord DESC LIMIT 1);",
        )?;
        tx.commit()?;
    }
}

impl Store {
    pub async fn usage(&self, config: Arc<Config>, boundaries: Vec<u64>) -> Result<Reply> {
        ensure!(
            (2..=367).contains(&boundaries.len())
                && boundaries[0] > 0
                && boundaries[boundaries.len() - 1] <= i64::MAX as u64
                && boundaries
                    .windows(2)
                    .all(|pair| pair[0] < pair[1] && pair[1] - pair[0] <= 48 * 60 * 60 * 1000),
            "invalid usage range"
        );
        let permit = self.usage.clone().acquire_owned().await?;
        self.read(move |db| {
            let _permit = permit;
            summarize(&db, &config, &boundaries)
        })
        .await
    }
}

// Read only run boundaries and harnesses. A switch still awaiting its Hub
// decision describes the previous run too, up to the same exclusive end.
#[derive(Deserialize)]
struct Runs {
    #[serde(default)]
    parts: Vec<Part>,
    pending: Option<Pending>,
}

#[derive(Deserialize)]
struct Pending {
    part: Part,
}

#[derive(Deserialize)]
struct Part {
    location: Location,
}

#[derive(Deserialize)]
struct Location {
    end: u64,
    cli: Cli,
}

fn summarize(db: &Connection, config: &Config, boundaries: &[u64]) -> Result<Reply> {
    // Include archived threads. Only the current enrollment's catalog may
    // contribute, even if a restore or purge has left other rows on disk.
    let mut first = db.prepare(
        "SELECT session,at FROM usage_turns t
         WHERE at>0 AND session NOT IN (SELECT target FROM pending_history) AND NOT EXISTS (
            SELECT 1 FROM usage_turns f WHERE f.session=t.session AND f.at=-1 AND f.ord>t.ord
         ) ORDER BY at",
    )?;
    let mut earliest = None;
    let mut dates = first.query([])?;
    while let Some(row) = dates.next()? {
        if config.sessions.contains_key(row.get_ref(0)?.as_str()?) {
            earliest = Some(row.get::<_, i64>(1)? as u64);
            break;
        }
    }
    let mut history = db.prepare("SELECT timeline FROM sessions WHERE id=?1")?;
    let mut runs = HashMap::<String, Runs>::new();
    let mut days = BTreeMap::new();
    let mut partial = false;
    let mut prompt = db.prepare("SELECT id FROM item_outline WHERE session=?1 AND ord=?2")?;
    let mut seen = HashSet::<String>::new();
    let mut previous = None;
    let mut turns = db.prepare(
        "SELECT session,ord,at,elapsed,context,cached,output FROM usage_turns t
         WHERE at>0 AND at>=?1 AND at<?2 AND session NOT IN (SELECT target FROM pending_history) AND NOT EXISTS (
            SELECT 1 FROM usage_turns f WHERE f.session=t.session AND f.at=-1 AND f.ord>t.ord
         ) ORDER BY at,ord",
    )?;
    let mut rows = turns.query(params![
        boundaries[0] as i64,
        boundaries[boundaries.len() - 1] as i64
    ])?;
    while let Some(row) = rows.next()? {
        let Some((id, spec)) = config.sessions.get_key_value(row.get_ref(0)?.as_str()?) else {
            continue;
        };
        // A fork rewound before the index existed can have lost its notice.
        // Only consult prompt ids for turns with identical time and position.
        // The date index puts these candidates next to each other.
        let at = row.get::<_, i64>(2)? as u64;
        let ord = row.get::<_, i64>(1)? as u64;
        if let Some((_, other)) = previous.filter(|(key, _)| *key == (at, ord)) {
            let mut lookup = |session: &str| prompt.query_row((session, ord as i64), |r| r.get(0));
            if seen.is_empty() {
                seen.insert(lookup(other)?);
            }
            // Native imports mint "kept-{ord}" independently in every
            // thread. Only a fork notice identifies those copies reliably.
            let key = lookup(id)?;
            if !key.starts_with("kept-") && !seen.insert(key) {
                continue;
            }
        } else {
            previous = Some(((at, ord), id.as_str()));
            seen.clear();
        }
        if !runs.contains_key(id) {
            let mut record: Runs = history.query_row([id], |row| super::json_field(row, 0))?;
            if let Some(pending) = record.pending.take() {
                record.parts.push(pending.part);
            }
            runs.insert(id.to_owned(), record);
        }
        let parts = &runs[id].parts;
        let cli = parts
            .get(parts.partition_point(|part| part.location.end <= ord))
            .map(|part| part.location.cli)
            .or_else(|| config.presets.get(&spec.preset_id).map(|preset| preset.cli));
        let Some(cli) = cli else {
            partial = true;
            continue;
        };
        let start = boundaries[boundaries.partition_point(|&edge| edge <= at) - 1];
        let day = days.entry((start, cli.binary())).or_insert(UsageDay {
            start,
            cli,
            turns: 0,
            timed: 0,
            elapsed_ms: 0,
            outputs: 0,
            output: 0,
            contexts: 0,
            context: 0,
            cache_base: 0,
            cached: 0,
        });
        day.turns += 1;
        let count = |column: usize| row.get_ref(column).ok()?.as_i64().ok()?.try_into().ok();
        if let Some(ms) = count(3).filter(|&ms| ms > 0) {
            day.timed += 1;
            day.elapsed_ms = day.elapsed_ms.saturating_add(ms);
        }
        if let Some(input) = count(4).filter(|&n| n > 0) {
            day.contexts += 1;
            day.context = day.context.saturating_add(input);
            if cli != Cli::Agy {
                if let Some(cached) = count(5).filter(|&n| n <= input) {
                    day.cache_base = day.cache_base.saturating_add(input);
                    day.cached = day.cached.saturating_add(cached);
                }
            }
        }
        // ACP only reports context. Its output and cached zeros are placeholders.
        if cli != Cli::Agy {
            if let Some(output) = count(6) {
                day.outputs += 1;
                day.output = day.output.saturating_add(output);
            }
        }
    }
    Ok(Reply::Usage {
        days: days.into_values().collect(),
        earliest,
        partial,
    })
}

#[tokio::test]
async fn backfill_seeks_across_pages_using_the_covering_index() -> Result<()> {
    let dir = tempfile::tempdir_in(".")?;
    let path = dir.path().join("usage.db");
    let mut db = weft_common::open_database(&path)?;
    super::schema(&db)?;
    super::outline::start(&mut db, &path)?;
    db.execute_batch(
        r#"WITH RECURSIVE slots(n) AS (SELECT 0 UNION ALL SELECT n+1 FROM slots WHERE n<256)
           INSERT INTO items(session,ord,id,seq,at,body)
               SELECT 't',n,'m'||n,n+1,n+1,'{"kind":"user","text":"test"}' FROM slots;"#,
    )?;
    let gate = start(&mut db, &path)?;
    let _permit = tokio::time::timeout(std::time::Duration::from_secs(5), gate.acquire()).await??;
    assert!(!db.prepare("SELECT 1 FROM usage_cursor")?.exists([])?);
    let turns: i32 = db.query_row("SELECT count(*) FROM usage_turns", [], |row| row.get(0))?;
    assert_eq!(turns, 257);

    let plan = db
        .prepare(&format!("EXPLAIN QUERY PLAN {PAGE}"))?
        .query_map(("", -1, 256), |row| row.get::<_, String>(3))?
        .collect::<rusqlite::Result<Vec<_>>>()?
        .join("\n");
    assert!(
        plan.contains("SEARCH h USING COVERING INDEX session_rows"),
        "{plan}"
    );
    assert!(!plan.contains("TEMP B-TREE"), "{plan}");

    Ok(())
}

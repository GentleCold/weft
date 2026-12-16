//! Antigravity resumes a whole SQLite database. Hash logical rows because
//! VACUUM changes page layout. Cache only the stable part of a running CLI's
//! append-heavy tables. A backup always rehashes its own consistent snapshot.

use std::{collections::HashMap, path::Path};

use rusqlite::{types::ValueRef, Connection, OpenFlags, Row};
use sha2::{Digest, Sha256};

#[derive(Default)]
pub(crate) struct Checkpoints(HashMap<String, Prefix>);

struct Prefix {
    end: i64,
    hash: Sha256,
    rows: usize,
    // Periodically re-read old rows too, amortized over new work.
    remaining: usize,
}

impl Checkpoints {
    pub fn read(&mut self, path: &Path) -> Option<String> {
        if !path.symlink_metadata().ok()?.is_file() {
            return None;
        }
        let db = Connection::open_with_flags(
            path,
            OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NOFOLLOW,
        )
        .ok()?;
        db.busy_timeout(std::time::Duration::from_millis(100))
            .ok()?;
        db.execute_batch("PRAGMA trusted_schema=OFF; PRAGMA query_only=ON; BEGIN")
            .ok()?;
        let mut schema = db
            .prepare(
                "SELECT name, sql FROM sqlite_schema
             WHERE type='table' AND name NOT GLOB 'sqlite_*' ORDER BY name",
            )
            .ok()?;
        let mut tables = schema.query([]).ok()?;
        let mut digest = Sha256::new();
        let mut steps = false;
        let mut next = HashMap::new();
        while let Some(table) = tables.next().ok()? {
            let name = table.get_ref(0).ok()?.as_str().ok()?;
            let sql = table.get_ref(1).ok()?.as_str().ok()?;
            if !sql.starts_with("CREATE TABLE ") {
                return None;
            }
            let quoted = name.replace('"', "\"\"");
            let boundary = if matches!(
                name,
                "steps"
                    | "gen_metadata"
                    | "executor_metadata"
                    | "parent_references"
                    | "battle_mode_infos"
            ) {
                db.query_row(
                    &format!("SELECT rowid FROM \"{quoted}\" ORDER BY rowid DESC LIMIT 1 OFFSET 8"),
                    [],
                    |r| r.get::<_, i64>(0),
                )
                .ok()
            } else {
                None
            };
            // Never trust an append assumption at export. A changed earlier
            // row makes the independent snapshot hash differ and it stays out.
            let mut prefix = self
                .0
                .remove(sql)
                .filter(|old| old.remaining > 0 && boundary.is_some_and(|end| old.end <= end));
            let mut hash = prefix.as_ref().map(|p| p.hash.clone()).unwrap_or_default();
            let mut count = prefix.as_ref().map_or(0, |p| p.rows);
            let mut select = format!("SELECT rowid, * FROM \"{quoted}\" NOT INDEXED");
            if let Some(old) = &prefix {
                use std::fmt::Write;
                write!(select, " WHERE rowid > {}", old.end).ok()?;
            }
            let mut query = db.prepare(&select).ok()?;
            let mut rows = query.query([]).ok()?;
            while let Some(row) = rows.next().ok()? {
                hash_row(&mut hash, row)?;
                count += 1;
                let id = row.get::<_, i64>(0).ok()?;
                if Some(id) == boundary {
                    let remaining = prefix
                        .as_ref()
                        .map_or(count, |p| p.remaining.saturating_sub(count - p.rows));
                    prefix = Some(Prefix {
                        end: id,
                        hash: hash.clone(),
                        rows: count,
                        remaining,
                    });
                }
            }
            if let Some(p) = prefix {
                next.insert(sql.to_owned(), p);
            }
            steps |= name == "steps" && count > 0;
            digest.update((sql.len() as u64).to_be_bytes());
            digest.update(sql.as_bytes());
            digest.update(hash.finalize());
        }
        self.0 = next;
        steps.then(|| weft_common::relay::hex(&digest.finalize()))
    }
}

fn hash_row(hash: &mut Sha256, row: &Row<'_>) -> Option<()> {
    hash.update([1]);
    for column in 1..row.as_ref().column_count() {
        match row.get_ref(column).ok()? {
            ValueRef::Null => hash.update([2]),
            ValueRef::Integer(value) => {
                hash.update([3]);
                hash.update(value.to_be_bytes());
            }
            ValueRef::Real(value) => {
                hash.update([4]);
                hash.update(value.to_be_bytes());
            }
            field @ (ValueRef::Text(bytes) | ValueRef::Blob(bytes)) => {
                hash.update([if matches!(field, ValueRef::Text(_)) {
                    5
                } else {
                    6
                }]);
                hash.update((bytes.len() as u64).to_be_bytes());
                hash.update(bytes);
            }
        }
    }
    Some(())
}

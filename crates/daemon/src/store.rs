//! SQLite persistence for sessions on this machine. Writes are queued to one
//! writer thread and batched; reads run on the blocking pool. SQLite integers
//! are signed, so the unsigned counters are cast on the way in and out.

use std::path::Path;
use std::sync::{mpsc, Arc, Mutex};

use rusqlite::{params, Connection, Transaction};
use tokio::sync::oneshot;
use weft_proto::{Item, Queued, SideNote, Usage};

use crate::agent::Origin;

/// What the daemon remembers about a session besides its items.
#[derive(Debug, Clone, Default)]
pub struct Meta {
    /// The CLI's own session id, used to resume.
    pub cli_session: Option<String>,
    /// How far the CLI's record of the conversation has come; see
    /// `Origin::at`.
    pub mark: Option<String>,
    /// The CLI conversation a fork begins as a copy of, until it has a CLI
    /// session of its own.
    pub origin: Option<Origin>,
    pub title: String,
    /// The session-wide version counter.
    pub seq: u64,
    pub usage: Usage,
    /// Prompts sent while a turn was running, oldest first.
    pub queue: Vec<Queued>,
    /// What is typed in the message box and not sent yet.
    pub draft: String,
    /// The side question the session shows, if any.
    pub side: Option<SideNote>,
}

/// Columns of `sessions` that the first version did not have.
const ADDED_COLUMNS: [(&str, &str); 5] = [
    ("queue", "TEXT NOT NULL DEFAULT '[]'"),
    ("draft", "TEXT NOT NULL DEFAULT ''"),
    ("side", "TEXT NOT NULL DEFAULT 'null'"),
    ("mark", "TEXT"),
    ("origin", "TEXT NOT NULL DEFAULT 'null'"),
];

enum Write {
    Item {
        session: String,
        item: Item,
    },
    Meta {
        session: String,
        meta: Meta,
    },
    Delete {
        session: String,
    },
    Copy {
        source: String,
        target: String,
        last: Option<Item>,
        meta: Meta,
        done: oneshot::Sender<Result<(), String>>,
    },
}

#[derive(Clone)]
pub struct Store {
    conn: Arc<Mutex<Connection>>,
    writes: mpsc::Sender<Write>,
}

impl Store {
    pub fn open(path: &Path) -> anyhow::Result<Self> {
        let conn = weft_common::open_database(path)?;
        conn.execute_batch(
            "CREATE TABLE IF NOT EXISTS sessions (
                 id          TEXT PRIMARY KEY,
                 cli_session TEXT,
                 title       TEXT NOT NULL DEFAULT '',
                 seq         INTEGER NOT NULL DEFAULT 0,
                 usage_in    INTEGER NOT NULL DEFAULT 0,
                 usage_out   INTEGER NOT NULL DEFAULT 0,
                 queue       TEXT NOT NULL DEFAULT '[]',
                 draft       TEXT NOT NULL DEFAULT '',
                 side        TEXT NOT NULL DEFAULT 'null',
                 mark        TEXT,
                 origin      TEXT NOT NULL DEFAULT 'null'
             ) WITHOUT ROWID;
             CREATE TABLE IF NOT EXISTS items (
                 session TEXT NOT NULL,
                 ord     INTEGER NOT NULL,
                 seq     INTEGER NOT NULL,
                 id      TEXT NOT NULL,
                 body    TEXT NOT NULL,
                 PRIMARY KEY (session, ord)
             ) WITHOUT ROWID;",
        )?;
        // A database made before a column existed gets it here.
        for (column, kind) in ADDED_COLUMNS {
            let known = conn
                .prepare("SELECT 1 FROM pragma_table_info('sessions') WHERE name = ?1")?
                .exists([column])?;
            if !known {
                conn.execute(
                    &format!("ALTER TABLE sessions ADD COLUMN {column} {kind}"),
                    [],
                )?;
            }
        }
        let conn = Arc::new(Mutex::new(conn));
        let (writes, queue) = mpsc::channel();
        let writer = conn.clone();
        std::thread::Builder::new()
            .name("weftd-store".to_string())
            .spawn(move || write_loop(writer, queue))?;
        Ok(Self { conn, writes })
    }

    pub fn put_item(&self, session: &str, item: &Item) {
        let _ = self.writes.send(Write::Item {
            session: session.to_string(),
            item: item.clone(),
        });
    }

    pub fn put_meta(&self, session: &str, meta: &Meta) {
        let _ = self.writes.send(Write::Meta {
            session: session.to_string(),
            meta: meta.clone(),
        });
    }

    pub fn delete(&self, session: &str) {
        let _ = self.writes.send(Write::Delete {
            session: session.to_string(),
        });
    }

    /// Stores a new session `target` with the items `source` has on disk,
    /// `last` after them, and `meta`. `done` hears how it went once it is
    /// on disk, so a load that follows finds all of it.
    pub fn copy(
        &self,
        source: &str,
        target: String,
        last: Option<Item>,
        meta: Meta,
        done: oneshot::Sender<Result<(), String>>,
    ) {
        let _ = self.writes.send(Write::Copy {
            source: source.to_string(),
            target,
            last,
            meta,
            done,
        });
    }

    /// Loads a session's meta and all its items in order.
    pub async fn load(&self, session: &str) -> anyhow::Result<(Meta, Vec<Item>)> {
        let conn = self.conn.clone();
        let session = session.to_string();
        tokio::task::spawn_blocking(move || {
            let conn = conn.lock().unwrap();
            let meta = conn
                .query_row(
                    "SELECT cli_session, title, seq, usage_in, usage_out, queue, draft, side, mark, origin
                     FROM sessions WHERE id = ?1",
                    [&session],
                    |row| {
                        Ok(Meta {
                            cli_session: row.get(0)?,
                            title: row.get(1)?,
                            seq: row.get::<_, i64>(2)? as u64,
                            usage: Usage {
                                input: row.get::<_, i64>(3)? as u64,
                                output: row.get::<_, i64>(4)? as u64,
                            },
                            queue: serde_json::from_str(&row.get::<_, String>(5)?)
                                .unwrap_or_default(),
                            draft: row.get(6)?,
                            side: serde_json::from_str(&row.get::<_, String>(7)?)
                                .unwrap_or_default(),
                            mark: row.get(8)?,
                            origin: serde_json::from_str(&row.get::<_, String>(9)?)
                                .unwrap_or_default(),
                        })
                    },
                )
                .or_else(|err| match err {
                    rusqlite::Error::QueryReturnedNoRows => Ok(Meta::default()),
                    other => Err(other),
                })?;
            let mut stmt =
                conn.prepare("SELECT id, ord, seq, body FROM items WHERE session = ?1 ORDER BY ord")?;
            let rows = stmt.query_map([&session], |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, i64>(1)? as u64,
                    row.get::<_, i64>(2)? as u64,
                    row.get::<_, String>(3)?,
                ))
            })?;
            let mut items = Vec::new();
            for row in rows {
                let (id, ord, seq, body) = row?;
                items.push(Item { id, ord, seq, body: serde_json::from_str(&body)? });
            }
            Ok((meta, items))
        })
        .await?
    }
}

/// Applies queued writes, everything that is waiting in one transaction.
fn write_loop(conn: Arc<Mutex<Connection>>, queue: mpsc::Receiver<Write>) {
    while let Ok(first) = queue.recv() {
        let mut batch = vec![first];
        batch.extend(queue.try_iter().take(4096));
        let mut conn = conn.lock().unwrap();
        // Who hears how the batch went.
        let mut waiting = Vec::new();
        let result = (|| -> anyhow::Result<()> {
            let tx = conn.transaction()?;
            for write in batch {
                match write {
                    Write::Item { session, item } => put_item(&tx, &session, &item)?,
                    Write::Meta { session, meta } => put_meta(&tx, &session, &meta)?,
                    Write::Delete { session } => {
                        tx.execute("DELETE FROM items WHERE session = ?1", [&session])?;
                        tx.execute("DELETE FROM sessions WHERE id = ?1", [&session])?;
                    }
                    Write::Copy {
                        source,
                        target,
                        last,
                        meta,
                        done,
                    } => {
                        waiting.push(done);
                        tx.execute(
                            "INSERT INTO items (session, ord, seq, id, body)
                             SELECT ?1, ord, seq, id, body FROM items WHERE session = ?2",
                            [&target, &source],
                        )?;
                        if let Some(item) = last {
                            put_item(&tx, &target, &item)?;
                        }
                        put_meta(&tx, &target, &meta)?;
                    }
                }
            }
            tx.commit()?;
            Ok(())
        })();
        if let Err(err) = &result {
            tracing::error!("database write failed: {err:#}");
        }
        for done in waiting {
            let outcome = result.as_ref().map(|_| ());
            let _ = done.send(outcome.map_err(|err| format!("{err:#}")));
        }
    }
}

fn put_item(tx: &Transaction, session: &str, item: &Item) -> anyhow::Result<()> {
    tx.execute(
        "INSERT INTO items (session, ord, seq, id, body) VALUES (?1, ?2, ?3, ?4, ?5)
         ON CONFLICT (session, ord) DO UPDATE SET seq = excluded.seq, body = excluded.body",
        params![
            session,
            item.ord as i64,
            item.seq as i64,
            item.id,
            serde_json::to_string(&item.body)?
        ],
    )?;
    Ok(())
}

fn put_meta(tx: &Transaction, session: &str, meta: &Meta) -> anyhow::Result<()> {
    tx.execute(
        "INSERT INTO sessions (id, cli_session, title, seq, usage_in, usage_out, queue, draft, side, mark, origin)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)
         ON CONFLICT (id) DO UPDATE SET cli_session = excluded.cli_session,
             title = excluded.title, seq = excluded.seq,
             usage_in = excluded.usage_in, usage_out = excluded.usage_out,
             queue = excluded.queue, draft = excluded.draft, side = excluded.side,
             mark = excluded.mark, origin = excluded.origin",
        params![
            session,
            meta.cli_session,
            meta.title,
            meta.seq as i64,
            meta.usage.input as i64,
            meta.usage.output as i64,
            serde_json::to_string(&meta.queue)?,
            meta.draft,
            serde_json::to_string(&meta.side)?,
            meta.mark,
            serde_json::to_string(&meta.origin)?
        ],
    )?;
    Ok(())
}

//! SQLite persistence for sessions on this machine. Writes are queued to one
//! writer thread and batched; reads run on the blocking pool. SQLite integers
//! are signed, so the unsigned counters are cast on the way in and out.

use std::path::Path;
use std::sync::{mpsc, Arc, Mutex};

use rusqlite::{params, Connection};
use weft_proto::{Item, Usage};

/// What the daemon remembers about a session besides its items.
#[derive(Debug, Clone, Default)]
pub struct Meta {
    /// The CLI's own session id, used to resume.
    pub cli_session: Option<String>,
    pub title: String,
    /// The session-wide version counter.
    pub seq: u64,
    pub usage: Usage,
}

enum Write {
    Item { session: String, item: Item },
    Meta { session: String, meta: Meta },
    Delete { session: String },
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
                 usage_out   INTEGER NOT NULL DEFAULT 0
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

    /// Loads a session's meta and all its items in order.
    pub async fn load(&self, session: &str) -> anyhow::Result<(Meta, Vec<Item>)> {
        let conn = self.conn.clone();
        let session = session.to_string();
        tokio::task::spawn_blocking(move || {
            let conn = conn.lock().unwrap();
            let meta = conn
                .query_row(
                    "SELECT cli_session, title, seq, usage_in, usage_out FROM sessions WHERE id = ?1",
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
        let result = (|| -> anyhow::Result<()> {
            let tx = conn.transaction()?;
            for write in &batch {
                match write {
                    Write::Item { session, item } => {
                        tx.execute(
                            "INSERT INTO items (session, ord, seq, id, body) VALUES (?1, ?2, ?3, ?4, ?5)
                             ON CONFLICT (session, ord) DO UPDATE SET seq = excluded.seq, body = excluded.body",
                            params![session, item.ord as i64, item.seq as i64, item.id, serde_json::to_string(&item.body)?],
                        )?;
                    }
                    Write::Meta { session, meta } => {
                        tx.execute(
                            "INSERT INTO sessions (id, cli_session, title, seq, usage_in, usage_out)
                             VALUES (?1, ?2, ?3, ?4, ?5, ?6)
                             ON CONFLICT (id) DO UPDATE SET cli_session = excluded.cli_session,
                                 title = excluded.title, seq = excluded.seq,
                                 usage_in = excluded.usage_in, usage_out = excluded.usage_out",
                            params![session, meta.cli_session, meta.title, meta.seq as i64, meta.usage.input as i64, meta.usage.output as i64],
                        )?;
                    }
                    Write::Delete { session } => {
                        tx.execute("DELETE FROM items WHERE session = ?1", [session])?;
                        tx.execute("DELETE FROM sessions WHERE id = ?1", [session])?;
                    }
                }
            }
            tx.commit()?;
            Ok(())
        })();
        if let Err(err) = result {
            tracing::error!("database write failed: {err:#}");
        }
    }
}

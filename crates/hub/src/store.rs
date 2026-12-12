//! SQLite persistence for the hub. The data is small (dozens of rows), so
//! each record is one JSON document keyed by table and id.

use std::path::Path;
use std::sync::{Arc, Mutex};

use rusqlite::{params, Connection, OptionalExtension};
use serde::de::DeserializeOwned;
use serde::Serialize;

pub const MACHINES: &str = "machines";
pub const PROJECTS: &str = "projects";
pub const BOTS: &str = "bots";
pub const SESSIONS: &str = "sessions";
pub const SETTINGS: &str = "settings";
pub const PAIRINGS: &str = "pairings";

const PUT: &str = "INSERT INTO records (kind, id, body) VALUES (?1, ?2, ?3)
                   ON CONFLICT (kind, id) DO UPDATE SET body = excluded.body";

#[derive(Clone)]
pub struct Store {
    conn: Arc<Mutex<Connection>>,
}

impl Store {
    pub fn open(path: &Path) -> anyhow::Result<Self> {
        let conn = weft_common::open_database(path)?;
        conn.execute_batch(
            "CREATE TABLE IF NOT EXISTS records (
                 kind TEXT NOT NULL,
                 id   TEXT NOT NULL,
                 body TEXT NOT NULL,
                 PRIMARY KEY (kind, id)
             ) WITHOUT ROWID;",
        )?;
        Ok(Self {
            conn: Arc::new(Mutex::new(conn)),
        })
    }

    /// Reads every record of one kind. Used once at startup.
    pub fn load<T: DeserializeOwned>(&self, kind: &str) -> anyhow::Result<Vec<T>> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare("SELECT body FROM records WHERE kind = ?1")?;
        let rows = stmt.query_map([kind], |row| row.get::<_, String>(0))?;
        let mut out = Vec::new();
        for body in rows {
            out.push(serde_json::from_str(&body?)?);
        }
        Ok(out)
    }

    /// Reads one record. Used once at startup.
    pub fn get<T: DeserializeOwned>(&self, kind: &str, id: &str) -> anyhow::Result<Option<T>> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare("SELECT body FROM records WHERE kind = ?1 AND id = ?2")?;
        let mut rows = stmt.query([kind, id])?;
        match rows.next()? {
            Some(row) => Ok(Some(serde_json::from_str(&row.get::<_, String>(0)?)?)),
            None => Ok(None),
        }
    }

    /// Removes one record and returns it. Blocks: call it off the async
    /// runtime.
    pub fn take<T: DeserializeOwned>(&self, kind: &str, id: &str) -> anyhow::Result<Option<T>> {
        let body = self
            .conn
            .lock()
            .unwrap()
            .query_row(
                "DELETE FROM records WHERE kind = ?1 AND id = ?2 RETURNING body",
                [kind, id],
                |row| row.get::<_, String>(0),
            )
            .optional()?;
        Ok(match body {
            Some(body) => Some(serde_json::from_str(&body)?),
            None => None,
        })
    }

    /// Writes one record synchronously. Blocks: call it at startup or off
    /// the async runtime.
    pub fn put_now<T: Serialize>(&self, kind: &str, id: &str, value: &T) -> anyhow::Result<()> {
        let body = serde_json::to_string(value)?;
        self.conn
            .lock()
            .unwrap()
            .execute(PUT, params![kind, id, body])?;
        Ok(())
    }

    /// Writes one record off the async runtime.
    pub fn put<T: Serialize>(&self, kind: &'static str, id: &str, value: &T) {
        let Ok(body) = serde_json::to_string(value) else {
            return;
        };
        let id = id.to_string();
        self.run(move |conn| conn.execute(PUT, params![kind, id, body]));
    }

    /// Deletes one record off the async runtime.
    pub fn delete(&self, kind: &'static str, id: &str) {
        let id = id.to_string();
        self.run(move |conn| {
            conn.execute(
                "DELETE FROM records WHERE kind = ?1 AND id = ?2",
                params![kind, id],
            )
        });
    }

    fn run(&self, f: impl FnOnce(&Connection) -> rusqlite::Result<usize> + Send + 'static) {
        let conn = self.conn.clone();
        tokio::task::spawn_blocking(move || {
            if let Err(err) = f(&conn.lock().unwrap()) {
                tracing::error!("database write failed: {err}");
            }
        });
    }
}

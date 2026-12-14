//! SQLite persistence for the hub. The data is small (dozens of rows), so
//! each record is one JSON document keyed by table and id.

use std::path::{Path, PathBuf};
use std::sync::{mpsc, Arc, Mutex};

use rusqlite::{params, Connection, OptionalExtension};
use serde::de::DeserializeOwned;
use serde::Serialize;

pub const MACHINES: &str = "machines";
pub const PROJECTS: &str = "projects";
pub const BOTS: &str = "bots";
pub const SESSIONS: &str = "sessions";
pub const SETTINGS: &str = "settings";
pub const PAIRINGS: &str = "pairings";

pub const SCHEMA: &str = "CREATE TABLE IF NOT EXISTS records (
                 kind TEXT NOT NULL,
                 id   TEXT NOT NULL,
                 body TEXT NOT NULL,
                 PRIMARY KEY (kind, id)
             ) WITHOUT ROWID;";

const PUT: &str = "INSERT INTO records (kind, id, body) VALUES (?1, ?2, ?3)
                   ON CONFLICT (kind, id) DO UPDATE SET body = excluded.body";

type Write = Box<dyn FnOnce(&Connection) -> rusqlite::Result<usize> + Send>;
type Pending = (Arc<Mutex<Connection>>, Write);

#[derive(Clone)]
pub struct Store {
    conn: Arc<Mutex<Connection>>,
    writes: mpsc::Sender<Pending>,
    pub directory: PathBuf,
}

impl Store {
    pub fn open(path: &Path) -> anyhow::Result<Self> {
        let conn = weft_common::open_database(path)?;
        conn.execute_batch(SCHEMA)?;
        let conn = Arc::new(Mutex::new(conn));
        let (writes, queue) = mpsc::channel::<Pending>();
        std::thread::Builder::new()
            .name("weft-hub-store".into())
            .spawn(move || {
                for (writer, write) in queue {
                    if let Err(err) = write(&writer.lock().unwrap()) {
                        tracing::error!("database write failed: {err}");
                    }
                }
            })?;
        Ok(Self {
            conn,
            writes,
            directory: path.parent().unwrap_or(Path::new(".")).to_owned(),
        })
    }

    fn ordered<Output: Send + 'static>(
        &self,
        write: impl FnOnce(&Connection) -> rusqlite::Result<Output> + Send + 'static,
    ) -> anyhow::Result<Output> {
        let (send, receive) = mpsc::sync_channel(1);
        self.writes
            .send((
                self.conn.clone(),
                Box::new(move |conn| {
                    let _ = send.send(write(conn));
                    Ok(0)
                }),
            ))
            .map_err(|_| anyhow::anyhow!("hub storage is closed"))?;
        Ok(receive.recv()??)
    }

    pub fn snapshot(&self) -> anyhow::Result<Vec<(String, String, String)>> {
        self.ordered(|conn| {
            let mut read = conn
                .prepare("SELECT kind, id, body FROM records WHERE kind != ?1 ORDER BY kind, id")?;
            let rows = read.query_map([PAIRINGS], |row| {
                Ok((row.get(0)?, row.get(1)?, row.get(2)?))
            })?;
            rows.collect()
        })
    }

    pub fn commit<T: Serialize>(
        &self,
        kind: &'static str,
        id: &str,
        value: &T,
    ) -> Result<(), &'static str> {
        let body = serde_json::to_string(value).map_err(|_| "cannot serialize hub record")?;
        let id = id.to_owned();
        self.durable(move |conn| conn.execute(PUT, params![kind, id, body]))
    }

    fn durable(
        &self,
        write: impl FnOnce(&Connection) -> rusqlite::Result<usize> + Send + 'static,
    ) -> Result<(), &'static str> {
        tokio::task::block_in_place(|| self.ordered(write))
            .map(|_| ())
            .map_err(|error| {
                tracing::error!(%error, "cannot commit hub change");
                "hub storage failed; check disk space and retry"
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

    pub fn delete(&self, kind: &'static str, id: &str) {
        let id = id.to_string();
        self.run(move |conn| {
            conn.execute(
                "DELETE FROM records WHERE kind = ?1 AND id = ?2",
                params![kind, id],
            )
        });
    }

    pub fn purge(
        &self,
        machine: &weft_proto::Machine,
        records: Vec<(&'static str, String)>,
    ) -> Result<(), &'static str> {
        let id = machine.id.clone();
        let body = serde_json::to_string(machine).expect("serializable machine");
        self.durable(move |conn| {
            let transaction = conn.unchecked_transaction()?;
            for (kind, key) in records {
                transaction.execute(
                    "DELETE FROM records WHERE kind = ?1 AND id = ?2",
                    params![kind, key],
                )?;
            }
            transaction.execute(PUT, params![MACHINES, id, body])?;
            transaction.commit()?;
            Ok(0)
        })
    }

    fn run(&self, f: impl FnOnce(&Connection) -> rusqlite::Result<usize> + Send + 'static) {
        let _ = self.writes.send((self.conn.clone(), Box::new(f)));
    }
}

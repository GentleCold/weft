//! SQLite persistence for sessions on this machine. Writes are queued to one
//! writer thread and batched; reads run on the blocking pool. SQLite integers
//! are signed, so the unsigned counters are cast on the way in and out.
//!
//! The table `started` names every conversation a CLI began for a session
//! of Weft, and keeps the name when the session is deleted: these are not
//! offered as conversations the CLI keeps by itself.
//!
//! The files sent along with messages are no part of the database, but they
//! go with the sessions whose messages name them, so deleting a session
//! here takes them along.

use std::collections::{BTreeMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::{mpsc, Arc, Mutex};

use rusqlite::{params, Connection, OpenFlags, Transaction};
use tokio::sync::oneshot;
use weft_proto::{Attachment, Item, ItemBody, MessageHit, Queued, SideNote, Usage};

use crate::agent::Origin;
use crate::search::{Needle, MESSAGE_HITS};
use crate::uploads::Uploads;

/// What the daemon remembers about a session besides its items.
#[derive(Debug, Clone, Default, serde::Serialize, serde::Deserialize)]
pub struct Meta {
    /// The CLI's own session id, used to resume.
    pub cli_session: Option<String>,
    /// How far the CLI's record of the conversation has come; see
    /// `Origin::at`.
    pub mark: Option<String>,
    /// Where the next turn starts from when that is not the end of
    /// `cli_session`: the CLI conversation a fork begins as a copy of,
    /// until it has one of its own; or, after going back, the point of
    /// `cli_session` itself that the turn leaves out everything after.
    pub origin: Option<Origin>,
    pub title: String,
    /// The session-wide version counter.
    pub seq: u64,
    pub usage: Usage,
    pub default_model: Option<String>,
    /// Prompts sent while a turn was running, oldest first.
    pub queue: Vec<Queued>,
    /// What is typed in the message box and not sent yet.
    pub draft: String,
    pub draft_files: Vec<Attachment>,
    pub draft_origin: String,
    /// The side question the session shows, if any.
    pub side: Option<SideNote>,
}

/// Where the CLI's conversation stood before each message of the user, by
/// the message's position: `None` is the empty conversation. A message
/// without an entry cannot be gone back to.
pub type Points = BTreeMap<u64, Option<Origin>>;

pub enum Change {
    Meta,
    Start(Box<Item>, Option<Option<Origin>>),
    Cut(u64),
}

enum Write {
    Item {
        session: String,
        item: Item,
    },
    /// A CLI conversation begun for a session of Weft.
    Started(String),
    Meta {
        session: String,
        meta: Meta,
    },
    Commit {
        session: String,
        meta: Meta,
        change: Change,
        done: oneshot::Sender<Result<(), String>>,
    },
    Delete {
        session: String,
        done: oneshot::Sender<Result<(), String>>,
    },
    Copy {
        source: String,
        target: String,
        end: u64,
        last: Option<Item>,
        meta: Meta,
        done: oneshot::Sender<Result<(), String>>,
    },
    Import {
        target: String,
        items: Vec<Item>,
        points: Points,
        meta: Meta,
        done: oneshot::Sender<Result<(), String>>,
    },
}

#[derive(Clone)]
pub struct Store {
    conn: Arc<Mutex<Connection>>,
    writes: mpsc::Sender<Write>,
    /// Where the database is, for a reader that takes its time.
    path: Arc<PathBuf>,
}

impl Store {
    /// Opens the database at `path`. Files in `uploads` that have waited
    /// too long for a message are removed on the way.
    pub fn open(path: &Path, uploads: Uploads) -> anyhow::Result<Self> {
        let mut conn = weft_common::open_database(path)?;
        schema(&conn)?;
        // Imports commit on a separate connection. Never discard live
        // batches just because another transaction is publishing a project.
        conn.busy_handler(Some(|_| {
            std::thread::sleep(std::time::Duration::from_millis(20));
            true
        }))?;
        uploads.sweep(&attachments(&conn, None)?);
        let conn = Arc::new(Mutex::new(conn));
        let (writes, queue) = mpsc::channel();
        let writer = conn.clone();
        std::thread::Builder::new()
            .name("weftd-store".to_string())
            .spawn(move || write_loop(writer, queue, uploads))?;
        Ok(Self {
            conn,
            writes,
            path: Arc::new(path.to_path_buf()),
        })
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

    pub async fn commit(&self, session: &str, meta: &Meta, change: Change) -> Result<(), String> {
        let (done, result) = oneshot::channel();
        let _ = self.writes.send(Write::Commit {
            session: session.to_string(),
            meta: meta.clone(),
            change,
            done,
        });
        result
            .await
            .map_err(|_| "session storage stopped".to_string())?
    }

    pub async fn delete(&self, session: &str) -> Result<(), String> {
        let (done, result) = oneshot::channel();
        let _ = self.writes.send(Write::Delete {
            session: session.to_string(),
            done,
        });
        result
            .await
            .map_err(|_| "session storage stopped".to_string())?
    }

    /// Stores a new session `target` with the items `source` has on disk
    /// and their points, `last` after them, and `meta`. `done` hears how it
    /// went once it is on disk, so a load that follows finds all of it.
    pub fn copy(
        &self,
        source: &str,
        target: String,
        end: u64,
        last: Option<Item>,
        meta: Meta,
        done: oneshot::Sender<Result<(), String>>,
    ) {
        let _ = self.writes.send(Write::Copy {
            source: source.to_string(),
            target,
            end,
            last,
            meta,
            done,
        });
    }

    /// Stores a new session `target` made of `items`, with `points` for
    /// its messages and `meta`. `done` hears how it went once it is on disk.
    pub fn import(
        &self,
        target: String,
        items: Vec<Item>,
        points: Points,
        meta: Meta,
        done: oneshot::Sender<Result<(), String>>,
    ) {
        let _ = self.writes.send(Write::Import {
            target,
            items,
            points,
            meta,
            done,
        });
    }

    /// Notes that a CLI began the conversation `cli_session` for a session
    /// of Weft.
    pub fn put_started(&self, cli_session: &str) {
        let _ = self.writes.send(Write::Started(cli_session.to_string()));
    }

    /// The CLI conversations that are Weft's already, by the CLIs' names
    /// for them: those a CLI began for a session of Weft, whether the
    /// session is still there or not, and those a session goes on with.
    pub async fn taken(&self, registered: HashSet<String>) -> anyhow::Result<HashSet<String>> {
        let conn = self.conn.clone();
        tokio::task::spawn_blocking(move || {
            let conn = conn.lock().unwrap();
            let mut stmt = conn.prepare("SELECT cli_session FROM started")?;
            let mut taken: HashSet<String> = stmt
                .query_map([], |row| row.get(0))?
                .collect::<Result<_, _>>()?;
            // An imported row may have reached disk while the Hub was
            // disconnected. Only registered sessions own their CLI history.
            let mut stmt =
                conn.prepare("SELECT id, cli_session FROM sessions WHERE cli_session IS NOT NULL")?;
            let mut rows = stmt.query([])?;
            while let Some(row) = rows.next()? {
                if registered.contains(&row.get::<_, String>(0)?) {
                    taken.insert(row.get(1)?);
                }
            }
            Ok(taken)
        })
        .await?
    }

    pub async fn titles(&self, ids: Vec<String>) -> anyhow::Result<BTreeMap<String, String>> {
        let conn = self.conn.clone();
        tokio::task::spawn_blocking(move || {
            let conn = conn.lock().unwrap();
            let mut stmt = conn.prepare_cached("SELECT title FROM sessions WHERE id = ?1")?;
            let mut titles = BTreeMap::new();
            for id in ids {
                let mut rows = stmt.query([&id])?;
                if let Some(row) = rows.next()? {
                    let title: String = row.get(0)?;
                    if !title.is_empty() {
                        titles.insert(id, title.chars().take(512).collect());
                    }
                }
            }
            Ok(titles)
        })
        .await?
    }

    /// Loads a session's meta, all its items in order and their points.
    pub async fn load(&self, session: &str) -> anyhow::Result<(Meta, Vec<Item>, Points)> {
        let conn = self.conn.clone();
        let session = session.to_string();
        tokio::task::spawn_blocking(move || {
            let conn = conn.lock().unwrap();
            load_session(&conn, &session)
        })
        .await?
    }

    /// The newest messages of the user and of the agents that hold
    /// `needle`, and whether there are more than are returned. SQLite
    /// passes over every message on disk: on a connection of its own, so
    /// sessions are written and opened meanwhile.
    pub async fn search(&self, needle: Needle) -> anyhow::Result<(Vec<MessageHit>, bool)> {
        let path = self.path.clone();
        tokio::task::spawn_blocking(move || {
            let conn = Connection::open_with_flags(&*path, OpenFlags::SQLITE_OPEN_READ_ONLY)?;
            // Newest first, so the reading stops once there are enough.
            let mut stmt = conn.prepare(
                "SELECT session, id, body, at FROM items
                 WHERE parent IS NULL
                   AND (body LIKE '{\"kind\":\"user\"%' OR body LIKE '{\"kind\":\"agent\"%')
                   AND body LIKE ?1 ESCAPE '!'
                 ORDER BY at DESC",
            )?;
            let mut rows = stmt.query([needle.like()])?;
            let mut hits = Vec::new();
            while let Some(row) = rows.next()? {
                let body: String = row.get(2)?;
                let (user, text) = match serde_json::from_str(&body) {
                    Ok(ItemBody::User { text, .. }) => (true, text),
                    Ok(ItemBody::Agent { text, .. }) => (false, text),
                    _ => continue,
                };
                let Some(excerpt) = needle.excerpt(&text) else {
                    continue;
                };
                if hits.len() == MESSAGE_HITS {
                    return Ok((hits, true));
                }
                hits.push(MessageHit {
                    session_id: row.get(0)?,
                    item_id: row.get(1)?,
                    user,
                    at: row.get::<_, i64>(3)? as u64,
                    excerpt,
                });
            }
            Ok((hits, false))
        })
        .await?
    }
}

/// Shared by the live store and private archive staging databases.
pub(crate) fn schema(conn: &Connection) -> anyhow::Result<()> {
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
                 point   TEXT,
                 PRIMARY KEY (session, ord)
             ) WITHOUT ROWID;
             CREATE TABLE IF NOT EXISTS archive_receipts (
                 digest TEXT PRIMARY KEY,
                 required TEXT,
                 restoration TEXT
             );
             CREATE TABLE IF NOT EXISTS started (
                 cli_session TEXT PRIMARY KEY
             ) WITHOUT ROWID;",
    )?;
    add_column(conn, "archive_receipts", "required TEXT")?;
    add_column(conn, "archive_receipts", "restoration TEXT")?;
    add_column(conn, "sessions", "draft_origin TEXT NOT NULL DEFAULT ''")?;
    add_column(conn, "sessions", "draft_files TEXT NOT NULL DEFAULT '[]'")?;
    add_column(conn, "sessions", "default_model TEXT")?;
    add_column(conn, "sessions", "usage_cached INTEGER NOT NULL DEFAULT 0")?;
    add_column(conn, "items", "at INTEGER NOT NULL DEFAULT 0")?;
    add_column(conn, "items", "parent TEXT")?;
    Ok(())
}

fn add_column(conn: &Connection, table: &str, column: &str) -> anyhow::Result<()> {
    let name = column.split(' ').next().unwrap_or(column);
    let known = conn
        .prepare(&format!(
            "SELECT 1 FROM pragma_table_info('{table}') WHERE name = ?1"
        ))?
        .exists([name])?;
    if !known {
        conn.execute_batch(&format!("ALTER TABLE {table} ADD COLUMN {column}"))?;
    }
    Ok(())
}

/// Applies queued writes, everything that is waiting in one transaction.
fn write_loop(conn: Arc<Mutex<Connection>>, queue: mpsc::Receiver<Write>, uploads: Uploads) {
    while let Ok(first) = queue.recv() {
        let mut batch = vec![first];
        batch.extend(queue.try_iter().take(4096));
        let mut conn = conn.lock().unwrap();
        // Who hears how the batch went.
        let mut waiting = Vec::new();
        // Attached files of deleted sessions that no other session names.
        let mut orphans = HashSet::new();
        let result = (|| -> anyhow::Result<()> {
            let tx = conn.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
            for write in batch {
                match write {
                    Write::Item { session, item } => put_item(&tx, &session, &item)?,
                    Write::Meta { session, meta } => put_meta(&tx, &session, &meta)?,
                    Write::Started(cli_session) => {
                        tx.execute(
                            "INSERT OR IGNORE INTO started (cli_session) VALUES (?1)",
                            [&cli_session],
                        )?;
                    }
                    Write::Commit {
                        session,
                        meta,
                        change,
                        done,
                    } => {
                        waiting.push(done);
                        put_meta(&tx, &session, &meta)?;
                        match change {
                            Change::Meta => (),
                            Change::Start(item, point) => {
                                put_item(&tx, &session, &item)?;
                                if let Some(point) = point {
                                    put_point(&tx, &session, item.ord, &point)?;
                                }
                            }
                            Change::Cut(len) => {
                                tx.execute(
                                    "DELETE FROM items WHERE session = ?1 AND ord >= ?2",
                                    params![session, len as i64],
                                )?;
                            }
                        }
                    }
                    Write::Delete { session, done } => {
                        waiting.push(done);
                        let own = attachments(&tx, Some(&session))?;
                        tx.execute("DELETE FROM items WHERE session = ?1", [&session])?;
                        tx.execute("DELETE FROM sessions WHERE id = ?1", [&session])?;
                        if !own.is_empty() {
                            // A fork holds the messages of its source.
                            let held = attachments(&tx, None)?;
                            orphans.extend(own.into_iter().filter(|path| !held.contains(path)));
                        }
                    }
                    Write::Copy {
                        source,
                        target,
                        end,
                        last,
                        meta,
                        done,
                    } => {
                        waiting.push(done);
                        tx.execute(
                            "INSERT INTO items (session, ord, seq, id, body, point, at, parent)
                             SELECT ?1, ord, seq, id, body, point, at, parent
                             FROM items WHERE session = ?2 AND ord < ?3",
                            rusqlite::params![&target, &source, end as i64],
                        )?;
                        if let Some(item) = last {
                            put_item(&tx, &target, &item)?;
                        }
                        put_meta(&tx, &target, &meta)?;
                    }
                    Write::Import {
                        target,
                        items,
                        points,
                        mut meta,
                        done,
                    } => {
                        waiting.push(done);
                        // Imports are serialized by this transaction. Two clients may
                        // have picked the same CLI conversation from a stale list.
                        // Only one session can resume it, the next gets a fork.
                        if let Some(id) = &meta.cli_session {
                            let owned: bool = tx.query_row(
                                "SELECT EXISTS(SELECT 1 FROM sessions WHERE cli_session=?1)
                                 OR EXISTS(SELECT 1 FROM started WHERE cli_session=?1)",
                                [id],
                                |row| row.get(0),
                            )?;
                            if owned {
                                meta.origin = Some(Origin {
                                    session: id.clone(),
                                    at: meta.mark.clone(),
                                });
                                meta.cli_session = None;
                            }
                        }
                        for item in &items {
                            put_item(&tx, &target, item)?;
                        }
                        for (ord, point) in &points {
                            put_point(&tx, &target, *ord, point)?;
                        }
                        put_meta(&tx, &target, &meta)?;
                    }
                }
            }
            tx.commit()?;
            Ok(())
        })();
        match &result {
            Ok(()) => uploads.remove(&orphans),
            Err(err) => tracing::error!("database write failed: {err:#}"),
        }
        for done in waiting {
            let outcome = result.as_ref().map(|_| ());
            let _ = done.send(outcome.map_err(|err| format!("{err:#}")));
        }
    }
}

/// The paths of the files attached to the messages and the queued prompts
/// of `session`, or of every session.
fn attachments(conn: &Connection, session: Option<&str>) -> anyhow::Result<HashSet<String>> {
    // Rows without an attachment are told apart before they are parsed.
    const HOLDS: &str = r#"LIKE '%"attachments":[{%'"#;
    let rows = |sql: String| -> anyhow::Result<Vec<String>> {
        let mut stmt = conn.prepare(&sql)?;
        let text = |row: &rusqlite::Row| row.get::<_, String>(0);
        let rows: Result<Vec<String>, _> = match session {
            Some(session) => stmt.query_map([session], text)?.collect(),
            None => stmt.query_map([], text)?.collect(),
        };
        Ok(rows?)
    };
    let of = |column: &str| match session {
        Some(_) => format!("{column} = ?1 AND"),
        None => String::new(),
    };
    let mut paths = HashSet::new();
    let items = format!(
        "SELECT body FROM items WHERE {} body {HOLDS}",
        of("session")
    );
    for body in rows(items)? {
        if let Ok(ItemBody::User { attachments, .. }) = serde_json::from_str(&body) {
            paths.extend(attachments.into_iter().map(|attachment| attachment.path));
        }
    }
    for draft in rows(format!(
        "SELECT draft_files FROM sessions WHERE {} draft_files != '[]'",
        of("id")
    ))? {
        let files: Vec<Attachment> = serde_json::from_str(&draft)?;
        paths.extend(files.into_iter().map(|file| file.path));
    }
    let queues = format!(
        "SELECT queue FROM sessions WHERE {} queue {HOLDS}",
        of("id")
    );
    for queue in rows(queues)? {
        let queue: Vec<Queued> = serde_json::from_str(&queue).unwrap_or_default();
        let held = queue.into_iter().flat_map(|queued| queued.attachments);
        paths.extend(held.map(|attachment| attachment.path));
    }
    Ok(paths)
}

/// The statements below run for every item an agent makes, so SQLite
/// compiles each of them once and keeps it.
pub(crate) fn put_item(tx: &Transaction, session: &str, item: &Item) -> anyhow::Result<()> {
    tx.prepare_cached(
        "INSERT INTO items (session, ord, seq, id, body, at, parent) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
         ON CONFLICT (session, ord) DO UPDATE SET seq = excluded.seq, body = excluded.body",
    )?
    .execute(params![
        session,
        item.ord as i64,
        item.seq as i64,
        item.id,
        serde_json::to_string(&item.body)?,
        item.at as i64,
        item.parent
    ])?;
    Ok(())
}

/// Records the point of the item at `ord`, which is stored already.
pub(crate) fn put_point(
    tx: &Transaction,
    session: &str,
    ord: u64,
    point: &Option<Origin>,
) -> anyhow::Result<()> {
    tx.prepare_cached("UPDATE items SET point = ?3 WHERE session = ?1 AND ord = ?2")?
        .execute(params![session, ord as i64, serde_json::to_string(point)?])?;
    Ok(())
}

pub(crate) fn put_meta(tx: &Transaction, session: &str, meta: &Meta) -> anyhow::Result<()> {
    tx.prepare_cached(
        "INSERT INTO sessions (id, cli_session, title, seq, usage_in, usage_out, queue, draft, side, mark, origin,
                               usage_cached, default_model, draft_files, draft_origin)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15)
         ON CONFLICT (id) DO UPDATE SET cli_session = excluded.cli_session,
             title = excluded.title, seq = excluded.seq,
             usage_in = excluded.usage_in, usage_out = excluded.usage_out,
             usage_cached = excluded.usage_cached, default_model = excluded.default_model,
             queue = excluded.queue, draft = excluded.draft, draft_files = excluded.draft_files,
             draft_origin = excluded.draft_origin, side = excluded.side,
             mark = excluded.mark, origin = excluded.origin",
    )?
    .execute(params![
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
            serde_json::to_string(&meta.origin)?,
            meta.usage.cached as i64,
            meta.default_model,
            serde_json::to_string(&meta.draft_files)?,
            meta.draft_origin
    ])?;
    Ok(())
}

pub(crate) fn load_session(
    conn: &Connection,
    session: &str,
) -> anyhow::Result<(Meta, Vec<Item>, Points)> {
    let meta = conn
        .query_row(
            "SELECT cli_session, title, seq, usage_in, usage_out, queue, draft, side, mark, origin,
                            usage_cached, default_model, draft_files, draft_origin
                     FROM sessions WHERE id = ?1",
            [&session],
            |row| {
                Ok(Meta {
                    cli_session: row.get(0)?,
                    default_model: row.get(11)?,
                    title: row.get(1)?,
                    seq: row.get::<_, i64>(2)? as u64,
                    usage: Usage {
                        input: row.get::<_, i64>(3)? as u64,
                        cached: row.get::<_, i64>(10)? as u64,
                        output: row.get::<_, i64>(4)? as u64,
                    },
                    queue: serde_json::from_str(&row.get::<_, String>(5)?).unwrap_or_default(),
                    draft: row.get(6)?,
                    draft_origin: row.get(13)?,
                    draft_files: serde_json::from_str(&row.get::<_, String>(12)?)
                        .unwrap_or_default(),
                    side: serde_json::from_str(&row.get::<_, String>(7)?).unwrap_or_default(),
                    mark: row.get(8)?,
                    origin: serde_json::from_str(&row.get::<_, String>(9)?).unwrap_or_default(),
                })
            },
        )
        .or_else(|err| match err {
            rusqlite::Error::QueryReturnedNoRows => Ok(Meta::default()),
            other => Err(other),
        })?;
    let mut stmt = conn.prepare(
        "SELECT id, ord, seq, body, point, at, parent FROM items
                 WHERE session = ?1 ORDER BY ord",
    )?;
    let rows = stmt.query_map([&session], |row| {
        Ok((
            row.get::<_, String>(0)?,
            row.get::<_, i64>(1)? as u64,
            row.get::<_, i64>(2)? as u64,
            row.get::<_, String>(3)?,
            row.get::<_, Option<String>>(4)?,
            row.get::<_, i64>(5)? as u64,
            row.get::<_, Option<String>>(6)?,
        ))
    })?;
    let (mut items, mut points) = (Vec::new(), Points::new());
    for row in rows {
        let (id, ord, seq, body, point, at, parent) = row?;
        if let Some(point) = point {
            points.insert(ord, serde_json::from_str(&point)?);
        }
        let body = serde_json::from_str(&body)?;
        items.push(Item {
            id,
            ord,
            seq,
            at,
            parent,
            body,
        });
    }
    Ok((meta, items, points))
}

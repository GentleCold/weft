//! SQLite persistence for sessions on this machine. Writes are queued to one
//! writer thread and batched; reads run on the blocking pool. SQLite integers
//! are signed, so the unsigned counters are cast on the way in and out.
//!
//! The table `started` records native ownership for portable snapshots.
//! Discovery is independent. Reopening a native transcript makes a copy.
//!
//! The files sent along with messages are no part of the database, but they
//! go with the sessions whose messages name them, so deleting a session
//! here takes them along.

mod aside;
mod drafts;
mod history;
mod receipts;
mod usage;

pub use history::History;

use std::collections::{BTreeMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::{mpsc, Arc};

use rusqlite::{params, Connection, OpenFlags, OptionalExtension, Transaction};
use tokio::sync::oneshot;
use weft_proto::{Attachment, Item, ItemBody, MessageHit, Queued, SideNote, Usage};

use crate::agent::Origin;
use crate::search::{Needle, MESSAGE_HITS};
use crate::uploads::{References, Uploads};

/// What the daemon remembers about a session besides its items.
#[derive(Debug, Clone, Default, serde::Serialize, serde::Deserialize)]
pub struct Meta {
    #[serde(default)]
    pub timeline: crate::session::runs::Timeline,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub wakes: Vec<weft_proto::Wake>,
    // A pending publication is local to this installation. Never import
    // permission to start another thread from an archive.
    #[serde(skip)]
    pub creation: Option<Box<crate::agenda::Creation>>,
    /// The CLI's own session id, used to resume.
    pub cli_session: Option<String>,
    /// How far the CLI's record of the conversation has come; see
    /// `Origin::at`.
    pub mark: Option<String>,
    pub checkpoint: Option<String>,
    /// The immutable source of a fork or rewind, until the next turn
    /// creates a separate CLI session.
    pub origin: Option<Origin>,
    pub title: String,
    /// In memory, the last version issued. On disk, the high end of
    /// the interval reserved for this session's writer.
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

pub struct Loaded {
    pub meta: Meta,
    pub items: Vec<Item>,
    pub points: Points,
    pub parked: HashSet<usize>,
    pub withdrawn: HashSet<String>,
    pub receipts: Vec<(usize, weft_proto::SendStatus)>,
}

pub enum Change {
    Side(Option<SideNote>),
    Meta,
    Draft,
    Enqueue,
    Withdraw(String),
    Schedule(String),
    Start {
        item: Box<Item>,
        point: Option<Option<Origin>>,
        answered: Option<Box<Item>>,
    },
    Cut {
        len: u64,
        reopened: Vec<Item>,
    },
}

/// Accompanies a committed batch of rows. Only periodic flushes of
/// unfinished text omit this record.
#[derive(Default)]
pub struct Commit {
    pub meta: Option<Meta>,
    pub consumed: Option<String>,
    pub started: Option<String>,
}

enum Write {
    Reserve {
        session: String,
        end: u64,
        done: oneshot::Sender<Result<(), String>>,
    },
    Review {
        range: weft_proto::ReviewRange,
        done: oneshot::Sender<Result<(), String>>,
    },
    Note {
        session: String,
        change: weft_proto::NoteEdit,
        done: oneshot::Sender<Result<(), String>>,
    },
    Save {
        session: String,
        items: Vec<Item>,
        commit: Option<Commit>,
        done: oneshot::Sender<Result<(), String>>,
    },
    Commit {
        session: String,
        meta: Meta,
        change: Change,
        done: oneshot::Sender<Result<(), String>>,
    },
    Listed(Vec<String>),
    Delete {
        session: String,
        enrollment: Arc<str>,
        done: oneshot::Sender<Result<(), String>>,
    },
    Copy {
        source: String,
        target: String,
        end: u64,
        changes: Vec<Item>,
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
    /// The local device fingerprint changes on every new enrollment.
    pub enrollment: Arc<str>,
    pub notes: tokio::sync::watch::Sender<()>,
    pub agenda: tokio::sync::broadcast::Sender<Option<String>>,
    writes: mpsc::Sender<Write>,
    usage: Arc<tokio::sync::Semaphore>,
    /// Where the database is, for a reader that takes its time.
    path: Arc<PathBuf>,
}

impl Store {
    /// Opens the database at `path`. Files in `uploads` that have waited
    /// too long for a message are removed on the way.
    pub fn open(path: &Path, uploads: Uploads, room: &str) -> anyhow::Result<Self> {
        let mut conn = weft_common::open_database(path)?;
        schema(&conn)?;
        crate::agenda::bind(&mut conn, room)?;
        heads(&mut conn)?;
        let usage = usage::start(&mut conn, path)?;
        // An import publishes in a short transaction on another connection.
        // Give it time to commit, but report a stuck writer to the session.
        conn.busy_timeout(std::time::Duration::from_secs(30))?;
        match attachments(&conn, None) {
            Ok(paths) => uploads.sweep(References::new(paths)),
            Err(error) => tracing::warn!("skipping upload cleanup: {error}"),
        }
        let (writes, queue) = mpsc::channel();
        std::thread::Builder::new()
            .name("weftd-store".to_string())
            .spawn(move || write_loop(conn, queue, uploads))?;
        Ok(Self {
            enrollment: room.into(),
            notes: tokio::sync::watch::channel(()).0,
            agenda: tokio::sync::broadcast::channel(128).0,
            writes,
            usage,
            path: Arc::new(path.to_path_buf()),
        })
    }

    fn write(
        &self,
        make: impl FnOnce(oneshot::Sender<Result<(), String>>) -> Write,
    ) -> impl std::future::Future<Output = Result<(), String>> + 'static {
        let (done, result) = oneshot::channel();
        let _ = self.writes.send(make(done));
        async move {
            result
                .await
                .map_err(|_| "session storage stopped".to_string())?
        }
    }

    pub async fn review(
        &self,
        directory: String,
        branch: String,
    ) -> Result<Option<weft_proto::ReviewPoint>, String> {
        self.read(move |db| review_of(&db, &directory, &branch))
            .await
            .map_err(|e| e.to_string())
    }

    pub async fn complete_review(&self, range: weft_proto::ReviewRange) -> Result<(), String> {
        self.write(move |done| Write::Review { range, done }).await
    }

    pub async fn edit_note(
        &self,
        session: String,
        change: weft_proto::NoteEdit,
    ) -> Result<(), String> {
        self.write(move |done| Write::Note {
            session,
            change,
            done,
        })
        .await?;
        self.notes.send_replace(());
        Ok(())
    }

    pub fn reserve(
        &self,
        session: &str,
        end: u64,
    ) -> impl std::future::Future<Output = Result<(), String>> + 'static {
        let session = session.to_owned();
        self.write(move |done| Write::Reserve { session, end, done })
    }

    pub fn save(
        &self,
        session: &str,
        items: Vec<Item>,
        commit: Option<Commit>,
    ) -> impl std::future::Future<Output = Result<(), String>> + 'static {
        let session = session.to_owned();
        self.write(move |done| Write::Save {
            session,
            items,
            commit,
            done,
        })
    }

    pub fn commit(
        &self,
        session: &str,
        meta: &Meta,
        change: Change,
    ) -> impl std::future::Future<Output = Result<(), String>> + 'static {
        let session = session.to_owned();
        let meta = meta.clone();
        self.write(move |done| Write::Commit {
            session,
            meta,
            change,
            done,
        })
    }

    /// A full restore publishes files before the Hub acknowledges its index.
    /// Record that acknowledgement in order, even if cleanup skips a snapshot.
    pub fn listed(&self, sessions: Vec<String>) {
        if !sessions.is_empty() {
            let _ = self.writes.send(Write::Listed(sessions));
        }
    }

    pub fn delete(
        &self,
        session: &str,
    ) -> impl std::future::Future<Output = Result<(), String>> + 'static {
        let session = session.to_owned();
        let enrollment = self.enrollment.clone();
        self.write(move |done| Write::Delete {
            session,
            enrollment,
            done,
        })
    }

    /// Stores a new session `target` with the items `source` has on disk
    /// and their points, `changes` applied to them, and `meta`. `done` hears how it
    /// went once it is on disk, so a load that follows finds all of it.
    pub fn copy(
        &self,
        source: &str,
        target: String,
        end: u64,
        changes: Vec<Item>,
        meta: Meta,
        done: oneshot::Sender<Result<(), String>>,
    ) {
        let _ = self.writes.send(Write::Copy {
            source: source.to_string(),
            target,
            end,
            changes,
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

    /// One indexed lookup per CLI launch. Keep native histories byte-exact,
    /// including Codex offsets, while making transferred uploads usable.
    pub async fn moved_files(
        &self,
        id: &str,
        data: PathBuf,
    ) -> anyhow::Result<crate::uploads::Locations> {
        let id = id.to_owned();
        self.read(move |db| {
            let mut stmt = db.prepare(
                "SELECT upload_ids, json_extract(body, '$.attachments')
                 FROM items WHERE session=?1 AND upload_ids IS NOT NULL ORDER BY ord",
            )?;
            let mut paths = BTreeMap::new();
            let mut rows = stmt.query([id])?;
            while let Some(row) = rows.next()? {
                let ids: Vec<String> = json_field(row, 0)?;
                let files: Vec<Attachment> = json_field(row, 1)?;
                for (old, file) in ids.into_iter().zip(files) {
                    paths.insert(old, file.path);
                }
            }
            crate::uploads::Locations::new(paths, &data)
        })
        .await
    }

    /// Only a purge needs to scan historical links. Do not read a single
    /// message or expose previous checkouts to the Hub.
    pub async fn locations(
        &self,
    ) -> anyhow::Result<BTreeMap<String, crate::session::runs::Timeline>> {
        self.read(|conn| {
            let mut stmt = conn.prepare(
                "SELECT id, timeline FROM sessions UNION ALL
                 SELECT session, '{}' FROM notes WHERE session NOT IN (SELECT id FROM sessions)",
            )?;
            let rows = stmt.query_map([], |row| Ok((row.get(0)?, json_field(row, 1)?)))?;
            Ok(rows.collect::<rusqlite::Result<_>>()?)
        })
        .await
    }

    pub async fn asides(
        &self,
        session: String,
        series: String,
        before: u32,
        after: u32,
    ) -> anyhow::Result<Vec<SideNote>> {
        self.read(move |db| {
            let mut stmt = db.prepare(
                "SELECT exchange FROM asides WHERE session=?1 AND series=?2
                AND number < ?3 AND number > ?4 ORDER BY number DESC LIMIT 16",
            )?;
            let mut rows = stmt.query(params![session, series, before, after])?;
            let mut remaining = 1usize << 20;
            let mut entries = Vec::new();
            while let Some(row) = rows.next()? {
                let data: String = row.get(0)?;
                if data.len() > remaining && !entries.is_empty() {
                    break;
                }
                remaining = remaining.saturating_sub(data.len());
                entries.push(serde_json::from_str(&data)?);
            }
            entries.reverse();
            Ok(entries)
        })
        .await
    }

    pub async fn titles(&self, ids: Vec<String>) -> anyhow::Result<BTreeMap<String, String>> {
        self.read(move |conn| {
            let mut stmt = conn.prepare_cached(
                "SELECT id, substr(title, 1, 512) FROM sessions
                 WHERE id IN (SELECT value FROM json_each(?1)) AND title <> ''",
            )?;
            let titles = stmt
                .query_map([serde_json::to_string(&ids)?], |row| {
                    Ok((row.get(0)?, row.get(1)?))
                })?
                .collect::<rusqlite::Result<_>>()?;
            Ok(titles)
        })
        .await
    }

    /// The writer never waits on a reader. Each read sees one WAL snapshot,
    /// including when it needs several queries for the same session.
    pub(crate) async fn read<T: Send + 'static>(
        &self,
        job: impl FnOnce(Connection) -> anyhow::Result<T> + Send + 'static,
    ) -> anyhow::Result<T> {
        let path = self.path.clone();
        tokio::task::spawn_blocking(move || {
            let conn = Connection::open_with_flags(&*path, OpenFlags::SQLITE_OPEN_READ_ONLY)?;
            conn.execute_batch("BEGIN")?;
            job(conn)
        })
        .await?
    }

    /// A killed daemon can leave active turns even in archived threads.
    /// Only open rows need their payload read before making a snapshot.
    pub async fn unfinished(&self, ids: Vec<String>) -> anyhow::Result<Vec<String>> {
        self.read(move |db| {
            let mut stmt = db.prepare(
                "SELECT DISTINCT h.session FROM item_outline h CROSS JOIN items i USING(session,ord)
                 WHERE h.session IN (SELECT value FROM json_each(?1)) AND h.kind IS NULL
                 AND json_extract(i.body,'$.kind')='user' AND json_extract(i.body,'$.active')",
            )?;
            let rows = stmt.query_map([serde_json::to_string(&ids)?], |row| row.get(0))?;
            Ok(rows.collect::<rusqlite::Result<_>>()?)
        })
        .await
    }

    /// Drop inactive payloads row by row, without ever materializing the
    /// complete transcript. Archive exports use the unabridged reader below.
    pub async fn load(&self, session: &str) -> anyhow::Result<Loaded> {
        let session = session.to_string();
        self.read(move |conn| {
            let mut parked = HashSet::new();
            let (meta, items, points) = read_session(&conn, &session, Some(&mut parked))?;
            let withdrawn = conn
                .prepare("SELECT id FROM withdrawn WHERE session=?1")?
                .query_map([&session], |row| row.get(0))?
                .collect::<rusqlite::Result<_>>()?;
            Ok(Loaded {
                receipts: receipts::reconcile(&conn, &session, &items)?,
                meta,
                items,
                points,
                parked,
                withdrawn,
            })
        })
        .await
    }

    pub async fn body(
        &self,
        session: &str,
        id: String,
        ord: u64,
        seq: u64,
    ) -> Result<ItemBody, String> {
        let session = session.to_string();
        self.read(move |conn| {
            Ok(conn.query_row(
                "SELECT body FROM items WHERE session=?1 AND ord=?2 AND id=?3 AND seq=?4",
                params![session, ord as i64, id, seq as i64],
                |row| json_field(row, 0),
            )?)
        })
        .await
        .map_err(|_| "This step changed. Reopen it to see the latest result.".to_string())
    }

    pub async fn excerpt(&self, session: String) -> anyhow::Result<String> {
        self.read(move |conn| {
            let mut stmt = conn.prepare(
                "SELECT body FROM items WHERE session=?1 AND parent IS NULL
                 AND (body LIKE '{\"kind\":\"user\"%' OR body LIKE '{\"kind\":\"agent\"%'
                   OR body LIKE '{\"kind\":\"notice\"%') ORDER BY ord DESC LIMIT 64",
            )?;
            let mut rows = stmt.query([session])?;
            while let Some(row) = rows.next()? {
                let body: ItemBody = json_field(row, 0)?;
                let text = match &body {
                    ItemBody::Agent { text, .. } if !text.trim().is_empty() => text.as_str(),
                    ItemBody::Notice {
                        level: weft_proto::NoticeLevel::Error,
                        text,
                    } => text,
                    _ if body.starts_turn() => break,
                    _ => continue,
                };
                return Ok(crate::agent::excerpt(text));
            }
            Ok(String::new())
        })
        .await
    }

    /// The newest messages of the user and of the agents that hold
    /// `needle`, and whether there are more than are returned. SQLite
    /// passes over every message on disk: on a connection of its own, so
    /// sessions are written and opened meanwhile.
    pub async fn search(&self, needle: Needle) -> anyhow::Result<(Vec<MessageHit>, bool)> {
        self.read(move |conn| {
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
                let (user, source, text) = match serde_json::from_str(&body) {
                    Ok(ItemBody::User { text, route, .. }) => {
                        let author = route
                            .as_ref()
                            .is_none_or(|r| r.source.is_none() && r.wake_at.is_none());
                        (author, route.and_then(|r| r.source), text)
                    }
                    Ok(ItemBody::Agent { text, .. }) => (false, None, text),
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
                    source,
                    at: row.get::<_, i64>(3)? as u64,
                    excerpt,
                });
            }
            Ok((hits, false))
        })
        .await
    }
}

/// Shared by the live store and private archive staging databases.
pub(crate) fn schema(conn: &Connection) -> anyhow::Result<()> {
    crate::notebook::schema(conn)?;
    conn.execute_batch(
        "CREATE TABLE IF NOT EXISTS sessions (
                 id          TEXT PRIMARY KEY,
                 cli_session TEXT,
                 title       TEXT NOT NULL DEFAULT '',
                 seq         INTEGER NOT NULL DEFAULT 0,
                 usage_in    INTEGER NOT NULL DEFAULT 0,
                 usage_out   INTEGER NOT NULL DEFAULT 0,
                 queue       TEXT NOT NULL DEFAULT '[]',
                 side        TEXT NOT NULL DEFAULT 'null',
                 mark        TEXT,
                 origin      TEXT NOT NULL DEFAULT 'null'
             ) WITHOUT ROWID;
             CREATE TABLE IF NOT EXISTS review_points (
                 directory TEXT NOT NULL,
                 branch TEXT NOT NULL,
                 target TEXT NOT NULL,
                 head TEXT NOT NULL,
                 at INTEGER NOT NULL,
                 PRIMARY KEY (directory, branch)
             ) WITHOUT ROWID;
             CREATE TABLE IF NOT EXISTS asides (
                 session TEXT NOT NULL,
                 series TEXT NOT NULL,
                 number INTEGER NOT NULL,
                 exchange TEXT NOT NULL,
                 PRIMARY KEY (session,series,number)
             ) WITHOUT ROWID;
             CREATE TABLE IF NOT EXISTS rejected_threads (
                 source TEXT NOT NULL,
                 target TEXT NOT NULL,
                 PRIMARY KEY (source, target)
             ) WITHOUT ROWID;
             CREATE TABLE IF NOT EXISTS wake_receipts (
                 session TEXT NOT NULL,
                 id TEXT NOT NULL,
                 PRIMARY KEY (session, id)
             ) WITHOUT ROWID;
             CREATE TABLE IF NOT EXISTS withdrawn (
                 session TEXT NOT NULL,
                 id TEXT NOT NULL,
                 PRIMARY KEY (session, id)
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
             CREATE INDEX IF NOT EXISTS item_versions ON items (session, seq);
             CREATE TABLE IF NOT EXISTS awaiting_index (
                 id TEXT PRIMARY KEY
             ) WITHOUT ROWID;
             CREATE TABLE IF NOT EXISTS archive_identity (
                 id INTEGER PRIMARY KEY CHECK (id=1),
                 secret BLOB NOT NULL
             );
             INSERT OR IGNORE INTO archive_identity VALUES (1, randomblob(32));
             CREATE TABLE IF NOT EXISTS archive_receipts (
                 digest TEXT PRIMARY KEY,
                 required TEXT NOT NULL,
                 restoration TEXT
             );
             CREATE TABLE IF NOT EXISTS started (
                 cli_session TEXT PRIMARY KEY
             ) WITHOUT ROWID;",
    )?;
    // Expand a saved single question into the first exchange once.
    conn.execute_batch(
        "UPDATE sessions SET side=json_set(side,
        '$.series',lower(hex(randomblob(16))),'$.number',1,'$.at',0,'$.cwd','')
        WHERE side != 'null' AND json_type(side,'$.series') IS NULL;",
    )?;
    add_column(conn, "archive_receipts", "required TEXT")?;
    add_column(conn, "archive_receipts", "restoration TEXT")?;
    add_column(conn, "archive_receipts", "origin TEXT")?;
    add_column(conn, "archive_receipts", "layout TEXT")?;
    conn.execute_batch(
        "CREATE UNIQUE INDEX IF NOT EXISTS installation_roots ON archive_receipts(origin)",
    )?;
    drafts::schema(conn)?;
    add_column(conn, "sessions", "default_model TEXT")?;
    add_column(conn, "sessions", "checkpoint TEXT")?;
    add_column(conn, "sessions", "timeline TEXT NOT NULL DEFAULT '{}'")?;
    add_column(conn, "sessions", "wakes TEXT NOT NULL DEFAULT '[]'")?;
    add_column(conn, "sessions", "creation TEXT")?;
    conn.execute_batch(
        "CREATE INDEX IF NOT EXISTS agenda ON sessions(id) WHERE wakes != '[]' OR creation IS NOT NULL OR queue != '[]'",
    )?;
    add_column(conn, "items", "upload_ids TEXT")?;
    conn.execute_batch(
        "CREATE INDEX IF NOT EXISTS moved_files ON items(session) WHERE upload_ids IS NOT NULL",
    )?;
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

fn review_of(
    db: &Connection,
    directory: &str,
    branch: &str,
) -> anyhow::Result<Option<weft_proto::ReviewPoint>> {
    Ok(db
        .query_row(
            "SELECT target,head,at FROM review_points WHERE directory=?1 AND branch=?2",
            [directory, branch],
            |row| {
                Ok(weft_proto::ReviewPoint {
                    target: row.get(0)?,
                    head: row.get(1)?,
                    at: row.get::<_, i64>(2)? as u64,
                })
            },
        )
        .optional()?)
}

/// Applies queued writes, everything that is waiting in one transaction.
fn write_loop(mut conn: Connection, queue: mpsc::Receiver<Write>, uploads: Uploads) {
    let mut streaming = false;
    while let Ok(first) = queue.recv() {
        let mut batch = vec![first];
        batch.extend(queue.try_iter().take(4096));
        // A single committed action makes the entire transaction durable.
        let transient = batch
            .iter()
            .all(|write| matches!(write, Write::Save { commit: None, .. }));
        // Who hears how the batch went.
        let mut waiting = Vec::new();
        // Attached files of deleted sessions that no other session names.
        let mut orphans = HashSet::new();
        let result = (|| -> anyhow::Result<()> {
            if transient != streaming {
                conn.pragma_update(
                    None,
                    "synchronous",
                    if transient { "NORMAL" } else { "FULL" },
                )?;
                streaming = transient;
            }
            let mut tx =
                conn.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
            for write in batch {
                match write {
                    Write::Review { range, done } => {
                        let directory = &range.directory;
                        let latest = review_of(&tx, directory, &range.branch)?;
                        if latest != range.previous {
                            if latest
                                .is_some_and(|p| p.target == range.target && p.head == range.head)
                            {
                                waiting.push(done);
                            } else {
                                let _ = done.send(Err("review_changed".into()));
                            }
                            continue;
                        }
                        tx.execute(
                            "INSERT OR REPLACE INTO review_points(directory,branch,target,head,at) VALUES(?1,?2,?3,?4,?5)",
                            params![directory, range.branch, range.target, range.head, weft_proto::now_ms() as i64],
                        )?;
                        waiting.push(done);
                    }
                    Write::Note {
                        session,
                        change,
                        done,
                    } => {
                        // A stale note version must not roll back a live turn.
                        let save = tx.savepoint()?;
                        if let Err(error) =
                            crate::notebook::edit(&save, &session, &change, weft_proto::now_ms())
                        {
                            let _ = done.send(Err(error.to_string()));
                            continue;
                        }
                        save.commit()?;
                        waiting.push(done);
                    }
                    Write::Reserve { session, end, done } => {
                        waiting.push(done);
                        tx.prepare_cached(
                            "INSERT INTO sessions(id,seq) VALUES(?1,?2)
                             ON CONFLICT(id) DO UPDATE SET seq=max(sessions.seq,excluded.seq)",
                        )?
                        .execute(params![session, end as i64])?;
                    }
                    Write::Save {
                        session,
                        items,
                        commit,
                        done,
                    } => {
                        waiting.push(done);
                        for item in &items {
                            put_item(&tx, &session, item)?;
                        }
                        let Some(Commit {
                            meta,
                            consumed,
                            started,
                        }) = commit
                        else {
                            continue;
                        };
                        if let Some(meta) = meta {
                            put_meta(&tx, &session, &meta)?;
                        }
                        if let Some(id) = consumed {
                            drafts::consume(&tx, &session, &id)?;
                        }
                        if let Some(id) = started {
                            tx.execute(
                                "INSERT OR IGNORE INTO started (cli_session) VALUES (?1)",
                                [id],
                            )?;
                        }
                    }
                    Write::Commit {
                        session,
                        meta,
                        change,
                        done,
                    } => {
                        // A draft or paste can reuse the last copy of another
                        // session's file. Reject stale references independently
                        // of unrelated writers sharing this transaction.
                        let files: &[Attachment] = match &change {
                            Change::Draft => &meta.draft_files,
                            Change::Enqueue => {
                                meta.queue.last().map_or(&[][..], |q| &q.attachments)
                            }
                            Change::Start { item, .. } => match &item.body {
                                ItemBody::User { attachments, .. } => attachments,
                                _ => &[],
                            },
                            Change::Meta
                            | Change::Side(_)
                            | Change::Schedule(_)
                            | Change::Withdraw(_)
                            | Change::Cut { .. } => &[],
                        };
                        if let Err(reason) = uploads.check(files) {
                            let _ = done.send(Err(reason));
                            continue;
                        }
                        // A missed acknowledgment must never recreate a plan
                        // that another device has edited, cancelled or run.
                        if let Change::Schedule(key) = &change {
                            if tx.execute(
                                "INSERT OR IGNORE INTO wake_receipts VALUES (?1,?2)",
                                params![session, key],
                            )? == 0
                            {
                                let _ =
                                    done.send(Err("This wake changed. Refresh the list.".into()));
                                continue;
                            }
                        }
                        waiting.push(done);
                        if matches!(change, Change::Draft) {
                            tx.prepare_cached("INSERT OR IGNORE INTO sessions(id) VALUES (?1)")?
                                .execute([&session])?;
                            drafts::save(&tx, &session, &meta)?;
                            continue;
                        }
                        put_meta(&tx, &session, &meta)?;
                        match change {
                            Change::Meta
                            | Change::Draft
                            | Change::Enqueue
                            | Change::Schedule(_) => (),
                            Change::Side(previous) => {
                                if let Some(note) = previous {
                                    save_aside(&tx, &session, &note)?;
                                } else {
                                    tx.execute("DELETE FROM asides WHERE session=?1", [&session])?;
                                }
                            }
                            Change::Withdraw(id) => {
                                tx.execute(
                                    "INSERT OR IGNORE INTO withdrawn VALUES (?1, ?2)",
                                    params![session, id],
                                )?;
                            }
                            Change::Start {
                                item,
                                point,
                                answered,
                            } => {
                                if let Some(question) = answered {
                                    put_item(&tx, &session, &question)?;
                                }
                                put_item(&tx, &session, &item)?;
                                if let Some(point) = point {
                                    put_point(&tx, &session, item.ord, &point)?;
                                }
                            }
                            Change::Cut { len, reopened } => {
                                for item in reopened {
                                    put_item(&tx, &session, &item)?;
                                }
                                // Removing visible history cannot make an accepted
                                // peer delivery eligible for a second execution.
                                tx.execute(
                                    "INSERT OR IGNORE INTO withdrawn (session, id)
                                     SELECT session, id FROM items WHERE session=?1
                                     AND ord>=?2 AND id GLOB 'peer-*'",
                                    params![session, len as i64],
                                )?;
                                tx.execute(
                                    "DELETE FROM items WHERE session = ?1 AND ord >= ?2",
                                    params![session, len as i64],
                                )?;
                            }
                        }
                    }
                    Write::Listed(ids) => {
                        tx.execute(
                            "DELETE FROM awaiting_index WHERE id IN (SELECT value FROM json_each(?1))",
                            [serde_json::to_string(&ids)?],
                        )?;
                    }
                    Write::Delete {
                        session,
                        enrollment,
                        done,
                    } => {
                        // A stale purge must not race a machine restore that just
                        // installed these same ids on an otherwise empty machine.
                        if tx
                            .prepare_cached("SELECT 1 FROM awaiting_index WHERE id=?1")?
                            .exists([&session])?
                        {
                            let _ = done.send(Err("waiting for the restored index".into()));
                            continue;
                        }
                        if tx
                            .prepare_cached(
                                "SELECT 1 FROM sessions WHERE id=?1 AND creation IS NOT NULL
                              AND json_extract(creation,'$.enrollment') IS NOT ?2",
                            )?
                            .exists(params![session, &*enrollment])?
                        {
                            let _ = done.send(Err(
                                "pending thread belongs to a different enrollment".into(),
                            ));
                            continue;
                        }
                        // The source can be closed, recycled, or stop before it
                        // hears about rejection. Keep its receipt with the purge.
                        tx.execute(
                            "INSERT OR IGNORE INTO rejected_threads
                            SELECT source,id FROM (
                              SELECT id,json_extract(creation,'$.registration.source') AS source
                              FROM sessions WHERE id=?1 AND creation IS NOT NULL
                            ) WHERE source IN (SELECT id FROM sessions)",
                            [&session],
                        )?;
                        tx.execute("DELETE FROM rejected_threads WHERE source=?1", [&session])?;
                        waiting.push(done);
                        crate::notebook::remove(&tx, &session)?;
                        tx.execute("DELETE FROM asides WHERE session=?1", [&session])?;
                        orphans.extend(attachments(&tx, Some(&session))?);
                        tx.execute("DELETE FROM items WHERE session = ?1", [&session])?;
                        tx.execute("DELETE FROM withdrawn WHERE session = ?1", [&session])?;
                        tx.execute("DELETE FROM wake_receipts WHERE session = ?1", [&session])?;
                        tx.execute("DELETE FROM sessions WHERE id = ?1", [&session])?;
                    }
                    Write::Copy {
                        source,
                        target,
                        end,
                        changes,
                        meta,
                        done,
                    } => {
                        if tx
                            .prepare_cached("SELECT 1 FROM sessions WHERE id=?1")?
                            .exists([&target])?
                        {
                            let _ = done.send(Err("This thread already exists.".into()));
                            continue;
                        }
                        waiting.push(done);
                        tx.execute(
                            "INSERT INTO items (session, ord, seq, id, body, point, at, parent, upload_ids)
                             SELECT ?1, ord, seq, id,
                                    CASE WHEN body LIKE '{\"kind\":\"user\"%' AND instr(body,',\"references\":[')>0
                                      THEN json_remove(body,'$.references')
                                    WHEN body LIKE '{\"kind\":\"tool\"%' AND instr(body,',\"detail\":')>0
                                      THEN json_remove(body,'$.detail','$.output','$.agent_path','$.title','$.deferred_bytes')
                                    ELSE body END,
                                    point, at, parent, upload_ids
                             FROM items WHERE session = ?2 AND ord < ?3",
                            rusqlite::params![&target, &source, end as i64],
                        )?;
                        for item in changes {
                            put_item(&tx, &target, &item)?;
                        }
                        put_meta(&tx, &target, &meta)?;
                    }
                    Write::Import {
                        target,
                        items,
                        points,
                        meta,
                        done,
                    } => {
                        if let Some(id) = &meta.cli_session {
                            // Only a newly forked, verified ACP database is
                            // ever claimed. The terminal original stays free.
                            let inserted = tx.execute(
                                "INSERT OR IGNORE INTO started (cli_session)
                                 SELECT ?1 WHERE NOT EXISTS(SELECT 1 FROM sessions WHERE cli_session=?1)",
                                [id],
                            )?;
                            if inserted == 0 {
                                let _ = done.send(Err(
                                    "The CLI did not create an independent copy.".into(),
                                ));
                                continue;
                            }
                        }
                        waiting.push(done);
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
            if !orphans.is_empty() {
                // A later writer in the batch may have kept the file.
                let held = References::new(attachments(&tx, None)?);
                orphans.retain(|path| !held.contains(Path::new(path)));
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
pub(crate) fn attachments(
    conn: &Connection,
    session: Option<&str>,
) -> anyhow::Result<HashSet<String>> {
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
        "SELECT i.body FROM item_outline h CROSS JOIN items i USING(session,ord)
         WHERE {} h.kind IS NULL AND i.body {HOLDS}",
        of("h.session")
    );
    for body in rows(items)? {
        if let ItemBody::User { attachments, .. } = serde_json::from_str(&body)? {
            paths.extend(attachments.into_iter().map(|attachment| attachment.path));
        }
    }
    for draft in rows(format!(
        "SELECT draft_files FROM drafts WHERE {} draft_files != '[]'",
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
        let queue: Vec<Queued> = serde_json::from_str(&queue)?;
        let held = queue.into_iter().flat_map(|queued| queued.attachments);
        paths.extend(held.map(|attachment| attachment.path));
    }
    Ok(paths)
}

/// The statements below run for every item an agent makes, so SQLite
/// compiles each of them once and keeps it.
pub(crate) fn put_item(tx: &Transaction, session: &str, item: &Item) -> anyhow::Result<()> {
    let written = tx.prepare_cached(
        "INSERT INTO items (session, ord, seq, id, body, at, parent) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
         ON CONFLICT (session, ord) DO UPDATE SET seq = excluded.seq, body = excluded.body
         WHERE id = excluded.id",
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
    anyhow::ensure!(written == 1, "session item identity changed");
    if let ItemBody::Dispatch {
        status: weft_proto::SendStatus::Failed,
        formation: Some(_),
        thread,
        ..
    } = &item.body
    {
        tx.execute(
            "DELETE FROM rejected_threads WHERE source=?1 AND target=?2",
            [session, thread],
        )?;
    }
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

pub(crate) fn save_aside(db: &Connection, id: &str, side: &SideNote) -> anyhow::Result<()> {
    db.execute(
        "INSERT INTO asides(session, series, number, exchange) VALUES (?1, ?2, ?3, ?4)",
        params![id, side.series, side.number, serde_json::to_string(side)?],
    )?;
    Ok(())
}

pub(crate) fn put_meta(tx: &Transaction, session: &str, meta: &Meta) -> anyhow::Result<()> {
    tx.prepare_cached(
        "INSERT INTO sessions (id, cli_session, title, seq, usage_in, usage_out, queue, side, mark, origin,
                               usage_cached, default_model, checkpoint, timeline, wakes, creation)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16)
         ON CONFLICT (id) DO UPDATE SET cli_session = excluded.cli_session,
             title = excluded.title, seq = MAX(sessions.seq, excluded.seq),
             usage_in = excluded.usage_in, usage_out = excluded.usage_out,
             usage_cached = excluded.usage_cached, default_model = excluded.default_model,
             queue = excluded.queue, side = excluded.side,
             mark = excluded.mark, origin = excluded.origin, checkpoint=excluded.checkpoint, timeline=excluded.timeline,
             wakes=excluded.wakes, creation=excluded.creation",
    )?
    .execute(params![
            session,
            meta.cli_session,
            meta.title,
            meta.seq as i64,
            meta.usage.input as i64,
            meta.usage.output as i64,
            serde_json::to_string(&meta.queue)?,
            serde_json::to_string(&meta.side)?,
            meta.mark,
            serde_json::to_string(&meta.origin)?,
            meta.usage.cached as i64,
            meta.default_model,
            meta.checkpoint,
            serde_json::to_string(&meta.timeline)?,
            serde_json::to_string(&meta.wakes)?,
            meta.creation.as_ref().map(serde_json::to_string).transpose()?,
    ])?;
    drafts::save(tx, session, meta)
}

pub(crate) fn json_field<T: serde::de::DeserializeOwned>(
    row: &rusqlite::Row<'_>,
    column: usize,
) -> rusqlite::Result<T> {
    let text = row.get_ref(column)?.as_str()?;
    serde_json::from_str(text).map_err(|error| {
        rusqlite::Error::FromSqlConversionFailure(
            column,
            rusqlite::types::Type::Text,
            Box::new(error),
        )
    })
}

// A narrow projection lets a cold open skip payload pages. An expression
// index on a WITHOUT ROWID table still looks up every primary record in
// SQLite. Maintain this outline in the same transaction, including copies,
// imports and cuts. Pending operations and replies need the original body.
const HEAD: &str = "CASE WHEN json_valid(body) THEN CASE json_extract(body,'$.kind')
    WHEN 'agent' THEN CASE WHEN json_extract(body,'$.done') THEN 'agent' END
    WHEN 'thought' THEN CASE WHEN json_extract(body,'$.done') THEN 'thought' END
    WHEN 'tool' THEN CASE WHEN json_extract(body,'$.status') IN ('done','failed','inactive') THEN 'tool' END
    WHEN 'user' THEN CASE WHEN NOT coalesce(json_extract(body,'$.active'),0)
        AND json_extract(body,'$.reply_to') IS NULL AND json_extract(body,'$.route') IS NULL
        AND coalesce(json_array_length(body,'$.attachments'),0)=0
        AND coalesce(json_array_length(body,'$.references'),0)=0
        THEN 'user' END
    END END";

// NULL skips a row. An empty string points at a bounded original. Only
// unusually large replies need a stored excerpt, never a shortened prompt.
const PREVIEW: &str = "CASE WHEN parent IS NULL AND json_valid(body) THEN CASE
    WHEN json_extract(body,'$.kind') IN ('agent','notice') THEN
        CASE WHEN octet_length(body) <= 65536 THEN ''
             ELSE json_set(body, '$.text', substr(json_extract(body,'$.text'),1,1400) || '…') END
    WHEN octet_length(body) <= 7168 AND json_extract(body,'$.kind') IN ('user','dispatch') THEN ''
    END END";

fn heads(conn: &mut Connection) -> anyhow::Result<()> {
    if conn.table_exists(None, "item_outline")? {
        return Ok(());
    }
    let tx = conn.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
    tx.execute_batch(&format!(
        "CREATE TABLE item_outline (
            session TEXT NOT NULL, ord INTEGER NOT NULL, id TEXT NOT NULL,
            seq INTEGER NOT NULL, at INTEGER NOT NULL, parent TEXT, point TEXT,
            kind TEXT, preview TEXT, PRIMARY KEY(session,ord)
         ) WITHOUT ROWID;
         INSERT INTO item_outline SELECT session,ord,id,seq,at,parent,point,{HEAD},{PREVIEW} FROM items;
         CREATE INDEX recent_messages ON item_outline(session,ord) WHERE preview IS NOT NULL;
         CREATE TRIGGER outline_delete AFTER DELETE ON items BEGIN
            DELETE FROM item_outline WHERE session=old.session AND ord=old.ord;
         END;
         CREATE TRIGGER outline_point AFTER UPDATE OF point ON items BEGIN
            UPDATE item_outline SET point=new.point WHERE session=new.session AND ord=new.ord;
         END;"
    ))?;
    let kind = HEAD.replace("body", "new.body");
    let preview = PREVIEW
        .replace("body", "new.body")
        .replace("parent", "new.parent");
    for (op, event) in [("insert", "INSERT"), ("update", "UPDATE OF seq,body")] {
        tx.execute_batch(&format!(
            "CREATE TRIGGER outline_{op} AFTER {event} ON items BEGIN
                 INSERT INTO item_outline VALUES
                    (new.session,new.ord,new.id,new.seq,new.at,new.parent,new.point,{kind},{preview})
                 ON CONFLICT(session,ord) DO UPDATE SET seq=new.seq, point=new.point,
                    kind=excluded.kind, preview=excluded.preview;
             END;"
        ))?;
    }
    tx.commit()?;
    Ok(())
}

// These stand-ins are private to Session. History streams use the
// original rows. Any later mutation first restores the exact version.
fn head(kind: &str) -> ItemBody {
    let text = String::new();
    match kind {
        "agent" => ItemBody::Agent { text, done: true },
        "thought" => ItemBody::Thought { text, done: true },
        "user" => ItemBody::User {
            text,
            attachments: Vec::new(),
            active: false,
            route: None,
            references: None,
            reply_to: None,
            stats: None,
        },
        "tool" => ItemBody::Tool {
            tool: weft_proto::ToolKind::Other,
            label: text,
            status: weft_proto::ToolStatus::Inactive,
            diffs: Vec::new(),
            agent: None,
            task: None,
        },
        _ => unreachable!(),
    }
}

pub(crate) fn load_session(
    conn: &Connection,
    session: &str,
) -> anyhow::Result<(Meta, Vec<Item>, Points)> {
    read_session(conn, session, None)
}

fn read_session(
    conn: &Connection,
    session: &str,
    mut parked: Option<&mut HashSet<usize>>,
) -> anyhow::Result<(Meta, Vec<Item>, Points)> {
    let meta = conn
        .query_row(
            "SELECT cli_session,title,seq,usage_in,usage_out,queue,coalesce(draft,''),side,mark,origin,
                    usage_cached,default_model,coalesce(draft_files,'[]'),coalesce(draft_origin,''),
                    checkpoint,timeline,wakes,creation FROM sessions LEFT JOIN drafts USING(id) WHERE id=?1",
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
                    queue: json_field(row, 5)?,
                    draft: row.get(6)?,
                    draft_origin: row.get(13)?,
                    checkpoint: row.get(14)?,
                    timeline: json_field(row, 15)?,
                    wakes: json_field(row, 16)?,
                    creation: if row.get_ref(17)?.data_type() == rusqlite::types::Type::Null {
                        None
                    } else {
                        Some(json_field(row, 17)?)
                    },
                    draft_files: json_field(row, 12)?,
                    side: json_field(row, 7)?,
                    mark: row.get(8)?,
                    origin: json_field(row, 9)?,
                })
            },
        )
        .or_else(|err| match err {
            rusqlite::Error::QueryReturnedNoRows => Ok(Meta::default()),
            other => Err(other),
        })?;
    let sql = if parked.is_some() {
        "SELECT id,ord,seq,kind,point,at,parent FROM item_outline WHERE session=?1 ORDER BY ord"
    } else {
        "SELECT id,ord,seq,body,point,at,parent FROM items WHERE session=?1 ORDER BY ord"
    };
    let mut full = conn.prepare("SELECT body FROM items WHERE session=?1 AND ord=?2")?;
    let mut stmt = conn.prepare(sql)?;
    let rows = stmt.query_map([&session], |row| {
        Ok((
            row.get::<_, String>(0)?,
            row.get::<_, i64>(1)? as u64,
            row.get::<_, i64>(2)? as u64,
            row.get::<_, Option<String>>(3)?,
            row.get::<_, Option<String>>(4)?,
            row.get::<_, i64>(5)? as u64,
            row.get::<_, Option<String>>(6)?,
        ))
    })?;
    let (mut items, mut points) = (Vec::new(), Points::new());
    for row in rows {
        let (id, ord, seq, body, point, at, parent) = row?;
        anyhow::ensure!(
            ord == items.len() as u64,
            "gap in session history at {}",
            items.len()
        );
        if let Some(point) = point {
            points.insert(ord, serde_json::from_str(&point)?);
        }
        let body = match (parked.as_deref_mut(), body) {
            (Some(parked), Some(kind)) => {
                parked.insert(items.len());
                head(&kind)
            }
            (_, Some(body)) => serde_json::from_str(&body)?,
            (_, None) => full.query_row(params![session, ord as i64], |row| json_field(row, 0))?,
        };
        let mut item = Item {
            id,
            ord,
            seq,
            at,
            parent,
            body,
        };
        if let Some(parked) = parked.as_deref_mut() {
            if crate::session::park(&mut item) {
                parked.insert(items.len());
            }
        }
        items.push(item);
    }
    Ok((meta, items, points))
}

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

mod checkpoint;
mod cuts;
mod drafts;
mod forks;
mod history;
mod maintenance;
pub(crate) mod messages;
mod outline;
mod receipts;
mod recovery;
mod related;
mod resident;
mod search;
mod text;
mod trimming;
mod upload_refs;
mod usage;
mod writer;

pub use forks::Target;
pub use history::History;
pub(crate) use maintenance::pending_history;
pub use resident::Resident;
pub(crate) use text::{long_excerpt, Streams};
#[cfg(test)]
pub(crate) use upload_refs::attachments;
use writer::{write_loop, Write};

use std::collections::{BTreeMap, HashMap, HashSet, VecDeque};
use std::path::{Path, PathBuf};
use std::sync::{mpsc, Arc};

use rusqlite::{params, Connection, OpenFlags, OptionalExtension, Transaction};
use tokio::sync::oneshot;
use weft_proto::{Attachment, Item, ItemBody, Queued, SideNote, Usage};

use crate::agent::Origin;
use crate::uploads::Uploads;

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
    pub through: u64,
    pub items: Resident,
    pub receipts: Vec<(usize, weft_proto::SendStatus)>,
}

pub enum Change {
    SaveStash(String),
    RemoveStash(String),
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
        retire: Vec<String>,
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

type Ack = oneshot::Sender<Result<(), String>>;

#[derive(Clone)]
pub struct Store {
    /// The local device fingerprint changes on every new enrollment.
    pub enrollment: Arc<str>,
    pub agenda: tokio::sync::broadcast::Sender<Option<String>>,
    writes: mpsc::Sender<Write>,
    usage: Arc<tokio::sync::Semaphore>,
    text_pages: Arc<tokio::sync::Mutex<VecDeque<text::Window>>>,
    // Only for single ID seeks. Never hold a snapshot between events.
    positions: Arc<tokio::sync::Mutex<Connection>>,
    /// Where the database is, for a reader that takes its time.
    path: Arc<PathBuf>,
}

// Carry the connection's query permit through Node into blocking reads.
// Aborting the request drops its future but cannot stop a running closure.
tokio::task_local! {
    pub(crate) static QUERY_PERMIT: Arc<tokio::sync::OwnedSemaphorePermit>;
}

pub(crate) struct Read(Arc<oneshot::Sender<()>>);

impl Read {
    pub(crate) fn check(&self) -> anyhow::Result<()> {
        anyhow::ensure!(!self.0.is_closed(), "read cancelled");
        Ok(())
    }

    fn interrupt_on_cancel(&self, conn: &mut Connection) -> anyhow::Result<()> {
        let request = self.0.clone();
        conn.progress_handler(1000, Some(move || request.is_closed()))?;
        Ok(())
    }
}

pub(crate) async fn blocking_read<T: Send + 'static>(
    job: impl FnOnce(&Read) -> anyhow::Result<T> + Send + 'static,
) -> anyhow::Result<T> {
    let permit = QUERY_PERMIT.try_with(Arc::clone).ok();
    let (request, _receiver) = oneshot::channel();
    tokio::task::spawn_blocking(move || {
        let _permit = permit;
        let request = Read(Arc::new(request));
        request.check()?;
        job(&request)
    })
    .await?
}

// Without the partial index SQLite can walk every item in ordinal order
// to check upload_ids before the first prompt of a resumed run.
const MOVED_FILES: &str = "SELECT upload_ids, json_extract(body, '$.attachments')
    FROM items INDEXED BY moved_files WHERE session=?1 AND upload_ids IS NOT NULL
    AND NOT EXISTS (SELECT 1 FROM pending_history WHERE target=?1) ORDER BY ord";

impl Store {
    /// Opens the database at `path`. Files in `uploads` that have waited
    /// too long for a message are removed on the way.
    pub fn open(path: &Path, uploads: Uploads, room: &str) -> anyhow::Result<Self> {
        let mut conn = Connection::open(path)?;
        // Startup recovery has no foreground clients. Let SQLite's default
        // auto-checkpoint keep even a multi-gigabyte rollback bounded.
        initialize(&mut conn)?;
        forks::recover(&mut conn)?;
        trimming::recover(&mut conn)?;
        let pacer = checkpoint::start(&mut conn, path)?;
        crate::agenda::bind(&mut conn, room)?;
        // An import publishes in a short transaction on another connection.
        // Give it time to commit, but report a stuck writer to the session.
        conn.busy_timeout(std::time::Duration::from_secs(30))?;
        if let Err(error) = upload_refs::sweep(&conn, &uploads) {
            tracing::warn!("skipping upload cleanup: {error}");
        }
        let (writes, queue) = mpsc::channel();
        let database = path.to_owned();
        std::thread::Builder::new()
            .name("weftd-store".to_string())
            .spawn(move || write_loop(conn, queue, uploads, &database, pacer))?;
        Ok(Self {
            enrollment: room.into(),
            agenda: tokio::sync::broadcast::channel(128).0,
            writes,
            usage: Arc::new(tokio::sync::Semaphore::new(1)),
            text_pages: Arc::default(),
            positions: Arc::new(tokio::sync::Mutex::new(Connection::open_with_flags(
                path,
                OpenFlags::SQLITE_OPEN_READ_ONLY,
            )?)),
            path: Arc::new(path.to_path_buf()),
        })
    }

    fn write(
        &self,
        make: impl FnOnce(Ack) -> Write,
    ) -> impl std::future::Future<Output = Result<(), String>> + 'static {
        let (done, result) = oneshot::channel();
        let _ = self.writes.send(make(done));
        async move {
            result
                .await
                .map_err(|_| "session storage stopped".to_string())?
        }
    }

    pub(crate) async fn retired_links(&self) -> anyhow::Result<Vec<String>> {
        self.read(|db| {
            let mut rows = db.prepare("SELECT scope FROM retired_links")?;
            let scopes = rows.query_map([], |r| r.get(0))?;
            Ok(scopes.collect::<rusqlite::Result<_>>()?)
        })
        .await
    }

    pub(crate) fn forget_links(&self, scopes: Vec<String>) {
        let _ = self.writes.send(Write::LinksRetired(scopes));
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
            let _ = self
                .writes
                .send(Write::Listed(self.enrollment.clone(), sessions));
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
            rejected: None,
            done,
        })
    }

    /// A late refusal cannot purge a listed, restored or reused thread.
    pub fn reject_copy(&self, session: String, request_id: String) {
        let _ = self.writes.send(Write::Delete {
            session,
            enrollment: self.enrollment.clone(),
            rejected: Some(request_id),
            done: oneshot::channel().0,
        });
    }

    pub async fn unlisted(&self) -> anyhow::Result<Vec<(String, String)>> {
        let enrollment = self.enrollment.clone();
        self.read(move |db| {
            let mut query =
                db.prepare("SELECT target,request FROM unlisted_copies WHERE enrollment=?1")?;
            let rows = query.query_map([&*enrollment], |r| Ok((r.get(0)?, r.get(1)?)))?;
            Ok(rows.collect::<rusqlite::Result<_>>()?)
        })
        .await
    }

    /// Stores a new session `target` with the items `source` has on disk
    /// and their points, `changes` applied to them, and `meta`. `done` hears how it
    /// went once it is on disk, so a load that follows finds all of it.
    pub fn copy(
        &self,
        source: &str,
        target: Target,
        end: u64,
        changes: Vec<Item>,
        meta: Meta,
        done: oneshot::Sender<Result<(), String>>,
    ) {
        let _ = self.writes.send(Write::Copy(forks::Request {
            source: forks::Source::Thread(source.to_owned()),
            target,
            end,
            changes,
            meta,
            done,
        }));
    }

    /// Stores a new session `target` made of `items`, with `points` for
    /// its messages and `meta`. `done` hears how it went once it is on disk.
    pub fn import(
        &self,
        target: Target,
        items: Vec<Item>,
        points: Points,
        meta: Meta,
        done: oneshot::Sender<Result<(), String>>,
    ) {
        let _ = self.writes.send(Write::Copy(forks::Request {
            source: forks::Source::Native(points),
            target,
            end: 0,
            changes: items,
            meta,
            done,
        }));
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
            let mut stmt = db.prepare(MOVED_FILES)?;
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
            let mut stmt = conn.prepare("SELECT id, timeline FROM sessions")?;
            let rows = stmt.query_map([], |row| Ok((row.get(0)?, json_field(row, 1)?)))?;
            Ok(rows.collect::<rusqlite::Result<_>>()?)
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
        self.read_with_cancel(move |conn, _| job(conn)).await
    }

    async fn read_with_cancel<T: Send + 'static>(
        &self,
        job: impl FnOnce(Connection, &Read) -> anyhow::Result<T> + Send + 'static,
    ) -> anyhow::Result<T> {
        let path = self.path.clone();
        blocking_read(move |request| {
            let conn = Connection::open_with_flags(&*path, OpenFlags::SQLITE_OPEN_READ_ONLY)?;
            conn.execute_batch("BEGIN")?;
            job(conn, request)
        })
        .await
    }

    /// A killed daemon can leave active turns even in archived threads.
    /// Only open rows need their payload read before making a snapshot.
    pub async fn unfinished(&self, ids: Vec<String>) -> anyhow::Result<Vec<String>> {
        self.read(move |db| {
            let mut stmt = db.prepare(&format!(
                "SELECT DISTINCT h.session FROM item_outline h INDEXED BY recovery_items CROSS JOIN items i USING(session,ord)
                 WHERE h.session IN (SELECT value FROM json_each(?1)) AND {}
                 AND h.session NOT IN (SELECT target FROM pending_history)
                 AND json_extract(i.body,'$.kind')='user' AND json_extract(i.body,'$.active')",
                outline::RECOVER
            ))?;
            let rows = stmt.query_map([serde_json::to_string(&ids)?], |row| row.get(0))?;
            Ok(rows.collect::<rusqlite::Result<_>>()?)
        })
        .await
    }

    /// Restore a bounded tail plus the rows needed to resume work.
    pub async fn load(&self, session: &str) -> anyhow::Result<Loaded> {
        // Subscription tasks are independent of the file/request windows.
        // Charge even a cancelled cold load until its blocking work returns.
        static READERS: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(3);
        let permit = READERS.acquire().await?;
        let session = session.to_string();
        self.read_with_cancel(move |mut conn, request| {
            let _permit = permit;
            request.interrupt_on_cancel(&mut conn)?;
            let meta = read_meta(&conn, &session)?;
            let (items, through) = resident::load(&conn, &session, &meta)?;
            Ok(Loaded {
                receipts: receipts::reconcile(&conn, &session, &items)?,
                through,
                meta,
                items,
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
                "SELECT body FROM items WHERE session=?1 AND ord=?2 AND id=?3 AND seq=?4
                 AND NOT EXISTS (SELECT 1 FROM pending_history WHERE target=?1)",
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
                 AND NOT EXISTS (SELECT 1 FROM pending_history WHERE target=?1)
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
}

// Reject incompatible stores before enabling WAL, recovering writes or sweeping uploads.
fn initialize(db: &mut Connection) -> anyhow::Result<()> {
    let empty = !db
        .prepare("SELECT 1 FROM sqlite_schema WHERE name NOT GLOB 'sqlite_*'")?
        .exists([])?;
    if !empty {
        use anyhow::Context;
        let tx = db.transaction()?;
        validate_schema(&tx).context("unsupported or incomplete Weft database")?;
        discard_notebook(&tx)?;
        tx.commit()?;
    }
    weft_common::configure_database(db)?;
    if empty {
        let tx = db.transaction()?;
        schema(&tx)?;
        outline::schema(&tx)?;
        usage::schema(&tx)?;
        forks::exclude_inherited_usage(&tx)?;
        // These receipts belong to this installation and stay out of history copies.
        tx.execute_batch(
            "CREATE TABLE retired_links(scope TEXT PRIMARY KEY) WITHOUT ROWID;
             CREATE TABLE released_uploads(path TEXT PRIMARY KEY) WITHOUT ROWID;
             CREATE TABLE schedule_owner(room TEXT PRIMARY KEY);",
        )?;
        drafts::stash_schema(&tx)?;
        tx.commit()?;
    }
    text::track_messages(db)?;
    // Check attachment ownership even on a warm open, before resuming a purge.
    upload_refs::install(db)
}

fn validate_schema(db: &Connection) -> anyhow::Result<()> {
    // Check the schema without scanning the transcript.
    for query in [
        "SELECT id,cli_session,title,seq,usage_in,usage_out,queue,side,mark,origin,
            default_model,checkpoint,timeline,wakes,creation,usage_cached FROM sessions",
        "SELECT id,draft,draft_files,draft_origin FROM drafts",
        "SELECT scope FROM retired_links",
        "SELECT path FROM released_uploads",
        "SELECT room FROM schedule_owner",
        "SELECT slot,session,key,at,text,files FROM stashes",
        "SELECT session,ord,seq,id,body,point,upload_ids,at,parent FROM items",
        "SELECT session,ord,id,seq,at,parent,point,kind,preview,parts,octets,activity FROM item_outline",
        "SELECT session,rows FROM thread_counts",
        "SELECT session,ord,nonce FROM text_revisions",
        "SELECT session,ord,at,elapsed,context,cached,output FROM usage_turns",
        "SELECT session,ord,at,elapsed,context,cached,output FROM usage_source",
        "SELECT digest,required,restoration,origin,layout FROM archive_receipts",
        "SELECT target,token,source,boundary,operation FROM pending_history",
        "SELECT target,request,enrollment FROM unlisted_copies",
        "SELECT directory,branch,target,head,at FROM review_points",
        "SELECT session,series,number,exchange FROM asides",
        "SELECT source,target FROM rejected_threads",
        "SELECT session,id FROM wake_receipts",
        "SELECT session,id FROM withdrawn",
        "SELECT id FROM awaiting_index",
        "SELECT cli_session FROM started",
    ] {
        db.prepare(query)?;
    }
    anyhow::ensure!(
        db.prepare("SELECT 1 FROM archive_identity WHERE id=1 AND length(secret)=32")?
            .exists([])?,
        "missing archive identity"
    );
    // A completed store can still contain empty progress tables. A pending
    // page means the outline or usage totals cannot be trusted.
    for table in ["pending_panels", "usage_cursor"] {
        if db.table_exists(None, table)? {
            anyhow::ensure!(
                !db.prepare(&format!("SELECT 1 FROM {table}"))?.exists([])?,
                "unfinished index"
            );
        }
    }
    let mut present = db.prepare("SELECT 1 FROM sqlite_schema WHERE type=?1 AND name=?2")?;
    for (kind, names) in [
        ("index", "item_versions installation_roots agenda moved_files recent_messages message_position
         related_items session_rows completed_replies turn_starts recovery_items linked_items prompt_items
         search_messages usage_dates usage_forks active_stashes"),
        ("trigger", "reserve_fork_target preserve_fork_UPDATE preserve_fork_DELETE delete_draft
         outline_insert outline_update outline_delete outline_point count_insert count_delete
         text_insert text_update text_delete usage_delete usage_cut usage_insert usage_update skip_inherited_usage delete_stashes"),
    ] {
        for name in names.split_whitespace() {
            anyhow::ensure!(present.exists((kind, name))?, "missing {kind} {name}");
        }
    }
    // Only pending registrations need a selection. Never infer one from a past run.
    let mut pending =
        db.prepare("SELECT creation FROM sessions INDEXED BY agenda WHERE creation IS NOT NULL")?;
    let mut rows = pending.query([])?;
    while let Some(row) = rows.next()? {
        json_field::<crate::agenda::Creation>(row, 0)?;
    }
    Ok(())
}

// Match both original definitions before deleting anything. A partial pair
// or a table that merely shares the name is not a known Weft store.
const RETIRED_NOTEBOOK: &str = "CREATE TABLE notes (
            session TEXT PRIMARY KEY, version INTEGER NOT NULL, at INTEGER NOT NULL,
            title TEXT NOT NULL, projects TEXT NOT NULL, body TEXT NOT NULL
         ) WITHOUT ROWID;
         CREATE TABLE note_edits (
            session TEXT NOT NULL, version INTEGER NOT NULL, at INTEGER NOT NULL,
            start INTEGER NOT NULL, removed INTEGER NOT NULL, inserted TEXT NOT NULL,
            source TEXT, PRIMARY KEY(session,version)
         ) WITHOUT ROWID";

fn discard_notebook(tx: &Transaction) -> anyhow::Result<()> {
    let definitions: Option<String> = tx.query_row(
        "SELECT group_concat(sql, '; ') FROM (
            SELECT sql FROM sqlite_schema WHERE name IN ('notes','note_edits') ORDER BY name DESC
         )",
        [],
        |row| row.get(0),
    )?;
    let Some(sql) = definitions else {
        return Ok(());
    };
    anyhow::ensure!(
        sql.split_whitespace()
            .eq(RETIRED_NOTEBOOK.split_whitespace()),
        "unsupported or incomplete notebook schema"
    );
    tx.execute_batch("DROP TABLE note_edits; DROP TABLE notes;")?;
    Ok(())
}

/// Shared by new live stores and private archive staging databases.
pub(crate) fn schema(conn: &Connection) -> anyhow::Result<()> {
    conn.execute_batch(
        "CREATE TABLE sessions (
                 id          TEXT PRIMARY KEY,
                 cli_session TEXT,
                 title       TEXT NOT NULL DEFAULT '',
                 seq         INTEGER NOT NULL DEFAULT 0,
                 usage_in    INTEGER NOT NULL DEFAULT 0,
                 usage_out   INTEGER NOT NULL DEFAULT 0,
                 queue       TEXT NOT NULL DEFAULT '[]',
                 side        TEXT NOT NULL DEFAULT 'null',
                 mark        TEXT,
                 origin      TEXT NOT NULL DEFAULT 'null',
                 default_model TEXT,
                 checkpoint  TEXT,
                 timeline    TEXT NOT NULL DEFAULT '{}',
                 wakes       TEXT NOT NULL DEFAULT '[]',
                 creation    TEXT,
                 usage_cached INTEGER NOT NULL DEFAULT 0
             ) WITHOUT ROWID;
             CREATE TABLE review_points (
                 directory TEXT NOT NULL,
                 branch TEXT NOT NULL,
                 target TEXT NOT NULL,
                 head TEXT NOT NULL,
                 at INTEGER NOT NULL,
                 PRIMARY KEY (directory, branch)
             ) WITHOUT ROWID;
             CREATE TABLE asides (
                 session TEXT NOT NULL,
                 series TEXT NOT NULL,
                 number INTEGER NOT NULL,
                 exchange TEXT NOT NULL,
                 PRIMARY KEY (session,series,number)
             ) WITHOUT ROWID;
             CREATE TABLE rejected_threads (
                 source TEXT NOT NULL,
                 target TEXT NOT NULL,
                 PRIMARY KEY (source, target)
             ) WITHOUT ROWID;
             CREATE TABLE wake_receipts (
                 session TEXT NOT NULL,
                 id TEXT NOT NULL,
                 PRIMARY KEY (session, id)
             ) WITHOUT ROWID;
             CREATE TABLE withdrawn (
                 session TEXT NOT NULL,
                 id TEXT NOT NULL,
                 PRIMARY KEY (session, id)
             ) WITHOUT ROWID;
             CREATE TABLE items (
                 session TEXT NOT NULL,
                 ord     INTEGER NOT NULL,
                 seq     INTEGER NOT NULL,
                 id      TEXT NOT NULL,
                 body    TEXT NOT NULL,
                 point   TEXT,
                 upload_ids TEXT,
                 at      INTEGER NOT NULL DEFAULT 0,
                 parent  TEXT,
                 PRIMARY KEY (session, ord)
             ) WITHOUT ROWID;
             CREATE INDEX item_versions ON items (session, seq);
             CREATE TABLE pending_history (
                 target TEXT PRIMARY KEY, token TEXT NOT NULL, source TEXT, boundary INTEGER,
                 operation TEXT NOT NULL DEFAULT 'fork' CHECK(operation IN ('fork','import','rewind','purge'))
             ) WITHOUT ROWID;
             CREATE TRIGGER reserve_fork_target BEFORE INSERT ON sessions
             WHEN EXISTS(SELECT 1 FROM pending_history WHERE target=new.id) BEGIN
                 SELECT raise(ABORT,'thread history update in progress');
             END;
             CREATE TABLE unlisted_copies (
                 target TEXT PRIMARY KEY, request TEXT NOT NULL, enrollment TEXT NOT NULL
             ) WITHOUT ROWID;
             CREATE TABLE awaiting_index (
                 id TEXT PRIMARY KEY
             ) WITHOUT ROWID;
             CREATE TABLE archive_identity (
                 id INTEGER PRIMARY KEY CHECK (id=1),
                 secret BLOB NOT NULL
             );
             INSERT INTO archive_identity VALUES (1, randomblob(32));
             CREATE TABLE archive_receipts (
                 digest TEXT PRIMARY KEY,
                 required TEXT NOT NULL,
                 restoration TEXT,
                 origin TEXT,
                 layout TEXT
             );
             CREATE TABLE started (
                 cli_session TEXT PRIMARY KEY
             ) WITHOUT ROWID;
             CREATE UNIQUE INDEX installation_roots ON archive_receipts(origin);
             CREATE INDEX agenda ON sessions(id)
                 WHERE wakes != '[]' OR creation IS NOT NULL OR queue != '[]';
             CREATE INDEX moved_files ON items(session) WHERE upload_ids IS NOT NULL;",
    )?;
    drafts::schema(conn)?;
    forks::preserve_changes(conn)?;
    Ok(())
}

#[test]
fn reopen_removes_only_the_recognized_notebook() -> anyhow::Result<()> {
    let mut db = Connection::open_in_memory()?;
    initialize(&mut db)?;
    assert!(!db.table_exists(None, "notes")? && !db.table_exists(None, "note_edits")?);
    db.execute_batch(RETIRED_NOTEBOOK)?;
    db.execute_batch(
        "INSERT INTO sessions(id,title) VALUES('s','keep');
         INSERT INTO drafts VALUES('s','draft','[]','revision');
         INSERT INTO notes VALUES('s',1,0,'old','[]','old');
         INSERT INTO note_edits VALUES('s',1,0,0,0,'old',NULL);",
    )?;
    initialize(&mut db)?;
    initialize(&mut db)?;
    assert!(!db.table_exists(None, "notes")? && !db.table_exists(None, "note_edits")?);
    assert!(db
        .prepare(
            "SELECT 1 FROM sessions JOIN drafts USING(id) WHERE title='keep' AND draft='draft'"
        )?
        .exists([])?);
    Ok(())
}

#[test]
fn unknown_notebook_layout_is_left_intact() -> anyhow::Result<()> {
    for change in [
        "DROP TABLE note_edits",
        "ALTER TABLE note_edits ADD COLUMN extra TEXT",
        "DROP INDEX turn_starts",
    ] {
        let mut db = Connection::open_in_memory()?;
        initialize(&mut db)?;
        db.execute_batch(RETIRED_NOTEBOOK)?;
        db.execute_batch("INSERT INTO notes VALUES('s',1,0,'sample','[]','keep')")?;
        db.execute_batch(change)?;
        assert!(initialize(&mut db).is_err());
        assert!(db
            .prepare("SELECT 1 FROM notes WHERE body='keep'")?
            .exists([])?);
    }
    Ok(())
}

#[test]
fn unsupported_creation_stops_startup_without_rewriting_the_instruction() -> anyhow::Result<()> {
    let mut db = Connection::open_in_memory()?;
    initialize(&mut db)?;
    let old = serde_json::json!({
        "enrollment":"test", "prompt":"Keep me","preset_id":"old",
        "directory":{"path":"/fixture","node":[1,2],"created":1},"root":"/fixture",
        "registration":{"id":"s","retire":false,"source":"parent","run_id":"run","archive_seen":1,
                        "project_id":"p","fork":false,"cwd":"/fixture","worktree":null}
    });
    db.execute(
        "INSERT INTO sessions(id,creation) VALUES('s',?1)",
        [old.to_string()],
    )?;
    let before = db.total_changes();
    assert!(initialize(&mut db).is_err());
    assert_eq!(db.total_changes(), before);
    let saved: String = db.query_row("SELECT creation FROM sessions WHERE id='s'", [], |row| {
        row.get(0)
    })?;
    assert_eq!(saved, old.to_string());
    Ok(())
}

#[test]
fn unrelated_schema_is_left_untouched() -> anyhow::Result<()> {
    let dir = tempfile::tempdir_in(".")?;
    let path = dir.path().join("other.db");
    let db = Connection::open(&path)?;
    db.execute_batch("CREATE TABLE sessions (id TEXT); INSERT INTO sessions VALUES ('s');")?;
    drop(db);
    let before = std::fs::read(&path)?;
    assert!(Store::open(&path, Uploads::new(dir.path().join("uploads")), "test").is_err());
    assert_eq!(std::fs::read(&path)?, before);
    Ok(())
}

#[test]
fn incomplete_indexes_stop_startup_before_recovery() -> anyhow::Result<()> {
    for change in [
        "DROP TABLE retired_links",
        "DROP TABLE released_uploads",
        "DROP TABLE schedule_owner",
        "DROP TABLE stashes",
        "DROP INDEX active_stashes",
        "DROP TRIGGER delete_stashes",
        "DROP TABLE usage_turns",
        "DROP INDEX turn_starts",
        "DROP TRIGGER outline_insert",
        "DROP TABLE thread_counts",
        "DELETE FROM archive_identity",
        "INSERT INTO pending_panels VALUES ('s', 0)",
        "INSERT INTO usage_cursor VALUES ('s', 0)",
    ] {
        let mut db = Connection::open_in_memory()?;
        initialize(&mut db)?;
        db.execute_batch(
            "CREATE TABLE pending_panels(session TEXT PRIMARY KEY, last INTEGER);
             CREATE TABLE usage_cursor(session TEXT, ord INTEGER);
             INSERT INTO sessions(id) VALUES('s');
             INSERT INTO drafts VALUES('s','draft','[]','revision');",
        )?;
        // A completed store may retain empty cursor tables.
        initialize(&mut db)?;
        db.execute_batch(change)?;
        let before = db.total_changes();
        assert!(initialize(&mut db).is_err(), "{change}");
        assert_eq!(db.total_changes(), before);
        assert!(db
            .prepare("SELECT 1 FROM drafts WHERE draft='draft'")?
            .exists([])?);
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

/// The statements below run for every item an agent makes, so SQLite
/// compiles each of them once and keeps it.
pub(crate) fn put_item(tx: &Transaction, session: &str, item: &Item) -> anyhow::Result<()> {
    anyhow::ensure!(
        item.source_bytes.is_none(),
        "cannot store a message excerpt"
    );
    let body = serde_json::to_string(&item.body)?;
    outline::prepare_prose(tx, session, item, body.len())?;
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
        body,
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

#[cfg(test)]
pub(crate) fn load_session(
    conn: &Connection,
    session: &str,
) -> anyhow::Result<(Meta, Vec<Item>, Points)> {
    let meta = read_meta(conn, session)?;
    let mut items = Vec::new();
    let mut points = Points::new();
    let mut stmt = conn.prepare(
        "SELECT id,ord,seq,body,point,at,parent FROM items WHERE session=?1 ORDER BY ord",
    )?;
    let mut rows = stmt.query([session])?;
    while let Some(r) = rows.next()? {
        let ord = r.get::<_, i64>(1)? as u64;
        anyhow::ensure!(ord == items.len() as u64, "gap in session history");
        if let Some(point) = r.get::<_, Option<String>>(4)? {
            points.insert(ord, serde_json::from_str(&point)?);
        }
        items.push(Item {
            source_bytes: None,
            id: r.get(0)?,
            ord,
            seq: r.get::<_, i64>(2)? as u64,
            body: json_field(r, 3)?,
            at: r.get::<_, i64>(5)? as u64,
            parent: r.get(6)?,
        });
    }
    Ok((meta, items, points))
}

// Older forks could retain native IDs on complete runs. Imported
// transcripts lose the local prefix but retain the indexed fork notice.
pub(crate) fn detach_fork(
    db: &Connection,
    id: &str,
    timeline: &mut crate::session::runs::Timeline,
) -> anyhow::Result<()> {
    if !timeline.parts.is_empty() {
        let fork: i64 = db.query_row(
            "SELECT coalesce(max(ord),0) FROM usage_turns WHERE session=?1 AND at=-1",
            [id],
            |row| row.get(0),
        )?;
        timeline.detach_prefix(fork.try_into()?);
    }
    Ok(())
}

pub(crate) fn read_meta(conn: &Connection, session: &str) -> anyhow::Result<Meta> {
    anyhow::ensure!(
        !pending_history(conn, session)?,
        "Thread history is being updated."
    );
    let mut meta = conn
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
    detach_fork(conn, session, &mut meta.timeline)?;
    Ok(meta)
}

#[cfg(test)]
fn test_session(
    store: &Store,
    dir: &tempfile::TempDir,
) -> (
    crate::session::Task,
    tokio::sync::watch::Sender<Arc<crate::session::Config>>,
) {
    use crate::session::{self, Config, Shared};
    use tokio::sync::{mpsc, watch};

    let spec = serde_json::from_value(serde_json::json!({
        "id":"s", "preset_id":"p", "run_id":"r", "project_id":"project",
        "root":".", "cwd":".", "archived":false, "archive_revision":1
    }))
    .unwrap();
    let (hub, config) = watch::channel(Arc::new(Config {
        archive_serial: 1,
        sessions: [("s".into(), spec)].into(),
        ..Default::default()
    }));
    let shared = Shared {
        node: Default::default(),
        store: store.clone(),
        uploads: Uploads::new(dir.path().join("uploads")),
        config,
        status: mpsc::unbounded_channel().0,
    };
    let task = session::spawn("s".into(), shared, Arc::default());
    (task, hub)
}

#[test]
fn moved_files_skips_ordinary_history() -> anyhow::Result<()> {
    let db = Connection::open_in_memory()?;
    schema(&db)?;
    // A primary-key range scan counts as a search, even if it visits
    // the entire session. Compare actual work instead of elapsed time.
    let steps = || -> rusqlite::Result<i32> {
        let mut query = db.prepare(MOVED_FILES)?;
        assert!(!query.exists(["t"])?);
        Ok(query.get_status(rusqlite::StatementStatus::VmStep))
    };
    let empty = steps()?;
    db.execute_batch(
        r#"WITH RECURSIVE slots(n) AS (SELECT 0 UNION ALL SELECT n+1 FROM slots WHERE n<511)
           INSERT INTO items(session,ord,id,seq,body)
               SELECT 't', n, 'm'||n, n+1, '{"kind":"agent","text":"test","done":true}' FROM slots;"#,
    )?;
    assert_eq!(steps()?, empty);
    Ok(())
}

#[test]
fn moved_files_keeps_session_and_message_order() -> anyhow::Result<()> {
    let db = Connection::open_in_memory()?;
    schema(&db)?;
    for (session, ord, name) in [
        ("t", 2, "last"),
        ("other", 1, "unrelated"),
        ("t", 0, "first"),
    ] {
        db.execute(
            "INSERT INTO items(session,ord,id,seq,upload_ids,body)
             VALUES(?1,?2,?3,?2+1,json_array(?3),json_object('kind','user','attachments',
                json_array(json_object('name',?3,'path','/'||?3,'size',1,'mime','text/plain'))))",
            (session, ord, name),
        )?;
    }
    let mut query = db.prepare(MOVED_FILES)?;
    let mut rows = query.query(["t"])?;
    for name in ["first", "last"] {
        let row = rows.next()?.unwrap();
        assert_eq!(json_field::<Vec<String>>(row, 0)?, [name]);
        let files: Vec<Attachment> = json_field(row, 1)?;
        assert_eq!(files[0].path, format!("/{name}"));
    }
    assert!(rows.next()?.is_none());
    Ok(())
}

//! Keep SQLite's checkpoint threshold, but never make a prompt pay for
//! copying an old WAL back to the database. A successful commit still
//! means the writer has finished syncing the log.

use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{mpsc, Arc};
use std::time::{Duration, Instant};

use rusqlite::{hooks::Wal, Connection, OpenFlags};

const PAGES: i32 = 1000;

// Leave a gap between maintenance pages when the checkpoint cannot
// catch a continuous writer. Never delay prompts, drafts or receipts.
const HIGH_WATER: i32 = 16 * PAGES;

#[derive(Default)]
pub(super) struct Pacer {
    behind: Arc<AtomicBool>,
    since: Option<Instant>,
}

impl Pacer {
    pub fn pause(&mut self) -> bool {
        // A long-lived reader can pin a snapshot. Still make progress.
        if self.behind.load(Ordering::Relaxed)
            && self.since.get_or_insert_with(Instant::now).elapsed() < Duration::from_millis(250)
        {
            return true;
        }
        self.since = None;
        false
    }
}

pub(super) fn start(writer: &mut Connection, path: &Path) -> anyhow::Result<Pacer> {
    let db = Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_WRITE)?;
    db.pragma_update(None, "synchronous", "FULL")?;
    let (notify, signals) = mpsc::sync_channel(1);
    let pacer = Pacer::default();
    let behind = pacer.behind.clone();
    std::thread::Builder::new()
        .name("weftd-checkpoint".into())
        .spawn(move || run(db, signals, behind))?;
    schedule(writer, notify, pacer.behind.clone())?;
    Ok(pacer)
}

fn run(db: Connection, signals: mpsc::Receiver<()>, behind: Arc<AtomicBool>) {
    const INITIAL: Duration = Duration::from_millis(100);
    while signals.recv().is_ok() {
        let mut delay = INITIAL;
        loop {
            // PASSIVE can succeed with frames still pinned by a reader.
            // Keep one retry outstanding even if the writer goes idle.
            let result = db.query_row("PRAGMA wal_checkpoint(PASSIVE)", [], |row| {
                let busy: i32 = row.get(0)?;
                let logged: i32 = row.get(1)?;
                let copied: i32 = row.get(2)?;
                Ok(busy == 0 && copied == logged)
            });
            match result {
                Ok(true) => {
                    behind.store(false, Ordering::Relaxed);
                    break;
                }
                Ok(false) => (),
                Err(error) => {
                    tracing::warn!("could not checkpoint session storage: {error}");
                    break;
                }
            }
            delay = match signals.recv_timeout(delay) {
                Ok(()) => INITIAL,
                Err(mpsc::RecvTimeoutError::Timeout) => (delay * 2).min(Duration::from_secs(30)),
                Err(mpsc::RecvTimeoutError::Disconnected) => return,
            };
        }
    }
}

fn schedule(
    writer: &mut Connection,
    notify: mpsc::SyncSender<()>,
    behind: Arc<AtomicBool>,
) -> rusqlite::Result<()> {
    // Installing the hook replaces SQLite's inline auto-checkpoint.
    // Coalesce signals without ever blocking the committing thread.
    writer.wal_hook(Some(move |_: &mut Wal, pages| {
        if pages >= PAGES {
            if pages >= HIGH_WATER {
                behind.store(true, Ordering::Relaxed);
            }
            let _ = notify.try_send(());
        }
        Ok(())
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn idle_writer_finishes_checkpoint_after_reader_releases_snapshot() -> anyhow::Result<()> {
        let dir = tempfile::tempdir_in(".")?;
        let path = dir.path().join("test.db");
        let mut writer = weft_common::open_database(&path)?;
        start(&mut writer, &path)?;
        writer.execute_batch("CREATE TABLE data(value BLOB); INSERT INTO data VALUES(x'01')")?;
        let mut reader = Connection::open(&path)?;
        let snapshot = reader.transaction()?;
        let count = "SELECT count(*) FROM data";
        assert_eq!(snapshot.query_row(count, [], |r| r.get::<_, i32>(0))?, 1);
        let status = || -> rusqlite::Result<(i32, i32)> {
            writer.query_row("PRAGMA wal_checkpoint(NOOP)", [], |r| {
                Ok((r.get(1)?, r.get(2)?))
            })
        };
        assert_eq!(status()?.1, 0);
        let page: i32 = writer.pragma_query_value(None, "page_size", |r| r.get(0))?;
        writer.execute("INSERT INTO data VALUES(zeroblob(?1))", [page * PAGES])?;

        // NOOP observes the background consumer without copying any frames.
        let wait = |complete: bool| -> anyhow::Result<()> {
            let deadline = std::time::Instant::now() + Duration::from_secs(5);
            loop {
                let (logged, copied) = status()?;
                if logged >= PAGES && copied > 0 && (logged == copied) == complete {
                    return Ok(());
                }
                assert!(
                    std::time::Instant::now() < deadline,
                    "{copied}/{logged} frames"
                );
                std::thread::sleep(Duration::from_millis(10));
            }
        };
        wait(false)?;
        assert_eq!(snapshot.query_row(count, [], |r| r.get::<_, i32>(0))?, 1);
        snapshot.commit()?;
        wait(true)?;
        let bytes: i32 =
            reader.query_row("SELECT sum(length(value)) FROM data", [], |r| r.get(0))?;
        assert_eq!(bytes, 1 + page * PAGES);
        Ok(())
    }

    #[test]
    fn large_commits_never_wait_for_the_checkpoint_consumer() -> anyhow::Result<()> {
        let dir = tempfile::tempdir_in(".")?;
        let path = dir.path().join("test.db");
        let mut writer = weft_common::open_database(&path)?;
        let (notify, pending) = mpsc::sync_channel(1);
        schedule(&mut writer, notify, Arc::default())?;
        writer.execute_batch("CREATE TABLE data(value BLOB)")?;
        assert!(pending.try_recv().is_err());
        let page: i32 = writer.pragma_query_value(None, "page_size", |r| r.get(0))?;
        writer.execute("INSERT INTO data VALUES(zeroblob(?1))", [page * PAGES])?;
        writer.execute("INSERT INTO data VALUES(NULL)", [])?;
        pending.try_recv()?;
        assert!(pending.try_recv().is_err());
        // No checkpoint was needed for a second connection to see the commit.
        let other = Connection::open(path)?;
        let count: i64 = other.query_row("SELECT count(*) FROM data", [], |r| r.get(0))?;
        assert_eq!(count, 2);
        let copied: i32 = other.query_row("PRAGMA wal_checkpoint(PASSIVE)", [], |r| r.get(2))?;
        assert!(copied >= PAGES);
        writer.execute("INSERT INTO data VALUES(NULL)", [])?;
        assert!(pending.try_recv().is_err());
        Ok(())
    }
}

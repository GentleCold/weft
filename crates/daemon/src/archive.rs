//! A portable logical snapshot. The receiver never executes SQL, follows
//! file paths or restores device credentials supplied by the sender.
use std::collections::{BTreeSet, HashMap, HashSet};
use std::fs::{self, File};
use std::io::{Read, Seek, Write};
use std::path::{Path, PathBuf};

use crate::{
    agent::history,
    profiles::{Contents, Restoration},
    session::Config,
    store::{self, Meta, Points},
    transfer::{snapshot, Stats},
};
use anyhow::{ensure, Context, Result};
use flate2::{read::GzDecoder, write::GzEncoder, Compression};
use rusqlite::{Connection, OpenFlags};
use serde::{Deserialize, Serialize};
use weft_proto::{Attachment, Cli, HistoryLink, Item, ItemBody};

const LIMIT: u64 = 8 << 30;
const RECORD: u64 = 128 << 20;

#[derive(Serialize, Deserialize)]
enum Record {
    Start {
        version: u8,
        profiles: Contents,
    },
    Session {
        id: String,
        meta: Box<Meta>,
        items: Vec<Item>,
        points: Points,
    },
    Upload {
        name: String,
        bytes: u64,
    },
    Native {
        cli: Cli,
        #[serde(default)]
        home: Option<String>,
        path: String,
        bytes: u64,
    },
    Project {
        bytes: u64,
    },
    End,
}
struct Limited<W> {
    inner: W,
    remaining: u64,
}
impl<W: Write> Write for Limited<W> {
    fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
        if buf.len() as u64 > self.remaining {
            return Err(std::io::Error::other("archive exceeds restore limit"));
        }
        let written = self.inner.write(buf)?;
        self.remaining -= written as u64;
        Ok(written)
    }
    fn flush(&mut self) -> std::io::Result<()> {
        self.inner.flush()
    }
}
fn write(out: &mut impl Write, record: Record) -> Result<()> {
    let bytes = serde_json::to_vec(&record)?;
    ensure!(bytes.len() as u64 <= RECORD, "session too large to archive");
    out.write_all(&(bytes.len() as u64).to_be_bytes())?;
    out.write_all(&bytes)?;
    Ok(())
}
fn read(input: &mut impl Read) -> Result<Record> {
    let mut size = [0u8; 8];
    input.read_exact(&mut size)?;
    let size = u64::from_be_bytes(size);
    ensure!(size <= RECORD, "invalid record size");
    let mut bytes = Vec::new();
    input.take(size).read_to_end(&mut bytes)?;
    ensure!(bytes.len() as u64 == size, "incomplete record");
    Ok(serde_json::from_slice(&bytes)?)
}

fn attachments(
    meta: &mut Meta,
    items: &mut [Item],
    mut visit: impl FnMut(&mut Attachment) -> Result<()>,
) -> Result<()> {
    for file in meta
        .draft_files
        .iter_mut()
        .chain(meta.queue.iter_mut().flat_map(|q| q.attachments.iter_mut()))
    {
        visit(file)?;
    }
    for item in items {
        if let ItemBody::User { attachments, .. } = &mut item.body {
            for file in attachments {
                visit(file)?;
            }
        }
    }
    Ok(())
}

// Never use a source machine's absolute CLI override as a destination.
// Group bots sharing an override and keep separate homes separate.
fn home_id(key: &str, path: &str) -> String {
    use sha2::{Digest, Sha256};
    weft_common::relay::hex(&Sha256::digest(format!("{key}\0{path}")))
}

fn home_key(cli: Cli) -> Option<&'static str> {
    match cli {
        Cli::Claude => Some("CLAUDE_CONFIG_DIR"),
        Cli::Codex => Some("CODEX_HOME"),
        Cli::Agy => None,
    }
}

fn native_root(cli: Cli, env: &std::collections::BTreeMap<String, String>) -> Result<PathBuf> {
    let home = dirs::home_dir().context("no home")?;
    let dir = |key: &str, default: &str| {
        env.get(key)
            .cloned()
            .or_else(|| std::env::var(key).ok())
            .map(PathBuf::from)
            .unwrap_or_else(|| home.join(default))
    };
    let root = match cli {
        Cli::Claude => dir("CLAUDE_CONFIG_DIR", ".claude").join("projects"),
        Cli::Codex => dir("CODEX_HOME", ".codex").join("sessions"),
        Cli::Agy => home.join(".gemini/antigravity-cli/conversations"),
    };
    ensure!(
        root.is_absolute(),
        "native history requires an absolute config directory"
    );
    Ok(root)
}
fn native_id(cli: Cli, name: &str) -> Option<&str> {
    let id = match cli {
        Cli::Claude => name.strip_suffix(".jsonl")?,
        Cli::Agy => name.strip_suffix(".db")?,
        Cli::Codex => {
            let stem = name.strip_prefix("rollout-")?.strip_suffix(".jsonl")?;
            stem.get(stem.len().checked_sub(36)?..)?
        }
    };
    (!id.is_empty()
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_'))
    .then_some(id)
}

fn history_id(cli: Cli, path: &str) -> Option<&str> {
    if path.len() > 4096 || !path.split('/').all(safe_name) {
        return None;
    }
    let parts: Vec<_> = path.split('/').collect();
    let digits = |s: &str, n| s.len() == n && s.bytes().all(|b| b.is_ascii_digit());
    let name = match (cli, parts.as_slice()) {
        (Cli::Agy, [file]) => *file,
        (Cli::Claude, [_, file]) => *file,
        (Cli::Codex, [year, month, day, file])
            if digits(year, 4)
                && digits(month, 2)
                && digits(day, 2)
                && (file.len() == 70 || (file.len() == 107 && file.as_bytes()[64] == b'_'))
                && file
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'.' | b'_')) =>
        {
            *file
        }
        _ => return None,
    };
    native_id(cli, name)
}

fn copy_exact(input: &mut impl Read, out: &mut impl Write, bytes: u64) -> Result<()> {
    ensure!(
        bytes <= LIMIT && std::io::copy(&mut input.take(bytes), out)? == bytes,
        "incomplete archive file"
    );
    Ok(())
}

fn mapping(selection: Option<&[HistoryLink]>) -> Result<HashMap<&str, &HistoryLink>> {
    let mut links = HashMap::new();
    if let Some(rows) = selection {
        ensure!(!rows.is_empty(), "no sessions selected");
        let mut targets = HashSet::new();
        for link in rows {
            ensure!(
                link.target.len() == 32
                    && link.target.bytes().all(|b| b.is_ascii_hexdigit())
                    && targets.insert(&link.target)
                    && links.insert(link.source.as_str(), link).is_none(),
                "invalid project session mapping"
            );
        }
    }
    Ok(links)
}

fn history_root(config: &Config, bot_id: &str, cli: Cli) -> Result<(PathBuf, Option<String>)> {
    let bot = config
        .bots
        .get(bot_id)
        .filter(|bot| bot.cli == cli)
        .context("choose a matching bot")?;
    let env = match &bot.env_id {
        Some(id) => config.profiles.env(id).map_err(anyhow::Error::msg)?,
        None => bot.env.clone(),
    };
    Ok((
        native_root(cli, &env)?,
        home_key(cli).and_then(|key| env.get(key).map(|path| home_id(key, path))),
    ))
}

pub fn pack(
    config: &Config,
    file: &mut File,
    selection: Option<&[HistoryLink]>,
    roots: Option<&[String]>,
) -> Result<(Stats, HashSet<String>, u32)> {
    let mut omitted = 0u32;
    let mut links = mapping(selection)?;
    let data = &config.data_dir;
    let mut stats = Stats {
        files: 0,
        skipped: 0,
        git: false,
    };
    let mut out = Limited {
        inner: GzEncoder::new(file, Compression::fast()),
        remaining: LIMIT,
    };
    write(
        &mut out,
        Record::Start {
            version: if selection.is_some() {
                2
            } else if roots.is_some() {
                3
            } else {
                1
            },
            profiles: if selection.is_some() {
                Contents::default()
            } else {
                config.profiles.archive(config)?
            },
        },
    )?;
    let mut uploads = BTreeSet::new();
    let mut histories =
        HashMap::<(Cli, PathBuf, Option<String>), HashMap<String, history::Range>>::new();
    let mut conn =
        Connection::open_with_flags(data.join("daemon.db"), OpenFlags::SQLITE_OPEN_READ_ONLY)?;
    let tx = conn.transaction()?;
    // A never-used session can exist only in the Hub. Require every row
    // that existed in this read snapshot, even if deleted during packing.
    let mut persisted = HashSet::new();
    if selection.is_none() {
        let mut stmt = tx.prepare("SELECT id FROM sessions")?;
        for id in stmt.query_map([], |row| row.get::<_, String>(0))? {
            let id = id?;
            if config.sessions.contains_key(&id) {
                persisted.insert(id);
            }
        }
    }
    for (id, spec) in &config.sessions {
        let selected = links.remove(id.as_str());
        if selection.is_some() && selected.is_none() {
            continue;
        }
        let bot = config.bots.get(&spec.bot_id).context("missing bot")?;
        if let Some(link) = selected {
            ensure!(
                !spec.recycled && link.cli == bot.cli,
                "source session changed"
            );
        }
        let (mut meta, mut items, points) = store::load_session(&tx, id)?;
        for (ord, item) in items.iter().enumerate() {
            ensure!(item.ord == ord as u64, "invalid item order");
            meta.seq = meta.seq.max(item.seq);
        }
        let (root, home) = history_root(config, &spec.bot_id, bot.cli)?;
        let ids = histories
            .entry((bot.cli, root, home.filter(|_| selection.is_none())))
            .or_default();
        if let Some(session) = &meta.cli_session {
            let range = ids.entry(session.clone()).or_default();
            // A pending rewind must never export the discarded suffix.
            if selection.is_none() || bot.cli == Cli::Agy {
                range.full = true;
            } else if meta.origin.is_none() {
                range.marks.extend(meta.mark.iter().cloned());
            }
        }
        for point in meta.origin.iter().chain(points.values().flatten()) {
            let range = ids.entry(point.session.clone()).or_default();
            if selection.is_none() {
                range.full = true;
            } else if let Some(mark) = &point.at {
                range.marks.insert(mark.clone());
            }
        }
        attachments(&mut meta, &mut items, |file| {
            let path = Path::new(&file.path);
            ensure!(
                path.parent() == Some(&data.join("uploads")),
                "invalid upload path"
            );
            file.path = path
                .file_name()
                .context("missing upload name")?
                .to_string_lossy()
                .into_owned();
            uploads.insert(file.path.clone());
            Ok(())
        })?;
        write(
            &mut out,
            Record::Session {
                id: id.clone(),
                meta: Box::new(meta),
                items,
                points,
            },
        )?;
    }
    ensure!(links.is_empty(), "source session disappeared");
    tx.commit()?;
    for name in uploads {
        let path = data.join("uploads").join(&name);
        ensure!(
            path.symlink_metadata()?.is_file(),
            "expected a regular upload"
        );
        let mut input = File::open(&path)?;
        let bytes = input.metadata()?.len();
        write(&mut out, Record::Upload { name, bytes })?;
        copy_exact(&mut input, &mut out, bytes)?;
        stats.files += 1;
    }
    for ((cli, root, home), mut ids) in histories {
        if ids.is_empty() {
            continue;
        }
        let mut paths = HashMap::new();
        if root.is_dir() {
            for entry in walkdir::WalkDir::new(&root)
                .max_depth(5)
                .follow_root_links(false)
            {
                let entry = entry?;
                if !entry.file_type().is_file() {
                    continue;
                }
                let Some(path) = entry.path().strip_prefix(&root)?.to_str() else {
                    continue;
                };
                let path = path.replace('\\', "/");
                if let Some(id) = history_id(cli, &path) {
                    paths.insert(id.to_owned(), path);
                }
            }
        }
        // Emit dependent rollouts first so a receiver can verify the
        // ancestor references before accepting additional native files.
        let mut order = Vec::new();
        let mut seen = HashSet::new();
        for start in ids.keys().cloned().collect::<Vec<_>>() {
            let mut id = start;
            let mut chain = Vec::new();
            while seen.insert(id.clone()) {
                let Some(path) = paths.get(&id) else { break };
                chain.push(id.clone());
                if cli != Cli::Codex {
                    break;
                }
                let Some((parent, end)) = history::base(&mut File::open(root.join(path))?)? else {
                    break;
                };
                let range = ids.entry(parent.clone()).or_default();
                range.prefix = range.prefix.max(end);
                id = parent;
            }
            order.extend(chain.into_iter().rev());
        }
        for id in order.into_iter().rev() {
            let path = &paths[&id];
            let source = root.join(path);
            ensure!(source.symlink_metadata()?.is_file(), "history file changed");
            let temp;
            let mut input = if cli == Cli::Agy {
                temp = tempfile::tempdir_in(data)?;
                let dest = temp.path().join("history.db");
                Connection::open_with_flags(&source, OpenFlags::SQLITE_OPEN_READ_ONLY)?
                    .execute("VACUUM INTO ?1", [dest.to_string_lossy().as_ref()])?;
                File::open(dest)?
            } else {
                File::open(source)?
            };
            let bytes = if cli == Cli::Claude && !ids[&id].full {
                let mut branch = tempfile::tempfile_in(data)?;
                if !history::claude_branch(&mut input, &mut branch, &ids[&id].marks)? {
                    continue;
                }
                input = branch;
                input.metadata()?.len()
            } else if let Some(bytes) = ids[&id].bytes(&mut input)? {
                bytes
            } else {
                continue;
            };
            ids.remove(&id);
            write(
                &mut out,
                Record::Native {
                    cli,
                    home: home.clone(),
                    path: path.clone(),
                    bytes,
                },
            )?;
            copy_exact(&mut input, &mut out, bytes)?;
            stats.files += 1;
        }
        stats.skipped += ids.len() as u32;
    }
    if let Some(roots) = roots {
        ensure!(roots.len() <= 1024, "too many projects");
        for path in roots {
            let root = crate::workspace::expand_home(path)
                .canonicalize()
                .with_context(|| format!("project unavailable: {path}"))?;
            let mut temp = tempfile::tempfile_in(data)?;
            let project = snapshot::pack(&root, data, &mut temp)?;
            stats.files += project.files;
            omitted = omitted.saturating_add(project.skipped);
            let bytes = temp.stream_position()?;
            temp.rewind()?;
            write(&mut out, Record::Project { bytes })?;
            copy_exact(&mut temp, &mut out, bytes)?;
        }
    }
    write(&mut out, Record::End)?;
    out.inner.finish()?;
    Ok((stats, persisted, omitted))
}

fn safe_name(name: &str) -> bool {
    !name.is_empty()
        && !name.starts_with('.')
        && !name.contains(['/', '\\', ':', '\0'])
        && !name.ends_with(['.', ' '])
        && !name.chars().any(char::is_control)
        && !matches!(
            name.split('.')
                .next()
                .unwrap_or("")
                .to_ascii_uppercase()
                .as_str(),
            "CON"
                | "PRN"
                | "AUX"
                | "NUL"
                | "COM1"
                | "COM2"
                | "COM3"
                | "COM4"
                | "COM5"
                | "COM6"
                | "COM7"
                | "COM8"
                | "COM9"
                | "LPT1"
                | "LPT2"
                | "LPT3"
                | "LPT4"
                | "LPT5"
                | "LPT6"
                | "LPT7"
                | "LPT8"
                | "LPT9"
        )
}

// Each entry is sealed separately so a large archive never needs a growing
// rewrite of the journal. Record the temporary file before filling it and
// its identity at the destination before the no-replace rename.
struct Created<'a> {
    stage: &'a Path,
    next: usize,
}

// Bind undo records to this restore and to the machine key. Removing part
// of the staging directory must never remove the key needed for a retry.
fn undo_file(stage: &Path, index: usize) -> Result<(&Path, String)> {
    let name = stage
        .file_name()
        .and_then(|n| n.to_str())
        .context("invalid restore directory")?;
    Ok((
        stage.parent().context("missing restore parent")?,
        format!("{name}/{index}"),
    ))
}

#[derive(PartialEq, Serialize, Deserialize)]
pub(crate) struct FileId {
    #[cfg(unix)]
    inode: (u64, u64),
    created: Option<std::time::SystemTime>,
}

impl FileId {
    pub fn read(meta: &fs::Metadata) -> Result<Self> {
        #[cfg(unix)]
        use std::os::unix::fs::MetadataExt;
        Ok(Self {
            #[cfg(unix)]
            inode: (meta.dev(), meta.ino()),
            #[cfg(unix)]
            created: meta.created().ok(),
            #[cfg(windows)]
            created: Some(meta.created()?),
        })
    }
}

#[derive(Serialize, Deserialize)]
struct Undo {
    path: PathBuf,
    directory: bool,
    id: FileId,
    published: Option<(u64, std::time::SystemTime)>,
}

impl Created<'_> {
    fn record(&mut self, path: &Path, meta: &fs::Metadata, publish: bool) -> Result<()> {
        let entry = Undo {
            path: path.to_owned(),
            directory: meta.is_dir(),
            id: FileId::read(meta)?,
            published: if publish {
                Some((meta.len(), meta.modified()?))
            } else {
                None
            },
        };
        let (dir, file) = undo_file(self.stage, self.next)?;
        crate::sealed::write(dir, &file, &entry)?;
        #[cfg(unix)]
        File::open(self.stage)?.sync_all()?;
        self.next += 1;
        Ok(())
    }
}

impl Undo {
    fn remove(self) -> Result<()> {
        let path = self.path;
        if !path.try_exists()? || path.canonicalize()? != path {
            return Ok(());
        }
        let meta = path.symlink_metadata()?;
        if FileId::read(&meta)? != self.id {
            return Ok(());
        }
        if self.directory {
            if meta.is_dir() && fs::read_dir(&path)?.next().transpose()?.is_none() {
                fs::remove_dir(path)?;
            }
        } else if meta.is_file()
            && (self.published.is_none() || self.published == Some((meta.len(), meta.modified()?)))
        {
            fs::remove_file(path)?;
        }
        Ok(())
    }
}

pub fn rollback(stage: &Path) -> Result<()> {
    let mut entries = Vec::new();
    for item in fs::read_dir(stage)? {
        if let Ok(index) = item?.file_name().to_string_lossy().parse::<usize>() {
            entries.push(index);
        }
    }
    entries.sort_unstable();
    let mut result = Ok(());
    for index in entries.into_iter().rev() {
        let (dir, file) = undo_file(stage, index)?;
        if let Some(entry) = crate::sealed::read::<Undo>(dir, &file)? {
            result = result.and(entry.remove());
        }
    }
    result
}

// Only create descendants of a trusted destination. Check existing parents
// before creating anything below them, and unwind only our own empty folders.
fn ensure_dir(dir: &Path, created: &mut Created) -> Result<()> {
    match dir.symlink_metadata() {
        Ok(meta) => ensure!(meta.is_dir(), "expected a directory, not a link"),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            fs::create_dir(dir)?;
            created.record(&dir.canonicalize()?, &dir.symlink_metadata()?, false)?;
        }
        Err(e) => return Err(e.into()),
    }
    Ok(())
}

fn output_file(
    root: &Path,
    relative: &str,
    input: &mut impl Read,
    bytes: u64,
    created: &mut Created,
    prefix: bool,
) -> Result<()> {
    let mut parts = relative.split('/').peekable();
    let mut target = root.to_owned();
    ensure!(
        relative.len() <= 4096 && relative.split('/').count() <= 5,
        "invalid archive path"
    );
    ensure_dir(root, created)?;
    while let Some(name) = parts.next() {
        ensure!(safe_name(name), "invalid archive component");
        target.push(name);
        if parts.peek().is_some() {
            ensure_dir(&target, created)?;
        }
    }
    let parent = target
        .parent()
        .context("invalid destination")?
        .canonicalize()?;
    let target = parent.join(target.file_name().context("invalid destination")?);
    ensure!(bytes <= LIMIT, "invalid archive file size");
    if target.try_exists()? {
        let meta = target.symlink_metadata()?;
        ensure!(meta.is_file(), "invalid existing file");
        let conflict = "existing file differs; choose a clean profile";
        ensure!(
            meta.len() == bytes || prefix && meta.len() > bytes,
            conflict
        );
        let mut existing = File::open(target)?;
        let (mut a, mut b) = ([0; 16384], [0; 16384]);
        let mut left = bytes;
        while left > 0 {
            let n = left.min(a.len() as u64) as usize;
            input.read_exact(&mut a[..n])?;
            existing.read_exact(&mut b[..n])?;
            ensure!(a[..n] == b[..n], conflict);
            left -= n as u64;
        }
        return Ok(());
    }
    let mut out = tempfile::NamedTempFile::new_in(&parent)?;
    created.record(out.path(), &out.as_file().metadata()?, false)?;
    out.disable_cleanup(true);
    copy_exact(input, &mut out, bytes)?;
    out.as_file().sync_all()?;
    created.record(&target, &out.as_file().metadata()?, true)?;
    out.persist_noclobber(&target)?;
    Ok(())
}

// A restore's transaction is the authority for crash recovery. Neither a
// repeat export of the same bytes nor pruning may erase its pending ID.
pub fn remember(
    conn: &Connection,
    digest: &str,
    sessions: &HashSet<String>,
    restoration: Option<&str>,
) -> Result<()> {
    conn.execute(
        "INSERT OR REPLACE INTO archive_receipts (digest, required, restoration)
         VALUES (?1, ?2, coalesce(?3, (SELECT restoration FROM archive_receipts WHERE digest=?1)))",
        rusqlite::params![digest, serde_json::to_string(sessions)?, restoration],
    )?;
    prune(conn)
}

fn prune(conn: &Connection) -> Result<()> {
    conn.execute(
        "DELETE FROM archive_receipts WHERE restoration IS NULL AND rowid NOT IN
        (SELECT rowid FROM archive_receipts WHERE restoration IS NULL ORDER BY rowid DESC LIMIT 5)",
        [],
    )?;
    Ok(())
}

pub fn matches(data: &Path, digest: &str) -> Result<bool> {
    let db = Connection::open_with_flags(data.join("daemon.db"), OpenFlags::SQLITE_OPEN_READ_ONLY)?;
    let mut stmt = db.prepare(
        "SELECT 1 FROM archive_receipts r WHERE digest=?1 AND required IS NOT NULL AND NOT EXISTS (
            SELECT 1 FROM json_each(r.required) j
            WHERE NOT EXISTS (SELECT 1 FROM sessions s WHERE s.id=j.value)
        )",
    )?;
    Ok(stmt.exists([digest])?)
}

pub fn committed(data: &Path, restoration: &str) -> Result<bool> {
    let db = Connection::open_with_flags(data.join("daemon.db"), OpenFlags::SQLITE_OPEN_READ_ONLY)?;
    let mut stmt = db.prepare("SELECT 1 FROM archive_receipts WHERE restoration=?1")?;
    Ok(stmt.exists([restoration])?)
}

pub fn release(data: &Path, restoration: &str) -> Result<()> {
    let db =
        Connection::open_with_flags(data.join("daemon.db"), OpenFlags::SQLITE_OPEN_READ_WRITE)?;
    db.execute(
        "DELETE FROM archive_receipts WHERE restoration=?1 AND required IS NULL",
        [restoration],
    )?;
    db.execute(
        "UPDATE archive_receipts SET restoration=NULL WHERE restoration=?1",
        [restoration],
    )?;
    prune(&db)
}

pub fn restore_digest(digest: &str, root: &Path) -> Result<String> {
    use sha2::{Digest, Sha256};
    Ok(weft_common::relay::hex(&Sha256::digest(
        serde_json::to_vec(&(digest, root))?,
    )))
}

pub fn restore(
    config: &Config,
    file: &mut File,
    digest: &str,
    selection: Option<&[HistoryLink]>,
    root: Option<&Path>,
    install: impl FnOnce() -> Result<()>,
) -> Result<()> {
    ensure!(
        selection.is_some() || config.bots.is_empty() && config.sessions.is_empty(),
        "restore requires an empty machine"
    );
    // A failed restore rolls back files it created. No other restore may
    // reuse those files until this one has committed or rolled back.
    static RESTORE: std::sync::Mutex<()> = std::sync::Mutex::new(());
    let _guard = RESTORE
        .lock()
        .map_err(|_| anyhow::anyhow!("restore interrupted"))?;
    config
        .profiles
        .restore(&config.data_dir, selection.is_some(), root, |journal| {
            unpack(config, file, digest, journal, selection, root, install)
        })
}

fn write_history(
    cli: Cli,
    root: &Path,
    path: &str,
    input: &mut impl Read,
    bytes: u64,
    created: &mut Created,
    prefix: bool,
) -> Result<()> {
    let parent = root.parent().context("invalid config root")?;
    if cli == Cli::Agy {
        ensure_dir(parent.parent().context("invalid history root")?, created)?;
    }
    ensure_dir(parent, created)?;
    output_file(root, path, input, bytes, created, prefix)
}

fn unpack(
    config: &Config,
    file: &mut File,
    digest: &str,
    journal: &Restoration,
    selection: Option<&[HistoryLink]>,
    root: Option<&Path>,
    install: impl FnOnce() -> Result<()>,
) -> Result<Option<Contents>> {
    let mut links = mapping(selection)?;
    let mut unbounded = HashSet::new();
    let mut destinations = HashMap::<(Cli, String), BTreeSet<PathBuf>>::new();
    let mut input = GzDecoder::new(file).take(LIMIT + 1);
    let Record::Start {
        version,
        mut profiles,
    } = read(&mut input)?
    else {
        anyhow::bail!("invalid archive version")
    };
    ensure!(
        version
            == if selection.is_some() {
                2
            } else if root.is_some() {
                3
            } else {
                1
            },
        "incorrect archive type"
    );
    let created = &mut Created {
        stage: &journal.stage,
        next: 0,
    };
    let mut count = 0usize;
    // Decompress, validate and serialize into a private SQLite file. No
    // write transaction on the live database while handling large uploads.
    let staging = tempfile::NamedTempFile::new_in(&journal.stage)?;
    let mut staged = Connection::open(staging.path())?;
    store::schema(&staged)?;
    let tx = staged.transaction()?;
    let homes = config.data_dir.join("restored-homes");
    let mut overrides = HashSet::new();
    for env in profiles.environments.values_mut() {
        for key in ["CLAUDE_CONFIG_DIR", "CODEX_HOME"] {
            if let Some(value) = env.get_mut(key) {
                let id = home_id(key, value);
                *value = homes.join(&id).to_string_lossy().into_owned();
                overrides.insert((key, id));
            }
        }
    }
    let uploads = config.data_dir.join("uploads");
    let mut files = HashMap::new();
    let mut sessions = HashSet::new();
    let mut histories = HashSet::new();
    loop {
        match read(&mut input)? {
            Record::Session {
                id,
                mut meta,
                mut items,
                points,
            } => {
                ensure!(
                    id.len() == 32
                        && id.bytes().all(|b| b.is_ascii_hexdigit())
                        && sessions.insert(id.clone()),
                    "invalid session id"
                );
                let native = meta.cli_session.iter().chain(
                    meta.origin
                        .iter()
                        .chain(points.values().flatten())
                        .map(|point| &point.session),
                );
                let id = if selection.is_some() {
                    let link = links
                        .remove(id.as_str())
                        .context("unexpected project session")?;
                    ensure!(
                        !config.sessions.contains_key(&link.target),
                        "session already exists"
                    );
                    let (root, _) = history_root(config, &link.bot_id, link.cli)?;
                    for session in native {
                        destinations
                            .entry((link.cli, session.clone()))
                            .or_default()
                            .insert(root.clone());
                    }
                    // Continue from a native fork in the destination directory.
                    // An existing history is never rewound or appended to.
                    if link.cli != Cli::Agy {
                        if let Some(session) = meta.cli_session.take() {
                            meta.origin.get_or_insert_with(|| crate::agent::Origin {
                                session,
                                at: meta.mark.clone(),
                            });
                        }
                    }
                    if let Some(origin) = &meta.origin {
                        if origin.at.is_none() {
                            unbounded.insert((link.cli, origin.session.clone()));
                        }
                    }
                    link.target.clone()
                } else {
                    histories.extend(native.cloned());
                    id
                };
                attachments(&mut meta, &mut items, |file| {
                    ensure!(safe_name(&file.path), "invalid upload name");
                    // A project copy owns independent uploads so an old
                    // project's concurrent deletion cannot unlink them.
                    let name = files.entry(file.path.clone()).or_insert_with(|| {
                        if selection.is_some() {
                            let suffix = file
                                .path
                                .split_once('-')
                                .map_or(file.path.as_str(), |(_, name)| name);
                            format!("{}-{suffix}", weft_common::new_id())
                        } else {
                            file.path.clone()
                        }
                    });
                    file.path = uploads.join(name.as_str()).to_string_lossy().into_owned();
                    Ok(())
                })?;
                for (ord, item) in items.iter().enumerate() {
                    ensure!(
                        item.ord == ord as u64 && item.seq <= meta.seq,
                        "invalid item"
                    );
                    store::put_item(&tx, &id, item)?;
                }
                for (ord, point) in points {
                    store::put_point(&tx, &id, ord, &point)?;
                }
                store::put_meta(&tx, &id, &meta)?;
            }
            Record::Upload { name, bytes } => {
                let name = files.remove(&name).context("unexpected upload")?;
                ensure!(bytes <= weft_proto::UPLOAD_LIMIT, "unexpected upload");
                output_file(&uploads, &name, &mut input, bytes, created, false)?;
            }
            Record::Native {
                cli,
                home,
                path,
                bytes,
            } => {
                let native = history_id(cli, &path).context("invalid CLI history")?;
                if selection.is_some() {
                    use std::io::{Seek, SeekFrom};
                    ensure!(home.is_none(), "invalid history scope");
                    let roots = destinations
                        .remove(&(cli, native.to_owned()))
                        .context("unexpected CLI history")?;
                    let mut temp = tempfile::tempfile_in(&config.data_dir)?;
                    copy_exact(&mut input, &mut temp, bytes)?;
                    if cli == Cli::Codex {
                        if let Some((parent, _)) = history::base(&mut temp)? {
                            destinations
                                .entry((cli, parent))
                                .or_default()
                                .extend(roots.iter().cloned());
                        }
                    }
                    // Only a fork with a fixed endpoint may use a matching
                    // prefix of a longer, existing record. Never change it.
                    let prefix = cli != Cli::Agy && !unbounded.contains(&(cli, native.to_string()));
                    for root in roots {
                        temp.seek(SeekFrom::Start(0))?;
                        write_history(cli, &root, &path, &mut temp, bytes, created, prefix)?;
                    }
                    continue;
                }
                ensure!(histories.contains(native), "unexpected CLI history");
                let mut env = std::collections::BTreeMap::new();
                if let Some(id) = home {
                    let key = home_key(cli).context("unexpected history scope")?;
                    ensure!(overrides.contains(&(key, id.clone())), "unknown CLI home");
                    ensure_dir(&homes, created)?;
                    env.insert(
                        key.to_owned(),
                        homes.join(id).to_string_lossy().into_owned(),
                    );
                }
                let root = native_root(cli, &env)?;
                write_history(cli, &root, &path, &mut input, bytes, created, false)?;
                if cli == Cli::Codex {
                    if let Some((parent, _)) = history::base(&mut File::open(root.join(&path))?)? {
                        histories.insert(parent);
                    }
                }
            }
            Record::Project { bytes } => {
                let dir = journal.projects.as_ref().context("unexpected project")?;
                ensure!(count < 1024 && bytes <= LIMIT, "invalid project snapshot");
                let mut temp = tempfile::tempfile_in(&config.data_dir)?;
                copy_exact(&mut input, &mut temp, bytes)?;
                temp.rewind()?;
                count += 1;
                snapshot::stage(&mut temp, &dir.join(format!("project-{count}")))?()?;
            }
            Record::End => break,
            _ => anyhow::bail!("unexpected archive record"),
        }
    }
    ensure!(
        input.read(&mut [0])? == 0 && input.limit() > 0 && files.is_empty(),
        "damaged or incomplete snapshot"
    );
    tx.commit()?;
    drop(staged);
    let mut conn = Connection::open(config.data_dir.join("daemon.db"))?;
    conn.execute(
        "ATTACH DATABASE ?1 AS incoming",
        [staging.path().to_str().context("invalid data directory")?],
    )?;
    let tx = conn.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
    if selection.is_some() {
        ensure!(links.is_empty(), "incomplete project snapshot");
        ensure!(
            !tx.prepare(
                "SELECT 1 FROM incoming.sessions s WHERE
            EXISTS(SELECT 1 FROM main.sessions WHERE cli_session=s.cli_session) OR
            EXISTS(SELECT 1 FROM main.items WHERE session=s.id)"
            )?
            .exists([])?,
            "native history already in use"
        );
    } else {
        ensure!(
            !tx.prepare("SELECT 1 FROM main.sessions UNION ALL SELECT 1 FROM main.items")?
                .exists([])?,
            "existing sessions on this machine"
        );
    }
    // Old installations may have added columns in a different order.
    for (table, columns) in [
        ("sessions", "id,cli_session,title,seq,usage_in,usage_out,queue,draft,side,mark,origin,usage_cached,default_model,draft_files,draft_origin"),
        ("items", "session,ord,seq,id,body,point,at,parent"),
    ] {
        tx.execute_batch(&format!("INSERT INTO main.{table} ({columns}) SELECT {columns} FROM incoming.{table}"))?;
    }
    if selection.is_some() {
        tx.execute_batch("CREATE TABLE IF NOT EXISTS project_receipts(digest TEXT PRIMARY KEY)")?;
        tx.execute("INSERT INTO project_receipts VALUES (?1)", [digest])?;
        // This temporary receipt distinguishes a commit from a failed retry
        // of a project whose digest was already present.
        tx.execute(
            "INSERT INTO archive_receipts (digest, restoration) VALUES (?1, ?1)",
            [&journal.id],
        )?;
        install()?;
        tx.commit()?;
        return Ok(None);
    }
    let receipt = root.map(|root| restore_digest(digest, root)).transpose()?;
    remember(
        &tx,
        receipt.as_deref().unwrap_or(digest),
        &sessions,
        Some(&journal.id),
    )?;
    journal.write_profiles(&config.data_dir, &profiles)?;
    if let (Some(dir), Some(root)) = (&journal.projects, root) {
        snapshot::publish(
            dir,
            root,
            root.parent().context("missing destination parent")?,
        )?;
    }
    tx.commit()?;
    Ok(Some(profiles))
}

//! A portable logical snapshot. The receiver never executes SQL, follows
//! file paths or restores device credentials supplied by the sender.
use std::collections::{BTreeMap, HashMap, HashSet};
use std::fs::{self, File};
use std::io::{Read, Seek, Write};
use std::path::{Path, PathBuf};

use crate::{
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
const RECORD_LIMIT: &str = "One archive record exceeds 128 MiB. Reduce the oversized message or \
    metadata, or transfer the project without history.";

#[derive(Serialize, Deserialize)]
struct Scope {
    env: Option<String>,
}

#[derive(Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
enum Missing {
    Rewind,
    Continuation,
}

#[derive(Serialize, Deserialize)]
enum Record {
    Start {
        space: Option<String>,
        // A single copy already contains rewritten thread and project references.
        // Keep the mapping with the bytes so another preview cannot claim them.
        #[serde(skip_serializing_if = "Option::is_none")]
        copy: Option<HistoryLink>,
        profiles: Contents,
        layout: Layout,
    },
    Session {
        id: String,
        cli: Cli,
        home: Option<String>,
        scope: Option<Scope>,
        folder: usize,
        missing: Option<Missing>,
        meta: Box<Meta>,
        // Omitted in ordinary v3 sessions. A streamed header is followed
        // immediately by Rows records covering exactly this many items.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        length: Option<u64>,
        items: Vec<Item>,
        points: Points,
        upload_ids: BTreeMap<u64, Vec<String>>,
    },
    Rows {
        id: String,
        batch: transcript::Batch,
    },
    Thread(thread::Entry),
    Review {
        folder: usize,
        branch: String,
        target: String,
        head: String,
        at: i64,
    },
    Upload {
        name: String,
        bytes: u64,
    },
    Native {
        cli: Cli,
        home: Option<String>,
        path: String,
        bytes: u64,
        started: bool,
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
    let mut bytes = Vec::new();
    serde_json::to_writer(
        Limited {
            inner: &mut bytes,
            remaining: RECORD,
        },
        &record,
    )
    .context(RECORD_LIMIT)?;
    out.write_all(&(bytes.len() as u64).to_be_bytes())?;
    out.write_all(&bytes)?;
    Ok(())
}
fn read(input: &mut impl Read) -> Result<Record> {
    let mut size = [0u8; 8];
    input.read_exact(&mut size)?;
    let size = u64::from_be_bytes(size);
    ensure!(size <= RECORD, RECORD_LIMIT);
    let mut bytes = Vec::new();
    input.take(size).read_to_end(&mut bytes)?;
    ensure!(bytes.len() as u64 == size, "incomplete record");
    Ok(serde_json::from_slice(&bytes)?)
}

fn attachments(
    meta: &mut Meta,
    mut visit: impl FnMut(&mut Attachment) -> Result<()>,
) -> Result<()> {
    for file in meta
        .draft_files
        .iter_mut()
        .chain(meta.queue.iter_mut().flat_map(|q| q.attachments.iter_mut()))
    {
        visit(file)?;
    }
    Ok(())
}

fn item_attachments(
    items: &mut [Item],
    mut visit: impl FnMut(&mut Attachment) -> Result<()>,
) -> Result<()> {
    for item in items {
        if let ItemBody::User { attachments, .. } = &mut item.body {
            for file in attachments {
                visit(file)?;
            }
        }
    }
    Ok(())
}

// A round trip can bring two local copies of one original CLI upload into
// a session. Keep both local IDs (offline messages refer to them), but let
// the native prompt resolve to either only if their content is identical.
#[derive(Default)]
struct UploadAliases {
    resolved: HashMap<String, String>,
    checks: HashSet<(String, String)>,
}

impl UploadAliases {
    fn current(&mut self, stable: &str, path: &str) -> Result<()> {
        let id = stable.get(..32).context("invalid upload identifier")?;
        self.bind(id, path, true)
    }

    // Current filenames and original CLI IDs share one namespace per thread.
    // Prefer the current path for direct links, even if its alias came first.
    fn bind(&mut self, id: &str, path: &str, current: bool) -> Result<()> {
        ensure!(
            id.len() == 32 && id.bytes().all(|b| b.is_ascii_hexdigit()),
            "invalid upload identifier"
        );
        let previous = self
            .resolved
            .entry(id.to_ascii_lowercase())
            .or_insert_with(|| path.to_owned());
        if previous != path {
            let name = |path: &str| {
                Path::new(path)
                    .file_name()
                    .and_then(|name| name.to_str())
                    .map(str::to_owned)
                    .context("missing upload name")
            };
            self.checks.insert((name(previous)?, name(path)?));
            if current {
                path.clone_into(previous);
            }
        }
        Ok(())
    }

    fn collect(&mut self, items: &[Item], references: &BTreeMap<u64, Vec<String>>) -> Result<()> {
        let mut count = 0;
        for item in items {
            let ItemBody::User { attachments, .. } = &item.body else {
                continue;
            };
            if attachments.is_empty() {
                continue;
            }
            count += 1;
            let ids = references
                .get(&item.ord)
                .context("missing upload references")?;
            ensure!(ids.len() == attachments.len(), "invalid upload references");
            for (old, file) in ids.iter().zip(attachments) {
                self.bind(old, &file.path, false)?;
            }
        }
        ensure!(references.len() == count, "unexpected upload references");
        Ok(())
    }

    fn verify(self, root: &Path, name: impl Fn(&str) -> PathBuf) -> Result<()> {
        let mut known = HashMap::new();
        let mut digest = |key: String| -> Result<[u8; 32]> {
            if let Some(hash) = known.get(&key) {
                return Ok(*hash);
            }
            let mut file = crate::workspace::open_regular(root, &name(&key))?;
            let bytes = file.metadata()?.len();
            ensure!(bytes <= weft_proto::UPLOAD_LIMIT, "attachment changed");
            let hash = crate::transfer::file_digest(&mut file, bytes)?;
            known.insert(key, hash);
            Ok(hash)
        };
        for (a, b) in self.checks {
            ensure!(digest(a)? == digest(b)?, "conflicting upload contents");
        }
        Ok(())
    }
}

// Never use a source machine's absolute CLI override as a destination.
// Group presets sharing an override and keep separate homes separate.
fn home_id(key: &str, path: &str) -> String {
    use sha2::{Digest, Sha256};
    weft_common::relay::hex(&Sha256::digest(format!("{key}\0{path}")))
}

fn native_root(cli: Cli, cwd: &Path, env: &BTreeMap<String, String>) -> Result<PathBuf> {
    let home = dirs::home_dir().context("no home")?;
    let dir = |key: &str, default: &str| {
        crate::agent::env_dir(cwd, env, key).unwrap_or_else(|| home.join(default))
    };
    Ok(match cli {
        Cli::Claude => dir("CLAUDE_CONFIG_DIR", ".claude").join("projects"),
        Cli::Codex => dir("CODEX_HOME", ".codex").join("sessions"),
        Cli::Agy => home.join(".gemini/antigravity-cli/conversations"),
    })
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

pub(crate) fn thread_only(selection: Option<&[HistoryLink]>) -> bool {
    matches!(selection, Some([link]) if link.thread_only == Some(true) && link.worktree.is_none())
}

fn mapping(selection: Option<&[HistoryLink]>) -> Result<HashMap<&str, &HistoryLink>> {
    let mut links = HashMap::new();
    if let Some(rows) = selection {
        let mut targets = HashSet::new();
        for link in rows {
            ensure!(
                (link.thread_only.is_none() || thread_only(selection))
                    && link.source != link.target
                    && link.target.len() == 32
                    && link.target.bytes().all(|b| b.is_ascii_hexdigit())
                    && targets.insert(&link.target)
                    && links.insert(link.source.as_str(), link).is_none(),
                "invalid project session mapping"
            );
        }
    }
    Ok(links)
}

fn history_root(
    config: &Config,
    preset_id: &str,
    cli: Cli,
    cwd: &Path,
) -> Result<(PathBuf, Option<String>)> {
    let preset = config
        .presets
        .get(preset_id)
        .filter(|preset| preset.cli == cli)
        .context("choose a matching preset")?;
    environment_root(config, preset.env_id.as_deref(), cli, cwd)
}

fn environment_root(
    config: &Config,
    env_id: Option<&str>,
    cli: Cli,
    cwd: &Path,
) -> Result<(PathBuf, Option<String>)> {
    let env = config
        .profiles
        .env_at(env_id, cwd)
        .map_err(anyhow::Error::msg)?;
    let root = native_root(cli, cwd, &env)?;
    let custom = crate::agent::home_key(cli).and_then(|key| {
        let dir = crate::agent::env_dir(cwd, &env, key)?;
        Some(home_id(key, &dir.to_string_lossy()))
    });
    Ok((root, custom))
}

mod install;
mod layout;
mod links;
pub(crate) use layout::Layout;
mod receipt;
pub use receipt::{committed, matches, proof, release, Inventory};
pub(crate) use receipt::{confirm_checkout, installed, restored_checkouts};
mod native;
mod runs;
mod thread;
mod transcript;

pub fn pack(
    config: &Config,
    file: &mut File,
    selection: Option<&[HistoryLink]>,
    roots: &[String],
    space: Option<String>,
) -> Result<(Stats, Inventory, u32)> {
    let mut omitted = 0u32;
    let mut links = mapping(selection)?;
    let copies = links.clone();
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
    let mut uploads = BTreeMap::new();
    let mut aliases = UploadAliases::default();
    let mut histories = runs::Groups::default();
    let mut conn =
        Connection::open_with_flags(data.join("daemon.db"), OpenFlags::SQLITE_OPEN_READ_ONLY)?;
    let tx = conn.transaction()?;
    let source = layout::Source::scan(&tx, config, roots, selection)?;
    let inputs = source
        .paths
        .iter()
        .map(|p| p.to_string_lossy().into_owned())
        .collect::<Vec<_>>();
    let before = directories(&inputs)?;
    let exclusions = crate::transfer::exclusions::configured(config, &inputs)?;
    write(
        &mut out,
        Record::Start {
            space,
            copy: match selection {
                Some([link]) => Some(link.clone()),
                _ => None,
            },
            layout: source.layout.clone(),
            profiles: if selection.is_some() {
                Contents::default()
            } else {
                config.profiles.backup(config)?
            },
        },
    )?;
    // Include empty threads too. They may switch runs before recovery.
    let index = if selection.is_none() {
        config.sessions.keys().cloned().collect()
    } else {
        HashSet::new()
    };
    let owned: HashSet<String> = tx
        .prepare("SELECT cli_session FROM started")?
        .query_map([], |row| row.get(0))?
        .collect::<rusqlite::Result<_>>()?;
    for (id, spec) in &config.sessions {
        let selected = links.remove(id.as_str());
        if selection.is_some() && selected.is_none() {
            continue;
        }
        let preset = config
            .presets
            .get(&spec.preset_id)
            .context("missing preset")?;
        if let Some(link) = selected {
            ensure!(
                (!thread_only(selection) || !spec.archived)
                    && link.cli == preset.cli
                    && (thread_only(selection) || link.worktree == spec.worktree)
                    && link.run_id == spec.run_id
                    && roots.first() == Some(&spec.root),
                "source session changed"
            );
        }
        let mut meta =
            store::read_meta(&tx, id).with_context(|| format!("cannot read session {id}"))?;
        let source_rows = transcript::Source::new(&tx, id, &mut meta)?;
        let mut points = Points::new();
        ensure!(
            meta.creation.is_none(),
            "wait for thread registration to finish"
        );
        meta.timeline.ready_wake = None;
        meta.timeline.inherited = None;
        meta.timeline.creator = None;
        meta.timeline.first_delivery = None;
        meta.timeline.wake_paths.clear();
        if let Some(side) = &mut meta.side {
            if side.answer.is_none() && side.problem.is_empty() {
                side.problem = "The snapshot was taken before the answer arrived.".into();
            }
        }
        let cwd = crate::workspace::expand_home(&spec.cwd);
        let (root, home) = history_root(config, &spec.preset_id, preset.cli, &cwd)?;
        let scope = if home.is_some() && selection.is_none() {
            Some(Scope {
                env: preset.env_id.clone(),
            })
        } else {
            None
        };
        let missing = histories.collect(
            config,
            (preset.cli, root, home.clone()),
            &mut meta,
            &mut points,
            &source_rows,
            (&owned, &mut stats),
        )?;
        let mut relocate = |file: &mut Attachment| -> Result<()> {
            let source = crate::uploads::stored_name(&data.join("uploads"), Path::new(&file.path))
                .context("invalid upload path")?;
            let name =
                crate::uploads::archive_name(source, &file.name).map_err(anyhow::Error::msg)?;
            let (original, size) = uploads
                .entry(name.clone())
                .or_insert_with(|| (source.to_owned(), file.size));
            ensure!(source == original, "duplicate upload identifier");
            ensure!(
                file.size == *size && *size <= weft_proto::UPLOAD_LIMIT,
                "invalid attachment size"
            );
            file.path = name;
            Ok(())
        };
        aliases.resolved.clear();
        attachments(&mut meta, |file| {
            relocate(file)?;
            aliases.current(&file.path, &file.path)
        })?;
        if selected.is_some() {
            thread::retarget(&copies, &mut meta);
        }
        let folder = source.layout.at(&spec.cwd)?;
        source_rows.pack(
            &mut out,
            points,
            &copies,
            &mut aliases,
            relocate,
            |length, batch| Record::Session {
                id: id.clone(),
                cli: preset.cli,
                home,
                scope,
                folder,
                missing,
                meta: Box::new(meta),
                length,
                items: batch.items,
                points: batch.points,
                upload_ids: batch.upload_ids,
            },
        )?;
        thread::pack(&tx, &mut out, &spec.id, &copies)?;
    }
    ensure!(links.is_empty(), "source session disappeared");
    {
        let mut query =
            tx.prepare("SELECT branch,target,head,at FROM review_points WHERE directory=?1")?;
        for (folder, path) in source.paths.iter().enumerate() {
            let mut rows = query.query([path.to_str().context("invalid project directory")?])?;
            while let Some(row) = rows.next()? {
                write(
                    &mut out,
                    Record::Review {
                        folder,
                        branch: row.get(0)?,
                        target: row.get(1)?,
                        head: row.get(2)?,
                        at: row.get(3)?,
                    },
                )?;
            }
        }
    }
    let history = receipt::History::capture(&tx, index)?;
    tx.commit()?;
    let folder = data.join("uploads");
    aliases.verify(&folder, |name| PathBuf::from(&uploads[name].0))?;
    let mut inventory = receipt::Files::default();
    for (name, (source, expected)) in uploads {
        let mut input = crate::workspace::open_regular(&folder, Path::new(&source))?;
        let bytes = input.metadata()?.len();
        ensure!(
            bytes == expected && crate::workspace::single_link(&input)?,
            "attachment changed; check the original upload"
        );
        write(&mut out, Record::Upload { name, bytes })?;
        copy_exact(
            &mut inventory.record(source, bytes, &mut input),
            &mut out,
            bytes,
        )?;
        stats.files += 1;
    }
    let plain = restored_checkouts(data, &before)?;
    if selection.is_some_and(<[_]>::is_empty) {
        // Verify the recorded location before accepting a canonical path,
        // including one which resolves to a different installed checkout.
        for spec in config
            .sessions
            .values()
            .filter(|s| s.worktree.is_some() && roots.contains(&s.cwd))
        {
            let parent = crate::workspace::expand_home(&spec.root).canonicalize()?;
            let recorded = crate::workspace::expand_home(&spec.cwd);
            let root = &source.paths[source.layout.at(&spec.cwd)?];
            let projects = HashMap::from([(parent.clone(), 0)]);
            ensure!(
                layout::owner(&recorded, root, &projects)? == Some(0),
                "checkout repository changed"
            );
            if !plain.contains(root) || root.join(".git").try_exists()? {
                snapshot::check_checkout(root, &parent)?;
            }
        }
    }
    let mut repositories: Vec<Option<tempfile::TempDir>> = Vec::new();
    for (index, root) in source.paths.iter().enumerate() {
        let mut temp = tempfile::tempfile_in(data)?;
        let kind = match &source.layout.folders[index] {
            // A files-only copy can select an installed checkout as its root.
            _ if plain.contains(root) && !root.join(".git").try_exists()? => {
                snapshot::Source::Plain
            }
            None => snapshot::Source::Project,
            Some(tree) => snapshot::Source::Checkout {
                parent: &source.paths[tree.parent],
                frozen: repositories[tree.parent].as_ref().map(|dir| dir.path()),
            },
        };
        let (project, frozen) = snapshot::pack(root, data, &mut temp, &exclusions, kind)?;
        repositories.push(frozen);
        stats.files += project.files;
        stats.git |= project.git;
        omitted = omitted.saturating_add(project.skipped);
        let bytes = temp.stream_position()?;
        temp.rewind()?;
        write(&mut out, Record::Project { bytes })?;
        copy_exact(&mut temp, &mut out, bytes)?;
    }
    ensure!(before == directories(&inputs)?, "project directory changed");
    for ((_, _, home), group) in histories.groups {
        group.emit(home, data, &mut out, &owned, &mut stats)?;
    }
    write(&mut out, Record::End)?;
    out.inner.finish()?;
    Ok((stats, inventory.finish(history), omitted))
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

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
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
        Ok(meta) => ensure!(
            meta.is_dir() && !crate::workspace::linked(&meta),
            "expected a directory, not a link"
        ),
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
    ensure!(
        !target.try_exists()?,
        "a file already exists at the destination"
    );
    let mut out = tempfile::NamedTempFile::new_in(&parent)?;
    created.record(out.path(), &out.as_file().metadata()?, false)?;
    out.disable_cleanup(true);
    copy_exact(input, &mut out, bytes)?;
    out.as_file().sync_all()?;
    created.record(&target, &out.as_file().metadata()?, true)?;
    out.persist_noclobber(&target)?;
    Ok(())
}

/// A receipt binds the exact directories, not just their names. A directory
/// moved aside and replaced between installation and registration must fail.
pub fn directories(roots: &[String]) -> Result<Vec<(PathBuf, FileId)>> {
    roots.iter().map(|path| directory(path)).collect()
}

pub(crate) fn directory(path: &str) -> Result<(PathBuf, FileId)> {
    let path = crate::workspace::expand_home(path).canonicalize()?;
    let meta = path.symlink_metadata()?;
    ensure!(
        meta.is_dir() && !crate::workspace::linked(&meta),
        "missing project directory"
    );
    Ok((path, FileId::read(&meta)?))
}

// Resolve each preset in the checkout where its CLI will run. The same
// relative CLI override can name different homes on two branches.
// Installation and its proof must use
// the same homes even when an environment is edited during a long transfer.
pub(crate) fn project_homes(
    config: &Config,
    layout: &Layout,
    paths: &[PathBuf],
    links: &[HistoryLink],
    replacements: Option<&BTreeMap<String, String>>,
) -> Result<BTreeMap<String, PathBuf>> {
    let mut homes = BTreeMap::new();
    for link in links {
        let preset = replacements
            .and_then(|presets| presets.get(&link.preset_id))
            .unwrap_or(&link.preset_id);
        ensure!(
            config
                .presets
                .get(preset)
                .is_some_and(|preset| preset.cli == link.cli),
            "choose a matching preset"
        );
        let cwd = &paths[layout.for_project(link)?];
        let (root, _) = history_root(config, preset, link.cli, cwd)?;
        let root = installation_path(&root)?;
        let private = root.parent().context("invalid CLI home")?;
        ensure!(
            paths.iter().all(|path| !path.starts_with(private)),
            "choose a separate CLI home"
        );
        if link.thread_only == Some(true) {
            separate_home(&root, cwd)?;
        }
        homes.insert(link.target.clone(), root);
    }
    Ok(homes)
}

fn separate_home(home: &Path, project: &Path) -> Result<()> {
    let resolved = crate::transfer::exclusions::resolve_home(home)?;
    ensure!(
        !home.starts_with(project)
            && !resolved.starts_with(project)
            && !project.starts_with(resolved),
        "choose a CLI home outside the existing project"
    );
    Ok(())
}

// Resolve a trusted preset's sibling override against the final directory
// even before that directory exists. Never collapse a link followed by "..".
fn installation_path(path: &Path) -> Result<PathBuf> {
    ensure!(path.is_absolute(), "choose an absolute project path");
    let mut target = PathBuf::new();
    for part in path.components() {
        if part == std::path::Component::ParentDir {
            match target.symlink_metadata() {
                Ok(meta) => ensure!(meta.is_dir(), "invalid CLI home parent"),
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => (),
                Err(e) => return Err(e.into()),
            }
            ensure!(target.pop(), "invalid CLI home");
        } else {
            target.push(part);
        }
    }
    Ok(target)
}

// Keep project-local CLI homes in the private installation directory
// until the project is published. Receipts refer to their final paths.
fn staged_home(path: &Path, root: &Path, staged: &Path) -> Result<PathBuf> {
    let Ok(relative) = path.strip_prefix(root) else {
        return Ok(path.to_owned());
    };
    ensure!(
        relative
            .components()
            .all(|c| matches!(c, std::path::Component::Normal(_))),
        "invalid relative config directory"
    );
    Ok(staged.join(relative))
}

pub(crate) struct ProjectReceipt<'a> {
    pub links: &'a [HistoryLink],
    pub homes: &'a BTreeMap<String, PathBuf>,
    pub location: &'a Path,
    pub db: &'a Connection,
}

pub fn receipt(
    digest: &str,
    directories: &[(PathBuf, FileId)],
    project: Option<ProjectReceipt<'_>>,
) -> Result<String> {
    use sha2::{Digest, Sha256};
    let mut identities = BTreeMap::new();
    let binding = if let Some(project) = project {
        let root = &directories.first().context("missing project directory")?.0;
        // After installation, unresolved continuations and marks have been
        // cleared. These same durable references select the directories on
        // retries. An unrelated login may create a previously absent home.
        let mut native = project.db.prepare_cached(
            "SELECT 1 FROM sessions WHERE id=?1 AND (cli_session IS NOT NULL OR origin != 'null'
             OR EXISTS (SELECT 1 FROM items WHERE session=?1 AND point != 'null'))",
        )?;
        for link in project.links {
            let path = &project.homes[&link.target];
            if identities.contains_key(path) || !native.exists([&link.target])? {
                continue;
            }
            let meta = staged_home(path, root, project.location)?
                .symlink_metadata()
                .context("Project transfer unconfirmed. Restore the original CLI history directory and preset settings.")?;
            ensure!(meta.is_dir(), "expected a CLI history directory");
            identities.insert(path, FileId::read(&meta)?);
        }
        Some((project.links, project.homes, identities))
    } else {
        None
    };
    Ok(weft_common::relay::hex(&Sha256::digest(
        serde_json::to_vec(&(digest, directories, binding))?,
    )))
}

pub fn restore(
    config: &Config,
    file: &mut File,
    digest: &str,
    selection: Option<&[HistoryLink]>,
    index: Option<&str>,
    root: &Path,
    authorize: &dyn Fn() -> Result<()>,
) -> Result<()> {
    ensure!(
        selection.is_some()
            || config.presets.values().all(|p| p.env_id.is_none()) && config.sessions.is_empty(),
        "restore requires an empty machine"
    );
    authorize()?;
    config.profiles.restore(
        &config.data_dir,
        selection.is_some(),
        root,
        thread_only(selection),
        |journal| unpack(config, file, digest, journal, selection, index, authorize),
    )
}

fn unpack(
    config: &Config,
    file: &mut File,
    digest: &str,
    journal: &Restoration,
    selection: Option<&[HistoryLink]>,
    index: Option<&str>,
    authorize: &dyn Fn() -> Result<()>,
) -> Result<Option<Contents>> {
    let mut links = mapping(selection)?;
    let mut histories = install::Histories::new(&config.data_dir)?;
    let mut input = GzDecoder::new(file).take(LIMIT + 1);
    let Record::Start {
        space,
        copy,
        mut layout,
        mut profiles,
    } = read(&mut input)?
    else {
        anyhow::bail!("invalid archive header")
    };
    let project = selection.is_some();
    let existing = thread_only(selection);
    if existing || copy.is_some() {
        ensure!(
            selection == Some(copy.as_slice()),
            "destination project changed"
        );
    }
    layout.plan_names(!project || config.thread_switch)?;
    let paths = layout.paths(&journal.root, project)?;
    ensure!(!existing || paths.len() == 1, "unexpected worktree");
    let stage = if existing {
        &journal.root
    } else {
        &journal.projects
    };
    let stages = layout.paths(stage, project)?;
    let destinations = project_homes(config, &layout, &paths, selection.unwrap_or_default(), None)?;
    let original = if existing {
        Some(FileId::read(&journal.root.symlink_metadata()?)?)
    } else {
        None
    };
    let inputs = paths
        .iter()
        .map(|p| p.to_string_lossy().into_owned())
        .collect::<Vec<_>>();
    let exclusions = crate::transfer::exclusions::configured(config, &inputs)?;
    let mut backup = match (space, index) {
        (Some(raw), Some(hash)) if !project => {
            Some(crate::transfer::manifest::Backup::parse(&raw, hash)?)
        }
        (None, None) if project => None,
        _ => anyhow::bail!("incorrect archive type"),
    };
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
    profiles.normalize();
    if let Some(backup) = &backup {
        backup.validate_profiles(&profiles)?;
    }
    profiles.relocated.clear();
    let relative = std::mem::take(&mut profiles.relative);
    for env in profiles.environments.values_mut() {
        for key in ["CLAUDE_CONFIG_DIR", "CODEX_HOME"] {
            if let Some(value) = env.get_mut(key) {
                let id = home_id(key, value);
                let path = homes.join(&id).to_string_lossy().into_owned();
                if relative.contains(value) {
                    profiles.relative.insert(path.clone());
                }
                *value = path;
            }
        }
    }
    let uploads = config.data_dir.join("uploads");
    let mut files = HashMap::new();
    let mut aliases = UploadAliases::default();
    let mut inventory = receipt::Files::default();
    let mut sessions = HashSet::new();
    let mut current = None;
    let mut redirect = links::Links::new(&layout, &paths);
    loop {
        match read(&mut input)? {
            Record::Session {
                id,
                cli,
                home,
                scope,
                folder,
                missing,
                mut meta,
                length,
                items,
                points,
                upload_ids,
            } => {
                let cwd = paths.get(folder).context("unknown project folder")?;
                if let Some(id) = &home {
                    ensure!(
                        id.len() == 64 && id.bytes().all(|b| b.is_ascii_hexdigit()),
                        "invalid CLI home"
                    );
                }
                ensure!(
                    scope.is_some() == (home.is_some() && !project),
                    "invalid home scope"
                );
                let mut env_id = scope.as_ref().and_then(|s| s.env.clone());
                if let (Some(scope), Some(id)) = (scope, home.as_ref()) {
                    let key = crate::agent::home_key(cli).context("invalid home scope")?;
                    ensure!(
                        scope
                            .env
                            .as_ref()
                            .is_none_or(|id| profiles.environments.contains_key(id)),
                        "invalid CLI home"
                    );
                    let path = homes.join(id);
                    profiles
                        .relocated
                        .entry(scope.env.unwrap_or_default())
                        .or_default()
                        .entry(cwd.clone())
                        .or_default()
                        .insert(key.to_owned(), path.to_string_lossy().into_owned());
                }
                ensure!(
                    id.len() == 32 && id.bytes().all(|b| b.is_ascii_hexdigit()),
                    "invalid session id"
                );
                let source_id = id.clone();
                let destination;
                let id = if selection.is_some() {
                    let link = links
                        .remove(id.as_str())
                        .context("unexpected project session")?;
                    ensure!(
                        cli == link.cli
                            && !config.sessions.contains_key(&link.target)
                            && folder == layout.for_project(link)?,
                        "session changed or already exists"
                    );
                    env_id.clone_from(&config.presets[&link.preset_id].env_id);
                    destination = staged_home(&destinations[&link.target], &journal.root, stage)?;
                    link.target.clone()
                } else {
                    let (expected, directory) = backup
                        .as_mut()
                        .and_then(|backup| backup.sessions.remove(&id))
                        .context("unexpected backup session")?;
                    ensure!(
                        expected == cli && layout.at(&directory)? == folder,
                        "unexpected backup CLI or directory"
                    );
                    let mut env = BTreeMap::new();
                    if let Some(id) = &home {
                        let key =
                            crate::agent::home_key(cli).context("unexpected history scope")?;
                        ensure_dir(&homes, created)?;
                        env.insert(
                            key.to_owned(),
                            homes.join(id).to_string_lossy().into_owned(),
                        );
                    }
                    destination = staged_home(
                        &installation_path(&native_root(cli, cwd, &env)?)?,
                        &journal.root,
                        &journal.projects,
                    )?;
                    id
                };
                ensure!(sessions.insert(id.clone()), "duplicate session");
                layout.relocate_thread(&mut meta, &paths)?;
                if let Some(loss) = missing {
                    histories.missing.insert(id.clone(), loss);
                }
                let transcript = transcript::Restore {
                    source: &source_id,
                    id: &id,
                    tx: &tx,
                    length,
                };
                let batch = transcript::Batch {
                    items,
                    points,
                    upload_ids,
                };
                let (length, points) = transcript.install(
                    &mut input,
                    batch,
                    &mut meta,
                    &mut aliases,
                    &mut redirect,
                    |file| {
                        let stable = crate::uploads::archive_name(&file.path, &file.name)
                            .map_err(anyhow::Error::msg)?;
                        let (name, size) = files.entry(file.path.clone()).or_insert_with(|| {
                            let name = if project {
                                crate::uploads::storage_name(&file.name)
                            } else {
                                stable.clone()
                            };
                            (name, file.size)
                        });
                        ensure!(
                            file.size == *size && *size <= weft_proto::UPLOAD_LIMIT,
                            "invalid attachment size"
                        );
                        file.path = uploads.join(name.as_str()).to_string_lossy().into_owned();
                        Ok(stable)
                    },
                )?;
                runs::Install {
                    histories: &mut histories,
                    homes: &homes,
                    created,
                    project,
                    digest,
                }
                .thread(
                    &id,
                    (cli, home, &destination, env_id),
                    &mut meta,
                    &points,
                    length,
                )?;
                ensure!(
                    meta.wakes.len() <= crate::agenda::MAX_WAKES,
                    "too many scheduled wakes"
                );
                for entry in &mut meta.queue {
                    entry.revision = weft_common::new_id();
                    entry.notify = None;
                    entry.delivery = Some(weft_proto::SendStatus::Review);
                }
                for wake in &meta.wakes {
                    crate::agenda::check_text(&wake.text)?;
                }
                crate::agenda::disarm(&mut meta);
                meta.timeline.inherited = None;
                meta.timeline.creator = None;
                meta.timeline.first_delivery = None;
                store::put_meta(&tx, &id, &meta)?;
                current = Some(id);
            }
            Record::Review {
                folder,
                branch,
                target,
                head,
                at,
            } => {
                ensure!(!existing, "unexpected review checkpoint");
                let path = paths
                    .get(folder)
                    .and_then(|p| p.to_str())
                    .context("invalid review location")?;
                crate::workspace::check_revision(&head).map_err(anyhow::Error::msg)?;
                ensure!(
                    at >= 0
                        && !branch.is_empty()
                        && branch.len() <= 1024
                        && target.len() <= 1024
                        && (target.starts_with("refs/heads/")
                            || target.starts_with("refs/remotes/")),
                    "invalid review checkpoint"
                );
                tx.execute(
                    "INSERT INTO review_points VALUES(?1,?2,?3,?4,?5)",
                    rusqlite::params![path, branch, target, head, at],
                )?;
            }
            Record::Thread(mut entry) => {
                if let thread::Entry::Aside(note) = &mut entry {
                    note.cwd = layout.relocate(&note.cwd, &paths);
                    redirect.side(note);
                }
                let id = current.as_deref().context("missing thread")?;
                entry.install(&tx, id)?;
            }
            Record::Upload { name, bytes } => {
                let (name, expected) = files.remove(&name).context("unexpected upload")?;
                ensure!(bytes == expected, "attachment size mismatch");
                let mut measured = inventory.record(name.clone(), bytes, &mut input);
                output_file(&uploads, &name, &mut measured, bytes, created)?;
            }
            Record::Native {
                cli,
                home,
                path,
                bytes,
                started,
            } => {
                histories.stage(cli, home, path, &mut input, bytes, started)?;
            }
            Record::Project { bytes } => {
                ensure!(
                    !existing && count < paths.len() && bytes <= LIMIT,
                    "invalid project snapshot"
                );
                let mut temp = tempfile::tempfile_in(&config.data_dir)?;
                copy_exact(&mut input, &mut temp, bytes)?;
                temp.rewind()?;
                let tree = layout.folders[count]
                    .as_ref()
                    .map(|tree| stages[tree.parent].as_path());
                let staged = &stages[count];
                if tree.is_some() {
                    fs::create_dir_all(staged.parent().context("checkout parent")?)?;
                }
                if staged != &journal.projects {
                    fs::create_dir(staged)?;
                }
                snapshot::extract(
                    &mut temp,
                    staged,
                    &exclusions.project(&paths[count])?,
                    tree,
                    &paths[count],
                )?;
                count += 1;
            }
            Record::End => break,
            _ => anyhow::bail!("unexpected archive record"),
        }
    }
    ensure!(
        input.read(&mut [0])? == 0 && input.limit() > 0 && files.is_empty(),
        "damaged or incomplete snapshot"
    );
    aliases.verify(&uploads, |name| name.into())?;
    ensure!(links.is_empty(), "missing project sessions");
    ensure!(existing || count == paths.len(), "missing project files");
    if let Some(backup) = backup {
        ensure!(
            backup.sessions.is_empty() && backup.complete(&layout),
            "incomplete backup"
        );
    }
    let root = &journal.root;
    histories.install(&tx, &journal.projects, existing.then_some(root), created)?;
    let stage_id = FileId::read(&stage.symlink_metadata()?)?;
    ensure!(
        original.as_ref().is_none_or(|id| *id == stage_id),
        "destination project changed"
    );
    let mut directories = vec![(root.clone(), stage_id)];
    for (staged, path) in stages.iter().zip(&paths) {
        if path != root {
            directories.push((path.clone(), FileId::read(&staged.symlink_metadata()?)?));
        }
    }
    let origin = receipt(digest, &directories[..1], None)?;
    let installed = receipt(
        digest,
        &directories,
        selection.map(|links| ProjectReceipt {
            links,
            homes: &destinations,
            location: stage,
            db: &tx,
        }),
    )?;
    let history = receipt::History::capture(&tx, sessions)?;
    tx.commit()?;
    drop(staged);
    let mut conn = Connection::open(config.data_dir.join("daemon.db"))?;
    conn.execute(
        "ATTACH DATABASE ?1 AS incoming",
        [staging.path().to_str().context("invalid data directory")?],
    )?;
    let tx = conn.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
    if selection.is_some() {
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
        if !config.purged.is_empty() {
            tx.execute(
                "INSERT OR IGNORE INTO main.awaiting_index
                 SELECT id FROM incoming.sessions WHERE id IN (SELECT value FROM json_each(?1))",
                [serde_json::to_string(&config.purged)?],
            )?;
        }
    }
    tx.execute(
        "INSERT OR IGNORE INTO main.started (cli_session) SELECT cli_session FROM incoming.started",
        [],
    )?;
    // Name the copied columns explicitly on both connections.
    for (table, columns) in [
        ("sessions", "id,cli_session,title,seq,usage_in,usage_out,queue,side,mark,origin,usage_cached,default_model,checkpoint,timeline,wakes"),
        ("drafts", "id,draft,draft_files,draft_origin"),
        ("items", "session,ord,seq,id,body,point,at,parent,upload_ids"),
        ("review_points", "directory,branch,target,head,at"),
        ("withdrawn", "session,id"),
        ("asides", "session,series,number,exchange"),
    ] {
        tx.execute_batch(&format!("INSERT INTO main.{table} ({columns}) SELECT {columns} FROM incoming.{table}"))?;
    }
    tx.execute(
        "INSERT INTO archive_receipts (digest, required, restoration, origin, layout) VALUES (?1, ?2, ?3, ?4, ?5)",
        rusqlite::params![
            installed,
            serde_json::to_string(&inventory.finish(history))?,
            journal.id, origin, receipt::local_layout(&layout, &paths, &stages)?
        ],
    )?;
    if !project {
        journal.write_profiles(&config.data_dir, &profiles)?;
    }
    // Isolation or device revocation while unpacking cancels publication.
    // The journal rolls back the staged histories and uploads as usual.
    if let Some(identity) = original {
        ensure!(
            root.canonicalize()? == *root && FileId::read(&root.symlink_metadata()?)? == identity,
            "destination project changed"
        );
    } else {
        snapshot::publish(
            &journal.projects,
            root,
            root.parent().context("missing destination parent")?,
            authorize,
        )?;
    }
    authorize()?;
    tx.commit()?;
    Ok((!project).then_some(profiles))
}

pub(crate) mod exclusions;
pub(crate) mod manifest;
pub(crate) mod snapshot;
pub(crate) use snapshot::Stats;

use std::collections::HashMap;
use std::fs::{self, File};
use std::io::{Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use anyhow::{bail, ensure, Context, Result};
use base64::{engine::general_purpose::STANDARD, Engine};
use sha2::{Digest, Sha256};
use tokio::sync::{OwnedSemaphorePermit, Semaphore};
use weft_proto::{HistoryLink, Reply, Transfer};

const MAX_BYTES: u64 = 8 << 30;
const CHUNK: usize = 1024 * 1024;
const EXPIRE: Duration = Duration::from_secs(600);

pub(crate) fn file_digest(file: &mut std::fs::File, bytes: u64) -> Result<[u8; 32]> {
    let mut hash = Sha256::new();
    let mut buffer = vec![0; bytes.min(CHUNK as u64) as usize];
    let mut remaining = bytes;
    while remaining > 0 {
        let n = remaining.min(buffer.len() as u64) as usize;
        file.read_exact(&mut buffer[..n])?;
        hash.update(&buffer[..n]);
        remaining -= n as u64;
    }
    ensure!(file.read(&mut [0])? == 0, "file changed while reading");
    Ok(hash.finalize().into())
}

// Serialize publication with rollback and receipt checks. Before reporting
// absence, retire the receiver so a delayed Finish cannot publish it later.
static PUBLISH: Mutex<()> = Mutex::new(());

struct Incoming {
    path: PathBuf,
    copy: Option<CopyTarget>,
    bytes: u64,
    digest: String,
    written: u64,
    hash: Sha256,
}

// A preview pins the existing directory, or the parent of a new folder.
// Keep the requested spelling too, since an alias can move during upload.
struct CopyTarget {
    link: HistoryLink,
    requested: String,
    identity: crate::archive::FileId,
}

fn existing_project(
    config: &crate::session::Config,
    id: &str,
    path: &str,
) -> Result<(PathBuf, crate::archive::FileId)> {
    ensure!(
        config.projects.iter().any(|p| p.id == id && p.cwd == path),
        "destination project changed"
    );
    crate::archive::directory(path).context("destination project changed")
}

fn copy_target(
    config: &crate::session::Config,
    link: &HistoryLink,
    path: &str,
) -> Result<(PathBuf, crate::archive::FileId)> {
    if link.thread_only == Some(true) {
        return existing_project(config, &link.project_id, path);
    }
    ensure!(
        !path.chars().any(char::is_control)
            && (!path.starts_with('~') || path.starts_with("~/") || path.starts_with("~\\"))
            && !Path::new(path)
                .components()
                .any(|part| part == std::path::Component::ParentDir),
        "choose a new directory"
    );
    let root = destination(&config.data_dir, path)?;
    ensure!(
        !config.projects.iter().any(|p| {
            let registered = crate::workspace::expand_home(&p.cwd);
            p.id == link.project_id
                || registered == root
                || registered.file_name() == root.file_name()
                    && exclusions::resolve_home(&registered).is_ok_and(|p| p == root)
        }),
        "destination already exists; choose a new directory"
    );
    let parent = root.parent().context("missing destination parent")?;
    let identity = crate::archive::FileId::read(&parent.symlink_metadata()?)?;
    Ok((root, identity))
}

#[derive(PartialEq, Eq)]
pub enum Kind {
    Project { peer: String, index: String },
    Backup(String),
}

impl Kind {
    // Equal file snapshots are not interchangeable. Bind the receipt
    // to the opposite peer or the original index before path relocation.
    fn receipt_key(&self, digest: &str) -> String {
        match self {
            Self::Project { peer, index } => format!("project:{peer}:{index}:{digest}"),
            Self::Backup(index) => format!("backup:{index}:{digest}"),
        }
    }
}

struct Job {
    kind: Kind,
    file: File,
    incoming: Option<Incoming>,
    touched: Instant,
    _permit: OwnedSemaphorePermit,
    _activity: tokio::sync::RwLockReadGuard<'static, ()>,
}

#[derive(Clone)]
pub struct Transfers {
    jobs: Arc<Mutex<HashMap<String, Job>>>,
    slots: Arc<Semaphore>,
}

impl Default for Transfers {
    fn default() -> Self {
        Self {
            jobs: Arc::default(),
            slots: Arc::new(Semaphore::new(3)),
        }
    }
}

impl Transfers {
    pub async fn run(
        &self,
        config: Arc<crate::session::Config>,
        action: Transfer,
        kind: Kind,
        sessions: Vec<weft_proto::HistoryLink>,
        authorize: impl Fn() -> Result<()> + Send + 'static,
    ) -> Result<Reply, String> {
        let owner = self.clone();
        tokio::task::spawn_blocking(move || {
            owner.step(&config, action, kind, &sessions, &authorize)
        })
        .await
        .map_err(|error| error.to_string())?
        .map_err(|error| format!("{error:#}"))
    }

    fn step(
        &self,
        config: &crate::session::Config,
        action: Transfer,
        kind: Kind,
        sessions: &[weft_proto::HistoryLink],
        authorize: &dyn Fn() -> Result<()>,
    ) -> Result<Reply> {
        let data = config.data_dir.as_path();
        let selection = match &kind {
            Kind::Backup(index) => {
                ensure!(
                    index.len() == 44 && STANDARD.decode(index)?.len() == 32,
                    "invalid backup index"
                );
                None
            }
            Kind::Project { peer, index } => {
                ensure!(
                    peer.len() == 32
                        && index.len() == 64
                        && peer
                            .bytes()
                            .chain(index.bytes())
                            .all(|b| b.is_ascii_hexdigit()),
                    "invalid project index"
                );
                Some(sessions)
            }
        };
        ensure!(data.is_absolute(), "wait for registration");
        let activity = weft_common::release::ACTIVITY
            .try_read()
            .context("update in progress")?;
        let expired = "transfer expired; prepare another snapshot";
        authorize()?;
        let (action, raw) = match action {
            Transfer::PrepareArchive { space } => {
                let Kind::Backup(hash) = &kind else {
                    bail!("invalid archive")
                };
                (
                    manifest::Backup::parse(&space, hash)?.prepare(config)?,
                    Some(space),
                )
            }
            Transfer::Prepare { .. } if selection.is_none() => bail!("invalid source"),
            other => (other, None),
        };
        match action {
            Transfer::PrepareArchive { .. } => unreachable!(),
            Transfer::Prepare {
                roots,
                expected,
                presets,
            } => {
                let changed = "machine index changed; wait for synchronization and try again";
                ensure!(presets.len() == config.presets.len(), changed);
                for expected in presets {
                    let preset = config.presets.get(&expected.id).context(changed)?;
                    ensure!(
                        expected.cli == preset.cli
                            && expected.env_id == preset.env_id
                            && expected.provider_id == preset.provider_id,
                        changed
                    );
                }
                let count = selection.map_or(config.sessions.len(), <[_]>::len);
                if let Some([link]) = selection {
                    ensure!(
                        expected.first().is_some_and(|s| s.0 == link.source),
                        changed
                    );
                }
                ensure!(
                    expected.len() == count
                        && expected.iter().all(|(id, preset, cwd)| {
                            config
                                .sessions
                                .get(id)
                                .is_some_and(|s| s.preset_id == *preset && s.cwd == *cwd)
                        }),
                    changed
                );
                ensure!(
                    roots.len() <= 1024 && (selection.is_none() || roots.len() == 1),
                    "invalid project list"
                );
                let mut job = self.start(data, kind, activity)?;
                // A discussion can be rescued even if its original checkout is gone.
                let files: &[String] = if crate::archive::thread_only(selection) {
                    &[]
                } else {
                    &roots
                };
                let directories = crate::archive::directories(files)?;
                let (stats, inventory, skipped_projects) =
                    crate::archive::pack(config, &mut job.file, selection, &roots, raw)?;
                ensure!(
                    directories == crate::archive::directories(files)?,
                    "project directory changed"
                );
                let bytes = job.file.stream_position()?;
                ensure!(bytes <= MAX_BYTES, "project exceeds 8 GiB");
                job.file.rewind()?;
                let digest = STANDARD.encode(file_digest(&mut job.file, bytes)?);
                let proof = if selection.is_none() {
                    let receipt = crate::archive::receipt(
                        &job.kind.receipt_key(&digest),
                        &directories,
                        None,
                    )?;
                    Some(crate::archive::proof(data, &receipt, &inventory)?)
                } else {
                    None
                };
                authorize()?;
                Ok(Reply::ProjectSnapshot {
                    proof,
                    id: self.keep(job),
                    bytes,
                    digest,
                    files: stats.files,
                    skipped: stats.skipped,
                    git: stats.git,
                    omitted: skipped_projects,
                })
            }
            Transfer::Receive {
                space,
                path,
                bytes,
                digest,
            } => {
                ensure!(
                    (1..=MAX_BYTES).contains(&bytes) && STANDARD.decode(&digest)?.len() == 32,
                    "invalid project snapshot"
                );
                let (path, copy, space) = match (&kind, space) {
                    (Kind::Project { .. }, None) => (destination(data, &path)?, None, None),
                    (Kind::Project { index, .. }, Some(raw)) => {
                        let [link] = sessions else {
                            bail!("invalid thread copy")
                        };
                        let target = crate::access::identity(data)?.machine_id;
                        let original = manifest::project(&target, &raw, index, sessions)?;
                        ensure!(
                            original.projects[0].cwd == path
                                && (link.thread_only.is_none()
                                    || crate::archive::thread_only(selection)),
                            "destination project changed"
                        );
                        let (root, identity) = copy_target(config, link, &path)?;
                        let copy = CopyTarget {
                            link: link.clone(),
                            requested: path,
                            identity,
                        };
                        (root, Some(copy), None)
                    }
                    (Kind::Backup(hash), Some(raw)) => {
                        let target = crate::access::identity(data)?.machine_id;
                        let manifest = manifest::Backup::parse(&raw, hash)?;
                        let root = destination(data, &path)?;
                        let (space, _) = manifest.destination(&target, Some(&root), None)?;
                        (root, None, Some(space))
                    }
                    _ => bail!("invalid destination index"),
                };
                if copy.is_none() || !crate::archive::thread_only(selection) {
                    vacant(&path)?;
                }
                let mut job = self.start(data, kind, activity)?;
                job.incoming = Some(Incoming {
                    path,
                    copy,
                    bytes,
                    digest,
                    written: 0,
                    hash: Sha256::new(),
                });
                Ok(Reply::Receiving {
                    id: self.keep(job),
                    space,
                })
            }
            Transfer::Read { id, offset } => {
                let mut jobs = self.jobs.lock().unwrap();
                let job = jobs
                    .get_mut(&id)
                    .filter(|job| job.kind == kind)
                    .context(expired)?;
                ensure!(
                    job.incoming.is_none() && offset < job.file.metadata()?.len(),
                    "invalid snapshot offset"
                );
                job.touched = Instant::now();
                job.file.seek(SeekFrom::Start(offset))?;
                let mut chunk = Vec::with_capacity(CHUNK);
                (&mut job.file).take(CHUNK as u64).read_to_end(&mut chunk)?;
                Ok(Reply::ProjectChunk {
                    data: STANDARD.encode(chunk),
                })
            }
            Transfer::Write {
                id,
                offset,
                data: chunk,
            } => {
                ensure!(chunk.len() <= weft_proto::UPLOAD_PART, "chunk too large");
                let mut jobs = self.jobs.lock().unwrap();
                let job = jobs
                    .get_mut(&id)
                    .filter(|job| job.kind == kind)
                    .context(expired)?;
                let incoming = job.incoming.as_mut().context("not a destination")?;
                ensure!(
                    offset <= incoming.written
                        && !chunk.is_empty()
                        && chunk.len() as u64 <= incoming.bytes - offset,
                    "unexpected project chunk"
                );
                job.touched = Instant::now();
                job.file.seek(SeekFrom::Start(offset))?;
                // Retrying a lost acknowledgement can use different block
                // sizes. Verify the overlap and hash only the new suffix.
                let overlap = (incoming.written - offset).min(chunk.len() as u64) as usize;
                if overlap > 0 {
                    let mut previous = vec![0; overlap];
                    job.file.read_exact(&mut previous)?;
                    ensure!(previous == chunk[..overlap], "project chunk changed");
                }
                let rest = &chunk[overlap..];
                job.file.write_all(rest)?;
                incoming.hash.update(rest);
                incoming.written += rest.len() as u64;
                Ok(Reply::Transferred)
            }
            Transfer::Finish { id } => {
                let _guard = PUBLISH
                    .lock()
                    .map_err(|_| anyhow::anyhow!("restore interrupted"))?;
                let mut job = self.take(&id, &kind).context(expired)?;
                let incoming = job.incoming.context("not a destination")?;
                ensure!(
                    incoming.written == incoming.bytes
                        && STANDARD.encode(incoming.hash.finalize()) == incoming.digest,
                    "incomplete or damaged snapshot"
                );
                if let Some(copy) = &incoming.copy {
                    ensure!(
                        sessions == std::slice::from_ref(&copy.link),
                        "destination project changed"
                    );
                }
                if crate::archive::thread_only(selection) {
                    ensure!(incoming.copy.is_some(), "invalid thread copy");
                } else {
                    vacant(&incoming.path)?;
                }
                job.file.rewind()?;
                crate::archive::restore(
                    config,
                    &mut job.file,
                    &kind.receipt_key(&incoming.digest),
                    selection,
                    match &kind {
                        Kind::Backup(hash) => Some(hash.as_str()),
                        _ => None,
                    },
                    &incoming.path,
                    &|| {
                        authorize()?;
                        if let Some(copy) = &incoming.copy {
                            let (root, file) = copy_target(config, &copy.link, &copy.requested)?;
                            ensure!(
                                root == incoming.path && file == copy.identity,
                                "destination project changed"
                            );
                        }
                        Ok(())
                    },
                )?;
                Ok(Reply::Transferred)
            }
            Transfer::CheckProject {
                id,
                space,
                digest,
                presets,
            } => {
                let Kind::Project { peer, index } = &kind else {
                    anyhow::bail!("invalid project")
                };
                let _guard = PUBLISH
                    .try_lock()
                    .map_err(|_| anyhow::anyhow!("restore in progress"))?;
                self.take(&id, &kind);
                let device = crate::access::identity(data)?;
                let mut original = manifest::project(&device.machine_id, &space, index, sessions)?;
                let path = original.projects[0].cwd.clone();
                let root = crate::workspace::expand_home(&path);
                ensure!(root.is_absolute(), "invalid project path");
                let db = rusqlite::Connection::open_with_flags(
                    data.join("daemon.db"),
                    rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY,
                )?;
                let mut exists = db.prepare("SELECT 1 FROM sessions WHERE id=?1")?;
                let existing = crate::archive::thread_only(selection);
                let absent = if existing {
                    !exists.exists([&sessions[0].target])?
                } else {
                    matches!(root.symlink_metadata(), Err(e) if e.kind() == std::io::ErrorKind::NotFound)
                };
                for link in sessions {
                    ensure!(
                        exists.exists([&link.target])? != absent,
                        "project and sessions do not match"
                    );
                }
                if absent {
                    return Ok(Reply::ProjectStatus {
                        receipt: None,
                        space: None,
                    });
                }
                let key = kind.receipt_key(&digest);
                let root = root.canonicalize()?;
                if existing {
                    existing_project(config, &sessions[0].project_id, &path)?;
                }
                let layout = crate::archive::installed(data, &key, &root)?;
                let paths = layout.paths(&root, true)?;
                let mut names = paths
                    .iter()
                    .map(|p| p.to_string_lossy().into_owned())
                    .collect::<Vec<_>>();
                let directories = crate::archive::directories(&names)?;
                let mut locations = HashMap::new();
                for link in sessions {
                    locations.insert(
                        &link.target,
                        paths[layout.for_project(link)?]
                            .to_string_lossy()
                            .into_owned(),
                    );
                }
                if !existing {
                    original.projects[0].cwd = root.to_string_lossy().into_owned();
                }
                // Resolve the chosen presets, keeping the old keys in the receipt.
                // Neither a new history directory nor a different CLI can match.
                let homes = crate::archive::project_homes(
                    config,
                    &layout,
                    &paths,
                    sessions,
                    presets.as_ref(),
                )?;
                let digest = crate::archive::receipt(
                    &key,
                    &directories,
                    Some(crate::archive::ProjectReceipt {
                        links: sessions,
                        homes: &homes,
                        location: &directories[0].0,
                        db: &db,
                    }),
                )?;
                ensure!(
                    crate::archive::matches(data, &digest, None)?,
                    "The project transfer is unconfirmed. Restore the project directory and the destination presets’ CLI settings, then retry."
                );
                // These are existing destination presets, not instructions
                // to create them. Sign the exact settings verified above so
                // an edit in another window cannot silently redirect history.
                let mut included = std::collections::HashSet::new();
                for row in &mut original.sessions {
                    if !existing {
                        row.cwd = locations.remove(&row.id).context("missing checkout")?;
                    }
                    if let Some(preset) = presets.as_ref().and_then(|m| m.get(&row.preset_id)) {
                        row.preset_id.clone_from(preset);
                    }
                    if included.insert(&row.preset_id) {
                        original
                            .presets
                            .push(config.presets[&row.preset_id].clone());
                    }
                }
                let signed = serde_json::to_vec(&original)?;
                // Verification may have streamed gigabytes of attachments.
                // The requested directory must still be the one we verified.
                if sessions.len() == 1 {
                    names[0] = path;
                    ensure!(
                        crate::archive::directories(&names)? == directories,
                        "destination project changed"
                    );
                }
                Ok(Reply::ProjectStatus {
                    receipt: Some(crate::access::installation(
                        &device, "project", peer, &signed,
                    )?),
                    space: Some(Box::new(original)),
                })
            }
            Transfer::CheckArchive {
                digest,
                proof,
                space,
                root,
                replaces,
            } => {
                let Kind::Backup(hash) = &kind else {
                    bail!("invalid archive")
                };
                let _guard = PUBLISH
                    .try_lock()
                    .map_err(|_| anyhow::anyhow!("restore in progress"))?;
                manifest::Backup::parse(&space, hash)?.verify(
                    config,
                    &kind.receipt_key(&digest),
                    root,
                    proof,
                    replaces,
                )
            }
            Transfer::Cancel { id } => {
                self.take(&id, &kind);
                Ok(Reply::Transferred)
            }
        }
    }

    fn take(&self, id: &str, kind: &Kind) -> Option<Job> {
        let mut jobs = self.jobs.lock().unwrap();
        jobs.get(id).filter(|job| &job.kind == kind)?;
        jobs.remove(id)
    }

    fn start(
        &self,
        data: &Path,
        kind: Kind,
        activity: tokio::sync::RwLockReadGuard<'static, ()>,
    ) -> Result<Job> {
        let permit = self
            .slots
            .clone()
            .try_acquire_owned()
            .context("finish an existing transfer first")?;
        Ok(Job {
            kind,
            file: tempfile::tempfile_in(data)?,
            incoming: None,
            touched: Instant::now(),
            _permit: permit,
            _activity: activity,
        })
    }

    fn keep(&self, mut job: Job) -> String {
        let id = weft_common::new_id();
        job.touched = Instant::now();
        self.jobs.lock().unwrap().insert(id.clone(), job);
        let (jobs, key) = (self.jobs.clone(), id.clone());
        tokio::spawn(async move {
            let mut delay = EXPIRE;
            loop {
                tokio::time::sleep(delay).await;
                let Ok(mut jobs) = jobs.try_lock() else {
                    delay = Duration::from_secs(1);
                    continue;
                };
                let Some(job) = jobs.get(&key) else { break };
                if let Some(left) = EXPIRE.checked_sub(job.touched.elapsed()) {
                    delay = left;
                } else {
                    jobs.remove(&key);
                    break;
                }
            }
        });
        id
    }
}

fn destination(data: &Path, path: &str) -> Result<PathBuf> {
    let path = crate::workspace::expand_home(path);
    ensure!(path.is_absolute(), "choose an absolute destination path");
    let parent = path
        .parent()
        .context("choose a new directory")?
        .canonicalize()
        .context("destination parent must exist")?;
    let name = path.file_name().context("choose a new directory")?;
    let path = parent.join(name);
    ensure!(
        parent.is_dir() && !parent.starts_with(data.canonicalize()?),
        "choose a project outside the daemon data directory"
    );
    Ok(path)
}

fn vacant(path: &Path) -> Result<()> {
    match fs::symlink_metadata(path) {
        Ok(_) => bail!("destination already exists; choose a new directory"),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(error.into()),
    }
}

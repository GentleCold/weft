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
use weft_proto::{Reply, Transfer};

const MAX_BYTES: u64 = 8 << 30;
const CHUNK: usize = 1024 * 1024;
const EXPIRE: Duration = Duration::from_secs(600);

struct Incoming {
    path: PathBuf,
    bytes: u64,
    digest: String,
    written: u64,
    hash: Sha256,
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub enum Kind {
    Files,
    Backup,
    History,
}

struct Job {
    kind: Kind,
    group: Option<String>,
    file: File,
    incoming: Option<Incoming>,
    touched: Instant,
    preparing: std::sync::Weak<()>,
    _permit: OwnedSemaphorePermit,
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

fn receipt(
    path: &Path,
    files: &str,
    history: &str,
    links: &[weft_proto::HistoryLink],
) -> Result<String> {
    let value = serde_json::to_vec(&(path, files, history, links))?;
    Ok(STANDARD.encode(Sha256::digest(value)))
}

impl Transfers {
    pub async fn run(
        &self,
        config: Arc<crate::session::Config>,
        action: Transfer,
        kind: Kind,
        sessions: Vec<weft_proto::HistoryLink>,
    ) -> Result<Reply, String> {
        let owner = self.clone();
        tokio::task::spawn_blocking(move || owner.step(&config, action, kind, &sessions))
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
    ) -> Result<Reply> {
        let data = config.data_dir.as_path();
        let selection = (kind == Kind::History).then_some(sessions);
        ensure!(data.is_absolute(), "wait for registration");
        let _active = weft_common::release::ACTIVITY
            .try_read()
            .context("update in progress")?;
        let expired = "transfer expired; prepare another snapshot";
        match action {
            Transfer::Prepare {
                path,
                group,
                roots,
                expected,
                bots,
            } => {
                let changed = "machine index changed; wait for synchronization and try again";
                if let Some(bots) = bots {
                    ensure!(bots.len() == config.bots.len(), changed);
                    for expected in bots {
                        let bot = config.bots.get(&expected.id).context(changed)?;
                        let env = bot
                            .env_id
                            .as_ref()
                            .or_else(|| (!bot.env.is_empty()).then_some(&bot.id));
                        let provider = bot.provider_id.as_ref().or_else(|| {
                            (!bot.native_auth && config.provider.is_some())
                                .then_some(&bot.machine_id)
                        });
                        ensure!(
                            expected.cli == bot.cli
                                && expected.env_id.as_ref() == env
                                && expected.provider_id.as_ref() == provider,
                            changed
                        );
                    }
                }
                if let Some(expected) = expected {
                    ensure!(
                        (kind == Kind::Backup && expected.len() == config.sessions.len()
                            || kind == Kind::History && expected.len() == sessions.len())
                            && expected.iter().all(|(id, bot, cwd)| {
                                config
                                    .sessions
                                    .get(id)
                                    .is_some_and(|s| s.bot_id == *bot && s.cwd == *cwd)
                            }),
                        changed
                    );
                }
                let mut job = self.start(data, kind, group)?;
                // The archive can take longer than an idle transfer. Pin
                // an existing sibling while this snapshot is being built.
                // A failed preparation drops the guard on every return path.
                let guard = Arc::new(());
                if let Some(group) = &job.group {
                    for sibling in self.jobs.lock().unwrap().values_mut() {
                        if sibling.group.as_ref() == Some(group) {
                            sibling.preparing = Arc::downgrade(&guard);
                        }
                    }
                }
                ensure!(
                    roots.is_none() || kind == Kind::Backup,
                    "unexpected project list"
                );
                let (stats, persisted, skipped_projects) = if kind == Kind::Files {
                    let source = crate::workspace::expand_home(&path).canonicalize()?;
                    let stats = snapshot::with_homes(config, || {
                        snapshot::pack(&source, data, &mut job.file)
                    })?;
                    (stats, Default::default(), 0)
                } else if let Some(roots) = &roots {
                    snapshot::with_homes(config, || {
                        crate::archive::pack(config, &mut job.file, selection, Some(roots))
                    })?
                } else {
                    crate::archive::pack(config, &mut job.file, selection, None)?
                };
                let bytes = job.file.stream_position()?;
                ensure!(bytes <= MAX_BYTES, "project exceeds 8 GiB");
                job.file.rewind()?;
                let mut hash = Sha256::new();
                let mut buffer = vec![0; CHUNK];
                loop {
                    let count = job.file.read(&mut buffer)?;
                    if count == 0 {
                        break;
                    }
                    hash.update(&buffer[..count]);
                }
                let digest = STANDARD.encode(hash.finalize());
                if kind == Kind::Backup {
                    crate::archive::remember(
                        &rusqlite::Connection::open(data.join("daemon.db"))?,
                        &digest,
                        &persisted,
                        None,
                    )?;
                }
                Ok(Reply::ProjectSnapshot {
                    id: self.keep(job),
                    bytes,
                    digest,
                    files: stats.files,
                    skipped: stats.skipped,
                    git: stats.git,
                    omitted: roots.map(|_| skipped_projects),
                })
            }
            Transfer::Receive {
                path,
                group,
                bytes,
                digest,
            } => {
                ensure!(
                    (1..=MAX_BYTES).contains(&bytes) && STANDARD.decode(&digest)?.len() == 32,
                    "invalid project snapshot"
                );
                let path = if kind == Kind::History || kind == Kind::Backup && path.is_empty() {
                    data.to_owned()
                } else {
                    let path = crate::workspace::expand_home(&path);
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
                    vacant(&path)?;
                    path
                };
                let mut job = self.start(data, kind, group)?;
                job.incoming = Some(Incoming {
                    path,
                    bytes,
                    digest,
                    written: 0,
                    hash: Sha256::new(),
                });
                Ok(Reply::Receiving { id: self.keep(job) })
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
            Transfer::Write { id, offset, data } => {
                ensure!(data.len() <= CHUNK.div_ceil(3) * 4, "chunk too large");
                let chunk = STANDARD.decode(data)?;
                let mut jobs = self.jobs.lock().unwrap();
                let job = jobs
                    .get_mut(&id)
                    .filter(|job| job.kind == kind)
                    .context(expired)?;
                let incoming = job.incoming.as_mut().context("not a destination")?;
                if offset < incoming.written && incoming.written - offset == chunk.len() as u64 {
                    job.file.seek(SeekFrom::Start(offset))?;
                    let mut last = vec![0; chunk.len()];
                    job.file.read_exact(&mut last)?;
                    ensure!(last == chunk, "project chunk changed");
                    job.touched = Instant::now();
                    return Ok(Reply::Transferred);
                }
                ensure!(
                    incoming.written == offset
                        && !chunk.is_empty()
                        && chunk.len() as u64 <= incoming.bytes - offset,
                    "unexpected project chunk"
                );
                job.touched = Instant::now();
                job.file.seek(SeekFrom::Start(offset))?;
                job.file.write_all(&chunk)?;
                incoming.hash.update(&chunk);
                incoming.written += chunk.len() as u64;
                Ok(Reply::Transferred)
            }
            Transfer::Finish { id, project } => {
                let verified = |id: &str, kind| -> Result<(File, Incoming)> {
                    let mut job = self.take(id, kind).context(expired)?;
                    let incoming = job.incoming.context("not a destination")?;
                    ensure!(
                        incoming.written == incoming.bytes
                            && STANDARD.encode(incoming.hash.clone().finalize()) == incoming.digest,
                        "incomplete or damaged project snapshot"
                    );
                    job.file.rewind()?;
                    Ok((job.file, incoming))
                };
                let (mut file, incoming) = verified(&id, kind)?;
                match kind {
                    Kind::Backup => {
                        let root = (incoming.path != data).then_some(incoming.path.as_path());
                        crate::archive::restore(
                            config,
                            &mut file,
                            &incoming.digest,
                            None,
                            root,
                            || Ok(()),
                        )?;
                    }
                    Kind::Files => {
                        vacant(&incoming.path)?;
                        snapshot::stage(&mut file, &incoming.path)?()?;
                    }
                    Kind::History => {
                        let (mut files, target) =
                            verified(&project.context("missing project")?, Kind::Files)?;
                        vacant(&target.path)?;
                        let install = snapshot::stage(&mut files, &target.path)?;
                        crate::archive::restore(
                            config,
                            &mut file,
                            &receipt(&target.path, &target.digest, &incoming.digest, sessions)?,
                            selection,
                            None,
                            install,
                        )?;
                    }
                }
                Ok(Reply::Transferred)
            }
            Transfer::CheckProject {
                path,
                files,
                history,
            } => {
                ensure!(
                    kind == Kind::History && !sessions.is_empty(),
                    "invalid project"
                );
                let path = crate::workspace::expand_home(&path);
                ensure!(path.symlink_metadata()?.is_dir(), "missing project");
                let digest = receipt(&path.canonicalize()?, &files, &history, sessions)?;
                let db = rusqlite::Connection::open_with_flags(
                    data.join("daemon.db"),
                    rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY,
                )?;
                ensure!(
                    db.table_exists(None, "project_receipts")?
                        && db
                            .prepare("SELECT 1 FROM project_receipts WHERE digest=?1")?
                            .exists([digest])?,
                    "unconfirmed project transfer"
                );
                let mut exists = db.prepare("SELECT 1 FROM sessions WHERE id=?1")?;
                for link in sessions {
                    ensure!(exists.exists([&link.target])?, "missing project session");
                }
                Ok(Reply::Transferred)
            }
            Transfer::CheckArchive { digest, path } => {
                let digest = if let Some(path) = path {
                    let root = crate::workspace::expand_home(&path).canonicalize()?;
                    crate::archive::restore_digest(&digest, &root)?
                } else {
                    digest
                };
                ensure!(
                    kind == Kind::Backup && crate::archive::matches(data, &digest)?,
                    "backup does not match this machine"
                );
                Ok(Reply::Transferred)
            }
            Transfer::Cancel { id } => {
                self.take(&id, kind);
                Ok(Reply::Transferred)
            }
        }
    }

    fn take(&self, id: &str, kind: Kind) -> Option<Job> {
        let mut jobs = self.jobs.lock().unwrap();
        jobs.get(id).filter(|job| job.kind == kind)?;
        jobs.remove(id)
    }

    fn start(&self, data: &Path, kind: Kind, group: Option<String>) -> Result<Job> {
        let permit = self
            .slots
            .clone()
            .try_acquire_owned()
            .context("finish an existing transfer first")?;
        ensure!(
            group
                .as_ref()
                .is_none_or(|id| id.len() == 32 && id.bytes().all(|b| b.is_ascii_hexdigit())),
            "invalid group"
        );
        Ok(Job {
            group,
            kind,
            file: tempfile::tempfile_in(data)?,
            incoming: None,
            touched: Instant::now(),
            preparing: std::sync::Weak::new(),
            _permit: permit,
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
                if job.preparing.strong_count() != 0 {
                    delay = Duration::from_secs(1);
                    continue;
                }
                let last = if let Some(group) = &job.group {
                    jobs.values()
                        .filter(|other| other.group.as_ref() == Some(group))
                        .map(|other| other.touched)
                        .max()
                        .unwrap_or(job.touched)
                } else {
                    job.touched
                };
                if let Some(left) = EXPIRE.checked_sub(last.elapsed()) {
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

fn vacant(path: &Path) -> Result<()> {
    match fs::symlink_metadata(path) {
        Ok(_) => bail!("destination already exists; choose a new directory"),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(error.into()),
    }
}

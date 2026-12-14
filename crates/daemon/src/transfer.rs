mod snapshot;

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

struct Job {
    file: File,
    incoming: Option<Incoming>,
    touched: Instant,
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

impl Transfers {
    pub async fn run(&self, data: &Path, action: Transfer) -> Result<Reply, String> {
        let (owner, data) = (self.clone(), data.to_owned());
        tokio::task::spawn_blocking(move || owner.step(&data, action))
            .await
            .map_err(|error| error.to_string())?
            .map_err(|error| format!("{error:#}"))
    }

    fn step(&self, data: &Path, action: Transfer) -> Result<Reply> {
        let _active = weft_common::release::ACTIVITY
            .try_read()
            .context("update in progress")?;
        let expired = "transfer expired; prepare another snapshot";
        match action {
            Transfer::Prepare { path } => {
                let mut job = self.start(data)?;
                let source = crate::workspace::expand_home(&path).canonicalize()?;
                let private = data.canonicalize()?;
                ensure!(
                    source.is_dir()
                        && !private.starts_with(&source)
                        && !source.starts_with(private),
                    "choose a project outside the daemon data directory"
                );
                let stats = snapshot::pack(&source, data, &mut job.file)?;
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
                Ok(Reply::ProjectSnapshot {
                    id: self.keep(job),
                    bytes,
                    digest: STANDARD.encode(hash.finalize()),
                    files: stats.files,
                    skipped: stats.skipped,
                    git: stats.git,
                })
            }
            Transfer::Receive {
                path,
                bytes,
                digest,
            } => {
                ensure!(
                    (1..=MAX_BYTES).contains(&bytes) && STANDARD.decode(&digest)?.len() == 32,
                    "invalid project snapshot"
                );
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
                let mut job = self.start(data)?;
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
                let job = jobs.get_mut(&id).context(expired)?;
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
                let job = jobs.get_mut(&id).context(expired)?;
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
            Transfer::Finish { id } => {
                let mut job = self.jobs.lock().unwrap().remove(&id).context(expired)?;
                let incoming = job.incoming.context("not a destination")?;
                ensure!(
                    incoming.written == incoming.bytes
                        && STANDARD.encode(incoming.hash.finalize()) == incoming.digest,
                    "incomplete or damaged project snapshot"
                );
                job.file.rewind()?;
                vacant(&incoming.path)?;
                snapshot::unpack(&mut job.file, &incoming.path)?;
                Ok(Reply::Transferred)
            }
            Transfer::Cancel { id } => {
                self.jobs.lock().unwrap().remove(&id);
                Ok(Reply::Transferred)
            }
        }
    }

    fn start(&self, data: &Path) -> Result<Job> {
        let permit = self
            .slots
            .clone()
            .try_acquire_owned()
            .context("finish an existing transfer first")?;
        Ok(Job {
            file: tempfile::tempfile_in(data)?,
            incoming: None,
            touched: Instant::now(),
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

fn vacant(path: &Path) -> Result<()> {
    match fs::symlink_metadata(path) {
        Ok(_) => bail!("destination already exists; choose a new directory"),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(error.into()),
    }
}

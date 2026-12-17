//! Files a client sends along with a message. They lie in one directory of
//! the daemon's data until no session names them: the store drops a file
//! with the last session whose messages hold it, and one that no message
//! ever named goes after a day.

use std::collections::HashSet;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use anyhow::{ensure, Context};
use tempfile::NamedTempFile;
use weft_proto::{Attachment, Reply, UploadPart, UPLOAD_LIMIT};

use crate::workspace;

const PART: &str = ".weft-part-";

pub(crate) fn directory(dir: &Path) -> bool {
    dir.symlink_metadata()
        .is_ok_and(|meta| meta.is_dir() && !workspace::linked(&meta))
}

fn managed(name: &str) -> bool {
    let Some(id) = name.get(..32) else {
        return false;
    };
    let suffix = &name[32..];
    id.bytes().all(|c| c.is_ascii_hexdigit())
        && (suffix.is_empty()
            || suffix
                .strip_prefix('-')
                .is_some_and(|file| !file.is_empty())
            || suffix.strip_prefix('.').is_some_and(|ext| {
                (1..=16).contains(&ext.len()) && ext.bytes().all(|c| c.is_ascii_alphanumeric())
            }))
}

// The same installation may be opened through another directory name.
// Treat unresolved aliases conservatively during cleanup, but accept only
// a verified directory for incoming paths and archive reads.
pub(crate) fn stored_name<'a>(dir: &Path, path: &'a Path) -> Option<&'a str> {
    let name = path.file_name()?.to_str()?;
    let parent = path.parent()?;
    if !path.is_absolute() || !managed(name) || !path.to_str()?.ends_with(name) || !directory(dir) {
        return None;
    }
    (parent == dir || parent.canonicalize().ok()? == dir.canonicalize().ok()?).then_some(name)
}

#[derive(Default)]
pub(crate) struct References(HashSet<String>);

impl References {
    pub(crate) fn id(path: &Path) -> Option<String> {
        Some(path.file_name()?.to_str()?.get(..32)?.to_ascii_lowercase())
    }

    pub fn contains(&self, path: &Path) -> bool {
        Self::id(path).is_some_and(|id| self.0.contains(&id))
    }
}

/// How long a file waits for the message that names it.
const UNSENT_KEPT: Duration = Duration::from_secs(24 * 60 * 60);
#[derive(Clone)]
pub struct Uploads {
    dir: Arc<PathBuf>,
    // Set under the SQLite writer lock, cleared after unlinking. The
    // foreground writer never waits on another thread's file operations.
    retiring: Arc<Mutex<References>>,
}

impl Uploads {
    pub fn new(dir: PathBuf) -> Self {
        Self {
            dir: Arc::new(dir),
            retiring: Arc::default(),
        }
    }

    pub fn receiver(&self) -> Receiver {
        Receiver {
            dir: self.dir.clone(),
            partial: None,
        }
    }

    /// Checks that every one of `attachments` is a file kept here, so a
    /// message cannot name any other file of the machine as its own.
    /// Called on the store's writer thread, in order with session deletion.
    pub fn check(&self, attachments: &[Attachment]) -> Result<(), String> {
        for attachment in attachments {
            let path = Path::new(&attachment.path);
            let kept = attachment.size <= weft_proto::UPLOAD_LIMIT
                && !self.retiring.lock().unwrap().contains(path)
                && stored_name(&self.dir, path).is_some_and(|name| {
                    workspace::open_regular(&self.dir, Path::new(name)).is_ok_and(|file| {
                        workspace::single_link(&file).unwrap_or(false)
                            && file
                                .metadata()
                                .is_ok_and(|meta| meta.len() == attachment.size)
                    })
                });
            if !kept {
                return Err(format!(
                    "{} is no longer on the machine; attach it again",
                    attachment.name
                ));
            }
        }
        Ok(())
    }

    /// One collector per store. Reserve only this page while releasing
    /// the database lock. Never unlink on a failed commit.
    pub(crate) fn retire(
        &self,
        paths: Vec<String>,
        commit: impl FnOnce() -> anyhow::Result<()>,
    ) -> anyhow::Result<()> {
        let ids = paths
            .iter()
            .filter_map(|p| References::id(Path::new(p)))
            .collect();
        *self.retiring.lock().unwrap() = References(ids);
        let result = commit();
        if result.is_ok() {
            for path in paths {
                if let Some(name) = stored_name(&self.dir, Path::new(&path)) {
                    unlink(&self.dir.join(name));
                }
            }
        }
        *self.retiring.lock().unwrap() = References::default();
        result
    }

    /// Check only stale managed files. An empty directory needs no
    /// ownership traversal, no matter how large the message history.
    pub(crate) fn sweep(
        &self,
        mut held: impl FnMut(&str) -> anyhow::Result<bool>,
    ) -> anyhow::Result<()> {
        if !directory(&self.dir) {
            return Ok(());
        }
        let entries = std::fs::read_dir(&*self.dir)?;
        for entry in entries.flatten() {
            let path = entry.path();
            let Some(name) = path.file_name().and_then(|name| name.to_str()) else {
                continue;
            };
            let partial = name.strip_prefix(PART).is_some_and(|suffix| {
                suffix.len() == 12 && suffix.bytes().all(|c| c.is_ascii_alphanumeric())
            });
            if !partial && !managed(name) {
                continue;
            }
            let Ok(meta) = path.symlink_metadata() else {
                continue;
            };
            let waited = meta.modified().ok().and_then(|at| at.elapsed().ok());
            let stale = waited.is_some_and(|waited| waited > UNSENT_KEPT);
            if stale
                && meta.is_file()
                && !workspace::linked(&meta)
                && (partial || !held(&name[..32].to_ascii_lowercase())?)
            {
                unlink(&path);
            }
        }
        Ok(())
    }
}

fn unlink(path: &Path) {
    if let Err(error) = std::fs::remove_file(path) {
        if error.kind() != std::io::ErrorKind::NotFound {
            tracing::warn!(%error, "upload removal deferred until a future sweep");
        }
    }
}

/// A connection can leave at most one partial file. It has no public path
/// and its temporary name is never accepted as a message attachment.
pub struct Receiver {
    dir: Arc<PathBuf>,
    partial: Option<Partial>,
}

struct Partial {
    session: String,
    id: String,
    size: u32,
    written: u32,
    name: String,
    mime: &'static str,
    file: NamedTempFile,
}

impl Receiver {
    pub fn write(&mut self, session: String, part: UploadPart) -> anyhow::Result<Reply> {
        let UploadPart {
            id,
            name,
            size,
            offset,
            data: bytes,
        } = part;
        ensure!(
            size as u64 <= UPLOAD_LIMIT && bytes.len() <= weft_proto::UPLOAD_PART,
            "file or part too large"
        );
        ensure!(
            id.len() == 32 && id.bytes().all(|b| b.is_ascii_hexdigit()),
            "invalid upload id"
        );
        let name = name.rsplit(['/', '\\']).next().unwrap_or_default();
        ensure!(
            !name.is_empty() && name.len() <= 1024,
            "invalid upload name"
        );
        ensure!(
            offset <= size
                && bytes.len() <= (size - offset) as usize
                && (!bytes.is_empty() || size == 0),
            "unexpected upload length"
        );
        let mut upload = if offset == 0 {
            self.partial = None;
            std::fs::create_dir_all(&*self.dir)?;
            ensure!(directory(&self.dir), "invalid uploads directory");
            let mime = picture(&bytes)
                .or_else(|| workspace::mime_of(Path::new(name)))
                .unwrap_or(if std::str::from_utf8(&bytes).is_ok() {
                    "text/plain"
                } else {
                    "application/octet-stream"
                });
            Partial {
                session,
                id,
                name: name.to_owned(),
                mime,
                size,
                written: 0,
                file: tempfile::Builder::new()
                    .prefix(PART)
                    .rand_bytes(12)
                    .tempfile_in(&*self.dir)?,
            }
        } else {
            let upload = self.partial.take().context("upload interrupted")?;
            ensure!(
                upload.session == session
                    && upload.id == id
                    && upload.written == offset
                    && upload.size == size
                    && upload.name == name,
                "unexpected upload part"
            );
            upload
        };
        upload.file.write_all(&bytes)?;
        upload.written += bytes.len() as u32;
        if upload.written < size {
            self.partial = Some(upload);
            return Ok(Reply::Transferred);
        }
        ensure!(directory(&self.dir), "invalid uploads directory");
        let path = self.dir.join(storage_name(name));
        upload.file.persist_noclobber(&path)?;
        Ok(Reply::Stored {
            attachment: Attachment {
                marker: None,
                name: upload.name,
                mime: upload.mime.into(),
                size: size.into(),
                path: path.to_string_lossy().into_owned(),
            },
        })
    }
}

/// Keep the display name in the message. A short extension lets file readers
/// recognize the format, regardless of the source file system's naming rules.
pub(crate) fn storage_name(name: &str) -> String {
    with_extension(weft_common::new_id(), name)
}

/// A full restore must keep the upload identity used in offline prompts.
/// Never copy client-chosen basenames into the destination directory.
pub(crate) fn archive_name(source: &str, name: &str) -> Result<String, &'static str> {
    let id = source
        .get(..32)
        .filter(|s| s.bytes().all(|c| c.is_ascii_hexdigit()))
        .ok_or("invalid upload identifier")?;
    Ok(with_extension(id.to_ascii_lowercase(), name))
}

fn with_extension(mut id: String, name: &str) -> String {
    if let Some((_, extension)) = name.rsplit_once('.') {
        if (1..=16).contains(&extension.len())
            && extension.bytes().all(|c| c.is_ascii_alphanumeric())
        {
            id.push('.');
            id.push_str(extension);
        }
    }
    id
}

/// The type of a picture an agent CLI takes as one, told by how it begins:
/// its name may say something else.
fn picture(bytes: &[u8]) -> Option<&'static str> {
    match bytes {
        [0x89, b'P', b'N', b'G', ..] => Some("image/png"),
        [0xFF, 0xD8, 0xFF, ..] => Some("image/jpeg"),
        [b'G', b'I', b'F', b'8', ..] => Some("image/gif"),
        [b'R', b'I', b'F', b'F', _, _, _, _, b'W', b'E', b'B', b'P', ..] => Some("image/webp"),
        _ => None,
    }
}

/// The old path contains this opaque upload id. Never reuse the old
/// absolute path, or splice new paths into native histories.
#[derive(Default)]
pub(crate) struct Locations {
    pub(crate) note: Option<String>,
    _manifest: Option<NamedTempFile>,
}

impl Locations {
    pub(crate) fn new(
        paths: std::collections::BTreeMap<String, String>,
        data: &Path,
    ) -> anyhow::Result<Self> {
        if paths.is_empty() {
            return Ok(Self::default());
        }
        let mapping = serde_json::to_string(&paths)?;
        let mut manifest = None;
        let source = if mapping.len() <= 8192 {
            mapping
        } else {
            let mut file = NamedTempFile::new_in(data)?;
            std::io::Write::write_all(&mut file, mapping.as_bytes())?;
            let path = serde_json::to_string(file.path())?;
            manifest = Some(file);
            format!("see the JSON file at {path}")
        };
        let note = format!("\n\nWeft: Earlier attachments moved. Use these local paths by original upload ID (first 32 filename characters): {source}");
        Ok(Self {
            note: Some(note),
            _manifest: manifest,
        })
    }

    pub(crate) fn explain(&mut self, mut text: String) -> String {
        if !text.trim_start().starts_with('/') {
            if let Some(note) = self.note.take() {
                text.push_str(&note);
            }
        }
        text
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn interrupted_parts_are_private_and_retry_publishes_exact_bytes() -> anyhow::Result<()> {
        let dir = tempfile::tempdir()?;
        let mut receiver = Uploads::new(dir.path().to_owned()).receiver();
        let data: Vec<_> = (0..5_937_617).map(|i| (i % 239) as u8).collect();
        let part = |offset: usize| {
            let end = data.len().min(offset + weft_proto::UPLOAD_PART);
            UploadPart {
                id: "a".repeat(32),
                name: "照片.jpg".into(),
                offset: offset as u32,
                size: data.len() as u32,
                data: data[offset..end].to_vec(),
            }
        };
        receiver.write("a".into(), part(0))?;
        assert!(receiver.write("a".into(), part(1)).is_err());
        assert_eq!(std::fs::read_dir(dir.path())?.count(), 0);
        for _ in 0..2 {
            let mut elapsed = Duration::ZERO;
            for offset in (0..data.len()).step_by(weft_proto::UPLOAD_PART) {
                let block = part(offset);
                let last = offset + block.data.len() == data.len();
                let start = std::time::Instant::now();
                let result = receiver.write("a".into(), block)?;
                elapsed += start.elapsed();
                match result {
                    Reply::Stored { attachment } if last => {
                        assert_eq!(attachment.name, "照片.jpg");
                        assert_eq!(std::fs::read(attachment.path)?, data);
                    }
                    Reply::Transferred if !last => {}
                    _ => panic!("unexpected upload receipt"),
                }
            }
            eprintln!("write and publish {} bytes in {elapsed:?}", data.len());
        }
        Ok(())
    }
}

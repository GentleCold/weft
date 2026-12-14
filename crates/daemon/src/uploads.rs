//! Files a client sends along with a message. They lie in one directory of
//! the daemon's data until no session names them: the store drops a file
//! with the last session whose messages hold it, and one that no message
//! ever named goes after a day.

use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use base64::Engine;
use weft_proto::{Attachment, Reply, UPLOAD_LIMIT};

use crate::workspace;

/// How long a file waits for the message that names it.
const UNSENT_KEPT: Duration = Duration::from_secs(24 * 60 * 60);
/// The longest name a kept file is given, in characters.
const NAME_MAX: usize = 80;

#[derive(Clone)]
pub struct Uploads {
    dir: Arc<PathBuf>,
}

impl Uploads {
    pub fn new(dir: PathBuf) -> Self {
        Self { dir: Arc::new(dir) }
    }

    /// Keeps a file a client sent, `data` being its content in base64, and
    /// says where it lies.
    pub async fn put(&self, name: &str, data: &str) -> Result<Reply, String> {
        let bytes = base64::engine::general_purpose::STANDARD
            .decode(data)
            .map_err(|_| "the file did not arrive whole".to_string())?;
        if bytes.len() as u64 > UPLOAD_LIMIT {
            return Err(format!(
                "the file is larger than {} MiB",
                UPLOAD_LIMIT >> 20
            ));
        }
        // Shown under the name it came with, kept under one that is safe.
        let name = name.rsplit(['/', '\\']).next().unwrap_or(name);
        let kept = format!("{}-{}", weft_common::new_id(), safe_name(name));
        let path = self.dir.join(kept);
        let mime = picture(&bytes)
            .or_else(|| workspace::mime_of(&path))
            .unwrap_or(if std::str::from_utf8(&bytes).is_ok() {
                "text/plain"
            } else {
                "application/octet-stream"
            });
        let size = bytes.len() as u64;
        let failed = |error: std::io::Error| format!("cannot keep the file: {error}");
        tokio::fs::create_dir_all(&*self.dir)
            .await
            .map_err(failed)?;
        tokio::fs::write(&path, bytes).await.map_err(failed)?;
        Ok(Reply::Stored {
            attachment: Attachment {
                marker: None,
                name: name.to_string(),
                mime: mime.to_string(),
                size,
                path: path.to_string_lossy().into_owned(),
            },
        })
    }

    /// Checks that every one of `attachments` is a file kept here, so a
    /// message cannot name any other file of the machine as its own.
    pub async fn check(&self, attachments: &[Attachment]) -> Result<(), String> {
        for attachment in attachments {
            let path = Path::new(&attachment.path);
            let kept = self.holds(path) && tokio::fs::try_exists(path).await.unwrap_or(false);
            if !kept {
                return Err(format!(
                    "{} is no longer on the machine; attach it again",
                    attachment.name
                ));
            }
        }
        Ok(())
    }

    /// Removes kept files. Blocking; the store calls it from its thread.
    pub fn remove<'a>(&self, paths: impl IntoIterator<Item = &'a String>) {
        for path in paths {
            let path = Path::new(path);
            if self.holds(path) {
                let _ = std::fs::remove_file(path);
            }
        }
    }

    /// Removes the files that waited too long for a message: every kept
    /// file that is not among `named` and is older than a day. Blocking.
    pub fn sweep(&self, named: &HashSet<String>) {
        let Ok(entries) = std::fs::read_dir(&*self.dir) else {
            return;
        };
        for entry in entries.flatten() {
            let path = entry.path();
            let waited = entry
                .metadata()
                .and_then(|meta| meta.modified())
                .ok()
                .and_then(|at| at.elapsed().ok());
            let stale = waited.is_some_and(|waited| waited > UNSENT_KEPT);
            if stale && !named.contains(path.to_string_lossy().as_ref()) {
                let _ = std::fs::remove_file(path);
            }
        }
    }

    fn holds(&self, path: &Path) -> bool {
        path.parent() == Some(self.dir.as_path())
    }
}

/// The name a file is kept under: the one it came with, without anything a
/// file system or a shell could trip over.
fn safe_name(name: &str) -> String {
    let kept: String = name
        .chars()
        .map(|c| match c {
            c if c.is_alphanumeric() => c,
            '.' | '-' | '_' => c,
            _ => '_',
        })
        .collect();
    // The end of a name says what the file is.
    let skip = kept.chars().count().saturating_sub(NAME_MAX);
    let kept: String = kept.chars().skip(skip).collect();
    match kept.trim_start_matches('.') {
        "" => "file".to_string(),
        name => name.to_string(),
    }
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

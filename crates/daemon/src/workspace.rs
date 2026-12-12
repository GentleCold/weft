//! Read-only looks at this machine for a client: files, directories and git,
//! relative to a session's working directory. Also the one place git is
//! run from. A device that can prompt an
//! agent can already read these files through it, so nothing here widens
//! what a paired device may do.

use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::Duration;

use base64::Engine;
use tokio::process::Command;
use weft_proto::{DirEntry, FileDiff, GitCommit, GitFile, Reply, UPLOAD_LIMIT};

/// Larger files are described but not sent: a file travels as one message.
/// What a client may send along with a message, it can also fetch back.
const FILE_LIMIT: u64 = UPLOAD_LIMIT;
/// A directory listing is cut after this many entries.
const DIR_LIMIT: usize = 2000;
/// A diff of one file is cut after this many bytes.
const PATCH_LIMIT: usize = 512 * 1024;
const GIT_LIMIT: Duration = Duration::from_secs(15);
const COMMITS: &str = "30";

/// Expands a leading `~` to the home directory.
pub fn expand_home(path: &str) -> PathBuf {
    match (path.strip_prefix('~'), dirs::home_dir()) {
        (Some(rest), Some(home)) => home.join(rest.trim_start_matches(['/', '\\'])),
        _ => PathBuf::from(path),
    }
}

pub async fn read_file(cwd: &Path, path: &str) -> Result<Reply, String> {
    let path = resolve(cwd, path);
    let meta = tokio::fs::metadata(&path)
        .await
        .map_err(|e| problem(&path, e))?;
    if !meta.is_file() {
        return Err(format!("{} is not a file", path.display()));
    }
    let named = mime_of(&path);
    let (mime, data) = if meta.len() > FILE_LIMIT {
        (named.unwrap_or("application/octet-stream"), None)
    } else {
        let bytes = tokio::fs::read(&path)
            .await
            .map_err(|e| problem(&path, e))?;
        let mime = named.unwrap_or(if std::str::from_utf8(&bytes).is_ok() {
            "text/plain"
        } else {
            "application/octet-stream"
        });
        let data = base64::engine::general_purpose::STANDARD.encode(bytes);
        (mime, Some(data))
    };
    Ok(Reply::File {
        path: path.to_string_lossy().into_owned(),
        mime: mime.to_string(),
        size: meta.len(),
        data,
    })
}

/// The entries of a directory: directories first, then by name.
pub async fn list_dir(cwd: &Path, path: &str) -> Result<Reply, String> {
    let path = resolve(cwd, path);
    let mut reader = tokio::fs::read_dir(&path)
        .await
        .map_err(|e| problem(&path, e))?;
    let mut entries = Vec::new();
    while let Ok(Some(entry)) = reader.next_entry().await {
        // Following links, so a link to a directory opens like one.
        let meta = tokio::fs::metadata(entry.path()).await.ok();
        entries.push(DirEntry {
            name: entry.file_name().to_string_lossy().into_owned(),
            dir: meta.as_ref().is_some_and(|meta| meta.is_dir()),
            size: meta.map(|meta| meta.len()).unwrap_or(0),
        });
        if entries.len() == DIR_LIMIT {
            break;
        }
    }
    entries.sort_by_cached_key(|entry| (!entry.dir, entry.name.to_lowercase()));
    Ok(Reply::Dir {
        path: path.to_string_lossy().into_owned(),
        entries,
    })
}

/// Branch, changed files and recent commits.
pub async fn git_status(cwd: &Path) -> Result<Reply, String> {
    let status = git(cwd, &["status", "--porcelain=v1", "-z", "-b"], GIT_LIMIT).await?;
    let mut records = status.split('\0').filter(|record| !record.is_empty());
    let head = records.next().unwrap_or("").trim_start_matches("## ");
    let branch = head
        .strip_prefix("No commits yet on ")
        .unwrap_or(head)
        .split("...")
        .next()
        .unwrap_or("")
        .to_string();
    let mut files = Vec::new();
    while let Some(record) = records.next() {
        let Some((status, path)) = record.split_at_checked(3) else {
            continue;
        };
        let status = status.trim_end().to_string();
        // A rename or copy is followed by the path it came from.
        if status.contains(['R', 'C']) {
            records.next();
        }
        files.push(GitFile {
            path: path.to_string(),
            status,
        });
    }
    // A repository without commits has no log; that is not a failure.
    let log = git(
        cwd,
        &["log", "-n", COMMITS, "--format=%h%x1f%s%x1f%ct"],
        GIT_LIMIT,
    )
    .await
    .unwrap_or_default();
    let commits = log
        .lines()
        .filter_map(|line| {
            let mut fields = line.split('\x1f');
            Some(GitCommit {
                hash: fields.next()?.to_string(),
                subject: fields.next()?.to_string(),
                at: fields.next()?.parse().ok()?,
            })
        })
        .collect();
    Ok(Reply::Git {
        branch,
        files,
        commits,
    })
}

/// The uncommitted changes to one file. A file git does not track yet is
/// shown as all new.
pub async fn git_diff(cwd: &Path, path: &str) -> Result<Reply, String> {
    // `git status` names files from the top of the checkout, which `cwd`
    // may be below.
    let top = git(cwd, &["rev-parse", "--show-toplevel"], GIT_LIMIT).await?;
    let top = Path::new(top.trim_end());
    let mut patch = match git(top, &["diff", "HEAD", "--", path], GIT_LIMIT).await {
        Ok(patch) => patch,
        // No commit to compare with yet.
        Err(_) => git(top, &["diff", "--cached", "--", path], GIT_LIMIT).await?,
    };
    if patch.is_empty() {
        patch = git(
            top,
            &["diff", "--no-index", "--", "/dev/null", path],
            GIT_LIMIT,
        )
        .await
        .unwrap_or_default();
    }
    Ok(Reply::Diff {
        diffs: split_patch(&patch),
    })
}

/// What one commit changed.
pub async fn git_show(cwd: &Path, commit: &str) -> Result<Reply, String> {
    // Only a hash may follow, never something git would read as an option.
    if commit.is_empty() || !commit.chars().all(|c| c.is_ascii_hexdigit()) {
        return Err("not a commit hash".to_string());
    }
    let patch = git(cwd, &["show", "--format=", "--patch", commit], GIT_LIMIT).await?;
    Ok(Reply::Diff {
        diffs: split_patch(&patch),
    })
}

/// A path from a client: `~` is the home directory, a relative path starts
/// at the working directory.
fn resolve(cwd: &Path, path: &str) -> PathBuf {
    // Collecting the components drops the `.` of paths like `./notes.md`.
    cwd.join(expand_home(path)).components().collect()
}

fn problem(path: &Path, error: std::io::Error) -> String {
    format!("{}: {error}", path.display())
}

/// The type of a file the app shows by its name; `None` for the rest.
pub fn mime_of(path: &Path) -> Option<&'static str> {
    let extension = path.extension()?.to_str()?.to_ascii_lowercase();
    Some(match extension.as_str() {
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "avif" => "image/avif",
        "bmp" => "image/bmp",
        "svg" => "image/svg+xml",
        "pdf" => "application/pdf",
        _ => return None,
    })
}

/// Runs git in `cwd` for at most `limit` and returns what it printed. A diff
/// that found differences exits with 1; that counts as success.
pub async fn git(cwd: &Path, args: &[&str], limit: Duration) -> Result<String, String> {
    let run = Command::new("git")
        .arg("-C")
        .arg(cwd)
        .args(["-c", "core.quotepath=false", "--no-pager"])
        .args(args)
        .stdin(Stdio::null())
        .kill_on_drop(true)
        .output();
    let output = tokio::time::timeout(limit, run)
        .await
        .map_err(|_| "git took too long".to_string())?
        .map_err(|error| format!("cannot run git: {error}"))?;
    let printed = String::from_utf8_lossy(&output.stdout).into_owned();
    if output.status.success() || (output.status.code() == Some(1) && !printed.is_empty()) {
        return Ok(printed);
    }
    // Progress lines may come before the line that says what went wrong.
    let complaint = String::from_utf8_lossy(&output.stderr);
    let reason = complaint
        .lines()
        .find(|line| line.starts_with("fatal:") || line.starts_with("error:"))
        .or_else(|| complaint.lines().next());
    Err(reason.unwrap_or("git failed").to_string())
}

/// Splits what `git diff` printed into one diff per file. Each keeps its
/// hunks only; the path stands in for the header lines.
fn split_patch(patch: &str) -> Vec<FileDiff> {
    let mut diffs: Vec<FileDiff> = Vec::new();
    let mut in_hunks = false;
    for line in patch.lines() {
        if let Some(names) = line.strip_prefix("diff --git ") {
            // `a/old b/new`: the new name, until a `+++` line says it better.
            let path = names.rsplit(" b/").next().unwrap_or(names).to_string();
            diffs.push(FileDiff {
                path,
                patch: String::new(),
            });
            in_hunks = false;
            continue;
        }
        let Some(current) = diffs.last_mut() else {
            continue;
        };
        if !in_hunks {
            if let Some(path) = line.strip_prefix("+++ b/") {
                current.path = path.to_string();
            }
            in_hunks = line.starts_with("@@");
            if !in_hunks && !line.starts_with("Binary files") {
                continue;
            }
        }
        if current.patch.len() < PATCH_LIMIT {
            current.patch.push_str(line);
            current.patch.push('\n');
        }
    }
    diffs
}

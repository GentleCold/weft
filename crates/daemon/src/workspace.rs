//! Files, directories and Git for a client,
//! relative to a session's working directory. Also the one place git is
//! run from. A device that can prompt an
//! agent can already read these files through it, so nothing here widens
//! what a paired device may do.

pub mod review;

use std::collections::{BTreeMap, BTreeSet};
use std::path::{Path, PathBuf};
use std::process::{Output, Stdio};
use std::time::Duration;

use base64::Engine;
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWriteExt};
use tokio::process::Command;
use weft_proto::{ChangeTotals, DirEntry, GitCommit, NetChange, Reply, UPLOAD_LIMIT};

/// Larger files are described but not sent: a file travels as one message.
/// What a client may send along with a message, it can also fetch back.
const FILE_LIMIT: u64 = UPLOAD_LIMIT;
/// A directory listing is cut after this many entries.
const DIR_LIMIT: usize = 2000;
/// A diff of one file is cut after this many bytes.
const PATCH_LIMIT: usize = 512 * 1024;
const GIT_LIMIT: Duration = Duration::from_secs(15);

pub(crate) fn linked(meta: &std::fs::Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        if meta.file_attributes() & 0x400 != 0 {
            return true;
        }
    }
    meta.is_symlink()
}

/// Hard links may alias private files outside this tree. Inspect the
/// handle we actually opened, even when the path changed during the walk.
pub(crate) fn single_link(file: &std::fs::File) -> std::io::Result<bool> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        Ok(file.metadata()?.nlink() == 1)
    }
    #[cfg(windows)]
    {
        Ok(winapi_util::file::information(file)?.number_of_links() == 1)
    }
}

/// Open an ordinary file below a trusted root. Scanning a directory first
/// does not prevent a link or pipe from replacing an entry before it opens.
pub(crate) fn open_regular(root: &Path, relative: &Path) -> anyhow::Result<std::fs::File> {
    use anyhow::ensure;
    use std::fs::File;
    use std::path::Component;
    #[cfg(unix)]
    let mut file = File::open(root)?;
    #[cfg(windows)]
    let mut path = root.to_owned();
    for part in relative.components() {
        let Component::Normal(name) = part else {
            anyhow::bail!("invalid file path");
        };
        #[cfg(unix)]
        {
            use rustix::fs::{openat, Mode, OFlags};
            file = openat(
                &file,
                name,
                OFlags::RDONLY | OFlags::NOFOLLOW | OFlags::NONBLOCK | OFlags::CLOEXEC,
                Mode::empty(),
            )?
            .into();
        }
        #[cfg(windows)]
        {
            path.push(name);
            ensure!(!linked(&path.symlink_metadata()?), "linked file");
        }
    }
    #[cfg(windows)]
    let file = {
        use std::os::windows::fs::OpenOptionsExt;
        ensure!(
            path.canonicalize()?.starts_with(root.canonicalize()?),
            "file left its directory"
        );
        // Open a replaced reparse point itself, never its target.
        File::options()
            .read(true)
            .custom_flags(0x00200000)
            .open(path)?
    };
    ensure!(file.metadata()?.is_file(), "file type changed");
    Ok(file)
}

/// Expands a leading `~` to the home directory.
pub fn expand_home(path: &str) -> PathBuf {
    match (path.strip_prefix('~'), dirs::home_dir()) {
        (Some(rest), Some(home)) => home.join(rest.trim_start_matches(['/', '\\'])),
        _ => PathBuf::from(path),
    }
}

/// Only a submitted project path may create other directories. Browsing, typing,
/// and opening a session never create one. Keep the user's home shorthand.
pub async fn ensure_directory(input: &str) -> Result<String, String> {
    use std::path::Component;
    let name = input.trim();
    let path = expand_home(name);
    if name.len() > 4096
        || name.chars().any(char::is_control)
        || name
            .strip_prefix('~')
            .is_some_and(|rest| !rest.is_empty() && !rest.starts_with(['/', '\\']))
        || !path.is_absolute()
        || path.components().any(|part| part == Component::ParentDir)
    {
        return Err("invalid project path".into());
    }
    tokio::fs::create_dir_all(&path).await.map_err(|error| {
        use std::io::ErrorKind;
        match error.kind() {
            ErrorKind::AlreadyExists | ErrorKind::NotADirectory => {
                "project path contains a file".into()
            }
            ErrorKind::PermissionDenied => "project path permission denied".into(),
            _ => problem(&path, error),
        }
    })?;
    Ok(Path::new(name)
        .components()
        .collect::<PathBuf>()
        .to_string_lossy()
        .into_owned())
}

fn digest(data: &[u8]) -> String {
    use sha2::{Digest, Sha256};
    weft_common::relay::hex(&Sha256::digest(data))
}

// Sample unknown binary formats (archives, audio, office documents) on
// the blocking reader. Keep DEFLATE when it saves appreciable bandwidth.
fn raw_file(mime: &str, bytes: &[u8]) -> bool {
    if bytes.len() < 512 << 10 {
        return false;
    }
    match mime {
        "video/mp4" | "video/webm" | "application/pdf" | "image/jpeg" | "image/png"
        | "image/webp" | "image/gif" | "image/avif" => true,
        "application/octet-stream" => {
            use flate2::{write::DeflateEncoder, Compression};
            use std::io::Write;
            let mut sample = DeflateEncoder::new(std::io::sink(), Compression::fast());
            const PART: usize = 8192;
            for at in [0, bytes.len() / 2, bytes.len() - PART] {
                if sample.write_all(&bytes[at..at + PART]).is_err() {
                    return false;
                }
            }
            sample.try_finish().is_ok() && sample.total_out() >= (3 * PART * 9 / 10) as u64
        }
        _ => false,
    }
}

/// A cached file can be displayed immediately. Confirm its exact bytes
/// even for same-size replacements with an unchanged modification time.
pub async fn read_file(
    cwd: &Path,
    path: &str,
    known: Option<String>,
    binary: bool,
) -> Result<Reply, String> {
    let path = resolve(cwd, path);
    crate::store::blocking_read(move |request| {
        use std::io::Read;
        let failed = |e| anyhow::Error::msg(problem(&path, e));
        let meta = std::fs::metadata(&path).map_err(failed)?;
        anyhow::ensure!(meta.is_file(), "{} is not a file", path.display());
        let named = mime_of(&path);
        let mut reply = Reply::File {
            path: path.to_string_lossy().into_owned(),
            mime: named.unwrap_or("application/octet-stream").to_owned(),
            size: meta.len(),
            digest: None,
            data: None,
            bytes: Vec::new(),
        };
        if meta.len() <= FILE_LIMIT {
            request.check()?;
            let mut bytes = Vec::with_capacity(meta.len() as usize);
            std::fs::File::open(&path)
                .and_then(|f| f.take(FILE_LIMIT + 1).read_to_end(&mut bytes))
                .map_err(failed)?;
            anyhow::ensure!(
                bytes.len() as u64 <= FILE_LIMIT,
                "file changed while reading it"
            );
            request.check()?;
            let hash = digest(&bytes);
            request.check()?;
            let mime = named.unwrap_or_else(|| {
                if std::str::from_utf8(&bytes).is_ok() {
                    "text/plain"
                } else {
                    "application/octet-stream"
                }
            });
            let changed = known.as_ref() != Some(&hash);
            let raw = changed && binary && raw_file(mime, &bytes);
            reply = Reply::File {
                path: path.to_string_lossy().into_owned(),
                mime: mime.to_owned(),
                size: bytes.len() as u64,
                data: (changed && !raw)
                    .then(|| base64::engine::general_purpose::STANDARD.encode(&bytes)),
                bytes: if raw { bytes } else { Vec::new() },
                digest: Some(hash),
            };
        }
        Ok(reply)
    })
    .await
    .map_err(|err| err.to_string())
}

/// The entries of a directory: directories first, then by name.
pub async fn list_dir(cwd: &Path, path: &str, known: Option<String>) -> Result<Reply, String> {
    let path = resolve(cwd, path);
    crate::store::blocking_read(move |request| {
        let mut reader =
            std::fs::read_dir(&path).map_err(|e| anyhow::Error::msg(problem(&path, e)))?;
        let mut entries: Vec<DirEntry> = reader
            .by_ref()
            .flatten()
            .take(DIR_LIMIT)
            .map(|entry| {
                request.check()?;
                let meta = std::fs::metadata(entry.path()).ok();
                Ok(DirEntry {
                    name: entry.file_name().to_string_lossy().into_owned(),
                    dir: meta.as_ref().is_some_and(|meta| meta.is_dir()),
                    size: meta.map(|meta| meta.len()).unwrap_or(0),
                })
            })
            .collect::<anyhow::Result<_>>()?;
        entries.sort_by_cached_key(|entry| (!entry.dir, entry.name.to_lowercase()));
        let truncated = reader.next().is_some();
        let path = path.to_string_lossy().into_owned();
        let bytes = serde_json::to_vec(&(&path, &entries, truncated))?;
        let hash = digest(&bytes);
        if known.as_ref() == Some(&hash) {
            entries.clear();
        }
        Ok(Reply::Dir {
            path,
            entries,
            truncated,
            digest: Some(hash),
        })
    })
    .await
    .map_err(|err| err.to_string())
}

async fn diff_base(cwd: &Path) -> Result<(Option<String>, String), String> {
    let head = git(cwd, &["rev-parse", "--revs-only", "HEAD"], GIT_LIMIT).await?;
    let head = head.trim();
    if !head.is_empty() {
        check_revision(head)?;
        return Ok((Some(head.into()), head.into()));
    }
    let empty = git(cwd, &["hash-object", "-t", "tree", "--stdin"], GIT_LIMIT).await?;
    Ok((None, empty.trim().into()))
}

// Resolve each parent once, without following the last component: a
// tracked symlink is itself a Git entry. For removed directories, use the
// nearest existing ancestor and normalize the missing suffix.
fn edit_paths(cwd: &Path, paths: Vec<String>) -> (Vec<String>, BTreeMap<String, Vec<String>>) {
    use std::path::Component;
    let root = cwd.canonicalize().unwrap_or_else(|_| cwd.to_owned());
    let mut parents = BTreeMap::new();
    parents.insert(cwd.to_owned(), root.clone());
    let mut outside = Vec::new();
    let mut names = BTreeMap::<String, Vec<String>>::new();
    for path in paths {
        let full = resolve(cwd, &path);
        let (Some(dir), Some(file)) = (full.parent(), full.file_name()) else {
            continue;
        };
        let parent = parents.entry(dir.to_owned()).or_insert_with(|| {
            for top in dir.ancestors() {
                if let Ok(mut real) = top.canonicalize() {
                    for part in dir.strip_prefix(top).unwrap().components() {
                        if part == Component::ParentDir {
                            real.pop();
                        } else {
                            real.push(part);
                        }
                    }
                    return real;
                }
            }
            dir.to_owned()
        });
        let Ok(relative) = parent.strip_prefix(&root) else {
            outside.push(path);
            continue;
        };
        let relative = relative.join(file);
        // Git's own metadata, including .git/info/exclude, never appears
        // in the working tree and does not match check-ignore either.
        if relative.starts_with(".git") {
            outside.push(path);
            continue;
        }
        let name = relative
            .to_string_lossy()
            .replace(std::path::MAIN_SEPARATOR, "/");
        names.entry(name).or_default().push(path);
    }
    (outside, names)
}

/// Chat shows only edits outside the Git panel's scope. Git decides
/// ignore rules, including nested negations, global excludes and the index.
pub async fn outside_git(cwd: &Path, paths: Vec<String>) -> Result<Reply, String> {
    if paths.len() > DIR_LIMIT
        || paths
            .iter()
            .any(|p| p.is_empty() || p.len() > 4096 || p.contains('\0'))
    {
        return Err("invalid edit paths".into());
    }
    let head = match git(cwd, &["rev-parse", "--revs-only", "HEAD"], GIT_LIMIT).await {
        Ok(value) => !value.trim().is_empty(),
        Err(reason)
            if reason.starts_with("fatal: not a git repository")
                || reason.starts_with("cannot run git:") =>
        {
            return Ok(Reply::OutsideGit { paths })
        }
        Err(reason) => return Err(reason),
    };
    let base = cwd.to_owned();
    let (mut outside, mut names) = tokio::task::spawn_blocking(move || edit_paths(&base, paths))
        .await
        .map_err(|_| "could not resolve the project directory".to_owned())?;
    // Prefixing each argument with ./ prevents a leading dash or colon
    // being read as an option or pathspec. A NUL list preserves newlines.
    let mut input = Vec::new();
    for name in names.keys() {
        input.extend_from_slice(b"./");
        input.extend_from_slice(name.as_bytes());
        input.push(0);
    }
    if !input.is_empty() {
        let ignored = ignored_paths(cwd, input).await?;
        if let Some(ignored) = ignored {
            names.retain(|name, _| ignored.contains(name));
        }
    }
    // An entry removed from the index can match an ignore rule even
    // though the panel reports its deletion relative to HEAD. A path
    // through a symlink also makes check-ignore refuse the whole batch.
    let mut remaining = names.keys().peekable();
    let mut visible = BTreeSet::new();
    while remaining.peek().is_some() {
        let mut args = vec![
            "--literal-pathspecs",
            "ls-files",
            "--cached",
            "--others",
            "--exclude-standard",
            "-z",
        ];
        if head {
            args.push("--with-tree=HEAD");
        }
        args.push("--");
        let mut bytes = 0;
        while let Some(name) = remaining.next_if(|name| bytes + name.len() + 3 < 12000) {
            bytes += name.len() + 3;
            args.push(name);
        }
        visible.extend(
            git(cwd, &args, GIT_LIMIT)
                .await?
                .split_terminator('\0')
                .map(str::to_owned),
        );
    }
    outside.extend(
        names
            .into_iter()
            .filter(|(name, _)| !visible.contains(name))
            .flat_map(|(_, paths)| paths),
    );
    Ok(Reply::OutsideGit { paths: outside })
}

async fn ignored_paths(cwd: &Path, input: Vec<u8>) -> Result<Option<BTreeSet<String>>, String> {
    use tokio::io::AsyncWriteExt;
    let mut child = Command::new("git")
        .env("LC_ALL", "C")
        .arg("-C")
        .arg(cwd)
        .args(["check-ignore", "--stdin", "-z"])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true)
        .spawn()
        .map_err(|e| e.to_string())?;
    let mut stdin = child.stdin.take().unwrap();
    let operation = async {
        tokio::join!(
            async move { stdin.write_all(&input).await },
            child.wait_with_output()
        )
    };
    let (written, result) = tokio::time::timeout(GIT_LIMIT, operation)
        .await
        .map_err(|_| "git timed out")?;
    let output = result.map_err(|e| e.to_string())?;
    if !matches!(output.status.code(), Some(0 | 1)) {
        return Ok(None);
    }
    written.map_err(|e| e.to_string())?;
    Ok(Some(
        String::from_utf8_lossy(&output.stdout)
            .split_terminator('\0')
            .map(|p| p.strip_prefix("./").unwrap_or(p).to_owned())
            .collect(),
    ))
}

async fn untracked(cwd: &Path, path: &str) -> Result<String, String> {
    git(
        cwd,
        &[
            "--literal-pathspecs",
            "ls-files",
            "--others",
            "--exclude-standard",
            "--full-name",
            "-z",
            "--",
            path,
        ],
        GIT_LIMIT,
    )
    .await
}

async fn diff_from_head(
    cwd: &Path,
    data: &Path,
    base: &str,
    args: &[&str],
) -> Result<String, String> {
    let scratch = tempfile::tempdir_in(data).map_err(|error| problem(data, error))?;
    let index = scratch.path().join("index");
    git_with_index(
        cwd,
        &["read-tree", "--no-sparse-checkout", base],
        GIT_LIMIT,
        Some(&index),
    )
    .await?;
    git_with_index(cwd, args, GIT_LIMIT, Some(&index)).await
}

struct Stat<'a> {
    path: &'a str,
    added: Option<u32>,
    removed: Option<u32>,
}

impl Stat<'_> {
    fn change(self) -> NetChange {
        NetChange {
            path: self.path.into(),
            added: self.added,
            removed: self.removed,
            revision: None,
            untracked: false,
        }
    }
}

fn numstat(stats: &str) -> impl Iterator<Item = Stat<'_>> {
    stats.split_terminator('\0').filter_map(|record| {
        let mut values = record.splitn(3, '\t');
        Some(Stat {
            added: values.next()?.parse().ok(),
            removed: values.next()?.parse().ok(),
            path: values.next()?,
        })
    })
}

pub async fn net_changes(cwd: &Path, data: &Path) -> Result<Reply, String> {
    let (head, base) = match diff_base(cwd).await {
        Err(reason)
            if reason
                .starts_with("fatal: not a git repository (or any of the parent directories)") =>
        {
            return Ok(Reply::NetChanges {
                head: None,
                files: None,
                truncated: false,
            });
        }
        result => result?,
    };
    let args = [
        "--no-optional-locks",
        "diff",
        "--no-ext-diff",
        "--no-textconv",
        "--no-renames",
        "--no-relative",
        "--numstat",
        "-z",
        &base,
        "--",
        ".",
    ];
    let (stats, others, root) = tokio::try_join!(
        git(cwd, &args, GIT_LIMIT),
        untracked(cwd, "."),
        git(cwd, &["rev-parse", "--show-toplevel"], GIT_LIMIT),
    )?;
    let mut files: BTreeMap<_, _> = numstat(&stats)
        .take(DIR_LIMIT + 1)
        .map(|file| (file.path.to_owned(), file.change()))
        .collect();
    let more_tracked = files.len() > DIR_LIMIT;
    let mut truncated = more_tracked;
    let mut replaced = BTreeSet::new();
    for path in others.split_terminator('\0') {
        if files.remove(path).is_some() {
            replaced.insert(path);
        } else if more_tracked || files.len() >= DIR_LIMIT {
            truncated = true;
        } else {
            files.insert(
                path.to_string(),
                NetChange {
                    revision: None,
                    path: path.into(),
                    untracked: true,
                    added: None,
                    removed: None,
                },
            );
        }
    }
    if !replaced.is_empty() {
        let mut selected = args.to_vec();
        let paths: Vec<_> = replaced
            .iter()
            .map(|path| format!(":(top,literal){path}"))
            .collect();
        if paths.iter().map(|path| path.len() + 1).sum::<usize>() < 8192 {
            selected.pop();
            selected.extend(paths.iter().map(String::as_str));
        }
        let actual = diff_from_head(cwd, data, &base, &selected).await?;
        for file in numstat(&actual).filter(|file| replaced.contains(file.path)) {
            files.insert(file.path.to_owned(), file.change());
        }
    }
    truncated |= files.len() > DIR_LIMIT;
    // One blocking job, no per-file Git process or background download
    // of patches. The viewer still verifies the full patch when opened.
    let files = tokio::task::spawn_blocking(move || {
        let root = Path::new(git_line(&root));
        let mut budget = 8 * 1024 * 1024;
        let mut buffer = Vec::new();
        files
            .into_values()
            .take(DIR_LIMIT)
            .map(|mut file| {
                file.revision = file_revision(root, &file.path);
                if file.untracked && budget > 0 {
                    file.added = new_lines(root, &file.path, &mut budget, &mut buffer);
                }
                file
            })
            .collect()
    })
    .await
    .map_err(|_| "unable to check working files")?;
    Ok(Reply::NetChanges {
        head,
        truncated,
        files: Some(files),
    })
}

// Git's numstat omits untracked files. Count only small text files, within
// a shared read budget. Binary, linked and oversized entries keep no count.
fn new_lines(root: &Path, path: &str, budget: &mut u64, buffer: &mut Vec<u8>) -> Option<u32> {
    use std::io::Read;
    check_path(path).ok()?;
    let meta = root.join(path).symlink_metadata().ok()?;
    if !meta.is_file() || linked(&meta) || meta.len() > (*budget).min(PATCH_LIMIT as u64) {
        return None;
    }
    let file = open_regular(root, Path::new(path)).ok()?;
    if !single_link(&file).ok()? {
        return None;
    }
    buffer.clear();
    let read = file.take(meta.len() + 1).read_to_end(buffer);
    *budget = budget.saturating_sub(buffer.len() as u64);
    if read.ok()? as u64 != meta.len() || buffer.contains(&0) {
        return None;
    }
    Some(std::str::from_utf8(buffer).ok()?.lines().count() as u32)
}

fn file_revision(root: &Path, path: &str) -> Option<String> {
    check_path(path).ok()?;
    let file = match root.join(path).symlink_metadata() {
        Ok(file) => file,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Some("deleted".into()),
        Err(_) => return None,
    };
    revision_of(&file)
}

fn revision_of(file: &std::fs::Metadata) -> Option<String> {
    use std::hash::{DefaultHasher, Hash, Hasher};
    let mut state = DefaultHasher::new();
    (
        file.modified().ok()?,
        file.len(),
        file.permissions().readonly(),
    )
        .hash(&mut state);
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        (file.ino(), file.ctime(), file.ctime_nsec(), file.mode()).hash(&mut state);
    }
    Some(format!("{:x}", state.finish()))
}

pub async fn verify_revision(path: &Path, expected: Option<&str>) -> Result<(), String> {
    if let Some(expected) = expected {
        let meta = tokio::fs::symlink_metadata(path)
            .await
            .map_err(|_| "git_file_changed")?;
        if !meta.is_file() || linked(&meta) || revision_of(&meta).as_deref() != Some(expected) {
            return Err("git_file_changed".into());
        }
    }
    Ok(())
}

/// Branches and recent commits.
pub async fn git_status(
    cwd: &Path,
    db: &crate::store::Store,
    reference: Option<&str>,
    limit: Option<u32>,
    target: Option<&str>,
) -> Result<Reply, String> {
    let (branch, branches) = tokio::try_join!(
        git(cwd, &["branch", "--show-current"], GIT_LIMIT),
        git(
            cwd,
            &[
                "for-each-ref",
                "--sort=-committerdate",
                "--format=%(refname)",
                "refs/heads",
                "refs/remotes"
            ],
            GIT_LIMIT
        ),
    )?;
    let branches: Vec<_> = branches.lines().map(str::to_string).collect();
    let reference = reference.unwrap_or("HEAD");
    if reference != "HEAD" && !branches.iter().any(|name| name == reference) {
        return Err("branch no longer exists".into());
    }
    let limit = limit.unwrap_or(30).clamp(1, 500) as usize;
    let log = git(
        cwd,
        &[
            "log",
            "-z",
            "-n",
            &(limit + 1).to_string(),
            "--format=%H%x00%ct%x00%an%x00%s",
            reference,
            "--",
        ],
        GIT_LIMIT,
    )
    .await
    .unwrap_or_default();
    let mut commits = Vec::new();
    let mut fields = log.split_terminator('\0');
    while let (Some(hash), Some(at), Some(author), Some(subject)) =
        (fields.next(), fields.next(), fields.next(), fields.next())
    {
        commits.push(GitCommit {
            hash: hash.into(),
            shared: None,
            at: at.parse().unwrap_or_default(),
            author: author.into(),
            subject: subject.into(),
        });
    }
    let more = commits.len() > limit && limit < 500;
    commits.truncate(limit);
    let branch = branch.trim_end();
    let review = review::last(cwd, db, branch).await?;
    let eligible =
        |name: &str| !name.ends_with("/HEAD") && name.strip_prefix("refs/heads/") != Some(branch);
    let target = [
        target,
        review.as_ref().map(|point| point.target.as_str()),
        Some("refs/remotes/origin/main"),
        Some("refs/remotes/origin/master"),
        Some("refs/heads/main"),
        Some("refs/heads/master"),
    ]
    .into_iter()
    .flatten()
    .find(|name| eligible(name) && branches.iter().any(|other| other == name))
    .or_else(|| {
        branches
            .iter()
            .find(|name| eligible(name))
            .map(String::as_str)
    })
    .map(str::to_owned);
    // Walk the same log without the target's ancestors. A merge can interleave
    // shared and unique commits, so a single dividing hash is insufficient.
    if let (Some(target), Some(tip)) = (&target, commits.first()) {
        let count = commits.len().to_string();
        if let Ok(unique) = git(
            cwd,
            &["rev-list", "-n", &count, &tip.hash, "--not", target, "--"],
            GIT_LIMIT,
        )
        .await
        {
            let hashes: BTreeSet<_> = unique.lines().collect();
            for commit in &mut commits {
                commit.shared = Some(!hashes.contains(commit.hash.as_str()));
            }
        }
    }
    Ok(Reply::Git {
        review,
        target,
        branch: branch.to_owned(),
        commits,
        branches,
        more,
    })
}

pub fn check_revision(commit: &str) -> Result<(), String> {
    if !matches!(commit.len(), 40 | 64) || !commit.bytes().all(|byte| byte.is_ascii_hexdigit()) {
        return Err("not a full commit hash".into());
    }
    Ok(())
}

fn check_path(path: &str) -> Result<(), String> {
    if path.is_empty()
        || path.split('/').any(|part| matches!(part, "" | "." | ".."))
        || Path::new(path)
            .components()
            .any(|part| !matches!(part, std::path::Component::Normal(_)))
    {
        return Err("not a repository path".into());
    }
    Ok(())
}

pub async fn git_tree(cwd: &Path, commit: &str, path: &str) -> Result<Reply, String> {
    check_revision(commit)?;
    if !path.is_empty() {
        check_path(path)?;
    }
    let tree = format!("{commit}^{{commit}}:{path}");
    let rows = git(cwd, &["ls-tree", "--full-tree", "-z", &tree], GIT_LIMIT).await?;
    let mut entries: Vec<_> = rows
        .split_terminator('\0')
        .filter_map(|record| {
            let (meta, name) = record.split_once('\t')?;
            let kind = meta.split_whitespace().nth(1)?;
            (kind != "commit").then(|| DirEntry {
                name: name.into(),
                dir: kind == "tree",
                size: 0,
            })
        })
        .take(DIR_LIMIT + 1)
        .collect();
    let truncated = entries.len() > DIR_LIMIT;
    entries.truncate(DIR_LIMIT);
    entries.sort_by_key(|entry| !entry.dir);
    Ok(Reply::Dir {
        path: path.into(),
        digest: None,
        entries,
        truncated,
    })
}

pub async fn git_blob(cwd: &Path, commit: &str, path: &str) -> Result<Reply, String> {
    check_revision(commit)?;
    check_path(path)?;
    let object = format!("{commit}^{{commit}}:{path}");
    let size = git(cwd, &["cat-file", "-s", &object], GIT_LIMIT).await?;
    if size.trim().parse::<u64>().unwrap_or(u64::MAX) > 2_000_000 {
        return Err("file too large to preview".into());
    }
    let text = git(cwd, &["cat-file", "blob", &object], GIT_LIMIT).await?;
    if text.contains('\0') {
        return Err("binary file".into());
    }
    Ok(Reply::Source { text })
}

/// Fetch only the file being reviewed. Literal paths preserve whitespace,
/// tabs and non-ASCII names without having to parse quoted diff headers.
pub async fn git_diff(
    cwd: &Path,
    data: &Path,
    path: &str,
    commit: Option<&str>,
    base: Option<&str>,
) -> Result<Reply, String> {
    // `git status` names files from the top of the checkout, which `cwd`
    // may be below.
    let top = git(cwd, &["rev-parse", "--show-toplevel"], GIT_LIMIT).await?;
    let top = Path::new(git_line(&top));
    check_path(path)?;
    if let Some(base) = base {
        let patch = review::diff(top, base, commit.ok_or("missing commit")?, Some(path)).await?;
        return Ok(single_patch(top, Some(base.to_owned()), None, &patch));
    }
    if let Some(revision) = commit {
        check_revision(revision)?;
        let output = git(
            top,
            &[
                "--literal-pathspecs",
                "show",
                "--format=%P%x00",
                "--no-ext-diff",
                "--no-textconv",
                "--no-renames",
                "--no-color",
                "--diff-merges=first-parent",
                "--patch",
                &format!("{revision}^{{commit}}"),
                "--",
                path,
            ],
            GIT_LIMIT,
        )
        .await?;
        let (parents, patch) = output
            .split_once('\0')
            .ok_or("path is not in this commit")?;
        let parent = parents.split_whitespace().next().map(str::to_owned);
        return Ok(single_patch(top, parent, None, patch));
    }
    let revision = || {
        let root = top.to_owned();
        let path = path.to_owned();
        tokio::task::spawn_blocking(move || file_revision(&root, &path))
    };
    let (parent, base) = diff_base(top).await?;
    let before = revision().await.ok().flatten();
    let args = [
        "--literal-pathspecs",
        "--no-optional-locks",
        "diff",
        "--no-ext-diff",
        "--no-textconv",
        "--no-renames",
        "--no-color",
        &base,
        "--",
        path,
    ];
    let (mut patch, others) = tokio::try_join!(git(top, &args, GIT_LIMIT), untracked(top, path))?;
    if others.split_terminator('\0').any(|other| other == path) {
        patch = if patch.is_empty() {
            git(
                top,
                &[
                    "diff",
                    "--no-ext-diff",
                    "--no-textconv",
                    "--no-index",
                    "--no-color",
                    "--",
                    "/dev/null",
                    path,
                ],
                GIT_LIMIT,
            )
            .await?
        } else {
            diff_from_head(top, data, &base, &args).await?
        };
    }
    let after = revision().await.ok().flatten();
    Ok(single_patch(
        top,
        parent,
        after.filter(|value| Some(value) == before.as_ref()),
        &patch,
    ))
}

fn single_patch(
    top: &Path,
    parent: Option<String>,
    revision: Option<String>,
    output: &str,
) -> Reply {
    let mut patch = String::new();
    let mut truncated = false;
    let mut deleted = false;
    let mut hunks = false;
    for (i, line) in output.lines().enumerate() {
        if !hunks {
            if line.starts_with("@@") {
                hunks = true;
                patch.clear();
            } else if line.starts_with("deleted file mode ") {
                deleted = true;
            } else if !["old mode ", "new mode ", "new file mode ", "Binary files"]
                .iter()
                .any(|prefix| line.starts_with(prefix))
            {
                continue;
            }
        }
        if patch.len() + line.len() + 1 > PATCH_LIMIT || i >= 20_000 {
            truncated = true;
            break;
        }
        patch.push_str(line);
        patch.push('\n');
    }
    Reply::Diff {
        parent,
        revision,
        root: top.to_string_lossy().into_owned(),
        patch,
        deleted,
        truncated,
    }
}

/// A commit opens with its message and file list. Even a many-file commit
/// needs no patch data until the client picks a file.
pub async fn git_show(cwd: &Path, commit: &str, base: Option<&str>) -> Result<Reply, String> {
    if let Some(base) = base {
        let changes = review::diff(cwd, base, commit, None).await?;
        return Ok(commit_files(None, &changes));
    }
    check_revision(commit)?;
    let output = git(
        cwd,
        &[
            "show",
            "--no-ext-diff",
            "--no-textconv",
            "--no-renames",
            "--no-relative",
            "--no-color",
            "--diff-merges=first-parent",
            "--format=%an · %aI%n%B%x00",
            "--numstat",
            "-z",
            &format!("{commit}^{{commit}}"),
            "--",
        ],
        GIT_LIMIT,
    )
    .await?;
    let (message, stats) = output.split_once('\0').ok_or("missing commit")?;
    Ok(commit_files(Some(message), stats))
}

fn commit_files(message: Option<&str>, stats: &str) -> Reply {
    let mut files = Vec::new();
    // Only branch comparisons need counts past the file listing.
    let mut totals = message.is_none().then(ChangeTotals::default);
    let mut truncated = false;
    for file in numstat(stats.trim_start_matches(['\0', '\n'])) {
        if let Some(sum) = &mut totals {
            sum.added += u64::from(file.added.unwrap_or_default());
            sum.removed += u64::from(file.removed.unwrap_or_default());
        }
        if files.len() < DIR_LIMIT {
            files.push(file.change());
        } else {
            truncated = true;
            if totals.is_none() {
                break;
            }
        }
    }
    Reply::Commit {
        message: message.unwrap_or_default().trim().to_owned(),
        files,
        totals,
        truncated,
    }
}

#[test]
fn comparison_counts_text_past_the_file_limit() {
    let mut stats = "-\t-\timage.png\0".repeat(DIR_LIMIT);
    stats.push_str("4\t0\ta\0");
    stats.push_str("0\t7\tb\0");
    assert!(matches!(
        commit_files(Some("summary"), &stats),
        Reply::Commit {
            totals: None,
            truncated: true,
            ..
        }
    ));
    let Reply::Commit {
        files,
        totals,
        truncated,
        ..
    } = commit_files(None, &stats)
    else {
        unreachable!()
    };
    assert!(truncated);
    assert_eq!(files.len(), DIR_LIMIT);
    assert_eq!(
        totals,
        Some(ChangeTotals {
            added: 4,
            removed: 7
        })
    );
}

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
        "mp4" | "m4v" => "video/mp4",
        "webm" => "video/webm",
        _ => return None,
    })
}

/// Git paths can end in spaces or tabs. Only remove the output terminator.
pub(crate) fn git_line(value: &str) -> &str {
    #[cfg(windows)]
    if let Some(line) = value.strip_suffix("\r\n") {
        return line;
    }
    value.strip_suffix('\n').unwrap_or(value)
}

/// Runs git in `cwd` for at most `limit` and returns what it printed. A diff
/// that found differences exits with 1; that counts as success.
pub async fn git(cwd: &Path, args: &[&str], limit: Duration) -> Result<String, String> {
    git_with_index(cwd, args, limit, None).await
}

async fn git_with_index(
    cwd: &Path,
    args: &[&str],
    limit: Duration,
    index: Option<&Path>,
) -> Result<String, String> {
    let mut command = Command::new("git");
    command.env("LC_ALL", "C").arg("-C").arg(cwd).args([
        "-c",
        "core.quotepath=false",
        "--no-pager",
    ]);
    if let Some(index) = index {
        command.env("GIT_INDEX_FILE", index).args([
            "-c",
            "core.hooksPath=/dev/null",
            "-c",
            "core.fsmonitor=false",
            "-c",
            "core.splitIndex=false",
        ]);
    }
    let output = git_output(command.args(args), limit, None, None).await?;
    if output.status.success()
        || (output.status.code() == Some(1)
            && args.contains(&"--no-index")
            && !output.stdout.is_empty())
    {
        return Ok(String::from_utf8(output.stdout)
            .unwrap_or_else(|error| String::from_utf8_lossy(error.as_bytes()).into_owned()));
    }
    let complaint = String::from_utf8_lossy(&output.stderr);
    // Progress lines may come before the line that says what went wrong.
    let reason = complaint
        .lines()
        .find(|line| line.starts_with("fatal:") || line.starts_with("error:"))
        .or_else(|| complaint.lines().next());
    Err(reason.unwrap_or("git failed").to_string())
}

pub async fn git_output(
    command: &mut Command,
    limit: Duration,
    input: Option<std::fs::File>,
    destination: Option<(tokio::fs::File, u64)>,
) -> Result<Output, String> {
    let mut child = command
        .stdin(input.map_or_else(Stdio::null, Stdio::from))
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true)
        .spawn()
        .map_err(|error| format!("cannot run git: {error}"))?;
    let stdout = child.stdout.take().unwrap();
    let stderr = child.stderr.take().unwrap();
    let collect = async move {
        let Some((mut file, max)) = destination else {
            return read_output(stdout).await;
        };
        if tokio::io::copy(&mut stdout.take(max + 1), &mut file).await? > max {
            return Err(std::io::Error::other(
                "Git bundle exceeds the project size limit",
            ));
        }
        file.flush().await?;
        Ok(Vec::new())
    };
    let run = async { tokio::try_join!(collect, read_output(stderr), child.wait()) };
    let (stdout, stderr, status) = tokio::time::timeout(limit, run)
        .await
        .map_err(|_| "git took too long".to_string())?
        .map_err(|error| format!("cannot run git: {error}"))?;
    Ok(Output {
        status,
        stdout,
        stderr,
    })
}

async fn read_output(pipe: impl AsyncRead + Unpin) -> std::io::Result<Vec<u8>> {
    const LIMIT: u64 = 12 * 1024 * 1024;
    let mut bytes = Vec::new();
    if pipe.take(LIMIT + 1).read_to_end(&mut bytes).await? as u64 > LIMIT {
        return Err(std::io::Error::other("git output exceeds 12 MiB"));
    }
    Ok(bytes)
}

#[tokio::test]
async fn edits_follow_local_nested_and_global_excludes_but_keep_tracked_deletions_in_git() {
    let dir = tempfile::tempdir().unwrap();
    let cwd = dir.path();
    git(cwd, &["init", "-b", "master"], GIT_LIMIT)
        .await
        .unwrap();
    std::fs::create_dir(cwd.join("sub")).unwrap();
    for file in [
        "sub/local.txt",
        "sub/notes.tmp",
        "sub/visible.tmp",
        "sub/global.txt",
        "tracked.txt",
    ] {
        std::fs::write(cwd.join(file), "data").unwrap();
    }
    std::fs::write(cwd.join(".gitignore"), "*.tmp\n").unwrap();
    std::fs::write(cwd.join("sub/.gitignore"), "!visible.tmp\n").unwrap();
    std::fs::write(
        cwd.join(".git/info/exclude"),
        "/sub/local.txt\nremoved/\n/tracked.txt\n",
    )
    .unwrap();
    std::fs::write(cwd.join("global"), "global.txt\n").unwrap();
    for args in [
        &[
            "config",
            "core.excludesFile",
            cwd.join("global").to_str().unwrap(),
        ][..],
        &["add", "-f", "tracked.txt"],
        &[
            "-c",
            "user.name=Tester",
            "-c",
            "user.email=tester@example.invalid",
            "-c",
            "commit.gpgsign=false",
            "commit",
            "-m",
            "base",
        ],
        &["rm", "tracked.txt"],
    ] {
        git(cwd, args, GIT_LIMIT).await.unwrap();
    }
    let check = |cwd: PathBuf, files: Vec<&str>, visible: Vec<&str>| {
        let expected = files
            .into_iter()
            .map(str::to_owned)
            .collect::<BTreeSet<_>>();
        let paths = expected
            .iter()
            .cloned()
            .chain(visible.into_iter().map(str::to_owned))
            .collect();
        async move {
            let Reply::OutsideGit { paths } = outside_git(&cwd, paths).await.unwrap() else {
                panic!()
            };
            assert_eq!(paths.into_iter().collect::<BTreeSet<_>>(), expected);
        }
    };
    check(
        cwd.to_owned(),
        vec![
            "sub/local.txt",
            "sub/notes.tmp",
            "sub/global.txt",
            "removed/gone",
            ".git/info/exclude",
        ],
        vec!["tracked.txt", ".gitignore", "sub/visible.tmp"],
    )
    .await;
    check(
        cwd.join("sub"),
        vec!["local.txt", "notes.tmp", "global.txt"],
        vec!["visible.tmp"],
    )
    .await;
}

#[tokio::test]
async fn history_uses_the_review_target_across_merges() {
    let dir = tempfile::tempdir().unwrap();
    let cwd = dir.path();
    let db = crate::store::Store::open(
        &cwd.join("history.db"),
        crate::uploads::Uploads::new(cwd.join("uploads")),
        "test",
    )
    .unwrap();
    for args in [
        &["init", "-b", "master"][..],
        &["config", "user.name", "Tester"],
        &["config", "user.email", "tester@example.invalid"],
        &["config", "commit.gpgsign", "false"],
        &["commit", "--allow-empty", "-m", "base"],
        &["branch", "early"],
        &["checkout", "-b", "topic"],
        &["commit", "--allow-empty", "-m", "unique"],
        &["checkout", "master"],
        &["commit", "--allow-empty", "-m", "shared"],
        &["checkout", "topic"],
        &["merge", "--no-ff", "-m", "merge", "master"],
    ] {
        git(cwd, args, GIT_LIMIT).await.unwrap();
    }
    for (choice, expected) in [
        (None, "master"),
        (Some("refs/heads/early"), "early"),
        (Some("--all"), "master"),
    ] {
        let Reply::Git {
            commits, target, ..
        } = git_status(cwd, &db, None, None, choice).await.unwrap()
        else {
            panic!("expected history")
        };
        assert_eq!(target.unwrap(), format!("refs/heads/{expected}"));
        assert_eq!(commits.len(), 4);
        for row in commits {
            assert_eq!(
                row.shared,
                Some(row.subject == "base" || row.subject == "shared" && expected == "master")
            );
        }
    }

    // A thread may start below the root. Its branch still spans the whole repository.
    let nested = cwd.join("nested");
    std::fs::create_dir(&nested).unwrap();
    std::fs::write(nested.join("one"), "a\n").unwrap();
    std::fs::write(cwd.join("two"), "b\nc\n").unwrap();
    let base = git(cwd, &["rev-parse", "HEAD"], GIT_LIMIT).await.unwrap();
    git(cwd, &["add", "nested/one", "two"], GIT_LIMIT)
        .await
        .unwrap();
    git(cwd, &["commit", "-m", "both"], GIT_LIMIT)
        .await
        .unwrap();
    let head = git(cwd, &["rev-parse", "HEAD"], GIT_LIMIT).await.unwrap();
    assert!(matches!(
        git_show(&nested, head.trim(), Some(base.trim())).await.unwrap(),
        Reply::Commit { files, totals: Some(ChangeTotals { added: 3, removed: 0 }), .. } if files.len() == 2
    ));
}

#[tokio::test]
async fn binary_reads_are_opt_in_and_respect_digests_and_size_limits() {
    let dir = tempfile::tempdir().unwrap();
    let sample = vec![0xac; 512 << 10];
    let hash = digest(&sample);
    std::fs::write(dir.path().join("art.svg"), "<rect/>".repeat(80_000)).unwrap();
    assert!(
        matches!(read_file(dir.path(), "art.svg", None, true).await.unwrap(),
        Reply::File { data: Some(_), bytes, .. } if bytes.is_empty())
    );
    assert!(!raw_file("application/octet-stream", &sample));
    let mut noise = sample.clone();
    ring::rand::SecureRandom::fill(&ring::rand::SystemRandom::new(), &mut noise).unwrap();
    assert!(raw_file("application/octet-stream", &noise));
    for (name, expected) in [
        ("test.MP4", "video/mp4"),
        ("pages.PDF", "application/pdf"),
        ("art.PNG", "image/png"),
        ("photo.jpg", "image/jpeg"),
        ("art.webp", "image/webp"),
    ] {
        let path = dir.path().join(name);
        std::fs::write(&path, &sample).unwrap();
        let read = |known, binary| read_file(dir.path(), name, known, binary);
        assert!(matches!(read(None, true).await.unwrap(),
            Reply::File { data: None, bytes, mime, digest: Some(d), .. }
            if bytes == sample && mime == expected && d == hash));
        assert!(matches!(read(None, false).await.unwrap(),
            Reply::File { data: Some(_), bytes, .. } if bytes.is_empty()));
        assert!(matches!(read(Some(hash.clone()), true).await.unwrap(),
            Reply::File { data: None, bytes, digest: Some(_), .. } if bytes.is_empty()));
        std::fs::write(&path, &sample[1..]).unwrap();
        assert!(matches!(read(None, true).await.unwrap(),
            Reply::File { data: Some(_), bytes, .. } if bytes.is_empty()));
        std::fs::File::create(&path)
            .unwrap()
            .set_len(FILE_LIMIT + 1)
            .unwrap();
        assert!(matches!(read(None, true).await.unwrap(),
            Reply::File { data: None, bytes, digest: None, .. } if bytes.is_empty()));
    }
}

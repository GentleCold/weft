//! Files, directories and Git for a client,
//! relative to a session's working directory. Also the one place git is
//! run from. A device that can prompt an
//! agent can already read these files through it, so nothing here widens
//! what a paired device may do.

use std::collections::{BTreeMap, BTreeSet};
use std::path::{Path, PathBuf};
use std::process::{Output, Stdio};
use std::time::Duration;

use base64::Engine;
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWriteExt};
use tokio::process::Command;
use weft_proto::{DirEntry, FileDiff, GitCommit, NetChange, Reply, UPLOAD_LIMIT};

/// Larger files are described but not sent: a file travels as one message.
/// What a client may send along with a message, it can also fetch back.
const FILE_LIMIT: u64 = UPLOAD_LIMIT;
/// A directory listing is cut after this many entries.
const DIR_LIMIT: usize = 2000;
/// A diff of one file is cut after this many bytes.
const PATCH_LIMIT: usize = 512 * 1024;
const GIT_LIMIT: Duration = Duration::from_secs(15);

/// Expands a leading `~` to the home directory.
pub fn expand_home(path: &str) -> PathBuf {
    match (path.strip_prefix('~'), dirs::home_dir()) {
        (Some(rest), Some(home)) => home.join(rest.trim_start_matches(['/', '\\'])),
        _ => PathBuf::from(path),
    }
}

/// Only a submitted project path may create directories. Browsing, typing,
/// and opening a session never create one. Keep the user's home shorthand.
pub async fn ensure_directory(input: &str) -> Result<Reply, String> {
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
    Ok(Reply::DirectoryReady {
        path: Path::new(name)
            .components()
            .collect::<PathBuf>()
            .to_string_lossy()
            .into_owned(),
    })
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
    let listing = tokio::task::spawn_blocking(move || {
        let reader = std::fs::read_dir(&path).map_err(|e| problem(&path, e))?;
        let mut entries: Vec<DirEntry> = reader
            .flatten()
            .take(DIR_LIMIT)
            .map(|entry| {
                let meta = std::fs::metadata(entry.path()).ok();
                DirEntry {
                    name: entry.file_name().to_string_lossy().into_owned(),
                    dir: meta.as_ref().is_some_and(|meta| meta.is_dir()),
                    size: meta.map(|meta| meta.len()).unwrap_or(0),
                }
            })
            .collect();
        entries.sort_by_cached_key(|entry| (!entry.dir, entry.name.to_lowercase()));
        Ok(Reply::Dir {
            path: path.to_string_lossy().into_owned(),
            entries,
        })
    });
    let lost = |_| "the directory was not read to its end".to_string();
    listing.await.map_err(lost)?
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

/// Check only the visible edits. A staged deletion still belongs to HEAD,
/// and a newly staged file already belongs to the index.
pub async fn untracked_edits(cwd: &Path, paths: Vec<String>) -> Result<Reply, String> {
    if paths.len() > DIR_LIMIT
        || paths
            .iter()
            .any(|p| p.is_empty() || p.len() > 4096 || p.contains('\0'))
    {
        return Err("invalid edit paths".into());
    }
    let head = match git(cwd, &["rev-parse", "--revs-only", "HEAD"], GIT_LIMIT).await {
        Ok(value) => !value.trim().is_empty(),
        Err(reason) if reason.starts_with("fatal: not a git repository") => {
            return Ok(Reply::Untracked { paths })
        }
        Err(reason) => return Err(reason),
    };
    let mut names = BTreeMap::<String, Vec<String>>::new();
    for path in paths {
        let file = Path::new(&path);
        let relative = file.strip_prefix(cwd).unwrap_or(file);
        if !relative.components().all(|c| {
            matches!(
                c,
                std::path::Component::Normal(_) | std::path::Component::CurDir
            )
        }) {
            continue;
        }
        let name = relative
            .components()
            .filter_map(|part| match part {
                std::path::Component::Normal(value) => value.to_str(),
                _ => None,
            })
            .collect::<Vec<_>>()
            .join("/");
        if !name.is_empty() {
            names.entry(name).or_default().push(path);
        }
    }
    let mut tracked = BTreeSet::new();
    let mut remaining = names.keys().peekable();
    while remaining.peek().is_some() {
        let mut args = vec!["--literal-pathspecs", "ls-files", "--cached", "-z"];
        if head {
            args.push("--with-tree=HEAD");
        }
        args.push("--");
        let mut bytes = 0;
        while let Some(name) = remaining.next_if(|name| bytes + name.len() + 3 < 12000) {
            bytes += name.len() + 3;
            args.push(name);
        }
        let listed = git(cwd, &args, GIT_LIMIT).await?;
        tracked.extend(listed.split_terminator('\0').map(str::to_owned));
    }
    let paths = names
        .into_iter()
        .filter(|(name, _)| !tracked.contains(name))
        .flat_map(|(_, original)| original)
        .collect();
    Ok(Reply::Untracked { paths })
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

fn numstat(stats: &str) -> impl Iterator<Item = NetChange> + '_ {
    stats.split_terminator('\0').filter_map(|record| {
        let mut values = record.splitn(3, '\t');
        let added = values.next()?.parse().ok();
        let removed = values.next()?.parse().ok();
        Some(NetChange {
            path: values.next()?.into(),
            untracked: false,
            added,
            removed,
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
    let (stats, others) = tokio::try_join!(git(cwd, &args, GIT_LIMIT), untracked(cwd, "."))?;
    let mut files: BTreeMap<_, _> = numstat(&stats)
        .take(DIR_LIMIT + 1)
        .map(|file| (file.path.clone(), file))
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
        for file in numstat(&actual).filter(|file| replaced.contains(file.path.as_str())) {
            files.insert(file.path.clone(), file);
        }
    }
    Ok(Reply::NetChanges {
        head,
        truncated: truncated || files.len() > DIR_LIMIT,
        files: Some(files.into_values().take(DIR_LIMIT).collect()),
    })
}

/// Branches and recent commits.
pub async fn git_status(
    cwd: &Path,
    reference: Option<&str>,
    limit: Option<u32>,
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
            at: at.parse().unwrap_or_default(),
            author: author.into(),
            subject: subject.into(),
        });
    }
    let more = commits.len() > limit && limit < 500;
    commits.truncate(limit);
    Ok(Reply::Git {
        branch: branch.trim_end().to_owned(),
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
        .take(DIR_LIMIT)
        .collect();
    entries.sort_by_key(|entry| !entry.dir);
    Ok(Reply::Dir {
        path: path.into(),
        entries,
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

/// The uncommitted changes to one file. A file git does not track yet is
/// shown as all new.
pub async fn git_diff(cwd: &Path, data: &Path, path: &str) -> Result<Reply, String> {
    // `git status` names files from the top of the checkout, which `cwd`
    // may be below.
    let top = git(cwd, &["rev-parse", "--show-toplevel"], GIT_LIMIT).await?;
    let top = Path::new(top.trim_end());
    check_path(path)?;
    let (parent, base) = diff_base(top).await?;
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
    let mut diffs = split_patch(&patch);
    if let [file] = diffs.as_mut_slice() {
        file.path = path.to_string();
    }
    Ok(Reply::Diff {
        message: String::new(),
        parent,
        root: top.to_string_lossy().into_owned(),
        diffs,
    })
}

/// What one commit changed.
pub async fn git_show(cwd: &Path, commit: &str) -> Result<Reply, String> {
    check_revision(commit)?;
    let output = git(
        cwd,
        &[
            "show",
            "--no-ext-diff",
            "--no-textconv",
            "--no-renames",
            "--diff-merges=first-parent",
            "--format=%P%x00%an · %aI%n%B%x00",
            "--patch",
            &format!("{commit}^{{commit}}"),
            "--",
        ],
        GIT_LIMIT,
    )
    .await?;
    let mut parts = output.splitn(3, '\0');
    let parent = parts
        .next()
        .and_then(|parents| parents.split_whitespace().next())
        .map(str::to_string);
    let message = parts.next().unwrap_or_default().trim().to_string();
    let diffs = split_patch(parts.next().unwrap_or_default());
    Ok(Reply::Diff {
        message,
        parent,
        root: String::new(),
        diffs,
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
    let output = git_output(command.args(args), limit, None).await?;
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
    destination: Option<(tokio::fs::File, u64)>,
) -> Result<Output, String> {
    let mut child = command
        .stdin(Stdio::null())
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
            if in_hunks {
                current.patch.clear();
            }
            if !in_hunks
                && (line.starts_with("old mode ")
                    || line.starts_with("new mode ")
                    || line.starts_with("new file mode ")
                    || line.starts_with("deleted file mode "))
            {
                current.patch.push_str(line);
                current.patch.push('\n');
                continue;
            }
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

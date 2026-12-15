use std::collections::HashSet;
use std::fs::{self, File};
use std::io::{self, BufRead, BufReader, BufWriter, Read, Seek, Write};
use std::path::{Path, PathBuf};
use std::process::Output;
use std::time::Duration;
use tokio::process::Command;

use anyhow::{ensure, Context, Result};
use serde::{Deserialize, Serialize};
use walkdir::WalkDir;

use super::MAX_BYTES;

const MAX_FILES: u32 = 200_000;
const MAX_HEADER: u64 = 32 * 1024;

pub(crate) struct Stats {
    pub files: u32,
    pub skipped: u32,
    pub git: bool,
}

#[derive(Serialize, Deserialize)]
enum Record {
    Repository {
        branch: Option<String>,
        bytes: u64,
    },
    File {
        path: String,
        bytes: u64,
        executable: bool,
    },
    End,
}

fn header(out: &mut impl Write, record: &Record) -> Result<()> {
    let line = serde_json::to_vec(record)?;
    ensure!(line.len() < MAX_HEADER as usize, "project path too long");
    out.write_all(&line)?;
    out.write_all(b"\n")?;
    Ok(())
}

fn git(root: &Path, args: &[&str]) -> Result<Output> {
    run_git(root, args, None)
}

fn run_git(root: &Path, args: &[&str], bundle: Option<File>) -> Result<Output> {
    let mut command = Command::new("git");
    command
        .current_dir(root)
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("GIT_NO_LAZY_FETCH", "1")
        .env_remove("GIT_DIR")
        .env_remove("GIT_WORK_TREE")
        .env_remove("GIT_INDEX_FILE")
        .args([
            "--no-replace-objects",
            "-c",
            "core.fsmonitor=false",
            "-c",
            "core.hooksPath=/dev/null",
            "-c",
            "maintenance.auto=false",
        ])
        .args(args);
    let limit = if matches!(args[0], "bundle" | "fetch") {
        300
    } else {
        30
    };
    let output = tokio::runtime::Handle::current()
        .block_on(crate::workspace::git_output(
            &mut command,
            Duration::from_secs(limit),
            bundle.map(|file| (tokio::fs::File::from_std(file), MAX_BYTES)),
        ))
        .map_err(anyhow::Error::msg)?;
    ensure!(
        output.status.success() || (args[0] == "symbolic-ref" && output.status.code() == Some(1)),
        "git {}: {}",
        args[0],
        String::from_utf8_lossy(&output.stderr).trim()
    );
    Ok(output)
}

fn history(root: &Path, data: &Path, out: &mut impl Write) -> Result<u64> {
    let reference = git(root, &["symbolic-ref", "-q", "HEAD"])?;
    let branch = reference
        .status
        .success()
        .then(|| String::from_utf8(reference.stdout))
        .transpose()?
        .map(|name| name.trim().to_owned());
    let empty = branch.is_some() && git(root, &["for-each-ref", "--count=1"])?.stdout.is_empty();
    let mut bundle = tempfile::tempfile_in(data)?;
    if !empty {
        run_git(
            root,
            &["bundle", "create", "-", "--branches", "--tags", "HEAD"],
            Some(bundle.try_clone()?),
        )?;
    }
    let bytes = bundle.metadata()?.len();
    bundle.rewind()?;
    header(out, &Record::Repository { branch, bytes })?;
    if bytes > 0 {
        copy(&mut bundle, out, bytes)?;
    }
    Ok(bytes)
}

fn allowed(path: &str) -> bool {
    path.len() <= 4096
        && path.split('/').all(|part| {
            let name = part.to_ascii_lowercase();
            !name.is_empty()
                && !name.ends_with(['.', ' '])
                && !name.contains(['\\', ':'])
                && !name.chars().any(char::is_control)
                && !name.starts_with("git~")
                && !name.starts_with(".env")
                && ![".key", ".pem", ".p12", ".pfx"]
                    .iter()
                    .any(|ext| name.ends_with(ext))
                && !matches!(
                    name.as_str(),
                    ".git"
                        | ".weft"
                        | ".ssh"
                        | ".gnupg"
                        | ".aws"
                        | ".kube"
                        | ".docker"
                        | ".npmrc"
                        | ".netrc"
                        | ".git-credentials"
                        | "id_rsa"
                        | "id_ed25519"
                        | "node_modules"
                        | "__pycache__"
                        | ".venv"
                )
        })
}

fn linked(meta: &fs::Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        if meta.file_attributes() & 0x400 != 0 {
            return true;
        }
    }
    meta.is_symlink()
}

#[cfg(unix)]
fn open(root: &Path, path: &str) -> Result<File> {
    use rustix::fs::{openat, Mode, OFlags};
    let mut handle = File::open(root)?;
    for part in path.split('/') {
        handle = openat(
            &handle,
            part,
            OFlags::RDONLY | OFlags::NOFOLLOW | OFlags::NONBLOCK | OFlags::CLOEXEC,
            Mode::empty(),
        )?
        .into();
    }
    Ok(handle)
}

#[cfg(windows)]
fn open(root: &Path, path: &str) -> Result<File> {
    let path = root.join(path);
    ensure!(
        path.canonicalize()?.starts_with(root),
        "file left the project"
    );
    Ok(File::open(path)?)
}

fn repository(root: &Path) -> Result<Option<&Path>> {
    for ancestor in root.ancestors() {
        let marker = ancestor.join(".git");
        let meta = match fs::symlink_metadata(&marker) {
            Err(error) if error.kind() == io::ErrorKind::NotFound => continue,
            other => other?,
        };
        ensure!(!linked(&meta), "linked Git metadata is not supported");
        if !meta.is_dir() {
            ensure!(
                meta.is_file() && meta.len() < MAX_HEADER,
                "invalid Git worktree marker"
            );
            let line = fs::read_to_string(&marker)?;
            let dir = ancestor
                .join(
                    line.trim_end()
                        .strip_prefix("gitdir: ")
                        .context("invalid Git marker")?,
                )
                .canonicalize()?;
            let back = dir.join("gitdir");
            ensure!(
                back.is_file() && back.metadata()?.len() < MAX_HEADER,
                "external Git directories cannot be migrated"
            );
            ensure!(
                dir.join(fs::read_to_string(back)?.trim_end())
                    .canonicalize()?
                    == marker.canonicalize()?,
                "Git worktree belongs to a different directory"
            );
        }
        let top = git(root, &["rev-parse", "--show-toplevel"])?;
        let top = String::from_utf8(top.stdout)?;
        ensure!(
            Path::new(top.trim_end()).canonicalize()? == ancestor,
            "Git root does not match the project"
        );
        return Ok(Some(ancestor));
    }
    Ok(None)
}

pub(super) fn pack(root: &Path, data: &Path, file: &mut File) -> Result<Stats> {
    let mut out = BufWriter::new(file);
    let repository = repository(root)?;
    let mut stats = Stats {
        files: 0,
        skipped: 0,
        git: repository == Some(root),
    };
    let mut size = 0;
    if stats.git {
        size = history(root, data, &mut out)?;
    }
    let mut directories_skipped = 0;
    let mut add = |path: &str| -> Result<()> {
        if !allowed(path) {
            stats.skipped += 1;
            return Ok(());
        }
        let mut location = root.to_owned();
        for part in path.split('/') {
            location.push(part);
            match fs::symlink_metadata(&location) {
                Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(()),
                Err(error) => return Err(error.into()),
                Ok(meta) if linked(&meta) || !(meta.is_dir() || meta.is_file()) => {
                    stats.skipped += 1;
                    return Ok(());
                }
                _ => {}
            }
        }
        if location.is_dir() {
            stats.skipped += 1;
            return Ok(());
        }
        let mut input = open(root, path)?;
        let meta = input.metadata()?;
        ensure!(meta.is_file(), "file type changed during snapshot");
        let bytes = meta.len();
        ensure!(
            bytes <= MAX_BYTES - size && stats.files < MAX_FILES,
            "project exceeds 8 GiB or 200,000 files"
        );
        size += bytes;
        #[cfg(unix)]
        let executable = {
            use std::os::unix::fs::PermissionsExt;
            meta.permissions().mode() & 0o111 != 0
        };
        #[cfg(windows)]
        let executable = false;
        header(
            &mut out,
            &Record::File {
                path: path.into(),
                bytes,
                executable,
            },
        )?;
        copy(&mut input, &mut out, bytes)?;
        let after = input.metadata()?;
        ensure!(
            after.len() == bytes && after.modified()? == meta.modified()?,
            "file changed during snapshot; retry when idle"
        );
        stats.files += 1;
        Ok(())
    };
    if repository.is_some() {
        let entries = git(
            root,
            &[
                "ls-files",
                "-z",
                "--cached",
                "--others",
                "--exclude-standard",
                "--deduplicate",
                "--",
                ".",
            ],
        )?;
        for path in entries
            .stdout
            .split(|byte| *byte == 0)
            .filter(|path| !path.is_empty())
        {
            add(std::str::from_utf8(path).context("a project path is not UTF-8")?)?;
        }
    } else {
        let mut entries = WalkDir::new(root).min_depth(1).into_iter();
        while let Some(entry) = entries.next() {
            let entry = entry?;
            let path = entry
                .path()
                .strip_prefix(root)?
                .to_str()
                .context("a project path is not UTF-8")?
                .replace(std::path::MAIN_SEPARATOR, "/");
            if entry.file_type().is_dir() {
                if !allowed(&path)
                    || linked(&entry.metadata()?)
                    || entry.path().join(".git").try_exists()?
                {
                    entries.skip_current_dir();
                    directories_skipped += 1;
                }
            } else {
                add(&path)?;
            }
        }
    }
    ensure!(stats.git || stats.files > 0, "no transferable files");
    stats.skipped += directories_skipped;
    header(&mut out, &Record::End)?;
    out.flush()?;
    Ok(stats)
}

fn copy(input: &mut impl Read, out: &mut impl Write, bytes: u64) -> Result<()> {
    ensure!(
        bytes <= MAX_BYTES && io::copy(&mut input.take(bytes), out)? == bytes,
        "truncated project snapshot"
    );
    Ok(())
}

fn restore(root: &Path, bundle: &Path, branch: Option<String>) -> Result<()> {
    git(root, &["init", "--template="])?;
    if let Some(name) = &branch {
        ensure!(name.starts_with("refs/heads/"), "invalid branch name");
        git(root, &["check-ref-format", name])?;
        git(root, &["symbolic-ref", "HEAD", name])?;
    }
    if bundle.metadata()?.len() == 0 {
        return Ok(());
    }
    git(
        root,
        &[
            "fetch",
            "--no-recurse-submodules",
            "--no-tags",
            "--update-head-ok",
            "--no-write-fetch-head",
            bundle.to_str().context("invalid bundle path")?,
            "refs/heads/*:refs/heads/*",
            "refs/tags/*:refs/tags/*",
            "HEAD:refs/weft/import",
        ],
    )?;
    if branch.is_none() {
        git(
            root,
            &["update-ref", "--no-deref", "HEAD", "refs/weft/import"],
        )?;
    }
    ensure!(
        git(root, &["rev-parse", "HEAD"])?.stdout
            == git(root, &["rev-parse", "refs/weft/import"])?.stdout,
        "branch changed during snapshot"
    );
    git(root, &["update-ref", "-d", "refs/weft/import"])?;
    git(root, &["read-tree", "HEAD"])?;
    Ok(())
}

pub(super) fn stage(file: &mut File, destination: &Path) -> Result<impl FnOnce() -> Result<()>> {
    let parent = destination.parent().context("missing destination parent")?;
    ensure!(
        parent.canonicalize()? == parent,
        "destination parent changed"
    );
    let staging = tempfile::Builder::new()
        .prefix(".weft-transfer-")
        .tempdir_in(parent)?;
    let root = staging.path().join("project");
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(staging.path(), fs::Permissions::from_mode(0o700))?;
    }
    fs::create_dir(&root)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(&root, fs::Permissions::from_mode(0o700))?;
    }
    let bundle: PathBuf = staging.path().join("history.bundle");
    let mut stream = BufReader::new(file);
    let mut repo = None;
    let mut files = 0;
    let mut directories = HashSet::new();
    loop {
        let mut line = Vec::new();
        (&mut stream)
            .take(MAX_HEADER)
            .read_until(b'\n', &mut line)?;
        ensure!(line.last() == Some(&b'\n'), "invalid project snapshot");
        match serde_json::from_slice(&line)? {
            Record::Repository { branch, bytes } => {
                ensure!(repo.is_none() && files == 0, "unexpected repository");
                copy(&mut stream, &mut File::create_new(&bundle)?, bytes)?;
                repo = Some(branch);
            }
            Record::File {
                path,
                bytes,
                executable,
            } => {
                ensure!(
                    allowed(&path) && files < MAX_FILES,
                    "invalid project path or file count"
                );
                let mut target = root.clone();
                let mut parts = path.split('/').peekable();
                while let Some(part) = parts.next() {
                    target.push(part);
                    if parts.peek().is_some() && directories.insert(target.clone()) {
                        ensure!(
                            directories.len() <= MAX_FILES as usize,
                            "too many project directories"
                        );
                        fs::create_dir(&target)
                            .context("cannot create directory; check for case conflicts")?;
                    }
                }
                let mut output = File::create_new(&target)
                    .context("cannot create file; check for case conflicts")?;
                copy(&mut stream, &mut output, bytes)?;
                #[cfg(unix)]
                if executable {
                    use std::os::unix::fs::PermissionsExt;
                    output.set_permissions(fs::Permissions::from_mode(0o700))?;
                }
                #[cfg(windows)]
                let _ = executable;
                output.sync_data()?;
                files += 1;
            }
            Record::End => break,
        }
    }
    ensure!(stream.fill_buf()?.is_empty(), "trailing project data");
    super::vacant(&root.join(".git"))?;
    if let Some(branch) = repo {
        restore(&root, &bundle, branch)?;
    }
    let parent = parent.to_owned();
    let destination = destination.to_owned();
    Ok(move || {
        let _keep = staging;
        ensure!(
            parent.canonicalize()? == parent,
            "destination parent changed"
        );
        #[cfg(unix)]
        {
            use rustix::fs::{renameat_with, RenameFlags, CWD};
            File::open(&root)?.sync_all()?;
            renameat_with(CWD, &root, CWD, destination, RenameFlags::NOREPLACE)?;
            File::open(parent)?.sync_all()?;
        }
        #[cfg(windows)]
        fs::rename(root, destination)?;
        Ok(())
    })
}

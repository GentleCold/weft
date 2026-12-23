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
use crate::workspace::{git_line, linked};

mod index;

const MAX_FILE_BYTES: u64 = 100 << 20;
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
    Checkout {
        branch: Option<String>,
        head: String,
    },
    Index {
        path: String,
        bytes: Option<u64>,
        executable: bool,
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
    run_git(root, args, None, None)
}

fn run_git(
    root: &Path,
    args: &[&str],
    input: Option<File>,
    bundle: Option<File>,
) -> Result<Output> {
    let mut command = Command::new("git");
    command
        .current_dir(root)
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("GIT_NO_LAZY_FETCH", "1")
        .env("GIT_ALLOW_PROTOCOL", "file")
        .env_remove("GIT_DIR")
        .env_remove("GIT_COMMON_DIR")
        .env_remove("GIT_OBJECT_DIRECTORY")
        .env_remove("GIT_NAMESPACE")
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
            input,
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

// Apply the same boundary even when the selected project starts inside a
// credential directory. A worktree under .weft/worktrees remains a project.
fn private_name(name: &str) -> bool {
    name.starts_with(".env")
        || name.starts_with(".claude.json.")
        || name.starts_with(".dev.vars.")
        || matches!(
            name,
            ".git"
                | ".ssh"
                | ".codex"
                | ".claude"
                | ".claude.json"
                | ".gemini"
                | ".antigravity"
                | ".config"
                | ".cloudflare"
                | ".wrangler"
                | ".credentials.json"
                | "credentials.json"
                | "auth.json"
                | "oauth_creds.json"
                | "application_default_credentials.json"
                | ".dev.vars"
                | ".gnupg"
                | ".aws"
                | ".kube"
                | ".docker"
                | ".npmrc"
                | ".netrc"
                | ".git-credentials"
                | "id_rsa"
                | "id_ed25519"
        )
}

pub(crate) fn allowed(path: &str) -> bool {
    path.len() <= 4096
        && path.split('/').all(|part| {
            let name = part.to_ascii_lowercase();
            !name.is_empty()
                && !name.ends_with(['.', ' '])
                && !name.contains(['\\', ':'])
                && !name.chars().any(char::is_control)
                && !name.starts_with("git~")
                && !private_name(&name)
                && ![".key", ".pem", ".p12", ".pfx"]
                    .iter()
                    .any(|ext| name.ends_with(ext))
                && !matches!(
                    name.as_str(),
                    ".weft"
                        | "node_modules"
                        | "__pycache__"
                        | ".venv"
                        | "venv"
                        | ".virtualenv"
                        | ".tox"
                        | ".nox"
                        | ".pytest_cache"
                        | ".mypy_cache"
                        | ".ruff_cache"
                        | ".conda"
                        | ".gradle"
                        | ".next"
                        | ".pnpm-store"
                        | ".yarn"
                        | ".cache"
                        | ".scratch"
                        | "target"
                        | "bower_components"
                )
        })
}

// A branch created from a linked worktree shares the entire object store.
// A private path in any checkout is private in all branch and tag history.
fn worktree_paths(root: &Path, exclusions: &super::exclusions::Paths) -> Result<HashSet<PathBuf>> {
    let list = git(root, &["worktree", "list", "--porcelain", "-z"])?;
    let mut paths = HashSet::new();
    let mut found = false;
    for location in list
        .stdout
        .split(|b| *b == 0)
        .filter_map(|line| line.strip_prefix(b"worktree "))
    {
        let tree = Path::new(std::str::from_utf8(location)?);
        ensure!(tree.is_absolute(), "invalid worktree path");
        paths.extend(exclusions.project(tree)?);
        found = true;
    }
    ensure!(found, "missing worktree paths");
    Ok(paths)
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
            crate::worktree::administration(ancestor)?;
        }
        let top = git(root, &["rev-parse", "--show-toplevel"])?;
        let top = String::from_utf8(top.stdout)?;
        ensure!(
            Path::new(git_line(&top)).canonicalize()? == ancestor,
            "Git root does not match the project"
        );
        return Ok(Some(ancestor));
    }
    Ok(None)
}

#[cfg(unix)]
#[tokio::test]
async fn detects_repository_with_a_trailing_space() {
    tokio::task::spawn_blocking(|| {
        let tmp = tempfile::tempdir().unwrap();
        let repo = tmp.path().canonicalize().unwrap().join("checkout ");
        fs::create_dir(&repo).unwrap();
        git(&repo, &["init", "--template="]).unwrap();
        assert_eq!(repository(&repo).unwrap(), Some(repo.as_path()));
    })
    .await
    .unwrap();
}

#[tokio::test]
async fn removed_grouped_checkout_keeps_its_private_git_paths() -> Result<()> {
    tokio::task::spawn_blocking(|| -> Result<()> {
        let tmp = tempfile::tempdir()?;
        let dir = tmp.path().canonicalize()?;
        let root = dir.join("repo");
        let dir = dir.join("data");
        fs::create_dir(&dir)?;
        fs::create_dir(&root)?;
        git(&root, &["init", "--template="])?;
        let commit = |cwd: &Path| {
            git(
                cwd,
                &[
                    "-c",
                    "user.name=Test",
                    "-c",
                    "user.email=test@example.invalid",
                    "-c",
                    "commit.gpgSign=false",
                    "commit",
                    "--allow-empty",
                    "-m",
                    "test",
                ],
            )
        };
        commit(&root)?;
        let group = ".weft/worktrees/features/.weft/worktrees/search";
        git(&root, &["worktree", "add", "-b", "example", group])?;
        let tree = root.join(group);
        let home = tree.join("private-home");
        fs::create_dir(&home)?;
        fs::write(home.join("sample"), b"private fixture")?;
        git(&tree, &["add", "private-home/sample"])?;
        commit(&tree)?;
        git(&tree, &["checkout", "--detach"])?;
        let before = super::exclusions::remember(&dir, [])?;
        let (_, frozen) = pack(
            &root,
            &dir,
            &mut tempfile::tempfile()?,
            &before,
            Source::Project,
        )?;
        let frozen = frozen.context("missing parent repository")?;
        let checkout = || -> Result<_> {
            pack(
                &tree,
                &dir,
                &mut tempfile::tempfile()?,
                &before,
                Source::Checkout {
                    parent: &root,
                    frozen: Some(frozen.path()),
                },
            )
        };
        assert!(checkout()?.0.git);
        commit(&tree)?;
        assert!(checkout()
            .err()
            .unwrap()
            .to_string()
            .contains("checkout commit missing"));
        git(&tree, &["checkout", "example"])?;
        let orphan = root.join(".weft/worktrees/new");
        git(
            &root,
            &["worktree", "add", "--detach", ".weft/worktrees/new"],
        )?;
        git(&orphan, &["checkout", "--orphan", "first"])?;
        fs::write(orphan.join("draft.txt"), "work in progress")?;
        let mut first = tempfile::tempfile()?;
        let (draft, _) = pack(
            &orphan,
            &dir,
            &mut first,
            &before,
            Source::Checkout {
                parent: &root,
                frozen: Some(&root),
            },
        )?;
        assert!(!draft.git && draft.files == 1);
        let copy = root.with_file_name("copy");
        fs::create_dir(&copy)?;
        git(&copy, &["init", "--template="])?;
        fs::create_dir_all(copy.join(".git/info"))?;
        fs::write(copy.join(".git/info/exclude"), ".weft/\n")?;
        let restored = copy.join(".weft/worktrees/first");
        fs::create_dir_all(&restored)?;
        first.rewind()?;
        extract(
            &mut first,
            &restored,
            &HashSet::new(),
            Some(&copy),
            &restored,
        )?;
        let mut second = tempfile::tempfile()?;
        let (copied, _) = pack(&restored, &dir, &mut second, &before, Source::Plain)?;
        assert!(!copied.git && copied.files == 1);
        commit(&copy)?;
        let child = ".weft/worktrees/first/nested";
        git(&copy, &["worktree", "add", "--detach", child])?;
        fs::remove_file(copy.join(child).join(".git"))?;
        let mut rejected = tempfile::tempfile()?;
        assert!(pack(&restored, &dir, &mut rejected, &before, Source::Plain).is_err());
        let result = root.with_file_name("second");
        fs::create_dir(&result)?;
        second.rewind()?;
        extract(&mut second, &result, &HashSet::new(), None, &result)?;
        assert_eq!(
            fs::read_to_string(result.join("draft.txt"))?,
            "work in progress"
        );
        git(
            &root,
            &["worktree", "remove", "--force", ".weft/worktrees/new"],
        )?;
        super::exclusions::remember(&dir, [home])?;
        git(&root, &["worktree", "remove", group])?;
        fs::create_dir(&orphan)?;
        fs::write(orphan.join("unrelated.txt"), "not a checkout")?;
        assert!(pack(
            &orphan,
            &dir,
            &mut tempfile::tempfile()?,
            &before,
            Source::Checkout {
                parent: &root,
                frozen: Some(&root)
            }
        )
        .is_err());
        fs::remove_file(orphan.join("unrelated.txt"))?;
        fs::remove_dir(&orphan)?;
        commit(&copy)?;
        let replaced = root.join(group);
        git(
            &copy,
            &[
                "worktree",
                "add",
                "-b",
                "foreign",
                replaced.to_str().unwrap(),
            ],
        )?;
        fs::write(replaced.join("other.txt"), "unrelated project")?;
        assert!(pack(
            &replaced,
            &dir,
            &mut tempfile::tempfile()?,
            &before,
            Source::Checkout {
                parent: &root,
                frozen: Some(&root)
            }
        )
        .err()
        .unwrap()
        .to_string()
        .contains("checkout repository changed"));
        git(
            &copy,
            &["worktree", "remove", "--force", replaced.to_str().unwrap()],
        )?;
        assert!(
            pack(
                &root,
                &dir,
                &mut tempfile::tempfile()?,
                &before,
                Source::Project
            )?
            .0
            .git
        );
        let paths = super::exclusions::remember(&dir, [])?;
        assert!(!paths
            .project(&root)?
            .contains(Path::new("search/private-home")));
        assert!(paths.project(&root)?.contains(Path::new("private-home")));
        assert!(
            !pack(
                &root,
                &dir,
                &mut tempfile::tempfile()?,
                &paths,
                Source::Project
            )?
            .0
            .git
        );
        Ok(())
    })
    .await?
}

fn current_branch(root: &Path) -> Result<Option<String>> {
    let reference = git(root, &["symbolic-ref", "-q", "HEAD"])?;
    Ok(reference
        .status
        .success()
        .then(|| String::from_utf8(reference.stdout))
        .transpose()?
        .map(|name| name.trim_end().to_owned()))
}

fn revision(root: &Path, name: &str) -> Result<String> {
    let oid = String::from_utf8(git(root, &["rev-parse", "--verify", name])?.stdout)?;
    let oid = oid.trim_end();
    ensure!(
        matches!(oid.len(), 40 | 64) && oid.bytes().all(|b| b.is_ascii_hexdigit()),
        "invalid Git commit"
    );
    Ok(oid.to_owned())
}

// A local shared clone copies the refs but borrows the object store. Both
// walks and the bundle must use these same private refs, even if the source
// switches branches or gains a tag while we inspect it.
fn inspect_history(
    source: &Path,
    root: &Path,
    include: &impl Fn(&str) -> bool,
) -> Result<(Option<String>, bool)> {
    // Clone can attach a detached HEAD that happens to match a branch.
    let branch = current_branch(source)?;
    git(
        root,
        &[
            "clone",
            "--bare",
            "--local",
            "--shared",
            "--reject-shallow",
            "--template=",
            "--",
            source.join(".git").to_str().context("invalid Git path")?,
            ".",
        ],
    )?;
    // git log walks commits only. A tag pointing at a tree or blob could
    // otherwise carry arbitrary content that never appears in the path walk.
    let refs = git(
        root,
        &[
            "for-each-ref",
            "--format=%(objecttype):%(*objecttype):%(HEAD)%(refname)",
            "refs/heads",
            "refs/tags",
        ],
    )?;
    if refs.stdout.is_empty() && branch.is_some() {
        return Ok((branch, true));
    }
    let mut current = None;
    for line in refs.stdout.split(|b| *b == b'\n').filter(|l| !l.is_empty()) {
        let name = line
            .strip_prefix(b"commit::")
            .or_else(|| line.strip_prefix(b"tag:commit:"))
            .context("Git reference does not point to a commit")?;
        if let Some(head) = name.strip_prefix(b"*") {
            current = Some(head);
        }
    }
    if let Some(name) = &branch {
        ensure!(current == Some(name.as_bytes()), "Git branch changed");
    } else {
        git(root, &["rev-parse", "--verify", "HEAD^{commit}"])?;
    }
    drop(refs);

    let filter = format!("--filter=blob:limit={}", MAX_FILE_BYTES + 1);
    let objects = git(
        root,
        &[
            "rev-list",
            "--objects",
            "--no-object-names",
            "--filter-print-omitted",
            &filter,
            "--branches",
            "--tags",
            "HEAD",
        ],
    )?;
    ensure!(!objects.stdout.contains(&b'~'), "oversized Git blob");
    drop(objects);
    validate_paths(root, include)?;
    Ok((branch, false))
}

fn validate_paths(root: &Path, include: &impl Fn(&str) -> bool) -> Result<()> {
    let paths = git(
        root,
        &[
            "log",
            "--root",
            "--name-only",
            "--format=",
            "--no-show-signature",
            "--no-color",
            "-z",
            "--no-renames",
            "--full-history",
            "-m",
            "--branches",
            "--tags",
            "HEAD",
        ],
    )?;
    for name in paths.stdout.split(|b| *b == 0).filter(|n| !n.is_empty()) {
        ensure!(include(std::str::from_utf8(name)?), "excluded Git path");
    }
    Ok(())
}

fn history(
    root: &Path,
    data: &Path,
    include: &impl Fn(&str) -> bool,
    out: &mut impl Write,
) -> Result<Option<(u64, tempfile::TempDir)>> {
    let frozen = tempfile::tempdir_in(data)?;
    // Inspection failures, including Git's time and output limits, leave
    // the working files available without emitting a repository record.
    let Ok((branch, empty)) = inspect_history(root, frozen.path(), include) else {
        return Ok(None);
    };
    let mut bundle = tempfile::tempfile_in(data)?;
    if !empty {
        run_git(
            frozen.path(),
            &["bundle", "create", "-", "--branches", "--tags", "HEAD"],
            None,
            Some(bundle.try_clone()?),
        )?;
    }
    let bytes = bundle.metadata()?.len();
    bundle.rewind()?;
    header(out, &Record::Repository { branch, bytes })?;
    copy(&mut bundle, out, bytes)?;
    Ok(Some((bytes, frozen)))
}

// The frozen repository borrows the source object store. Object existence
// alone cannot establish that the bundle actually includes a detached HEAD.
fn bundled(frozen: &Path, branch: Option<&str>, head: &str) -> Result<bool> {
    if let Some(name) = branch {
        ensure!(name.starts_with("refs/heads/"), "invalid checkout branch");
        return Ok(revision(frozen, name)? == head);
    }
    let remaining = git(
        frozen,
        &[
            "rev-list",
            "--max-count=1",
            head,
            "--not",
            "--branches",
            "--tags",
            "HEAD",
        ],
    )?;
    Ok(remaining.stdout.is_empty())
}

pub(super) fn verify_checkout(repository: Option<&Path>, parent: &Path) -> Result<()> {
    let repo = repository.context("checkout metadata is missing")?;
    ensure!(
        repo.join(".git").is_file() && !parent.starts_with(repo),
        "checkout repository changed"
    );
    // A historical path can be reused by a different repository.
    // Reciprocal worktree markers alone only prove its own identity.
    let common = |cwd: &Path| -> Result<PathBuf> {
        let output = git(
            cwd,
            &["rev-parse", "--path-format=absolute", "--git-common-dir"],
        )?;
        Ok(Path::new(git_line(std::str::from_utf8(&output.stdout)?)).canonicalize()?)
    };
    ensure!(
        common(repo)? == common(parent)?,
        "checkout repository changed"
    );
    Ok(())
}

pub(crate) fn check_checkout(root: &Path, parent: &Path) -> Result<()> {
    verify_checkout(repository(root)?, parent)
}

pub(crate) enum Source<'a> {
    Project,
    Checkout {
        parent: &'a Path,
        frozen: Option<&'a Path>,
    },
    Plain,
}

pub(crate) fn pack(
    root: &Path,
    data: &Path,
    file: &mut File,
    exclusions: &super::exclusions::Paths,
    source: Source<'_>,
) -> Result<(Stats, Option<tempfile::TempDir>)> {
    ensure!(
        !root
            .iter()
            .any(|part| private_name(&part.to_string_lossy().to_ascii_lowercase())),
        "project is inside a private directory"
    );
    let private = data.canonicalize()?;
    ensure!(
        root.is_dir() && !private.starts_with(root) && !root.starts_with(&private),
        "choose a project outside the daemon data directory"
    );
    let mut homes = exclusions.project(root)?;
    let mut out = BufWriter::new(file);
    // Restored files from an unborn branch have no Git metadata.
    // The enclosing repository excludes the entire worktree directory.
    let repository = match source {
        Source::Plain => {
            // Receipts identify directories, not their current Git ownership.
            // Recheck before walking a snapshot without Git's exclude rules.
            let project = root
                .ancestors()
                .nth(3)
                .context("invalid restored checkout")?;
            let cwd = root.to_str().context("invalid restored checkout")?;
            ensure!(
                tokio::runtime::Handle::current()
                    .block_on(crate::worktree::restored_folder(project, cwd)),
                "the restored checkout changed"
            );
            None
        }
        _ => repository(root)?,
    };
    if let Source::Checkout { parent, .. } = &source {
        verify_checkout(repository, parent)?;
    }
    let mut stats = Stats {
        files: 0,
        skipped: 0,
        git: repository == Some(root),
    };
    if stats.git {
        match worktree_paths(root, exclusions) {
            Ok(paths) => homes.extend(paths),
            Err(_) => {
                stats.git = false;
                stats.skipped += 1;
            }
        }
    }
    let mut size = 0;
    let include = |path: &str| {
        allowed(path)
            && (homes.is_empty()
                || !Path::new(&path.to_lowercase())
                    .ancestors()
                    .any(|part| homes.contains(part)))
    };
    let mut repository_refs = None;
    if stats.git {
        if let Source::Checkout { frozen, .. } = source {
            // All linked checkouts borrow the one validated pack. Never
            // export another object store from a path inside a project.
            // An orphan checkout has files but no commit to link yet.
            let linked = root.join(".git").is_file()
                && !git(root, &["rev-parse", "--revs-only", "HEAD^{commit}"])?
                    .stdout
                    .is_empty();
            if let Some(parent) = frozen.filter(|_| linked) {
                let branch = current_branch(root)?;
                let head = revision(root, "HEAD^{commit}")?;
                ensure!(
                    bundled(parent, branch.as_deref(), &head)?,
                    "checkout commit missing from snapshot; save it on a branch and retry"
                );
                header(&mut out, &Record::Checkout { branch, head })?;
            } else {
                stats.git = false;
                stats.skipped += 1;
            }
        } else if let Some((bytes, frozen)) = history(root, data, &include, &mut out)? {
            size = bytes;
            repository_refs = Some(frozen);
        } else {
            stats.git = false;
            stats.skipped += 1;
        }
    }
    let mut directories_skipped = 0;
    let mut directories = HashSet::new();
    let mut add = |path: &str| -> Result<()> {
        if !include(path) {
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
        let mut input = crate::workspace::open_regular(root, Path::new(path))?;
        let meta = input.metadata()?;
        let bytes = meta.len();
        if bytes > MAX_FILE_BYTES || !crate::workspace::single_link(&input)? {
            stats.skipped += 1;
            return Ok(());
        }
        ensure!(
            bytes <= MAX_BYTES - size && stats.files < MAX_FILES,
            "project exceeds 8 GiB or 200,000 files"
        );
        for dir in Path::new(path)
            .ancestors()
            .skip(1)
            .take_while(|p| !p.as_os_str().is_empty())
        {
            if !directories.insert(dir.to_owned()) {
                break;
            }
            ensure!(
                directories.len() <= MAX_FILES as usize,
                "too many project directories"
            );
        }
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
                if !include(&path)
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
    stats.skipped += directories_skipped;
    if repository.is_some()
        && stats.files == 0
        && stats.skipped == 0
        && !stats.git
        && fs::read_dir(root)?.next().transpose()?.is_some()
    {
        // An enclosing repository can ignore an entire nested project.
        stats.skipped += 1;
    }
    if stats.git {
        stats.skipped += index::pack(root, data, &include, &mut out, MAX_BYTES - size)?;
    }
    header(&mut out, &Record::End)?;
    out.flush()?;
    Ok((stats, repository_refs))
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
    fs::create_dir_all(root.join(".git/info"))?;
    fs::write(root.join(".git/info/exclude"), ".weft/\n")?;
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

fn restore_checkout(parent: &Path, root: &Path, branch: Option<String>, head: &str) -> Result<()> {
    ensure!(
        parent.join(".git").is_dir()
            && matches!(head.len(), 40 | 64)
            && head.bytes().all(|b| b.is_ascii_hexdigit()),
        "invalid Git checkout"
    );
    let mut args = vec![
        "-c",
        "worktree.useRelativePaths=true",
        "worktree",
        "add",
        "--no-checkout",
    ];
    let start = if let Some(name) = &branch {
        let short = name
            .strip_prefix("refs/heads/")
            .context("invalid checkout branch")?;
        git(parent, &["check-ref-format", name])?;
        ensure!(
            !short.starts_with('-') && revision(parent, name)? == head,
            "worktree branch changed during snapshot"
        );
        short
    } else {
        args.push("--detach");
        head
    };
    args.extend(["--", root.to_str().context("invalid checkout path")?, start]);
    git(parent, &args)?;
    ensure!(
        revision(root, "HEAD^{commit}")? == head && current_branch(root)? == branch,
        "worktree does not match its snapshot"
    );
    git(root, &["read-tree", "HEAD"])?;
    Ok(())
}

// Git before 2.48 writes absolute links. Only rewrite the two files just
// generated by Git, inside the private stage, before the atomic rename.
fn relocate(parent: &Path, root: &Path, destination: &Path) -> Result<()> {
    let marker = root.join(".git");
    let contents = fs::read_to_string(&marker)?;
    let pointer = Path::new(
        contents
            .trim_end_matches(['\r', '\n'])
            .strip_prefix("gitdir: ")
            .context("invalid Git link")?,
    );
    if !pointer.is_absolute() {
        return Ok(());
    }
    let future = destination
        .ancestors()
        .nth(3)
        .context("invalid checkout location")?;
    let pool = parent.join(".git/worktrees").canonicalize()?;
    let dir = pointer.canonicalize()?;
    ensure!(
        dir.parent() == Some(&pool) && !destination.to_string_lossy().contains(['\n', '\r']),
        "invalid checkout pointer"
    );
    let target = future
        .join(".git/worktrees")
        .join(dir.file_name().context("invalid checkout name")?);
    fs::write(marker, format!("gitdir: {}\n", target.display()))?;
    fs::write(
        dir.join("gitdir"),
        format!("{}\n", destination.join(".git").display()),
    )?;
    Ok(())
}

/// Extract only inside a private directory owned by the restore journal.
pub(crate) fn extract(
    file: &mut File,
    root: &Path,
    reserved: &HashSet<PathBuf>,
    parent: Option<&Path>,
    destination: &Path,
) -> Result<()> {
    // Source filters cannot know about the destination's relative CLI
    // homes. Also reject a file replacing an ancestor of such a home.
    let include = |path: &str| {
        if !allowed(path) {
            return false;
        }
        if reserved.is_empty() {
            return true;
        }
        let path = PathBuf::from(path.to_lowercase());
        !path.ancestors().any(|p| reserved.contains(p))
            && !reserved.iter().any(|home| home.starts_with(&path))
    };
    super::vacant(&root.join(".git"))?;
    let mut stream = BufReader::new(file);
    let mut repo = false;
    let mut index = index::Stage::default();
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
                ensure!(
                    parent.is_none() && !repo && files == 0,
                    "unexpected repository"
                );
                let bundle = tempfile::tempdir_in(root)?;
                let path = bundle.path().join("history.bundle");
                copy(&mut stream, &mut File::create_new(&path)?, bytes)?;
                restore(root, &path, branch)?;
                if !reserved.is_empty() && bytes > 0 {
                    validate_paths(root, &include)?;
                }
                repo = true;
            }
            Record::Checkout { branch, head } => {
                ensure!(!repo && files == 0, "unexpected checkout");
                restore_checkout(
                    parent.context("missing checkout parent")?,
                    root,
                    branch,
                    &head,
                )?;
                repo = true;
            }
            Record::Index {
                path,
                bytes,
                executable,
            } => {
                ensure!(repo && include(&path), "invalid index path");
                index.push(root, path, bytes, executable, &mut stream)?;
            }
            Record::File {
                path,
                bytes,
                executable,
            } => {
                ensure!(
                    include(&path) && bytes <= MAX_FILE_BYTES && files < MAX_FILES,
                    "invalid project path, private CLI directory or file count"
                );
                let mut target = root.to_owned();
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
    if repo {
        index.apply(root)?;
        if let Some(parent) = parent {
            relocate(parent, root, destination)?;
        }
    } else {
        super::vacant(&root.join(".git"))?;
    }
    Ok(())
}

pub(crate) fn publish(
    root: &Path,
    destination: &Path,
    parent: &Path,
    authorize: &dyn Fn() -> Result<()>,
) -> Result<()> {
    #[cfg(unix)]
    File::open(root)?.sync_all()?;
    ensure!(
        parent.canonicalize()? == parent,
        "destination parent changed"
    );
    authorize()?;
    #[cfg(unix)]
    {
        use rustix::fs::{renameat_with, RenameFlags, CWD};
        renameat_with(CWD, root, CWD, destination, RenameFlags::NOREPLACE)?;
        File::open(parent)?.sync_all()?;
    }
    #[cfg(windows)]
    fs::rename(root, destination)?;
    Ok(())
}

//! Git worktrees for sessions. A session that asks for one gets its own
//! checkout of the repository, on its own branch, so several sessions can
//! change the same repository at once. The checkouts live inside the
//! repository, under `.weft/worktrees`, hidden from `git status` by the
//! repository's own exclude file.

use std::path::{Path, PathBuf};
use std::time::Duration;
use weft_proto::GitWorktree;

use crate::workspace::git;

mod skills;

/// Where the worktrees of a repository go, from its top directory.
const HOME: [&str; 2] = [".weft", "worktrees"];
/// The exclude pattern that hides them.
const EXCLUDE: &str = ".weft/";
const QUICK: Duration = Duration::from_secs(15);
/// Checking out a large repository takes a while.
const CHECKOUT: Duration = Duration::from_secs(180);

pub(crate) fn leaf(branch: &str) -> String {
    branch.replace('/', "-")
}

// Map a recorded path back to its repository before the checkout goes
// away. A Git marker distinguishes grouping directories from the checkout.
pub(crate) fn checkout_location(path: &Path) -> Option<(&Path, &Path)> {
    // A group name can itself contain the worktree prefix. Prefer the
    // home rooted at a repository, even when the group repeats that pair.
    let mut homes = path.ancestors().filter(|p| p.ends_with(".weft/worktrees"));
    let first = homes.next()?;
    let home = std::iter::once(first)
        .chain(homes)
        .find(|p| {
            p.parent()
                .and_then(Path::parent)
                .is_some_and(|repo| repo.join(".git").exists())
        })
        .unwrap_or(first);
    let repo = home.parent()?.parent()?;
    let mut dir = home.to_owned();
    for part in path.strip_prefix(home).ok()?.components() {
        dir.push(part);
        if dir.join(".git").is_file() {
            return Some((repo, path.strip_prefix(dir).ok()?));
        }
    }
    None
}

/// Git owns the list of linked checkouts. A directory name alone is
/// ambiguous (e.g. topic-a and topic/a) and may point outside the project.
pub async fn list(directory: &str) -> Result<Vec<GitWorktree>, String> {
    Ok(scan(directory, None).await?.0)
}

async fn inventory(project: &Path) -> Result<String, String> {
    git(project, &["worktree", "list", "--porcelain", "-z"], QUICK).await
}

fn unique_branches<'a>(
    entries: &'a str,
    only: Option<&str>,
) -> std::collections::BTreeMap<&'a str, Option<&'a str>> {
    let mut trees = std::collections::BTreeMap::new();
    for record in entries.split("\0\0") {
        let mut fields = record.split('\0');
        let Some(path) = fields.next().and_then(|s| s.strip_prefix("worktree ")) else {
            continue;
        };
        let prunable = fields.clone().any(|s| s.starts_with("prunable"));
        let Some(branch) = fields.find_map(|s| s.strip_prefix("branch refs/heads/")) else {
            continue;
        };
        // The Hub limits fields using JavaScript string lengths.
        if only.is_some_and(|wanted| branch != wanted)
            || branch.encode_utf16().count() > 512
            || branch.contains('\u{fffd}')
        {
            continue;
        }
        // Count every registered use, including the main checkout and
        // external paths. Git permits duplicates with --force.
        trees
            .entry(branch)
            .and_modify(|dir| *dir = None)
            .or_insert((!prunable).then_some(path));
    }
    trees
}

// Keep the complete registrations alongside the selectable branches.
// Detached or ambiguous checkouts still occupy their parent directories.
async fn scan(directory: &str, only: Option<&str>) -> Result<(Vec<GitWorktree>, String), String> {
    let project = crate::workspace::expand_home(directory);
    let top = match line(&project, &["rev-parse", "--show-toplevel"]).await {
        Ok(top) => PathBuf::from(top),
        Err(e) if e.contains("not a git repository") => return Ok(Default::default()),
        Err(e) => return Err(e),
    };
    let mut home = top;
    for part in HOME {
        home.push(part);
        if !plain_directory(&home).await {
            return Ok(Default::default());
        }
    }
    let (prefix, common, registrations) = tokio::try_join!(
        line(&project, &["rev-parse", "--show-prefix"]),
        repository(&project),
        inventory(&project),
    )?;
    let trees = unique_branches(&registrations, only);
    let mut entries = Vec::new();
    for (branch, root) in trees {
        let Some(root) = root else { continue };
        let path = Path::new(root);
        if root.contains('\u{fffd}') || !checkout(&home, path, &common).await {
            continue;
        }
        // Porcelain reports symbolic branches, including unborn ones.
        // Selection::check verifies HEAD when committing a choice.
        let Some(inside) = inside(path, Path::new(&prefix)).await else {
            continue;
        };
        let Some(cwd) = inside.to_str().filter(|p| p.encode_utf16().count() <= 8192) else {
            continue;
        };
        if let Ok(dir) = choice_identity(cwd).await {
            entries.push(GitWorktree {
                root: root.to_owned(),
                branch: branch.to_owned(),
                cwd: cwd.to_owned(),
                stamp: dir.stamp(branch)?,
            });
        }
    }
    Ok((entries, registrations))
}

// Both the snapshot reader and live discovery require the two markers
// of a linked worktree to point to each other. Resolve relative links
// from their respective directories, including Git's relative worktrees.
pub(crate) fn administration(root: &Path) -> anyhow::Result<PathBuf> {
    use crate::workspace::linked;
    use anyhow::{ensure, Context};
    use std::fs;
    let read = |path: &Path| -> anyhow::Result<String> {
        let meta = path.symlink_metadata()?;
        ensure!(
            meta.is_file() && !linked(&meta) && meta.len() < 32 * 1024,
            "invalid Git worktree marker"
        );
        Ok(fs::read_to_string(path)?)
    };
    let marker = root.join(".git");
    let line = read(&marker)?;
    let dir = root
        .join(
            line.trim_end_matches(['\r', '\n'])
                .strip_prefix("gitdir: ")
                .context("invalid Git marker")?,
        )
        .canonicalize()?;
    let back = read(&dir.join("gitdir"))?;
    ensure!(
        dir.join(back.trim_end_matches(['\r', '\n']))
            .canonicalize()?
            == marker.canonicalize()?,
        "Git worktree belongs to a different directory"
    );
    Ok(dir)
}

// Grouping directories are allowed, but no part of a registered checkout
// may be reached through a link or through another checkout.
async fn checkout(home: &Path, root: &Path, common: &Path) -> bool {
    let Some(group) = root.strip_prefix(home).ok().and_then(Path::parent) else {
        return false;
    };
    if !group.as_os_str().is_empty() && inside(home, group).await.is_none()
        || !plain_directory(root).await
    {
        return false;
    }
    let root = root.to_owned();
    let admins = common.join("worktrees");
    tokio::task::spawn_blocking(move || {
        administration(&root).is_ok_and(|dir| dir.parent() == Some(&admins))
    })
    .await
    .unwrap_or(false)
}

async fn inside(root: &Path, prefix: &Path) -> Option<PathBuf> {
    let mut dir = root.to_path_buf();
    if !plain_directory(&dir).await {
        return None;
    }
    for part in prefix.components() {
        if !matches!(part, std::path::Component::Normal(_)) {
            return None;
        }
        dir.push(part);
        // A submodule or other nested repository changes the Git root.
        if !plain_directory(&dir).await
            || !tokio::fs::symlink_metadata(dir.join(".git"))
                .await
                .is_err_and(|e| e.kind() == std::io::ErrorKind::NotFound)
        {
            return None;
        }
    }
    Some(dir)
}

pub async fn existing(directory: &str, branch: &str) -> Result<(String, ChoiceIdentity), String> {
    let tree = scan(directory, Some(branch))
        .await?
        .0
        .into_iter()
        .find(|t| t.branch == branch)
        .ok_or("No matching worktree. Check the project and branch with weft switch --list.")?;
    let selected = Selection::check(directory, &tree, false).await?;
    Ok((tree.cwd, selected.directory))
}

#[derive(Clone)]
pub struct Selection {
    pub directory: ChoiceIdentity,
    project: ChoiceIdentity,
    git: Option<Checkout>,
}

#[derive(Clone)]
struct Checkout {
    root: PathBuf,
    common: PathBuf,
}

impl Selection {
    async fn check(root: &str, tree: &GitWorktree, restored: bool) -> Result<Self, String> {
        let directory = choice_identity(&tree.cwd).await?;
        if directory.choice_stamp(&tree.branch, restored)? != tree.stamp {
            return Err("The checkout changed. Review the destination first.".into());
        }
        let project = choice_identity(root).await?;
        let git = if restored {
            if !restored_folder(&project.path, &tree.cwd).await {
                return Err("The restored directory changed.".into());
            }
            None
        } else {
            Some(verify_git(&project.path, &directory.path, &tree.branch).await?)
        };
        Ok(Self {
            directory,
            project,
            git,
        })
    }

    pub fn restored(&self) -> bool {
        self.git.is_none()
    }

    // The project alias, branch registrations and Git markers can change
    // while waiting for the writer. Recheck only the selected checkout.
    pub async fn confirm(&self, project: &str, cwd: &str, branch: &str) -> Result<(), String> {
        self.check_paths(project, cwd).await?;
        let matches = if let Some(git) = &self.git {
            let root = git.root.clone();
            let admin = tokio::task::spawn_blocking(move || administration(&root))
                .await
                .map_err(|e| e.to_string())?
                .map_err(|e| e.to_string())?;
            let (entries, project, checkout, head) = tokio::try_join!(
                inventory(&self.project.path),
                repository(&self.project.path),
                repository(&self.directory.path),
                line(&self.directory.path, &["symbolic-ref", "--quiet", "HEAD"]),
            )?;
            let registered = unique_branches(&entries, Some(branch))
                .get(branch)
                .copied()
                .flatten()
                .ok_or("The branch is no longer unique in this repository.")?;
            tokio::fs::canonicalize(registered)
                .await
                .map_err(|e| e.to_string())?
                == git.root
                && project == git.common
                && checkout == git.common
                && admin.parent() == Some(&git.common.join("worktrees"))
                && head == format!("refs/heads/{branch}")
        } else {
            restored_folder(&self.project.path, cwd).await
        };
        if !matches {
            return Err("The selected checkout changed.".into());
        }
        // Git only identifies the checkout, not a project subdirectory
        // that might have been replaced while those processes ran.
        self.check_paths(project, cwd).await
    }

    pub async fn check_paths(&self, project: &str, cwd: &str) -> Result<(), String> {
        let (root, target) = tokio::try_join!(choice_identity(project), choice_identity(cwd))?;
        if root != self.project || target != self.directory {
            return Err("The selected directory changed.".into());
        }
        Ok(())
    }
}

pub async fn selected(
    project: &weft_proto::ProjectLocation,
    config: &crate::session::Config,
    source: &weft_proto::WorktreeSource,
    branch: &str,
) -> Result<(GitWorktree, Selection), String> {
    use weft_proto::WorktreeSource;
    // Git uses ordinary paths even when a restored Windows thread
    // records a verbatim path. Compare the canonical directory identity
    // with discovery, including the checkout type and branch.
    let donor = match source {
        WorktreeSource::Thread(revision) => {
            let s = config.available_session(&revision.id, true)?;
            if s.run_id != revision.run_id
                || s.archive_revision != revision.archive_seen
                || s.project_id != project.id
                || s.worktree.as_deref() != Some(branch)
            {
                return Err("The source thread changed.".into());
            }
            Some(choice_identity(&s.cwd).await?)
        }
        WorktreeSource::Existing(_) => None,
    };
    let (entries, restored) = choices(project, config, Some(branch)).await?;
    for (trees, plain) in [(entries, false), (restored, true)] {
        let stamp = match (source, &donor) {
            (WorktreeSource::Existing(choice), _) if choice.branch == branch => {
                choice.stamp.clone()
            }
            (_, Some(dir)) => dir.choice_stamp(branch, plain)?,
            _ => break,
        };
        if let Some(tree) = trees.into_iter().find(|tree| tree.stamp == stamp) {
            let selected = Selection::check(&project.cwd, &tree, plain).await?;
            return Ok((tree, selected));
        }
    }
    Err("The checkout changed. Review the destination first.".into())
}

pub async fn reserved(cwd: &Path, projects: &[String]) -> bool {
    if projects.is_empty() {
        return false;
    }
    // A reservation can outlive a project subdirectory or a Git timeout.
    // Do not remove the checkout until the Hub resolves that reservation.
    let Ok(path) = tokio::fs::canonicalize(cwd).await else {
        return true;
    };
    for project in projects {
        let project = crate::workspace::expand_home(project);
        let Ok(root) = line(&project, &["rev-parse", "--show-toplevel"]).await else {
            return true;
        };
        let Ok(root) = tokio::fs::canonicalize(root).await else {
            return true;
        };
        if path.starts_with(root.join(".weft/worktrees")) {
            return true;
        }
    }
    false
}

pub async fn choices(
    project: &weft_proto::ProjectLocation,
    config: &crate::session::Config,
    only: Option<&str>,
) -> Result<(Vec<GitWorktree>, Vec<GitWorktree>), String> {
    let discovery = scan(&project.cwd, only).await;
    if only.is_some() && discovery.as_ref().is_ok_and(|(trees, _)| !trees.is_empty()) {
        return Ok((discovery?.0, Vec::new()));
    }
    let root = tokio::fs::canonicalize(crate::workspace::expand_home(&project.cwd))
        .await
        .map_err(|e| e.to_string())?;
    // A snapshot can omit Git history. Initializing Git later does not
    // register its plain directories. Prefer a discovered branch to any
    // stale thread reference with the same name or path.
    let trees = discovery
        .as_ref()
        .map(|(trees, _)| trees.as_slice())
        .unwrap_or_default();
    let branches: std::collections::HashSet<_> = trees.iter().map(|s| s.branch.as_str()).collect();
    let mut bindings = std::collections::BTreeMap::new();
    for s in config.sessions.values() {
        let Some(branch) = s.worktree.as_deref() else {
            continue;
        };
        if s.project_id == project.id
            && !s.archived
            && !s.needs_access
            && only.is_none_or(|wanted| wanted == branch)
            && !branches.contains(branch)
        {
            bindings
                .entry(s.cwd.as_str())
                .and_modify(|name: &mut &str| *name = branch.min(*name))
                .or_insert(branch);
        }
    }
    let mut candidates = Vec::new();
    for &cwd in bindings.keys() {
        if plain_folder(&root, cwd).await {
            candidates.push(cwd.to_owned());
        }
    }
    let confirmed = if candidates.is_empty() {
        Default::default()
    } else {
        let data = config.data_dir.clone();
        tokio::task::spawn_blocking(move || {
            let dirs = crate::archive::directories(&candidates)?;
            crate::archive::restored_checkouts(&data, &dirs)
        })
        .await
        .map_err(|e| e.to_string())?
        .map_err(|e| e.to_string())?
    };
    let occupied = if confirmed.is_empty() {
        Vec::new()
    } else {
        let cached = discovery
            .as_ref()
            .ok()
            .map(|(_, raw)| raw.as_str())
            .filter(|raw| !raw.is_empty());
        registered_roots(&root, cached).await?
    };
    let mut restored = Vec::new();
    for (cwd, branch) in bindings {
        if !confirmed.contains(Path::new(cwd)) {
            continue;
        }
        let directory = choice_identity(cwd).await?;
        if occupied
            .iter()
            .any(|path| path.starts_with(&directory.path))
        {
            continue;
        }
        let stamp = directory.choice_stamp(branch, true)?;
        restored.push(GitWorktree {
            root: cwd.to_owned(),
            branch: branch.to_owned(),
            cwd: cwd.to_owned(),
            stamp,
        });
    }
    // Plain snapshots also work without Git installed.
    let entries = match discovery {
        Err(_) if !restored.is_empty() => Vec::new(),
        result => result?.0,
    };
    Ok((entries, restored))
}

// A previously installed folder can become a group for another branch.
// A branch-filtered lookup must still reject that registered descendant.
pub(crate) async fn restored_folder(root: &Path, cwd: &str) -> bool {
    if !plain_folder(root, cwd).await {
        return false;
    }
    let Ok(directory) = identity(cwd).await else {
        return false;
    };
    registered_roots(root, None).await.is_ok_and(|occupied| {
        !occupied
            .iter()
            .any(|path| path.starts_with(&directory.path))
    })
}

// A previous direct checkout may now only contain nested checkouts.
// Detach that obsolete run location. Never skip a live replacement.
pub(crate) async fn historical_group(project: &Path, path: &Path) -> Result<bool, String> {
    if path.parent() != Some(&project.join(".weft/worktrees"))
        || tokio::fs::try_exists(path.join(".git"))
            .await
            .map_err(|e| e.to_string())?
    {
        return Ok(false);
    }
    let roots = registered_roots(project, None).await?;
    Ok(!roots.iter().any(|p| p == path) && roots.iter().any(|p| p.starts_with(path)))
}

async fn registered_roots(root: &Path, cached: Option<&str>) -> Result<Vec<PathBuf>, String> {
    let fresh;
    let entries = if let Some(raw) = cached {
        raw
    } else {
        // Standalone snapshots can be installed without Git.
        let mut repository = false;
        for parent in root.ancestors() {
            if tokio::fs::try_exists(parent.join(".git"))
                .await
                .map_err(|e| e.to_string())?
            {
                repository = true;
                break;
            }
        }
        if !repository {
            return Ok(Vec::new());
        }
        fresh = inventory(root).await?;
        &fresh
    };
    // Git keeps missing worktrees until pruning. Resolve existing parents
    // in one blocking job and retain the suffix even when a disk is offline.
    let paths: Vec<_> = entries
        .split("\0\0")
        .filter_map(|row| row.split('\0').next()?.strip_prefix("worktree "))
        .map(PathBuf::from)
        .collect();
    tokio::task::spawn_blocking(move || {
        paths
            .iter()
            .map(|dir| crate::transfer::exclusions::resolve_home(dir).map_err(|e| e.to_string()))
            .collect()
    })
    .await
    .map_err(|e| e.to_string())?
}

async fn plain_folder(root: &Path, cwd: &str) -> bool {
    let path = crate::workspace::expand_home(cwd);
    let Ok(prefix) = path.strip_prefix(root) else {
        return false;
    };
    prefix.parent() == Some(Path::new(".weft/worktrees")) && inside(root, prefix).await.is_some()
}

/// Checks out `branch` in a new worktree of the repository `cwd` is in,
/// creating the branch from the commit `cwd` is on when it does not exist.
/// Returns the directory in the worktree that corresponds to `cwd`.
pub async fn prepare(directory: &str, branch: &str) -> Result<String, String> {
    let cwd = &crate::workspace::expand_home(directory);
    if !cwd.is_dir() {
        return Err(format!("directory {} does not exist", cwd.display()));
    }
    // Also rules out a name git would read as an option.
    git(cwd, &["check-ref-format", "--branch", branch], QUICK)
        .await
        .map_err(|_| format!("\"{branch}\" is not a valid branch name"))?;
    let top = line(cwd, &["rev-parse", "--show-toplevel"])
        .await
        .map_err(|_| {
            let shown = cwd.display();
            format!("{shown} is not inside a git repository; a worktree needs one")
        })?;
    let top = PathBuf::from(top);
    let prefix = line(cwd, &["rev-parse", "--show-prefix"]).await?;
    let mut root = top.clone();
    for part in HOME {
        root.push(part);
        match tokio::fs::create_dir(&root).await {
            Err(error) if error.kind() != std::io::ErrorKind::AlreadyExists => {
                return Err(error.to_string())
            }
            _ => {}
        }
        if !plain_directory(&root).await {
            return Err("the checkout parent must be a real directory".into());
        }
    }
    root.push(leaf(branch));
    if tokio::fs::symlink_metadata(&root).await.is_ok() {
        return Err(format!(
            "{} already exists; pick another branch name",
            root.display()
        ));
    }
    hide(cwd).await;
    let at = root.to_string_lossy();
    let head = format!("refs/heads/{branch}");
    let exists = git(cwd, &["rev-parse", "--verify", "--quiet", &head], QUICK)
        .await
        .is_ok();
    let add: &[&str] = if exists {
        &["worktree", "add", &at, branch]
    } else {
        &["worktree", "add", "-b", branch, &at]
    };
    git(cwd, add, CHECKOUT).await?;
    // `cwd` may be a directory below the top of its checkout.
    let Some(inside) = inside(&root, Path::new(&prefix)).await else {
        let _ = git(cwd, &["worktree", "remove", &at], QUICK).await;
        if !exists {
            let _ = git(cwd, &["branch", "-d", branch], QUICK).await;
        }
        return Err("the selected directory is not in this commit".to_string());
    };
    if let Err(error) = skills::install(&top, &root, Path::new(&prefix)).await {
        tracing::warn!(%error, "could not finish linking worktree skills");
    }
    Ok(inside.to_string_lossy().into_owned())
}

/// A registration can wait for a network reconnect. Fail closed if a
/// directory was replaced between approval and the first turn.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub(crate) struct Identity {
    path: PathBuf,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    plain_wake: bool,
    #[cfg(unix)]
    node: (u64, u64),
    #[cfg(windows)]
    created: u64,
}

// Checkout choices are transient. Include creation time when available
// without changing the format of saved wakes or remote approvals.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
pub(crate) struct ChoiceIdentity {
    path: PathBuf,
    file: crate::archive::FileId,
}

pub(crate) async fn choice_identity(dir: &str) -> Result<ChoiceIdentity, String> {
    let dir = dir.to_owned();
    let (path, file) = tokio::task::spawn_blocking(move || crate::archive::directory(&dir))
        .await
        .map_err(|e| e.to_string())?
        .map_err(|e| e.to_string())?;
    Ok(ChoiceIdentity { path, file })
}

impl ChoiceIdentity {
    // The client can bind a selection without sending filesystem metadata
    // or a user-provided path to the Hub.
    fn choice_stamp(&self, branch: &str, restored: bool) -> Result<String, String> {
        if restored {
            return self.stamp(&format!("restored\0{branch}"));
        }
        self.stamp(branch)
    }

    pub fn stamp(&self, branch: &str) -> Result<String, String> {
        use sha2::{Digest, Sha256};
        let data = serde_json::to_vec(&(self, branch)).map_err(|e| e.to_string())?;
        Ok(weft_common::relay::hex(&Sha256::digest(data)[..16]))
    }
}

pub async fn repository(cwd: &Path) -> Result<PathBuf, String> {
    let common = line(
        cwd,
        &["rev-parse", "--path-format=absolute", "--git-common-dir"],
    )
    .await?;
    tokio::fs::canonicalize(common)
        .await
        .map_err(|e| e.to_string())
}

pub(crate) async fn identity(dir: &str) -> Result<Identity, String> {
    let path = tokio::fs::canonicalize(crate::workspace::expand_home(dir))
        .await
        .map_err(|e| e.to_string())?;
    let meta = tokio::fs::metadata(&path)
        .await
        .map_err(|e| e.to_string())?;
    if !meta.is_dir() {
        return Err("The project directory is missing.".into());
    }
    Ok(Identity {
        path,
        plain_wake: false,
        #[cfg(unix)]
        node: {
            use std::os::unix::fs::MetadataExt;
            (meta.dev(), meta.ino())
        },
        #[cfg(windows)]
        created: std::os::windows::fs::MetadataExt::creation_time(&meta),
    })
}

// A wake must never cross between a Git branch and a plain installation,
// even if the directory itself survives that change.
pub(crate) async fn wake_directory(
    data: &Path,
    spec: &weft_proto::SessionSpec,
) -> Result<Identity, String> {
    let mut dir = identity(&spec.cwd).await?;
    let Some(branch) = spec.worktree.as_deref() else {
        return Ok(dir);
    };
    let project = identity(&spec.root).await?;
    if restored_folder(&project.path, &spec.cwd).await {
        let data = data.to_owned();
        let cwd = spec.cwd.clone();
        let restored = tokio::task::spawn_blocking(move || {
            let installed = crate::archive::directory(&cwd)?;
            crate::archive::restored_checkouts(&data, &[installed])
        })
        .await
        .map_err(|e| e.to_string())?
        .map_err(|e| e.to_string())?;
        if !restored.contains(&dir.path) || identity(&spec.cwd).await? != dir {
            return Err("The installed checkout changed. Review the wake location.".into());
        }
        dir.plain_wake = true;
    } else {
        verify_git(&project.path, &dir.path, branch).await?;
    }
    Ok(dir)
}

pub(crate) async fn verify(
    project: &str,
    dir: &str,
    branch: Option<&str>,
    expected: &Identity,
) -> Result<(), String> {
    let changed =
        "The approved directory or branch changed. Review the checkout before continuing.";
    if identity(dir).await? != *expected {
        return Err(changed.into());
    }
    if let Some(branch) = branch {
        verify_git(
            &crate::workspace::expand_home(project),
            &expected.path,
            branch,
        )
        .await?;
    }
    Ok(())
}

async fn verify_git(project: &Path, cwd: &Path, branch: &str) -> Result<Checkout, String> {
    let changed =
        "The approved directory or branch changed. Review the checkout before continuing.";
    let top = PathBuf::from(line(project, &["rev-parse", "--show-toplevel"]).await?);
    let prefix = line(project, &["rev-parse", "--show-prefix"]).await?;
    let mut home = top;
    for part in HOME {
        home.push(part);
        if !plain_directory(&home).await {
            return Err(changed.into());
        }
    }
    let root = PathBuf::from(line(cwd, &["rev-parse", "--show-toplevel"]).await?);
    let common = repository(project).await?;
    if !checkout(&home, &root, &common).await {
        return Err(changed.into());
    }
    let root = tokio::fs::canonicalize(root)
        .await
        .map_err(|e| e.to_string())?;
    if root.join(&prefix) != *cwd
        || line(cwd, &["symbolic-ref", "--quiet", "HEAD"]).await? != format!("refs/heads/{branch}")
        || line(cwd, &["rev-parse", "--show-prefix"]).await? != prefix
    {
        return Err(changed.into());
    }
    if common != repository(cwd).await? {
        return Err(changed.into());
    }
    Ok(Checkout { root, common })
}

async fn plain_directory(path: &Path) -> bool {
    tokio::fs::symlink_metadata(path)
        .await
        .is_ok_and(|m| m.is_dir() && !crate::workspace::linked(&m))
}

/// Remove only the checkout. The user named its branch and may still need
/// it. A worktree with uncommitted changes stays,
/// and so does one that a session in `others` still works in.
pub async fn remove(cwd: PathBuf, branch: String, others: &std::collections::HashSet<PathBuf>) {
    let Ok(top) = line(&cwd, &["rev-parse", "--show-toplevel"]).await else {
        return;
    };
    let top = PathBuf::from(top);
    // Only ever a checkout this module made.
    let made_here = top
        .parent()
        .is_some_and(|parent| parent.ends_with(HOME.iter().collect::<PathBuf>()));
    if !made_here {
        return;
    }
    // A second project may refer to this tree through a symlink.
    let Ok(root) = tokio::fs::canonicalize(&top).await else {
        return;
    };
    for other in others {
        // A deleted project elsewhere must not pin every checkout on this
        // machine. For a missing leaf check its nearest existing ancestor,
        // which can still be a symlink into the worktree.
        for ancestor in other.ancestors() {
            match tokio::fs::canonicalize(ancestor).await {
                Ok(path) if path.starts_with(&root) => return,
                Ok(_) => break,
                Err(err) if err.kind() == std::io::ErrorKind::NotFound => continue,
                Err(_) => return,
            }
        }
    }
    let shown = top.display();
    // Status intentionally skips assume-unchanged and sparse entries.
    // Auto-removal needs positive evidence that *every* file was checked.
    let tracked = match git(&top, &["ls-files", "-v", "-z"], QUICK).await {
        Ok(entries)
            if entries
                .split_terminator('\0')
                .all(|row| row.starts_with("H ")) =>
        {
            entries
        }
        _ => return tracing::info!("kept worktree {shown}: the index can hide local changes"),
    };
    let current = line(&top, &["symbolic-ref", "--quiet", "HEAD"]).await;
    if current != Ok(format!("refs/heads/{branch}")) {
        return tracing::info!("kept worktree {shown}: no longer on branch {branch}");
    }
    let Ok(links) = skills::detach(&top, &tracked).await else {
        return;
    };

    match git(
        &top,
        &[
            "status",
            "--porcelain=v1",
            "-z",
            "--untracked-files=all",
            "--ignored=matching",
        ],
        QUICK,
    )
    .await
    {
        Ok(changes) if changes.is_empty() => {}
        _ => {
            skills::restore(&top, links).await;
            return tracing::info!("kept worktree {shown}: it has uncommitted changes");
        }
    }
    let at = top.to_string_lossy();
    if let Err(problem) = git(&top, &["worktree", "remove", &at], CHECKOUT).await {
        skills::restore(&top, links).await;
        return tracing::warn!("kept worktree {shown}: {problem}");
    }
    tracing::info!("removed worktree {shown}");
}

/// Adds the worktrees' directory to the repository's exclude file, so the
/// main checkout does not report it as untracked.
async fn hide(cwd: &Path) {
    let Ok(common) = line(cwd, &["rev-parse", "--git-common-dir"]).await else {
        return;
    };
    // Relative when `cwd` is in the main checkout.
    let info = cwd.join(common).join("info");
    let file = info.join("exclude");
    let known = match tokio::fs::read_to_string(&file).await {
        Ok(text) => text,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => String::new(),
        Err(error) => return tracing::warn!("cannot read {}: {error}", file.display()),
    };
    if known.lines().any(|pattern| pattern.trim() == EXCLUDE) {
        return;
    }
    let gap = if known.is_empty() || known.ends_with('\n') {
        ""
    } else {
        "\n"
    };
    let _ = tokio::fs::create_dir_all(&info).await;
    let append = async {
        use tokio::io::AsyncWriteExt;
        let mut target = tokio::fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(&file)
            .await?;
        target
            .write_all(format!("{gap}{EXCLUDE}\n").as_bytes())
            .await
    };
    if let Err(error) = append.await {
        tracing::warn!("cannot write {}: {error}", file.display());
    }
}

/// What a git command printed, without the line end.
async fn line(cwd: &Path, args: &[&str]) -> Result<String, String> {
    let value = git(cwd, args, QUICK).await?;
    Ok(crate::workspace::git_line(&value).to_owned())
}

#[cfg(test)]
mod tests {
    use super::*;

    async fn resolve(cwd: &str, branch: &str) -> Result<String, String> {
        existing(cwd, branch).await.map(|(path, _)| path)
    }

    #[tokio::test]
    async fn a_recreated_checkout_invalidates_the_choice() {
        let tmp = tempfile::tempdir().unwrap();
        let path = tmp.path().join("checkout");
        let cwd = path.to_str().unwrap();
        std::fs::create_dir(&path).unwrap();
        let original = choice_identity(cwd).await.unwrap();
        let stamp = original.stamp("topic").unwrap();
        // Retain the old directory on filesystems without birth times.
        if path.metadata().unwrap().created().is_ok() {
            std::fs::remove_dir(&path).unwrap();
            tokio::time::sleep(Duration::from_millis(25)).await;
        } else {
            std::fs::rename(&path, tmp.path().join("old")).unwrap();
        }
        std::fs::create_dir(&path).unwrap();
        assert_ne!(
            stamp,
            choice_identity(cwd).await.unwrap().stamp("topic").unwrap()
        );
    }

    #[tokio::test]
    async fn discovers_only_registered_branches_and_keeps_manual_trees() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().canonicalize().unwrap();
        let run = |args: &[&str]| {
            let output = std::process::Command::new("git")
                .current_dir(&root)
                .args([
                    "-c",
                    "user.name=Test",
                    "-c",
                    "user.email=test@example.invalid",
                    "-c",
                    "commit.gpgSign=false",
                ])
                .args(args)
                .output()
                .unwrap();
            assert!(output.status.success(), "git {args:?}");
        };
        run(&["init", "--template="]);
        let project = root.join("nested project");
        std::fs::create_dir(&project).unwrap();
        std::fs::write(project.join("file"), "base").unwrap();
        run(&["add", "."]);
        run(&["commit", "-m", "base"]);
        let cwd = project.to_str().unwrap();
        assert!(list(cwd).await.unwrap().is_empty());
        run(&[
            "worktree",
            "add",
            "-b",
            "feat/test",
            ".weft/worktrees/feat-test",
        ]);
        run(&["worktree", "add", "--detach", ".weft/worktrees/detached"]);
        #[cfg(unix)]
        {
            let oversized = vec!["x".repeat(128); 4].join("/");
            run(&["worktree", "add", "-b", &oversized, ".weft/worktrees/long"]);
        }
        run(&["worktree", "add", "-b", "outside", "outside"]);
        run(&[
            "worktree",
            "add",
            "-b",
            "custom/path",
            ".weft/worktrees/my-tree",
        ]);
        std::fs::create_dir(root.join(".weft/worktrees/unregistered")).unwrap();
        assert_eq!(
            list(cwd)
                .await
                .unwrap()
                .iter()
                .map(|t| t.branch.as_str())
                .collect::<Vec<_>>(),
            ["custom/path", "feat/test"]
        );
        let primary = line(&root, &["symbolic-ref", "--short", "HEAD"])
            .await
            .unwrap();
        let duplicate = ".weft/worktrees/duplicate-main";
        run(&["worktree", "add", "--force", duplicate, &primary]);
        assert!(list(cwd)
            .await
            .unwrap()
            .iter()
            .all(|entry| entry.branch != primary));
        assert!(resolve(cwd, &primary).await.is_err());
        run(&["worktree", "remove", duplicate]);
        let marker = root.join(".weft/worktrees/my-tree/.git");
        let admin = administration(&root.join(".weft/worktrees/my-tree")).unwrap();
        for file in [&marker, &admin.join("gitdir")] {
            let line = std::fs::read_to_string(file).unwrap();
            std::fs::write(file, format!("{}\r\n", line.trim_end_matches(['\r', '\n']))).unwrap();
        }
        assert_eq!(
            administration(&root.join(".weft/worktrees/my-tree")).unwrap(),
            admin
        );
        let original = std::fs::read(&marker).unwrap();
        std::fs::copy(root.join(".weft/worktrees/feat-test/.git"), &marker).unwrap();
        assert_eq!(list(cwd).await.unwrap().len(), 1);
        run(&["worktree", "add", "--force", "duplicate", "custom/path"]);
        std::fs::copy(root.join("duplicate/.git"), &marker).unwrap();
        assert!(resolve(cwd, "custom/path").await.is_err());
        run(&["worktree", "remove", "duplicate"]);
        std::fs::write(marker, original).unwrap();
        let orphan = ".weft/worktrees/unborn";
        run(&["worktree", "add", "--detach", orphan]);
        run(&["-C", orphan, "checkout", "--orphan", "first"]);
        assert!(resolve(root.to_str().unwrap(), "first").await.is_ok());
        run(&["worktree", "remove", "--force", orphan]);
        let grouped = ".weft/worktrees/features/.weft/worktrees/search";
        run(&["worktree", "add", "-b", "feature/search", grouped]);
        let actual = resolve(cwd, "feature/search").await.unwrap();
        assert_eq!(
            std::fs::canonicalize(actual).unwrap(),
            root.join(grouped).join("nested project")
        );
        run(&["worktree", "remove", grouped]);
        let choice = list(cwd).await.unwrap().remove(0);
        run(&[
            "worktree",
            "move",
            ".weft/worktrees/my-tree",
            ".weft/worktrees/moved",
        ]);
        assert!(list(cwd)
            .await
            .unwrap()
            .iter()
            .all(|t| t.stamp != choice.stamp));
        run(&[
            "worktree",
            "move",
            ".weft/worktrees/moved",
            ".weft/worktrees/my-tree",
        ]);
        let nested = root.join(".weft/worktrees/my-tree/nested project/.git");
        std::fs::create_dir(&nested).unwrap();
        assert_eq!(list(cwd).await.unwrap().len(), 1);
        std::fs::remove_dir(nested).unwrap();
        #[cfg(unix)]
        {
            let path = ".weft/worktrees/with space ";
            run(&["worktree", "add", "-b", "spaces", path]);
            let actual = resolve(cwd, "spaces").await.unwrap();
            assert_eq!(Path::new(&actual), root.join(path).join("nested project"));
            run(&["worktree", "remove", path]);
        }
        let custom = resolve(cwd, "custom/path").await.unwrap();
        assert!(Path::new(&custom).ends_with("my-tree/nested project"));
        run(&[
            "worktree",
            "add",
            "--force",
            ".weft/worktrees/other",
            "custom/path",
        ]);
        assert_eq!(list(cwd).await.unwrap().len(), 1);
        assert!(resolve(cwd, "custom/path").await.is_err());
        for invalid in [
            "feat-test",
            "outside",
            "unregistered",
            "detached",
            "../outside",
        ] {
            assert!(resolve(cwd, invalid).await.is_err());
        }
        let tree = root.join(".weft/worktrees/feat-test/nested project");
        assert!(reserved(&tree, &[cwd.into()]).await);
        assert!(reserved(&tree, &[root.join("missing").to_str().unwrap().into()]).await);
        assert!(!restored_folder(&project, tree.to_str().unwrap()).await);
        let copied = project.join(".weft/worktrees/copied");
        let target = copied.to_str().unwrap();
        assert!(!restored_folder(&project, target).await);
        std::fs::create_dir_all(&copied).unwrap();
        assert!(restored_folder(&project, target).await);
        std::fs::write(copied.join(".git"), "invalid").unwrap();
        assert!(!restored_folder(&project, target).await);
        assert!(!reserved(&tree, &[root.join("outside").to_str().unwrap().into()]).await);
        let path = resolve(cwd, "feat/test").await.unwrap();
        assert_eq!(std::fs::canonicalize(path).unwrap(), tree);
        let target = tree.to_str().unwrap();
        // The donor keeps its canonical path (verbatim on Windows);
        // Git reports its own spelling in the worktree inventory.
        let project_ref = weft_proto::ProjectLocation {
            id: "project".into(),
            name: "Test".into(),
            cwd: cwd.into(),
        };
        let mut config = crate::session::Config::default();
        let donor = weft_proto::WorktreeSource::Thread(weft_proto::ThreadRevision {
            id: "source".into(),
            run_id: "run".into(),
            archive_seen: 0,
        });
        config.sessions.insert("source".into(), serde_json::from_value(serde_json::json!({
            "id":"source", "run_id":"run", "project_id":"project", "preset_id":"preset",
            "root":project, "cwd":tree.canonicalize().unwrap(), "worktree":"feat/test", "archived":false
        })).unwrap());
        assert!(selected(&project_ref, &config, &donor, "feat/test")
            .await
            .is_ok());
        config.sessions.get_mut("source").unwrap().cwd = cwd.into();
        assert!(selected(&project_ref, &config, &donor, "feat/test")
            .await
            .is_err());
        let original = identity(target).await.unwrap();
        let selected = list(cwd)
            .await
            .unwrap()
            .into_iter()
            .find(|t| t.branch == "feat/test")
            .unwrap();
        let selection = Selection::check(cwd, &selected, false).await.unwrap();
        assert_eq!(selection.directory, choice_identity(target).await.unwrap());
        selection.confirm(cwd, target, "feat/test").await.unwrap();
        for dir in [&tree, &project] {
            let saved = dir.with_file_name("saved");
            std::fs::rename(dir, &saved).unwrap();
            std::fs::create_dir(dir).unwrap();
            assert!(selection.check_paths(cwd, target).await.is_err());
            std::fs::remove_dir(dir).unwrap();
            std::fs::rename(saved, dir).unwrap();
        }
        #[cfg(unix)]
        {
            let alias = root.join("project-link");
            std::os::unix::fs::symlink(&project, &alias).unwrap();
            let alias = alias.to_str().unwrap();
            let linked = Selection::check(alias, &selected, false).await.unwrap();
            linked.confirm(alias, target, "feat/test").await.unwrap();
            std::fs::remove_file(alias).unwrap();
            std::os::unix::fs::symlink(&root, alias).unwrap();
            assert!(linked.confirm(alias, target, "feat/test").await.is_err());
        }
        run(&["worktree", "add", "--force", "duplicate", "feat/test"]);
        assert!(selection.confirm(cwd, target, "feat/test").await.is_err());
        run(&["worktree", "remove", "duplicate"]);
        let plain = root.join(".weft/worktrees/plain");
        std::fs::create_dir(&plain).unwrap();
        let plain = plain.to_str().unwrap();
        assert!(restored_folder(&root, plain).await);
        assert!(!historical_group(&root, Path::new(plain)).await.unwrap());
        let child = ".weft/worktrees/plain/child";
        run(&["worktree", "add", "-b", "child", child]);
        assert!(!restored_folder(&root, plain).await);
        assert!(historical_group(&root, Path::new(plain)).await.unwrap());
        run(&["-C", child, "checkout", "--detach"]);
        let (visible, raw) = scan(root.to_str().unwrap(), Some("child")).await.unwrap();
        assert!(visible.is_empty());
        let occupied = registered_roots(&root, Some(&raw)).await.unwrap();
        assert!(occupied.iter().any(|p| p.starts_with(plain)));
        assert!(!restored_folder(&root, plain).await);
        let parked = root.join("parked");
        std::fs::rename(root.join(child), &parked).unwrap();
        assert!(!restored_folder(&root, plain).await);
        std::fs::rename(&parked, root.join(child)).unwrap();
        run(&["worktree", "remove", child]);
        assert!(restored_folder(&root, plain).await);
        let git_dir = project.join(".git");
        run(&["-C", cwd, "init", "--template="]);
        assert!(selection.confirm(cwd, target, "feat/test").await.is_err());
        std::fs::remove_dir_all(git_dir).unwrap();
        run(&["-C", target, "checkout", "-b", "different"]);
        assert!(selection.confirm(cwd, target, "feat/test").await.is_err());
        assert!(verify(cwd, target, Some("feat/test"), &original)
            .await
            .is_err());
        run(&["-C", target, "checkout", "feat/test"]);
        verify(cwd, target, Some("feat/test"), &original)
            .await
            .unwrap();
        assert!(prepare(cwd, "feat/test").await.is_err());
        remove(tree.clone(), "feat/test".into(), &Default::default()).await;
        assert!(tree.join("file").exists());
        std::fs::write(tree.join("file"), "dirty").unwrap();
        resolve(cwd, "feat/test").await.unwrap();
        assert_eq!(std::fs::read_to_string(tree.join("file")).unwrap(), "dirty");
        std::fs::rename(&tree, tree.with_file_name("old")).unwrap();
        #[cfg(unix)]
        std::os::unix::fs::symlink(&project, &tree).unwrap();
        assert!(list(cwd).await.unwrap().is_empty());
        assert!(resolve(cwd, "feat/test").await.is_err());
    }
}

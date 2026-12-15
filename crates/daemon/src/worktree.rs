//! Git worktrees for sessions. A session that asks for one gets its own
//! checkout of the repository, on its own branch, so several sessions can
//! change the same repository at once. The checkouts live inside the
//! repository, under `.weft/worktrees`, hidden from `git status` by the
//! repository's own exclude file.

use std::path::{Path, PathBuf};
use std::time::Duration;

use crate::workspace::git;

/// Where the worktrees of a repository go, from its top directory.
const HOME: [&str; 2] = [".weft", "worktrees"];
/// The exclude pattern that hides them.
const EXCLUDE: &str = ".weft/";
const QUICK: Duration = Duration::from_secs(15);
/// Checking out a large repository takes a while.
const CHECKOUT: Duration = Duration::from_secs(180);

pub async fn prepare(directory: &str, branch: &str, automatic: bool) -> Result<String, String> {
    let cwd = crate::workspace::expand_home(directory);
    if automatic
        && cwd.is_dir()
        && line(&cwd, &["rev-parse", "--verify", "HEAD"])
            .await
            .is_err()
        && (!cwd.ancestors().any(|dir| dir.join(".git").exists())
            || line(&cwd, &["rev-parse", "--is-inside-work-tree"])
                .await
                .as_deref()
                == Ok("true"))
    {
        return Ok(directory.to_string());
    }
    make(&cwd, branch, automatic).await
}

/// Checks out `branch` in a new worktree of the repository `cwd` is in,
/// creating the branch from the commit `cwd` is on when it does not exist.
/// Returns the directory in the worktree that corresponds to `cwd`.
async fn make(cwd: &Path, branch: &str, automatic: bool) -> Result<String, String> {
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
    let root = top
        .join(HOME[0])
        .join(HOME[1])
        .join(branch.replace('/', "-"));
    if root.exists() {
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
    let inside = root.join(prefix.trim_end_matches('/'));
    if !inside.is_dir() {
        let _ = git(cwd, &["worktree", "remove", &at], QUICK).await;
        if !exists {
            let _ = git(cwd, &["branch", "-d", branch], QUICK).await;
        }
        return Err("the selected directory is not in this commit".to_string());
    }
    if automatic && !exists {
        if let Ok(marker) = owner_file(&root).await {
            if let Err(error) = tokio::fs::write(marker, format!("{branch}\n{at}")).await {
                tracing::warn!(%error, "cannot record automatic branch ownership");
            }
        }
    }
    Ok(inside.to_string_lossy().into_owned())
}

async fn owner_file(top: &Path) -> Result<PathBuf, String> {
    let gitdir = line(top, &["rev-parse", "--absolute-git-dir"]).await?;
    Ok(PathBuf::from(gitdir).join("weft-owner"))
}

/// Removes the worktree a deleted session worked in, and its branch when
/// that holds nothing unmerged. A worktree with uncommitted changes stays,
/// and so does one that a session in `others` still works in.
pub async fn remove(cwd: PathBuf, branch: String, others: Vec<PathBuf>) {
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
    for other in others.into_iter().collect::<std::collections::HashSet<_>>() {
        let Ok(path) = tokio::fs::canonicalize(other).await else {
            return;
        };
        if path.starts_with(&root) {
            return;
        }
    }
    let shown = top.display();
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
        _ => return tracing::info!("kept worktree {shown}: it has uncommitted changes"),
    }
    let Ok(common) = line(&top, &["rev-parse", "--git-common-dir"]).await else {
        return;
    };
    let at = top.to_string_lossy();
    let owned = match owner_file(&top).await {
        Ok(marker) => tokio::fs::read_to_string(marker)
            .await
            .is_ok_and(|owner| owner == format!("{branch}\n{at}")),
        Err(_) => false,
    };
    let current = line(&top, &["symbolic-ref", "--quiet", "HEAD"]).await;
    if current != Ok(format!("refs/heads/{branch}")) {
        return tracing::info!("kept worktree {shown}: no longer on branch {branch}");
    }
    if let Err(problem) = git(&top, &["worktree", "remove", &at], CHECKOUT).await {
        return tracing::warn!("kept worktree {shown}: {problem}");
    }
    tracing::info!("removed worktree {shown}");
    if !owned || !branch.starts_with("weft/") {
        return;
    }
    // `-d` refuses a branch with commits that are not merged anywhere.
    if let Err(problem) = git(Path::new(&common), &["branch", "-d", &branch], QUICK).await {
        tracing::info!("kept branch {branch}: {problem}");
    }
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
    Ok(git(cwd, args, QUICK).await?.trim_end().to_string())
}

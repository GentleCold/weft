//! A review follows one checkout and branch, shared by the threads using it.
//! Lists, patches and line links use immutable commit ids throughout.
use std::path::Path;

use weft_proto::{Reply, ReviewPoint, ReviewRange};

use super::{check_revision, git, GIT_LIMIT};
use crate::store::Store;

async fn directory(cwd: &Path) -> Result<String, String> {
    tokio::fs::canonicalize(cwd)
        .await
        .map(|p| p.to_string_lossy().into_owned())
        .map_err(|e| e.to_string())
}

pub(super) async fn last(
    cwd: &Path,
    db: &Store,
    branch: &str,
) -> Result<Option<ReviewPoint>, String> {
    if branch.is_empty() {
        return Ok(None);
    }
    db.review(directory(cwd).await?, branch.to_owned()).await
}

pub async fn range(
    cwd: &Path,
    db: &Store,
    target: String,
    incremental: bool,
) -> Result<ReviewRange, String> {
    if !target.starts_with("refs/heads/") && !target.starts_with("refs/remotes/")
        || target.len() > 1024
    {
        return Err("review_target".into());
    }
    let revision = ["show-ref", "--verify", "--hash", &target];
    let (branch, head, tip) = tokio::try_join!(
        git(cwd, &["branch", "--show-current"], GIT_LIMIT),
        git(cwd, &["rev-parse", "--verify", "HEAD^{commit}"], GIT_LIMIT),
        git(cwd, &revision, GIT_LIMIT),
    )
    .map_err(|_| "review_target")?;
    let branch = branch.trim_end();
    let head = head.trim_end();
    if branch.is_empty() || target.strip_prefix("refs/heads/") == Some(branch) {
        return Err("review_target".into());
    }
    check_revision(head)?;
    check_revision(tip.trim_end())?;
    let directory = directory(cwd).await?;
    let previous = db.review(directory.clone(), branch.to_owned()).await?;
    let base = if incremental {
        previous
            .as_ref()
            .filter(|p| p.target == target)
            .ok_or("review_changed")?
            .head
            .clone()
    } else {
        git(cwd, &["merge-base", tip.trim_end(), head], GIT_LIMIT)
            .await
            .map_err(|_| "review_unrelated")?
            .trim_end()
            .to_owned()
    };
    check_revision(&base)?;
    let commits = git(
        cwd,
        &["rev-list", "--count", &format!("{base}..{head}"), "--"],
        GIT_LIMIT,
    )
    .await
    .map_err(|_| "review_missing")?
    .trim()
    .parse()
    .map_err(|_| "review_missing")?;
    Ok(ReviewRange {
        directory,
        branch: branch.to_owned(),
        target,
        head: head.to_owned(),
        base,
        previous,
        incremental,
        commits,
    })
}

pub async fn complete(cwd: &Path, db: &Store, expected: ReviewRange) -> Result<Reply, String> {
    let live = range(cwd, db, expected.target.clone(), expected.incremental).await?;
    if live != expected {
        // Retrying after a lost confirmation must never advance a different
        // checkout, even if both happen to have identical branch heads.
        if live.directory == expected.directory
            && live.branch == expected.branch
            && live.head == expected.head
            && live
                .previous
                .as_ref()
                .is_some_and(|point| point.target == live.target && point.head == live.head)
        {
            return Ok(Reply::ReviewSaved);
        }
        return Err("review_changed".into());
    }
    db.complete_review(live).await?;
    Ok(Reply::ReviewSaved)
}

pub(super) async fn diff(
    cwd: &Path,
    base: &str,
    head: &str,
    file: Option<&str>,
) -> Result<String, String> {
    check_revision(base)?;
    check_revision(head)?;
    let mut args = vec![
        "--literal-pathspecs",
        "diff",
        "--no-ext-diff",
        "--no-textconv",
        "--no-renames",
        "--no-relative",
        "--no-color",
    ];
    if file.is_none() {
        args.extend(["--numstat", "-z"]);
    }
    args.extend([base, head, "--"]);
    args.extend(file);
    git(cwd, &args, GIT_LIMIT).await
}

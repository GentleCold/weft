//! Only fill gaps in the checked-out branch. The inventory lives beside
//! this worktree's index, never in the project or its shared excludes.
use std::path::{Path, PathBuf};

use tokio::fs;

use super::{line, plain_directory};

const ROOTS: [&str; 3] = [".agents", ".agent", ".claude"];
const INVENTORY: &str = "weft-skill-links";

#[derive(Default, serde::Serialize, serde::Deserialize)]
struct Inventory {
    links: Vec<PathBuf>,
    folders: Vec<PathBuf>,
}

async fn inventory(top: &Path) -> Result<PathBuf, String> {
    let git = line(top, &["rev-parse", "--absolute-git-dir"]).await?;
    Ok(PathBuf::from(git).join(INVENTORY))
}

// Never create children through a symlink, including a Windows junction.
async fn directory(root: &Path, relative: &Path, mut created: Option<&mut Vec<PathBuf>>) -> bool {
    let mut dir = root.to_path_buf();
    for part in relative.components() {
        if !matches!(part, std::path::Component::Normal(_)) {
            return false;
        }
        dir.push(part);
        if let Some(folders) = created.as_deref_mut() {
            match fs::create_dir(&dir).await {
                Ok(()) => folders.push(dir.strip_prefix(root).unwrap().to_owned()),
                Err(e) if e.kind() != std::io::ErrorKind::AlreadyExists => return false,
                _ => {}
            }
        }
        if !plain_directory(&dir).await {
            return false;
        }
    }
    true
}

// Use relative links so moving the repository preserves them and staging
// a link by accident cannot publish a home directory.
fn target(path: &Path) -> PathBuf {
    let mut source = PathBuf::from("../../.."); // .weft/worktrees/<branch>
    for _ in path.parent().unwrap().components() {
        source.push("..");
    }
    source.join(path)
}

pub(super) async fn install(project: &Path, top: &Path, prefix: &Path) -> anyhow::Result<()> {
    let mut added = Inventory::default();
    for base in prefix.ancestors() {
        for kind in ROOTS {
            let folder = base.join(kind).join("skills");
            if !directory(project, &folder, None).await {
                continue;
            }
            let mut entries = fs::read_dir(project.join(&folder)).await?;
            while let Some(entry) = entries.next_entry().await? {
                let name = entry.file_name();
                if name.to_str().is_none_or(|s| s.starts_with('.'))
                    || !fs::metadata(entry.path().join("SKILL.md"))
                        .await
                        .is_ok_and(|m| m.is_file())
                {
                    continue;
                }
                if !directory(top, &folder, Some(&mut added.folders)).await {
                    break;
                }
                let relative = folder.join(name);
                match crate::agent::skills::link(&target(&relative), &top.join(&relative)) {
                    Ok(true) => added.links.push(relative),
                    Ok(false) => {}
                    Err(error) => tracing::warn!(%error, "cannot link a project skill"),
                }
            }
        }
    }
    // Even an empty inventory distinguishes a checkout created here from
    // one made by hand and later discovered through Git.
    use tokio::io::AsyncWriteExt;
    let path = inventory(top).await.map_err(anyhow::Error::msg)?;
    let mut file = fs::File::create_new(path).await?;
    file.write_all(&serde_json::to_vec(&added)?).await?;
    Ok(())
}

// Only detach our own untracked, unchanged symlinks. If any user work
// remains, restore them after the normal Git safety checks.
pub(super) async fn detach(top: &Path, tracked: &str) -> anyhow::Result<Vec<PathBuf>> {
    let path = inventory(top).await.map_err(anyhow::Error::msg)?;
    match fs::symlink_metadata(&path).await {
        Ok(meta) if meta.is_file() && !crate::workspace::linked(&meta) => {}
        _ => anyhow::bail!("invalid skill inventory"),
    }
    let entries: Inventory = serde_json::from_slice(&fs::read(path).await?)?;
    let mut detached = Vec::new();
    for relative in entries.links {
        let Some(folder) = relative.parent() else {
            continue;
        };
        if !ROOTS
            .iter()
            .any(|kind| folder.ends_with(Path::new(kind).join("skills")))
            || relative
                .components()
                .any(|p| !matches!(p, std::path::Component::Normal(_)))
            || tracked
                .split_terminator('\0')
                .any(|p| Path::new(&p[2..]) == relative)
            || !directory(top, folder, None).await
        {
            continue;
        }
        let link = top.join(&relative);
        if fs::read_link(&link)
            .await
            .is_ok_and(|p| p == target(&relative))
            && crate::agent::skills::unlink(&link).is_ok()
        {
            detached.push(relative);
        }
    }
    // Git reports even empty ignored directories under --ignored=matching.
    // Never recurse or remove a folder that predates these links.
    for folder in entries.folders.into_iter().rev() {
        if ROOTS
            .iter()
            .any(|kind| folder.ends_with(kind) || folder.ends_with(Path::new(kind).join("skills")))
            && directory(top, &folder, None).await
        {
            let _ = fs::remove_dir(top.join(folder)).await;
        }
    }
    Ok(detached)
}

pub(super) async fn restore(top: &Path, links: Vec<PathBuf>) {
    if !plain_directory(top).await {
        return;
    }
    for path in links {
        if directory(top, path.parent().unwrap(), Some(&mut Vec::new())).await {
            if let Err(error) = crate::agent::skills::link(&target(&path), &top.join(path)) {
                tracing::warn!(%error, "could not restore a worktree skill link");
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::worktree::{prepare, remove};

    #[tokio::test]
    async fn fills_only_missing_skills_and_keeps_dirty_checkouts() {
        let temp = tempfile::tempdir().unwrap();
        let root = fs::canonicalize(temp.path()).await.unwrap();
        let git = |args: &[&str]| {
            let result = std::process::Command::new("git")
                .current_dir(&root)
                .args([
                    "-c",
                    "user.name=Test",
                    "-c",
                    "user.email=test@example.invalid",
                    "-c",
                    "commit.gpgsign=false",
                ])
                .args(args)
                .output()
                .unwrap();
            assert!(result.status.success(), "git {args:?}");
        };
        git(&["init", "--template="]);
        let local = "sub/.agents/skills/local";
        let extra = "sub/.agents/skills/extra";
        let shared = ".claude/skills/shared";
        let legacy = ".agent/skills/legacy";
        let skill = |name: &str, text: &str| {
            std::fs::create_dir_all(root.join(name)).unwrap();
            std::fs::write(root.join(name).join("SKILL.md"), text).unwrap();
        };
        skill(local, "tracked");
        std::fs::write(root.join(".gitignore"), "/.claude/\n").unwrap();
        git(&["add", "."]);
        git(&["commit", "-m", "base"]);
        skill(local, "changed");
        skill(extra, "untracked");
        skill(shared, "root");
        skill(legacy, "legacy");
        let project = root.join("sub");
        let path = prepare(project.to_str().unwrap(), "topic/test")
            .await
            .unwrap();
        let dir = PathBuf::from(path);
        let top = dir.parent().unwrap();
        assert_eq!(
            fs::read_to_string(top.join(local).join("SKILL.md"))
                .await
                .unwrap(),
            "tracked"
        );
        #[cfg(windows)]
        if !top.join(extra).exists() {
            return;
        }
        for name in [shared, extra, legacy] {
            assert!(top.join(name).is_symlink());
            assert_eq!(
                fs::canonicalize(top.join(name)).await.unwrap(),
                root.join(name)
            );
        }
        skill(extra, "updated");
        assert_eq!(
            fs::read_to_string(top.join(extra).join("SKILL.md"))
                .await
                .unwrap(),
            "updated"
        );
        fs::write(dir.join("keep"), "dirty").await.unwrap();
        remove(dir.clone(), "topic/test".into(), &Default::default()).await;
        assert!(top.join(extra).is_symlink() && dir.join("keep").exists());
        assert!(top.join(shared).is_symlink());
        fs::remove_file(dir.join("keep")).await.unwrap();
        let replacement = top.join(shared);
        crate::agent::skills::unlink(&replacement).unwrap();
        fs::write(&replacement, "local changes").await.unwrap();
        remove(dir.clone(), "topic/test".into(), &Default::default()).await;
        assert_eq!(
            fs::read_to_string(&replacement).await.unwrap(),
            "local changes"
        );
        fs::remove_file(replacement).await.unwrap();
        remove(dir.clone(), "topic/test".into(), &Default::default()).await;
        assert!(!top.exists());
        assert!(root.join(extra).exists());
    }
}

//! CLI homes and login files are machine-local. A checkout may still
//! contain them after the preset, setting or worktree that used them is gone.
use std::collections::HashSet;
use std::io;
use std::path::{Path, PathBuf};

use anyhow::{ensure, Result};

use crate::{profiles::LOGIN_FILES, session::Config, workspace::expand_home};

const FILE: &str = "private-paths.enc";

// Older installations only have FILE. Keep their conservative flat
// checkout fallback until we know the actual checkout boundary.
const GROUPED: &str = "private-grouped-paths.enc";

pub(crate) struct Paths {
    saved: HashSet<PathBuf>,
    grouped: HashSet<PathBuf>,
}

pub(crate) fn remember(data: &Path, paths: impl IntoIterator<Item = PathBuf>) -> Result<Paths> {
    static LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());
    let _guard = LOCK
        .lock()
        .map_err(|_| anyhow::anyhow!("private paths unavailable"))?;
    let mut saved: HashSet<PathBuf> = crate::sealed::read(data, FILE)?.unwrap_or_default();
    let mut grouped: HashSet<PathBuf> = crate::sealed::read(data, GROUPED)?.unwrap_or_default();
    // Once a path has been treated as flat, Git history can contain
    // its old relative name even if a deeper checkout now occupies it.
    let flat: HashSet<_> = saved
        .iter()
        .map(|p| folded(p))
        .filter(|p| !grouped.contains(p))
        .collect();
    let before = saved.len();
    let classified = grouped.len();
    for path in paths {
        let path = std::path::absolute(path)?;
        let resolved = resolve_home(&path)?;
        // A later export may see neither the checkout nor its Git marker.
        // Retain the repository-relative path for both sides of a link.
        for home in [&path, &resolved] {
            if let Some((repo, relative)) = crate::worktree::checkout_location(home) {
                saved.insert(resolve_home(repo)?.join(relative));
                let rest = home.strip_prefix(repo.join(".weft/worktrees"))?;
                if rest.components().count() > relative.components().count() + 1 {
                    let key = folded(home);
                    if !flat.contains(&key) {
                        grouped.insert(key);
                    }
                }
            }
        }
        saved.insert(resolved);
        saved.insert(path);
    }
    if saved.len() != before {
        crate::sealed::write(data, FILE, &saved)?;
    }
    // Persist the actual exclusion before suppressing the fallback.
    if grouped.len() != classified {
        crate::sealed::write(data, GROUPED, &grouped)?;
    }
    Ok(Paths {
        saved: saved.iter().map(|p| folded(p)).collect(),
        grouped,
    })
}

#[test]
fn regrouping_keeps_the_original_flat_exclusion() -> Result<()> {
    let tmp = tempfile::tempdir()?;
    let root = tmp.path().canonicalize()?;
    let checkout = root.join(".weft/worktrees/topic/private");
    let home = checkout.join("home");
    std::fs::create_dir_all(&home)?;
    crate::sealed::write(&root, FILE, &HashSet::from([home.clone()]))?;
    std::fs::write(checkout.join(".git"), "gitdir: example")?;
    remember(&root, [home])?;
    let paths = remember(&root, [])?.project(&root)?;
    assert!(paths.contains(Path::new("private/home")));
    assert!(paths.contains(Path::new("home")));
    Ok(())
}

fn overrides() -> impl Iterator<Item = &'static str> {
    ["CODEX_HOME", "CLAUDE_CONFIG_DIR"]
        .into_iter()
        .chain(LOGIN_FILES)
}

// Presets are not tied to directories. Even a project without a Weft session
// may already contain independent CLI conversations under a relative home.
pub(crate) fn configured(config: &Config, roots: &[String]) -> Result<Paths> {
    let profiles = config.profiles.snapshot();
    let active: HashSet<_> = config
        .presets
        .values()
        .filter_map(|preset| preset.env_id.as_ref())
        .collect();
    let mut values: HashSet<PathBuf> = overrides()
        .filter_map(std::env::var_os)
        .filter(|v| !v.is_empty())
        .map(PathBuf::from)
        .collect();
    for (id, env) in &profiles.environments {
        for (key, value) in env {
            if value.is_empty() || !overrides().any(|k| k.eq_ignore_ascii_case(key)) {
                continue;
            }
            if value.starts_with("~/") {
                values.insert(expand_home(value));
            }
            if Path::new(value).is_absolute()
                || active.contains(id)
                || LOGIN_FILES.iter().any(|k| k.eq_ignore_ascii_case(key))
            {
                values.insert(PathBuf::from(value));
            }
        }
    }
    for env in profiles.relocated.values().flat_map(|dirs| dirs.values()) {
        values.extend(env.values().map(PathBuf::from));
    }
    let (mut paths, relative): (HashSet<_>, HashSet<_>) =
        values.into_iter().partition(|p| p.is_absolute());
    if !relative.is_empty() {
        let places: HashSet<_> = config
            .projects
            .iter()
            .map(|p| &p.cwd)
            .chain(roots)
            .chain(config.sessions.values().map(|s| &s.cwd))
            .collect();
        for cwd in places {
            let base = expand_home(cwd);
            paths.extend(relative.iter().map(|path| base.join(path)));
        }
    }
    if let Some(home) = dirs::home_dir() {
        paths.extend([".codex", ".claude", ".gemini", ".antigravity"].map(|name| home.join(name)));
    }
    remember(&config.data_dir, paths)
}

impl Paths {
    pub(crate) fn project(&self, root: &Path) -> Result<HashSet<PathBuf>> {
        let base = folded(&resolve_home(root)?);
        let mut paths = HashSet::new();
        for path in &self.saved {
            ensure!(
                !base.starts_with(path),
                "choose a project outside the CLI home"
            );
            if let Ok(relative) = path.strip_prefix(&base) {
                paths.insert(relative.to_owned());
                if self.grouped.contains(path) {
                    continue;
                }
                // Managed worktrees can already be gone from Git's list.
                if let Ok(rest) = relative.strip_prefix(".weft/worktrees") {
                    let inside = rest.components().skip(1).collect::<PathBuf>();
                    if !inside.as_os_str().is_empty() {
                        paths.insert(inside);
                    }
                }
            }
        }
        Ok(paths)
    }
}

// A home can have disappeared from disk but still exist in Git. Resolve
// symlinks in the existing prefix and retain the missing suffix.
pub(crate) fn resolve_home(path: &Path) -> Result<PathBuf> {
    for prefix in path.ancestors() {
        match prefix.canonicalize() {
            Ok(mut resolved) => {
                for part in path.strip_prefix(prefix)?.components() {
                    if part == std::path::Component::ParentDir {
                        resolved.pop();
                    } else {
                        resolved.push(part);
                    }
                }
                return Ok(resolved);
            }
            Err(e)
                if matches!(
                    e.kind(),
                    io::ErrorKind::NotFound | io::ErrorKind::NotADirectory
                ) => {}
            Err(e) => return Err(e.into()),
        }
    }
    Ok(path.to_owned())
}

fn folded(path: &Path) -> PathBuf {
    PathBuf::from(path.to_string_lossy().to_lowercase())
}

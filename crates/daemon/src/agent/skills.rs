use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};

use anyhow::{ensure, Context};
use weft_proto::{Cli, Extension, ExtensionKind};

static CHANGING: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

fn roots(home: &Path) -> [PathBuf; 3] {
    let config = |key: &str, fallback: &str| {
        std::env::var_os(key)
            .map(PathBuf::from)
            .unwrap_or_else(|| home.join(fallback))
            .join("skills")
    };
    [
        config("CLAUDE_CONFIG_DIR", ".claude"),
        config("CODEX_HOME", ".codex"),
        home.join(".gemini/config/skills"),
    ]
}

/// Claude discovers user skills only under its own configuration directory.
/// A symlink follows the shared switch even when another preset toggles it.
pub async fn prepare_claude(launch: &super::Launch) {
    let dir = super::claude::config_dir(launch).join("skills");
    let _guard = CHANGING.lock().await;
    let result = tokio::task::spawn_blocking(move || reconcile(&dir)).await;
    match result {
        Ok(Ok(())) => {}
        Ok(Err(error)) => tracing::warn!(%error, "could not link shared Claude skills"),
        Err(error) => tracing::warn!(%error, "skill discovery failed"),
    }
}

fn reconcile(dir: &Path) -> anyhow::Result<()> {
    let home = dirs::home_dir().context("no home directory")?;
    let shared = home.join(".agents/skills");
    let entries = match fs::read_dir(&shared) {
        Ok(entries) => entries,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(error) => return Err(error.into()),
    };
    for entry in entries {
        let entry = entry?;
        let name = entry.file_name();
        if !name.to_string_lossy().starts_with('.') && entry.path().join("SKILL.md").is_file() {
            // One unusable alias must not prevent discovery of later skills.
            if let Err(error) = link(&entry.path(), &dir.join(name)) {
                tracing::warn!(%error, "could not link a shared Claude skill");
            }
        }
    }
    // Remove only our own direct links after a switch from another profile.
    if let Ok(entries) = fs::read_dir(dir) {
        for entry in entries.flatten() {
            let alias = entry.path();
            let source = shared.join(entry.file_name());
            if fs::read_link(&alias).is_ok_and(|p| p == source)
                && matches!(source.try_exists(), Ok(false))
            {
                unlink(&alias)?;
            }
        }
    }
    Ok(())
}

pub(crate) fn link(source: &Path, alias: &Path) -> anyhow::Result<bool> {
    if fs::symlink_metadata(alias).is_ok() {
        return Ok(false);
    }
    fs::create_dir_all(alias.parent().context("missing skill directory")?)?;
    #[cfg(unix)]
    std::os::unix::fs::symlink(source, alias)?;
    #[cfg(windows)]
    std::os::windows::fs::symlink_dir(source, alias)
        .context("enable Developer Mode to link skills")?;
    Ok(true)
}

/// Merge shared switches, reporting an incomplete Antigravity inventory
/// when a discovered file disappears before its target can be resolved.
pub(super) async fn include(
    cli: Cli,
    extensions: &mut Vec<Extension>,
    mut shared: Vec<Extension>,
) -> bool {
    let mut incomplete = false;
    let mut paths = HashMap::new();
    for (index, skill) in shared.iter_mut().enumerate() {
        let file = Path::new(&skill.path);
        let Some(folder) = file
            .parent()
            .and_then(Path::file_name)
            .and_then(|value| value.to_str())
        else {
            continue;
        };
        if folder.starts_with('.') {
            continue;
        }
        // Disabling a shared symlink moves only that link. A definition
        // Antigravity still discovers independently must remain active.
        if cli != Cli::Agy || skill.enabled {
            paths.insert(file.to_owned(), index);
            match tokio::fs::canonicalize(file).await {
                Ok(real) => {
                    paths.entry(real).or_insert(index);
                }
                Err(_) => incomplete |= cli == Cli::Agy,
            }
        }
        skill.id = format!("shared:{folder}");
        skill.switchable = true;
    }
    let mut distinct = Vec::with_capacity(extensions.len() + shared.len());
    let mut resolved = HashMap::<PathBuf, usize>::new();
    let mut linked = vec![false; shared.len()];
    let mut shared: Vec<_> = shared.into_iter().map(Some).collect();
    for skill in extensions.drain(..) {
        if skill.kind == ExtensionKind::Skill
            && (matches!(skill.source.as_str(), "user" | "admin" | "shared")
                || cli == Cli::Agy && skill.source == "project")
        {
            let file = Path::new(&skill.path);
            let index = if cli == Cli::Agy {
                // Resolve each discovered skill once for both alias detection
                // and shared switch lookup, in the CLI's precedence order.
                let Ok(real) = tokio::fs::canonicalize(file).await else {
                    incomplete = true;
                    continue;
                };
                if let Some(&prior) = resolved.get(&real) {
                    super::extensions::merge_spellings(&mut distinct[prior], skill);
                    continue;
                }
                let index = paths.get(&real).copied();
                resolved.insert(real, distinct.len());
                index
            } else if paths.is_empty() {
                None
            } else {
                match paths.get(file) {
                    Some(index) => Some(*index),
                    None => tokio::fs::canonicalize(file)
                        .await
                        .ok()
                        .and_then(|path| paths.get(&path).copied()),
                }
            };
            if let Some(index) = index {
                let Some(mut target) = shared[index].take() else {
                    continue;
                };
                if !skill.enabled && target.enabled {
                    target.disabled_by_cli = Some(skill.id.clone());
                }
                linked[index] = true;
                super::extensions::merge_spellings(&mut target, skill);
                // A checkout link outranks a same-named personal definition.
                if cli == Cli::Agy {
                    distinct.push(target);
                } else {
                    shared[index] = Some(target);
                }
                continue;
            }
        }
        distinct.push(skill);
    }
    *extensions = distinct;
    // A shared switch is still useful when the link was blocked or its
    // name is occupied. Only advertise files Claude can actually discover.
    if cli == Cli::Claude {
        for (item, linked) in shared.iter_mut().zip(linked) {
            if let Some(item) = item.as_mut().filter(|_| !linked) {
                item.user_invocable = Some(false);
            }
        }
    }
    extensions.extend(shared.into_iter().flatten());
    incomplete
}

pub async fn change(name: String, enabled: bool) -> Result<(), String> {
    let _guard = CHANGING.lock().await;
    tokio::task::spawn_blocking(move || switch(&name, enabled))
        .await
        .map_err(|error| error.to_string())?
        .map_err(|error| format!("{error:#}"))
}

fn switch(name: &str, enabled: bool) -> anyhow::Result<()> {
    ensure!(
        !name.is_empty() && !name.starts_with('.') && !name.contains(['/', '\\', ':']),
        "invalid skill name"
    );
    let home = dirs::home_dir().context("no home directory")?;
    let on = home.join(".agents/skills").join(name);
    let off = home.join(".agents/skills-disabled").join(name);
    let (source, destination) = if enabled { (&off, &on) } else { (&on, &off) };
    ensure!(
        source.join("SKILL.md").is_file(),
        "skill changed; refresh Extensions"
    );
    ensure!(
        fs::symlink_metadata(destination).is_err(),
        "another skill already occupies the destination"
    );
    let aliases = roots(&home).map(|root| root.join(name));
    let mut linked = Vec::new();
    // Relative overrides belong to individual CLI sessions. Only manage
    // absolute, machine-wide aliases here. prepare_claude handles the rest.
    for alias in aliases.iter().filter(|path| path.is_absolute()) {
        if fs::read_link(alias).is_ok_and(|path| path == on) {
            linked.push(alias);
        }
    }
    fs::create_dir_all(destination.parent().unwrap())?;
    if enabled {
        let claude = &aliases[0];
        let create = claude.is_absolute() && link(&on, claude)?;
        if let Err(error) = fs::rename(source, destination) {
            if create {
                let _ = unlink(claude);
            }
            return Err(error.into());
        }
    } else {
        fs::rename(source, destination)?;
        for alias in linked {
            unlink(alias)?;
        }
    }
    Ok(())
}

pub(crate) fn unlink(path: &Path) -> std::io::Result<()> {
    #[cfg(windows)]
    return fs::remove_dir(path);
    #[cfg(unix)]
    fs::remove_file(path)
}

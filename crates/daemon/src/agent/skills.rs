use std::collections::HashSet;
use std::fs;
use std::path::{Path, PathBuf};

use anyhow::{ensure, Context};
use weft_proto::{Extension, ExtensionKind};

use super::extensions::skills_in;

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

pub async fn include(extensions: &mut Vec<Extension>) {
    let Some(home) = dirs::home_dir() else { return };
    let mut shared = skills_in(&home.join(".agents/skills"), "shared", true).await;
    shared.extend(skills_in(&home.join(".agents/skills-disabled"), "shared", false).await);
    let mut paths = HashSet::new();
    for skill in &mut shared {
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
        paths.insert(file.to_owned());
        if let Ok(real) = tokio::fs::canonicalize(file).await {
            paths.insert(real);
        }
        skill.id = format!("shared:{folder}");
        skill.switchable = true;
    }
    let mut index = 0;
    while index < extensions.len() {
        let skill = &extensions[index];
        let file = Path::new(&skill.path);
        if skill.kind == ExtensionKind::Skill
            && matches!(skill.source.as_str(), "user" | "admin" | "shared")
            && (paths.contains(file)
                || tokio::fs::canonicalize(file)
                    .await
                    .is_ok_and(|real| paths.contains(&real)))
        {
            extensions.remove(index);
        } else {
            index += 1;
        }
    }
    extensions.extend(shared);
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
    for alias in &aliases {
        if fs::symlink_metadata(alias).is_ok() {
            ensure!(
                fs::read_link(alias).is_ok_and(|path| path == on),
                "conflicting local skill at {}; resolve it first",
                alias.display()
            );
            linked.push(alias);
        }
    }
    fs::create_dir_all(destination.parent().unwrap())?;
    if enabled {
        let claude = &aliases[0];
        let create = !linked.contains(&claude);
        if create {
            fs::create_dir_all(claude.parent().unwrap())?;
            #[cfg(unix)]
            std::os::unix::fs::symlink(&on, claude)?;
            #[cfg(windows)]
            std::os::windows::fs::symlink_dir(&on, claude)
                .context("enable Developer Mode to link skills")?;
        }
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

fn unlink(path: &Path) -> std::io::Result<()> {
    #[cfg(windows)]
    return fs::remove_dir(path);
    #[cfg(unix)]
    fs::remove_file(path)
}

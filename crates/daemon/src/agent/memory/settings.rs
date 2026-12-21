//! Resolve the harness setting on the machine. Only the mode leaves it.
use std::path::Path;
use std::time::Duration;

use serde_json::{json, Value};
use weft_proto::{Cli, MemoryMode};

use super::super::{claude, codex, Launch};
use crate::harness_config::read_settings;

pub(super) async fn mode(launch: &Launch) -> Option<MemoryMode> {
    let owned = launch.clone();
    let (configured, probe) = tokio::task::spawn_blocking(move || match owned.cli {
        Cli::Claude => (claude_mode(&owned), false),
        Cli::Agy => (dirs::home_dir().as_deref().and_then(agy_mode), false),
        Cli::Codex => codex_mode(&owned),
    })
    .await
    .ok()?;
    if !probe {
        return configured;
    }
    // Let Codex apply project trust and its own version's defaults. Never
    // return the config or an error containing part of it to the client.
    let resolve = async {
        let mut rpc = codex::connect(launch, &[], &[]).await.ok()?;
        let reply = rpc
            .call("config/read", json!({"cwd": launch.cwd}))
            .await
            .ok()?;
        codex_switches(&reply["config"])
    };
    tokio::time::timeout(Duration::from_secs(3), resolve)
        .await
        .ok()
        .flatten()
        // A failed probe must not expose notes the user disabled.
        .or(configured.filter(super::hides_notes))
}

fn codex_mode(launch: &Launch) -> (Option<MemoryMode>, bool) {
    let home = codex::config_dir(launch);
    let checkout = launch.cwd.ancestors().find(|dir| dir.join(".git").exists());
    let overrides = super::within(&launch.cwd, checkout).any(|dir| {
        let project = dir.join(".codex");
        project != home && project.join("config.toml").exists()
    }) || Path::new("/etc/codex/config.toml").exists();
    let config = read_settings(&home.join("config.toml"))
        .ok()
        .flatten()
        .and_then(|text| toml::from_str::<Value>(&text).ok());
    let mode = config.as_ref().and_then(codex_switches);
    (
        mode,
        overrides || matches!(mode, None | Some(MemoryMode::ReadDisabled)),
    )
}

fn codex_switches(config: &Value) -> Option<MemoryMode> {
    let profile = config["profile"]
        .as_str()
        .map(|name| &config["profiles"][name]);
    let flag = |group: &str, key: &str| {
        profile
            .and_then(|p| p[group][key].as_bool())
            .or_else(|| config[group][key].as_bool())
    };
    let feature = flag("features", "memories");
    let read = flag("memories", "use_memories") != Some(false);
    let write = flag("memories", "generate_memories") != Some(false);
    match (feature, read, write) {
        (Some(false), _, _) | (_, false, false) => Some(MemoryMode::Disabled),
        (Some(true), false, true) => Some(MemoryMode::WriteOnly),
        (Some(true), true, false) => Some(MemoryMode::ReadOnly),
        (Some(true), true, true) => Some(MemoryMode::Enabled),
        (None, false, true) => Some(MemoryMode::ReadDisabled),
        (None, true, _) => None,
    }
}

// Missing layers inherit. An unreadable override can hide a disabling
// switch, so never infer permission to show notes from a lower layer.
fn json_settings(path: &Path) -> anyhow::Result<Option<Value>> {
    let Some(text) = read_settings(path)? else {
        return Ok(None);
    };
    let value: Value = serde_json::from_str(text.strip_prefix('\u{feff}').unwrap_or(&text))?;
    anyhow::ensure!(value.is_object(), "expected a JSON object");
    Ok(Some(value))
}

fn on_off(enabled: bool) -> MemoryMode {
    if enabled {
        MemoryMode::Enabled
    } else {
        MemoryMode::Disabled
    }
}

fn disable_flag(value: &str) -> Option<MemoryMode> {
    match value.trim().to_ascii_lowercase().as_str() {
        "true" | "1" | "yes" | "on" => Some(MemoryMode::Disabled),
        "false" | "0" | "no" | "off" => Some(MemoryMode::Enabled),
        _ => None,
    }
}

/// Only user settings may redirect the file listing. Never follow a
/// path supplied by a checked-out repository.
pub(super) fn claude_directory(
    config: &Path,
    home: &Path,
    workspace: &Path,
) -> Option<std::path::PathBuf> {
    // A preset can put CLAUDE_CONFIG_DIR inside the project, including
    // through a directory symlink. Such a file is not a trusted user override.
    let root = std::fs::canonicalize(workspace).ok()?;
    let real = std::fs::canonicalize(config).ok()?;
    // A session can start in the user's home. Trust only the actual
    // default settings there, never a checkout or a link into one.
    // Resolve .. before checking containment, but still reject any
    // directory link under the checkout that points out of it.
    let main = super::main_checkout(&root);
    let project_owns = |p: &Path| p.starts_with(&root) || p.starts_with(&main);
    let inside = project_owns(&real)
        || config.ancestors().any(|path| {
            path.is_symlink()
                && path
                    .parent()
                    .is_some_and(|dir| dir.canonicalize().is_ok_and(|parent| project_owns(&parent)))
        });
    if inside
        && !(config == home.join(".claude")
            && root == std::fs::canonicalize(home).ok()?
            && real == root.join(".claude")
            && !root.join(".git").try_exists().ok()?)
    {
        return None;
    }
    let settings = json_settings(&real.join("settings.json")).ok()??;
    let value = settings["autoMemoryDirectory"].as_str()?;
    let dir = value
        .strip_prefix("~/")
        .map_or_else(|| Path::new(value).to_owned(), |path| home.join(path));
    dir.is_absolute().then_some(dir)
}

const DISABLE: &str = "CLAUDE_CODE_DISABLE_AUTO_MEMORY";

fn claude_mode(launch: &Launch) -> Option<MemoryMode> {
    if let Some(value) = launch
        .env
        .get(DISABLE)
        .cloned()
        .or_else(|| std::env::var(DISABLE).ok())
    {
        if let Some(mode) = disable_flag(&value) {
            return Some(mode);
        }
    }
    claude_settings(&claude::config_dir(launch), &launch.cwd)
}

fn claude_settings(config: &Path, cwd: &Path) -> Option<MemoryMode> {
    // Local Claude Code sessions enable auto memory unless explicitly disabled.
    let mut enabled = true;
    let mut env = None;
    // Local settings can live at the checkout root, including for sessions
    // started in a subdirectory. Also honor an explicit checkout opt-out
    // before listing memory shared by the whole repository.
    let cwd = std::fs::canonicalize(cwd).ok()?;
    let checkout = cwd
        .ancestors()
        .find(|dir| dir.join(".git").exists())
        .filter(|dir| *dir != cwd);
    let layers = [
        Some(config.join("settings.json")),
        checkout.map(|dir| dir.join(".claude/settings.json")),
        Some(cwd.join(".claude/settings.json")),
        checkout.map(|dir| dir.join(".claude/settings.local.json")),
        Some(cwd.join(".claude/settings.local.json")),
    ];
    for path in layers.into_iter().flatten() {
        let Some(config) = json_settings(&path).ok()? else {
            continue;
        };
        if let Some(value) = config.get("autoMemoryEnabled") {
            enabled = value.as_bool()?;
        }
        if let Some(value) = config["env"].get(DISABLE) {
            env = Some(disable_flag(value.as_str()?)?);
        }
    }
    Some(env.unwrap_or_else(|| on_off(enabled)))
}

fn agy_mode(home: &Path) -> Option<MemoryMode> {
    let home = home.join(".gemini");
    for path in ["config/config.json", "antigravity-cli/config.json"] {
        let Some(config) = json_settings(&home.join(path)).ok()? else {
            continue;
        };
        if let Some(flag) = config["nativeMemoryEnabled"]
            .as_bool()
            .or_else(|| config["native_memory_enabled"].as_bool())
        {
            return Some(on_off(flag));
        }
    }
    None
}

#[test]
fn claude_defaults_are_overridden_by_settings_and_unreadable_layers_fail_closed() {
    let dir = tempfile::tempdir().unwrap();
    let home = dir.path();
    let cwd = home.join("work");
    let project = cwd.join(".claude");
    std::fs::create_dir_all(&project).unwrap();
    assert!(matches!(
        claude_settings(home, &cwd),
        Some(MemoryMode::Enabled)
    ));
    std::fs::write(home.join("settings.json"), r#"{"autoMemoryEnabled":false}"#).unwrap();
    assert!(matches!(
        claude_settings(home, &cwd),
        Some(MemoryMode::Disabled)
    ));
    std::fs::write(
        project.join("settings.json"),
        r#"{"autoMemoryEnabled":true}"#,
    )
    .unwrap();
    assert!(matches!(
        claude_settings(home, &cwd),
        Some(MemoryMode::Enabled)
    ));
    std::fs::write(
        home.join("settings.json"),
        r#"{"autoMemoryDirectory":"~/memory"}"#,
    )
    .unwrap();
    assert_eq!(
        claude_directory(home, home, &cwd),
        Some(home.join("memory"))
    );
    std::fs::write(
        project.join("settings.json"),
        r#"{"autoMemoryDirectory":"~/other"}"#,
    )
    .unwrap();
    assert!(claude_directory(&project, home, &cwd).is_none());
    #[cfg(unix)]
    {
        let alias = home.join("linked");
        std::os::unix::fs::symlink(&project, &alias).unwrap();
        assert!(claude_directory(&alias, home, &cwd).is_none());
    }
    let personal = home.join("personal");
    std::fs::create_dir(&personal).unwrap();
    std::fs::write(
        personal.join("settings.json"),
        r#"{"autoMemoryDirectory":"~/elsewhere"}"#,
    )
    .unwrap();
    assert_eq!(
        claude_directory(&cwd.join("../personal"), home, &cwd),
        Some(home.join("elsewhere"))
    );
    #[cfg(unix)]
    {
        let outward = cwd.join("outward");
        std::os::unix::fs::symlink(&personal, &outward).unwrap();
        assert!(claude_directory(&outward, home, &cwd).is_none());
    }
    let local = project.join("settings.local.json");
    std::fs::write(&local, r#"{"env":{"CLAUDE_CODE_DISABLE_AUTO_MEMORY":"1"}}"#).unwrap();
    assert!(matches!(
        claude_settings(home, &cwd),
        Some(MemoryMode::Disabled)
    ));
    std::fs::write(local, "{").unwrap();
    assert!(claude_settings(home, &cwd).is_none());
}

#[test]
fn linked_worktrees_cannot_use_a_main_checkout_memory_redirect() {
    let dir = tempfile::tempdir().unwrap();
    let home = dir.path();
    let main = home.join("repo");
    let linked = home.join("linked");
    let config = main.join(".claude");
    std::fs::create_dir_all(&config).unwrap();
    std::fs::create_dir_all(main.join(".git/worktrees/linked")).unwrap();
    std::fs::create_dir(&linked).unwrap();
    std::fs::write(linked.join(".git"), "gitdir: ../repo/.git/worktrees/linked").unwrap();
    std::fs::write(
        config.join("settings.json"),
        r#"{"autoMemoryDirectory":"~/elsewhere"}"#,
    )
    .unwrap();
    assert!(claude_directory(&config, home, &linked).is_none());
}

#[test]
fn home_sessions_can_use_the_default_user_memory_directory() {
    let dir = tempfile::tempdir().unwrap();
    let home = dir.path();
    let config = home.join(".claude");
    let settings = r#"{"autoMemoryDirectory":"~/memory"}"#;
    std::fs::create_dir(&config).unwrap();
    std::fs::write(config.join("settings.json"), settings).unwrap();
    assert_eq!(
        claude_directory(&config, home, home),
        Some(home.join("memory"))
    );
    std::fs::create_dir(home.join(".git")).unwrap();
    assert!(claude_directory(&config, home, home).is_none());
}

#[test]
fn checkout_can_disable_memory_for_nested_threads() {
    let dir = tempfile::tempdir().unwrap();
    let home = dir.path();
    let root = home.join("repo");
    let cwd = root.join("src");
    let project = root.join(".claude");
    std::fs::create_dir_all(&project).unwrap();
    std::fs::create_dir_all(&cwd).unwrap();
    std::fs::create_dir(root.join(".git")).unwrap();
    #[cfg(unix)]
    let alias = home.join("nested-link");
    #[cfg(unix)]
    std::os::unix::fs::symlink(&cwd, &alias).unwrap();
    for name in ["settings.json", "settings.local.json"] {
        let path = project.join(name);
        std::fs::write(&path, r#"{"autoMemoryEnabled":false}"#).unwrap();
        assert!(matches!(
            claude_settings(home, &cwd),
            Some(MemoryMode::Disabled)
        ));
        #[cfg(unix)]
        assert!(matches!(
            claude_settings(home, &alias),
            Some(MemoryMode::Disabled)
        ));
        std::fs::remove_file(path).unwrap();
    }
    let nested = cwd.join(".claude");
    std::fs::create_dir_all(&nested).unwrap();
    std::fs::write(
        project.join("settings.local.json"),
        r#"{"autoMemoryEnabled":true}"#,
    )
    .unwrap();
    std::fs::write(
        nested.join("settings.local.json"),
        r#"{"autoMemoryEnabled":false}"#,
    )
    .unwrap();
    assert!(matches!(
        claude_settings(home, &cwd),
        Some(MemoryMode::Disabled)
    ));
}

#[test]
fn agy_memory_needs_an_explicit_readable_setting() {
    let temp = tempfile::tempdir().unwrap();
    let home = temp.path();
    let path = home.join(".gemini/config/config.json");
    std::fs::create_dir_all(path.parent().unwrap()).unwrap();
    assert_eq!(agy_mode(home), None);
    std::fs::write(&path, "\u{feff}{\"nativeMemoryEnabled\":true}").unwrap();
    assert_eq!(agy_mode(home), Some(MemoryMode::Enabled));
    std::fs::write(&path, r#"{"native_memory_enabled":false}"#).unwrap();
    assert_eq!(agy_mode(home), Some(MemoryMode::Disabled));
    std::fs::write(&path, "{").unwrap();
    assert_eq!(agy_mode(home), None);
}

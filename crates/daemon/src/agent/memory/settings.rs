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
        Cli::Agy => (agy_mode(), false),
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
    let value: Value = serde_json::from_str(&text)?;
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

fn claude_mode(launch: &Launch) -> Option<MemoryMode> {
    const DISABLE: &str = "CLAUDE_CODE_DISABLE_AUTO_MEMORY";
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
    let mut enabled = None;
    let mut env = None;
    for path in [
        claude::config_dir(launch).join("settings.json"),
        launch.cwd.join(".claude/settings.json"),
        launch.cwd.join(".claude/settings.local.json"),
    ] {
        let Some(config) = json_settings(&path).ok()? else {
            continue;
        };
        if let Some(value) = config.get("autoMemoryEnabled") {
            enabled = Some(value.as_bool()?);
        }
        if let Some(value) = config["env"].get(DISABLE) {
            env = Some(disable_flag(value.as_str()?)?);
        }
    }
    env.or_else(|| enabled.map(on_off))
}

fn agy_mode() -> Option<MemoryMode> {
    let home = dirs::home_dir()?.join(".gemini");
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

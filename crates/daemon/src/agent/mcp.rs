//! The MCP servers a CLI is set up with, read from the files it keeps them
//! in. Only what a server is called, whose it is and where it runs: the
//! arguments of a command and the headers of a request may hold secrets and
//! never leave the machine.

use std::path::Path;

use serde_json::Value;
use weft_proto::{Cli, Extension, ExtensionKind};

use super::Launch;

/// The servers of `launch`'s CLI for its directory, the user's first.
/// Those a Claude Code plugin brings are added by `of_plugin`.
pub async fn servers(launch: &Launch, partial: &mut bool) -> Vec<Extension> {
    let home = dirs::home_dir().unwrap_or_default();
    match launch.cli {
        Cli::Claude => {
            // Claude Code keeps one file beside its directory, or in the
            // directory it was told to use.
            let dir = launch
                .env_dir("CLAUDE_CONFIG_DIR")
                .unwrap_or_else(|| home.clone());
            let kept = json(&dir.join(".claude.json"), partial).await;
            let here = &kept["projects"][launch.cwd.to_string_lossy().as_ref()];
            let off = |name: &str| {
                ["disabledMcpServers", "disabledMcpjsonServers"]
                    .iter()
                    .any(|list| names(&here[*list]).any(|each| each == name))
            };
            let shared = json(&launch.cwd.join(".mcp.json"), partial).await;
            let mut found = listed(&kept["mcpServers"], "user", &off, false);
            found.extend(listed(&here["mcpServers"], "local", &off, false));
            found.extend(listed(&shared["mcpServers"], "project", &off, false));
            found
        }
        Cli::Codex => {
            let dir = super::codex::config_dir(launch);
            let mut found = listed(
                &toml(&dir.join("config.toml")).await,
                "user",
                &|_| false,
                false,
            );
            let project = launch.cwd.join(".codex");
            if project != dir {
                let config = toml(&project.join("config.toml")).await;
                found.extend(listed(&config, "project", &|_| false, false));
            }
            found
        }
        Cli::Agy => {
            // A fresh agy session creates an empty file before any server is configured.
            let kept = read_json(&home.join(".gemini/config/mcp_config.json"), partial, true).await;
            listed(&kept["mcpServers"], "user", &|_| false, true)
        }
    }
}

/// The servers the Claude Code plugin in `root` brings: in a file of their
/// own, under `mcpServers` or alone, or in the plugin's manifest.
pub async fn of_plugin(
    root: &Path,
    plugin: &str,
    enabled: bool,
    manifest: &Value,
    partial: &mut bool,
) -> Vec<Extension> {
    let file = json(&root.join(".mcp.json"), partial).await;
    let servers = [
        file.get("mcpServers").unwrap_or(&file),
        &manifest["mcpServers"],
    ]
    .into_iter()
    .find(|servers| servers.as_object().is_some_and(|map| !map.is_empty()));
    servers.map_or_else(Vec::new, |servers| {
        listed(servers, plugin, &|_| !enabled, false)
    })
}

/// The servers in `map`, a name to its settings, as extensions from `source`.
fn listed(
    map: &Value,
    source: &str,
    off: &dyn Fn(&str) -> bool,
    switchable: bool,
) -> Vec<Extension> {
    let servers = map.as_object().into_iter().flatten();
    servers
        .filter(|(_, server)| server.is_object())
        .map(|(name, server)| Extension {
            id: format!("mcp:{name}"),
            kind: ExtensionKind::Mcp,
            name: name.clone(),
            description: place(server),
            source: source.to_string(),
            enabled: server["disabled"] != true && server["enabled"] != false && !off(name),
            disabled_by_cli: None,
            user_invocable: None,
            aliases: None,
            switchable,
            path: String::new(),
        })
        .collect()
}

/// Where a server runs: the program it is started as, or the host it is
/// reached at. Nothing after the program's name or the host is told.
fn place(server: &Value) -> String {
    let url = ["url", "serverUrl", "httpUrl"]
        .iter()
        .find_map(|key| server[*key].as_str());
    match (url, server["command"].as_str()) {
        (Some(url), _) => {
            let (scheme, rest) = url.split_once("://").unwrap_or(("", url));
            let host = rest.split(['/', '?', '#']).next().unwrap_or("");
            // A name and a password before the host stay behind too.
            let host = host.rsplit('@').next().unwrap_or(host);
            format!("{scheme}://{host}")
        }
        (None, Some(command)) => {
            let program = Path::new(command).file_name();
            program.map_or_else(String::new, |name| name.to_string_lossy().into_owned())
        }
        (None, None) => String::new(),
    }
}

fn names(list: &Value) -> impl Iterator<Item = &str> {
    list.as_array()
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
}

/// Missing optional files are normal. Never cache a failed read as an empty inventory.
pub(super) async fn json(file: &Path, partial: &mut bool) -> Value {
    read_json(file, partial, false).await
}

async fn read_json(file: &Path, partial: &mut bool, allow_empty: bool) -> Value {
    match tokio::fs::read_to_string(file).await {
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            *partial |= tokio::fs::symlink_metadata(file).await.is_ok();
            return Value::Null;
        }
        Ok(text) if allow_empty && text.is_empty() => return Value::Null,
        Ok(text) => {
            if let Ok(value @ Value::Object(_)) =
                serde_json::from_str(text.trim_start_matches('\u{feff}'))
            {
                return value;
            }
        }
        Err(_) => {}
    }
    *partial = true;
    Value::Null
}

#[tokio::test]
async fn agy_accepts_an_empty_initial_config_but_retries_malformed_files() {
    let dir = tempfile::tempdir().unwrap();
    let file = dir.path().join("mcp_config.json");
    let mut partial = false;
    std::fs::write(&file, "").unwrap();
    assert!(read_json(&file, &mut partial, true).await.is_null());
    assert!(!partial);
    std::fs::write(&file, "\u{feff}{}").unwrap();
    assert!(read_json(&file, &mut partial, true).await.is_object());
    assert!(!partial);
    std::fs::write(&file, "{").unwrap();
    assert!(read_json(&file, &mut partial, true).await.is_null());
    assert!(partial);
}

#[cfg(test)]
#[tokio::test]
async fn missing_and_unreadable_server_files_are_distinct() {
    let dir = tempfile::tempdir().unwrap();
    let file = dir.path().join(".mcp.json");
    let mut partial = false;
    assert!(json(&file, &mut partial).await.is_null());
    assert!(!partial);
    std::fs::write(&file, "invalid").unwrap();
    assert!(json(&file, &mut partial).await.is_null());
    assert!(partial);
    std::fs::write(&file, "{}").unwrap();
    assert!(json(&file, &mut partial).await.is_object());
    assert!(partial);
}

/// The `mcp_servers` table of a TOML file, as JSON; null without one.
async fn toml(file: &Path) -> Value {
    let text = tokio::fs::read_to_string(file).await.unwrap_or_default();
    let parsed: Value = toml::from_str(&text).unwrap_or_default();
    parsed["mcp_servers"].clone()
}

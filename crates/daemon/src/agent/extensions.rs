//! What a CLI loads besides its built-in tools: its skills and plugins. Each
//! CLI is asked in its own way; skills that are plain directories are read
//! from disk.

use std::path::Path;
use std::process::Stdio;
use std::time::Duration;

use serde_json::{json, Value};
use tokio::process::Command;
use weft_proto::{Cli, Extension, ExtensionKind, Reply};

use super::{codex, Launch};

/// A CLI gets this long to list or switch its extensions.
const LIMIT: Duration = Duration::from_secs(30);
/// A skill states its name and description at the top of `SKILL.md`.
const HEADER_BYTES: usize = 8 * 1024;
const DESCRIPTION_CHARS: usize = 400;

pub async fn list(launch: &Launch) -> Result<Reply, String> {
    let listing = async {
        match launch.cli {
            Cli::Claude => claude(launch).await,
            Cli::Codex => from_codex(launch).await,
            Cli::Agy => agy(launch).await,
        }
    };
    let extensions = tokio::time::timeout(LIMIT, listing)
        .await
        .map_err(|_| "the CLI took too long to answer".to_string())??;
    Ok(Reply::Extensions { extensions })
}

/// Turns the extension `id` on or off and returns the new list.
pub async fn set(launch: &Launch, id: &str, enabled: bool) -> Result<Reply, String> {
    let (kind, name) = id.split_once(':').ok_or("unknown extension")?;
    let verb = if enabled { "enable" } else { "disable" };
    match (launch.cli, kind) {
        (Cli::Claude | Cli::Agy, "plugin") => {
            run(launch, &["plugin", verb, name]).await?;
        }
        (Cli::Codex, "skill") => {
            let params = json!({ "path": name, "enabled": enabled });
            let switching = async {
                let mut rpc = codex::connect(launch, &[], &[]).await?;
                rpc.call("skills/config/write", params).await
            };
            tokio::time::timeout(LIMIT, switching)
                .await
                .map_err(|_| "the CLI took too long to answer".to_string())?
                .map_err(|error| format!("{error:#}"))?;
        }
        _ => return Err("this extension cannot be switched from here".to_string()),
    }
    list(launch).await
}

async fn claude(launch: &Launch) -> Result<Vec<Extension>, String> {
    let listed = run(launch, &["plugin", "list", "--json"]).await?;
    let plugins: Vec<Value> = serde_json::from_str(&listed).unwrap_or_default();
    let mut extensions = Vec::new();
    let mut plugin_skills = Vec::new();
    for plugin in &plugins {
        let id = plugin["id"].as_str().unwrap_or("");
        let (name, market) = id.split_once('@').unwrap_or((id, ""));
        let enabled = plugin["enabled"].as_bool().unwrap_or(false);
        let root = Path::new(plugin["installPath"].as_str().unwrap_or(""));
        let manifest = tokio::fs::read_to_string(root.join(".claude-plugin/plugin.json"))
            .await
            .ok()
            .and_then(|text| serde_json::from_str::<Value>(&text).ok())
            .unwrap_or_default();
        extensions.push(Extension {
            id: format!("plugin:{id}"),
            kind: ExtensionKind::Plugin,
            name: name.to_string(),
            description: clip(manifest["description"].as_str().unwrap_or("")),
            source: market.to_string(),
            enabled,
            switchable: true,
        });
        plugin_skills.extend(skills_in(&root.join("skills"), name, enabled).await);
    }
    if let Some(home) = dirs::home_dir() {
        extensions.extend(skills_in(&home.join(".claude/skills"), "user", true).await);
    }
    extensions.extend(skills_in(&launch.cwd.join(".claude/skills"), "project", true).await);
    extensions.extend(plugin_skills);
    Ok(extensions)
}

async fn from_codex(launch: &Launch) -> Result<Vec<Extension>, String> {
    let asking = async {
        let mut rpc = codex::connect(launch, &[], &[]).await?;
        let skills = rpc
            .call("skills/list", json!({ "cwds": [launch.cwd] }))
            .await?;
        let plugins = rpc.call("plugin/installed", json!({})).await?;
        anyhow::Ok((skills, plugins))
    };
    let (skills, plugins) = asking.await.map_err(|error| format!("{error:#}"))?;
    let text = |value: &Value| value.as_str().unwrap_or("").to_string();
    let mut extensions = Vec::new();
    for market in plugins["marketplaces"].as_array().into_iter().flatten() {
        for plugin in market["plugins"].as_array().into_iter().flatten() {
            if plugin["installed"] != true {
                continue;
            }
            extensions.push(Extension {
                id: format!("plugin:{}", text(&plugin["id"])),
                kind: ExtensionKind::Plugin,
                name: text(&plugin["name"]),
                description: clip(&text(&plugin["interface"]["shortDescription"])),
                source: text(&market["name"]),
                enabled: plugin["enabled"] == true,
                switchable: false,
            });
        }
    }
    for entry in skills["data"].as_array().into_iter().flatten() {
        for skill in entry["skills"].as_array().into_iter().flatten() {
            let source = match skill["pluginId"].as_str() {
                Some(plugin) => plugin.to_string(),
                None => text(&skill["scope"]),
            };
            extensions.push(Extension {
                id: format!("skill:{}", text(&skill["path"])),
                kind: ExtensionKind::Skill,
                name: text(&skill["name"]),
                description: clip(&text(&skill["description"])),
                source,
                enabled: skill["enabled"] == true,
                switchable: true,
            });
        }
    }
    Ok(extensions)
}

async fn agy(launch: &Launch) -> Result<Vec<Extension>, String> {
    let listed = run(launch, &["plugin", "list", "--json"]).await?;
    // Without plugins the CLI prints a sentence instead of a list.
    let plugins: Vec<Value> = serde_json::from_str(&listed).unwrap_or_default();
    let mut extensions: Vec<Extension> = plugins
        .iter()
        .map(|plugin| {
            let name = plugin["name"].as_str().unwrap_or("");
            Extension {
                id: format!("plugin:{name}"),
                kind: ExtensionKind::Plugin,
                name: name.to_string(),
                description: clip(plugin["description"].as_str().unwrap_or("")),
                source: plugin["marketplace"].as_str().unwrap_or("").to_string(),
                enabled: plugin["enabled"].as_bool().unwrap_or(true),
                switchable: true,
            }
        })
        .collect();
    // Its own directory, then the one agents share. The skills that ship
    // with the CLI are left out: it loads only some of them.
    if let Some(home) = dirs::home_dir() {
        extensions.extend(skills_in(&home.join(".gemini/config/skills"), "user", true).await);
        extensions.extend(skills_in(&home.join(".agents/skills"), "shared", true).await);
    }
    extensions.extend(skills_in(&launch.cwd.join(".agents/skills"), "project", true).await);
    Ok(extensions)
}

/// Runs the CLI once with `args` and returns what it printed.
async fn run(launch: &Launch, args: &[&str]) -> Result<String, String> {
    let binary = launch.cli.binary();
    let output = Command::new(binary)
        .args(args)
        .current_dir(&launch.cwd)
        .envs(&launch.env)
        .stdin(Stdio::null())
        .kill_on_drop(true)
        .output()
        .await
        .map_err(|error| format!("cannot start {binary}: {error}"))?;
    if output.status.success() {
        return Ok(String::from_utf8_lossy(&output.stdout).into_owned());
    }
    let complaint = String::from_utf8_lossy(&output.stderr);
    Err(complaint
        .lines()
        .next()
        .unwrap_or("the CLI failed")
        .to_string())
}

/// The skills in a directory of skills: every subdirectory with a `SKILL.md`.
async fn skills_in(dir: &Path, source: &str, enabled: bool) -> Vec<Extension> {
    let mut skills = Vec::new();
    let Ok(mut reader) = tokio::fs::read_dir(dir).await else {
        return skills;
    };
    while let Ok(Some(entry)) = reader.next_entry().await {
        let Ok(text) = tokio::fs::read(entry.path().join("SKILL.md")).await else {
            continue;
        };
        let header = String::from_utf8_lossy(&text[..text.len().min(HEADER_BYTES)]).into_owned();
        let folder = entry.file_name().to_string_lossy().into_owned();
        skills.push(Extension {
            id: format!("skill:{}", entry.path().display()),
            kind: ExtensionKind::Skill,
            name: front_matter(&header, "name").unwrap_or(folder),
            description: clip(&front_matter(&header, "description").unwrap_or_default()),
            source: source.to_string(),
            enabled,
            switchable: false,
        });
    }
    skills.sort_by(|a, b| a.name.cmp(&b.name));
    skills
}

/// The value of `key` in the YAML block at the top of a skill file: a plain
/// or quoted value on the key's line, or the indented lines of a block value.
fn front_matter(text: &str, key: &str) -> Option<String> {
    let mut lines = text.lines().skip_while(|line| line.trim() != "---").skip(1);
    let mut value = loop {
        let line = lines.next()?;
        if line.trim() == "---" {
            return None;
        }
        if let Some(rest) = line
            .strip_prefix(key)
            .and_then(|rest| rest.strip_prefix(':'))
        {
            break rest.trim().to_string();
        }
    };
    if matches!(value.as_str(), "" | ">" | "|" | ">-" | "|-") {
        value = lines
            .take_while(|line| line.starts_with([' ', '\t']))
            .map(str::trim)
            .collect::<Vec<_>>()
            .join(" ");
    }
    let value = value.trim_matches(['"', '\'']).to_string();
    (!value.is_empty()).then_some(value)
}

fn clip(text: &str) -> String {
    if text.chars().count() <= DESCRIPTION_CHARS {
        return text.to_string();
    }
    let mut clipped: String = text.chars().take(DESCRIPTION_CHARS).collect();
    clipped.push('…');
    clipped
}

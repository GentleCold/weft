//! What a CLI loads besides its built-in tools: its plugins, its skills,
//! the commands written for it and its MCP servers (in `mcp.rs`). Each CLI
//! is asked in its own way; skills and commands that are plain files are
//! read from disk.

use std::path::Path;
use std::process::Stdio;
use std::time::Duration;

use serde_json::{json, Value};
use tokio::io::AsyncReadExt;
use tokio::process::Command;
use weft_proto::{Cli, Extension, ExtensionKind, Reply};

use super::{claude, clip, codex, mcp, Launch};

/// A CLI gets this long to list or switch its extensions.
const LIMIT: Duration = Duration::from_secs(30);
/// A skill states its name and description at the top of `SKILL.md`.
const HEADER_BYTES: usize = 8 * 1024;
const MAX_FRONT_MATTER: usize = 512 * 1024;
const DESCRIPTION_CHARS: usize = 400;
/// Commands may be kept in folders, this many deep.
const COMMAND_DEPTH: usize = 8;

pub async fn list(launch: &Launch) -> Result<Reply, String> {
    let listing = async {
        match launch.cli {
            Cli::Claude => Ok(claude(launch).await),
            Cli::Codex => from_codex(launch).await.map(|list| (list, false)),
            Cli::Agy => Ok(agy(launch).await),
        }
    };
    let (mut extensions, mut partial) = tokio::time::timeout(LIMIT, listing)
        .await
        .map_err(|_| "the CLI took too long to answer".to_string())??;
    if launch.cli != Cli::Agy {
        if let Some(home) = dirs::home_dir() {
            let mut scan = DefinitionScan::default();
            let shared = scan.shared(&home).await;
            super::skills::include(launch.cli, &mut extensions, shared).await;
            partial |= launch.cli == Cli::Claude && scan.incomplete;
        }
    }
    extensions.extend(mcp::servers(launch, &mut partial).await);
    Ok(Reply::Extensions {
        extensions,
        partial: partial.then_some(true),
    })
}

/// Turns the extension `id` on or off and returns the new list.
pub async fn set(launch: &Launch, id: &str, enabled: bool) -> Result<Reply, String> {
    let (kind, name) = id.split_once(':').ok_or("unknown extension")?;
    let verb = if enabled { "enable" } else { "disable" };
    match (launch.cli, kind) {
        (_, "shared") => super::skills::change(name.to_owned(), enabled).await?,
        (Cli::Claude | Cli::Agy, "plugin") => {
            run(launch, &["plugin", verb, name]).await?;
        }
        (Cli::Agy, "mcp") => {
            run(launch, &["mcp", verb, name]).await?;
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
    super::GENERATION.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    list(launch).await
}

/// Personal skills take priority over project skills and both take
/// priority over legacy commands. A linked skill has only one entry.
async fn claude_files(config: &Path, cwd: &Path) -> (Vec<Extension>, bool) {
    let mut files = DefinitionScan::default();
    let mut skills = files.skills(&config.join("skills"), "user", true).await;
    let mut commands = files.commands(&config.join("commands"), "user", true).await;
    for dir in files.project_dirs(cwd).await {
        let project = dir.join(".claude");
        if project != config {
            skills.extend(files.skills(&project.join("skills"), "project", true).await);
            commands.extend(
                files
                    .commands(&project.join("commands"), "project", true)
                    .await,
            );
        }
    }
    let mut paths = std::collections::HashMap::<_, usize>::new();
    let mut names = std::collections::HashSet::new();
    let mut result: Vec<Extension> = Vec::new();
    for mut item in skills.into_iter().chain(commands) {
        let Some(real) = files.read(tokio::fs::canonicalize(&item.path).await) else {
            continue;
        };
        if let Some(&index) = paths.get(&real) {
            merge_spellings(&mut result[index], item);
        } else {
            // Retain distinct personal files until include() identifies which
            // ones are links to shared skills. Directory order cannot decide
            // whether a shared definition wins over a personal one.
            let personal = item.kind == ExtensionKind::Skill && item.source == "user";
            if !names.insert(item.name.clone()) && !personal {
                if item.user_invocable != Some(false) || item.aliases.is_none() {
                    continue;
                }
                // Retain restrictions on the folder spelling only. The winning
                // personal definition may move when shared links are resolved.
                item.enabled = false;
            }
            paths.insert(real, result.len());
            result.push(item);
        }
    }
    (result, files.incomplete)
}

// A single definition may be linked into several discovery roots.
pub(super) fn merge_spellings(target: &mut Extension, other: Extension) {
    if other.user_invocable == Some(false) {
        target.user_invocable = Some(false);
    }
    for name in std::iter::once(other.name).chain(other.aliases.into_iter().flatten()) {
        if name != target.name {
            let aliases = target.aliases.get_or_insert_default();
            if !aliases.contains(&name) {
                aliases.push(name);
            }
        }
    }
}

#[derive(serde::Deserialize)]
struct ClaudePlugin {
    id: String,
    enabled: bool,
    #[serde(rename = "installPath")]
    path: Option<std::path::PathBuf>,
}

fn claude_plugins(listed: &str) -> Option<Vec<ClaudePlugin>> {
    let plugins: Vec<ClaudePlugin> = serde_json::from_str(listed).ok()?;
    plugins
        .iter()
        .all(|p| !p.id.split('@').next().unwrap_or_default().trim().is_empty())
        .then_some(plugins)
}

// Match declarations against the files already read. Never open a path
// supplied by a plugin manifest or trust announcements for unseen files.
fn component_paths(value: &Value) -> impl Iterator<Item = &Path> {
    value
        .as_array()
        .map_or(std::slice::from_ref(value), Vec::as_slice)
        .iter()
        .map(|v| Path::new(v.as_str().unwrap_or_default()))
}

// Names are relative to each declared folder. An explicit Markdown file
// uses only its basename, even when nested.
fn command_name(file: &Path, base: &Path) -> Option<String> {
    let relative = if file == base {
        file.file_name()?.to_str()?
    } else {
        file.strip_prefix(base).ok()?.to_str()?
    };
    Some(
        relative
            .strip_suffix(".md")?
            .replace(std::path::MAIN_SEPARATOR, ":"),
    )
}

async fn claude(launch: &Launch) -> (Vec<Extension>, bool) {
    super::skills::prepare_claude(launch).await;
    // Local skills and commands do not depend on the plugin registry.
    let (mut extensions, mut partial) =
        claude_files(&claude::config_dir(launch), &launch.cwd).await;
    let Some(listed) = plugin_list(launch).await else {
        return (extensions, true);
    };
    let Some(plugins) = claude_plugins(&listed) else {
        return (extensions, true);
    };
    let mut plugin_skills = Vec::new();
    let mut plugin_commands = Vec::new();
    let mut plugin_servers = Vec::new();
    for ClaudePlugin { id, enabled, path } in plugins {
        let (name, market) = id.split_once('@').unwrap_or((&id, ""));
        let mut item = Extension {
            id: format!("plugin:{id}"),
            kind: ExtensionKind::Plugin,
            name: name.to_string(),
            description: String::new(),
            source: market.to_string(),
            enabled,
            disabled_by_cli: None,
            user_invocable: None,
            aliases: None,
            switchable: true,
            path: String::new(),
        };
        let root = match path.as_deref() {
            Some(root) if root.is_absolute() && tokio::fs::read_dir(root).await.is_ok() => {
                Some(root)
            }
            _ => None,
        };
        if let Some(root) = root {
            let mut scan = DefinitionScan::default();
            let manifest = mcp::json(
                &root.join(".claude-plugin/plugin.json"),
                &mut scan.incomplete,
            )
            .await;
            item.description = describe(manifest["description"].as_str().unwrap_or(""));
            item.path = readme(root).await;
            let skills = scan.skills(&root.join("skills"), name, enabled).await;
            let mut commands = scan.commands(&root.join("commands"), name, enabled).await;
            scan.plugin_components(root, &manifest, &skills, &mut commands);
            plugin_skills.extend(skills);
            plugin_commands.extend(commands);
            plugin_servers
                .extend(mcp::of_plugin(root, name, enabled, &manifest, &mut scan.incomplete).await);
            partial |= enabled && scan.incomplete;
        } else if enabled && market != "builtin" {
            // Claude Code ships @builtin commands in the executable. They
            // have no installation path and are announced by the live CLI.
            partial = true;
        }
        extensions.push(item);
    }
    // The command name is also the key used to filter stale CLI announcements.
    // A plugin must never hide a personal skill with the same short name.
    for mut command in plugin_skills.into_iter().chain(plugin_commands) {
        for name in std::iter::once(&mut command.name).chain(command.aliases.iter_mut().flatten()) {
            *name = format!("{}:{name}", command.source);
        }
        extensions.push(command);
    }
    extensions.extend(plugin_servers);
    (extensions, partial)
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
                description: describe(&text(&plugin["interface"]["shortDescription"])),
                source: text(&market["name"]),
                enabled: plugin["enabled"] == true,
                disabled_by_cli: None,
                user_invocable: None,
                aliases: None,
                switchable: false,
                path: String::new(),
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
                description: describe(&text(&skill["description"])),
                source,
                enabled: skill["enabled"] == true,
                disabled_by_cli: None,
                user_invocable: None,
                aliases: None,
                switchable: true,
                path: text(&skill["path"]),
            });
        }
    }
    Ok(extensions)
}

async fn agy_files(home: Option<&Path>, cwd: &Path) -> (Vec<Extension>, bool) {
    let mut scan = DefinitionScan::default();
    let shared = if let Some(home) = home {
        let shared = scan.shared(home).await;
        // Only a successfully scanned, deliberately disabled installation
        // explains a missing target in a project or managed worktree.
        let mut root = home.join(".agents/skills");
        for item in shared.iter().filter(|s| !s.enabled) {
            if scan.disabled.is_empty() {
                root = tokio::fs::canonicalize(&root).await.unwrap_or(root);
            }
            if let Some(folder) = Path::new(&item.path).parent().and_then(Path::file_name) {
                scan.disabled.insert(root.join(folder));
            }
        }
        shared
    } else {
        scan.incomplete = true;
        Vec::new()
    };
    let mut skills = Vec::new();
    // ACP announces the checkout definitions before nested and user skills.
    for dir in scan.project_dirs(cwd).await.into_iter().rev() {
        for path in [".agent/skills", ".agents/skills"] {
            skills.extend(scan.skills(&dir.join(path), "project", true).await);
        }
    }
    if let Some(home) = home {
        for path in [
            ".gemini/antigravity-cli/skills",
            ".gemini/config/skills",
            ".gemini/skills",
        ] {
            skills.extend(scan.skills(&home.join(path), "user", true).await);
        }
    }
    scan.incomplete |= super::skills::include(Cli::Agy, &mut skills, shared).await;
    (skills, scan.incomplete)
}

async fn agy(launch: &Launch) -> (Vec<Extension>, bool) {
    let (mut extensions, mut partial) = agy_files(dirs::home_dir().as_deref(), &launch.cwd).await;
    let Some(listed) = plugin_list(launch).await else {
        return (extensions, true);
    };
    let Ok(plugins) = serde_json::from_str::<Vec<Value>>(&listed) else {
        // Older versions print a sentence when the list is empty.
        return (
            extensions,
            partial || !listed.trim().starts_with("No plugins"),
        );
    };
    for plugin in plugins {
        let Some(name) = plugin["name"].as_str().filter(|s| !s.trim().is_empty()) else {
            partial = true;
            continue;
        };
        extensions.push(Extension {
            id: format!("plugin:{name}"),
            kind: ExtensionKind::Plugin,
            name: name.to_string(),
            description: describe(plugin["description"].as_str().unwrap_or("")),
            source: plugin["marketplace"].as_str().unwrap_or("").to_string(),
            enabled: plugin["enabled"].as_bool().unwrap_or(true),
            disabled_by_cli: None,
            user_invocable: None,
            aliases: None,
            switchable: true,
            path: String::new(),
        });
    }
    (extensions, partial)
}

async fn plugin_list(launch: &Launch) -> Option<String> {
    let listing = run(launch, &["plugin", "list", "--json"]);
    tokio::time::timeout(Duration::from_secs(5), listing)
        .await
        .ok()?
        .ok()
}

/// The file in a plugin's directory that says what the plugin is, if it
/// has one.
async fn readme(root: &Path) -> String {
    for name in ["README.md", "readme.md", ".claude-plugin/plugin.json"] {
        let file = root.join(name);
        if tokio::fs::try_exists(&file).await.unwrap_or(false) {
            return file.to_string_lossy().into_owned();
        }
    }
    String::new()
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

// Return just the leading YAML document and whether its closing line
// was read. Horizontal rules in a Markdown body are not metadata.
fn front_matter(text: &str) -> Option<(&str, bool)> {
    let (first, body) = text.trim_start_matches('\u{feff}').split_once('\n')?;
    if first.trim() != "---" {
        return None;
    }
    let mut end = 0;
    for line in body.split_inclusive('\n') {
        if line.trim_end() == "---" {
            return Some((&body[..end], true));
        }
        end += line.len();
    }
    Some((body, false))
}

#[derive(Default, serde::Deserialize)]
struct Metadata {
    name: Option<String>,
    description: Option<String>,
    #[serde(rename = "user-invocable")]
    invocation: Option<String>,
}

impl Metadata {
    fn user_invocable(&self) -> Option<bool> {
        self.invocation
            .as_ref()?
            .trim()
            .eq_ignore_ascii_case("false")
            .then_some(false)
    }
}

async fn header(file: &Path) -> std::io::Result<String> {
    if !tokio::fs::metadata(file).await?.is_file() {
        return Err(std::io::ErrorKind::InvalidData.into());
    }
    let mut input = tokio::fs::File::open(file).await?;
    let mut text = Vec::new();
    (&mut input)
        .take(HEADER_BYTES as u64)
        .read_to_end(&mut text)
        .await?;
    // Most descriptions fit in the first read. Only long YAML headers
    // need a second bounded read to find invocation flags near the end.
    if text.len() == HEADER_BYTES
        && matches!(
            front_matter(&String::from_utf8_lossy(&text)),
            Some((_, false))
        )
    {
        input
            .take((MAX_FRONT_MATTER + 1 - HEADER_BYTES) as u64)
            .read_to_end(&mut text)
            .await?;
    }
    Ok(String::from_utf8_lossy(&text).into_owned())
}

#[derive(Default)]
struct DefinitionScan {
    incomplete: bool,
    disabled: std::collections::HashSet<std::path::PathBuf>,
}

impl DefinitionScan {
    async fn project_dirs(&mut self, cwd: &Path) -> Vec<std::path::PathBuf> {
        let canonical = self.read(tokio::fs::canonicalize(cwd).await);
        let cwd = canonical.as_deref().unwrap_or(cwd);
        let mut checkout = None;
        for dir in cwd.ancestors() {
            match tokio::fs::try_exists(dir.join(".git")).await {
                Ok(true) => {
                    checkout = Some(dir);
                    break;
                }
                Ok(false) => continue,
                Err(_) => {
                    self.incomplete = true;
                    break;
                }
            }
        }
        super::memory::within(cwd, checkout)
            .map(Path::to_owned)
            .collect()
    }

    fn metadata(&mut self, header: &str) -> Metadata {
        let Some((yaml, complete)) = front_matter(header) else {
            return Metadata::default();
        };
        if yaml.trim().is_empty() || (!complete && header.len() <= MAX_FRONT_MATTER) {
            return Metadata::default();
        }
        let options = serde_saphyr::options! {
            budget: serde_saphyr::budget! {
                max_depth: 24,
                max_events: 16_384,
                max_aliases: 64,
                max_total_scalar_bytes: 2 * MAX_FRONT_MATTER,
            },
        };
        let result = serde_saphyr::from_str_with_options::<Metadata>(yaml, options);
        let uncertain = !complete || result.is_err();
        let mut fields = result.unwrap_or_default();
        if uncertain {
            self.incomplete = true;
            fields.invocation = Some("false".into());
        }
        fields.name = fields.name.filter(|s| !s.trim().is_empty());
        fields.description = fields.description.filter(|s| !s.trim().is_empty());
        fields
    }

    fn read<T>(&mut self, result: std::io::Result<T>) -> Option<T> {
        self.incomplete |= result.is_err();
        result.ok()
    }

    // Plugins can omit either directory. An existing directory that cannot
    // be enumerated is different: its invocation restrictions are unknown.
    async fn directory(&mut self, dir: &Path) -> Option<tokio::fs::ReadDir> {
        match tokio::fs::read_dir(dir).await {
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                self.incomplete |= tokio::fs::symlink_metadata(dir).await.is_ok();
                None
            }
            result => self.read(result),
        }
    }

    fn plugin_components(
        &mut self,
        root: &Path,
        manifest: &Value,
        skills: &[Extension],
        commands: &mut Vec<Extension>,
    ) {
        // Claude adds skill directories to its defaults, but an explicit
        // commands list replaces the default command tree.
        if !manifest["skills"].is_null() {
            let mut declared: std::collections::HashSet<_> = component_paths(&manifest["skills"])
                .map(|p| root.join(p))
                .collect();
            declared.remove(&root.join("skills"));
            for skill in skills {
                if let Some(dir) = Path::new(&skill.path).parent() {
                    declared.remove(dir);
                }
            }
            self.incomplete |= !declared.is_empty();
        }
        if manifest["commands"].is_null() {
            return;
        }
        let dir = root.join("commands");
        let mut declared: std::collections::HashMap<_, _> = component_paths(&manifest["commands"])
            .map(|p| (root.join(p), false))
            .collect();
        commands.retain_mut(|command| {
            let file = Path::new(&command.path);
            let mut names = Vec::new();
            for path in file.ancestors().take_while(|p| p.starts_with(&dir)) {
                let Some(found) = declared.get_mut(path) else {
                    continue;
                };
                let Some(name) = command_name(file, path) else {
                    continue;
                };
                *found = true;
                if !names.contains(&name) {
                    names.push(name);
                }
            }
            let Some(name) = names.pop() else {
                return false;
            };
            command.name = name;
            command.aliases = (!names.is_empty()).then_some(names);
            true
        });
        declared.remove(&dir);
        self.incomplete |= declared.values().any(|found| !found);
    }

    async fn shared(&mut self, home: &Path) -> Vec<Extension> {
        let mut items = self
            .skills(&home.join(".agents/skills"), "shared", true)
            .await;
        items.extend(
            self.skills(&home.join(".agents/skills-disabled"), "shared", false)
                .await,
        );
        items
    }

    async fn disabled_link(&self, path: &Path) -> bool {
        if self.disabled.is_empty() {
            return false;
        }
        // Follow a checkout link and any intermediate worktree links.
        // Only the final folder may be absent. Resolve its parent for
        // relative links and platforms with aliased home directories.
        let mut current = path.to_owned();
        for _ in 0..8 {
            let Ok(target) = tokio::fs::read_link(&current).await else {
                return false;
            };
            let Some(base) = current.parent() else {
                return false;
            };
            current = base.join(target);
            let (Some(dir), Some(name)) = (current.parent(), current.file_name()) else {
                return false;
            };
            let resolved = tokio::fs::canonicalize(dir)
                .await
                .unwrap_or_else(|_| dir.to_owned());
            if self.disabled.contains(&resolved.join(name)) {
                return true;
            }
        }
        false
    }

    async fn skills(&mut self, dir: &Path, source: &str, enabled: bool) -> Vec<Extension> {
        let mut skills = Vec::new();
        let Some(mut reader) = self.directory(dir).await else {
            return skills;
        };
        while let Some(Some(entry)) = self.read(reader.next_entry().await) {
            let file = entry.path().join("SKILL.md");
            let header = match header(&file).await {
                Ok(value) => value,
                Err(e)
                    if matches!(
                        e.kind(),
                        std::io::ErrorKind::NotFound | std::io::ErrorKind::NotADirectory
                    ) =>
                {
                    // Either the entry or its SKILL.md may be a broken link.
                    let missing = tokio::fs::metadata(entry.path()).await.is_err();
                    if missing
                        && e.kind() == std::io::ErrorKind::NotFound
                        && self.disabled_link(&entry.path()).await
                    {
                        continue;
                    }
                    self.incomplete |= missing || tokio::fs::symlink_metadata(&file).await.is_ok();
                    continue;
                }
                Err(_) => {
                    self.incomplete = true;
                    continue;
                }
            };
            let fields = self.metadata(&header);
            let user_invocable = fields.user_invocable();
            let folder = entry.file_name().to_string_lossy().into_owned();
            let name = fields.name.unwrap_or_else(|| folder.clone());
            let aliases = (name != folder).then(|| vec![folder]);
            skills.push(Extension {
                id: format!("skill:{}", entry.path().display()),
                kind: ExtensionKind::Skill,
                name,
                description: describe(fields.description.as_deref().unwrap_or_default()),
                source: source.to_string(),
                enabled,
                disabled_by_cli: None,
                user_invocable,
                aliases,
                switchable: false,
                path: file.to_string_lossy().into_owned(),
            });
        }
        skills.sort_by(|a, b| a.name.cmp(&b.name).then_with(|| a.path.cmp(&b.path)));
        skills
    }

    /// The commands in a directory of commands: every Markdown file, named by
    /// the file. A command says what it is for at its top, or else in its first
    /// line.
    async fn commands(&mut self, dir: &Path, source: &str, enabled: bool) -> Vec<Extension> {
        let mut commands = Vec::new();
        let mut folders = vec![(dir.to_path_buf(), 0)];
        while let Some((folder, depth)) = folders.pop() {
            let Some(mut reader) = self.directory(&folder).await else {
                continue;
            };
            while let Some(Some(entry)) = self.read(reader.next_entry().await) {
                let file = entry.path();
                let Some(kind) = self.read(entry.file_type().await) else {
                    continue;
                };
                if kind.is_dir() {
                    if depth < COMMAND_DEPTH {
                        folders.push((file, depth + 1));
                    } else {
                        self.incomplete = true;
                    }
                    continue;
                }
                if kind.is_symlink() && !tokio::fs::metadata(&file).await.is_ok_and(|m| m.is_file())
                {
                    // Do not descend through a link into another command tree.
                    self.incomplete = true;
                    continue;
                }
                let Some(name) = command_name(&file, dir) else {
                    continue;
                };
                let Some(header) = self.read(header(&file).await) else {
                    continue;
                };
                let fields = self.metadata(&header);
                let user_invocable = fields.user_invocable();
                let said = fields.description.unwrap_or_else(|| opening_line(&header));
                commands.push(Extension {
                    id: format!("command:{}", file.display()),
                    kind: ExtensionKind::Command,
                    name,
                    description: describe(&said),
                    source: source.to_string(),
                    enabled,
                    disabled_by_cli: None,
                    user_invocable,
                    aliases: None,
                    switchable: false,
                    path: file.to_string_lossy().into_owned(),
                });
            }
        }
        commands.sort_by(|a, b| a.name.cmp(&b.name));
        commands
    }
}

/// The first line of a file's own text, after the block at its top and
/// without the signs of a heading.
fn opening_line(text: &str) -> String {
    let mut lines = text.lines().peekable();
    if lines.peek().is_some_and(|line| line.trim() == "---") {
        lines.next();
        lines.by_ref().find(|line| line.trim() == "---");
    }
    lines
        .map(|line| line.trim().trim_start_matches('#').trim())
        .find(|line| !line.is_empty())
        .unwrap_or("")
        .to_string()
}

/// A description as the panel shows it: its beginning.
fn describe(text: &str) -> String {
    clip(text, DESCRIPTION_CHARS)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn absent_plugin_folders_are_optional_but_failed_reads_need_a_retry() {
        let dir = tempfile::tempdir().unwrap();
        let commands = dir.path().join("commands");
        let mut scan = DefinitionScan::default();
        scan.commands(&commands, "audit", true).await;
        assert!(!scan.incomplete);
        std::fs::write(&commands, "unexpected file").unwrap();
        scan.commands(&commands, "audit", true).await;
        assert!(scan.incomplete);
        let mut scan = DefinitionScan::default();
        std::fs::create_dir_all(dir.path().join("check/SKILL.md")).unwrap();
        scan.skills(dir.path(), "audit", true).await;
        assert!(scan.incomplete);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn broken_definition_links_are_not_an_empty_inventory() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        std::os::unix::fs::symlink(root.join("unavailable"), root.join("linked")).unwrap();
        let mut scan = DefinitionScan::default();
        scan.skills(root, "user", true).await;
        assert!(scan.incomplete);
        let mut scan = DefinitionScan::default();
        scan.commands(root, "user", true).await;
        assert!(scan.incomplete);
    }

    #[tokio::test]
    async fn shared_and_nested_definitions_report_incomplete_discovery() {
        let dir = tempfile::tempdir().unwrap();
        let home = dir.path();
        let mut scan = DefinitionScan::default();
        let nested = home.join("commands/a/b/c");
        std::fs::create_dir_all(&nested).unwrap();
        std::fs::write(
            nested.join("private.md"),
            "---\nuser-invocable: false\n---\n",
        )
        .unwrap();
        let items = scan.commands(&home.join("commands"), "user", true).await;
        assert_eq!(items[0].name, "a:b:c:private");
        assert_eq!(items[0].user_invocable, Some(false));
        assert!(!scan.incomplete);
        std::fs::create_dir_all(home.join("commands").join("d/".repeat(COMMAND_DEPTH + 1)))
            .unwrap();
        scan.commands(&home.join("commands"), "user", true).await;
        assert!(scan.incomplete);

        let mut scan = DefinitionScan::default();
        std::fs::create_dir_all(home.join(".agents/skills-disabled/private/SKILL.md")).unwrap();
        assert!(scan.shared(home).await.is_empty());
        assert!(scan.incomplete);
    }

    #[tokio::test]
    async fn plugin_declarations_match_scanned_files_and_scope_command_names() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        std::fs::create_dir_all(root.join("commands/nested")).unwrap();
        std::fs::create_dir_all(root.join("skills/demo")).unwrap();
        std::fs::write(root.join("skills/demo/SKILL.md"), "Example").unwrap();
        std::fs::write(root.join("commands/review.md"), "Review").unwrap();
        std::fs::write(root.join("commands/extra.md"), "Extra").unwrap();
        std::fs::write(
            root.join("commands/nested/scan.md"),
            "---\nuser-invocable: false\n---\n",
        )
        .unwrap();
        let mut scan = DefinitionScan::default();
        let skills = scan.skills(&root.join("skills"), "plugin", true).await;
        let all = scan.commands(&root.join("commands"), "plugin", true).await;
        assert!(!scan.incomplete);
        let mut commands = all.clone();
        let manifest = json!({
            "commands": ["./commands/review.md", "./commands/nested/scan.md"],
            "skills": "./skills/demo"
        });
        scan.plugin_components(root, &manifest, &skills, &mut commands);
        assert!(!scan.incomplete);
        assert_eq!(commands.len(), 2);
        assert_eq!(commands[0].name, "scan");
        assert_eq!(commands[0].user_invocable, Some(false));
        assert_eq!(commands[1].name, "review");
        let mut commands = all.clone();
        let manifest = json!({"commands": ["./commands", "./commands/nested"]});
        scan.plugin_components(root, &manifest, &skills, &mut commands);
        assert!(!scan.incomplete);
        assert_eq!(commands[1].name, "nested:scan");
        assert_eq!(commands[1].aliases, Some(vec!["scan".to_owned()]));
        for manifest in [
            json!({}),
            json!({"commands":"./commands/", "skills":["./skills"]}),
        ] {
            let mut commands = all.clone();
            scan.plugin_components(root, &manifest, &skills, &mut commands);
            assert_eq!(commands, all);
            assert!(!scan.incomplete);
        }
        for manifest in [
            json!({"skills":["./skills", "./extra"]}),
            json!({"commands":"./local/review.md"}),
            json!({"commands":["./commands/review.md","./commands/missing.md"]}),
            json!({"commands":"./commands/../local/review.md"}),
        ] {
            let mut scan = DefinitionScan::default();
            scan.plugin_components(root, &manifest, &skills, &mut all.clone());
            assert!(scan.incomplete);
        }
    }

    #[test]
    fn plugin_inventory_requires_identity_and_status_but_not_an_install_path() {
        assert!(claude_plugins(r#"[{"id":"check@tools","enabled":false}]"#).is_some());
        assert!(claude_plugins(r#"[{"name":"check"}]"#).is_none());
        assert!(claude_plugins(r#"[{"id":"check@tools"}]"#).is_none());
        assert!(claude_plugins(r#"[{"id":"","enabled":true}]"#).is_none());
        assert!(claude_plugins(r#"[{"id":"a","enabled":true},{"name":"b"}]"#).is_none());
    }

    fn metadata(text: &str) -> Metadata {
        DefinitionScan::default().metadata(text)
    }

    #[test]
    fn only_leading_skill_metadata_can_hide_a_command() {
        for yaml in [
            "name: prepare\nuser-invocable: false",
            "{name: prepare, user-invocable: false}",
            "# comment\n  name: prepare\n  'user-invocable' : false",
            "name: prepare # name\n\"user-invocable\": \"false\" # visibility",
            "name: prepare\nuser-invocable: # private\n  false # hidden",
        ] {
            let mut scan = DefinitionScan::default();
            let fields = scan.metadata(&format!("---\n{yaml}\n---\nBody"));
            assert!(!scan.incomplete, "{yaml}");
            assert_eq!(fields.name.as_deref(), Some("prepare"));
            assert_eq!(fields.user_invocable(), Some(false));
        }
        for text in [
            "---\nmetadata:\n  user-invocable: false\n---",
            "---\n  metadata:\n    user-invocable: false\n---",
            "# Example\n---\nuser-invocable: false\n---",
            "---\nuser-invocable: false\n",
            "---\nuser-invocable: true\n---",
        ] {
            assert_eq!(metadata(text).user_invocable(), None);
        }
        assert_eq!(
            metadata("---\ndescription: 'Use # tags'\n---")
                .description
                .as_deref(),
            Some("Use # tags")
        );
    }

    #[tokio::test]
    async fn long_front_matter_keeps_fields_within_the_read_limit() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("SKILL.md");
        let content = format!(
            "---\nname: model-only\nuser-invocable: false\ndescription: {}\n---\n",
            "x".repeat(HEADER_BYTES)
        );
        std::fs::write(&file, content).unwrap();
        let text = header(&file).await.unwrap();
        assert!(text.len() > HEADER_BYTES);
        assert_eq!(metadata(&text).name.as_deref(), Some("model-only"));
        assert_eq!(metadata(&text).user_invocable(), Some(false));
        for size in [HEADER_BYTES, MAX_FRONT_MATTER + 1] {
            let content = format!(
                "---\nname: late\ndescription: {}\nuser-invocable: false\n---\n",
                "x".repeat(size)
            );
            std::fs::write(&file, content).unwrap();
            let text = header(&file).await.unwrap();
            assert!(text.len() <= MAX_FRONT_MATTER + 1);
            assert_eq!(metadata(&text).name.as_deref(), Some("late"));
            assert_eq!(metadata(&text).user_invocable(), Some(false));
        }
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn agy_project_links_keep_one_shared_switch() {
        let dir = tempfile::tempdir().unwrap();
        let home = dir.path();
        let shared = home.join(".agents/skills/check");
        let project = home.join("project");
        let cwd = project.join("nested");
        std::fs::create_dir_all(project.join(".git")).unwrap();
        std::fs::create_dir_all(&shared).unwrap();
        let personal = home.join(".gemini/skills/check");
        std::fs::create_dir_all(&personal).unwrap();
        for (root, description) in [(&shared, "Checkout"), (&personal, "Personal")] {
            std::fs::write(
                root.join("SKILL.md"),
                format!("---\nname: check\ndescription: {description}\n---\n"),
            )
            .unwrap();
        }
        for (base, alias) in [(&project, "review"), (&cwd, "inspect")] {
            let root = base.join(".agent/skills");
            std::fs::create_dir_all(&root).unwrap();
            std::os::unix::fs::symlink(&shared, root.join(alias)).unwrap();
        }
        let (items, partial) = agy_files(Some(home), &cwd).await;
        assert!(!partial);
        assert_eq!(items.len(), 2);
        assert_eq!(items[0].name, items[1].name);
        assert_eq!(items[0].description, "Checkout");
        assert_eq!(items[1].description, "Personal");
        assert!(items[0].switchable && items[0].enabled);
        assert_eq!(items[0].id, "shared:check");
        assert_eq!(items[0].aliases.as_ref().unwrap(), &["review", "inspect"]);

        let off = home.join(".agents/skills-disabled/check");
        std::fs::create_dir_all(off.parent().unwrap()).unwrap();
        std::fs::rename(&shared, &off).unwrap();
        let (items, partial) = agy_files(Some(home), &cwd).await;
        assert!(!partial);
        assert_eq!(items.len(), 2);
        assert!(items[0].enabled && !items[1].enabled && items[1].switchable);
        std::os::unix::fs::symlink(
            home.join(".agents/skills/missing"),
            project.join(".agent/skills/broken"),
        )
        .unwrap();
        assert!(agy_files(Some(home), &cwd).await.1);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn agy_disabling_a_shared_alias_keeps_the_original_project_skill() {
        let dir = tempfile::tempdir().unwrap();
        let home = dir.path();
        let project = home.join("project");
        let local = project.join(".agent/skills/check");
        let disabled = home.join(".agents/skills-disabled");
        std::fs::create_dir_all(&local).unwrap();
        std::fs::create_dir_all(&disabled).unwrap();
        std::fs::write(local.join("SKILL.md"), "Test").unwrap();
        std::os::unix::fs::symlink(&local, disabled.join("check")).unwrap();
        let (items, partial) = agy_files(Some(home), &project).await;
        assert!(!partial);
        assert_eq!(items.len(), 2);
        assert!(items[0].enabled && !items[0].switchable);
        assert_eq!(items[0].source, "project");
        assert!(items[1].switchable && !items[1].enabled);
        assert_eq!(items[1].id, "shared:check");
    }

    #[tokio::test]
    async fn agy_scans_project_and_user_roots_in_native_priority_order() {
        let temp = tempfile::tempdir().unwrap();
        let home = temp.path();
        let repo = home.join("repo");
        let cwd = repo.join("sub");
        std::fs::create_dir_all(repo.join(".git")).unwrap();
        for (dir, name) in [
            (repo.join(".agent"), "top"),
            (cwd.join(".agents"), "nested"),
            (home.join(".gemini/antigravity-cli"), "cli"),
            (home.join(".gemini/config"), "personal"),
            (home.join(".gemini"), "fallback"),
        ] {
            let path = dir.join("skills").join(name);
            std::fs::create_dir_all(&path).unwrap();
            std::fs::write(path.join("SKILL.md"), "---\ndescription: Test\n---\n").unwrap();
        }
        #[cfg(unix)]
        std::os::unix::fs::symlink(repo.join(".agent"), repo.join(".agents")).unwrap();
        let (list, partial) = agy_files(Some(home), &cwd).await;
        assert!(!partial);
        assert_eq!(
            list.iter().map(|s| s.name.as_str()).collect::<Vec<_>>(),
            ["top", "nested", "cli", "personal", "fallback"]
        );
        assert_eq!(list[0].source, "project");
        assert_eq!(list[2].source, "user");
        let (local, partial) = agy_files(None, &cwd).await;
        assert!(partial);
        assert_eq!(local.len(), 2);
        std::fs::write(
            home.join(".gemini/skills/fallback/SKILL.md"),
            "---\nname: [\n---\n",
        )
        .unwrap();
        assert!(agy_files(Some(home), &cwd).await.1);
    }

    #[tokio::test]
    async fn unlinked_shared_skill_stays_switchable_but_is_not_a_claude_command() {
        let dir = tempfile::tempdir().unwrap();
        let shared = dir.path().join(".agents/skills/example");
        std::fs::create_dir_all(&shared).unwrap();
        std::fs::write(shared.join("SKILL.md"), "Example").unwrap();
        let shared = DefinitionScan::default().shared(dir.path()).await;
        let mut items = Vec::new();
        super::super::skills::include(Cli::Claude, &mut items, shared).await;
        assert_eq!(items.len(), 1);
        assert!(items[0].switchable && items[0].enabled);
        assert_eq!(items[0].user_invocable, Some(false));
    }

    #[tokio::test]
    async fn claude_finds_personal_skills_commands_and_checkout_skills_once() {
        let dir = tempfile::tempdir().unwrap();
        let config = dir.path().join("personal");
        let root = dir.path().join("work");
        let project = root.join(".claude");
        std::fs::create_dir_all(root.join(".git")).unwrap();
        std::fs::create_dir_all(root.join("src")).unwrap();
        for (folder, name) in [
            (&config, "global"),
            (&project, "global"),
            (&project, "local"),
        ] {
            let skill = folder.join("skills").join(name);
            std::fs::create_dir_all(&skill).unwrap();
            std::fs::write(skill.join("SKILL.md"), "Test").unwrap();
        }
        std::fs::write(
            config.join("skills/global/SKILL.md"),
            "---\nuser-invocable: false\n---\nTest",
        )
        .unwrap();
        std::fs::create_dir_all(config.join("commands/ui")).unwrap();
        std::fs::write(config.join("commands/ui/check.md"), "Test").unwrap();
        std::fs::write(config.join("commands/check.md"), "Test").unwrap();
        #[cfg(unix)]
        std::os::unix::fs::symlink(config.join("skills/global"), project.join("skills/linked"))
            .unwrap();
        let (items, partial) = claude_files(&config, &root.join("src")).await;
        assert!(!partial);
        assert_eq!(items[0].user_invocable, Some(false));
        #[cfg(unix)]
        assert_eq!(items[0].aliases.as_ref().unwrap(), &["linked"]);
        assert_eq!(items[1].user_invocable, None);
        let names: Vec<_> = items
            .iter()
            .map(|item| (item.name.as_str(), item.source.as_str()))
            .collect();
        assert_eq!(
            names,
            [
                ("global", "user"),
                ("local", "project"),
                ("check", "user"),
                ("ui:check", "user")
            ]
        );
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn personal_definitions_survive_shared_links_in_either_order() {
        for (alias, invocable) in [("a", true), ("z", false)] {
            let dir = tempfile::tempdir().unwrap();
            let config = dir.path().join(".claude");
            let shared = dir.path().join(".agents/skills").join(alias);
            let personal = config.join("skills/local");
            for (folder, allow) in [(&shared, !invocable), (&personal, invocable)] {
                std::fs::create_dir_all(folder).unwrap();
                std::fs::write(
                    folder.join("SKILL.md"),
                    format!("---\nname: prepare\nuser-invocable: {allow}\n---\n"),
                )
                .unwrap();
            }
            std::os::unix::fs::symlink(&shared, config.join("skills").join(alias)).unwrap();
            let (mut items, partial) = claude_files(&config, dir.path()).await;
            assert!(!partial);
            let mut scan = DefinitionScan::default();
            let shared = scan.shared(dir.path()).await;
            super::super::skills::include(Cli::Claude, &mut items, shared).await;
            assert_eq!(items.len(), 2);
            assert_eq!(items[0].source, "user");
            assert_eq!(items[0].user_invocable.unwrap_or(true), invocable);
            assert!(items[1].switchable && items[1].enabled);
            assert_eq!(items[1].user_invocable.unwrap_or(true), !invocable);
        }
    }

    #[tokio::test]
    async fn shadowed_skill_alias_keeps_its_own_invocation_rule() {
        let dir = tempfile::tempdir().unwrap();
        let config = dir.path().join("personal");
        let personal = config.join("skills/prepare");
        let project = dir.path().join(".claude/skills/deploy");
        std::fs::create_dir_all(&personal).unwrap();
        std::fs::create_dir_all(&project).unwrap();
        std::fs::write(personal.join("SKILL.md"), "Test").unwrap();
        std::fs::write(
            project.join("SKILL.md"),
            "---\nname: prepare\nuser-invocable: false\n---\n",
        )
        .unwrap();
        let (items, partial) = claude_files(&config, dir.path()).await;
        assert!(!partial);
        assert_eq!(items.len(), 2);
        assert_eq!(items[0].name, "prepare");
        assert_eq!(items[0].user_invocable, None);
        assert_eq!(items[1].aliases.as_ref().unwrap(), &["deploy"]);
        assert_eq!(items[1].user_invocable, Some(false));
        assert!(!items[1].enabled);
        let mut scan = DefinitionScan::default();
        let shared = scan.skills(&config.join("skills"), "shared", true).await;
        let mut resolved = items;
        crate::agent::skills::include(Cli::Claude, &mut resolved, shared).await;
        assert_eq!(resolved.len(), 2);
        assert!(!resolved[0].enabled);
        assert!(resolved[1].enabled && resolved[1].switchable);
        assert_eq!(resolved[1].id, "shared:prepare");
    }

    #[tokio::test]
    async fn non_git_directories_do_not_inherit_another_profile() {
        let home = tempfile::tempdir_in(std::env::temp_dir()).unwrap();
        let cwd = home.path().join("work");
        for (root, name) in [(home.path(), "other"), (cwd.as_path(), "local")] {
            let commands = root.join(".claude/commands");
            std::fs::create_dir_all(&commands).unwrap();
            std::fs::write(commands.join(format!("{name}.md")), "Test").unwrap();
        }
        let (items, partial) = claude_files(&home.path().join("custom"), &cwd).await;
        assert!(!partial);
        assert_eq!(items.len(), 1);
        assert_eq!(items[0].name, "local");
    }
}

//! Native command names are data for the composer. They never identify
//! programs to execute or actions to take on a device.
use std::collections::HashSet;
use std::sync::Arc;

use serde_json::Value;
use weft_proto::SlashCommand;

use super::clip;

fn valid(name: &str) -> bool {
    !name.is_empty()
        && !name.starts_with("__")
        && name.chars().take(97).count() <= 96
        && name
            .chars()
            .all(|c| c.is_alphanumeric() || "-_.:~".contains(c))
}

pub(super) fn parse(text: &str) -> Option<(&str, &str)> {
    let command = text.trim().strip_prefix('/')?;
    let (name, args) = command
        .split_once(char::is_whitespace)
        .unwrap_or((command, ""));
    valid(name).then(|| (name, args.trim()))
}

#[test]
fn command_names_match_composer_character_limits() {
    let name = format!("~{}", "编".repeat(95));
    assert_eq!(
        parse(&format!("/{name} task")),
        Some((name.as_str(), "task"))
    );
    assert_eq!(parse(&format!("/{name}多")), None);
}

/// Claude can return descriptions and aliases before the system message
/// that names terminal-only commands. Publish only after that message.
#[derive(Default)]
pub(super) struct Menu {
    entries: Option<Vec<Entry>>,
    terminal: Option<HashSet<String>>,
}

struct Entry {
    name: String,
    description: String,
    aliases: Vec<String>,
}

fn names(list: &Value, limit: usize) -> impl Iterator<Item = &str> {
    list.as_array()
        .into_iter()
        .flatten()
        .take(limit)
        .filter_map(Value::as_str)
        .map(|s| s.trim_start_matches('/'))
        .filter(|s| valid(s))
}

fn entries(list: &Value) -> Vec<Entry> {
    list.as_array()
        .into_iter()
        .flatten()
        .take(256)
        .filter_map(|item| {
            let name = item
                .as_str()
                .or_else(|| item["name"].as_str())?
                .trim_start_matches('/');
            if !valid(name) {
                return None;
            }
            let hint = item["argumentHint"]
                .as_str()
                .or_else(|| item["input"]["hint"].as_str());
            let detail = [hint, item["description"].as_str()]
                .into_iter()
                .flatten()
                .map(|s| clip(s, 128))
                .collect::<Vec<_>>()
                .join(" ");
            Some(Entry {
                name: name.to_owned(),
                description: clip(detail.trim(), 144),
                aliases: names(&item["aliases"], 8).map(str::to_owned).collect(),
            })
        })
        .collect()
}

pub struct Commands {
    pub available: Arc<Vec<SlashCommand>>,
    terminal: HashSet<String>,
}

impl Commands {
    pub(super) fn terminal_only(&self, name: &str) -> bool {
        self.terminal.contains(name)
    }
}

fn choices(entries: &[Entry], terminal: &HashSet<String>) -> Commands {
    // Real commands take priority over aliases. A terminal command's
    // aliases are unavailable too, even when listed without a leading '/'.
    let mut seen = HashSet::new();
    let mut menu = Vec::new();
    let mut budget = 12_000;
    let available = entries.iter().filter(|e| !terminal.contains(&e.name));
    let primary = available.clone().map(|e| (&e.name, e));
    let aliases = available.flat_map(|e| e.aliases.iter().map(move |name| (name, e)));
    for (name, entry) in primary.chain(aliases) {
        if terminal.contains(name) || !seen.insert(name) {
            continue;
        }
        let alias_of = (name != &entry.name).then(|| format!("/{}", entry.name));
        let bytes = name.len()
            + entry.description.len()
            + 32
            + alias_of.as_ref().map_or(0, |s| s.len() + 14);
        if bytes > budget || menu.len() == 256 {
            break;
        }
        budget -= bytes;
        menu.push(SlashCommand {
            label: format!("/{name}"),
            description: entry.description.clone(),
            alias_of,
        });
    }
    let mut blocked = terminal.clone();
    for entry in entries.iter().filter(|e| terminal.contains(&e.name)) {
        blocked.extend(entry.aliases.iter().filter(|a| !seen.contains(a)).cloned());
    }
    Commands {
        available: Arc::new(menu),
        terminal: blocked,
    }
}

pub(super) fn acp(list: &Value) -> Commands {
    choices(&entries(list), &HashSet::new())
}

impl Menu {
    pub(super) fn init(&mut self, message: &Value) -> Commands {
        let terminal = names(&message["terminal_slash_commands"], 256)
            .map(str::to_owned)
            .collect();
        let list = self
            .entries
            .get_or_insert_with(|| entries(&message["slash_commands"]));
        choices(list, self.terminal.insert(terminal))
    }

    pub(super) fn replace(&mut self, list: &Value) -> Option<Commands> {
        let items = self.entries.insert(entries(list));
        Some(choices(items, self.terminal.as_ref()?))
    }
}

#[test]
fn command_aliases_retain_their_source_but_cannot_replace_a_primary_name() {
    let list = serde_json::json!([{"name":"prepare","aliases":["prep","check"]},"check"]);
    let menu = acp(&list);
    let labels: Vec<_> = menu
        .available
        .iter()
        .map(|item| (item.label.as_str(), item.alias_of.as_deref()))
        .collect();
    assert_eq!(
        labels,
        [
            ("/prepare", None),
            ("/check", None),
            ("/prep", Some("/prepare"))
        ]
    );
}

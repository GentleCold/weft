//! The conversations a CLI keeps on this machine by itself, begun in a
//! terminal or by another program: which there are for a directory, and
//! one of them as session items. Claude Code writes each as a file of JSON
//! lines; Codex is asked through its app-server (`codex.rs`). Antigravity's
//! are not read.

use std::collections::{HashMap, HashSet};
use std::io::{BufRead, BufReader};
use std::path::{Path, PathBuf};
use std::time::UNIX_EPOCH;

use serde::Deserialize;
use serde_json::Value;
use weft_proto::{Cli, CliSession, ItemBody, NoticeLevel, ToolStatus};

use super::{acp, claude, clip, codex, questions, Launch, Origin};

/// How many conversations are listed, the newest.
pub const LISTED: usize = 100;
/// A conversation is listed under the first line of its first message, cut
/// to this many characters.
const TITLE_MAX: usize = 80;
/// How far into a file its first message is looked for.
const HEAD_LIMIT: u64 = 4 * 1024 * 1024;

/// One item of a conversation as a CLI kept it.
pub struct Kept {
    /// When it began, in milliseconds since the Unix epoch; 0 when the CLI
    /// did not say.
    pub at: u64,
    pub body: ItemBody,
    /// For a message of the user, where the conversation stood before it,
    /// when that can be told: what going back to the message starts from.
    pub point: Option<Option<Origin>>,
}

impl Kept {
    pub(super) fn new(at: u64, body: ItemBody, point: Option<Option<Origin>>) -> Self {
        Self { at, body, point }
    }
}

/// A conversation as a CLI kept it.
pub struct Conversation {
    pub cwd: PathBuf,
    pub items: Vec<Kept>,
    /// Where it ends, by the CLI's name for that (see `Origin::at`).
    pub end: Option<String>,
}

/// The conversations the launch's CLI keeps for the launch's directory,
/// the newest first, without those in `skip`; and whether there are older
/// ones than are listed.
pub async fn list(
    launch: &Launch,
    skip: HashSet<String>,
    text: String,
) -> Result<(Vec<CliSession>, bool), String> {
    match launch.cli {
        Cli::Claude => {
            let dir = claude::config_dir(launch).join("projects");
            tokio::task::spawn_blocking(move || claude_list(&dir, &skip, &text.to_lowercase()))
                .await
                .map_err(|_| "the list was not finished".to_string())
        }
        Cli::Codex => codex::threads(launch, &skip, &text)
            .await
            .map_err(|error| format!("{error:#}")),
        Cli::Agy => acp::sessions(launch, &skip, &text)
            .await
            .map_err(|error| format!("{error:#}")),
    }
}

/// The conversation `id` of the launch's CLI, as session items.
pub async fn read(launch: &Launch, id: &str) -> Result<Conversation, String> {
    // The name becomes a file's: nothing in it may lead elsewhere.
    let plain = |c: char| c.is_ascii_alphanumeric() || c == '-' || c == '_';
    if id.is_empty() || !id.chars().all(plain) {
        return Err("there is no such conversation".to_string());
    }
    let read = match launch.cli {
        Cli::Claude => {
            let root = claude::config_dir(launch).join("projects");
            let id = id.to_string();
            tokio::task::spawn_blocking(move || {
                let path = project_dirs(&root)
                    .map(|dir| dir.join(format!("{id}.jsonl")))
                    .find(|path| path.is_file())
                    .ok_or("conversation not found")?;
                let (_, cwd) = claude_title(&path).ok_or("no conversation found")?;
                claude_read(&path, &id, Path::new(&cwd))
            })
            .await
            .map_err(|_| "the conversation was not read to its end".to_string())?
        }
        Cli::Codex => codex::thread(launch, id)
            .await
            .map_err(|error| format!("{error:#}")),
        Cli::Agy => acp::read(launch, id)
            .await
            .map_err(|error| format!("{error:#}")),
    }?;
    if read.items.is_empty() {
        return Err("there is nothing in this conversation".to_string());
    }
    Ok(read)
}

/// The first line of `text` as the title of a conversation.
pub(super) fn title_of(text: &str) -> String {
    let line = text.lines().map(str::trim).find(|line| !line.is_empty());
    clip(line.unwrap_or(""), TITLE_MAX)
}

fn project_dirs(root: &Path) -> impl Iterator<Item = PathBuf> {
    std::fs::read_dir(root)
        .into_iter()
        .flatten()
        .flatten()
        .filter(|entry| entry.file_type().is_ok_and(|kind| kind.is_dir()))
        .map(|entry| entry.path())
}

fn claude_list(dir: &Path, skip: &HashSet<String>, text: &str) -> (Vec<CliSession>, bool) {
    let mut files: Vec<(u64, String, PathBuf)> = project_dirs(dir)
        .flat_map(|path| std::fs::read_dir(path).into_iter().flatten().flatten())
        .filter_map(|entry| {
            let path = entry.path();
            let id = path.file_stem()?.to_str()?.to_string();
            if path.extension()? != "jsonl" || skip.contains(&id) {
                return None;
            }
            let changed = entry.metadata().ok()?.modified().ok()?;
            let at = changed.duration_since(UNIX_EPOCH).ok()?.as_millis() as u64;
            Some((at, id, path))
        })
        .collect();
    files.sort_by_key(|file| std::cmp::Reverse(file.0));
    let mut sessions = Vec::new();
    for (at, id, path) in files {
        if sessions.len() == LISTED {
            return (sessions, true);
        }
        // A file without a message of the user is no conversation yet.
        if let Some((title, cwd)) = claude_title(&path) {
            if !text.is_empty() && !format!("{title} {cwd}").to_lowercase().contains(text) {
                continue;
            }
            sessions.push(CliSession { id, title, cwd, at });
        }
    }
    (sessions, false)
}

/// What the user said first in the conversation kept at `path`.
fn claude_title(path: &Path) -> Option<(String, String)> {
    let file = std::fs::File::open(path).ok()?;
    let mut read = 0;
    for line in BufReader::new(file).lines() {
        let line = line.ok()?;
        read += line.len() as u64;
        // Most lines are something else, and some of those are long.
        if line.contains(r#""type":"user""#) {
            let Ok(entry) = serde_json::from_str::<Value>(&line) else {
                continue;
            };
            if entry["isSidechain"] != true {
                if let Some(text) = said(&entry) {
                    return Some((
                        title_of(&text),
                        entry["cwd"].as_str().unwrap_or_default().to_string(),
                    ));
                }
            }
        }
        if read > HEAD_LIMIT {
            break;
        }
    }
    None
}

/// What every line of Claude Code's files that belongs to the conversation
/// begins with.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Head {
    #[serde(rename = "type")]
    kind: Option<String>,
    uuid: Option<String>,
    parent_uuid: Option<String>,
    #[serde(default)]
    is_sidechain: bool,
}

struct Line {
    /// The line before it in its conversation. A file holds a tree: going
    /// back to an earlier message starts another branch.
    parent: Option<String>,
    /// The whole line, where it may become an item.
    entry: Option<Value>,
}

/// Reads the conversation kept at `path` as it stands at its end: the
/// branch its last line is on. Blocking.
fn claude_read(path: &Path, session: &str, cwd: &Path) -> Result<Conversation, String> {
    let file = std::fs::File::open(path).map_err(|_| "there is no such conversation")?;
    let mut lines: Vec<Line> = Vec::new();
    let mut by_uuid: HashMap<String, usize> = HashMap::new();
    for line in BufReader::new(file).lines() {
        let line = line.map_err(|error| format!("cannot read the conversation: {error}"))?;
        let Ok(head) = serde_json::from_str::<Head>(&line) else {
            continue;
        };
        // What a sub-agent did stays inside its tool card.
        let (Some(uuid), false) = (head.uuid, head.is_sidechain) else {
            continue;
        };
        let shown = matches!(head.kind.as_deref(), Some("user" | "assistant" | "system"));
        by_uuid.insert(uuid, lines.len());
        lines.push(Line {
            parent: head.parent_uuid,
            entry: shown.then(|| serde_json::from_str(&line).ok()).flatten(),
        });
    }
    let on_branch = branch(&lines, &by_uuid);
    let parent_on_branch = |line: &Line| {
        let parent = line.parent.as_ref().and_then(|uuid| by_uuid.get(uuid));
        parent.is_some_and(|at| on_branch.contains(at))
    };

    let mut items: Vec<Kept> = Vec::new();
    // The items of the tool calls and questions, by Claude's ids for them.
    let mut calls: HashMap<String, usize> = HashMap::new();
    // The last message of the agent, which a copy can be cut after. Where
    // the context was compacted the count begins anew.
    let mut last: Option<String> = None;
    let mut compacted = false;
    for (at, line) in lines.iter().enumerate() {
        let Some(entry) = &line.entry else { continue };
        let when = entry["timestamp"].as_str().map_or(0, stamp);
        let blocks = entry["message"]["content"].as_array();
        let results = blocks
            .into_iter()
            .flatten()
            .filter(|block| block["type"] == "tool_result");
        match entry["type"].as_str().unwrap_or("") {
            // The results of calls made side by side hang off their calls,
            // not off one another.
            "user" if on_branch.contains(&at) || parent_on_branch(line) => {
                for block in results {
                    let id = block["tool_use_id"].as_str().unwrap_or("");
                    let Some(&held) = calls.get(id) else { continue };
                    let result = &entry["toolUseResult"];
                    match &mut items[held].body {
                        ItemBody::Question { questions, answers } => {
                            let given = |asked: &weft_proto::Question| {
                                result["answers"][asked.text.as_str()].as_str()
                            };
                            let given: Option<Vec<String>> = questions
                                .iter()
                                .map(|asked| given(asked).map(str::to_string))
                                .collect();
                            *answers = Some(given.unwrap_or_default());
                        }
                        body => claude::Outcome::of(block, result, cwd).settle(body),
                    }
                }
                if !on_branch.contains(&at) {
                    continue;
                }
                if let Some(text) = said(entry) {
                    let point = match (&last, compacted) {
                        (Some(uuid), _) => Some(Some(Origin {
                            session: session.to_string(),
                            at: Some(uuid.clone()),
                        })),
                        (None, false) => Some(None),
                        (None, true) => None,
                    };
                    let attachments = Vec::new();
                    let body = ItemBody::User { text, attachments };
                    items.push(Kept::new(when, body, point));
                }
            }
            "assistant" if on_branch.contains(&at) => {
                last = entry["uuid"].as_str().map(str::to_string);
                let failed = entry["isApiErrorMessage"] == true;
                for block in blocks.into_iter().flatten() {
                    let text = block["text"].as_str().unwrap_or("").to_string();
                    let done = true;
                    let body = match block["type"].as_str().unwrap_or("") {
                        "text" if text.trim().is_empty() => continue,
                        "text" if failed => ItemBody::Notice {
                            level: NoticeLevel::Error,
                            text,
                        },
                        "text" => ItemBody::Agent { text, done },
                        "thinking" => match block["thinking"].as_str() {
                            Some(text) if !text.trim().is_empty() => ItemBody::Thought {
                                text: text.to_string(),
                                done,
                            },
                            _ => continue,
                        },
                        "tool_use" => {
                            claude::tool_body(block, cwd).unwrap_or_else(|| ItemBody::Question {
                                questions: questions(&block["input"]),
                                answers: None,
                            })
                        }
                        _ => continue,
                    };
                    if let ("tool_use", Some(id)) =
                        (block["type"].as_str().unwrap_or(""), block["id"].as_str())
                    {
                        calls.insert(id.to_string(), items.len());
                    }
                    items.push(Kept::new(when, body, None));
                }
            }
            "system" if on_branch.contains(&at) && entry["subtype"] == "compact_boundary" => {
                let tokens = |key: &str| entry["compactMetadata"][key].as_u64().unwrap_or(0);
                let text = format!(
                    "Context compacted: {} → {} tokens",
                    tokens("preTokens"),
                    tokens("postTokens")
                );
                let level = NoticeLevel::Info;
                items.push(Kept::new(when, ItemBody::Notice { level, text }, None));
                (last, compacted) = (None, true);
            }
            _ => {}
        }
    }
    // What was cut off in the middle never ended.
    for item in &mut items {
        match &mut item.body {
            ItemBody::Tool { status, .. } if *status == ToolStatus::Running => {
                *status = ToolStatus::Failed;
            }
            ItemBody::Question { answers, .. } if answers.is_none() => *answers = Some(Vec::new()),
            _ => {}
        }
    }
    Ok(Conversation {
        cwd: cwd.to_owned(),
        items,
        end: last,
    })
}

/// The lines of the branch the last line is on. Where the context was
/// compacted the branch begins anew; what was said until then is the
/// branch of the line before.
fn branch(lines: &[Line], by_uuid: &HashMap<String, usize>) -> HashSet<usize> {
    let mut on_branch = HashSet::new();
    let mut next = lines.len().checked_sub(1);
    while let Some(at) = next {
        if !on_branch.insert(at) {
            break;
        }
        let parent = lines[at].parent.as_ref().and_then(|uuid| by_uuid.get(uuid));
        let compacted = lines[at]
            .entry
            .as_ref()
            .is_some_and(|entry| entry["subtype"] == "compact_boundary");
        next = match parent {
            Some(&parent) => Some(parent),
            None if compacted => at.checked_sub(1),
            None => None,
        };
    }
    on_branch
}

/// What the user said in a line of Claude Code's files, if the line is a
/// message of the user: not the result of a tool, not what Claude Code
/// itself put there.
fn said(entry: &Value) -> Option<String> {
    let hidden = ["isMeta", "isCompactSummary", "isVisibleInTranscriptOnly"];
    if entry["type"] != "user" || hidden.iter().any(|key| entry[key] == true) {
        return None;
    }
    let text = match &entry["message"]["content"] {
        Value::String(text) => text.trim().to_string(),
        Value::Array(blocks) => {
            if blocks.iter().any(|block| block["type"] == "tool_result") {
                return None;
            }
            let texts: Vec<&str> = blocks
                .iter()
                .filter_map(|block| block["text"].as_str())
                .collect();
            let text = texts.join("\n").trim().to_string();
            let pictured = blocks.iter().any(|block| block["type"] == "image");
            if text.is_empty() && pictured {
                "[picture]".to_string()
            } else {
                text
            }
        }
        _ => return None,
    };
    // A slash command is kept as tags around its name and what followed.
    if let Some(name) = tagged(&text, "command-name") {
        let rest = tagged(&text, "command-args").unwrap_or_default();
        return Some(format!("{name} {rest}").trim().to_string());
    }
    let own = [
        "<local-command-",
        "<bash-",
        "<task-notification>",
        "[Request interrupted",
    ];
    let typed = !text.is_empty() && !own.iter().any(|mark| text.starts_with(mark));
    typed.then_some(text)
}

/// What stands between `<tag>` and `</tag>` in `text`.
fn tagged(text: &str, tag: &str) -> Option<String> {
    let (open, close) = (format!("<{tag}>"), format!("</{tag}>"));
    let from = text.find(&open)? + open.len();
    let len = text[from..].find(&close)?;
    Some(text[from..from + len].trim().to_string())
}

/// A time as Claude Code writes it, `2026-01-31T12:34:56.789Z`, in
/// milliseconds since the Unix epoch; 0 for anything else.
pub(super) fn stamp(text: &str) -> u64 {
    let number = |from: usize, to: usize| text.get(from..to)?.parse::<u64>().ok();
    let parsed = || {
        let (year, month, day) = (number(0, 4)?, number(5, 7)?, number(8, 10)?);
        let (hour, minute, second) = (number(11, 13)?, number(14, 16)?, number(17, 19)?);
        let millis = number(20, 23).unwrap_or(0);
        if !(1970..=9999).contains(&year) || !(1..=12).contains(&month) {
            return None;
        }
        // Days since the epoch, counting years from March so the leap day
        // comes last.
        let years = if month <= 2 { year - 1 } else { year };
        let (era, of_era) = (years / 400, years % 400);
        let of_year = (153 * ((month + 9) % 12) + 2) / 5 + day - 1;
        let days = era * 146_097 + of_era * 365 + of_era / 4 - of_era / 100 + of_year - 719_468;
        Some((((days * 24 + hour) * 60 + minute) * 60 + second) * 1000 + millis)
    };
    parsed().unwrap_or(0)
}

//! The conversations a CLI keeps on this machine by itself, begun in a
//! terminal or by another program: which there are for a directory, and
//! one of them as session items. Claude Code writes each as a file of JSON
//! lines; Codex is asked through its app-server (`codex.rs`). Antigravity replays ACP updates.

use std::collections::{HashMap, HashSet};
use std::io::{BufRead, BufReader, Read};
use std::path::{Path, PathBuf};
use std::time::UNIX_EPOCH;

use serde_json::Value;
use weft_proto::{Cli, CliSession, ItemBody, NoticeLevel, ToolStatus};

use super::{acp, claude, clip, codex, questions, Launch, Origin};
use crate::workspace::open_regular;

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
    pub parent: Option<usize>,
    pub body: ItemBody,
    /// For a message of the user, where the conversation stood before it,
    /// when that can be told: what going back to the message starts from.
    pub point: Option<Option<Origin>>,
}

impl Kept {
    pub(super) fn new(at: u64, body: ItemBody, point: Option<Option<Origin>>) -> Self {
        Self {
            at,
            parent: None,
            body,
            point,
        }
    }
}

/// Importing never gives the session a mutable reference to the original.
pub struct Conversation {
    pub items: Vec<Kept>,
    pub continuation: Continuation,
}

pub enum Continuation {
    /// The CLI can fork at this precise point when the user next writes.
    Bounded {
        session: String,
        at: String,
    },
    /// A verified independent database, already copied by the CLI.
    Owned {
        session: String,
        mark: Option<String>,
        checkpoint: String,
    },
    Transcript,
}

/// The conversations the launch's CLI keeps on this machine,
/// the newest first, and whether there are older
/// ones than are listed.
pub async fn list(launch: &Launch, text: String) -> Result<(Vec<CliSession>, bool), String> {
    match launch.cli {
        Cli::Claude => {
            let dir = claude::config_dir(launch).join("projects");
            tokio::task::spawn_blocking(move || claude_list(&dir, &text.to_lowercase()))
                .await
                .map_err(|_| "the list was not finished".to_string())
        }
        Cli::Codex => codex::threads(launch, &text)
            .await
            .map_err(|error| format!("{error:#}")),
        Cli::Agy => acp::sessions(launch, &text)
            .await
            .map_err(|error| format!("{error:#}")),
    }
}

fn claude_path(root: &Path, id: &str) -> Result<PathBuf, String> {
    if id.is_empty()
        || !id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
    {
        return Err("there is no such conversation".into());
    }
    let mut matches = project_dirs(root)
        .map(|dir| dir.join(format!("{id}.jsonl")))
        .filter(|path| path.symlink_metadata().is_ok_and(|meta| meta.is_file()));
    let path = matches.next().ok_or("conversation not found")?;
    if matches.next().is_some() {
        return Err("ambiguous Claude conversation".into());
    }
    Ok(path.strip_prefix(root).unwrap().to_owned())
}

pub(crate) async fn verify_claude_resume(launch: &Launch, point: &Origin) -> Result<(), String> {
    let at = point.at.as_deref().ok_or("No checkpoint is available.")?;
    verify_claude(launch, &point.session, at, true).await
}

pub(super) async fn verify_claude(
    launch: &Launch,
    session: &str,
    at: &str,
    resume: bool,
) -> Result<(), String> {
    let root = claude::config_dir(launch).join("projects");
    let (session, at) = (session.to_owned(), at.to_owned());
    tokio::task::spawn_blocking(move || {
        let file =
            open_regular(&root, &claude_path(&root, &session)?).map_err(|e| e.to_string())?;
        let matches = if resume {
            super::history::ClaudeLog::import(file, |_| {}).map(|log| log.resumes_at(&at))
        } else {
            super::history::ClaudeLog::read(file, false).map(|log| log.has(&at))
        };
        if matches.map_err(|e| e.to_string())? {
            Ok(())
        } else if resume {
            Err("Claude history no longer ends at this checkpoint. Use /new to start a fresh context.".into())
        } else {
            Err("Claude Code no longer has this checkpoint.".into())
        }
    })
    .await
    .map_err(|_| "Could not read the Claude conversation.")?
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
                let path = claude_path(&root, &id)?;
                let file = open_regular(&root, &path).map_err(|e| e.to_string())?;
                claude_read(file, &id)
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

fn claude_list(dir: &Path, text: &str) -> (Vec<CliSession>, bool) {
    let mut files: Vec<(u64, String, PathBuf)> = project_dirs(dir)
        .flat_map(|path| std::fs::read_dir(path).into_iter().flatten().flatten())
        .filter_map(|entry| {
            let path = entry.path();
            let id = path.file_stem()?.to_str()?.to_string();
            if path.extension()? != "jsonl" || !entry.file_type().ok()?.is_file() {
                return None;
            }
            let changed = entry.metadata().ok()?.modified().ok()?;
            let at = changed.duration_since(UNIX_EPOCH).ok()?.as_millis() as u64;
            Some((at, id, path.strip_prefix(dir).ok()?.to_owned()))
        })
        .collect();
    files.sort_by_key(|file| std::cmp::Reverse(file.0));
    let mut sessions = Vec::new();
    for (at, id, path) in files {
        if sessions.len() == LISTED {
            return (sessions, true);
        }
        // A file without a message of the user is no conversation yet.
        if let Some((title, cwd)) = claude_title(dir, &path) {
            if !text.is_empty() && !format!("{title} {cwd}").to_lowercase().contains(text) {
                continue;
            }
            sessions.push(CliSession { id, title, cwd, at });
        }
    }
    (sessions, false)
}

/// What the user said first in the conversation kept at `path`.
fn claude_title(root: &Path, path: &Path) -> Option<(String, String)> {
    let file = open_regular(root, path).ok()?;
    for line in BufReader::new(file.take(HEAD_LIMIT)).lines() {
        let line = line.ok()?;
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
    }
    None
}

/// Import only the current branch and its resolved tool results.
fn claude_read(file: std::fs::File, session: &str) -> Result<Conversation, String> {
    let mut lines = Vec::new();
    let log = super::history::ClaudeLog::import(file, |row| lines.push(row))
        .map_err(|error| format!("cannot read the conversation: {error}"))?;
    let on_branch = log.visible(&lines);
    let cwd = Path::new(
        lines
            .iter()
            .zip(&on_branch)
            .filter(|(_, keep)| **keep)
            .find_map(|(row, _)| row["cwd"].as_str())
            .unwrap_or_default(),
    );

    let mut items: Vec<Kept> = Vec::new();
    // The items of the tool calls and questions, by Claude's ids for them.
    let mut calls: HashMap<String, usize> = HashMap::new();
    // Each assistant boundary can begin at most one rewind. A second
    // prompt with no intervening answer has no separate native checkpoint.
    let mut before: Option<Option<String>> = Some(None);
    for (entry, visible) in lines.iter().zip(on_branch) {
        if !visible {
            continue;
        }
        let when = entry["timestamp"].as_str().map_or(0, stamp);
        let blocks = entry["message"]["content"].as_array();
        let results = blocks
            .into_iter()
            .flatten()
            .filter(|block| block["type"] == "tool_result");
        match entry["type"].as_str().unwrap_or("") {
            "user" => {
                for block in results {
                    let id = block["tool_use_id"].as_str().unwrap_or("");
                    let Some(&held) = calls.get(id) else { continue };
                    let result = &entry["toolUseResult"];
                    match &mut items[held].body {
                        ItemBody::Question {
                            questions, answers, ..
                        } => {
                            // Claude keys all answers by question text, including
                            // repeated keys whose privacy flags disagree.
                            let private: HashSet<_> = questions
                                .iter()
                                .filter(|q| q.secret)
                                .map(|q| q.text.clone())
                                .chain(
                                    super::questions(result)
                                        .into_iter()
                                        .filter(|q| q.secret)
                                        .map(|q| q.text),
                                )
                                .collect();
                            let all = super::secret(result) || private.contains("");
                            for q in questions.iter_mut() {
                                q.secret |= all || private.contains(&q.text);
                            }
                            let given: Option<Vec<String>> = questions
                                .iter()
                                .map(|q| {
                                    result["answers"][&q.text]
                                        .as_str()
                                        .map(|s| if q.secret { "••••" } else { s }.to_owned())
                                })
                                .collect();
                            *answers = Some(given.unwrap_or_default());
                        }
                        body => claude::Outcome::of(block, result, cwd).settle(body),
                    }
                }
                if let Some(text) = said(entry) {
                    let point = before.take().map(|at| {
                        at.map(|uuid| Origin {
                            session: session.to_owned(),
                            at: Some(uuid),
                        })
                    });
                    let attachments = Vec::new();
                    let body = ItemBody::User {
                        text,
                        attachments,
                        route: None,
                        references: None,
                        reply_to: None,
                        active: false,
                        stats: None,
                    };
                    items.push(Kept::new(when, body, point));
                }
            }
            "assistant" => {
                before = entry["uuid"]
                    .as_str()
                    .filter(|id| log.has(id))
                    .map(|id| Some(id.to_owned()));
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
                                delivery: Default::default(),
                                prompt: String::new(),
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
            "system" if entry["subtype"] == "compact_boundary" => {
                items.push(Kept::new(
                    when,
                    claude::boundary(&entry["compactMetadata"]),
                    None,
                ));
                before = None;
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
    let end = before
        .flatten()
        .ok_or("Wait for a Claude reply before importing.")?;
    Ok(Conversation {
        items,
        continuation: Continuation::Bounded {
            session: session.to_owned(),
            at: end,
        },
    })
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
            } else if text.is_empty() && blocks.iter().any(|block| block["type"] == "document") {
                "[attachment]".to_string()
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

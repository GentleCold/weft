//! Finding text on this machine: in what was written in its sessions (the
//! store asks `Needle` of every message), and in the files of a session's
//! working directory. Case does not count in either.

use std::ops::Range;
use std::path::Path;
use std::process::Stdio;
use std::time::{Duration, Instant};

use tokio::io::{AsyncBufReadExt, AsyncReadExt, BufReader};
use tokio::process::Command;
use weft_proto::{LineHit, Reply};

use crate::workspace;

/// How many messages a search of the sessions names.
pub const MESSAGE_HITS: usize = 100;
/// How many lines, and how many files by name, a search of a directory names.
const LINE_HITS: usize = 200;
const FILE_HITS: usize = 40;
/// A longer line is shown as the part around what was found.
const LINE_SHOWN: usize = 240;
/// What an excerpt keeps before and after what was found, in characters.
const BEFORE: usize = 40;
const AFTER: usize = 120;
const SEARCH_LIMIT: Duration = Duration::from_secs(10);
/// Without git to say what belongs to a project: files larger than this
/// are not read, and these directories not entered.
const READ_LIMIT: u64 = 1024 * 1024;
const WALK_LIMIT: Duration = Duration::from_secs(5);
const SKIPPED: [&str; 7] = [
    "node_modules",
    "target",
    "dist",
    "build",
    "__pycache__",
    "venv",
    "vendor",
];

/// What is searched for, ready to be compared whatever its case.
#[derive(Clone)]
pub struct Needle {
    folded: String,
}

impl Needle {
    /// `None` for less than two characters: that would find everything.
    pub fn new(text: &str) -> Option<Self> {
        let text = text.trim();
        (text.chars().count() >= 2).then(|| Self { folded: fold(text) })
    }

    /// A pattern for SQLite's `LIKE` (escaped with `!`) that every message
    /// holding the needle matches as it is stored, in JSON, so the store
    /// reads the few rows that can hold it and not all of them. `LIKE`
    /// ignores the case of ASCII letters only: any other letter that comes
    /// in two cases is left open.
    pub fn like(&self) -> String {
        let mut pattern = String::from("%");
        for c in self.folded.chars() {
            if !c.is_ascii() && (c.is_lowercase() || c.is_uppercase()) {
                pattern.push('_');
                continue;
            }
            // As JSON writes it, without the quotes around it.
            let written = serde_json::to_string(&c.to_string()).unwrap_or_default();
            let inside = written
                .get(1..written.len().saturating_sub(1))
                .unwrap_or("");
            for c in inside.chars() {
                if matches!(c, '!' | '%' | '_') {
                    pattern.push('!');
                }
                pattern.push(c);
            }
        }
        pattern.push('%');
        pattern
    }

    /// Where it first stands in `text`, in bytes.
    pub fn find(&self, text: &str) -> Option<Range<usize>> {
        let folded = fold(text);
        let at = folded.find(&self.folded)?;
        if text.is_ascii() {
            return Some(at..at + self.folded.len());
        }
        // Folding keeps the count of characters, not of bytes.
        let start = folded[..at].chars().count();
        let len = self.folded.chars().count();
        let mut bounds = text
            .char_indices()
            .map(|(byte, _)| byte)
            .chain([text.len()]);
        let from = bounds.nth(start)?;
        let to = if len == 0 { from } else { bounds.nth(len - 1)? };
        Some(from..to)
    }

    /// The part of `text` around the first place it stands, on one line.
    pub fn excerpt(&self, text: &str) -> Option<String> {
        let found = self.find(text)?;
        let start = text[..found.start]
            .char_indices()
            .rev()
            .nth(BEFORE - 1)
            .map_or(0, |(byte, _)| byte);
        let end = text[found.end..]
            .char_indices()
            .nth(AFTER)
            .map_or(text.len(), |(byte, _)| found.end + byte);
        let words: Vec<&str> = text[start..end].split_whitespace().collect();
        Some(format!(
            "{}{}{}",
            if start > 0 { "…" } else { "" },
            words.join(" "),
            if end < text.len() { "…" } else { "" }
        ))
    }
}

/// `text` with every character in lower case, one for one.
fn fold(text: &str) -> String {
    text.chars()
        .map(|c| c.to_lowercase().next().unwrap_or(c))
        .collect()
}

/// The files of `cwd` whose names hold `text`, and the lines that do. In a
/// git checkout these are the files git does not ignore.
pub async fn lines(cwd: &Path, text: &str) -> Result<Reply, String> {
    let needle = Needle::new(text).ok_or("type two characters or more")?;
    let checkout = workspace::git(cwd, &["rev-parse", "--is-inside-work-tree"], SEARCH_LIMIT)
        .await
        .is_ok_and(|answer| answer.trim() == "true");
    let (mut files, lines, mut more) =
        if let Some(results) = ripgrep(cwd, text.trim(), &needle, checkout, false).await {
            results
        } else if checkout {
            let listed = workspace::git(
                cwd,
                &[
                    "ls-files",
                    "-z",
                    "--cached",
                    "--others",
                    "--exclude-standard",
                ],
                SEARCH_LIMIT,
            )
            .await?;
            let files: Vec<String> = listed
                .split('\0')
                .filter(|path| !path.is_empty() && needle.find(path).is_some())
                .map(str::to_string)
                .collect();
            let (lines, more) = git_grep(cwd, text.trim(), &needle, false, None).await?;
            (files, lines, more)
        } else {
            let (cwd, needle) = (cwd.to_path_buf(), needle.clone());
            tokio::task::spawn_blocking(move || walk(&cwd, &needle))
                .await
                .map_err(|_| "the search did not finish".to_string())?
        };
    // A name that holds it before a directory that does, short paths first.
    let named = |path: &str| {
        let name = path.rsplit('/').next().unwrap_or(path);
        needle.find(name).is_some()
    };
    files.sort_by_cached_key(|path| (!named(path), path.len(), path.clone()));
    more |= files.len() > FILE_HITS;
    files.truncate(FILE_HITS);
    Ok(Reply::Lines { files, lines, more })
}

pub async fn symbols(cwd: &Path, name: &str, commit: Option<&str>) -> Result<Reply, String> {
    if name.is_empty()
        || name.len() > 256
        || !name
            .chars()
            .all(|ch| ch.is_alphanumeric() || matches!(ch, '_' | '$'))
    {
        return Err("invalid symbol".into());
    }
    if let Some(commit) = commit {
        workspace::check_revision(commit)?;
    }
    let needle = Needle { folded: fold(name) };
    let root = workspace::git(cwd, &["rev-parse", "--show-toplevel"], SEARCH_LIMIT).await;
    if commit.is_none() {
        let dir = root
            .as_deref()
            .map(|dir| Path::new(workspace::git_line(dir)))
            .unwrap_or(cwd);
        if let Some((files, mut lines, more)) =
            ripgrep(dir, name, &needle, root.is_ok(), true).await
        {
            for hit in &mut lines {
                hit.path = dir.join(&hit.path).to_string_lossy().into_owned();
            }
            return Ok(Reply::Lines { files, lines, more });
        }
    }
    let (lines, more) = match root {
        Ok(root) => {
            let root = Path::new(workspace::git_line(&root));
            let (mut lines, more) = git_grep(root, name, &needle, true, commit).await?;
            if commit.is_none() {
                for hit in &mut lines {
                    hit.path = root.join(&hit.path).to_string_lossy().into_owned();
                }
            }
            (lines, more)
        }
        Err(error) if commit.is_some() => return Err(error),
        Err(_) => {
            let cwd = cwd.to_owned();
            let (_, lines, more) = tokio::task::spawn_blocking(move || walk(&cwd, &needle))
                .await
                .map_err(|_| "search did not finish")?;
            (lines, more)
        }
    };
    Ok(Reply::Lines {
        files: Vec::new(),
        lines,
        more,
    })
}

/// Use the machine's ripgrep for live files. Ignore user flags and never
/// execute a configured preprocessor. Keep Git for historical revisions.
async fn ripgrep(
    cwd: &Path,
    text: &str,
    needle: &Needle,
    checkout: bool,
    symbols: bool,
) -> Option<(Vec<String>, Vec<LineHit>, bool)> {
    if text.contains(['\n', '\r']) {
        return None;
    }
    let command = || {
        let mut command = Command::new("rg");
        command.current_dir(cwd).args([
            "--no-config",
            "--null",
            "--color=never",
            "--no-follow",
            "--threads=2",
        ]);
        if checkout {
            command.args(["--hidden", "-g", "!.git", "-g", "!.weft/worktrees"]);
        } else {
            command.arg(format!("--max-filesize={READ_LIMIT}"));
            for dir in SKIPPED {
                command.args(["-g", &format!("!{dir}")]);
            }
        }
        command
    };
    let paths = async {
        let mut files = Vec::new();
        if !symbols {
            let output = workspace::git_output(command().arg("--files"), SEARCH_LIMIT, None, None)
                .await
                .ok()?;
            if !output.status.success() && output.status.code() != Some(1) {
                return None;
            }
            for path in String::from_utf8_lossy(&output.stdout).split_terminator('\0') {
                if needle.find(path).is_some() {
                    files.push(path.to_owned());
                }
            }
        }
        Some(files)
    };
    let matches = async {
        let mut command = command();
        command.args([
            "--no-heading",
            "--with-filename",
            "-n",
            "-F",
            if symbols { "-w" } else { "-i" },
            "-e",
            text,
            "--",
            ".",
        ]);
        grep(command, needle, true, false).await.ok()
    };
    let (files, found) = tokio::join!(paths, matches);
    let (lines, more) = found?;
    Some((files?, lines, more))
}

/// The lines git finds `text` in, and whether there are more than are
/// returned. Git is stopped once there are enough.
async fn git_grep(
    cwd: &Path,
    text: &str,
    needle: &Needle,
    symbol: bool,
    commit: Option<&str>,
) -> Result<(Vec<LineHit>, bool), String> {
    let mut command = Command::new("git");
    command
        .arg("-C")
        .arg(cwd)
        .args(["-c", "core.quotepath=false", "--no-pager", "grep"]);
    if commit.is_none() {
        command.arg("--untracked");
    }
    if symbol {
        command.arg("-w");
    } else {
        command.arg("-i");
    }
    command
        .args(["-n", "-I", "-F", "-z", "--no-color", "-e", text])
        .args(commit)
        .arg("--");
    grep(command, needle, false, commit.is_some()).await
}

async fn grep(
    mut command: Command,
    needle: &Needle,
    rg: bool,
    revision: bool,
) -> Result<(Vec<LineHit>, bool), String> {
    let mut child = command
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true)
        .spawn()
        .map_err(|error| format!("cannot run search: {error}"))?;
    let printed = child.stdout.take().ok_or("cannot read search results")?;
    let read = async {
        let mut found = Vec::new();
        let mut reader = BufReader::new(printed.take(12 * 1024 * 1024));
        let mut record = Vec::new();
        // A NUL ends the path even for filenames containing a newline.
        while found.len() <= LINE_HITS {
            record.clear();
            if reader.read_until(0, &mut record).await? == 0 {
                break;
            }
            if record.pop() != Some(0) {
                break;
            }
            let path = String::from_utf8_lossy(&record).into_owned();
            record.clear();
            if reader.read_until(b'\n', &mut record).await? == 0 {
                break;
            }
            let record = String::from_utf8_lossy(&record);
            let Some((number, text)) =
                record
                    .trim_end_matches(['\n', '\r'])
                    .split_once(if rg { ':' } else { '\0' })
            else {
                continue;
            };
            let Ok(line) = number.parse() else { continue };
            let path = if revision {
                path.split_once(':')
                    .map_or(path.as_str(), |(_, relative)| relative)
            } else {
                path.strip_prefix("./")
                    .or_else(|| path.strip_prefix(".\\"))
                    .unwrap_or(&path)
            };
            found.push(LineHit {
                path: path.to_string(),
                line,
                text: shown(needle, text),
            });
        }
        let more = found.len() > LINE_HITS || reader.get_ref().limit() == 0;
        if !more && !matches!(child.wait().await?.code(), Some(0 | 1)) {
            return Err(std::io::Error::other("search failed"));
        }
        Ok((found, more))
    };
    let (mut found, more) = tokio::time::timeout(SEARCH_LIMIT, read)
        .await
        .map_err(|_| "the search took too long".to_string())?
        .map_err(|err| err.to_string())?;
    found.truncate(LINE_HITS);
    Ok((found, more))
}

/// A found line as it is listed: without the space around it, a long one
/// as the part around what was found.
fn shown(needle: &Needle, line: &str) -> String {
    let line = line.trim();
    if line.chars().count() <= LINE_SHOWN {
        return line.to_string();
    }
    needle
        .excerpt(line)
        .unwrap_or_else(|| line.chars().take(LINE_SHOWN).collect())
}

/// The same search without git: every file of text under `cwd` that is
/// not hidden, not large and not in a directory of built or fetched
/// things. Blocking. Gives up after a few seconds and says so with `more`.
fn walk(cwd: &Path, needle: &Needle) -> (Vec<String>, Vec<LineHit>, bool) {
    let began = Instant::now();
    let (mut files, mut lines, mut more) = (Vec::new(), Vec::new(), false);
    let mut dirs = vec![cwd.to_path_buf()];
    'dirs: while let Some(dir) = dirs.pop() {
        let Ok(entries) = std::fs::read_dir(&dir) else {
            continue;
        };
        for entry in entries.flatten() {
            if began.elapsed() > WALK_LIMIT {
                more = true;
                break 'dirs;
            }
            let name = entry.file_name().to_string_lossy().into_owned();
            let Ok(kind) = entry.file_type() else {
                continue;
            };
            if name.starts_with('.') || kind.is_symlink() {
                continue;
            }
            let path = entry.path();
            if kind.is_dir() {
                if !SKIPPED.contains(&name.as_str()) {
                    dirs.push(path);
                }
                continue;
            }
            let Ok(inside) = path.strip_prefix(cwd) else {
                continue;
            };
            let shown_path = inside
                .components()
                .map(|part| part.as_os_str().to_string_lossy())
                .collect::<Vec<_>>()
                .join("/");
            if needle.find(&shown_path).is_some() {
                files.push(shown_path.clone());
            }
            if lines.len() > LINE_HITS {
                continue;
            }
            let small = entry.metadata().is_ok_and(|meta| meta.len() <= READ_LIMIT);
            let Some(text) = small
                .then(|| std::fs::read(&path).ok())
                .flatten()
                .and_then(|bytes| String::from_utf8(bytes).ok())
                .filter(|text| needle.find(text).is_some())
            else {
                continue;
            };
            for (at, line) in text.lines().enumerate() {
                if needle.find(line).is_some() {
                    lines.push(LineHit {
                        path: shown_path.clone(),
                        line: at as u32 + 1,
                        text: shown(needle, line),
                    });
                }
            }
        }
    }
    more |= lines.len() > LINE_HITS;
    lines.truncate(LINE_HITS);
    lines.sort_by(|a, b| (&a.path, a.line).cmp(&(&b.path, b.line)));
    (files, lines, more)
}

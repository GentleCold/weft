mod settings;

use std::cmp::Reverse;
use std::collections::{BinaryHeap, HashSet};
use std::ffi::OsString;
use std::path::{Path, PathBuf};

use weft_proto::{Cli, MemoryFile, MemoryMode, MemoryScope, Reply};

use super::{claude, codex, Launch};

/// No more files than this are listed.
const LISTED: usize = 200;
/// How deep a directory of rules or notes is read.
const DEPTH: usize = 3;

pub async fn list(launch: &Launch) -> Result<Reply, String> {
    let mode = settings::mode(launch).await;
    let notes = mode.as_ref().is_some_and(|mode| !hides_notes(mode));
    let launch = launch.clone();
    tokio::task::spawn_blocking(move || Reply::Memory {
        files: files(&launch, notes),
        mode,
        briefing: Some(launch.briefing()),
    })
    .await
    .map_err(|_| "the list was not finished".to_string())
}

fn hides_notes(mode: &MemoryMode) -> bool {
    !matches!(mode, MemoryMode::Enabled | MemoryMode::ReadOnly)
}

/// Blocking.
fn files(launch: &Launch, notes: bool) -> Vec<MemoryFile> {
    let home = dirs::home_dir().unwrap_or_default();
    let cwd = std::fs::canonicalize(&launch.cwd).unwrap_or_else(|_| launch.cwd.clone());
    // The project is the checkout the directory lies in; a worktree's is
    // the checkout it was made from.
    let checkout = cwd.ancestors().find(|dir| dir.join(".git").exists());
    let mut found = Found {
        home: &home,
        cwd: &cwd,
        files: Vec::new(),
        seen: HashSet::new(),
    };
    let (user, here, agent) = (MemoryScope::User, MemoryScope::Project, MemoryScope::Agent);
    match launch.cli {
        Cli::Claude => {
            let own = claude::config_dir(launch);
            found.file(user, own.join("CLAUDE.md"));
            found.dir(user, &own.join("rules"), DEPTH);
            // Claude Code reads these in the directory and in every one above it.
            for dir in cwd.ancestors() {
                found.file(here, dir.join("CLAUDE.md"));
                found.file(here, dir.join(".claude/CLAUDE.md"));
                found.file(here, dir.join("CLAUDE.local.md"));
                found.dir(here, &dir.join(".claude/rules"), DEPTH);
            }
            if !notes {
                return found.files;
            }
            let mut list = |memory: PathBuf| {
                found.file(MemoryScope::Index, memory.join("MEMORY.md"));
                found.dir(agent, &memory, DEPTH);
            };
            if let Some(dir) = settings::claude_directory(&own, &home, checkout.unwrap_or(&cwd)) {
                list(dir);
            } else {
                let project = checkout.map(main_checkout).filter(|dir| dir != &cwd);
                for dir in project.iter().chain([&cwd]) {
                    list(claude::project_dir(launch, dir).join("memory"));
                }
            }
        }
        Cli::Codex => {
            let own = codex::config_dir(launch);
            found.file(user, own.join("AGENTS.override.md"));
            found.file(user, own.join("AGENTS.md"));
            // Codex reads these from the directory up to its checkout.
            for dir in within(&cwd, checkout) {
                found.file(here, dir.join("AGENTS.override.md"));
                found.file(here, dir.join("AGENTS.md"));
            }
            if !notes {
                return found.files;
            }
            let memory = own.join("memories");
            found.file(MemoryScope::Index, memory.join("memory_summary.md"));
            found.file(agent, memory.join("MEMORY.md"));
            for name in ["raw_memories.md", "phase2_workspace_diff.md"] {
                found.file(MemoryScope::Internal, memory.join(name));
            }
            found.summaries(&memory.join("rollout_summaries"));
        }
        Cli::Agy => {
            for root in [home.join(".gemini"), home.join(".gemini/config")] {
                found.file(user, root.join("GEMINI.md"));
                found.file(user, root.join("AGENTS.md"));
            }
            found.dir(user, &home.join(".gemini/config/rules"), DEPTH);
            found.dir(user, &home.join(".gemini/antigravity-cli/rules"), DEPTH);
            for dir in within(&cwd, checkout) {
                found.file(here, dir.join("AGENTS.md"));
                found.file(here, dir.join("GEMINI.md"));
                found.dir(here, &dir.join(".agents/rules"), DEPTH);
                found.dir(here, &dir.join(".agent/rules"), DEPTH);
            }
            if !notes {
                return found.files;
            }
            for root in ["antigravity-cli", "antigravity"] {
                let knowledge = home.join(".gemini").join(root).join("knowledge");
                found.file(MemoryScope::Index, knowledge.join("MEMORY.md"));
                found.dir(agent, &knowledge, DEPTH);
            }
        }
    }
    found.files
}

/// The directories from `cwd` up to its checkout; `cwd` alone without one.
pub(super) fn within<'a>(
    cwd: &'a Path,
    checkout: Option<&'a Path>,
) -> impl Iterator<Item = &'a Path> {
    let mut done = false;
    cwd.ancestors().take_while(move |dir| {
        let take = !done;
        done = checkout.is_none_or(|top| top == *dir);
        take
    })
}

/// The checkout a worktree at `dir` was made from; `dir` itself when it is
/// no worktree. A worktree's `.git` is a file that names a directory
/// inside the `.git` of that checkout.
fn main_checkout(dir: &Path) -> PathBuf {
    let named = std::fs::read_to_string(dir.join(".git")).ok();
    let inside = named
        .as_deref()
        .and_then(|text| text.trim().strip_prefix("gitdir:"))
        .map(|path| dir.join(path.trim()));
    let main = inside.as_deref().and_then(|inside| {
        let git = inside.ancestors().find(|dir| dir.ends_with(".git"))?;
        std::fs::canonicalize(git.parent()?).ok()
    });
    main.unwrap_or_else(|| dir.to_path_buf())
}

struct Found<'a> {
    home: &'a Path,
    cwd: &'a Path,
    files: Vec<MemoryFile>,
    seen: HashSet<PathBuf>,
}

impl Found<'_> {
    /// Lists `path` if it is a file that is not listed yet.
    fn file(&mut self, scope: MemoryScope, path: PathBuf) {
        let Ok(meta) = std::fs::metadata(&path) else {
            return;
        };
        if !meta.is_file()
            || self.files.len() >= LISTED
            || !self
                .seen
                .insert(std::fs::canonicalize(&path).unwrap_or_else(|_| path.clone()))
        {
            return;
        }
        let name = match (path.strip_prefix(self.cwd), path.strip_prefix(self.home)) {
            (Ok(inside), _) => inside.display().to_string(),
            (_, Ok(inside)) => format!("~/{}", inside.display()),
            _ => path.display().to_string(),
        };
        self.files.push(MemoryFile {
            path: path.to_string_lossy().into_owned(),
            name,
            scope,
            size: meta.len(),
        });
    }

    /// Codex prefixes each summary with its date. Keep only the newest
    /// names and fetch sizes for the files that will actually be shown.
    fn summaries(&mut self, dir: &Path) {
        let limit = LISTED - self.files.len();
        if limit == 0 || dir.is_symlink() {
            return;
        }
        let Ok(entries) = std::fs::read_dir(dir) else {
            return;
        };
        let mut newest = BinaryHeap::<Reverse<OsString>>::with_capacity(limit);
        for entry in entries.flatten() {
            let name = entry.file_name();
            if Path::new(&name).extension().is_none_or(|ext| ext != "md")
                || !entry.file_type().is_ok_and(|kind| kind.is_file())
            {
                continue;
            }
            if newest.len() < limit {
                newest.push(Reverse(name));
            } else if let Some(mut oldest) = newest.peek_mut() {
                if name > oldest.0 {
                    *oldest = Reverse(name);
                }
            }
        }
        for Reverse(name) in newest.into_sorted_vec() {
            self.file(MemoryScope::Summary, dir.join(name));
        }
    }

    /// Lists the Markdown files in `dir` and, `depth` levels down, in its
    /// directories: an index (`MEMORY.md`) first, the rest by name.
    fn dir(&mut self, scope: MemoryScope, dir: &Path, depth: usize) {
        if self.files.len() >= LISTED || dir.is_symlink() {
            return;
        }
        let Ok(entries) = std::fs::read_dir(dir) else {
            return;
        };
        let mut names = Vec::new();
        for entry in entries.flatten() {
            let Ok(kind) = entry.file_type() else {
                continue;
            };
            let name = entry.file_name();
            let include = if kind.is_dir() {
                depth > 1
            } else {
                Path::new(&name).extension().is_some_and(|ext| ext == "md")
            };
            if include {
                names.push((name != "MEMORY.md", kind.is_dir(), name));
            }
        }
        names.sort_unstable();
        for (_, directory, name) in names {
            if self.files.len() >= LISTED {
                break;
            }
            let path = dir.join(name);
            if directory {
                self.dir(scope, &path, depth - 1);
            } else {
                self.file(scope, path);
            }
        }
    }
}

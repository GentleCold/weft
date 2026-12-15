use std::collections::HashSet;
use std::path::{Path, PathBuf};

use weft_proto::{Cli, MemoryFile, MemoryScope, Reply};

use super::{claude, Launch};

/// No more files than this are listed.
const LISTED: usize = 200;
/// How deep a directory of rules or notes is read.
const DEPTH: usize = 3;

pub async fn list(launch: &Launch) -> Result<Reply, String> {
    let launch = launch.clone();
    tokio::task::spawn_blocking(move || Reply::Memory {
        files: files(&launch),
        briefing: match launch.cli {
            Cli::Codex | Cli::Claude => Some(super::BRIEFING.to_string()),
            Cli::Agy => None,
        },
    })
    .await
    .map_err(|_| "the list was not finished".to_string())
}

/// Blocking.
fn files(launch: &Launch) -> Vec<MemoryFile> {
    let home = dirs::home_dir().unwrap_or_default();
    let cwd = std::fs::canonicalize(&launch.cwd).unwrap_or_else(|_| launch.cwd.clone());
    // The project is the checkout the directory lies in; a worktree's is
    // the checkout it was made from.
    let checkout = cwd.ancestors().find(|dir| dir.join(".git").exists());
    let project = checkout.map(main_checkout);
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
            for dir in project.iter().chain([&cwd]) {
                let memory = claude::project_dir(launch, dir).join("memory");
                found.file(MemoryScope::Index, memory.join("MEMORY.md"));
                found.dir(agent, &memory, DEPTH);
            }
        }
        Cli::Codex => {
            let own = (launch.env.get("CODEX_HOME").cloned())
                .or_else(|| std::env::var("CODEX_HOME").ok())
                .map_or_else(|| home.join(".codex"), PathBuf::from);
            found.file(user, own.join("AGENTS.override.md"));
            found.file(user, own.join("AGENTS.md"));
            // Codex reads these from the directory up to its checkout.
            for dir in within(&cwd, checkout) {
                found.file(here, dir.join("AGENTS.override.md"));
                found.file(here, dir.join("AGENTS.md"));
            }
            let memory = own.join("memories");
            found.file(MemoryScope::Index, memory.join("memory_summary.md"));
            found.file(agent, memory.join("MEMORY.md"));
            for name in ["raw_memories.md", "phase2_workspace_diff.md"] {
                found.file(MemoryScope::Internal, memory.join(name));
            }
            found.dir(MemoryScope::Summary, &memory.join("rollout_summaries"), 1);
        }
        Cli::Agy => {
            found.file(user, home.join(".gemini/GEMINI.md"));
            found.file(user, home.join(".gemini/AGENTS.md"));
            found.dir(user, &home.join(".gemini/antigravity-cli/rules"), DEPTH);
            for dir in within(&cwd, checkout) {
                found.file(here, dir.join("AGENTS.md"));
                found.file(here, dir.join("GEMINI.md"));
                found.dir(here, &dir.join(".agents/rules"), DEPTH);
                found.dir(here, &dir.join(".agent/rules"), DEPTH);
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
fn within<'a>(cwd: &'a Path, checkout: Option<&'a Path>) -> impl Iterator<Item = &'a Path> {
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
        if !meta.is_file() || self.files.len() >= LISTED || !self.seen.insert(path.clone()) {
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

    /// Lists the Markdown files in `dir` and, `depth` levels down, in its
    /// directories: an index (`MEMORY.md`) first, the rest by name.
    fn dir(&mut self, scope: MemoryScope, dir: &Path, depth: usize) {
        if self.files.len() >= LISTED || dir.is_symlink() {
            return;
        }
        let Ok(entries) = std::fs::read_dir(dir) else {
            return;
        };
        let mut paths: Vec<PathBuf> = entries.flatten().map(|entry| entry.path()).collect();
        paths.sort_by_cached_key(|path| {
            let name = path.file_name().unwrap_or_default().to_string_lossy();
            (name != "MEMORY.md", path.is_dir(), name.into_owned())
        });
        if scope == MemoryScope::Summary {
            paths.reverse();
        }
        for path in paths {
            if self.files.len() >= LISTED {
                break;
            }
            if path.is_dir() {
                if depth > 1 {
                    self.dir(scope, &path, depth - 1);
                }
            } else if path.extension().is_some_and(|kind| kind == "md") {
                self.file(scope, path);
            }
        }
    }
}

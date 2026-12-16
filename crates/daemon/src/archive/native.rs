//! A group shares one CLI home. Resolve the exact history ranges for
//! every session before writing any native files shared by those sessions.
use std::collections::{HashMap, HashSet};
use std::fs::File;
use std::io::{Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};

use anyhow::{ensure, Context, Result};
use rusqlite::{Connection, OpenFlags};
use weft_proto::Cli;

use super::{copy_exact, history_id, write, Record};
use crate::{
    agent::history,
    store::{Meta, Points},
    transfer::Stats,
    workspace::open_regular,
};

pub(super) struct NativeGroup {
    cli: Cli,
    root: PathBuf,
    paths: HashMap<String, String>,
    ids: HashMap<String, history::Range>,
    rollouts: history::Rollouts,
    claude: HashMap<String, history::ClaudeLog>,
}

pub(super) fn paths(cli: Cli, root: &Path) -> (HashMap<String, String>, HashSet<String>) {
    let mut paths = HashMap::new();
    let mut ambiguous = HashSet::new();
    if root.is_dir() {
        for entry in walkdir::WalkDir::new(root)
            .max_depth(match cli {
                Cli::Agy => 1,
                Cli::Claude => 2,
                Cli::Codex => 4,
            })
            .follow_root_links(false)
            .into_iter()
            .flatten()
        {
            if !entry.file_type().is_file() {
                continue;
            }
            let Some(path) = entry.path().strip_prefix(root).ok().and_then(Path::to_str) else {
                continue;
            };
            let path = path.replace('\\', "/");
            if let Some(id) = history_id(cli, &path) {
                let id = id.to_owned();
                if paths.insert(id.clone(), path).is_some() {
                    ambiguous.insert(id);
                }
            }
        }
    }
    for id in &ambiguous {
        paths.remove(id);
    }
    (paths, ambiguous)
}

impl NativeGroup {
    pub(super) fn scan(cli: Cli, root: PathBuf) -> Self {
        let (paths, _) = paths(cli, &root);
        Self {
            cli,
            root,
            paths,
            ids: HashMap::new(),
            rollouts: history::Rollouts::default(),
            claude: HashMap::new(),
        }
    }

    pub(super) fn include(
        &mut self,
        meta: &mut Meta,
        points: &mut Points,
        private: bool,
        owned: &HashSet<String>,
        stats: &mut Stats,
    ) {
        // Bind even owned histories to the committed transcript. The CLI
        // may have advanced by the time we finish packing project files.
        // A missing native history can be followed by a fresh CLI start.
        // A persisted null point on a prompt identifies that boundary.
        let bounded = match &meta.origin {
            Some(point) => point.at.is_some(),
            None => meta.cli_session.is_none() || meta.mark.is_some() || self.cli == Cli::Agy,
        };
        if !bounded || private {
            meta.cli_session = None;
            meta.origin = None;
            meta.mark = None;
            meta.checkpoint = None;
            stats.skipped += 1;
        }
        points.retain(|_, value| value.as_ref().is_none_or(|point| point.at.is_some()));
        let ids = &mut self.ids;
        // One installed file may serve several different endpoints.
        // Resume each verified checkpoint as its own bounded fork.
        if self.cli != Cli::Agy {
            if let Some(session) = meta.cli_session.take() {
                meta.origin.get_or_insert_with(|| crate::agent::Origin {
                    session,
                    at: meta.mark.take(),
                });
                meta.mark = None;
            }
            let mut include = |point: &mut crate::agent::Origin| -> Result<bool> {
                let open = |id: &str| -> Result<Option<File>> {
                    self.paths
                        .get(id)
                        .map(|path| open_regular(&self.root, Path::new(path)))
                        .transpose()
                };
                if self.cli == Cli::Codex {
                    return self.rollouts.include(point, ids, open);
                }
                let Some(at) = point.at.as_deref() else {
                    return Ok(false);
                };
                let id = &point.session;
                let log = match self.claude.entry(id.clone()) {
                    std::collections::hash_map::Entry::Occupied(e) => e.into_mut(),
                    std::collections::hash_map::Entry::Vacant(e) => {
                        let Some(file) = open(id)? else {
                            return Ok(false);
                        };
                        e.insert(history::ClaudeLog::read(file, true)?)
                    }
                };
                if !log.has(at) {
                    return Ok(false);
                }
                ids.entry(id.clone())
                    .or_default()
                    .marks
                    .insert(at.into(), 0);
                Ok(true)
            };
            // History files are optional, including ones that vanished
            // between the directory scan and this checkpoint lookup.
            let mut available = |point: &mut _| include(point).unwrap_or(false);
            let mut skipped = false;
            if let Some(point) = &mut meta.origin {
                if !available(point) {
                    meta.origin = None;
                    skipped = true;
                }
            }
            for (ord, mut point) in std::mem::take(points) {
                if !point.as_mut().is_none_or(&mut available) {
                    skipped = true;
                } else {
                    points.insert(ord, point);
                }
            }
            stats.skipped += u32::from(skipped);
            return;
        }
        if let Some(session) = &meta.cli_session {
            let range = ids.entry(session.clone()).or_default();
            if owned.contains(session) {
                range.checkpoint.clone_from(&meta.checkpoint);
            }
        }
        // A pending Antigravity fork can travel only if its verified parent
        // is also included. Missing parents are detached during unpack.
        for point in meta.origin.iter().chain(points.values().flatten()) {
            ids.entry(point.session.clone()).or_default();
        }
    }

    pub(super) fn emit(
        mut self,
        home: Option<String>,
        data: &Path,
        out: &mut impl Write,
        owned: &HashSet<String>,
        stats: &mut Stats,
    ) -> Result<()> {
        // No optional source read may happen after its record header.
        // Once a record starts, every write or staging read must succeed.
        stats.skipped += self.ids.len() as u32;
        let mut send = |id: &str, file: &mut File, bytes| -> Result<()> {
            write(
                out,
                Record::Native {
                    cli: self.cli,
                    home: home.clone(),
                    path: self.paths[id].clone(),
                    bytes,
                    started: owned.contains(id),
                },
            )?;
            copy_exact(file, out, bytes)?;
            stats.files += 1;
            stats.skipped -= 1;
            Ok(())
        };
        if self.cli == Cli::Codex {
            return self.codex(data, send);
        }
        for (id, range) in &mut self.ids {
            let Some(path) = self.paths.get(id) else {
                continue;
            };
            let mut file = if self.cli == Cli::Agy {
                let Some(checkpoint) = &range.checkpoint else {
                    continue;
                };
                let temp = tempfile::tempdir_in(data)?;
                let dest = temp.path().join("history.db");
                if snapshot_db(&self.root.join(path), &dest, checkpoint).is_err() {
                    continue;
                }
                File::open(dest)?
            } else {
                let mut file = tempfile::tempfile_in(data)?;
                let copy = open_regular(&self.root, Path::new(path))
                    .and_then(|input| self.claude[id].copy(input, &mut file, &mut range.marks));
                if copy.is_err() {
                    continue;
                }
                file
            };
            let bytes = file.metadata()?.len();
            send(id, &mut file, bytes)?;
        }
        Ok(())
    }

    /// Verify parents before their descendants in a single scratch file.
    /// Then send children first, authorizing only the parent bytes still
    /// needed by surviving branches. Never emit an orphaned ancestor.
    fn codex(
        &self,
        data: &Path,
        mut send: impl FnMut(&str, &mut File, u64) -> Result<()>,
    ) -> Result<()> {
        let mut order: Vec<_> = self.ids.iter().collect();
        order.sort_unstable_by_key(|(_, range)| range.depth);
        let mut spool = tempfile::tempfile_in(data)?;
        let mut ready = HashMap::new();
        for &(id, range) in &order {
            if self
                .rollouts
                .parent(id)
                .is_some_and(|(parent, _)| !ready.contains_key(parent))
            {
                continue;
            }
            let start = spool.stream_position()?;
            ensure!(
                range.prefix <= super::LIMIT - start,
                "native history too large"
            );
            let source = open_regular(&self.root, Path::new(&self.paths[id]));
            if source
                .and_then(|file| self.rollouts.copy(id, file, &mut spool, range.prefix))
                .is_err()
            {
                spool.seek(SeekFrom::Start(start))?;
                continue;
            }
            ready.insert(id.as_str(), (start, range.direct));
        }
        for (id, _) in order.into_iter().rev() {
            let Some((start, bytes)) = ready.remove(id.as_str()) else {
                continue;
            };
            if bytes == 0 {
                continue;
            }
            spool.seek(SeekFrom::Start(start))?;
            send(id, &mut spool, bytes)?;
            if let Some((parent, length)) = self.rollouts.parent(id) {
                let (_, required) = ready.get_mut(parent).context("missing staged parent")?;
                *required = (*required).max(length);
            }
        }
        Ok(())
    }
}

fn snapshot_db(source: &Path, dest: &Path, checkpoint: &str) -> Result<()> {
    ensure!(source.symlink_metadata()?.is_file(), "history file changed");
    let db = Connection::open_with_flags(
        source,
        OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NOFOLLOW,
    )?;
    db.execute_batch("PRAGMA trusted_schema=OFF")?;
    db.execute("VACUUM INTO ?1", [dest.to_string_lossy().as_ref()])?;
    ensure!(
        history::Checkpoints::default().read(dest).as_deref() == Some(checkpoint),
        "Antigravity history changed"
    );
    Ok(())
}

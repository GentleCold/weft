//! Install only histories referenced by this snapshot. An existing native
//! conversation belongs to the destination, even on a restored machine.
use std::collections::{BTreeMap, HashMap, HashSet};
use std::fs::File;
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};

use anyhow::{ensure, Context, Result};
use rusqlite::Transaction;
use weft_proto::{Cli, Item, ItemBody, NoticeLevel};

use super::{copy_exact, ensure_dir, history_id, native, output_file, Created, Missing};
use crate::{agent::history, store, workspace::open_regular};

// Source CLI, optional custom home, native id.
type Source = (Cli, Option<String>, String);
type Destinations = BTreeMap<PathBuf, Need>;

#[derive(Default)]
struct Need {
    references: Vec<Reference>,
    marks: HashMap<String, u64>,
    inherited: HashSet<u64>,
    prefix: u64,
}

#[derive(Clone, Copy)]
pub(super) enum Position {
    Live,
    Run(usize),
    Point(u64),
}

struct Reference {
    session: String,
    position: Position,
    mark: Option<String>,
}

struct Record {
    source: Source,
    roots: Destinations,
    path: String,
    start: u64,
    bytes: u64,
    started: bool,
    parent: Option<(Source, u64)>,
}

pub(super) struct Histories {
    pub(super) missing: HashMap<String, Missing>,
    required: HashMap<Source, Destinations>,
    data: File,
    records: Vec<Record>,
}

impl Histories {
    pub fn new(data: &Path) -> Result<Self> {
        Ok(Self {
            data: tempfile::tempfile_in(data)?,
            missing: HashMap::new(),
            required: HashMap::new(),
            records: Vec::new(),
        })
    }

    pub fn require(
        &mut self,
        key: Source,
        root: &Path,
        session: &str,
        mark: Option<&str>,
        position: Position,
    ) {
        let need = self
            .required
            .entry(key)
            .or_default()
            .entry(root.to_owned())
            .or_default();
        need.references.push(Reference {
            session: session.into(),
            position,
            mark: mark.map(str::to_owned),
        });
        if let Some(mark) = mark {
            need.marks.insert(mark.to_owned(), 0);
        }
    }

    // Children authorize their parents in the archive. Install in reverse
    // so a missing or conflicting parent never leaves an orphaned rollout.
    pub fn stage(
        &mut self,
        cli: Cli,
        home: Option<String>,
        path: String,
        input: &mut impl Read,
        bytes: u64,
        started: bool,
    ) -> Result<()> {
        let id = history_id(cli, &path).context("invalid CLI history")?;
        let source = (cli, home.clone(), id.to_owned());
        let mut roots = self
            .required
            .remove(&source)
            .context("unexpected CLI history")?;
        let start = self.data.stream_position()?;
        copy_exact(input, &mut self.data, bytes)?;
        let mut parent = None;
        if cli == Cli::Codex {
            self.data.seek(SeekFrom::Start(start))?;
            let log = history::Rollout::read((&mut self.data).take(bytes), id)?;
            let mut end = 0;
            for need in roots.values_mut() {
                need.prefix = log.prefix(&mut need.marks, &need.inherited)?;
                end = end.max(need.prefix);
            }
            ensure!(end == bytes, "unreferenced or incomplete Codex history");
            if let Some((base, length)) = log.base() {
                let parent_key = (cli, home, base.clone());
                let entry = self.required.entry(parent_key.clone()).or_default();
                for root in roots.keys() {
                    entry
                        .entry(root.clone())
                        .or_default()
                        .inherited
                        .insert(*length);
                }
                parent = Some((parent_key, *length));
            }
            self.data.seek(SeekFrom::Start(start + bytes))?;
        }
        self.records.push(Record {
            source,
            roots,
            path,
            bytes,
            start,
            started,
            parent,
        });
        Ok(())
    }

    pub fn install(
        mut self,
        tx: &Transaction,
        projects: &Path,
        existing: Option<&Path>,
        created: &mut Created,
    ) -> Result<()> {
        let mut directories = HashMap::new();
        let mut installed = HashMap::new();
        let mut seen = HashSet::new();
        for record in self.records.iter_mut().rev() {
            ensure!(
                seen.insert(record.source.clone()),
                "duplicate history in archive"
            );
            let (cli, _, id) = &record.source;
            let roots = &mut record.roots;
            let claude = if *cli == Cli::Claude {
                self.data.seek(SeekFrom::Start(record.start))?;
                Some(history::ClaudeLog::read(
                    (&mut self.data).take(record.bytes),
                    true,
                )?)
            } else {
                None
            };
            for root in roots.keys().cloned().collect::<Vec<_>>() {
                if record.parent.as_ref().is_some_and(|(key, size)| {
                    installed
                        .get(&(key.clone(), root.clone()))
                        .is_none_or(|bytes| bytes < size)
                }) {
                    continue;
                }
                let (paths, ambiguous) = directories
                    .entry((*cli, root.clone()))
                    .or_insert_with(|| native::paths(*cli, &root));
                if ambiguous.contains(id) {
                    continue;
                }
                self.data.seek(SeekFrom::Start(record.start))?;
                let need = roots.get_mut(&root).unwrap();
                // Agy would resume and mutate the destination's database.
                // Claude and Codex can instead fork at a verified checkpoint.
                if let Some(path) = paths.get(id) {
                    if *cli == Cli::Agy {
                        continue;
                    }
                    if let Some(log) = &claude {
                        let existing = open_regular(&root, Path::new(path))?;
                        let other = history::ClaudeLog::read(existing, true)?;
                        let shared = log.shared(&other);
                        need.references.retain(|reference| {
                            reference
                                .mark
                                .as_deref()
                                .is_none_or(|mark| !shared.contains(mark))
                        });
                        continue;
                    }
                }
                let mut selected;
                let (input, bytes) = if let Some(log) = &claude {
                    selected = tempfile::tempfile_in(created.stage)?;
                    log.copy(&mut self.data, &mut selected, &mut need.marks)?;
                    let bytes = selected.metadata()?.len();
                    (&mut selected, bytes)
                } else {
                    (
                        &mut self.data,
                        if *cli == Cli::Codex {
                            need.prefix
                        } else {
                            record.bytes
                        },
                    )
                };
                if let Some(path) = paths.get(id) {
                    let shared = common_prefix(&root, path, input, bytes)?;
                    if shared < bytes {
                        // The destination may have only the first turn, or
                        // may have diverged later. Keep every verified fork.
                        need.references.retain(|reference| {
                            reference
                                .mark
                                .as_ref()
                                .is_none_or(|mark| need.marks[mark] > shared)
                        });
                        installed.insert((record.source.clone(), root), shared);
                        continue;
                    }
                } else {
                    // Earlier runs may use a different CLI home from the live preset.
                    if let Some(project) = existing {
                        super::separate_home(&root, project)?;
                    }
                    if let Ok(relative) = root.strip_prefix(projects) {
                        let mut dir = projects.to_owned();
                        for part in relative.components() {
                            dir.push(part);
                            ensure_dir(&dir, created)?;
                        }
                    }
                    let parent = root.parent().context("invalid config root")?;
                    if *cli == Cli::Agy {
                        ensure_dir(parent.parent().context("invalid history root")?, created)?;
                    }
                    ensure_dir(parent, created)?;
                    output_file(&root, &record.path, input, bytes, created)?;
                    paths.insert(id.clone(), record.path.clone());
                    if record.started {
                        tx.execute(
                            "INSERT OR IGNORE INTO started (cli_session) VALUES (?1)",
                            [id],
                        )?;
                    }
                }
                roots.remove(&root);
                installed.insert((record.source.clone(), root), bytes);
            }
        }
        let mut affected = self.missing;
        for Reference {
            session: id,
            position,
            ..
        } in self
            .required
            .into_values()
            .chain(self.records.into_iter().map(|r| r.roots))
            .flat_map(BTreeMap::into_values)
            .flat_map(|need| need.references)
        {
            let loss = match position {
                Position::Point(ord) => {
                    tx.execute(
                        "UPDATE items SET point=NULL WHERE session=?1 AND ord=?2",
                        rusqlite::params![id, i64::try_from(ord)?],
                    )?;
                    Missing::Rewind
                }
                Position::Run(index) => {
                    let at = format!("$.parts[{index}]");
                    tx.execute("UPDATE sessions SET timeline=json_remove(timeline,?2||'.native',?2||'.origin',?2||'.mark',?2||'.checkpoint') WHERE id=?1", [&id,&at])?;
                    Missing::Rewind
                }
                Position::Live => {
                    tx.execute("UPDATE sessions SET cli_session=NULL, mark=NULL, checkpoint=NULL, origin='null' WHERE id=?1", [&id])?;
                    Missing::Continuation
                }
            };
            let status = affected.entry(id).or_insert(loss);
            *status = (*status).max(loss);
        }
        for (id, loss) in affected {
            warn(tx, &id, loss)?;
        }
        Ok(())
    }
}

fn common_prefix(root: &Path, path: &str, input: &mut File, bytes: u64) -> Result<u64> {
    let mut existing = open_regular(root, Path::new(path))?;
    let stop = bytes.min(existing.metadata()?.len());
    let mut offset = 0;
    let (mut a, mut b) = ([0; 16384], [0; 16384]);
    while offset < stop {
        let n = (stop - offset).min(a.len() as u64) as usize;
        input.read_exact(&mut a[..n])?;
        existing.read_exact(&mut b[..n])?;
        if a[..n] != b[..n] {
            let equal = a[..n].iter().zip(&b).take_while(|(x, y)| x == y).count();
            return Ok(offset + equal as u64);
        }
        offset += n as u64;
    }
    Ok(offset)
}

// Notify only affected sessions. The original transcript and all supported
// checkpoints remain intact.
fn warn(tx: &Transaction, session: &str, loss: Missing) -> Result<()> {
    tx.execute("UPDATE sessions SET seq=seq+1 WHERE id=?1", [session])?;
    let (seq, ord): (i64, i64) = tx.query_row(
        "SELECT seq, (SELECT COALESCE(MAX(ord)+1,0) FROM items WHERE session=?1) FROM sessions WHERE id=?1",
        [session], |row| Ok((row.get(0)?, row.get(1)?)),
    )?;
    store::put_item(
        tx,
        session,
        &Item {
            source_bytes: None,
            id: weft_common::new_id(),
            at: weft_proto::now_ms(),
            seq: seq.try_into()?,
            ord: ord.try_into()?,
            parent: None,
            body: ItemBody::Notice {
                level: NoticeLevel::Warn,
                text: match loss {
                    Missing::Continuation => "transcript_only",
                    Missing::Rewind => "rewind_unavailable",
                }
                .into(),
            },
        },
    )
}

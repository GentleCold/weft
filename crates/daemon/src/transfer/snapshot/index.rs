//! Preserve a partial stage without shipping a machine's raw Git index.
//! Only the changed, allowed blobs cross the wire. Batch the plumbing so
//! staging a directory costs a fixed number of Git processes.
use std::fs::File;
use std::io::{BufRead, BufReader, Read, Seek, Write};
use std::path::Path;

use anyhow::{ensure, Context, Result};

use super::{copy, git, header, run_git, Record, MAX_FILES, MAX_FILE_BYTES};

const INVALID: &str = "invalid staged Git change";

fn batch(root: &Path, args: &[&str], mut input: File, output: Option<File>) -> Result<Vec<u8>> {
    input.rewind()?;
    Ok(run_git(root, args, Some(input), output)?.stdout)
}

pub(super) fn pack(
    root: &Path,
    data: &Path,
    include: &impl Fn(&str) -> bool,
    out: &mut impl Write,
    mut remaining: u64,
) -> Result<u32> {
    let diff = git(
        root,
        &[
            "diff",
            "--cached",
            "--raw",
            "-z",
            "--no-renames",
            "--no-abbrev",
            "--no-ext-diff",
            "--no-textconv",
            "--no-color",
            "--",
        ],
    )?;
    if diff.stdout.is_empty() {
        return Ok(0);
    }
    let mut skipped = 0;
    let mut requests = tempfile::tempfile_in(data)?;
    let mut entries = Vec::new();
    let mut fields = diff.stdout.split(|b| *b == 0);
    while let Some(info) = fields.next().filter(|line| !line.is_empty()) {
        let path = std::str::from_utf8(fields.next().context(INVALID)?)?;
        let mut columns = std::str::from_utf8(info)?.split(' ');
        let mode = columns.nth(1).context(INVALID)?;
        let oid = columns.nth(1).context(INVALID)?;
        let status = columns.next().context(INVALID)?;
        if !include(path)
            || !matches!(
                (mode, status),
                ("000000", "D") | ("100644" | "100755", "A" | "M" | "T")
            )
        {
            skipped += 1;
            continue;
        }
        ensure!(
            entries.len() < MAX_FILES as usize,
            "too many staged changes"
        );
        if status != "D" {
            ensure!(
                matches!(oid.len(), 40 | 64) && oid.bytes().all(|b| b.is_ascii_hexdigit()),
                INVALID
            );
            writeln!(requests, "{oid}")?;
        }
        entries.push((path, mode, oid));
    }
    let sizes = batch(root, &["cat-file", "--batch-check"], requests, None)?;
    let mut sizes = std::str::from_utf8(&sizes)?.lines();
    let mut requests = tempfile::tempfile_in(data)?;
    let mut selected = Vec::new();
    for (path, mode, oid) in entries {
        if mode == "000000" {
            header(
                out,
                &Record::Index {
                    path: path.into(),
                    bytes: None,
                    executable: false,
                },
            )?;
            continue;
        }
        let info = sizes.next().context(INVALID)?;
        let bytes: u64 = info
            .strip_prefix(oid)
            .and_then(|s| s.strip_prefix(" blob "))
            .context(INVALID)?
            .parse()?;
        if bytes > MAX_FILE_BYTES {
            skipped += 1;
            continue;
        }
        remaining = remaining
            .checked_sub(bytes)
            .context("staged changes exceed project limit")?;
        writeln!(requests, "{oid}")?;
        selected.push((path, mode == "100755", bytes, info));
    }
    if !selected.is_empty() {
        let mut blobs = tempfile::tempfile_in(data)?;
        batch(
            root,
            &["cat-file", "--batch"],
            requests,
            Some(blobs.try_clone()?),
        )?;
        blobs.rewind()?;
        let mut input = BufReader::new(blobs);
        for (path, executable, bytes, info) in selected {
            let mut line = String::new();
            input.read_line(&mut line)?;
            ensure!(line.trim_end() == info, INVALID);
            header(
                out,
                &Record::Index {
                    path: path.into(),
                    bytes: Some(bytes),
                    executable,
                },
            )?;
            copy(&mut input, out, bytes)?;
            let mut trailer = [0];
            input.read_exact(&mut trailer)?;
            ensure!(trailer[0] == b'\n', INVALID);
        }
    }
    Ok(skipped)
}

#[derive(Default)]
pub(super) struct Stage {
    blobs: Option<tempfile::TempDir>,
    entries: Vec<(String, Option<bool>)>,
}

impl Stage {
    pub fn push(
        &mut self,
        root: &Path,
        path: String,
        bytes: Option<u64>,
        executable: bool,
        stream: &mut impl Read,
    ) -> Result<()> {
        ensure!(
            self.entries.len() < MAX_FILES as usize,
            "too many staged changes"
        );
        if let Some(bytes) = bytes {
            ensure!(bytes <= MAX_FILE_BYTES, INVALID);
            if self.blobs.is_none() {
                self.blobs = Some(tempfile::tempdir_in(root)?);
            }
            let name = self
                .blobs
                .as_ref()
                .context(INVALID)?
                .path()
                .join(self.entries.len().to_string());
            copy(stream, &mut File::create_new(name)?, bytes)?;
        }
        self.entries.push((path, bytes.map(|_| executable)));
        Ok(())
    }

    pub fn apply(self, root: &Path) -> Result<()> {
        if self.entries.is_empty() {
            return Ok(());
        }
        let hashes = if let Some(dir) = &self.blobs {
            let mut names = tempfile::tempfile_in(root)?;
            let name = dir
                .path()
                .file_name()
                .and_then(|name| name.to_str())
                .context(INVALID)?;
            for (i, (_, file)) in self.entries.iter().enumerate() {
                if file.is_some() {
                    writeln!(names, "{name}/{i}")?;
                }
            }
            batch(
                root,
                &["hash-object", "-w", "--no-filters", "--stdin-paths"],
                names,
                None,
            )?
        } else {
            Vec::new()
        };
        let mut hashes = std::str::from_utf8(&hashes)?.lines();
        let mut updates = tempfile::tempfile_in(root)?;
        for (path, file) in self.entries {
            let (mode, oid) = if let Some(executable) = file {
                (
                    if executable { "100755" } else { "100644" },
                    hashes.next().context(INVALID)?,
                )
            } else {
                ("0", "0000000000000000000000000000000000000000")
            };
            write!(updates, "{mode} {oid}\t{path}\0")?;
        }
        batch(root, &["update-index", "-z", "--index-info"], updates, None)?;
        Ok(())
    }
}

//! Keep a single inventory for project copies and machine restores. Hash the
//! uploaded bytes in the archive stream, never a second read of the source.
use std::collections::{BTreeMap, HashSet};
use std::io::{self, Read};
use std::path::{Path, PathBuf};

use anyhow::{ensure, Result};
use rusqlite::{types::ValueRef, Connection, OpenFlags, OptionalExtension};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use crate::{uploads, workspace};

#[derive(Serialize, Deserialize)]
pub struct Inventory {
    history: History,
    files: Vec<String>,
    digest: [u8; 32],
}

#[derive(Default)]
pub(super) struct Files {
    names: Vec<String>,
    hash: Sha256,
}

struct Measured<'a, R>(&'a mut R, &'a mut Sha256);

impl<R: Read> Read for Measured<'_, R> {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        let n = self.0.read(buf)?;
        self.1.update(&buf[..n]);
        Ok(n)
    }
}

impl Files {
    pub(super) fn record<'a>(
        &'a mut self,
        name: String,
        bytes: u64,
        input: &'a mut impl Read,
    ) -> impl Read + 'a {
        self.names.push(name);
        self.hash.update(bytes.to_be_bytes());
        Measured(input, &mut self.hash)
    }

    pub(super) fn finish(self, history: History) -> Inventory {
        Inventory {
            history,
            files: self.names,
            digest: self.hash.finalize().into(),
        }
    }
}

// An older copy of the database can have the right installation key and
// all the same thread ids. Verify the exact archived prefixes, permitting
// new turns after the snapshot. Stream stored bytes in primary-key order
// without materializing an additional transcript.
#[derive(Serialize, Deserialize)]
pub(super) struct History {
    // Keep the middle count at zero for v3 receipt compatibility.
    lengths: BTreeMap<String, (u32, u32, bool)>,
    digest: [u8; 32],
}

impl History {
    pub fn capture(db: &Connection, ids: HashSet<String>) -> Result<Self> {
        let mut lengths = BTreeMap::new();
        let mut count = db.prepare_cached(
            "SELECT (SELECT COUNT(*) FROM items WHERE session=?1),
                    EXISTS(SELECT 1 FROM sessions WHERE id=?1)",
        )?;
        for id in ids {
            let size = count.query_row([&id], |row| Ok((row.get(0)?, 0, row.get(1)?)))?;
            lengths.insert(id, size);
        }
        let digest = Self::measure(db, &lengths)?;
        Ok(Self { lengths, digest })
    }

    fn measure(db: &Connection, lengths: &BTreeMap<String, (u32, u32, bool)>) -> Result<[u8; 32]> {
        let mut hash = Sha256::new();
        let mut run = db.prepare_cached(
            "SELECT json_extract(timeline,'$.active'),json_type(timeline,'$.pending') IS NOT NULL
             FROM sessions WHERE id=?1",
        )?;
        let mut messages = db.prepare_cached(
            "SELECT ord,seq,id,body,point,at,parent,upload_ids FROM items
             WHERE session=?1 ORDER BY ord LIMIT ?2",
        )?;
        let columns = messages.column_count();
        for (id, &(items, retired, persisted)) in lengths {
            ensure!(retired == 0, "receipt covers deleted revisions");
            // A first prompt may materialize an empty Hub row. A new
            // execution context, even in that empty thread, invalidates it.
            let current = run
                .query_row([id], |row| {
                    Ok((row.get::<_, Option<String>>(0)?, row.get::<_, bool>(1)?))
                })
                .optional()?;
            ensure!(!persisted || current.is_some(), "missing session");
            let (active, pending) = current.unwrap_or_default();
            ensure!(!pending, "wait for the workspace change");
            hash.update(serde_json::to_vec(&(id, active))?);
            let mut rows = messages.query(rusqlite::params![id, items])?;
            for _ in 0..items {
                let row = rows
                    .next()?
                    .ok_or_else(|| anyhow::anyhow!("incomplete history"))?;
                for i in 0..columns {
                    match row.get_ref(i)? {
                        ValueRef::Null => hash.update([0]),
                        ValueRef::Integer(n) => {
                            hash.update([1]);
                            hash.update(n.to_be_bytes());
                        }
                        ValueRef::Text(text) | ValueRef::Blob(text) => {
                            hash.update([2]);
                            hash.update((text.len() as u64).to_be_bytes());
                            hash.update(text);
                        }
                        ValueRef::Real(_) => anyhow::bail!("invalid history field"),
                    }
                }
            }
        }
        Ok(hash.finalize().into())
    }
}

impl Inventory {
    fn verify(self, db: &Connection, data: &Path) -> Result<bool> {
        let snapshot = db.unchecked_transaction()?;
        if History::measure(&snapshot, &self.history.lengths)? != self.history.digest {
            return Ok(false);
        }
        drop(snapshot);
        let root = data.join("uploads");
        let mut files = Files::default();
        let mut remaining = super::LIMIT;
        for name in self.files {
            ensure!(uploads::directory(&root), "invalid uploads directory");
            let mut file = workspace::open_regular(&root, Path::new(&name))?;
            let bytes = file.metadata()?.len();
            ensure!(
                workspace::single_link(&file)?
                    && bytes <= weft_proto::UPLOAD_LIMIT
                    && bytes <= remaining,
                "attachment changed"
            );
            remaining -= bytes;
            super::copy_exact(
                &mut files.record(name, bytes, &mut file),
                &mut io::sink(),
                bytes,
            )?;
            ensure!(file.read(&mut [0])? == 0, "attachment changed");
        }
        Ok(self.digest == <[u8; 32]>::from(files.hash.finalize()))
    }
}

// Bind a source receipt to its database, directories and persisted sessions.
// The client keeps it inside the encrypted archive. Failed exports and backups
// from other clients cannot rotate a still-usable receipt out of the database.
fn identity(db: &Connection) -> Result<ring::hmac::Key> {
    let key: Vec<u8> = db.query_row("SELECT secret FROM archive_identity WHERE id=1", [], |r| {
        r.get(0)
    })?;
    Ok(ring::hmac::Key::new(ring::hmac::HMAC_SHA256, &key))
}

pub fn proof(data: &Path, receipt: &str, inventory: &Inventory) -> Result<String> {
    let db = Connection::open_with_flags(data.join("daemon.db"), OpenFlags::SQLITE_OPEN_READ_ONLY)?;
    let required = serde_json::to_string(inventory)?;
    let tag = ring::hmac::sign(&identity(&db)?, format!("{receipt}{required}").as_bytes());
    Ok(serde_json::to_string(&(tag.as_ref(), required))?)
}

pub fn matches(data: &Path, digest: &str, proof: Option<&str>) -> Result<bool> {
    let db = Connection::open_with_flags(data.join("daemon.db"), OpenFlags::SQLITE_OPEN_READ_ONLY)?;
    let required: String = if let Some(proof) = proof {
        let (tag, required): (Vec<u8>, String) = serde_json::from_str(proof)?;
        ring::hmac::verify(
            &identity(&db)?,
            format!("{digest}{required}").as_bytes(),
            &tag,
        )
        .map_err(|_| anyhow::anyhow!("invalid archive receipt"))?;
        required
    } else {
        let Some(required) = db
            .query_row(
                "SELECT required FROM archive_receipts WHERE digest=?1",
                [digest],
                |r| r.get::<_, String>(0),
            )
            .optional()?
        else {
            return Ok(false);
        };
        required
    };
    let inventory: Inventory = serde_json::from_str(&required)?;
    inventory.verify(&db, data)
}

// Only the receiver records plain directories. Keep their identities out
// of the portable layout and never infer a restore from a missing .git.
pub(super) fn local_layout(
    layout: &super::Layout,
    paths: &[PathBuf],
    stages: &[PathBuf],
) -> Result<String> {
    let mut plain = BTreeMap::new();
    for ((tree, path), stage) in layout.folders.iter().zip(paths).zip(stages) {
        if tree.is_some() && !stage.join(".git").try_exists()? {
            plain.insert(path, super::FileId::read(&stage.symlink_metadata()?)?);
        }
    }
    let mut local = serde_json::to_value(layout)?;
    local["plain"] = serde_json::to_value(plain)?;
    Ok(serde_json::to_string(&local)?)
}

// The offline operator, never a path from a remote request, identifies
// a plain folder installed before receipts carried directory identities.
pub(crate) fn confirm_checkout(
    data: &Path,
    path: &Path,
    records: &std::collections::HashMap<String, weft_proto::SessionSpec>,
) -> Result<()> {
    ensure!(path.is_absolute(), "choose the full checkout directory");
    let (dir, id) = super::directory(
        path.to_str()
            .ok_or_else(|| anyhow::anyhow!("invalid directory"))?,
    )?;
    let project = dir
        .ancestors()
        .nth(3)
        .ok_or_else(|| anyhow::anyhow!("invalid checkout path"))?;
    ensure!(
        dir.parent() == Some(&project.join(".weft/worktrees"))
            && !dir.join(".git").try_exists()?
            && !dir.starts_with(data.canonicalize()?),
        "choose a plain checkout from an older restore"
    );
    let db =
        Connection::open_with_flags(data.join("daemon.db"), OpenFlags::SQLITE_OPEN_READ_WRITE)?;
    // More than one older receipt may mention the same project. Never
    // replace a confirmed identity or authorize its replacement via another.
    let key = dir
        .to_str()
        .ok_or_else(|| anyhow::anyhow!("invalid checkout path"))?;
    let mut saved = db.prepare(
        "SELECT entry.value FROM archive_receipts, json_each(layout, '$.confirmed') AS entry
         WHERE entry.key = ?1",
    )?;
    for entry in saved.query_map([key], |row| row.get::<_, String>(0))? {
        ensure!(
            serde_json::from_str::<super::FileId>(&entry?)? == id,
            "the confirmed directory has been replaced"
        );
    }
    let mut query = db.prepare(
        "SELECT rowid, layout, json_extract(required, '$.history') FROM archive_receipts
         WHERE layout IS NOT NULL AND json_type(layout,'$.plain') IS NULL",
    )?;
    let mut rows = query.query([])?;
    while let Some(row) = rows.next()? {
        let mut local: serde_json::Value = serde_json::from_str(row.get_ref(1)?.as_str()?)?;
        let layout: super::Layout = serde_json::from_value(local.clone())?;
        if !layout
            .paths(project, true)
            .unwrap_or_default()
            .contains(&dir)
            && !layout
                .paths(project.parent().unwrap_or(project), false)?
                .contains(&dir)
        {
            continue;
        }
        let Some(record) = row.get::<_, Option<String>>(2)? else {
            continue;
        };
        let history: History = serde_json::from_str(&record)?;
        let matches = |root: &str, cwd: &str, branch: Option<&str>| {
            branch.is_some()
                && Path::new(cwd) == dir
                && workspace::expand_home(root)
                    .canonicalize()
                    .is_ok_and(|r| r == project)
        };
        let mut bound = false;
        for (thread, &(_, _, persisted)) in &history.lengths {
            let Some(spec) = records.get(thread) else {
                continue;
            };
            if matches(&spec.root, &spec.cwd, spec.worktree.as_deref()) {
                bound = true;
                break;
            }
            // A restored thread can already be back at the project root.
            // Use only runs that were persisted in the installed history.
            if persisted {
                let timeline: crate::session::runs::Timeline = db.query_row(
                    "SELECT timeline FROM sessions WHERE id=?1",
                    [thread],
                    |row| crate::store::json_field(row, 0),
                )?;
                if timeline.parts.iter().any(|part| {
                    let loc = &part.location;
                    matches(&loc.root, &loc.cwd, loc.worktree.as_deref())
                }) || timeline
                    .empty
                    .iter()
                    .any(|(cwd, branch)| matches(&spec.root, cwd, Some(branch)))
                {
                    bound = true;
                    break;
                }
            }
        }
        if !bound || History::measure(&db, &history.lengths).ok() != Some(history.digest) {
            continue;
        }
        if local
            .get("confirmed")
            .and_then(|dirs| dirs.get(key))
            .is_some()
        {
            return Ok(());
        }
        local["confirmed"][key] = serde_json::to_value(id)?;
        db.execute(
            "UPDATE archive_receipts SET layout=?1 WHERE rowid=?2",
            rusqlite::params![serde_json::to_string(&local)?, row.get::<_, i64>(0)?],
        )?;
        return Ok(());
    }
    anyhow::bail!("no older installation receipt matches this checkout")
}

pub(crate) fn restored_checkouts(
    data: &Path,
    candidates: &[(PathBuf, super::FileId)],
) -> Result<HashSet<PathBuf>> {
    let mut found = HashSet::new();
    if candidates.is_empty() {
        return Ok(found);
    }
    let db = Connection::open_with_flags(data.join("daemon.db"), OpenFlags::SQLITE_OPEN_READ_ONLY)?;
    // Older layouts have no installation path. A thread ID can outlive
    // its original project, so it cannot establish directory ownership.
    let mut receipts = db.prepare(
        "SELECT coalesce(json_extract(layout, '$.plain'), json_extract(layout, '$.confirmed'))
         FROM archive_receipts WHERE layout IS NOT NULL",
    )?;
    let candidates: BTreeMap<_, _> = candidates.iter().map(|(path, id)| (path, id)).collect();
    let mut rows = receipts.query([])?;
    while let Some(row) = rows.next()? {
        let Some(record) = row.get::<_, Option<String>>(0)? else {
            continue;
        };
        let dirs: BTreeMap<PathBuf, super::FileId> = serde_json::from_str(&record)?;
        for (path, expected) in dirs {
            if candidates.get(&path).copied() == Some(&expected) {
                found.insert(path);
            }
        }
    }
    Ok(found)
}

#[tokio::test]
async fn only_a_plain_installed_checkout_can_be_reused_without_git() -> Result<()> {
    let tmp = tempfile::tempdir()?;
    let root = tmp.path().canonicalize()?;
    let db = Connection::open(root.join("daemon.db"))?;
    db.execute_batch("CREATE TABLE archive_receipts(layout,required)")?;
    let mut layout = super::Layout::default();
    layout.folders.extend([
        None,
        Some(super::layout::Checkout {
            parent: 0,
            branch: "test".into(),
        }),
    ]);
    let paths = layout.paths(&root, true)?;
    let tree = &paths[1];
    std::fs::create_dir_all(tree)?;
    let cwd = tree.to_string_lossy().to_string();
    let spec = serde_json::from_value(serde_json::json!({
        "id":"test", "run_id":"run", "project_id":"project", "preset_id":"preset",
        "root":root, "cwd":tree, "worktree":"test", "archived":false
    }))?;
    let scan = || restored_checkouts(&root, &[super::directory(&cwd)?]);
    assert!(scan()?.is_empty());
    let receipt = local_layout(&layout, &paths, &paths)?;
    db.execute("INSERT INTO archive_receipts VALUES (?1, '{}')", [receipt])?;
    assert!(scan()?.contains(tree));
    let wake = crate::worktree::wake_directory(&root, &spec)
        .await
        .map_err(anyhow::Error::msg)?;
    assert_ne!(
        wake,
        crate::worktree::identity(&cwd)
            .await
            .map_err(anyhow::Error::msg)?
    );
    std::fs::rename(tree, root.join("moved"))?;
    std::fs::create_dir(tree)?;
    assert!(scan()?.is_empty());
    assert!(crate::worktree::wake_directory(&root, &spec).await.is_err());
    db.execute(
        "INSERT INTO archive_receipts VALUES (?1, ?2)",
        [
            serde_json::to_string(&layout)?,
            r#"{"history":{"lengths":{"example":[1,0,true]}}}"#.to_owned(),
        ],
    )?;
    assert!(scan()?.is_empty());
    Ok(())
}

#[tokio::test]
async fn files_only_copy_of_a_restored_checkout_keeps_its_draft() -> Result<()> {
    tokio::task::spawn_blocking(|| -> Result<()> {
        let tmp = tempfile::tempdir()?;
        let dir = tmp.path().canonicalize()?;
        let project = dir.join("repo");
        let data = dir.join("daemon");
        std::fs::create_dir(&project)?;
        std::fs::create_dir(&data)?;
        let init = std::process::Command::new("git")
            .args(["init", "-q", "--template="])
            .current_dir(&project)
            .output()?;
        ensure!(init.status.success());
        std::fs::create_dir_all(project.join(".git/info"))?;
        std::fs::write(project.join(".git/info/exclude"), ".weft/\n")?;
        let mut layout = super::Layout::default();
        layout.folders.extend([
            None,
            Some(super::layout::Checkout {
                parent: 0,
                branch: "draft".into(),
            }),
        ]);
        let paths = layout.paths(&project, true)?;
        let tree = &paths[1];
        std::fs::create_dir_all(tree)?;
        std::fs::write(tree.join("draft.txt"), "copy me")?;
        let db = Connection::open(data.join("daemon.db"))?;
        crate::store::schema(&db)?;
        db.execute(
            "INSERT INTO archive_receipts(digest,required,layout) VALUES ('test','{}',?1)",
            [local_layout(&layout, &paths, &paths)?],
        )?;
        let mut config = crate::session::Config {
            data_dir: data.clone(),
            ..Default::default()
        };
        let roots = [tree.to_string_lossy().into_owned()];
        let (stats, _, _) =
            super::pack(&config, &mut tempfile::tempfile()?, Some(&[]), &roots, None)?;
        assert_eq!(stats.files, 1);
        assert!(!stats.git);
        config.sessions.insert(
            "test".into(),
            serde_json::from_value(serde_json::json!({
                "id":"test", "run_id":"run", "project_id":"project", "preset_id":"preset",
                "root":project, "cwd":tree, "worktree":"draft", "archived":false
            }))?,
        );
        db.execute(
            "UPDATE archive_receipts SET layout=?1",
            [serde_json::to_string(&layout)?],
        )?;
        assert!(super::pack(&config, &mut tempfile::tempfile()?, Some(&[]), &roots, None).is_err());
        let timeline = serde_json::json!({"parts":[{"location":{
            "end":1,"cli":"codex","model":null,"root":project,"cwd":tree,"worktree":"draft"
        }}]});
        db.execute(
            "INSERT INTO sessions(id,timeline) VALUES ('test',?1)",
            [timeline.to_string()],
        )?;
        let history = History::capture(&db, HashSet::from(["test".to_owned()]))?;
        db.execute(
            "UPDATE archive_receipts SET required=?1",
            [serde_json::json!({"history":history}).to_string()],
        )?;
        assert!(confirm_checkout(&data, tree, &Default::default()).is_err());
        let mut previous = config.sessions.clone();
        let source = previous.get_mut("test").unwrap();
        source.cwd = source.root.clone();
        source.worktree = None;
        confirm_checkout(&data, tree, &previous)?;
        confirm_checkout(&data, tree, &config.sessions)?;
        assert_eq!(
            super::pack(&config, &mut tempfile::tempfile()?, Some(&[]), &roots, None)?
                .0
                .files,
            1
        );
        std::fs::rename(tree, dir.join("old"))?;
        std::fs::create_dir(tree)?;
        assert!(confirm_checkout(&data, tree, &config.sessions).is_err());
        assert!(restored_checkouts(&data, &[super::directory(&roots[0])?])?.is_empty());
        std::fs::remove_dir(tree)?;
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(dir.join("old"), tree)?;
            assert!(
                super::pack(&config, &mut tempfile::tempfile()?, Some(&[]), &roots, None).is_err()
            );
            std::fs::remove_file(tree)?;
        }
        let foreign = dir.join("other");
        std::fs::create_dir(&foreign)?;
        for args in [
            vec!["init", "-q", "--template="],
            vec![
                "-c",
                "user.name=Test",
                "-c",
                "user.email=test@example.invalid",
                "-c",
                "commit.gpgSign=false",
                "commit",
                "-qm",
                "base",
                "--allow-empty",
            ],
            vec!["worktree", "add", "-b", "draft", tree.to_str().unwrap()],
        ] {
            ensure!(std::process::Command::new("git")
                .args(args)
                .current_dir(&foreign)
                .output()?
                .status
                .success());
        }
        assert!(super::pack(&config, &mut tempfile::tempfile()?, Some(&[]), &roots, None).is_err());
        Ok(())
    })
    .await?
}

/// The first directory is always the newly published root. Its file
/// identity locates the installed layout before a retry can verify the
/// identities of all its checkouts and the complete installation receipt.
pub(crate) fn installed(data: &Path, digest: &str, root: &Path) -> Result<super::Layout> {
    let db = Connection::open_with_flags(data.join("daemon.db"), OpenFlags::SQLITE_OPEN_READ_ONLY)?;
    let dirs = super::directories(&[root.to_string_lossy().into_owned()])?;
    let key = super::receipt(digest, &dirs, None)?;
    let row: Option<String> = db
        .query_row(
            "SELECT layout FROM archive_receipts WHERE origin=?1",
            [key],
            |row| row.get(0),
        )
        .optional()?;
    serde_json::from_str(&row.ok_or_else(|| anyhow::anyhow!("installation unconfirmed"))?)
        .map_err(Into::into)
}

pub fn committed(data: &Path, restoration: &str) -> Result<bool> {
    let db = Connection::open_with_flags(data.join("daemon.db"), OpenFlags::SQLITE_OPEN_READ_ONLY)?;
    let mut stmt = db.prepare("SELECT 1 FROM archive_receipts WHERE restoration=?1")?;
    Ok(stmt.exists([restoration])?)
}

pub fn release(data: &Path, restoration: &str) -> Result<()> {
    let db =
        Connection::open_with_flags(data.join("daemon.db"), OpenFlags::SQLITE_OPEN_READ_WRITE)?;
    db.execute(
        "UPDATE archive_receipts SET restoration=NULL WHERE restoration=?1",
        [restoration],
    )?;
    Ok(())
}

#[test]
fn v3_receipts_keep_the_transcript_check_and_reject_unverifiable_prefixes() -> Result<()> {
    let db = Connection::open_in_memory()?;
    crate::store::schema(&db)?;
    db.execute_batch(
        "INSERT INTO sessions(id) VALUES('s');
         INSERT INTO items(session,ord,seq,id,body) VALUES('s',0,1,'m','{}');",
    )?;
    let mut history = History::capture(&db, HashSet::from(["s".into()]))?;
    assert_eq!(history.lengths["s"], (1, 0, true));
    db.execute(
        "INSERT INTO items(session,ord,seq,id,body) VALUES('s',1,2,'n','{}')",
        [],
    )?;
    assert_eq!(History::measure(&db, &history.lengths)?, history.digest);
    db.execute("UPDATE items SET body='changed' WHERE ord=0", [])?;
    assert_ne!(History::measure(&db, &history.lengths)?, history.digest);
    history.lengths.insert("s".into(), (1, 1, true));
    assert!(History::measure(&db, &history.lengths).is_err());
    Ok(())
}

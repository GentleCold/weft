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

pub(crate) fn restored_checkouts(
    data: &Path,
    root: &Path,
    candidates: Vec<(String, String)>,
) -> Result<Vec<String>> {
    let db = Connection::open_with_flags(data.join("daemon.db"), OpenFlags::SQLITE_OPEN_READ_ONLY)?;
    let mut receipts = db.prepare(
        "SELECT json_extract(layout, '$.plain'),
         CASE WHEN json_type(layout, '$.plain') IS NULL THEN layout END,
         CASE WHEN json_type(layout, '$.plain') IS NULL THEN json_extract(required, '$.history.lengths') END
         FROM archive_receipts WHERE layout IS NOT NULL"
    )?;
    let mut rows = receipts.query([])?;
    let mut found = HashSet::new();
    while let Some(row) = rows.next()? {
        if let Some(plain) = row.get::<_, Option<String>>(0)? {
            let dirs: BTreeMap<String, super::FileId> = serde_json::from_str(&plain)?;
            for (_, cwd) in &candidates {
                if let Some(expected) = dirs.get(cwd) {
                    if super::directory(cwd).is_ok_and(|(_, id)| id == *expected) {
                        found.insert(cwd.clone());
                    }
                }
            }
            continue;
        }
        // Earlier installations recorded the incoming thread IDs and
        // the exact folder layout, but no per-checkout file identity.
        let layout: super::Layout = serde_json::from_str(&row.get::<_, String>(1)?)?;
        let ids: serde_json::Value = serde_json::from_str(&row.get::<_, String>(2)?)?;
        let paths = layout.paths(root, true).unwrap_or_default();
        let restored = layout.paths(root.parent().unwrap_or(root), false)?;
        for (id, cwd) in &candidates {
            if ids.get(id).is_some() && paths.iter().chain(&restored).any(|p| p == Path::new(cwd)) {
                found.insert(cwd.clone());
            }
        }
    }
    Ok(found.into_iter().collect())
}

#[test]
fn only_a_plain_installed_checkout_can_be_reused_without_git() -> Result<()> {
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
    let scan = || restored_checkouts(&root, &root, vec![("example".into(), cwd.clone())]);
    assert!(scan()?.is_empty());
    let receipt = local_layout(&layout, &paths, &paths)?;
    db.execute("INSERT INTO archive_receipts VALUES (?1, '{}')", [receipt])?;
    assert_eq!(scan()?.as_slice(), std::slice::from_ref(&cwd));
    std::fs::rename(tree, root.join("moved"))?;
    std::fs::create_dir(tree)?;
    assert!(scan()?.is_empty());
    db.execute(
        "INSERT INTO archive_receipts VALUES (?1, ?2)",
        [
            serde_json::to_string(&layout)?,
            r#"{"history":{"lengths":{"example":[1,0,true]}}}"#.to_owned(),
        ],
    )?;
    assert_eq!(scan()?, [cwd]);
    Ok(())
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

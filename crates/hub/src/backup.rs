use std::fs::File;
use std::path::{Path, PathBuf};

use anyhow::{ensure, Context};
use base64::Engine;
use rusqlite::{params, Connection};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tempfile::NamedTempFile;
use weft_proto::{now_ms, PROTOCOL_VERSION};

use crate::state::Hub;
use crate::store::{Store, BOTS, MACHINES, PROJECTS, SESSIONS, SETTINGS};

#[derive(Serialize, Deserialize)]
pub struct Snapshot {
    protocol: u32,
    pub created: u64,
    pub records: Vec<(String, String, String)>,
}

#[derive(Serialize, Deserialize)]
pub struct Archive {
    pub snapshot: Snapshot,
    checksum: String,
}

fn checksum(snapshot: &Snapshot) -> anyhow::Result<String> {
    Ok(base64::engine::general_purpose::STANDARD
        .encode(Sha256::digest(serde_json::to_vec(snapshot)?)))
}

pub fn archive(store: &Store) -> anyhow::Result<Archive> {
    let snapshot = Snapshot {
        protocol: PROTOCOL_VERSION,
        created: now_ms(),
        records: store.snapshot()?,
    };
    Ok(Archive {
        checksum: checksum(&snapshot)?,
        snapshot,
    })
}

pub fn save(store: &Store) -> anyhow::Result<PathBuf> {
    let archive = archive(store)?;
    let directory = weft_common::data_dir(Some(store.directory.join("backups")))?;
    let destination = directory.join(format!("hub-{}.json", archive.snapshot.created));
    let mut output = NamedTempFile::new_in(&directory)?;
    serde_json::to_writer(&mut output, &archive)?;
    output.as_file().sync_all()?;
    read(output.path())?;
    output.persist_noclobber(&destination)?;
    Ok(destination)
}

pub fn read(path: &Path) -> anyhow::Result<Snapshot> {
    let archive: Archive =
        serde_json::from_reader(File::open(path)?).context("not a Weft hub backup")?;
    let snapshot = archive.snapshot;
    ensure!(
        archive.checksum == checksum(&snapshot)?,
        "backup checksum mismatch"
    );
    ensure!(
        snapshot.protocol == PROTOCOL_VERSION,
        "use a hub matching backup protocol {}",
        snapshot.protocol
    );
    for key in ["token", "relay"] {
        ensure!(
            snapshot.records.iter().any(|(kind, id, body)| {
                kind == SETTINGS
                    && id == key
                    && serde_json::from_str::<String>(body).is_ok_and(|value| !value.is_empty())
            }),
            "backup is missing the hub {key}"
        );
    }
    Ok(snapshot)
}

pub fn restore(directory: &Path, path: &Path, verify_only: bool) -> anyhow::Result<()> {
    let snapshot = read(path)?;
    if !verify_only {
        for file in ["hub.db", "hub.db-shm", "hub.db-wal", "hub.db-journal"] {
            ensure!(
                !directory.join(file).try_exists()?,
                "use a new data directory; {file} already exists"
            );
        }
    }
    let staged = NamedTempFile::new_in(directory)?;
    let mut conn = Connection::open(staged.path())?;
    let tx = conn.transaction()?;
    tx.execute_batch(crate::store::SCHEMA)?;
    for (kind, id, body) in &snapshot.records {
        ensure!(
            matches!(
                kind.as_str(),
                SETTINGS | MACHINES | PROJECTS | BOTS | SESSIONS
            ),
            "unknown record type"
        );
        if kind != SETTINGS {
            let value: serde_json::Value = serde_json::from_str(body)?;
            ensure!(
                value["id"].as_str() == Some(id.as_str()),
                "record id mismatch"
            );
        }
        tx.execute(
            "INSERT INTO records VALUES (?1, ?2, ?3)",
            params![kind, id, body],
        )?;
    }
    tx.execute(
        "INSERT OR REPLACE INTO records VALUES (?1, 'generation', ?2)",
        params![SETTINGS, now_ms().to_string()],
    )?;
    tx.commit()?;
    drop(conn);
    let hub = Hub::load(Store::open(staged.path())?)?;
    hub.meeting()?;
    hub.validate()?;
    drop(hub);
    if !verify_only {
        let conn = Connection::open(staged.path())?;
        conn.pragma_update(None, "journal_mode", "DELETE")?;
        drop(conn);
        staged.as_file().sync_all()?;
        staged.persist_noclobber(directory.join("hub.db"))?;
    }
    Ok(())
}

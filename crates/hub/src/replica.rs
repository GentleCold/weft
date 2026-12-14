use std::fs::File;
use std::io::Write;
use std::path::Path;
use std::sync::Arc;
use std::time::Duration;

use anyhow::{ensure, Context};
use axum::extract::ws::WebSocketUpgrade;
use axum::extract::State;
use axum::response::Response;
use axum::routing::any;
use axum::Router;
use serde::{Deserialize, Serialize};
use tempfile::NamedTempFile;
use weft_common::relay::{self, Heard, Meeting};
use weft_common::{new_id, same, serve};
use weft_proto::now_ms;

use crate::backup::{self, Snapshot};
use crate::store::{Store, SETTINGS};

pub const KEY: &str = "replica.json";
const CURRENT: &str = "standby.json";
const PREVIOUS: &str = "standby-previous.json";
const NODE: &str = "replication";

#[derive(Serialize, Deserialize)]
struct Credentials {
    relay: String,
    token: String,
    secret: String,
}

impl Credentials {
    fn load(directory: &Path) -> anyhow::Result<Self> {
        let file =
            File::open(directory.join(KEY)).context("copy replica.json from the primary first")?;
        let keys: Self = serde_json::from_reader(file)?;
        ensure!(
            keys.secret.len() == 64 && keys.secret != keys.token && !keys.token.is_empty(),
            "invalid replication credentials"
        );
        Ok(keys)
    }

    fn check(&self, snapshot: &Snapshot) -> anyhow::Result<()> {
        for (name, expected) in [("token", &self.token), ("relay", &self.relay)] {
            ensure!(
                snapshot.records.iter().any(|(kind, id, body)| {
                    kind == SETTINGS
                        && id == name
                        && serde_json::from_str::<String>(body)
                            .is_ok_and(|value| value == *expected)
                }),
                "replica belongs to another hub"
            );
        }
        Ok(())
    }
}

pub fn create(directory: &Path) -> anyhow::Result<()> {
    let database = directory.join("hub.db");
    ensure!(database.is_file(), "start the primary first");
    let store = Store::open(&database)?;
    let credentials = Credentials {
        relay: store
            .get(SETTINGS, "relay")?
            .context("configure the relay first")?,
        token: store
            .get(SETTINGS, "token")?
            .context("start the primary first")?,
        secret: format!("{}{}", new_id(), new_id()),
    };
    let mut output = NamedTempFile::new_in(directory)?;
    serde_json::to_writer(&mut output, &credentials)?;
    output.as_file().sync_all()?;
    output.persist_noclobber(directory.join(KEY))?;
    println!("Created private replica.json. Restart the primary and transfer the file privately to each standby.");
    Ok(())
}

pub fn listen(
    directory: &Path,
    meeting: &Meeting,
    token: &str,
    store: Store,
) -> anyhow::Result<()> {
    if !directory.join(KEY).try_exists()? {
        return Ok(());
    }
    let keys = Credentials::load(directory)?;
    if !same(&keys.token, token) || keys.relay != meeting.relay {
        tracing::warn!(
            "replication disabled: replace stale replica.json after a token or relay change"
        );
        return Ok(());
    }
    let psk = relay::psk(&keys.secret);
    let router = Router::new()
        .route("/ws", any(upgrade))
        .with_state(Arc::new((store, keys)));
    let meeting = meeting.clone();
    tokio::spawn(async move {
        let local = ([127, 0, 0, 1], 0).into();
        if let Err(error) =
            serve::serve(local, router, meeting, NODE.into(), move || vec![psk]).await
        {
            tracing::error!(%error, "replication stopped");
        }
    });
    Ok(())
}

async fn upgrade(
    ws: WebSocketUpgrade,
    State(source): State<Arc<(Store, Credentials)>>,
) -> Response {
    ws.max_message_size(256)
        .on_upgrade(move |mut socket| async move {
            let Some(secret) = serve::hello(&mut socket).await else {
                return;
            };
            if !same(secret.as_str(), &source.1.secret) {
                return;
            }
            let result = tokio::task::spawn_blocking(move || {
                let archive = backup::archive(&source.0)?;
                source.1.check(&archive.snapshot)?;
                serve::frame(&archive)
            })
            .await;
            if let Ok(Ok(frame)) = result {
                let _ = socket.send(frame).await;
            }
        })
}

fn lock(directory: &Path) -> anyhow::Result<File> {
    let file = File::options()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .open(directory.join("standby.lock"))?;
    file.try_lock()
        .context("stop the other standby operation first")?;
    ensure!(
        !directory.join("hub.db").try_exists()?,
        "use a new directory without a primary database"
    );
    Ok(file)
}

async fn fetch(keys: &Credentials) -> anyhow::Result<String> {
    let meeting = Meeting::new(&keys.relay, &keys.token);
    let mut tunnel = relay::dial(&meeting, NODE, &relay::psk(&keys.secret)).await?;
    tunnel.send(&keys.secret).await?;
    loop {
        match tunnel.recv().await? {
            Some(Heard::Text(text)) => return Ok(text),
            Some(Heard::Ping) => tunnel.pong().await?,
            Some(Heard::Pong) => (),
            None => anyhow::bail!("primary closed the connection before sending a snapshot"),
        }
    }
}

fn accept(directory: &Path, keys: &Credentials, text: &str) -> anyhow::Result<()> {
    let current = directory.join(CURRENT);
    let mut staged = NamedTempFile::new_in(directory)?;
    staged.write_all(text.as_bytes())?;
    staged.as_file().sync_all()?;
    let next = backup::read(staged.path())?;
    keys.check(&next)?;
    let previous = if current.try_exists()? {
        match backup::read(&current) {
            Ok(snapshot) => Some(snapshot),
            Err(error) => {
                tracing::warn!(%error, "unreadable snapshot; verifying a replacement");
                None
            }
        }
    } else {
        None
    };
    if let Some(older) = &previous {
        keys.check(older)?;
        ensure!(
            next.created >= older.created,
            "older snapshot refused; check primary clock"
        );
    }
    if previous
        .as_ref()
        .is_none_or(|older| older.records != next.records)
    {
        backup::restore(directory, staged.path(), true)?;
        if current.exists() {
            let mut preserved = NamedTempFile::new_in(directory)?;
            std::io::copy(&mut File::open(&current)?, &mut preserved)?;
            preserved.as_file().sync_all()?;
            let name = if previous.is_some() {
                PREVIOUS
            } else {
                "standby-invalid.json"
            };
            preserved.persist(directory.join(name))?;
        }
        tracing::info!(
            records = next.records.len(),
            "verified new standby snapshot"
        );
    }
    staged.persist(current)?;
    Ok(())
}

pub async fn follow(directory: &Path, once: bool) -> anyhow::Result<()> {
    let _lock = lock(directory)?;
    let keys = Credentials::load(directory)?;
    loop {
        let sync = async {
            let text = tokio::time::timeout(Duration::from_secs(25), fetch(&keys)).await??;
            tokio::task::block_in_place(|| accept(directory, &keys, &text))
        };
        tokio::select! {
            _ = tokio::signal::ctrl_c() => return Ok(()),
            result = sync => match result {
                result if once => return result,
                Err(error) => tracing::warn!(%error, "standby sync failed; keeping last copy"),
                Ok(()) => (),
            },
        }
        tokio::select! {
            _ = tokio::signal::ctrl_c() => return Ok(()),
            _ = tokio::time::sleep(Duration::from_secs(30)) => (),
        }
    }
}

pub fn status(directory: &Path) -> anyhow::Result<()> {
    let snapshot = backup::read(&directory.join(CURRENT))?;
    Credentials::load(directory)?.check(&snapshot)?;
    println!(
        "Last verified snapshot: {} seconds ago, {} records. Previous copy: {}.",
        now_ms().saturating_sub(snapshot.created) / 1000,
        snapshot.records.len(),
        directory.join(PREVIOUS).is_file()
    );
    Ok(())
}

pub fn promote(directory: &Path, stopped: bool) -> anyhow::Result<()> {
    ensure!(
        stopped,
        "disable the old primary first, then pass --primary-stopped"
    );
    let _lock = lock(directory)?;
    status(directory)?;
    backup::restore(directory, &directory.join(CURRENT), false)?;
    println!("Promoted. Start this hub normally; do not restart the old primary.");
    Ok(())
}

//! Explicit access to the machine's harness settings, never its login store.
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::Ordering;

use anyhow::{ensure, Context};
use base64::Engine;
use sha2::{Digest, Sha256};
use weft_proto::{Cli, Reply};

const MAX: usize = 512 * 1024;

fn location(cli: Cli) -> anyhow::Result<PathBuf> {
    let home = dirs::home_dir().context("no home directory")?;
    let own =
        |key, fallback| std::env::var_os(key).map_or_else(|| home.join(fallback), PathBuf::from);
    let path = match cli {
        Cli::Codex => own("CODEX_HOME", ".codex").join("config.toml"),
        Cli::Claude => own("CLAUDE_CONFIG_DIR", ".claude").join("settings.json"),
        Cli::Agy => home.join(".gemini/antigravity-cli/settings.json"),
    };
    ensure!(
        path.is_absolute(),
        "use an absolute harness configuration directory"
    );
    Ok(path)
}

pub(crate) fn read_settings(path: &Path) -> anyhow::Result<Option<String>> {
    let meta = match path.symlink_metadata() {
        Ok(meta) => meta,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            return Ok(None);
        }
        Err(error) => return Err(error.into()),
    };
    ensure!(meta.is_file(), "open a regular settings file only");
    let mut text = String::new();
    std::fs::File::open(path)?
        .take(MAX as u64 + 1)
        .read_to_string(&mut text)?;
    ensure!(text.len() <= MAX, "settings exceed 512 KiB");
    Ok(Some(text))
}

fn read(path: &Path) -> anyhow::Result<(String, String)> {
    let Some(text) = read_settings(path)? else {
        return Ok((String::new(), "missing".into()));
    };
    let revision =
        base64::engine::general_purpose::STANDARD.encode(Sha256::digest(text.as_bytes()));
    Ok((text, revision))
}

pub async fn access(
    cli: Cli,
    revision: Option<String>,
    text: Option<String>,
) -> anyhow::Result<Reply> {
    static LOCK: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
    let guard = LOCK.lock().await;
    tokio::task::spawn_blocking(move || {
        let _guard = guard;
        let path = location(cli)?;
        if let Some(text) = text {
            ensure!(text.len() <= MAX, "settings exceed 512 KiB");
            if cli == Cli::Codex {
                ensure!(
                    toml::from_str::<toml::Table>(&text).is_ok(),
                    "check the TOML syntax"
                );
            } else {
                ensure!(
                    serde_json::from_str::<serde_json::Value>(&text).is_ok_and(|v| v.is_object()),
                    "the settings must be a JSON object"
                );
            }
            let dir = path.parent().context("missing settings directory")?;
            std::fs::create_dir_all(dir)?;
            let mut output = tempfile::NamedTempFile::new_in(dir)?;
            output.write_all(text.as_bytes())?;
            output.as_file().sync_all()?;
            let current = read(&path)?.1;
            ensure!(
                revision.as_deref() == Some(&current),
                "settings changed on this machine, reopen them first"
            );
            if current == "missing" {
                output.persist_noclobber(&path)?;
            } else {
                output.persist(&path)?;
            }
            crate::agent::GENERATION.fetch_add(1, Ordering::Relaxed);
        }
        let (text, revision) = read(&path)?;
        Ok(Reply::HarnessConfig {
            path: path.to_string_lossy().into_owned(),
            revision,
            text,
        })
    })
    .await?
}

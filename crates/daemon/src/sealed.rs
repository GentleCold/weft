//! Atomic, authenticated settings files in the machine's private data directory.
use std::io::Write;
use std::path::Path;

use anyhow::{ensure, Context};
use chacha20poly1305::{
    aead::{Aead, Payload},
    KeyInit, XChaCha20Poly1305, XNonce,
};
use serde::{de::DeserializeOwned, Serialize};

const MAX_BYTES: usize = 4 << 20;

// A new enrollment must not mask the loss or replacement of a machine's
// key. Check the existing records before consuming the invitation.
pub fn verify(dir: &Path) -> anyhow::Result<()> {
    for entry in std::fs::read_dir(dir)? {
        let name = entry?.file_name();
        let name = name.to_string_lossy();
        if name.ends_with(".enc")
            || matches!(name.as_ref(), "identity.pending" | "identity.attempt")
        {
            read::<serde::de::IgnoredAny>(dir, &name).context(
                "restore the original profiles.key and encrypted settings before pairing",
            )?;
        }
    }
    Ok(())
}

fn key(dir: &Path, create: bool) -> anyhow::Result<XChaCha20Poly1305> {
    let path = dir.join("profiles.key");
    if create && !path.try_exists()? {
        verify(dir)?;
        let mut file = tempfile::NamedTempFile::new_in(dir)?;
        let mut bytes = [0u8; 32];
        getrandom::fill(&mut bytes).map_err(|_| anyhow::anyhow!("no random key"))?;
        file.write_all(&bytes)?;
        file.as_file().sync_all()?;
        file.persist_noclobber(&path)?;
    }
    let bytes =
        std::fs::read(path).context("restore the missing profiles.key from this installation")?;
    XChaCha20Poly1305::new_from_slice(&bytes).map_err(|_| anyhow::anyhow!("invalid profile key"))
}

pub fn write(dir: &Path, file_name: &str, data: &impl Serialize) -> anyhow::Result<()> {
    let plain = serde_json::to_vec(data)?;
    ensure!(plain.len() <= MAX_BYTES, "too many saved profiles");
    let mut nonce = [0u8; 24];
    getrandom::fill(&mut nonce).map_err(|_| anyhow::anyhow!("no random nonce"))?;
    let encrypted = key(dir, !dir.join(file_name).try_exists()?)?
        .encrypt(
            &XNonce::from(nonce),
            Payload {
                msg: &plain,
                aad: file_name.as_bytes(),
            },
        )
        .map_err(|_| anyhow::anyhow!("profile encryption failed"))?;
    let mut file = tempfile::NamedTempFile::new_in(dir)?;
    file.write_all(&nonce)?;
    file.write_all(&encrypted)?;
    file.as_file().sync_all()?;
    file.persist(dir.join(file_name))?;
    #[cfg(unix)]
    std::fs::File::open(dir)?.sync_all()?;
    Ok(())
}

pub fn read<T: DeserializeOwned>(dir: &Path, file_name: &str) -> anyhow::Result<Option<T>> {
    let path = dir.join(file_name);
    if !path.try_exists()? {
        return Ok(None);
    }
    ensure!(
        path.metadata()?.len() <= (MAX_BYTES + 40) as u64,
        "invalid profile size"
    );
    let bytes = std::fs::read(path)?;
    let (nonce, encrypted) = bytes
        .split_first_chunk::<24>()
        .context("incomplete profile file")?;
    let plain = key(dir, false)?
        .decrypt(
            &XNonce::from(*nonce),
            Payload {
                msg: encrypted,
                aad: file_name.as_bytes(),
            },
        )
        .map_err(|_| anyhow::anyhow!("cannot decrypt profiles; check the machine key"))?;
    let data = serde_json::from_slice(&plain)?;
    Ok(Some(data))
}

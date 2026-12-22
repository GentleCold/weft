//! APKs are covered by the same signed checksum list as manual installs.
use base64::{engine::general_purpose::STANDARD, Engine};
use minisign_verify::PublicKey;
use sha2::{Digest, Sha256};

pub const SUMS: &str = "SHA256SUMS.txt";
const INVALID: &str = "Invalid signed APK checksum.";

pub fn checksum(
    version: &str,
    name: &str,
    bytes: &[u8],
    signature: &[u8],
) -> Result<String, String> {
    let config: serde_json::Value =
        serde_json::from_str(include_str!("../tauri.conf.json")).unwrap();
    let key = STANDARD
        .decode(
            config["plugins"]["updater"]["pubkey"]
                .as_str()
                .ok_or(INVALID)?,
        )
        .map_err(|_| INVALID)?;
    let key =
        PublicKey::decode(std::str::from_utf8(&key).map_err(|_| INVALID)?).map_err(|_| INVALID)?;
    let sig = crate::releases::signature(
        std::str::from_utf8(signature).map_err(|_| INVALID)?,
        SUMS,
        version,
    )?;
    key.verify(bytes, &sig, false).map_err(|_| INVALID)?;
    digest(std::str::from_utf8(bytes).map_err(|_| INVALID)?, name)
}

fn digest(list: &str, name: &str) -> Result<String, String> {
    let mut entries = list.lines().filter_map(|line| {
        let (hash, file) = line.split_once("  ")?;
        (file == name).then_some(hash)
    });
    let hash = entries.next().ok_or(INVALID)?;
    if entries.next().is_some() || hash.len() != 64 || !hash.bytes().all(|b| b.is_ascii_hexdigit())
    {
        return Err(INVALID.into());
    }
    Ok(hash.into())
}

fn sha256(bytes: &[u8]) -> String {
    use std::fmt::Write;
    let mut hex = String::with_capacity(64);
    for byte in Sha256::digest(bytes) {
        write!(hex, "{byte:02x}").unwrap();
    }
    hex
}

pub fn verify(bytes: &[u8], hash: &str) -> Result<(), String> {
    if sha256(bytes) != hash {
        return Err(INVALID.into());
    }
    Ok(())
}

#[test]
fn only_the_exact_signed_entry_identifies_the_apk() {
    let hash = sha256(b"package");
    let list = format!("{hash}  app.apk\n");
    assert!(checksum("1.2.3", "app.apk", list.as_bytes(), b"invalid").is_err());
    assert!(digest(&list, "other.apk").is_err());
    assert!(digest(&list.repeat(2), "app.apk").is_err());
    let verified = digest(&list, "app.apk").unwrap();
    assert!(verify(b"package", &verified).is_ok());
    assert!(verify(b"corrupt", &verified).is_err());
}

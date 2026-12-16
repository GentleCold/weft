//! Releases of Weft: where they are published, what their files are called,
//! and how the programs on this machine are replaced by those of the newest
//! one.
//!
//! The file names here are the ones `.github/workflows/release.yml` gives
//! them. Change the two together.

use std::io::{Read, Write};
use std::path::Path;
use std::process::Command;
use std::time::Duration;

use anyhow::Context;
use base64::{engine::general_purpose::STANDARD, Engine};
use minisign_verify::{PublicKey, Signature};
use tokio::sync::{Mutex, RwLock};

static UPDATING: Mutex<()> = Mutex::const_new(());
pub static ACTIVITY: RwLock<()> = RwLock::const_new(());

use crate::{http_client, VERSION};

/// The repository's page; its releases hang below it.
const REPOSITORY: &str = env!("CARGO_PKG_REPOSITORY");

/// The part of a server archive's name that says which machines it is for;
/// none for a machine no release is built for.
const TARGET: Option<&str> = if cfg!(all(
    target_os = "linux",
    target_arch = "x86_64",
    target_env = "gnu"
)) {
    Some("x86_64-unknown-linux-gnu")
} else if cfg!(all(target_os = "macos", target_arch = "aarch64")) {
    Some("aarch64-apple-darwin")
} else if cfg!(all(windows, target_arch = "x86_64")) {
    Some("x86_64-pc-windows-msvc")
} else {
    None
};

/// Asking which release is the newest may take this long.
const ASK_LIMIT: Duration = Duration::from_secs(20);
/// Downloading a server archive may take this long.
const DOWNLOAD_LIMIT: Duration = Duration::from_secs(600);

/// The version of the newest release, as the file says that the release
/// workflow writes for the app's updater.
pub async fn latest() -> anyhow::Result<String> {
    let url = format!("{REPOSITORY}/releases/latest/download/latest.json");
    let manifest: serde_json::Value = http_client(ASK_LIMIT)?
        .get(url)
        .send()
        .await?
        .error_for_status()?
        .json()
        .await?;
    let version = manifest["version"]
        .as_str()
        .context("the newest release does not say its version")?;
    Ok(version.trim_start_matches('v').to_string())
}

/// True when `version` is a later release than `than`. False when either
/// is not `MAJOR.MINOR.PATCH`.
pub fn newer(version: &str, than: &str) -> bool {
    fn parts(text: &str) -> Option<[u64; 3]> {
        let mut numbers = text.split('.').map(|part| part.parse().ok());
        let parts = [numbers.next()??, numbers.next()??, numbers.next()??];
        numbers.next().is_none().then_some(parts)
    }
    matches!((parts(version), parts(than)), (Some(a), Some(b)) if a > b)
}

/// The page of release `version` on the web.
pub fn page(version: &str) -> String {
    format!("{REPOSITORY}/releases/tag/v{version}")
}

/// Where the Android app of release `version` is downloaded.
pub fn apk(version: &str) -> String {
    format!("{REPOSITORY}/releases/download/v{version}/Weft-v{version}-android-arm64.apk")
}

/// Replaces the Weft programs in the directory of the running one with
/// those of the newest release, and prints what it did. The programs that
/// are running keep running the old version until they are restarted.
pub async fn update() -> anyhow::Result<()> {
    install(None).await
}

pub async fn update_running(version: &str) -> Result<(), String> {
    let _updating = UPDATING
        .try_lock()
        .map_err(|_| "an update is already in progress")?;
    install(Some(version))
        .await
        .map_err(|error| format!("{error:#}"))
}

async fn install(requested: Option<&str>) -> anyhow::Result<()> {
    let target = TARGET.context(
        "no release is built for this kind of machine; build the new version from source",
    )?;
    let latest = latest()
        .await
        .context("cannot learn which release is the newest")?;
    if let Some(version) = requested {
        anyhow::ensure!(
            latest == version && newer(version, VERSION),
            "release changed; check for updates again"
        );
    }
    if !newer(&latest, VERSION) {
        println!("Weft {VERSION} is the newest release.");
        return Ok(());
    }
    let running = std::env::current_exe()?;
    let dir = running.parent().context("this program has no directory")?;
    let suffix = std::env::consts::EXE_SUFFIX;
    let file = format!("weftd{suffix}");
    anyhow::ensure!(
        running == dir.join(&file),
        "run the updater from the original daemon installation"
    );

    let name = format!("weft-server-v{latest}-{target}");
    let ending = if cfg!(windows) { "zip" } else { "tar.gz" };
    let url = format!("{REPOSITORY}/releases/download/v{latest}/{name}.{ending}");
    println!("Downloading Weft {latest}...");
    let archive = http_client(DOWNLOAD_LIMIT)?
        .get(&url)
        .send()
        .await
        .and_then(|response| response.error_for_status())
        .with_context(|| format!("cannot download {url}"))?
        .bytes()
        .await
        .with_context(|| format!("the download of {url} broke off"))?;
    let signature = http_client(ASK_LIMIT)?
        .get(format!("{url}.sig"))
        .send()
        .await?
        .error_for_status()?
        .text()
        .await?;
    let dir = dir.to_path_buf();
    let restart = requested.is_some();
    let guard = tokio::task::spawn_blocking(move || -> anyhow::Result<_> {
        let config: serde_json::Value =
            serde_json::from_str(include_str!("../../../app/src-tauri/tauri.conf.json"))?;
        let key = config["plugins"]["updater"]["pubkey"]
            .as_str()
            .context("missing release key")?;
        let key = PublicKey::decode(&String::from_utf8(STANDARD.decode(key)?)?)?;
        let signature = Signature::decode(&String::from_utf8(STANDARD.decode(signature.trim())?)?)?;
        key.verify(&archive, &signature, true)
            .context("invalid server signature")?;
        let signed = signature.trusted_comment();
        let field = |name: &str| {
            signed
                .split('\t')
                .find_map(|entry| entry.strip_prefix(name))
        };
        anyhow::ensure!(
            field("version:") == Some(latest.as_str())
                && field("file:") == Some(format!("{name}.{ending}").as_str()),
            "the signed archive does not match this release and platform"
        );
        let guard = ACTIVITY
            .try_write()
            .context("finish running turns and transfers, then close terminals before updating")?;
        let program = unpack(&archive, &format!("{name}/{file}"))
            .with_context(|| format!("cannot read {file} from the release"))?;
        replace(&dir.join(file), &program, &latest)?;
        if !restart {
            println!(
                "Updated weftd in {} to Weft {latest}. Restart the daemon.",
                dir.display()
            );
        }
        anyhow::Ok(guard)
    })
    .await??;
    if restart {
        tokio::spawn(async move {
            let _guard = guard;
            tokio::time::sleep(Duration::from_secs(1)).await;
            let mut command = Command::new(running);
            command.args(std::env::args_os().skip(1));
            #[cfg(unix)]
            {
                use std::os::unix::process::CommandExt;
                let error = command.exec();
                tracing::error!(%error, "could not restart after update");
            }
            #[cfg(windows)]
            match command.spawn() {
                Ok(_) => std::process::exit(0),
                Err(error) => tracing::error!(%error, "could not restart after update"),
            }
        });
    }
    Ok(())
}

/// Puts `program` where `path` is, after checking that it starts on this
/// machine and is release `version`.
fn replace(path: &Path, program: &[u8], version: &str) -> anyhow::Result<()> {
    let mut staged = tempfile::Builder::new()
        .suffix(std::env::consts::EXE_SUFFIX)
        .tempfile_in(path.parent().context("missing installation directory")?)?;
    staged.write_all(program)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        staged
            .as_file()
            .set_permissions(std::fs::Permissions::from_mode(0o755))?;
    }
    staged.as_file().sync_all()?;
    let fresh = staged.into_temp_path();
    // A release is built against a newer system than some machines have;
    // a program that does not start must not take the place of one that does.
    let said = Command::new(&fresh).arg("--version").output();
    let starts = said.as_ref().is_ok_and(|output| {
        output.status.success()
            && String::from_utf8_lossy(&output.stdout)
                .split_whitespace()
                .next_back()
                == Some(version)
    });
    if !starts {
        let why = match said {
            Ok(output) => String::from_utf8_lossy(&output.stderr).trim().to_string(),
            Err(err) => err.to_string(),
        };
        anyhow::bail!(
            "the release's {} does not start on this machine ({why}); nothing was changed \
             for it. Build the new version from source",
            path.display()
        );
    }
    // Windows does not let go of a program that is running, but lets it be
    // renamed: the old one steps aside and is removed by the next update.
    let mut old = path.as_os_str().to_owned();
    old.push(".old");
    if cfg!(windows) {
        let _ = std::fs::remove_file(&old);
        std::fs::rename(path, &old)
            .with_context(|| format!("cannot move {} aside", path.display()))?;
    }
    if let Err(problem) = fresh.persist(path) {
        if cfg!(windows) {
            std::fs::rename(&old, path).context("cannot restore the previous executable")?;
        }
        return Err(problem.error).with_context(|| format!("cannot replace {}", path.display()));
    }
    Ok(())
}

/// Reads the file `entry` out of a server archive: a `.tar.gz`.
#[cfg(unix)]
fn unpack(archive: &[u8], entry: &str) -> anyhow::Result<Vec<u8>> {
    let mut files = tar::Archive::new(flate2::read::GzDecoder::new(archive));
    for file in files.entries()? {
        let mut file = file?;
        if file.path()? == Path::new(entry) {
            let mut program = Vec::new();
            file.read_to_end(&mut program)?;
            return Ok(program);
        }
    }
    anyhow::bail!("the archive has no {entry}")
}

/// Reads the file `entry` out of a server archive: a `.zip`.
#[cfg(windows)]
fn unpack(archive: &[u8], entry: &str) -> anyhow::Result<Vec<u8>> {
    let mut files = zip::ZipArchive::new(std::io::Cursor::new(archive))?;
    let mut program = Vec::new();
    files.by_name(entry)?.read_to_end(&mut program)?;
    Ok(program)
}

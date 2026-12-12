//! Releases of Weft: where they are published, what their files are called,
//! and how the programs on this machine are replaced by those of the newest
//! one.
//!
//! The file names here are the ones `.github/workflows/release.yml` gives
//! them. Change the two together.

use std::io::Read;
use std::path::Path;
use std::process::Command;
use std::time::Duration;

use anyhow::Context;

use crate::VERSION;

/// The repository's page; its releases hang below it.
const REPOSITORY: &str = env!("CARGO_PKG_REPOSITORY");

/// The programs a server archive holds.
const PROGRAMS: [&str; 2] = ["weft-hub", "weftd"];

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
/// workflow writes for the app's updater. The request goes through the
/// proxy the environment names, like the way to the relay.
pub async fn latest() -> anyhow::Result<String> {
    let url = format!("{REPOSITORY}/releases/latest/download/latest.json");
    let manifest: serde_json::Value = client(ASK_LIMIT)?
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
    let target = TARGET.context(
        "no release is built for this kind of machine; build the new version from source",
    )?;
    let latest = latest()
        .await
        .context("cannot learn which release is the newest")?;
    if !newer(&latest, VERSION) {
        println!("Weft {VERSION} is the newest release.");
        return Ok(());
    }
    let running = std::env::current_exe()?;
    let dir = running.parent().context("this program has no directory")?;
    let suffix = std::env::consts::EXE_SUFFIX;
    let files: Vec<String> = PROGRAMS
        .iter()
        .map(|program| format!("{program}{suffix}"))
        .filter(|file| dir.join(file).is_file())
        .collect();

    let name = format!("weft-server-v{latest}-{target}");
    let ending = if cfg!(windows) { "zip" } else { "tar.gz" };
    let url = format!("{REPOSITORY}/releases/download/v{latest}/{name}.{ending}");
    println!("Downloading Weft {latest}...");
    let archive = client(DOWNLOAD_LIMIT)?
        .get(&url)
        .send()
        .await
        .and_then(|response| response.error_for_status())
        .with_context(|| format!("cannot download {url}"))?
        .bytes()
        .await
        .with_context(|| format!("the download of {url} broke off"))?;
    for file in &files {
        let program = unpack(&archive, &format!("{name}/{file}"))
            .with_context(|| format!("cannot read {file} from the release"))?;
        replace(&dir.join(file), &program, &latest)?;
    }
    println!(
        "Updated {} in {} to Weft {latest}. Restart what is running to use it; with the \
         units of the README: systemctl --user restart weft-hub weftd",
        files.join(" and "),
        dir.display()
    );
    Ok(())
}

fn client(limit: Duration) -> anyhow::Result<reqwest::Client> {
    Ok(reqwest::Client::builder()
        .timeout(limit)
        .user_agent(format!("weft/{VERSION}"))
        .build()?)
}

/// Puts `program` where `path` is, after checking that it starts on this
/// machine and is release `version`.
fn replace(path: &Path, program: &[u8], version: &str) -> anyhow::Result<()> {
    let mut fresh = path.as_os_str().to_owned();
    fresh.push(".new");
    let fresh = Path::new(&fresh);
    write_program(fresh, program).with_context(|| format!("cannot write {}", fresh.display()))?;
    // A release is built against a newer system than some machines have;
    // a program that does not start must not take the place of one that does.
    let said = Command::new(fresh).arg("--version").output();
    let starts = said.as_ref().is_ok_and(|output| {
        output.status.success()
            && String::from_utf8_lossy(&output.stdout)
                .trim()
                .ends_with(version)
    });
    if !starts {
        let _ = std::fs::remove_file(fresh);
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
    if cfg!(windows) {
        let mut old = path.as_os_str().to_owned();
        old.push(".old");
        let _ = std::fs::remove_file(&old);
        std::fs::rename(path, &old)
            .with_context(|| format!("cannot move {} aside", path.display()))?;
    }
    std::fs::rename(fresh, path).with_context(|| format!("cannot replace {}", path.display()))
}

/// Writes a file that may be run.
fn write_program(path: &Path, program: &[u8]) -> std::io::Result<()> {
    std::fs::write(path, program)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o755))?;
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

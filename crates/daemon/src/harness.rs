use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::Duration;

use anyhow::{ensure, Context};
use tokio::process::Command;
use tokio::sync::Mutex;
use weft_common::release::{newer, ACTIVITY};
use weft_proto::{Cli, Reply};

static INSTALLING: Mutex<()> = Mutex::const_new(());

fn preference(dir: &Path, cli: Cli) -> PathBuf {
    dir.join(format!("auto-update-{}", cli.binary()))
}

pub async fn daily(dir: PathBuf) {
    loop {
        for cli in Cli::ALL {
            if tokio::fs::try_exists(preference(&dir, cli))
                .await
                .unwrap_or(false)
            {
                if let Err(error) = manage(&dir, cli, true, Install::Scheduled, None).await {
                    tracing::warn!(?cli, %error, "automatic CLI update skipped");
                }
            }
        }
        tokio::time::sleep(Duration::from_secs(86400)).await;
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub enum Install {
    None,
    Manual,
    Scheduled,
}

pub async fn manage(
    dir: &Path,
    cli: Cli,
    check: bool,
    install: Install,
    automatic: Option<bool>,
) -> anyhow::Result<Reply> {
    let flag = preference(dir, cli);
    if let Some(enabled) = automatic {
        if enabled {
            tokio::fs::write(&flag, b"enabled").await?;
        } else if let Err(error) = tokio::fs::remove_file(&flag).await {
            if error.kind() != std::io::ErrorKind::NotFound {
                return Err(error.into());
            }
        }
    }
    if automatic.is_some() || (!check && install == Install::None) {
        return Ok(Reply::Harness {
            installed: if automatic.is_some() {
                None
            } else {
                current(cli).await.ok()
            },
            latest: None,
            automatic: tokio::fs::try_exists(&flag).await?,
        });
    }
    let mut installed = current(cli).await?;
    let version = published(cli).await?;
    if install != Install::None && newer(&version, &installed) {
        let _install = INSTALLING.try_lock().context("another CLI is updating")?;
        let _idle = ACTIVITY
            .try_write()
            .context("finish active turns and terminals, then retry")?;
        if install == Install::Scheduled && !tokio::fs::try_exists(&flag).await? {
            return Ok(Reply::Harness {
                installed: Some(installed),
                latest: Some(version),
                automatic: false,
            });
        }
        upgrade(cli, &version).await?;
        crate::agent::GENERATION.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        installed = current(cli).await?;
        ensure!(
            !newer(&version, &installed),
            "version unchanged; update with the original package manager"
        );
    }
    Ok(Reply::Harness {
        installed: Some(installed),
        latest: Some(version),
        automatic: tokio::fs::try_exists(&flag).await?,
    })
}

async fn current(cli: Cli) -> anyhow::Result<String> {
    let mut command = Command::new(cli.binary());
    command
        .arg("--version")
        .stdin(Stdio::null())
        .kill_on_drop(true);
    let output = tokio::time::timeout(Duration::from_secs(10), command.output()).await??;
    ensure!(output.status.success(), "could not read installed version");
    String::from_utf8_lossy(&output.stdout)
        .split_whitespace()
        .map(|part| part.trim_start_matches('v'))
        .find(|part| newer(part, "0.0.0"))
        .map(str::to_owned)
        .context("unrecognized CLI version")
}

async fn published(cli: Cli) -> anyhow::Result<String> {
    let url = match cli {
        Cli::Claude => "https://registry.npmjs.org/@anthropic-ai%2fclaude-code/latest".to_string(),
        Cli::Codex => "https://registry.npmjs.org/@openai%2fcodex/latest".to_string(),
        Cli::Agy => {
            let os = if cfg!(target_os = "macos") {
                "darwin"
            } else {
                std::env::consts::OS
            };
            let arch = if cfg!(target_arch = "aarch64") {
                "arm64"
            } else {
                "amd64"
            };
            format!("https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests/{os}_{arch}.json")
        }
    };
    let manifest: serde_json::Value = weft_common::http_client(Duration::from_secs(20))?
        .get(url)
        .send()
        .await?
        .error_for_status()?
        .json()
        .await?;
    manifest["version"]
        .as_str()
        .map(|value| value.trim_start_matches('v'))
        .filter(|value| newer(value, "0.0.0"))
        .map(str::to_owned)
        .context("invalid version manifest")
}

async fn upgrade(cli: Cli, version: &str) -> anyhow::Result<()> {
    let path = which::which(cli.binary())?;
    let resolved = tokio::fs::canonicalize(&path).await?;
    let path = resolved.to_string_lossy().replace('\\', "/");
    let mut command = if path.contains("/Caskroom/") || path.contains("/Cellar/") {
        let mut brew = Command::new("brew");
        brew.args([
            "upgrade",
            if cli == Cli::Claude {
                "claude-code"
            } else {
                cli.binary()
            },
        ]);
        brew
    } else if cli != Cli::Agy && (path.contains("/node_modules/") || path.ends_with(".cmd")) {
        let package = if cli == Cli::Claude {
            "@anthropic-ai/claude-code"
        } else {
            "@openai/codex"
        };
        let mut npm = Command::new("npm");
        npm.args(["install", "--global", &format!("{package}@{version}")]);
        npm
    } else {
        ensure!(
            cli != Cli::Codex,
            "update this standalone Codex with its original installer"
        );
        let mut native = Command::new(cli.binary());
        native.arg("update");
        native
    };
    command
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .kill_on_drop(true);
    let status = tokio::time::timeout(Duration::from_secs(300), command.status()).await??;
    ensure!(
        status.success(),
        "CLI update failed; check installation permissions and package manager"
    );
    Ok(())
}

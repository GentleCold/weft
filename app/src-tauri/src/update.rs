//! The daemon and desktop bundles share a release key. In addition to
//! Tauri's signature and version checks, bind the signed filename to this
//! app and platform. The WebView cannot invoke the raw installer.

use base64::{engine::general_purpose::STANDARD, Engine};
use minisign_verify::Signature;
use tauri::{ipc::Channel, AppHandle};
use tauri_plugin_updater::{Update, UpdaterExt};

// Only native code can supply a package. Leave the webview responsive
// during download so it can recheck unfinished work before installation.
static READY: std::sync::Mutex<Option<(Update, Vec<u8>)>> = std::sync::Mutex::new(None);

fn matches_package(update: &tauri_plugin_updater::Update) -> bool {
    let version = &update.version;
    let name = match (std::env::consts::OS, std::env::consts::ARCH) {
        ("macos", "aarch64") => format!("Weft_{version}_aarch64.app.tar.gz"),
        ("windows", "x86_64") => format!("Weft_{version}_x64-setup.exe"),
        _ => return false,
    };
    let url = format!("https://github.com/GentleCold/weft/releases/download/v{version}/{name}");
    if update.download_url.as_str() != url {
        return false;
    }
    let Some(signature) = STANDARD
        .decode(update.signature.trim())
        .ok()
        .and_then(|bytes| String::from_utf8(bytes).ok())
        .and_then(|text| Signature::decode(&text).ok())
    else {
        return false;
    };
    signature
        .trusted_comment()
        .split('\t')
        .find_map(|v| v.strip_prefix("file:"))
        == Some(&name)
}

#[tauri::command]
pub async fn download_update(
    app: AppHandle,
    version: String,
    progress: Channel<f64>,
) -> Result<bool, String> {
    let updater = app
        .updater_builder()
        .timeout(std::time::Duration::from_secs(180))
        .build()
        .map_err(|e| e.to_string())?;
    let Some(update) = updater.check().await.map_err(|e| e.to_string())? else {
        return Ok(false);
    };
    if update.version != version {
        return Err(
            "The available version changed. Check the release page before installing.".into(),
        );
    }
    if !matches_package(&update) {
        return Err("The package does not match this app and platform.".into());
    }
    // The plugin verifies both signatures (including the trusted comment)
    // and the signed version before it may replace any part of the app.
    let mut received = 0u64;
    let mut percent = 0;
    let bytes = update
        .download(
            |count, size| {
                received += count as u64;
                if let Some(total) = size.filter(|n| *n > 0) {
                    let next = (100 * received / total).min(100);
                    if next > percent {
                        percent = next;
                        let _ = progress.send(next as f64 / 100.0);
                    }
                }
            },
            || {},
        )
        .await
        .map_err(|e| e.to_string())?;
    *READY.lock().map_err(|e| e.to_string())? = Some((update, bytes));
    Ok(true)
}

#[tauri::command]
pub async fn install_update(app: AppHandle, version: String) -> Result<(), String> {
    let (update, bytes) = READY
        .lock()
        .map_err(|e| e.to_string())?
        .take_if(|(update, _)| update.version == version)
        .ok_or("Download this version before installing it.")?;
    update.install(bytes).map_err(|e| e.to_string())?;
    app.restart()
}

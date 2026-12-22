//! The daemon and desktop bundles share a release key. In addition to
//! Tauri's signature and version checks, bind the signed filename to this
//! app and platform. The WebView cannot invoke the raw installer.

use crate::releases;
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
    let url = releases::asset(version, &name);
    if update.download_url.as_str() != url {
        return false;
    }
    releases::signature(&update.signature, &name, version).is_ok()
}

#[tauri::command]
pub async fn download_update(
    app: AppHandle,
    version: String,
    progress: Channel<f64>,
) -> Result<bool, String> {
    releases::require_upgrade(&app, &version)?;
    // Fetch the manifest for the selected release, even when the Hub cached
    // an older announcement or a new release appeared after the click.
    let endpoint = releases::asset(&version, "latest.json")
        .parse()
        .map_err(|_| "Invalid release URL.")?;
    let updater = app
        .updater_builder()
        .endpoints(vec![endpoint])
        .map_err(|e| e.to_string())?
        .timeout(std::time::Duration::from_secs(20))
        .build()
        .map_err(|e| e.to_string())?;
    let Some(mut update) = updater.check().await.map_err(|e| e.to_string())? else {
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
    update.timeout = Some(std::time::Duration::from_secs(600));
    let mut report = releases::progress(progress);
    let bytes = update
        .download(
            |count, size| {
                received += count as u64;
                report(received, size);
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

//! Stage only the APK named in a verified release. The Android package
//! installer owns the final confirmation and signing identity check.
use crate::{apk, releases};
use std::time::Duration;
use tauri::{ipc::Channel, plugin::PluginHandle, AppHandle, Manager, WebviewWindow};

struct Installer(PluginHandle<tauri::Wry>);

pub fn plugin() -> tauri::plugin::TauriPlugin<tauri::Wry> {
    tauri::plugin::Builder::new("weft-update")
        .setup(|app, api| {
            app.manage(Installer(
                api.register_android_plugin("app.weft.client", "UpdatePlugin")?,
            ));
            Ok(())
        })
        .build()
}

static READY: tokio::sync::Mutex<Option<(String, String)>> = tokio::sync::Mutex::const_new(None);

fn staging(app: &AppHandle) -> Result<std::path::PathBuf, String> {
    static CLEAN: std::sync::Once = std::sync::Once::new();
    let dir = app
        .path()
        .app_cache_dir()
        .map_err(|e| e.to_string())?
        .join("weft-update");
    CLEAN.call_once(|| {
        let _ = std::fs::remove_file(dir.join("update.apk"));
    });
    Ok(dir)
}

pub fn cleanup(app: &AppHandle) {
    let _ = staging(app);
}

#[tauri::command]
pub async fn download_update(
    app: AppHandle,
    version: String,
    progress: Channel<f64>,
) -> Result<bool, String> {
    releases::require_upgrade(&app, &version)?;
    let mut ready = READY
        .try_lock()
        .map_err(|_| "An update is already running.")?;
    let dir = staging(&app)?;
    let path = dir.join("update.apk");
    // A return from Settings should not require a second download.
    if ready.as_ref().is_some_and(|(v, _)| v == &version) && path.is_file() {
        return Ok(true);
    }
    *ready = None;
    let client = releases::client()?;
    let metadata = |name: &str| {
        releases::fetch(
            client.get(releases::asset(&version, name)),
            64 << 10,
            |_, _| {},
        )
    };
    let (list, signature) = tokio::try_join!(metadata(apk::SUMS), metadata("SHA256SUMS.txt.sig"))?;
    let name = format!("Weft-v{version}-android-arm64.apk");
    let hash = apk::checksum(&version, &name, &list, &signature)?;
    let request = client
        .get(releases::asset(&version, &name))
        .timeout(Duration::from_secs(600));
    let bytes = releases::fetch(request, 96 << 20, releases::progress(progress)).await?;
    apk::verify(&bytes, &hash)?;
    tokio::fs::create_dir_all(&dir)
        .await
        .map_err(|e| e.to_string())?;
    tokio::fs::write(path, bytes)
        .await
        .map_err(|e| e.to_string())?;
    *ready = Some((version, hash));
    Ok(true)
}

#[tauri::command]
pub async fn install_update(window: WebviewWindow, version: String) -> Result<bool, String> {
    let mut ready = READY
        .try_lock()
        .map_err(|_| "An update is already running.")?;
    let (_, hash) = ready
        .as_ref()
        .filter(|(v, _)| v == &version)
        .ok_or("Download this version before installing it.")?;
    let path = staging(window.app_handle())?.join("update.apk");
    if !tokio::fs::read(path)
        .await
        .is_ok_and(|bytes| apk::verify(&bytes, hash).is_ok())
    {
        *ready = None;
        return Err("Download the APK again.".into());
    }
    window
        .state::<Installer>()
        .0
        .run_mobile_plugin_with_webview_async(window.as_ref(), "install", serde_json::json!({}))
        .await
        .map_err(|e| e.to_string())
}

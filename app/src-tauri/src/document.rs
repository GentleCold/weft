//! Native WebViews cannot reliably download blob URLs. The renderer supplies
//! the displayed bytes, never a destination or an arbitrary local source.
#[cfg(mobile)]
use std::path::PathBuf;
use std::sync::Mutex;
#[cfg(mobile)]
use tauri::Manager;
use tauri::{ipc, WebviewWindow};

use crate::chunk;

type Result<T> = std::result::Result<T, String>;
const MAX: usize = 20 << 20;
static PENDING: Mutex<Option<(String, Vec<u8>)>> = Mutex::new(None);
static PICKER: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

#[cfg(mobile)]
pub enum Source {
    File(Vec<u8>),
    Backup(PathBuf),
}

fn reason(error: impl std::fmt::Display) -> String {
    error.to_string()
}

pub fn release() {
    #[cfg(target_os = "ios")]
    picker::release();
    if let Ok(mut pending) = PENDING.lock() {
        pending.take();
    }
}

#[tauri::command]
pub fn document_append(request: ipc::Request<'_>) -> Result<()> {
    let part = chunk::read(&request)?;
    let mut pending = PENDING.lock().map_err(reason)?;
    if part.offset == 0 {
        if pending.as_ref().is_some_and(|(id, _)| id == part.id) {
            return Err("duplicate chunk".into());
        }
        *pending = Some((part.id.to_owned(), Vec::new()));
    }
    let (id, data) = pending.as_mut().ok_or("missing document")?;
    if id != part.id || data.len() as u64 != part.offset || data.len() + part.data.len() > MAX {
        return Err("unexpected chunk".into());
    }
    data.extend_from_slice(&part.data);
    Ok(())
}

#[tauri::command]
pub fn document_cancel(id: String) {
    if let Ok(mut pending) = PENDING.lock() {
        pending.take_if(|(key, _)| key == &id);
    }
}

#[tauri::command]
pub async fn document_save(
    window: WebviewWindow,
    id: String,
    name: String,
    bytes: usize,
) -> Result<bool> {
    let data = PENDING
        .lock()
        .map_err(reason)?
        .take_if(|(key, _)| key == &id);
    let data = data.map(|(_, bytes)| bytes).unwrap_or_default();
    if bytes != data.len() {
        return Err("incomplete document".into());
    }
    #[cfg(mobile)]
    return export(window, name, Source::File(data)).await;
    #[cfg(desktop)]
    {
        validate(&name)?;
        let _busy = PICKER.try_lock().map_err(|_| "another picker is open")?;
        let Some(file) = rfd::AsyncFileDialog::new()
            .set_parent(&window)
            .set_file_name(name)
            .save_file()
            .await
        else {
            return Ok(false);
        };
        use tauri::Emitter;
        let _ = window.emit("weft-document-writing", ());
        tauri::async_runtime::spawn_blocking(move || write_document(file.path(), &data))
            .await
            .map_err(reason)?
            .map_err(reason)?;
        Ok(true)
    }
}

// Only the native picker supplies this path. Replace a confirmed existing
// destination only after a complete write on the same filesystem.
#[cfg(desktop)]
fn write_document(path: &std::path::Path, data: &[u8]) -> std::io::Result<()> {
    use std::io::Write;
    let parent = path.parent().ok_or(std::io::ErrorKind::InvalidInput)?;
    let mut temp = tempfile::NamedTempFile::new_in(parent)?;
    temp.write_all(data)?;
    temp.as_file().sync_all()?;
    temp.persist(path)?;
    Ok(())
}

fn validate(name: &str) -> Result<()> {
    if name.trim().is_empty()
        || name.len() > 255
        || matches!(name, "." | "..")
        || name.contains(['/', '\\', ':'])
        || name.chars().any(char::is_control)
    {
        return Err("invalid document name".into());
    }
    Ok(())
}

#[cfg(mobile)]
pub async fn export(window: WebviewWindow, name: String, source: Source) -> Result<bool> {
    validate(&name)?;
    let _busy = PICKER.try_lock().map_err(|_| "another picker is open")?;
    let app = window.app_handle().clone();
    let (path, _hold) = tauri::async_runtime::spawn_blocking(move || {
        let root = staging(&app)?;
        stage(&root, name, source).map_err(reason)
    })
    .await
    .map_err(reason)??;
    save(window, path).await
}

// A picker may outlive the viewer and the backups retention window.
// Pin the exact archive inode through the export, even when it rotates.
#[cfg(mobile)]
fn stage(
    root: &std::path::Path,
    name: String,
    source: Source,
) -> std::io::Result<(PathBuf, tempfile::TempDir)> {
    std::fs::create_dir_all(root)?;
    let dir = tempfile::Builder::new()
        .prefix("")
        .rand_bytes(20)
        .tempdir_in(root)?;
    let path = dir.path().join(name);
    match source {
        Source::File(data) => std::fs::write(&path, data)?,
        Source::Backup(archive) => {
            if std::fs::hard_link(&archive, &path).is_err() {
                std::fs::copy(&archive, &path)?;
            }
        }
    }
    Ok((path, dir))
}

#[cfg(mobile)]
fn staging(app: &tauri::AppHandle) -> Result<PathBuf> {
    static CLEAN: std::sync::Once = std::sync::Once::new();
    let dir = app
        .path()
        .app_cache_dir()
        .map_err(reason)?
        .join("weft-exports");
    CLEAN.call_once(|| {
        let _ = std::fs::remove_dir_all(&dir);
    });
    Ok(dir)
}

#[cfg(mobile)]
pub fn cleanup(app: &tauri::AppHandle) {
    let _ = staging(app);
}

#[cfg(target_os = "android")]
struct Export {
    plugin: tauri::plugin::PluginHandle<tauri::Wry>,
    writing: ipc::Channel<serde_json::Value>,
}

#[cfg(target_os = "android")]
pub fn android() -> tauri::plugin::TauriPlugin<tauri::Wry> {
    tauri::plugin::Builder::new("weft-export")
        .setup(|app, api| {
            use tauri::Emitter;
            let handle = app.clone();
            app.manage(Export {
                plugin: api.register_android_plugin("app.weft.client", "ExportPlugin")?,
                // One progress channel for the lifetime of the plugin.
                writing: ipc::Channel::new(move |_| handle.emit("weft-document-writing", ())),
            });
            Ok(())
        })
        .build()
}

#[cfg(target_os = "android")]
async fn save(window: WebviewWindow, path: PathBuf) -> Result<bool> {
    let folder = path
        .parent()
        .and_then(std::path::Path::file_name)
        .and_then(std::ffi::OsStr::to_str)
        .ok_or("missing document")?;
    let export = window.state::<Export>();
    export
        .plugin
        .run_mobile_plugin_with_webview_async(
            window.as_ref(),
            "save",
            serde_json::json!({ "folder": folder, "writing": export.writing }),
        )
        .await
        .map_err(reason)
}

#[cfg(target_os = "ios")]
mod picker;

#[cfg(target_os = "ios")]
async fn save(window: WebviewWindow, path: PathBuf) -> Result<bool> {
    let (complete, done) = tokio::sync::oneshot::channel();
    window
        .with_webview(move |webview| {
            // SAFETY: Tauri lends the live WKWebView's controller on its main thread.
            unsafe { picker::present(webview.view_controller(), path, complete) };
        })
        .map_err(reason)?;
    done.await
        .map_err(|_| "could not present the document picker".into())
}

#[cfg(all(test, desktop))]
mod tests {
    use super::*;

    #[test]
    fn export_replaces_only_after_a_complete_write() {
        for name in ["", "..", "c:bad", "../bad", "x\\y", "x\ny"] {
            assert!(validate(name).is_err());
        }
        let dir = tempfile::tempdir().unwrap();
        let output = dir.path().join("附件.tar.gz");
        write_document(&output, &[]).unwrap();
        let bytes = vec![42; MAX];
        write_document(&output, &bytes).unwrap();
        assert_eq!(std::fs::read(&output).unwrap(), bytes);
        assert!(write_document(dir.path(), b"x").is_err());
        assert_eq!(std::fs::read_dir(dir.path()).unwrap().count(), 1);
    }
}

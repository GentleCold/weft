//! The Weft app shell: a window around the web client in `app/src`. The
//! client's sockets live here, independent of the WebView. Links open in the system
//! browser, a session that wants a look raises a system notification, and
//! the desktop app replaces itself with a new release and starts again.

#[cfg(any(target_os = "android", all(desktop, test)))]
mod apk;
mod archives;
mod chunk;
mod document;
#[cfg(any(windows, target_os = "macos"))]
mod input;
mod releases;
mod socket;
#[cfg(desktop)]
mod tray;
#[cfg(any(desktop, target_os = "android"))]
#[cfg_attr(target_os = "android", path = "android.rs")]
mod update;

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let _ = rustls::crypto::aws_lc_rs::default_provider().install_default();
    tauri::Builder::default()
        .invoke_handler(tauri::generate_handler![
            socket::socket_run,
            socket::socket_write,
            socket::socket_close,
            socket::socket_drained,
            #[cfg(any(windows, target_os = "macos"))]
            input::input_source,
            document::document_append,
            document::document_save,
            document::document_cancel,
            archives::archive_list,
            archives::archive_start,
            archives::archive_append,
            archives::archive_cancel,
            archives::archive_finish,
            archives::archive_size,
            archives::archive_reveal,
            archives::archive_read,
            releases::check_app_update,
            #[cfg(any(desktop, target_os = "android"))]
            update::download_update,
            #[cfg(any(desktop, target_os = "android"))]
            update::install_update
        ])
        .plugin(tauri_plugin_clipboard_manager::init())
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_opener::init())
        .setup(|app| {
            #[cfg(target_os = "android")]
            {
                app.handle().plugin(document::android())?;
                app.handle().plugin(update::plugin())?;
            }
            #[cfg(desktop)]
            {
                app.handle()
                    .plugin(tauri_plugin_updater::Builder::new().build())?;
                use tauri_plugin_notification::NotificationExt;
                let handle = app.handle().clone();
                app.notification().on_action(move |_| tray::show(&handle))?;
            }
            open_window(app)?;
            let handle = app.handle().clone();
            tauri::async_runtime::spawn_blocking(move || {
                #[cfg(mobile)]
                document::cleanup(&handle);
                #[cfg(target_os = "android")]
                update::cleanup(&handle);
                archives::cleanup(&handle);
            });
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("cannot start Weft")
        .run(|_app, _event| {
            #[cfg(target_os = "macos")]
            if matches!(_event, tauri::RunEvent::Reopen { .. }) {
                tray::show(_app);
            }
        });
}

#[cfg(windows)]
struct Profile(std::path::PathBuf);

/// Never switch WebView profiles on upgrade. IndexedDB contains the device's
/// signing identity. An all-users installation can use the OS profile.
#[cfg(windows)]
fn profile(app: &tauri::App) -> tauri::Result<std::path::PathBuf> {
    use tauri::Manager;
    let portable = std::env::current_exe()?.with_file_name("data");
    let installed = app.path().app_local_data_dir()?;
    for dir in [&portable, &installed] {
        if dir.join("EBWebView").try_exists()? {
            return Ok(dir.to_owned());
        }
    }
    if std::fs::create_dir_all(&portable).is_ok() && tempfile::tempfile_in(&portable).is_ok() {
        Ok(portable)
    } else {
        Ok(installed)
    }
}

fn release() {
    socket::release();
    archives::release();
    document::release();
}

/// Opens the window tauri.conf.json describes. It is opened here and not
/// by Tauri (`create` is false there) because on Windows it has to be told
/// first where its WebView keeps its data.
fn open_window(app: &tauri::App) -> tauri::Result<()> {
    let window =
        tauri::WebviewWindowBuilder::from_config(app.handle(), &app.config().app.windows[0])?;
    #[cfg(windows)]
    let window = {
        use tauri::Manager;
        let dir = profile(app)?;
        app.manage(Profile(dir.clone()));
        window.data_directory(dir)
    };
    let window = window
        .on_page_load(|_, payload| {
            if matches!(payload.event(), tauri::webview::PageLoadEvent::Started) {
                release();
            }
        })
        .build()?;
    window.on_window_event(|event| {
        if matches!(event, tauri::WindowEvent::Destroyed) {
            release();
        }
    });
    #[cfg(desktop)]
    if let Err(error) = tray::install(app) {
        eprintln!("Cannot install the tray icon; closing the window will quit Weft: {error}");
    }
    Ok(())
}

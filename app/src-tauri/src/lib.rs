//! The Weft app shell: a window around the web client in `app/src`. The
//! client's sockets live here, in the WebSocket plugin, so they do not
//! depend on what each platform's WebView allows; links open in the system
//! browser, a session that wants a look raises a system notification, and
//! the desktop app replaces itself with a new release and starts again.

mod archives;
#[cfg(windows)]
mod storage;
#[cfg(desktop)]
mod tray;

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .invoke_handler(tauri::generate_handler![
            archives::archive_list,
            archives::archive_start,
            archives::archive_append,
            archives::archive_cancel,
            archives::archive_finish,
            archives::archive_size,
            archives::archive_reveal,
            archives::archive_read
        ])
        .plugin(tauri_plugin_websocket::init())
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_opener::init())
        .setup(|app| {
            #[cfg(desktop)]
            {
                app.handle()
                    .plugin(tauri_plugin_updater::Builder::new().build())?;
                app.handle().plugin(tauri_plugin_process::init())?;
                use tauri_plugin_notification::NotificationExt;
                let handle = app.handle().clone();
                app.notification().on_action(move |_| tray::show(&handle))?;
            }
            open_window(app)?;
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

/// Opens the window tauri.conf.json describes. It is opened here and not
/// by Tauri (`create` is false there) because on Windows it has to be told
/// first where its WebView keeps its data.
fn open_window(app: &tauri::App) -> tauri::Result<()> {
    let window =
        tauri::WebviewWindowBuilder::from_config(app.handle(), &app.config().app.windows[0])?;
    #[cfg(windows)]
    let window = match storage::beside_program(&app.config().identifier) {
        Some(dir) => window.data_directory(dir),
        None => window,
    };
    window.build()?;
    #[cfg(desktop)]
    if let Err(error) = tray::install(app) {
        eprintln!("Cannot install the tray icon; closing the window will quit Weft: {error}");
    }
    Ok(())
}

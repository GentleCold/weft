//! The Weft app shell: a window around the web client in `app/src`. The
//! client's sockets live here, in the WebSocket plugin, so they do not
//! depend on what each platform's WebView allows; links open in the system browser, a session
//! that wants a look raises a system notification, a phone reads a
//! pairing code with its camera, and the desktop app replaces itself with
//! a new release and starts again.

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_websocket::init())
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_opener::init())
        .setup(|app| {
            #[cfg(mobile)]
            app.handle().plugin(tauri_plugin_barcode_scanner::init())?;
            #[cfg(desktop)]
            {
                app.handle()
                    .plugin(tauri_plugin_updater::Builder::new().build())?;
                app.handle().plugin(tauri_plugin_process::init())?;
            }
            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("cannot start Weft");
}

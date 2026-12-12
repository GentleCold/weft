//! The Weft app shell: a window around the web client in `app/src`. The
//! client's sockets live here, in the WebSocket plugin, so plain `ws://`
//! works on every platform; links open in the system browser, and a session
//! that wants a look raises a system notification.

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_websocket::init())
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_opener::init())
        .run(tauri::generate_context!())
        .expect("cannot start Weft");
}

use tauri::menu::{Menu, MenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{App, AppHandle, Manager, WindowEvent};

pub(super) fn show(app: &AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.show();
        let _ = window.unminimize();
        let _ = window.set_focus();
    }
}

pub(super) fn install(app: &App) -> tauri::Result<()> {
    let Some(icon) = app.default_window_icon() else {
        return Ok(());
    };
    let restore = MenuItem::with_id(app, "weft-show", "Show Weft", true, None::<&str>)?;
    let quit = MenuItem::with_id(app, "weft-quit", "Quit Weft", true, None::<&str>)?;
    let menu = Menu::with_items(app, &[&restore, &quit])?;
    TrayIconBuilder::new()
        .icon(icon.clone())
        .tooltip("Weft")
        .menu(&menu)
        .show_menu_on_left_click(false)
        .on_menu_event(|app, event| match event.id().as_ref() {
            "weft-show" => show(app),
            "weft-quit" => app.exit(0),
            _ => {}
        })
        .on_tray_icon_event(|tray, event| {
            if matches!(
                event,
                TrayIconEvent::Click {
                    button: MouseButton::Left,
                    button_state: MouseButtonState::Up,
                    ..
                }
            ) {
                show(tray.app_handle());
            }
        })
        .build(app)?;
    if let Some(window) = app.get_webview_window("main") {
        let handle = app.handle().clone();
        window.on_window_event(move |event| {
            if let WindowEvent::CloseRequested { api, .. } = event {
                if handle
                    .get_webview_window("main")
                    .is_some_and(|window| window.hide().is_ok())
                {
                    api.prevent_close();
                }
            }
        });
    }
    Ok(())
}

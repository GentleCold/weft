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

#[cfg(target_os = "macos")]
fn template_icon() -> tauri::image::Image<'static> {
    // AppKit scales this template to 22 pt. Keep the ink at 16 pt with
    // three points of transparent padding, on a two-pixel grid.
    const SIZE: usize = 44;
    let mut pixels = vec![0; SIZE * SIZE * 4];
    for row in 2..34 {
        for column in 2..34 {
            let ribbon = |point| (6..13).contains(&point) || (23..30).contains(&point);
            let gap = |point| (4..15).contains(&point) || (21..32).contains(&point);
            let across = (row < 18) == (column < 18);
            if (ribbon(row) && (across || !gap(column)))
                || (ribbon(column) && (!across || !gap(row)))
            {
                pixels[((row + 4) * SIZE + column + 4) * 4 + 3] = 255;
            }
        }
    }
    tauri::image::Image::new_owned(pixels, SIZE as u32, SIZE as u32)
}

pub(super) fn install(app: &App) -> tauri::Result<()> {
    #[cfg(target_os = "macos")]
    let tray = TrayIconBuilder::new().icon_templated(template_icon());
    #[cfg(not(target_os = "macos"))]
    let Some(icon) = app.default_window_icon() else {
        return Ok(());
    };
    #[cfg(not(target_os = "macos"))]
    let tray = TrayIconBuilder::new().icon(icon.clone());
    let restore = MenuItem::with_id(app, "weft-show", "Show Weft", true, None::<&str>)?;
    let quit = MenuItem::with_id(app, "weft-quit", "Quit Weft", true, None::<&str>)?;
    let menu = Menu::with_items(app, &[&restore, &quit])?;
    tray.tooltip("Weft")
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

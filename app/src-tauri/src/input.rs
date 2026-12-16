//! Switch only an enabled input source, in the focused Weft window.
//! The system keeps the user's preference when no such source exists.
#[tauri::command]
pub fn input_source(window: tauri::WebviewWindow, chinese: bool) {
    #[cfg(target_os = "macos")]
    {
        let target = window.clone();
        let _ = window.run_on_main_thread(move || {
            if target.is_focused().unwrap_or(false) {
                select(chinese);
            }
        });
    }
    #[cfg(windows)]
    if let Ok(handle) = window.hwnd() {
        select(handle.0.cast(), chinese);
    }
}

#[cfg(target_os = "macos")]
fn select(chinese: bool) {
    use core_foundation::base::{CFRelease, CFTypeRef, TCFType};
    use core_foundation::string::{CFString, CFStringRef};

    #[link(name = "Carbon", kind = "framework")]
    extern "C" {
        fn TISCopyInputSourceForLanguage(language: CFStringRef) -> CFTypeRef;
        fn TISSelectInputSource(source: CFTypeRef) -> i32;
    }

    let language = CFString::new(if chinese { "zh-Hans" } else { "en" });
    // SAFETY: TIS runs on the main thread. The language lives across
    // the call. The returned source follows the Core Foundation Copy rule.
    unsafe {
        let source = TISCopyInputSourceForLanguage(language.as_concrete_TypeRef());
        if !source.is_null() {
            TISSelectInputSource(source);
            CFRelease(source);
        }
    }
}

#[cfg(windows)]
fn select(root: windows_sys::Win32::Foundation::HWND, chinese: bool) {
    use windows_sys::Win32::UI::Input::KeyboardAndMouse::GetKeyboardLayoutList;
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        GetAncestor, GetGUIThreadInfo, PostMessageW, GA_ROOT, GUITHREADINFO,
        WM_INPUTLANGCHANGEREQUEST,
    };

    let mut focus = GUITHREADINFO {
        cbSize: std::mem::size_of::<GUITHREADINFO>() as u32,
        ..Default::default()
    };
    // SAFETY: each output buffer is sized as passed to Win32. WebView2
    // can own focus on another thread. Only its own window receives the
    // asynchronous layout request, with a handle provided by Windows.
    unsafe {
        if GetGUIThreadInfo(0, &mut focus) == 0
            || focus.hwndFocus.is_null()
            || GetAncestor(focus.hwndFocus, GA_ROOT) != root
        {
            return;
        }
        let mut layouts = [std::ptr::null_mut(); 64];
        let count = GetKeyboardLayoutList(layouts.len() as i32, layouts.as_mut_ptr());
        let language = if chinese { 0x04 } else { 0x09 };
        for &layout in layouts.iter().take(count.max(0) as usize) {
            if layout as usize & 0x3ff == language {
                PostMessageW(
                    focus.hwndFocus,
                    WM_INPUTLANGCHANGEREQUEST,
                    0,
                    layout as isize,
                );
                break;
            }
        }
    }
}

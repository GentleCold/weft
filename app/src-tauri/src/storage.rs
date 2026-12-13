//! Where the Windows app keeps what its WebView stores: the pairing, the
//! settings, the sessions kept on the device and the WebView's own caches.
//! WebView2 puts them under the user's local application data; Weft keeps
//! them in `data` beside the program, so an installation is one folder.

use std::path::{Path, PathBuf};
use std::{env, fs, io};

/// The folder WebView2 makes inside the one it is given.
const WEBVIEW: &str = "EBWebView";

/// The folder for the WebView's data, with what a release before 0.1.3
/// kept under the local application data moved into it. None when the
/// program's folder cannot be written (an installation for all users) or
/// the old data cannot be moved: the WebView then keeps its usual place.
pub fn beside_program(identifier: &str) -> Option<PathBuf> {
    let dir = env::current_exe().ok()?.parent()?.join("data");
    fs::create_dir_all(&dir).ok()?;
    if let Some(local) = env::var_os("LOCALAPPDATA") {
        let old = PathBuf::from(local).join(identifier);
        let (from, to) = (old.join(WEBVIEW), dir.join(WEBVIEW));
        if from.is_dir() && !to.exists() {
            move_dir(&from, &to).ok()?;
            // Gone when nothing else was in it.
            let _ = fs::remove_dir(&old);
        }
    }
    Some(dir)
}

/// Moves a folder, by copying it where the two places are on different
/// drives. A copy that fails leaves nothing behind, so the next start
/// tries again from the whole of it.
fn move_dir(from: &Path, to: &Path) -> io::Result<()> {
    if fs::rename(from, to).is_ok() {
        return Ok(());
    }
    match copy_dir(from, to) {
        Ok(()) => fs::remove_dir_all(from),
        Err(err) => {
            let _ = fs::remove_dir_all(to);
            Err(err)
        }
    }
}

fn copy_dir(from: &Path, to: &Path) -> io::Result<()> {
    fs::create_dir_all(to)?;
    for entry in fs::read_dir(from)? {
        let entry = entry?;
        let target = to.join(entry.file_name());
        if entry.file_type()?.is_dir() {
            copy_dir(&entry.path(), &target)?;
        } else {
            fs::copy(entry.path(), target)?;
        }
    }
    Ok(())
}

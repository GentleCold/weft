//! The shell stores encrypted bytes only. A failed or interrupted write
//! never replaces a completed archive or triggers retention.
use std::fs::{self, File};
use std::io::{Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use tauri::Manager;
use tauri::{ipc, AppHandle};
use tempfile::NamedTempFile;

use crate::chunk;
const KEEP: usize = 5;
const PENDING: &str = ".weft-pending-";
type Result<T> = std::result::Result<T, String>;
type Pending = (String, NamedTempFile, Instant);
static JOB: Mutex<Option<Pending>> = Mutex::new(None);
const IDLE: Duration = Duration::from_secs(600);

// The app owns one WebView. A fresh document cannot finish a job
// belonging to the renderer it replaced.
pub fn release() {
    if let Ok(mut held) = JOB.lock() {
        held.take();
    }
}

async fn expire(id: String) {
    let mut wait = IDLE;
    loop {
        tokio::time::sleep(wait).await;
        let Ok(mut held) = JOB.lock() else { return };
        let Some(job) = held.as_ref().filter(|job| job.0 == id) else {
            return;
        };
        wait = IDLE.saturating_sub(job.2.elapsed());
        if wait.is_zero() {
            held.take();
            return;
        }
    }
}

fn reason(error: impl std::fmt::Display) -> String {
    error.to_string()
}

fn directory(_app: &AppHandle) -> Result<PathBuf> {
    #[cfg(windows)]
    let base = &_app.state::<crate::Profile>().inner().0;
    #[cfg(not(windows))]
    let base = _app.path().app_local_data_dir().map_err(reason)?;
    Ok(base.join("backups").join("v3"))
}

fn valid(name: &str) -> bool {
    name.strip_prefix("weft-")
        .and_then(|s| s.strip_suffix(".weft"))
        .is_some_and(|id| id.len() == 19 && id.bytes().all(|b| b.is_ascii_digit()))
}

// Clean only our own abandoned jobs. Another process may still be writing
// one, so hold a file lock from creation through publication.
pub fn cleanup(app: &AppHandle) {
    let Ok(dir) = directory(app) else { return };
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        if !entry
            .file_name()
            .to_string_lossy()
            .strip_prefix(PENDING)
            .is_some_and(|suffix| {
                suffix.len() == 16 && suffix.bytes().all(|b| b.is_ascii_alphanumeric())
            })
            || !entry.file_type().is_ok_and(|kind| kind.is_file())
        {
            continue;
        }
        if let Ok(file) = File::options().read(true).write(true).open(entry.path()) {
            if file.try_lock().is_ok() {
                let _ = fs::remove_file(entry.path());
            }
        }
    }
}

fn files(dir: &Path) -> Result<Vec<String>> {
    let mut names = Vec::new();
    if !dir.try_exists().map_err(reason)? {
        return Ok(names);
    }
    for file in fs::read_dir(dir).map_err(reason)? {
        let entry = file.map_err(reason)?;
        let name = entry.file_name().to_string_lossy().into_owned();
        if valid(&name) && entry.file_type().map_err(reason)?.is_file() {
            names.push(name);
        }
    }
    names.sort_unstable_by(|a, b| b.cmp(a));
    Ok(names)
}

fn open(app: &AppHandle, name: &str) -> Result<File> {
    if !valid(name) {
        return Err("invalid backup name".into());
    }
    let path = directory(app)?.join(name);
    if !path.symlink_metadata().map_err(reason)?.is_file() {
        return Err("invalid backup".into());
    }
    File::open(path).map_err(reason)
}

#[tauri::command]
pub fn archive_list(app: AppHandle) -> Result<serde_json::Value> {
    let dir = directory(&app)?;
    Ok(serde_json::Value::Array(
        files(&dir)?
            .iter()
            .map(|name| serde_json::json!({"name":name,"path":dir.join(name)}))
            .collect(),
    ))
}

#[tauri::command]
pub fn archive_start(app: AppHandle) -> Result<String> {
    let dir = directory(&app)?;
    let mut held = JOB.lock().map_err(reason)?;
    if held.as_ref().is_some_and(|job| job.2.elapsed() < IDLE) {
        return Err("backup in progress".into());
    }
    let stamp = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_err(reason)?
        .as_nanos();
    let id = format!("weft-{stamp:019}.weft");
    fs::create_dir_all(&dir).map_err(reason)?;
    let pending = tempfile::Builder::new()
        .prefix(PENDING)
        .rand_bytes(16)
        .tempfile_in(dir)
        .map_err(reason)?;
    pending.as_file().try_lock().map_err(reason)?;
    *held = Some((id.clone(), pending, Instant::now()));
    tauri::async_runtime::spawn(expire(id.clone()));
    Ok(id)
}

#[tauri::command]
pub fn archive_append(request: ipc::Request<'_>) -> Result<()> {
    let next = chunk::read(&request)?;
    let mut held = JOB.lock().map_err(reason)?;
    let (id, file, touched) = held.as_mut().ok_or("missing backup")?;
    if id != next.id || file.stream_position().map_err(reason)? != next.offset {
        return Err("unexpected chunk".into());
    }
    *touched = Instant::now();
    file.write_all(&next.data).map_err(reason)
}

#[tauri::command]
pub fn archive_cancel(id: String) {
    if let Ok(mut held) = JOB.lock() {
        if held.as_ref().is_some_and(|job| job.0 == id) {
            held.take();
        }
    }
}

#[tauri::command]
pub fn archive_finish(app: AppHandle, id: String, bytes: u64) -> Result<String> {
    let dir = directory(&app)?;
    let mut held = JOB.lock().map_err(reason)?;
    let (_, mut file, _) = held.take_if(|job| job.0 == id).ok_or("missing backup")?;
    if bytes < 100 || file.stream_position().map_err(reason)? != bytes {
        return Err("incomplete archive".into());
    }
    let mut magic = [0u8; 8];
    file.rewind()
        .and_then(|_| file.read_exact(&mut magic))
        .map_err(reason)?;
    if &magic != b"WEFTARC3" {
        return Err("invalid archive".into());
    }
    file.as_file().sync_all().map_err(reason)?;
    let path = dir.join(&id);
    file.persist_noclobber(&path).map_err(reason)?;
    // Persistence is the commit point. The refreshed list reports any
    // extra copies separately if retention could not remove them.
    if let Ok(names) = files(&dir) {
        for old in names.iter().filter(|name| **name != id).skip(KEEP - 1) {
            let _ = fs::remove_file(dir.join(old));
        }
    }
    Ok(path.to_string_lossy().into_owned())
}

#[tauri::command]
pub fn archive_size(app: AppHandle, name: String) -> Result<u64> {
    Ok(open(&app, &name)?.metadata().map_err(reason)?.len())
}

#[tauri::command]
pub fn archive_read(
    app: AppHandle,
    name: String,
    offset: u64,
    length: usize,
) -> Result<ipc::Response> {
    if length > chunk::LIMIT {
        return Err("invalid read length".into());
    }
    let mut input = open(&app, &name)?;
    input.seek(SeekFrom::Start(offset)).map_err(reason)?;
    let mut bytes = Vec::with_capacity(length);
    input
        .take(length as u64)
        .read_to_end(&mut bytes)
        .map_err(reason)?;
    Ok(ipc::Response::new(bytes))
}

#[cfg(desktop)]
#[tauri::command]
pub fn archive_reveal(app: AppHandle, name: String) -> Result<()> {
    let _ = open(&app, &name)?;
    tauri_plugin_opener::reveal_item_in_dir(directory(&app)?.join(name)).map_err(reason)
}

#[cfg(mobile)]
#[tauri::command]
pub async fn archive_reveal(
    app: AppHandle,
    window: tauri::WebviewWindow,
    name: String,
) -> Result<bool> {
    let _ = open(&app, &name)?;
    let path = directory(&app)?.join(&name);
    crate::document::export(window, name, crate::document::Source::Backup(path)).await
}

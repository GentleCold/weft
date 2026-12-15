//! The shell stores encrypted bytes only. A failed or interrupted write
//! never replaces a completed archive or triggers retention.
use std::fs::{self, File};
use std::io::{Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
#[cfg(not(windows))]
use tauri::Manager;
use tauri::{ipc, AppHandle};
use tempfile::NamedTempFile;

const CHUNK: usize = (1 << 20) + 16;
const KEEP: usize = 5;
type Result<T> = std::result::Result<T, String>;
type Pending = (String, NamedTempFile, Instant);
static JOB: Mutex<Option<Pending>> = Mutex::new(None);
fn reason(error: impl std::fmt::Display) -> String {
    error.to_string()
}

fn directory(_app: &AppHandle) -> Result<PathBuf> {
    #[cfg(windows)]
    let base = std::env::current_exe()
        .map_err(reason)?
        .parent()
        .ok_or("application folder")?
        .join("data");
    #[cfg(not(windows))]
    let base = _app.path().app_local_data_dir().map_err(reason)?;
    let dir = base.join("backups");
    fs::create_dir_all(&dir).map_err(reason)?;
    Ok(dir)
}

fn valid(name: &str) -> bool {
    name.strip_prefix("weft-")
        .and_then(|s| s.strip_suffix(".weft"))
        .is_some_and(|id| id.len() == 19 && id.bytes().all(|b| b.is_ascii_digit()))
}

fn files(dir: &Path) -> Result<Vec<String>> {
    let mut names = Vec::new();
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
    if held
        .as_ref()
        .is_some_and(|job| job.2.elapsed() < Duration::from_secs(600))
    {
        return Err("backup in progress".into());
    }
    let stamp = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_err(reason)?
        .as_nanos();
    let id = format!("weft-{stamp:019}.weft");
    let pending = NamedTempFile::new_in(dir).map_err(reason)?;
    *held = Some((id.clone(), pending, Instant::now()));
    Ok(id)
}

#[tauri::command]
pub fn archive_append(request: ipc::Request<'_>) -> Result<()> {
    let ipc::InvokeBody::Raw(data) = request.body() else {
        return Err("expected bytes".into());
    };
    let headers = request.headers();
    let mut held = JOB.lock().map_err(reason)?;
    let (id, file, touched) = held.as_mut().ok_or("missing backup")?;
    if data.len() > CHUNK
        || headers.get("x-weft-id").and_then(|v| v.to_str().ok()) != Some(id.as_str())
        || headers
            .get("x-weft-offset")
            .and_then(|v| v.to_str().ok()?.parse::<u64>().ok())
            != Some(file.stream_position().map_err(reason)?)
    {
        return Err("unexpected chunk".into());
    }
    *touched = Instant::now();
    file.write_all(data).map_err(reason)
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
    if bytes < 44 || file.stream_position().map_err(reason)? != bytes {
        return Err("incomplete archive".into());
    }
    let mut magic = [0u8; 8];
    file.rewind()
        .and_then(|_| file.read_exact(&mut magic))
        .map_err(reason)?;
    if &magic != b"WEFTARC2" || bytes < 100 {
        return Err("invalid archive".into());
    }
    file.as_file().sync_all().map_err(reason)?;
    let path = dir.join(&id);
    file.persist_noclobber(&path).map_err(reason)?;
    for old in files(&dir)?
        .iter()
        .filter(|name| **name != id)
        .skip(KEEP - 1)
    {
        fs::remove_file(dir.join(old)).map_err(reason)?;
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
    if length > CHUNK {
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

#[tauri::command]
pub fn archive_reveal(app: AppHandle, name: String) -> Result<()> {
    let _ = open(&app, &name)?;
    tauri_plugin_opener::reveal_item_in_dir(directory(&app)?.join(name)).map_err(reason)
}

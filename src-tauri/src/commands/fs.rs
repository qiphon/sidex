use serde::Serialize;
use std::path::Path;

use sidex_workspace::file_ops as ws;

use super::validation::validate_path;

#[derive(Debug, Serialize)]
#[serde(untagged)]
pub enum DirectoryListing {
    Full(Vec<ws::DirEntry>),
    Types(Vec<ws::DirEntryType>),
}

fn io_err(path: &str, e: &sidex_workspace::WorkspaceError) -> String {
    format!("{path}: {e}")
}

#[tauri::command]
pub fn get_cwd() -> Result<String, String> {
    std::env::current_dir()
        .map(|p| p.to_string_lossy().to_string())
        .map_err(|e| e.to_string())
}

// Restoring tabs and sorting by modification time can queue hundreds of reads.
// Wait for a slot asynchronously and hold it in the worker even if the caller leaves.
async fn spawn_blocking_read<T: Send + 'static>(
    read: impl FnOnce() -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
    static SLOTS: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(8);
    let slot = SLOTS.acquire().await.map_err(|e| e.to_string())?;
    tokio::task::spawn_blocking(move || {
        let _slot = slot;
        read()
    })
    .await
    .map_err(|err| format!("File read worker failed: {err}"))?
}

#[tauri::command]
pub async fn read_file(path: String) -> Result<String, String> {
    validate_path(&path)?;
    spawn_blocking_read(move || ws::read_file(Path::new(&path)).map_err(|e| io_err(&path, &e)))
        .await
}

#[tauri::command]
pub async fn read_file_bytes(path: String) -> Result<Vec<u8>, String> {
    validate_path(&path)?;
    spawn_blocking_read(move || {
        ws::read_file_bytes(Path::new(&path)).map_err(|e| io_err(&path, &e))
    })
    .await
}

#[tauri::command]
pub async fn read_file_binary(path: String) -> Result<tauri::ipc::Response, String> {
    read_file_bytes(path).await.map(tauri::ipc::Response::new)
}

#[tauri::command]
pub async fn read_file_chunk(
    path: String,
    offset: u64,
    length: usize,
) -> Result<tauri::ipc::Response, String> {
    validate_path(&path)?;
    spawn_blocking_read(move || {
        use std::io::{Read, Seek, SeekFrom};
        if length > 1024 * 1024 {
            return Err("read chunk exceeds 1 MiB".into());
        }
        let mut file = std::fs::File::open(&path).map_err(|e| e.to_string())?;
        file.seek(SeekFrom::Start(offset))
            .map_err(|e| e.to_string())?;
        let mut bytes = Vec::with_capacity(length);
        file.take(length as u64)
            .read_to_end(&mut bytes)
            .map_err(|e| e.to_string())?;
        Ok(tauri::ipc::Response::new(bytes))
    })
    .await
}

#[tauri::command]
pub fn write_file_binary(request: tauri::ipc::Request<'_>) -> Result<(), String> {
    let encoded = request
        .headers()
        .get("x-sidex-path")
        .ok_or("missing file path")?
        .to_str()
        .map_err(|e| e.to_string())?;
    let path = urlencoding::decode(encoded).map_err(|e| e.to_string())?;
    validate_path(&path)?;
    match request.body() {
        tauri::ipc::InvokeBody::Raw(bytes) => {
            ws::write_file_bytes(Path::new(path.as_ref()), bytes).map_err(|e| io_err(&path, &e))
        }
        _ => Err("expected binary file body".into()),
    }
}

#[allow(clippy::needless_pass_by_value)]
#[tauri::command]
pub fn write_file(path: String, content: String) -> Result<(), String> {
    validate_path(&path)?;
    ws::write_file(Path::new(&path), &content).map_err(|e| io_err(&path, &e))
}

#[allow(clippy::needless_pass_by_value)]
#[tauri::command]
pub fn write_file_bytes(path: String, content: Vec<u8>) -> Result<(), String> {
    validate_path(&path)?;
    ws::write_file_bytes(Path::new(&path), &content).map_err(|e| io_err(&path, &e))
}

#[tauri::command]
pub async fn read_dir(path: String, lightweight: Option<bool>) -> Result<DirectoryListing, String> {
    validate_path(&path)?;
    spawn_blocking_read(move || {
        if lightweight == Some(true) {
            ws::read_dir_types(Path::new(&path)).map(DirectoryListing::Types)
        } else {
            ws::read_dir(Path::new(&path)).map(DirectoryListing::Full)
        }
        .map_err(|e| io_err(&path, &e))
    })
    .await
}

fn file_stat(path: &str) -> Result<ws::FileStat, String> {
    validate_path(path)?;
    ws::stat(Path::new(path)).map_err(|e| io_err(path, &e))
}

#[tauri::command]
pub async fn stat(path: String) -> Result<ws::FileStat, String> {
    spawn_blocking_read(move || file_stat(&path)).await
}

#[tauri::command]
pub async fn stat_many(paths: Vec<String>) -> Result<Vec<Result<ws::FileStat, String>>, String> {
    if paths.len() > 128 {
        return Err("Too many paths in metadata request".into());
    }
    // A file disappearing during enumeration only invalidates its own entry.
    spawn_blocking_read(move || Ok(paths.iter().map(|path| file_stat(path)).collect())).await
}

#[allow(clippy::needless_pass_by_value)]
#[tauri::command]
pub fn mkdir(path: String, recursive: bool) -> Result<(), String> {
    validate_path(&path)?;
    ws::mkdir(Path::new(&path), recursive).map_err(|e| io_err(&path, &e))
}

#[allow(clippy::needless_pass_by_value)]
#[tauri::command]
pub fn remove(path: String, recursive: bool) -> Result<(), String> {
    validate_path(&path)?;
    ws::remove(Path::new(&path), recursive).map_err(|e| io_err(&path, &e))
}

#[allow(clippy::needless_pass_by_value)]
#[tauri::command]
pub fn rename(old_path: String, new_path: String) -> Result<(), String> {
    validate_path(&old_path)?;
    validate_path(&new_path)?;
    ws::rename(Path::new(&old_path), Path::new(&new_path))
        .map_err(|e| format!("{old_path} -> {new_path}: {e}"))
}

#[tauri::command]
pub async fn exists(path: String) -> Result<bool, String> {
    validate_path(&path)?;
    spawn_blocking_read(move || Ok(ws::exists(Path::new(&path)))).await
}

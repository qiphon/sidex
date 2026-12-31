//! Secret storage commands — thin wrapper around `SecretStorage`.
//!
//! The local index contains slot names, revisions and non-secret settings.
//! Provider and extension credentials share the native keychain reader.

use std::sync::Arc;

use sidex_auth::SecretStorage;
use tauri::{AppHandle, Manager};

pub struct SecretsStore {
    pub(crate) inner: SecretStorage,
}

impl SecretsStore {
    fn new(storage: SecretStorage) -> Self {
        Self { inner: storage }
    }
}

pub(super) fn database_path() -> std::path::PathBuf {
    crate::app_dirs::app_data_dir()
        .join("User")
        .join("globalStorage")
        .join("state.vscdb")
}

pub fn initialize(app: &AppHandle) -> Result<(), String> {
    let db_path = database_path();
    let storage = SecretStorage::open(db_path).map_err(|e| e.to_string())?;
    app.manage(Arc::new(SecretsStore::new(storage)));
    Ok(())
}

#[tauri::command]
#[allow(clippy::needless_pass_by_value)]
pub fn secret_get(
    store: tauri::State<'_, Arc<SecretsStore>>,
    key: String,
) -> Result<Option<String>, String> {
    store.inner.get(&key).map_err(|e| e.to_string())
}

#[tauri::command]
#[allow(clippy::needless_pass_by_value)]
pub fn secret_set(
    store: tauri::State<'_, Arc<SecretsStore>>,
    key: String,
    value: String,
) -> Result<(), String> {
    store.inner.set(&key, &value).map_err(|e| e.to_string())
}

#[tauri::command]
#[allow(clippy::needless_pass_by_value)]
pub fn secret_delete(
    store: tauri::State<'_, Arc<SecretsStore>>,
    key: String,
) -> Result<(), String> {
    store.inner.delete(&key).map_err(|e| e.to_string())
}

#[tauri::command]
#[allow(clippy::needless_pass_by_value)]
pub fn secret_keys(store: tauri::State<'_, Arc<SecretsStore>>) -> Result<Vec<String>, String> {
    store.inner.keys().map_err(|e| e.to_string())
}

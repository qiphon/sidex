//! Native IPC for desktop file watches. Keep registration, metadata reads and
//! final OS watcher teardown off the UI thread.
use sidex_workspace::watch_sessions::{WatchOptions, WatchStore as Sessions};
use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use tauri::{Emitter, Manager, State, WebviewWindow};

// Each loaded page owns one registry. Detaching it also isolates registrations
// still waiting for a slot, which may complete after a reload with the same label.
#[derive(Default)]
pub struct WatchStore(Mutex<HashMap<String, Arc<Sessions>>>);

impl WatchStore {
    pub fn new() -> Self {
        Self::default()
    }

    fn sessions_for(&self, label: &str) -> Result<Arc<Sessions>, String> {
        let mut pages = self.0.lock().map_err(|e| e.to_string())?;
        Ok(pages.entry(label.to_owned()).or_default().clone())
    }

    pub fn close_window(&self, label: &str) {
        let removed = self
            .0
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .remove(label);
        if let Some(sessions) = removed {
            tauri::async_runtime::spawn_blocking(sessions.retire());
        }
    }
}

#[tauri::command]
pub async fn watch_start(
    window: WebviewWindow,
    state: State<'_, Arc<WatchStore>>,
    paths: Vec<String>,
    options: WatchOptions,
) -> Result<u32, String> {
    // Independent large directory trees must not saturate the whole blocking pool.
    static SLOTS: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(4);
    let state = state.sessions_for(window.label())?;
    let recursive = state.reserve_recursive(options.recursive).await?;
    let channel = format!("watch-batch:{}", window.label());
    let app = window.app_handle().clone();
    let slot = SLOTS.acquire().await.map_err(|e| e.to_string())?;
    tokio::task::spawn_blocking(move || {
        let _slots = (slot, recursive);
        state.start(&paths, options, move |batch| {
            let _ = app.emit(&channel, batch);
        })
    })
    .await
    .map_err(|err| format!("File watcher worker failed: {err}"))?
}

#[tauri::command]
pub async fn watch_stop(
    window: WebviewWindow,
    state: State<'_, Arc<WatchStore>>,
    id: u32,
) -> Result<(), String> {
    let state = state.sessions_for(window.label())?;
    tokio::task::spawn_blocking(move || state.stop(id))
        .await
        .map_err(|err| format!("File watcher shutdown failed: {err}"))?
}

#[tauri::command]
pub async fn watch_update_patterns(
    window: WebviewWindow,
    state: State<'_, Arc<WatchStore>>,
    id: u32,
    patterns: Vec<String>,
) -> Result<(), String> {
    let state = state.sessions_for(window.label())?;
    tokio::task::spawn_blocking(move || state.update_patterns(id, &patterns))
        .await
        .map_err(|err| format!("File watcher update failed: {err}"))?
}

#[allow(clippy::needless_pass_by_value)]
#[tauri::command]
pub fn watch_list(
    window: WebviewWindow,
    state: State<'_, Arc<WatchStore>>,
) -> Result<Vec<u32>, String> {
    state.sessions_for(window.label())?.list()
}

#[allow(clippy::needless_pass_by_value)]
#[tauri::command]
pub fn watch_is_active(
    window: WebviewWindow,
    state: State<'_, Arc<WatchStore>>,
    id: u32,
) -> Result<bool, String> {
    state.sessions_for(window.label())?.is_active(id)
}

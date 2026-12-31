//! Resolve packaged desktop assets independently of the workspace and launch directory.
use std::path::PathBuf;
use tauri::{AppHandle, Manager};

pub(crate) fn resource_dir(app: &AppHandle) -> Result<PathBuf, String> {
    let error = match app.path().resource_dir() {
        Ok(dir) => return Ok(dir),
        Err(error) => error,
    };

    // Tauri rejects macOS launch paths containing symlinks. Reuse the real
    // installation pinned during startup, even if the CLI link has changed.
    #[cfg(target_os = "macos")]
    if let Some(state) = app.try_state::<crate::commands::updater::UpdateManagerState>() {
        if let Some(bundle) = state.get().and_then(|manager| manager.install_root().ok()) {
            let dir = bundle.join("Contents/Resources");
            if dir.is_dir() && dir.canonicalize().is_ok_and(|path| path == dir) {
                return Ok(dir);
            }
        }
    }

    Err(format!("Cannot locate SideX application resources ({error}). Please restart SideX from its installed location."))
}

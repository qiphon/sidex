pub mod args;
#[cfg(unix)]
mod install;

use std::sync::Mutex;

static PENDING: Mutex<Option<args::Target>> = Mutex::new(None);

pub fn set_initial_target(target: args::Target) {
    if let Ok(mut pending) = PENDING.lock() {
        *pending = Some(target);
    }
}

#[tauri::command]
pub fn take_cli_launch() -> Result<Option<serde_json::Value>, String> {
    let mut pending = PENDING.lock().map_err(|_| "CLI launch state unavailable")?;
    pending.take().map(|target| {
        let path = target.path.to_str().ok_or("path is not valid UTF-8")?;
        Ok(serde_json::json!({ "path": path, "isDirectory": target.is_directory, "line": target.line, "column": target.column }))
    }).transpose()
}

#[tauri::command]
pub fn install_shell_command() -> Result<String, String> {
    #[cfg(unix)]
    {
        let executable = std::env::current_exe().map_err(|e| e.to_string())?;
        let bin = dirs::home_dir()
            .ok_or("user home directory unavailable")?
            .join(".local/bin");
        let link = install::install_link(&executable, &bin)?;
        return Ok(link.to_string_lossy().into_owned());
    }
    #[cfg(not(unix))]
    Err("Shell command installation is not yet supported on this platform".into())
}

#[tauri::command]
pub fn uninstall_shell_command() -> Result<bool, String> {
    #[cfg(unix)]
    {
        let executable = std::env::current_exe().map_err(|e| e.to_string())?;
        let bin = dirs::home_dir()
            .ok_or("user home directory unavailable")?
            .join(".local/bin");
        return install::uninstall_link(&executable, &bin);
    }
    #[cfg(not(unix))]
    Err("Shell command installation is not yet supported on this platform".into())
}

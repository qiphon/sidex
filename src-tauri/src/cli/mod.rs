pub mod args;
pub(crate) mod focus;
#[cfg(unix)]
mod install;
#[cfg(unix)]
mod instance;
#[cfg(target_os = "macos")]
mod macos_path;

use std::{
    collections::VecDeque,
    sync::atomic::{AtomicBool, Ordering},
    sync::{Mutex, OnceLock},
};
use tauri::{Emitter, Manager};

#[derive(serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct Launch {
    path: String,
    is_directory: bool,
    line: Option<u32>,
    column: Option<u32>,
    add: bool,
}

static PENDING: Mutex<VecDeque<Launch>> = Mutex::new(VecDeque::new());
static EMPTY_NEW_WINDOW: AtomicBool = AtomicBool::new(false);
static APP: OnceLock<tauri::AppHandle> = OnceLock::new();

pub fn initialize(app: tauri::AppHandle) {
    let _ = APP.set(app);
}

fn enqueue(launch: Option<Launch>) -> bool {
    if let Some(launch) = launch {
        let Ok(mut pending) = PENDING.lock() else {
            return false;
        };
        if pending.len() >= 128 {
            return false;
        }
        pending.push_back(launch);
    }
    if let Some(app) = APP.get() {
        let handle = app.clone();
        let _ = app.run_on_main_thread(move || {
            if let Some(window) = handle.get_webview_window("main") {
                let _ = window.show();
                let _ = window.unminimize();
                let _ = window.set_focus();
                let _ = window.emit("sidex-cli-launch", ());
            }
        });
    }
    true
}

fn launch(target: args::Target, add: bool) -> Result<Launch, String> {
    Ok(Launch {
        path: target
            .path
            .to_str()
            .ok_or("path is not valid UTF-8")?
            .to_owned(),
        is_directory: target.is_directory,
        line: target.line,
        column: target.column,
        add,
    })
}

// A background task host can outlive its workbench. Release the Unix CLI
// inbox on main-window destruction so a later launch opens a real editor.
#[cfg(unix)]
static PRIMARY: Mutex<Option<instance::Primary>> = Mutex::new(None);

#[cfg(unix)]
pub(crate) fn release_primary() {
    PRIMARY
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
        .take();
}

pub struct InstanceGuard {
    #[cfg(unix)]
    primary: bool,
}

#[cfg(unix)]
impl Drop for InstanceGuard {
    fn drop(&mut self) {
        if self.primary {
            release_primary();
        }
    }
}

pub fn start_or_forward(
    action: args::Action,
    desktop_child: bool,
) -> Result<Option<InstanceGuard>, String> {
    #[cfg(not(target_os = "macos"))]
    let _ = desktop_child;
    #[cfg(unix)]
    let new_window = action.opens_new_window();
    #[cfg(unix)]
    let restarting = matches!(action, args::Action::UpdateRestart);
    let request = match action {
        args::Action::NewWindow(target) => {
            // Each desktop process owns its workbench, workspace services and CLI queue.
            EMPTY_NEW_WINDOW.store(target.is_none(), Ordering::Relaxed);
            if !enqueue(target.map(|target| launch(target, false)).transpose()?) {
                return Err("CLI launch queue unavailable".into());
            }
            #[cfg(target_os = "macos")]
            macos_path::prepare(desktop_child);
            return Ok(Some(InstanceGuard {
                #[cfg(unix)]
                primary: false,
            }));
        }
        args::Action::Open(target) | args::Action::ReuseWindow(target) => {
            Some(launch(target, false)?)
        }
        args::Action::Add(target) => Some(launch(target, true)?),
        args::Action::Start | args::Action::UpdateRestart => None,
        _ => return Err("not a launch action".into()),
    };
    #[cfg(unix)]
    {
        let home = dirs::home_dir().ok_or("user home directory unavailable")?;
        let bytes = serde_json::to_vec(&request).map_err(|e| e.to_string())?;
        // Queue before starting the receiver so a concurrent launch cannot overtake it.
        if !enqueue(request) {
            return Err("CLI launch queue unavailable".into());
        }
        let primary = if restarting {
            instance::claim_after_update(&home)
        } else if new_window {
            // The first sidex PATH can receive --add, --goto and --reuse-window.
            // Later paths launch locally even when another window owns the mailbox.
            instance::try_claim(&home)
        } else {
            instance::claim_or_forward(&home, &bytes)
        }
        .map_err(|e| e.to_string())?;
        if primary.is_none() && !new_window {
            return Ok(None);
        }

        #[cfg(target_os = "macos")]
        macos_path::prepare(desktop_child && !restarting);
        let receive = |bytes: Vec<u8>| match serde_json::from_slice::<Option<Launch>>(&bytes) {
            Ok(request) => enqueue(request),
            Err(_) => false,
        };
        let owns_inbox = primary.is_some();
        if let Some(owner) = primary {
            *PRIMARY
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner) = Some(owner.listen(receive));
        }
        Ok(Some(InstanceGuard {
            primary: owns_inbox,
        }))
    }
    #[cfg(not(unix))]
    {
        if !enqueue(request) {
            return Err("CLI launch queue unavailable".into());
        }
        Ok(Some(InstanceGuard {}))
    }
}

#[cfg(target_os = "macos")]
pub fn open_system_path(path: std::path::PathBuf) {
    let is_directory = path.is_dir();
    if !is_directory && !path.is_file() {
        return;
    }
    if let Ok(request) = launch(
        args::Target {
            path,
            is_directory,
            line: None,
            column: None,
        },
        false,
    ) {
        enqueue(Some(request));
    }
}

#[tauri::command]
pub fn take_cli_launch() -> Result<Option<serde_json::Value>, String> {
    // A bare --new-window must not look like a normal launch with no arguments.
    if EMPTY_NEW_WINDOW.swap(false, Ordering::Relaxed) {
        return Ok(Some(serde_json::json!({ "newWindow": true })));
    }
    let mut pending = PENDING.lock().map_err(|_| "CLI launch state unavailable")?;
    pending
        .pop_front()
        .map(serde_json::to_value)
        .transpose()
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub fn install_shell_command() -> Result<String, String> {
    #[cfg(unix)]
    {
        let executable = std::env::current_exe()
            .and_then(|path| path.canonicalize())
            .map_err(|e| e.to_string())?;
        let home = dirs::home_dir().ok_or("user home directory unavailable")?;
        let preferred = cfg!(target_os = "macos").then_some(std::path::Path::new("/usr/local/bin"));
        let link = install::install_default(&executable, &home, preferred)?;
        Ok(link.to_string_lossy().into_owned())
    }
    #[cfg(not(unix))]
    Err("Shell command installation is not yet supported on this platform".into())
}

#[tauri::command]
pub fn uninstall_shell_command() -> Result<bool, String> {
    #[cfg(unix)]
    {
        let executable = std::env::current_exe()
            .and_then(|path| path.canonicalize())
            .map_err(|e| e.to_string())?;
        let home = dirs::home_dir().ok_or("user home directory unavailable")?;
        let preferred = cfg!(target_os = "macos").then_some(std::path::Path::new("/usr/local/bin"));
        install::uninstall_default(&executable, &home, preferred)
    }
    #[cfg(not(unix))]
    Err("Shell command installation is not yet supported on this platform".into())
}

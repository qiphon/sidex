use serde_json::Value;
use sidex_settings::backup::runtime::{BackupRuntime, Vault};
use std::{path::PathBuf, sync::Arc, time::Duration};
use tauri::{AppHandle, Manager};
use tauri_plugin_dialog::DialogExt;
use tauri_plugin_shell::ShellExt;
use tokio::sync::Mutex;

struct KeyringVault;
impl KeyringVault {
    fn entry(key: &str) -> Result<keyring::Entry, String> {
        // No plaintext SQLite fallback for OAuth grants or backup keys.
        keyring::Entry::new("sidex-baidu-backup", key).map_err(|_| "系统安全凭据库不可用".into())
    }
}
impl Vault for KeyringVault {
    #[cfg(target_os = "macos")]
    fn get_silent(
        &self,
        key: &str,
    ) -> Result<Option<String>, sidex_settings::backup::runtime::StatusError> {
        use sidex_auth::StorageError;
        use sidex_settings::backup::runtime::StatusError;

        let entry = Self::entry(key).map_err(|_| StatusError::Unavailable)?;
        match sidex_auth::storage::read_keyring_silent(&entry) {
            Ok(value) => Ok(Some(value)),
            Err(StorageError::Keyring(keyring::Error::NoEntry)) => Ok(None),
            Err(StorageError::Locked) => Err(StatusError::Locked),
            Err(_) => Err(StatusError::Unavailable),
        }
    }

    fn get(&self, key: &str) -> Result<Option<String>, String> {
        let entry = Self::entry(key)?;
        match sidex_auth::storage::with_keyring(|| entry.get_password()) {
            Ok(value) => Ok(Some(value)),
            Err(keyring::Error::NoEntry) => Ok(None),
            Err(_) => Err("无法读取系统安全凭据库".into()),
        }
    }
    fn set(&self, key: &str, value: &str) -> Result<(), String> {
        let entry = Self::entry(key)?;
        sidex_auth::storage::with_keyring(|| entry.set_password(value))
            .map_err(|_| "无法写入系统安全凭据库".into())
    }
    fn delete(&self, key: &str) -> Result<(), String> {
        let entry = Self::entry(key)?;
        match sidex_auth::storage::with_keyring(|| entry.delete_credential()) {
            Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
            Err(_) => Err("无法清除系统安全凭据".into()),
        }
    }
}
type RuntimeState = Arc<Mutex<BackupRuntime>>;
pub fn initialize(app: &AppHandle, root: PathBuf) {
    let mut backup = BackupRuntime::new(root, Box::new(KeyringVault));
    let mut bundled = vec![super::extension_platform::resolve_builtin_extensions_dir(
        app,
    )];
    if let Ok(wasm) = app.path().resolve(
        "extension-host/wasm-extensions",
        tauri::path::BaseDirectory::Resource,
    ) {
        bundled.push(wasm);
    }
    backup.set_extension_sources(
        sidex_extensions::paths::user_extensions_dir(),
        dirs::home_dir().map(|home| home.join(".sidex/extensions")),
        bundled,
    );
    let runtime = Arc::new(Mutex::new(backup));
    app.manage(runtime.clone());
    tauri::async_runtime::spawn(async move {
        let startup = crate::startup::StartupScope::start("backup-scheduler");
        let mut interval = tokio::time::interval(std::time::Duration::from_secs(15));
        interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        startup.ready();
        loop {
            interval.tick().await;
            let runtime = runtime.clone();
            let _ = tauri::async_runtime::spawn_blocking(move || {
                if let Ok(mut runtime) = runtime.try_lock() {
                    let _ = runtime.exclusive(|r| r.tick(false));
                }
            })
            .await;
        }
    });
}
async fn call<T: Send + 'static>(
    app: AppHandle,
    operation: impl FnOnce(&mut BackupRuntime) -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
    let runtime = app.state::<RuntimeState>().inner().clone();
    // Bound the wait for the runtime, never the duration of an upload or restore.
    let mut runtime = tokio::time::timeout(Duration::from_secs(2), runtime.lock_owned())
        .await
        .map_err(|_| "正在处理备份，请稍后重试")?;
    tauri::async_runtime::spawn_blocking(move || runtime.exclusive(operation))
        .await
        .map_err(|_| "备份服务不可用".to_string())?
}

async fn read_status(runtime: RuntimeState, unlock: bool) -> Result<Value, String> {
    // A queued refresh must not launch a delayed Keychain dialog after the
    // user leaves. Allow a short concurrent options read to finish first.
    let mut runtime = tokio::time::timeout(Duration::from_secs(1), runtime.lock_owned())
        .await
        .map_err(|_| "正在处理备份，请稍后刷新状态。")?;
    let read = tauri::async_runtime::spawn_blocking(move || {
        runtime.exclusive(|r| Ok(r.status_with_unlock(unlock)))
    });
    tokio::time::timeout(Duration::from_secs(if unlock { 55 } else { 5 }), read)
        .await
        .map_err(|_| "读取备份状态超时，请检查系统凭据库后重试。")?
        .map_err(|_| "备份服务不可用".to_string())?
}

#[tauri::command]
pub async fn backup_status(app: AppHandle, unlock: Option<bool>) -> Result<Value, String> {
    read_status(
        app.state::<RuntimeState>().inner().clone(),
        unlock.unwrap_or(false),
    )
    .await
}

#[tauri::command]
pub async fn backup_select_provider(app: AppHandle, provider: String) -> Result<(), String> {
    call(app, move |r| r.select_provider(&provider)).await
}
#[tauri::command]
pub async fn backup_connect_webdav(
    app: AppHandle,
    provider: String,
    endpoint: String,
    username: String,
    password: String,
) -> Result<(), String> {
    call(app, move |r| {
        r.connect_webdav(&provider, &endpoint, &username, &password)
    })
    .await
}

// An older window must not upload to or disconnect a newly selected provider.
async fn selected<T: Send + 'static>(
    app: AppHandle,
    provider: Option<String>,
    operation: impl FnOnce(&mut BackupRuntime) -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
    call(app, move |r| {
        r.check_provider(provider.as_deref().unwrap_or("baidu"))?;
        operation(r)
    })
    .await
}

// The renderer cannot supply arbitrary paths. Only accept local native dialog selections.
async fn pick(app: AppHandle, folder: bool) -> Result<Option<PathBuf>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let dialog = app.dialog().file();
        let selected = if folder {
            dialog
                .set_title("选择要备份的文件夹")
                .blocking_pick_folder()
        } else {
            dialog
                .set_title("选择百度登录配置文件")
                .blocking_pick_file()
        };
        selected
            .map(|p| p.into_path().map_err(|_| "请选择本机文件或目录".to_owned()))
            .transpose()
    })
    .await
    .map_err(|_| "无法打开系统选择器".to_owned())?
}
#[tauri::command]
pub async fn backup_import_login(app: AppHandle, password: String) -> Result<Value, String> {
    let Some(path) = pick(app.clone(), false).await? else {
        return Ok(serde_json::json!({"cancelled":true}));
    };
    call(app, move |r| r.import_login(&path, &password)).await
}
#[tauri::command]
pub async fn backup_options(app: AppHandle) -> Result<Value, String> {
    call(app, |r| Ok(r.options())).await
}
#[tauri::command]
pub async fn backup_set_options(
    app: AppHandle,
    settings: bool,
    extensions: bool,
    interval_minutes: u32,
) -> Result<(), String> {
    call(app, move |r| {
        r.set_options(settings, extensions, interval_minutes)
    })
    .await
}
#[tauri::command]
pub async fn backup_add_folder(app: AppHandle) -> Result<bool, String> {
    let Some(path) = pick(app.clone(), true).await? else {
        return Ok(false);
    };
    call(app, move |r| r.add_folder(&path).map(|()| true)).await
}
#[tauri::command]
pub async fn backup_remove_folder(app: AppHandle, index: usize) -> Result<(), String> {
    call(app, move |r| r.remove_folder(index)).await
}
#[tauri::command]
pub async fn backup_coverage(app: AppHandle) -> Result<Value, String> {
    call(app, |r| r.coverage()).await
}
#[tauri::command]
pub async fn backup_configure_app(
    app: AppHandle,
    app_key: String,
    secret_key: String,
    app_name: Option<String>,
) -> Result<(), String> {
    call(app, move |r| {
        r.configure_named_app(&app_key, &secret_key, app_name.as_deref())
    })
    .await
}
#[tauri::command]
pub async fn backup_forget_app(app: AppHandle) -> Result<(), String> {
    call(app, |r| r.forget_app()).await
}
#[tauri::command]
pub async fn backup_begin_auth(
    app: AppHandle,
    standard: Option<bool>,
    device: Option<bool>,
) -> Result<Value, String> {
    call(app, move |r| {
        if device == Some(true) {
            r.begin_device_auth()
        } else {
            r.begin_auth_with_mode(standard.unwrap_or(false))
        }
    })
    .await
}
#[tauri::command]
pub async fn backup_open_auth(app: AppHandle, attempt_id: String) -> Result<(), String> {
    let url = call(app.clone(), move |r| r.auth_url(&attempt_id)).await?;
    #[allow(deprecated)]
    app.shell()
        .open(url, None)
        .map_err(|_| "无法打开百度网盘授权页面".into())
}
#[tauri::command]
pub async fn backup_poll_auth(app: AppHandle, attempt_id: String) -> Result<Value, String> {
    call(app, move |r| r.poll_auth(&attempt_id)).await
}
#[tauri::command]
pub async fn backup_cancel_auth(app: AppHandle, attempt_id: String) -> Result<(), String> {
    call(app, move |r| {
        r.cancel_auth(&attempt_id);
        Ok(())
    })
    .await
}
#[tauri::command]
pub async fn backup_configure_key(
    app: AppHandle,
    provider: Option<String>,
    passphrase: String,
) -> Result<(), String> {
    selected(app, provider, move |r| r.configure_key(&passphrase)).await
}
#[tauri::command]
pub async fn backup_set_profile_name(app: AppHandle, name: String) -> Result<(), String> {
    let handle = app.clone();
    call(app, move |r| {
        r.set_profile_name(&name)?;
        let settings = handle.state::<Arc<super::settings::SettingsStore>>();
        settings.load_user(&crate::app_dirs::app_data_dir().join("UserData/User/settings.json"))
    })
    .await
}
#[tauri::command]
pub async fn backup_set_enabled(
    app: AppHandle,
    provider: Option<String>,
    enabled: bool,
) -> Result<(), String> {
    selected(app, provider, move |r| r.enable(enabled)).await
}
#[tauri::command]
pub async fn backup_run_now(app: AppHandle, provider: Option<String>) -> Result<Value, String> {
    selected(app, provider, |r| r.tick(true)).await
}
#[tauri::command]
pub async fn backup_list(
    app: AppHandle,
    provider: Option<String>,
    cursor: Option<String>,
) -> Result<Value, String> {
    selected(app, provider, move |r| r.list(cursor)).await
}
#[tauri::command]
pub async fn backup_preview_restore(
    app: AppHandle,
    provider: Option<String>,
    snapshot_id: String,
    categories: Option<Vec<String>>,
) -> Result<Value, String> {
    selected(app, provider, move |r| {
        r.preview_restore_categories(&snapshot_id, categories)
    })
    .await
}
#[tauri::command]
pub async fn backup_confirm_restore(
    app: AppHandle,
    provider: Option<String>,
    restore_id: String,
) -> Result<(), String> {
    let handle = app.clone();
    selected(app, provider, move |r| {
        r.confirm_restore(&restore_id)?;
        let settings = handle.state::<Arc<super::settings::SettingsStore>>();
        settings.load_user(&crate::app_dirs::app_data_dir().join("UserData/User/settings.json"))
    })
    .await
}
#[tauri::command]
pub async fn backup_disconnect(app: AppHandle, provider: Option<String>) -> Result<(), String> {
    selected(app, provider, |r| r.disconnect()).await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn refresh_does_not_queue_behind_a_running_backup() {
        let runtime = Arc::new(Mutex::new(BackupRuntime::new(
            std::env::temp_dir().join(uuid::Uuid::new_v4().to_string()),
            Box::new(KeyringVault),
        )));
        let guard = runtime.try_lock().unwrap();
        let result = tokio::time::timeout(
            std::time::Duration::from_secs(3),
            read_status(runtime.clone(), false),
        )
        .await
        .expect("status must return before the backup finishes");
        assert!(result.unwrap_err().contains("正在处理备份"));
        drop(guard);
        assert!(runtime.try_lock().is_ok());
    }
}

use serde::Serialize;
use std::path::{Path, PathBuf};
use std::{env, fs, io, sync::Arc};
use tauri::Manager;

#[derive(Debug, Serialize)]
pub struct OsInfo {
    pub platform: String,
    pub arch: String,
    pub hostname: String,
    pub homedir: String,
    pub tmpdir: String,
}

#[tauri::command]
pub fn get_os_info() -> OsInfo {
    OsInfo {
        platform: env::consts::OS.to_string(),
        arch: env::consts::ARCH.to_string(),
        hostname: hostname::get().map_or_else(
            |_| "unknown".to_string(),
            |h| h.to_string_lossy().to_string(),
        ),
        homedir: dirs::home_dir().map_or_else(
            || "unknown".to_string(),
            |p| p.to_string_lossy().to_string(),
        ),
        tmpdir: env::temp_dir().to_string_lossy().to_string(),
    }
}

#[allow(clippy::needless_pass_by_value)]
#[tauri::command]
pub fn get_env(key: String) -> Option<String> {
    env::var(&key).ok()
}

const SENSITIVE_ENV_PATTERNS: &[&str] = &[
    "SECRET",
    "TOKEN",
    "PASSWORD",
    "PASSWD",
    "CREDENTIAL",
    "PRIVATE_KEY",
    "API_KEY",
    "APIKEY",
    "AUTH",
    "AWS_",
    "AZURE_",
    "GCP_",
    "GITHUB_TOKEN",
    "NPM_TOKEN",
    "DOCKER_PASSWORD",
    "SSH_",
    "GPG_",
];

#[tauri::command]
pub fn get_all_env() -> std::collections::HashMap<String, String> {
    env::vars()
        .filter(|(key, _)| {
            let upper = key.to_uppercase();
            !SENSITIVE_ENV_PATTERNS.iter().any(|p| upper.contains(p))
        })
        .collect()
}

#[tauri::command]
pub fn get_shell() -> String {
    env::var("SHELL").unwrap_or_else(|_| {
        if cfg!(target_os = "windows") {
            super::terminal::resolve_windows_shell()
        } else {
            "/bin/sh".to_string()
        }
    })
}

#[allow(clippy::needless_pass_by_value)]
#[tauri::command]
pub fn get_user_data_dir(app: tauri::AppHandle) -> Result<String, String> {
    let user_dir = resolve_user_data_dir(&app)?;
    std::fs::create_dir_all(&user_dir)
        .map_err(|e| format!("failed to create UserData dir: {e}"))?;
    Ok(user_dir.to_string_lossy().to_string())
}

pub(crate) fn resolve_user_data_dir(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    #[cfg(target_os = "linux")]
    if let Some(config_dir) = dirs::config_dir() {
        return Ok(config_dir.join("SideX").join("UserData"));
    }

    let dir = app
        .path()
        .app_data_dir()
        .map_err(|e| format!("failed to resolve app data dir: {e}"))?;
    Ok(dir.join("UserData"))
}

pub struct PreviousUserSettings(Option<PathBuf>);

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UserSettingsPath {
    path: PathBuf,
    #[serde(skip_serializing_if = "Option::is_none")]
    previous_path: Option<PathBuf>,
}

#[tauri::command]
pub fn get_user_settings_path(
    settings: tauri::State<'_, Arc<super::settings::SettingsStore>>,
    previous: tauri::State<'_, PreviousUserSettings>,
) -> Result<UserSettingsPath, String> {
    Ok(UserSettingsPath {
        path: settings.user_path()?,
        previous_path: previous.inner().0.clone(),
    })
}

// The native store and backups use SideX/UserData. On macOS and Windows
// the editor previously opened the default profile under the bundle ID.
pub(crate) fn prepare_user_settings(app: &tauri::AppHandle, app_data: &Path) -> PathBuf {
    let root = app_data.join("UserData");
    // A non-recursive parent watch must work even before the first save.
    if let Err(error) = fs::create_dir_all(root.join("User")) {
        log::warn!("Could not prepare user settings directory: {error}");
    }
    let previous = match resolve_user_data_dir(app) {
        Ok(dir) => {
            let file = dir.join("User/settings.json");
            migrate_default_settings(&root, &file).unwrap_or_else(|error| {
                log::warn!("Could not migrate default user settings: {error}");
                Some(file)
            })
        }
        Err(error) => {
            log::warn!("Could not check previous user settings: {error}");
            None
        }
    };
    app.manage(PreviousUserSettings(previous));
    root.join("User/settings.json")
}

fn migrate_default_settings(root: &Path, previous: &Path) -> io::Result<Option<PathBuf>> {
    let target = root.join("User/settings.json");
    let marker = root.join(".settings-imported");
    if previous == target || marker.try_exists()? || !previous.try_exists()? {
        return Ok(None);
    }
    // Leave symbolic links and conflicting copies for the user to review.
    if !fs::symlink_metadata(previous)?.is_file() {
        return Ok(Some(previous.to_path_buf()));
    }
    if !target.try_exists()? {
        fs::create_dir_all(root.join("User"))?;
        // Publish an independent, complete copy without replacing a file
        // created by the editor or another instance during startup.
        let tmp = root.join(format!(".settings-{}.tmp", uuid::Uuid::new_v4()));
        let mut options = fs::OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
        let mut output = options.open(&tmp)?;
        let copied = (|| {
            io::copy(&mut fs::File::open(previous)?, &mut output)?;
            output.sync_all()?;
            drop(output);
            fs::hard_link(&tmp, &target)
        })();
        let _ = fs::remove_file(tmp);
        if let Err(error) = copied {
            if error.kind() != io::ErrorKind::AlreadyExists {
                return Err(error);
            }
        }
    }
    if !fs::symlink_metadata(&target)?.is_file() || fs::read(&target)? != fs::read(previous)? {
        return Ok(Some(previous.to_path_buf()));
    }
    // Do not re-import after a deliberate edit or deletion of the new file.
    match fs::File::create_new(marker) {
        Ok(_) => Ok(None),
        Err(error) if error.kind() == io::ErrorKind::AlreadyExists => Ok(None),
        Err(error) => Err(error),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    struct Profile(PathBuf);

    impl Profile {
        fn new(name: &str) -> Self {
            let root =
                env::temp_dir().join(format!("sidex-settings-{name}-{}", std::process::id()));
            fs::create_dir(&root).unwrap();
            Self(root)
        }

        fn user_data(&self) -> PathBuf {
            self.0.join("SideX/UserData")
        }

        fn previous(&self) -> PathBuf {
            self.0.join("dev.sidex.app/UserData/User/settings.json")
        }
    }

    impl Drop for Profile {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn imports_only_missing_default_settings_and_never_replays_after_edits() {
        let profile = Profile::new("import");
        let root = profile.user_data();
        let previous = profile.previous();
        let target = root.join("User/settings.json");
        assert_eq!(migrate_default_settings(&root, &previous).unwrap(), None);
        assert!(!target.exists());
        let jsonc = "{\n // 中文\n \"editor.formatOnSave\": false,\n}";
        fs::create_dir_all(previous.parent().unwrap()).unwrap();
        fs::write(&previous, jsonc).unwrap();
        fs::write(previous.with_file_name("keybindings.json"), "[]").unwrap();
        assert_eq!(migrate_default_settings(&root, &previous).unwrap(), None);
        assert_eq!(fs::read_to_string(&target).unwrap(), jsonc);
        assert!(!target.with_file_name("keybindings.json").exists());
        fs::write(&target, "{}").unwrap();
        assert_eq!(migrate_default_settings(&root, &previous).unwrap(), None);
        assert_eq!(fs::read_to_string(&previous).unwrap(), jsonc);
        fs::remove_file(&target).unwrap();
        assert_eq!(migrate_default_settings(&root, &previous).unwrap(), None);
        assert!(!target.exists());
    }

    #[test]
    fn reports_conflicts_without_overwriting_either_file() {
        let profile = Profile::new("conflict");
        let root = profile.user_data();
        let previous = profile.previous();
        let target = root.join("User/settings.json");
        fs::create_dir_all(previous.parent().unwrap()).unwrap();
        fs::create_dir_all(target.parent().unwrap()).unwrap();
        fs::write(&previous, r#"{"editor.formatOnSave":true}"#).unwrap();
        fs::write(&target, "{}").unwrap();
        assert_eq!(
            migrate_default_settings(&root, &previous).unwrap(),
            Some(previous.clone())
        );
        assert_eq!(fs::read_to_string(&target).unwrap(), "{}");
        assert_eq!(
            fs::read_to_string(&previous).unwrap(),
            r#"{"editor.formatOnSave":true}"#
        );
        fs::write(&previous, "{}").unwrap();
        assert_eq!(migrate_default_settings(&root, &previous).unwrap(), None);
        fs::write(&target, "{ }").unwrap();
        assert_eq!(migrate_default_settings(&root, &previous).unwrap(), None);
    }

    #[test]
    fn shared_user_data_root_does_not_need_migration() {
        let profile = Profile::new("shared");
        let root = profile.user_data();
        let target = root.join("User/settings.json");
        fs::create_dir_all(target.parent().unwrap()).unwrap();
        fs::write(&target, "{}").unwrap();
        assert_eq!(migrate_default_settings(&root, &target).unwrap(), None);
        assert_eq!(fs::read_dir(root).unwrap().count(), 1);
    }
}

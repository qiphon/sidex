//! Desktop orchestration. Credentials are delegated to an OS-backed vault.
use super::device;
use super::loopback::{self, REDIRECT};
use super::{
    baidu::{plan_upload, validate_grant, BaiduClient, HttpTransport, ReqwestTransport},
    scheduler::{BackupScheduler, Decision, Trigger},
    snapshot::snapshot_digest,
    v2_archive::{
        confirm_archive, pack_config_backup, prepare_config_archive, restore_archive,
        CONFIG_CATEGORIES,
    },
};
use super::{
    full::{self, incremental, Options, Snapshot, Sources},
    login::{self, AppCredentials},
    webdav::{Profile, Provider, WebDav},
};
use serde_json::{json, Value};
use std::time::Instant;
use std::{
    io::{Read, Write},
    path::{Path, PathBuf},
};

pub enum StatusError {
    Locked,
    Unavailable,
}

pub trait Vault: Send {
    fn get(&self, key: &str) -> Result<Option<String>, String>;
    /// Reading the settings page must not launch an authorization dialog.
    fn get_silent(&self, key: &str) -> Result<Option<String>, StatusError> {
        self.get(key).map_err(|_| StatusError::Unavailable)
    }
    fn set(&self, key: &str, value: &str) -> Result<(), String>;
    fn delete(&self, key: &str) -> Result<(), String>;
}
pub(super) fn now() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis()
        .try_into()
        .unwrap_or(u64::MAX)
}
pub(super) fn random_id() -> String {
    format!("{:032x}", rand::random::<u128>())
}
fn atomic_json(path: &Path, value: &Value) -> Result<(), String> {
    let bytes = serde_json::to_vec_pretty(value).map_err(|_| "invalid JSON")?;
    atomic_bytes(path, &bytes)
}
pub(super) fn atomic_bytes(path: &Path, bytes: &[u8]) -> Result<(), String> {
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir).map_err(|_| "cannot create backup directory")?;
    }
    let tmp = path.with_extension(format!("tmp-{}", random_id()));
    let mut file = std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&tmp)
        .map_err(|_| "cannot create backup metadata")?;
    if file
        .write_all(bytes)
        .and_then(|()| file.sync_all())
        .is_err()
    {
        let _ = std::fs::remove_file(&tmp);
        return Err("cannot write backup metadata".into());
    }
    drop(file);
    std::fs::rename(&tmp, path).map_err(|_| {
        let _ = std::fs::remove_file(tmp);
        "cannot commit backup metadata".into()
    })
}
pub(crate) fn read_json(path: &Path) -> Result<Value, String> {
    if !path.exists() {
        return Ok(json!({}));
    }
    let mut bytes = vec![];
    std::fs::File::open(path)
        .map_err(|_| "cannot read settings")?
        .take(16 * 1024 * 1024 + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| "cannot read settings")?;
    if bytes.len() > 16 * 1024 * 1024 {
        return Err("settings too large".into());
    }
    let text = std::str::from_utf8(&bytes).map_err(|_| "invalid settings encoding")?;
    let text = text.trim_start_matches('\u{feff}');
    if crate::strip_comments(text).trim().is_empty() {
        return Ok(if path.ends_with("keybindings.json") {
            json!([])
        } else {
            json!({})
        });
    }
    crate::parse_jsonc(text).map_err(|_| "invalid settings JSON".into())
}
struct RestorePending {
    id: String,
    archive: PathBuf,
    account: String,
    full: Option<full::Preview>,
}
impl Drop for RestorePending {
    fn drop(&mut self) {
        if !self.archive.as_os_str().is_empty() {
            let _ = std::fs::remove_dir_all(&self.archive);
        }
    }
}
enum AuthAttempt {
    Browser(loopback::Attempt),
    Device(device::Attempt),
}

impl AuthAttempt {
    fn id(&self) -> &str {
        match self {
            Self::Browser(a) => &a.id,
            Self::Device(a) => &a.id,
        }
    }
}

pub(super) enum UploadTarget<'a> {
    Baidu {
        client: BaiduClient<'a, ReqwestTransport>,
        app: String,
    },
    Dav(WebDav),
}

impl UploadTarget<'_> {
    pub(super) fn inventory(
        &mut self,
        folder: &str,
    ) -> Result<std::collections::BTreeMap<String, (u64, u64)>, String> {
        match self {
            Self::Baidu { client, app } => client.backup_inventory(app, folder),
            Self::Dav(dav) => dav.inventory(folder),
        }
    }
    pub(super) fn delete(&mut self, folder: &str, name: &str) -> Result<(), String> {
        match self {
            Self::Baidu { client, app } => client.delete_backup_file(app, folder, name),
            Self::Dav(dav) => dav.delete(folder, name),
        }
    }
    pub(super) fn put(&mut self, folder: &str, name: &str, bytes: &[u8]) -> Result<u64, String> {
        match self {
            Self::Baidu { client, app } => {
                let plan = plan_upload(app, folder, name, bytes)?;
                Ok(client.upload(&plan, bytes)?.fs_id)
            }
            Self::Dav(dav) => dav.upload(folder, name, bytes),
        }
    }
}

pub struct BackupRuntime {
    provider: Provider,
    root: PathBuf,
    vault: Box<dyn Vault>,
    background: bool,
    options: Option<Options>,
    cleanup_pending: bool,
    sources: Sources,
    persisted: Value,
    scheduler: BackupScheduler,
    account: Option<String>,
    attempt: Option<AuthAttempt>,
    error: Option<String>,
    restore: Option<RestorePending>,
}
impl BackupRuntime {
    pub fn new(root: PathBuf, vault: Box<dyn Vault>) -> Self {
        let state = read_json(&root.join("backup/state.json")).unwrap_or(json!({}));
        let sources = Sources::new(root.clone(), root.join("extensions"), vec![]);
        let mut runtime = Self {
            provider: Provider::default(),
            root,
            vault,
            background: false,
            sources,
            options: None,
            cleanup_pending: false,
            persisted: Value::Null,
            scheduler: BackupScheduler::new(),
            account: None,
            attempt: None,
            error: None,
            restore: None,
        };
        runtime.apply_state(state);
        runtime
    }
    fn apply_state(&mut self, state: Value) {
        let account = state["account"].as_str().map(str::to_owned);
        let scheduler = if state["schemaVersion"] == 2 {
            BackupScheduler::from_state(state["scheduler"].clone()).unwrap_or_default()
        } else {
            BackupScheduler::new()
        };
        // A pre-existing account must opt in before its first file backup.
        let options = if state.get("fileOptions").is_some() {
            serde_json::from_value::<Options>(state["fileOptions"].clone())
                .ok()
                .filter(|o| o.validate().is_ok())
        } else if state.get("schemaVersion").is_some() || state.get("account").is_some() {
            None
        } else {
            Some(Options::default())
        };
        self.sources.excluded =
            serde_json::from_value(state["excludedLogins"].clone()).unwrap_or_default();
        self.sources.folders = options
            .as_ref()
            .map(|o| o.folders.clone())
            .unwrap_or_default();
        self.options = options;
        self.cleanup_pending = state["cleanupPending"] == true;
        self.provider = serde_json::from_value(state["provider"].clone()).unwrap_or_default();
        self.scheduler = scheduler;
        self.account = account;
        self.persisted = state;
        self.attempt = None;
        self.restore = None;
        self.error = None;
    }
    /// Desktop windows can run in separate processes. Hold the same OS lock from
    /// reading the current scope and schedule until the last metadata write.
    pub fn exclusive<T>(
        &mut self,
        operation: impl FnOnce(&mut Self) -> Result<T, String>,
    ) -> Result<T, String> {
        let path = super::v2::checked(&self.root, "backup/runtime.lock")?;
        std::fs::create_dir_all(self.root.join("backup")).map_err(|_| "无法创建备份目录")?;
        let lock = std::fs::OpenOptions::new()
            .create(true)
            .truncate(false)
            .read(true)
            .write(true)
            .open(path)
            .map_err(|_| "无法打开备份锁")?;
        lock.try_lock()
            .map_err(|_| "另一个窗口正在处理备份，请稍后重试")?;
        let state = read_json(&super::v2::checked(&self.root, "backup/state.json")?)?;
        if state != self.persisted {
            self.apply_state(state);
        }
        operation(self)
    }
    pub fn set_extension_sources(
        &mut self,
        installed: PathBuf,
        legacy: Option<PathBuf>,
        bundled: Vec<PathBuf>,
    ) {
        self.sources.extensions = installed;
        self.sources.bundled = bundled;
        self.sources.legacy = legacy;
    }
    pub fn options(&self) -> Value {
        let mut opts = json!(self.options.clone().unwrap_or_default());
        opts["legacy"] = json!(self.options.is_none());
        opts
    }
    fn update_options(&mut self, opts: Options) -> Result<(), String> {
        opts.validate()?;
        let previous_pending = self.cleanup_pending;
        if self
            .options
            .as_ref()
            .is_some_and(|o| o.retention_count != opts.retention_count)
        {
            self.cleanup_pending = true;
        }
        let old = self.options.replace(opts);
        self.scheduler.reset_scan();
        if let Err(e) = self.save() {
            self.options = old;
            self.cleanup_pending = previous_pending;
            return Err(e);
        }
        self.sources
            .folders
            .clone_from(&self.options.as_ref().unwrap().folders);
        self.restore = None;
        Ok(())
    }
    pub fn set_options(
        &mut self,
        settings: bool,
        extensions: bool,
        interval_minutes: u32,
    ) -> Result<(), String> {
        let count = self
            .options
            .as_ref()
            .map_or_else(|| Options::default().retention_count, |o| o.retention_count);
        self.set_options_with_retention(settings, extensions, interval_minutes, count)
    }

    pub fn set_options_with_retention(
        &mut self,
        settings: bool,
        extensions: bool,
        interval_minutes: u32,
        retention_count: u32,
    ) -> Result<(), String> {
        self.update_options(Options {
            retention_count,
            settings,
            extensions,
            interval_minutes,
            folders: self.sources.folders.clone(),
        })
    }
    pub fn add_folder(&mut self, path: &Path) -> Result<(), String> {
        let dir = path.canonicalize().map_err(|_| "无法访问所选文件夹")?;
        self.sources.check_folder(&dir)?;
        let mut opts = self.options.clone().unwrap_or_default();
        if opts
            .folders
            .iter()
            .any(|p| dir.starts_with(p) || p.starts_with(&dir))
        {
            return Err("文件夹与现有备份范围重叠".into());
        }
        opts.folders.push(dir);
        self.update_options(opts)
    }
    pub fn remove_folder(&mut self, index: usize) -> Result<(), String> {
        let mut opts = self.options.clone().unwrap_or_default();
        if index >= opts.folders.len() {
            return Err("未找到该文件夹".into());
        }
        opts.folders.remove(index);
        self.update_options(opts)
    }
    fn settings_path(&self) -> PathBuf {
        self.root.join("UserData/User/settings.json")
    }
    fn capture_state(&self) -> Result<Value, String> {
        let old = read_json(&self.root.join("backup/state.json"))?;
        let mut state =
            json!({"schemaVersion":2,"categories":["settings","keybindings","snippets"]});
        if old["schemaVersion"] == 2 {
            for key in ["categories", "extensionStorageAllowlist"] {
                if let Some(value) = old.get(key) {
                    state[key] = value.clone();
                }
            }
        }
        Ok(state)
    }
    fn save(&mut self) -> Result<(), String> {
        let mut state = self.capture_state()?;
        if let Some(opts) = &self.options {
            state["fileOptions"] = json!(opts);
        }
        state["cleanupPending"] = json!(self.cleanup_pending);
        state["excludedLogins"] = json!(self.sources.excluded);
        state["provider"] = json!(self.provider);
        // Preserve the Baidu account and its original vault keys across switches.
        state["account"] = json!(self.account);
        state["enabled"] = json!(self.scheduler.enabled());
        state["scheduler"] = self.scheduler.snapshot_state()?;
        atomic_json(&self.root.join("backup/state.json"), &state)?;
        self.persisted = state;
        Ok(())
    }
    pub fn select_provider(&mut self, name: &str) -> Result<(), String> {
        let provider = Provider::parse(name)?;
        if self.provider == provider {
            return Ok(());
        }
        self.provider = provider;
        self.reset_destination()
    }

    fn reset_destination(&mut self) -> Result<(), String> {
        self.scheduler.disconnect();
        self.restore = None;
        self.attempt = None;
        self.error = None;
        if let Err(error) = self.save() {
            self.apply_state(self.persisted.clone());
            return Err(error);
        }
        Ok(())
    }

    pub fn connect_webdav(
        &mut self,
        provider: &str,
        endpoint: &str,
        username: &str,
        password: &str,
    ) -> Result<(), String> {
        self.check_provider(provider)?;
        let profile = Profile::new(self.provider, endpoint, username, password)?;
        let raw = serde_json::to_string(&profile).map_err(|_| "无法保存 WebDAV 凭据")?;
        WebDav::new(profile)?.prepare()?;
        // Stop the old automatic job before switching its credentials.
        self.reset_destination()?;
        self.vault.set(self.provider.slot(), &raw)
    }

    pub fn check_provider(&self, name: &str) -> Result<(), String> {
        if self.provider != Provider::parse(name)? {
            return Err("备份服务已切换，请刷新状态".into());
        }
        Ok(())
    }

    fn profile(&self) -> Result<Profile, String> {
        let raw = self
            .read_credential(self.provider.slot())?
            .ok_or("请先连接 WebDAV 服务")?;
        serde_json::from_str(&raw).map_err(|_| "请重新连接 WebDAV 服务".into())
    }

    fn webdav(&self) -> Result<WebDav, String> {
        WebDav::new(self.profile()?)
    }

    fn active_account(&self) -> Result<String, String> {
        if self.provider != Provider::Baidu {
            return Ok(self.profile()?.identity(self.provider));
        }
        self.grant()?;
        self.app_name()?;
        self.account.clone().ok_or("请先登录百度网盘".into())
    }

    fn key_slot(&self) -> Result<String, String> {
        if self.provider == Provider::Baidu {
            return Ok("key".into());
        }
        Ok(format!("key-{}", self.profile()?.identity(self.provider)))
    }

    fn upload_target(&self, volumes: bool) -> Result<UploadTarget<'_>, String> {
        if self.provider != Provider::Baidu {
            let dav = self.webdav()?;
            dav.prepare()?;
            return Ok(UploadTarget::Dav(dav));
        }
        let app = self.app_name()?;
        let mut client = self.client()?;
        self.ensure_cloud_dir(&mut client)?;
        if volumes {
            client.ensure_directory(&format!("/apps/{app}/SideX-backups/v2/objects"))?;
        }
        Ok(UploadTarget::Baidu { client, app })
    }
    fn app_name(&self) -> Result<String, String> {
        Self::application_directory(self.credentials()?)
    }
    fn application_directory(credentials: AppCredentials) -> Result<String, String> {
        if let Some(name) = credentials.app_name {
            return Self::registered_app_name(Some(name));
        }
        Self::default_name()
    }
    fn default_name() -> Result<String, String> {
        Self::registered_app_name(
            std::env::var("SIDEX_BAIDU_APP_NAME")
                .ok()
                .or_else(|| option_env!("SIDEX_BAIDU_APP_NAME").map(str::to_owned)),
        )
    }
    fn registered_app_name(configured: Option<String>) -> Result<String, String> {
        let name = configured.unwrap_or_else(|| "sidex".to_owned());
        plan_upload(&name, "default", "check", b"x")?;
        Ok(name)
    }
    fn credentials(&self) -> Result<AppCredentials, String> {
        self.check_provider("baidu")?;
        let raw = self
            .read_credential("oauth-app")?
            .ok_or("请先保存百度应用凭据")?;
        serde_json::from_str(&raw).map_err(|_| "请重新保存百度应用凭据".into())
    }

    pub fn configure_app(&mut self, app_key: &str, secret_key: &str) -> Result<(), String> {
        self.configure_named_app(app_key, secret_key, None)
    }
    pub fn configure_named_app(
        &mut self,
        app_key: &str,
        secret_key: &str,
        app_name: Option<&str>,
    ) -> Result<(), String> {
        let app_name = app_name
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_owned);
        let mut creds = if app_key.is_empty() && secret_key.is_empty() && app_name.is_some() {
            if self.grant().is_ok() {
                return Err("更改应用目录前请先退出百度网盘登录".into());
            }
            self.credentials()?
        } else {
            AppCredentials {
                app_key: app_key.into(),
                secret_key: secret_key.into(),
                app_name: None,
            }
        };
        creds.app_name = app_name;
        self.store_app(&creds.validate()?)
    }
    fn store_app(&mut self, creds: &AppCredentials) -> Result<(), String> {
        self.check_provider("baidu")?;
        let raw = serde_json::to_string(creds).map_err(|_| "无法保存百度应用凭据")?;
        if self.vault.get("oauth-app")?.as_deref() == Some(&raw) {
            return Ok(());
        }
        self.disconnect()?;
        self.vault.set("oauth-app", &raw)
    }

    pub fn import_login(&mut self, path: &Path, password: &str) -> Result<Value, String> {
        self.import_login_with(path, password, Self::verify_account)
    }
    fn import_login_with(
        &mut self,
        path: &Path,
        password: &str,
        verify: impl FnOnce(&str, &str) -> Result<String, String>,
    ) -> Result<Value, String> {
        self.check_provider("baidu")?;
        let path = path.canonicalize().map_err(|_| "无法读取所选文件")?;
        let profile = login::read(&path, password)?;
        let name = match &profile.app.app_name {
            Some(name) => name.clone(),
            None => Self::default_name()?,
        };
        let mut verified = None;
        if let Some(tokens) = profile.tokens {
            let mut access = tokens.access_token;
            let mut refresh = tokens.refresh_token.filter(|s| !s.is_empty());
            let mut expiry = profile.expires_at_ms.unwrap_or_else(|| now() + 3_600_000);
            if expiry <= now().saturating_add(300_000) {
                if let Some(token) = &refresh {
                    let response = Self::renew(&profile.app, token)?;
                    let grant = Self::local_token(&response)?;
                    access = grant.access_token;
                    expiry = grant.expires_at_ms;
                    if let Some(new) = response["refresh_token"].as_str() {
                        refresh = Some(new.into());
                    }
                }
            }
            if expiry > now() {
                let account = verify(&access, &name)?;
                verified = Some((account, access, refresh, expiry));
            }
        }
        let hash = full::path_id(&path);
        if !self.sources.excluded.contains(&hash) {
            self.sources.excluded.push(hash);
        }
        self.store_app(&profile.app)?;
        self.attempt = None;
        if let Some((account, access, refresh, expiry)) = verified {
            return self.store_grant(account, &access, refresh.as_deref(), expiry);
        }
        self.save()?;
        Ok(json!({"linked":self.grant().is_ok()}))
    }

    pub fn forget_app(&mut self) -> Result<(), String> {
        self.check_provider("baidu")?;
        self.disconnect()?;
        self.vault.delete("oauth-app")
    }
    fn grant(&self) -> Result<Value, String> {
        self.check_provider("baidu")?;
        let account = self.account.as_deref().ok_or("请先登录百度网盘")?;
        let raw = self.read_credential("grant")?.ok_or("请先登录百度网盘")?;
        Self::validate_grant_record(&raw, account)
    }
    fn validate_grant_record(raw: &str, account: &str) -> Result<Value, String> {
        let grant: Value = serde_json::from_str(raw).map_err(|_| "请重新登录百度网盘")?;
        if grant["account"].as_str() != Some(account)
            || grant["accessToken"].as_str().is_none_or(str::is_empty)
            || grant["mode"] != "loopback"
            || grant["expiresAtMs"].as_u64().is_none()
        {
            return Err("请重新登录百度网盘".into());
        }
        if grant["expiresAtMs"].as_u64().unwrap_or(0) <= now()
            && grant["refreshToken"].as_str().is_none_or(str::is_empty)
        {
            return Err("授权已过期，请重新登录百度网盘".into());
        }
        Ok(grant)
    }
    fn key(&self) -> Result<String, String> {
        self.read_credential(&self.key_slot()?)?
            .filter(|s| (8..=1024).contains(&s.len()))
            .ok_or("请先设置备份密码".into())
    }
    fn renew(creds: &AppCredentials, refresh: &str) -> Result<Value, String> {
        ReqwestTransport::new()?
            .0
            .post("https://openapi.baidu.com/oauth/2.0/token")
            .form(&[
                ("grant_type", "refresh_token"),
                ("refresh_token", refresh),
                ("client_id", &creds.app_key),
                ("client_secret", &creds.secret_key),
            ])
            .send()
            .map_err(|_| "百度令牌刷新网络错误")?
            .error_for_status()
            .map_err(|_| "无法续期，请重新登录百度网盘")?
            .json::<Value>()
            .map_err(|_| "百度响应无效".to_owned())
    }
    fn refresh_access_token(&self, grant: &Value) -> Result<String, String> {
        let creds = self.credentials()?;
        let refresh = grant["refreshToken"]
            .as_str()
            .filter(|s| !s.is_empty())
            .ok_or("授权已过期，请重新登录百度网盘")?;
        let response = Self::renew(&creds, refresh)?;
        let auth = Self::local_token(&response)?;
        let account = Self::verify_identity(&auth.access_token)?;
        if Some(account.as_str()) != grant["account"].as_str() {
            return Err("百度账号不匹配，请重新登录".into());
        }
        self.vault.set("grant", &json!({"account":account, "accessToken":auth.access_token,
            "mode":"loopback","expiresAtMs":auth.expires_at_ms,"refreshToken":response["refresh_token"].as_str().unwrap_or(refresh)}).to_string())?;
        Ok(auth.access_token)
    }

    fn client(&self) -> Result<BaiduClient<'_, ReqwestTransport>, String> {
        let grant = self.grant()?;
        let token = if grant["refreshToken"]
            .as_str()
            .is_some_and(|s| !s.is_empty())
            && grant["expiresAtMs"].as_u64().unwrap_or(0) <= now().saturating_add(300_000)
        {
            self.refresh_access_token(&grant)?
        } else {
            grant["accessToken"]
                .as_str()
                .ok_or("missing access token")?
                .to_owned()
        };
        Ok(BaiduClient::new(ReqwestTransport::new()?, token)
            .with_refresh(|| self.refresh_access_token(&self.grant()?)))
    }

    fn cloud_dir(&self) -> Result<String, String> {
        Ok(format!(
            "/apps/{}/SideX-backups/v2/config",
            self.app_name()?
        ))
    }
    fn ensure_cloud_dir(
        &self,
        client: &mut BaiduClient<impl HttpTransport>,
    ) -> Result<String, String> {
        let app = self.app_name()?;
        let dir = self.cloud_dir()?;
        for p in [
            format!("/apps/{app}"),
            format!("/apps/{app}/SideX-backups"),
            format!("/apps/{app}/SideX-backups/v2"),
            dir.clone(),
        ] {
            client.ensure_directory(&p)?;
        }
        Ok(dir)
    }
    /// Only an enabled job needs credentials before the user opens Settings.
    /// Reuse the account validation and slot selection of the status request.
    pub fn preload_credentials(&self) {
        if self.scheduler.enabled() {
            let _ = self.status();
        }
    }

    fn read_credential(&self, key: &str) -> Result<Option<String>, String> {
        if self.background {
            self.vault.get_silent(key).map_err(|err| match err {
                StatusError::Locked => "请在备份设置中解锁系统凭据".into(),
                StatusError::Unavailable => "系统安全凭据库不可用".into(),
            })
        } else {
            self.vault.get(key)
        }
    }

    pub fn status(&self) -> Value {
        self.status_with_unlock(false)
    }

    pub fn status_with_unlock(&self, unlock: bool) -> Value {
        let read = |slot: &str| {
            if unlock {
                self.vault.get(slot).map_err(|_| StatusError::Locked)
            } else {
                self.vault.get_silent(slot)
            }
        };
        match self.read_status(read) {
            Ok(status) => status,
            Err(StatusError::Locked) => json!({"provider": self.provider, "state": "locked"}),
            Err(StatusError::Unavailable) => json!({
                "provider": self.provider, "state": "unavailable", "enabled": false, "cloudAvailable": false
            }),
        }
    }

    fn read_status(
        &self,
        read: impl Fn(&str) -> Result<Option<String>, StatusError>,
    ) -> Result<Value, StatusError> {
        // Read each required vault entry at most once. In particular, don't
        // request the backup password until a matching account is present.
        let baidu = self.provider == Provider::Baidu;
        let mut app_name = None;
        let (label, key_slot) = if baidu {
            app_name = read("oauth-app")?
                .and_then(|raw| serde_json::from_str(&raw).ok())
                .and_then(|app| Self::application_directory(app).ok());
            let label = if let Some(account) = &self.account {
                read("grant")?
                    .and_then(|raw| Self::validate_grant_record(&raw, account).ok())
                    .map(|_| {
                        let end: String = account
                            .chars()
                            .rev()
                            .take(4)
                            .collect::<Vec<_>>()
                            .into_iter()
                            .rev()
                            .collect();
                        format!("百度网盘 · {end}")
                    })
            } else {
                None
            };
            (label, "key".to_owned())
        } else {
            let profile = read(self.provider.slot())?
                .and_then(|raw| serde_json::from_str::<Profile>(&raw).ok());
            match profile {
                Some(p) => (
                    Some(p.label().to_owned()),
                    format!("key-{}", p.identity(self.provider)),
                ),
                None => (None, String::new()),
            }
        };
        let configured = !baidu || app_name.is_some();
        let linked = label.is_some();
        let key_configured =
            linked && read(&key_slot)?.is_some_and(|s| (8..=1024).contains(&s.len()));
        Ok(json!({
            "provider":self.provider, "linked":linked, "appName":app_name, "accountLabel":label,
            "enabled":linked && self.scheduler.enabled(), "state":if linked {"idle"}else{"login_required"},
            "cloudAvailable":configured, "authConfigured":configured, "keyConfigured":key_configured,
            "schemaVersion":2, "lastSuccessMs":if linked {self.scheduler.last_success_ms()}else{None},
            "errorCode":self.error
        }))
    }
    pub fn begin_auth(&mut self) -> Result<Value, String> {
        self.begin_auth_with_mode(false)
    }

    pub fn begin_auth_with_mode(&mut self, standard: bool) -> Result<Value, String> {
        self.app_name()?;
        let creds = self.credentials()?;
        self.attempt = None;
        let attempt = loopback::Attempt::start(&creds.app_key, standard)?;
        let id = attempt.id.clone();
        self.attempt = Some(AuthAttempt::Browser(attempt));
        Ok(json!({"attemptId":id}))
    }
    pub fn begin_device_auth(&mut self) -> Result<Value, String> {
        self.begin_device_with(device::send)
    }

    fn begin_device_with(
        &mut self,
        send: impl FnOnce(reqwest::blocking::RequestBuilder) -> device::Reply,
    ) -> Result<Value, String> {
        self.app_name()?;
        let creds = self.credentials()?;
        self.attempt = None;
        let (attempt, display) = device::Attempt::start(&creds.app_key, send)?;
        self.attempt = Some(AuthAttempt::Device(attempt));
        Ok(display)
    }

    pub fn auth_url(&self, id: &str) -> Result<String, String> {
        let now = Instant::now();
        match self.attempt.as_ref().filter(|a| a.id() == id) {
            Some(AuthAttempt::Browser(a)) if now < a.deadline => Ok(a.url.to_string()),
            Some(AuthAttempt::Device(a)) if now < a.deadline => Ok(device::PAGE.into()),
            _ => Err("授权会话已过期".into()),
        }
    }
    pub fn cancel_auth(&mut self, id: &str) {
        if self.attempt.as_ref().is_some_and(|a| a.id() == id) {
            self.attempt = None;
        }
    }

    fn poll_device_with(
        &mut self,
        id: &str,
        now: Instant,
        send: impl FnOnce(reqwest::blocking::RequestBuilder) -> device::Reply,
        verify: impl FnOnce(&str) -> Result<String, String>,
    ) -> Result<Value, String> {
        let Some(AuthAttempt::Device(mut attempt)) = self
            .attempt
            .take_if(|a| matches!(a, AuthAttempt::Device(d) if d.id == id))
        else {
            return Err("无效的授权会话".into());
        };
        match attempt.poll(now, &self.credentials()?, send, verify)? {
            device::Poll::Pending(status) => {
                self.attempt = Some(AuthAttempt::Device(attempt));
                Ok(status)
            }
            device::Poll::Verified {
                account,
                auth,
                refresh,
            } => self.store_grant(
                account,
                &auth.access_token,
                refresh.as_deref(),
                auth.expires_at_ms,
            ),
        }
    }

    // A scoped device grant is bound to the account, even on the first sign-in
    // before the app directory exists. Only an upload may create that directory.
    fn verify_identity(token: &str) -> Result<String, String> {
        BaiduClient::new(ReqwestTransport::new()?, token.to_owned()).account_id()
    }

    fn verify_account(token: &str, app: &str) -> Result<String, String> {
        let mut c = BaiduClient::new(ReqwestTransport::new()?, token.to_owned());
        let account = c.account_id()?;
        c.verify_directory(&format!("/apps/{app}"))?;
        Ok(account)
    }

    fn exchange_data<'a>(reply: &'a Value, state: &str) -> Result<&'a Value, String> {
        if reply.get("error").is_some() || reply.get("errno").is_some_and(|v| v.as_i64() != Some(0))
        {
            return Err("百度授权失败，请核对应用凭据和回调地址".into());
        }
        let data = reply.get("data").unwrap_or(reply);
        if let Some(raw) = data["redirect_uri"].as_str().filter(|s| !s.is_empty()) {
            let mut url = url::Url::parse(raw).map_err(|_| "百度返回的回调地址无效")?;
            let matches = url
                .query_pairs()
                .filter(|(k, _)| k == "state")
                .map(|(_, v)| v)
                .eq(std::iter::once(std::borrow::Cow::Borrowed(state)));
            url.set_query(None);
            if url.as_str() != REDIRECT || !matches {
                return Err("百度授权会话不匹配".into());
            }
        }
        Ok(data)
    }

    pub(super) fn local_token(response: &Value) -> Result<super::baidu::AuthState, String> {
        let mut token = response.clone();
        let scope = response["scope"].as_str().unwrap_or_default();
        let scopes: Vec<_> = scope
            .split(|c: char| c == ',' || c.is_whitespace())
            .collect();
        if scopes.contains(&"nd_open_read") && scopes.contains(&"nd_open_write") {
            token["scope"] = json!("basic,netdisk");
        }
        validate_grant(&token, now())
    }

    pub fn poll_auth(&mut self, id: &str) -> Result<Value, String> {
        let attempt = match self.attempt.as_ref().filter(|a| a.id() == id) {
            Some(AuthAttempt::Browser(a)) => a,
            Some(AuthAttempt::Device(_)) => {
                return self.poll_device_with(
                    id,
                    Instant::now(),
                    device::send,
                    Self::verify_identity,
                );
            }
            None => return Err("无效的授权会话".into()),
        };
        let code = match attempt.poll() {
            Ok(None) => return Ok(json!({"linked":false,"state":"pending"})),
            Ok(Some(code)) => code,
            Err(e) => {
                self.attempt = None;
                return Err(e);
            }
        };
        let standard = attempt.standard;
        let state = attempt.state.clone();
        self.attempt = None;
        let creds = self.credentials()?;
        let client = ReqwestTransport::new()?.0;
        let mut params = vec![
            ("client_id", creds.app_key.as_str()),
            ("client_secret", creds.secret_key.as_str()),
            ("redirect_uri", REDIRECT),
            ("code", code.as_str()),
        ];
        let request = if standard {
            params.push(("grant_type", "authorization_code"));
            client
                .post("https://openapi.baidu.com/oauth/2.0/token")
                .form(&params)
        } else {
            client
                .get("https://pan.baidu.com/xpan/oauth/get")
                .query(&params)
                .query(&[("method", "token"), ("state", state.as_str())])
        };
        let reply = request
            .send()
            .map_err(|_| "连接百度失败")?
            .error_for_status()
            .map_err(|_| "百度拒绝授权请求，请检查应用凭据及回调地址")?
            .json::<Value>()
            .map_err(|_| "百度响应无效")?;
        let data = Self::exchange_data(&reply, &state)?;
        let auth = Self::local_token(data)?;
        let account = Self::verify_account(&auth.access_token, &self.app_name()?)?;
        let refresh = if standard {
            data["refresh_token"].as_str()
        } else {
            None
        };
        self.store_grant(account, &auth.access_token, refresh, auth.expires_at_ms)
    }

    fn store_grant(
        &mut self,
        account: String,
        access: &str,
        refresh: Option<&str>,
        expiry: u64,
    ) -> Result<Value, String> {
        self.vault.set(
            "grant",
            &json!({"mode":"loopback","account":account,"accessToken":access,
            "expiresAtMs":expiry,"refreshToken":refresh})
            .to_string(),
        )?;
        self.scheduler.link(account.clone());
        self.scheduler.enable(false, now())?;
        self.account = Some(account);
        self.restore = None;
        self.error = None;
        self.save()?;
        Ok(json!({"linked":true,"state":"idle","accountLabel":"百度网盘"}))
    }
    pub fn configure_key(&mut self, pass: &str) -> Result<(), String> {
        if pass.len() < 8 || pass.len() > 1024 {
            return Err("备份密码长度须为 8 至 1024 字节".into());
        }
        self.vault.set(&self.key_slot()?, pass)?;
        self.restore = None;
        self.scheduler.invalidate_upload();
        self.save()
    }
    pub fn enable(&mut self, enabled: bool) -> Result<(), String> {
        if enabled {
            let account = self.active_account()?;
            self.key()?;
            self.scheduler.link(account);
        }
        self.scheduler.enable(enabled, now())?;
        self.scheduler.reset_scan();
        self.error = None;
        self.save()
    }
    pub fn portable_snapshot(&self) -> Result<Value, String> {
        super::v2::capture(&self.root, &self.capture_state()?)
    }
    pub fn coverage(&self) -> Result<Value, String> {
        if let Some(opts) = &self.options {
            return Ok(
                Snapshot::collect(&self.sources, opts.settings, opts.extensions)?.coverage(),
            );
        }
        let snapshot = self.portable_snapshot()?;
        let categories: Vec<_> = snapshot.as_object().into_iter().flatten()
            .filter(|(key, _)| key.as_str() != "schema_version")
            .map(|(key, value)| json!({"id":key,"count":value.as_array().map(Vec::len).or_else(||value.as_object().map(serde_json::Map::len)).unwrap_or(0),"bytes":serde_json::to_vec(value).map_or(0,|v|v.len())}))
            .collect();
        Ok(json!({"schemaVersion":snapshot["schema_version"],"categories":categories}))
    }
    pub fn set_profile_name(&mut self, name: &str) -> Result<(), String> {
        let name = name.trim();
        if name.is_empty() || name.len() > 256 || name.chars().any(char::is_control) {
            return Err("显示名称无效".into());
        }
        let mut settings = read_json(&self.settings_path())?;
        if !settings.is_object() {
            return Err("invalid user settings".into());
        }
        settings["sidex.backup.profileName"] = json!(name);
        atomic_json(&self.settings_path(), &settings)
    }
    pub fn tick(&mut self, manual: bool) -> Result<Value, String> {
        self.background = !manual;
        let result = self.run_backup(manual);
        self.background = false;
        result
    }

    fn run_backup(&mut self, manual: bool) -> Result<Value, String> {
        if !manual && !self.scheduler.enabled() {
            return Ok(json!({"state":"disabled"}));
        }
        let current = now();
        if !manual
            && self
                .options
                .as_ref()
                .is_some_and(|opts| !self.scheduler.scan_due(current, opts.interval_minutes))
        {
            return Ok(json!({"state":"waiting"}));
        }
        let account = self.active_account()?;
        let pass = self.key()?;
        self.scheduler.link(account.clone());
        let mut config = None;
        let mut files = None;
        let mut excluded = 0;
        let digest = if let Some(opts) = &self.options {
            self.scheduler.scanned(current);
            let snapshot = Snapshot::collect(&self.sources, opts.settings, opts.extensions)
                .inspect_err(|e| self.error = Some(e.clone()))?;
            excluded = snapshot.skipped;
            let digest = snapshot.digest()?;
            files = Some(snapshot);
            digest
        } else {
            let snapshot = self.portable_snapshot()?;
            let digest = snapshot_digest(&snapshot)?;
            config = Some(snapshot);
            digest
        };
        self.scheduler.changed(digest, current);
        let trigger = if manual {
            Trigger::Manual
        } else if files.is_some() {
            Trigger::Scheduled
        } else {
            Trigger::Auto
        };
        let job_id = match self.scheduler.decide(now(), true, trigger) {
            Decision::Start { job_id, .. } => job_id,
            Decision::Unchanged => {
                let mut response = json!({"state":"unchanged","excluded":excluded});
                if files.is_some() && self.cleanup_pending {
                    let stats = self
                        .backup_files(&account, &pass, None)
                        .unwrap_or_else(|_| incremental::Stats::pending());
                    self.cleanup_pending = stats.cleanup_pending;
                    stats.append_to(&mut response);
                }
                self.error = self.cleanup_warning();
                if files.is_some() {
                    self.save()?;
                }
                return Ok(response);
            }
            Decision::RetryAt(at) | Decision::WaitUntil(at) => {
                return Ok(json!({"state":"waiting","retryAtMs":at}))
            }
            _ => return Ok(json!({"state":"idle"})),
        };
        log::info!("[Backup] phase=upload state=starting");
        let mut response = json!({"jobId":job_id,"state":"success","excluded":excluded});
        let result = if let Some(snapshot) = files {
            self.backup_files(&account, &pass, Some(snapshot))
                .map(|stats| {
                    self.cleanup_pending = stats.cleanup_pending;
                    stats.append_to(&mut response);
                })
        } else {
            (|| {
                let mut target = self.upload_target(false)?;
                let blob = pack_config_backup(&config.ok_or("缺少配置快照")?, &pass)?;
                let id = format!("cfg-{}-{}", now(), random_id());
                target.put("config", &id, &blob).map(|_| ())
            })()
        };
        self.scheduler.complete(&job_id, result.is_ok(), now())?;
        self.error = if result.is_err() {
            Some("备份失败，请检查网络、授权和网盘容量".into())
        } else {
            self.cleanup_warning()
        };
        self.save()?;
        log::info!(
            "[Backup] phase=upload state={}",
            if result.is_ok() { "ready" } else { "failed" }
        );
        result?;
        Ok(response)
    }

    fn backup_files(
        &self,
        account: &str,
        pass: &str,
        snapshot: Option<Snapshot>,
    ) -> Result<incremental::Stats, String> {
        let mut target = self.upload_target(true)?;
        let destination = match &target {
            UploadTarget::Baidu { app, .. } => format!("baidu/{account}/{app}"),
            UploadTarget::Dav(_) => account.to_owned(),
        };
        let keep = self
            .options
            .as_ref()
            .ok_or("缺少文件备份范围")?
            .retention_count;
        incremental::run(&self.root, &destination, pass, &mut target, snapshot, keep)
    }

    fn cleanup_warning(&self) -> Option<String> {
        self.cleanup_pending
            .then(|| "历史备份清理未完成，下次备份时重试".into())
    }
    pub fn list(&mut self, cursor: Option<String>) -> Result<Value, String> {
        if self.provider != Provider::Baidu {
            return self.webdav()?.list(cursor);
        }
        let mut client = self.client()?;
        let dir = self.cloud_dir()?;
        client.list_config_backups(&dir, cursor)
    }
    pub fn preview_restore(&mut self, id: &str) -> Result<Value, String> {
        self.preview_restore_categories(id, None)
    }
    pub fn preview_restore_categories(
        &mut self,
        id: &str,
        categories: Option<Vec<String>>,
    ) -> Result<Value, String> {
        let pass = self.key()?;
        let account = self.active_account()?;
        let explicit = categories.is_some();
        let selected = categories
            .unwrap_or_else(|| CONFIG_CATEGORIES.iter().map(ToString::to_string).collect());
        if selected.is_empty()
            || selected
                .iter()
                .any(|s| !CONFIG_CATEGORIES.contains(&s.as_str()))
        {
            return Err("invalid restore categories".into());
        }
        self.restore = None;
        let blob = if self.provider == Provider::Baidu {
            let id = id
                .parse::<u64>()
                .ok()
                .filter(|n| *n > 0)
                .ok_or("invalid backup ID")?;
            self.client()?.download_config(&self.cloud_dir()?, id)?
        } else {
            self.webdav()?.config(id)?
        };
        if blob.starts_with(full::MAGIC) {
            if explicit {
                return Err("请按完整快照恢复文件备份".into());
            }
            let restore_id = random_id();
            let mut targets = self.sources.clone();
            targets.folders = vec![super::v2::checked(
                &self.root,
                &format!("backup/recovered/{restore_id}"),
            )?];
            let full = full::Preview::open(&blob, &pass, &targets)?;
            let summary = full.summary();
            self.restore = Some(RestorePending {
                id: restore_id.clone(),
                archive: PathBuf::new(),
                account,
                full: Some(full),
            });
            return Ok(json!({"restoreId":restore_id,"summary":summary,"reviewRequired":true}));
        }
        let parent = self.root.join("backup");
        std::fs::create_dir_all(&parent).map_err(|_| "cannot create backup directory")?;
        let archive = parent.join(format!("restore-{}", random_id()));
        let mut pending = RestorePending {
            id: String::new(),
            archive,
            account,
            full: None,
        };
        prepare_config_archive(&pending.archive, &blob, &pass)?;
        let preview = restore_archive(
            &self.root,
            &pending.archive,
            &json!(selected),
            &pass,
            false,
            false,
        )?;
        preview["restoreId"]
            .as_str()
            .ok_or("invalid restore preview")?
            .clone_into(&mut pending.id);
        let result = json!({"restoreId":pending.id,"summary":format!("将合并云端配置（{}）。同名设置或代码片段可能被覆盖，未选择内容保留。建议先备份当前配置，恢复后重启 SideX。",selected.join(", ")),"reviewRequired":true});
        self.restore = Some(pending);
        Ok(result)
    }
    pub fn confirm_restore(&mut self, id: &str) -> Result<(), String> {
        let account = self.active_account()?;
        let pass = self.key()?;
        if !self
            .restore
            .as_ref()
            .is_some_and(|p| p.id == id && p.account == account)
        {
            return Err("恢复预览已失效，请重新预览".into());
        }
        let mut pending = self.restore.take().unwrap();
        if let Some(full) = pending.full.take() {
            if self.provider != Provider::Baidu {
                let dav = self.webdav()?;
                return full.confirm(|name, _| dav.volume(name));
            }
            let dir = format!("/apps/{}/SideX-backups/v2/objects", self.app_name()?);
            let mut client = self.client()?;
            return full.confirm(|name, id| client.download_volume(&dir, name, id));
        }
        let result = confirm_archive(&self.root, &pending.archive, id, &pass)?;
        if result["committed"] != true {
            return Err("恢复未完成，已回滚".into());
        }
        Ok(())
    }
    pub fn disconnect(&mut self) -> Result<(), String> {
        if self.provider == Provider::Baidu {
            self.account = None;
        }
        self.vault.delete(self.provider.slot())?;
        self.reset_destination()
    }
}

#[cfg(test)]
mod baidu_config_tests {
    use super::*;
    use std::collections::BTreeMap;

    #[test]
    fn startup_and_scheduled_reads_stay_silent_after_a_denial() {
        struct Locked;
        impl Vault for Locked {
            fn get(&self, _: &str) -> Result<Option<String>, String> {
                panic!("authorization UI")
            }
            fn get_silent(&self, _: &str) -> Result<Option<String>, StatusError> {
                Err(StatusError::Locked)
            }
            fn set(&self, _: &str, _: &str) -> Result<(), String> {
                unreachable!()
            }
            fn delete(&self, _: &str) -> Result<(), String> {
                unreachable!()
            }
        }
        let root = tempfile::tempdir().unwrap();
        let mut runtime = BackupRuntime::new(root.path().into(), Box::new(Locked));
        runtime.account = Some("test".into());
        runtime.scheduler.link("test".into());
        runtime.scheduler.enable(true, now()).unwrap();
        runtime.preload_credentials();
        assert!(runtime.tick(false).unwrap_err().contains("解锁"));
    }

    #[test]
    fn disabled_backups_do_not_open_the_vault_at_startup() {
        struct NoAccess;
        impl Vault for NoAccess {
            fn get(&self, _: &str) -> Result<Option<String>, String> {
                panic!("interactive")
            }
            fn get_silent(&self, _: &str) -> Result<Option<String>, StatusError> {
                panic!("disabled")
            }
            fn set(&self, _: &str, _: &str) -> Result<(), String> {
                unreachable!()
            }
            fn delete(&self, _: &str) -> Result<(), String> {
                unreachable!()
            }
        }
        let root = tempfile::tempdir().unwrap();
        let runtime = BackupRuntime::new(root.path().into(), Box::new(NoAccess));
        runtime.preload_credentials();
    }

    #[derive(Default)]
    struct Memory(std::cell::RefCell<BTreeMap<String, String>>);
    impl Vault for Memory {
        fn get(&self, key: &str) -> Result<Option<String>, String> {
            Ok(self.0.borrow().get(key).cloned())
        }
        fn set(&self, key: &str, value: &str) -> Result<(), String> {
            self.0.borrow_mut().insert(key.into(), value.into());
            Ok(())
        }
        fn delete(&self, key: &str) -> Result<(), String> {
            self.0.borrow_mut().remove(key);
            Ok(())
        }
    }
    #[cfg(unix)]
    #[test]
    fn linked_legacy_source_does_not_block_scheduled_or_manual_scans() {
        let t = tempfile::tempdir().unwrap();
        let installed = t.path().join("extensions");
        let legacy = t.path().join("legacy");
        std::fs::create_dir(&installed).unwrap();
        std::fs::write(installed.join("file"), b"content").unwrap();
        let mut r = BackupRuntime::new(t.path().join("config"), Box::new(Memory::default()));
        r.set_extension_sources(installed.clone(), Some(legacy.clone()), vec![]);
        r.set_options(false, true, 5).unwrap();
        r.configure_app("demo-app", "demo-secret").unwrap();
        r.store_grant("account".into(), "fixture", None, now() + 60_000)
            .unwrap();
        r.configure_key("test-password").unwrap();
        r.enable(true).unwrap();

        // Seed the last uploaded digest locally so neither tick needs a network request.
        let digest = Snapshot::collect(&r.sources, false, true)
            .unwrap()
            .digest()
            .unwrap();
        r.scheduler.changed(digest, now());
        let Decision::Start { job_id, .. } = r.scheduler.decide(now(), true, Trigger::Manual)
        else {
            panic!("expected a new backup");
        };
        r.scheduler.complete(&job_id, true, now()).unwrap();
        std::os::unix::fs::symlink(installed, legacy).unwrap();
        for manual in [false, true] {
            let result = r.tick(manual).unwrap();
            assert_eq!(result["state"], "unchanged");
            assert_eq!(result["excluded"], 1);
            assert!(r.status()["errorCode"].is_null());
        }
    }

    fn start_device(r: &mut BackupRuntime) -> String {
        r.configure_app("test+app", "secret-123").unwrap();
        let response = r
            .begin_device_with(|request| {
                let request = request.build().unwrap();
                assert_eq!(request.method(), reqwest::Method::GET);
                let url = request.url();
                assert_eq!(url.host_str(), Some("openapi.baidu.com"));
                assert_eq!(url.path(), "/oauth/2.0/device/code");
                assert!(!url.as_str().contains("secret-123"));
                let params: BTreeMap<_, _> = url.query_pairs().collect();
                assert_eq!(params["client_id"], "test+app");
                assert_eq!(params["response_type"], "device_code");
                assert_eq!(params["scope"], "basic,netdisk");
                assert!(!params.contains_key("redirect_uri"));
                Ok((
                    200,
                    json!({"device_code":"private+code", "user_code":"AB12-CD34",
                "expires_in":600, "interval":7, "verification_url":"https://example.invalid"}),
                ))
            })
            .unwrap();
        let id = response["attemptId"].as_str().unwrap();
        assert_eq!(
            response,
            json!({"attemptId":id,"userCode":"AB12-CD34","retryAfterMs":7000})
        );
        assert_eq!(r.auth_url(id).unwrap(), "https://openapi.baidu.com/device");
        id.to_owned()
    }

    #[test]
    fn device_login_uses_no_redirect_and_verifies_account_before_linking() {
        use std::time::{Duration, Instant};
        let dir = tempfile::tempdir().unwrap();
        let mut r = BackupRuntime::new(dir.path().into(), Box::<Memory>::default());
        let id = start_device(&mut r);
        assert!(r.poll_auth("other").is_err());
        let at = Instant::now();
        let early = r
            .poll_device_with(&id, at, |_| panic!("early request"), |_| unreachable!())
            .unwrap();
        assert_eq!(early["state"], "pending");
        let pending = r
            .poll_device_with(
                &id,
                at + Duration::from_secs(8),
                |_| Ok((400, json!({"error":"authorization_pending"}))),
                |_| unreachable!(),
            )
            .unwrap();
        assert_eq!(pending["retryAfterMs"], 7000);
        let slower = r
            .poll_device_with(
                &id,
                at + Duration::from_secs(16),
                |_| Ok((400, json!({"error":"slow_down"}))),
                |_| unreachable!(),
            )
            .unwrap();
        assert_eq!(slower["retryAfterMs"], 12000);
        assert!(r.grant().is_err());
        let linked = r.poll_device_with(&id, at + Duration::from_secs(30), |request| {
            let request = request.build().unwrap();
            assert_eq!(request.method(), reqwest::Method::POST);
            assert_eq!(request.url().as_str(),"https://openapi.baidu.com/oauth/2.0/token");
            let fields: BTreeMap<_,_> = url::form_urlencoded::parse(request.body().unwrap().as_bytes().unwrap()).collect();
            assert_eq!(fields["grant_type"], "device_token");
            assert_eq!(fields["code"], "private+code");
            assert_eq!(fields["client_id"], "test+app");
            assert_eq!(fields["client_secret"], "secret-123");
            assert!(!fields.contains_key("redirect_uri"));
            Ok((200,json!({"access_token":"access-example","refresh_token":"refresh-example","expires_in":3600,"scope":"basic netdisk"})))
        }, |access| { assert_eq!(access, "access-example"); Ok("12345".into()) }).unwrap();
        assert_eq!(linked["linked"], true);
        assert_eq!(r.grant().unwrap()["refreshToken"], "refresh-example");
        assert!(r.poll_auth(&id).is_err());
        let state = std::fs::read_to_string(dir.path().join("backup/state.json")).unwrap();
        for secret in [
            "access-example",
            "refresh-example",
            "private+code",
            "AB12-CD34",
            "secret-123",
        ] {
            assert!(!state.contains(secret));
            assert!(!linked.to_string().contains(secret));
        }
    }

    #[test]
    fn device_login_accepts_unchanged_scope_but_rejects_explicitly_missing_permissions() {
        let dir = tempfile::tempdir().unwrap();
        let mut r = BackupRuntime::new(dir.path().into(), Box::<Memory>::default());
        for scope in [
            Some(json!("basic")),
            Some(json!("")),
            Some(Value::Null),
            None,
        ] {
            let id = start_device(&mut r);
            let mut reply = json!({"access_token":"token", "expires_in":3600});
            let unchanged = scope.is_none();
            if let Some(value) = scope {
                reply["scope"] = value;
            }
            let result = r.poll_device_with(
                &id,
                Instant::now() + std::time::Duration::from_secs(10),
                |_| Ok((200, reply)),
                |_| {
                    assert!(unchanged);
                    Ok("12345".into())
                },
            );
            assert_eq!(result.is_ok(), unchanged);
            assert_eq!(r.status()["linked"], unchanged);
        }
    }

    #[test]
    fn device_login_works_before_first_upload_and_creates_only_the_selected_app_directory() {
        use crate::backup::baidu::{HttpRequest, HttpResponse, HttpTransport};
        #[derive(Default)]
        struct FirstRun(Vec<HttpRequest>);
        impl HttpTransport for FirstRun {
            fn send(&mut self, req: HttpRequest) -> Result<HttpResponse, String> {
                let body = match req.query["method"].as_str() {
                    "uinfo" => json!({"errno":0,"uk":"123456"}),
                    "list" if req.query["dir"] == "/apps/编辑器配置" && self.0.len() == 1 => {
                        json!({"errno":-9})
                    }
                    "create" => json!({"errno":0,"path":req.form["path"]}),
                    "list" => json!({"errno":0,"list":[]}),
                    _ => panic!("unexpected API call"),
                };
                self.0.push(req);
                Ok(HttpResponse { status: 200, body })
            }
        }
        let dir = tempfile::tempdir().unwrap();
        let mut r = BackupRuntime::new(dir.path().into(), Box::<Memory>::default());
        r.configure_app("app", "secret").unwrap();
        r.configure_named_app("", "", Some(" 编辑器配置 ")).unwrap();
        assert_eq!(r.credentials().unwrap().app_key, "app");
        assert!(r
            .configure_named_app("app", "secret", Some("../other"))
            .is_err());
        assert_eq!(r.status()["appName"], "编辑器配置");
        let start = r
            .begin_device_with(|_| {
                Ok((
                    200,
                    json!({"device_code":"private",
            "user_code":"ABCD", "expires_in":600}),
                ))
            })
            .unwrap();
        let mut c = BaiduClient::new(FirstRun::default(), "token".into());
        let result = r
            .poll_device_with(
                start["attemptId"].as_str().unwrap(),
                Instant::now() + std::time::Duration::from_secs(8),
                |_| {
                    Ok((
                        200,
                        json!({"access_token":"token","scope":"basic netdisk","expires_in":3600}),
                    ))
                },
                |_| c.account_id(),
            )
            .unwrap();
        assert_eq!(result["linked"], true);
        assert_eq!(r.status()["accountLabel"], "百度网盘 · 3456");
        assert_eq!(
            r.ensure_cloud_dir(&mut c).unwrap(),
            "/apps/编辑器配置/SideX-backups/v2/config"
        );
        let calls = c.into_transport().0;
        assert_eq!(calls[0].query["method"], "uinfo");
        assert_eq!(calls[1].query["dir"], "/apps/编辑器配置");
        assert_eq!(calls[2].form["path"], "/apps/编辑器配置");
        assert_eq!(calls.iter().filter(|r| r.method == "POST").count(), 1);
    }

    #[test]
    fn device_login_retries_transient_failures_without_redeeming_the_code_twice() {
        use std::time::Duration;
        let dir = tempfile::tempdir().unwrap();
        let mut r = BackupRuntime::new(dir.path().into(), Box::<Memory>::default());
        let id = r.exclusive(|r| Ok(start_device(r))).unwrap();
        let at = Instant::now();
        for (seconds, reply) in [
            (8, Err("network error".into())),
            (30, Ok((503, Value::Null))),
        ] {
            let result = r
                .exclusive(|r| {
                    r.poll_device_with(
                        &id,
                        at + Duration::from_secs(seconds),
                        |_| reply,
                        |_| unreachable!(),
                    )
                })
                .unwrap();
            assert_eq!(result["state"], "pending");
            assert_eq!(r.status()["linked"], false);
        }
        let result = r
            .exclusive(|r| {
                r.poll_device_with(
                    &id,
                    at + Duration::from_secs(60),
                    |_| {
                        Ok((
                            200,
                            json!({"access_token":"private", "refresh_token":"private-refresh",
                "scope":"basic,netdisk", "expires_in":3600}),
                        ))
                    },
                    |_| Err("network error".into()),
                )
            })
            .unwrap();
        assert_eq!(result["verifying"], true);
        assert!(!result.to_string().contains("private"));
        assert!(r.vault.get("grant").unwrap().is_none());
        assert_eq!(r.status()["linked"], false);
        let early = r
            .poll_device_with(
                &id,
                at + Duration::from_secs(61),
                |_| panic!("code was already redeemed"),
                |_| panic!("too soon"),
            )
            .unwrap();
        assert_eq!(early["verifying"], true);
        let result = r
            .exclusive(|r| {
                r.poll_device_with(
                    &id,
                    at + Duration::from_secs(100),
                    |_| panic!("code was already redeemed"),
                    |token| {
                        assert_eq!(token, "private");
                        Ok("12345".into())
                    },
                )
            })
            .unwrap();
        assert_eq!(result["linked"], true);
        assert_eq!(r.exclusive(|r| Ok(r.status())).unwrap()["linked"], true);
        assert_eq!(r.grant().unwrap()["refreshToken"], "private-refresh");
        let restored = BackupRuntime::new(dir.path().into(), r.vault);
        assert_eq!(restored.status()["linked"], true);
        assert!(!restored.status().to_string().contains("private"));
    }

    #[test]
    fn device_login_never_links_unverified_grants_after_cancel_or_expiry() {
        use std::time::Duration;
        let dir = tempfile::tempdir().unwrap();
        let mut r = BackupRuntime::new(dir.path().into(), Box::<Memory>::default());
        for cancel in [true, false] {
            let id = start_device(&mut r);
            let at = Instant::now();
            let result = r.poll_device_with(&id, at + Duration::from_secs(10),
                |_| Ok((200, json!({"access_token":"private","scope":"basic netdisk","expires_in":3600}))),
                |_| Err("network error".into())).unwrap();
            assert_eq!(result["state"], "pending");
            if cancel {
                r.cancel_auth(&id);
            }
            let later = at + Duration::from_secs(if cancel { 40 } else { 601 });
            assert!(r
                .poll_device_with(&id, later, |_| unreachable!(), |_| unreachable!())
                .is_err());
            assert!(r.vault.get("grant").unwrap().is_none());
            assert_eq!(r.status()["linked"], false);
        }
    }

    #[test]
    fn device_login_handles_cancellation_expiry_denial_and_invalid_responses() {
        use std::time::{Duration, Instant};
        let dir = tempfile::tempdir().unwrap();
        let mut r = BackupRuntime::new(dir.path().into(), Box::<Memory>::default());
        let id = start_device(&mut r);
        r.cancel_auth(&id);
        assert!(r.auth_url(&id).is_err());
        assert!(r.poll_auth(&id).is_err());
        assert!(r
            .begin_device_with(|_| Ok((200, json!({"user_code":"ABCD","expires_in":60}))))
            .is_err());
        let id = start_device(&mut r);
        assert!(r
            .poll_device_with(
                &id,
                Instant::now() + Duration::from_secs(610),
                |_| panic!("expired request"),
                |_| unreachable!()
            )
            .is_err());
        for (status, response) in [
            (
                400,
                json!({"error":"access_denied","error_description":"private"}),
            ),
            (400, json!({"error":"expired_token"})),
            (
                200,
                json!({"access_token":"private","expires_in":3600,"scope":"basic"}),
            ),
            (
                200,
                json!({"access_token":"private","expires_in":3600,"scope":"basic netdisk"}),
            ),
        ] {
            let id = start_device(&mut r);
            let result = r.poll_device_with(
                &id,
                Instant::now() + Duration::from_secs(10),
                |_| Ok((status, response)),
                |_| Err("directory denied".into()),
            );
            assert!(!result.unwrap_err().contains("private"));
            assert!(r.poll_auth(&id).is_err());
            assert!(r.grant().is_err());
        }
    }

    #[test]
    fn imported_session_must_be_verified_and_directory_session_cannot_refresh() {
        let temp = tempfile::tempdir().unwrap();
        let folder = temp.path().join("folder");
        std::fs::create_dir_all(&folder).unwrap();
        let path = folder.join("login.json");
        let mut profile = json!({"version":2,"folder":"BaiduTest","record":{
            "app":{"client_id":"test-app","client_secret":"test-secret","directory":true},
            "tokens":{"access_token":"fixture-access","refresh_token":"fixture-refresh"},
            "expires_at":now()/1000 + 3600}});
        std::fs::write(&path, profile.to_string()).unwrap();
        let mut r = BackupRuntime::new(temp.path().join("config"), Box::<Memory>::default());
        r.configure_app("old-client", "old-secret").unwrap();
        assert!(r
            .import_login_with(&path, "", |_, _| Err("account rejected".into()))
            .is_err());
        assert_eq!(r.credentials().unwrap().app_key, "old-client");
        let result = r
            .import_login_with(&path, "", |token, name| {
                assert_eq!(token, "fixture-access");
                assert_eq!(name, "BaiduTest");
                Ok("123456".into())
            })
            .unwrap();
        assert_eq!(result["linked"], true);
        assert_eq!(r.status()["enabled"], false);
        assert!(r.grant().unwrap()["refreshToken"].is_null());
        assert!(!r.status().to_string().contains("fixture"));
        r.add_folder(&folder).unwrap();
        assert_eq!(r.coverage().unwrap()["categories"][2]["count"], 0);
        profile["record"]["expires_at"] = json!(1);
        std::fs::write(&path, profile.to_string()).unwrap();
        r.disconnect().unwrap();
        let expired = r
            .import_login_with(&path, "", |_, _| panic!("must request browser login"))
            .unwrap();
        assert_eq!(expired["linked"], false);
    }

    #[test]
    fn flat_oauth_response_still_requires_permissions_and_rejects_errors() {
        let mut reply = json!({"access_token":"test","scope":"basic netdisk","expires_in":3600});
        let data = BackupRuntime::exchange_data(&reply, "fresh").unwrap();
        assert!(BackupRuntime::local_token(data).is_ok());
        reply["scope"] = json!("basic");
        assert!(BackupRuntime::local_token(&reply).is_err());
        reply["error"] = json!("invalid_grant");
        assert!(BackupRuntime::exchange_data(&reply, "fresh").is_err());
    }

    #[test]
    fn exchange_validates_the_returned_callback_and_granted_scope() {
        let mut reply = json!({"errno":0, "data":{"access_token":"token","expires_in":3600,
            "scope":"nd_open_read,nd_open_write", "redirect_uri":format!("{REDIRECT}?state=test")}});
        let data = BackupRuntime::exchange_data(&reply, "test").unwrap();
        assert!(BackupRuntime::local_token(data).is_ok());
        assert!(BackupRuntime::exchange_data(&reply, "other").is_err());
        reply["data"]["redirect_uri"] = json!("https://example.com/oauth/callback?state=test");
        assert!(BackupRuntime::exchange_data(&reply, "test").is_err());
        reply["errno"] = json!(1);
        assert!(BackupRuntime::exchange_data(&reply, "test").is_err());
    }

    #[test]
    fn registered_app_directory_defaults_to_sidex_and_preserves_overrides() {
        assert_eq!(BackupRuntime::registered_app_name(None).unwrap(), "sidex");
        assert_eq!(
            BackupRuntime::registered_app_name(Some("OldApp".into())).unwrap(),
            "OldApp"
        );
        assert!(BackupRuntime::registered_app_name(Some("../other".into())).is_err());
    }
}

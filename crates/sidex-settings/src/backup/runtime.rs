//! Desktop orchestration. Credentials are delegated to an OS-backed vault.
use super::{
    baidu::{plan_upload, validate_grant, BaiduClient, ReqwestTransport},
    scheduler::{BackupScheduler, Decision, Trigger},
    snapshot::snapshot_digest,
    v2_archive::{pack_config_backup, prepare_config_archive, restore_archive, confirm_archive, CONFIG_CATEGORIES},
};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    collections::BTreeMap,
    io::Read,
    path::{Path, PathBuf},
};
use url::Url;

pub trait Vault: Send {
    fn get(&self, key: &str) -> Result<Option<String>, String>;
    fn set(&self, key: &str, value: &str) -> Result<(), String>;
    fn delete(&self, key: &str) -> Result<(), String>;
}
fn now() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}
fn random_id() -> String {
    format!("{:032x}", rand::random::<u128>())
}
fn atomic_json(path: &Path, value: &Value) -> Result<(), String> {
    let bytes = serde_json::to_vec_pretty(value).map_err(|_| "invalid JSON")?;
    atomic_bytes(path, &bytes)
}
fn atomic_bytes(path: &Path, bytes: &[u8]) -> Result<(), String> {
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir).map_err(|_| "cannot create backup directory")?;
    }
    let tmp = path.with_extension(format!("tmp-{}", random_id()));
    let mut file = std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&tmp)
        .map_err(|_| "cannot create backup metadata")?;
    use std::io::Write;
    if file.write_all(bytes).and_then(|_| file.sync_all()).is_err() {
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
    crate::parse_jsonc(text).map_err(|_| "invalid settings JSON".into())
}
struct Attempt {
    id: String,
    verifier: String,
    url: String,
    expires: u64,
}
struct RestorePending { id: String, archive: PathBuf, account: String }
impl Drop for RestorePending {
    fn drop(&mut self) { let _ = std::fs::remove_dir_all(&self.archive); }
}
pub struct BackupRuntime {
    root: PathBuf,
    vault: Box<dyn Vault>,
    scheduler: BackupScheduler,
    account: Option<String>,
    attempt: Option<Attempt>,
    error: Option<String>,
    restore: Option<RestorePending>,
}
impl BackupRuntime {
    pub fn new(root: PathBuf, vault: Box<dyn Vault>) -> Self {
        let state = read_json(&root.join("backup/state.json")).unwrap_or(json!({}));
        let account = state["account"].as_str().map(str::to_owned);
        let scheduler = if state["schemaVersion"] == 2 {
            BackupScheduler::from_state(state["scheduler"].clone()).unwrap_or_default()
        } else {
            BackupScheduler::new()
        };
        Self {
            root,
            vault,
            scheduler,
            account,
            attempt: None,
            error: None,
            restore: None,
        }
    }
    fn settings_path(&self) -> PathBuf {
        self.root.join("UserData/User/settings.json")
    }
    fn capture_state(&self) -> Result<Value, String> {
        let old = read_json(&self.root.join("backup/state.json"))?;
        let mut state = json!({"schemaVersion":2,"categories":["settings","keybindings","snippets"]});
        if old["schemaVersion"] == 2 {
            for key in ["categories", "extensionStorageAllowlist"] {
                if let Some(value) = old.get(key) { state[key] = value.clone(); }
            }
        }
        Ok(state)
    }
    fn save(&self) -> Result<(), String> {
        let mut state = self.capture_state()?;
        state["account"] = json!(self.account);
        state["enabled"] = json!(self.scheduler.enabled());
        state["scheduler"] = self.scheduler.snapshot_state()?;
        atomic_json(&self.root.join("backup/state.json"), &state)
    }
    fn app_name() -> Result<String, String> {
        Self::registered_app_name(std::env::var("SIDEX_BAIDU_APP_NAME").ok()
            .or_else(|| option_env!("SIDEX_BAIDU_APP_NAME").map(str::to_owned)))
    }
    fn registered_app_name(configured: Option<String>) -> Result<String, String> {
        let name = configured.unwrap_or_else(|| "sidex".to_owned());
        plan_upload(&name, "default", "check", b"x")?;
        Ok(name)
    }
    fn broker_url() -> Result<Url, String> {
        let base =
            std::env::var("SIDEX_BAIDU_BACKUP_BROKER_URL").ok()
            .or_else(|| option_env!("SIDEX_BAIDU_BACKUP_BROKER_URL").map(str::to_owned)).ok_or("未配置百度网盘授权服务")?;
        let url = Url::parse(&base).map_err(|_| "invalid OAuth service URL")?;
        if url.scheme() != "https"
            || !url.username().is_empty()
            || url.password().is_some()
            || url.query().is_some()
            || url.fragment().is_some()
        {
            return Err("invalid OAuth service URL".into());
        }
        Ok(url)
    }
    fn broker(operation: &str, body: Value) -> Result<Value, String> {
        let mut url = Self::broker_url()?;
        let path = format!(
            "{}/v1/backup/oauth/{operation}",
            url.path().trim_end_matches('/')
        );
        url.set_path(&path);
        let transport = ReqwestTransport::new()?;
        let r = transport
            .0
            .post(url)
            .json(&body)
            .send()
            .map_err(|_| "OAuth service unavailable")?;
        if !r.status().is_success() {
            return Err("OAuth service rejected request".into());
        }
        r.json()
            .map_err(|_| "invalid OAuth service response".into())
    }
    fn grant(&self) -> Result<Value, String> {
        let account = self.account.as_deref().ok_or("请先登录百度网盘")?;
        let raw = self.vault.get("grant")?.ok_or("请先登录百度网盘")?;
        let grant: Value = serde_json::from_str(&raw).map_err(|_| "请重新登录百度网盘")?;
        if grant["account"].as_str()!=Some(account) || !grant["accessToken"].as_str().is_some_and(|s| !s.is_empty()) || !grant["refreshHandle"].as_str().is_some_and(|s| !s.is_empty()) || grant["expiresAtMs"].as_u64().is_none() {
            return Err("请重新登录百度网盘".into());
        }
        Ok(grant)
    }
    fn key(&self) -> Result<String, String> {
        self.vault.get("key")?.filter(|s| (8..=1024).contains(&s.len())).ok_or("请先设置备份密码".into())
    }
    fn refresh_access_token(&self, grant: &Value) -> Result<String, String> {
        let response = Self::broker("refresh", json!({"refreshHandle":grant["refreshHandle"]}))?;
        if response["account"] != grant["account"] { return Err("百度账号不匹配，请重新登录".into()); }
        let auth = validate_grant(&response, now())?;
        let handle = response["refreshHandle"].as_str().filter(|s| !s.is_empty()).ok_or("missing refresh handle")?;
        self.vault.set("grant", &json!({"account":grant["account"], "accessToken":auth.access_token,
            "expiresAtMs":auth.expires_at_ms, "refreshHandle":handle}).to_string())?;
        Ok(auth.access_token)
    }

    fn client(&self) -> Result<BaiduClient<'_, ReqwestTransport>, String> {
        let grant = self.grant()?;
        let token = if grant["expiresAtMs"].as_u64().unwrap_or(0) <= now().saturating_add(300_000) {
            self.refresh_access_token(&grant)?
        } else {
            grant["accessToken"].as_str().ok_or("missing access token")?.to_owned()
        };
        Ok(BaiduClient::new(ReqwestTransport::new()?, token)
            .with_refresh(|| self.refresh_access_token(&self.grant()?)))
    }

    fn cloud_dir() -> Result<String, String> {
        Ok(format!("/apps/{}/SideX-backups/v2/config", Self::app_name()?))
    }
    fn ensure_cloud_dir(client: &mut BaiduClient<ReqwestTransport>) -> Result<String, String> {
        let app = Self::app_name()?;
        let dir = Self::cloud_dir()?;
        for p in [format!("/apps/{app}/SideX-backups"), format!("/apps/{app}/SideX-backups/v2"), dir.clone()] { client.ensure_directory(&p)?; }
        Ok(dir)
    }
    pub fn status(&self) -> Value {
        let linked = self.grant().is_ok();
        let configured = Self::app_name().is_ok() && Self::broker_url().is_ok();
        let label = if linked { self.account.as_ref().map(|s| format!("百度网盘 · {}", s.chars().rev().take(4).collect::<Vec<_>>().into_iter().rev().collect::<String>())) } else { None };
        json!({"linked":linked,"accountLabel":label,"enabled":linked && self.scheduler.enabled(),"state":if linked {"idle"}else{"login_required"},"cloudAvailable":configured,"authConfigured":configured,"keyConfigured":self.key().is_ok(),"schemaVersion":2,"lastSuccessMs":if linked {self.scheduler.last_success_ms()}else{None},"errorCode":self.error})
    }
    pub fn begin_auth(&mut self) -> Result<Value, String> {
        Self::app_name()?;
        let verifier = format!("{}{}", random_id(), random_id());
        let challenge = format!("{:x}", Sha256::digest(verifier.as_bytes()));
        let r = Self::broker("start", json!({"challenge":challenge}))?;
        let id = r["attemptId"]
            .as_str()
            .filter(|s| !s.is_empty() && s.len() <= 256)
            .ok_or("invalid OAuth attempt")?
            .to_owned();
        let url = r["authorizationUrl"]
            .as_str()
            .ok_or("missing authorization URL")?;
        let u = Url::parse(url).map_err(|_| "invalid authorization URL")?;
        if u.scheme() != "https"
            || u.host_str() != Some("openapi.baidu.com")
            || u.path() != "/oauth/2.0/authorize"
            || !u.username().is_empty()
            || u.password().is_some()
            || u.port_or_known_default() != Some(443)
        {
            return Err("untrusted authorization URL".into());
        }
        self.attempt = Some(Attempt {
            id: id.clone(),
            verifier,
            url: url.into(),
            expires: now() + 360_000,
        });
        Ok(json!({"attemptId":id,"authorizationUrl":url}))
    }
    pub fn auth_url(&self, id: &str) -> Result<String, String> {
        self.attempt
            .as_ref()
            .filter(|a| a.id == id && now() < a.expires)
            .map(|a| a.url.clone())
            .ok_or("OAuth attempt expired".into())
    }
    pub fn cancel_auth(&mut self, id: &str) { if self.attempt.as_ref().is_some_and(|a|a.id==id) { self.attempt=None; } }
    fn accept_grant(&mut self, r: &Value) -> Result<(), String> {
        let a = validate_grant(r, now())?;
        let account = r["account"]
            .as_str()
            .filter(|s| !s.is_empty() && s.len() <= 256)
            .ok_or("missing account binding")?
            .to_owned();
        let handle = r["refreshHandle"]
            .as_str()
            .filter(|s| !s.is_empty())
            .ok_or("missing refresh handle")?;
        // Confirm the account from Baidu, not from a renderer-supplied label.
        let mut c = BaiduClient::new(ReqwestTransport::new()?, a.access_token.clone());
        let info = c.request(
            "GET",
            "https://pan.baidu.com/rest/2.0/xpan/nas",
            "uinfo",
            BTreeMap::new(),
            BTreeMap::new(),
            None,
        )?;
        let uk = info["uk"]
            .as_u64()
            .map(|id| id.to_string())
            .or_else(|| info["uk"].as_str().map(str::to_owned))
            .ok_or("missing Baidu account id")?;
        if uk != account {
            return Err("account binding mismatch".into());
        }
        c.verify_connection()?;
        self.vault.set("grant",&json!({"account":account,"accessToken":a.access_token,"expiresAtMs":a.expires_at_ms,"refreshHandle":handle}).to_string())?;
        self.scheduler.link(account.clone());
        self.scheduler.enable(false, now())?;
        self.account = Some(account);
        self.restore = None;
        self.error = None;
        self.save()
    }
    pub fn poll_auth(&mut self, id: &str) -> Result<Value, String> {
        let a = self
            .attempt
            .as_ref()
            .filter(|a| a.id == id && now() < a.expires)
            .ok_or("OAuth attempt expired")?;
        let r = Self::broker("poll", json!({"attemptId":a.id,"verifier":a.verifier}))?;
        if r["state"] == "pending" {
            return Ok(json!({"linked":false,"state":"pending"}));
        }
        if r["state"] != "authorized" {
            self.attempt = None;
            return Err("OAuth authorization failed".into());
        }
        self.accept_grant(&r)?;
        self.attempt = None;
        Ok(json!({"linked":true,"state":"idle","accountLabel":"百度网盘"}))
    }
    pub fn configure_key(&mut self, pass: &str) -> Result<(), String> {
        if pass.len() < 8 || pass.len() > 1024 {
            return Err("备份密码长度须为 8 至 1024 字节".into());
        }
        self.vault.set("key", pass)?;
        self.restore = None;
        self.scheduler.invalidate_upload();
        self.save()
    }
    pub fn enable(&mut self, enabled: bool) -> Result<(), String> {
        if enabled {
            self.grant()?; self.key()?; Self::app_name()?; Self::broker_url()?;
            self.scheduler.link(self.account.clone().ok_or("请先登录百度网盘")?);
        }
        self.scheduler.enable(enabled, now())?;
        self.error = None;
        self.save()
    }
    pub fn portable_snapshot(&self) -> Result<Value, String> {
        super::v2::capture(&self.root, &self.capture_state()?)
    }
    pub fn coverage(&self) -> Result<Value, String> {
        let snapshot = self.portable_snapshot()?;
        let categories: Vec<_> = snapshot.as_object().into_iter().flatten()
            .filter(|(key, _)| key.as_str() != "schema_version")
            .map(|(key, value)| json!({"id":key,"count":value.as_array().map(Vec::len).or_else(||value.as_object().map(serde_json::Map::len)).unwrap_or(0),"bytes":serde_json::to_vec(value).map(|v|v.len()).unwrap_or(0)}))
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
        if !manual && !self.scheduler.enabled() { return Ok(json!({"state":"disabled"})); }
        self.grant()?;
        let pass = self.key()?;
        Self::app_name()?; Self::broker_url()?;
        self.scheduler.link(self.account.clone().ok_or("请先登录百度网盘")?);
        let state = self.capture_state()?;
        if state["categories"].as_array().is_none_or(|a|a.iter().any(|v|!v.as_str().is_some_and(|s| CONFIG_CATEGORIES.contains(&s)))) { return Err("当前仅支持用户配置备份，请检查备份分类".into()); }
        let snapshot = super::v2::capture(&self.root, &state)?;
        self.scheduler.changed(snapshot_digest(&snapshot)?, now());
        let trigger = if manual { Trigger::Manual } else { Trigger::Auto };
        let job_id = match self.scheduler.decide(now(), true, trigger) {
            Decision::Start{job_id,..} => job_id,
            Decision::Unchanged => return Ok(json!({"state":"unchanged"})),
            Decision::RetryAt(at) | Decision::WaitUntil(at) => return Ok(json!({"state":"waiting","retryAtMs":at})),
            _ => return Ok(json!({"state":"idle"})),
        };
        log::info!("[Backup] phase=upload state=starting");
        let result = (|| -> Result<(),String> {
            let blob = pack_config_backup(&snapshot, &pass)?;
            let mut c = self.client()?;
            Self::ensure_cloud_dir(&mut c)?;
            let id = format!("cfg-{}-{}",now(),random_id());
            let plan = plan_upload(&Self::app_name()?,"config",&id,&blob)?;
            c.upload(&plan,&blob)?;
            Ok(())
        })();
        self.scheduler.complete(&job_id,result.is_ok(),now())?;
        self.error = result.as_ref().err().map(|_| "备份失败，请检查网络、授权和网盘容量".into());
        self.save()?;
        log::info!("[Backup] phase=upload state={}", if result.is_ok(){"ready"}else{"failed"});
        result?;
        Ok(json!({"jobId":job_id,"state":"success"}))
    }
    pub fn list(&mut self, cursor: Option<String>) -> Result<Value, String> {
        let mut client=self.client()?;
        let dir=Self::cloud_dir()?;
        client.list_config_backups(&dir,cursor)
    }
    pub fn preview_restore(&mut self, id: &str) -> Result<Value, String> {
        self.preview_restore_categories(id, None)
    }
    pub fn preview_restore_categories(&mut self, id: &str, categories: Option<Vec<String>>) -> Result<Value,String> {
        let id = id.parse::<u64>().ok().filter(|n|*n>0).ok_or("invalid backup ID")?;
        let pass=self.key()?; let account=self.account.clone().ok_or("请先登录百度网盘")?;
        let selected=categories.unwrap_or_else(||CONFIG_CATEGORIES.iter().map(|s|s.to_string()).collect());
        if selected.is_empty() || selected.iter().any(|s|!CONFIG_CATEGORIES.contains(&s.as_str())) { return Err("invalid restore categories".into()); }
        self.restore=None;
        let blob=self.client()?.download_config(&Self::cloud_dir()?, id)?;
        let parent=self.root.join("backup"); std::fs::create_dir_all(&parent).map_err(|_|"cannot create backup directory")?;
        let archive=parent.join(format!("restore-{}", random_id()));
        let mut pending=RestorePending{id:String::new(),archive,account};
        prepare_config_archive(&pending.archive,&blob,&pass)?;
        let preview=restore_archive(&self.root,&pending.archive,&json!(selected),&pass,false,false)?;
        pending.id=preview["restoreId"].as_str().ok_or("invalid restore preview")?.to_owned();
        let result=json!({"restoreId":pending.id,"summary":format!("将合并云端配置（{}）。同名设置或代码片段可能被覆盖，未选择内容保留。建议先备份当前配置，恢复后重启 SideX。",selected.join(", ")),"reviewRequired":true});
        self.restore=Some(pending);
        Ok(result)
    }
    pub fn confirm_restore(&mut self, id: &str) -> Result<(), String> {
        self.grant()?; let pass=self.key()?;
        if !self.restore.as_ref().is_some_and(|p|p.id==id && Some(&p.account)==self.account.as_ref()) { return Err("恢复预览已失效，请重新预览".into()); }
        let pending=self.restore.take().unwrap();
        let result=confirm_archive(&self.root,&pending.archive,id,&pass)?;
        if result["committed"]!=true { return Err("恢复未完成，已回滚".into()); }
        Ok(())
    }
    pub fn disconnect(&mut self) -> Result<(), String> {
        self.account = None;
        self.scheduler.disconnect();
        self.attempt = None;
        self.restore = None;
        self.error = None;
        self.save()?;
        self.vault.delete("grant")?;
        Ok(())
    }
}

#[cfg(test)]
mod baidu_config_tests {
    use super::*;

    #[test]
    fn registered_app_directory_defaults_to_sidex_and_preserves_overrides() {
        assert_eq!(BackupRuntime::registered_app_name(None).unwrap(), "sidex");
        assert_eq!(BackupRuntime::registered_app_name(Some("OldApp".into())).unwrap(), "OldApp");
        assert!(BackupRuntime::registered_app_name(Some("../other".into())).is_err());
    }
}

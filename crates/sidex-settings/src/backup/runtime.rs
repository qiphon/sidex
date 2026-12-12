//! Desktop orchestration. Credentials are delegated to an OS-backed vault.
use super::{
    baidu::{plan_upload, validate_grant, BaiduClient, ReqwestTransport},
    scheduler::{BackupScheduler, Decision, Trigger},
    snapshot::snapshot_digest,
    v2_archive::{pack_config_backup, prepare_config_archive, restore_archive, confirm_archive, CONFIG_CATEGORIES},
};
use serde_json::{json, Value};
use super::loopback::{Attempt, REDIRECT};
use std::{
    collections::BTreeMap,
    io::Read,
    path::{Path, PathBuf},
};
use serde::{Deserialize, Serialize};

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
pub(super) fn random_id() -> String {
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
#[derive(Serialize, Deserialize, PartialEq)]
struct AppCredentials {
    app_key: String,
    secret_key: String,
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
    fn credentials(&self) -> Result<AppCredentials, String> {
        let raw = self.vault.get("oauth-app")?.ok_or("请先保存百度应用凭据")?;
        serde_json::from_str(&raw).map_err(|_| "请重新保存百度应用凭据".into())
    }

    pub fn configure_app(&mut self, app_key: &str, secret_key: &str) -> Result<(), String> {
        let valid = |s: &str| !s.is_empty() && s.len() <= 512 && s.bytes().all(|b| b.is_ascii_graphic());
        let (app_key, secret_key) = (app_key.trim(), secret_key.trim());
        if !valid(app_key) || !valid(secret_key) { return Err("请输入有效的 AppKey 和 SecretKey".into()); }
        let creds = AppCredentials { app_key: app_key.into(), secret_key: secret_key.into() };
        let raw = serde_json::to_string(&creds).map_err(|_| "无法保存百度应用凭据")?;
        if self.vault.get("oauth-app")?.as_deref() == Some(&raw) { return Ok(()); }
        self.disconnect()?;
        self.vault.set("oauth-app", &raw)
    }

    pub fn forget_app(&mut self) -> Result<(), String> {
        self.disconnect()?;
        self.vault.delete("oauth-app")
    }
    fn grant(&self) -> Result<Value, String> {
        let account = self.account.as_deref().ok_or("请先登录百度网盘")?;
        let raw = self.vault.get("grant")?.ok_or("请先登录百度网盘")?;
        let grant: Value = serde_json::from_str(&raw).map_err(|_| "请重新登录百度网盘")?;
        if grant["account"].as_str()!=Some(account) || !grant["accessToken"].as_str().is_some_and(|s| !s.is_empty()) || grant["mode"] != "loopback" || grant["expiresAtMs"].as_u64().is_none() {
            return Err("请重新登录百度网盘".into());
        }
        Ok(grant)
    }
    fn key(&self) -> Result<String, String> {
        self.vault.get("key")?.filter(|s| (8..=1024).contains(&s.len())).ok_or("请先设置备份密码".into())
    }
    fn refresh_access_token(&self, grant: &Value) -> Result<String, String> {
        let creds = self.credentials()?;
        let refresh = grant["refreshToken"].as_str().filter(|s| !s.is_empty()).ok_or("授权已过期，请重新登录百度网盘")?;
        let response = ReqwestTransport::new()?.0.post("https://openapi.baidu.com/oauth/2.0/token")
            .form(&[("grant_type", "refresh_token"), ("refresh_token", refresh),
                ("client_id", &creds.app_key), ("client_secret", &creds.secret_key)])
            .send().map_err(|_| "百度令牌刷新网络错误")?.error_for_status()
            .map_err(|_| "无法续期，请重新登录百度网盘")?.json::<Value>().map_err(|_| "百度响应无效")?;
        let auth = Self::local_token(&response)?;
        let account = Self::verify_account(&auth.access_token)?;
        if Some(account.as_str()) != grant["account"].as_str() { return Err("百度账号不匹配，请重新登录".into()); }
        self.vault.set("grant", &json!({"account":account, "accessToken":auth.access_token,
            "mode":"loopback","expiresAtMs":auth.expires_at_ms,"refreshToken":response["refresh_token"].as_str().unwrap_or(refresh)}).to_string())?;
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
        let configured = Self::app_name().is_ok() && self.credentials().is_ok();
        let label = if linked { self.account.as_ref().map(|s| format!("百度网盘 · {}", s.chars().rev().take(4).collect::<Vec<_>>().into_iter().rev().collect::<String>())) } else { None };
        json!({"linked":linked,"accountLabel":label,"enabled":linked && self.scheduler.enabled(),"state":if linked {"idle"}else{"login_required"},"cloudAvailable":configured,"authConfigured":configured,"keyConfigured":self.key().is_ok(),"schemaVersion":2,"lastSuccessMs":if linked {self.scheduler.last_success_ms()}else{None},"errorCode":self.error})
    }
    pub fn begin_auth(&mut self) -> Result<Value, String> {
        self.begin_auth_with_mode(false)
    }

    pub fn begin_auth_with_mode(&mut self, standard: bool) -> Result<Value, String> {
        Self::app_name()?;
        let creds = self.credentials()?;
        self.attempt = None;
        let attempt = Attempt::start(&creds.app_key, standard)?;
        let id = attempt.id.clone();
        self.attempt = Some(attempt);
        Ok(json!({"attemptId":id}))
    }
    pub fn auth_url(&self, id: &str) -> Result<String, String> {
        self.attempt.as_ref().filter(|a| a.id == id && std::time::Instant::now() < a.deadline)
            .map(|a| a.url.to_string()).ok_or("授权会话已过期".into())
    }
    pub fn cancel_auth(&mut self, id: &str) {
        if self.attempt.as_ref().is_some_and(|a| a.id == id) { self.attempt = None; }
    }

    fn verify_account(token: &str) -> Result<String, String> {
        let mut c = BaiduClient::new(ReqwestTransport::new()?, token.to_owned());
        let info = c.request("GET", "https://pan.baidu.com/rest/2.0/xpan/nas", "uinfo",
            BTreeMap::new(), BTreeMap::new(), None)?;
        let account = info["uk"].as_u64().map(|id| id.to_string())
            .or_else(|| info["uk"].as_str().filter(|s| !s.is_empty() && s.bytes().all(|b| b.is_ascii_digit())).map(str::to_owned))
            .ok_or("无法验证百度账号")?;
        c.verify_directory(&format!("/apps/{}", Self::app_name()?))?;
        Ok(account)
    }

    fn exchange_data<'a>(reply: &'a Value, state: &str) -> Result<&'a Value, String> {
        if reply.get("error").is_some() || reply.get("errno").is_some_and(|v| v.as_i64() != Some(0)) {
            return Err("百度授权失败，请核对应用凭据和回调地址".into());
        }
        let data = reply.get("data").unwrap_or(reply);
        if let Some(raw) = data["redirect_uri"].as_str().filter(|s| !s.is_empty()) {
            let mut url = url::Url::parse(raw).map_err(|_| "百度返回的回调地址无效")?;
            let matches = url.query_pairs().filter(|(k, _)| k == "state").map(|(_, v)| v)
                .eq(std::iter::once(std::borrow::Cow::Borrowed(state)));
            url.set_query(None);
            if url.as_str() != REDIRECT || !matches { return Err("百度授权会话不匹配".into()); }
        }
        Ok(data)
    }

    fn local_token(response: &Value) -> Result<super::baidu::AuthState, String> {
        let mut token = response.clone();
        let scope = response["scope"].as_str().unwrap_or_default();
        let scopes: Vec<_> = scope.split(|c: char| c == ',' || c.is_whitespace()).collect();
        if scopes.contains(&"nd_open_read") && scopes.contains(&"nd_open_write") {
            token["scope"] = json!("basic,netdisk");
        }
        validate_grant(&token, now())
    }

    pub fn poll_auth(&mut self, id: &str) -> Result<Value, String> {
        let attempt = self.attempt.as_ref().filter(|a| a.id == id).ok_or("无效的授权会话")?;
        let code = match attempt.poll() {
            Ok(None) => return Ok(json!({"linked":false,"state":"pending"})),
            Ok(Some(code)) => code,
            Err(e) => { self.attempt = None; return Err(e); }
        };
        let standard = attempt.standard;
        let state = attempt.state.clone();
        self.attempt = None;
        let creds = self.credentials()?;
        let client = ReqwestTransport::new()?.0;
        let mut params = vec![("client_id", creds.app_key.as_str()), ("client_secret", creds.secret_key.as_str()),
            ("redirect_uri", REDIRECT), ("code", code.as_str())];
        let request = if standard {
            params.push(("grant_type", "authorization_code"));
            client.post("https://openapi.baidu.com/oauth/2.0/token").form(&params)
        } else {
            client.get("https://pan.baidu.com/xpan/oauth/get")
                .query(&params).query(&[("method", "token"), ("state", state.as_str())])
        };
        let reply = request.send().map_err(|_| "连接百度失败")?
            .error_for_status().map_err(|_| "百度拒绝授权请求，请检查应用凭据及回调地址")?
            .json::<Value>().map_err(|_| "百度响应无效")?;
        let data = Self::exchange_data(&reply, &state)?;
        let auth = Self::local_token(data)?;
        let account = Self::verify_account(&auth.access_token)?;
        self.vault.set("grant", &json!({"mode":"loopback","account":account,"accessToken":auth.access_token,
            "expiresAtMs":auth.expires_at_ms,"refreshToken":data["refresh_token"].as_str()}).to_string())?;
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
        self.vault.set("key", pass)?;
        self.restore = None;
        self.scheduler.invalidate_upload();
        self.save()
    }
    pub fn enable(&mut self, enabled: bool) -> Result<(), String> {
        if enabled {
            self.grant()?; self.key()?; Self::app_name()?; self.credentials()?;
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
        Self::app_name()?; self.credentials()?;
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
        self.vault.delete("grant")?;
        self.save()?;
        Ok(())
    }
}

#[cfg(test)]
mod baidu_config_tests {
    use super::*;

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
        assert_eq!(BackupRuntime::registered_app_name(Some("OldApp".into())).unwrap(), "OldApp");
        assert!(BackupRuntime::registered_app_name(Some("../other".into())).is_err());
    }
}

//! Desktop orchestration. Credentials are delegated to an OS-backed vault.
use super::{
    baidu::{plan_upload, validate_grant, BaiduClient, ReqwestTransport},
    scheduler::BackupScheduler,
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
pub struct BackupRuntime {
    root: PathBuf,
    vault: Box<dyn Vault>,
    scheduler: BackupScheduler,
    account: Option<String>,
    attempt: Option<Attempt>,
    error: Option<String>,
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
        state["enabled"] = json!(false);
        state["scheduler"] = self.scheduler.snapshot_state()?;
        atomic_json(&self.root.join("backup/state.json"), &state)
    }
    fn app_name() -> Result<String, String> {
        let name = std::env::var("SIDEX_BAIDU_APP_NAME").map_err(|_| "未配置百度网盘应用名称")?;
        plan_upload(&name, "default", "check", b"x")?;
        Ok(name)
    }
    fn broker(operation: &str, body: Value) -> Result<Value, String> {
        let base =
            std::env::var("SIDEX_BAIDU_BACKUP_BROKER_URL").map_err(|_| "未配置百度网盘授权服务")?;
        let mut url = Url::parse(&base).map_err(|_| "invalid OAuth service URL")?;
        if url.scheme() != "https"
            || !url.username().is_empty()
            || url.password().is_some()
            || url.query().is_some()
            || url.fragment().is_some()
        {
            return Err("invalid OAuth service URL".into());
        }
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
    pub fn status(&self) -> Value {
        json!({"linked":self.account.is_some(),"enabled":false,"state":"v2_cloud_unavailable","cloudAvailable":false,"schemaVersion":2,"lastSuccessMs":null,"errorCode":self.error})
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
        self.vault.set("grant",&json!({"account":account,"accessToken":a.access_token,"expiresAtMs":a.expires_at_ms,"refreshHandle":handle}).to_string())?;
        self.scheduler.link(account.clone());
        self.scheduler.enable(false, now())?;
        self.account = Some(account);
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
        self.scheduler.invalidate_upload();
        self.save()
    }
    pub fn enable(&mut self, enabled: bool) -> Result<(), String> {
        if enabled { return Err("V2 云端备份尚未开放".into()); }
        self.scheduler.enable(false, now())?;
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
        if !manual { return Ok(json!({"state":"disabled"})); }
        Err("V2 云端备份尚未开放；未上传任何快照".into())
    }
    pub fn list(&mut self, _cursor: Option<String>) -> Result<Value, String> {
        Err("V2 云端历史列表尚未开放".into())
    }
    pub fn preview_restore(&mut self, _id: &str) -> Result<Value, String> {
        Err("V2 云端恢复尚未开放；未修改本地数据".into())
    }
    pub fn confirm_restore(&mut self, _id: &str) -> Result<(), String> {
        Err("V2 云端恢复尚未开放；未修改本地数据".into())
    }
    pub fn disconnect(&mut self) -> Result<(), String> {
        self.account = None;
        self.scheduler.disconnect();
        self.attempt = None;
        self.error = None;
        self.save()?;
        self.vault.delete("grant")?;
        Ok(())
    }
}

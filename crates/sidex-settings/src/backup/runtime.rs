//! Desktop orchestration. Credentials are delegated to an OS-backed vault.
use super::{
    baidu::{plan_upload, validate_download_url, validate_grant, BaiduClient, ReqwestTransport},
    scheduler::{BackupScheduler, Decision, Trigger},
    snapshot::{
        build_snapshot, decrypt_snapshot, encrypt_snapshot, merge_restore, snapshot_digest,
        BackupPolicy,
    },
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
const BASE: &str = "https://pan.baidu.com/rest/2.0/xpan/file";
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
fn read_json(path: &Path) -> Result<Value, String> {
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
struct Preview {
    id: String,
    expires: u64,
    account: String,
    snapshot: Value,
    base_digest: String,
}
pub struct BackupRuntime {
    root: PathBuf,
    vault: Box<dyn Vault>,
    scheduler: BackupScheduler,
    account: Option<String>,
    enabled: bool,
    attempt: Option<Attempt>,
    preview: Option<Preview>,
    error: Option<String>,
}
impl BackupRuntime {
    pub fn new(root: PathBuf, vault: Box<dyn Vault>) -> Self {
        let state = read_json(&root.join("backup/state.json")).unwrap_or(json!({}));
        let account = state["account"].as_str().map(str::to_owned);
        let scheduler = BackupScheduler::from_state(state["scheduler"].clone()).unwrap_or_default();
        Self {
            root,
            vault,
            scheduler,
            account,
            enabled: state["enabled"].as_bool().unwrap_or(false),
            attempt: None,
            preview: None,
            error: None,
        }
    }
    fn settings_path(&self) -> PathBuf {
        self.root.join("UserData/User/settings.json")
    }
    fn save(&self) -> Result<(), String> {
        atomic_json(
            &self.root.join("backup/state.json"),
            &json!({"account":self.account,"enabled":self.enabled,"scheduler":self.scheduler.snapshot_state()?}),
        )
    }
    fn app_name() -> Result<String, String> {
        let name = std::env::var("SIDEX_BAIDU_APP_NAME").map_err(|_| "未配置百度网盘应用名称")?;
        plan_upload(&name, "default", "check", b"x")?;
        Ok(name)
    }
    fn folder() -> Result<String, String> {
        Ok(format!(
            "/apps/{}/SideX-backups/v1/default",
            Self::app_name()?
        ))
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
        json!({"linked":self.account.is_some(),"enabled":self.enabled,"state":if self.account.is_none(){"disconnected"}else if self.error.is_some(){"error"}else{"idle"},"lastSuccessMs":self.scheduler.last_success_ms(),"errorCode":self.error})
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
        if self.account.as_ref() != Some(&account) {
            self.enabled = false;
            self.preview = None;
            self.clear_pending();
        }
        self.vault.set("grant",&json!({"account":account,"accessToken":a.access_token,"expiresAtMs":a.expires_at_ms,"refreshHandle":handle}).to_string())?;
        self.scheduler.link(account.clone());
        self.scheduler.enable(self.enabled, now())?;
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
    fn grant(&mut self, force: bool) -> Result<String, String> {
        let account = self.account.clone().ok_or("请先连接百度网盘")?;
        let secret = self.vault.get("grant")?.ok_or("请重新授权百度网盘")?;
        let g: Value = serde_json::from_str(&secret).map_err(|_| "invalid stored grant")?;
        if g["account"].as_str() != Some(&account) {
            return Err("account binding mismatch".into());
        }
        if force || g["expiresAtMs"].as_u64().unwrap_or(0) <= now() + 300_000 {
            let r = Self::broker("refresh", json!({"refreshHandle":g["refreshHandle"]}))?;
            if r["account"].as_str() != Some(&account) {
                return Err("account binding mismatch".into());
            }
            self.accept_grant(&r)?;
            return r["access_token"]
                .as_str()
                .map(str::to_owned)
                .ok_or("missing access token".into());
        }
        self.scheduler.link(account);
        self.scheduler.enable(self.enabled, now())?;
        g["accessToken"]
            .as_str()
            .map(str::to_owned)
            .ok_or("missing access token".into())
    }
    pub fn configure_key(&mut self, pass: &str) -> Result<(), String> {
        if pass.len() < 8 || pass.len() > 1024 {
            return Err("备份密码长度须为 8 至 1024 字节".into());
        }
        if self.enabled {
            return Err("请先关闭自动备份再更换密码".into());
        }
        self.vault.set("key", pass)?;
        self.clear_pending();
        self.scheduler.invalidate_upload();
        self.save()
    }
    pub fn enable(&mut self, enabled: bool) -> Result<(), String> {
        if enabled {
            self.grant(false)?;
            self.vault.get("key")?.ok_or("请先设置备份密码")?;
        }
        self.scheduler.enable(enabled, now())?;
        self.enabled = enabled;
        self.error = None;
        self.save()
    }
    fn raw(&self) -> Result<Value, String> {
        let settings = read_json(&self.settings_path())?;
        let name = settings["sidex.backup.profileName"]
            .as_str()
            .map(str::to_owned)
            .or_else(|| std::env::var("SIDEX_USER_NAME").ok());
        let keybindings = read_json(&self.root.join("UserData/User/keybindings.json"))?;
        Ok(json!({"settings":settings,"profile":{"name":name},"keybindings":keybindings}))
    }
    pub fn portable_snapshot(&self) -> Result<Value, String> {
        build_snapshot(&self.raw()?, &BackupPolicy::default())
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
        if !manual && !self.enabled {
            return Ok(json!({"state":"disabled"}));
        }
        let snapshot = self.portable_snapshot()?;
        let digest = snapshot_digest(&snapshot)?;
        // Do not touch the vault on idle polling after a validated binding.
        if self.account.is_none() {
            return Err("请先连接百度网盘".into());
        }
        if let Some(account) = self.account.clone() {
            self.scheduler.link(account);
        }
        self.scheduler.enable(self.enabled, now())?;
        self.scheduler.changed(digest, now());
        let decision = self.scheduler.decide(
            now(),
            true,
            if manual {
                Trigger::Manual
            } else {
                Trigger::Auto
            },
        );
        let Decision::Start { job_id, .. } = decision else {
            return Ok(json!({"state":format!("{decision:?}")}));
        };
        let result = self.upload_snapshot(&snapshot);
        self.scheduler.complete(&job_id, result.is_ok(), now())?;
        self.error = result.as_ref().err().cloned();
        self.save()?;
        if result.is_ok() {
            self.clear_pending();
        }
        result.map(|_| json!({"jobId":job_id,"state":"completed"}))
    }
    fn upload_snapshot(&mut self, snapshot: &Value) -> Result<(), String> {
        let pass = self.vault.get("key")?.ok_or("请先设置备份密码")?;
        let app = Self::app_name()?;
        let account = self.account.clone().ok_or("missing account")?;
        let digest = snapshot_digest(snapshot)?;
        let journal_path = self.root.join("backup/pending.json");
        let payload_path = self.root.join("backup/pending.sidexbackup");
        let pending = read_json(&journal_path).unwrap_or(json!({}));
        // Reuse a durably journaled ciphertext and remote path after transient
        // failures. An account, app or digest change invalidates the journal.
        let old_id = pending["snapshotId"]
            .as_str()
            .filter(|id| plan_upload(&app, "default", id, b"x").is_ok());
        let mut prior = None;
        if pending["account"] == account && pending["app"] == app && pending["digest"] == digest {
            if let Some(id) = old_id {
                let mut bytes = vec![];
                if std::fs::File::open(&payload_path)
                    .and_then(|f| f.take(16 * 1024 * 1024 + 53).read_to_end(&mut bytes))
                    .is_ok()
                    && pending["cipherDigest"] == format!("{:x}", Sha256::digest(&bytes))
                {
                    prior = Some((id.to_string(), bytes));
                }
            }
        }
        let (id, encrypted) = if let Some(prior) = prior {
            prior
        } else {
            let bytes = encrypt_snapshot(snapshot, &pass)?;
            let id = format!("{}-{}", now(), random_id());
            atomic_bytes(&payload_path, &bytes)?;
            atomic_json(
                &journal_path,
                &json!({"account":account,"app":app,"digest":digest,"snapshotId":id,"cipherDigest":format!("{:x}",Sha256::digest(&bytes))}),
            )?;
            (id, bytes)
        };
        let plan = plan_upload(&app, "default", &id, &encrypted)?;
        let token = self.grant(false)?;
        let folder = Self::folder()?;
        let upload = |token: String| -> Result<(), String> {
            let mut client = BaiduClient::new(ReqwestTransport::new()?, token);
            // mkdir uses create/isdir and never overwrites. Existing directory is
            // verified with list before proceeding.
            for dir in [
                format!("/apps/{app}/SideX-backups"),
                format!("/apps/{app}/SideX-backups/v1"),
                folder.clone(),
            ] {
                let form = BTreeMap::from([
                    ("path".into(), dir.clone()),
                    ("isdir".into(), "1".into()),
                    ("size".into(), "0".into()),
                    ("rtype".into(), "0".into()),
                ]);
                if let Err(e) = client.request("POST", BASE, "create", BTreeMap::new(), form, None)
                {
                    if e == "auth_expired" {
                        return Err(e);
                    }
                    client.request(
                        "GET",
                        BASE,
                        "list",
                        BTreeMap::from([("dir".into(), dir), ("limit".into(), "1".into())]),
                        BTreeMap::new(),
                        None,
                    )?;
                }
            }
            client.upload(&plan, &encrypted)?;
            Ok(())
        };
        match upload(token) {
            Err(e) if e == "auth_expired" => {
                upload(self.grant(true)?)?;
            }
            result => result?,
        };
        // The scheduler success is persisted by tick; keep the encrypted
        // journal until then, so a process interruption cannot lose the path.
        Ok(())
    }
    pub fn list(&mut self, cursor: Option<String>) -> Result<Value, String> {
        let start = cursor
            .as_deref()
            .unwrap_or("0")
            .parse::<u32>()
            .map_err(|_| "invalid cursor")?;
        let folder = Self::folder()?;
        let token = self.grant(false)?;
        let mut c = BaiduClient::new(ReqwestTransport::new()?, token);
        let r = c.request(
            "GET",
            BASE,
            "list",
            BTreeMap::from([
                ("dir".into(), folder),
                ("start".into(), start.to_string()),
                ("limit".into(), "100".into()),
                ("order".into(), "time".into()),
                ("desc".into(), "1".into()),
            ]),
            BTreeMap::new(),
            None,
        )?;
        let list = r["list"].as_array().ok_or("invalid backup listing")?;
        let items:Vec<Value>=list.iter().filter(|v|v["isdir"]==0&&v["server_filename"].as_str().is_some_and(|s|s.ends_with(".sidexbackup"))).filter_map(|v|Some(json!({"snapshotId":v["fs_id"].as_u64()?.to_string(),"size":v["size"].as_u64()?,"createdAtMs":v["server_mtime"].as_u64()?.saturating_mul(1000)}))).collect();
        Ok(
            json!({"items":items,"cursor":if list.len()==100{Some(start.saturating_add(100).to_string())}else{None}}),
        )
    }
    pub fn preview_restore(&mut self, id: &str) -> Result<Value, String> {
        let fs_id = id.parse::<u64>().map_err(|_| "invalid backup id")?;
        let folder = Self::folder()?;
        let token = self.grant(false)?;
        let transport = ReqwestTransport::new()?;
        let mut c = BaiduClient::new(transport, token.clone());
        let r = c.request(
            "GET",
            "https://pan.baidu.com/rest/2.0/xpan/multimedia",
            "filemetas",
            BTreeMap::from([
                ("fsids".into(), json!([fs_id]).to_string()),
                ("dlink".into(), "1".into()),
            ]),
            BTreeMap::new(),
            None,
        )?;
        let item = r["list"]
            .as_array()
            .and_then(|v| v.first())
            .ok_or("backup not found")?;
        let path = item["path"].as_str().ok_or("missing file path")?;
        if item["fs_id"].as_u64() != Some(fs_id)
            || !path.starts_with(&format!("{folder}/"))
            || !path.ends_with(".sidexbackup")
            || path[folder.len() + 1..].contains('/')
        {
            return Err("backup outside app folder".into());
        }
        let mut url =
            validate_download_url(item["dlink"].as_str().ok_or("missing download link")?)?;
        url.query_pairs_mut().append_pair("access_token", &token);
        let transport = c.into_transport();
        // Baidu may redirect to a signed PCS download URL. Validate each hop
        // and never append the original access token to redirect targets.
        let mut res = transport
            .0
            .get(url.clone())
            .header("User-Agent", "pan.baidu.com")
            .send()
            .map_err(|_| "download failed")?;
        for _ in 0..3 {
            if !res.status().is_redirection() {
                break;
            }
            let location = res
                .headers()
                .get("Location")
                .and_then(|v| v.to_str().ok())
                .ok_or("invalid download redirect")?;
            url = validate_download_url(
                url.join(location)
                    .map_err(|_| "invalid download redirect")?
                    .as_str(),
            )?;
            res = transport
                .0
                .get(url.clone())
                .header("User-Agent", "pan.baidu.com")
                .send()
                .map_err(|_| "download failed")?;
        }
        if !res.status().is_success() {
            return Err("download rejected".into());
        }
        let mut data = vec![];
        res.take(16 * 1024 * 1024 + 53)
            .read_to_end(&mut data)
            .map_err(|_| "download failed")?;
        let pass = self.vault.get("key")?.ok_or("请先设置备份密码")?;
        let snapshot = decrypt_snapshot(&data, &pass)?;
        let raw = self.raw()?;
        merge_restore(&raw, &snapshot, &BackupPolicy::default())?;
        let id = random_id();
        self.preview = Some(Preview {
            id: id.clone(),
            expires: now() + 300_000,
            account: self.account.clone().unwrap(),
            snapshot,
            base_digest: snapshot_digest(&raw)?,
        });
        Ok(
            json!({"restoreId":id,"summary":"将恢复允许同步的编辑器配置、用户显示名称和无冲突的简单快捷键。其他本地配置和凭据保持不变。恢复后请重新加载窗口。确认恢复？"}),
        )
    }
    pub fn confirm_restore(&mut self, id: &str) -> Result<(), String> {
        let p = self
            .preview
            .take()
            .filter(|p| {
                p.id == id && p.expires > now() && self.account.as_ref() == Some(&p.account)
            })
            .ok_or("restore preview expired")?;
        let raw = self.raw()?;
        if snapshot_digest(&raw)? != p.base_digest {
            return Err("local settings changed; preview again".into());
        }
        let mut merged = merge_restore(&raw, &p.snapshot, &BackupPolicy::default())?;
        if let Some(name) = p.snapshot["profile"]["name"].as_str() {
            merged["settings"]["sidex.backup.profileName"] = json!(name);
        }
        let key_path = self.root.join("UserData/User/keybindings.json");
        let mut keys = raw["keybindings"].as_array().cloned().unwrap_or_default();
        // Never overwrite a local shortcut or convert a contextual shortcut
        // into a global one. Complex shortcuts remain on the original device.
        for remote in p.snapshot["keybindings"].as_array().into_iter().flatten() {
            if !keys.iter().any(|local| {
                local["key"]
                    .as_str()
                    .zip(remote["key"].as_str())
                    .is_some_and(|(a, b)| a.eq_ignore_ascii_case(b))
            }) {
                keys.push(remote.clone());
            }
        }
        let settings_path = self.settings_path();
        let original = if settings_path.exists() {
            Some(std::fs::read(&settings_path).map_err(|_| "cannot preserve previous settings")?)
        } else {
            None
        };
        atomic_json(&settings_path, &merged["settings"])?;
        if !keys.is_empty() && json!(keys) != raw["keybindings"] {
            if let Err(e) = atomic_json(&key_path, &json!(keys)) {
                let rollback = match original {
                    Some(bytes) => atomic_bytes(&settings_path, &bytes),
                    None => {
                        std::fs::remove_file(&settings_path).map_err(|_| "rollback failed".into())
                    }
                };
                rollback?;
                return Err(e);
            }
        }
        Ok(())
    }
    pub fn disconnect(&mut self) -> Result<(), String> {
        self.enabled = false;
        self.account = None;
        self.scheduler.disconnect();
        self.preview = None;
        self.attempt = None;
        self.error = None;
        self.save()?;
        self.vault.delete("grant")?;
        self.clear_pending();
        Ok(())
    }
    fn clear_pending(&self) {
        let _ = std::fs::remove_file(self.root.join("backup/pending.json"));
        let _ = std::fs::remove_file(self.root.join("backup/pending.sidexbackup"));
    }
}

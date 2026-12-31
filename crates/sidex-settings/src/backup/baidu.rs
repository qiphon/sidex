use serde_json::{json, Value};
use std::collections::{BTreeMap, BTreeSet};
use url::Url;
pub(super) const TRANSIENT: &str = "network error";
const FILE: &str = "https://pan.baidu.com/rest/2.0/xpan/file";
const PART: &str = "https://d.pcs.baidu.com/rest/2.0/pcs/superfile2";
const CHUNK: usize = 4 * 1024 * 1024;

#[derive(Debug, Clone)]
pub struct Part {
    pub part_seq: u32,
    pub offset: usize,
    pub length: usize,
}
#[derive(Debug, Clone)]
pub struct UploadPlan {
    pub path: String,
    pub size: usize,
    pub block_hashes: Vec<String>,
    pub parts: Vec<Part>,
}
impl UploadPlan {
    pub fn missing_parts(&self, indices: &[u32]) -> Result<Vec<u32>, String> {
        let mut seen = BTreeSet::new();
        for &i in indices {
            if i as usize >= self.parts.len() || !seen.insert(i) {
                return Err("invalid missing block list".into());
            }
        }
        Ok(indices.to_vec())
    }
}
fn upload_path(app: &str, set: &str, id: &str) -> Result<String, String> {
    let part_ok = |s: &str| {
        !s.is_empty()
            && s.len() <= 128
            && s != "."
            && s != ".."
            && !s.chars().any(|c| c.is_control() || "/\\%?#".contains(c))
    };
    let id_ok = |s: &str| {
        part_ok(s)
            && s.bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"_-. ".contains(&b))
            && !s.contains(' ')
    };
    if !part_ok(app) || !id_ok(set) || !id_ok(id) {
        return Err("invalid backup upload plan".into());
    }
    Ok(format!(
        "/apps/{app}/SideX-backups/v2/{set}/{id}.sidexbackup"
    ))
}

pub fn plan_upload(app: &str, set: &str, id: &str, bytes: &[u8]) -> Result<UploadPlan, String> {
    if bytes.is_empty() || bytes.len() > 16 * 1024 * 1024 + 52 {
        return Err("invalid backup upload plan".into());
    }
    let mut p = UploadPlan {
        path: upload_path(app, set, id)?,
        size: bytes.len(),
        block_hashes: vec![],
        parts: vec![],
    };
    for (i, b) in bytes.chunks(CHUNK).enumerate() {
        p.block_hashes.push(format!("{:x}", md5::compute(b)));
        p.parts.push(Part {
            part_seq: i as u32,
            offset: i * CHUNK,
            length: b.len(),
        });
    }
    Ok(p)
}
pub fn validate_download_url(value: &str) -> Result<Url, String> {
    let u = Url::parse(value).map_err(|_| "invalid download URL")?;
    let host = u.host_str().unwrap_or("");
    if u.scheme() != "https"
        || !u.username().is_empty()
        || u.password().is_some()
        || u.port_or_known_default() != Some(443)
        || !(host == "pan.baidu.com"
            || host == "pcs.baidu.com"
            || host.ends_with(".pcs.baidu.com")
            || host.ends_with(".baidupcs.com")
            || host == "baidupcs.com")
    {
        return Err("untrusted download URL".into());
    }
    Ok(u)
}
#[derive(Clone)]
pub struct AuthState {
    pub access_token: String,
    pub expires_at_ms: u64,
}
impl AuthState {
    pub fn needs_refresh(&self, now: u64) -> bool {
        now.saturating_add(300_000) >= self.expires_at_ms
    }
}
pub fn validate_grant(v: &Value, now: u64) -> Result<AuthState, String> {
    let token = v["access_token"]
        .as_str()
        .filter(|s| !s.trim().is_empty())
        .ok_or("missing access token")?;
    let scopes = v["scope"]
        .as_str()
        .unwrap_or("")
        .split(|c: char| c == ',' || c.is_whitespace())
        .collect::<Vec<_>>();
    if !scopes.contains(&"basic") || !scopes.contains(&"netdisk") {
        return Err("missing required OAuth scope".into());
    }
    let expires = v["expires_in"]
        .as_u64()
        .filter(|e| *e > 0)
        .and_then(|e| e.checked_mul(1000))
        .and_then(|e| now.checked_add(e))
        .ok_or("invalid token expiry")?;
    Ok(AuthState {
        access_token: token.into(),
        expires_at_ms: expires,
    })
}
pub struct OAuthAttempt {
    state: String,
    expires: u64,
    used: bool,
}
impl OAuthAttempt {
    pub fn new(state: String, expires: u64) -> Self {
        Self {
            state,
            expires,
            used: false,
        }
    }
}
pub fn verify_callback(a: &mut OAuthAttempt, state: &str, now: u64) -> Result<(), String> {
    if a.used || now >= a.expires || a.state.is_empty() || a.state != state {
        return Err("invalid OAuth callback".into());
    }
    a.used = true;
    Ok(())
}
#[derive(Default)]
pub struct HttpRequest {
    pub method: String,
    pub endpoint: String,
    pub query: BTreeMap<String, String>,
    pub form: BTreeMap<String, String>,
    pub multipart: Option<Vec<u8>>,
}
pub struct HttpResponse {
    pub status: u16,
    pub body: Value,
}
pub trait HttpTransport {
    fn send(&mut self, r: HttpRequest) -> Result<HttpResponse, String>;
}
#[derive(Debug, Clone)]
pub struct RemoteBackup {
    pub fs_id: u64,
    pub path: String,
    pub size: usize,
}
pub struct BaiduClient<'a, T> {
    refresh: Option<Box<dyn FnMut() -> Result<String, String> + 'a>>,
    transport: T,
    token: String,
}
impl<'a, T: HttpTransport> BaiduClient<'a, T> {
    pub fn new(transport: T, token: String) -> Self {
        Self { transport, token, refresh: None }
    }
    pub fn with_refresh(mut self, refresh: impl FnMut() -> Result<String, String> + 'a) -> Self {
        self.refresh = Some(Box::new(refresh));
        self
    }

    pub(super) fn account_id(&mut self) -> Result<String, String> {
        let info = self.request(
            "GET",
            "https://pan.baidu.com/rest/2.0/xpan/nas",
            "uinfo",
            BTreeMap::new(),
            BTreeMap::new(),
            None,
        )?;
        let uk = &info["uk"];
        uk.as_u64()
            .or_else(|| uk.as_str()?.parse::<u64>().ok())
            .filter(|&id| id > 0)
            .map(|id| id.to_string())
            .ok_or_else(|| "无法验证百度账号，请检查应用是否已开通网盘用户信息权限".into())
    }

    pub fn verify_connection(&mut self) -> Result<(), String> {
        self.verify_directory("/apps")
    }

    pub fn verify_directory(&mut self, directory: &str) -> Result<(), String> {
        let query = BTreeMap::from([("dir".into(), directory.into()), ("limit".into(), "1".into())]);
        let response = self.request("GET", FILE, "list", query, BTreeMap::new(), None)?;
        response["list"].as_array().ok_or("invalid Baidu directory listing")?;
        Ok(())
    }

    pub fn into_transport(self) -> T {
        self.transport
    }
    pub fn request(
        &mut self,
        method: &str,
        endpoint: &str,
        operation: &str,
        query: BTreeMap<String, String>,
        form: BTreeMap<String, String>,
        multipart: Option<Vec<u8>>,
    ) -> Result<Value, String> {
        let mut query = query;
        query.insert("method".into(), operation.into());
        let mut send = |token: &str| {
            query.insert("access_token".into(), token.into());
            self.transport.send(HttpRequest {
                method: method.into(),
                endpoint: endpoint.into(),
                query: query.clone(),
                form: form.clone(),
                multipart: multipart.clone(),
            }).map_err(|_| TRANSIENT.to_string())
        };
        let expired = |r: &HttpResponse| r.status == 401
            || matches!(r.body["errno"].as_i64(), Some(-6 | 111))
            || r.body["error_code"].as_i64() == Some(111);
        let mut r = send(&self.token)?;
        if expired(&r) {
            self.token = self.refresh.as_mut().ok_or("auth_expired")?()?;
            r = send(&self.token)?;
            if expired(&r) { return Err("auth_expired".into()); }
        }
        if matches!(r.status, 408 | 429 | 500..=599) {
            return Err(TRANSIENT.into());
        }
        if (200..300).contains(&r.status) && r.body["errno"].as_i64() == Some(-9) {
            return Err("not_found".into());
        }
        if !(200..300).contains(&r.status)
            || r.body["errno"].as_i64().is_some_and(|n| n != 0)
            || r.body["error_code"].as_i64().is_some_and(|n| n != 0)
        {
            return Err("Baidu API rejected request".into());
        }
        Ok(r.body)
    }
    pub fn upload(&mut self, p: &UploadPlan, bytes: &[u8]) -> Result<RemoteBackup, String> {
        if bytes.len() != p.size || p.parts.len() != p.block_hashes.len() {
            return Err("upload plan does not match bytes".into());
        }
        let form = BTreeMap::from([
            ("path".into(), p.path.clone()),
            ("size".into(), p.size.to_string()),
            ("isdir".into(), "0".into()),
            ("block_list".into(), json!(p.block_hashes).to_string()),
            ("rtype".into(), "0".into()),
        ]);
        let mut pre = form.clone();
        pre.insert("autoinit".into(), "1".into());
        let r = self.request("POST", FILE, "precreate", BTreeMap::new(), pre, None)?;
        let upload = r["uploadid"]
            .as_str()
            .filter(|s| !s.is_empty())
            .ok_or("missing upload id")?;
        let indices: Vec<u32> =
            serde_json::from_value(r["block_list"].clone()).map_err(|_| "invalid missing list")?;
        for i in p.missing_parts(&indices)? {
            let part = &p.parts[i as usize];
            let end = part.offset.checked_add(part.length).ok_or("invalid part")?;
            let b = bytes.get(part.offset..end).ok_or("invalid part")?;
            if format!("{:x}", md5::compute(b)) != p.block_hashes[i as usize] {
                return Err("part checksum mismatch".into());
            }
            let q = BTreeMap::from([
                ("path".into(), p.path.clone()),
                ("uploadid".into(), upload.into()),
                ("partseq".into(), i.to_string()),
                ("type".into(), "tmpfile".into()),
            ]);
            let res = self.request("POST", PART, "upload", q, BTreeMap::new(), Some(b.to_vec()))?;
            if res["md5"].as_str() != Some(&p.block_hashes[i as usize]) {
                return Err("remote checksum mismatch".into());
            }
        }
        let mut form = form;
        form.insert("uploadid".into(), upload.into());
        let r = self.request("POST", FILE, "create", BTreeMap::new(), form, None)?;
        if r["path"].as_str() != Some(&p.path) || r["size"].as_u64() != Some(p.size as u64) {
            return Err("remote metadata mismatch".into());
        }
        let fs_id = r["fs_id"]
            .as_u64()
            .filter(|v| *v > 0)
            .ok_or("invalid remote file id")?;
        Ok(RemoteBackup {
            fs_id,
            path: p.path.clone(),
            size: p.size,
        })
    }

    pub fn ensure_directory(&mut self, dir: &str) -> Result<(), String> {
        let q = BTreeMap::from([("dir".into(), dir.into()), ("limit".into(), "1".into())]);
        match self.request("GET", FILE, "list", q.clone(), BTreeMap::new(), None) {
            Ok(_) => return Ok(()),
            Err(e) if e == "not_found" => {},
            Err(e) => return Err(e),
        }
        let form = BTreeMap::from([("path".into(),dir.into()),("isdir".into(),"1".into()),("size".into(),"0".into()),("rtype".into(),"0".into())]);
        self.request("POST", FILE, "create", BTreeMap::new(), form, None)?;
        self.request("GET", FILE, "list", q, BTreeMap::new(), None)?;
        Ok(())
    }

    pub fn list_config_backups(&mut self, dir: &str, cursor: Option<String>) -> Result<Value, String> {
        let start = cursor.map(|s| s.parse::<u32>().map_err(|_| "invalid history cursor")).transpose()?.unwrap_or(0);
        if start > 100_000 { return Err("invalid history cursor".into()); }
        let q = BTreeMap::from([("dir".into(),dir.into()),("start".into(),start.to_string()),("limit".into(),"100".into()),("order".into(),"time".into()),("desc".into(),"1".into())]);
        let response = match self.request("GET", FILE, "list", q, BTreeMap::new(), None) {
            Ok(r) => r,
            Err(e) if e=="not_found" && start==0 => return Ok(json!({"items":[],"cursor":null})),
            Err(e) => return Err(e),
        };
        let files = response["list"].as_array().ok_or("invalid history response")?;
        let items: Vec<_> = files.iter().filter(|v| config_file(v, dir)).filter_map(|v| {
            Some(json!({"snapshotId":v["fs_id"].as_u64()?.to_string(),"size":v["size"],"createdAtMs":v["server_ctime"].as_u64().and_then(|n| n.checked_mul(1000))}))
        }).collect();
        Ok(json!({"items":items,"cursor":if files.len()>=100 {Some((start+100).to_string())}else{None}}))
    }

    pub fn config_download_metadata(
        &mut self,
        dir: &str,
        id: u64,
    ) -> Result<(String, usize), String> {
        self.download_metadata(dir, None, id)
    }
    pub fn volume_metadata(
        &mut self,
        dir: &str,
        name: &str,
        id: u64,
    ) -> Result<(String, usize), String> {
        if !super::v2::safe_id(name) || id == 0 {
            return Err("invalid backup volume".into());
        }
        self.download_metadata(dir, Some(name), id)
    }
    fn download_metadata(
        &mut self,
        dir: &str,
        volume: Option<&str>,
        id: u64,
    ) -> Result<(String, usize), String> {
        let q = BTreeMap::from([
            ("fsids".into(), json!([id]).to_string()),
            ("dlink".into(), "1".into()),
        ]);
        let response = self.request(
            "GET",
            "https://pan.baidu.com/rest/2.0/xpan/multimedia",
            "filemetas",
            q,
            BTreeMap::new(),
            None,
        )?;
        let entry = response["list"]
            .as_array()
            .and_then(|a| a.iter().find(|v| v["fs_id"].as_u64() == Some(id)))
            .ok_or("backup not found")?;
        let valid = match volume {
            None => config_file(entry, dir),
            Some(name) => {
                entry["isdir"] == 0
                    && entry["path"] == format!("{dir}/{name}.sidexbackup")
                    && entry["size"].as_u64().is_some_and(|size| {
                        (28..=super::v2_archive::MAX_CONFIG_BACKUP as u64).contains(&size)
                    })
            }
        };
        if !valid {
            return Err("invalid backup metadata".into());
        }
        let link = entry["dlink"].as_str().ok_or("missing download link")?;
        validate_download_url(link)?;
        Ok((
            link.to_owned(),
            usize::try_from(entry["size"].as_u64().ok_or("invalid backup size")?)
                .map_err(|_| "invalid backup size")?,
        ))
    }
}

fn config_file(v: &Value, dir: &str) -> bool {
    v["isdir"].as_u64() == Some(0)
        && v["fs_id"].as_u64().is_some_and(|n| n > 0)
        && v["size"]
            .as_u64()
            .is_some_and(|n| n >= 52 && n <= super::v2_archive::MAX_CONFIG_BACKUP as u64)
        && v["path"]
            .as_str()
            .and_then(|p| p.strip_prefix(&format!("{dir}/cfg-")))
            .and_then(|p| p.strip_suffix(".sidexbackup"))
            .is_some_and(super::v2::safe_id)
}

impl BaiduClient<'_, ReqwestTransport> {
    pub fn download_config(&mut self, dir: &str, id: u64) -> Result<Vec<u8>, String> {
        let (link, size) = self.config_download_metadata(dir, id)?;
        self.download(&link, size)
    }
    pub fn download_volume(&mut self, dir: &str, name: &str, id: u64) -> Result<Vec<u8>, String> {
        let (link, size) = self.volume_metadata(dir, name, id)?;
        self.download(&link, size)
    }
    fn download(&self, link: &str, size: usize) -> Result<Vec<u8>, String> {
        use std::io::Read;
        let mut url = validate_download_url(link)?;
        if url.query_pairs().any(|(k, _)| k == "access_token") {
            return Err("invalid download link".into());
        }
        url.query_pairs_mut()
            .append_pair("access_token", &self.token);
        for _ in 0..5 {
            let response = self
                .transport
                .0
                .get(url.clone())
                .header("User-Agent", "pan.baidu.com")
                .send()
                .map_err(|_| "backup download failed")?;
            if response.status().is_redirection() {
                let location = response
                    .headers()
                    .get(reqwest::header::LOCATION)
                    .and_then(|v| v.to_str().ok())
                    .ok_or("missing redirect")?;
                url = validate_download_url(
                    url.join(location).map_err(|_| "invalid redirect")?.as_str(),
                )?;
                continue;
            }
            if !response.status().is_success() {
                return Err("backup download failed".into());
            }
            let mut bytes = Vec::new();
            response
                .take(size as u64 + 1)
                .read_to_end(&mut bytes)
                .map_err(|_| "backup download failed")?;
            if bytes.len() != size {
                return Err("backup download size mismatch".into());
            }
            return Ok(bytes);
        }
        Err("too many download redirects".into())
    }
}
pub struct ReqwestTransport(pub reqwest::blocking::Client);
impl ReqwestTransport {
    pub fn new() -> Result<Self, String> {
        Ok(Self(
            reqwest::blocking::Client::builder()
                .redirect(reqwest::redirect::Policy::none())
                .timeout(std::time::Duration::from_secs(45))
                .build()
                .map_err(|_| "HTTP client unavailable")?,
        ))
    }
}
impl HttpTransport for ReqwestTransport {
    fn send(&mut self, r: HttpRequest) -> Result<HttpResponse, String> {
        if r.endpoint != FILE
            && r.endpoint != PART
            && r.endpoint != "https://pan.baidu.com/rest/2.0/xpan/nas"
            && r.endpoint != "https://pan.baidu.com/rest/2.0/xpan/multimedia"
        {
            return Err("untrusted endpoint".into());
        }
        let mut req = if r.method == "GET" {
            self.0.get(&r.endpoint)
        } else {
            self.0.post(&r.endpoint)
        }
        .query(&r.query);
        if let Some(data) = r.multipart {
            let boundary = format!("sidex-{:032x}", rand::random::<u128>());
            let mut body=format!("--{boundary}\r\nContent-Disposition: form-data; name=\"file\"; filename=\"part\"\r\nContent-Type: application/octet-stream\r\n\r\n").into_bytes();
            body.extend(data);
            body.extend(format!("\r\n--{boundary}--\r\n").bytes());
            req = req
                .header(
                    "Content-Type",
                    format!("multipart/form-data; boundary={boundary}"),
                )
                .body(body);
        } else if !r.form.is_empty() {
            req = req.form(&r.form);
        }
        let res = req.send().map_err(|_| "network error")?;
        let status = res.status().as_u16();
        let body = if status == 401 { Value::Null } else { res.json().map_err(|_| "invalid API response")? };
        Ok(HttpResponse { status, body })
    }
}

impl<T: HttpTransport> BaiduClient<'_, T> {
    pub fn backup_inventory(
        &mut self,
        app: &str,
        folder: &str,
    ) -> Result<BTreeMap<String, (u64, u64)>, String> {
        if !matches!(folder, "config" | "objects") {
            return Err("无效的备份目录".into());
        }
        let prefix = format!("/apps/{app}/SideX-backups/v2/{folder}/");
        let mut entries = BTreeMap::new();
        for start in (0..=100_000).step_by(100) {
            let query = BTreeMap::from([
                ("dir".into(), prefix.trim_end_matches('/').into()),
                ("start".into(), start.to_string()),
                ("limit".into(), "100".into()),
                ("order".into(), "name".into()),
            ]);
            let response = self.request("GET", FILE, "list", query, BTreeMap::new(), None)?;
            let files = response["list"]
                .as_array()
                .ok_or("无法读取百度网盘分卷列表")?;
            for entry in files {
                let Some(name) = entry["path"]
                    .as_str()
                    .and_then(|s| s.strip_prefix(&prefix))
                    .and_then(|s| s.strip_suffix(".sidexbackup"))
                    .filter(|s| super::valid_name(folder, s) && entry["isdir"] == 0)
                else {
                    continue;
                };
                let id = entry["fs_id"]
                    .as_u64()
                    .filter(|v| *v > 0)
                    .ok_or("无效的网盘文件编号")?;
                let size = entry["size"].as_u64().ok_or("无效的网盘文件大小")?;
                if entries.insert(name.to_owned(), (id, size)).is_some() {
                    return Err("百度网盘目录在备份期间发生变化，请重试".into());
                }
            }
            if files.len() < 100 {
                return Ok(entries);
            }
        }
        Err("百度网盘目录超出备份上限".into())
    }

    pub fn delete_backup_file(
        &mut self,
        app: &str,
        folder: &str,
        name: &str,
    ) -> Result<(), String> {
        if !super::valid_name(folder, name) {
            return Err("无效的备份文件名".into());
        }
        let path = upload_path(app, folder, name)?;
        let query = BTreeMap::from([("opera".into(), "delete".into())]);
        let form = BTreeMap::from([
            ("async".into(), "0".into()),
            ("filelist".into(), json!([path]).to_string()),
        ]);
        let reply = match self.request("POST", FILE, "filemanager", query, form, None) {
            Err(e) if e == "not_found" => return Ok(()),
            other => other?,
        };
        if reply["errno"] != 0
            || reply["info"][0]["path"] != path
            || !matches!(reply["info"][0]["errno"].as_i64(), Some(0 | -9))
        {
            return Err("百度网盘未确认删除备份文件".into());
        }
        Ok(())
    }
}

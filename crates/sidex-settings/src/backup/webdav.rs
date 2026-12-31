//! `WebDAV` storage for the same encrypted V2 indexes and volumes used by Baidu.
//! Never use a server-provided href as the target of an authenticated request.
use super::v2_archive::MAX_CONFIG_BACKUP;
use reqwest::blocking::{Client, RequestBuilder, Response};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{collections::BTreeMap, io::Read, time::Duration};
use url::Url;

const BASE: &str = "SideX-backups/v2/";
const PAGE: usize = 50;
const PROPERTIES: &str = r#"<?xml version="1.0" encoding="utf-8"?><D:propfind xmlns:D="DAV:"><D:prop><D:resourcetype/><D:getcontentlength/></D:prop></D:propfind>"#;

#[derive(Clone, Copy, Default, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub(super) enum Provider {
    #[default]
    Baidu,
    #[serde(rename = "123pan")]
    Pan123,
    Jianguoyun,
    Synology,
    Webdav,
}
impl Provider {
    pub fn parse(name: &str) -> Result<Self, String> {
        serde_json::from_value(json!(name)).map_err(|_| "不支持的备份服务".into())
    }

    pub fn slot(self) -> &'static str {
        match self {
            Self::Baidu => "grant",
            Self::Pan123 => "dav-123pan",
            Self::Jianguoyun => "dav-jianguoyun",
            Self::Synology => "dav-synology",
            Self::Webdav => "dav-custom",
        }
    }
}

// Only serialized to the OS credential vault. Never put credentials in backup/state.json.
#[derive(Serialize, Deserialize)]
pub(super) struct Profile {
    endpoint: String,
    username: String,
    password: String,
}

impl Profile {
    pub fn new(
        provider: Provider,
        endpoint: &str,
        username: &str,
        password: &str,
    ) -> Result<Self, String> {
        let username = username.trim();
        if username.is_empty()
            || username.contains(':')
            || username.chars().any(char::is_control)
            || password.is_empty()
            || username.len() > 512
            || password.len() > 4096
        {
            return Err("请填写有效的 WebDAV 账号和应用密码".into());
        }
        let url = Url::parse(endpoint.trim()).map_err(|_| "请输入完整的 WebDAV 地址")?;
        let local = matches!(url.host_str(), Some("localhost" | "127.0.0.1" | "[::1]"));
        if !(url.scheme() == "https" || (local && url.scheme() == "http"))
            || !url.username().is_empty()
            || url.password().is_some()
            || url.query().is_some()
            || url.fragment().is_some()
        {
            return Err("请使用 HTTPS 地址，地址中不能包含账号、密码、查询参数或片段".into());
        }
        let endpoint = format!("{}/", url.as_str().trim_end_matches('/'));
        let allowed = match provider {
            Provider::Baidu => false,
            Provider::Pan123 => endpoint == "https://webdav.123pan.cn/webdav/",
            Provider::Jianguoyun => endpoint == "https://dav.jianguoyun.com/dav/",
            Provider::Synology | Provider::Webdav => true,
        };
        if !allowed {
            return Err("WebDAV 地址与所选服务不匹配".into());
        }
        Ok(Self {
            endpoint,
            username: username.into(),
            password: password.into(),
        })
    }

    pub fn identity(&self, provider: Provider) -> String {
        let hash = Sha256::digest(format!(
            "{}\0{}\0{}",
            provider.slot(),
            self.endpoint,
            self.username
        ));
        format!("dav-{hash:x}")
    }
    pub fn label(&self) -> &str {
        &self.endpoint
    }
}

pub(super) struct WebDav {
    client: Client,
    profile: Profile,
    uploaded: u64,
}

#[derive(Deserialize)]
struct MultiStatus {
    #[serde(rename = "response", default)]
    entries: Vec<DavEntry>,
}
#[derive(Deserialize)]
struct DavEntry {
    href: String,
    #[serde(default)]
    propstat: Vec<PropStat>,
}
#[derive(Deserialize)]
struct PropStat {
    status: String,
    prop: Props,
}
#[derive(Deserialize)]
struct Props {
    getcontentlength: Option<String>,
    resourcetype: Option<ResourceType>,
}
#[derive(Deserialize)]
struct ResourceType {
    collection: Option<()>,
}

impl DavEntry {
    fn properties(&self) -> impl Iterator<Item = &Props> {
        self.propstat
            .iter()
            .filter(|p| p.status.split_whitespace().nth(1) == Some("200"))
            .map(|p| &p.prop)
    }
    fn directory(&self) -> bool {
        self.properties().any(|p| {
            p.resourcetype
                .as_ref()
                .is_some_and(|t| t.collection.is_some())
        })
    }
}

fn read_limited(response: Response, limit: usize) -> Result<Vec<u8>, String> {
    let mut data = Vec::new();
    response
        .take(limit as u64 + 1)
        .read_to_end(&mut data)
        .map_err(|_| "读取 WebDAV 响应失败")?;
    if data.len() > limit {
        return Err("WebDAV 响应超出大小限制".into());
    }
    Ok(data)
}

fn download_url(value: &str) -> Result<Url, String> {
    Url::parse(value)
        .ok()
        .filter(|url| {
            url.scheme() == "https" && url.username().is_empty() && url.password().is_none()
        })
        .ok_or("WebDAV 下载跳转地址无效".into())
}

fn execute(request: RequestBuilder) -> Result<Response, String> {
    request
        .send()
        .map_err(|_| "无法连接 WebDAV，请检查服务地址、网络和 TLS 证书".into())
}

fn send(request: RequestBuilder) -> Result<Response, String> {
    checked_response(execute(request)?)
}

fn checked_response(response: Response) -> Result<Response, String> {
    let code = response.status().as_u16();
    let hint = match code {
        200..=299 => return Ok(response),
        301..=308 => "请填写重定向后的最终 WebDAV 地址",
        401 | 403 => "请检查账号、应用密码及目录读写权限",
        404 => "请检查共享目录和 WebDAV 地址",
        429 => "请求过于频繁，请稍后重试",
        507 => "云盘空间不足",
        _ => "请求失败，请检查服务和目录权限",
    };
    Err(format!("WebDAV HTTP {code}，{hint}"))
}

pub(super) fn snapshot_time(id: &str) -> Option<u64> {
    let (time, nonce) = id.strip_prefix("cfg-")?.split_once('-')?;
    if nonce.len() != 32
        || !nonce.bytes().all(|c| c.is_ascii_hexdigit())
        || !time.bytes().all(|c| c.is_ascii_digit())
    {
        return None;
    }
    time.parse().ok()
}

impl WebDav {
    pub fn new(profile: Profile) -> Result<Self, String> {
        let client = Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .connect_timeout(Duration::from_secs(10))
            .timeout(Duration::from_secs(180))
            .build()
            .map_err(|_| "无法初始化 WebDAV 客户端")?;
        Ok(Self {
            client,
            profile,
            uploaded: 0,
        })
    }

    fn request(&self, verb: &'static str, relative: &str) -> RequestBuilder {
        self.client
            .request(
                reqwest::Method::from_bytes(verb.as_bytes()).unwrap(),
                format!("{}{relative}", self.profile.endpoint),
            )
            .basic_auth(&self.profile.username, Some(&self.profile.password))
    }

    fn properties(&self, path: &str, depth: &str) -> Result<Vec<DavEntry>, String> {
        let response = send(
            self.request("PROPFIND", path)
                .header("Depth", depth)
                .header("Content-Type", "application/xml; charset=utf-8")
                .body(PROPERTIES),
        )?;
        if response.status() != reqwest::StatusCode::MULTI_STATUS {
            return Err("服务未返回 WebDAV 目录，请检查地址".into());
        }
        let xml = read_limited(response, 8 * 1024 * 1024)?;
        let result: MultiStatus = quick_xml::de::from_reader(xml.as_slice())
            .map_err(|_| "WebDAV 返回了无效的目录列表")?;
        Ok(result.entries)
    }

    pub fn prepare(&self) -> Result<(), String> {
        if !self.properties("", "0")?.iter().any(DavEntry::directory) {
            return Err("请选择已有的 WebDAV 共享目录".into());
        }
        for path in [
            "SideX-backups/",
            BASE,
            "SideX-backups/v2/config/",
            "SideX-backups/v2/objects/",
        ] {
            let response = self
                .request("MKCOL", path)
                .send()
                .map_err(|_| "创建 WebDAV 目录失败")?;
            // RFC 4918 returns 405 for an existing collection. Some servers use 403.
            match response.status().as_u16() {
                201 | 200 | 204 => (),
                403 | 405 if self.properties(path, "0")?.iter().any(DavEntry::directory) => (),
                code => {
                    return Err(format!(
                        "WebDAV HTTP {code}，无法创建备份目录，请检查写入权限"
                    ))
                }
            }
        }
        Ok(())
    }

    pub fn upload(&mut self, folder: &str, id: &str, bytes: &[u8]) -> Result<u64, String> {
        let path = format!("{BASE}{folder}/{id}.sidexbackup");
        let response = send(
            self.request("PUT", &path)
                .header("Content-Type", "application/octet-stream")
                .header("If-None-Match", "*")
                .body(bytes.to_owned()),
        )?;
        if !matches!(response.status().as_u16(), 200 | 201 | 204) {
            return Err("WebDAV 未确认写入备份文件".into());
        }
        // WebDAV uses the authenticated volume name, not a Baidu file ID.
        self.uploaded += 1;
        Ok(self.uploaded)
    }

    pub fn config(&self, id: &str) -> Result<Vec<u8>, String> {
        snapshot_time(id).ok_or("无效的 WebDAV 备份编号")?;
        self.download("config", id)
    }

    pub fn volume(&self, name: &str) -> Result<Vec<u8>, String> {
        self.download("objects", name)
    }

    fn download(&self, folder: &str, name: &str) -> Result<Vec<u8>, String> {
        let path = format!("{BASE}{folder}/{name}.sidexbackup");
        let response = execute(self.request("GET", &path))?;
        // Some cloud services return a signed CDN URL. Follow just one explicit
        // HTTPS download hop, with a fresh request and no Authorization header.
        let response = if matches!(response.status().as_u16(), 301 | 302 | 303 | 307 | 308) {
            let location = response
                .headers()
                .get(reqwest::header::LOCATION)
                .and_then(|h| h.to_str().ok())
                .ok_or("缺少 WebDAV 下载地址")?;
            send(self.client.get(download_url(location)?))?
        } else {
            checked_response(response)?
        };
        read_limited(response, MAX_CONFIG_BACKUP)
    }

    pub fn delete(&self, folder: &str, name: &str) -> Result<(), String> {
        if !super::valid_name(folder, name) {
            return Err("无效的备份文件名".into());
        }
        let path = format!("{BASE}{folder}/{name}.sidexbackup");
        match execute(self.request("DELETE", &path))?.status().as_u16() {
            200 | 204 | 404 => Ok(()),
            _ => Err("WebDAV 未确认删除备份文件".into()),
        }
    }

    pub fn inventory(&self, folder: &str) -> Result<BTreeMap<String, (u64, u64)>, String> {
        let path = format!("{BASE}{folder}/");
        let base = Url::parse(&format!("{}{path}", self.profile.endpoint))
            .map_err(|_| "无效的 WebDAV 地址")?;
        let mut items = BTreeMap::new();
        for entry in self.properties(&path, "1")? {
            let Ok(url) = base.join(&entry.href) else {
                continue;
            };
            if url.origin() != base.origin()
                || url.query().is_some()
                || url.fragment().is_some()
                || entry.directory()
            {
                continue;
            }
            let Some(id) = url
                .path()
                .strip_prefix(base.path())
                .and_then(|s| s.strip_suffix(".sidexbackup"))
            else {
                continue;
            };
            if !super::valid_name(folder, id) {
                continue;
            }
            let Some(size) = entry
                .properties()
                .find_map(|p| p.getcontentlength.as_ref()?.parse::<usize>().ok())
            else {
                continue;
            };
            if (1..=MAX_CONFIG_BACKUP).contains(&size) {
                // WebDAV addresses immutable files by exact basename only.
                items.insert(id.to_owned(), (0, size as u64));
            }
        }
        Ok(items)
    }

    pub fn list(&self, cursor: Option<String>) -> Result<Value, String> {
        let mut items = self
            .inventory("config")?
            .into_iter()
            .filter_map(|(id, (_, size))| Some((snapshot_time(&id)?, id, size)))
            .collect::<Vec<_>>();
        items.sort_unstable_by(|a, b| b.cmp(a));
        let start = match cursor {
            Some(id) => {
                items
                    .iter()
                    .position(|(_, name, _)| *name == id)
                    .ok_or("备份列表已变化，请刷新")?
                    + 1
            }
            None => 0,
        };
        let mut page = items
            .into_iter()
            .skip(start)
            .take(PAGE + 1)
            .collect::<Vec<_>>();
        let next = if page.len() > PAGE {
            page.pop();
            page.last().map(|i| i.1.clone())
        } else {
            None
        };
        let entries = page
            .into_iter()
            .map(|(time, id, size)| json!({"snapshotId":id,"createdAtMs":time,"size":size}))
            .collect::<Vec<_>>();
        Ok(json!({"items":entries, "cursor": next}))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_verified_https_download_redirects_can_use_unsigned_get() {
        assert!(download_url("https://storage.example/path?token=test").is_ok());
        for unsafe_url in [
            "http://example.com/path",
            "file:///private",
            "https://user:pass@example.com",
            "/login",
        ] {
            assert!(download_url(unsafe_url).is_err());
        }
    }

    #[test]
    fn presets_are_pinned_to_their_webdav_root() {
        for (provider, endpoint) in [
            (Provider::Pan123, "https://webdav.123pan.cn/webdav/"),
            (Provider::Jianguoyun, "https://dav.jianguoyun.com/dav/"),
        ] {
            assert!(Profile::new(provider, endpoint, "a", "b").is_ok());
            assert!(Profile::new(provider, "https://example.org/", "a", "b").is_err());
        }
    }
}

//! User-selected `AutoBackup` exports. Never send the file, a token or an OAuth URL to the webview.
use super::{baidu::plan_upload, snapshot::cipher, v2_archive::open};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::{fs, io::Read, path::Path};

const MAGIC: &[u8] = b"ABPROFILE1";
const LIMIT: u64 = 256 * 1024;

#[derive(Serialize, Deserialize, PartialEq)]
pub(super) struct AppCredentials {
    #[serde(
        alias = "appKey",
        alias = "AppKey",
        alias = "client_id",
        alias = "clientId"
    )]
    pub app_key: String,
    #[serde(
        alias = "secretKey",
        alias = "SecretKey",
        alias = "client_secret",
        alias = "clientSecret"
    )]
    pub secret_key: String,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        alias = "appName",
        alias = "folder"
    )]
    pub app_name: Option<String>,
}

impl AppCredentials {
    pub fn validate(mut self) -> Result<Self, String> {
        self.app_key = self.app_key.trim().to_owned();
        self.secret_key = self.secret_key.trim().to_owned();
        for key in [&self.app_key, &self.secret_key] {
            if key.is_empty() || key.len() > 512 || !key.bytes().all(|b| b.is_ascii_graphic()) {
                return Err("请输入有效的 AppKey 和 SecretKey".into());
            }
        }
        if let Some(name) = &self.app_name {
            plan_upload(name, "config", "check", b"x").map_err(|_| "无效的百度应用目录名")?;
        }
        Ok(self)
    }
}

#[derive(Deserialize)]
pub(super) struct Tokens {
    #[serde(alias = "accessToken")]
    pub access_token: String,
    #[serde(default, alias = "refreshToken")]
    pub refresh_token: Option<String>,
}

pub(super) struct Profile {
    pub app: AppCredentials,
    pub tokens: Option<Tokens>,
    pub expires_at_ms: Option<u64>,
}

pub(super) fn read(path: &Path, password: &str) -> Result<Profile, String> {
    let meta = fs::symlink_metadata(path).map_err(|_| "无法读取所选配置文件")?;
    if !meta.is_file() || meta.len() > LIMIT {
        return Err("请选择不超过 256 KiB 的配置文件".into());
    }
    let mut bytes = vec![];
    fs::File::open(path)
        .and_then(|f| f.take(LIMIT + 1).read_to_end(&mut bytes))
        .map_err(|_| "无法读取配置文件")?;
    if bytes.len() as u64 > LIMIT {
        return Err("配置文件过大".into());
    }
    if let Some(body) = bytes.strip_prefix(MAGIC) {
        if body.len() < 44 || password.encode_utf16().count() < 10 || password.len() > 4096 {
            return Err("请提供 AutoBackup 导出文件的原密码（至少 10 个字符）".into());
        }
        let key = cipher(password, &body[..16])?;
        bytes =
            open(&key, &body[16..], "ABPROFILE1").map_err(|_| "文件密码错误或配置文件已损坏")?;
    }
    let json: Value = serde_json::from_slice(bytes.strip_prefix(b"\xef\xbb\xbf").unwrap_or(&bytes))
        .map_err(|_| "不支持的登录配置文件")?;
    if json
        .get("version")
        .is_some_and(|v| !matches!(v.as_u64(), Some(1 | 2)))
    {
        return Err("不支持的登录配置版本".into());
    }
    let record = json.get("record").unwrap_or(&json);
    let mut app: AppCredentials =
        serde_json::from_value(record.get("app").unwrap_or(record).clone()).map_err(|_| {
            "配置文件缺少百度应用密钥，请选择本地登录配置或 AutoBackup 加密导出文件"
        })?;
    if let Some(folder) = json.get("folder").or_else(|| json.get("appName")) {
        app.app_name = Some(folder.as_str().ok_or("无效的应用目录")?.trim().to_owned());
    }
    let mut tokens = record
        .get("tokens")
        .filter(|v| !v.is_null())
        .or_else(|| {
            (record.get("access_token").is_some() || record.get("accessToken").is_some())
                .then_some(record)
        })
        .map(|v| serde_json::from_value::<Tokens>(v.clone()).map_err(|_| "登录令牌格式错误"))
        .transpose()?;
    // AutoBackup only renews standard tokens. Its directory grants require reauthorization.
    if record["app"]["directory"] == true {
        if let Some(t) = &mut tokens {
            t.refresh_token = None;
        }
    }
    if let Some(t) = &tokens {
        if t.access_token.trim().is_empty()
            || t.access_token.len() > 8192
            || t.refresh_token.as_ref().is_some_and(|v| v.len() > 8192)
        {
            return Err("无效的百度登录令牌".into());
        }
    }
    let expires_at_ms = record["expiresAtMs"]
        .as_u64()
        .or_else(|| record["expires_at"].as_u64()?.checked_mul(1000));
    Ok(Profile {
        app: app.validate()?,
        tokens,
        expires_at_ms,
    })
}

//! Baidu device authorization. Only the short user code is sent to the webview.
use super::{
    baidu::{AuthState, ReqwestTransport, TRANSIENT},
    login::AppCredentials,
    runtime::{random_id, BackupRuntime},
};
use reqwest::blocking::RequestBuilder;
use serde::Deserialize;
use serde_json::{json, Value};
use std::time::{Duration, Instant};

pub(super) const PAGE: &str = "https://openapi.baidu.com/device";
const DEVICE_SCOPE: &str = "basic,netdisk";
const UNAVAILABLE: &str = "无法连接百度授权服务，请稍后重试";
const EXPIRED: &str = "百度设备码已过期，请重新登录";

pub(super) type Reply = Result<(u16, Value), String>;

pub(super) fn send(request: RequestBuilder) -> Reply {
    let response = request
        .timeout(Duration::from_secs(15))
        .send()
        .map_err(|_| UNAVAILABLE)?;
    let status = response.status().as_u16();
    if matches!(status, 408 | 429 | 500..=599) {
        return Ok((status, Value::Null));
    }
    Ok((status, response.json().map_err(|_| "百度授权响应无效")?))
}

fn check(status: u16, value: &Value) -> Result<(), String> {
    let message = match value["error"].as_str() {
        Some("authorization_declined" | "access_denied") => "已拒绝百度授权，请重新登录",
        Some("expired_token") => EXPIRED,
        Some("invalid_grant") => "百度未接受本次设备码，请确认使用的是当前登录窗口中的设备码",
        Some("invalid_client") => "百度应用凭据无效，请核对 AppKey 和 SecretKey",
        Some("invalid_scope" | "unauthorized_client" | "unsupported_grant_type") => {
            "请确认百度应用已开通网盘权限并支持设备码授权，或使用目录授权"
        }
        _ if status == 429 => "百度授权请求过于频繁，请稍后重试",
        None if (200..300).contains(&status) && value.get("error").is_none() => return Ok(()),
        _ => "百度设备码授权失败，请检查应用凭据和网盘权限",
    };
    Err(message.into())
}

#[derive(Deserialize)]
struct Challenge {
    device_code: String,
    user_code: String,
    expires_in: u64,
    #[serde(default)]
    interval: u64,
}

pub(super) struct Attempt {
    pub id: String,
    pub deadline: Instant,
    stage: Stage,
    interval: Duration,
    next_poll: Instant,
}

// The device code is single use. Never redeem it again while retrying uinfo.
enum Stage {
    Redeem(String),
    Verify {
        auth: AuthState,
        refresh: Option<String>,
    },
}

pub(super) enum Poll {
    Pending(Value),
    Verified {
        account: String,
        auth: AuthState,
        refresh: Option<String>,
    },
}

impl Attempt {
    pub fn start(
        app_key: &str,
        send: impl FnOnce(RequestBuilder) -> Reply,
    ) -> Result<(Self, Value), String> {
        let request = ReqwestTransport::new()?
            .0
            .get("https://openapi.baidu.com/oauth/2.0/device/code")
            .query(&[
                ("response_type", "device_code"),
                ("client_id", app_key),
                ("scope", DEVICE_SCOPE),
            ]);
        let (status, value) = send(request)?;
        check(status, &value)?;
        let challenge: Challenge =
            serde_json::from_value(value).map_err(|_| "百度设备码响应无效")?;
        let lifetime = challenge.expires_in.min(1800);
        let interval = Duration::from_secs(challenge.interval.max(5));
        if challenge.device_code.trim().is_empty()
            || challenge.device_code.len() > 4096
            || !(1..=64).contains(&challenge.user_code.len())
            || !challenge
                .user_code
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'-')
            || interval.as_secs() >= lifetime
        {
            return Err("百度设备码响应无效".into());
        }
        let now = Instant::now();
        let attempt = Self {
            id: random_id(),
            stage: Stage::Redeem(challenge.device_code),
            deadline: now + Duration::from_secs(lifetime),
            next_poll: now + interval,
            interval,
        };
        let display = json!({"attemptId":attempt.id,"userCode":challenge.user_code,"retryAfterMs":interval.as_millis()});
        Ok((attempt, display))
    }

    pub fn poll(
        &mut self,
        now: Instant,
        app: &AppCredentials,
        send: impl FnOnce(RequestBuilder) -> Reply,
        verify: impl FnOnce(&str) -> Result<String, String>,
    ) -> Result<Poll, String> {
        if now >= self.deadline {
            return Err(EXPIRED.into());
        }
        if now < self.next_poll {
            return Ok(self.pending(now));
        }
        if let Stage::Redeem(code) = &self.stage {
            let request = ReqwestTransport::new()?
                .0
                .post("https://openapi.baidu.com/oauth/2.0/token")
                .form(&[
                    ("grant_type", "device_token"),
                    ("client_id", &app.app_key),
                    ("client_secret", &app.secret_key),
                    ("code", code),
                ]);
            let (status, mut value) = match send(request) {
                Err(e) if e == UNAVAILABLE || e == TRANSIENT => return Ok(self.retry(now, true)),
                result => result?,
            };
            let error = value["error"].as_str();
            if matches!(status, 408 | 429 | 500..=599) || error == Some("slow_down") {
                return Ok(self.retry(now, true));
            }
            if matches!(
                error,
                Some("authorization_pending" | "temporarily_unavailable")
            ) {
                return Ok(self.retry(now, false));
            }
            check(status, &value)?;
            // RFC 6749 §5.1 permits omission only when the granted scope
            // equals the requested one. Never override an explicit restriction.
            if let Some(fields) = value.as_object_mut() {
                fields.entry("scope").or_insert_with(|| json!(DEVICE_SCOPE));
            }
            let auth = BackupRuntime::local_token(&value)?;
            let refresh = value["refresh_token"]
                .as_str()
                .filter(|s| !s.is_empty())
                .map(str::to_owned);
            self.stage = Stage::Verify { auth, refresh };
        }
        let Stage::Verify { auth, refresh } = &self.stage else {
            unreachable!()
        };
        if auth.expires_at_ms <= super::runtime::now() {
            return Err("百度授权已过期，请重新登录".into());
        }
        match verify(&auth.access_token) {
            Ok(account) => Ok(Poll::Verified {
                account,
                auth: auth.clone(),
                refresh: refresh.clone(),
            }),
            Err(e) if e == TRANSIENT => Ok(self.retry(now, true)),
            Err(e) => Err(e),
        }
    }

    fn retry(&mut self, now: Instant, slow_down: bool) -> Poll {
        if slow_down {
            self.interval += Duration::from_secs(5);
        }
        let received = Instant::now().max(now);
        self.next_poll = received + self.interval;
        self.pending(received)
    }

    fn pending(&self, now: Instant) -> Poll {
        let wait = self
            .next_poll
            .min(self.deadline)
            .saturating_duration_since(now);
        Poll::Pending(
            json!({"state":"pending","linked":false,"retryAfterMs":wait.as_millis(),
            "verifying":matches!(self.stage, Stage::Verify { .. })}),
        )
    }
}

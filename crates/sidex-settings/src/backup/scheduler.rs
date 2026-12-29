use serde::{Deserialize, Serialize};
use serde_json::Value;
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Trigger {
    Auto,
    Scheduled,
    Manual,
}
#[derive(Debug, PartialEq, Eq)]
pub enum Decision {
    Disabled,
    Idle,
    WaitUntil(u64),
    Offline,
    NeedsAuth,
    Busy,
    Unchanged,
    Start {
        job_id: String,
        account: String,
        digest: String,
    },
    RetryAt(u64),
}
#[derive(Default, Serialize, Deserialize)]
pub struct BackupScheduler {
    account: Option<String>,
    enabled: bool,
    latest: Option<String>,
    uploaded: Option<String>,
    first_dirty: Option<u64>,
    last_change: u64,
    last_success: Option<u64>,
    #[serde(default)]
    last_scan_ms: Option<u64>,
    retry_at: Option<u64>,
    failures: usize,
    sequence: u64,
    #[serde(skip)]
    active: Option<(String, String)>,
    #[serde(skip)]
    validated: bool,
}
impl BackupScheduler {
    pub fn new() -> Self {
        Self::default()
    }
    pub fn link(&mut self, account: String) {
        if self.account.as_ref() != Some(&account) {
            let sequence = self.sequence;
            *self = Self::new();
            self.sequence = sequence;
            self.account = Some(account);
        }
        self.validated = true;
    }
    pub fn enable(&mut self, enabled: bool, _now: u64) -> Result<(), String> {
        if enabled && !self.validated {
            return Err("account required".into());
        }
        if self.enabled && !enabled {
            self.active = None;
        }
        self.enabled = enabled;
        Ok(())
    }
    pub fn changed(&mut self, digest: String, now: u64) {
        if self.latest.as_ref() != Some(&digest) {
            self.latest = Some(digest);
            self.first_dirty.get_or_insert(now);
            self.last_change = now;
        }
    }
    pub fn decide(&mut self, now: u64, online: bool, trigger: Trigger) -> Decision {
        if trigger != Trigger::Manual && !self.enabled {
            return Decision::Disabled;
        }
        if !self.validated {
            return Decision::NeedsAuth;
        }
        if self.active.is_some() {
            return Decision::Busy;
        }
        let Some(digest) = self.latest.clone() else {
            return Decision::Idle;
        };
        if self.uploaded.as_ref() == Some(&digest) {
            self.retry_at = None;
            self.failures = 0;
            self.first_dirty = None;
            return Decision::Unchanged;
        }
        if !online {
            return Decision::Offline;
        }
        if let Some(retry) = self.retry_at {
            if now < retry {
                return Decision::RetryAt(retry);
            }
        }
        if trigger == Trigger::Auto {
            let due = self
                .last_change
                .saturating_add(60_000)
                .min(self.first_dirty.unwrap_or(now).saturating_add(900_000))
                .max(self.last_success.map_or(0, |t| t.saturating_add(300_000)));
            if now < due {
                return Decision::WaitUntil(due);
            }
        }
        self.sequence = self.sequence.saturating_add(1);
        let job_id = format!("job-{}", self.sequence);
        self.active = Some((job_id.clone(), digest.clone()));
        Decision::Start {
            job_id,
            account: self.account.clone().unwrap(),
            digest,
        }
    }
    pub fn complete(&mut self, job: &str, success: bool, now: u64) -> Result<(), String> {
        if self.active.as_ref().map(|a| a.0.as_str()) != Some(job) {
            return Err("stale backup job".into());
        }
        let (_, digest) = self.active.take().unwrap();
        if success {
            self.uploaded = Some(digest);
            self.last_success = Some(now);
            self.failures = 0;
            self.retry_at = None;
            if self.latest == self.uploaded {
                self.first_dirty = None;
            } else {
                self.first_dirty = Some(self.last_change);
            }
        } else {
            let delays = [30_000, 120_000, 300_000, 900_000];
            self.retry_at = Some(now.saturating_add(delays[self.failures.min(3)]));
            self.failures = self.failures.saturating_add(1);
        }
        Ok(())
    }
    pub fn last_success_ms(&self) -> Option<u64> {
        self.last_success
    }
    pub fn scanned(&mut self, now: u64) {
        self.last_scan_ms = Some(now);
    }
    pub fn scan_due(&self, now: u64, minutes: u32) -> bool {
        if let Some(at) = self.retry_at {
            return now >= at;
        }
        self.last_scan_ms
            .is_none_or(|last| now < last || now - last >= u64::from(minutes) * 60_000)
    }
    pub fn reset_scan(&mut self) {
        self.last_scan_ms = None;
    }
    pub fn enabled(&self) -> bool {
        self.enabled
    }
    pub fn invalidate_upload(&mut self) {
        self.reset_scan();
        self.uploaded = None;
        self.retry_at = None;
        self.failures = 0;
    }
    pub fn disconnect(&mut self) {
        let seq = self.sequence;
        *self = Self::new();
        self.sequence = seq;
    }
    pub fn snapshot_state(&self) -> Result<Value, String> {
        serde_json::to_value(self).map_err(|_| "invalid scheduler state".into())
    }
    pub fn from_state(v: Value) -> Result<Self, String> {
        serde_json::from_value(v).map_err(|_| "invalid scheduler state".into())
    }
}

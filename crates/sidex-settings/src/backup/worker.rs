use super::{
    baidu::{plan_upload, RemoteBackup, UploadPlan},
    snapshot::{build_snapshot, encrypt_snapshot, snapshot_digest, BackupPolicy},
};
use serde_json::Value;
pub struct BackupJob {
    pub job_id: String,
    pub account: String,
    pub generation: u64,
    pub app_name: String,
    pub backup_set: String,
    pub snapshot_id: String,
}
pub struct PendingBackup {
    pub job_id: String,
    pub account: String,
    pub generation: u64,
    pub path: String,
    pub digest: String,
    pub encrypted: Vec<u8>,
}
#[derive(Debug, PartialEq, Eq)]
pub enum UploadFailure {
    AuthExpired,
    Transient,
    Permanent,
}
pub trait BackupGateway {
    fn current_binding(&self) -> Option<(String, u64)>;
    fn upload(
        &mut self,
        account: &str,
        plan: &UploadPlan,
        bytes: &[u8],
    ) -> Result<RemoteBackup, UploadFailure>;
    fn refresh_auth(&mut self, account: &str) -> Result<(), UploadFailure>;
}
pub trait BackupJournal {
    fn prepare(&mut self, pending: &PendingBackup) -> Result<(), String>;
    fn commit(&mut self, pending: &PendingBackup, remote: &RemoteBackup) -> Result<(), String>;
}
pub fn perform_backup(
    job: &BackupJob,
    raw: &Value,
    policy: &BackupPolicy,
    passphrase: Option<&str>,
    gateway: &mut impl BackupGateway,
    journal: &mut impl BackupJournal,
) -> Result<RemoteBackup, String> {
    let binding = Some((job.account.clone(), job.generation));
    if gateway.current_binding() != binding {
        return Err("stale account binding".into());
    }
    let pass = passphrase.ok_or("backup key required")?;
    let snapshot = build_snapshot(raw, policy)?;
    let digest = snapshot_digest(&snapshot)?;
    let encrypted = encrypt_snapshot(&snapshot, pass)?;
    let plan = plan_upload(&job.app_name, &job.backup_set, &job.snapshot_id, &encrypted)?;
    let pending = PendingBackup {
        job_id: job.job_id.clone(),
        account: job.account.clone(),
        generation: job.generation,
        path: plan.path.clone(),
        digest,
        encrypted,
    };
    journal.prepare(&pending)?;
    if gateway.current_binding() != binding {
        return Err("stale account binding".into());
    }
    let mut response = gateway.upload(&job.account, &plan, &pending.encrypted);
    if matches!(response, Err(UploadFailure::AuthExpired)) {
        gateway
            .refresh_auth(&job.account)
            .map_err(|_| "authorization refresh failed")?;
        if gateway.current_binding() != binding {
            return Err("stale account binding".into());
        }
        response = gateway.upload(&job.account, &plan, &pending.encrypted);
    }
    let remote = response.map_err(|_| "backup upload failed")?;
    if gateway.current_binding() != binding
        || remote.path != plan.path
        || remote.size != plan.size
        || remote.fs_id == 0
    {
        return Err("invalid backup result".into());
    }
    journal.commit(&pending, &remote)?;
    Ok(remote)
}

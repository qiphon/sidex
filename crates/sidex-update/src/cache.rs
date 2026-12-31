//! Shared by independent desktop processes. Never download directly over a ready installer.
use crate::{signature, Platform, UpdateConfig, UpdateError, UpdateInfo, UpdateResult};
use ed25519_dalek::VerifyingKey;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    fs::{File, TryLockError},
    path::{Path, PathBuf},
    sync::atomic::{AtomicBool, Ordering},
    time::Duration,
};
use tempfile::TempDir;

const RECEIPT: &str = "verified.json";
const PARTIAL: &str = "sidex-pending-";
const READY: &str = "sidex-ready-";

#[derive(Serialize, Deserialize)]
struct Receipt {
    version: String,
    signature: String,
}

fn receipt(directory: &Path) -> Option<Receipt> {
    let path = directory.join(RECEIPT);
    let meta = path.symlink_metadata().ok()?;
    if !meta.is_file() || meta.len() > 64 * 1024 {
        return None;
    }
    serde_json::from_slice(&std::fs::read(path).ok()?).ok()
}

/// The lock file must keep the same inode even when the cache is cleaned.
/// The OS releases the lock automatically if the owning process exits.
pub(super) struct CacheLock {
    root: PathBuf,
    _file: File,
}

impl CacheLock {
    pub fn try_acquire(root: &Path) -> UpdateResult<Option<Self>> {
        std::fs::create_dir_all(root)?;
        let file = File::options()
            .create(true)
            .truncate(false)
            .read(true)
            .write(true)
            .open(root.join("update.lock"))?;
        match file.try_lock() {
            Ok(()) => Ok(Some(Self {
                root: root.to_owned(),
                _file: file,
            })),
            Err(TryLockError::WouldBlock) => Ok(None),
            Err(TryLockError::Error(e)) => Err(e.into()),
        }
    }

    pub async fn acquire(root: &Path, cancel: &AtomicBool) -> UpdateResult<Self> {
        loop {
            if cancel.load(Ordering::Relaxed) {
                return Err(UpdateError::Cancelled);
            }
            if let Some(lock) = Self::try_acquire(root)? {
                return Ok(lock);
            }
            tokio::time::sleep(Duration::from_millis(150)).await;
        }
    }

    // Only remove abandoned staging directories and versions already installed.
    // An empty in-memory state in this process says nothing about other windows.
    pub async fn cleanup(&self, config: &UpdateConfig) -> UpdateResult<()> {
        let mut entries = tokio::fs::read_dir(&self.root).await?;
        while let Some(entry) = entries.next_entry().await? {
            if !entry.file_type().await?.is_dir() {
                continue;
            }
            let name = entry.file_name();
            let name = name.to_string_lossy();
            if name.starts_with(PARTIAL)
                || (name.starts_with(READY)
                    && receipt(&entry.path()).is_some_and(|r| !config.is_newer(&r.version)))
            {
                let _ = tokio::fs::remove_dir_all(entry.path()).await;
            }
        }
        Ok(())
    }
}

pub(super) struct Entry<'a> {
    cache: &'a CacheLock,
    directory: PathBuf,
    filename: &'static str,
    installer_hash: Option<String>,
}

impl<'a> Entry<'a> {
    pub fn new(
        cache: &'a CacheLock,
        config: &UpdateConfig,
        update: &UpdateInfo,
        archive: Option<(Platform, u64)>,
    ) -> Self {
        // Actions hashes the transport ZIP, not the installer inside it. Include the
        // archive's identity in the key. Never use remote version strings as paths.
        let identity = serde_json::json!([
            Platform::current(),
            update.version,
            update.url,
            config.pubkey,
            archive.map(|(platform, size)| (platform, size, &update.sha256hash))
        ]);
        let id = hex::encode(Sha256::digest(identity.to_string()));
        let url = update.url.as_deref().unwrap_or_default();
        let extension = Path::new(url.split(['?', '#']).next().unwrap_or_default())
            .extension()
            .and_then(|ext| ext.to_str())
            .unwrap_or_default();
        // Windows selects the installer by extension. Never copy arbitrary URL paths.
        let filename = match archive.map(|(platform, _)| platform) {
            Some(Platform::WindowsX64 | Platform::WindowsArm64) => "installer.exe",
            None if extension.eq_ignore_ascii_case("exe") => "installer.exe",
            None if extension.eq_ignore_ascii_case("msi") => "installer.msi",
            _ => "installer",
        };
        Self {
            cache,
            directory: cache.root.join(format!("{READY}{id}")),
            filename,
            installer_hash: if archive.is_some() {
                None
            } else {
                update.sha256hash.clone()
            },
        }
    }

    /// The current feed determines the target. A local receipt is never sufficient
    /// to enter Ready: verify the bytes again with the application's trusted key.
    pub async fn restore(&self, key: &VerifyingKey, version: &str) -> Option<(PathBuf, String)> {
        let dir = self.directory.clone();
        let path = dir.join(self.filename);
        let expected = self.installer_hash.clone();
        let version = version.to_owned();
        let key = *key;
        tokio::task::spawn_blocking(move || {
            if !dir.symlink_metadata().ok()?.is_dir() || !path.symlink_metadata().ok()?.is_file() {
                return None;
            }
            let record = receipt(&dir)?;
            if record.version != version {
                return None;
            }
            let bytes = std::fs::read(&path).ok()?;
            if expected.is_some_and(|hash| {
                !hash.eq_ignore_ascii_case(&hex::encode(Sha256::digest(&bytes)))
            }) {
                return None;
            }
            signature::verify(&key, &record.signature, &bytes).ok()?;
            Some((path, record.signature))
        })
        .await
        .ok()
        .flatten()
    }

    pub fn staging(&self) -> UpdateResult<TempDir> {
        Ok(tempfile::Builder::new()
            .prefix(PARTIAL)
            .tempdir_in(&self.cache.root)?)
    }

    pub fn publish(
        &self,
        staging: &TempDir,
        installer: &Path,
        version: &str,
        sig: String,
    ) -> UpdateResult<(PathBuf, String)> {
        std::fs::rename(installer, staging.path().join(self.filename))?;
        let record = Receipt {
            version: version.into(),
            signature: sig,
        };
        let mut metadata = File::create(staging.path().join(RECEIPT))?;
        serde_json::to_writer(&mut metadata, &record).map_err(std::io::Error::other)?;
        metadata.sync_all()?;
        drop(metadata);
        // A previous, invalid entry is replaced only once its replacement passed
        // verification. Both files become visible together on the same filesystem.
        if self.directory.try_exists()? {
            std::fs::remove_dir_all(&self.directory)?;
        }
        std::fs::rename(staging.path(), &self.directory)?;
        Ok((self.directory.join(self.filename), record.signature))
    }
}

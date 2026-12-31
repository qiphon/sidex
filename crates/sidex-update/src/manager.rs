//! Top-level orchestration: drives the VS Code update state machine.

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::{SystemTime, UNIX_EPOCH};

use ed25519_dalek::VerifyingKey;
use parking_lot::Mutex;
use tokio::sync::Mutex as AsyncMutex;

use crate::cache::{CacheLock, Entry};
use crate::download::{self, DownloadJob, DownloadObserver};
use crate::manifest::{self, Platform, UpdateInfo};
use crate::{
    actions, install, signature,
    state::{State, UpdateType},
    UpdateChannel, UpdateError, UpdateResult,
};

/// Configuration snapshot for the update manager.
#[derive(Debug, Clone)]
pub struct UpdateConfig {
    /// Feed endpoints (tried in order).
    pub endpoints: Vec<String>,
    /// Base-64 Minisign public key (as stored in `tauri.conf.json`).
    pub pubkey: Option<String>,
    /// Currently running product version (e.g. `0.1.2`).
    pub current_version: String,
    /// Directory where downloaded artifacts are cached.
    pub cache_dir: PathBuf,
    /// Bundle format for this build (`Archive` on mac/linux, `Setup` on win).
    pub update_type: UpdateType,
    /// HTTP user agent sent with requests.
    pub user_agent: String,
}

impl UpdateConfig {
    fn automatic(&self) -> bool {
        self.endpoints.iter().any(|e| e == manifest::RELEASES)
    }

    pub(crate) fn is_newer(&self, version: &str) -> bool {
        if self.automatic() {
            manifest::newer_build(
                version,
                &self.current_version,
                option_env!("GITHUB_RUN_NUMBER").and_then(|s| s.parse().ok()),
            )
        } else {
            manifest::is_newer(version, &self.current_version)
        }
    }
}

/// Subscribes to state transitions so callers (e.g. Tauri command layer)
/// can forward them to the UI.
pub trait UpdateObserver: Send + Sync {
    fn on_state_change(&self, state: &State);
}

/// Core update manager. Cheap to clone; internal state is shared.
#[derive(Clone)]
pub struct UpdateManager {
    inner: Arc<Inner>,
}

struct Inner {
    config: UpdateConfig,
    installation: install::Installation,
    pubkey: Option<VerifyingKey>,
    client: reqwest::Client,
    state: Mutex<State>,
    last_artifact: Mutex<Option<(PathBuf, String)>>,
    cancel: Mutex<Option<Arc<AtomicBool>>>,
    observer: Mutex<Option<Arc<dyn UpdateObserver>>>,
    busy: AsyncMutex<()>,
}

impl UpdateManager {
    /// Construct a new manager.
    ///
    /// When `config.pubkey` fails to parse the manager still operates but
    /// signature verification will reject every download. Callers can
    /// surface the [`UpdateError::SignatureInvalid`] returned by
    /// [`Self::download_update`] in that case.
    pub fn new(config: UpdateConfig) -> UpdateResult<Self> {
        let pubkey = match &config.pubkey {
            Some(raw) => Some(signature::decode_public_key(raw)?),
            None => None,
        };
        let client = reqwest::Client::builder()
            .user_agent(&config.user_agent)
            .build()?;

        Ok(Self {
            inner: Arc::new(Inner {
                installation: install::Installation::current()?,
                pubkey,
                client,
                state: Mutex::new(State::idle(config.update_type)),
                last_artifact: Mutex::new(None),
                cancel: Mutex::new(None),
                observer: Mutex::new(None),
                busy: AsyncMutex::new(()),
                config,
            }),
        })
    }

    /// Canonical identity used to coordinate windows of the same installation.
    pub fn executable(&self) -> &Path {
        self.inner.installation.executable()
    }

    /// Resolve the relaunch target before asking other windows to shut down.
    pub fn install_root(&self) -> UpdateResult<&Path> {
        self.inner.installation.root()
    }

    /// Registers the sink for state-change notifications.
    pub fn set_observer(&self, observer: Arc<dyn UpdateObserver>) {
        *self.inner.observer.lock() = Some(observer);
    }

    /// Snapshots the current state.
    pub fn state(&self) -> State {
        self.inner.state.lock().clone()
    }

    /// Performs an update check and transitions into
    /// [`State::AvailableForDownload`] or back to [`State::Idle`].
    pub async fn check_for_updates(&self, explicit: bool) -> UpdateResult<()> {
        self.check_channel(explicit, UpdateChannel::Release).await
    }

    pub async fn check_channel(&self, explicit: bool, channel: UpdateChannel) -> UpdateResult<()> {
        let guard = self.inner.busy.lock().await;
        if matches!(self.state(), State::Ready { .. } | State::Updating { .. }) {
            return Ok(());
        }
        self.transition(State::CheckingForUpdates { explicit });

        let Some(platform) = Platform::current() else {
            self.transition(State::idle_not_available(self.inner.config.update_type));
            return Ok(());
        };

        let automatic = self.inner.config.automatic();
        let result = match channel {
            UpdateChannel::Release => {
                manifest::fetch_manifest(&self.inner.client, &self.inner.config.endpoints)
                    .await
                    .map(Some)
            }
            UpdateChannel::Actions if automatic => {
                actions::fetch(&self.inner.client, platform).await
            }
            UpdateChannel::Actions => Err(UpdateError::NotConfigured),
        };
        let Some(manifest) = result.inspect_err(|e| {
            self.transition(State::idle_with_error(
                self.inner.config.update_type,
                e.to_string(),
            ));
        })?
        else {
            self.transition(State::idle_not_available(self.inner.config.update_type));
            return Ok(());
        };
        if !self.inner.config.is_newer(&manifest.version) {
            self.transition(State::idle_not_available(self.inner.config.update_type));
            return Ok(());
        }

        let Some(release) = manifest.release_for(platform) else {
            self.transition(State::idle_not_available(self.inner.config.update_type));
            return Ok(());
        };

        let update = UpdateInfo::from_manifest(&manifest, release);
        if automatic && self.inner.pubkey.is_none() {
            let err = UpdateError::SignatureInvalid("Missing GitHub release public key".into());
            self.transition(State::idle_with_error(
                self.inner.config.update_type,
                err.to_string(),
            ));
            return Err(err);
        }
        // Custom feeds normally ask for confirmation. An already verified
        // installer can go straight to Ready without another download prompt.
        if !automatic {
            if let Some(artifact) = self.cached_release(&update).await {
                self.ready(update, explicit, artifact);
                return Ok(());
            }
        }
        self.transition(State::AvailableForDownload {
            update,
            can_install: Some(!automatic),
        });
        if automatic {
            let archive = if channel == UpdateChannel::Actions {
                Some((
                    platform,
                    release.size.ok_or_else(|| {
                        UpdateError::MalformedManifest("missing artifact size".into())
                    })?,
                ))
            } else {
                None
            };
            return self.download_known(guard, explicit, archive).await;
        }
        Ok(())
    }

    /// Downloads the already-known-available update and transitions into
    /// [`State::Ready`] (desktop) or [`State::Downloaded`] (background).
    pub async fn download_update(&self, explicit: bool) -> UpdateResult<()> {
        if explicit && matches!(self.state(), State::Idle { .. }) {
            self.check_for_updates(true).await?;
            if !matches!(self.state(), State::AvailableForDownload { .. }) {
                return Ok(());
            }
        }
        self.download_known(self.inner.busy.lock().await, explicit, None)
            .await
    }

    async fn download_known(
        &self,
        _guard: tokio::sync::MutexGuard<'_, ()>,
        explicit: bool,
        archive: Option<(Platform, u64)>,
    ) -> UpdateResult<()> {
        let update = match self.state() {
            State::AvailableForDownload { update, .. } => update,
            other => return Err(UpdateError::InvalidState(other.kind())),
        };

        let cancel = Arc::new(AtomicBool::new(false));
        *self.inner.cancel.lock() = Some(cancel.clone());
        let result = self.stage(&update, explicit, archive, cancel).await;
        *self.inner.cancel.lock() = None;
        match result {
            Ok(artifact) => {
                self.ready(update, explicit, artifact);
                Ok(())
            }
            Err(err) => {
                self.transition(State::idle_with_error(
                    self.inner.config.update_type,
                    err.to_string(),
                ));
                Err(err)
            }
        }
    }

    fn ready(&self, update: UpdateInfo, explicit: bool, artifact: (PathBuf, String)) {
        *self.inner.last_artifact.lock() = Some(artifact);
        self.transition(State::Ready {
            update,
            explicit,
            overwrite: false,
        });
    }

    async fn cached_release(&self, update: &UpdateInfo) -> Option<(PathBuf, String)> {
        let config = &self.inner.config;
        let key = self.inner.pubkey.as_ref()?;
        // A manifest-only check still works with an unavailable cache. Report
        // write errors if the user actually requests the download.
        let lock = CacheLock::try_acquire(&config.cache_dir).ok()??;
        Entry::new(&lock, config, update, None)
            .restore(key, &update.version)
            .await
    }

    async fn stage(
        &self,
        update: &UpdateInfo,
        explicit: bool,
        archive: Option<(Platform, u64)>,
        cancel: Arc<AtomicBool>,
    ) -> UpdateResult<(PathBuf, String)> {
        let url = update
            .url
            .as_deref()
            .ok_or_else(|| UpdateError::MalformedManifest("manifest entry missing url".into()))?;
        let key = self
            .inner
            .pubkey
            .ok_or_else(|| UpdateError::SignatureInvalid("missing updater key".into()))?;
        let config = &self.inner.config;
        let lock = CacheLock::acquire(&config.cache_dir, &cancel).await?;
        let entry = Entry::new(&lock, config, update, archive);
        // Another process may have finished while we were waiting for the lock.
        if let Some(artifact) = entry.restore(&key, &update.version).await {
            return Ok(artifact);
        }
        lock.cleanup(config).await?;
        let staging = entry.staging()?;
        let destination = staging.path().join("download");
        let start = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_or(0, |d| d.as_secs());
        self.transition(State::Downloading {
            update: Some(update.clone()),
            explicit,
            overwrite: false,
            downloaded_bytes: Some(0),
            total_bytes: None,
            start_time: Some(start),
        });
        let observer = ProgressBridge {
            manager: self.clone(),
            update: update.clone(),
            explicit,
            start_time: start,
        };
        let job = DownloadJob {
            url,
            destination: &destination,
            expected_sha256: update.sha256hash.as_deref(),
            expected_size: archive.map(|(_, size)| size),
            cancel: cancel.clone(),
        };
        let path = download::download(&self.inner.client, &job, &observer).await?;
        let (installer, sig) = if let Some((platform, _)) = archive {
            let name = manifest::asset_name(platform, &update.version)
                .ok_or(UpdateError::NoReleaseForPlatform)?;
            let unpacked = tokio::task::spawn_blocking(move || actions::unpack(&path, &name, &key))
                .await
                .map_err(|e| UpdateError::Io(std::io::Error::other(e)))??;
            tokio::fs::remove_file(&destination).await?;
            unpacked
        } else {
            let sig = self.verify_signature(&path, url).await?;
            (path, sig)
        };
        if cancel.load(Ordering::Relaxed) {
            return Err(UpdateError::Cancelled);
        }
        entry.publish(&staging, &installer, &update.version, sig)
    }

    /// Applies the staged update by invoking the platform installer.
    ///
    /// Used primarily on Windows where the installer runs and the
    /// application quits itself. On macOS / Linux the desktop command
    /// coordinates window shutdown before calling this method.
    pub async fn apply_update(&self) -> UpdateResult<()> {
        let _guard = self
            .inner
            .busy
            .try_lock()
            .map_err(|_| UpdateError::InvalidState(self.state().kind()))?;
        let (update, explicit) = match self.state() {
            State::Ready {
                update, explicit, ..
            }
            | State::Downloaded {
                update, explicit, ..
            } => (update, explicit),
            other => return Err(UpdateError::InvalidState(other.kind())),
        };

        self.transition(State::Updating {
            update: update.clone(),
            current_progress: None,
            max_progress: None,
            explicit,
        });

        let (artifact, sig) = self
            .inner
            .last_artifact
            .lock()
            .clone()
            .ok_or_else(|| UpdateError::InstallFailed("no staged artifact".into()))?;

        async {
            let key = self
                .inner
                .pubkey
                .as_ref()
                .ok_or_else(|| UpdateError::SignatureInvalid("missing updater key".into()))?;
            let bytes = tokio::fs::read(&artifact).await?;
            signature::verify(key, &sig, &bytes)?;
            drop(bytes);
            install::install_at(&artifact, self.install_root()?).await
        }
        .await
        .inspect_err(|e| {
            self.transition(State::idle_with_error(
                self.inner.config.update_type,
                e.to_string(),
            ));
        })?;

        self.transition(State::Ready {
            update,
            explicit,
            overwrite: false,
        });
        Ok(())
    }

    /// Cancels an in-flight download.
    pub fn cancel(&self) {
        if let Some(cancel) = self.inner.cancel.lock().clone() {
            cancel.store(true, Ordering::Relaxed);
        }
    }

    /// Cleans up stale artifacts from the cache directory.
    pub async fn cleanup_cache(&self) -> UpdateResult<()> {
        let config = &self.inner.config;
        if let Some(lock) = CacheLock::try_acquire(&config.cache_dir)? {
            lock.cleanup(config).await?;
        }
        Ok(())
    }

    async fn verify_signature(&self, artifact: &Path, url: &str) -> UpdateResult<String> {
        let pubkey = self
            .inner
            .pubkey
            .as_ref()
            .ok_or_else(|| UpdateError::SignatureInvalid("missing updater key".into()))?;
        let sig_url = format!("{url}.sig");
        let sig = match self.inner.client.get(&sig_url).send().await {
            Ok(r) if r.status().is_success() => r.text().await?,
            Ok(r) => {
                return Err(UpdateError::SignatureInvalid(format!(
                    "fetching {sig_url} returned status {}",
                    r.status()
                )));
            }
            Err(e) => {
                return Err(UpdateError::SignatureInvalid(format!(
                    "could not fetch {sig_url}: {e}"
                )));
            }
        };

        let payload = tokio::fs::read(artifact).await?;
        signature::verify(pubkey, &sig, &payload)?;
        Ok(sig)
    }

    #[allow(clippy::needless_pass_by_value)]
    fn transition(&self, next: State) {
        *self.inner.state.lock() = next.clone();
        if let Some(observer) = self.inner.observer.lock().clone() {
            observer.on_state_change(&next);
        }
    }
}

struct ProgressBridge {
    manager: UpdateManager,
    update: UpdateInfo,
    explicit: bool,
    start_time: u64,
}

impl DownloadObserver for ProgressBridge {
    fn on_progress(&self, downloaded: u64, total: Option<u64>) {
        self.manager.transition(State::Downloading {
            update: Some(self.update.clone()),
            explicit: self.explicit,
            overwrite: false,
            downloaded_bytes: Some(downloaded),
            total_bytes: total,
            start_time: Some(self.start_time),
        });
    }
}

#[cfg(test)]
mod tests;

use super::*;
use base64::{engine::general_purpose::STANDARD, Engine};
use ed25519_dalek::{Signer, SigningKey};
use sha2::{Digest, Sha256};
use std::io::{Cursor, Write};
use std::sync::atomic::AtomicUsize;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;

const INSTALLER: &[u8] = b"signed installer";
const VERSION: &str = "0.3.0-preview.400";

struct Source {
    config: UpdateConfig,
    requests: Arc<AtomicUsize>,
    zip: Vec<u8>,
    _cache: tempfile::TempDir,
}

impl Source {
    async fn start() -> Self {
        let key = SigningKey::from_bytes(&[9; 32]);
        let mut public = b"Ed12345678".to_vec();
        public.extend(key.verifying_key().to_bytes());
        let mut sig = b"Ed12345678".to_vec();
        sig.extend(key.sign(INSTALLER).to_bytes());
        let sig = STANDARD.encode(sig);
        let mut zip = zip::ZipWriter::new(Cursor::new(Vec::new()));
        for (name, data) in [
            ("SideX.app.tar.gz", INSTALLER),
            ("SideX.app.tar.gz.sig", sig.as_bytes()),
        ] {
            zip.start_file(name, zip::write::SimpleFileOptions::default())
                .unwrap();
            zip.write_all(data).unwrap();
        }
        let zip = zip.finish().unwrap().into_inner();
        let archive = zip.clone();
        let cache = tempfile::tempdir().unwrap();
        let requests = Arc::new(AtomicUsize::new(0));
        let count = requests.clone();
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let origin = format!("http://{}", listener.local_addr().unwrap());
        let url = origin.clone();
        tokio::spawn(async move {
            while let Ok((mut socket, _)) = listener.accept().await {
                let mut request = [0; 2048];
                let len = socket.read(&mut request).await.unwrap();
                let path = std::str::from_utf8(&request[..len])
                    .unwrap()
                    .split_whitespace()
                    .nth(1)
                    .unwrap();
                let manifest = serde_json::json!({
                    "version":VERSION, "platforms": {
                        (Platform::current().unwrap().as_str()): {"url":format!("{url}/installer.exe")}
                    }
                }).to_string();
                let body = match path {
                    "/manifest" => manifest.as_bytes(),
                    "/installer.exe.sig" => sig.as_bytes(),
                    _ => {
                        count.fetch_add(1, Ordering::SeqCst);
                        // Leave time for a second manager to try to download the same update.
                        tokio::time::sleep(std::time::Duration::from_millis(60)).await;
                        if path == "/actions.zip" {
                            archive.as_slice()
                        } else {
                            INSTALLER
                        }
                    }
                };
                let response = format!(
                    "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                    body.len()
                );
                let _ = socket.write_all(response.as_bytes()).await;
                let _ = socket.write_all(body).await;
            }
        });
        Self {
            config: UpdateConfig {
                endpoints: vec![format!("{origin}/manifest")],
                pubkey: Some(STANDARD.encode(public)),
                current_version: "0.2.0".into(),
                cache_dir: cache.path().to_owned(),
                update_type: UpdateType::Setup,
                user_agent: "sidex-update-test".into(),
            },
            zip,
            requests,
            _cache: cache,
        }
    }

    fn window(&self) -> UpdateManager {
        UpdateManager::new(self.config.clone()).unwrap()
    }

    async fn release(&self, manager: &UpdateManager) {
        manager.check_for_updates(false).await.unwrap();
        if matches!(manager.state(), State::AvailableForDownload { .. }) {
            manager.download_update(true).await.unwrap();
        }
        assert!(matches!(manager.state(), State::Ready { .. }));
    }

    async fn actions(&self, manager: &UpdateManager, version: &str) {
        let update = UpdateInfo {
            version: version.into(),
            url: Some(self.config.endpoints[0].replace("manifest", "actions.zip")),
            product_version: None,
            timestamp: None,
            sha256hash: Some(hex::encode(Sha256::digest(&self.zip))),
            release_notes: None,
        };
        manager.transition(State::AvailableForDownload {
            update,
            can_install: Some(false),
        });
        manager
            .download_known(
                manager.inner.busy.lock().await,
                false,
                Some((Platform::DarwinArm64, self.zip.len() as u64)),
            )
            .await
            .unwrap();
        assert!(matches!(manager.state(), State::Ready { .. }));
    }
}

#[derive(Default)]
struct Downloads(AtomicUsize);
impl UpdateObserver for Downloads {
    fn on_state_change(&self, state: &State) {
        if matches!(state, State::Downloading { .. }) {
            self.0.fetch_add(1, Ordering::SeqCst);
        }
    }
}

fn staged(manager: &UpdateManager) -> PathBuf {
    manager
        .inner
        .last_artifact
        .lock()
        .as_ref()
        .unwrap()
        .0
        .clone()
}

#[tokio::test]
async fn second_window_recovers_ready_after_cleanup_without_downloading() {
    let server = Source::start().await;
    let first = server.window();
    server.release(&first).await;
    let path = staged(&first);
    let second = server.window();
    second.cleanup_cache().await.unwrap();
    assert!(path.is_file());
    let observer = Arc::new(Downloads::default());
    second.set_observer(observer.clone());
    second.check_for_updates(false).await.unwrap();
    assert!(matches!(second.state(), State::Ready { .. }));
    assert_eq!(staged(&second), path);
    assert_eq!(observer.0.load(Ordering::SeqCst), 0);
    assert_eq!(server.requests.load(Ordering::SeqCst), 1);
}

#[tokio::test]
async fn simultaneous_windows_fetch_one_release() {
    let server = Source::start().await;
    let a = server.window();
    let b = server.window();
    tokio::join!(server.release(&a), server.release(&b));
    assert_eq!(server.requests.load(Ordering::SeqCst), 1);
    assert_eq!(staged(&a), staged(&b));
}

#[tokio::test]
async fn actions_reuses_verified_installer_and_separates_macos_versions() {
    let server = Source::start().await;
    let first = server.window();
    server.actions(&first, VERSION).await;
    let same = server.window();
    server.actions(&same, VERSION).await;
    let next = server.window();
    server.actions(&next, "0.3.0-preview.401").await;
    assert_eq!(staged(&first), staged(&same));
    assert_ne!(staged(&first), staged(&next));
    assert_eq!(server.requests.load(Ordering::SeqCst), 2);
}

#[tokio::test]
async fn damaged_or_missing_installer_is_downloaded_again() {
    let server = Source::start().await;
    let first = server.window();
    server.release(&first).await;
    let path = staged(&first);
    std::fs::write(&path, b"tampered").unwrap();
    server.release(&server.window()).await;
    assert_eq!(std::fs::read(&path).unwrap(), INSTALLER);
    std::fs::remove_file(&path).unwrap();
    server.release(&server.window()).await;
    assert_eq!(std::fs::read(path).unwrap(), INSTALLER);
    assert_eq!(server.requests.load(Ordering::SeqCst), 3);
}

#[tokio::test]
async fn failed_download_with_same_filename_does_not_erase_ready_release() {
    let server = Source::start().await;
    let first = server.window();
    server.release(&first).await;
    let second = server.window();
    let State::Ready { mut update, .. } = first.state() else {
        unreachable!()
    };
    update.sha256hash = Some("0".repeat(64));
    second.transition(State::AvailableForDownload {
        update,
        can_install: Some(true),
    });
    assert!(matches!(
        second.download_update(false).await,
        Err(UpdateError::IntegrityMismatch { .. })
    ));
    assert_eq!(std::fs::read(staged(&first)).unwrap(), INSTALLER);
}

#[tokio::test]
async fn separate_processes_share_one_download() {
    const DIR: &str = "SIDEX_TEST_UPDATE_CACHE";
    if let Some(dir) = std::env::var_os(DIR) {
        let manager = UpdateManager::new(UpdateConfig {
            cache_dir: dir.into(),
            endpoints: vec![std::env::var("SIDEX_TEST_MANIFEST").unwrap()],
            pubkey: Some(std::env::var("SIDEX_TEST_PUBLIC_KEY").unwrap()),
            current_version: "0.2.0".into(),
            update_type: UpdateType::Setup,
            user_agent: "sidex-update-test".into(),
        })
        .unwrap();
        manager.check_for_updates(false).await.unwrap();
        if matches!(manager.state(), State::AvailableForDownload { .. }) {
            manager.download_update(false).await.unwrap();
        }
        assert!(matches!(manager.state(), State::Ready { .. }));
        assert_eq!(std::fs::read(staged(&manager)).unwrap(), INSTALLER);
        return;
    }
    let server = Source::start().await;
    let launch = || {
        tokio::process::Command::new(std::env::current_exe().unwrap())
            .args([
                "--exact",
                "manager::tests::separate_processes_share_one_download",
            ])
            .env(DIR, &server.config.cache_dir)
            .env("SIDEX_TEST_MANIFEST", &server.config.endpoints[0])
            .env(
                "SIDEX_TEST_PUBLIC_KEY",
                server.config.pubkey.as_ref().unwrap(),
            )
            .spawn()
            .unwrap()
    };
    let (mut a, mut b) = (launch(), launch());
    let (first, second) = tokio::join!(a.wait(), b.wait());
    assert!(first.unwrap().success() && second.unwrap().success());
    assert_eq!(server.requests.load(Ordering::SeqCst), 1);
}

#[tokio::test]
async fn cleanup_keeps_pending_update_until_installed() {
    let mut server = Source::start().await;
    let window = server.window();
    server.release(&window).await;
    let package = staged(&window);
    drop(window);
    server.window().cleanup_cache().await.unwrap();
    assert!(package.is_file());
    server.config.current_version = VERSION.into();
    server.window().cleanup_cache().await.unwrap();
    assert!(!package.exists());
}

#[tokio::test]
async fn cancelled_waiter_does_not_remove_the_active_download() {
    let server = Source::start().await;
    let a = server.window();
    let b = server.window();
    a.check_for_updates(false).await.unwrap();
    b.check_for_updates(false).await.unwrap();
    let first = async {
        a.download_update(false).await.unwrap();
    };
    let second = async {
        while server.requests.load(Ordering::SeqCst) == 0 {
            tokio::task::yield_now().await;
        }
        tokio::join!(
            async {
                assert!(matches!(
                    b.download_update(false).await,
                    Err(UpdateError::Cancelled)
                ));
            },
            async {
                tokio::time::sleep(std::time::Duration::from_millis(10)).await;
                b.cancel();
            }
        );
    };
    tokio::join!(first, second);
    assert_eq!(std::fs::read(staged(&a)).unwrap(), INSTALLER);
    assert_eq!(server.requests.load(Ordering::SeqCst), 1);
}

#[tokio::test]
async fn automatic_check_reuses_signed_package_and_rejects_invalid_receipt() {
    let mut server = Source::start().await;
    // The local manifest answers first. Keep the production automatic download mode.
    server.config.endpoints.push(manifest::RELEASES.to_owned());
    let first = server.window();
    first.check_for_updates(false).await.unwrap();
    let second = server.window();
    let observer = Arc::new(Downloads::default());
    second.set_observer(observer.clone());
    second.check_for_updates(false).await.unwrap();
    assert_eq!(staged(&first), staged(&second));
    assert_eq!(observer.0.load(Ordering::SeqCst), 0);
    assert_eq!(server.requests.load(Ordering::SeqCst), 1);
    let record = staged(&first).with_file_name("verified.json");
    std::fs::write(
        record,
        serde_json::json!({"version":VERSION,"signature":"broken"}).to_string(),
    )
    .unwrap();
    server.window().check_for_updates(false).await.unwrap();
    assert_eq!(server.requests.load(Ordering::SeqCst), 2);
}

#[tokio::test]
async fn unavailable_cache_does_not_break_manifest_only_checks() {
    let mut server = Source::start().await;
    server.config.cache_dir.push("not-a-directory");
    std::fs::write(&server.config.cache_dir, b"unrelated").unwrap();
    let window = server.window();
    window.check_for_updates(false).await.unwrap();
    assert!(matches!(window.state(), State::AvailableForDownload { .. }));
    assert!(window.download_update(true).await.is_err());
    assert!(matches!(window.state(), State::Idle { error: Some(_), .. }));
    assert_eq!(server.requests.load(Ordering::SeqCst), 0);
}

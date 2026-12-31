use sidex_update::windows::Window;
use std::{path::Path, time::Duration};

fn open(root: &Path) -> Window {
    Window::register(root, Path::new("SideX")).unwrap()
}

#[tokio::test]
async fn one_installer_waits_for_all_workbenches_then_for_peer_exit() {
    let dir = tempfile::tempdir().unwrap();
    let first = open(dir.path());
    let second = open(dir.path());
    let unrelated = Window::register(dir.path(), Path::new("Other.app")).unwrap();
    let install = second.begin().unwrap();
    assert!(first.begin().is_err());
    assert!(second.begin().is_err());
    assert!(unrelated.pending().unwrap().is_none());
    let id = first.pending().unwrap().unwrap().id;
    first.respond(&id, true).unwrap();
    assert!(!first.pending().unwrap().unwrap().close);
    second.respond(&id, true).unwrap();
    let wait = install.wait_for_windows(Duration::from_secs(4));
    tokio::pin!(wait);
    assert!(tokio::time::timeout(Duration::from_millis(120), &mut wait)
        .await
        .is_err());
    assert!(first.pending().unwrap().unwrap().close);
    assert!(!second.pending().unwrap().unwrap().close);
    drop(first);
    wait.await.unwrap();
}

#[tokio::test]
async fn veto_or_missing_response_aborts_and_old_replies_cannot_approve_retries() {
    let dir = tempfile::tempdir().unwrap();
    let owner = open(dir.path());
    let peer = open(dir.path());
    let install = owner.begin().unwrap();
    let id = owner.pending().unwrap().unwrap().id;
    owner.respond(&id, true).unwrap();
    peer.respond(&id, false).unwrap();
    assert!(install
        .wait_for_windows(Duration::from_secs(1))
        .await
        .unwrap_err()
        .to_string()
        .contains("未保存"));
    assert!(!peer.pending().unwrap().unwrap().close);
    drop(install);
    assert!(peer.pending().unwrap().is_none());
    let retry = owner.begin().unwrap();
    assert!(peer.respond(&id, true).is_err());
    owner
        .respond(&owner.pending().unwrap().unwrap().id, true)
        .unwrap();
    assert!(retry
        .wait_for_windows(Duration::from_millis(100))
        .await
        .is_err());
    assert!(!peer.pending().unwrap().unwrap().close);
    drop(retry);
    drop(peer);
    let single = owner.begin().unwrap();
    owner
        .respond(&owner.pending().unwrap().unwrap().id, true)
        .unwrap();
    single
        .wait_for_windows(Duration::from_secs(1))
        .await
        .unwrap();
}

#[tokio::test]
async fn process_exit_releases_membership_even_without_running_destructors() {
    const CHILD: &str = "SIDEX_TEST_WINDOW_DIR";
    if let Some(path) = std::env::var_os(CHILD) {
        let peer = open(Path::new(&path));
        let _interrupted = peer.begin().unwrap();
        std::process::exit(0);
    }
    let dir = tempfile::tempdir().unwrap();
    let owner = open(dir.path());
    let status = std::process::Command::new(std::env::current_exe().unwrap())
        .args([
            "--exact",
            "process_exit_releases_membership_even_without_running_destructors",
        ])
        .env(CHILD, dir.path())
        .status()
        .unwrap();
    assert!(status.success());
    assert!(owner.pending().unwrap().is_none());
    let retry = owner.begin().unwrap();
    owner
        .respond(&owner.pending().unwrap().unwrap().id, true)
        .unwrap();
    retry
        .wait_for_windows(Duration::from_secs(1))
        .await
        .unwrap();
}

#[tokio::test]
async fn real_peer_acknowledges_and_exits_before_install() {
    const CHILD: &str = "SIDEX_TEST_RESTART_PEER";
    let timeout = Duration::from_secs(10);
    if let Some(path) = std::env::var_os(CHILD) {
        let root = Path::new(&path);
        let window = open(root);
        std::fs::write(root.join("started"), "").unwrap();
        tokio::time::timeout(timeout, async {
            loop {
                if let Some(request) = window.pending().unwrap() {
                    if request.close {
                        std::fs::write(root.join("exiting"), "").unwrap();
                        return;
                    }
                    if !request.answered {
                        window.respond(&request.id, true).unwrap();
                    }
                }
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
        })
        .await
        .unwrap();
        return;
    }

    let dir = tempfile::tempdir().unwrap();
    let owner = open(dir.path());
    let mut peer = tokio::process::Command::new(std::env::current_exe().unwrap())
        .args(["--exact", "real_peer_acknowledges_and_exits_before_install"])
        .env(CHILD, dir.path())
        .kill_on_drop(true)
        .spawn()
        .unwrap();
    tokio::time::timeout(timeout, async {
        while !dir.path().join("started").exists() {
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .unwrap();
    assert!(owner.single_window_install().is_err());
    let install = owner.begin().unwrap();
    assert!(Window::register(dir.path(), Path::new("SideX")).is_err());
    owner
        .respond(&owner.pending().unwrap().unwrap().id, true)
        .unwrap();
    install.wait_for_windows(timeout).await.unwrap();
    assert!(dir.path().join("exiting").exists());
    assert!(peer.wait().await.unwrap().success());
    drop(install);
    assert!(owner.single_window_install().is_ok());
}

#[test]
fn stale_request_files_without_an_installer_cannot_trigger_shutdown() {
    let dir = tempfile::tempdir().unwrap();
    let owner = open(dir.path());
    let peer = open(dir.path());
    let install = owner.begin().unwrap();
    let root = std::fs::read_dir(dir.path().join("update-windows"))
        .unwrap()
        .next()
        .unwrap()
        .unwrap()
        .path();
    let marker = std::fs::read(root.join("active")).unwrap();
    drop(install);
    std::fs::write(root.join("active"), marker).unwrap();
    assert!(peer.pending().unwrap().is_none());
}

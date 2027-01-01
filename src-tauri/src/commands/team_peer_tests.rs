use super::*;
use serde_json::json;
use std::process::{Command, Stdio};

struct Temp(PathBuf);
impl Temp {
    fn new() -> Self {
        Self(std::env::temp_dir().join(format!("sidex-peer-test-{}", Uuid::new_v4())))
    }
}
impl Drop for Temp {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

async fn editor(root: &Path) -> Peer {
    Peer::listen(root.to_owned(), |client, request| async move {
        Ok(json!({"client":client, "request":request}))
    })
    .await
    .unwrap()
}

#[tokio::test]
async fn private_rpc_survives_editor_close_and_never_writes_payloads() {
    let dir = Temp::new();
    let a = editor(&dir.0).await;
    let b = editor(&dir.0).await;
    let list = a.list().unwrap();
    assert_eq!(list.hosts, Vec::<String>::new());
    assert_eq!(list.editors.len(), 2);
    a.host(true).unwrap();
    a.close_editor();
    let list = b.list().unwrap();
    assert_eq!(list.hosts, [a.id()]);
    assert_eq!(list.editors, [b.id()]);
    let request = json!({"type":"adopt","data":"private prompt"});
    let answer = b.call(a.id(), request.clone()).await.unwrap();
    assert_eq!(answer, json!({"client":b.id(),"request":request}));
    assert!(b.call(a.id(), json!({"type":"start"})).await.is_err());
    assert!(b.call("../escape", json!({"type":"list"})).await.is_err());
    for entry in std::fs::read_dir(&dir.0).unwrap().flatten() {
        if entry.path().is_file() {
            if let Ok(text) = std::fs::read_to_string(entry.path()) {
                assert!(!text.contains("private prompt"));
            }
        }
    }
    a.host(false).unwrap();
    assert_eq!(b.list().unwrap().hosts, Vec::<String>::new());
}

#[tokio::test]
async fn dirty_buffers_are_checked_in_all_live_editors_and_expire_on_close() {
    let dir = Temp::new();
    let a = editor(&dir.0).await;
    let b = editor(&dir.0).await;
    let file = dir.0.join("source.ts");
    b.dirty(vec![file.to_string_lossy().into_owned()]);
    assert!(a.require_clean(&file).await.is_err());
    assert!(a.require_clean(&dir.0.join("source.tsx")).await.is_ok());
    b.dirty(vec![]);
    assert!(a.require_clean(&file).await.is_ok());
    a.dirty(vec![file.to_string_lossy().into_owned()]);
    assert!(a.require_clean(&file).await.is_err());
    a.close_editor();
    assert!(a.require_clean(&file).await.is_ok());
}

#[tokio::test]
async fn session_lock_serializes_concurrent_owners_and_releases_on_exit() {
    let dir = Temp::new();
    let a = editor(&dir.0).await;
    let b = editor(&dir.0).await;
    assert!(a.claim("s").unwrap());
    assert!(!a.claim("s").unwrap());
    assert!(!b.claim("s").unwrap());
    assert!(b.claim("s2").unwrap());
    a.release("s");
    assert!(b.claim("s").unwrap());
    drop(b);
    assert!(a.claim("s").unwrap());
}

#[tokio::test]
async fn wrong_or_missing_key_is_rejected_before_the_handler() {
    let dir = Temp::new();
    let a = editor(&dir.0).await;
    let b = editor(&dir.0).await;
    a.host(true).unwrap();
    let path = dir.0.join(format!("{}.json", a.id()));
    let mut meta: serde_json::Value =
        serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
    meta["secret"] = json!(Uuid::new_v4().to_string());
    std::fs::write(&path, serde_json::to_vec(&meta).unwrap()).unwrap();
    assert!(b.call(a.id(), json!({"type":"list"})).await.is_err());
    assert!(b.require_clean(&dir.0.join("file")).await.is_err());
}

#[tokio::test]
async fn side_process() {
    let Some(root) = std::env::var_os("SIDEX_TEST_RPC_ROOT") else {
        return;
    };
    let host = editor(Path::new(&root)).await;
    assert!(host.claim("round").unwrap());
    host.host(true).unwrap();
    host.close_editor();
    tokio::time::sleep(std::time::Duration::from_secs(20)).await;
}

#[tokio::test]
async fn two_real_processes_share_live_jobs_and_recover_after_abrupt_exit() {
    let dir = Temp::new();
    let client = editor(&dir.0).await;
    let mut child = Command::new(std::env::current_exe().unwrap())
        .arg("side_process")
        .env("SIDEX_TEST_RPC_ROOT", &dir.0)
        .stdout(Stdio::null())
        .spawn()
        .unwrap();
    let mut hosts = vec![];
    for _ in 0..150 {
        hosts = client.list().unwrap().hosts;
        if !hosts.is_empty() {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(20)).await;
    }
    assert_eq!(hosts.len(), 1);
    let result = client
        .call(&hosts[0], json!({"type":"observe"}))
        .await
        .unwrap();
    assert_eq!(result["client"], client.id());
    assert!(!client.claim("round").unwrap());
    child.kill().unwrap();
    child.wait().unwrap();
    assert_eq!(client.list().unwrap().hosts, Vec::<String>::new());
    assert!(client.claim("round").unwrap());
}

#[tokio::test]
async fn distinct_sessions_cannot_simultaneously_modify_the_same_file() {
    let dir = Temp::new();
    let a = editor(&dir.0).await;
    let b = editor(&dir.0).await;
    let file = dir.0.join("test.ts");
    std::fs::write(&file, "unchanged").unwrap();
    let guard = a.lock_write(&file).unwrap();
    assert!(b.lock_write(&file).is_err());
    assert!(b.lock_write(&dir.0.join("other.ts")).is_ok());
    drop(guard);
    assert!(b.lock_write(&file).is_ok());
}

#[tokio::test]
async fn checkpoint_operations_share_the_live_session_lock_and_refuse_remote_resumes() {
    let dir = Temp::new();
    let a = editor(&dir.0).await;
    let b = editor(&dir.0).await;
    assert!(b.call(a.id(), json!({"type":"resume"})).await.is_err());
    assert!(a.lock_session("turn").unwrap().is_some());
    assert!(a.claim("turn").unwrap());
    assert!(a.lock_session("turn").unwrap().is_none());
    assert!(b.lock_session("turn").unwrap().is_none());
    assert!(b.owned("turn").is_err());
    let saving = a.owned("turn").unwrap();
    a.release("turn");
    assert!(!b.claim("turn").unwrap());
    drop(saving);
    assert!(b.claim("turn").unwrap());
    assert!(a.owned("turn").is_err());
}

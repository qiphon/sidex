use serde_json::{json,Value};
use sidex_settings::backup::runtime::{BackupRuntime,Vault};
use std::sync::{Arc,Mutex};

#[derive(Clone,Default)]
struct MemoryVault(Arc<Mutex<std::collections::BTreeMap<String,String>>>);
impl Vault for MemoryVault {
    fn get(&self,k:&str)->Result<Option<String>,String>{Ok(self.0.lock().unwrap().get(k).cloned())}
    fn set(&self,k:&str,v:&str)->Result<(),String>{self.0.lock().unwrap().insert(k.into(),v.into());Ok(())}
    fn delete(&self,k:&str)->Result<(),String>{self.0.lock().unwrap().remove(k);Ok(())}
}
#[test]
fn stale_local_account_is_not_a_login_without_a_vault_grant() {
    let root=std::env::temp_dir().join(format!("sidex-backup-test-{}",rand::random::<u128>()));
    std::fs::create_dir_all(root.join("backup")).unwrap();
    std::fs::write(root.join("backup/state.json"),r#"{"schemaVersion":2,"account":"fixture"}"#).unwrap();
    let runtime=BackupRuntime::new(root.clone(),Box::new(MemoryVault::default()));
    let status=runtime.status();
    assert_eq!(status["linked"],false);
    assert_eq!(status["keyConfigured"],false);
    std::fs::remove_dir_all(root).unwrap();
}
#[test]
fn runtime_opt_in_and_vault_only_key() {
    let root=std::env::temp_dir().join(format!("sidex-backup-test-{}",rand::random::<u128>()));
    let vault=MemoryVault::default();
    let mut runtime=BackupRuntime::new(root.clone(),Box::new(vault.clone()));
    assert_eq!(runtime.tick(false).unwrap(),json!({"state":"disabled"}));
    assert!(runtime.tick(true).is_err());
    assert!(runtime.enable(true).is_err());
    runtime.configure_key("test-password").unwrap();
    assert_eq!(vault.get("key").unwrap().as_deref(),Some("test-password"));
    runtime.disconnect().unwrap();
    let state:Value=serde_json::from_str(&std::fs::read_to_string(root.join("backup/state.json")).unwrap()).unwrap();
    assert_eq!(state["enabled"],false);
    assert!(!state.to_string().contains("test-password"));
    std::fs::remove_dir_all(root).unwrap();
}

#[test]
fn personal_app_uses_only_the_vault_and_a_state_bound_local_callback() {
    use std::io::{Read, Write};
    use std::net::TcpStream;
    let root = std::env::temp_dir().join(format!("sidex-personal-{}", rand::random::<u128>()));
    let vault = MemoryVault::default();
    let mut runtime = BackupRuntime::new(root.clone(), Box::new(vault.clone()));
    assert!(runtime.begin_auth().is_err());
    runtime.configure_app("test-app-key", "test-private-key").unwrap();
    let status = runtime.status();
    assert_eq!(status["authConfigured"], true);
    assert!(!status.to_string().contains("test-"));
    assert!(vault.get("oauth-app").unwrap().unwrap().contains("test-private-key"));
    let attempt = runtime.begin_auth().unwrap();
    let id = attempt["attemptId"].as_str().unwrap();
    let url = url::Url::parse(&runtime.auth_url(id).unwrap()).unwrap();
    assert_eq!(url.host_str(), Some("pan.baidu.com"));
    assert!(!url.as_str().contains("test-private-key"));
    let params: std::collections::HashMap<_,_> = url.query_pairs().collect();
    assert_eq!(params["redirect_uri"], "http://127.0.0.1:8787/oauth/callback");
    assert_eq!(params["client_id"], "test-app-key");
    let callback = |state: &str| {
        let mut stream = TcpStream::connect("127.0.0.1:8787").unwrap();
        write!(stream, "GET /oauth/callback?state={state}&error=access_denied HTTP/1.1\r\nHost: 127.0.0.1:8787\r\n\r\n").unwrap();
        let mut response = String::new();
        stream.read_to_string(&mut response).unwrap();
        response
    };
    assert!(callback("unknown").contains("400"));
    assert_eq!(runtime.poll_auth(id).unwrap()["state"], "pending");
    assert!(callback(&params["state"]).contains("200"));
    assert!(runtime.poll_auth(id).is_err());
    assert!(runtime.auth_url(id).is_err());
    let standard = runtime.begin_auth_with_mode(true).unwrap();
    let next_id = standard["attemptId"].as_str().unwrap();
    let next_url = url::Url::parse(&runtime.auth_url(next_id).unwrap()).unwrap();
    assert_eq!(next_url.host_str(), Some("openapi.baidu.com"));
    assert!(!next_url.as_str().contains("test-private-key"));
    let next: std::collections::HashMap<_, _> = next_url.query_pairs().collect();
    assert!(callback(&params["state"]).contains("400"));
    assert_eq!(runtime.poll_auth(next_id).unwrap()["state"], "pending");
    assert!(callback(&next["state"]).contains("200"));
    assert!(runtime.poll_auth(next_id).is_err());
    assert!(runtime.auth_url(next_id).is_err());
    for key in ["test-private-key", "test-app-key"] {
        assert!(!std::fs::read_to_string(root.join("backup/state.json")).unwrap_or_default().contains(key));
    }
}

#[test]
fn disconnected_status_does_not_read_a_backup_password() {
    struct NoPassword;
    impl Vault for NoPassword {
        fn get(&self, slot: &str) -> Result<Option<String>, String> {
            assert_eq!(slot, "oauth-app");
            Ok(None)
        }
        fn set(&self, _: &str, _: &str) -> Result<(), String> {
            unreachable!()
        }
        fn delete(&self, _: &str) -> Result<(), String> {
            unreachable!()
        }
    }
    let dir = tempfile::tempdir().unwrap();
    let runtime = BackupRuntime::new(dir.path().into(), Box::new(NoPassword));
    assert_eq!(runtime.status()["linked"], false);
}

#[test]
fn silent_status_distinguishes_locked_credentials_from_sign_out() {
    use sidex_settings::backup::runtime::StatusError;

    struct Locked;
    impl Vault for Locked {
        fn get_silent(&self, _: &str) -> Result<Option<String>, StatusError> {
            Err(StatusError::Locked)
        }
        fn get(&self, slot: &str) -> Result<Option<String>, String> {
            assert_eq!(slot, "oauth-app");
            Ok(Some(
                json!({"appKey":"example", "secretKey":"never-exposed"}).to_string(),
            ))
        }
        fn set(&self, _: &str, _: &str) -> Result<(), String> {
            unreachable!()
        }
        fn delete(&self, _: &str) -> Result<(), String> {
            unreachable!()
        }
    }
    let dir = tempfile::tempdir().unwrap();
    let runtime = BackupRuntime::new(dir.path().into(), Box::new(Locked));
    assert_eq!(
        runtime.status(),
        json!({"provider":"baidu", "state":"locked"})
    );
    let status = runtime.status_with_unlock(true);
    assert_eq!(status["authConfigured"], true);
    assert!(!status.to_string().contains("never-exposed"));
}

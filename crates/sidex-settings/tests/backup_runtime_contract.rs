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

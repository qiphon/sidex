use serde_json::{json,Value};
use sidex_settings::backup::{baidu::{RemoteBackup,UploadPlan},snapshot::BackupPolicy,worker::*,runtime::{BackupRuntime,Vault}};
use std::sync::{Arc,Mutex};

#[derive(Default)]
struct MockGateway { binding:Option<(String,u64)>, calls:Vec<Vec<u8>>, refresh:usize, fail_first:bool }
impl BackupGateway for MockGateway {
    fn current_binding(&self)->Option<(String,u64)>{self.binding.clone()}
    fn upload(&mut self,_:&str,plan:&UploadPlan,bytes:&[u8])->Result<RemoteBackup,UploadFailure>{
        self.calls.push(bytes.to_vec());
        if self.fail_first&&self.calls.len()==1{return Err(UploadFailure::AuthExpired);}
        Ok(RemoteBackup{fs_id:1,path:plan.path.clone(),size:plan.size})
    }
    fn refresh_auth(&mut self,_:&str)->Result<(),UploadFailure>{self.refresh+=1;Ok(())}
}
#[derive(Default)]
struct Journal { prepared:usize,committed:usize,fail:bool }
impl BackupJournal for Journal {
    fn prepare(&mut self,p:&PendingBackup)->Result<(),String>{
        assert!(p.encrypted.starts_with(b"SIDEXBK1"));
        self.prepared+=1;
        if self.fail {Err("disk full".into())} else {Ok(())}
    }
    fn commit(&mut self,_:&PendingBackup,_:&RemoteBackup)->Result<(),String>{self.committed+=1;Ok(())}
}
fn job()->BackupJob{BackupJob{job_id:"1".into(),account:"a".into(),generation:1,app_name:"SideX".into(),backup_set:"default".into(),snapshot_id:"snap".into()}}
#[test]
fn refresh_once_reuses_ciphertext_and_commit() {
    let mut gateway=MockGateway{binding:Some(("a".into(),1)),fail_first:true,..Default::default()};
    let mut journal=Journal::default();
    perform_backup(&job(),&json!({"settings":{"editor.tabSize":4}}),&BackupPolicy::default(),Some("test-password"),&mut gateway,&mut journal).unwrap();
    assert_eq!(gateway.refresh,1);
    assert_eq!(gateway.calls.len(),2);
    assert_eq!(gateway.calls[0],gateway.calls[1]);
    assert_eq!((journal.prepared,journal.committed),(1,1));
}
#[test]
fn no_key_or_stale_account_never_uploads() {
    let mut gateway=MockGateway{binding:Some(("a".into(),1)),..Default::default()};
    let mut journal=Journal::default();
    assert!(perform_backup(&job(),&json!({}),&BackupPolicy::default(),None,&mut gateway,&mut journal).is_err());
    gateway.binding=Some(("b".into(),2));
    assert!(perform_backup(&job(),&json!({}),&BackupPolicy::default(),Some("test-password"),&mut gateway,&mut journal).is_err());
    assert!(gateway.calls.is_empty());
    assert_eq!(journal.prepared,0);
}
#[test]
fn disk_failure_prevents_upload() {
    let mut gateway=MockGateway{binding:Some(("a".into(),1)),..Default::default()};
    let mut journal=Journal{fail:true,..Default::default()};
    assert!(perform_backup(&job(),&json!({}),&BackupPolicy::default(),Some("test-password"),&mut gateway,&mut journal).is_err());
    assert!(gateway.calls.is_empty());
    assert_eq!(journal.committed,0);
}

#[derive(Clone,Default)]
struct MemoryVault(Arc<Mutex<std::collections::BTreeMap<String,String>>>);
impl Vault for MemoryVault {
    fn get(&self,k:&str)->Result<Option<String>,String>{Ok(self.0.lock().unwrap().get(k).cloned())}
    fn set(&self,k:&str,v:&str)->Result<(),String>{self.0.lock().unwrap().insert(k.into(),v.into());Ok(())}
    fn delete(&self,k:&str)->Result<(),String>{self.0.lock().unwrap().remove(k);Ok(())}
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

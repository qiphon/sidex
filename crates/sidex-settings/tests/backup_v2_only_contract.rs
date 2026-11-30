use serde_json::json;
use sidex_settings::backup::{baidu::plan_upload, runtime::{BackupRuntime,Vault}, snapshot::{merge_restore,BackupPolicy}};
struct NoVault;
impl Vault for NoVault {
    fn get(&self,_:&str)->Result<Option<String>,String>{Err("offline fixture".into())}
    fn set(&self,_:&str,_:&str)->Result<(),String>{Err("offline fixture".into())}
    fn delete(&self,_:&str)->Result<(),String>{Ok(())}
}
#[test]
fn fresh_device_uses_v2_without_a_legacy_fallback() {
    let root=std::env::temp_dir().join(format!("sidex-v2-only-{}",rand::random::<u128>()));
    std::fs::create_dir_all(&root).unwrap();
    let runtime=BackupRuntime::new(root.clone(),Box::new(NoVault));
    let snap=runtime.portable_snapshot().unwrap();
    std::fs::remove_dir_all(root).unwrap();
    assert_eq!(snap["schema_version"],2);
}
#[test]
fn old_manifest_is_not_restored() {
    let old=json!({"schema_version":1,"profile":{},"settings":{"editor.fontSize":14},"keybindings":[],"extensions":[]});
    assert!(merge_restore(&json!({}), &old, &BackupPolicy::default()).is_err());
}
#[test]
fn cloud_upload_plan_never_targets_the_retired_backup_tree() {
    let p=plan_upload("SideX","default","sample",b"encrypted-object").unwrap();
    assert!(p.path.starts_with("/apps/SideX/SideX-backups/v2/"));
}

#[test]
fn retired_local_payload_is_not_deleted_and_cloud_controls_fail_closed() {
    let root=std::env::temp_dir().join(format!("sidex-v2-only-{}",rand::random::<u128>()));
    std::fs::create_dir_all(root.join("backup")).unwrap();
    std::fs::write(root.join("backup/pending.sidexbackup"),b"historical fixture").unwrap();
    std::fs::write(root.join("backup/state.json"),r#"{"enabled":true,"account":"fixture"}"#).unwrap();
    let mut runtime=BackupRuntime::new(root.clone(),Box::new(NoVault));
    assert_eq!(runtime.status()["cloudAvailable"],false);
    assert_eq!(runtime.status()["enabled"],false);
    assert!(runtime.enable(true).is_err());
    assert_eq!(runtime.tick(false).unwrap(),json!({"state":"disabled"}));
    assert!(runtime.list(None).is_err());
    assert!(runtime.preview_restore("historical").is_err());
    runtime.disconnect().unwrap();
    assert_eq!(std::fs::read(root.join("backup/pending.sidexbackup")).unwrap(),b"historical fixture");
    std::fs::remove_dir_all(root).unwrap();
}

#[test]
fn v2_archive_rejects_wrong_password_and_damaged_manifest() {
    use sidex_settings::backup::v2_archive::{capture_archive,restore_archive};
    let root=std::env::temp_dir().join(format!("sidex-v2-only-{}",rand::random::<u128>()));
    let source=root.join("source"); let archive=root.join("archive"); let target=root.join("target");
    std::fs::create_dir_all(source.join("UserData/User")).unwrap();
    std::fs::write(source.join("UserData/User/settings.json"),r#"{"editor.fontSize":16}"#).unwrap();
    let categories=json!(["settings"]);
    capture_archive(&source,&archive,&json!({"categories":categories}),"fixture-password").unwrap();
    assert!(restore_archive(&target,&archive,&categories,"wrong-password",true,false).is_err());
    assert!(!target.exists());
    let manifest=archive.join("manifest.enc");
    let mut bytes=std::fs::read(&manifest).unwrap(); *bytes.last_mut().unwrap()^=1;
    std::fs::write(manifest,bytes).unwrap();
    assert!(restore_archive(&target,&archive,&categories,"fixture-password",true,false).is_err());
    assert!(!target.exists());
    std::fs::remove_dir_all(root).unwrap();
}

use serde_json::json;
use sidex_settings::backup::{snapshot::*, baidu::*, scheduler::*};

#[test]
fn snapshot_allowlist_and_restore() {
    let raw = json!({"profile":{"name":"Alice","email":"private@example.com","token":"secret"},"settings":{"editor.fontSize":14,"editor.tabSize":2,"workbench.colorTheme":"Dark","unknown":"secret","apiKey":"secret"},"workspaces":["/private"]});
    let snap = build_snapshot(&raw, &BackupPolicy::default()).unwrap();
    assert_eq!(snap, json!({"schema_version":1,"profile":{"name":"Alice"},"settings":{"editor.fontSize":14,"editor.tabSize":2,"workbench.colorTheme":"Dark"},"keybindings":[],"extensions":[]}));
    let restored = merge_restore(&json!({"settings":{"apiKey":"local","editor.fontSize":10},"workspaces":["local"]}), &snap, &BackupPolicy::default()).unwrap();
    assert_eq!(restored["settings"]["apiKey"], "local");
    assert_eq!(restored["settings"]["editor.fontSize"], 14);
    assert_eq!(restored["workspaces"], json!(["local"]));
}

#[test]
fn encryption_roundtrip_and_tamper() {
    let s = build_snapshot(&json!({"settings":{"editor.fontSize":12}}), &BackupPolicy::default()).unwrap();
    let a = encrypt_snapshot(&s, "long passphrase").unwrap();
    let b = encrypt_snapshot(&s, "long passphrase").unwrap();
    assert_ne!(a,b);
    assert_eq!(decrypt_snapshot(&a,"long passphrase").unwrap(),s);
    assert!(decrypt_snapshot(&a,"wrong passphrase").is_err());
    let mut corrupt = a.clone();
    *corrupt.last_mut().unwrap() ^= 1;
    assert!(decrypt_snapshot(&corrupt,"long passphrase").is_err());
    assert!(decrypt_snapshot(&a[..10],"long passphrase").is_err());
}

#[test]
fn canonical_digest_and_schema() {
    assert_eq!(snapshot_digest(&json!({"a":1,"b":2})).unwrap(),snapshot_digest(&json!({"b":2,"a":1})).unwrap());
    assert!(merge_restore(&json!({}), &json!({"schema_version":2}), &BackupPolicy::default()).is_err());
}

#[test]
fn upload_plan_chunks_and_path() {
    let bytes = vec![7; 4*1024*1024+1];
    let plan = plan_upload("SideX","set1","snap1",&bytes).unwrap();
    assert_eq!(plan.path,"/apps/SideX/SideX-backups/v1/set1/snap1.sidexbackup");
    assert_eq!(plan.parts.len(),2);
    assert_eq!(plan.parts[1].length,1);
    assert_eq!(plan.missing_parts(&[1]).unwrap(),vec![1]);
    assert!(plan.missing_parts(&[2]).is_err());
    assert!(plan.missing_parts(&[0,0]).is_err());
    for bad in ["..","a/b","a%2fb",""] { assert!(plan_upload(bad,"set1","snap1",&bytes).is_err()); }
}

#[test]
fn grant_url_and_oauth_state() {
    assert!(validate_download_url("https://d.pcs.baidu.com/file").is_ok());
    for bad in ["http://d.pcs.baidu.com/a","https://d.pcs.baidu.com.evil.example/a","https://user@d.pcs.baidu.com/a"] { assert!(validate_download_url(bad).is_err()); }
    let s = validate_grant(&json!({"access_token":"token","expires_in":3600,"scope":"basic,netdisk"}),0).unwrap();
    assert_eq!(s.expires_at_ms,3600000);
    assert!(s.needs_refresh(3300000));
    assert!(validate_grant(&json!({"access_token":"t","expires_in":3600,"scope":"basic"}),0).is_err());
    let mut a = OAuthAttempt::new("random".into(),1000);
    assert!(verify_callback(&mut a,"wrong",100).is_err());
    assert!(verify_callback(&mut a,"random",100).is_ok());
    assert!(verify_callback(&mut a,"random",100).is_err());
}

struct Mock { requests: Vec<HttpRequest>, responses: std::collections::VecDeque<HttpResponse> }
impl HttpTransport for Mock {
    fn send(&mut self, r: HttpRequest) -> Result<HttpResponse,String> {
        self.requests.push(r); self.responses.pop_front().ok_or("unexpected call".into())
    }
}
#[test]
fn upload_protocol() {
    let bytes = b"encrypted";
    let plan = plan_upload("SideX","set","snap",bytes).unwrap();
    let m = Mock { requests: vec![], responses: [
        json!({"errno":0,"uploadid":"id","block_list":[0]}),
        json!({"md5":plan.block_hashes[0]}),
        json!({"errno":0,"fs_id":42,"path":plan.path,"size":bytes.len()})
    ].into_iter().map(|body|HttpResponse{status:200,body}).collect() };
    let mut client = BaiduClient::new(m,"token".into());
    assert_eq!(client.upload(&plan,bytes).unwrap().fs_id,42);
    let m = client.into_transport();
    assert_eq!(m.requests.len(),3);
    assert_eq!(m.requests[0].query["method"],"precreate");
    assert_eq!(m.requests[1].multipart.as_deref(),Some(bytes.as_slice()));
    assert_eq!(m.requests[2].query["method"],"create");
}

#[test]
fn scheduler_debounce_busy_retry_and_account_switch() {
    let mut s = BackupScheduler::new();
    assert_eq!(s.decide(0,true,Trigger::Auto),Decision::Disabled);
    s.link("a".into());
    s.enable(true,0).unwrap();
    s.changed("digest".into(),0);
    assert_eq!(s.decide(1,true,Trigger::Auto),Decision::WaitUntil(60000));
    assert_eq!(s.decide(60000,false,Trigger::Auto),Decision::Offline);
    let Decision::Start{job_id,..}=s.decide(60000,true,Trigger::Auto) else { panic!("expected start") };
    assert_eq!(s.decide(60001,true,Trigger::Manual),Decision::Busy);
    s.complete(&job_id,false,60002).unwrap();
    assert_eq!(s.decide(60003,true,Trigger::Auto),Decision::RetryAt(90002));
    s.link("b".into());
    assert_eq!(s.decide(100000,true,Trigger::Auto),Decision::Disabled);
}

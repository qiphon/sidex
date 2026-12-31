use serde_json::json;
use sidex_settings::backup::{snapshot::*, baidu::*, scheduler::*};

#[test]
fn config_cloud_payload_is_encrypted_and_authenticates_before_restore() {
    use sidex_settings::backup::v2_archive::{pack_config_backup, unpack_config_backup};
    let mut snapshot = sidex_settings::backup::v2::empty();
    snapshot["settings"] = json!({"editor.fontSize": 17});
    let mut blob = pack_config_backup(&snapshot, "fixture-password").unwrap();
    assert!(!String::from_utf8_lossy(&blob).contains("editor.fontSize"));
    assert_eq!(unpack_config_backup(&blob, "fixture-password").unwrap(), snapshot);
    assert!(unpack_config_backup(&blob, "wrong-password").is_err());
    *blob.last_mut().unwrap() ^= 1;
    assert!(unpack_config_backup(&blob, "fixture-password").is_err());
    snapshot["files"] = json!([{"category":"extensions"}]);
    assert!(pack_config_backup(&snapshot, "fixture-password").is_err());
}

#[test]
fn config_cloud_payload_can_preview_and_restore_to_a_second_device() {
    use sidex_settings::backup::v2_archive::{pack_config_backup, prepare_config_archive, restore_archive, confirm_archive};
    let root=std::env::temp_dir().join(format!("sidex-config-roundtrip-{}",rand::random::<u128>()));
    let target=root.join("target"); let archive=root.join("archive");
    std::fs::create_dir_all(target.join("UserData/User")).unwrap();
    let settings=target.join("UserData/User/settings.json");
    std::fs::write(&settings,r#"{"editor.fontSize":10,"localOnly":"fixture"}"#).unwrap();
    let mut snapshot=sidex_settings::backup::v2::empty();
    snapshot["settings"]=json!({"editor.fontSize":17}); snapshot["profile"]=json!({"name":"Alice"});
    let blob=pack_config_backup(&snapshot,"fixture-password").unwrap();
    prepare_config_archive(&archive,&blob,"fixture-password").unwrap();
    let categories=json!(["profile","settings"]);
    let preview=restore_archive(&target,&archive,&categories,"fixture-password",false,false).unwrap();
    assert_eq!(serde_json::from_str::<serde_json::Value>(&std::fs::read_to_string(&settings).unwrap()).unwrap()["editor.fontSize"],10);
    assert_eq!(confirm_archive(&target,&archive,preview["restoreId"].as_str().unwrap(),"fixture-password").unwrap()["committed"],true);
    let restored:serde_json::Value=serde_json::from_str(&std::fs::read_to_string(&settings).unwrap()).unwrap();
    assert_eq!(restored["editor.fontSize"],17); assert_eq!(restored["sidex.backup.profileName"],"Alice"); assert_eq!(restored["localOnly"],"fixture");
    std::fs::remove_dir_all(&root).unwrap();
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
    assert_eq!(plan.path,"/apps/SideX/SideX-backups/v2/set1/snap1.sidexbackup");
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
fn config_history_and_download_are_restricted_to_the_config_directory() {
    let dir = "/apps/SideX/SideX-backups/v2/config";
    let good = json!({"fs_id":42,"isdir":0,"size":99,"path":format!("{dir}/cfg-1-abc.sidexbackup"),"server_ctime":123,"dlink":"https://d.pcs.baidu.com/file"});
    let outside = json!({"fs_id":43,"isdir":0,"size":99,"path":"/private/cfg-2.sidexbackup","dlink":"https://d.pcs.baidu.com/file"});
    let nested = json!({"fs_id":44,"isdir":0,"size":99,"path":format!("{dir}/cfg-abc/nested.sidexbackup")});
    let m = Mock{requests:vec![], responses:[json!({"errno":0,"list":[good.clone(),outside.clone(),nested]}),json!({"errno":0,"list":[good]}),json!({"errno":0,"list":[outside]})].into_iter().map(|body|HttpResponse{status:200,body}).collect()};
    let mut client=BaiduClient::new(m,"fixture-token".into());
    assert_eq!(client.list_config_backups(dir,None).unwrap()["items"],json!([{"snapshotId":"42","size":99,"createdAtMs":123000}]));
    assert_eq!(client.config_download_metadata(dir,42).unwrap(),("https://d.pcs.baidu.com/file".into(),99));
    assert!(client.config_download_metadata(dir,43).is_err());
    assert!(client.list_config_backups(dir,Some("invalid".into())).is_err());
    let m=client.into_transport(); assert_eq!(m.requests.len(),3); assert_eq!(m.requests[0].query["dir"],dir);
}

#[test]
fn directory_creation_does_not_retry_an_auth_failure_as_a_write() {
    let m=Mock{requests:vec![],responses: [HttpResponse{status:401,body:json!({})}].into_iter().collect()};
    let mut client=BaiduClient::new(m,"fixture-token".into());
    assert!(client.ensure_directory("/apps/SideX/SideX-backups").is_err());
    assert_eq!(client.into_transport().requests.len(),1);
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

#[test]
fn netdisk_connection_probes_listing_and_retries_only_rejected_tokens() {
    for (status, body, retry) in [
        (200, json!({"errno":111}), true), (200, json!({"errno":-6}), true),
        (401, json!({}), true), (200, json!({"errno":2}), false),
        (200, json!({"unexpected":"body"}), false),
    ] {
        let responses = [HttpResponse {status, body}, HttpResponse {status:200, body:json!({"errno":0,"list":[]})}];
        let mock = Mock {requests: vec![], responses: responses.into_iter().collect()};
        let mut client = BaiduClient::new(mock, "old".into()).with_refresh(|| Ok("new".into()));
        assert_eq!(client.verify_connection().is_ok(), retry);
        let calls = client.into_transport().requests;
        assert_eq!(calls.len(), if retry {2} else {1});
        assert_eq!(calls[0].query["dir"], "/apps");
        assert_eq!(calls[0].query["method"], "list");
        if retry { assert_eq!(calls[1].query["access_token"], "new"); }
    }
}

#[test]
fn netdisk_repeated_auth_rejection_stops_after_one_refresh() {
    let mock = Mock { requests: vec![], responses: (0..2).map(|_| HttpResponse {
        status:200, body:json!({"errno":111})
    }).collect() };
    let mut client = BaiduClient::new(mock, "old".into()).with_refresh(|| Ok("renewed".into()));
    assert_eq!(client.verify_connection().unwrap_err(), "auth_expired");
    assert_eq!(client.into_transport().requests.len(), 2);
}

#[test]
fn remote_volume_metadata_is_bound_to_exact_snapshot_and_part() {
    let dir = "/apps/Example/SideX-backups/v2/objects";
    let reply = || HttpResponse {
        status: 200,
        body: json!({"list":[{"fs_id":16,"size":120,"isdir":0,
        "path":format!("{dir}/object-0001.sidexbackup"),"dlink":"https://d.pcs.baidu.com/file"}]}),
    };
    let mock = Mock {
        requests: vec![],
        responses: [reply(), reply()].into_iter().collect(),
    };
    let mut client = BaiduClient::new(mock, "token".into());
    assert!(client.volume_metadata(dir, "object-0002", 16).is_err());
    assert_eq!(
        client.volume_metadata(dir, "object-0001", 16).unwrap().1,
        120
    );
}

#[test]
fn incremental_baidu_inventory_paginates_and_deletes_only_exact_backup_paths() {
    let name = format!("{:032x}-0", 2);
    let folder = "/apps/SideX/SideX-backups/v2/objects";
    let path = format!("{folder}/{name}.sidexbackup");
    let listing: Vec<_> = (0..100).map(|n| json!({"isdir":0,"fs_id":n+1,"size":70,"path":format!("{folder}/{:032x}-0.sidexbackup",n)})).collect();
    let responses = [
        json!({"errno":0,"list":listing}),
        json!({"errno":0,"list":[{"isdir":0,"fs_id":200,"size":100,"path":format!("{folder}/{:032x}-0.sidexbackup",101)}]}),
        json!({"errno":0,"info":[{"path":path,"errno":-8}]}),
        json!({"errno":0,"info":[{"path":path,"errno":0}]}),
    ].into_iter().map(|body| HttpResponse { status:200,body }).collect();
    let mut client = BaiduClient::new(
        Mock {
            requests: vec![],
            responses,
        },
        "test-token".into(),
    );
    let entries = client.backup_inventory("SideX", "objects").unwrap();
    assert_eq!(entries.len(), 101);
    assert_eq!(entries[&name], (3, 70));
    for (folder, item) in [
        ("objects", "../x"),
        ("objects", "someone"),
        ("config", name.as_str()),
        ("other", name.as_str()),
    ] {
        assert!(client.delete_backup_file("SideX", folder, item).is_err());
    }
    assert!(client
        .delete_backup_file("SideX", "objects", &name)
        .is_err());
    client
        .delete_backup_file("SideX", "objects", &name)
        .unwrap();
    let requests = client.into_transport().requests;
    assert_eq!(requests[1].query["start"], "100");
    assert_eq!(requests[3].method, "POST");
    assert_eq!(requests[3].query["method"], "filemanager");
    assert_eq!(requests[3].query["opera"], "delete");
    assert_eq!(requests[3].form["async"], "0");
    assert_eq!(requests[3].form["filelist"], json!([path]).to_string());
}

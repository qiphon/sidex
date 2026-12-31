use serde_json::json;
use sidex_settings::backup::runtime::{BackupRuntime, Vault};
use std::{
    collections::{BTreeMap, BTreeSet},
    fmt::Write as _,
    fs,
    io::{BufRead, BufReader, Read, Write},
    net::{TcpListener, TcpStream},
    sync::{Arc, Mutex},
    thread,
};

#[derive(Clone, Default)]
struct Memory(Arc<Mutex<BTreeMap<String, String>>>);
impl Vault for Memory {
    fn get(&self, key: &str) -> Result<Option<String>, String> {
        Ok(self.0.lock().unwrap().get(key).cloned())
    }
    fn set(&self, key: &str, value: &str) -> Result<(), String> {
        self.0.lock().unwrap().insert(key.into(), value.into());
        Ok(())
    }
    fn delete(&self, key: &str) -> Result<(), String> {
        self.0.lock().unwrap().remove(key);
        Ok(())
    }
}

#[derive(PartialEq)]
enum DeleteFailure {
    Forbidden,
    VolumeMultiStatus,
}

#[derive(Default)]
struct Disk {
    directories: BTreeSet<String>,
    files: BTreeMap<String, Vec<u8>>,
    writes: Vec<String>,
    fail_upload: bool,
    fail_index: bool,
    delete_failure: Option<DeleteFailure>,
    reads: Vec<String>,
    deletes: Vec<String>,
}

fn server() -> (String, Arc<Mutex<Disk>>) {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let url = format!("http://{}/test%20drive/", listener.local_addr().unwrap());
    let disk = Arc::new(Mutex::new(Disk::default()));
    let backend = disk.clone();
    thread::spawn(move || {
        for stream in listener.incoming() {
            handle(stream.unwrap(), &mut backend.lock().unwrap());
        }
    });
    (url, disk)
}

fn handle(mut stream: TcpStream, disk: &mut Disk) {
    let mut reader = BufReader::new(&stream);
    let mut request = String::new();
    reader.read_line(&mut request).unwrap();
    let mut fields = request.split_whitespace();
    let method = fields.next().unwrap();
    let path = fields.next().unwrap();
    let mut headers = BTreeMap::new();
    loop {
        let mut line = String::new();
        reader.read_line(&mut line).unwrap();
        if line.trim().is_empty() {
            break;
        }
        let (name, value) = line.split_once(':').unwrap();
        headers.insert(name.to_lowercase(), value.trim().to_owned());
    }
    let len: usize = headers
        .get("content-length")
        .map_or(0, |s| s.parse().unwrap());
    let mut body = vec![0; len];
    reader.read_exact(&mut body).unwrap();
    assert!(path.starts_with("/test%20drive/"));
    let (code, bytes) = match method {
        _ if headers.get("authorization").map(String::as_str) != Some("Basic dXNlcjpwYXNz") => {
            (401, b"server-private".to_vec())
        }
        _ if path.contains("redirect") => (302, vec![]),
        "MKCOL" => {
            let (parent, _) = path.trim_end_matches('/').rsplit_once('/').unwrap();
            if parent != "/test%20drive" && !disk.directories.contains(&format!("{parent}/")) {
                (409, vec![])
            } else if disk.directories.insert(path.to_owned()) {
                (201, vec![])
            } else {
                (405, vec![])
            }
        }
        "PROPFIND" if path != "/test%20drive/" && !disk.directories.contains(path) => (404, vec![]),
        "DELETE"
            if disk.delete_failure == Some(DeleteFailure::VolumeMultiStatus)
                && path.contains("/objects/") =>
        {
            (207, vec![])
        }
        "DELETE" if disk.delete_failure == Some(DeleteFailure::Forbidden) => (403, vec![]),
        "DELETE" => {
            disk.deletes.push(path.to_owned());
            (
                if disk.files.remove(path).is_some() {
                    204
                } else {
                    404
                },
                vec![],
            )
        }
        "PUT" if disk.fail_index && path.contains("/config/") => (507, vec![]),
        "PUT" if disk.fail_upload => (507, vec![]),
        "PUT" => {
            assert_eq!(headers["if-none-match"], "*");
            let (parent, _) = path.rsplit_once('/').unwrap();
            assert!(disk.directories.contains(&format!("{parent}/")));
            disk.writes.push(path.to_owned());
            disk.files.insert(path.to_owned(), body);
            (201, vec![])
        }
        "GET" => {
            disk.reads.push(path.to_owned());
            (200, disk.files[path].clone())
        }
        "PROPFIND" => {
            let mut xml = format!(
                r#"<d:multistatus xmlns:d="DAV:"><d:response><d:href>{path}</d:href><d:propstat><d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>"#
            );
            if headers["depth"] == "1" {
                for (name, data) in disk.files.iter().filter(|(name, _)| name.starts_with(path)) {
                    write!(xml, "<d:response><d:href>{name}</d:href><d:propstat><d:prop><d:resourcetype/><d:getcontentlength>{}</d:getcontentlength></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>",data.len()).unwrap();
                }
                xml += "<d:response><d:href>https://invalid.example/cfg-123-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.sidexbackup</d:href></d:response>";
            }
            xml += "</d:multistatus>";
            (207, xml.into_bytes())
        }
        _ => panic!("unexpected method {method}"),
    };
    write!(stream,"HTTP/1.1 {code} Reply\r\nContent-Length: {}\r\nLocation: /test%20drive/\r\nConnection: close\r\n\r\n",bytes.len()).unwrap();
    stream.write_all(&bytes).unwrap();
}

#[test]
fn webdav_roundtrip_uses_encrypted_volumes_and_a_last_published_index() {
    let (url, disk) = server();
    let root = tempfile::tempdir().unwrap();
    let vault = Memory::default();
    let runtime = || BackupRuntime::new(root.path().to_owned(), Box::new(vault.clone()));
    let mut r = runtime();
    r.select_provider("webdav").unwrap();
    r.connect_webdav("webdav", &url, "user", "pass").unwrap();
    r.configure_key("independent-passphrase").unwrap();
    r.enable(true).unwrap();
    let file = root.path().join("rules/test.md");
    fs::create_dir_all(file.parent().unwrap()).unwrap();
    fs::write(&file, "private rule").unwrap();
    let mut r = runtime();
    assert_eq!(r.status()["provider"], "webdav");
    assert_eq!(r.tick(false).unwrap()["state"], "success");
    assert_eq!(r.tick(true).unwrap()["state"], "unchanged");
    {
        let mut d = disk.lock().unwrap();
        assert_eq!(d.writes.len(), 2);
        assert!(d.writes[0].contains("/SideX-backups/v2/objects/"));
        assert!(d.writes[1].contains("/SideX-backups/v2/config/cfg-"));
        for body in d.files.values() {
            assert!(!String::from_utf8_lossy(body).contains("private rule"));
        }
        d.fail_upload = true;
    }
    fs::write(&file, "edited").unwrap();
    assert!(r.tick(true).is_err());
    assert_eq!(disk.lock().unwrap().writes.len(), 2);
    disk.lock().unwrap().fail_upload = false;
    let history = r.list(None).unwrap();
    assert_eq!(history["items"].as_array().unwrap().len(), 1);
    let id = history["items"][0]["snapshotId"].as_str().unwrap();
    assert!(r.preview_restore("../not-allowed").is_err());
    let preview = r.preview_restore(id).unwrap();
    assert_eq!(fs::read_to_string(&file).unwrap(), "edited");
    r.confirm_restore(preview["restoreId"].as_str().unwrap())
        .unwrap();
    assert_eq!(fs::read_to_string(file).unwrap(), "private rule");
    for secret in ["independent-passphrase", "user", "pass", "127.0.0.1"] {
        assert!(!fs::read_to_string(root.path().join("backup/state.json"))
            .unwrap()
            .contains(secret));
    }
}

#[test]
fn manual_backup_after_switch_targets_only_the_selected_server() {
    let root = tempfile::tempdir().unwrap();
    let mut r = BackupRuntime::new(root.path().to_owned(), Box::new(Memory::default()));
    let (first, previous) = server();
    let (second, current) = server();
    r.select_provider("synology").unwrap();
    r.connect_webdav("synology", &first, "user", "pass")
        .unwrap();
    r.configure_key("first-password").unwrap();
    r.enable(true).unwrap();
    r.select_provider("webdav").unwrap();
    r.connect_webdav("webdav", &second, "user", "pass").unwrap();
    assert_eq!(r.status()["keyConfigured"], false);
    r.configure_key("second-password").unwrap();
    fs::create_dir(root.path().join("rules")).unwrap();
    fs::write(root.path().join("rules/test.md"), "test").unwrap();
    assert_eq!(r.tick(false).unwrap()["state"], "disabled");
    assert_eq!(r.tick(true).unwrap()["state"], "success");
    assert_eq!(current.lock().unwrap().writes.len(), 2);
    assert_eq!(previous.lock().unwrap().writes, Vec::<String>::new());
    r.select_provider("synology").unwrap();
    assert_eq!(r.list(None).unwrap()["items"], json!([]));
}

#[test]
fn switching_destinations_keeps_baidu_and_webdav_credentials_separate() {
    let (url, _) = server();
    let root = tempfile::tempdir().unwrap();
    let vault = Memory::default();
    let mut r = BackupRuntime::new(root.path().to_owned(), Box::new(vault.clone()));
    r.configure_app("my-client", "my-private-key").unwrap();
    r.configure_key("baidu-password").unwrap();
    assert_eq!(r.status()["provider"], "baidu");
    assert!(r.select_provider("other").is_err());
    for provider in ["123pan", "jianguoyun", "synology", "webdav"] {
        r.select_provider(provider).unwrap();
        assert_eq!(r.status()["provider"], provider);
        assert_eq!(r.status()["linked"], false);
        assert_eq!(r.status()["keyConfigured"], false);
        assert!(r.tick(true).is_err());
        assert!(r.forget_app().is_err());
    }
    r.connect_webdav("webdav", &url, "user", "pass").unwrap();
    r.configure_key("webdav-encryption").unwrap();
    r.enable(true).unwrap();
    r.select_provider("baidu").unwrap();
    assert_eq!(r.status()["enabled"], false);
    assert_eq!(r.status()["authConfigured"], true);
    assert_eq!(vault.get("key").unwrap().unwrap(), "baidu-password");
    r.select_provider("webdav").unwrap();
    assert_eq!(r.status()["linked"], true);
    assert_eq!(r.status()["enabled"], false);
    r.disconnect().unwrap();
    assert_eq!(r.status()["linked"], false);
    assert_eq!(r.tick(false).unwrap(), json!({"state":"disabled"}));
    assert!(vault.get("oauth-app").unwrap().is_some());
}

#[test]
fn webdav_rejects_insecure_or_misdirected_logins_and_redacts_errors() {
    let (url, _) = server();
    let temp = tempfile::tempdir().unwrap();
    let mut r = BackupRuntime::new(temp.path().to_owned(), Box::new(Memory::default()));
    for provider in ["123pan", "jianguoyun"] {
        r.select_provider(provider).unwrap();
        assert!(r.connect_webdav(provider, &url, "user", "pass").is_err());
    }
    r.select_provider("synology").unwrap();
    assert!(r.connect_webdav("webdav", &url, "user", "pass").is_err());
    for endpoint in [
        "http://example.org",
        "file:///tmp",
        &url.replace("http://", "http://me:pwd@"),
        &format!("{url}?q=abc"),
        &format!("{url}redirect/"),
    ] {
        assert!(r
            .connect_webdav("synology", endpoint, "user", "pass")
            .is_err());
    }
    let err = r
        .connect_webdav("synology", &url, "user", "wrong-secret")
        .unwrap_err();
    assert!(err.contains("401"));
    assert!(!err.contains("wrong-secret") && !err.contains("server-private"));
    assert_eq!(r.status()["linked"], false);
    r.connect_webdav("synology", &url, "user", "pass").unwrap();
    assert_eq!(r.status()["linked"], true);
}

#[test]
fn webdav_history_pages_are_scoped_and_ordered_by_snapshot_time() {
    let (url, disk) = server();
    let temp = tempfile::tempdir().unwrap();
    let mut r = BackupRuntime::new(temp.path().to_owned(), Box::new(Memory::default()));
    r.select_provider("webdav").unwrap();
    r.connect_webdav("webdav", &url, "user", "pass").unwrap();
    let folder = "/test%20drive/SideX-backups/v2/config";
    {
        let mut d = disk.lock().unwrap();
        for i in 1..=52 {
            d.files.insert(
                format!("{folder}/cfg-{i}-{i:032x}.sidexbackup"),
                vec![1; 80],
            );
        }
        d.files
            .insert(format!("{folder}/other.sidexbackup"), vec![1; 80]);
        d.files
            .insert(format!("{folder}/cfg-55-{:032x}.sidexbackup", 55), vec![]);
    }
    let first = r.list(None).unwrap();
    assert_eq!(first["items"][0]["createdAtMs"], 52);
    assert_eq!(first["items"].as_array().unwrap().len(), 50);
    let next = r
        .list(Some(first["cursor"].as_str().unwrap().to_owned()))
        .unwrap();
    assert_eq!(next["items"].as_array().unwrap().len(), 2);
    assert_eq!(next["items"][1]["createdAtMs"], 1);
    assert!(next["cursor"].is_null());
    assert!(r.list(Some("invalid".to_owned())).is_err());
}

fn connected(root: &std::path::Path, vault: &Memory, url: &str) -> BackupRuntime {
    let mut r = BackupRuntime::new(root.to_owned(), Box::new(vault.clone()));
    r.select_provider("webdav").unwrap();
    r.connect_webdav("webdav", url, "user", "pass").unwrap();
    r.configure_key("fixture-password").unwrap();
    fs::create_dir_all(root.join("rules")).unwrap();
    r
}

#[test]
fn increment_reuses_chunks_after_restart_rename_and_revert_and_restores_without_base() {
    let (url, disk) = server();
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path();
    let vault = Memory::default();
    let mut r = connected(root, &vault, &url);
    let file = root.join("rules/a.md");
    let renamed = root.join("rules/重命名.md");
    let chunk = 4 * 1024 * 1024;
    let mut data = vec![7; chunk + 10];
    fs::write(&file, &data).unwrap();
    fs::write(root.join("rules/b.md"), "constant").unwrap();
    fs::write(root.join("rules/empty"), []).unwrap();
    r.tick(true).unwrap();
    fs::rename(&file, &renamed).unwrap();
    let mut r = BackupRuntime::new(root.to_owned(), Box::new(vault.clone()));
    assert_eq!(r.tick(true).unwrap()["uploadedVolumes"], 0);
    data[chunk] = 8;
    fs::write(&renamed, &data).unwrap();
    let delta = r.tick(true).unwrap();
    assert_eq!(delta["reusedBytes"], chunk + 8);
    assert_eq!(delta["uploadedVolumes"], 1);
    data[chunk] = 7;
    fs::write(&renamed, &data).unwrap();
    assert_eq!(r.tick(true).unwrap()["uploadedVolumes"], 0);
    let id = r.list(None).unwrap()["items"][0]["snapshotId"]
        .as_str()
        .unwrap()
        .to_owned();
    disk.lock()
        .unwrap()
        .files
        .retain(|p, _| !p.contains("/config/") || p.contains(&id));
    let other = tempfile::tempdir().unwrap();
    let mut other_r = connected(other.path(), &Memory::default(), &url);
    let p = other_r.preview_restore(&id).unwrap();
    other_r
        .confirm_restore(p["restoreId"].as_str().unwrap())
        .unwrap();
    assert_eq!(
        fs::read(other.path().join("rules/重命名.md")).unwrap(),
        data
    );
    assert_eq!(
        fs::metadata(other.path().join("rules/empty"))
            .unwrap()
            .len(),
        0
    );
}

#[test]
fn increment_replaces_missing_volumes_and_isolates_other_devices() {
    let (url, disk) = server();
    let first = tempfile::tempdir().unwrap();
    let second = tempfile::tempdir().unwrap();
    let mut a = connected(first.path(), &Memory::default(), &url);
    let mut b = connected(second.path(), &Memory::default(), &url);
    for root in [first.path(), second.path()] {
        fs::write(root.join("rules/shared.md"), "same").unwrap();
    }
    a.tick(true).unwrap();
    disk.lock()
        .unwrap()
        .files
        .retain(|p, _| !p.contains("/objects/"));
    fs::write(first.path().join("rules/new.md"), "new").unwrap();
    assert_eq!(a.tick(true).unwrap()["reusedBytes"], 0);
    assert_eq!(b.tick(true).unwrap()["reusedBytes"], 0);
    let id = a.list(None).unwrap()["items"][1]["snapshotId"]
        .as_str()
        .unwrap()
        .to_owned();
    let p = b.preview_restore(&id).unwrap();
    b.confirm_restore(p["restoreId"].as_str().unwrap()).unwrap();
    assert_eq!(
        fs::read(second.path().join("rules/new.md")).unwrap(),
        b"new"
    );
}

#[test]
fn increment_prunes_only_unreferenced_volumes_and_retries_failed_cleanup_without_upload() {
    let (url, disk) = server();
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path();
    let vault = Memory::default();
    connected(root, &vault, &url);
    let state = root.join("backup/state.json");
    let mut settings: serde_json::Value =
        serde_json::from_slice(&fs::read(&state).unwrap()).unwrap();
    settings["fileOptions"]["retentionCount"] = json!(1);
    fs::write(state, settings.to_string()).unwrap();
    let mut r = BackupRuntime::new(root.to_owned(), Box::new(vault.clone()));
    let file = root.join("rules/a.md");
    let shared = root.join("rules/shared.md");
    fs::write(&shared, "constant").unwrap();
    fs::write(&file, "v1").unwrap();
    r.tick(true).unwrap();
    let original = disk.lock().unwrap().writes[0].clone();
    fs::write(&file, "v2").unwrap();
    let result = r.tick(true).unwrap();
    assert_eq!(result["removedVersions"], 1);
    assert!(disk.lock().unwrap().files.contains_key(&original));
    let foreign = format!(
        "/test%20drive/SideX-backups/v2/objects/{:032x}-0.sidexbackup",
        42
    );
    {
        let mut d = disk.lock().unwrap();
        d.files.insert(foreign.clone(), vec![9; 70]);
        d.delete_failure = Some(DeleteFailure::Forbidden);
    }
    fs::remove_file(&shared).unwrap();
    let result = r.tick(true).unwrap();
    assert_eq!(result["state"], "success");
    assert_eq!(result["cleanupPending"], true);
    assert!(disk.lock().unwrap().files.contains_key(&original));
    disk.lock().unwrap().delete_failure = None;
    let mut r = BackupRuntime::new(root.to_owned(), Box::new(vault));
    let done = r.tick(true).unwrap();
    assert_eq!(done["state"], "unchanged");
    assert_eq!(done["removedVolumes"], 1);
    let d = disk.lock().unwrap();
    assert!(!d.files.contains_key(&original));
    assert!(d.files.contains_key(&foreign));
    assert_eq!(d.files.len(), 3);
    assert_eq!(d.writes.len(), 5);
    assert!(d.deletes[0].contains("/config/"));
}

#[test]
fn increment_abandoned_upload_is_collected_only_after_next_success() {
    let (url, disk) = server();
    let tmp = tempfile::tempdir().unwrap();
    let vault = Memory::default();
    let mut r = connected(tmp.path(), &vault, &url);
    let file = tmp.path().join("rules/test.md");
    fs::write(&file, "orphan").unwrap();
    disk.lock().unwrap().fail_index = true;
    assert!(r.tick(true).is_err());
    let orphan = disk.lock().unwrap().writes[0].clone();
    assert_eq!(disk.lock().unwrap().deletes, Vec::<String>::new());
    disk.lock().unwrap().fail_index = false;
    r.configure_key("fixture-password").unwrap();
    fs::write(&file, "committed").unwrap();
    r.tick(true).unwrap();
    assert!(!disk.lock().unwrap().files.contains_key(&orphan));
}

#[test]
fn increment_retention_can_shrink_without_a_new_snapshot_and_zero_disables_expiry() {
    let (url, disk) = server();
    let tmp = tempfile::tempdir().unwrap();
    let vault = Memory::default();
    let mut r = connected(tmp.path(), &vault, &url);
    assert_eq!(r.options()["retentionCount"], 10);
    assert!(r.set_options_with_retention(true, true, 5, 1001).is_err());
    r.set_options_with_retention(true, true, 5, 0).unwrap();
    r.set_options(true, true, 8).unwrap();
    assert_eq!(r.options()["retentionCount"], 0);
    for data in ["1", "2"] {
        fs::write(tmp.path().join("rules/test.md"), data).unwrap();
        r.tick(true).unwrap();
    }
    assert_eq!(disk.lock().unwrap().files.len(), 4);
    r.set_options_with_retention(true, true, 5, 1).unwrap();
    let mut r = BackupRuntime::new(tmp.path().to_owned(), Box::new(vault));
    assert_eq!(r.options()["retentionCount"], 1);
    assert_eq!(r.tick(true).unwrap()["state"], "unchanged");
    assert_eq!(disk.lock().unwrap().files.len(), 2);
}

#[test]
fn increment_edge_shared_volume_cache_and_corruption_during_restore() {
    let (url, disk) = server();
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path();
    let mut runtime = connected(root, &Memory::default(), &url);
    let a = root.join("rules/a.md");
    let b = root.join("rules/b.md");
    let c = root.join("rules/c.md");
    fs::write(&a, "first").unwrap();
    fs::write(&c, "third").unwrap();
    runtime.tick(true).unwrap();
    fs::write(&b, "second").unwrap();
    runtime.tick(true).unwrap();
    let id = runtime.list(None).unwrap()["items"][0]["snapshotId"]
        .as_str()
        .unwrap()
        .to_owned();
    fs::write(&a, "edited").unwrap();
    let preview = runtime.preview_restore(&id).unwrap();
    runtime
        .confirm_restore(preview["restoreId"].as_str().unwrap())
        .unwrap();
    assert_eq!(fs::read(&a).unwrap(), b"first");
    assert_eq!(fs::read(&c).unwrap(), b"third");
    {
        let mut drive = disk.lock().unwrap();
        assert_eq!(
            drive
                .reads
                .iter()
                .filter(|p| p.contains("/objects/"))
                .count(),
            2
        );
        let part = drive.writes[2].clone();
        drive.files.get_mut(&part).unwrap()[16] ^= 1;
    }
    fs::write(&a, "preserve").unwrap();
    let preview = runtime.preview_restore(&id).unwrap();
    assert!(runtime
        .confirm_restore(preview["restoreId"].as_str().unwrap())
        .is_err());
    assert_eq!(fs::read(&a).unwrap(), b"preserve");
}

#[test]
fn increment_edge_partial_sweep_retries_after_restart_and_keeps_new_version() {
    let (url, disk) = server();
    let tmp = tempfile::tempdir().unwrap();
    let vault = Memory::default();
    let mut r = connected(tmp.path(), &vault, &url);
    r.set_options_with_retention(true, true, 1, 1).unwrap();
    let a = tmp.path().join("rules/a.md");
    fs::write(&a, "first").unwrap();
    r.tick(true).unwrap();
    disk.lock().unwrap().delete_failure = Some(DeleteFailure::VolumeMultiStatus);
    fs::write(&a, "second").unwrap();
    assert_eq!(r.tick(true).unwrap()["cleanupPending"], true);
    {
        let mut d = disk.lock().unwrap();
        assert_eq!(d.files.len(), 3);
        d.delete_failure = None;
    }
    let mut r = BackupRuntime::new(tmp.path().to_owned(), Box::new(vault));
    r.enable(true).unwrap();
    let retry = r.tick(false).unwrap();
    assert_eq!(retry["state"], "unchanged");
    assert_eq!(retry["removedVolumes"], 1);
    let d = disk.lock().unwrap();
    assert_eq!(d.files.len(), 2);
    assert!(d.files.contains_key(&d.writes[2]));
    assert!(d.files.contains_key(&d.writes[3]));
}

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

#[derive(Default)]
struct Disk {
    directories: BTreeSet<String>,
    files: BTreeMap<String, Vec<u8>>,
    writes: Vec<String>,
    fail_upload: bool,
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
        "PUT" if disk.fail_upload => (507, vec![]),
        "PUT" => {
            assert_eq!(headers["if-none-match"], "*");
            let (parent, _) = path.rsplit_once('/').unwrap();
            assert!(disk.directories.contains(&format!("{parent}/")));
            disk.writes.push(path.to_owned());
            disk.files.insert(path.to_owned(), body);
            (201, vec![])
        }
        "GET" => (200, disk.files[path].clone()),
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

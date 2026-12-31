use aes_gcm::{
    aead::{Aead, Payload},
    Aes256Gcm, KeyInit, Nonce,
};
use serde_json::{json, Value};
use sidex_settings::backup::{
    full::{Preview, Snapshot, Sources},
    runtime::{BackupRuntime, Vault},
    scheduler::BackupScheduler,
};
use std::{
    collections::BTreeMap,
    fs,
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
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
struct Temp(PathBuf);
impl Temp {
    fn new() -> Self {
        let p = std::env::temp_dir().join(format!("sidex-full-{}", rand::random::<u128>()));
        fs::create_dir(&p).unwrap();
        Self(p.canonicalize().unwrap())
    }
}
impl Drop for Temp {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}
fn put(root: &Path, path: &str, data: impl AsRef<[u8]>) {
    let p = root.join(path);
    fs::create_dir_all(p.parent().unwrap()).unwrap();
    fs::write(p, data).unwrap();
}
#[test]
fn autobackup_encrypted_profile_and_json_import_stay_in_native_vault() {
    let t = Temp::new();
    let vault = Memory::default();
    let mut r = BackupRuntime::new(t.0.clone(), Box::new(vault.clone()));
    let path = t.0.join("profile.abprofile");
    let record = json!({"version":2,"folder":"AutoBackup","record":{"app":{"client_id":"test-client","client_secret":"test-secret","directory":true},"tokens":null,"expires_at":0}});
    let mut key = [0; 32];
    let salt = [5; 16];
    let nonce = [8; 12];
    pbkdf2::pbkdf2_hmac::<sha2::Sha256>(b"profile-password", &salt, 600000, &mut key);
    let aad = b"ABPROFILE1";
    let body = Aes256Gcm::new_from_slice(&key)
        .unwrap()
        .encrypt(
            Nonce::from_slice(&nonce),
            Payload {
                msg: &serde_json::to_vec(&record).unwrap(),
                aad,
            },
        )
        .unwrap();
    fs::write(&path, [aad.as_slice(), &salt, &nonce, &body].concat()).unwrap();
    assert!(r.import_login(&path, "wrong-password").is_err());
    assert!(!r.status()["authConfigured"].as_bool().unwrap());
    assert_eq!(
        r.import_login(&path, "profile-password").unwrap()["linked"],
        false
    );
    assert_eq!(r.status()["appName"], "AutoBackup");
    assert!(vault
        .get("oauth-app")
        .unwrap()
        .unwrap()
        .contains("test-client"));
    assert!(!r.status().to_string().contains("test-secret"));
    assert!(!fs::read_to_string(t.0.join("backup/state.json"))
        .unwrap()
        .contains("test-"));
    fs::write(
        &path,
        br#"{"appKey":"test-two","secretKey":"test-private","appName":"../bad"}"#,
    )
    .unwrap();
    assert!(r.import_login(&path, "").is_err());
    assert_eq!(r.status()["appName"], "AutoBackup");
    fs::write(
        &path,
        br#"{"appKey":"test-two","secretKey":"test-private","appName":"MyApp"}"#,
    )
    .unwrap();
    assert_eq!(r.import_login(&path, "").unwrap()["linked"], false);
    assert_eq!(r.status()["appName"], "MyApp");
}
#[test]
fn user_scope_and_custom_auto_frequency_persist_and_reject_invalid_paths() {
    let t = Temp::new();
    let root = t.0.join("config");
    let folder = t.0.join("照片");
    put(&folder, "nested/example", b"123");
    let mut r = BackupRuntime::new(root.clone(), Box::new(Memory::default()));
    assert!(r.set_options(true, true, 0).is_err());
    assert!(r.set_options(false, false, 7).is_err());
    assert!(r.add_folder(&t.0).is_err());
    r.add_folder(&folder).unwrap();
    assert!(r.add_folder(&folder.join("nested")).is_err());
    r.set_options(false, false, 7).unwrap();
    let mut r = BackupRuntime::new(root, Box::new(Memory::default()));
    let opts = r.options();
    assert_eq!(opts["intervalMinutes"], 7);
    assert_eq!(opts["extensions"], false);
    assert_eq!(opts["folders"][0], json!(folder.canonicalize().unwrap()));
    assert!(r.coverage().unwrap()["categories"]
        .as_array()
        .unwrap()
        .iter()
        .any(|c| c["id"] == "folders" && c["bytes"] == 3));
    r.set_options(true, true, 1).unwrap();
    r.remove_folder(0).unwrap();
    assert_eq!(r.options()["folders"], json!([]));
    let mut s = BackupScheduler::new();
    s.link("a".into());
    s.enable(true, 0).unwrap();
    assert!(s.scan_due(0, 7));
    s.scanned(0);
    let s = BackupScheduler::from_state(s.snapshot_state().unwrap()).unwrap();
    assert!(!s.scan_due(419999, 7));
    assert!(s.scan_due(420000, 7));
    assert!(s.scan_due(60000, 1));
}
#[test]
fn cloud_volumes_roundtrip_settings_extensions_and_chosen_folder() {
    let t = Temp::new();
    let root = t.0.join("src");
    let ext = t.0.join("xdg/extensions");
    let folder = t.0.join("自选");
    put(
        &root,
        "UserData/User/settings.json",
        r#"{"a.plugin.option":true,"sidex.models.enabled":["a"],"nested":{"password":"never-copy","theme":"red"}}"#,
    );
    put(
        &root,
        "UserData/User/profiles/id/settings.json",
        r#"{"editor.formatOnSave":true}"#,
    );
    put(&root, "UserData/User/snippets/a.code-snippets", b"{}");
    put(&root, "UserData/User/keybindings.json", b"[]");
    put(&root, "rules/a.md", b"rule");
    put(&root, "backup/state.json", b"private");
    put(&ext, "test.ext-1.0.0/package.json", b"{}");
    let big = vec![9; 17 * 1024 * 1024 + 1];
    put(&ext, "test.ext-1.0.0/bin/tool", &big);
    put(&folder, "inner/中文.txt", b"selected-content");
    put(&folder, ".hidden", b"");
    #[cfg(unix)]
    std::os::unix::fs::symlink(&root, folder.join("no-follow")).unwrap();
    let sources = Sources::new(root.clone(), ext.clone(), vec![folder.clone()]);
    let snap = Snapshot::collect(&sources, true, true).unwrap();
    let digest = snap.digest().unwrap();
    let mut parts = BTreeMap::new();
    let blob = snap
        .pack("test-password", |name, bytes| {
            assert!(!String::from_utf8_lossy(bytes).contains("selected-content"));
            let id = parts.len() as u64 + 1;
            parts.insert(id, (name.to_owned(), bytes.to_vec()));
            Ok(id)
        })
        .unwrap();
    assert!(parts.len() >= 2);
    assert!(!String::from_utf8_lossy(&blob).contains("中文"));
    put(&folder, "inner/中文.txt", b"changed");
    assert_ne!(
        Snapshot::collect(&sources, true, true)
            .unwrap()
            .digest()
            .unwrap(),
        digest
    );
    let target = t.0.join("target");
    let dest = t.0.join("dest");
    let extensions = t.0.join("xdg2/extensions");
    put(
        &target,
        "UserData/User/settings.json",
        r#"{"local":1,"nested":{"password":"local-password"}}"#,
    );
    let targets = Sources::new(target.clone(), extensions.clone(), vec![dest.clone()]);
    assert!(Preview::open(&blob, "bad-password", &targets).is_err());
    let restore = || Preview::open(&blob, "test-password", &targets).unwrap();
    let pending = restore();
    put(&target, "rules/a.md", b"modified after preview");
    assert!(pending
        .confirm(|_, _| panic!("must reject stale preview before downloading"))
        .is_err());
    let mut fetch = |name: &str, id: u64| {
        assert_eq!(parts[&id].0, name);
        Ok(parts[&id].1.clone())
    };
    assert!(restore()
        .confirm(|name, id| {
            let mut b = fetch(name, id)?;
            b[0] ^= 1;
            Ok(b)
        })
        .is_err());
    assert!(!extensions.join("test.ext-1.0.0/package.json").exists());
    restore().confirm(&mut fetch).unwrap();
    let settings: Value =
        serde_json::from_slice(&fs::read(target.join("UserData/User/settings.json")).unwrap())
            .unwrap();
    assert_eq!(
        settings,
        json!({"a.plugin.option":true,"sidex.models.enabled":["a"],"nested":{"theme":"red","password":"local-password"},"local":1})
    );
    assert!(target
        .join("UserData/User/profiles/id/settings.json")
        .is_file());
    assert_eq!(fs::read(target.join("rules/a.md")).unwrap(), b"rule");
    assert!(!target.join("backup/state.json").exists());
    assert_eq!(
        fs::read(extensions.join("test.ext-1.0.0/bin/tool")).unwrap(),
        big
    );
    assert_eq!(
        fs::read(dest.join("1-自选/inner/中文.txt")).unwrap(),
        b"selected-content"
    );
    assert!(dest.join("1-自选/.hidden").is_file());
    assert!(!dest.join("1-自选/no-follow").exists());
}

#[test]
fn extension_settings_and_empty_jsonc_are_handled_without_private_storage() {
    let t = Temp::new();
    let root = &t.0;
    let src = Sources::new(root.clone(), root.join("extensions"), vec![]);
    put(
        root,
        "data/User/globalStorage/example.addon/settings.json",
        r#"{"editor.experimental.asyncTokenization":true,"service.token":"secret"}"#,
    );
    put(
        root,
        "data/User/globalStorage/example.addon/session",
        b"secret",
    );
    put(root, "data/User/globalStorage/session", b"secret");
    put(
        root,
        "data/User/globalStorage/state.vscdb.backup",
        b"private",
    );
    let snap = Snapshot::collect(&src, true, false).unwrap();
    let settings = &snap.coverage()["categories"][0];
    assert_eq!(settings["count"], 1);
    assert_eq!(
        settings["bytes"],
        serde_json::to_vec_pretty(&json!({"editor.experimental.asyncTokenization":true}))
            .unwrap()
            .len()
    );
    put(
        root,
        "UserData/User/keybindings.json",
        b"// empty keybindings\n",
    );
    put(root, "UserData/User/settings.json", b"\xef\xbb\xbf   ");
    assert_eq!(
        Snapshot::collect(&src, true, false).unwrap().coverage()["categories"][0]["count"],
        3
    );
}

#[test]
fn windows_share_scope_and_never_run_two_backup_operations_together() {
    let t = Temp::new();
    let root = t.0.join("data");
    let folder = t.0.join("docs");
    put(&folder, "one.md", "one");
    let mut a = BackupRuntime::new(root.clone(), Box::new(Memory::default()));
    let mut b = BackupRuntime::new(root, Box::new(Memory::default()));
    a.exclusive(|r| {
        assert!(b.exclusive(|_| Ok(())).is_err());
        r.add_folder(&folder)
    })
    .unwrap();
    b.exclusive(|r| {
        assert_eq!(r.options()["folders"][0], json!(folder));
        r.remove_folder(0)
    })
    .unwrap();
    a.exclusive(|r| {
        assert_eq!(r.options()["folders"], json!([]));
        Ok(())
    })
    .unwrap();
}

#[test]
fn scan_deep_folder_roundtrips_files_and_preserves_siblings() {
    let t = Temp::new();
    let folder = t.0.join("data");
    let nested = format!("{}note.txt", "d/".repeat(140));
    put(&folder, &nested, b"deep");
    put(&folder, "z.txt", b"end");
    let sources = Sources::new(t.0.join("cfg"), t.0.join("ext"), vec![folder]);
    let snapshot = Snapshot::collect(&sources, false, false).unwrap();
    assert_eq!(snapshot.coverage()["categories"][2]["count"], 2);
    let mut parts = BTreeMap::new();
    let blob = snapshot
        .pack("test-password", |_, bytes| {
            let id = parts.len() as u64 + 1;
            parts.insert(id, bytes.to_vec());
            Ok(id)
        })
        .unwrap();
    let dest = t.0.join("dest");
    let targets = Sources::new(t.0.join("cfg"), t.0.join("ext"), vec![dest.clone()]);
    Preview::open(&blob, "test-password", &targets)
        .unwrap()
        .confirm(|_, id| Ok(parts[&id].clone()))
        .unwrap();
    assert_eq!(fs::read(dest.join("1-data").join(nested)).unwrap(), b"deep");
    assert_eq!(fs::read(dest.join("1-data/z.txt")).unwrap(), b"end");
}

#[cfg(unix)]
#[test]
fn scan_skips_linked_sources_without_shadowing_safe_extensions() {
    use std::os::unix::fs::symlink;
    let t = Temp::new();
    let main = t.0.join("extensions");
    let legacy = t.0.join("legacy");
    let linked = t.0.join("linked");
    let outside = t.0.join("outside");
    put(&outside, "pkg/secret", b"do not read");
    put(&legacy, "pkg/local", b"ok");
    symlink(&outside, &main).unwrap();
    symlink(&outside, legacy.join("link")).unwrap();
    symlink(&linked, &linked).unwrap();
    let mut r = BackupRuntime::new(t.0.join("config"), Box::new(Memory::default()));
    r.set_extension_sources(main, Some(legacy), vec![linked]);
    r.set_options(false, true, 5).unwrap();
    let coverage = r.coverage().unwrap();
    assert_eq!(coverage["excluded"], 3);
    assert_eq!(coverage["categories"][1]["count"], 1);
    assert_eq!(coverage["categories"][1]["bytes"], 2);
}

#[cfg(unix)]
#[test]
fn scan_does_not_claim_success_when_only_source_is_a_link() {
    let t = Temp::new();
    let ext = t.0.join("extensions");
    std::os::unix::fs::symlink(t.0.join("missing"), &ext).unwrap();
    let sources = Sources::new(t.0.join("cfg"), ext, vec![]);
    let error = Snapshot::collect(&sources, false, true).err().unwrap();
    assert!(error.contains("没有可备份") && error.contains("符号链接"));
}

#[test]
fn increment_edge_uses_sanitized_size_when_json_pretty_print_crosses_block_boundary() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path();
    let json = format!("[{}0]", "0,".repeat(900_000));
    put(root, "settings.json", &json);
    let sources = Sources::new(root.to_owned(), root.join("extensions"), vec![]);
    let snapshot = Snapshot::collect(&sources, true, false).unwrap();
    assert!(
        snapshot.coverage()["categories"][0]["bytes"]
            .as_u64()
            .unwrap()
            > 4 * 1024 * 1024
    );
}

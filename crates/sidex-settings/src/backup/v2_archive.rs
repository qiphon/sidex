//! Offline archive and restore transaction. The desktop adapter must enforce an
//! exclusive maintenance window and activation review before using this engine.
use super::{
    snapshot::{cipher, snapshot_digest},
    v2::{capture, checked, empty, file_hash, merge, safe_id},
};
use aes_gcm::{
    aead::{Aead, Payload},
    Aes256Gcm, Nonce,
};
use rand::{rngs::OsRng, RngCore};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    fs,
    io::{Read, Write},
    path::{Path, PathBuf},
};

const BLOCK: usize = 4 * 1024 * 1024;
pub const MAX_CONFIG_BACKUP: usize = 16 * 1024 * 1024 + 52;
const CONFIG_MAGIC: &[u8; 8] = b"SDXCFG2\0";
pub const CONFIG_CATEGORIES: &[&str] = &["profile", "settings", "keybindings", "snippets"];

fn validate_config_snapshot(snapshot: &Value) -> Result<(), String> {
    merge(&json!({}), snapshot)?;
    let template = empty();
    for (name, value) in snapshot.as_object().ok_or("invalid manifest")? {
        if name != "schema_version" && !CONFIG_CATEGORIES.contains(&name.as_str()) && value != &template[name] {
            return Err("当前云端仅支持用户配置备份，不支持其他资源".into());
        }
    }
    if snapshot["profile"].as_object().is_none_or(|p| p.iter().any(|(k,v)| k != "name" || !v.as_str().is_some_and(|s| !s.is_empty() && s.len()<=256 && !s.chars().any(char::is_control)))) {
        return Err("invalid profile name".into());
    }
    Ok(())
}

/// V2 configuration-only transport: magic + random salt + authenticated manifest.
/// No plaintext settings or external content objects are ever uploaded.
pub fn pack_config_backup(snapshot: &Value, pass: &str) -> Result<Vec<u8>, String> {
    validate_config_snapshot(snapshot)?;
    let bytes = json_bytes(snapshot)?;
    if bytes.len() > 16 * 1024 * 1024 { return Err("configuration backup too large".into()); }
    let mut salt = [0u8;16]; OsRng.fill_bytes(&mut salt);
    let crypto = cipher(pass, &salt)?;
    let mut blob = CONFIG_MAGIC.to_vec(); blob.extend(salt);
    blob.extend(seal(&crypto, &bytes, "manifest")?);
    Ok(blob)
}

pub fn unpack_config_backup(blob: &[u8], pass: &str) -> Result<Value, String> {
    if blob.len() < 52 || blob.len() > MAX_CONFIG_BACKUP || !blob.starts_with(CONFIG_MAGIC) {
        return Err("invalid V2 configuration backup".into());
    }
    let crypto = cipher(pass, &blob[8..24])?;
    let manifest: Value = serde_json::from_slice(&open(&crypto, &blob[24..], "manifest")?).map_err(|_| "invalid manifest")?;
    validate_config_snapshot(&manifest)?;
    Ok(manifest)
}

pub fn prepare_config_archive(archive: &Path, blob: &[u8], pass: &str) -> Result<(), String> {
    unpack_config_backup(blob, pass)?;
    fs::create_dir(archive).map_err(|_| "cannot create restore archive")?;
    write(&archive.join("salt"), &blob[8..24])?;
    write(&archive.join("manifest.enc"), &blob[24..])
}
fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}
pub(super) fn seal(cipher: &Aes256Gcm, data: &[u8], label: &str) -> Result<Vec<u8>, String> {
    let mut nonce = [0u8; 12];
    OsRng.fill_bytes(&mut nonce);
    let mut out = nonce.to_vec();
    out.extend(
        cipher
            .encrypt(
                Nonce::from_slice(&nonce),
                Payload {
                    msg: data,
                    aad: label.as_bytes(),
                },
            )
            .map_err(|_| "archive encryption failure")?,
    );
    Ok(out)
}
pub(super) fn open(cipher: &Aes256Gcm, data: &[u8], label: &str) -> Result<Vec<u8>, String> {
    if data.len() < 28 {
        return Err("invalid encrypted object".into());
    }
    cipher
        .decrypt(
            Nonce::from_slice(&data[..12]),
            Payload {
                msg: &data[12..],
                aad: label.as_bytes(),
            },
        )
        .map_err(|_| "archive authentication failed".into())
}
fn write(path: &Path, bytes: &[u8]) -> Result<(), String> {
    if let Some(p) = path.parent() {
        fs::create_dir_all(p).map_err(|e| e.to_string())?;
    }
    fs::write(path, bytes).map_err(|e| e.to_string())
}
fn json_bytes(value: &Value) -> Result<Vec<u8>, String> {
    serde_json::to_vec_pretty(value).map_err(|e| e.to_string())
}
fn read_bounded(path: &Path, max: usize) -> Result<Vec<u8>, String> {
    let mut bytes = Vec::new();
    fs::File::open(path)
        .map_err(|e| e.to_string())?
        .take(max as u64 + 1)
        .read_to_end(&mut bytes)
        .map_err(|e| e.to_string())?;
    if bytes.len() > max {
        return Err("archive object limit exceeded".into());
    }
    Ok(bytes)
}
fn digest_ok(s: &str) -> bool {
    s.len() == 64 && s.bytes().all(|c| c.is_ascii_hexdigit())
}
fn descriptor(f: &Value) -> Result<(&str, &str, u64), String> {
    if f["category"] != "extensions" {
        return Err("unsupported file category".into());
    }
    let path = f["path"].as_str().ok_or("missing file path")?;
    let sha = f["sha256"]
        .as_str()
        .filter(|s| digest_ok(s))
        .ok_or("invalid file hash")?;
    let size = f["size"]
        .as_u64()
        .filter(|n| *n <= 1024 * 1024 * 1024)
        .ok_or("invalid file size")?;
    Ok((path, sha, size))
}
pub fn capture_archive(
    source: &Path,
    archive: &Path,
    state: &Value,
    pass: &str,
) -> Result<Value, String> {
    let manifest = capture(source, state)?;
    snapshot_digest(&manifest)?;
    fs::create_dir(archive).map_err(|e| e.to_string())?;
    let mut salt = [0u8; 16];
    OsRng.fill_bytes(&mut salt);
    let crypto = cipher(pass, &salt)?;
    write(&archive.join("salt"), &salt)?;
    for f in manifest["files"].as_array().unwrap() {
        let (path, sha, size) = descriptor(f)?;
        let mut input = fs::File::open(checked(source, &format!("extensions/{path}"))?)
            .map_err(|e| e.to_string())?;
        let mut hash = Sha256::new();
        let mut left = size;
        let mut index = 0;
        while left > 0 {
            let n = left.min(BLOCK as u64) as usize;
            let mut buffer = vec![0; n];
            input.read_exact(&mut buffer).map_err(|e| e.to_string())?;
            hash.update(&buffer);
            let label = format!("{sha}-{index}");
            let destination = archive.join("objects").join(&label);
            if !destination.exists() {
                write(&destination, &seal(&crypto, &buffer, &label)?)?;
            }
            left -= n as u64;
            index += 1;
        }
        let mut extra = [0];
        if input.read(&mut extra).map_err(|e| e.to_string())? != 0
            || format!("{:x}", hash.finalize()) != sha
        {
            return Err("source changed during capture".into());
        }
    }
    write(
        &archive.join("manifest.enc"),
        &seal(&crypto, &json_bytes(&manifest)?, "manifest")?,
    )?;
    Ok(manifest)
}
fn load(archive: &Path, pass: &str) -> Result<(Value, Aes256Gcm), String> {
    let salt = read_bounded(&archive.join("salt"), 16)?;
    if salt.len() != 16 {
        return Err("invalid archive salt".into());
    }
    let crypto = cipher(pass, &salt)?;
    let bytes = open(
        &crypto,
        &read_bounded(&archive.join("manifest.enc"), 16 * 1024 * 1024 + 28)?,
        "manifest",
    )?;
    let manifest: Value = serde_json::from_slice(&bytes).map_err(|_| "invalid manifest")?;
    merge(&json!({}), &manifest)?;
    Ok((manifest, crypto))
}
fn selected(categories: &Value, key: &str) -> bool {
    categories
        .as_array()
        .is_some_and(|a| a.iter().any(|v| v == key))
}
fn filtered(manifest: &Value, categories: &Value) -> Value {
    let mut out = empty();
    for (key, value) in manifest.as_object().into_iter().flatten() {
        if selected(categories, key) {
            out[key] = value.clone();
        }
    }
    if selected(categories, "extensions") {
        out["files"] = manifest["files"].clone();
    }
    out
}
enum Content {
    Bytes(Vec<u8>),
    Blob(Value),
}
struct Change {
    path: String,
    content: Content,
}
fn plan(
    target: &Path,
    manifest: &Value,
    categories: &Value,
) -> Result<(Vec<Change>, Vec<String>), String> {
    let mut changes = Vec::new();
    let mut pending = Vec::new();
    let selected_manifest = filtered(manifest, categories);
    let local = super::v2::capture(target, &json!({"categories":categories}))?;
    // Preserve the full existing user settings, including local credentials.
    let mut local = local;
    local["settings"] =
        super::runtime::read_json(&checked(target, "UserData/User/settings.json")?)?;
    local["keybindings"] =
        super::runtime::read_json(&checked(target, "UserData/User/keybindings.json")?)?;
    let mut merged = merge(&local, &selected_manifest)?;
    if selected(categories, "profile") {
        if let Some(name) = selected_manifest["profile"]["name"].as_str().filter(|s| !s.is_empty() && s.len()<=256 && !s.chars().any(char::is_control)) {
            merged["settings"].as_object_mut().ok_or("invalid local settings")?.insert("sidex.backup.profileName".into(), json!(name));
        }
    }
    fn add(changes: &mut Vec<Change>, path: String, value: &Value) -> Result<(), String> {
        changes.push(Change {
            path,
            content: Content::Bytes(json_bytes(value)?),
        });
        Ok(())
    }
    if selected(categories, "settings") || selected(categories, "profile") {
        add(
            &mut changes,
            "UserData/User/settings.json".into(),
            &merged["settings"],
        )?;
    }
    if selected(categories, "keybindings") {
        add(
            &mut changes,
            "UserData/User/keybindings.json".into(),
            &merged["keybindings"],
        )?;
    }
    if selected(categories, "snippets") {
        for (name, value) in selected_manifest["snippets"]
            .as_object()
            .into_iter()
            .flatten()
        {
            if !safe_id(name) {
                return Err("invalid snippet filename".into());
            }
            add(
                &mut changes,
                format!("UserData/User/snippets/{name}"),
                value,
            )?;
        }
    }
    if selected(categories, "hooks") && !selected_manifest["hooks"].as_array().unwrap().is_empty() {
        let mut hooks = super::runtime::read_json(&checked(target, "hooks.json")?)?["hooks"]
            .as_array()
            .cloned()
            .unwrap_or_default();
        for mut hook in selected_manifest["hooks"].as_array().unwrap().clone() {
            hook["enabled"] = json!(false);
            if !hooks.iter().any(|h| h["name"] == hook["name"]) {
                hooks.push(hook);
            }
        }
        add(&mut changes, "hooks.json".into(), &json!({"hooks":hooks}))?;
        pending.push("hooks".into());
    }
    // Executable definitions and unmapped workspaces remain in an inert review record.
    for key in [
        "mcp",
        "rules",
        "skills",
        "workspaces",
        "models",
        "layout",
        "profiles",
        "extensionStorage",
    ] {
        let value = &selected_manifest[key];
        if value.as_object().is_some_and(|m| !m.is_empty())
            || value.as_array().is_some_and(|a| !a.is_empty())
        {
            add(&mut changes, format!("backup/review/{key}.json"), value)?;
            pending.push(key.into());
        }
    }
    if selected(categories, "extensions") {
        for f in selected_manifest["files"].as_array().unwrap() {
            let (path, _, _) = descriptor(f)?;
            checked(target, &format!("extensions/{path}"))?;
            changes.push(Change {
                path: format!("extensions/{path}"),
                content: Content::Blob(f.clone()),
            });
        }
        if !selected_manifest["extensions"]
            .as_array()
            .unwrap()
            .is_empty()
        {
            add(
                &mut changes,
                "backup/review/extensions.json".into(),
                &merged["extensions"],
            )?;
            pending.push("extensions".into());
        }
    }
    // Reject duplicate destination paths and validate every path before writing.
    let mut unique = std::collections::HashSet::new();
    for c in &changes {
        checked(target, &c.path)?;
        if !unique.insert(c.path.clone()) {
            return Err("duplicate restore destination".into());
        }
    }
    Ok((changes, pending))
}
fn base(target: &Path, changes: &[Change]) -> Result<String, String> {
    let mut state = Vec::new();
    for c in changes {
        let p = checked(target, &c.path)?;
        let digest = if p.exists() {
            json!(file_hash(&p)?.1)
        } else {
            Value::Null
        };
        state.push(json!([c.path, digest]));
    }
    snapshot_digest(&json!(state))
}
fn stage_blob(archive: &Path, crypto: &Aes256Gcm, f: &Value, dest: &Path) -> Result<(), String> {
    let (_, sha, size) = descriptor(f)?;
    let mut output = fs::File::create(dest).map_err(|e| e.to_string())?;
    let mut left = size;
    let mut index = 0;
    let mut hash = Sha256::new();
    while left > 0 {
        let label = format!("{sha}-{index}");
        let data = open(
            crypto,
            &read_bounded(&archive.join("objects").join(&label), BLOCK + 28)?,
            &label,
        )?;
        let n = left.min(BLOCK as u64) as usize;
        if data.len() != n {
            return Err("invalid object size".into());
        }
        output.write_all(&data).map_err(|e| e.to_string())?;
        hash.update(&data);
        left -= n as u64;
        index += 1;
    }
    if format!("{:x}", hash.finalize()) != sha {
        return Err("restored content mismatch".into());
    }
    output.sync_all().map_err(|e| e.to_string())
}
fn commit(
    target: &Path,
    archive: &Path,
    crypto: &Aes256Gcm,
    changes: &[Change],
    fault: bool,
) -> Result<bool, String> {
    fs::create_dir_all(target).map_err(|e| e.to_string())?;
    let staging = target.join(format!(".backup-restore-{:032x}", rand::random::<u128>()));
    fs::create_dir(&staging).map_err(|e| e.to_string())?;
    let staged = (|| -> Result<(), String> {
        for (i, c) in changes.iter().enumerate() {
            let dest = staging.join(format!("new-{i}"));
            match &c.content {
                Content::Bytes(bytes) => write(&dest, bytes)?,
                Content::Blob(f) => stage_blob(archive, crypto, f, &dest)?,
            }
        }
        Ok(())
    })();
    if let Err(e) = staged {
        let _ = fs::remove_dir_all(&staging);
        return Err(e);
    }
    let mut committed: Vec<(PathBuf, Option<PathBuf>)> = Vec::new();
    let mut failure = None;
    for (i, c) in changes.iter().enumerate() {
        let result = (|| -> Result<(), String> {
            let dest = checked(target, &c.path)?;
            fs::create_dir_all(dest.parent().unwrap()).map_err(|e| e.to_string())?;
            let old = if dest.exists() {
                if !dest.is_file() {
                    return Err("restore destination is not a file".into());
                }
                let old = staging.join(format!("old-{i}"));
                fs::rename(&dest, &old).map_err(|e| e.to_string())?;
                Some(old)
            } else {
                None
            };
            committed.push((dest.clone(), old));
            fs::rename(staging.join(format!("new-{i}")), dest).map_err(|e| e.to_string())?;
            Ok(())
        })();
        if let Err(e) = result {
            failure = Some(e);
            break;
        }
        if fault && i == 0 {
            failure = Some("injected commit failure".into());
            break;
        }
    }
    if failure.is_some() {
        for (dest, old) in committed.into_iter().rev() {
            if dest.exists() {
                fs::remove_file(&dest).map_err(|_| "rollback failed")?;
            }
            if let Some(old) = old {
                fs::rename(old, dest).map_err(|_| "rollback failed")?;
            }
        }
        let _ = fs::remove_dir_all(staging);
        return Ok(false);
    }
    fs::remove_dir_all(staging).map_err(|e| e.to_string())?;
    Ok(true)
}
pub fn restore_archive(
    target: &Path,
    archive: &Path,
    categories: &Value,
    pass: &str,
    confirm: bool,
    fault: bool,
) -> Result<Value, String> {
    let (manifest, crypto) = load(archive, pass)?;
    let (changes, pending) = plan(target, &manifest, categories)?;
    if !confirm {
        let id = format!("{:032x}", rand::random::<u128>());
        let preview = json!({"categories":categories,"base":base(target,&changes)?,"target":target.to_string_lossy(),"manifest":snapshot_digest(&manifest)?,"expiresMs":now_ms()+300_000});
        write(
            &archive.join(format!("preview-{id}")),
            &seal(&crypto, &json_bytes(&preview)?, &id)?,
        )?;
        return Ok(json!({"ok":true,"committed":false,"restoreId":id}));
    }
    let success = commit(target, archive, &crypto, &changes, fault)?;
    Ok(
        json!({"ok":success,"committed":success,"rolledBack":!success,"activationPending":pending.iter().any(|s|s=="extensions"),"pendingCategories":pending}),
    )
}
pub fn confirm_archive(
    target: &Path,
    archive: &Path,
    id: &str,
    pass: &str,
) -> Result<Value, String> {
    if !safe_id(id) {
        return Err("invalid restore ID".into());
    }
    let (manifest, crypto) = load(archive, pass)?;
    let p = archive.join(format!("preview-{id}"));
    let preview: Value =
        serde_json::from_slice(&open(&crypto, &read_bounded(&p, 1024 * 1024)?, id)?)
            .map_err(|_| "invalid preview")?;
    fs::remove_file(p).map_err(|e| e.to_string())?;
    let (changes, pending) = plan(target, &manifest, &preview["categories"])?;
    if preview["expiresMs"]
        .as_u64()
        .is_none_or(|expiry| expiry < now_ms())
        || preview["target"] != target.to_string_lossy().as_ref()
        || preview["manifest"] != snapshot_digest(&manifest)?
        || preview["base"] != base(target, &changes)?
    {
        return Err("restore preview is stale".into());
    }
    let success = commit(target, archive, &crypto, &changes, false)?;
    Ok(json!({"ok":success,"committed":success,"rolledBack":!success,"pendingCategories":pending}))
}

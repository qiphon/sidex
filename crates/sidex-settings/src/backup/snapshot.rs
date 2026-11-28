use aes_gcm::{
    aead::{Aead, KeyInit},
    Aes256Gcm, Nonce,
};
use rand::{rngs::OsRng, RngCore};
use serde_json::{json, Map, Value};
use sha2::{Digest, Sha256};

const MAX: usize = 16 * 1024 * 1024;
const MAGIC: &[u8] = b"SIDEXBK1";
#[derive(Default, Clone)]
pub struct BackupPolicy {
    pub include_email: bool,
    pub include_snippets: bool,
}

fn allowed(k: &str, v: &Value) -> bool {
    match k {
        "editor.fontSize" => v.as_f64().is_some_and(|n| (6.0..=100.0).contains(&n)),
        "editor.tabSize" => v.as_u64().is_some_and(|n| (1..=32).contains(&n)),
        "workbench.colorTheme" => v.as_str().is_some_and(|s| s.len() <= 256),
        "editor.wordWrap" => matches!(
            v.as_str(),
            Some("off" | "on" | "wordWrapColumn" | "bounded")
        ),
        "editor.lineNumbers" => matches!(v.as_str(), Some("off" | "on" | "relative" | "interval")),
        "editor.renderWhitespace" => matches!(
            v.as_str(),
            Some("none" | "boundary" | "selection" | "trailing" | "all")
        ),
        "workbench.sideBar.location" => matches!(v.as_str(), Some("left" | "right")),
        "editor.insertSpaces"
        | "editor.formatOnSave"
        | "editor.minimap.enabled"
        | "editor.fontLigatures"
        | "workbench.editor.enablePreview"
        | "files.trimTrailingWhitespace"
        | "files.insertFinalNewline"
        | "files.trimFinalNewlines" => v.is_boolean(),
        "files.autoSave" => matches!(
            v.as_str(),
            Some("off" | "afterDelay" | "onFocusChange" | "onWindowChange")
        ),
        _ => false,
    }
}
fn bounded(v: &Value) -> Result<Vec<u8>, String> {
    let bytes = serde_json::to_vec(v).map_err(|_| "invalid snapshot")?;
    if bytes.len() > MAX {
        return Err("snapshot too large".into());
    }
    Ok(bytes)
}
pub fn build_snapshot(raw: &Value, policy: &BackupPolicy) -> Result<Value, String> {
    bounded(raw)?;
    let mut profile = Map::new();
    for key in ["name", "email"] {
        if key == "email" && !policy.include_email {
            continue;
        }
        if let Some(s) = raw["profile"][key].as_str().filter(|s| s.len() <= 256) {
            profile.insert(key.into(), json!(s));
        }
    }
    let mut settings = Map::new();
    if let Some(m) = raw["settings"].as_object() {
        for (k, v) in m {
            if allowed(k, v) {
                settings.insert(k.clone(), v.clone());
            }
        }
    }
    let mut keys = vec![];
    for k in raw["keybindings"].as_array().into_iter().flatten() {
        if let (Some(key), Some(command)) = (k["key"].as_str(), k["command"].as_str()) {
            if !key.is_empty()
                && key.len() <= 128
                && command.len() <= 256
                && k.get("when").is_none()
                && k.get("args").is_none()
                && !command.starts_with("workbench.action.tasks.")
                && !command.starts_with("workbench.action.terminal.")
            {
                keys.push(json!({"key":key,"command":command}));
            }
        }
    }
    let mut extensions = vec![];
    for e in raw["extensions"].as_array().into_iter().flatten() {
        if let (Some(id), Some(enabled)) = (e["id"].as_str(), e["enabled"].as_bool()) {
            if id.len() <= 256
                && id.contains('.')
                && id
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b))
            {
                extensions.push(json!({"id":id,"enabled":enabled}));
            }
        }
    }
    let mut snap = json!({"schema_version":1,"profile":profile,"settings":settings,"keybindings":keys,"extensions":extensions});
    if policy.include_snippets {
        if let Some(m) = raw["snippets"].as_object() {
            let safe: Map<String, Value> = m
                .iter()
                .filter(|(k, v)| {
                    !k.is_empty()
                        && k.len() <= 128
                        && k.bytes()
                            .all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b))
                        && **k != ".."
                        && v.is_object()
                })
                .map(|(k, v)| (k.clone(), v.clone()))
                .collect();
            snap["snippets"] = json!(safe);
        }
    }
    bounded(&snap)?;
    Ok(snap)
}
fn canonical(v: &Value) -> Value {
    match v {
        Value::Object(o) => {
            let sorted: std::collections::BTreeMap<_, _> =
                o.iter().map(|(k, v)| (k.clone(), canonical(v))).collect();
            json!(sorted)
        }
        Value::Array(a) => Value::Array(a.iter().map(canonical).collect()),
        _ => v.clone(),
    }
}
pub fn snapshot_digest(v: &Value) -> Result<String, String> {
    Ok(format!("{:x}", Sha256::digest(bounded(&canonical(v))?)))
}
fn cipher(pass: &str, salt: &[u8]) -> Result<Aes256Gcm, String> {
    if pass.len() < 8 {
        return Err("backup passphrase must have at least eight bytes".into());
    }
    let mut key = [0u8; 32];
    pbkdf2::pbkdf2_hmac::<Sha256>(pass.as_bytes(), salt, 600_000, &mut key);
    let cipher = Aes256Gcm::new_from_slice(&key).map_err(|_| "invalid key".to_string());
    key.fill(0);
    cipher
}
pub fn encrypt_snapshot(v: &Value, pass: &str) -> Result<Vec<u8>, String> {
    let plain = bounded(v)?;
    let mut salt = [0u8; 16];
    let mut nonce = [0u8; 12];
    OsRng.fill_bytes(&mut salt);
    OsRng.fill_bytes(&mut nonce);
    let encrypted = cipher(pass, &salt)?
        .encrypt(Nonce::from_slice(&nonce), plain.as_slice())
        .map_err(|_| "encryption failed")?;
    let mut out = MAGIC.to_vec();
    out.extend(salt);
    out.extend(nonce);
    out.extend(encrypted);
    Ok(out)
}
pub fn decrypt_snapshot(bytes: &[u8], pass: &str) -> Result<Value, String> {
    if bytes.len() < 52 || bytes.len() > MAX + 52 || !bytes.starts_with(MAGIC) {
        return Err("invalid backup envelope".into());
    }
    let plain = cipher(pass, &bytes[8..24])?
        .decrypt(Nonce::from_slice(&bytes[24..36]), &bytes[36..])
        .map_err(|_| "backup authentication failed")?;
    serde_json::from_slice(&plain).map_err(|_| "invalid backup JSON".into())
}
pub fn merge_restore(
    local: &Value,
    snapshot: &Value,
    policy: &BackupPolicy,
) -> Result<Value, String> {
    if snapshot["schema_version"] != 1 || !local.is_object() {
        return Err("unsupported backup schema".into());
    }
    let clean = build_snapshot(snapshot, policy)?;
    if clean != *snapshot {
        return Err("backup contains invalid or disallowed fields".into());
    }
    let mut result = local.clone();
    for section in ["profile", "settings"] {
        if !result[section].is_object() {
            result[section] = json!({});
        }
        for (k, v) in clean[section].as_object().unwrap() {
            result[section][k] = v.clone();
        }
    }
    for section in ["keybindings", "extensions", "snippets"] {
        if let Some(v) = clean.get(section) {
            result[section] = v.clone();
        }
    }
    Ok(result)
}

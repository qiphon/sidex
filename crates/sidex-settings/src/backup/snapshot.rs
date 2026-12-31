use aes_gcm::{Aes256Gcm, KeyInit};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};

const MAX: usize = 16 * 1024 * 1024;
/// V2 restore policy; reserved for future explicit review controls.
#[derive(Default, Clone)]
pub struct BackupPolicy;

pub(crate) fn allowed(k: &str, v: &Value) -> bool {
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
pub(crate) fn cipher(pass: &str, salt: &[u8]) -> Result<Aes256Gcm, String> {
    cipher_with_id(pass, salt).map(|(cipher, _)| cipher)
}

pub(super) fn cipher_with_id(pass: &str, salt: &[u8]) -> Result<(Aes256Gcm, String), String> {
    if pass.len() < 8 {
        return Err("backup passphrase must have at least eight bytes".into());
    }
    let mut key = [0u8; 32];
    pbkdf2::pbkdf2_hmac::<Sha256>(pass.as_bytes(), salt, 600_000, &mut key);
    let cipher = Aes256Gcm::new_from_slice(&key).map_err(|_| "invalid key".to_string());
    let id = format!("{:x}", Sha256::digest(key));
    key.fill(0);
    Ok((cipher?, id))
}
pub fn merge_restore(
    local: &Value,
    snapshot: &Value,
    _policy: &BackupPolicy,
) -> Result<Value, String> {
    super::v2::merge(local, snapshot)
}

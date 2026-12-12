// Run only in packaging. Never persist the signing secret or pass it as an argument.
use base64::{engine::general_purpose::STANDARD, Engine as _};
use minisign::{PublicKey, SecretKey};
use std::{env, fs};

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let encoded = env::var("TAURI_SIGNING_PRIVATE_KEY")?;
    let password = env::var("TAURI_SIGNING_PRIVATE_KEY_PASSWORD").unwrap_or_default();
    let decoded = STANDARD
        .decode(encoded.trim())
        .map_err(|_| "Invalid signing key encoding")?;
    let secret = String::from_utf8(decoded).map_err(|_| "Invalid signing key format")?;
    let key = SecretKey::from_box(secret.into(), Some(password))
        .map_err(|_| "Cannot unlock Tauri signing key")?;
    let public = PublicKey::from_secret_key(&key)?.to_box()?.to_bytes();
    let path = "src-tauri/tauri.release.conf.json";
    let mut config: serde_json::Value = serde_json::from_slice(&fs::read(path)?)?;
    config["plugins"]["updater"]["pubkey"] = STANDARD.encode(public).into();
    fs::write(path, serde_json::to_vec_pretty(&config)?)?;
    Ok(())
}

//! Test-only offline adapter. Uses a fixed synthetic passphrase, never a real account.
use serde_json::{json, Value};
use sidex_settings::backup::v2_archive::{capture_archive, confirm_archive, restore_archive};
use std::{io::Read, path::Path};

const PASS: &str = "offline-acceptance-fixture-only";
fn fixture_path<'a>(v: &'a Value, key: &str) -> Result<&'a Path, String> {
    let path = Path::new(v[key].as_str().ok_or("missing fixture path")?);
    let parent = path
        .parent()
        .ok_or("fixture must be rooted in a temporary directory")?;
    let parent = parent
        .canonicalize()
        .map_err(|_| "invalid fixture directory")?;
    let temp = std::env::temp_dir()
        .canonicalize()
        .map_err(|_| "invalid temp directory")?;
    if parent.parent() != Some(temp.as_path())
        || !parent
            .file_name()
            .and_then(|n| n.to_str())
            .is_some_and(|s| s.starts_with("sidex-v2-restore-"))
        || path.file_name().and_then(|n| n.to_str()) != Some(key)
    {
        return Err("offline driver only accepts synthetic acceptance fixture paths".into());
    }
    Ok(path)
}
fn run(v: &Value) -> Result<Value, String> {
    let archive = fixture_path(v, "archive")?;
    match v["command"].as_str() {
        Some("capture") => Ok(
            json!({"ok":true,"manifest":capture_archive(fixture_path(v,"source")?,archive,v,PASS)?}),
        ),
        Some("restore") => restore_archive(
            fixture_path(v, "target")?,
            archive,
            &v["categories"],
            PASS,
            v["confirm"] == true,
            v["fault"] == "after_first_commit",
        ),
        Some("confirm") => confirm_archive(
            fixture_path(v, "target")?,
            archive,
            v["restoreId"].as_str().ok_or("missing restore ID")?,
            PASS,
        ),
        _ => Err("unsupported offline operation".into()),
    }
}
fn main() {
    let mut data = String::new();
    std::io::stdin()
        .take(1024 * 1024)
        .read_to_string(&mut data)
        .expect("read fixture request");
    let result = serde_json::from_str(&data)
        .map_err(|_| "invalid request".to_string())
        .and_then(|v| run(&v))
        .unwrap_or_else(|e| json!({"ok":false,"error":e}));
    println!("{result}");
}

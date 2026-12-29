//! Portable V2 manifest. Capture is read-only and restore merging is inert.
use super::{runtime::read_json, snapshot::allowed};
use serde_json::{json, Map, Value};
use sha2::{Digest, Sha256};
use std::{
    fs,
    io::Read,
    path::{Component, Path},
};

const OBJECTS: &[&str] = &[
    "profile",
    "settings",
    "snippets",
    "models",
    "rules",
    "skills",
    "layout",
    "extensionStorage",
];
const ARRAYS: &[&str] = &[
    "keybindings",
    "extensions",
    "profiles",
    "mcp",
    "hooks",
    "workspaces",
    "files",
];
pub fn empty() -> Value {
    let mut value = json!({"schema_version":2});
    for key in OBJECTS {
        value[*key] = json!({});
    }
    for key in ARRAYS {
        value[*key] = json!([]);
    }
    value
}
fn option(state: &Value, key: &str) -> bool {
    state["categories"]
        .as_array()
        .is_some_and(|a| a.iter().any(|v| v == key))
}
fn clean_url(s: &str) -> bool {
    url::Url::parse(s).is_ok_and(|u| {
        matches!(u.scheme(), "https" | "http")
            && u.host_str().is_some()
            && u.username().is_empty()
            && u.password().is_none()
            && u.query().is_none()
            && u.fragment().is_none()
    })
}
pub(crate) fn safe_id(s: &str) -> bool {
    !s.is_empty()
        && s.len() <= 128
        && s != "."
        && s != ".."
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b))
}
pub(super) fn relative(s: &str) -> bool {
    !s.is_empty()
        && s.len() <= 1024
        && !s.contains('\\')
        && !s.contains(':')
        && s.split('/')
            .all(|p| !p.is_empty() && p != "." && p != ".." && !p.chars().any(char::is_control))
        && Path::new(s)
            .components()
            .all(|c| matches!(c, Component::Normal(_)))
}
pub(super) fn secret_key(k: &str) -> bool {
    let key = k.to_ascii_lowercase().replace(['_', '-', '.'], "");
    [
        "apikey",
        "accesstoken",
        "refreshtoken",
        "password",
        "clientsecret",
        "credential",
        "authorization",
        "privatekey",
    ]
    .iter()
    .any(|s| key.contains(s))
}
fn safe_json(v: &Value) -> bool {
    match v {
        Value::Object(m) => m.iter().all(|(k, v)| !secret_key(k) && safe_json(v)),
        Value::Array(a) => a.iter().all(safe_json),
        Value::String(s) => s.len() <= 64 * 1024,
        _ => true,
    }
}
fn typed_setting(k: &str, v: &Value) -> bool {
    if secret_key(k) || !safe_json(v) {
        return false;
    }
    if allowed(k, v) {
        return true;
    }
    match k {
        "editor.fontFamily" => v.as_str().is_some_and(|s| !s.is_empty() && s.len() <= 256),
        "editor.cursorStyle" => matches!(
            v.as_str(),
            Some("line" | "block" | "underline" | "line-thin" | "block-outline" | "underline-thin")
        ),
        "terminal.integrated.fontSize" => v.as_u64().is_some_and(|n| (6..=100).contains(&n)),
        "terminal.integrated.scrollback" => v.as_u64().is_some_and(|n| n <= 1_000_000),
        "editor.defaultFormatter" => v.as_str().is_some_and(safe_id),
        "sidex.models.custom" => v.as_array().is_some_and(|a| {
            a.iter().all(|e| {
                e.is_string()
                    || e.as_object().is_some_and(|m| {
                        m.keys().all(|k| matches!(k.as_str(), "id" | "name")) && e["id"].is_string()
                    })
            })
        }),
        "sidex.models.enabled" => v.as_array().is_some_and(|a| a.iter().all(Value::is_string)),
        "sidex.agents.maxTabCount" => v.as_u64().is_some_and(|n| (1..=100).contains(&n)),
        "sidex.agents.defaultApproach" => v.as_str().is_some_and(|s| s.len() <= 64),
        "sidex.rules.includeThirdParty" => v.is_boolean(),
        _ if k.starts_with('[') && k.ends_with(']') => v.as_object().is_some_and(|m| {
            m.iter()
                .all(|(k, v)| !k.starts_with('[') && typed_setting(k, v))
        }),
        // Portable numeric formatting preference, not arbitrary extension settings.
        _ if k.ends_with(".printWidth") => v.as_u64().is_some_and(|n| (20..=500).contains(&n)),
        _ => false,
    }
}
pub fn settings(v: &Value) -> Value {
    json!(v
        .as_object()
        .into_iter()
        .flatten()
        .filter(|(k, v)| typed_setting(k, v))
        .map(|(k, v)| (k.clone(), v.clone()))
        .collect::<Map<_, _>>())
}
fn keybindings(v: &Value) -> Value {
    json!(v
        .as_array()
        .into_iter()
        .flatten()
        .filter(|e| e.as_object().is_some_and(|m| m
            .keys()
            .all(|k| matches!(k.as_str(), "key" | "command" | "when"))))
        .filter(|e| e["key"]
            .as_str()
            .is_some_and(|s| !s.is_empty() && s.len() <= 128)
            && e["command"].as_str().is_some_and(
                |s| s.starts_with("editor.action.") || s.starts_with("workbench.action.files.")
            )
            && e.get("when").is_none_or(Value::is_string))
        .cloned()
        .collect::<Vec<_>>())
}
pub(super) fn is_link(meta: &fs::Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        // Include junctions and other reparse points.
        meta.file_attributes() & 0x400 != 0
    }
    #[cfg(not(windows))]
    meta.is_symlink()
}
pub(crate) fn checked(root: &Path, path: &str) -> Result<std::path::PathBuf, String> {
    if !relative(path) {
        return Err("invalid resource path".into());
    }
    if fs::symlink_metadata(root).is_ok_and(|m| is_link(&m)) {
        return Err("symbolic source root is not portable".into());
    }
    let mut p = root.to_path_buf();
    for part in path.split('/') {
        p.push(part);
        match fs::symlink_metadata(&p) {
            Ok(m) if is_link(&m) => {
                return Err("symbolic link is not portable".into())
            }
            Ok(_) => (),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => (),
            Err(e) => return Err(e.to_string()),
        }
    }
    Ok(p)
}
fn read(root: &Path, p: &str) -> Result<Value, String> {
    read_json(&checked(root, p)?)
}
fn files(root: &Path, dir: &str) -> Result<Vec<String>, String> {
    fn walk(root: &Path, dir: &str, depth: usize, out: &mut Vec<String>) -> Result<(), String> {
        if depth > 32 || out.len() > 100_000 {
            return Err("resource limit exceeded".into());
        }
        let p = checked(root, dir)?;
        if !p.exists() {
            return Ok(());
        }
        for entry in fs::read_dir(p).map_err(|e| e.to_string())? {
            let entry = entry.map_err(|e| e.to_string())?;
            let name = entry
                .file_name()
                .into_string()
                .map_err(|_| "non UTF-8 filename")?;
            let child = format!("{dir}/{name}");
            let kind = entry.file_type().map_err(|e| e.to_string())?;
            if !relative(&child) || kind.is_symlink() {
                continue;
            }
            if kind.is_dir() {
                walk(root, &child, depth + 1, out)?;
            } else if kind.is_file() {
                out.push(child);
            }
        }
        Ok(())
    }
    let mut out = Vec::new();
    walk(root, dir, 0, &mut out)?;
    out.sort();
    Ok(out)
}
fn snippets(root: &Path, dir: &str) -> Result<Value, String> {
    let mut out = json!({});
    for path in files(root, dir)? {
        let name = path.strip_prefix(&format!("{dir}/")).unwrap();
        if safe_id(name) && (name.ends_with(".json") || name.ends_with(".code-snippets")) {
            let value = read(root, &path)?;
            if value.is_object() && safe_json(&value) {
                out[name] = value;
            }
        }
    }
    Ok(out)
}
fn markdown(root: &Path, dir: &str) -> Result<Value, String> {
    let mut out = json!({});
    for path in files(root, dir)? {
        if path.ends_with(".md") || path.ends_with(".mdc") {
            let p = checked(root, &path)?;
            let mut data = String::new();
            fs::File::open(p)
                .map_err(|e| e.to_string())?
                .take(256 * 1024 + 1)
                .read_to_string(&mut data)
                .map_err(|e| e.to_string())?;
            if data.len() <= 256 * 1024 {
                out[path.strip_prefix(&format!("{dir}/")).unwrap()] = json!(data);
            }
        }
    }
    Ok(out)
}
pub(crate) fn file_hash(path: &Path) -> Result<(u64, String), String> {
    let mut input = fs::File::open(path).map_err(|e| e.to_string())?;
    let mut hash = Sha256::new();
    let mut size = 0u64;
    let mut buf = [0u8; 65536];
    loop {
        let n = input.read(&mut buf).map_err(|e| e.to_string())?;
        if n == 0 {
            break;
        }
        size += n as u64;
        if size > 1024 * 1024 * 1024 {
            return Err("file too large".into());
        }
        hash.update(&buf[..n]);
    }
    Ok((size, format!("{:x}", hash.finalize())))
}
pub fn capture(root: &Path, state: &Value) -> Result<Value, String> {
    let mut out = empty();
    let raw = read(root, "UserData/User/settings.json")?;
    if let Some(name) = raw["sidex.backup.profileName"]
        .as_str()
        .filter(|s| s.len() <= 256)
    {
        out["profile"]["name"] = json!(name);
    }
    if option(state, "settings") {
        out["settings"] = settings(&raw);
    }
    if option(state, "keybindings") {
        out["keybindings"] = keybindings(&read(root, "UserData/User/keybindings.json")?);
    }
    if option(state, "snippets") {
        out["snippets"] = snippets(root, "UserData/User/snippets")?;
    }
    if option(state, "rules") {
        out["rules"] = markdown(root, "rules")?;
    }
    if option(state, "skills") {
        out["skills"] = markdown(root, "skills")?;
    }
    if option(state, "mcp") {
        for e in read(root, "mcp-servers.json")?
            .as_array()
            .into_iter()
            .flatten()
        {
            if e["name"].is_string()
                && e["url"].as_str().is_some_and(clean_url)
                && e["transport"] == "http"
            {
                out["mcp"].as_array_mut().unwrap().push(json!({"name":e["name"],"transport":"http","command":"","args":[],"url":e["url"]}));
            }
        }
    }
    if option(state, "hooks") {
        for e in read(root, "hooks.json")?["hooks"]
            .as_array()
            .into_iter()
            .flatten()
        {
            if e["name"].is_string() && e["action"]["type"] == "inject_message" && safe_json(e) {
                out["hooks"].as_array_mut().unwrap().push(e.clone());
            }
        }
    }
    if option(state, "profiles") {
        for p in read(root, "UserData/profiles.json")?
            .as_array()
            .into_iter()
            .flatten()
        {
            if let Some(id) = p["location"]["path"]
                .as_str()
                .and_then(|s| s.strip_prefix("/User/profiles/"))
                .filter(|s| safe_id(s))
            {
                let base = format!("UserData/User/profiles/{id}");
                out["profiles"].as_array_mut().unwrap().push(json!({"id":id,"name":p["name"],"settings":settings(&read(root,&format!("{base}/settings.json"))?),"keybindings":keybindings(&read(root,&format!("{base}/keybindings.json"))?),"snippets":snippets(root,&format!("{base}/snippets"))?}));
            }
        }
    }
    if option(state, "extensions") {
        let paths = files(root, "extensions")?;
        for p in &paths {
            let parts: Vec<_> = p.split('/').collect();
            if parts.len() == 3 && parts[2] == "package.json" && safe_id(parts[1]) {
                let m = read(root, p)?;
                if let (Some(pub_id), Some(name), Some(version)) = (
                    m["publisher"].as_str(),
                    m["name"].as_str(),
                    m["version"].as_str(),
                ) {
                    let id = format!("{pub_id}.{name}");
                    if id == parts[1] && safe_id(&id) && safe_id(version) {
                        out["extensions"]
                            .as_array_mut()
                            .unwrap()
                            .push(json!({"id":id,"version":version,"enabled":false}));
                    }
                }
            }
        }
        for path in paths {
            let rel = path.strip_prefix("extensions/").unwrap();
            let id = rel.split('/').next().unwrap();
            if out["extensions"]
                .as_array()
                .unwrap()
                .iter()
                .any(|x| x["id"] == id)
            {
                let (size, hash) = file_hash(&checked(root, &path)?)?;
                out["files"]
                    .as_array_mut()
                    .unwrap()
                    .push(json!({"category":"extensions","path":rel,"size":size,"sha256":hash}));
            }
        }
    }
    if option(state, "extensionStorage") {
        for (id, entries) in state["extensionStorageAllowlist"]
            .as_object()
            .into_iter()
            .flatten()
        {
            if !safe_id(id) {
                continue;
            }
            for (name, keys) in entries.as_object().into_iter().flatten() {
                if !safe_id(name) || !name.ends_with(".json") {
                    continue;
                }
                let raw = read(root, &format!("data/User/globalStorage/{id}/{name}"))?;
                let mut safe = json!({});
                for k in keys
                    .as_array()
                    .into_iter()
                    .flatten()
                    .filter_map(Value::as_str)
                {
                    if !secret_key(k) && raw.get(k).is_some_and(safe_json) {
                        safe[k] = raw[k].clone();
                    }
                }
                out["extensionStorage"][id][name] = safe;
            }
        }
    }
    if option(state, "layout") {
        for key in ["sideBarPosition", "panelPosition", "activityBarVisible"] {
            if let Some(v) = state["adapter"]["layout"]
                .get(key)
                .filter(|v| v.is_string() || v.is_boolean())
            {
                out["layout"][key] = v.clone();
            }
        }
    }
    if option(state, "models") {
        let providers: Vec<_> = state["adapter"]["providers"]
            .as_array()
            .into_iter()
            .flatten()
            .filter(|v| {
                v["id"].as_str().is_some_and(safe_id)
                    && v["baseUrl"].as_str().is_some_and(clean_url)
            })
            .map(|v| json!({"id":v["id"],"baseUrl":v["baseUrl"]}))
            .collect();
        out["models"]["providers"] = json!(providers);
    }
    if option(state, "workspaces") {
        for w in state["selectedWorkspaces"].as_array().into_iter().flatten() {
            let id = w["id"]
                .as_str()
                .filter(|s| safe_id(s))
                .ok_or("invalid workspace ID")?;
            let path = w["path"].as_str().ok_or("missing workspace source")?;
            let base = Path::new(path);
            // Only a caller-selected source inside the supplied root is used by this adapter.
            let root_abs = root.canonicalize().map_err(|e| e.to_string())?;
            let selected = base.canonicalize().map_err(|e| e.to_string())?;
            if !selected.starts_with(&root_abs) {
                return Err("workspace outside permitted source root".into());
            }
            out["workspaces"].as_array_mut().unwrap().push(json!({"id":id,"name":w["name"],"settings":settings(&read(&selected,".vscode/settings.json")?),"rules":markdown(&selected,".sidex/rules")?,"skills":markdown(&selected,".sidex/skills")?}));
        }
    }
    Ok(out)
}

fn overlay(dst: &mut Value, src: &Value) {
    if !dst.is_object() {
        *dst = json!({});
    }
    for (k, v) in src.as_object().into_iter().flatten() {
        dst[k] = v.clone();
    }
}
fn append_by(dst: &mut Value, src: &Value, key: &str) {
    if !dst.is_array() {
        *dst = json!([]);
    }
    let items = dst.as_array_mut().unwrap();
    for value in src.as_array().into_iter().flatten() {
        if !items.iter().any(|old| old[key] == value[key]) {
            items.push(value.clone());
        }
    }
}
pub fn merge(local: &Value, remote: &Value) -> Result<Value, String> {
    if !local.is_object()
        || remote["schema_version"] != 2
        || OBJECTS.iter().any(|k| !remote[*k].is_object())
        || ARRAYS.iter().any(|k| !remote[*k].is_array())
        || !safe_json(remote)
        || settings(&remote["settings"]) != remote["settings"]
    {
        return Err("invalid or disallowed V2 manifest".into());
    }
    if remote.as_object().unwrap().keys().any(|k| {
        k != "schema_version" && !OBJECTS.contains(&k.as_str()) && !ARRAYS.contains(&k.as_str())
    }) {
        return Err("unknown V2 section".into());
    }
    for key in ["extensions", "profiles", "workspaces"] {
        for e in remote[key].as_array().unwrap() {
            if !e["id"].as_str().is_some_and(safe_id) {
                return Err("invalid resource identity".into());
            }
            if key == "extensions"
                && (!e["version"].as_str().is_some_and(safe_id) || !e["enabled"].is_boolean())
            {
                return Err("invalid extension metadata".into());
            }
            if key != "extensions"
                && (!e["name"].is_string() || settings(&e["settings"]) != e["settings"])
            {
                return Err("invalid profile/workspace settings".into());
            }
        }
    }
    if remote["models"].get("providers").is_some_and(|v| {
        !v.as_array().is_some_and(|a| {
            a.iter().all(|p| {
                p["id"].as_str().is_some_and(safe_id)
                    && p["baseUrl"].as_str().is_some_and(clean_url)
            })
        })
    }) {
        return Err("invalid provider metadata".into());
    }
    for e in remote["mcp"].as_array().unwrap() {
        if !e["name"].is_string()
            || e["transport"] != "http"
            || !e["url"].as_str().is_some_and(clean_url)
            || e["command"] != ""
            || e["args"] != json!([])
            || e.get("env").is_some()
        {
            return Err("unsupported MCP definition".into());
        }
    }
    for e in remote["hooks"].as_array().unwrap() {
        if !e["name"].is_string()
            || !e["enabled"].is_boolean()
            || e["action"]["type"] != "inject_message"
        {
            return Err("unsupported hook definition".into());
        }
    }
    for k in ["rules", "skills"] {
        if remote[k].as_object().unwrap().iter().any(|(path, v)| {
            !relative(path) || !(path.ends_with(".md") || path.ends_with(".mdc")) || !v.is_string()
        }) {
            return Err("invalid portable text resource".into());
        }
    }
    if remote["snippets"]
        .as_object()
        .unwrap()
        .iter()
        .any(|(k, v)| !safe_id(k) || !v.is_object())
        || keybindings(&remote["keybindings"]) != remote["keybindings"]
    {
        return Err("invalid snippet or keybinding".into());
    }
    let mut result = local.clone();
    for key in [
        "profile",
        "settings",
        "snippets",
        "layout",
        "extensionStorage",
        "rules",
        "skills",
    ] {
        overlay(&mut result[key], &remote[key]);
    }
    append_by(
        &mut result["keybindings"],
        &keybindings(&remote["keybindings"]),
        "key",
    );
    append_by(&mut result["profiles"], &remote["profiles"], "id");
    append_by(
        &mut result["models"]["providers"],
        &remote["models"]["providers"],
        "id",
    );
    for key in ["extensions", "mcp", "hooks", "workspaces"] {
        let mut entries = remote[key].clone();
        for e in entries.as_array_mut().unwrap() {
            if !e.is_object() {
                return Err("invalid resource definition".into());
            }
            if key == "workspaces" {
                e["requiresMapping"] = json!(true);
            } else {
                e["requiresReview"] = json!(true);
                if key != "mcp" {
                    e["enabled"] = json!(false);
                }
            }
        }
        append_by(
            &mut result[key],
            &entries,
            if matches!(key, "mcp" | "hooks") {
                "name"
            } else {
                "id"
            },
        );
    }
    let review: Vec<_> = ["mcp", "hooks", "rules", "skills"]
        .into_iter()
        .filter(|k| {
            remote[*k].as_array().is_some_and(|a| !a.is_empty())
                || remote[*k].as_object().is_some_and(|m| !m.is_empty())
        })
        .collect();
    result["reviewRequired"] = json!(review);
    Ok(result)
}

use crate::commands::extension_platform::{read_extension_manifest, ExtensionManifest};
use serde::Serialize;
use sidex_extensions::contributions::{parse_contributions, ContributionPoint};
use sidex_extensions::installer::uninstall as crate_uninstall;
use sidex_extensions::marketplace::MarketplaceClient;
use sidex_extensions::paths::user_extensions_dir;
use sidex_extensions::vsix::{inspect_manifest, install_package, unpack_vsix, validate_vsix};
use std::fs;
use std::path::Path;
use std::sync::Arc;
use tauri::AppHandle;
use tokio::sync::Mutex;

/// Shared marketplace client — one HTTP connection pool per process,
/// so searches don't re-do TCP+TLS handshakes on every keystroke.
/// The client also owns the in-process query cache, which was
/// previously wiped every call because a fresh client was constructed.
pub struct MarketplaceClientState {
    inner: Mutex<MarketplaceClient>,
}

impl Default for MarketplaceClientState {
    fn default() -> Self {
        Self::new()
    }
}

impl MarketplaceClientState {
    pub fn new() -> Self {
        Self {
            inner: Mutex::new(MarketplaceClient::new()),
        }
    }
}

#[derive(Debug, Serialize)]
pub struct InstalledExtension {
    pub id: String,
    pub name: String,
    pub version: String,
    pub path: String,
}

fn to_installed(
    manifest: &sidex_extensions::manifest::ExtensionManifest,
    path: &Path,
) -> InstalledExtension {
    InstalledExtension {
        id: manifest.canonical_id(),
        name: if manifest.display_name.is_empty() {
            manifest.name.clone()
        } else {
            manifest.display_name.clone()
        },
        version: manifest.version.clone(),
        path: path.to_string_lossy().to_string(),
    }
}

#[tauri::command]
pub fn inspect_extension_vsix(vsix_path: String) -> Result<serde_json::Value, String> {
    inspect_manifest(Path::new(&vsix_path)).map_err(|e| format!("read VSIX: {e:#}"))
}

#[tauri::command]
pub async fn install_extension(
    vsix_path: String,
    expected_id: String,
    expected_version: String,
) -> Result<InstalledExtension, String> {
    install_in_directory(
        Path::new(&vsix_path),
        &expected_id,
        &expected_version,
        &user_extensions_dir(),
    )
}

fn install_in_directory(
    vsix_path: &Path,
    expected_id: &str,
    expected_version: &str,
    root: &Path,
) -> Result<InstalledExtension, String> {
    let pkg = unpack_vsix(vsix_path).map_err(|e| format!("unpack VSIX: {e:#}"))?;
    let validation = validate_vsix(&pkg);
    if !validation.valid {
        return Err(format!(
            "VSIX validation failed: {}",
            validation.errors.join("; ")
        ));
    }
    if !pkg
        .manifest
        .canonical_id()
        .eq_ignore_ascii_case(expected_id)
        || pkg.manifest.version != expected_version
    {
        return Err(format!(
            "VSIX does not match {expected_id}@{expected_version}"
        ));
    }
    let installed = install_package(&pkg, root).map_err(|e| format!("install: {e:#}"))?;
    Ok(to_installed(&installed.manifest, &installed.install_dir))
}

#[tauri::command]
pub async fn install_extension_from_url(
    url: String,
    expected_id: String,
    expected_version: String,
) -> Result<InstalledExtension, String> {
    use super::proxy::is_host_allowed;
    use std::io::Write;
    let url = reqwest::Url::parse(&url).map_err(|e| e.to_string())?;
    if url.scheme() != "https" || !is_host_allowed(&url) {
        return Err("untrusted marketplace URL".into());
    }
    let client = reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::custom(|attempt| {
            if attempt.previous().len() < 10
                && attempt.url().scheme() == "https"
                && is_host_allowed(attempt.url())
            {
                attempt.follow()
            } else {
                attempt.error("invalid marketplace redirect")
            }
        }))
        .build()
        .map_err(|e| e.to_string())?;
    let mut response = client
        .get(url)
        .send()
        .await
        .and_then(reqwest::Response::error_for_status)
        .map_err(|e| format!("download: {e}"))?;
    let path = std::env::temp_dir().join(format!("sidex-{}.vsix", uuid::Uuid::new_v4()));
    let mut file = fs::File::create_new(&path).map_err(|e| e.to_string())?;
    let result = async {
        let mut size = 0;
        while let Some(chunk) = response.chunk().await.map_err(|e| e.to_string())? {
            size += chunk.len();
            if size > 512 * 1024 * 1024 {
                return Err("VSIX download too large".to_string());
            }
            file.write_all(&chunk).map_err(|e| e.to_string())?;
        }
        drop(file);
        install_extension(
            path.to_string_lossy().into_owned(),
            expected_id,
            expected_version,
        )
        .await
    }
    .await;
    let _ = fs::remove_file(path);
    result
}

#[tauri::command]
pub async fn uninstall_extension(extension_id: String) -> Result<(), String> {
    crate_uninstall(&extension_id, &user_extensions_dir()).map_err(|e| format!("remove: {e:#}"))?;
    log::info!("uninstalled {extension_id}");
    Ok(())
}

#[tauri::command]
pub async fn list_installed_extensions(app: AppHandle) -> Result<Vec<InstalledExtension>, String> {
    let dir = user_extensions_dir();
    if !dir.exists() {
        return Ok(vec![]);
    }
    let mut out = Vec::new();
    let entries = fs::read_dir(&dir).map_err(|e| format!("readdir: {e}"))?;
    for entry in entries.flatten() {
        let path = entry.path();
        if let Ok(ExtensionManifest {
            id,
            display_name,
            version,
            path,
            ..
        }) = read_extension_manifest(&app, &path)
        {
            out.push(InstalledExtension {
                id,
                name: display_name,
                version,
                path,
            });
        }
    }
    Ok(out)
}

#[derive(Debug, Serialize)]
pub struct MarketplaceResult {
    pub id: String,
    pub name: String,
    pub display_name: String,
    pub description: String,
    pub version: String,
    pub publisher: String,
    pub install_count: u64,
    pub rating: f32,
    pub icon_url: Option<String>,
    pub download_url: String,
}

#[tauri::command]
pub async fn extension_search_marketplace(
    state: tauri::State<'_, Arc<MarketplaceClientState>>,
    query: String,
    page: u32,
) -> Result<Vec<MarketplaceResult>, String> {
    let mut client = state.inner.lock().await;
    let result = client
        .search(&query, page, 20)
        .await
        .map_err(|e| format!("marketplace search: {e}"))?;

    Ok(result
        .results
        .into_iter()
        .map(|ext| {
            let desc = if ext.short_description.is_empty() {
                ext.description.clone()
            } else {
                ext.short_description.clone()
            };
            MarketplaceResult {
                id: ext.id,
                name: ext.name,
                display_name: ext.display_name,
                description: desc,
                version: ext.version,
                publisher: ext.publisher.display_name,
                install_count: ext.install_count,
                rating: ext.rating,
                icon_url: ext.icon_url,
                download_url: ext.download_url,
            }
        })
        .collect())
}

#[derive(Debug, Serialize)]
pub struct ContributionInfo {
    pub kind: String,
    pub count: usize,
    pub details: Vec<String>,
}

fn summarize_point(point: &ContributionPoint) -> ContributionInfo {
    match point {
        ContributionPoint::Commands(v) => ContributionInfo {
            kind: "commands".into(),
            count: v.len(),
            details: v.iter().map(|c| c.title.clone()).collect(),
        },
        ContributionPoint::Languages(v) => ContributionInfo {
            kind: "languages".into(),
            count: v.len(),
            details: v.iter().map(|l| l.id.clone()).collect(),
        },
        ContributionPoint::Themes(v) => ContributionInfo {
            kind: "themes".into(),
            count: v.len(),
            details: v.iter().map(|t| t.label.clone()).collect(),
        },
        ContributionPoint::Grammars(v) => ContributionInfo {
            kind: "grammars".into(),
            count: v.len(),
            details: v.iter().map(|g| g.scope_name.clone()).collect(),
        },
        ContributionPoint::Keybindings(v) => ContributionInfo {
            kind: "keybindings".into(),
            count: v.len(),
            details: v.iter().map(|k| k.command.clone()).collect(),
        },
        ContributionPoint::Snippets(v) => ContributionInfo {
            kind: "snippets".into(),
            count: v.len(),
            details: v.iter().map(|s| s.path.clone()).collect(),
        },
        ContributionPoint::Debuggers(v) => ContributionInfo {
            kind: "debuggers".into(),
            count: v.len(),
            details: v.iter().map(|d| d.label.clone()).collect(),
        },
        ContributionPoint::Views(m) => ContributionInfo {
            kind: "views".into(),
            count: m.values().map(Vec::len).sum(),
            details: m.values().flatten().map(|v| v.id.clone()).collect(),
        },
        ContributionPoint::Configuration(v) => ContributionInfo {
            kind: "configuration".into(),
            count: v.len(),
            details: v.iter().filter_map(|c| c.title.clone()).collect(),
        },
        ContributionPoint::IconThemes(v) => ContributionInfo {
            kind: "iconThemes".into(),
            count: v.len(),
            details: v.iter().map(|t| t.label.clone()).collect(),
        },
        ContributionPoint::ViewsContainers(m) => ContributionInfo {
            kind: "viewsContainers".into(),
            count: m.values().map(Vec::len).sum(),
            details: m.values().flatten().map(|c| c.title.clone()).collect(),
        },
        ContributionPoint::Menus(m) => ContributionInfo {
            kind: "menus".into(),
            count: m.values().map(Vec::len).sum(),
            details: m.keys().cloned().collect(),
        },
        ContributionPoint::TaskDefinitions(v) => ContributionInfo {
            kind: "taskDefinitions".into(),
            count: v.len(),
            details: v.iter().map(|t| t.task_type.clone()).collect(),
        },
        ContributionPoint::ProblemMatchers(v) => ContributionInfo {
            kind: "problemMatchers".into(),
            count: v.len(),
            details: v.iter().map(|p| p.name.clone()).collect(),
        },
        ContributionPoint::Terminal(t) => ContributionInfo {
            kind: "terminal".into(),
            count: t.profiles.len(),
            details: t.profiles.iter().map(|p| p.title.clone()).collect(),
        },
    }
}

#[tauri::command]
pub async fn extension_get_contributions(
    extension_dir: String,
) -> Result<Vec<ContributionInfo>, String> {
    let pkg_path = Path::new(&extension_dir).join("package.json");
    let value: serde_json::Value = crate::commands::encoding::read_json_file(&pkg_path)?;

    let points = parse_contributions(&value);
    Ok(points.iter().map(summarize_point).collect())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;

    fn make_vsix(path: &Path, version: &str, entry: &str) {
        let mut archive = zip::ZipWriter::new(fs::File::create(path).unwrap());
        let options = zip::write::SimpleFileOptions::default();
        archive
            .start_file("extension/package.json", options)
            .unwrap();
        let manifest = serde_json::json!({
            "publisher": "Probe", "name": "fixture", "version": version,
            "main": "./main.js", "engines": { "vscode": "^1.90.0" },
            "extensionDependencies": ["probe.dep"]
        });
        archive.write_all(manifest.to_string().as_bytes()).unwrap();
        archive.start_file(entry, options).unwrap();
        archive.write_all(version.as_bytes()).unwrap();
        archive.finish().unwrap();
    }

    #[test]
    fn vsix_install_update_and_uninstall_in_isolated_directory() {
        let root = std::env::temp_dir().join(format!("sidex-test-{}", uuid::Uuid::new_v4()));
        fs::create_dir(&root).unwrap();
        let vsix = root.join("fixture.vsix");
        let extensions = root.join("extensions");
        let install = |version| install_in_directory(&vsix, "probe.fixture", version, &extensions);

        make_vsix(&vsix, "1.0.0", "extension/main.js");
        let manifest = inspect_extension_vsix(vsix.to_string_lossy().into_owned()).unwrap();
        assert_eq!(manifest["extensionDependencies"][0], "probe.dep");
        let one = install("1.0.0").unwrap();
        let dir = Path::new(&one.path);
        assert_eq!(dir.parent(), Some(extensions.as_path()));
        fs::write(dir.join("obsolete"), b"old").unwrap();
        assert!(install("2.0.0").is_err());
        assert!(install_in_directory(&vsix, "other.id", "1.0.0", &extensions).is_err());
        make_vsix(&vsix, "2.0.0", "extension/../escape.js");
        assert!(install("2.0.0").is_err());
        assert!(!extensions.join("escape.js").exists());
        assert_eq!(fs::read_to_string(dir.join("main.js")).unwrap(), "1.0.0");

        make_vsix(&vsix, "2.0.0", "extension/main.js");
        let two = install("2.0.0").unwrap();
        assert_eq!(one.path, two.path);
        assert!(!dir.join("obsolete").exists());
        assert_eq!(fs::read_to_string(dir.join("main.js")).unwrap(), "2.0.0");
        let unrelated = extensions.join("unrelated.files");
        fs::create_dir(&unrelated).unwrap();
        for id in [".", "..", "probe/fixture", "unrelated.files"] {
            assert!(crate_uninstall(id, &extensions).is_err());
        }
        crate_uninstall("probe.fixture", &extensions).unwrap();
        assert!(!dir.exists());
        assert!(unrelated.is_dir());
        fs::remove_dir_all(root).unwrap();
    }
}

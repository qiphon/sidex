use super::ext_host::{DesktopHost, ExtensionHostPool};
use serde::{Deserialize, Serialize};
use sidex_extensions::registry::ProfileExtension;
use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};

use tauri::{AppHandle, Manager};
use sidex_lsp::js_runtime::{JsRuntimeKind, probe_runtime};

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum ExtensionKind {
    Node,
    Wasm,
}

#[allow(dead_code)]
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NodeRuntimeInfo {
    pub path: String,
    pub version: Option<String>,
    pub source: String,
    pub bundled: bool,
    pub engine: String,
}

#[allow(dead_code)]
#[derive(Debug, Clone)]
pub struct ResolvedNode {
    pub path: String,
    pub version: Option<String>,
    pub source: &'static str,
    pub bundled: bool,
    pub kind: JsRuntimeKind,
}

#[allow(dead_code)]
impl ResolvedNode {
    pub fn to_info(&self) -> NodeRuntimeInfo {
        NodeRuntimeInfo {
            path: self.path.clone(),
            version: self.version.clone(),
            source: self.source.to_string(),
            bundled: self.bundled,
            engine: self.kind.as_str().to_string(),
        }
    }
}

/// Extension manifest record produced entirely by Rust.
/// Works for both Node (package.json) and WASM (sidex.toml) extensions.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExtensionManifest {
    pub id: String,
    pub publisher: String,
    pub name: String,
    pub display_name: String,
    pub version: String,
    pub path: String,
    pub kind: ExtensionKind,
    pub main: Option<String>,
    pub browser: Option<String>,
    pub wasm_binary: Option<String>,
    pub source: String,
    pub builtin: bool,
    pub activation_events: Vec<String>,
    pub contributes_keys: Vec<String>,
}

/// VS Code-compatible extension description sent to the Node extension host
/// as part of the init data payload. Mirrors `IExtensionDescription`.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExtensionDescription {
    pub identifier: ExtensionIdentifier,
    pub extension_location: UriComponents,
    pub package_json: serde_json::Value,
    pub is_builtin: bool,
    pub is_under_development: bool,
    pub target_platform: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExtensionIdentifier {
    pub id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub uuid: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct UriComponents {
    pub scheme: String,
    pub path: String,
    #[serde(default)]
    pub authority: String,
}

pub fn path_to_uri_path(path: &str) -> String {
    let stripped = path.strip_prefix(r"\\?\").unwrap_or(path);
    let p = stripped.replace('\\', "/");
    if p.starts_with('/') {
        p
    } else {
        format!("/{p}")
    }
}

#[derive(Debug, Deserialize)]
struct SidexTomlManifest {
    extension: SidexTomlExtension,
    activation: Option<SidexTomlActivation>,
    contributes: Option<SidexTomlContributes>,
}

#[allow(dead_code)]
#[derive(Debug, Deserialize)]
struct SidexTomlExtension {
    id: String,
    name: String,
    version: String,
    #[serde(default)]
    description: Option<String>,
    wasm: String,
}

#[derive(Debug, Deserialize)]
struct SidexTomlActivation {
    #[serde(default)]
    events: Vec<String>,
}

#[derive(Debug, Deserialize)]
struct SidexTomlContributes {
    #[serde(default)]
    languages: Vec<String>,
    #[serde(default)]
    commands: Vec<SidexTomlCommand>,
}

#[allow(dead_code)]
#[derive(Debug, Deserialize)]
struct SidexTomlCommand {
    id: String,
    title: String,
}

pub fn read_wasm_extension_manifest(
    app: &AppHandle,
    ext_dir: &Path,
) -> Result<ExtensionManifest, String> {
    let toml_path = ext_dir.join("sidex.toml");
    let raw_bytes =
        fs::read(&toml_path).map_err(|e| format!("read {}: {e}", toml_path.display()))?;
    let raw = crate::commands::encoding::decode_utf8_strict(&raw_bytes)
        .map_err(|e| format!("decode {}: {e}", toml_path.display()))?;
    let manifest: SidexTomlManifest =
        toml::from_str(raw).map_err(|e| format!("parse {}: {e}", toml_path.display()))?;

    let wasm_path = ext_dir.join(&manifest.extension.wasm);
    if !wasm_path.exists() {
        return Err(format!(
            "wasm binary '{}' not found for extension {}",
            manifest.extension.wasm, manifest.extension.id
        ));
    }

    let parts: Vec<&str> = manifest.extension.id.splitn(2, '.').collect();
    let (publisher, name) = if parts.len() == 2 {
        (parts[0].to_string(), parts[1].to_string())
    } else {
        ("unknown".to_string(), manifest.extension.id.clone())
    };

    let activation_events = manifest.activation.map(|a| a.events).unwrap_or_default();

    let mut contributes_keys = Vec::new();
    if let Some(ref c) = manifest.contributes {
        if !c.languages.is_empty() {
            contributes_keys.push("languages".to_string());
        }
        if !c.commands.is_empty() {
            contributes_keys.push("commands".to_string());
        }
    }

    let (source, builtin) = extension_source(app, ext_dir);

    Ok(ExtensionManifest {
        id: manifest.extension.id,
        publisher,
        name,
        display_name: manifest.extension.name,
        version: manifest.extension.version,
        path: ext_dir.to_string_lossy().to_string(),
        kind: ExtensionKind::Wasm,
        main: None,
        browser: None,
        wasm_binary: Some(manifest.extension.wasm),
        source,
        builtin,
        activation_events,
        contributes_keys,
    })
}

/// The complete init data payload that Rust generates and hands to the Node
/// extension host process. Mirrors VS Code's `IExtensionHostInitData`.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExtensionHostInitData {
    pub version: String,
    pub commit: Option<String>,
    pub parent_pid: u32,
    pub environment: InitDataEnvironment,
    pub workspace: Option<serde_json::Value>,
    pub extensions: Vec<ExtensionDescription>,
    pub telemetry_info: InitDataTelemetry,
    pub log_level: u8,
    pub loggers: Vec<serde_json::Value>,
    pub logs_location: UriComponents,
    pub auto_start: bool,
    pub remote: InitDataRemote,
    pub ui_kind: u8,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InitDataEnvironment {
    pub is_extension_development_debug: bool,
    pub app_root: String,
    pub app_name: String,
    pub app_host: String,
    pub app_uri_scheme: String,
    pub app_language: String,
    pub extension_telemetry_log_resource: UriComponents,
    pub is_extension_telemetry_logging_only: bool,
    pub global_storage_home: UriComponents,
    pub workspace_storage_home: UriComponents,
    pub extension_development_location_uri: Option<String>,
    pub extension_tests_location_uri: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InitDataTelemetry {
    pub session_id: String,
    pub machine_id: String,
    pub sqm_id: String,
    pub dev_device_id: String,
    pub first_session_date: String,
    pub msft_internal: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InitDataRemote {
    pub is_remote: bool,
    pub authority: Option<String>,
    pub connection_data: Option<serde_json::Value>,
}

pub fn user_extensions_dir() -> PathBuf {
    sidex_extensions::paths::user_extensions_dir()
}

pub fn global_storage_dir() -> PathBuf {
    sidex_extensions::paths::global_storage_dir()
}

pub fn user_data_dir() -> PathBuf {
    sidex_extensions::paths::user_data_dir()
}

pub fn resolve_server_script(app: &AppHandle) -> Result<PathBuf, String> {
    const SCRIPT: &str = "extension-host/server.cjs";
    let resource = crate::desktop_resources::resource_dir(app).map(|dir| dir.join(SCRIPT));
    if let Ok(path) = &resource {
        if path.is_file() {
            return Ok(path.clone());
        }
    }

    #[cfg(debug_assertions)]
    {
        let dev = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join(SCRIPT);
        if dev.is_file() {
            return Ok(dev);
        }
    }

    // In a macOS bundle the host must be under Contents/Resources, never the workspace.
    let path = resource.map_err(|err| format!("Cannot locate {SCRIPT}. {err}"))?;
    Err(format!(
        "Extension host script missing at {}. Please reinstall SideX.",
        path.display()
    ))
}

pub fn resolve_builtin_extensions_dir(app: &AppHandle) -> PathBuf {
    let resource_extensions = crate::desktop_resources::resource_dir(app)
        .ok()
        .map(|dir| dir.join("extensions"));

    if cfg!(debug_assertions) && !resource_extensions.as_ref().is_some_and(|p| p.exists()) {
        return PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("..").join("extensions");
    }
    resource_extensions.unwrap_or_default()
}

/// Resource target is the installed executable's target, not the CI build host.
pub(super) fn desktop_runtime_dir(app: &AppHandle) -> Option<PathBuf> {
    let platform = match std::env::consts::OS {
        "macos" => "darwin",
        "windows" => "win32",
        "linux" => "linux",
        _ => return None,
    };
    let arch = match std::env::consts::ARCH {
        "x86_64" => "x64",
        "aarch64" => "arm64",
        _ => return None,
    };
    let root = crate::desktop_resources::resource_dir(app).ok()?;
    Some(root.join(format!("extension-host/runtime/{platform}-{arch}")))
}

fn resolve_tsserver_script(app: &AppHandle) -> Option<PathBuf> {
    const SCRIPT: &str = "extension-host/typescript/lib/tsserver.js";
    if let Ok(dir) = crate::desktop_resources::resource_dir(app) {
        let script = dir.join(SCRIPT);
        if script.is_file() {
            return Some(script);
        }
    }

    // Dev builds can run before postbuild has staged TypeScript.
    #[cfg(debug_assertions)]
    {
        let root = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
        [
            root.join(SCRIPT),
            root.join("../node_modules/typescript/lib/tsserver.js"),
        ]
        .into_iter()
        .find(|p| p.is_file())
    }
    #[cfg(not(debug_assertions))]
    None
}

fn resolve_bun_runtime(app: &AppHandle) -> Option<ResolvedNode> {
    let executable = if cfg!(windows) { "bun.exe" } else { "bun" };
    let mut candidates = Vec::new();
    if let Some(binary) = std::env::var_os("SIDEX_BUN_BINARY") {
        candidates.push((PathBuf::from(binary), "configured", false));
    }
    if let Some(runtime) = desktop_runtime_dir(app) {
        candidates.push((runtime.join("bun/bin").join(executable), "bundled", true));
    }
    candidates.push((PathBuf::from(executable), "system", false));
    if let Some(home) = dirs::home_dir() {
        candidates.push((home.join(".bun/bin").join(executable), "discovered", false));
        candidates.push((home.join(".local/bin").join(executable), "discovered", false));
    }
    for (candidate, source, bundled) in candidates {
        if let (Some(path), Some(version)) = (candidate.to_str(), probe_runtime(&candidate, JsRuntimeKind::Bun)) {
            return Some(ResolvedNode { path: path.to_owned(), version: Some(version), source, bundled, kind: JsRuntimeKind::Bun });
        }
    }
    None
}

fn resolve_preferred_runtime(app: &AppHandle, role: &str) -> Result<ResolvedNode, String> {
    resolve_bun_runtime(app).ok_or_else(|| format!("Bun runtime unavailable for {role}; set SIDEX_BUN_BINARY or reinstall SideX"))
}

pub fn resolve_extension_runtime(app: &AppHandle) -> Result<ResolvedNode, String> {
    resolve_preferred_runtime(app, "SIDEX_EXTENSION_RUNTIME")
}

fn extension_source(app: &AppHandle, path: &Path) -> (String, bool) {
    let builtin_dir = resolve_builtin_extensions_dir(app);
    let user_dir = user_extensions_dir();
    let builtin = !builtin_dir.as_os_str().is_empty() && path.starts_with(&builtin_dir);
    if builtin || bundled_wasm_dir(app).is_some_and(|dir| {
        path.starts_with(dir.canonicalize().map(|p| dunce::simplified(&p).to_path_buf()).unwrap_or(dir))
    }) {
        ("builtin".to_string(), true)
    } else if path.starts_with(&user_dir) {
        ("user".to_string(), false)
    } else {
        ("external".to_string(), false)
    }
}

fn is_version_greater(a: &str, b: &str) -> bool {
    sidex_extensions::manifest::is_version_greater(a, b)
}

pub fn read_extension_manifest(
    app: &AppHandle,
    ext_dir: &Path,
) -> Result<ExtensionManifest, String> {
    let pkg_path = ext_dir.join("package.json");
    let val: serde_json::Value = crate::commands::encoding::read_json_file(&pkg_path)?;

    let publisher = val
        .get("publisher")
        .and_then(|v| v.as_str())
        .unwrap_or("unknown")
        .to_string();
    let name = val
        .get("name")
        .and_then(|v| v.as_str())
        .ok_or_else(|| format!("manifest missing 'name' in {}", pkg_path.display()))?
        .to_string();
    let display_name = val
        .get("displayName")
        .and_then(|v| v.as_str())
        .unwrap_or(&name)
        .to_string();
    let version = val
        .get("version")
        .and_then(|v| v.as_str())
        .unwrap_or("0.0.0")
        .to_string();
    let main = val.get("main").and_then(|v| v.as_str()).map(str::to_string);
    let browser = val
        .get("browser")
        .and_then(|v| v.as_str())
        .map(str::to_string);

    let entry = main.as_ref().or(browser.as_ref());
    if let Some(entry) = entry {
        if !sidex_extensions::manifest::manifest_entry_exists(ext_dir, entry) {
            return Err(format!(
                "entry '{entry}' missing for extension {publisher}.{name}"
            ));
        }
    }

    let activation_events: Vec<String> = val
        .get("activationEvents")
        .and_then(|v| v.as_array())
        .map(|arr| {
            arr.iter()
                .filter_map(|v| v.as_str().map(str::to_string))
                .collect()
        })
        .unwrap_or_default();

    let contributes_keys: Vec<String> = val
        .get("contributes")
        .and_then(|v| v.as_object())
        .map(|obj| obj.keys().cloned().collect())
        .unwrap_or_default();

    let (source, builtin) = extension_source(app, ext_dir);

    Ok(ExtensionManifest {
        id: format!("{publisher}.{name}"),
        publisher,
        name,
        display_name,
        version,
        path: ext_dir.to_string_lossy().to_string(),
        kind: ExtensionKind::Node,
        main,
        browser,
        wasm_binary: None,
        source,
        builtin,
        activation_events,
        contributes_keys,
    })
}

pub(super) fn bundled_wasm_dir(app: &AppHandle) -> Option<PathBuf> {
    let root = crate::desktop_resources::resource_dir(app).ok()?;
    Some(root.join("extension-host/wasm-extensions"))
}

fn extension_search_paths(app: &AppHandle) -> Vec<PathBuf> {
    // Never infer an install from a project directory or another editor.
    let candidates = [
        resolve_builtin_extensions_dir(app),
        bundled_wasm_dir(app).unwrap_or_default(),
        #[cfg(debug_assertions)]
        PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("..").join("extensions-rust"),
    ];

    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for candidate in candidates {
        if candidate.as_os_str().is_empty() {
            continue;
        }
        // canonicalize yields `\\?\C:\...` extended-length paths on Windows,
        // which Node's CJS resolver cannot handle; dunce strips the prefix
        // when safe and is a pass-through elsewhere.
        let normalized = dunce::simplified(
            &candidate
                .canonicalize()
                .unwrap_or_else(|_| candidate.clone()),
        )
        .to_path_buf();
        if seen.insert(normalized.clone()) {
            out.push(normalized);
        }
    }
    out
}

fn scan_extensions(app: &AppHandle, paths: &[PathBuf], enabled: &[ProfileExtension]) -> Vec<ExtensionManifest> {
    let system = resolve_builtin_extensions_dir(app);
    let system = system.canonicalize().unwrap_or(system);
    let system = dunce::simplified(&system);
    let disable_ids: HashSet<_> = sidex_extensions::ExtensionRegistry::disabled_extension_ids()
        .into_iter().map(|id| id.to_ascii_lowercase()).collect();
    let disable_prefixes = ["anysphere.cursor", "cursor."];

    let mut by_id: HashMap<String, ExtensionManifest> = HashMap::new();
    // Resolve user and workspace extensions at their recorded paths. A
    // sibling installation (including a newer version) is never a candidate.
    for item in enabled {
        let Some(path) = &item.path else { continue };
        if !path.is_absolute() || !path.symlink_metadata().is_ok_and(|m| m.is_dir()) {
            continue;
        }
        let Ok(manifest) = read_extension_manifest(app, path) else { continue };
        let key = manifest.id.to_ascii_lowercase();
        if item.matches(&manifest.id, &manifest.version, Some(Path::new(&manifest.path)))
            && !disable_ids.contains(&key)
            && !disable_prefixes.iter().any(|p| key.starts_with(p))
        {
            by_id.insert(key, manifest);
        }
    }

    for search_path in paths {
        let is_system = search_path == system;
        let Ok(entries) = fs::read_dir(search_path) else {
            if search_path.exists() {
                log::warn!("extension search path unreadable: {}", search_path.display());
            } else {
                log::debug!("extension search path missing: {}", search_path.display());
            }
            continue;
        };

        for entry in entries.flatten() {
            let Ok(file_type) = entry.file_type() else {
                continue;
            };
            if !file_type.is_dir() {
                continue;
            }

            let ext_dir = entry.path();
            // The packaged WASM language engines are application components.
            // A sidex.toml in a user directory cannot opt into this path.
            let mut manifest = match if is_system {
                read_extension_manifest(app, &ext_dir)
            } else {
                read_wasm_extension_manifest(app, &ext_dir)
            } {
                Ok(manifest) => manifest,
                Err(reason) => {
                    log::warn!("skipped extension {}: {reason}", ext_dir.display());
                    continue;
                }
            };

            if is_system && !enabled.iter().any(|item| item.matches(&manifest.id, &manifest.version, None)) {
                continue;
            }
            manifest.builtin = true;
            manifest.source = "builtin".into();
            let key = manifest.id.to_ascii_lowercase();
            if disable_ids.contains(&key) || disable_prefixes.iter().any(|p| key.starts_with(p)) {
                continue;
            }
            let replace = match by_id.get(&key) {
                Some(existing) => existing.builtin && is_version_greater(&manifest.version, &existing.version),
                None => true,
            };
            if replace {
                by_id.insert(key, manifest);
            }
        }
    }

    let mut values: Vec<_> = by_id.into_values().collect();
    values.sort_by_key(|a| a.id.clone());
    values
}

/// Build the VS Code-compatible extension descriptions from Rust-scanned manifests.
/// Only includes Node extensions — WASM extensions are loaded directly by the runtime.
///
/// Suppress the equivalent Node TS extension only after the component loads.
pub(super) fn resolve_native_tsrs(app: &AppHandle) -> Option<PathBuf> {
    if let Some(path) = std::env::var_os("SIDEX_TSRS_BINARY") {
        let path = PathBuf::from(path);
        return (path.is_absolute() && path.is_file()).then_some(path);
    }
    if let Some(runtime) = desktop_runtime_dir(app) {
        let executable = if cfg!(windows) { "tsrs.exe" } else { "tsrs" };
        let path = runtime.join("tsrs").join(executable);
        if path.is_file() {
            return Some(path);
        }
    }
    which::which("tsrs").ok().filter(|p| p.is_file())
}

fn selected_typescript_backend(manifests: &[ExtensionManifest], native: Option<&Path>) -> &'static str {
    let wasm = manifests.iter().any(|m| m.id == "sidex.typescript-language" && m.kind == ExtensionKind::Wasm && m.wasm_binary.as_ref().is_some_and(|p|Path::new(&m.path).join(p).is_file()));
    let preference = std::env::var("SIDEX_TS_BACKEND").ok();
    sidex_lsp::tsrs::select_backend(preference.as_deref(), native.is_some(), wasm)
}

pub fn build_extension_descriptions(app: &AppHandle, manifests: &[ExtensionManifest]) -> Vec<ExtensionDescription> {
    let loaded = app.try_state::<std::sync::Arc<crate::commands::extension_wasm::WasmExtensionRuntime>>()
        .is_some_and(|runtime| runtime.loaded_extension_ids().iter().any(|id| id == "sidex.typescript-language"));
    build_extension_descriptions_for_backend(manifests, loaded)
}
fn build_extension_descriptions_for_backend(manifests: &[ExtensionManifest], native_typescript: bool) -> Vec<ExtensionDescription> {
    manifests
        .iter()
        .filter(|m| m.kind == ExtensionKind::Node && (m.main.is_some() || m.browser.is_some()))
        .filter(|m| !native_typescript || !m.id.eq_ignore_ascii_case("vscode.typescript-language-features"))
        .map(|m| {
            let pkg_path = Path::new(&m.path).join("package.json");
            let package_json =
                crate::commands::encoding::read_json_file::<serde_json::Value>(&pkg_path)
                    .unwrap_or(serde_json::Value::Null);

            ExtensionDescription {
                identifier: ExtensionIdentifier {
                    id: m.id.clone(),
                    uuid: None,
                },
                extension_location: UriComponents {
                    scheme: "file".to_string(),
                    path: path_to_uri_path(&m.path),
                    authority: String::new(),
                },
                package_json,
                is_builtin: m.builtin,
                is_under_development: false,
                target_platform: "undefined".to_string(),
            }
        })
        .collect()
}

/// Build the complete init data payload for the Node extension host process.
pub fn build_init_data(
    extensions: &[ExtensionDescription],
    workspace_folders: &[String],
) -> ExtensionHostInitData {
    let global_storage = global_storage_dir();
    let data_dir = user_data_dir();

    ExtensionHostInitData {
        version: "1.93.0".to_string(),
        commit: None,
        parent_pid: std::process::id(),
        environment: InitDataEnvironment {
            is_extension_development_debug: false,
            app_root: std::env::current_dir()
                .unwrap_or_else(|_| PathBuf::from("."))
                .to_string_lossy()
                .to_string(),
            app_name: "SideX".to_string(),
            app_host: "desktop".to_string(),
            app_uri_scheme: "sidex".to_string(),
            app_language: "en".to_string(),
            extension_telemetry_log_resource: UriComponents {
                scheme: "file".to_string(),
                path: String::new(),
                authority: String::new(),
            },
            is_extension_telemetry_logging_only: false,
            global_storage_home: UriComponents {
                scheme: "file".to_string(),
                path: path_to_uri_path(&global_storage.to_string_lossy()),
                authority: String::new(),
            },
            workspace_storage_home: UriComponents {
                scheme: "file".to_string(),
                path: path_to_uri_path(&data_dir.join("workspaceStorage").to_string_lossy()),
                authority: String::new(),
            },
            extension_development_location_uri: None,
            extension_tests_location_uri: None,
        },
        workspace: if workspace_folders.is_empty() {
            None
        } else {
            Some(serde_json::json!({
                "folders": workspace_folders.iter().map(|f| {
                    serde_json::json!({ "uri": { "scheme": "file", "path": path_to_uri_path(f) } })
                }).collect::<Vec<_>>()
            }))
        },
        extensions: extensions.to_vec(),
        telemetry_info: InitDataTelemetry {
            session_id: uuid::Uuid::new_v4().to_string(),
            machine_id: uuid::Uuid::new_v4().to_string(),
            sqm_id: uuid::Uuid::new_v4().to_string(),
            dev_device_id: uuid::Uuid::new_v4().to_string(),
            first_session_date: chrono::Utc::now().to_rfc3339(),
            msft_internal: false,
        },
        log_level: 2,
        loggers: vec![],
        logs_location: UriComponents {
            scheme: "file".to_string(),
            path: path_to_uri_path(&data_dir.join("logs").to_string_lossy()),
            authority: String::new(),
        },
        auto_start: true,
        remote: InitDataRemote {
            is_remote: false,
            authority: None,
            connection_data: None,
        },
        ui_kind: 1,
    }
}

#[tauri::command]
pub async fn list_available_extensions(
    app: AppHandle,
    window: tauri::WebviewWindow,
    pool: tauri::State<'_, ExtensionHostPool>,
) -> Result<Vec<ExtensionManifest>, String> {
    let host = pool.get(window.label())?;
    let enabled = host.as_ref().map_or(&[][..], |host| host.extensions.as_slice());
    Ok(scan_extensions(&app, &extension_search_paths(&app), enabled))
}

#[tauri::command]
pub async fn extension_platform_bootstrap(
    app: AppHandle,
    window: tauri::WebviewWindow,
    enabled_extensions: Vec<ProfileExtension>,
    pool: tauri::State<'_, ExtensionHostPool>,
    wasm_runtime: tauri::State<
        '_,
        std::sync::Arc<crate::commands::extension_wasm::WasmExtensionRuntime>,
    >,
) -> Result<serde_json::Value, String> {
    let started = std::time::Instant::now();
    let host = pool.bind(window.label(), enabled_extensions)?;
    let supervisor = &host.host;
    // Only windows with the same enabled catalog share a supervisor.
    // Only callers which overlapped the current bootstrap reuse its snapshot.
    let mut bootstrap_result = supervisor.bootstrap_result.lock().await;
    if let Some((completed_at, result)) = bootstrap_result.as_ref() {
        if *completed_at >= started {
            return Ok(result.clone());
        }
    }
    log::info!(target: "sidex_navigation", "[ExtPlatform] bootstrap received");
    log::info!(target: "sidex_navigation", "[ExtPlatform] catalog scan started");
    let paths = extension_search_paths(&app);
    let manifests = scan_extensions(&app, &paths, &host.extensions);
    log::info!(target: "sidex_navigation", "[ExtPlatform] catalog scan complete locations={} extensions={} elapsed_ms={}", paths.len(), manifests.len(), started.elapsed().as_millis());
    let native_binary = resolve_native_tsrs(&app);
    let backend = selected_typescript_backend(&manifests, native_binary.as_deref());
    log::info!(target: "sidex_navigation", "[ExtPlatform] Bun probe started");
    let node = match resolve_extension_runtime(&app) {
        Ok(node) => Some(node),
        Err(error) => { log::warn!("[SideX-JS] Extension runtime unavailable: {error}"); None }
    };
    // Both services use the same Bun executable. Probe once per bootstrap.
    let ts_runtime = node.as_ref();
    log::info!(target: "sidex_navigation", "[ExtPlatform] Bun probe complete host_available={} typescript_available={} elapsed_ms={}", node.is_some(), ts_runtime.is_some(), started.elapsed().as_millis());
    let bundled_tsserver = resolve_tsserver_script(&app);
    let node_path = ts_runtime.map(|n|PathBuf::from(&n.path));
    let ts_kind = ts_runtime.map(|n|n.kind).unwrap_or_default();
    let typescript_runtime = ts_runtime.map_or("unavailable", |runtime| runtime.kind.as_str());
    let tsserver_ready = node_path.is_some() && bundled_tsserver.is_some();
    log::info!(target: "sidex_navigation", "[SideX-TS] bootstrap runtime={typescript_runtime} tsserver_script_present={} component_manifest_present={} backend={backend}", bundled_tsserver.is_some(), manifests.iter().any(|m| m.id == "sidex.typescript-language"));
    wasm_runtime.configure_typescript(node_path, bundled_tsserver, backend, native_binary, ts_kind);
    // Do not suppress the Node TS extension until the native component truly
    // loaded. Only this component is awaited; other WASM loads stay deferred.
    let mut typescript_loaded = false;
    if backend != "tsserver" || tsserver_ready {
        if let Some(manifest) = manifests.iter().find(|m| m.id == "sidex.typescript-language" && m.kind == ExtensionKind::Wasm).cloned() {
            log::info!(target: "sidex_navigation", "[ExtPlatform] TypeScript component load started");
            let runtime = wasm_runtime.inner().clone();
            match tauri::async_runtime::spawn_blocking(move ||runtime.load_extension(&manifest)).await {
                Ok(Ok(())) => typescript_loaded = true,
                failure => log::warn!(target: "sidex_navigation", "[SideX-TS] native component failed to load; keeping legacy provider: {failure:?}"),
            }
        }
    }
    log::info!(target: "sidex_navigation", "[ExtPlatform] TypeScript setup complete component_loaded={typescript_loaded} tsserver_available={tsserver_ready} elapsed_ms={}", started.elapsed().as_millis());
    let descriptions = build_extension_descriptions_for_backend(&manifests, typescript_loaded);
    let init_data = build_init_data(&descriptions, &[]);
    let init_data_json = serde_json::to_string(&init_data).map_err(|e| {
        log::warn!(target: "sidex_navigation", "[ExtPlatform] bootstrap failed: could not encode extension initialization data");
        e.to_string()
    })?;
    let search_paths: Vec<String> = paths.iter().map(|p| p.to_string_lossy().to_string()).collect();
    // WASM and native language services can still run without the JS host.
    let port = match node.as_ref() {
        Some(runtime) => {
            log::info!(target: "sidex_navigation", "[ExtPlatform] JS host startup started");
            match supervisor.ensure_started(&app, runtime, &init_data_json, &search_paths) {
                Ok(port) => Some(port),
                Err(error) => {
                    log::warn!(target: "sidex_navigation", "[ExtPlatform] JS host startup failed; continuing with WASM");
                    log::warn!("[platform] JS host unavailable; continuing with WASM: {error}");
                    None
                }
            }
        }
        None => {
            log::warn!(target: "sidex_navigation", "[ExtPlatform] JS host startup skipped: Bun unavailable");
            None
        }
    };
    log::info!(target: "sidex_navigation", "[SideX-TS] selected backend={backend} component_loaded={typescript_loaded} tsserver_ready={tsserver_ready} node_available={}",node.is_some());
    if !typescript_loaded {
        log::warn!(target: "sidex_navigation", "[SideX-TS] TypeScript component unavailable; direct fallback ready={}", tsserver_ready && backend != "tsrs");
    }

    let wasm_manifests: Vec<ExtensionManifest> = manifests
        .iter()
        .filter(|m| m.kind == ExtensionKind::Wasm && m.wasm_binary.is_some())
        .filter(|m| m.id != "sidex.typescript-language")
        .cloned()
        .collect();

    let background_wasm = wasm_manifests.len();
    if background_wasm > 0 {
        let runtime = wasm_runtime.inner().clone();
        let app_handle = app.clone();
        log::info!(target: "sidex_navigation", "[ExtPlatform] WASM background load started extensions={background_wasm}");
        std::thread::spawn(move || {
            use tauri::Emitter;
            let mut loaded = 0;
            let mut failed = 0;
            for manifest in &wasm_manifests {
                match runtime.load_extension(manifest) {
                    Ok(()) => loaded += 1,
                    Err(error) => {
                        failed += 1;
                        log::warn!(target: "sidex_navigation", "[ExtPlatform] failed to load WASM ext {}: {error}", manifest.id);
                    }
                }
            }
            log::info!(target: "sidex_navigation", "[ExtPlatform] WASM background load complete loaded={loaded} failed={failed}");
            let _ = app_handle.emit("sidex-wasm-extensions-ready", serde_json::json!({ "loaded": loaded, "failed": failed }));
        });
    }

    let summaries: Vec<serde_json::Value> = manifests
        .iter()
        .map(|m| {
            serde_json::json!({
                "id": m.id,
                "name": m.display_name,
                "version": m.version,
                "kind": m.kind,
                "activationEvents": m.activation_events,
                "main": m.main,
                "browser": m.browser,
                "wasmBinary": m.wasm_binary,
                "contributes": m.contributes_keys,
                "location": m.path,
            })
        })
        .collect();

    let bootstrap = serde_json::json!({
        "transport": { "kind": if port.is_some() { "websocket" } else { "none" }, "endpoint": port.map(|port| format!("ws://127.0.0.1:{port}/")).unwrap_or_default() },
        "runtime": { "path": node.as_ref().map(|n| n.path.clone()).unwrap_or_default(), "version": node.as_ref().and_then(|n| n.version.clone()), "source": node.as_ref().map(|n| n.source).unwrap_or("unavailable"), "bundled": node.as_ref().is_some_and(|n| n.bundled), "engine": node.as_ref().map(|n| n.kind.as_str()).unwrap_or("unavailable") },
        "typescriptRuntime": typescript_runtime,
        "typescriptBackend": if typescript_loaded { if backend == "tsserver" { "tsserver" } else { "tsrs" } } else { "legacy" },
        "typescriptEngine": backend,
        "typescriptComponentLoaded": typescript_loaded,
        "typescriptDefinitionFallback": tsserver_ready && backend != "tsrs",
        "paths": {
            "serverScript": resolve_server_script(&app).ok().map(|path| dunce::simplified(&path).to_string_lossy().into_owned()),
            "builtinExtensionsDir": dunce::simplified(&resolve_builtin_extensions_dir(&app)).to_string_lossy(),
            "userExtensionsDir": dunce::simplified(&user_extensions_dir()).to_string_lossy(),
            "globalStorageDir": dunce::simplified(&global_storage_dir()).to_string_lossy(),
        },
        "sessionKind": "local",
        "extensions": summaries,
        "initDataJson": init_data_json,
    });
    log::info!(target: "sidex_navigation", "[ExtPlatform] bootstrap complete js_listening={} typescript_component_loaded={typescript_loaded} background_wasm={background_wasm} elapsed_ms={}", port.is_some(), started.elapsed().as_millis());
    *bootstrap_result = Some((std::time::Instant::now(), bootstrap.clone()));
    Ok(bootstrap)
}

#[tauri::command]
pub async fn extension_platform_status(
    window: tauri::WebviewWindow,
    pool: tauri::State<'_, ExtensionHostPool>,
) -> Result<serde_json::Value, String> {
    let Some(host) = pool.get(window.label())? else {
        return Ok(serde_json::json!({ "running": false, "extensionCount": 0, "totalCrashes": 0 }));
    };
    host_status(&host)
}

fn host_status(host: &DesktopHost) -> Result<serde_json::Value, String> {
    let snapshot = host.host.snapshot()?;
    Ok(serde_json::json!({
        "running": snapshot.running,
        "port": snapshot.port,
        "sessionId": snapshot.session_id,
        "uptimeSecs": snapshot.uptime_secs,
        "extensionCount": snapshot.extension_count,
        "restartCount": snapshot.restart_count,
        "totalCrashes": snapshot.total_crashes,
    }))
}

#[tauri::command]
pub async fn extension_platform_restart(
    app: AppHandle,
    window: tauri::WebviewWindow,
    enabled_extensions: Vec<ProfileExtension>,
    pool: tauri::State<'_, ExtensionHostPool>,
) -> Result<serde_json::Value, String> {
    use tauri::Emitter;

    let previous = pool.get(window.label())?;
    let host = pool.bind(window.label(), enabled_extensions)?;
    let restart = previous.as_ref().is_some_and(|old| std::sync::Arc::ptr_eq(old, &host));
    drop(previous);
    let supervisor = &host.host;
    let mut bootstrap_result = supervisor.bootstrap_result.lock().await;
    *bootstrap_result = None;
    let paths = extension_search_paths(&app);
    let manifests = scan_extensions(&app, &paths, &host.extensions);
    let descriptions = build_extension_descriptions(&app, &manifests);
    let init_data = build_init_data(&descriptions, &[]);
    let init_data_json = serde_json::to_string(&init_data).map_err(|e| e.to_string())?;
    let search_paths: Vec<String> = paths.iter().map(|p| p.to_string_lossy().to_string()).collect();
    let runtime = resolve_extension_runtime(&app)?;
    if restart {
        supervisor.restart(&app, &runtime, &init_data_json, &search_paths)?;
    } else {
        // A profile change can join an existing host without interrupting its windows.
        supervisor.ensure_started(&app, &runtime, &init_data_json, &search_paths)?;
    }
    let status = host_status(&host)?;
    if restart {
        for label in pool.labels(&host)? {
            if let Err(error) = app.emit_to(label.as_str(), "sidex-js-extension-host-restarted", &status) {
                log::warn!("[ExtPlatform] Could not notify window of extension host restart: {error}");
            }
        }
    }
    Ok(status)
}

#[tauri::command]
pub async fn extension_platform_stop(
    window: tauri::WebviewWindow,
    pool: tauri::State<'_, ExtensionHostPool>,
) -> Result<(), String> {
    if let Some(host) = pool.get(window.label())? {
        host.host.stop()?;
    }
    Ok(())
}

#[tauri::command]
pub async fn extension_platform_init_data(
    app: AppHandle,
    window: tauri::WebviewWindow,
    pool: tauri::State<'_, ExtensionHostPool>,
) -> Result<String, String> {
    let manifests = list_available_extensions(app.clone(), window, pool).await?;
    let descriptions = build_extension_descriptions(&app, &manifests);
    let init_data = build_init_data(&descriptions, &[]);
    serde_json::to_string(&init_data).map_err(|e| e.to_string())
}

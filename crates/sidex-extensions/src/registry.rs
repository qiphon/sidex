//! Installed extensions registry.
//!
//! Discovers, indexes, and manages the set of installed extensions. Each
//! extension is identified by its canonical `publisher.name` id and can be
//! individually enabled or disabled. Includes the full multi-path scanning
//! logic ported from `src-tauri/src/commands/extension_platform.rs`.

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::Arc;

use anyhow::Result;
use walkdir::WalkDir;

use crate::contribution_handler::ResolvedDebugger;
use crate::manifest::{
    is_version_greater, read_node_manifest, read_wasm_manifest, ExtensionKind, ExtensionManifest,
};
use crate::paths;

/// An enabled installation from the workbench profile. Only system entries
/// have no filesystem path and may resolve against the packaged catalog.
#[derive(Clone, Debug, serde::Deserialize, PartialEq, Eq)]
pub struct ProfileExtension {
    pub id: String,
    pub version: String,
    pub path: Option<PathBuf>,
}

impl ProfileExtension {
    pub fn matches(&self, id: &str, version: &str, path: Option<&Path>) -> bool {
        self.id.eq_ignore_ascii_case(id) && self.version == version && self.path.as_deref() == path
    }
}

/// A worker owns global registrations, so two windows may only reuse it
/// when their enabled installation lists are identical.
pub struct ProfileHost<T> {
    pub extensions: Vec<ProfileExtension>,
    pub host: T,
}

pub struct ProfileHosts<T>(HashMap<String, Arc<ProfileHost<T>>>);

impl<T> ProfileHosts<T> {
    pub fn new() -> Self {
        Self(HashMap::new())
    }

    pub fn bind(
        &mut self,
        label: &str,
        extensions: Vec<ProfileExtension>,
        create: impl FnOnce() -> T,
    ) -> Arc<ProfileHost<T>> {
        let host = self
            .0
            .values()
            .find(|h| h.extensions == extensions)
            .cloned()
            .unwrap_or_else(|| {
                Arc::new(ProfileHost {
                    extensions,
                    host: create(),
                })
            });
        self.0.insert(label.to_owned(), host.clone());
        host
    }

    pub fn get(&self, label: &str) -> Option<Arc<ProfileHost<T>>> {
        self.0.get(label).cloned()
    }

    pub fn labels(&self, host: &Arc<ProfileHost<T>>) -> Vec<String> {
        self.0
            .iter()
            .filter(|(_, h)| Arc::ptr_eq(h, host))
            .map(|(label, _)| label.clone())
            .collect()
    }

    pub fn remove(&mut self, label: &str) -> Option<Arc<ProfileHost<T>>> {
        self.0.remove(label)
    }
}

impl<T> Default for ProfileHosts<T> {
    fn default() -> Self {
        Self::new()
    }
}

/// Registry of installed extensions.
#[derive(Debug)]
pub struct ExtensionRegistry {
    extensions: Vec<ExtensionManifest>,
    index: HashMap<String, usize>,
    disabled: HashSet<String>,
}

impl ExtensionRegistry {
    pub fn new() -> Self {
        Self {
            extensions: Vec::new(),
            index: HashMap::new(),
            disabled: HashSet::new(),
        }
    }

    /// Scans `dir` for installed extensions (Node and WASM).
    pub fn scan_directory(dir: &Path) -> Result<Vec<ExtensionManifest>> {
        let mut manifests = Vec::new();

        for entry in WalkDir::new(dir).min_depth(1).max_depth(1) {
            let entry = entry?;
            if !entry.file_type().is_dir() {
                continue;
            }
            let ext_dir = entry.path();
            let manifest = if ext_dir.join("sidex.toml").exists() {
                read_wasm_manifest(ext_dir)
            } else if ext_dir.join("package.json").exists() {
                read_node_manifest(ext_dir)
            } else {
                continue;
            };
            match manifest {
                Ok(m) => manifests.push(m),
                Err(e) => {
                    log::warn!("skipping extension at {}: {e:#}", ext_dir.display());
                }
            }
        }

        Ok(manifests)
    }

    /// Returns the default extension search paths.
    pub fn default_search_paths() -> Vec<PathBuf> {
        vec![paths::user_extensions_dir()]
    }

    /// Scans multiple directories, deduplicating and keeping the highest
    /// version of each extension. Filters out disabled extension ids.
    pub fn scan_all(
        search_paths: &[PathBuf],
        disable_ids: &HashSet<String>,
        disable_prefixes: &[&str],
    ) -> Vec<ExtensionManifest> {
        let mut by_id: HashMap<String, ExtensionManifest> = HashMap::new();

        for search_path in search_paths {
            let Ok(manifests) = Self::scan_directory(search_path) else {
                continue;
            };
            for manifest in manifests {
                if disable_ids.contains(&manifest.id) {
                    continue;
                }
                if disable_prefixes.iter().any(|p| manifest.id.starts_with(p)) {
                    continue;
                }
                let replace = match by_id.get(&manifest.id) {
                    Some(existing) => is_version_greater(&manifest.version, &existing.version),
                    None => true,
                };
                if replace {
                    by_id.insert(manifest.id.clone(), manifest);
                }
            }
        }

        let mut values: Vec<_> = by_id.into_values().collect();
        values.sort_by_key(|a| a.id.clone());
        values
    }

    /// Shared exclusions for the desktop scanner and the standalone registry.
    pub fn disabled_extension_ids() -> HashSet<String> {
        let mut disable_ids: HashSet<String> = std::env::var("SIDEX_DISABLE_EXTENSION_IDS")
            .unwrap_or_default()
            .split(',')
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
            .collect();

        for id in [
            "GitHub.copilot",
            "GitHub.copilot-chat",
            "sswg.swift-lang",
            "vscode.github-authentication",
            "vscode.microsoft-authentication",
        ] {
            disable_ids.insert(id.to_string());
        }

        disable_ids
    }

    /// Convenience: scan with default disable list (same as Tauri version).
    pub fn scan_with_defaults(search_paths: &[PathBuf]) -> Vec<ExtensionManifest> {
        let disable_ids = Self::disabled_extension_ids();
        let disable_prefixes = ["anysphere.cursor", "cursor."];
        Self::scan_all(search_paths, &disable_ids, &disable_prefixes)
    }

    /// Loads all extensions from a directory into the registry.
    pub fn load_from_directory(&mut self, dir: &Path) -> Result<()> {
        let manifests = Self::scan_directory(dir)?;
        for m in manifests {
            self.add(m);
        }
        Ok(())
    }

    pub fn add(&mut self, manifest: ExtensionManifest) {
        let id = manifest.canonical_id();
        if let Some(&existing_idx) = self.index.get(&id) {
            self.extensions[existing_idx] = manifest;
        } else {
            let idx = self.extensions.len();
            self.index.insert(id, idx);
            self.extensions.push(manifest);
        }
    }

    pub fn remove(&mut self, id: &str) -> Result<()> {
        let idx = self
            .index
            .remove(id)
            .ok_or_else(|| anyhow::anyhow!("extension not found: {id}"))?;

        self.extensions.swap_remove(idx);
        self.disabled.remove(id);

        if idx < self.extensions.len() {
            let swapped_id = self.extensions[idx].canonical_id();
            self.index.insert(swapped_id, idx);
        }

        Ok(())
    }

    pub fn get(&self, id: &str) -> Option<&ExtensionManifest> {
        self.index.get(id).map(|&i| &self.extensions[i])
    }

    pub fn all(&self) -> &[ExtensionManifest] {
        &self.extensions
    }

    /// Returns only Node extensions.
    pub fn node_extensions(&self) -> Vec<&ExtensionManifest> {
        self.extensions
            .iter()
            .filter(|m| m.kind == ExtensionKind::Node)
            .collect()
    }

    /// Returns only WASM extensions.
    pub fn wasm_extensions(&self) -> Vec<&ExtensionManifest> {
        self.extensions
            .iter()
            .filter(|m| m.kind == ExtensionKind::Wasm)
            .collect()
    }

    pub fn is_enabled(&self, id: &str) -> bool {
        self.index.contains_key(id) && !self.disabled.contains(id)
    }

    pub fn enable(&mut self, id: &str) {
        self.disabled.remove(id);
    }

    pub fn disable(&mut self, id: &str) {
        if self.index.contains_key(id) {
            self.disabled.insert(id.to_owned());
        }
    }
}

impl Default for ExtensionRegistry {
    fn default() -> Self {
        Self::new()
    }
}

// ---------------------------------------------------------------------------
// VSIX reader
// ---------------------------------------------------------------------------

/// Parsed from a VSIX archive (extension/package.json).
#[derive(Debug)]
pub struct VsixManifest {
    pub id: String,
    pub name: String,
    pub version: String,
}

/// Reads the manifest from a VSIX (ZIP) archive.
pub fn read_vsix_manifest<R: std::io::Read + std::io::Seek>(
    archive: &mut zip::ZipArchive<R>,
) -> Result<VsixManifest> {
    use std::io::Read;

    let mut entry = archive
        .by_name("extension/package.json")
        .map_err(|_| anyhow::anyhow!("VSIX missing extension/package.json"))?;
    let mut bytes = Vec::new();
    entry.read_to_end(&mut bytes)?;
    let buf = crate::encoding::decode_manifest_text(&bytes)?;
    let val: serde_json::Value = serde_json::from_str(&buf)?;
    let publisher = val
        .get("publisher")
        .and_then(|v| v.as_str())
        .unwrap_or("unknown");
    let name = val
        .get("name")
        .and_then(|v| v.as_str())
        .ok_or_else(|| anyhow::anyhow!("manifest missing 'name'"))?;
    let version = val
        .get("version")
        .and_then(|v| v.as_str())
        .unwrap_or("0.0.0");
    Ok(VsixManifest {
        id: format!("{publisher}.{name}"),
        name: val
            .get("displayName")
            .and_then(|v| v.as_str())
            .unwrap_or(name)
            .to_string(),
        version: version.to_string(),
    })
}

/// Scan an extensions directory for debugger contributions.
/// Returns a list of all debuggers contributed by installed extensions.
pub fn scan_extensions_for_debuggers(extensions_dir: &Path) -> Result<Vec<ResolvedDebugger>> {
    let manifests = ExtensionRegistry::scan_directory(extensions_dir)?;
    let mut debuggers = Vec::new();

    for manifest in &manifests {
        if manifest.contributes.debuggers.is_empty() {
            continue;
        }

        let ext_debuggers = crate::contribution_handler::process_contributions(manifest).debuggers;
        debuggers.extend(ext_debuggers);
    }

    Ok(debuggers)
}

/// Scan multiple extension directories for debugger contributions.
pub fn scan_all_extensions_for_debuggers(search_paths: &[PathBuf]) -> Vec<ResolvedDebugger> {
    let mut by_type: HashMap<String, ResolvedDebugger> = HashMap::new();

    for search_path in search_paths {
        let Ok(debuggers) = scan_extensions_for_debuggers(search_path) else {
            continue;
        };
        for debugger in debuggers {
            // Keep the first one found for each debug type
            by_type
                .entry(debugger.debug_type.clone())
                .or_insert(debugger);
        }
    }

    by_type.into_values().collect()
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;
    use crate::manifest::parse_manifest_str;

    fn test_manifest(name: &str, publisher: &str) -> ExtensionManifest {
        let json =
            format!(r#"{{ "name": "{name}", "publisher": "{publisher}", "version": "1.0.0" }}"#);
        parse_manifest_str(&json).unwrap()
    }

    #[test]
    fn windows_only_share_hosts_while_their_enabled_installations_match() {
        let enabled = vec![ProfileExtension {
            id: "example.tool".into(),
            version: "1.0.0".into(),
            path: Some("extensions/tool".into()),
        }];
        let mut windows = ProfileHosts::new();
        let first = windows.bind("first", enabled.clone(), || 1);
        let second = windows.bind("second", enabled, || 2);
        assert!(Arc::ptr_eq(&first, &second));
        let disabled = windows.bind("second", vec![], || 3);
        assert!(!Arc::ptr_eq(&first, &disabled));
        assert_eq!(windows.labels(&first), ["first"]);
        assert!(windows.get("second").unwrap().extensions.is_empty());
        windows.remove("first");
        assert!(windows.labels(&first).is_empty());
    }

    #[test]
    fn profile_matches_only_the_listed_installation() {
        let mut entry = ProfileExtension {
            id: "Example.Tool".into(),
            version: "1.0.0".into(),
            path: Some("extensions/tool".into()),
        };
        let installed = Some(Path::new("extensions/tool"));
        assert!(entry.matches("example.tool", "1.0.0", installed));
        assert!(!entry.matches("example.hidden", "1.0.0", installed));
        assert!(!entry.matches("example.tool", "2.0.0", installed));
        assert!(!entry.matches("example.tool", "1.0.0", Some(Path::new("duplicate"))));
        assert!(!entry.matches("example.tool", "1.0.0", None));
        entry.path = None;
        assert!(entry.matches("example.tool", "1.0.0", None));
        assert!(!entry.matches("example.tool", "1.0.0", installed));
    }

    #[test]
    fn default_discovery_does_not_include_other_editors_or_the_working_directory() {
        assert_eq!(
            ExtensionRegistry::default_search_paths(),
            [paths::user_extensions_dir()]
        );
    }

    #[test]
    fn add_and_get() {
        let mut reg = ExtensionRegistry::new();
        reg.add(test_manifest("my-ext", "acme"));
        assert!(reg.get("acme.my-ext").is_some());
        assert_eq!(reg.all().len(), 1);
    }

    #[test]
    fn enable_disable() {
        let mut reg = ExtensionRegistry::new();
        reg.add(test_manifest("my-ext", "acme"));
        assert!(reg.is_enabled("acme.my-ext"));
        reg.disable("acme.my-ext");
        assert!(!reg.is_enabled("acme.my-ext"));
        reg.enable("acme.my-ext");
        assert!(reg.is_enabled("acme.my-ext"));
    }

    #[test]
    fn remove_extension() {
        let mut reg = ExtensionRegistry::new();
        reg.add(test_manifest("a", "pub"));
        reg.add(test_manifest("b", "pub"));
        reg.remove("pub.a").unwrap();
        assert!(reg.get("pub.a").is_none());
        assert!(reg.get("pub.b").is_some());
    }

    #[test]
    fn scan_directory_discovers_both_kinds() {
        let dir = tempfile::TempDir::new().unwrap();

        // Node extension
        let ext_dir = dir.path().join("my-ext");
        std::fs::create_dir_all(&ext_dir).unwrap();
        std::fs::write(
            ext_dir.join("package.json"),
            r#"{ "name": "my-ext", "version": "1.0.0" }"#,
        )
        .unwrap();

        let found = ExtensionRegistry::scan_directory(dir.path()).unwrap();
        assert_eq!(found.len(), 1);
        assert_eq!(found[0].name, "my-ext");
    }

    #[test]
    fn python_discovery_respects_explicit_disables_and_builtin_filters() {
        let root = tempfile::tempdir().unwrap();
        for (publisher, name) in [
            ("ms-python", "python"),
            ("ms-python", "vscode-pylance"),
            ("sswg", "swift-lang"),
            ("cursor", "sample"),
        ] {
            let dir = root.path().join(name);
            std::fs::create_dir(&dir).unwrap();
            std::fs::write(
                dir.join("package.json"),
                serde_json::json!({
                    "publisher": publisher, "name": name, "version": "1.0.0",
                    "main": "./entry.cjs", "activationEvents": ["onLanguage:python"]
                })
                .to_string(),
            )
            .unwrap();
            std::fs::write(dir.join("entry.cjs"), "exports.activate = () => {};").unwrap();
        }
        let found = ExtensionRegistry::scan_with_defaults(&[root.path().to_owned()]);
        let disabled = std::env::var("SIDEX_DISABLE_EXTENSION_IDS").unwrap_or_default();
        let expected = ["ms-python.python", "ms-python.vscode-pylance"]
            .into_iter()
            .filter(|id| !disabled.split(',').any(|item| item.trim() == *id))
            .collect::<Vec<_>>();
        assert_eq!(
            found.iter().map(|m| m.id.as_str()).collect::<Vec<_>>(),
            expected
        );
    }

    #[test]
    fn default_search_paths_non_empty() {
        let paths = ExtensionRegistry::default_search_paths();
        assert!(!paths.is_empty());
    }
}

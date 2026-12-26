//! VSIX package handling — parse, extract, validate, and install `.vsix` files.
//!
//! A `.vsix` is a ZIP archive following the Open VSIX Packaging format:
//!
//! ```text
//! [Content_Types].xml
//! extension.vsixmanifest          (XML metadata)
//! extension/
//!   package.json                  (extension manifest)
//!   README.md
//!   CHANGELOG.md
//!   LICENSE
//!   icon.png
//!   ...extension files...
//! ```

use std::collections::HashMap;
use std::io::Read;
use std::path::{Path, PathBuf};

use anyhow::{Context, Result};
use serde::{Deserialize, Serialize};

use crate::encoding::decode_manifest_text;
use crate::manifest::{parse_manifest_str, sanitize_ext_id, ExtensionManifest};

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/// A fully unpacked VSIX package held in memory.
#[derive(Debug, Clone)]
pub struct VsixPackage {
    pub manifest: ExtensionManifest,
    pub readme: Option<String>,
    pub changelog: Option<String>,
    pub license_text: Option<String>,
    pub icon: Option<Vec<u8>>,
    /// Raw file contents keyed by their path relative to `extension/`.
    pub contents: HashMap<String, Vec<u8>>,
    /// Unix mode bits for each content entry (when present in the zip).
    /// Used to restore `+x` on binaries shipped inside the VSIX.
    pub modes: HashMap<String, u32>,
    pub vsix_manifest_xml: Option<String>,
}

/// An installed extension with its location on disk.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct InstalledExtension {
    pub manifest: ExtensionManifest,
    pub install_dir: PathBuf,
}

/// Result of VSIX integrity validation.
#[derive(Debug, Clone)]
pub struct ValidationResult {
    pub valid: bool,
    pub errors: Vec<String>,
    pub warnings: Vec<String>,
}

// ---------------------------------------------------------------------------
// Unpack
// ---------------------------------------------------------------------------

const MAX_CONTENT_BYTES: u64 = 512 * 1024 * 1024;
const MAX_MANIFEST_BYTES: u64 = 8 * 1024 * 1024;

fn check_relative_path(path: &str) -> Result<()> {
    anyhow::ensure!(
        !path.is_empty()
            && !path.contains(['\\', ':'])
            && path
                .split('/')
                .all(|part| !part.is_empty() && part != ".." && part != "."),
        "invalid VSIX path: {path}"
    );
    Ok(())
}

/// VSIX target names use Node platform/arch names, not Rust target triples.
fn local_target() -> String {
    let os = match std::env::consts::OS {
        "macos" => "darwin",
        "windows" => "win32",
        "linux" if cfg!(target_env = "musl") => "alpine",
        other => other,
    };
    let arch = match std::env::consts::ARCH {
        "x86_64" => "x64",
        "aarch64" => "arm64",
        "arm" => "armhf",
        other => other,
    };
    format!("{os}-{arch}")
}

fn check_vsix_target(xml: &str) -> Result<()> {
    use quick_xml::events::Event;
    let mut reader = quick_xml::Reader::from_str(xml);
    loop {
        match reader.read_event()? {
            Event::Start(tag) | Event::Empty(tag) if tag.local_name().as_ref() == b"Identity" => {
                if let Some(attr) = tag.try_get_attribute("TargetPlatform")? {
                    let value = attr.decode_and_unescape_value(reader.decoder())?;
                    let target = local_target();
                    anyhow::ensure!(
                        matches!(value.as_ref(), "" | "undefined" | "universal" | "web")
                            || value == target,
                        "VSIX targets {value}, expected {target}"
                    );
                }
            }
            Event::Eof => return Ok(()),
            _ => {}
        }
    }
}

/// Inspect before asking the user to trust the extension or installing dependencies.
pub fn inspect_manifest(vsix_path: &Path) -> Result<serde_json::Value> {
    let file = std::fs::File::open(vsix_path)?;
    let mut archive = zip::ZipArchive::new(file)?;
    if let Some(index) = archive.index_for_name("extension.vsixmanifest") {
        let mut xml = String::new();
        archive
            .by_index(index)?
            .take(MAX_MANIFEST_BYTES + 1)
            .read_to_string(&mut xml)?;
        anyhow::ensure!(
            xml.len() as u64 <= MAX_MANIFEST_BYTES,
            "VSIX metadata too large"
        );
        check_vsix_target(&xml)?;
    }
    let mut buf = Vec::new();
    archive
        .by_name("extension/package.json")?
        .take(MAX_MANIFEST_BYTES + 1)
        .read_to_end(&mut buf)?;
    anyhow::ensure!(
        buf.len() as u64 <= MAX_MANIFEST_BYTES,
        "VSIX manifest too large"
    );
    Ok(serde_json::from_str(&decode_manifest_text(&buf)?)?)
}

/// Unpacks a `.vsix` file into a `VsixPackage` in memory.
pub fn unpack_vsix(vsix_path: &Path) -> Result<VsixPackage> {
    let file = std::fs::File::open(vsix_path)
        .with_context(|| format!("failed to open .vsix: {}", vsix_path.display()))?;
    let mut archive = zip::ZipArchive::new(file).context("failed to read .vsix as ZIP")?;

    let mut manifest_json: Option<String> = None;
    let mut vsix_manifest_xml: Option<String> = None;
    let mut readme: Option<String> = None;
    let mut changelog: Option<String> = None;
    let mut license_text: Option<String> = None;
    let mut icon: Option<Vec<u8>> = None;
    let mut contents: HashMap<String, Vec<u8>> = HashMap::new();
    let mut modes: HashMap<String, u32> = HashMap::new();

    anyhow::ensure!(archive.len() <= 100_000, "too many VSIX entries");
    let mut remaining = MAX_CONTENT_BYTES;
    for i in 0..archive.len() {
        let entry = archive.by_index(i)?;
        let name_str = entry.name().to_owned();
        anyhow::ensure!(entry.enclosed_name().is_some(), "invalid VSIX entry");

        if name_str == "extension.vsixmanifest" {
            let mut buf = String::new();
            entry
                .take(MAX_MANIFEST_BYTES + 1)
                .read_to_string(&mut buf)?;
            anyhow::ensure!(
                buf.len() as u64 <= MAX_MANIFEST_BYTES,
                "VSIX metadata too large"
            );
            vsix_manifest_xml = Some(buf);
            continue;
        }

        let Some(rel) = name_str.strip_prefix("extension/") else {
            continue;
        };
        if rel.is_empty() || entry.is_dir() {
            continue;
        }

        check_relative_path(rel)?;
        let unix_mode = entry.unix_mode();
        let mut buf = Vec::new();
        let limit = if rel.eq_ignore_ascii_case("package.json") {
            anyhow::ensure!(
                rel == "package.json" && manifest_json.is_none(),
                "invalid VSIX manifest path"
            );
            remaining.min(MAX_MANIFEST_BYTES)
        } else {
            remaining
        };
        entry.take(limit + 1).read_to_end(&mut buf)?;
        anyhow::ensure!(buf.len() as u64 <= limit, "VSIX contents too large");
        remaining -= buf.len() as u64;

        let rel_lower = rel.to_lowercase();
        match rel_lower.as_str() {
            "package.json" => {
                manifest_json = Some(decode_manifest_text(&buf)?);
            }
            "readme.md" => {
                readme = Some(String::from_utf8_lossy(&buf).to_string());
            }
            "changelog.md" => {
                changelog = Some(String::from_utf8_lossy(&buf).to_string());
            }
            "license" | "license.md" | "license.txt" => {
                license_text = Some(String::from_utf8_lossy(&buf).to_string());
            }
            _ => {}
        }

        if (std::path::Path::new(&rel_lower)
            .extension()
            .is_some_and(|ext| ext.eq_ignore_ascii_case("png"))
            || std::path::Path::new(&rel_lower)
                .extension()
                .is_some_and(|ext| ext.eq_ignore_ascii_case("jpg"))
            || std::path::Path::new(&rel_lower)
                .extension()
                .is_some_and(|ext| ext.eq_ignore_ascii_case("svg")))
            && rel_lower.contains("icon")
        {
            icon = Some(buf.clone());
        }

        contents.insert(rel.to_string(), buf);
        if let Some(mode) = unix_mode {
            modes.insert(rel.to_string(), mode);
        }
    }

    let json = manifest_json.context("missing extension/package.json in .vsix")?;
    let manifest = parse_manifest_str(&json)?;
    check_package_manifest(&manifest, &contents)?;

    Ok(VsixPackage {
        manifest,
        readme,
        changelog,
        license_text,
        icon,
        contents,
        modes,
        vsix_manifest_xml,
    })
}

fn check_package_manifest(
    manifest: &ExtensionManifest,
    contents: &HashMap<String, Vec<u8>>,
) -> Result<()> {
    anyhow::ensure!(
        manifest
            .publisher
            .as_ref()
            .is_some_and(|publisher| !publisher.is_empty()),
        "missing VSIX publisher"
    );
    let expected_id = format!(
        "{}.{}",
        manifest.publisher.as_deref().unwrap_or("unknown"),
        manifest.name
    );
    anyhow::ensure!(
        expected_id.eq_ignore_ascii_case(&manifest.canonical_id())
            && sanitize_ext_id(&expected_id)? == expected_id,
        "invalid extension identity"
    );
    for entry in [manifest.main.as_ref(), manifest.browser.as_ref()]
        .into_iter()
        .flatten()
    {
        let rel = entry.trim_start_matches("./");
        check_relative_path(rel)?;
        anyhow::ensure!(
            contents.contains_key(rel)
                || contents.contains_key(&format!("{rel}.js"))
                || contents.contains_key(&format!("{rel}/index.js")),
            "missing extension entry point: {entry}"
        );
    }

    Ok(())
}

// ---------------------------------------------------------------------------
// Validate
// ---------------------------------------------------------------------------

/// Validates a VSIX package for integrity and required fields.
pub fn validate_vsix(pkg: &VsixPackage) -> ValidationResult {
    let mut errors = Vec::new();
    let mut warnings = Vec::new();

    if let Some(xml) = &pkg.vsix_manifest_xml {
        if let Err(error) = check_vsix_target(xml) {
            errors.push(error.to_string());
        }
    }
    if pkg.manifest.name.is_empty() {
        errors.push("manifest is missing 'name'".to_string());
    }
    if pkg.manifest.version.is_empty() {
        errors.push("manifest is missing 'version'".to_string());
    }

    if pkg.manifest.publisher.is_none() {
        warnings.push("manifest has no 'publisher' field".to_string());
    }
    if pkg.manifest.main.is_none() && pkg.manifest.browser.is_none() {
        warnings.push("no entry point: neither 'main' nor 'browser' specified".to_string());
    }
    if pkg.readme.is_none() {
        warnings.push("no README.md found".to_string());
    }
    if pkg.license_text.is_none() {
        warnings.push("no LICENSE file found".to_string());
    }
    if pkg.contents.is_empty() {
        errors.push("VSIX contains no extension files".to_string());
    }

    if let Some(ref main) = pkg.manifest.main {
        let main_normalized = main.strip_prefix("./").unwrap_or(main);
        if !pkg.contents.contains_key(main_normalized) {
            let with_js = format!("{main_normalized}.js");
            if !pkg.contents.contains_key(&with_js) {
                warnings.push(format!("entry point '{main}' not found in archive"));
            }
        }
    }

    ValidationResult {
        valid: errors.is_empty(),
        errors,
        warnings,
    }
}

/// Validates a `.vsix` file on disk.
pub fn validate_vsix_file(vsix_path: &Path) -> Result<ValidationResult> {
    let pkg = unpack_vsix(vsix_path)?;
    Ok(validate_vsix(&pkg))
}

// ---------------------------------------------------------------------------
// Install
// ---------------------------------------------------------------------------

/// Installs a VSIX package (already unpacked) to an extensions directory.
pub fn install_package(pkg: &VsixPackage, extensions_dir: &Path) -> Result<InstalledExtension> {
    let ext_id = pkg.manifest.canonical_id();
    let ext_dir = crate::installer::install_dir(&ext_id, extensions_dir)?;
    std::fs::create_dir_all(extensions_dir)?;
    let staging = tempfile::tempdir_in(extensions_dir)?;
    let new_dir = staging.path().join("new");
    std::fs::create_dir(&new_dir)?;

    for (rel_path, data) in &pkg.contents {
        check_relative_path(rel_path)?;
        let out_path = new_dir.join(rel_path);
        if let Some(parent) = out_path.parent() {
            std::fs::create_dir_all(parent)?;
        }
        std::fs::write(&out_path, data)?;
        apply_file_mode(&out_path, pkg.modes.get(rel_path).copied(), rel_path);
    }

    // Only replace the old version after every file has been written successfully.
    let old = staging.path().join("old");
    let replace = ext_dir.try_exists()?;
    if replace {
        std::fs::rename(&ext_dir, &old)?;
    }
    if let Err(error) = std::fs::rename(&new_dir, &ext_dir) {
        if replace && std::fs::rename(&old, &ext_dir).is_err() {
            let backup = staging.keep();
            anyhow::bail!(
                "installation failed: {error}. Previous version saved at {}",
                backup.display()
            );
        }
        return Err(error.into());
    }
    Ok(InstalledExtension {
        manifest: pkg.manifest.clone(),
        install_dir: ext_dir,
    })
}

/// Restore Unix executable bits for files shipped inside a VSIX.
///
/// VSIX archives sometimes carry executable binaries or shell scripts; the
/// zip entries store POSIX modes in their external attributes. We apply them
/// on install so extensions relying on `spawn(path)` don't fail with EACCES.
/// As a safety net, files under `bin/` or with common script extensions get
/// `+x` even when no mode was recorded.
#[cfg(unix)]
fn apply_file_mode(path: &Path, mode: Option<u32>, rel: &str) {
    use std::os::unix::fs::PermissionsExt;

    let is_script_like = rel.starts_with("bin/")
        || rel.contains("/bin/")
        || std::path::Path::new(rel)
            .extension()
            .is_some_and(|ext| ext.eq_ignore_ascii_case("sh"))
        || rel.ends_with(".command");

    let target_mode = match mode {
        Some(m) if m != 0 => m & 0o777,
        _ if is_script_like => 0o755,
        _ => return,
    };

    if let Ok(meta) = std::fs::metadata(path) {
        let mut perms = meta.permissions();
        if perms.mode() & 0o777 != target_mode & 0o777 {
            perms.set_mode(target_mode);
            let _ = std::fs::set_permissions(path, perms);
        }
    }
}

#[cfg(not(unix))]
fn apply_file_mode(_path: &Path, _mode: Option<u32>, _rel: &str) {}

/// Convenience: unpack, validate, and install a `.vsix` file.
pub fn install_vsix(vsix_path: &Path, extensions_dir: &Path) -> Result<InstalledExtension> {
    let pkg = unpack_vsix(vsix_path)?;
    let validation = validate_vsix(&pkg);
    if !validation.valid {
        anyhow::bail!("VSIX validation failed: {}", validation.errors.join("; "));
    }
    install_package(&pkg, extensions_dir)
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validation_catches_empty_name() {
        let pkg = VsixPackage {
            manifest: ExtensionManifest {
                name: String::new(),
                version: "1.0.0".into(),
                ..default_test_manifest()
            },
            readme: None,
            changelog: None,
            license_text: None,
            icon: None,
            contents: HashMap::from([("dist/main.js".into(), vec![])]),
            modes: HashMap::new(),
            vsix_manifest_xml: None,
        };
        let r = validate_vsix(&pkg);
        assert!(!r.valid);
        assert!(r.errors.iter().any(|e| e.contains("name")));
    }

    #[test]
    fn vsix_checks_target_before_installation() {
        for target in ["universal", "web", &local_target()] {
            let xml = format!("<PackageManifest><Metadata><Identity TargetPlatform='{target}'/></Metadata></PackageManifest>");
            check_vsix_target(&xml).unwrap();
        }
        check_vsix_target("<Identity Id='publisher.name'/>").unwrap();
        assert!(check_vsix_target("<Identity TargetPlatform='other-cpu' />").is_err());
    }

    #[test]
    fn validation_warns_on_no_readme() {
        let pkg = VsixPackage {
            manifest: default_test_manifest(),
            readme: None,
            changelog: None,
            license_text: Some("MIT".into()),
            icon: None,
            contents: HashMap::from([("dist/main.js".into(), vec![])]),
            modes: HashMap::new(),
            vsix_manifest_xml: None,
        };
        let r = validate_vsix(&pkg);
        assert!(r.valid);
        assert!(r.warnings.iter().any(|w| w.contains("README")));
    }

    #[test]
    fn validation_ok_for_complete_package() {
        let pkg = VsixPackage {
            manifest: default_test_manifest(),
            readme: Some("# Test".into()),
            changelog: Some("## 1.0.0".into()),
            license_text: Some("MIT".into()),
            icon: None,
            contents: HashMap::from([
                ("package.json".into(), b"{}".to_vec()),
                ("dist/main.js".into(), b"module.exports={}".to_vec()),
            ]),
            modes: HashMap::new(),
            vsix_manifest_xml: None,
        };
        let r = validate_vsix(&pkg);
        assert!(r.valid);
        assert!(r.errors.is_empty());
    }

    #[test]
    fn install_preserves_previous_version_on_invalid_paths() {
        let extensions = tempfile::tempdir().unwrap();
        let old = extensions.path().join("test.ext");
        std::fs::create_dir(&old).unwrap();
        std::fs::write(old.join("old"), b"old").unwrap();
        std::fs::write(
            old.join("package.json"),
            br#"{"name":"ext","publisher":"test","version":"0.1.0"}"#,
        )
        .unwrap();
        let mut pkg = VsixPackage {
            manifest: default_test_manifest(),
            readme: None,
            changelog: None,
            license_text: None,
            icon: None,
            contents: HashMap::from([("main.js".into(), b"new".to_vec())]),
            modes: HashMap::new(),
            vsix_manifest_xml: None,
        };
        for path in [
            "../sibling",
            "dir/../file",
            "/absolute",
            "C:/file",
            "dir\\file",
        ] {
            pkg.contents.insert(path.to_string(), vec![]);
            assert!(install_package(&pkg, extensions.path()).is_err());
            assert!(old.join("old").exists());
            pkg.contents.remove(path);
        }
        install_package(&pkg, extensions.path()).unwrap();
        assert!(!old.join("old").exists());
        assert_eq!(std::fs::read(old.join("main.js")).unwrap(), b"new");
    }

    #[test]
    fn vsix_inspection_keeps_dependencies_and_rejects_spoofed_id_on_install() {
        use std::io::Write;
        let temp = tempfile::tempdir().unwrap();
        let file = temp.path().join("example.vsix");
        let mut zip = zip::ZipWriter::new(std::fs::File::create(&file).unwrap());
        zip.start_file(
            "extension/package.json",
            zip::write::SimpleFileOptions::default(),
        )
        .unwrap();
        zip.write_all(br#"{"name":"one","publisher":"test","version":"1.0.0","id":"other.two","extensionDependencies":["test.dep"]}"#).unwrap();
        zip.finish().unwrap();
        let manifest = inspect_manifest(&file).unwrap();
        assert_eq!(manifest["extensionDependencies"][0], "test.dep");
        assert!(unpack_vsix(&file).is_err());
    }

    fn default_test_manifest() -> ExtensionManifest {
        ExtensionManifest {
            id: "test.ext".into(),
            name: "ext".into(),
            display_name: "Test Extension".into(),
            version: "1.0.0".into(),
            publisher: Some("test".into()),
            main: Some("./dist/main.js".into()),
            ..serde_json::from_str(
                r#"{"name":"ext","version":"1.0.0","publisher":"test","main":"./dist/main.js"}"#,
            )
            .unwrap()
        }
    }
}

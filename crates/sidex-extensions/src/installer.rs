//! Extension install, uninstall, and update operations.
//!
//! Handles extracting `.vsix` packages (which are ZIP archives) and
//! coordinating downloads from the marketplace.

use std::path::{Path, PathBuf};

use anyhow::{Context, Result};

use crate::manifest::{parse_manifest, sanitize_ext_id, ExtensionManifest};
use crate::marketplace::MarketplaceClient;

/// Installs an extension from a local `.vsix` file.
///
/// A `.vsix` is a ZIP archive whose `extension/` subtree contains the
/// extension files and `extension/package.json` is the manifest.
pub fn install_from_vsix(vsix_path: &Path, target_dir: &Path) -> Result<ExtensionManifest> {
    Ok(crate::vsix::install_vsix(vsix_path, target_dir)?.manifest)
}

/// Downloads and installs an extension from the marketplace.
pub async fn install_from_marketplace(id: &str, target_dir: &Path) -> Result<ExtensionManifest> {
    let client = MarketplaceClient::new();
    let ext = client
        .get_extension(id)
        .await
        .context("failed to fetch extension metadata")?;

    let vsix_bytes = client
        .download_vsix_bytes(id, &ext.version)
        .await
        .context("failed to download .vsix")?;

    let tmp = tempfile::NamedTempFile::new()?;
    std::fs::write(tmp.path(), &vsix_bytes)?;

    install_from_vsix(tmp.path(), target_dir)
}

/// Match case-insensitive IDs even on Linux. Only replace or delete a directory
/// if its own manifest confirms that it belongs to that extension.
pub(crate) fn install_dir(id: &str, root: &Path) -> Result<PathBuf> {
    anyhow::ensure!(
        !id.starts_with('.') && !id.ends_with('.') && sanitize_ext_id(id)? == id,
        "invalid extension ID"
    );
    if root.try_exists()? {
        for entry in std::fs::read_dir(root)? {
            let entry = entry?;
            if !entry.file_name().to_string_lossy().eq_ignore_ascii_case(id) {
                continue;
            }
            anyhow::ensure!(entry.file_type()?.is_dir(), "not an extension directory");
            let manifest = parse_manifest(&entry.path().join("package.json"))?;
            anyhow::ensure!(
                manifest.canonical_id().eq_ignore_ascii_case(id),
                "extension directory identity mismatch"
            );
            return Ok(entry.path());
        }
    }
    Ok(root.join(id))
}

/// Uninstalls an extension by removing its directory.
pub fn uninstall(id: &str, extensions_dir: &Path) -> Result<()> {
    let ext_dir = install_dir(id, extensions_dir)?;
    if ext_dir.try_exists()? {
        std::fs::remove_dir_all(&ext_dir).context("failed to remove extension directory")?;
    }
    Ok(())
}

/// Updates an extension to its latest version.
pub async fn update(id: &str, extensions_dir: &Path) -> Result<ExtensionManifest> {
    install_from_marketplace(id, extensions_dir).await
}

/// Reads the manifest of an installed extension.
pub fn read_installed_manifest(id: &str, extensions_dir: &Path) -> Result<ExtensionManifest> {
    let pkg = extensions_dir.join(id).join("package.json");
    parse_manifest(&pkg)
}

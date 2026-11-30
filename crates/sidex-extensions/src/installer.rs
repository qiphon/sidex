//! Extension install, uninstall, and update operations.
//!
//! Handles extracting `.vsix` packages (which are ZIP archives) and
//! coordinating downloads from the marketplace.

use std::path::Path;

use anyhow::{Context, Result};

use crate::encoding::decode_manifest_text;
use crate::manifest::{parse_manifest, sanitize_ext_id, ExtensionManifest};
use crate::marketplace::MarketplaceClient;

/// Installs an extension from a local `.vsix` file.
///
/// A `.vsix` is a ZIP archive whose `extension/` subtree contains the
/// extension files and `extension/package.json` is the manifest.
pub fn install_from_vsix(vsix_path: &Path, target_dir: &Path) -> Result<ExtensionManifest> {
    let file = std::fs::File::open(vsix_path).context("failed to open .vsix file")?;
    let mut archive = zip::ZipArchive::new(file).context("failed to read .vsix as ZIP")?;

    let manifest_json = {
        let mut manifest_file = archive
            .by_name("extension/package.json")
            .context("missing extension/package.json in .vsix")?;
        let mut buf = Vec::new();
        std::io::Read::read_to_end(&mut manifest_file, &mut buf)?;
        decode_manifest_text(&buf)?
    };

    let manifest: ExtensionManifest =
        serde_json::from_str(&manifest_json).context("invalid package.json in .vsix")?;
    let id = manifest.canonical_id();
    anyhow::ensure!(sanitize_ext_id(&id)? == id && id != ".", "invalid extension identifier");
    anyhow::ensure!(!manifest.name.is_empty() && !manifest.version.is_empty(), "invalid extension manifest");
    std::fs::create_dir_all(target_dir)?;
    let staging = tempfile::tempdir_in(target_dir)?;
    let staged = staging.path().join("new");
    std::fs::create_dir(&staged)?;
    let ext_dir = target_dir.join(&id);

    for i in 0..archive.len() {
        let mut entry = archive.by_index(i)?;
        let name = entry.enclosed_name().context("invalid archive entry path")?;
        let name_str = name.to_string_lossy();
        let Some(rel) = name_str.strip_prefix("extension/") else {
            continue;
        };
        if rel.is_empty() {
            continue;
        }

        let out_path = staged.join(rel);
        if entry.is_dir() {
            std::fs::create_dir_all(&out_path)?;
        } else {
            if let Some(parent) = out_path.parent() {
                std::fs::create_dir_all(parent)?;
            }
            let mut out_file = std::fs::File::create(&out_path)?;
            std::io::copy(&mut entry, &mut out_file)?;
        }
    }

    let previous = staging.path().join("previous");
    let had_previous = ext_dir.exists();
    if had_previous {
        std::fs::rename(&ext_dir, &previous).context("failed to stage previous version")?;
    }
    if let Err(err) = std::fs::rename(&staged, &ext_dir) {
        if had_previous {
            if let Err(rollback) = std::fs::rename(&previous, &ext_dir) {
                let recovery_dir = staging.keep();
                anyhow::bail!("install failed ({err}), rollback failed ({rollback}); previous version retained in {}", recovery_dir.display());
            }
        }
        return Err(err).context("failed to activate installed extension");
    }
    Ok(manifest)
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

/// Uninstalls an extension by removing its directory.
pub fn uninstall(id: &str, extensions_dir: &Path) -> Result<()> {
    let ext_dir = extensions_dir.join(id);
    if ext_dir.exists() {
        std::fs::remove_dir_all(&ext_dir).context("failed to remove extension directory")?;
    }
    Ok(())
}

/// Updates an extension to its latest version.
pub async fn update(id: &str, extensions_dir: &Path) -> Result<ExtensionManifest> {
    uninstall(id, extensions_dir)?;
    install_from_marketplace(id, extensions_dir).await
}

/// Reads the manifest of an installed extension.
pub fn read_installed_manifest(id: &str, extensions_dir: &Path) -> Result<ExtensionManifest> {
    let pkg = extensions_dir.join(id).join("package.json");
    parse_manifest(&pkg)
}

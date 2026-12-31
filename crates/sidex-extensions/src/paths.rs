//! Standard filesystem paths for `SideX` extension storage.
//!
//! On Linux, follows the XDG Base Directory Specification:
//!   - Config: `$XDG_CONFIG_HOME/SideX` (default `~/.config/SideX`)
//!   - Data: `$XDG_DATA_HOME/SideX` (default `~/.local/share/SideX`)
//!
//! On macOS: `~/Library/Application Support/SideX`
//! On Windows: `%APPDATA%/SideX`

use std::path::PathBuf;

#[cfg(windows)]
use std::os::windows::process::CommandExt;

const APP_NAME: &str = "SideX";

/// Root `SideX` config directory following platform conventions.
///
/// - Linux: `$XDG_CONFIG_HOME/SideX` (default `~/.config/SideX`)
/// - macOS: `~/Library/Application Support/SideX`
/// - Windows: `%APPDATA%/SideX`
pub fn sidex_config_dir() -> PathBuf {
    #[cfg(target_os = "linux")]
    {
        let base = std::env::var("XDG_CONFIG_HOME")
            .map(PathBuf::from)
            .unwrap_or_else(|_| {
                dirs::home_dir()
                    .unwrap_or_else(|| PathBuf::from("."))
                    .join(".config")
            });
        base.join(APP_NAME)
    }

    #[cfg(target_os = "macos")]
    {
        dirs::home_dir()
            .unwrap_or_else(|| PathBuf::from("."))
            .join("Library")
            .join("Application Support")
            .join(APP_NAME)
    }

    #[cfg(target_os = "windows")]
    {
        dirs::config_dir()
            .unwrap_or_else(|| PathBuf::from("."))
            .join(APP_NAME)
    }

    #[cfg(not(any(target_os = "linux", target_os = "macos", target_os = "windows")))]
    {
        dirs::config_dir()
            .unwrap_or_else(|| PathBuf::from("."))
            .join(APP_NAME)
    }
}

/// Root `SideX` data directory (backward-compatible alias).
///
/// Previously this was hard-coded to `~/.sidex`. Now it returns the
/// platform-appropriate config directory.
pub fn sidex_data_dir() -> PathBuf {
    sidex_config_dir()
}

/// User-installed extensions directory.
///
/// - Linux: `$XDG_DATA_HOME/SideX/extensions` (default `~/.local/share/SideX/extensions`)
/// - macOS: `~/Library/Application Support/SideX/extensions`
/// - Windows: `%APPDATA%/SideX/extensions`
pub fn user_extensions_dir() -> PathBuf {
    let dir = extensions_base_dir().join("extensions");
    let _ = std::fs::create_dir_all(&dir);
    dir
}

/// Read just the requested translation data without scanning or activating extensions.
pub fn read_language_pack(roots: &[PathBuf], id: &str) -> Option<String> {
    if !id.contains('.') || id.starts_with('.') {
        return None;
    }
    if crate::manifest::sanitize_ext_id(id).ok()? != id {
        return None;
    }
    let lower = id.to_ascii_lowercase();
    for root in roots {
        for name in std::iter::once(id).chain((lower != id).then_some(lower.as_str())) {
            let path = root.join(name).join("translations/main.i18n.json");
            if let Ok(bundle) = std::fs::read_to_string(path) {
                return Some(bundle);
            }
        }
    }
    None
}

/// Global extension storage directory.
pub fn global_storage_dir() -> PathBuf {
    let dir = sidex_config_dir()
        .join("data")
        .join("User")
        .join("globalStorage");
    let _ = std::fs::create_dir_all(&dir);
    dir
}

/// User data directory.
pub fn user_data_dir() -> PathBuf {
    sidex_config_dir().join("data")
}

/// Base directory for extensions on Linux uses XDG_DATA_HOME to keep large
/// extension binaries separate from config. On other platforms, uses the
/// same directory as config.
fn extensions_base_dir() -> PathBuf {
    #[cfg(target_os = "linux")]
    {
        let base = std::env::var("XDG_DATA_HOME")
            .map(PathBuf::from)
            .unwrap_or_else(|_| {
                dirs::home_dir()
                    .unwrap_or_else(|| PathBuf::from("."))
                    .join(".local")
                    .join("share")
            });
        base.join(APP_NAME)
    }

    #[cfg(not(target_os = "linux"))]
    {
        sidex_config_dir()
    }
}

/// Information about a resolved Bun executable.
#[derive(Debug, Clone)]
pub struct BunRuntime {
    pub path: String,
    pub version: Option<String>,
    pub source: &'static str,
    pub bundled: bool,
}

/// Check engine identity, not merely the executable's version string.
pub(crate) fn read_bun_version(binary: &str) -> Option<String> {
    let mut cmd = std::process::Command::new(binary);
    cmd.args(["--no-install", "-e", "if(process.versions.bun)console.log('bun:'+process.versions.bun)"])
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::null());
    #[cfg(windows)]
    cmd.creation_flags(0x0800_0000);
    let output = cmd.output().ok()?;
    if !output.status.success() { return None; }
    let stdout = String::from_utf8(output.stdout).ok()?;
    stdout.trim().strip_prefix("bun:").filter(|version| !version.is_empty()).map(str::to_owned)
}

/// Resolve Bun for standalone extension-host consumers. Never select Node.
pub fn resolve_bun_runtime() -> Result<BunRuntime, String> {
    let executable = if cfg!(windows) { "bun.exe" } else { "bun" };
    let mut candidates = Vec::new();
    if let Some(path) = std::env::var_os("SIDEX_BUN_BINARY") {
        candidates.push((PathBuf::from(path), "env"));
    }
    candidates.push((PathBuf::from(executable), "system"));
    if let Some(home) = dirs::home_dir() {
        candidates.push((home.join(".bun/bin").join(executable), "discovered"));
        candidates.push((home.join(".local/bin").join(executable), "discovered"));
    }
    for (candidate, source) in candidates {
        if let Some(path) = candidate.to_str() {
            if let Some(version) = read_bun_version(path) {
                return Ok(BunRuntime { path: path.to_owned(), version: Some(version), source, bundled: false });
            }
        }
    }
    Err("Bun runtime not found; set SIDEX_BUN_BINARY or install Bun".into())
}

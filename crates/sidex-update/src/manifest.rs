//! Release manifest schema and platform resolution.
//!
//! The feed is expected to produce JSON matching the shape currently used by
//! Siden (and compatible with the Tauri updater v1/v2 schemas), e.g.:
//!
//! ```json
//! {
//!   "version": "0.1.3",
//!   "notes": "...",
//!   "pub_date": "2026-04-19T00:00:00Z",
//!   "platforms": {
//!     "darwin-aarch64": {
//!       "signature": "<base64-minisign>",
//!       "url": "https://.../SideX_0.1.3_aarch64.app.tar.gz",
//!       "sha256": "..."
//!     }
//!   }
//! }
//! ```
//!
//! Both legacy (`platform: { url, signature }`) and modern (`platforms: { ... }`)
//! layouts are accepted so we can serve a single feed to multiple clients.

use serde::{Deserialize, Serialize};
use std::collections::HashMap;

use crate::{UpdateError, UpdateResult};

/// Canonical platform identifier used as a key in the manifest.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum Platform {
    #[serde(rename = "darwin-x86_64")]
    DarwinX64,
    #[serde(rename = "darwin-aarch64")]
    DarwinArm64,
    #[serde(rename = "linux-x86_64")]
    LinuxX64,
    #[serde(rename = "linux-aarch64")]
    LinuxArm64,
    #[serde(rename = "windows-x86_64")]
    WindowsX64,
    #[serde(rename = "windows-aarch64")]
    WindowsArm64,
}

impl Platform {
    /// Detects the current host platform.
    ///
    /// Returns `None` for platforms we don't ship bundles for so callers can
    /// fall into the `Idle { notAvailable: true }` branch gracefully.
    pub fn current() -> Option<Self> {
        match (std::env::consts::OS, std::env::consts::ARCH) {
            ("macos", "x86_64") => Some(Self::DarwinX64),
            ("macos", "aarch64") => Some(Self::DarwinArm64),
            ("linux", "x86_64") => Some(Self::LinuxX64),
            ("linux", "aarch64") => Some(Self::LinuxArm64),
            ("windows", "x86_64") => Some(Self::WindowsX64),
            ("windows", "aarch64") => Some(Self::WindowsArm64),
            _ => None,
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::DarwinX64 => "darwin-x86_64",
            Self::DarwinArm64 => "darwin-aarch64",
            Self::LinuxX64 => "linux-x86_64",
            Self::LinuxArm64 => "linux-aarch64",
            Self::WindowsX64 => "windows-x86_64",
            Self::WindowsArm64 => "windows-aarch64",
        }
    }
}

/// A single platform-specific binary release entry.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PlatformRelease {
    pub url: String,
    #[serde(default)]
    pub signature: Option<String>,
    #[serde(default, alias = "sha256hash")]
    pub sha256: Option<String>,
    #[serde(default)]
    pub size: Option<u64>,
}

/// Raw manifest as served by the update endpoint.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ReleaseManifest {
    pub version: String,
    #[serde(default, alias = "releaseDate", alias = "pub_date")]
    pub pub_date: Option<String>,
    #[serde(default, alias = "releaseNotes")]
    pub notes: Option<String>,
    #[serde(default)]
    pub platforms: HashMap<String, PlatformRelease>,
}

impl ReleaseManifest {
    /// Looks up the release entry for a given platform, tolerating both
    /// the hyphen-separated keys we emit and the legacy underscore form.
    pub fn release_for(&self, platform: Platform) -> Option<&PlatformRelease> {
        let key = platform.as_str();
        self.platforms.get(key).or_else(|| {
            self.platforms
                .get(&key.replace('-', "_"))
                .or_else(|| self.platforms.get(canonical_legacy_key(platform)))
        })
    }
}

fn canonical_legacy_key(platform: Platform) -> &'static str {
    match platform {
        Platform::DarwinX64 => "darwin",
        Platform::DarwinArm64 => "darwin-aarch64",
        Platform::LinuxX64 => "linux",
        Platform::LinuxArm64 => "linux-aarch64",
        Platform::WindowsX64 => "windows",
        Platform::WindowsArm64 => "windows-aarch64",
    }
}

/// Strongly-typed update record shipped to the frontend. Mirrors the
/// `IUpdate` interface in `src/vs/platform/update/common/update.ts`.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct UpdateInfo {
    pub version: String,
    #[serde(skip_serializing_if = "Option::is_none", rename = "productVersion")]
    pub product_version: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub timestamp: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub url: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none", rename = "sha256hash")]
    pub sha256hash: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none", rename = "releaseNotes")]
    pub release_notes: Option<String>,
}

impl UpdateInfo {
    pub(crate) fn from_manifest(manifest: &ReleaseManifest, release: &PlatformRelease) -> Self {
        Self {
            version: manifest.version.clone(),
            product_version: Some(manifest.version.clone()),
            timestamp: manifest
                .pub_date
                .as_deref()
                .and_then(parse_iso8601_to_epoch_seconds),
            url: Some(release.url.clone()),
            sha256hash: release.sha256.clone(),
            release_notes: manifest.notes.clone(),
        }
    }
}

fn parse_iso8601_to_epoch_seconds(iso: &str) -> Option<u64> {
    // Parser for the subset of RFC 3339 emitted by our feed:
    // YYYY-MM-DDTHH:MM:SS[Z|+HH:MM]. Good enough for a timestamp hint.
    let bytes = iso.as_bytes();
    if bytes.len() < 19 {
        return None;
    }
    let year: i64 = iso.get(0..4)?.parse().ok()?;
    let month: i64 = iso.get(5..7)?.parse().ok()?;
    let day: i64 = iso.get(8..10)?.parse().ok()?;
    let hour: i64 = iso.get(11..13)?.parse().ok()?;
    let minute: i64 = iso.get(14..16)?.parse().ok()?;
    let second: i64 = iso.get(17..19)?.parse().ok()?;
    civil_to_epoch_seconds(year, month, day, hour, minute, second)
        .try_into()
        .ok()
}

fn civil_to_epoch_seconds(
    year: i64,
    month: i64,
    day: i64,
    hour: i64,
    minute: i64,
    second: i64,
) -> i64 {
    // Howard Hinnant's `civil_from_days` algorithm.
    let y = if month <= 2 { year - 1 } else { year };
    let era = y.div_euclid(400);
    let yoe = y.rem_euclid(400);
    let m = if month > 2 { month - 3 } else { month + 9 };
    let doy = (153 * m + 2) / 5 + day - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    let days_since_epoch = era * 146_097 + doe - 719_468;
    days_since_epoch * 86_400 + hour * 3_600 + minute * 60 + second
}

/// Version comparison using [`semver`] semantics, with a graceful fallback
/// to lexical comparison when the feed publishes a tag that isn't strict
/// semver (e.g. `0.1.3-preview`).
pub fn is_newer(candidate: &str, current: &str) -> bool {
    match (
        semver::Version::parse(candidate),
        semver::Version::parse(current),
    ) {
        (Ok(c), Ok(cur)) => c > cur,
        _ => candidate.trim() != current.trim() && candidate > current,
    }
}

/// Fetches and parses the release manifest from a list of endpoints.
///
/// The endpoints are tried in order until one succeeds; this mirrors the
/// Tauri updater behavior so existing `endpoints: [...]` configs keep
/// working.
pub async fn fetch_manifest(
    client: &reqwest::Client,
    endpoints: &[String],
) -> UpdateResult<ReleaseManifest> {
    let mut last_err: Option<UpdateError> = None;
    for endpoint in endpoints {
        match fetch_one(client, endpoint).await {
            Ok(manifest) => return Ok(manifest),
            Err(err) => {
                log::debug!("update endpoint {endpoint} failed: {err}");
                if endpoint == RELEASES {
                    if let Some(platform) = Platform::current() {
                        return fallback(client, platform).await.map_err(|fallback| {
                            UpdateError::MalformedManifest(format!(
                                "GitHub API: {err}, Atom: {fallback}"
                            ))
                        });
                    }
                }
                last_err = Some(err);
            }
        }
    }
    Err(last_err
        .unwrap_or_else(|| UpdateError::MalformedManifest("no endpoints configured".into())))
}

pub(crate) const RELEASES: &str = "https://api.github.com/repos/qiphon/sidex/releases?per_page=100";

#[derive(Deserialize)]
struct GithubRelease {
    tag_name: String,
    draft: bool,
    published_at: Option<String>,
    assets: Vec<GithubAsset>,
}

#[derive(Deserialize)]
struct GithubAsset {
    name: String,
    size: u64,
    browser_download_url: String,
    digest: Option<String>,
}

pub(crate) fn asset_name(platform: Platform, version: &str) -> Option<String> {
    Some(match platform {
        Platform::DarwinX64 | Platform::DarwinArm64 => "SideX.app.tar.gz".to_owned(),
        Platform::WindowsX64 => format!("SideX_{version}_x64-setup.exe"),
        Platform::WindowsArm64 => format!("SideX_{version}_arm64-setup.exe"),
        Platform::LinuxX64 => format!("SideX_{version}_amd64.AppImage"),
        Platform::LinuxArm64 => return None,
    })
}

pub(crate) fn newer_build(candidate: &str, current: &str, installed: Option<u64>) -> bool {
    let (Ok(c), Ok(cur)) = (
        semver::Version::parse(candidate),
        semver::Version::parse(current),
    ) else {
        return false;
    };
    if (c.major, c.minor, c.patch) == (cur.major, cur.minor, cur.patch) {
        if let Some(next) = c
            .pre
            .as_str()
            .strip_prefix("preview.")
            .and_then(|s| s.parse::<u64>().ok())
        {
            if let Some(run) = installed {
                return next > run;
            }
        }
    }
    c > cur
}

fn feed_versions(xml: &str) -> impl Iterator<Item = &str> {
    xml.split("<entry>").skip(1).filter_map(|entry| {
        let (entry, _) = entry.split_once("</entry>")?;
        let (_, tag) =
            entry.split_once(r#"href="https://github.com/qiphon/sidex/releases/tag/v"#)?;
        let (version, _) = tag.split_once('"')?;
        semver::Version::parse(version).ok()?;
        Some(version)
    })
}

async fn fallback(client: &reqwest::Client, platform: Platform) -> UpdateResult<ReleaseManifest> {
    let timeout = std::time::Duration::from_secs(12);
    let xml = client
        .get("https://github.com/qiphon/sidex/releases.atom")
        .timeout(timeout)
        .send()
        .await?
        .error_for_status()?
        .text()
        .await?;
    for version in feed_versions(&xml).take(5) {
        let Some(name) = asset_name(platform, version) else {
            break;
        };
        let url = format!("https://github.com/qiphon/sidex/releases/download/v{version}/{name}");
        let mut complete = true;
        for file in [url.clone(), format!("{url}.sig")] {
            let response = client.head(file).timeout(timeout).send().await?;
            if response.status() == reqwest::StatusCode::NOT_FOUND {
                complete = false;
                break;
            }
            response.error_for_status()?;
        }
        if complete {
            let release = PlatformRelease {
                url,
                signature: None,
                sha256: None,
                size: None,
            };
            return Ok(ReleaseManifest {
                version: version.into(),
                pub_date: None,
                notes: None,
                platforms: HashMap::from([(platform.as_str().into(), release)]),
            });
        }
    }
    Err(UpdateError::MalformedManifest(
        "备用源未找到完整的签名更新包".into(),
    ))
}

fn github_manifest(bytes: &[u8], platform: Platform) -> UpdateResult<ReleaseManifest> {
    let mut releases: Vec<GithubRelease> =
        serde_json::from_slice(bytes).map_err(|e| UpdateError::MalformedManifest(e.to_string()))?;
    releases.sort_by(|a, b| b.published_at.cmp(&a.published_at));
    for release in releases {
        if release.draft || release.published_at.is_none() {
            continue;
        }
        let Some(version) = release.tag_name.strip_prefix('v') else {
            continue;
        };
        if semver::Version::parse(version).is_err() {
            continue;
        }
        let Some(name) = asset_name(platform, version) else {
            continue;
        };
        let prefix = format!("https://github.com/qiphon/sidex/releases/download/v{version}/");
        let find = |file: &str| {
            release.assets.iter().find(|a| {
                a.size > 0 && a.name == file && a.browser_download_url == format!("{prefix}{file}")
            })
        };
        let Some(asset) = find(&name) else { continue };
        if find(&format!("{name}.sig")).is_none() {
            continue;
        }
        let entry = PlatformRelease {
            url: asset.browser_download_url.clone(),
            signature: None,
            sha256: asset
                .digest
                .as_deref()
                .and_then(|s| s.strip_prefix("sha256:"))
                .map(str::to_owned),
            size: Some(asset.size),
        };
        return Ok(ReleaseManifest {
            version: version.into(),
            pub_date: release.published_at,
            notes: None,
            platforms: HashMap::from([(platform.as_str().into(), entry)]),
        });
    }
    Ok(ReleaseManifest {
        version: "0.0.0".into(),
        pub_date: None,
        notes: None,
        platforms: HashMap::new(),
    })
}

async fn fetch_one(client: &reqwest::Client, endpoint: &str) -> UpdateResult<ReleaseManifest> {
    let response = client
        .get(endpoint)
        .timeout(std::time::Duration::from_secs(12))
        .send()
        .await?
        .error_for_status()?;

    // 204 No Content (or an empty body) is the server's way of saying "no
    // release published yet" — that's a normal no-update condition, not a
    // malformed manifest.
    if response.status() == reqwest::StatusCode::NO_CONTENT {
        return Ok(ReleaseManifest {
            version: "0.0.0".to_string(),
            pub_date: None,
            notes: None,
            platforms: std::collections::HashMap::new(),
        });
    }

    let bytes = response.bytes().await?;
    if bytes.is_empty() {
        return Ok(ReleaseManifest {
            version: "0.0.0".to_string(),
            pub_date: None,
            notes: None,
            platforms: std::collections::HashMap::new(),
        });
    }
    if endpoint == RELEASES {
        if let Some(platform) = Platform::current() {
            return github_manifest(&bytes, platform);
        }
    }
    serde_json::from_slice::<ReleaseManifest>(&bytes)
        .map_err(|e| UpdateError::MalformedManifest(e.to_string()))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn is_newer_compares_semver() {
        assert!(is_newer("1.2.4", "1.2.3"));
        assert!(!is_newer("1.2.3", "1.2.3"));
        assert!(!is_newer("1.2.2", "1.2.3"));
    }

    #[test]
    fn manifest_accepts_both_key_styles() {
        let manifest: ReleaseManifest = serde_json::from_value(serde_json::json!({
            "version": "0.2.0",
            "platforms": {
                "darwin-aarch64": { "url": "https://x/a", "sha256": "abc" }
            }
        }))
        .unwrap();
        let release = manifest.release_for(Platform::DarwinArm64).unwrap();
        assert_eq!(release.sha256.as_deref(), Some("abc"));
    }
}

#[cfg(test)]
mod github_tests {
    use super::*;

    #[test]
    fn latest_signed_platform_asset_ignores_drafts_and_incomplete_uploads() {
        let release = |n, draft, file: &str| {
            let tag = format!("v0.1.5-preview.{n}");
            let url = format!("https://github.com/qiphon/sidex/releases/download/{tag}/{file}");
            serde_json::json!({"tag_name": tag, "draft": draft, "published_at": format!("2026-12-{n:02}T00:00:00Z"),
                "assets": [{"name":file,"size":20,"browser_download_url":url},
                {"name":format!("{file}.sig"),"size":5,"browser_download_url":format!("{url}.sig")}]})
        };
        let mut partial = release(11, false, "SideX.app.tar.gz");
        partial["assets"][1]["size"] = 0.into();
        let data = serde_json::json!([
            release(12, true, "SideX.app.tar.gz"),
            partial,
            release(9, false, "SideX.app.tar.gz"),
            release(10, false, "SideX.app.tar.gz"),
            release(13, false, "SideX_0.1.5-preview.13_arm64-setup.exe"),
            release(14, false, "SideX_0.1.5-preview.14_amd64.AppImage")
        ]);
        let bytes = serde_json::to_vec(&data).unwrap();
        for (platform, expected) in [
            (Platform::DarwinArm64, 10),
            (Platform::DarwinX64, 10),
            (Platform::WindowsArm64, 13),
            (Platform::LinuxX64, 14),
        ] {
            let m = github_manifest(&bytes, platform).unwrap();
            assert_eq!(m.version, format!("0.1.5-preview.{expected}"));
            assert!(m.release_for(platform).is_some());
        }
        assert!(github_manifest(&bytes, Platform::WindowsX64)
            .unwrap()
            .platforms
            .is_empty());
    }
}

#[cfg(test)]
mod recovery_tests {
    use super::*;

    #[test]
    fn github_preview_uses_build_without_downgrading() {
        assert!(newer_build("0.1.5-preview.241", "0.1.5", Some(240)));
        assert!(!newer_build("0.1.5-preview.239", "0.1.5", Some(240)));
        assert!(!newer_build("0.1.4-preview.242", "0.1.5", Some(240)));
        assert!(!newer_build("0.1.5-preview.241", "0.1.5-preview.242", None));
    }

    #[test]
    fn fallback_only_uses_this_repository() {
        let xml = r#"<entry><link href="https://github.com/qiphon/sidex/releases/tag/v1.2.3-preview.5"/></entry>"#;
        assert_eq!(feed_versions(xml).next(), Some("1.2.3-preview.5"));
        assert!(feed_versions(&xml.replace("qiphon", "other"))
            .next()
            .is_none());
        assert!(feed_versions(&xml.replace("1.2.3", "../other"))
            .next()
            .is_none());
    }
}

//! Signed installers from the SideX Release workflow, independent of publication.
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::time::Duration;

use ed25519_dalek::VerifyingKey;
use serde_json::Value;

use crate::{
    manifest::PlatformRelease, signature, Platform, ReleaseManifest, UpdateError, UpdateResult,
};

const REPOSITORY_ID: u64 = 1_211_216_988;
const MAX_ARCHIVE: u64 = 2 * 1024 * 1024 * 1024;

struct Artifact<'a> {
    id: u64,
    run_number: u64,
    attempt: u64,
    sha: &'a str,
    digest: &'a str,
    size: u64,
}

fn select<'a>(runs: &'a Value, artifacts: &'a Value, platform: Platform) -> Option<Artifact<'a>> {
    let target = match platform {
        // Only the universal macOS job includes the signed updater archive.
        Platform::DarwinArm64 | Platform::DarwinX64 => "macos-universal",
        Platform::WindowsX64 => "windows-x64",
        Platform::WindowsArm64 => "windows-arm64",
        Platform::LinuxX64 => "linux-x64",
        Platform::LinuxArm64 => return None,
    };
    let runs = runs["workflow_runs"].as_array()?;
    artifacts["artifacts"]
        .as_array()?
        .iter()
        .filter_map(|a| {
            let source = &a["workflow_run"];
            let id = source["id"].as_u64()?;
            let run = runs.iter().find(|r| r["id"] == id)?;
            let sha = run["head_sha"].as_str()?;
            // A different platform can fail after this one has uploaded successfully.
            if run["event"] != "push"
                || run["path"] != ".github/workflows/release.yml"
                || run["head_branch"] != "fix-vue"
                || source["head_branch"] != "fix-vue"
                || !matches!(run["conclusion"].as_str(), Some("success" | "failure"))
                || source["repository_id"] != REPOSITORY_ID
                || source["head_repository_id"] != REPOSITORY_ID
                || sha.len() != 40
                || !sha.bytes().all(|b| b.is_ascii_hexdigit())
                || source["head_sha"] != sha
                || a["expired"] != false
            {
                return None;
            }
            let attempt = a["name"]
                .as_str()?
                .strip_prefix(&format!("sidex-{target}-{sha}-"))?
                .parse::<u64>()
                .ok()?;
            let digest = a["digest"].as_str()?.strip_prefix("sha256:")?;
            let size = a["size_in_bytes"].as_u64()?;
            if !(1..=run["run_attempt"].as_u64()?).contains(&attempt)
                || !(1..=MAX_ARCHIVE).contains(&size)
                || digest.len() != 64
                || !digest.bytes().all(|b| b.is_ascii_hexdigit())
            {
                return None;
            }
            Some(Artifact {
                id: a["id"].as_u64()?,
                run_number: run["run_number"].as_u64()?,
                attempt,
                sha,
                digest,
                size,
            })
        })
        .max_by_key(|a| (a.run_number, a.attempt, a.id))
}

fn invalid(reason: impl ToString) -> UpdateError {
    UpdateError::MalformedManifest(format!("GitHub Actions: {}", reason.to_string()))
}

async fn get(client: &reqwest::Client, url: &str) -> UpdateResult<Value> {
    let body = client
        .get(url)
        .timeout(Duration::from_secs(30))
        .send()
        .await?
        .error_for_status()?
        .bytes()
        .await?;
    serde_json::from_slice(&body).map_err(invalid)
}

pub(crate) async fn fetch(
    client: &reqwest::Client,
    platform: Platform,
) -> UpdateResult<Option<ReleaseManifest>> {
    let runs = get(client, "https://api.github.com/repos/qiphon/sidex/actions/runs?branch=fix-vue&event=push&per_page=100").await?;
    let artifacts = get(
        client,
        "https://api.github.com/repos/qiphon/sidex/actions/artifacts?per_page=100",
    )
    .await?;
    if !runs["workflow_runs"].is_array() || !artifacts["artifacts"].is_array() {
        return Err(invalid("missing runs or artifacts"));
    }
    let Some(artifact) = select(&runs, &artifacts, platform) else {
        return Ok(None);
    };
    // Mirror scripts/release-version.mjs using the base at the exact build SHA.
    let config = get(
        client,
        &format!(
            "https://raw.githubusercontent.com/qiphon/sidex/{}/src-tauri/tauri.conf.json",
            artifact.sha
        ),
    )
    .await?;
    let base = semver::Version::parse(
        config["version"]
            .as_str()
            .ok_or_else(|| invalid("missing version"))?,
    )
    .map_err(invalid)?;
    if !base.pre.is_empty() || !base.build.is_empty() {
        return Err(invalid("expected a stable base version"));
    }
    let release = PlatformRelease {
        // Public artifact transport only. GitHub supplies the digest separately.
        url: format!(
            "https://nightly.link/qiphon/sidex/actions/artifacts/{}.zip",
            artifact.id
        ),
        sha256: Some(artifact.digest.to_owned()),
        signature: None,
        size: Some(artifact.size),
    };
    Ok(Some(ReleaseManifest {
        version: format!("{base}-preview.{}", artifact.run_number),
        platforms: [(platform.as_str().to_owned(), release)].into(),
        notes: None,
        pub_date: None,
    }))
}

// Never extract arbitrary archive paths. Only read the expected installer and signature.
pub(crate) fn unpack(
    path: &Path,
    name: &str,
    key: &VerifyingKey,
) -> UpdateResult<(PathBuf, String)> {
    let mut archive = zip::ZipArchive::new(std::fs::File::open(path)?).map_err(invalid)?;
    let mut sig = String::new();
    archive
        .by_name(&format!("{name}.sig"))
        .map_err(invalid)?
        .take(16385)
        .read_to_string(&mut sig)?;
    if sig.len() > 16384 {
        return Err(invalid("oversized signature"));
    }
    let entry = archive.by_name(name).map_err(invalid)?;
    let size = entry.size();
    if !(1..=1024 * 1024 * 1024).contains(&size) {
        return Err(invalid("invalid installer size"));
    }
    let mut payload = Vec::new();
    entry.take(size + 1).read_to_end(&mut payload)?;
    if payload.len() as u64 != size {
        return Err(invalid("installer size mismatch"));
    }
    signature::verify(key, &sig, &payload)?;
    let destination = path.with_file_name(name);
    let mut tmp = tempfile::NamedTempFile::new_in(
        path.parent()
            .ok_or_else(|| invalid("missing cache directory"))?,
    )?;
    tmp.write_all(&payload)?;
    tmp.as_file().sync_all()?;
    tmp.persist(&destination).map_err(|e| e.error)?;
    Ok((destination, sig))
}

#[cfg(test)]
mod tests {
    use super::*;
    use base64::{engine::general_purpose::STANDARD, Engine};
    use ed25519_dalek::{Signer, SigningKey};
    use serde_json::json;
    use std::io::Write;

    #[test]
    fn selects_latest_valid_attempt_even_if_another_platform_failed() {
        let sha = "a".repeat(40);
        let runs = json!({"workflow_runs": [{
            "id": 42, "head_sha": sha, "head_branch": "fix-vue", "event": "push",
            "path": ".github/workflows/release.yml", "run_number": 250,
            "run_attempt": 3, "conclusion": "failure"
        }]});
        let artifact = json!({
            "id": 7, "name": format!("sidex-windows-x64-{sha}-1"),
            "size_in_bytes": 123, "expired": false, "digest": format!("sha256:{}", "b".repeat(64)),
            "workflow_run": {
                "id": 42, "head_sha": sha, "head_branch": "fix-vue",
                "repository_id": 1211216988, "head_repository_id": 1211216988
            }
        });
        let mut second = artifact.clone();
        second["name"] = json!(format!("sidex-windows-x64-{sha}-2"));
        second["id"] = json!(8);
        let artifacts = json!({"artifacts":[second,artifact]});
        let found = select(&runs, &artifacts, Platform::WindowsX64).unwrap();
        assert_eq!((found.id, found.run_number), (8, 250));
        assert!(select(&runs, &artifacts, Platform::WindowsArm64).is_none());
        for (key, value) in [
            ("head_branch", "main"),
            ("event", "pull_request"),
            ("path", "other.yml"),
            ("conclusion", "cancelled"),
            ("head_sha", "foo"),
        ] {
            let mut invalid = runs.clone();
            invalid["workflow_runs"][0][key] = json!(value);
            assert!(select(&invalid, &artifacts, Platform::WindowsX64).is_none());
        }
        for (field, value) in [
            ("/expired", json!(true)),
            ("/digest", json!("sha256:123")),
            ("/workflow_run/head_repository_id", json!(99)),
            ("/workflow_run/head_sha", json!("b".repeat(40))),
            ("/size_in_bytes", json!(0)),
        ] {
            let mut invalid = artifact.clone();
            *invalid.pointer_mut(field).unwrap() = value;
            assert!(select(&runs, &json!({"artifacts":[invalid]}), Platform::WindowsX64).is_none());
        }
        for (platform, name) in [
            (Platform::DarwinArm64, "macos-universal"),
            (Platform::DarwinX64, "macos-universal"),
            (Platform::LinuxX64, "linux-x64"),
            (Platform::WindowsArm64, "windows-arm64"),
        ] {
            let mut other = artifact.clone();
            other["name"] = json!(format!("sidex-{name}-{sha}-1"));
            assert!(select(&runs, &json!({"artifacts":[other]}), platform).is_some());
        }
    }

    #[test]
    fn stages_only_the_exact_signed_installer() {
        let key = SigningKey::from_bytes(&[8; 32]);
        let mut sig = b"Ed12345678".to_vec();
        sig.extend(key.sign(b"package").to_bytes());
        let signature = STANDARD.encode(sig);
        let name = "SideX_0.1.5-preview.250_x64-setup.exe";
        for (entry, content, valid) in [
            (name, "package", true),
            (name, "corrupt", false),
            ("../package.exe", "package", false),
        ] {
            let dir = tempfile::tempdir().unwrap();
            let path = dir.path().join("artifact.zip");
            let mut zip = zip::ZipWriter::new(std::fs::File::create(&path).unwrap());
            for (file, data) in [
                (entry.to_string(), content),
                (format!("{name}.sig"), signature.as_str()),
            ] {
                zip.start_file(file, zip::write::SimpleFileOptions::default())
                    .unwrap();
                zip.write_all(data.as_bytes()).unwrap();
            }
            zip.finish().unwrap();
            let result = unpack(&path, name, &key.verifying_key());
            assert_eq!(result.is_ok(), valid, "{result:?}");
            if valid {
                let (file, sig) = result.unwrap();
                assert_eq!(std::fs::read(file).unwrap(), b"package");
                assert_eq!(sig, signature);
            } else {
                assert!(!dir.path().join(name).exists());
            }
        }
    }
}

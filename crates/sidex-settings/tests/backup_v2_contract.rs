//! V2 acceptance tests. All sources are synthetic, isolated under a temporary root.
//! No cloud account, credential store, extension host or shell is used.
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use sidex_settings::backup::{runtime::{BackupRuntime, Vault}, snapshot::{merge_restore, snapshot_digest, BackupPolicy}};
use std::{fs, path::PathBuf};

struct NoVault;
impl Vault for NoVault {
    fn get(&self, _: &str) -> Result<Option<String>, String> { Err("no credentials in fixture".into()) }
    fn set(&self, _: &str, _: &str) -> Result<(), String> { Err("no credentials in fixture".into()) }
    fn delete(&self, _: &str) -> Result<(), String> { Ok(()) }
}

struct Fixture(PathBuf);
impl Fixture {
    fn new() -> Self {
        let root = std::env::temp_dir().join(format!("sidex-backup-v2-{}", rand::random::<u128>()));
        fs::create_dir(&root).unwrap();
        let fixture = Self(root);
        // Explicitly opt this synthetic device into V2; V1 callers retain their contract.
        fixture.json("backup/state.json", json!({"schemaVersion":2,"categories":["settings","keybindings","snippets","extensions","extensionStorage","profiles","mcp","hooks","models","agents","rules","skills","workspaces","layout"],"extensionStorageAllowlist":{"sample.formatter":{"preferences.json":["indent","lastLanguage"]}}}));
        fixture
    }
    fn bytes(&self, path: &str, content: &[u8]) {
        let file = self.0.join(path);
        fs::create_dir_all(file.parent().unwrap()).unwrap();
        fs::write(file, content).unwrap();
    }
    fn json(&self, path: &str, value: Value) { self.bytes(path, &serde_json::to_vec(&value).unwrap()); }
    fn settings(&self, value: Value) { self.json("UserData/User/settings.json", value); }
    fn snapshot(&self) -> Value {
        BackupRuntime::new(self.0.clone(), Box::new(NoVault)).portable_snapshot().unwrap()
    }
}
impl Drop for Fixture { fn drop(&mut self) { let _ = fs::remove_dir_all(&self.0); } }

fn empty_v2() -> Value {
    json!({"schema_version":2,"profile":{},"settings":{},"keybindings":[],"extensions":[],"snippets":{},"profiles":[],"mcp":[],"hooks":[],"models":{},"rules":{},"skills":{},"workspaces":[],"layout":{},"extensionStorage":{},"files":[]})
}

fn merge(local: &Value, remote: &Value) -> Value {
    merge_restore(local, remote, &BackupPolicy::default()).expect("valid V2 must be restorable")
}

#[test]
fn capture_safe_editor_terminal_and_extension_preferences() {
    let f = Fixture::new();
    f.settings(json!({"editor.fontFamily":"monospace","editor.cursorStyle":"line","terminal.integrated.fontSize":15,"terminal.integrated.scrollback":10000,"[typescript]":{"editor.defaultFormatter":"sample.formatter"},"sample.formatter.printWidth":100}));
    let s = f.snapshot();
    assert_eq!(s["schema_version"], 2);
    assert_eq!(s["settings"]["editor.fontFamily"], "monospace");
    assert_eq!(s["settings"]["terminal.integrated.fontSize"], 15);
    assert_eq!(s["settings"]["terminal.integrated.scrollback"], 10000);
    assert_eq!(s["settings"]["[typescript]"]["editor.defaultFormatter"], "sample.formatter");
    assert_eq!(s["settings"]["sample.formatter.printWidth"], 100);
}

#[test]
fn capture_model_agent_and_rules_preferences_without_credentials() {
    let f = Fixture::new();
    f.settings(json!({"sidex.models.custom":[{"id":"local/model","name":"Local Model"}],"sidex.models.enabled":["local/model"],"sidex.agents.defaultApproach":"balanced","sidex.agents.maxTabCount":5,"sidex.rules.includeThirdParty":false,"sidex.models.apiKey":"fixture-secret-not-real"}));
    let s = f.snapshot();
    assert_eq!(s["settings"]["sidex.models.custom"][0]["id"], "local/model");
    assert_eq!(s["settings"]["sidex.models.enabled"], json!(["local/model"]));
    assert_eq!(s["settings"]["sidex.agents.maxTabCount"], 5);
    assert_eq!(s["settings"]["sidex.rules.includeThirdParty"], false);
    assert!(s["settings"].get("sidex.models.apiKey").is_none());
    assert!(!s.to_string().contains("fixture-secret-not-real"));
}

#[test]
fn capture_contextual_keybindings_and_snippets() {
    let f = Fixture::new();
    let binding = json!({"key":"ctrl+shift+f","command":"editor.action.formatDocument","when":"editorTextFocus"});
    f.json("UserData/User/keybindings.json", json!([binding.clone()]));
    let snippet = json!({"Log":{"prefix":"log","body":["console.log($1)"]}});
    f.json("UserData/User/snippets/typescript.json", snippet.clone());
    let s = f.snapshot();
    assert_eq!(s["keybindings"], json!([binding]));
    assert_eq!(s["snippets"]["typescript.json"], snippet);
}

#[test]
fn capture_extension_inventory_and_binary_file_manifest() {
    let f = Fixture::new();
    f.json("extensions/sample.formatter/package.json", json!({"publisher":"sample","name":"formatter","version":"2.1.0","engines":{"vscode":"*"}}));
    let asset = [0_u8, 1, 127, 255];
    f.bytes("extensions/sample.formatter/assets/icon.bin", &asset);
    let s = f.snapshot();
    let extensions = s["extensions"].as_array().expect("extension inventory");
    let item = extensions.iter().find(|e| e["id"] == "sample.formatter").expect("installed extension included");
    assert_eq!(item["version"], "2.1.0");
    let entries = s["files"].as_array().expect("content-addressed file manifest");
    let file = entries.iter().find(|e| e["category"] == "extensions" && e["path"] == "sample.formatter/assets/icon.bin").expect("binary asset in manifest");
    assert_eq!(file["size"], asset.len());
    assert_eq!(file["sha256"], format!("{:x}", Sha256::digest(asset)));
}

#[test]
fn capture_non_secret_extension_storage() {
    let f = Fixture::new();
    f.json("data/User/globalStorage/sample.formatter/preferences.json", json!({"indent":2,"lastLanguage":"typescript","apiKey":"fixture-private-not-real"}));
    let s = f.snapshot();
    assert_eq!(s["extensionStorage"]["sample.formatter"]["preferences.json"]["indent"], 2);
    assert!(!s.to_string().contains("fixture-private-not-real"));
}

#[test]
fn capture_mcp_and_hooks_as_inert_definitions() {
    let f = Fixture::new();
    f.json("mcp-servers.json",json!([{"name":"documentation","transport":"http","command":"","args":[],"url":"https://example.invalid/docs","env":{"API_KEY":"fixture-private-not-real"}}]));
    f.json("hooks.json",json!({"hooks":[{"name":"review","event":"after_file_edit","matchers":null,"action":{"type":"inject_message","content":"Review changes"},"enabled":true}]}));
    let s = f.snapshot();
    assert_eq!(s["mcp"][0]["name"], "documentation");
    assert_eq!(s["mcp"][0]["url"], "https://example.invalid/docs");
    assert!(!s.to_string().contains("fixture-private-not-real"));
    assert_eq!(s["hooks"][0]["name"], "review");
    assert_eq!(s["hooks"][0]["action"]["type"], "inject_message");
}

#[test]
fn capture_rules_skills_and_profile_files() {
    let f = Fixture::new();
    f.bytes("rules/style.md", b"# Formatting\nUse clear names.\n");
    f.bytes("skills/review/SKILL.md", b"# Review\nSummarize changes.\n");
    f.json("UserData/profiles.json", json!([{"name":"Work","location":{"scheme":"vscode-userdata","path":"/User/profiles/work"}}]));
    f.json("UserData/User/profiles/work/settings.json", json!({"editor.fontSize":17}));
    let s = f.snapshot();
    assert_eq!(s["rules"]["style.md"], "# Formatting\nUse clear names.\n");
    assert_eq!(s["skills"]["review/SKILL.md"], "# Review\nSummarize changes.\n");
    let profiles = s["profiles"].as_array().expect("profiles");
    let profile = profiles.iter().find(|p| p["id"] == "work").expect("non-default profile included");
    assert_eq!(profile["name"], "Work");
    assert_eq!(profile["settings"]["editor.fontSize"],17);
}

#[test]
fn extension_content_change_invalidates_snapshot_digest_but_not_cache() {
    let f = Fixture::new();
    f.json("extensions/sample.formatter/package.json", json!({"publisher":"sample","name":"formatter","version":"1.0.0"}));
    f.bytes("extensions/sample.formatter/icon.bin", b"one");
    let first = snapshot_digest(&f.snapshot()).unwrap();
    f.bytes("extensions/sample.formatter/icon.bin", b"two");
    let second = snapshot_digest(&f.snapshot()).unwrap();
    assert_ne!(first, second, "file-content changes must trigger automatic backup");
    f.bytes("backup/cache/temporary.bin", b"transient");
    assert_eq!(second, snapshot_digest(&f.snapshot()).unwrap());
}

#[test]
fn restore_settings_and_preserve_local_credentials_and_unrelated_preferences() {
    let mut remote = empty_v2();
    remote["settings"] = json!({"editor.fontFamily":"monospace","terminal.integrated.fontSize":15,"sample.formatter.printWidth":100,"sidex.agents.maxTabCount":5});
    let local = json!({"settings":{"editor.fontFamily":"old","editor.fontSize":12,"sidex.models.apiKey":"fixture-local-only"}});
    let result = merge(&local, &remote);
    assert_eq!(result["settings"]["editor.fontFamily"], "monospace");
    assert_eq!(result["settings"]["terminal.integrated.fontSize"], 15);
    assert_eq!(result["settings"]["sample.formatter.printWidth"], 100);
    assert_eq!(result["settings"]["editor.fontSize"], 12);
    assert_eq!(result["settings"]["sidex.models.apiKey"], "fixture-local-only");
}

#[test]
fn restore_plugins_versions_and_extension_preferences_without_implicit_activation() {
    let mut remote = empty_v2();
    remote["extensions"] = json!([{"id":"sample.formatter","version":"2.1.0","enabled":true}]);
    remote["extensionStorage"] = json!({"sample.formatter":{"preferences.json":{"indent":2}}});
    let result = merge(&json!({"extensions":[],"extensionStorage":{}}), &remote);
    assert_eq!(result["extensions"][0]["version"], "2.1.0");
    assert_eq!(result["extensions"][0]["enabled"], false);
    assert_eq!(result["extensions"][0]["requiresReview"], true);
    assert_eq!(result["extensionStorage"]["sample.formatter"]["preferences.json"]["indent"],2);
}

#[test]
fn restore_mcp_hooks_rules_and_skills_without_running_them() {
    let mut remote = empty_v2();
    remote["mcp"] = json!([{"name":"documentation","transport":"http","command":"","args":[],"url":"https://example.invalid/docs"}]);
    remote["hooks"] = json!([{"name":"review","event":"after_file_edit","matchers":null,"action":{"type":"inject_message","content":"Review changes"},"enabled":true}]);
    remote["rules"] = json!({"style.md":"Use clear names"});
    remote["skills"] = json!({"review/SKILL.md":"Summarize changes"});
    let result = merge(&json!({}), &remote);
    assert_eq!(result["mcp"][0]["requiresReview"], true);
    assert_eq!(result["hooks"][0]["enabled"], false);
    assert_eq!(result["hooks"][0]["requiresReview"], true);
    assert_eq!(result["rules"]["style.md"], "Use clear names");
    assert_eq!(result["skills"]["review/SKILL.md"], "Summarize changes");
    assert_eq!(result["reviewRequired"], json!(["mcp","hooks","rules","skills"]));
}

#[test]
fn restore_complete_keybindings_snippets_and_profiles_preserving_conflicts() {
    let mut remote = empty_v2();
    remote["keybindings"] = json!([{"key":"ctrl+s","command":"editor.action.formatDocument","when":"editorTextFocus"},{"key":"ctrl+shift+f","command":"editor.action.formatDocument","when":"editorTextFocus"}]);
    remote["snippets"] = json!({"typescript.json":{"Log":{"prefix":"log","body":"console.log($1)"}}});
    remote["profiles"] = json!([{"id":"work","name":"Work","settings":{"editor.fontSize":16},"keybindings":[],"snippets":{}}]);
    let local = json!({"keybindings":[{"key":"ctrl+s","command":"workbench.action.files.save"}],"snippets":{"existing.json":{}},"profiles":[]});
    let result = merge(&local, &remote);
    assert_eq!(result["keybindings"][0]["command"], "workbench.action.files.save");
    assert_eq!(result["keybindings"][1]["when"], "editorTextFocus");
    assert!(result["snippets"].get("existing.json").is_some());
    assert_eq!(result["snippets"]["typescript.json"]["Log"]["prefix"], "log");
    assert_eq!(result["profiles"][0]["settings"]["editor.fontSize"], 16);
}

#[test]
fn restore_workspace_requires_mapping_and_layout_is_portable() {
    let mut remote = empty_v2();
    remote["workspaces"] = json!([{"id":"project-a","name":"Project A","settings":{"editor.tabSize":4},"rules":{"style.md":"Use clear names"},"skills":{}}]);
    remote["layout"] = json!({"sideBarPosition":"right","panelPosition":"bottom","activityBarVisible":true});
    let local = json!({"workspaces":[],"layout":{"windowWidth":1100}});
    let result = merge(&local, &remote);
    assert_eq!(result["workspaces"][0]["requiresMapping"], true);
    assert_eq!(result["workspaces"][0]["settings"]["editor.tabSize"],4);
    assert_eq!(result["layout"]["sideBarPosition"], "right");
    assert_eq!(result["layout"]["windowWidth"],1100);
}

#[test]
fn invalid_v2_manifest_and_credential_fields_are_rejected() {
    let mut remote = empty_v2();
    remote["settings"]["sidex.models.apiKey"] = json!("fixture-private-not-real");
    assert!(merge_restore(&json!({}), &remote, &BackupPolicy::default()).is_err());
    assert!(merge_restore(&json!({}), &json!({"schema_version":2}), &BackupPolicy::default()).is_err());
}

#[test]
fn restore_ai_model_metadata_without_restoring_provider_credentials() {
    let mut remote = empty_v2();
    remote["models"] = json!({"providers":[{"id":"local","baseUrl":"https://example.invalid/v1"}]});
    remote["settings"] = json!({"sidex.models.custom":[{"id":"local/model","name":"Local Model"}],"sidex.models.enabled":["local/model"],"sidex.agents.maxTabCount":5});
    let local = json!({"settings":{"sidex.models.apiKey":"fixture-local-only"},"models":{"providers":[{"id":"other","baseUrl":"https://example.invalid/other"}]}});
    let result = merge(&local, &remote);
    assert_eq!(result["settings"]["sidex.models.enabled"], json!(["local/model"]));
    assert_eq!(result["settings"]["sidex.agents.maxTabCount"], 5);
    assert_eq!(result["settings"]["sidex.models.apiKey"], "fixture-local-only");
    let providers = result["models"]["providers"].as_array().unwrap();
    assert!(providers.iter().any(|p| p["id"] == "local" && p["baseUrl"] == "https://example.invalid/v1"));
    assert!(providers.iter().any(|p| p["id"] == "other"));
}

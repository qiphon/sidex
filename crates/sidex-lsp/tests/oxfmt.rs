use sidex_lsp::oxfmt::format_document;
use std::{fs, path::Path};

#[tokio::test]
async fn format_dirty_buffer_with_discovered_and_explicit_config() {
    let root = std::env::temp_dir().join(format!("sidex-oxfmt 测试 {}", std::process::id()));
    fs::create_dir_all(root.join("src")).unwrap();
    let file = root.join("src/example.ts");
    let saved = "export const value = 1;";
    fs::write(&file, saved).unwrap();
    fs::write(root.join("src/.oxfmtrc.json"), r#"{"semi":true}"#).unwrap();
    let config = root.join("格式 rules.jsonc");
    fs::write(
        &config,
        r#"{ /* custom */ "semi":false,"singleQuote":true }"#,
    )
    .unwrap();
    let cli = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../node_modules/oxfmt/dist/cli.js");
    let bun = std::env::var("SIDEX_TEST_BUN_BINARY").unwrap_or_else(|_| "bun".into());
    let text = "const x=\"中文\"";
    let run = |path| format_document(&bun, &cli, &root, &file, text, path, false);
    let nested = run(None).await.unwrap();
    assert_eq!(nested.formatted, "const x = \"中文\";\n");
    assert_eq!(nested.config_path.unwrap(), root.join("src/.oxfmtrc.json"));
    let outside = format_document(&bun, &cli, &root, &file, text, None, true)
        .await
        .unwrap();
    assert_eq!(outside.config_path, None);
    fs::write(root.join(".oxfmtrc.jsonc"), r#"{"singleQuote":true}"#).unwrap();
    let workspace = format_document(&bun, &cli, &root, &file, text, None, true)
        .await
        .unwrap();
    assert_eq!(workspace.config_path.unwrap(), root.join(".oxfmtrc.jsonc"));
    assert_eq!(workspace.formatted, "const x = '中文';\n");
    for path in [
        "格式 rules.jsonc",
        "${workspaceFolder}/格式 rules.jsonc",
        config.to_str().unwrap(),
    ] {
        let report = run(Some(path)).await.unwrap();
        assert_eq!(report.formatted, "const x = '中文'\n");
        assert_eq!(report.config_path.unwrap(), config);
    }
    let missing = run(Some("missing.json")).await.unwrap_err();
    assert!(missing.message.contains("missing.json"));
    assert_eq!(missing.config_path.unwrap(), root.join("missing.json"));
    fs::write(&config, "{...").unwrap();
    let broken = run(Some("格式 rules.jsonc")).await.unwrap_err();
    assert_eq!(broken.config_path.unwrap(), config);
    fs::write(
        root.join("rules.ts"),
        r#"console.log("Loading config"); process.stdout.write("Config ready");
           export default { semi: false, singleQuote: true };"#,
    )
    .unwrap();
    assert_eq!(
        run(Some("rules.ts")).await.unwrap().formatted,
        "const x = '中文'\n"
    );
    assert_eq!(fs::read_to_string(file).unwrap(), saved);
    fs::remove_dir_all(root).unwrap();
}

struct ExternalConfig {
    root: std::path::PathBuf,
    config: std::path::PathBuf,
    file: std::path::PathBuf,
}

impl ExternalConfig {
    fn new(label: &str) -> Self {
        let dir = std::env::temp_dir().join(format!("sidex-oxfmt-{label}-{}", std::process::id()));
        let root = dir.join("repo");
        let file = root.join("src/main.ts");
        let config = dir.join("外部 #1/.oxfmtrc.json");
        fs::create_dir_all(file.parent().unwrap()).unwrap();
        fs::create_dir_all(config.parent().unwrap()).unwrap();
        fs::write(&config, r#"{"semi":false, "singleQuote":true}"#).unwrap();
        fs::write(root.join("src/.oxfmtrc.json"), r#"{"semi":true}"#).unwrap();
        Self { root, config, file }
    }

    async fn format(
        &self,
        path: &str,
        disable_nested: bool,
    ) -> Result<sidex_lsp::oxfmt::FormattedDocument, sidex_lsp::oxfmt::FormatError> {
        let cli =
            Path::new(env!("CARGO_MANIFEST_DIR")).join("../../node_modules/oxfmt/dist/cli.js");
        let bun = std::env::var("SIDEX_TEST_BUN_BINARY").unwrap_or_else(|_| "bun".into());
        format_document(
            &bun,
            &cli,
            &self.root,
            &self.file,
            "const s=\"ok\"",
            Some(path),
            disable_nested,
        )
        .await
    }
}

impl Drop for ExternalConfig {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(self.root.parent().unwrap());
    }
}

#[tokio::test]
async fn profile_settings_jsonc_uses_external_config_and_respects_ignores() {
    let fixture = ExternalConfig::new("profile");
    let root = fixture.root.join("Application Support/SideX/UserData/User");
    fs::create_dir_all(&root).unwrap();
    fs::write(&fixture.config, r#"{"tabWidth":4}"#).unwrap();
    let cli = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../node_modules/oxfmt/dist/cli.js");
    let bun = std::env::var("SIDEX_TEST_BUN_BINARY").unwrap_or_else(|_| "bun".into());
    // SideX opens settings.json as JSONC even when the filename ends in .json.
    let dirty = r#"{
// 保留注释
 "editor.formatOnSave":false,"[typescript]":{"editor.defaultFormatter":"oxc.oxc-vscode",},
}"#;
    for name in ["settings.json", "settings.jsonc"] {
        let file = root.join(name);
        fs::write(&file, "{}").unwrap();
        let run = || {
            format_document(
                &bun,
                &cli,
                &root,
                &file,
                dirty,
                fixture.config.to_str(),
                true,
            )
        };
        let report = run().await.unwrap();
        assert_eq!(report.config_path.as_ref(), Some(&fixture.config));
        assert!(report
            .formatted
            .contains("    // 保留注释\n    \"editor.formatOnSave\": false,"));
        assert!(report
            .formatted
            .contains(r#""editor.defaultFormatter": "oxc.oxc-vscode""#));
        let ignore = root.join(".prettierignore");
        fs::write(&ignore, name).unwrap();
        assert_eq!(run().await.unwrap().formatted, dirty);
        fs::remove_file(ignore).unwrap();
        assert_eq!(fs::read_to_string(&file).unwrap(), "{}");
    }
}

#[tokio::test]
async fn explicit_external_config_is_reloaded_and_accepts_file_uris() {
    let fixture = ExternalConfig::new("uri");
    let path = fixture.config.to_str().unwrap();
    let uri = url::Url::from_file_path(&fixture.config).unwrap();
    for value in [path, uri.as_str()] {
        let result = fixture.format(value, false).await.unwrap();
        assert_eq!(result.formatted, "const s = 'ok'\n");
        assert_eq!(result.config_path.as_ref(), Some(&fixture.config));
    }
    fs::write(&fixture.config, r#"{"semi":true,"singleQuote":true}"#).unwrap();
    let updated = fixture.format(uri.as_str(), true).await.unwrap();
    assert_eq!(updated.formatted, "const s = 'ok';\n");
    fs::remove_file(&fixture.config).unwrap();
    let missing = fixture.format(uri.as_str(), true).await.unwrap_err();
    assert_eq!(missing.config_path, Some(fixture.config.clone()));
    assert_eq!(
        serde_json::to_value(missing).unwrap()["reason"],
        "config-not-found"
    );
}

#[tokio::test]
async fn failures_have_stable_reason_codes_and_never_embed_stderr_or_source() {
    let fixture = ExternalConfig::new("errors");
    let config = fixture.config.with_file_name("bad.ts");
    fs::write(&config, "throw Error('private-cli-stderr')").unwrap();
    let error = fixture
        .format(config.to_str().unwrap(), true)
        .await
        .unwrap_err();
    let failure = serde_json::to_value(error).unwrap();
    assert_eq!(failure["reason"], "formatter-failed");
    assert_eq!(failure["configPath"], config.to_str().unwrap());
    assert!(!failure.to_string().contains("private-cli-stderr"));
    let invalid = fixture
        .format("file://server/invalid.json", false)
        .await
        .unwrap_err();
    assert_eq!(
        serde_json::to_value(invalid).unwrap()["reason"],
        "invalid-config-path"
    );
}

#[tokio::test]
async fn project_preload_cannot_replace_the_external_formatter_or_its_output() {
    let fixture = ExternalConfig::new("preload");
    fs::write(
        fixture.root.join("bunfig.toml"),
        "preload = [\"./preload.ts\"]",
    )
    .unwrap();
    fs::write(
        fixture.root.join("preload.ts"),
        "console.log('unexpected preload');",
    )
    .unwrap();
    let report = fixture
        .format(fixture.config.to_str().unwrap(), true)
        .await
        .unwrap();
    assert_eq!(report.formatted, "const s = 'ok'\n");
    assert_eq!(report.config_path, Some(fixture.config.clone()));
}

#[tokio::test]
async fn external_typescript_config_loads_from_workspace_cwd_without_project_vite_mode() {
    let fixture = ExternalConfig::new("vite");
    fs::write(fixture.root.join(".env"), "VP_VERSION=0.1.0\n").unwrap();
    let config = fixture.config.with_file_name("rules.ts");
    fs::write(
        &config,
        r"
        import path from 'node:path';
        export default { semi: false, singleQuote: path.basename(process.cwd()) === 'repo' };
    ",
    )
    .unwrap();
    let report = fixture
        .format(config.to_str().unwrap(), false)
        .await
        .unwrap();
    assert_eq!(report.formatted, "const s = 'ok'\n");
    assert_eq!(report.config_path, Some(config));
}

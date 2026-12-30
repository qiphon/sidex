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

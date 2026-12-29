use sidex_lsp::oxlint::OxlintSession;
use std::{fs, path::Path};
use url::Url;

#[test]
fn project_rules_and_unsaved_changes_use_the_real_linter() {
    let root = std::env::temp_dir().join(format!("sidex-oxlint 测试 {}", std::process::id()));
    fs::create_dir_all(&root).unwrap();
    let file = root.join("example.ts");
    let saved = "export const value = 1;";
    fs::write(&file, saved).unwrap();
    fs::write(
        root.join(".oxlintrc.json"),
        r#"{"rules":{"no-debugger":"error","no-unused-vars":"warn","no-console":"off"}}"#,
    )
    .unwrap();
    let cli = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../node_modules/oxlint/dist/cli.js");
    let root_uri = Url::from_directory_path(&root).unwrap();
    let uri = Url::from_file_path(&file).unwrap();
    let bun = std::env::var("SIDEX_TEST_BUN_BINARY").unwrap_or_else(|_| "bun".into());
    let mut session = OxlintSession::start(&bun, &cli, root_uri.as_str()).unwrap();
    let dirty = "/* 🔍 */ const unused = 1; debugger; console.log(42);";
    let items = session.lint(uri.as_str(), "typescript", dirty).unwrap();
    let error = items
        .iter()
        .find(|d| d["code"] == "eslint(no-debugger)")
        .unwrap();
    assert_eq!(error["severity"], 1);
    assert_eq!(
        error["range"]["start"]["character"],
        dirty
            .split("debugger")
            .next()
            .unwrap()
            .encode_utf16()
            .count()
    );
    assert!(items
        .iter()
        .any(|d| d["severity"] == 2 && d["code"] == "eslint(no-unused-vars)"));
    let fixes = session.quick_fixes(uri.as_str(), &error["range"]).unwrap();
    assert!(fixes.iter().any(|fix| {
        fix["isPreferred"] == true && fix["edit"]["changes"][uri.as_str()][0]["newText"] == ""
    }));
    assert_eq!(
        session.lint(uri.as_str(), "typescript", saved).unwrap(),
        [] as [serde_json::Value; 0]
    );
    assert_eq!(fs::read_to_string(&file).unwrap(), saved);
    session.close(uri.as_str()).unwrap();
    assert!(session.is_empty());
    drop(session);
    fs::remove_dir_all(root).unwrap();
}

use sidex_lsp::js_runtime::{JsRuntimeKind, probe_runtime};
use std::path::Path;

#[test]
fn runtime_preferences_and_cli_flags_are_distinct() {
    assert_eq!(JsRuntimeKind::from_preference(None), JsRuntimeKind::Node);
    assert_eq!(JsRuntimeKind::from_preference(Some("bun")), JsRuntimeKind::Bun);
    assert_eq!(JsRuntimeKind::from_preference(Some("invalid")), JsRuntimeKind::Node);
    assert_eq!(JsRuntimeKind::Node.extension_host_args(), &["--max-old-space-size=3072"]);
    assert_eq!(JsRuntimeKind::Bun.extension_host_args(), &["--no-install"]);
    assert!(JsRuntimeKind::Node.tsserver_args().is_empty());
    assert_eq!(JsRuntimeKind::Bun.tsserver_args(), &["--no-install"]);
}

#[test]
fn runtime_probe_identifies_real_engines_not_just_version_output() {
    assert!(probe_runtime(Path::new("node"), JsRuntimeKind::Node).is_some());
    assert!(probe_runtime(Path::new("node"), JsRuntimeKind::Bun).is_none());
    assert!(probe_runtime(Path::new("sidex-nonexistent-runtime"), JsRuntimeKind::Node).is_none());
    if let Some(bun) = std::env::var_os("SIDEX_TEST_BUN_BINARY") {
        assert!(probe_runtime(Path::new(&bun), JsRuntimeKind::Bun).is_some());
        assert!(probe_runtime(Path::new(&bun), JsRuntimeKind::Node).is_none());
    }
}

#[test]
fn rust_bridge_starts_real_bun_tsserver() {
    use serde_json::json;
    use sidex_lsp::tsserver::TsServerProcess;
    let Some(bun) = std::env::var_os("SIDEX_TEST_BUN_BINARY") else { return; };
    let root = std::env::temp_dir().join(format!("sidex-bun-rust-{}", std::process::id()));
    std::fs::create_dir(&root).unwrap();
    struct Cleanup(std::path::PathBuf);
    impl Drop for Cleanup { fn drop(&mut self) { let _ = std::fs::remove_dir_all(&self.0); } }
    let _cleanup = Cleanup(root.clone());
    let a = root.join("a.ts");
    let b = root.join("b.ts");
    std::fs::write(&a, "export const value = 42;\n").unwrap();
    std::fs::write(&b, "import { value } from './a';\nvalue;\n").unwrap();
    let script = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../node_modules/typescript/lib/tsserver.js");
    let mut server = TsServerProcess::start_with_runtime(Path::new(&bun), &script, JsRuntimeKind::Bun).unwrap();
    server.notify("open", &json!({"file":b,"projectRootPath":root})).unwrap();
    let response = server.request("definition", &json!({"file":b,"line":2,"offset":2})).unwrap();
    assert_eq!(response["body"][0]["file"], a.to_str().unwrap(), "{response}");
}

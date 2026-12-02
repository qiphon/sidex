use sidex_lsp::js_runtime::{JsRuntimeKind, probe_runtime};
use std::path::Path;

#[test]
fn desktop_defaults_to_bun_and_keeps_explicit_node_override() {
    use JsRuntimeKind::{Bun, Node};
    assert_eq!(JsRuntimeKind::desktop_runtime_order(None, None), &[Bun, Node]);
    assert_eq!(JsRuntimeKind::desktop_runtime_order(None, Some("bun")), &[Bun, Node]);
    assert_eq!(JsRuntimeKind::desktop_runtime_order(None, Some("node")), &[Node]);
    assert_eq!(JsRuntimeKind::desktop_runtime_order(Some("node"), Some("bun")), &[Node]);
    assert_eq!(JsRuntimeKind::desktop_runtime_order(Some("bun"), Some("node")), &[Bun, Node]);
    assert_eq!(JsRuntimeKind::desktop_runtime_order(Some("invalid"), None), &[Node]);
    if let Some(bun) = std::env::var_os("SIDEX_TEST_BUN_BINARY") {
        let order = JsRuntimeKind::desktop_runtime_order(None, None);
        let select = |bun_binary: &Path| {
            order.iter().copied().find(|kind| {
                let binary = if *kind == Bun { bun_binary } else { Path::new("node") };
                probe_runtime(binary, *kind).is_some()
            })
        };
        assert_eq!(select(Path::new(&bun)), Some(Bun));
        assert_eq!(select(Path::new("sidex-missing-bun")), Some(Node));
    }
}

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

#[test]
fn packaged_bun_runs_the_staged_tsserver_without_system_node() {
    use serde_json::json;
    use sidex_lsp::tsserver::TsServerProcess;
    use std::path::PathBuf;

    let platform = match std::env::consts::OS {
        "windows" => "win32",
        "macos" => "darwin",
        "linux" => "linux",
        _ => return,
    };
    let arch = match std::env::consts::ARCH {
        "x86_64" => "x64",
        "aarch64" => "arm64",
        _ => return,
    };
    let host = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../src-tauri/extension-host");
    let exe = if cfg!(windows) { "bun.exe" } else { "bun" };
    let bun = host.join(format!("runtime/{platform}-{arch}/bun/bin/{exe}"));
    let script = host.join("typescript/lib/tsserver.js");
    if !bun.is_file() || !script.is_file() {
        assert!(std::env::var_os("SIDEX_TEST_PACKAGED_RUNTIME").is_none(),
            "desktop Bun resources not staged; run npm run build:desktop");
        return;
    }
    assert!(probe_runtime(&bun, JsRuntimeKind::Bun).is_some());
    let root = std::env::temp_dir().join(format!("sidex-packaged-bun-{}", std::process::id()));
    std::fs::create_dir(&root).unwrap();
    struct Cleanup(PathBuf);
    impl Drop for Cleanup { fn drop(&mut self) { let _ = std::fs::remove_dir_all(&self.0); } }
    let _cleanup = Cleanup(root.clone());
    let export = root.join("export.ts");
    let main = root.join("main.ts");
    std::fs::write(&export, "export function greet() { return 'hello'; }\n").unwrap();
    std::fs::write(&main, "import { greet } from './export';\ngreet();\n").unwrap();
    let mut server = TsServerProcess::start_with_runtime(&bun, &script, JsRuntimeKind::Bun).unwrap();
    server.notify("open", &json!({"file":main,"projectRootPath":root})).unwrap();
    let response = server.request("definition", &json!({"file":main,"line":2,"offset":2})).unwrap();
    assert_eq!(response["body"][0]["file"], export.to_str().unwrap(), "{response}");
}

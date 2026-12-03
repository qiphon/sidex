use serde_json::json;
use sidex_lsp::{js_runtime::JsRuntimeKind, tsserver::{open_arguments, TsServerProcess}};
use std::{fs, path::PathBuf};

/// Run after the desktop build. The process must use the staged Bun AND
/// staged tsserver, not the developer's PATH or node_modules.
#[test]
fn packaged_tsserver_resolves_alias_and_dependency() {
    let platform = match std::env::consts::OS {
        "macos" => "darwin",
        "windows" => "win32",
        "linux" => "linux",
        other => panic!("unsupported platform: {other}"),
    };
    let arch = match std::env::consts::ARCH {
        "x86_64" => "x64",
        "aarch64" => "arm64",
        other => panic!("unsupported architecture: {other}"),
    };
    let host = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../src-tauri/extension-host");
    let bun = host.join(format!("runtime/{platform}-{arch}/bun/bin/{}", if cfg!(windows) { "bun.exe" } else { "bun" }));
    let script = host.join("typescript/lib/tsserver.js");
    if !bun.is_file() || !script.is_file() {
        assert!(std::env::var_os("SIDEX_TEST_PACKAGED_RUNTIME").is_none(), "desktop Bun resources missing; build desktop first");
        eprintln!("Skipping packaged runtime smoke test until desktop resources are staged");
        return;
    }
    let root = std::env::temp_dir().join(format!("sidex-packaged-ts-{}", std::process::id()));
    fs::create_dir(&root).unwrap();
    struct Cleanup(PathBuf);
    impl Drop for Cleanup {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }
    let _cleanup = Cleanup(root.clone());
    let write = |name: &str, content: &str| {
        let file = root.join(name);
        fs::create_dir_all(file.parent().unwrap()).unwrap();
        fs::write(&file, content).unwrap();
        file
    };
    let a = write("src/a.ts", "export const thing = 42;\n");
    let text = "import { thing } from '@app/a';\nimport { external } from 'demo-dependency';\nthing;\nexternal;\n";
    let b = write("src/b.ts", text);
    let d = write("node_modules/demo-dependency/index.d.ts", "export declare const external: string;\n");
    write("node_modules/demo-dependency/package.json", r#"{"name":"demo-dependency","types":"index.d.ts"}"#);
    write("tsconfig.json", r#"{"compilerOptions":{"module":"NodeNext","moduleResolution":"NodeNext","baseUrl":".","paths":{"@app/*":["src/*"]}},"include":["src/**/*.ts"]}"#);
    let mut server = TsServerProcess::start_with_runtime(&bun, &script, JsRuntimeKind::Bun).unwrap();
    let roots = vec![root.to_string_lossy().into_owned()];
    server.notify("open", &open_arguments(&b, text, "typescript", &roots).unwrap()).unwrap();
    for (line, target) in [(3, a), (4, d)] {
        let response = server.request("definition", &json!({"file":b,"line":line,"offset":2})).unwrap();
        assert_eq!(response["body"][0]["file"], target.to_str().unwrap(), "{response}");
    }
}

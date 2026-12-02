use sidex_lsp::{js_runtime::JsRuntimeKind, tsserver::DirectTsNavigation};
use std::{fs, path::PathBuf};

#[test]
fn direct_definition_resolves_dependencies_and_unsaved_documents_without_wasm() {
    let root = std::env::temp_dir().join(format!("sidex-direct-nav-{}", std::process::id()));
    fs::create_dir(&root).unwrap();
    struct Cleanup(PathBuf);
    impl Drop for Cleanup { fn drop(&mut self) { let _ = fs::remove_dir_all(&self.0); } }
    let _cleanup = Cleanup(root.clone());
    let write = |name: &str, content: &str| {
        let p = root.join(name);
        fs::create_dir_all(p.parent().unwrap()).unwrap();
        fs::write(&p, content).unwrap();
        p
    };
    write("tsconfig.json", r#"{"compilerOptions":{"module":"NodeNext","moduleResolution":"NodeNext","baseUrl":".","paths":{"shared/*":["src/*"]}}}"#);
    let target = write("src/shared.ts", "export function greet() { return 42; }\n");
    let dependency = write("node_modules/demo-dependency/index.d.ts", "export declare const external: string;\n");
    write("node_modules/demo-dependency/package.json", r#"{"name":"demo-dependency","types":"index.d.ts"}"#);
    let main = write("src/main.ts", "import { greet } from 'shared/shared';\nimport { external } from 'demo-dependency';\ngreet();\nexternal;\n");
    let uri = url::Url::from_file_path(&main).unwrap().to_string();
    let script = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../node_modules/typescript/lib/tsserver.js");
    let roots = [root.to_string_lossy().into_owned()];
    let runtime = std::env::var_os("SIDEX_TEST_BUN_BINARY");
    let (binary, kind) = runtime.map(|p| (PathBuf::from(p), JsRuntimeKind::Bun)).unwrap_or((PathBuf::from("node"), JsRuntimeKind::Node));
    let mut nav = DirectTsNavigation::new(binary, script, kind);
    let text = fs::read_to_string(&main).unwrap();
    nav.sync_document(&uri, &text, "typescript", &roots).unwrap();
    let local = nav.definition(&uri, 2, 1).unwrap();
    let actual = url::Url::parse(local[0]["uri"].as_str().unwrap()).unwrap().to_file_path().unwrap();
    assert_eq!(fs::canonicalize(actual).unwrap(), fs::canonicalize(&target).unwrap());
    let dep = nav.definition(&uri, 3, 1).unwrap();
    let actual = url::Url::parse(dep[0]["uri"].as_str().unwrap()).unwrap().to_file_path().unwrap();
    assert_eq!(fs::canonicalize(actual).unwrap(), fs::canonicalize(&dependency).unwrap());
    nav.sync_document(&uri, &(text + "external;\n"), "typescript", &roots).unwrap();
    assert!(!nav.definition(&uri, 4, 1).unwrap().is_empty());
    nav.close_document(&uri).unwrap();
    assert!(nav.definition(&uri, 0, 0).is_err());
}

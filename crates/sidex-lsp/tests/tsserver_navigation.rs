use serde_json::json;
use sidex_lsp::{js_runtime::JsRuntimeKind, tsserver::{decode_file_uri, open_arguments, parse_request, TsServerProcess}};
use std::{fs, path::{Path, PathBuf}, sync::atomic::{AtomicU64, Ordering}};

static NEXT_FIXTURE_ID: AtomicU64 = AtomicU64::new(0);

struct Fixture(PathBuf);
impl Fixture {
    fn new() -> Self {
        let p=std::env::temp_dir().join(format!("sidex-ts-nav 测试 {}",std::process::id()));
        // Each test runs in an isolated fixture directory with a unique suffix.
        let p=p.with_extension(format!("{}-{}",std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos(), NEXT_FIXTURE_ID.fetch_add(1, Ordering::Relaxed)));
        fs::create_dir(&p).unwrap(); Self(p)
    }
    fn write(&self, name:&str, text:&str)->PathBuf {let p=self.0.join(name);fs::create_dir_all(p.parent().unwrap()).unwrap();fs::write(&p,text).unwrap();p}
}
impl Drop for Fixture {fn drop(&mut self){let _=fs::remove_dir_all(&self.0);}}

fn start_bun_tsserver(script: &Path) -> TsServerProcess {
    let bun = std::env::var_os("SIDEX_TEST_BUN_BINARY").map(PathBuf::from).unwrap_or_else(|| PathBuf::from("bun"));
    TsServerProcess::start_with_runtime(&bun, script, JsRuntimeKind::Bun).expect("Bun is required for tsserver navigation tests")
}

#[test]
fn native_bridge_decodes_file_uri_and_serializes_project_root() {
    let fixture=Fixture::new();
    let file=fixture.write("packages/app/src/a#one.ts","export const sample=1;");
    let uri=url::Url::from_file_path(&file).unwrap().to_string();
    assert_eq!(decode_file_uri(&uri).unwrap(),file);
    let request=json!({"command":"definition","arguments":{"file":uri,"line":1,"offset":7}});
    let (command,args,path)=parse_request(&request.to_string()).unwrap();
    assert_eq!(command,"definition");assert_eq!(path,file);assert_eq!(args["file"],file.to_str().unwrap());
    let nested=fixture.0.join("packages/app");
    let roots=vec![fixture.0.to_string_lossy().into_owned(),nested.to_string_lossy().into_owned()];
    let open=open_arguments(&file,"const value = \"quoted\";\n","typescript",&roots).unwrap();
    assert_eq!(open["projectRootPath"],nested.to_str().unwrap());
    assert_eq!(open["scriptKindName"],"TS");
    assert_eq!(open["fileContent"],"const value = \"quoted\";\n");
    assert!(decode_file_uri("https://example.invalid/a.ts").is_err());
}

#[test]
fn actual_tsserver_cross_file_node_modules_alias_and_unsaved_document() {
    let f=Fixture::new();
    let a=f.write("src/a.ts","export function localThing(): number { return 1; }\n");
    let b_text="import { localThing } from '@app/a';\nimport { externalThing } from 'demo-dependency';\nlocalThing();\nexternalThing();\n";
    let b=f.write("src/b.ts",b_text);
    let c=f.write("src/c.ts","import { localThing } from './a';\nlocalThing();\n");
    f.write("tsconfig.json",r#"{"compilerOptions":{"module":"NodeNext","moduleResolution":"NodeNext","baseUrl":".","paths":{"@app/*":["src/*"]}},"include":["src/**/*.ts"]}"#);
    f.write("node_modules/demo-dependency/package.json",r#"{"name":"demo-dependency","version":"1.0.0","exports":{".":{"types":"./index.d.ts"}},"types":"index.d.ts"}"#);
    let d=f.write("node_modules/demo-dependency/index.d.ts","export declare function externalThing(): string;\n");
    let script=Path::new(env!("CARGO_MANIFEST_DIR")).join("../../node_modules/typescript/lib/tsserver.js").canonicalize().expect("dependency installation required for actual tsserver test");
    let mut server=start_bun_tsserver(&script);
    let roots=vec![f.0.to_string_lossy().into_owned()];
    for p in [&a,&b,&c]{server.notify("open",&open_arguments(p,&fs::read_to_string(p).unwrap(),"typescript",&roots).unwrap()).unwrap();}
    let query=|line|json!({"file":b,"line":line,"offset":2});
    let local=server.request("definition",&query(3)).unwrap();
    assert_eq!(local["body"][0]["file"],a.to_str().unwrap(),"{local}");
    let dep=server.request("definition",&query(4)).unwrap();
    assert_eq!(dep["body"][0]["file"],d.to_str().unwrap(),"{dep}");
    let refs=server.request("references",&query(3)).unwrap();
    assert!(refs["body"]["refs"].as_array().unwrap().iter().any(|r| r["file"]==c.to_str().unwrap()),"{refs}");
    let unsaved=format!("{b_text}externalThing();\n");
    server.notify("close",&json!({"file":b})).unwrap();
    server.notify("open",&open_arguments(&b,&unsaved,"typescript",&roots).unwrap()).unwrap();
    let dep=server.request("definition",&query(5)).unwrap();
    assert_eq!(dep["body"][0]["file"],d.to_str().unwrap(),"{dep}");
}

#[test]
#[cfg(unix)]
fn actual_tsserver_definition_preserves_the_open_workspace_alias() {
    let f = Fixture::new();
    let source = f.write("physical/src/main.ts", "import { value } from 'demo';\nvalue();\n");
    f.write("physical/tsconfig.json", r#"{"compilerOptions":{"module":"NodeNext","moduleResolution":"NodeNext"}}"#);
    f.write("physical/node_modules/demo/package.json", r#"{"name":"demo","version":"1.0.0","types":"index.d.ts"}"#);
    f.write("physical/node_modules/demo/index.d.ts", "export declare function value(): number;\n");
    let alias = f.0.join("workspace");
    std::os::unix::fs::symlink(f.0.join("physical"), &alias).unwrap();
    let file = alias.join("src/main.ts");
    let script = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../node_modules/typescript/lib/tsserver.js").canonicalize().unwrap();
    let mut server = start_bun_tsserver(&script);
    server.notify("open", &open_arguments(&file, &fs::read_to_string(source).unwrap(), "typescript", &[alias.to_string_lossy().into_owned()]).unwrap()).unwrap();
    let definition = server.request("definition", &json!({"file":file,"line":2,"offset":2})).unwrap();
    assert_eq!(definition["body"][0]["file"], alias.join("node_modules/demo/index.d.ts").to_str().unwrap(), "{definition}");
}

#[test]
fn incremental_tsserver_change_keeps_utf16_coordinates() {
    use sidex_lsp::tsserver::change_arguments;
    let f=Fixture::new();
    let file=f.write("src/emoji.ts","// 😀 value=1");
    let changes=change_arguments(&file,"// 😀 value=1","// 😀 value=2").unwrap();
    assert_eq!(changes.len(),1);
    assert_eq!(changes[0]["line"],1);
    assert_eq!(changes[0]["offset"],13);
    assert_eq!(changes[0]["endOffset"],14);
    assert_eq!(changes[0]["insertString"],"2");
    assert!(change_arguments(&file,"same","same").unwrap().is_empty());
}

#[test]
fn backend_selection_prefers_available_native_with_safe_fallback() {
    use sidex_lsp::tsrs::select_backend;
    assert_eq!(select_backend(None,true,true),"auto");
    assert_eq!(select_backend(Some("tsserver"),true,true),"tsserver");
    assert_eq!(select_backend(Some("tsrs"),true,true),"tsrs");
    assert_eq!(select_backend(None,false,true),"tsserver");
    assert_eq!(select_backend(Some("tsrs"),true,false),"tsserver");
}

#[test]
#[cfg(unix)]
fn actual_tsserver_resolves_pnpm_style_symlinks_and_at_types() {
    let f=Fixture::new();
    let b=f.write("packages/app/src/main.ts","import { externalThing } from 'demo-dependency';\nexternalThing();\ntype T = NodeFixture;\n");
    f.write("packages/app/tsconfig.json",r#"{"compilerOptions":{"module":"NodeNext","moduleResolution":"NodeNext"},"include":["src/**/*.ts"]}"#);
    let dep=f.write("node_modules/.pnpm/demo-dependency@1.0.0/node_modules/demo-dependency/index.d.ts","export declare function externalThing(): string;");
    f.write("node_modules/.pnpm/demo-dependency@1.0.0/node_modules/demo-dependency/package.json",r#"{"name":"demo-dependency","version":"1.0.0","types":"index.d.ts"}"#);
    let link=f.0.join("packages/app/node_modules/demo-dependency");fs::create_dir_all(link.parent().unwrap()).unwrap();std::os::unix::fs::symlink(dep.parent().unwrap(),&link).unwrap();
    let types=f.write("packages/app/node_modules/@types/fixture/index.d.ts","interface NodeFixture { value: number; }\n");
    let script=Path::new(env!("CARGO_MANIFEST_DIR")).join("../../node_modules/typescript/lib/tsserver.js").canonicalize().unwrap();
    let mut server=start_bun_tsserver(&script);
    let roots=vec![f.0.join("packages/app").to_string_lossy().into_owned()];
    server.notify("open",&open_arguments(&b,&fs::read_to_string(&b).unwrap(),"typescript",&roots).unwrap()).unwrap();
    for (line,offset,target) in [(2,2,dep),(3,11,types)] {
        let result=server.request("definition",&json!({"file":b,"line":line,"offset":offset})).unwrap();
        let resolved=PathBuf::from(result["body"][0]["file"].as_str().unwrap_or_default()).canonicalize().expect("definition target missing");
        assert_eq!(resolved,target.canonicalize().unwrap(),"{result}");
    }
}

#[test]
#[ignore = "requires the pinned TSRS executable via SIDEX_TSRS_BINARY"]
fn actual_tsrs_resolves_node_modules_type_declarations() {
    use sidex_lsp::tsrs::TsrsSession;
    let binary=std::env::var("SIDEX_TSRS_BINARY").expect("set SIDEX_TSRS_BINARY");
    let f=Fixture::new();
    let text="import { externalThing } from 'demo-dependency';\nexternalThing();\n";
    let b=f.write("src/main.ts",text);
    f.write("tsconfig.json",r#"{"compilerOptions":{"module":"NodeNext","moduleResolution":"NodeNext"}}"#);
    f.write("node_modules/demo-dependency/package.json",r#"{"name":"demo-dependency","version":"1.0.0","types":"index.d.ts","exports":{".":{"types":"./index.d.ts"}}}"#);
    let d=f.write("node_modules/demo-dependency/index.d.ts","export declare function externalThing(): string;\n");
    let root=url::Url::from_directory_path(&f.0).unwrap().to_string();
    let uri=url::Url::from_file_path(&b).unwrap().to_string();
    let mut session=TsrsSession::start(&binary,&root).unwrap();
    session.sync(&uri,"typescript",text).unwrap();
    let result=session.request("textDocument/definition",json!({"textDocument":{"uri":uri},"position":{"line":1,"character":1}})).unwrap();
    let target=result.as_array().and_then(|a|a.first()).unwrap_or(&result);
    assert_eq!(target["uri"],url::Url::from_file_path(d).unwrap().to_string(),"{result}");
}

#[test]
fn actual_tsserver_incremental_unsaved_export_is_visible_from_other_file() {
    use sidex_lsp::tsserver::change_arguments;
    let f=Fixture::new();
    let old="export const oldThing = 1;\n";
    let new="// 😀\nexport const freshThing = 1;\n";
    let a=f.write("src/a.ts",old);
    let b=f.write("src/b.ts","import { freshThing } from './a';\nfreshThing;\n");
    f.write("tsconfig.json",r#"{"compilerOptions":{"module":"NodeNext","moduleResolution":"NodeNext"}}"#);
    let script=Path::new(env!("CARGO_MANIFEST_DIR")).join("../../node_modules/typescript/lib/tsserver.js").canonicalize().unwrap();
    let mut server=start_bun_tsserver(&script);
    let roots=vec![f.0.to_string_lossy().into_owned()];
    for p in [&a,&b]{server.notify("open",&open_arguments(p,&fs::read_to_string(p).unwrap(),"typescript",&roots).unwrap()).unwrap();}
    for change in change_arguments(&a,old,new).unwrap(){server.notify("change",&change).unwrap();}
    let result=server.request("definition",&json!({"file":b,"line":2,"offset":2})).unwrap();
    assert_eq!(result["body"][0]["file"],a.to_str().unwrap(),"{result}");
    assert_eq!(result["body"][0]["start"]["line"],2);
    assert_eq!(fs::read_to_string(a).unwrap(),old,"editor change must not write source to disk");
}

#[test]
fn actual_tsserver_type_definition_and_implementation_cross_file() {
    let f=Fixture::new();
    let a=f.write("src/a.ts","export interface Shape { area(): number; }\nexport class Circle implements Shape { area() { return 1; } }\n");
    let b=f.write("src/b.ts","import { Shape, Circle } from './a';\nconst value: Shape = new Circle();\nvalue.area();\n");
    f.write("tsconfig.json",r#"{"compilerOptions":{"module":"NodeNext","moduleResolution":"NodeNext"}}"#);
    let script=Path::new(env!("CARGO_MANIFEST_DIR")).join("../../node_modules/typescript/lib/tsserver.js").canonicalize().unwrap();
    let mut server=start_bun_tsserver(&script);
    let roots=vec![f.0.to_string_lossy().into_owned()];
    for p in [&a,&b]{server.notify("open",&open_arguments(p,&fs::read_to_string(p).unwrap(),"typescript",&roots).unwrap()).unwrap();}
    let type_def=server.request("typeDefinition",&json!({"file":b,"line":3,"offset":2})).unwrap();
    assert_eq!(type_def["body"][0]["file"],a.to_str().unwrap(),"{type_def}");
    let impls=server.request("implementation",&json!({"file":a,"line":1,"offset":19})).unwrap();
    assert!(impls["body"].as_array().unwrap().iter().any(|l|l["file"]==a.to_str().unwrap() && l["start"]["line"]==2),"{impls}");
}

#[test]
fn direct_navigation_keeps_a_warming_tsserver_after_a_timeout() {
    use sidex_lsp::tsserver::DirectTsNavigation;

    let fixture = Fixture::new();
    let file = fixture.write("main.ts", "const value = 1;\nvalue;\n");
    let uri = url::Url::from_file_path(file).unwrap().to_string();
    let script = fixture.write("slow-tsserver.js", r#"
import readline from 'node:readline';
let first = true;
for await (const line of readline.createInterface({ input: process.stdin })) {
  const request = JSON.parse(line);
  if (request.command !== 'definition') continue;
  if (first) {
    first = false;
    await Bun.sleep(10500);
  }
  const data = JSON.stringify({
    type: 'response', request_seq: request.seq, success: true,
    body: [{
      file: request.arguments.file,
      start: { line: 1, offset: 7 },
      end: { line: 1, offset: 12 },
    }],
  });
  process.stdout.write('Content-Length: ' + Buffer.byteLength(data) + '\r\n\r\n' + data);
}
"#);

    let bun = std::env::var_os("SIDEX_TEST_BUN_BINARY").map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from("bun"));
    let mut navigation = DirectTsNavigation::new(bun, script, JsRuntimeKind::Bun);
    let text = "const value = 1;\nvalue;\n";
    navigation.sync_document(&uri, text, "typescript", &[]).unwrap();
    assert!(navigation.definition(&uri, 1, 0).unwrap_err().contains("timed out"));
    navigation.sync_document(&uri, text, "typescript", &[]).unwrap();

    let locations = navigation.definition(&uri, 1, 0).unwrap();
    assert_eq!(locations[0]["uri"], uri);
    assert_eq!(locations[0]["range"]["start"], json!({"line": 0, "character": 6}));
}

#[test]
#[ignore = "requires the pinned TSRS executable via SIDEX_TSRS_BINARY"]
fn native_definition_works_with_only_a_workspace_snapshot_and_tsrs() {
    use sidex_lsp::tsrs::DirectTsrsNavigation;

    let binary = PathBuf::from(std::env::var_os("SIDEX_TSRS_BINARY").expect("set SIDEX_TSRS_BINARY"));
    let fixture = Fixture::new();
    let helper_text = "export const editorValue = 42;\n";
    let main_text = "import { editorValue } from './helper';\nconsole.log(editorValue);\n";
    let helper = fixture.write("helper.ts", "export const diskValue = 0;\n");
    let main = fixture.write("main.ts", main_text);
    fixture.write("tsconfig.json", r#"{"compilerOptions":{"module":"NodeNext","moduleResolution":"NodeNext"}}"#);
    let helper_uri = url::Url::from_file_path(&helper).unwrap().to_string();
    let main_uri = url::Url::from_file_path(&main).unwrap().to_string();
    let roots = vec![fixture.0.to_str().unwrap().to_owned()];
    let documents = [
        (main_uri.as_str(), "typescript", main_text),
        (helper_uri.as_str(), "typescript", helper_text),
    ];

    let mut navigation = DirectTsrsNavigation::default();
    let result = navigation.definition(&binary, &main_uri, (1, 14), documents, &roots).unwrap();
    assert_eq!(result[0]["uri"], helper_uri, "{result:?}");
    assert_eq!(result[0]["range"]["start"], json!({"line": 0, "character": 13}));
    assert_eq!(fs::read_to_string(helper).unwrap(), "export const diskValue = 0;\n");
}

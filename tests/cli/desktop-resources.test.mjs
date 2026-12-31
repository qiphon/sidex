import { test, expect } from 'bun:test';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';

// Exercise the release resolvers with Tauri returning UnknownPath, even on Linux.
// Only the path API and the update manager's already-validated install root are fixtures.
test('an unknown Tauri path still resolves the host and language engines inside the running macOS bundle', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sidex-resource-'));
  try {
    const app = join(dir, '测试 App.app');
    const resources = join(app, 'Contents', 'Resources');
    const host = join(resources, 'extension-host');
    mkdirSync(join(host, 'wasm-extensions'), { recursive: true });
    mkdirSync(join(resources, 'extensions'));
    mkdirSync(join(host, 'typescript/lib'), { recursive: true });
    writeFileSync(join(host, 'typescript/lib/tsserver.js'), '');
    writeFileSync(join(host, 'server.cjs'), '');
    mkdirSync(join(dir, 'extension-host'));
    writeFileSync(join(dir, 'extension-host/server.cjs'), 'untrusted');
    const src = readFileSync('src-tauri/src/commands/extension_platform.rs', 'utf8');
    const part = (from, to) => src.slice(src.indexOf(from), src.indexOf(to, src.indexOf(from)));
    const helper = resolve('src-tauri/src/desktop_resources.rs');
    const fixture = join(dir, 'resources.rs');
    writeFileSync(fixture, `
      #![allow(dead_code, unused_imports)]
      extern crate self as tauri;
      use std::path::{Path, PathBuf};
      pub struct AppHandle(Option<PathBuf>, Option<PathBuf>);
      pub struct Manager;
      pub mod commands { pub mod updater { pub type UpdateManagerState = crate::AppHandle; } }
      impl AppHandle {
        pub fn path(&self) -> &Self { self }
        pub fn resource_dir(&self) -> Result<PathBuf, String> { self.0.clone().ok_or("unknown path".into()) }
        pub fn try_state<T>(&self) -> Option<&Self> { Some(self) }
        pub fn get(&self) -> Option<&Self> { Some(self) }
        pub fn install_root(&self) -> Result<&Path, ()> { self.1.as_deref().ok_or(()) }
      }
      #[path = ${JSON.stringify(helper)}] mod desktop_resources;
      mod platform {
        use super::*;
        ${part('pub fn resolve_server_script', 'fn resolve_bun_runtime')}
        ${part('fn bundled_wasm_dir', 'fn extension_search_paths')}
        pub fn check(app: &AppHandle, root: &Path) {
          assert_eq!(resolve_server_script(app).unwrap(), root.join("extension-host/server.cjs"));
          assert_eq!(resolve_builtin_extensions_dir(app), root.join("extensions"));
          assert_eq!(resolve_tsserver_script(app).unwrap(), root.join("extension-host/typescript/lib/tsserver.js"));
          assert_eq!(bundled_wasm_dir(app).unwrap(), root.join("extension-host/wasm-extensions"));
          assert!(desktop_runtime_dir(app).unwrap().starts_with(root.join("extension-host/runtime")));
        }
      }
      fn main() {
        let bundle = PathBuf::from(std::env::args_os().nth(1).unwrap()).canonicalize().unwrap();
        let root = bundle.join("Contents/Resources");
        let app = AppHandle(None, Some(bundle));
        platform::check(&app, &root);
        platform::check(&AppHandle(Some(root.clone()), None), &root);
        assert!(platform::resolve_server_script(&AppHandle(None, None)).is_err());
        std::fs::remove_file(root.join("extension-host/server.cjs")).unwrap();
        assert!(platform::resolve_server_script(&app).unwrap_err().contains("server.cjs"));
        #[cfg(unix)] {
          // The pinned package must not follow a replacement Resources symlink.
          std::fs::rename(&root, root.with_file_name("OldResources")).unwrap();
          std::os::unix::fs::symlink(std::env::current_dir().unwrap(), &root).unwrap();
          assert!(platform::resolve_server_script(&app).is_err());
        }
      }
    `);
    const binary = join(dir, process.platform === 'win32' ? 'resources.exe' : 'resources');
    const compile = Bun.spawnSync(['rustc','--edition=2021','-C','debug-assertions=no',
      '-Aexplicit_builtin_cfgs_in_flags','--cfg','target_os="macos"',fixture,'-o',binary], { env:{ ...process.env, CARGO_MANIFEST_DIR:dir } });
    expect(compile.exitCode, compile.stderr.toString()).toBe(0);
    const run = Bun.spawnSync([binary,app], { cwd:dir });
    expect(run.exitCode, run.stderr.toString()).toBe(0);
  } finally {
    rmSync(dir, { recursive:true, force:true });
  }
});

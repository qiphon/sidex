'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

// postbuild stages TypeScript alongside the host. Before that, a source
// checkout can use SideX's own dependency, never the open workspace's SDK.
function findTypeScriptPackage() {
  const candidates = [path.join(__dirname, 'typescript')];
  if (path.basename(path.dirname(__dirname)) === 'src-tauri') {
    candidates.push(path.resolve(__dirname, '../../node_modules/typescript'));
  }
  return candidates.find(dir => {
    try {
      return ['package.json', 'lib/typescript.js', 'lib/tsserver.js']
        .every(file => fs.statSync(path.join(dir, file)).isFile());
    } catch { return false; }
  });
}

// Bun's runtime hooks do not see bare "vscode" specifiers. NODE_PATH supplies
// a private fallback package and an onLoad hook handles a local shadowing
// package. This preserves each extension's own tsconfig paths.
function prepareBunVscodeShim() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sidex-bun-shim-'));
  try {
    // Do not call this directory node_modules: the onLoad hook deliberately
    // matches installed packages only, not our own canonical facade.
    const modules = path.join(root, 'modules');
    const packageDir = path.join(modules, 'vscode');
    fs.mkdirSync(packageDir, { recursive: true });
    fs.writeFileSync(path.join(packageDir, 'package.json'), JSON.stringify({
      name: 'vscode',
      type: 'module',
      exports: { import: './index.mjs', require: './index.cjs' },
    }));
    fs.writeFileSync(path.join(packageDir, 'index.cjs'), "module.exports = globalThis.__sidex_vscode_shim__;\n");
    // Only expose TypeScript through NODE_PATH. A package installed locally
    // by an extension still wins, including when it pins an older compiler.
    const typescript = findTypeScriptPackage();
    if (typescript) {
      try {
        fs.symlinkSync(typescript, path.join(modules, 'typescript'), process.platform === 'win32' ? 'junction' : 'dir');
      } catch (error) {
        console.warn('[ext-host] Cannot link bundled TypeScript:', error.message);
      }
    }
    return { root, modules };
  } catch (error) {
    fs.rmSync(root, { recursive: true, force: true });
    throw error;
  }
}

function initializeBunVscodeShim(root, api) {
  if (!root || !path.isAbsolute(root)) throw new Error('Bun extension host requires its private vscode shim directory');
  const packageDir = path.join(root, 'modules', 'vscode');
  const lines = [
    'const shim = globalThis.__sidex_vscode_shim__;',
    'export default shim;',
  ];
  for (const [index, name] of Object.keys(api).entries()) {
    if (name === 'default' || name === '__esModule' || !/^[A-Za-z_$][\w$]*$/.test(name)) continue;
    lines.push(`const value${index} = shim[${JSON.stringify(name)}]; export { value${index} as ${name} };`);
  }
  fs.writeFileSync(path.join(packageDir, 'index.mjs'), lines.join('\n') + '\n');
  // A CommonJS require should return the original API object, including when
  // the extension already bundles a competing vscode package.
  const Module = require('module');
  const resolve = Module._resolveFilename;
  Module._resolveFilename = function (request, ...args) {
    if (request === 'vscode') return path.join(packageDir, 'index.cjs');
    return resolve.call(this, request, ...args);
  };
  // ESM resolution bypasses the CommonJS resolver. Bun can hook the resolved
  // filesystem path even when it cannot hook the original bare specifier.
  Bun.plugin({
    name: 'sidex-vscode-compat',
    setup(builder) {
      builder.onLoad({ filter: /[\\/]node_modules[\\/]vscode[\\/]/ }, () => {
        return { loader: 'object', exports: { ...api, default: api } };
      });
    },
  });
}

function cleanupBunVscodeShim(root) {
  if (!root) return;
  try {
    // Never recursively delete a user-provided path. Only remove a private
    // shim directory created directly inside the system temporary directory.
    if (!fs.lstatSync(root).isDirectory()) return;
    const candidate = fs.realpathSync(root);
    if (path.dirname(candidate) !== fs.realpathSync(os.tmpdir()) ||
        !path.basename(candidate).startsWith('sidex-bun-shim-')) return;
    fs.rmSync(candidate, { recursive: true, force: true });
  } catch {}
}

module.exports = { prepareBunVscodeShim, initializeBunVscodeShim, cleanupBunVscodeShim, findTypeScriptPackage };

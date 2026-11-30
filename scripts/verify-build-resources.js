import fs from 'fs';
import path from 'path';

function exists(p) {
  try {
    return fs.existsSync(p);
  } catch {
    return false;
  }
}

function isDir(p) {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
}

function requirePath(label, p, kind) {
  if (kind === 'dir') {
    if (!isDir(p)) {
      throw new Error(`${label} missing directory: ${p}`);
    }
    return;
  }
  if (!exists(p)) {
    throw new Error(`${label} missing file: ${p}`);
  }
}

function main() {
  const root = process.cwd();

  const distDir = path.join(root, 'dist');
  if (!isDir(distDir)) {
    process.stdout.write('[verify] dist/ not found, skipping build resource checks\n');
    return;
  }

  const required = [
    { label: 'Built-in extensions', path: path.join(distDir, 'extensions'), kind: 'dir' },
    { label: 'Built-in extensions meta', path: path.join(distDir, 'extensions-meta.json'), kind: 'file' },
    { label: 'Oniguruma WASM', path: path.join(distDir, 'onig.wasm'), kind: 'file' },
    { label: 'Extension host resources', path: path.join(root, 'src-tauri', 'extension-host'), kind: 'dir' },
    { label: 'Extension host server', path: path.join(root, 'src-tauri', 'extension-host', 'server.cjs'), kind: 'file' },
    { label: 'Extension host runtime', path: path.join(root, 'src-tauri', 'extension-host', 'host.cjs'), kind: 'file' },
    { label: 'TypeScript server runtime', path: path.join(root, 'src-tauri', 'extension-host', 'typescript', 'lib', 'tsserver.js'), kind: 'file' },
    { label: 'TypeScript compiler runtime', path: path.join(root, 'src-tauri', 'extension-host', 'typescript', 'lib', 'typescript.js'), kind: 'file' },
    { label: 'TypeScript standard library', path: path.join(root, 'src-tauri', 'extension-host', 'typescript', 'lib', 'lib.d.ts'), kind: 'file' },
  ];

  const missing = [];
  for (const item of required) {
    try {
      requirePath(item.label, item.path, item.kind);
    } catch (e) {
      missing.push(e.message);
    }
  }

  try {
    const descriptors = JSON.parse(fs.readFileSync(path.join(distDir, 'extensions-meta.json'), 'utf8'));
    for (const language of ['typescript', 'typescriptreact', 'javascript', 'javascriptreact', 'vue', 'html', 'css', 'scss']) {
      const grammar = descriptors.flatMap(d => (d.packageJSON.contributes?.grammars ?? []).map(g => ({ ...g, extensionPath: d.extensionPath }))).find(g => g.language === language);
      if (!grammar) throw new Error(`missing grammar for ${language}`);
      requirePath(`${language} grammar`, path.join(distDir, 'extensions', grammar.extensionPath, grammar.path), 'file');
    }
    const themes = descriptors.find(d => d.packageJSON.name === 'theme-defaults');
    if (!themes?.packageJSON.contributes?.themes?.length) throw new Error('missing default color themes');
    for (const theme of themes.packageJSON.contributes.themes) {
      requirePath(`${theme.id} theme`, path.join(distDir, 'extensions', themes.extensionPath, theme.path), 'file');
    }
    const wasm = fs.readFileSync(path.join(distDir, 'onig.wasm'));
    if (wasm.length < 8 || !wasm.subarray(0, 4).equals(Buffer.from([0, 0x61, 0x73, 0x6d]))) throw new Error('invalid Oniguruma WASM file');
  } catch (e) {
    missing.push(e.message);
  }

  if (missing.length > 0) {
    process.stderr.write('[verify] build resources check failed:\n');
    for (const msg of missing) {
      process.stderr.write(`- ${msg}\n`);
    }
    process.exit(1);
  }

  process.stdout.write('[verify] build resources check passed\n');
}

main();


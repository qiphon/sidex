import fs from 'fs';
import path from 'path';
import { copyExtensionCatalog } from './setup-extensions.mjs';

const DIST_DIR = 'dist';
const ASSETS_DIR = path.join(DIST_DIR, 'assets');

// tsserver is a native process resource, not a WebView asset. Package the
// pinned npm TypeScript runtime (including lib declarations) for installations
// whose workspace does not depend on TypeScript itself.
const tsRuntime = path.join('node_modules', 'typescript');
const tsRuntimeDestination = path.join('src-tauri', 'extension-host', 'typescript');
if (!fs.existsSync(path.join(tsRuntime, 'lib', 'tsserver.js'))) {
  throw new Error('TypeScript runtime missing; run bun install before build');
}
fs.mkdirSync(path.dirname(tsRuntimeDestination), { recursive: true });
fs.cpSync(tsRuntime, tsRuntimeDestination, { recursive: true, force: true, dereference: true });

function formatSize(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(2)} kB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function getFileSizes(dir, extension) {
  if (!fs.existsSync(dir)) return { total: 0, files: [] };

  const files = fs.readdirSync(dir)
    .filter(f => f.endsWith(extension))
    .map(f => ({
      name: f,
      size: fs.statSync(path.join(dir, f)).size
    }))
    .sort((a, b) => b.size - a.size);

  return {
    total: files.reduce((sum, f) => sum + f.size, 0),
    files
  };
}

// Copy extensions
if (fs.existsSync('extensions')) {
  copyExtensionCatalog('extensions', path.join(DIST_DIR, 'extensions'));
}
if (fs.existsSync('extensions-meta.json')) {
  fs.copyFileSync('extensions-meta.json', path.join(DIST_DIR, 'extensions-meta.json'));
}
console.log('Post-build: copied extensions\n');

// Calculate bundle sizes
const js = getFileSizes(ASSETS_DIR, '.js');
const css = getFileSizes(ASSETS_DIR, '.css');
const wasm = getFileSizes(ASSETS_DIR, '.wasm');
const other = getFileSizes(ASSETS_DIR, '.ttf');

console.log('═══════════════════════════════════════════════════════════');
console.log('                    BUNDLE SIZE SUMMARY                     ');
console.log('═══════════════════════════════════════════════════════════');
console.log(`  JavaScript:  ${formatSize(js.total).padStart(12)}`);
console.log(`  CSS:         ${formatSize(css.total).padStart(12)}`);
console.log(`  Fonts:       ${formatSize(other.total).padStart(12)}`);
console.log(`  WASM:        ${formatSize(wasm.total).padStart(12)}`);
console.log('───────────────────────────────────────────────────────────');
console.log(`  TOTAL:       ${formatSize(js.total + css.total + other.total + wasm.total).padStart(12)}`);
console.log('═══════════════════════════════════════════════════════════');

// Show top 5 largest JS files
console.log('\nTop 5 largest JS chunks:');
js.files.slice(0, 5).forEach((f, i) => {
  console.log(`  ${i + 1}. ${f.name.padEnd(50)} ${formatSize(f.size).padStart(10)}`);
});
console.log('');

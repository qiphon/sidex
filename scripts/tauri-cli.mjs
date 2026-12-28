import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const env = { ...process.env, PATH: [path.join(root, 'scripts/bin'), process.env.PATH].filter(Boolean).join(path.delimiter) };
if (process.platform === 'linux' && ['build', 'bundle'].includes(process.argv[2]) && !env.PATCHELF) {
  env.PATCHELF = path.join(root, 'scripts/bin/appimage-patchelf');
}
// Preserve the existing installer helper PATH (notably macOS xattr), while
// invoking the pinned Tauri CLI with Bun instead of its Node shebang.
const result = spawnSync(process.execPath, [path.join(root, 'node_modules/@tauri-apps/cli/tauri.js'), ...process.argv.slice(2)], {
  cwd: root,
  stdio: 'inherit',
  env,
});
if (result.error) console.error(result.error.message);
process.exitCode = result.status ?? 1;

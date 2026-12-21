import { test, expect } from 'bun:test';
import { readFileSync, mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const read = path => readFileSync(new URL(`../../${path}`, import.meta.url), 'utf8');
const workflow = Bun.YAML.parse(read('.github/workflows/release.yml'));
const build = workflow.jobs.build;
const prepare = workflow.jobs['prepare-wasm'];
const steps = build.steps;
const languages = ['typescript', 'rust', 'go', 'python', 'cpp'];

test('WASM toolchain satisfies the Oxc compiler baseline', () => {
  const channel = read('extensions-rust/rust-toolchain.toml').match(/channel\s*=\s*"(\d+)\.(\d+)\.(\d+)"/);
  expect(channel).not.toBeNull();
  const [, major, minor] = channel.map(Number);
  expect(major * 1000 + minor).toBeGreaterThanOrEqual(1098);
});

test('native compilation caches are isolated by matrix target and enabled before Tauri', () => {
  const cache = steps.find(s => s.uses?.toLowerCase().startsWith('swatinem/rust-cache@'));
  expect(cache).toBeDefined();
  expect(cache.with.key).toContain('matrix.target');
  expect(cache.with.workspaces).toContain('. -> target');
  expect(steps.indexOf(cache)).toBeLessThan(steps.findIndex(s => s.name === 'Build Tauri app'));
});

test('six native builds consume one same-run verified WASM artifact', () => {
  expect(prepare).toBeDefined();
  expect(build.needs).toBe('prepare-wasm');
  expect(build.strategy.matrix.include).toHaveLength(6);
  const compile = prepare.steps.find(s => s.name === 'Build WASM extensions');
  expect(compile.run.match(/cargo build/g)).toHaveLength(1);
  for (const lang of languages) expect(compile.run).toContain(`-p ${lang}-language-extension`);
  expect(steps.some(s => s.run?.includes('cargo build --release --target wasm32-wasip2'))).toBe(false);
  const upload = prepare.steps.find(s => s.uses?.startsWith('actions/upload-artifact@'));
  const download = steps.find(s => s.uses?.startsWith('actions/download-artifact@'));
  expect(upload.with.name).toBe(download.with.name);
  expect(upload.with['if-no-files-found']).toBe('error');
  for (const lang of languages) expect(upload.with.path).toContain(`${lang}_language_extension.wasm`);
  expect(download.with.path).toBe('extensions-rust/target/wasm32-wasip2/release');
  expect(prepare.steps.some(s => s.run === 'bun scripts/verify-release-wasm.mjs')).toBe(true);
  expect(steps.some(s => s.run === 'bun scripts/verify-release-wasm.mjs')).toBe(true);
});

test('Tauri invokes the full frontend and native resource hook exactly once per platform', () => {
  const config = JSON.parse(read('src-tauri/tauri.conf.json'));
  const release = JSON.parse(read('src-tauri/tauri.release.conf.json'));
  const pkg = JSON.parse(read('package.json'));
  expect(config.build.beforeBuildCommand).toBe('bun run build:desktop');
  expect(release.build?.beforeBuildCommand).toBeUndefined();
  expect(pkg.scripts['build:desktop']).toContain('bun run build');
  expect(pkg.scripts.build).toContain('bun run test:release');
  expect(steps.some(s => s.run === 'bun run build' || s.run === 'bun run build:desktop')).toBe(false);
  expect(steps.find(s => s.name === 'Build Tauri app').run).toContain('bun run tauri build');
});

test('Bun, Go and builtin extension caches use relevant version inputs', () => {
  const caches = steps.filter(s => s.uses?.startsWith('actions/cache@'));
  expect(caches.some(s => s.with.path.includes('.cache/bun') && s.with.key.includes('bun.lock'))).toBe(true);
  expect(caches.some(s => s.with.path.includes('.cache/go-build') && s.with.key.includes('go.sum') && s.with.key.includes('matrix.target'))).toBe(true);
  const extensions = caches.find(s => s.with.path === 'extensions');
  expect(extensions.with.key).toContain('setup-extensions.mjs');
  expect(extensions.with.key).toContain('resources/builtin-extensions');
  expect(steps.some(s => s.name === 'Setup built-in extensions')).toBe(true);
});

test('native release parallelism improves without dropping release optimizations', () => {
  const profile = read('Cargo.toml').split('[profile.release]')[1];
  expect(profile).toContain('codegen-units = 16');
  expect(profile).toContain('opt-level = 3');
  expect(profile).toContain('lto = "thin"');
  expect(profile).toContain('strip = true');
  expect(read('extensions-rust/Cargo.toml')).toContain('codegen-units = 1');
});

test('artifact verification rejects missing and invalid components on every host', async () => {
  const { verifyReleaseWasm } = await import('../../scripts/verify-release-wasm.mjs');
  const root = mkdtempSync(join(tmpdir(), 'sidex-wasm-release-'));
  try {
    const dir = join(root, 'extensions-rust', 'target', 'wasm32-wasip2', 'release');
    mkdirSync(dir, { recursive: true });
    const magic = Buffer.from([0, 97, 115, 109, 13, 0, 1, 0]);
    for (const lang of languages.slice(0, -1)) writeFileSync(join(dir, `${lang}_language_extension.wasm`), magic);
    expect(() => verifyReleaseWasm(root)).toThrow(/cpp/);
    writeFileSync(join(dir, 'cpp_language_extension.wasm'), 'not wasm');
    expect(() => verifyReleaseWasm(root)).toThrow(/cpp/);
    writeFileSync(join(dir, 'cpp_language_extension.wasm'), magic);
    expect(verifyReleaseWasm(root)).toHaveLength(5);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

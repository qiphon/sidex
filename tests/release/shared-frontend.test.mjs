import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';

const jobs = Bun.YAML.parse(readFileSync('.github/workflows/release.yml', 'utf8')).jobs;
const prepare = jobs['prepare-wasm'];
const native = jobs.build.steps;
const command = (steps, text) => steps.find(step => step.run?.includes(text));

test('frontend and WASM build concurrently and native jobs consume the matching frontend', () => {
  expect(prepare.strategy?.matrix.component).toEqual(['wasm', 'frontend']);
  expect(command(prepare.steps, 'bun run build').if).toContain("== 'frontend'");
  expect(command(prepare.steps, 'cargo build').if).toContain("== 'wasm'");
  const upload = prepare.steps.find(s => s.uses?.startsWith('actions/upload-artifact') && s.with.name.includes('frontend'));
  const download = native.find(s => s.uses?.startsWith('actions/download-artifact') && s.with.name.includes('frontend'));
  expect(upload.with.name).toContain('github.sha');
  expect(download.with.name).toBe(upload.with.name);
  expect(upload.with['if-no-files-found']).toBe('error');
});

test('native resources, compilation, signed bundling and archival remain separate ordered steps', () => {
  const sequence = ['bun scripts/stage-ai-server.js','bun scripts/stage-typescript-runtime.js','bun run tauri build','bun run tauri bundle'];
  const indices = sequence.map(cmd => native.indexOf(command(native, cmd)));
  expect(indices.every((n,i) => n >= 0 && (!i || indices[i-1] < n))).toBe(true);
  const compile = native[indices[2]], bundle = native[indices[3]];
  expect(compile.run).toContain('--no-bundle');
  expect(compile.run).toContain('--timings');
  for (const step of [compile, bundle]) {
    expect(step.run).toContain('--target ${{ matrix.target }}');
    expect(step.run).toContain('src-tauri/tauri.release.conf.json');
  }
  expect(bundle.env.TAURI_SIGNING_PRIVATE_KEY).toContain('secrets.TAURI_SIGNING_PRIVATE_KEY');
  expect(indices[3]).toBeLessThan(native.findIndex(s => s.name === 'Archive platform installers'));
});

test('the CI build hook verifies the prepared resources without rebuilding the frontend', () => {
  const compile = command(native, 'bun run tauri build');
  const ciConfig = 'src-tauri/tauri.prebuilt.conf.json';
  expect(compile.run).toContain('--config ' + ciConfig);
  expect(JSON.parse(readFileSync(ciConfig, 'utf8')).build.beforeBuildCommand)
    .toBe('bun scripts/verify-build-resources.js');
  const restore = command(native, 'tar -xzf');
  expect(restore.run).toContain('grep -Fq "$GITHUB_SHA" dist/index.html');
  expect(restore.run).toContain('bun scripts/postbuild.js');
  expect(native.indexOf(restore)).toBeLessThan(native.indexOf(compile));
});

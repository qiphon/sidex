import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';

const jobs = name => Bun.YAML.parse(readFileSync(`.github/workflows/${name}.yml`, 'utf8')).jobs;
const release = jobs('release');
const targets = ['aarch64-apple-darwin', 'x86_64-apple-darwin'];
const run = (job, command) => job.steps.findIndex(step => step.run?.includes(command));

test('only tag builds allocate Apple runners, including the optional Intel experiment', () => {
  expect(release.build.if).toBe("github.ref_type == 'tag'");
  expect(release['intel-arm-dmg'].if).toContain("github.ref_type == 'tag'");
  const preview = release.preview;
  expect(preview.if).toBe("github.ref_type != 'tag'");
  expect(preview.strategy.matrix.include).toEqual(release.build.strategy.matrix.include.filter(
    row => !row.target.endsWith('-apple-darwin')));
  expect(preview.steps).toEqual(release.build.steps);
  for (const name of ['build', 'test']) {
    for (const job of Object.values(jobs(name))) {
      if (/macos-/.test(JSON.stringify([job['runs-on'], job.strategy]))) {
        expect(job.if).toContain("github.ref_type == 'tag'");
      }
    }
  }
});

test('both cross builds consume the same stamped frontend, WASM and updater key', () => {
  const cross = release['macos-cross'];
  expect(cross.if).toBe("github.ref_type != 'tag'");
  expect(cross['runs-on']).toBe('ubuntu-24.04');
  expect(cross.strategy.matrix.target).toEqual(targets);
  expect(cross.needs).toBe('prepare-wasm');
  const build = run(cross, 'macos-cross.sh build');
  for (const action of ['release-version.mjs', 'verify-release-wasm.mjs', 'verify-build-resources.js', 'release/sidex-release-key']) {
    const index = run(cross, action);
    expect(index).toBeGreaterThanOrEqual(0);
    expect(index).toBeLessThan(build);
  }
  expect(cross.steps[build].env?.TAURI_SIGNING_PRIVATE_KEY).toBeUndefined();
  const artifact = cross.steps.find(s => s.uses?.includes('upload-artifact'));
  expect(artifact.with.name).toContain('matrix.target');
  expect(artifact.with['if-no-files-found']).toBe('error');
});

test('preview DMGs keep the Actions update channel and signed Universal archive', () => {
  const pack = release['macos-package'];
  expect(pack.needs).toBe('macos-cross');
  expect(pack['runs-on']).toBe('ubuntu-24.04');
  expect(pack.strategy.matrix.include).toEqual(release.build.strategy.matrix.include.filter(
    row => row.target.endsWith('-apple-darwin')));
  const sign = run(pack, 'tauri signer sign');
  expect(run(pack, 'package-macos.py')).toBeGreaterThanOrEqual(0);
  expect(sign).toBeGreaterThan(run(pack, 'package-macos.py'));
  expect(pack.steps[sign].if).toContain("matrix.target == 'universal-apple-darwin'");
  expect(pack.steps[sign].env.TAURI_SIGNING_PRIVATE_KEY).toContain('secrets.TAURI_SIGNING_PRIVATE_KEY');
  const archive = pack.steps.findIndex(s => s.name === 'Archive platform installers');
  expect(archive).toBeGreaterThan(sign);
  expect(pack.steps[archive]).toEqual(release.build.steps.find(s => s.name === 'Archive platform installers'));
  expect(pack.steps.findIndex(s => s.uses?.includes('action-gh-release'))).toBeGreaterThan(archive);
});

test.skipIf(process.platform === 'win32')('invalid Darwin target fails before any build or download', () => {
  for (const mode of ['build','check','test']) {
    const result = Bun.spawnSync(['bash', 'scripts/macos-cross.sh', mode, 'x86_64-unknown-linux-gnu']);
    expect(result.exitCode).not.toBe(0);
    expect(result.stderr.toString()).toContain('Unsupported macOS target');
  }
});

test('main and PRs compile the Darwin checks on Linux and tags still execute Mac tests', () => {
  const checks = jobs('build').check;
  const tests = jobs('test');
  for (const [job, mode] of [[checks, 'check'], [tests['rust-test'], 'test']]) {
    expect(job.strategy.matrix.include).toContainEqual({os: 'ubuntu-24.04', target: targets[0]});
    expect(run(job, 'macos-cross.sh ' + mode)).toBeGreaterThanOrEqual(0);
  }
  const native = tests['macos-test'];
  expect(native.if).toBe("github.ref_type == 'tag'");
  expect(native['runs-on']).toBe('macos-latest');
  expect(run(native, 'cargo test --manifest-path src-tauri/Cargo.toml')).toBeGreaterThan(0);
});

test('each preview image must round-trip before the updater is signed', () => {
  const pack = release['macos-package'];
  const verify = run(pack, 'dmg2img');
  expect(verify).toBeGreaterThan(run(pack, 'package-macos.py'));
  expect(verify).toBeLessThan(run(pack, 'tauri signer sign'));
  expect(pack.steps[verify].run).toContain('isoinfo -R');
  expect(pack.steps[verify].run).toContain('SideX.app/Contents/MacOS/SideX');
  expect(pack.steps[verify].run).toContain('llvm-lipo');
});

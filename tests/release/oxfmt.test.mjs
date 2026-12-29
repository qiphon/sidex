import { expect, test } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { fixture } from '../bun-migration/helpers.mjs';
import * as staging from '../../scripts/stage-typescript-runtime.js';

for (const platform of ['linux', 'darwin', 'win32']) {
  test(`Oxfmt includes the CLI, workers and native bindings for both ${platform} architectures`, async () => {
    const f = fixture('sidex-oxfmt-');
    try {
      const version = '0.85.0';
      for (const pkg of ['oxfmt', 'tinypool']) {
        f.write(`node_modules/${pkg}/package.json`, JSON.stringify({ version, type: 'module' }));
        f.write(`node_modules/${pkg}/LICENSE`, 'license');
        f.write(`node_modules/${pkg}/dist/${pkg === 'oxfmt' ? 'cli' : 'index'}.js`, 'js');
      }
      f.write('node_modules/oxfmt/dist/cli-worker.js', 'worker');
      const packages = [];
      await staging.stageOxfmtResources({ root: f.root, platform, unpack: async (spec, dest) => {
        packages.push(spec);
        const target = spec.split('binding-')[1].split('@')[0];
        fs.writeFileSync(path.join(dest, `oxfmt.${target}.node`), 'native');
      } });
      for (const arch of ['x64', 'arm64']) {
        const target = platform + '-' + arch + ({ linux: '-gnu', darwin: '', win32: '-msvc' })[platform];
        expect(packages).toContain(`@oxfmt/binding-${target}@${version}`);
        const dir = path.join(f.root, 'src-tauri/extension-host/runtime', platform + '-' + arch, 'oxfmt');
        for (const file of ['dist/cli.js', 'dist/cli-worker.js', 'package.json', 'LICENSE',
          'node_modules/tinypool/package.json', 'node_modules/tinypool/dist/index.js', `dist/oxfmt.${target}.node`]) {
          expect(fs.statSync(path.join(dir, file)).size).toBeGreaterThan(0);
        }
      }
    } finally { f.dispose(); }
  });
}

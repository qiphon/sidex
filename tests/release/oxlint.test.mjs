import { expect, test } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { fixture } from '../bun-migration/helpers.mjs';
import * as staging from '../../scripts/stage-typescript-runtime.js';

for (const platform of ['linux', 'darwin', 'win32']) {
  test(`Oxlint ships a matching native binding for both ${platform} architectures`, async () => {
    const f = fixture('sidex-oxlint-');
    try {
      const version = '1.100.0';
      f.write('node_modules/oxlint/package.json', JSON.stringify({ version, type: 'module' }));
      f.write('node_modules/oxlint/dist/cli.js', 'cli');
      f.write('node_modules/oxlint/LICENSE', 'license');
      const packages = [];
      await staging.stageOxlintResources({ root: f.root, platform, unpack: async (spec, dest) => {
        packages.push(spec);
        const target = spec.split('binding-')[1].split('@')[0];
        fs.mkdirSync(dest, { recursive: true });
        fs.writeFileSync(path.join(dest, `oxlint.${target}.node`), 'native');
      } });
      for (const arch of ['x64', 'arm64']) {
        const target = platform + '-' + arch + ({ linux: '-gnu', darwin: '', win32: '-msvc' })[platform];
        expect(packages).toContain(`@oxlint/binding-${target}@${version}`);
        const dir = path.join(f.root, 'src-tauri/extension-host/runtime', platform + '-' + arch, 'oxlint');
        for (const name of ['dist/cli.js', 'LICENSE', 'package.json', `dist/oxlint.${target}.node`]) {
          expect(fs.statSync(path.join(dir, name)).size).toBeGreaterThan(0);
        }
      }
    } finally { f.dispose(); }
  });
}

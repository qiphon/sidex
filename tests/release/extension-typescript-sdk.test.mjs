import { test } from 'bun:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fixture } from '../bun-migration/helpers.mjs';

function probe({ staged, checkout }) {
  const f = fixture('sidex-extension-sdk-');
  const app = checkout ? 'dev/src-tauri/extension-host' : 'resources/extension-host';
  const source = 'src-tauri/extension-host';
  const sdk = (dir, version) => {
    f.write(dir + '/package.json', JSON.stringify({ name: 'typescript', version, main: './lib/typescript.js' }));
    f.write(dir + '/lib/typescript.js', `exports.version = '${version}';`);
    f.write(dir + '/lib/tsserver.js', '// test server');
  };
  try {
    for (const name of fs.readdirSync(source).filter(name => name.endsWith('.cjs'))) {
      f.write(app + '/' + name, fs.readFileSync(path.join(source, name)));
    }
    if (staged) sdk(app + '/typescript', '5.6.3');
    else f.write(app + '/typescript/BUILD_RESOURCE_NOTICE.txt', 'not staged');
    if (checkout) sdk('dev/node_modules/typescript', '5.6.1');
    sdk('workspace/node_modules/typescript', '5.6.0');
    sdk('extension-local/node_modules/typescript', '5.3.0');
    f.write('extension-local/index.cjs', "module.exports = require('typescript').version;");
    const entry = f.write('extension/index.cjs', `
      const host = require(process.env.HOST);
      const { workspace } = require('vscode');
      const config = workspace.getConfiguration();
      const inspect = config.inspect('typescript.tsdk');
      const sdk = workspace.getConfiguration('typescript').get('tsdk');
      const local = require('../extension-local/index.cjs');
      let version, server;
      try {
        version = require('typescript').version;
        server = require('node:fs').realpathSync(require.resolve('typescript/lib/tsserver.js'));
      } catch (error) {
        if (error.code !== 'MODULE_NOT_FOUND') throw error;
      }
      host.handleMessage({ id: 1, type: 'setConfiguration', params: { settings: { 'typescript.tsdk': 'custom/lib' } } });
      const custom = config.inspect('typescript.tsdk').globalValue;
      console.log(JSON.stringify({ sdk, global: inspect.globalValue, workspace: inspect.workspaceValue, version, server, local, custom }));
    `);
    const { prepareBunVscodeShim, cleanupBunVscodeShim } = require(path.join(f.root, app, 'bun-vscode-shim.cjs'));
    const shim = prepareBunVscodeShim();
    const lib = path.join(f.root, staged ? app + '/typescript' : 'dev/node_modules/typescript', 'lib');
    try {
      const child = Bun.spawnSync([process.execPath, '--no-install', entry], {
        cwd: path.join(f.root, 'workspace'),
        env: { ...process.env, HOST: path.join(f.root, app, 'host.cjs'), NODE_PATH: shim.modules, SIDEX_BUN_SHIM_DIR: shim.root },
        timeout: 5000,
      });
      assert.equal(child.exitCode, 0, child.stderr.toString());
      return { result: JSON.parse(child.stdout.toString()), lib };
    } finally {
      cleanupBunVscodeShim(shim.root);
      if (staged || checkout) assert.ok(fs.existsSync(path.join(lib, 'typescript.js')));
    }
  } finally { f.dispose(); }
}

test('extensions without TypeScript can find the bundled compiler and tsserver while local packages and settings take priority', () => {
  const { result, lib } = probe({ staged: true, checkout: false });
  assert.deepEqual(result, { sdk: lib, global: lib, version: '5.6.3', server: path.join(lib, 'tsserver.js'), local: '5.3.0', custom: 'custom/lib' });
});

test('a development host uses its own installed TypeScript until the release SDK is staged', () => {
  const { result, lib } = probe({ staged: false, checkout: true });
  assert.equal(result.global, lib);
  assert.equal(result.version, '5.6.1');
  assert.equal(probe({ staged: true, checkout: true }).result.version, '5.6.3');
});

test('a missing host SDK never exposes an unrelated workspace installation as the global SDK', () => {
  const { result } = probe({ staged: false, checkout: false });
  assert.deepEqual(result, { local: '5.3.0', custom: 'custom/lib' });
});

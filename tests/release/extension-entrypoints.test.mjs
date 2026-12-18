import { expect, spyOn, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { prepareBunVscodeShim, cleanupBunVscodeShim } from '../../src-tauri/extension-host/bun-vscode-shim.cjs';
import { Language } from '../../src/vs/base/common/platform.ts';
import { URI } from '../../src/vs/base/common/uri.ts';
import { WebExtensionsScannerService } from '../../src/vs/workbench/services/extensionManagement/browser/webExtensionsScannerService.ts';

const command = 'reactNative.restartPackager';
const key = 'reactNative.command.restartPackager.title';
function manifest() {
  return {
    publisher: 'msjsdiag', name: 'vscode-react-native', version: '1.13.0', engines: { vscode: '^1.46.0' },
    main: '/dist/rn-extension', activationEvents: ['workspaceContains:metro.config.js'],
    contributes: { commands: [{ command, title: '%' + key + '%', category: 'React Native' }] }
  };
}

test('desktop host activates a slash-prefixed VSIX entry on its implicit command event', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sidex rn-'));
  const shim = prepareBunVscodeShim();
  try {
    mkdirSync(join(dir, 'dist'));
    writeFileSync(join(dir, 'package.json'), JSON.stringify(manifest()));
    writeFileSync(join(dir, 'dist/rn-extension.js'), `
      const vscode = require('vscode');
      exports.activate = () => vscode.commands.registerCommand('${command}', port => 'restart ' + port);
    `);
    const child = Bun.spawnSync([process.execPath, '-e', `
      const host = require('./src-tauri/extension-host/host.cjs');
      const request = (type, params) => host.handleMessage({ id: 1, type, params });
      await request('loadExtension', { extensionPath: process.env.FIXTURE });
      console.log(JSON.stringify(await request('executeCommand', { command: '${command}', args: [8081] })));
      process.exit(0);
    `], { env: { ...process.env, FIXTURE: dir, SIDEX_BUN_SHIM_DIR: shim.root, NODE_PATH: shim.modules }, timeout: 4000 });
    expect(child.exitCode).toBe(0);
    expect(JSON.parse(child.stdout.toString())).toEqual({ id: 1, result: 'restart 8081' });
  } finally {
    cleanupBunVscodeShim(shim.root);
    rmSync(dir, { recursive: true, force: true });
  }
});

for (const [locale, translations, expected] of [
  ['zh-cn', { 'zh-cn': { [key]: '重启包生成工具' } }, { value: '重启包生成工具', original: 'Restart Packager' }],
  ['fr-ca', { fr: { [key]: 'Redémarrer' } }, { value: 'Redémarrer', original: 'Restart Packager' }],
  ['es', { es: {} }, 'Restart Packager'],
  ['en', {}, 'Restart Packager']
]) {
  test('desktop profile resolves cached command titles from local VSIX files in ' + locale, async () => {
    const previous = globalThis.__SIDEX_TAURI__;
    const language = spyOn(Language, 'value').mockReturnValue(locale);
    globalThis.__SIDEX_TAURI__ = true;
    try {
      const files = new Map([['/ext/package.nls.json', { [key]: 'Restart Packager' }]]);
      for (const [lang, messages] of Object.entries(translations)) files.set('/ext/package.nls.' + lang + '.json', messages);
      const scanner = Object.assign(Object.create(WebExtensionsScannerService.prototype), {
        fileService: { exists: async uri => files.has(uri.path) },
        extensionResourceLoaderService: { readExtensionResource: async uri => JSON.stringify(files.get(uri.path)) },
        logService: console, productService: { version: '1.93.0' }, extensionsEnabledWithApiProposalVersion: []
      });
      const cached = { identifier: { id: 'msjsdiag.vscode-react-native' }, location: URI.file('/ext'), manifest: manifest(), defaultManifestTranslations: null };
      const scanned = await scanner.toScannedExtension(cached, false);
      expect(scanned.manifest.contributes.commands[0].title).toEqual(expected);
      expect(cached.manifest.contributes.commands[0].title).toBe('%' + key + '%');
    } finally {
      language.mockRestore();
      if (previous === undefined) delete globalThis.__SIDEX_TAURI__;
      else globalThis.__SIDEX_TAURI__ = previous;
    }
  });
}

test('missing or escaping entry points fail activation without claiming success', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sidex-entry-'));
  const shim = prepareBunVscodeShim();
  try {
    mkdirSync(join(dir, 'ext'));
    writeFileSync(join(dir, 'outside.js'), 'exports.activate = () => {};');
    const child = Bun.spawnSync([process.execPath, '-e', `
      const host = require('./src-tauri/extension-host/host.cjs');
      const fs = require('node:fs');
      const errors = [];
      for (const main of ['../outside.js', '/dist/missing']) {
        fs.writeFileSync(process.env.FIXTURE + '/package.json', JSON.stringify({ ...${JSON.stringify(manifest())}, main }));
        const { result } = await host.handleMessage({ type: 'loadExtension', params: { extensionPath: process.env.FIXTURE } });
        try { await host._activateExtension(result.extensionId); } catch (error) { errors.push(error.message); }
      }
      console.log(JSON.stringify(errors));
      process.exit(0);
    `], { env: { ...process.env, FIXTURE: join(dir, 'ext'), SIDEX_BUN_SHIM_DIR: shim.root, NODE_PATH: shim.modules }, timeout: 4000 });
    expect(child.exitCode).toBe(0);
    const errors = JSON.parse(child.stdout.toString());
    expect(errors).toHaveLength(2);
    expect(errors[0]).toContain('../outside.js');
    expect(errors[1]).toContain('/dist/missing');
  } finally {
    cleanupBunVscodeShim(shim.root);
    rmSync(dir, { recursive: true, force: true });
  }
});

test('desktop build stages all local extension host dependencies next to the server and worker', () => {
  const build = readFileSync('src-tauri/build.rs', 'utf8');
  for (const script of ['server.cjs', 'host.cjs']) {
    const source = readFileSync('src-tauri/extension-host/' + script, 'utf8');
    for (const [, dependency] of source.matchAll(/require\(['"]\.\/([^/'"]+\.cjs)['"]\)/g)) {
      expect(build).toContain('"' + dependency + '"');
    }
  }
});

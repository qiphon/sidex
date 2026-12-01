import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

test('full extension catalog preserves legacy theme IDs and upstream additions', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sidex-theme-catalog-'));
  try {
    fs.mkdirSync(path.join(root, 'scripts'));
    fs.mkdirSync(path.join(root, 'public'));
    fs.writeFileSync(path.join(root, 'package.json'), '{"type":"module"}');
    fs.copyFileSync('scripts/generate-extension-meta.js', path.join(root, 'scripts/generate-extension-meta.js'));
    fs.cpSync('resources/builtin-extensions', path.join(root, 'resources/builtin-extensions'), { recursive: true });
    const themeDir = path.join(root, 'extensions/theme-defaults');
    fs.cpSync('resources/builtin-extensions/theme-defaults', themeDir, { recursive: true });
    const manifestPath = path.join(themeDir, 'package.json');
    const nlsPath = path.join(themeDir, 'package.nls.json');
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    const nls = JSON.parse(fs.readFileSync(nlsPath, 'utf8'));
    // VS Code 1.115 renamed these four IDs and introduced two 2026 themes.
    for (const theme of manifest.contributes.themes) {
      if (['Default Dark+', 'Default Light+', 'Default Dark Modern', 'Default Light Modern'].includes(theme.id)) {
        theme.id = theme.id.slice('Default '.length);
      }
    }
    manifest.version = '10.0.0';
    manifest.contributes.themes.push({ id: 'Dark 2026', label: '%dark2026ThemeLabel%', uiTheme: 'vs-dark', path: './themes/2026-dark.json' });
    nls.dark2026ThemeLabel = 'Dark 2026';
    fs.copyFileSync(path.join(themeDir, 'themes/dark_modern.json'), path.join(themeDir, 'themes/2026-dark.json'));
    fs.writeFileSync(manifestPath, JSON.stringify(manifest));
    fs.writeFileSync(nlsPath, JSON.stringify(nls));
    // Simulate an incomplete cached catalog as well.
    fs.unlinkSync(path.join(themeDir, 'themes/light_modern.json'));

    const run = () => {
      const result = spawnSync(process.execPath, [path.join(root, 'scripts/generate-extension-meta.js')], { cwd: root, encoding: 'utf8' });
      assert.equal(result.status, 0, result.stderr);
      return JSON.parse(fs.readFileSync(path.join(root, 'extensions-meta.json'), 'utf8')).find(d => d.packageJSON.name === 'theme-defaults');
    };
    const descriptor = run();
    const themes = descriptor.packageJSON.contributes.themes;
    for (const id of ['Default Dark+', 'Default Light+', 'Default Dark Modern', 'Default Light Modern']) {
      assert.equal(themes.filter(t => t.id === id).length, 1, id);
      assert.ok(!themes.some(t => t.id === id.slice('Default '.length)), `duplicate renamed theme ${id}`);
    }
    const modern = themes.find(t => t.id === 'Default Dark Modern');
    assert.equal(descriptor.packageNLS[modern.label.slice(1, -1)], 'Dark Modern');
    assert.ok(themes.some(t => t.id === 'Dark 2026'));
    assert.equal(descriptor.packageNLS.dark2026ThemeLabel, 'Dark 2026');
    assert.ok(fs.existsSync(path.join(themeDir, 'themes/light_modern.json')));
    assert.deepEqual(JSON.parse(fs.readFileSync(manifestPath, 'utf8')), descriptor.packageJSON);
    assert.deepEqual(run(), descriptor, 'setup must be idempotent');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

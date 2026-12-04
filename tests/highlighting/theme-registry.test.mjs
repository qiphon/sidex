import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { build } from 'esbuild';

test('installed default themes resolve both current and legacy settings IDs', async () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'sidex-theme-registry-'));
  try {
    const outfile = path.join(temp, 'registry.cjs');
    await build({
      stdin: { contents: `
        export { ThemeRegistry } from './src/vs/workbench/services/themes/common/themeExtensionPoints.ts';
        export { ColorThemeData } from './src/vs/workbench/services/themes/common/colorThemeData.ts';
        export { URI } from './src/vs/base/common/uri.ts';
      `, resolveDir: process.cwd() },
      outfile, bundle: true, platform: 'node', format: 'cjs', logLevel: 'silent',
    });
    const { ThemeRegistry, ColorThemeData, URI } = createRequire(import.meta.url)(outfile);
    const manifest = JSON.parse(fs.readFileSync('resources/builtin-extensions/theme-defaults/package.json', 'utf8'));
    const extension = { extensionId: 'vscode.theme-defaults', extensionPublisher: 'vscode', extensionName: 'theme-defaults', extensionIsBuiltin: true };
    const themes = [...manifest.contributes.themes, { id: 'Light 2026', label: 'Light 2026', uiTheme: 'vs', path: './themes/2026-light.json' }]
      .map(theme => ColorThemeData.fromExtensionTheme(theme, URI.file(path.resolve('resources/builtin-extensions/theme-defaults', theme.path)), extension));
    const registry = Object.create(ThemeRegistry.prototype);
    registry.listedBuiltInThemes = [];
    registry.extensionThemes = themes;
    for (const id of ['Dark Modern', 'Light Modern', 'Dark+', 'Light+']) {
      const actual = registry.findThemeBySettingsId(id);
      assert.ok(actual, `theme ${id} must resolve`);
      assert.equal(registry.findThemeBySettingsId('Default ' + id), actual);
      assert.equal(registry.findThemeBySettingsId('not-installed', id), actual);
    }
    const darkModern = registry.findThemeBySettingsId('Dark Modern');
    await darkModern.ensureLoaded({ readExtensionResource: async uri => fs.readFileSync(uri.fsPath, 'utf8') });
    assert.ok(darkModern.isLoaded);
    assert.ok(darkModern.tokenColors.filter(rule => rule.settings?.foreground).length > 20);
    assert.equal(registry.findThemeBySettingsId('Light 2026').settingsId, 'Light 2026');
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
});

test('restoring a fully loaded theme publishes the token palette to active editors', () => {
  const source = fs.readFileSync('src/vs/workbench/services/themes/browser/workbenchThemeService.ts', 'utf8');
  const restore = source.slice(source.indexOf('public async restoreColorTheme('), source.indexOf('private updateDynamicCSSRules('));
  assert.match(restore, /await theme\.ensureLoaded\([^)]+\);[\s\S]*?await this\.applyTheme\(theme, undefined\);/);
});

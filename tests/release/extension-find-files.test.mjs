import { expect, test } from 'bun:test';
import { prepareBunVscodeShim, cleanupBunVscodeShim } from '../../src-tauri/extension-host/bun-vscode-shim.cjs';

// Run inside a private Bun shim with two roots, without a desktop process or
// a dependency on an installed CSS Peek extension.
function search(script) {
  const { root } = prepareBunVscodeShim();
  try {
    const result = Bun.spawnSync([process.execPath, '--no-install', '-e', `
      const path = require('node:path'), fs = require('node:fs');
      const host = require('./src-tauri/extension-host/host.cjs');
      const vs = globalThis.__sidex_vscode_shim__;
      const { workspace, RelativePattern } = vs;
      const home = process.env.SIDEX_BUN_SHIM_DIR;
      const first = path.join(home, 'app'), second = path.join(home, 'app-other');
      for (const file of ['app/site.css','app/style.css.map','app/src/main.scss','app/src/theme/colors.less',
          'app/dist/out.css','app/node_modules/lib/main.css','app/.hidden.css','app-other/other.css']) {
        const target = path.join(home, file);
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.writeFileSync(target, '.style {color:red;}');
      }
      host.handleMessage({type:'initialize',params:{workspaceFolders:[first, second]}});
      const find = async (...args) => (await workspace.findFiles(...args))
        .map(uri => path.relative(home, uri.fsPath).split(path.sep).join('/')).sort();
      ${script}
    `], { env: { ...process.env, SIDEX_BUN_SHIM_DIR: root }, timeout: 5000 });
    expect(result.exitCode, result.stderr.toString()).toBe(0);
    return JSON.parse(result.stdout.toString());
  } finally { cleanupBunVscodeShim(root); }
}

test('CSS Peek indexes brace globs within its own workspace and honors grouped exclusions', () => {
  const found = search(`
    const include = new RelativePattern(workspace.workspaceFolders[0], '**/*.{css,scss,less}');
    const exclude = '{**/node_modules/**,**/bower_components/**,**/.git/**,**/dist/**,**/build/**,**/.next/**,**/out/**,**/coverage/**}';
    console.log(JSON.stringify(await find(include, exclude)));
  `);
  expect(found).toEqual(['app/.hidden.css', 'app/site.css', 'app/src/main.scss', 'app/src/theme/colors.less']);
});

test('findFiles scopes nested include and exclude patterns and distinguishes null from configured exclusions', () => {
  const found = search(`
    const scoped = new RelativePattern(path.join(first, 'src'), '**/*');
    const excluded = new RelativePattern(vs.Uri.file(first), 'src/theme/**');
    await workspace.getConfiguration('files').update('exclude', {'**/site.css':true, '**/other.css':false});
    console.log(JSON.stringify([
      await find(scoped, excluded),
      await find('*.css'),
      await find('*.css', null),
      await find(new RelativePattern(second, '*.css'), null),
    ]));
  `);
  expect(found).toEqual([
    ['app/src/main.scss'],
    ['app-other/other.css', 'app/.hidden.css'],
    ['app-other/other.css', 'app/.hidden.css', 'app/site.css'],
    ['app-other/other.css'],
  ]);
});

test('findFiles stops at zero, a positive limit, cancellation or no open folders', () => {
  const found = search(`
    const css = '**/*.css';
    const zero = await find(css, null, 0);
    const limited = await find(css, null, 1);
    const cancelled = await find(css, null, undefined, {isCancellationRequested:true});
    host.handleMessage({type:'initialize',params:{workspaceFolders:[]}});
    console.log(JSON.stringify([zero, limited.length, cancelled, await find(new RelativePattern(first, css))]));
  `);
  expect(found).toEqual([[], 1, [], []]);
});

test('sibling prefixes stay separate and nested workspace roots own their files exactly once', () => {
  const result = search(`
    const sibling = vs.Uri.file(path.join(second, 'other.css'));
    const nested = path.join(first, 'src');
    const child = vs.Uri.file(path.join(nested, 'theme', 'colors.less'));
    const outside = vs.Uri.file(first + '-external/site.css');
    host.handleMessage({type:'initialize',params:{workspaceFolders:[first, second, nested]}});
    console.log(JSON.stringify({
      owners: [sibling,child,outside].map(uri => workspace.getWorkspaceFolder(uri)?.name),
      relative: [workspace.asRelativePath(child), workspace.asRelativePath(child.fsPath, false), workspace.asRelativePath(sibling, true)],
      files: await find('**/*.less')
    }));
  `);
  expect(result).toEqual({
    owners: ['app-other','src',null],
    relative: ['src/theme/colors.less','theme/colors.less','app-other/other.css'],
    files: ['app/src/theme/colors.less'],
  });
});

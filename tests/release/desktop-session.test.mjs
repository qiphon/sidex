import { expect, test } from 'bun:test';
import { URI } from '../../src/vs/base/common/uri.ts';

const folder = URI.file('/projects/中文 #1').toString();
const workspace = URI.file('/projects/两个 项目.code-workspace').toString();

function desktop() {
  const db = new Map();
  const invoke = async (command, { key, value, path }) => {
    switch (command) {
      case 'storage_get': return db.get(key) ?? null;
      case 'storage_set': db.set(key, value); return;
      case 'storage_delete': db.delete(key); return;
      case 'stat':
        if (path === URI.parse(folder).fsPath) return { is_dir: true, is_file: false };
        if (path === URI.parse(workspace).fsPath) return { is_dir: false, is_file: true };
        throw new Error('ENOENT');
      default: throw new Error('Unexpected invoke ' + command);
    }
  };
  return { db, async boot(params = {}, request = null) {
    const { resolveDesktopSession } = await import('../../src/desktop-session.ts');
    return resolveDesktopSession(new URLSearchParams(params), request, invoke);
  } };
}

test('cold launch reuses the local folder or workspace identity used by editor storage', async () => {
  const { boot } = desktop();
  expect((await boot()).target).toBeUndefined();
  await boot({ folder });
  expect((await boot()).target).toEqual({ kind: 'folder', uri: folder });
  await boot({ workspace });
  expect((await boot()).target).toEqual({ kind: 'workspace', uri: workspace });
});

test('CLI paths and explicit empty windows take precedence over the remembered project', async () => {
  const { boot } = desktop();
  await boot({ workspace });
  const request = { path: URI.parse(folder).fsPath, isDirectory: true, add: false };
  expect((await boot({}, request)).target).toEqual({ kind: 'folder', uri: folder });
  expect((await boot({}, { newWindow: true })).target).toBeUndefined();
  expect((await boot()).target).toEqual({ kind: 'folder', uri: folder });
  expect((await boot({ workspace }, { ...request, add: true })).target).toEqual({ kind: 'workspace', uri: workspace });
  expect((await boot({}, { path: '/notes.txt', isDirectory: false })).target).toBeUndefined();
  expect((await boot()).target).toBeUndefined();
});

test('a missing, malformed or non-local project cannot trap the workbench at startup', async () => {
  const { db, boot } = desktop();
  await boot({ folder: URI.file('/deleted').toString() });
  expect((await boot()).target).toBeUndefined();
  await boot({ folder });
  const key = [...db.keys()][0];
  for (const raw of ['{', 'null', '{"kind":"folder","uri":"https://example.org"}', JSON.stringify({ kind: 'workspace', uri: folder })]) {
    db.set(key, raw);
    expect((await boot()).target).toBeUndefined();
  }
  const { resolveDesktopSession } = await import('../../src/desktop-session.ts');
  const offline = async () => { throw new Error('storage unavailable'); };
  expect((await resolveDesktopSession(new URLSearchParams(), null, offline)).target).toBeUndefined();
  expect((await resolveDesktopSession(new URLSearchParams({ folder }), null, offline)).target.uri).toBe(folder);
});

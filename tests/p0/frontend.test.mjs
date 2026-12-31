import assert from 'node:assert/strict';
import { test, before, after } from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build } from 'esbuild';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const extDir = 'src/vs/workbench/contrib/extensions/browser';
const fsDir = 'src/vs/platform/files/browser';
const uri = 'file:///p0/workspace/a.ts';
let temp;
let bridge;
let filesystem;
let transport;

// Only the Tauri IPC boundary is mocked. All calls and payload conversion
// go through the actual SideX frontend module being tested.
const mockTauri = {
  name: 'p0-mock-tauri-transport',
  setup(builder) {
    builder.onResolve({ filter: /^@tauri-apps\/api\/(core|event)$/ }, ({ path }) => ({ path, namespace: 'p0-tauri' }));
    builder.onLoad({ filter: /.*/, namespace: 'p0-tauri' }, ({ path }) => ({
      contents: path.endsWith('/core')
        ? 'export const invoke = (command, args, options) => globalThis.__sidexP0Invoke(command, args, options);'
        : 'export const listen = async () => () => {};',
      loader: 'js',
    }));
  },
};

async function loadProduction(name, source, exports = '') {
  const entry = resolve(root, source);
  assert.ok(existsSync(entry), `P0 contract not implemented: ${source}`);
  const outfile = join(temp, `${name}.mjs`);
  await build({
    stdin: { contents: `export * from ${JSON.stringify(entry)};\n${exports}`, resolveDir: root, loader: 'ts' },
    bundle: true, format: 'esm', platform: 'node', outfile,
    tsconfig: join(root, 'tsconfig.json'), plugins: [mockTauri],
  });
  return import(pathToFileURL(outfile).href);
}

before(async () => {
  temp = await mkdtemp(join(tmpdir(), 'sidex-p0-js-'));
  globalThis.__sidexP0Invoke = (...args) => transport(...args);
  bridge = await loadProduction('bridge', `${extDir}/extensionPlatformClient.ts`);
  filesystem = await loadProduction('filesystem', `${fsDir}/tauriFileSystemProvider.ts`,
    `export { URI } from ${JSON.stringify(resolve(root, 'src/vs/base/common/uri.ts'))};\n`
    + `export { FileType } from ${JSON.stringify(resolve(root, fsDir, '../common/files.ts'))};\n`
    + `export { CancellationToken } from ${JSON.stringify(resolve(root, 'src/vs/base/common/cancellation.ts'))};`);
});

after(async () => {
  delete globalThis.__sidexP0Invoke;
  if (temp) await rm(temp, { recursive: true, force: true });
});

const edit = (start, end, text) => ({ range: { start: { line: 0, character: start }, end: { line: 0, character: end } }, text });

test('P0.2 open sends complete content and version exactly once', async () => {
  const calls = [];
  transport = async (...args) => { calls.push(args); };
  await bridge.wasmSyncDocument(uri, 'typescript', 'const emoji = "😀";', 7);
  assert.deepEqual(calls.map(([command, args]) => [command, args]), [
    ['wasm_sync_document', { uri, languageId: 'typescript', text: 'const emoji = "😀";', version: 7 }],
  ]);
});

test('P0.2 close forwards the URI and releases the document', async () => {
  const calls = [];
  transport = async (...args) => { calls.push(args); };
  await bridge.wasmCloseDocument(uri);
  assert.deepEqual(calls.map(([cmd, args]) => [cmd, args]), [['wasm_close_document', { uri }]]);
});

test('P0.2 edit forwards ranges and base/version instead of full document', async () => {
  const calls = [];
  transport = async (...args) => { calls.push(args); };
  assert.equal(typeof bridge.wasmApplyDocumentChanges, 'function', 'incremental IPC API is not implemented');
  await bridge.wasmApplyDocumentChanges(uri, 'typescript', 7, 8, [edit(3, 3, '新')]);
  assert.deepEqual(calls.map(([cmd, args]) => [cmd, args]), [[
    'wasm_apply_document_changes', { uri, languageId: 'typescript', previousVersion: 7, version: 8, changes: [edit(3, 3, '新')] },
  ]]);
  assert.ok(JSON.stringify(calls).length < 512);
});

test('P0.2 multi-cursor edit retains order and UTF-16 offsets', async () => {
  const calls = [];
  transport = async (...args) => { calls.push(args); };
  assert.equal(typeof bridge.wasmApplyDocumentChanges, 'function', 'incremental IPC API is not implemented');
  const changes = [edit(8, 9, '😀'), edit(0, 2, '你好')];
  await bridge.wasmApplyDocumentChanges(uri, 'typescript', 10, 11, changes);
  assert.deepEqual(calls[0][1].changes, changes);
  assert.equal(calls[0][1].previousVersion, 10);
  assert.equal(calls[0][1].version, 11);
});

test('P0.2 version mismatch is reported so caller can resync', async () => {
  transport = async () => { throw new Error('stale document version'); };
  assert.equal(typeof bridge.wasmApplyDocumentChanges, 'function', 'incremental IPC API is not implemented');
  await assert.rejects(bridge.wasmApplyDocumentChanges(uri, 'typescript', 1, 2, [edit(0, 1, 'a')]), /stale document version/);
});

async function syncQueue() {
  // Explicit test-first contract for the queue used by the extension host.
  const { DocumentSyncQueue } = await loadProduction('sync-queue', `${extDir}/documentSyncQueue.ts`);
  assert.equal(typeof DocumentSyncQueue, 'function');
  const events = [];
  const queue = new DocumentSyncQueue({
    open: async (doc) => { events.push(['open', doc]); },
    change: async (doc) => { events.push(['change', doc]); },
    close: async (uri) => { events.push(['close', uri]); },
  });
  return { queue, events };
}

test('P0.2 rapid input coalesces ordered incremental edits without repeating open', { timeout: 5000 }, async () => {
  const { queue, events } = await syncQueue();
  await queue.open({ uri, languageId: 'typescript', version: 1, text: 'abc' });
  const a = queue.change({ uri, languageId: 'typescript', previousVersion: 1, version: 2, changes: [edit(3, 3, 'd')] });
  const b = queue.change({ uri, languageId: 'typescript', previousVersion: 2, version: 3, changes: [edit(4, 4, 'e')] });
  await queue.flush(uri);
  await Promise.all([a, b]);
  assert.equal(events.filter(([kind]) => kind === 'open').length, 1);
  const pending = events.filter(([kind]) => kind === 'change');
  assert.equal(pending.length, 1);
  assert.equal(pending[0][1].previousVersion, 1);
  assert.equal(pending[0][1].version, 3);
  assert.deepEqual(pending[0][1].changes, [edit(3, 3, 'd'), edit(4, 4, 'e')]);
});

test('P0.2 closing waits for queued edits and rejects future changes', { timeout: 5000 }, async () => {
  const { queue, events } = await syncQueue();
  await queue.open({ uri, languageId: 'typescript', version: 1, text: 'a' });
  const pending = queue.change({ uri, languageId: 'typescript', previousVersion: 1, version: 2, changes: [edit(1, 1, 'b')] });
  await queue.close(uri);
  await pending;
  assert.deepEqual(events.map(([kind]) => kind), ['open', 'change', 'close']);
  await assert.rejects(queue.change({ uri, languageId: 'typescript', previousVersion: 2, version: 3, changes: [edit(2, 2, 'c')] }));
});

function provider() {
  const instance = new filesystem.TauriFileSystemProvider();
  return { instance, resource: filesystem.URI.file('/p0/workspace/binary.dat') };
}

test('P0.4 tree listing requests only names and types in one IPC call', async () => {
  const { instance } = provider();
  const folder = filesystem.URI.file('/p0/workspace');
  const calls = [];
  transport = async (command, args) => {
    calls.push([command, args]);
    return [
      { name: 'src', is_dir: true, is_symlink: false },
      { name: 'link', is_dir: false, is_symlink: true },
      { name: '文档.kt', is_dir: false, is_symlink: false }
    ];
  };
  try {
    const { Directory, SymbolicLink, File } = filesystem.FileType;
    assert.deepEqual(await instance.readdir(folder), [['src', Directory], ['link', SymbolicLink], ['文档.kt', File]]);
    assert.deepEqual(calls, [['read_dir', { path: folder.fsPath, lightweight: true }]]);
  } finally { instance.dispose(); }
});

test('P0.4 accepts binary response, including byte values 0 and 255', async () => {
  const { instance, resource } = provider();
  const payload = Uint8Array.of(0, 128, 255, 10, 13);
  transport = async () => payload.buffer.slice(0);
  try { assert.deepEqual(await instance.readFile(resource), payload); }
  finally { instance.dispose(); }
});

test('P0.4 legacy number-array response remains byte-for-byte compatible', async () => {
  const { instance, resource } = provider();
  transport = async () => [0, 255, 1, 128];
  try { assert.deepEqual(await instance.readFile(resource), Uint8Array.of(0, 255, 1, 128)); }
  finally { instance.dispose(); }
});

function binaryBody(args) {
  if (args instanceof ArrayBuffer) return new Uint8Array(args);
  if (ArrayBuffer.isView(args)) return new Uint8Array(args.buffer, args.byteOffset, args.byteLength);
  if (args?.content instanceof ArrayBuffer) return new Uint8Array(args.content);
  if (ArrayBuffer.isView(args?.content)) return new Uint8Array(args.content.buffer, args.content.byteOffset, args.content.byteLength);
  return null;
}

test('P0.4 write preserves byte window of a Uint8Array view without number-array expansion', async () => {
  const { instance, resource } = provider();
  const backing = Uint8Array.of(90, 0, 255, 13, 10, 91);
  const view = backing.subarray(1, 5);
  let sent;
  transport = async (_command, args) => { sent = args; };
  try {
    await instance.writeFile(resource, view, { create: true, overwrite: true });
    const bytes = binaryBody(sent);
    assert.ok(bytes, 'write must transfer a binary body, not a JSON number array');
    assert.deepEqual(bytes, view);
  } finally { instance.dispose(); }
});

test('P0.4 10 MiB file transfers binary bytes, not expanded JSON', async () => {
  const { instance, resource } = provider();
  const content = Uint8Array.from({ length: 10 * 1024 * 1024 }, (_, i) => i & 255);
  let byteCount = 0;
  let calls = 0;
  transport = async (_command, args) => {
    ++calls;
    const bytes = binaryBody(args);
    assert.ok(bytes, 'large writes must not serialize number arrays');
    const expected = content.subarray(byteCount, byteCount + bytes.byteLength);
    assert.deepEqual(bytes, expected);
    byteCount += bytes.byteLength;
  };
  try {
    await instance.writeFile(resource, content, { create: true, overwrite: true });
    assert.ok(calls > 0);
    assert.equal(byteCount, content.byteLength);
  } finally { instance.dispose(); }
});

test('P0.4 read errors propagate instead of returning incorrect data', async () => {
  const { instance, resource } = provider();
  transport = async () => { throw new Error('no such file'); };
  try { await assert.rejects(instance.readFile(resource), /no such file/); }
  finally { instance.dispose(); }
});

test('P0.4 streamed read requests bounded chunks and produces exact bytes', { timeout: 5000 }, async () => {
  const { instance, resource } = provider();
  const source = Uint8Array.from({ length: 2 * 1024 * 1024 + 13 }, (_, i) => i & 255);
  const calls = [];
  transport = async (command, args) => {
    assert.equal(command, 'read_file_chunk');
    const { offset, length } = args;
    assert.ok(length > 0 && length <= 1024 * 1024);
    calls.push({ offset, length });
    return source.slice(offset, offset + length).buffer;
  };
  try {
    assert.equal(typeof instance.readFileStream, 'function', 'streaming file API is not implemented');
    const stream = instance.readFileStream(resource, {}, filesystem.CancellationToken.None);
    const actual = await new Promise((resolve, reject) => {
      const chunks = [];
      stream.on('error', reject);
      stream.on('end', () => resolve(Buffer.concat(chunks.map(chunk => Buffer.from(chunk)))));
      stream.on('data', chunk => chunks.push(chunk));
    });
    assert.deepEqual(actual, Buffer.from(source));
    assert.ok(calls.length >= 3);
    assert.equal(calls[0].offset, 0);
  } finally { instance.dispose(); }
});

async function indexingController(transport) {
  const { IndexRefreshController } = await loadProduction('index-refresh', 'src/vs/workbench/contrib/sidexChat/browser/indexRefreshController.ts');
  assert.equal(typeof IndexRefreshController, 'function');
  return new IndexRefreshController(transport);
}

test('P0.5 repeat refresh uses delta operation, never rebuild in timer path', { timeout: 5000 }, async () => {
  const calls = [];
  const controller = await indexingController({
    build: async root => { calls.push(['build', root]); },
    refresh: async root => { calls.push(['refresh', root]); },
  });
  try {
    await controller.activate('/workspace/a');
    await controller.refresh();
    await controller.refresh();
    assert.deepEqual(calls, [['build', '/workspace/a'], ['refresh', '/workspace/a'], ['refresh', '/workspace/a']]);
  } finally { controller.dispose(); }
});

test('P0.5 overlapping refresh triggers share one in-flight job', { timeout: 5000 }, async () => {
  let release;
  let entered;
  const started = new Promise(resolve => { entered = resolve; });
  const held = new Promise(resolve => { release = resolve; });
  let refreshes = 0;
  const controller = await indexingController({ build: async () => {}, refresh: async () => { refreshes++; entered(); await held; } });
  try {
    await controller.activate('/workspace/a');
    const first = controller.refresh();
    await started;
    const second = controller.refresh();
    release();
    await Promise.all([first, second]);
    assert.equal(refreshes, 1);
  } finally { release(); controller.dispose(); }
});

test('P0.5 workspace switch indexes new root, disposal prevents new work', { timeout: 5000 }, async () => {
  const calls = [];
  const controller = await indexingController({ build: async root => { calls.push(['build', root]); }, refresh: async root => { calls.push(['refresh', root]); } });
  await controller.activate('/workspace/a');
  await controller.activate('/workspace/b');
  await controller.refresh();
  controller.dispose();
  // A stale timer must be harmless after disposal.
  await controller.refresh();
  assert.deepEqual(calls, [['build', '/workspace/a'], ['build', '/workspace/b'], ['refresh', '/workspace/b']]);
});

test('file write failures still reject and forward only safe error metadata', async () => {
  const { instance, resource } = provider();
  const prior = globalThis.__TAURI_INTERNALS__;
  const reports = [];
  globalThis.__TAURI_INTERNALS__ = { invoke: async (cmd, args) => reports.push([cmd, args]) };
  transport = async () => { throw Error('Permission denied /private/file'); };
  try {
    await assert.rejects(instance.writeFile(resource, Uint8Array.of(1), {}));
    assert.deepEqual(reports, [['runtime_error_report', { operation: 'file.write', reason: 'permission' }]]);
  } finally {
    globalThis.__TAURI_INTERNALS__ = prior;
    instance.dispose();
  }
});

import { test, expect } from 'bun:test';
import { URI } from '../../src/vs/base/common/uri.ts';
import * as format from '../../src/vs/editor/contrib/format/browser/formatLog.ts';

test('concurrent format logs use one rotating local file, without source, raw failures or lost results', async () => {
  const entries = [];
  const windows = [];
  const create = [];
  const log = { info: text => windows.push(text), warn: text => windows.push(text), error: text => windows.push(text) };
  const { LocalFormatLog } = await import('../../src/vs/workbench/contrib/format/browser/formatLocalLog.ts');
  const store = new LocalFormatLog(log, async (cmd, args) => {
    if (cmd === 'get_user_data_dir') return '/tmp/示例/UserData';
    if (cmd === 'log_create_logger') { create.push(args); return 'format-1'; }
    if (cmd === 'log_write') { entries.push(args); return; }
    throw new Error('unexpected command');
  });
  const model = { getLanguageId: () => 'typescript', uri: URI.file('/code/foo.ts'), getValue: () => 'private source' };
  try {
    const tokens = Array.from({ length: 5 }, () => ({}));
    const completions = tokens.map(token => format.startFormatLog(log, model, { displayName: 'Oxc' }, 'document', token));
    format.reportFormatDetails(tokens[0], { source: 'explicit', configPath: '/tmp/example.json', requestedConfigPath: '~/example.json' });
    format.reportFormatDetails(tokens[1], { result: 'failed', reason: 'config-not-found' });
    format.reportFormatDetails(tokens[2], { result: 'failed', reason: 'private source' });
    completions[1]('unchanged');
    completions[0]('applied', 1);
    completions[0]('failed');
    completions[2]('failed');
    completions[3]('cancelled');
    completions[4]('unchanged');
    expect((await store.resource()).fsPath).toBe('/tmp/示例/logs/format.log');
    expect(create).toEqual([expect.objectContaining({ filepath: '/tmp/示例/logs/format.log', rotating: true })]);
    expect(entries.map(e => e.message)).toEqual(windows);
    expect(entries.map(e => e.level)).toEqual([4, 2, 4, 2, 2]);
    expect(entries[0].message).toContain('reason=config-not-found');
    expect(entries[1].message).toContain('requestedConfigPath="~/example.json"');
    expect(entries[1].message).toContain('configPath="/tmp/example.json"');
    expect(entries[3].message).toContain('result=cancelled');
    expect(entries[4].message).toContain('result=unchanged');
    expect(JSON.stringify(windows)).not.toContain('private source');
  } finally {
    store.dispose();
  }
});

test('a write failure releases the logger, omits credentials and allows the next result to persist', async () => {
  const { LocalFormatLog } = await import('../../src/vs/workbench/contrib/format/browser/formatLocalLog.ts');
  const logs = [], drops = [], writes = [];
  const log = { info: text => logs.push(text), warn: text => logs.push(text), error: text => logs.push(text) };
  let id = 0;
  const store = new LocalFormatLog(log, async (cmd, args) => {
    if (cmd === 'get_user_data_dir') return '/tmp/UserData';
    if (cmd === 'log_create_logger') return String(++id);
    if (cmd === 'log_drop') drops.push(args.loggerId);
    if (cmd === 'log_write') {
      if (args.loggerId === '1') throw Error('unsafe raw error');
      writes.push(args.message);
    }
  });
  for (let i = 0; i < 2; i++) {
    const token = {};
    const done = format.startFormatLog(log, { uri: URI.file('/foo.ts'), getLanguageId: () => 'typescript' },
      { displayName: 'Oxc' }, 'document', token);
    format.reportFormatDetails(token, { source: 'explicit', requestedConfigPath: 'https://name:unsafe@example.com/path?token=unsafe',
      configPath: '/foo/https://name:unsafe@example.com/path?token=unsafe', result: 'failed' });
    done('failed');
  }
  await store.resource();
  store.dispose();
  await Bun.sleep(0);
  expect(drops).toEqual(['1', '2']);
  expect(writes.length).toBe(1);
  expect(JSON.stringify([logs, writes])).not.toContain('unsafe');
});

test('format commands with no applicable formatter produce a skipped result', () => {
  const result = Bun.spawnSync([process.execPath, '-e', `
    import assert from 'node:assert/strict';
    globalThis.window = globalThis;
    globalThis.location = new URL('tauri://localhost/');
    globalThis.document = Object.assign(new EventTarget(), {hasFocus: () => true});
    globalThis.addEventListener = globalThis.removeEventListener = () => {};
    globalThis.MouseEvent = class extends Event {};
    const { onDidLogFormat } = await import('./src/vs/editor/contrib/format/browser/formatLog.ts');
    const { getDocumentFormattingEditsUntilResult, getDocumentRangeFormattingEditsUntilResult } =
      await import('./src/vs/editor/contrib/format/browser/format.ts');
    const { CancellationToken } = await import('./src/vs/base/common/cancellation.ts');
    const model = { uri: { scheme: 'file', fsPath: '/file' }, getLanguageId: () => 'unknown' };
    const empty = { ordered: () => [] };
    const features = { documentFormattingEditProvider: empty, documentRangeFormattingEditProvider: empty };
    const entries = [];
    onDidLogFormat(e => entries.push(e.message));
    await getDocumentFormattingEditsUntilResult({}, features, model, {}, CancellationToken.None);
    await getDocumentRangeFormattingEditsUntilResult({}, features, model, {}, {}, CancellationToken.None);
    assert.equal(entries.length, 2);
    assert.ok(entries.every(line => line.includes('result=skipped') && line.includes('reason=no-provider-selected')));
    process.exit(0);
  `], { timeout: 6000 });
  expect(result.exitCode, result.stderr.toString()).toBe(0);
});

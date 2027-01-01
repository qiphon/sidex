import { test, expect } from 'bun:test';
import { readFileSync } from 'node:fs';
import { transformSync } from 'esbuild';
import { URI } from '../../src/vs/base/common/uri.ts';

test('extension timeline pages the active resource and only resolves an MCP definition upon selection', async () => {
  const source = readFileSync('src/vs/workbench/contrib/extensions/browser/workbenchProviders.ts', 'utf8');
  const methods = source.slice(source.indexOf('private async showTimeline()'), source.indexOf('private registerRepository('));
  const { code } = transformSync('class Bridge { ' + methods + ' }', { loader: 'ts' });
  const Bridge = new Function('URI', 'IQuickInputService', 'IDialogService', code + 'return Bridge;')(URI, 'pick', 'dialog');
  const bridge = new Bridge();
  const resource = URI.file('/tmp/example.ts');
  let opened;
  const requests = [];
  const responses = [
    [{ key: 'timeline:1', label: 'File', schemes: ['file'] }],
    { items: [], cursor: 'more' },
    { items: [{ label: 'rev', resourceUri: resource.toString(), timestamp: 0 }] },
    [{ key: 'mcp:2', label: 'MCP' }],
    [{ label: 'demo', transport: 'stdio', handle: 11 }],
    { label: 'demo', transport: 'stdio' }
  ];
  bridge.request = async message => { requests.push(message); return responses.shift(); };
  bridge.instantiation = { invokeFunction: fn => fn({ get: () => ({ pick: async choices => choices[0], info() {} }) }) };
  bridge.editorService = { activeEditor: { resource }, openEditor: async input => { opened = input.resource; } };
  await bridge.showTimeline();
  expect(requests[1].uri).toBe(resource.toString());
  expect(requests[2].cursor).toBe('more');
  expect(opened.fsPath).toBe(resource.fsPath);
  await bridge.showMcp();
  expect(requests.at(-1)).toEqual({ op: 'mcpResolve', key: 'mcp:2', handle: 11 });
});

test('cell status bridge refreshes on changes and never retains a detached provider', async () => {
  const { cellStatus } = await import('../../src/vs/workbench/contrib/notebook/common/cellStatus.ts');
  const changes = [];
  const listener = cellStatus.onDidChange(() => changes.push(cellStatus.available));
  const hook = cellStatus.register('provider:1', async data => data.uri);
  expect(await cellStatus.request({ op: 'cellStatus', uri: 'file:///example.ipynb' })).toBe('file:///example.ipynb');
  hook.dispose();
  expect(cellStatus.available).toBe(false);
  expect(changes).toEqual([true, false]);
  listener.dispose();
});

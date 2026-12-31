import { expect, test } from 'bun:test';
import ts from 'typescript';
import { readFileSync } from 'node:fs';

const src = readFileSync('src/vs/workbench/contrib/sidexChat/browser/sidexChatService.ts', 'utf8').replaceAll('\r\n','\n');
const method = (start, end) => src.slice(src.indexOf(start, src.indexOf('export class SidexChatService')), src.indexOf(end, src.indexOf(start, src.indexOf('export class SidexChatService'))));
const code = ts.transpileModule('class SidexChatService {' + [
  method('sendMessage(text:', 'private _ensureSessionId('),
  method('private async _sendWithContext(', 'private _buildRecentEditContext('),
  method('private _setStreaming(', 'private _scheduleReconnect('),
  method('clearMessages():', 'getSavedSessions():'),
  method('async loadSessionAsync(', 'async deleteSession('),
  method('stopStreaming():', 'private async _handleLocalToolRequest('),
  'static _getTauriInvoke() {return async () => [];} get isStreaming(){return this._isStreaming;}'
].join('\n') + '}', {compilerOptions:{target:ts.ScriptTarget.ES2022}}).outputText;
const Chat = new Function('LOCAL_TOOLS_SUPPORTED','WebSocket',code + '; return SidexChatService;')(()=>true,{OPEN:1});
const flush = () => new Promise(done => setImmediate(done));
function harness() {
  const sent = [];
  const errors = [];
  const context = Promise.withResolvers();
  const chat = Object.assign(new Chat(), {
    _ws: {send: raw => sent.push(JSON.parse(raw)), readyState: 1}, _sessionId:'first', _connectionState:'connected',
    _serverModel:'fixture', _availableModels:[{id:'fixture'}], _isStreaming:false, workspacePath:'/app',
    _messages:[], _persistedMessages:new Set(), _enqueueUserMessage() {}, _ensureSessionId() { return this._sessionId; },
    _onDidChangeMessages:{fire(){}}, _onDidChangeStreaming:{fire(){}}, _onDidReceiveChunk:{fire: msg => errors.push(msg)},
    _gatherWorkspaceContext:() => ({cwd:'/app', openFiles:[]}), _buildRecentEditContext:() => '',
    _indexing:{ ensureContext: () => context.promise }, _localExecutor:{ execute: async () => ({output:'foo'}) }
  });
  return { chat, context, sent, errors };
}

for (const action of ['stop','clear','session','workspace']) {
  test('cancel an indexed chat turn on ' + action + ' before context arrives', async () => {
    const { chat, context, sent, errors } = harness();
    chat.sendMessage('@codebase old');
    expect(chat.isStreaming).toBe(true);
    if (action === 'stop') chat.stopStreaming();
    if (action === 'clear') chat.clearMessages();
    if (action === 'session') await chat.loadSessionAsync('other');
    if (action === 'workspace') chat.workspacePath = '/other';
    context.resolve(true);
    await flush();
    expect(sent).toEqual([]);
    expect(errors).toEqual([]);
    expect(chat.isStreaming).toBe(false);
  });
}

test('ignore duplicate sends and stale failures after stopping and resending in the same session', async () => {
  const { chat, context, sent, errors } = harness();
  chat.sendMessage('@codebase old');
  chat.sendMessage('duplicate');
  chat.stopStreaming();
  chat.sendMessage('new');
  context.reject(Error('late'));
  await flush();
  expect(sent.map(m => m.message)).toEqual(['new']);
  expect(errors).toEqual([]);
  expect(chat.isStreaming).toBe(true);
});

test('a late successful search cannot send a stopped turn alongside the next one', async () => {
  const { chat, context, sent } = harness();
  const search = Promise.withResolvers();
  chat._localExecutor.execute = () => search.promise;
  chat.sendMessage('@codebase old');
  context.resolve(true);
  await flush();
  chat.stopStreaming();
  chat.sendMessage('new');
  search.resolve({output:'old results'});
  await flush();
  expect(sent.map(m => m.message)).toEqual(['new']);
  expect(chat.isStreaming).toBe(true);
});

test('successful on-demand context is attached once', async () => {
  const { chat, context, sent } = harness();
  chat.sendMessage('@codebase find');
  context.resolve(true);
  await flush();
  expect(sent).toHaveLength(1);
  expect(sent[0].message).toContain('foo');
});

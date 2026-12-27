'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const host = require('../../src-tauri/extension-host/host.cjs');
const vs = globalThis.__sidex_vscode_shim__;
const root = process.cwd();
let sequence = 0;
const send = (type, params) => host.handleMessage({id: ++sequence, type, params});
const events = [];
const errors = [];
process.on('uncaughtException', error => errors.push(error));
process.on('unhandledRejection', error => errors.push(error));

function open(name, languageId) {
  const file = path.join(root, name);
  const uri = vs.Uri.file(file).toString();
  send('documentOpened', {uri, languageId, version:1, text:fs.readFileSync(file, 'utf8')});
  return uri;
}

async function until(condition, message) {
  const deadline = Date.now() + 9000;
  while (!await condition()) {
    if (errors.length) throw errors[0];
    if (Date.now() > deadline) throw new Error(message);
    await Bun.sleep(80);
  }
}

function provide(type, params) {
  const id = ++sequence;
  return new Promise((resolve, reject) => {
    const finish = event => {
      if (event.id !== id) return;
      host.off('event', finish);
      if (event.error) reject(new Error(event.error));
      else resolve(event.result);
    };
    host.on('event', finish);
    const result = host.handleMessage({id, type, params});
    if (result) finish(result);
  });
}

// Exercise the real extension and host, simulating the workbench boundary.
// GitHD generates its history only after the loading model has changed.
host.on('event', event => {
  events.push(event);
  const {type, uri, requestId} = event;
  if (type === 'executeWorkbenchCommand') {
    send('workbenchCommandResult', {reqId:event.reqId, result:undefined});
  } else if (type === 'showMessageRequest') {
    if (event.severity === 'error') errors.push(new Error(event.message));
    send('messageResponse', {requestId:event.id, value:undefined});
  } else if (type === 'showTextDocument') {
    send('editorsDelta', {addedEditors:[{id:'history',documentUri:uri}], newActiveEditor:'history'});
    send('messageResponse', {requestId,value:{editorId:'history'}});
  } else if (type === 'virtualDocumentChanged') {
    queueMicrotask(async () => {
      const {result} = await send('resolveVirtualDocument', {uri});
      const doc = vs.workspace.textDocuments.find(d => d.uri.toString() === uri);
      if (result && doc && doc.getText() !== result.text) {
        send('documentChanged', {uri,version:doc.version+1,text:result.text});
      }
    });
  }
});

async function exercise(id) {
  const hasProvider = name => send('getProviderCapabilities', {}).result[name]?.length;
  switch (id) {
    case 'ms-python.python': {
      const uri = vs.window.activeTextEditor.document.uri.toString();
      const api = vs.extensions.getExtension(id).exports;
      await api.ready;
      await api.environments.refreshEnvironments();
      const selection = vs.commands.executeCommand('python.setInterpreter');
      let picker, item;
      await until(() => {
        picker = events.findLast(e => e.type === 'quickInput' && e.update?.items)?.update;
        item = picker?.items.find(i => i.handle && (i.label + ' ' + i.description).includes('.venv'));
        return item;
      }, 'Project .venv missing from interpreter picker');
      send('quickInputEvent', {sessionId:picker.id, event:'selection', value:[item.handle]});
      send('quickInputEvent', {sessionId:picker.id, event:'accept'});
      await selection;
      // Resolving the new environment may finish after the picker has closed.
      let executable;
      await until(async () => {
        const active = await vs.commands.executeCommand('python.interpreterPath', {workspaceFolder:root, type:'debugpy'});
        executable = active.replace(/^"(.+)"$/, '$1');
        return path.isAbsolute(executable) && path.relative(root, executable).split(path.sep)[0] === '.venv';
      }, 'The selected interpreter was not resolved');
      assert.equal(path.relative(root, executable).split(path.sep)[0], '.venv');
      await until(() => hasProvider('definition') && hasProvider('completion'), 'Missing Python language providers');
      await until(async () => {
        const definitions = await provide('provideDefinition', {uri, position:{line:2,character:2}});
        return definitions?.some(d => d.uri === uri && d.range.start.line === 0);
      }, 'Expected the definition of greet on line 1');
      const list = await provide('provideCompletionItems', {uri, position:{line:3,character:3}});
      assert.ok(list?.items?.some(i => i.label === 'greet'), 'Expected greet completion');
      await vs.commands.executeCommand('python.execInTerminal');
      await until(() => events.some(e => e.type === 'terminalSendText' && e.text.includes(executable) &&
        e.text.includes('demo.py')), 'Run command did not use the selected interpreter');
      return 'project .venv, debug interpreter, definition, completion and terminal command';
    }
    case 'huizhou.githd':
      await until(() => events.some(e => e.type === 'startFileWatch' && e.paths.some(p => path.basename(p) === '.git')), 'Git repository not discovered');
      await vs.commands.executeCommand('githd.viewLineHistory');
      await until(() => {
        const doc = vs.window.activeTextEditor?.document;
        return doc?.uri.scheme === 'githd-logs' && /revision-2[\s\S]*revision-1/.test(doc.getText());
      }, 'Expected both revisions in the history document');
      return 'line 2 history with two commits';
    case 'mhutchie.git-graph':
      await vs.commands.executeCommand('git-graph.view');
      await until(() => events.some(e => e.type === 'webviewHtmlUpdate' && e.html?.includes('<html')), 'Missing Git Graph HTML');
      return 'webview HTML';
    case 'ryu1kn.partial-diff':
      await vs.commands.executeCommand('extension.partialDiff.markSection1');
      await vs.commands.executeCommand('extension.partialDiff.markSection2AndTakeDiff');
      await until(() => events.some(e => e.command === 'vscode.diff'), 'Missing diff command');
      return 'comparison command';
    case 'christian-kohler.path-intellisense':
    case 'ionutvmi.path-autocomplete': {
      const suffix = id === 'ionutvmi.path-autocomplete';
      const character = suffix ? 12 : 10;
      const uri = open('index.ts', 'typescript');
      const list = await provide('provideCompletionItems', {
        uri, position:{line:0,character}, triggerKind:suffix ? 0 : 1, triggerCharacter:suffix ? undefined : '/',
      });
      const item = list.items.find(i => i.insertText === (suffix ? 'rd' : 'card'));
      assert.equal(item?.range?.start.character, character);
      assert.equal(item.range.end.character, character);
      return 'path completion with zero-width edit';
    }
    case 'pranaygp.vscode-css-peek': {
      await until(() => hasProvider('definition'), 'Missing definition provider');
      const uri = open('index.html', 'html');
      await until(async () => {
        const locations = await provide('provideDefinition', {uri,position:{line:0,character:14}});
        return locations?.some(l => (l.uri ?? l.targetUri)?.endsWith('/site.css'));
      }, 'Expected the CSS definition in site.css');
      return 'HTML class to CSS definition';
    }
    case 'byted-xicunyang.ts-space-prompt':
      await until(() => hasProvider('completion') && hasProvider('workspaceSymbol'), 'Missing TypeScript providers');
      return 'TypeScript provider registration';
    case 'evesquare.stylesheet-lens':
      await until(() => hasProvider('codeLens'), 'Missing CodeLens provider');
      return 'CodeLens registration';
    default:
      await Bun.sleep(500);
      return 'activation only';
  }
}

async function main() {
  host.initialize();
  send('initialize', {workspaceFolders:[root]});
  const python = fs.existsSync(path.join(root, 'demo.py'));
  if (python) send('setConfiguration', {settings:{'python.languageServer':'Jedi'}});
  const documentUri = python ? open('demo.py', 'python') : open('card.ts', 'typescript');
  const selections = [{anchor:{line:1,character:0},active:{line:1,character:5}}];
  send('editorsDelta', {addedEditors:[{id:'main', documentUri, selections}], newActiveEditor:'main'});
  const load = await send('loadExtension', {extensionPath:process.argv[2]});
  if (load.error) throw new Error(load.error);
  const id = load.result.extensionId.toLowerCase();
  const extension = vs.extensions.getExtension(id);
  await extension.activate();
  assert.ok(extension.isActive);
  const verified = await exercise(id);
  await host.shutdown();
  if (errors.length) throw errors[0];
  console.log('PASS', id, extension.packageJSON.version, verified);
}
main().then(() => process.exit(0), error => { console.error(error); process.exit(1); });

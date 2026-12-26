'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const { spawn } = require('node:child_process');
const { createInterface } = require('node:readline');
const { randomUUID, randomBytes } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');

// Run the real WebSocket server and its host child, with an isolated stand-in
// for the native credential store. Never touch the user's actual keychain.
test('server authenticates the connection, keeps keys private and preserves state across process restarts',
  { timeout: 60000, skip: typeof WebSocket === 'undefined' }, async t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sidex-server-test-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const source = path.join(__dirname, '..');
    for (const file of fs.readdirSync(source).filter(name => name.endsWith('.cjs'))) {
      fs.copyFileSync(path.join(source, file), path.join(root, file));
    }
    const dir = path.join(root, 'extensions', 'sample');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({
      publisher: 'probe', name: 'sample', main: './index.js', version: '1.0.0',
      activationEvents: ['onCommand:probe.run'],
    }));
    fs.writeFileSync(path.join(dir, 'index.js'), `
      const api = require('vscode');
      exports.activate = ctx => api.commands.registerCommand('probe.run', async () => {
        // The item deliberately shares an id with an in-flight client request.
        const item = api.window.createStatusBarItem('command-id');
        item.text = 'running';
        item.show();
        const count = ctx.workspaceState.get('runs', 0);
        const restored = (await ctx.secrets.get('probe')) === 'fixture-value';
        await ctx.workspaceState.update('runs', count + 1);
        await ctx.secrets.store('probe', 'fixture-value');
        return { count, restored, mode: ctx.extensionMode };
      });`);
    const disabled = path.join(root, 'extensions', 'disabled');
    fs.mkdirSync(disabled);
    fs.writeFileSync(path.join(disabled, 'package.json'), JSON.stringify({
      publisher: 'Probe', name: 'disabled', version: '1.0.0',
    }));
    const key = randomBytes(32).toString('hex');

    async function run() {
      const token = randomUUID();
      const child = spawn(process.execPath, [path.join(root, 'server.cjs')], {
        cwd: root, stdio: ['pipe', 'pipe', 'inherit'],
        env: {
          ...process.env, HOME: root, USERPROFILE: root, SIDEX_INIT_DATA_FILE: '', SIDEX_INIT_DATA: '',
          SIDEX_DISABLE_EXTENSION_IDS: 'probe.DISABLED',
          SIDEX_EXTENSIONS_DIR: path.dirname(dir), SIDEX_GLOBAL_STORAGE_DIR: path.join(root, 'storage'),
          SIDEX_EXTENSION_SEARCH_PATHS: JSON.stringify([path.dirname(dir)]), SIDEX_HOST_TOKEN: token,
        },
      });
      const exit = once(child, 'exit');
      const watchdog = setTimeout(() => child.kill(), 25000);
      let ws;
      const reader = createInterface({ input: child.stdout });
      try {
        const [line] = await once(reader, 'line');
        const url = 'ws://127.0.0.1:' + JSON.parse(line).port;
        reader.on('line', line => {
          assert.match(line, /^storage-key:[a-f0-9]{64}$/);
          child.stdin.write(key + '\n');
        });
        const rejected = new WebSocket(url + '/wrong');
        await new Promise((resolve, reject) => {
          rejected.onopen = () => { rejected.close(); reject(new Error('unauthenticated connection')); };
          rejected.onerror = resolve;
        });
        ws = new WebSocket(url + '/' + token);
        const result = await new Promise((resolve, reject) => {
          ws.onerror = () => reject(new Error('WebSocket connection failed'));
          ws.onclose = () => reject(new Error('Connection closed before the command replied'));
          ws.onmessage = ({ data }) => {
            if (data.includes(key) || data.includes('fixture-value')) return reject(new Error('secret leaked'));
            const msg = JSON.parse(data);
            if (msg.error) return reject(new Error(msg.error));
            if (msg.type === 'sidex:handshake') {
              if (msg.extensionCount !== 1) return reject(new Error('Unexpected extension count'));
              ws.send(JSON.stringify({ id: 'init', type: 'initialize', params: { isTrusted: true, workspaceId: 'sample' } }));
            } else if (msg.id === 'init') {
              ws.send(JSON.stringify({ id: 'command-id', type: 'executeCommand', params: { command: 'probe.run' } }));
            } else if (!msg.type && msg.id === 'command-id') {
              resolve(msg.result);
            }
          };
        });
        return result;
      } finally {
        clearTimeout(watchdog);
        ws?.close();
        child.stdin.end();
        await exit;
        reader.close();
      }
    }

    assert.deepEqual(await run(), { count: 0, restored: false, mode: 1 });
    assert.deepEqual(await run(), { count: 1, restored: true, mode: 1 });
  });
